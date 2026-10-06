// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, it } from "@effect/vitest"
import { FetchRequest } from "@xrio/contract"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import { chmod, lstat, mkdtemp, readdir, readFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import { dirname } from "node:path"
import * as Engine from "../src/Engine.ts"
import * as StorageState from "../src/StorageState.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { listen } from "./Servers.ts"

const ownerPath = process.env["XRIO_BROWSER_OWNER_PATH"] ?? ""
const browserPath = process.env["XRIO_BROWSER_PATH"] ?? ""
const fixtureRoot = process.env["XRIO_OWNER_FIXTURE_ROOT"]
const available = process.env["XRIO_SESSION_STORAGE_TESTS"] === "1"
  && process.platform === "linux" && ownerPath !== "" && browserPath !== "" && fixtureRoot !== undefined
const reading = Schema.Struct({ initiallyBlank: Schema.Boolean, size: Schema.Natural, mismatches: Schema.Natural })
class StorageFixtureError extends Schema.TaggedError<StorageFixtureError>()("StorageFixtureError", {
  reason: Schema.String,
  code: Schema.optionalKey(Schema.String)
}) {}
interface Snapshot {
  readonly runId: string
  readonly profile: string
  readonly blobs: ReadonlyArray<string>
  readonly reading: typeof reading.Type
}
const paragraph = "The river passes towns, farms and stone bridges before reaching the sea. ".repeat(12)
// The main response stays open until the host observes the committed bytes.
// Fetch cannot finish just because an async page operation has started.
const page = `<!doctype html><script>
(async () => {
  const database = () => new Promise((resolve, reject) => {
    const request = indexedDB.open('owned-storage', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('values');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('database blocked'));
  });
  const transaction = async (mode, operation) => {
    const opened = await database();
    try {
      return await new Promise((resolve, reject) => {
        const pending = opened.transaction('values', mode);
        let value;
        pending.oncomplete = () => resolve(value);
        pending.onerror = () => reject(pending.error);
        pending.onabort = () => reject(pending.error);
        const request = operation(pending.objectStore('values'));
        request.onsuccess = () => { value = request.result; };
      });
    } finally { opened.close(); }
  };
  const initiallyBlank = (await transaction('readonly', store => store.get('blob'))) === undefined;
  await transaction('readwrite', store =>
    store.put(new Blob([new Uint8Array(1048576).fill(165)]), 'blob'));
  const blob = await transaction('readonly', store => store.get('blob'));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  await fetch('/committed', { method: 'POST', body: JSON.stringify({ initiallyBlank,
    size: bytes.length, mismatches: bytes.reduce((count, byte) => count + (byte !== 165), 0) }) });
})().catch(() => fetch('/failed', { method: 'POST' }));
</script>`

const storedBlobs = Effect.fn("OwnedSessionStorage.test.storedBlobs")(function*(profile: string) {
  const root = `${profile}/XrioSessions`
  const rootInformation = yield* Effect.tryPromise({
    try: () => lstat(root),
    catch: (error) =>
      new StorageFixtureError({
        reason: "The owned storage root cannot be inspected",
        ...(error instanceof Error && "code" in error && typeof error.code === "string" ? { code: error.code } : {})
      })
  }).pipe(
    Effect.catchTag(
      "StorageFixtureError",
      (error) => error.code === "ENOENT" ? Effect.succeed(undefined) : Effect.fail(error)
    )
  )
  if (rootInformation === undefined) return []
  assert.isTrue(rootInformation.isDirectory())
  assert.isFalse(rootInformation.isSymbolicLink())
  const directories = [root]
  const blobs: Array<string> = []
  let visited = 0
  while (directories.length > 0) {
    const directory = directories.pop()
    if (directory === undefined) break
    for (const name of yield* Effect.promise(() => readdir(directory))) {
      assert.isAtMost(++visited, 1_000, "bounded owned storage entries")
      const path = `${directory}/${name}`
      const information = yield* Effect.promise(() => lstat(path))
      assert.isFalse(information.isSymbolicLink(), "the owned fixture cannot follow a storage symlink")
      if (information.isDirectory()) directories.push(path)
      else if (information.isFile() && information.size === 1_048_576) {
        const bytes = yield* Effect.promise(() => readFile(path))
        if (bytes.every((byte) => byte === 165)) blobs.push(path)
      }
    }
  }
  return blobs
})
const body = Effect.fn("OwnedSessionStorage.test.body")((request: IncomingMessage) =>
  Effect.callback<string, StorageFixtureError>((resume) => {
    let value = ""
    request.setEncoding("utf8")
    request.on("data", (chunk: string) => {
      value += chunk
      if (value.length > 4_096) {
        resume(Effect.fail(new StorageFixtureError({ reason: "The owned report exceeds its bound" })))
        request.destroy()
      }
    })
    request.once("end", () => resume(Effect.succeed(value)))
    request.once("error", () => resume(Effect.fail(new StorageFixtureError({ reason: "The owned report failed" }))))
    request.once(
      "aborted",
      () => resume(Effect.fail(new StorageFixtureError({ reason: "The owned report was aborted" })))
    )
  })
)
const noRuns = Effect.fn("OwnedSessionStorage.test.noRuns")(function*(state: StorageState.StorageState["Service"]) {
  assert.deepStrictEqual(yield* state.list(), [])
  const names = yield* Effect.promise(() => readdir(state.root.rootPath))
  assert.deepStrictEqual(names.filter((name) => /^[0-9a-f]{32}$/.test(name) || name.startsWith("retired-")), [])
})
const fixture = Effect.fn("OwnedSessionStorage.test.fixture")(function*(mode: "success" | "retained" | "cancelled") {
  const context = yield* Effect.context()
  const scope = yield* Effect.scope
  const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/owned-storage-${mode}-`))
  const state = yield* StorageState.make({ directory })
  const snapshots: Array<Snapshot> = []
  const ready = yield* Deferred.make<Snapshot, StorageFixtureError>()
  let locked = ""
  yield* Effect.addFinalizer(() => locked === "" ? Effect.void : Effect.promise(() => chmod(locked, 0o700)))
  let pending: ServerResponse | undefined
  const committed = Effect.fn("OwnedSessionStorage.test.committed")(function*(
    request: IncomingMessage,
    response: ServerResponse
  ) {
    const observed = yield* Schema.decodeEffect(Schema.fromJsonString(reading), { onExcessProperty: "error" })(
      yield* body(request)
    )
    const records = yield* state.list()
    assert.lengthOf(records, 1, "one actual owned Fetch is active")
    const runId = records[0]?.runId ?? ""
    assert.match(runId, /^[0-9a-f]{32}$/)
    const profile = `${state.root.rootPath}/${runId}/profile`
    const blobs = yield* storedBlobs(profile)
    const snapshot = { runId, profile, blobs, reading: observed }
    if (mode === "retained" && blobs[0] !== undefined) {
      locked = dirname(blobs[0])
      yield* Effect.promise(() => chmod(locked, 0o500))
    }
    snapshots.push(snapshot)
    response.writeHead(204).end()
    if (mode !== "cancelled") {
      pending?.end(`<article><h1>Owned storage ready</h1><p>${paragraph}</p></article>`)
      pending = undefined
    }
    yield* Deferred.succeed(ready, snapshot)
  })
  const connections = new Set<Socket>()
  const server = createServer((request, response) => {
    if (request.url === "/trace") {
      response.writeHead(200, { "content-type": "text/plain" }).end("ip=93.184.216.34\nloc=de\n")
    } else if (request.url === "/page") {
      pending = response
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).write(page)
    } else if (request.url === "/committed" && request.method === "POST") {
      Effect.runForkWith(context)(Effect.forkIn(
        committed(request, response).pipe(Effect.catchCause((cause) =>
          Effect.gen(function*() {
            yield* Deferred.fail(ready, new StorageFixtureError({ reason: Cause.pretty(cause) }))
            pending?.destroy()
            response.destroy()
          })
        )),
        scope
      ))
    } else if (request.url === "/failed") {
      Effect.runForkWith(context)(Effect.forkIn(
        Deferred.fail(ready, new StorageFixtureError({ reason: "The owned page storage operation failed" })),
        scope
      ))
      pending?.destroy()
      response.writeHead(500).end()
    } else response.writeHead(404).end()
  })
  const port = yield* listen(server, connections)
  const origin = `http://127.0.0.1:${port}`
  const locationDatabase = yield* temporaryFile(maxMindDb([["93.184.216.0/24", {
    city: { names: { en: "Berlin" } },
    country: { iso_code: "DE" },
    location: { latitude: 52.5244, longitude: 13.4105 }
  }]]))
  const configuration = {
    ownerPath,
    browser: {
      executablePath: browserPath,
      headless: true,
      screen: { width: 1920, height: 1080 },
      environment: { LANG: "C" }
    },
    allow: ["127.0.0.1"],
    echoEndpoint: `${origin}/trace`,
    locationDatabase,
    workTimeoutMillis: 15_000
  }
  const request = yield* Schema.decodeEffect(FetchRequest)({ url: `${origin}/page`, formats: ["text"] })
  const repair = Effect.fn("OwnedSessionStorage.test.repair")(function*() {
    assert.notStrictEqual(locked, "", "a real disk directory was locked")
    yield* Effect.promise(() => chmod(locked, 0o700))
    locked = ""
  })
  return { state, configuration, request, snapshots, ready, repair }
})
const verifySnapshot = (snapshot: Snapshot) => {
  assert.deepStrictEqual(snapshot.reading, { initiallyBlank: true, size: 1_048_576, mismatches: 0 })
  assert.lengthOf(snapshot.blobs, 1, "the actual Fetch committed its one MiB Blob on Session disk")
}

it.live.skipIf(!available)(
  "removes actual Fetch disk Blob data before the Engine callback continues",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const { state, configuration, request, snapshots } = yield* fixture("success")
      yield* Engine.useFresh(configuration, (fetcher) =>
        Effect.gen(function*() {
          for (let index = 0; index < 2; index++) {
            const fetched = yield* fetcher.fetch(request)
            assert.strictEqual(fetched.browserStatus, 0)
            assert.include(fetched.value.data.text ?? "", "Owned storage ready")
            const snapshot = snapshots[index]
            assert.isDefined(snapshot)
            if (snapshot !== undefined) verifySnapshot(snapshot)
            yield* noRuns(state)
          }
          assert.notStrictEqual(snapshots[0]?.runId, snapshots[1]?.runId)
        })).pipe(Effect.provideService(StorageState.StorageState, state))
      yield* noRuns(state)
    })).pipe(Effect.provide(NodeServices.layer))
)

it.live.skipIf(!available)(
  "retains actual disk Blob cleanup failure and resolves it only after explicit repair",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const { state, configuration, request, snapshots, repair } = yield* fixture("retained")
      const result = yield* Effect.exit(
        Engine.useFresh(configuration, (fetcher) => fetcher.fetch(request))
          .pipe(Effect.provideService(StorageState.StorageState, state))
      )
      const snapshot = snapshots[0]
      assert.isDefined(snapshot)
      if (snapshot === undefined) return
      verifySnapshot(snapshot)
      assert.isTrue(Exit.isFailure(result), "successful work cannot hide failed disk cleanup")
      if (Exit.isFailure(result)) {
        assert.deepStrictEqual(result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error._tag), [
          "BrowserRunRetainedError"
        ])
      }
      assert.lengthOf(yield* state.list(), 1)
      assert.deepStrictEqual(yield* storedBlobs(snapshot.profile), snapshot.blobs)
      yield* repair()
      const recovered = yield* Engine.useFresh(configuration, () => Effect.void)
        .pipe(Effect.provideService(StorageState.StorageState, state))
      assert.deepStrictEqual(recovered.recovery.map((outcome) => outcome._tag), ["Resolved"])
      yield* noRuns(state)
    })).pipe(Effect.provide(NodeServices.layer))
)

it.live.skipIf(!available)(
  "joins cancellation after actual disk Blob commit without leaving a Run or proof",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const { state, configuration, request, ready } = yield* fixture("cancelled")
      const fiber = yield* Effect.forkScoped(
        Engine.useFresh(configuration, (fetcher) => fetcher.fetch(request))
          .pipe(Effect.provideService(StorageState.StorageState, state))
      )
      const snapshot = yield* Deferred.await(ready).pipe(Effect.timeout("10 seconds"))
      verifySnapshot(snapshot)
      yield* Fiber.interrupt(fiber)
      const result = yield* Fiber.await(fiber)
      assert.isTrue(Exit.isFailure(result))
      if (Exit.isFailure(result)) assert.isTrue(Cause.hasInterruptsOnly(result.cause))
      yield* noRuns(state)
    })).pipe(Effect.provide(NodeServices.layer))
)
