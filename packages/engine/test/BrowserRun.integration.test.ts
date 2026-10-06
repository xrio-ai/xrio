// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import * as NodeBrowserOwner from "@xrio/driver/NodeBrowserOwner"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import * as BrowserRun from "../src/BrowserRun.ts"
import * as StorageRecovery from "../src/StorageRecovery.ts"
import * as StorageState from "../src/StorageState.ts"

const ownerPath = process.env["XRIO_BROWSER_OWNER_PATH"] ?? ""
const recover = StorageRecovery.run({ ownerPath })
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

const observedCreation = Effect.fn("BrowserRun.test.observedCreation")(function*(directory: string) {
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(NodeBrowserOwner.OwnedRun), {
    onExcessProperty: "error"
  })(yield* Effect.promise(() => readFile(`${directory}/observed-creation`, "utf8")))
})

const missing = Effect.fn("BrowserRun.test.missing")((path: string) =>
  Effect.promise(() =>
    stat(path).then(
      () => false,
      (failure: unknown) => failure instanceof Error && "code" in failure && failure.code === "ENOENT"
    )
  )
)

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
  "reports a work timeout only after releasing callback resources and actual Browser storage",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-work-timeout-`))
      const state = yield* StorageState.make({ directory })
      let runId = ""
      let released = false
      const timedOptions = { ...options, workTimeoutMillis: 2_000 }
      const result = yield* Effect.exit(
        BrowserRun.use(timedOptions, () =>
          Effect.gen(function*() {
            runId = (yield* state.list())[0]?.runId ?? ""
            const locked = `${state.root.rootPath}/${runId}/profile/locked`
            yield* Effect.promise(() => mkdir(locked, { mode: 0o700 }))
            yield* Effect.promise(() => writeFile(`${locked}/record`, "callback resource", { mode: 0o600 }))
            yield* Effect.promise(() => chmod(locked, 0o500))
            yield* Effect.addFinalizer(() =>
              Effect.promise(() => chmod(locked, 0o700)).pipe(Effect.andThen(Effect.sync(() => {
                released = true
              })))
            )
            return yield* Effect.never
          })).pipe(Effect.provideService(StorageState.StorageState, state))
      )
      assert.isTrue(Exit.isFailure(result))
      if (Exit.isFailure(result)) {
        const failures = result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)
        assert.deepStrictEqual(failures.map((error) => error._tag), ["BrowserRunWorkTimeoutError"])
      }
      assert.notStrictEqual(runId, "")
      assert.isTrue(released)
      assert.deepStrictEqual(yield* state.list(), [])
      assert.isTrue(yield* missing(`${state.root.rootPath}/${runId}`))
      assert.isTrue(yield* missing(`${state.root.rootPath}/retired-${runId}`))
    }))
)

it.live.skipIf(!available)(
  "returns successful work within its budget after actual Browser retirement",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-work-budget-`))
      const state = yield* StorageState.make({ directory })
      const result = yield* BrowserRun.use({ ...options, workTimeoutMillis: 20_000 }, (browser) =>
        browser.connection.send("Browser.getVersion", {}).pipe(Effect.map((version) => version.product)))
        .pipe(Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.value, `Chrome/${browserVersion}`)
      assert.strictEqual(result.browserStatus, 0)
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

it.live.skipIf(!available)(
  "preserves a work timeout and actual deletion failure for subsequent recovery",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-timeout-retained-`))
      const state = yield* StorageState.make({ directory })
      let runId = ""
      let locked = ""
      yield* Effect.addFinalizer(() =>
        Effect.gen(function*() {
          if (locked !== "" && !(yield* missing(locked))) yield* Effect.promise(() => chmod(locked, 0o700))
        })
      )
      const result = yield* Effect.exit(
        BrowserRun.use({ ...options, workTimeoutMillis: 2_000 }, () =>
          Effect.gen(function*() {
            runId = (yield* state.list())[0]?.runId ?? ""
            locked = `${state.root.rootPath}/${runId}/profile/locked`
            yield* Effect.promise(() => mkdir(locked, { mode: 0o700 }))
            yield* Effect.promise(() => writeFile(`${locked}/record`, "recoverable timed-out work", { mode: 0o600 }))
            yield* Effect.promise(() => chmod(locked, 0o500))
            return yield* Effect.never
          })).pipe(Effect.provideService(StorageState.StorageState, state))
      )
      assert.isTrue(Exit.isFailure(result))
      if (Exit.isFailure(result)) {
        const failures = result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)
        assert.deepStrictEqual(failures.map((error) => error._tag), [
          "BrowserRunWorkTimeoutError",
          "BrowserRunRetainedError"
        ])
        const timeout = failures.find((error) => error._tag === "BrowserRunWorkTimeoutError")
        assert.strictEqual(timeout?._tag === "BrowserRunWorkTimeoutError" ? timeout.run.runId : undefined, runId)
        assert.strictEqual(timeout?._tag === "BrowserRunWorkTimeoutError" ? timeout.timeoutMillis : undefined, 2_000)
        const retained = failures.find((error) => error._tag === "BrowserRunRetainedError")
        assert.strictEqual(retained?._tag === "BrowserRunRetainedError" ? retained.phase : undefined, "removal")
      }
      assert.notStrictEqual(runId, "")
      assert.strictEqual((yield* state.get(runId))?.phase, "LaunchRequested")
      yield* Effect.gen(function*() {
        assert.strictEqual(
          yield* Effect.promise(() => readFile(`${locked}/record`, "utf8")),
          "recoverable timed-out work"
        )
      }).pipe(Effect.ensuring(Effect.promise(() => chmod(locked, 0o700))))
      assert.deepStrictEqual(
        yield* recover.pipe(Effect.provideService(StorageState.StorageState, state)),
        [{ _tag: "Resolved", run: { ...state.root, runId }, browserStatus: 0 }]
      )
      assert.deepStrictEqual(yield* state.list(), [])
      assert.isTrue(yield* missing(`${state.root.rootPath}/${runId}`))
      assert.isTrue(yield* missing(`${state.root.rootPath}/retired-${runId}`))
    }))
)

for (const mode of ["created-held", "launch-held"] as const) {
  it.live.skipIf(!available)(
    `joins positive native discard after a work timeout during ${mode}`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-work-acquisition-`))
        const state = yield* StorageState.make({ directory })
        yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
        yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, mode, { mode: 0o600 }))
        let invoked = false
        const result = yield* Effect.exit(
          BrowserRun.use({
            ...options,
            ownerPath: fileURLToPath(new URL("./StorageStateFaultPeer.py", import.meta.url)),
            workTimeoutMillis: 2_000
          }, () =>
            Effect.sync(() => {
              invoked = true
            })).pipe(Effect.provideService(StorageState.StorageState, state))
        )
        assert.isTrue(Exit.isFailure(result))
        assert.isFalse(invoked)
        if (Exit.isFailure(result)) {
          assert.deepStrictEqual(result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error._tag), [
            "BrowserRunWorkTimeoutError"
          ])
        }
        const run = yield* observedCreation(directory)
        if (mode === "launch-held") assert.isFalse(yield* missing(`${directory}/observed-launch`))
        assert.deepStrictEqual(yield* state.list(), [])
        assert.strictEqual(yield* state.get(run.runId), undefined)
        assert.isTrue(yield* missing(`${run.rootPath}/${run.runId}`))
        assert.isTrue(yield* missing(`${run.rootPath}/discarded-${run.runId}`))
        assert.isTrue(yield* missing(`${run.rootPath}/retired-${run.runId}`))
      }))
  )
}

it.live.skipIf(!available)(
  "preserves caller interruption before an active work budget expires",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-budget-interrupt-`))
      const state = yield* StorageState.make({ directory })
      const ready = yield* Deferred.make<void>()
      const operation = yield* BrowserRun.use(
        { ...options, workTimeoutMillis: 20_000 },
        () => Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))
      ).pipe(Effect.provideService(StorageState.StorageState, state), Effect.forkChild)
      yield* Deferred.await(ready)
      const runId = (yield* state.list())[0]?.runId ?? ""
      assert.notStrictEqual(runId, "")
      yield* Fiber.interrupt(operation)
      const result = yield* Fiber.await(operation)
      assert.isTrue(Exit.isFailure(result))
      if (Exit.isFailure(result)) assert.isTrue(Cause.hasInterruptsOnly(result.cause))
      assert.deepStrictEqual(yield* state.list(), [])
      assert.isTrue(yield* missing(`${state.root.rootPath}/${runId}`))
    }))
)

it.live.skipIf(!available)(
  "joins deadline and work fibers when successful Browser work finishes early",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-budget-children-`))
      const state = yield* StorageState.make({ directory })
      const result = yield* Effect.awaitAllChildren(
        BrowserRun.use({ ...options, workTimeoutMillis: 20_000 }, () => Effect.succeed("joined work"))
          .pipe(Effect.provideService(StorageState.StorageState, state))
      ).pipe(Effect.timeoutOrElse({
        duration: "6 seconds",
        orElse: () => Effect.fail(new OperationFailed({ reason: "Deadline child remains active after work" }))
      }))
      assert.strictEqual(result.value, "joined work")
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

it.live.skipIf(!available)(
  "keeps successful callback work when scoped release exceeds the work budget",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-slow-release-`))
      const state = yield* StorageState.make({ directory })
      let released = false
      const result = yield* BrowserRun.use({ ...options, workTimeoutMillis: 2_000 }, () =>
        Effect.gen(function*() {
          yield* Effect.addFinalizer(() =>
            Effect.sleep("2500 millis").pipe(Effect.andThen(Effect.sync(() => {
              released = true
            })))
          )
          return "successful work before release"
        })).pipe(Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.value, "successful work before release")
      assert.isTrue(released)
      assert.strictEqual(result.browserStatus, 0)
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

for (const mode of ["timeout", "interruption"] as const) {
  it.live.skipIf(!available)(
    `preserves callback release defects alongside ${mode} and joined native cleanup`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-release-defect-`))
        const state = yield* StorageState.make({ directory })
        const ready = yield* Deferred.make<void>()
        let released = false
        let runId = ""
        const operation = yield* BrowserRun.use(
          { ...options, workTimeoutMillis: mode === "timeout" ? 2_000 : 20_000 },
          () =>
            Effect.gen(function*() {
              runId = (yield* state.list())[0]?.runId ?? ""
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  released = true
                }).pipe(Effect.andThen(Effect.die("FixtureCallbackReleaseFailed")))
              )
              yield* Deferred.succeed(ready, undefined)
              return yield* Effect.never
            }).pipe(Effect.onExit(() => Effect.die("FixtureWorkReleaseFailed")))
        ).pipe(Effect.provideService(StorageState.StorageState, state), Effect.forkChild)
        yield* Deferred.await(ready)
        if (mode === "interruption") yield* Fiber.interrupt(operation)
        const result = yield* Fiber.await(operation)
        assert.isTrue(Exit.isFailure(result))
        if (Exit.isFailure(result)) {
          assert.deepStrictEqual(result.cause.reasons.filter(Cause.isDieReason).map((reason) => reason.defect), [
            "FixtureWorkReleaseFailed",
            "FixtureCallbackReleaseFailed"
          ])
          assert.deepStrictEqual(
            result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error._tag),
            mode === "timeout" ? ["BrowserRunWorkTimeoutError"] : []
          )
          assert.strictEqual(Cause.hasInterrupts(result.cause), mode === "interruption")
        }
        assert.isTrue(released)
        assert.notStrictEqual(runId, "")
        assert.deepStrictEqual(yield* state.list(), [])
        assert.isTrue(yield* missing(`${state.root.rootPath}/${runId}`))
        assert.isTrue(yield* missing(`${state.root.rootPath}/retired-${runId}`))
      }))
  )
}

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
        yield* Effect.addFinalizer(() =>
          Effect.gen(function*() {
            if (locked !== "" && !(yield* missing(locked))) yield* Effect.promise(() => chmod(locked, 0o700))
          })
        )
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
  "discards unstarted allocation after loss of a real native creation report",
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
        assert.deepStrictEqual(failures.map((error) => error._tag), ["StorageOwnershipRetainedError"])
      }
      const run = yield* observedCreation(directory)
      assert.deepStrictEqual(yield* state.list(), [])
      assert.strictEqual(yield* state.get(run.runId), undefined)
      assert.isTrue(yield* missing(`${run.rootPath}/${run.runId}`))
      assert.isTrue(yield* missing(`${run.rootPath}/discarded-${run.runId}`))
      assert.isTrue(yield* missing(`${run.rootPath}/retired-${run.runId}`))
    }))
)

it.live.skipIf(!available)(
  "discards positive unstarted allocation after actual native launch refusal",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-launch-refused-`))
      const state = yield* StorageState.make({ directory })
      yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
      yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, "launch-refused", { mode: 0o600 }))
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
        assert.deepStrictEqual(result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error._tag), [
          "BrowserOwnerRetainedError"
        ])
      }
      const run = yield* observedCreation(directory)
      assert.deepStrictEqual(yield* state.list(), [])
      assert.strictEqual(yield* state.get(run.runId), undefined)
      assert.isTrue(yield* missing(`${run.rootPath}/${run.runId}`))
      assert.isTrue(yield* missing(`${run.rootPath}/discarded-${run.runId}`))
      assert.isTrue(yield* missing(`${run.rootPath}/retired-${run.runId}`))
    }))
)

it.live.skipIf(!available)(
  "preserves interruption while discarding creation whose real report is pending",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-created-interrupt-`))
      const state = yield* StorageState.make({ directory })
      yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
      yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, "created-held", { mode: 0o600 }))
      let invoked = false
      const operation = yield* BrowserRun.use({
        ...options,
        ownerPath: fileURLToPath(new URL("./StorageStateFaultPeer.py", import.meta.url))
      }, () =>
        Effect.sync(() => {
          invoked = true
        })).pipe(
          Effect.provideService(StorageState.StorageState, state),
          Effect.forkChild
        )
      let ready = false
      for (let attempt = 0; attempt < 200 && !ready; attempt++) {
        ready = !(yield* missing(`${directory}/observed-creation`))
        if (!ready) yield* Effect.sleep("10 millis")
      }
      assert.isTrue(ready)
      const run = yield* observedCreation(directory)
      assert.strictEqual((yield* state.get(run.runId))?.phase, "Reserved")
      assert.isTrue((yield* Effect.promise(() => stat(`${run.rootPath}/${run.runId}/profile`))).isDirectory())
      yield* Fiber.interrupt(operation)
      const result = yield* Fiber.await(operation)
      assert.isTrue(Exit.isFailure(result))
      if (Exit.isFailure(result)) assert.isTrue(Cause.hasInterruptsOnly(result.cause))
      assert.isFalse(invoked)
      assert.deepStrictEqual(yield* state.list(), [])
      assert.isTrue(yield* missing(`${run.rootPath}/${run.runId}`))
      assert.isTrue(yield* missing(`${run.rootPath}/discarded-${run.runId}`))
    }))
)

it.live.skipIf(!available)(
  "preserves interruption during an unstarted native owner handoff",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-launch-interrupt-`))
      const state = yield* StorageState.make({ directory })
      yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
      yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, "launch-held", { mode: 0o600 }))
      let invoked = false
      const operation = yield* BrowserRun.use({
        ...options,
        ownerPath: fileURLToPath(new URL("./StorageStateFaultPeer.py", import.meta.url))
      }, () =>
        Effect.sync(() => {
          invoked = true
        })).pipe(
          Effect.provideService(StorageState.StorageState, state),
          Effect.forkChild
        )
      let ready = false
      for (let attempt = 0; attempt < 200 && !ready; attempt++) {
        ready = !(yield* missing(`${directory}/observed-launch`))
        if (!ready) yield* Effect.sleep("10 millis")
      }
      assert.isTrue(ready)
      const run = yield* observedCreation(directory)
      assert.strictEqual((yield* state.get(run.runId))?.phase, "LaunchRequested")
      assert.isTrue((yield* Effect.promise(() => stat(`${run.rootPath}/${run.runId}/profile`))).isDirectory())
      yield* Fiber.interrupt(operation)
      const result = yield* Fiber.await(operation)
      assert.isTrue(Exit.isFailure(result))
      if (Exit.isFailure(result)) assert.isTrue(Cause.hasInterruptsOnly(result.cause))
      assert.isFalse(invoked)
      assert.deepStrictEqual(yield* state.list(), [])
      assert.isTrue(yield* missing(`${run.rootPath}/${run.runId}`))
      assert.isTrue(yield* missing(`${run.rootPath}/discarded-${run.runId}`))
      assert.isTrue(yield* missing(`${run.rootPath}/retired-${run.runId}`))
    }))
)

it.live.skipIf(!available)(
  "retains a lost handoff while an actual native writer remains active",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-handoff-active-`))
      const state = yield* StorageState.make({ directory })
      yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
      yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, "launch-active", { mode: 0o600 }))
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => writeFile(`${directory}/release-native`, "release", { mode: 0o600 }))
      )
      let invoked = false
      const result = yield* Effect.exit(
        BrowserRun.use({
          ...options,
          ownerPath: fileURLToPath(new URL("./StorageStateFaultPeer.py", import.meta.url))
        }, () =>
          Effect.sync(() => {
            invoked = true
          })).pipe(
            Effect.provideService(StorageState.StorageState, state)
          )
      )
      const run = yield* observedCreation(directory)
      yield* Effect.gen(function*() {
        assert.isTrue(Exit.isFailure(result))
        assert.isFalse(invoked)
        if (Exit.isFailure(result)) {
          assert.deepStrictEqual(result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error._tag), [
            "BrowserOwnerRetainedError",
            "BrowserRunRetainedError"
          ])
        }
        assert.deepStrictEqual(yield* state.get(run.runId), { ...run, phase: "LaunchRequested" })
        const marker = yield* Effect.promise(() => readFile(`${run.rootPath}/${run.runId}/profile/marker`, "utf8"))
        assert.isTrue(marker.length > 0)
        assert.isTrue(/^w+$/.test(marker))
        assert.isTrue(yield* missing(`${directory}/observed-native-exit`))
        assert.isTrue(yield* missing(`${run.rootPath}/discarded-${run.runId}`))
        assert.isTrue(yield* missing(`${run.rootPath}/retired-${run.runId}`))
        const retained = yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
        assert.deepStrictEqual(retained, [{
          _tag: "Retained",
          record: { ...run, phase: "LaunchRequested" },
          errorTag: "StorageOwnershipRetainedError"
        }])
        assert.isTrue(
          (yield* Effect.promise(() => readFile(`${run.rootPath}/${run.runId}/profile/marker`, "utf8"))).startsWith(
            marker
          )
        )
      }).pipe(
        Effect.ensuring(Effect.promise(() => writeFile(`${directory}/release-native`, "release", { mode: 0o600 })))
      )
      let stopped = false
      for (let attempt = 0; attempt < 500 && !stopped; attempt++) {
        stopped = !(yield* missing(`${directory}/observed-native-exit`))
        if (!stopped) yield* Effect.sleep("10 millis")
      }
      assert.isTrue(stopped)
      assert.strictEqual(yield* Effect.promise(() => readFile(`${directory}/observed-native-exit`, "utf8")), "0")
      const recovered = yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(recovered[0]?._tag, "Resolved")
      assert.deepStrictEqual(yield* state.list(), [])
      assert.isTrue(yield* missing(`${run.rootPath}/${run.runId}`))
      assert.isTrue(yield* missing(`${run.rootPath}/retired-${run.runId}`))
      assert.isTrue(yield* missing(`${run.rootPath}/discarded-${run.runId}`))
    }))
)

for (
  const mode of [
    "launch-refused-discarded",
    "launch-refused-before",
    "launch-refused-after",
    "launch-started",
    "launch-started-before",
    "launch-started-after"
  ] as const
) {
  it.live.skipIf(!available)(
    `resolves or retains the actual native proof family after ${mode} handoff loss`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-handoff-loss-`))
        const state = yield* StorageState.make({ directory })
        yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
        yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, mode, { mode: 0o600 }))
        let invoked = false
        const result = yield* Effect.exit(
          BrowserRun.use({
            ...options,
            ownerPath: fileURLToPath(new URL("./StorageStateFaultPeer.py", import.meta.url))
          }, () =>
            Effect.sync(() => {
              invoked = true
            })).pipe(
              Effect.provideService(StorageState.StorageState, state)
            )
        )
        assert.isTrue(Exit.isFailure(result))
        assert.isFalse(invoked)
        if (Exit.isFailure(result)) {
          const failures = result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)
          assert.deepStrictEqual(
            failures.map((error) => error._tag),
            mode === "launch-started"
              ? ["BrowserOwnerRetainedError"]
              : ["BrowserOwnerRetainedError", "BrowserRunRetainedError"]
          )
          const retained = failures.find((error) => error._tag === "BrowserRunRetainedError")
          if (mode !== "launch-started") {
            assert.strictEqual(retained?._tag === "BrowserRunRetainedError" ? retained.phase : undefined, "removal")
            assert.strictEqual(
              retained?._tag === "BrowserRunRetainedError" ? retained.errorTag : undefined,
              "StorageOwnershipRetainedError"
            )
          }
        }
        const run = yield* observedCreation(directory)
        const record = yield* state.get(run.runId)
        assert.isTrue(yield* missing(`${run.rootPath}/${run.runId}`))
        if (mode.startsWith("launch-started")) {
          assert.strictEqual(yield* Effect.promise(() => readFile(`${directory}/observed-native-exit`, "utf8")), "0")
          assert.isTrue(yield* missing(`${run.rootPath}/discarded-${run.runId}`))
          if (mode === "launch-started") {
            assert.strictEqual(record, undefined)
            assert.deepStrictEqual(yield* state.list(), [])
            assert.isTrue(yield* missing(`${run.rootPath}/retired-${run.runId}`))
          } else {
            assert.strictEqual(record?.phase, "RemovalRecorded")
            assert.strictEqual(yield* missing(`${run.rootPath}/retired-${run.runId}`), mode === "launch-started-after")
            if (record?.phase === "RemovalRecorded") {
              const recovered = yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
              assert.deepStrictEqual(recovered, [{ _tag: "Resolved", run, browserStatus: record.browserStatus }])
            }
          }
        } else {
          assert.strictEqual(record?.phase, mode === "launch-refused-discarded" ? "LaunchRequested" : "DiscardRecorded")
          assert.isFalse(record !== undefined && "browserStatus" in record)
          assert.strictEqual(yield* missing(`${run.rootPath}/discarded-${run.runId}`), mode === "launch-refused-after")
          assert.isTrue(yield* missing(`${run.rootPath}/retired-${run.runId}`))
          const recovered = yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
          assert.deepStrictEqual(recovered, [{ _tag: "Discarded", run }])
        }
        assert.deepStrictEqual(yield* state.list(), [])
        assert.isTrue(yield* missing(`${run.rootPath}/discarded-${run.runId}`))
        assert.isTrue(yield* missing(`${run.rootPath}/retired-${run.runId}`))
      }))
  )
}

for (const mode of ["created-discarded", "created-before", "created-after"] as const) {
  it.live.skipIf(!available)(
    `retains and recovers failed creation with ${mode} report loss`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-created-loss-`))
        const state = yield* StorageState.make({ directory })
        yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
        yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, mode, { mode: 0o600 }))
        let invoked = false
        const result = yield* Effect.exit(
          BrowserRun.use({
            ...options,
            ownerPath: fileURLToPath(new URL("./StorageStateFaultPeer.py", import.meta.url))
          }, () =>
            Effect.sync(() => {
              invoked = true
            })).pipe(
              Effect.provideService(StorageState.StorageState, state)
            )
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
          assert.strictEqual(retained?._tag === "BrowserRunRetainedError" ? retained.phase : undefined, "unstarted")
        }
        const run = yield* observedCreation(directory)
        const record = yield* state.get(run.runId)
        assert.strictEqual(record?.phase, mode === "created-discarded" ? "Reserved" : "DiscardRecorded")
        assert.isFalse(record !== undefined && "browserStatus" in record)
        assert.isTrue(yield* missing(`${run.rootPath}/${run.runId}`))
        assert.strictEqual(yield* missing(`${run.rootPath}/discarded-${run.runId}`), mode === "created-after")
        assert.isTrue(yield* missing(`${run.rootPath}/retired-${run.runId}`))
        const recovered = yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
        assert.deepStrictEqual(recovered, [{ _tag: "Discarded", run }])
        assert.deepStrictEqual(yield* state.list(), [])
        assert.isTrue(yield* missing(`${run.rootPath}/discarded-${run.runId}`))
      }))
  )
}

it.live.skipIf(!available)(
  "retains incomplete real construction and its original creation failure",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-created-partial-`))
      const state = yield* StorageState.make({ directory })
      yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
      yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, "created-partial", { mode: 0o600 }))
      let invoked = false
      const result = yield* Effect.exit(
        BrowserRun.use({
          ...options,
          ownerPath: fileURLToPath(new URL("./StorageStateFaultPeer.py", import.meta.url))
        }, () =>
          Effect.sync(() => {
            invoked = true
          })).pipe(
            Effect.provideService(StorageState.StorageState, state)
          )
      )
      assert.isTrue(Exit.isFailure(result))
      assert.isFalse(invoked)
      if (Exit.isFailure(result)) {
        assert.deepStrictEqual(result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error._tag), [
          "StorageOwnershipRetainedError",
          "BrowserRunRetainedError"
        ])
      }
      const run = yield* observedCreation(directory)
      assert.strictEqual((yield* state.get(run.runId))?.phase, "Reserved")
      assert.strictEqual(
        yield* Effect.promise(() => readFile(`${run.rootPath}/${run.runId}/profile/payload`, "utf8")),
        "protected incomplete construction"
      )
      assert.isTrue(yield* missing(`${run.rootPath}/discarded-${run.runId}`))
      const recovered = yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(recovered[0]?._tag, "Retained")
      assert.strictEqual((yield* state.get(run.runId))?.phase, "Reserved")
      assert.strictEqual(
        yield* Effect.promise(() => readFile(`${run.rootPath}/${run.runId}/profile/payload`, "utf8")),
        "protected incomplete construction"
      )
    }))
)

it.live.skipIf(!available)(
  "refuses unsafe unstarted permissions until explicit repair and recovery",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/browser-created-denied-`))
      const state = yield* StorageState.make({ directory })
      yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
      yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, "created-denied", { mode: 0o600 }))
      let invoked = false
      const result = yield* Effect.exit(
        BrowserRun.use({
          ...options,
          ownerPath: fileURLToPath(new URL("./StorageStateFaultPeer.py", import.meta.url))
        }, () =>
          Effect.sync(() => {
            invoked = true
          })).pipe(
            Effect.provideService(StorageState.StorageState, state)
          )
      )
      assert.isTrue(Exit.isFailure(result))
      assert.isFalse(invoked)
      if (Exit.isFailure(result)) {
        assert.deepStrictEqual(result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error._tag), [
          "StorageOwnershipRetainedError",
          "BrowserRunRetainedError"
        ])
      }
      const run = yield* observedCreation(directory)
      yield* Effect.gen(function*() {
        assert.strictEqual((yield* state.get(run.runId))?.phase, "Reserved")
        assert.isTrue(yield* missing(`${run.rootPath}/discarded-${run.runId}`))
        assert.strictEqual(
          yield* Effect.promise(() => readFile(`${run.rootPath}/${run.runId}/profile/payload`, "utf8")),
          "protected pending discard"
        )
      }).pipe(Effect.ensuring(Effect.promise(() => chmod(`${run.rootPath}/${run.runId}/profile`, 0o700))))
      const recovered = yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
      assert.deepStrictEqual(recovered, [{ _tag: "Discarded", run }])
      assert.deepStrictEqual(yield* state.list(), [])
      assert.isTrue(yield* missing(`${run.rootPath}/${run.runId}`))
      assert.isTrue(yield* missing(`${run.rootPath}/discarded-${run.runId}`))
    }))
)
