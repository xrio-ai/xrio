// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, it } from "@effect/vitest"
import { ErrorBody, FetchResponse } from "@xrio/contract"
import * as NodeStorageOwnership from "@xrio/driver/NodeStorageOwnership"
import { StorageState } from "@xrio/engine"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import { chmod, mkdir, mkdtemp, readdir, readFile, stat, symlink, unlink, writeFile } from "node:fs/promises"
import type { ServerResponse } from "node:http"
import { fileURLToPath } from "node:url"
import { engineUnavailable, exitCodes } from "../src/ExitCode.ts"
import { site } from "./Site.ts"
import { xrio } from "./Xrio.ts"

const ownerPath = process.env["XRIO_BROWSER_OWNER_PATH"] ?? ""
const browserPath = process.env["XRIO_BROWSER_PATH"] ?? ""
const fixtureRoot = process.env["XRIO_OWNER_FIXTURE_ROOT"]
const locationDatabase = process.env["XRIO_LOCATION_DATABASE"] ?? ""
const available = process.platform === "linux" && ownerPath !== "" && browserPath !== "" && fixtureRoot !== undefined
  && locationDatabase !== ""
const paragraph = "The river passes farms, towns and stone bridges before reaching the sea. ".repeat(12)
const pages = site((request, response) => {
  response.writeHead(200, { "content-type": request.url === "/trace" ? "text/plain" : "text/html" })
  response.end(
    request.url === "/trace" ? "ip=93.184.216.34\nloc=de\n" : `<!DOCTYPE html><h1>Owned CLI</h1><p>${paragraph}</p>`
  )
})

it.live.skipIf(!available)(
  "publishes a real CLI Fetch only after owned State and Browser cleanup",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/cli-`))
      const root = yield* Effect.scoped(StorageState.make({ directory }).pipe(Effect.map((state) => state.root)))
      const { origin } = yield* pages
      const ran = yield* xrio([
        "fetch",
        `${origin}/article`,
        "--json",
        "-f",
        "text",
        "--browser",
        browserPath,
        "--browser-owner",
        ownerPath,
        "--state-directory",
        directory,
        "--location-database",
        locationDatabase,
        "--allow",
        "127.0.0.1",
        "--echo-endpoint",
        `${origin}/trace`
      ])
      assert.strictEqual(ran.code, 0, ran.stderr)
      const response = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FetchResponse))(ran.stdout.trim())
      assert.strictEqual(response.meta.verdict, "ok")
      assert.include(response.data.text ?? "", "stone bridges")
      const records = yield* Effect.scoped(
        StorageState.make({ directory }).pipe(Effect.flatMap((state) => state.list()))
      )
      assert.deepStrictEqual(records, [])
      const entries = yield* Effect.promise(() => readdir(root.rootPath))
      assert.deepStrictEqual(entries.filter((name) => /^[0-9a-f]{32}$/.test(name) || name.startsWith("retired-")), [])
    })).pipe(Effect.provide(NodeServices.layer))
)

const fixture = Effect.fn("OwnedCli.test.fixture")(function*(prefix: string) {
  const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/${prefix}-`))
  const root = yield* Effect.scoped(StorageState.make({ directory }).pipe(Effect.map((state) => state.root)))
  return { directory, root }
})
const flags = (directory: string, origin: string) => [
  "--browser",
  browserPath,
  "--browser-owner",
  ownerPath,
  "--state-directory",
  directory,
  "--location-database",
  locationDatabase,
  "--allow",
  "127.0.0.1",
  "--echo-endpoint",
  `${origin}/trace`
]
const records = (directory: string) =>
  Effect.scoped(StorageState.make({ directory }).pipe(Effect.flatMap((state) => state.list())))

for (const retained of [false, true]) {
  it.live.skipIf(!available)(
    `reports CLI timeout ${retained ? "with retained cleanup at code 3" : "after joined cleanup at code 10"}`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { directory, root } = yield* fixture("cli-timeout")
        let locked = ""
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => locked === "" ? Promise.resolve() : chmod(locked, 0o700).catch(() => undefined))
        )
        const { origin } = yield* site((request, response) => {
          if (request.url === "/trace") {
            response.writeHead(200, { "content-type": "text/plain" })
            response.end("ip=93.184.216.34\nloc=de\n")
          } else if (request.url === "/held") {
            if (retained) {
              void readdir(root.rootPath).then(async (entries) => {
                const runId = entries.find((name) => /^[0-9a-f]{32}$/.test(name))
                if (runId === undefined) {
                  response.destroy()
                  return
                }
                locked = `${root.rootPath}/${runId}/profile/locked`
                await mkdir(locked, { mode: 0o700 })
                await writeFile(`${locked}/keep`, "retained timeout payload", { mode: 0o600 })
                await chmod(locked, 0o500)
              }).catch(() => response.destroy())
            }
          } else {
            response.writeHead(200, { "content-type": "text/html" })
            response.end(`<!DOCTYPE html><h1>Repaired timeout</h1><p>${paragraph}</p>`)
          }
        })
        const ran = yield* xrio(["fetch", `${origin}/held`, "--timeout", "5", "--json", ...flags(directory, origin)])
        assert.strictEqual(ran.code, retained ? engineUnavailable : exitCodes.timeout, ran.stderr)
        const error = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(ran.stdout.trim())
        assert.strictEqual(error.error.type, retained ? "internal" : "timeout")
        const observations = yield* records(directory)
        if (retained) {
          assert.include(error.error.message, "Timeout:")
          assert.include(error.error.message, "Browser cleanup retained Run")
          assert.notStrictEqual(locked, "")
          assert.strictEqual(observations.length, 1)
          assert.strictEqual(
            yield* Effect.promise(() => readFile(`${locked}/keep`, "utf8")),
            "retained timeout payload"
          )
          yield* Effect.promise(() => chmod(locked, 0o700))
          const repaired = yield* xrio(["fetch", `${origin}/article`, "--json", ...flags(directory, origin)])
          assert.strictEqual(repaired.code, 0, repaired.stderr)
          yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FetchResponse))(repaired.stdout.trim())
        } else assert.deepStrictEqual(observations, [])
        assert.deepStrictEqual(yield* records(directory), [])
        const entries = yield* Effect.promise(() => readdir(root.rootPath))
        assert.deepStrictEqual(entries.filter((name) => /^[0-9a-f]{32}$/.test(name) || name.startsWith("retired-")), [])
      })).pipe(Effect.provide(NodeServices.layer))
  )
}

it.live.skipIf(!available)(
  "preserves the actual native acquisition failure explanation at the CLI boundary",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const { directory, root } = yield* fixture("cli-launch-refused")
      yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
      yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, "launch-refused", { mode: 0o600 }))
      const { origin } = yield* pages
      const settings = flags(directory, origin)
      settings[settings.indexOf("--browser-owner") + 1] = fileURLToPath(
        new URL("../../../packages/engine/test/StorageStateFaultPeer.py", import.meta.url)
      )
      const ran = yield* xrio(["fetch", `${origin}/article`, "--json", ...settings])
      assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
      const error = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(ran.stdout.trim())
      assert.strictEqual(error.error.type, "internal")
      assert.include(error.error.message, "BrowserOwnerRetainedError")
      assert.include(error.error.message, "The owner reports a fault in absoluteExecutable (errno 22)")
      assert.deepStrictEqual(yield* records(directory), [])
      const entries = yield* Effect.promise(() => readdir(root.rootPath))
      assert.deepStrictEqual(entries.filter((name) => /^[0-9a-f]{32}$/.test(name) || name.startsWith("retired-")), [])
    })).pipe(Effect.provide(NodeServices.layer))
)

for (const blocked of [false, true]) {
  it.live.skipIf(!available)(
    `withholds CLI success and preserves ${blocked ? "work and " : ""}cleanup failure before next-startup repair`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { directory, root } = yield* fixture("cli-retained")
        let locked = ""
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => locked === "" ? Promise.resolve() : chmod(locked, 0o700).catch(() => undefined))
        )
        const { origin } = yield* site((request, response) => {
          if (request.url === "/trace") {
            response.writeHead(200, { "content-type": "text/plain" })
            response.end("ip=93.184.216.34\nloc=de\n")
            return
          }
          if (request.url !== "/fault") {
            response.writeHead(200, { "content-type": "text/html" })
            response.end(`<!DOCTYPE html><h1>Repaired CLI</h1><p>${paragraph}</p>`)
            return
          }
          void readdir(root.rootPath).then(async (entries) => {
            const runId = entries.find((name) => /^[0-9a-f]{32}$/.test(name))
            if (runId === undefined) {
              response.destroy()
              return
            }
            locked = `${root.rootPath}/${runId}/profile/locked`
            await mkdir(locked, { mode: 0o700 })
            await writeFile(`${locked}/keep`, "retained CLI payload", { mode: 0o600 })
            await chmod(locked, 0o500)
            response.writeHead(blocked ? 403 : 200, { "content-type": "text/html" })
            response.end(
              blocked
                ? "<!DOCTYPE html><h1>Access denied</h1>"
                : `<!DOCTYPE html><h1>Unpublished CLI</h1><p>${paragraph}</p>`
            )
          }).catch(() => response.destroy())
        })
        const ran = yield* xrio(["fetch", `${origin}/fault`, ...flags(directory, origin)])
        assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
        assert.strictEqual(ran.stdout, "")
        assert.include(ran.stderr, "Browser cleanup retained Run")
        if (blocked) assert.include(ran.stderr, "Blocked:")
        assert.notStrictEqual(locked, "")
        assert.strictEqual(yield* Effect.promise(() => readFile(`${locked}/keep`, "utf8")), "retained CLI payload")
        const retained = yield* records(directory)
        assert.strictEqual(retained.length, 1)
        assert.strictEqual(retained[0]?.phase, "LaunchRequested")
        yield* Effect.promise(() => chmod(locked, 0o700))
        const repaired = yield* xrio(["fetch", `${origin}/article`, "--json", ...flags(directory, origin)])
        assert.strictEqual(repaired.code, 0, repaired.stderr)
        yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FetchResponse))(repaired.stdout.trim())
        assert.deepStrictEqual(yield* records(directory), [])
        assert.isFalse(yield* Effect.promise(() => stat(locked).then(() => true, () => false)))
      })).pipe(Effect.provide(NodeServices.layer))
  )
}

it.live.skipIf(!available)(
  "refuses competing CLI State admission while the actual first Fetch is active",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const { directory, root } = yield* fixture("cli-contention")
      const entered = yield* Deferred.make<void>()
      let response: ServerResponse | undefined
      const { origin } = yield* site((request, reply) => {
        if (request.url === "/trace") {
          reply.writeHead(200, { "content-type": "text/plain" })
          reply.end("ip=93.184.216.34\nloc=de\n")
        } else if (request.url === "/held") {
          response = reply
          Deferred.doneUnsafe(entered, Exit.succeed(undefined))
        } else {
          reply.writeHead(404)
          reply.end()
        }
      })
      const first = yield* xrio(["fetch", `${origin}/held`, "--json", ...flags(directory, origin)]).pipe(
        Effect.forkChild
      )
      yield* Deferred.await(entered).pipe(Effect.timeout("10 seconds"))
      const before = yield* Effect.promise(() => readdir(root.rootPath))
      const second = yield* xrio(["fetch", `${origin}/held`, "--json", ...flags(directory, origin)])
      assert.strictEqual(second.code, engineUnavailable)
      const error = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(second.stdout.trim())
      assert.strictEqual(error.error.type, "internal")
      assert.include(error.error.message, "browser ownership")
      assert.deepStrictEqual(yield* Effect.promise(() => readdir(root.rootPath)), before)
      assert.isDefined(response)
      response?.writeHead(200, { "content-type": "text/html" })
      response?.end(`<!DOCTYPE html><h1>First CLI</h1><p>${paragraph}</p>`)
      assert.strictEqual((yield* Fiber.join(first)).code, 0)
      assert.deepStrictEqual(yield* records(directory), [])
    })).pipe(Effect.provide(NodeServices.layer))
)

it.live.skipIf(!available)(
  "joins actual CLI cancellation without publishing successful output",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const { directory } = yield* fixture("cli-cancel")
      const entered = yield* Deferred.make<void>()
      const { origin } = yield* site((request, reply) => {
        if (request.url === "/trace") {
          reply.writeHead(200, { "content-type": "text/plain" })
          reply.end("ip=93.184.216.34\nloc=de\n")
        } else if (request.url === "/held") Deferred.doneUnsafe(entered, Exit.succeed(undefined))
        else {
          reply.writeHead(404)
          reply.end()
        }
      })
      const running = yield* xrio(["fetch", `${origin}/held`, "--json", ...flags(directory, origin)]).pipe(
        Effect.forkChild
      )
      yield* Deferred.await(entered).pipe(Effect.timeout("10 seconds"))
      yield* Fiber.interrupt(running)
      const stopped = yield* Fiber.await(running)
      assert.isTrue(Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause))
      assert.deepStrictEqual(yield* records(directory), [])
    })).pipe(Effect.provide(NodeServices.layer))
)

it.live.skipIf(!available)(
  "uses configured ownership environment settings for a real CLI Fetch",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const { directory } = yield* fixture("cli-environment")
      const tools = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/cli-tools-`))
      yield* Effect.promise(() => symlink(browserPath, `${tools}/chrome`))
      yield* Effect.promise(() => symlink(ownerPath, `${tools}/xrio_browser_owner`))
      const { origin } = yield* pages
      const ran = yield* xrio([
        "fetch",
        `${origin}/article`,
        "--json",
        "--allow",
        "127.0.0.1",
        "--echo-endpoint",
        `${origin}/trace`
      ], {
        env: {
          XRIO_STORAGE_STATE_DIRECTORY: directory,
          XRIO_BROWSER_OWNER_PATH: "",
          XRIO_BROWSER_PATH: `${tools}/chrome`,
          XRIO_LOCATION_DATABASE: locationDatabase
        }
      })
      assert.strictEqual(ran.code, 0, ran.stderr)
      yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FetchResponse))(ran.stdout.trim())
      assert.deepStrictEqual(yield* records(directory), [])
    })).pipe(Effect.provide(NodeServices.layer))
)

const allocate = Effect.fn("OwnedCli.test.allocate")(function*(directory: string) {
  return yield* Effect.scoped(Effect.gen(function*() {
    const state = yield* StorageState.make({ directory })
    yield* NodeStorageOwnership.execute({ ownerPath, request: { ...state.root, action: "initialize" } })
    const run = yield* state.reserve()
    yield* NodeStorageOwnership.execute({ ownerPath, request: { ...run, action: "create-run" } })
    yield* Effect.promise(() =>
      writeFile(`${run.rootPath}/${run.runId}/profile/keep`, "prior CLI payload", { mode: 0o600 })
    )
    return run
  }))
})

for (const partial of [false, true]) {
  it.live.skipIf(!available)(
    `preserves prior CLI storage when ${partial ? "construction is unknown" : "location admission fails"}`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { directory } = yield* fixture("cli-prior")
        const run = yield* allocate(directory)
        if (partial) yield* Effect.promise(() => unlink(`${run.rootPath}/${run.runId}/identity`))
        const prior = yield* records(directory)
        const { origin } = yield* pages
        const settings = flags(directory, origin)
        if (!partial) settings[settings.indexOf("--location-database") + 1] = "/nonexistent/location.mmdb"
        const ran = yield* xrio(["fetch", `${origin}/article`, "--json", ...settings])
        assert.strictEqual(ran.code, engineUnavailable)
        const error = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(ran.stdout.trim())
        assert.strictEqual(error.error.type, "internal")
        assert.include(error.error.message, partial ? "retained prior ownership" : "No location database")
        assert.strictEqual(
          yield* Effect.promise(() => readFile(`${run.rootPath}/${run.runId}/profile/keep`, "utf8")),
          "prior CLI payload"
        )
        assert.deepStrictEqual(yield* records(directory), prior)
      })).pipe(Effect.provide(NodeServices.layer))
  )
}

it.live.skipIf(!available)(
  "reports a real CLI output write failure after owned cleanup has completed",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const { directory, root } = yield* fixture("cli-output")
      const { origin } = yield* pages
      const ran = yield* xrio(["fetch", `${origin}/article`, "--json", ...flags(directory, origin)], {
        failingStdout: true
      })
      assert.strictEqual(ran.code, exitCodes.internal)
      assert.strictEqual(ran.stdout, "")
      assert.include(ran.stderr, "cannot write to stdout")
      assert.deepStrictEqual(yield* records(directory), [])
      assert.deepStrictEqual(
        (yield* Effect.promise(() => readdir(root.rootPath)))
          .filter((name) => /^[0-9a-f]{32}$/.test(name) || name.startsWith("retired-")),
        []
      )
    })).pipe(Effect.provide(NodeServices.layer))
)
