// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Schema, Scope, Stream } from "effect"
import { mkdir, readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Connection from "../src/Connection.ts"
import * as NodeBrowserOwner from "../src/NodeBrowserOwner.ts"
import * as NodeStorageOwnership from "../src/NodeStorageOwnership.ts"
import * as Page from "../src/Page.ts"
import * as PipeTransport from "../src/PipeTransport.ts"
import { recordRemoval } from "./StorageRemovalFixture.ts"

const ownerPath = process.env["XRIO_BROWSER_OWNER_PATH"]
const writerPath = process.env["XRIO_OWNER_WRITER_PATH"]
const fixtureRoot = process.env["XRIO_OWNER_FIXTURE_ROOT"]
const browserPath = process.env["XRIO_OWNER_BROWSER_PATH"]
const browserVersion = process.env["XRIO_OWNER_BROWSER_VERSION"]
const storageUrl = process.env["XRIO_OWNER_STORAGE_URL"]
const storageRoot = process.env["XRIO_OWNER_STORAGE_ROOT"]
const storageRootId = process.env["XRIO_OWNER_STORAGE_ROOT_ID"]
const available = process.platform === "linux" && ownerPath !== undefined && writerPath !== undefined
  && fixtureRoot !== undefined

const StorageAcknowledgement = Schema.Struct({
  blob: Schema.Literal(1_048_576),
  cache: Schema.Literal(1_048_576),
  file: Schema.Literal(1_048_576),
  worker: Schema.Literal(true)
})

const peerPath = fileURLToPath(new URL("./OwnerProtocolPeer.mjs", import.meta.url))
const EnvironmentAcknowledgement = Schema.Struct({ language: Schema.Literal("C"), privateValue: Schema.Null })

const startWriter = Effect.fn("NodeBrowserOwnerTest.startWriter")(function*(name: string, hold: boolean) {
  const marker = `${fixtureRoot}/${name}`
  const owner = yield* NodeBrowserOwner.launch({
    ownerPath: ownerPath ?? "",
    executablePath: writerPath ?? "",
    arguments: [marker, ...(hold ? ["hold"] : [])],
    environment: { PATH: "/usr/bin:/bin", LANG: "C" }
  })
  const acknowledgement = yield* owner.events.pipe(Stream.take(1), Stream.runCollect)
  assert.strictEqual(new TextDecoder().decode(acknowledgement[0]), "R")
  assert.isAbove((yield* Effect.promise(() => readFile(marker))).length, 0)
  return owner
})

it.live.skipIf(!available)(
  "admits actual owner completion after an acknowledged detached write and root exit",
  () =>
    Effect.gen(function*() {
      const owner = yield* startWriter("root-exit", false)
      const completion = yield* owner.completion.pipe(Effect.timeout("10 seconds"))
      assert.strictEqual(completion.browserPid, owner.browserPid)
      assert.strictEqual(completion.browserStatus, 0)
    })
)

it.live.skipIf(!available)(
  "scope close retires writers while the independent monitor survives",
  () =>
    Effect.gen(function*() {
      const scope = yield* Scope.make()
      const owner = yield* startWriter("scope-close", true).pipe(Scope.provide(scope))
      yield* Scope.close(scope, Exit.void)
      const completion = yield* owner.completion.pipe(Effect.timeout("10 seconds"))
      assert.strictEqual(completion.browserStatus, 15)
    })
)

it.live.skipIf(!available)(
  "an expired caller wait retains the owner until real writer completion",
  () =>
    Effect.gen(function*() {
      const owner = yield* startWriter("wait-timeout", true)
      const error = yield* Effect.flip(owner.retire(1))
      assert.strictEqual(error._tag, "BrowserOwnerRetainedError")
      assert.strictEqual(error.ownerPid, owner.ownerPid)
      assert.include(error.message, "expired")
      const completion = yield* owner.completion.pipe(Effect.timeout("10 seconds"))
      assert.strictEqual(completion.browserStatus, 15)
      assert.deepStrictEqual(yield* owner.completion, completion)
    })
)

it.live.skipIf(!available)(
  "interrupting one completion waiter preserves retirement and another waiter",
  () =>
    Effect.gen(function*() {
      const owner = yield* startWriter("wait-interruption", true)
      const waiting = yield* owner.retire(10_000).pipe(Effect.forkScoped)
      yield* owner.retire(1).pipe(Effect.ignore)
      yield* Fiber.interrupt(waiting)
      const completion = yield* owner.completion.pipe(Effect.timeout("10 seconds"))
      assert.strictEqual(completion.browserStatus, 15)
    })
)

it.live.skipIf(!available)(
  "owner death fails admission while the acknowledged writer's files are retained",
  () =>
    Effect.gen(function*() {
      const owner = yield* startWriter("owner-death", true)
      yield* Effect.sync(() => process.kill(owner.ownerPid, "SIGKILL"))
      const error = yield* Effect.flip(owner.completion).pipe(Effect.timeout("5 seconds"))
      assert.strictEqual(error._tag, "BrowserOwnerRetainedError")
      assert.strictEqual(error.ownerPid, owner.ownerPid)
      assert.isAbove((yield* Effect.promise(() => readFile(`${fixtureRoot}/owner-death`))).length, 0)
    })
)

it.live.skipIf(!available)(
  "a failed browser exec has a separate root status and a successful writer barrier",
  () =>
    Effect.gen(function*() {
      const owner = yield* NodeBrowserOwner.launch({
        ownerPath: ownerPath ?? "",
        executablePath: "/nonexistent/xrio-browser-exec-control",
        arguments: [],
        environment: {}
      })
      const completion = yield* owner.completion.pipe(Effect.timeout("10 seconds"))
      assert.strictEqual(completion.browserStatus, 127 << 8)
    })
)

for (
  const { mode, runId } of [
    { mode: "orderly", runId: undefined },
    { mode: "browser-kill", runId: undefined },
    { mode: "orderly", runId: "1".repeat(32) },
    { mode: "browser-kill", runId: "2".repeat(32) }
  ] as const
) {
  it.live.skipIf(
    !available || browserPath === undefined || browserVersion === undefined || storageUrl === undefined
      || (runId !== undefined && (storageRoot === undefined || storageRootId === undefined))
  )(
    `actual Chromium CDP and acknowledged storage reach completion after ${mode}${
      runId === undefined ? "" : " in an owned Run"
    }`,
    () =>
      Effect.gen(function*() {
        const runPath = runId === undefined ? undefined : `${storageRoot}/${runId}`
        const userDataDir = runPath === undefined ? `${fixtureRoot}/chrome-${mode}` : `${runPath}/profile`
        const home = runPath ?? fixtureRoot ?? ""
        const temporary = runPath === undefined ? home : `${runPath}/tmp`
        if (runPath === undefined) yield* Effect.promise(() => mkdir(userDataDir, { mode: 0o700 }))
        else yield* Effect.promise(() => mkdir(temporary, { mode: 0o700 }))
        const options: Browser.LaunchOptions = {
          executablePath: browserPath ?? "",
          headless: true,
          screen: { width: 1920, height: 1080 },
          webRtcPolicy: "disable_non_proxied_udp",
          environment: {
            HOME: home,
            TMPDIR: temporary,
            XDG_CONFIG_HOME: `${home}/config`,
            XDG_CACHE_HOME: `${home}/cache`,
            XDG_RUNTIME_DIR: temporary,
            PATH: "/usr/bin:/bin",
            LANG: "en_US.UTF-8"
          }
        }
        const owner = yield* NodeBrowserOwner.launch({
          ownerPath: ownerPath ?? "",
          executablePath: options.executablePath,
          arguments: Browser.switches(options, userDataDir),
          environment: options.environment,
          ...(runId === undefined ? {} : {
            ownedRun: { rootId: storageRootId ?? "", rootPath: storageRoot ?? "", runId }
          })
        })
        const connection = yield* Connection.make(yield* PipeTransport.make(owner))
        const version = yield* connection.send("Browser.getVersion", {})
        assert.strictEqual(version.product, `Chrome/${browserVersion}`)
        const browserContext = yield* BrowserContext.make(connection)
        const page = yield* Page.open(browserContext)
        const navigation = yield* Page.navigate(page, storageUrl ?? "", { maxWait: "10 seconds", until: "load" })
        assert.strictEqual(navigation.response?.status, 200)
        const result = yield* page.send("Runtime.evaluate", {
          expression: "window.ready",
          awaitPromise: true,
          returnByValue: true
        })
        assert.isUndefined(result.exceptionDetails)
        yield* Schema.decodeUnknownEffect(StorageAcknowledgement)(result.result.value)
        if (mode === "orderly") yield* connection.send("Browser.close", {})
        else yield* Effect.sync(() => process.kill(owner.browserPid, "SIGKILL"))
        const completion = yield* owner.completion.pipe(Effect.timeout("10 seconds"))
        assert.strictEqual(completion.browserStatus, mode === "orderly" ? 0 : 9)
        if (runId !== undefined) {
          const run = { rootId: storageRootId ?? "", rootPath: storageRoot ?? "", runId }
          const command = Effect.fn("NodeBrowserOwnerTest.storageCommand")((
            action: "check-completed-run" | "remove-run" | "acknowledge-run"
          ) => NodeStorageOwnership.execute({ ownerPath: ownerPath ?? "", request: { ...run, action } }))
          assert.deepStrictEqual(yield* command("check-completed-run"), {
            outcome: "completed",
            browserStatus: completion.browserStatus
          })
          assert.deepStrictEqual(yield* command("remove-run"), {
            outcome: "removed",
            browserStatus: completion.browserStatus
          })
          yield* recordRemoval(fixtureRoot ?? "", run, completion.browserStatus)
          assert.deepStrictEqual(yield* command("acknowledge-run"), { outcome: "acknowledged" })
        }
      })
  )
}

for (const mode of ["malformed", "nonzero"] as const) {
  it.live.skipIf(!available)(
    `the external protocol peer's ${mode} completion retains uncertainty`,
    () =>
      Effect.gen(function*() {
        const owner = yield* NodeBrowserOwner.launch({
          ownerPath: process.execPath,
          executablePath: peerPath,
          arguments: [mode, `${fixtureRoot}/peer-${mode}`],
          environment: { LANG: "C" }
        })
        const acknowledgement = yield* owner.events.pipe(Stream.take(1), Stream.runCollect)
        assert.strictEqual(new TextDecoder().decode(acknowledgement[0]), "R")
        const error = yield* Effect.flip(owner.retire(5_000))
        assert.strictEqual(error._tag, "BrowserOwnerRetainedError")
        assert.include(error.message, mode === "malformed" ? "protocol" : "exit 7")
      })
  )
}

it.live.skipIf(!available)(
  "readiness timeout requests retirement and reports the retained owner",
  () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(NodeBrowserOwner.launch({
        ownerPath: process.execPath,
        executablePath: peerPath,
        arguments: ["no-ready", `${fixtureRoot}/peer-no-ready`],
        environment: { LANG: "C" },
        readyTimeoutMillis: 100
      }))
      assert.strictEqual(error._tag, "BrowserOwnerRetainedError")
      if (error._tag === "BrowserOwnerRetainedError") {
        assert.isAbove(error.ownerPid, 0)
        assert.include(error.message, "readiness wait expired")
      }
    })
)

it.live.skipIf(!available)(
  "the process environment excludes private variables and stderr draining stays bounded",
  () =>
    Effect.gen(function*() {
      const marker = `${fixtureRoot}/peer-stderr`
      const owner = yield* NodeBrowserOwner.launch({
        ownerPath: process.execPath,
        executablePath: peerPath,
        arguments: ["stderr", marker],
        environment: { LANG: "C", XRIO_TEST_SECRET: "not-a-secret" }
      })
      const acknowledgement = yield* owner.events.pipe(Stream.take(1), Stream.runCollect)
      assert.strictEqual(new TextDecoder().decode(acknowledgement[0]), "R")
      const environment = yield* Effect.promise(() => readFile(marker, "utf8"))
      yield* Schema.decodeUnknownEffect(Schema.fromJsonString(EnvironmentAcknowledgement))(environment)
      let tail = yield* owner.stderrTail
      for (let attempt = 0; !tail.endsWith("stderr-drained") && attempt < 100; attempt++) {
        yield* Effect.sleep("10 millis")
        tail = yield* owner.stderrTail
      }
      assert.isAtMost(new TextEncoder().encode(tail).length, 32_768)
      assert.isTrue(tail.endsWith("stderr-drained"))
      // This peer has no native writer proof; EOF and zero alone cannot admit it.
      const error = yield* Effect.flip(owner.retire(5_000))
      assert.strictEqual(error._tag, "BrowserOwnerRetainedError")
    })
)
