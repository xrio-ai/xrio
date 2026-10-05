// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import * as BrowserRun from "../src/BrowserRun.ts"
import * as StorageState from "../src/StorageState.ts"

const ownerPath = process.env["XRIO_BROWSER_OWNER_PATH"] ?? ""
const browserPath = process.env["XRIO_BROWSER_PATH"] ?? ""
const browserVersion = process.env["XRIO_BROWSER_VERSION"] ?? ""
const fixtureRoot = process.env["XRIO_OWNER_FIXTURE_ROOT"]
const available = process.platform === "linux" && ownerPath !== "" && browserPath !== "" && fixtureRoot !== undefined
const options = {
  ownerPath,
  browser: {
    executablePath: browserPath,
    headless: true,
    screen: { width: 1920, height: 1080 },
    webRtcPolicy: "disable_non_proxied_udp",
    environment: { LANG: "C" }
  }
} satisfies typeof BrowserRun.Options.Type

class OperationFailed extends Schema.TaggedError<OperationFailed>()("OperationFailed", { reason: Schema.String }) {}

it.live.skipIf(!available)(
  "runs actual Chromium through durable ownership and resolves its profile after completion",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-state-`))
      const state = yield* StorageState.make({ directory })
      let runId = ""
      const result = yield* BrowserRun.use({
        ownerPath,
        browser: {
          executablePath: browserPath,
          headless: true,
          screen: { width: 1920, height: 1080 },
          webRtcPolicy: "disable_non_proxied_udp",
          environment: { LANG: "C" }
        }
      }, (browser) =>
        Effect.gen(function*() {
          assert.strictEqual(browser.version.product, `Chrome/${browserVersion}`)
          const records = yield* state.list()
          assert.strictEqual(records.length, 1)
          assert.strictEqual(records[0]?.phase, "LaunchRequested")
          runId = records[0]?.runId ?? ""
          assert.isTrue((yield* Effect.promise(() => stat(`${state.root.rootPath}/${runId}/profile`))).isDirectory())
          return "actual Browser operation"
        })).pipe(Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.value, "actual Browser operation")
      assert.strictEqual(result.browserStatus, 0)
      assert.deepStrictEqual(result.close, { _tag: "Requested" })
      assert.deepStrictEqual(yield* state.list(), [])
      assert.strictEqual(
        yield* Effect.promise(() =>
          stat(`${state.root.rootPath}/${runId}`).then(
            () => "present",
            (failure: unknown) => failure instanceof Error && "code" in failure ? failure.code : "unknown"
          )
        ),
        "ENOENT"
      )
      assert.strictEqual(
        yield* Effect.promise(() =>
          stat(`${state.root.rootPath}/retired-${runId}`).then(
            () => "present",
            (failure: unknown) => failure instanceof Error && "code" in failure ? failure.code : "unknown"
          )
        ),
        "ENOENT"
      )
    }))
)

it.live.skipIf(!available)(
  "preserves a typed callback failure after actual Browser retirement",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-failure-`))
      const state = yield* StorageState.make({ directory })
      const result = yield* Effect.exit(
        BrowserRun.use(options, () => Effect.fail(new OperationFailed({ reason: "fixture" })))
          .pipe(Effect.provideService(StorageState.StorageState, state))
      )
      assert.isTrue(Exit.isFailure(result))
      if (Exit.isFailure(result)) {
        assert.deepStrictEqual(result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error._tag), [
          "OperationFailed"
        ])
      }
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

it.live.skipIf(!available)(
  "retains interruption while resolving the actual Browser's ownership",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-interrupt-`))
      const state = yield* StorageState.make({ directory })
      const ready = yield* Deferred.make<void>()
      const operation = yield* BrowserRun.use(
        options,
        () => Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))
      )
        .pipe(Effect.provideService(StorageState.StorageState, state), Effect.forkChild)
      yield* Deferred.await(ready)
      assert.strictEqual((yield* state.list())[0]?.phase, "LaunchRequested")
      yield* Fiber.interrupt(operation)
      const result = yield* Fiber.await(operation)
      assert.isTrue(Exit.isFailure(result))
      if (Exit.isFailure(result)) assert.isTrue(Cause.hasInterruptsOnly(result.cause))
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

it.live.skipIf(!available)(
  "preserves actual startup failure without invoking the callback",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-start-failure-`))
      const state = yield* StorageState.make({ directory })
      let invoked = false
      const result = yield* Effect.exit(
        BrowserRun.use({
          ...options,
          browser: { ...options.browser, executablePath: "/absent-browser" },
          startTimeoutMillis: 1_000
        }, () =>
          Effect.sync(() => {
            invoked = true
          })).pipe(Effect.provideService(StorageState.StorageState, state))
      )
      assert.isTrue(Exit.isFailure(result))
      assert.isFalse(invoked)
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

it.live.skipIf(!available)(
  "reports unavailable graceful close separately after an actual browser crash",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-crash-`))
      const state = yield* StorageState.make({ directory })
      const result = yield* BrowserRun.use(options, (browser) =>
        browser.connection.send("Browser.crash", {}).pipe(
          Effect.result,
          Effect.as("crashed fixture")
        )).pipe(Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.value, "crashed fixture")
      assert.notStrictEqual(result.browserStatus, 0)
      assert.deepStrictEqual(result.close, { _tag: "Unavailable", errorTag: "CdpConnectionClosed" })
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

for (const outcome of ["success", "failure"]) {
  it.live.skipIf(!available)(
    `retains actual deletion failure alongside callback ${outcome}`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-remove-failure-`))
        const state = yield* StorageState.make({ directory })
        let runId = ""
        let locked = ""
        const result = yield* Effect.exit(
          BrowserRun.use(options, () =>
            Effect.gen(function*() {
              runId = (yield* state.list())[0]?.runId ?? ""
              locked = `${state.root.rootPath}/${runId}/profile/locked`
              yield* Effect.promise(() => mkdir(locked, { mode: 0o700 }))
              yield* Effect.promise(() => writeFile(`${locked}/record`, "recoverable", { mode: 0o600 }))
              yield* Effect.promise(() => chmod(locked, 0o500))
              if (outcome === "failure") return yield* new OperationFailed({ reason: "fixture" })
              return "completed callback"
            })).pipe(Effect.provideService(StorageState.StorageState, state))
        )
        assert.isTrue(Exit.isFailure(result))
        if (Exit.isFailure(result)) {
          const failures = result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)
          assert.deepStrictEqual(
            failures.map((error) => error._tag),
            outcome === "success"
              ? ["BrowserRunRetainedError"]
              : ["OperationFailed", "BrowserRunRetainedError"]
          )
          const retained = failures.find((error) => error._tag === "BrowserRunRetainedError")
          assert.isDefined(retained)
          if (retained?._tag === "BrowserRunRetainedError") {
            assert.strictEqual(retained.phase, "removal")
            assert.strictEqual(retained.run.runId, runId)
          }
        }
        assert.strictEqual((yield* state.list())[0]?.phase, "LaunchRequested")
        assert.strictEqual(yield* Effect.promise(() => readFile(`${locked}/record`, "utf8")), "recoverable")
        yield* Effect.promise(() => chmod(locked, 0o700))
        assert.strictEqual(yield* state.retire(runId, ownerPath), 0)
        assert.deepStrictEqual(yield* state.list(), [])
      }))
  )
}

it.live.skipIf(!available)(
  "closes callback resources before native profile deletion",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-callback-scope-`))
      const state = yield* StorageState.make({ directory })
      const result = yield* BrowserRun.use(options, () =>
        Effect.gen(function*() {
          const runId = (yield* state.list())[0]?.runId ?? ""
          const locked = `${state.root.rootPath}/${runId}/profile/locked`
          yield* Effect.promise(() => mkdir(locked, { mode: 0o700 }))
          yield* Effect.promise(() => writeFile(`${locked}/record`, "callback resource", { mode: 0o600 }))
          yield* Effect.promise(() => chmod(locked, 0o500))
          yield* Effect.addFinalizer(() => Effect.promise(() => chmod(locked, 0o700)))
          return "released callback"
        })).pipe(Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.value, "released callback")
      assert.strictEqual(result.browserStatus, 0)
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

it.live.skipIf(!available)(
  "retiring a second actual Run preserves the first active Browser",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-overlap-`))
      const state = yield* StorageState.make({ directory })
      const first = yield* BrowserRun.use(options, (browser) =>
        Effect.gen(function*() {
          const firstId = (yield* state.list())[0]?.runId ?? ""
          const second = yield* BrowserRun.use(options, (other) =>
            Effect.gen(function*() {
              const records = yield* state.list()
              assert.strictEqual(records.length, 2)
              assert.isTrue(records.every((record) => record.phase === "LaunchRequested"))
              assert.strictEqual(other.version.product, browser.version.product)
              return "second Browser"
            }))
          assert.strictEqual(second.browserStatus, 0)
          assert.deepStrictEqual((yield* state.list()).map((record) => record.runId), [firstId])
          assert.strictEqual(
            (yield* browser.connection.send("Browser.getVersion", {})).product,
            `Chrome/${browserVersion}`
          )
          assert.isTrue((yield* Effect.promise(() => stat(`${state.root.rootPath}/${firstId}/profile`))).isDirectory())
          return "first Browser"
        })).pipe(Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(first.value, "first Browser")
      assert.strictEqual(first.browserStatus, 0)
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

it.live.skipIf(!available)(
  "retains unstarted allocation after loss of a real native creation report",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-unstarted-`))
      const state = yield* StorageState.make({ directory })
      yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
      yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, "created", { mode: 0o600 }))
      let invoked = false
      const result = yield* Effect.exit(
        BrowserRun.use({
          ...options,
          ownerPath: fileURLToPath(new URL("./StorageStateFaultPeer.py", import.meta.url))
        }, () =>
          Effect.sync(() => {
            invoked = true
          })).pipe(Effect.provideService(StorageState.StorageState, state))
      )
      assert.isTrue(Exit.isFailure(result))
      assert.isFalse(invoked)
      if (Exit.isFailure(result)) {
        const failures = result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)
        assert.deepStrictEqual(failures.map((error) => error._tag), [
          "StorageOwnershipRetainedError",
          "BrowserRunRetainedError"
        ])
        const retained = failures.find((error) => error._tag === "BrowserRunRetainedError")
        if (retained?._tag === "BrowserRunRetainedError") assert.strictEqual(retained.phase, "unstarted")
        else assert.fail("unstarted allocation was not reported")
      }
      const records = yield* state.list()
      assert.strictEqual(records.length, 1)
      assert.strictEqual(records[0]?.phase, "Reserved")
      const runId = records[0]?.runId ?? ""
      assert.isTrue((yield* Effect.promise(() => stat(`${state.root.rootPath}/${runId}/profile`))).isDirectory())
      assert.strictEqual((yield* Effect.flip(state.retire(runId, ownerPath)))._tag, "StorageStateUnavailable")
    }))
)
