// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import * as NodeBrowserOwner from "@xrio/driver/NodeBrowserOwner"
import * as NodeStorageOwnership from "@xrio/driver/NodeStorageOwnership"
import { Effect, Fiber, Schema, Stream } from "effect"
import { spawn } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import * as BrowserRun from "../src/BrowserRun.ts"
import * as StorageRecovery from "../src/StorageRecovery.ts"
import * as StorageState from "../src/StorageState.ts"

const ownerPath = process.env["XRIO_BROWSER_OWNER_PATH"] ?? ""
const writerPath = process.env["XRIO_OWNER_WRITER_PATH"] ?? ""
const fixtureRoot = process.env["XRIO_OWNER_FIXTURE_ROOT"]
const available = process.platform === "linux" && ownerPath !== "" && writerPath !== "" && fixtureRoot !== undefined
const recover = StorageRecovery.run({ ownerPath })
const completed = Effect.fn("StorageRecoveryTest.completed")(function*(state: StorageState.StorageState["Service"]) {
  const run = yield* state.reserve()
  yield* NodeStorageOwnership.execute({ ownerPath, request: { ...run, action: "create-run" } })
  yield* state.requestLaunch(run.runId)
  const owner = yield* NodeBrowserOwner.launch({
    ownerPath,
    executablePath: writerPath,
    arguments: [`${run.rootPath}/${run.runId}/profile/marker`],
    environment: {},
    ownedRun: run
  })
  const acknowledged = yield* owner.events.pipe(Stream.take(1), Stream.runCollect)
  assert.strictEqual(new TextDecoder().decode(acknowledged[0]), "R")
  assert.strictEqual((yield* owner.completion).browserStatus, 0)
  return run
})
const missing = (path: string) =>
  Effect.promise(() =>
    stat(path).then(
      () => false,
      (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT"
    )
  )

it.live.skipIf(!available)(
  "admits an empty Root and recovers completed ownership after caller reopen",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/recovery-completed-`))
      const run = yield* Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory })
        assert.deepStrictEqual(yield* recover.pipe(Effect.provideService(StorageState.StorageState, state)), [])
        return yield* completed(state)
      }))
      const state = yield* StorageState.make({ directory })
      const outcomes = yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
      assert.deepStrictEqual(outcomes, [{ _tag: "Resolved", run, browserStatus: 0 }])
      assert.deepStrictEqual(yield* state.list(), [])
      assert.isTrue(yield* missing(`${run.rootPath}/${run.runId}`))
      assert.isTrue(yield* missing(`${run.rootPath}/retired-${run.runId}`))
    }))
)

it.live.skipIf(!available)(
  "discards positively admitted unstarted Runs while recovering completed native writers",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/recovery-mixed-`))
      const state = yield* StorageState.make({ directory })
      yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
      const reserved = yield* state.reserve()
      const intended = yield* state.reserve()
      for (const run of [reserved, intended]) {
        yield* NodeStorageOwnership.execute({ ownerPath, request: { ...run, action: "create-run" } })
        yield* Effect.promise(() =>
          writeFile(`${run.rootPath}/${run.runId}/profile/keep`, "owned residue", { mode: 0o600 })
        )
      }
      yield* state.requestLaunch(intended.runId)
      const done = yield* completed(state)
      yield* Effect.promise(() => writeFile(`${state.root.rootPath}/unowned-data`, "unrelated", { mode: 0o600 }))
      const outcomes = yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(outcomes.length, 3)
      assert.deepStrictEqual(outcomes.find((outcome) => outcome._tag === "Resolved"), {
        _tag: "Resolved",
        run: done,
        browserStatus: 0
      })
      const discarded = outcomes.filter((outcome) => outcome._tag === "Discarded")
      assert.strictEqual(discarded.length, 2)
      for (const run of [reserved, intended]) {
        assert.deepStrictEqual(discarded.find((outcome) => outcome.run.runId === run.runId), {
          _tag: "Discarded",
          run
        })
        assert.isTrue(yield* missing(`${run.rootPath}/${run.runId}`))
        assert.isTrue(yield* missing(`${run.rootPath}/discarded-${run.runId}`))
      }
      assert.deepStrictEqual(yield* state.list(), [])
      assert.strictEqual(
        yield* Effect.promise(() => readFile(`${state.root.rootPath}/unowned-data`, "utf8")),
        "unrelated"
      )
    }))
)

for (const partial of [false, true]) {
  it.live.skipIf(!available)(
    `retains unproven allocation ${partial ? "with unknown partial payload" : "without a native Run"}`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/recovery-unknown-`))
        const state = yield* StorageState.make({ directory })
        yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
        const run = yield* state.reserve()
        if (partial) {
          yield* Effect.promise(() => mkdir(`${run.rootPath}/${run.runId}/profile`, { mode: 0o700, recursive: true }))
          yield* Effect.promise(() =>
            writeFile(`${run.rootPath}/${run.runId}/profile/keep`, "unknown allocation", { mode: 0o600 })
          )
        }
        assert.deepStrictEqual(yield* recover.pipe(Effect.provideService(StorageState.StorageState, state)), [{
          _tag: "Retained",
          record: { ...run, phase: "Reserved" },
          errorTag: "StorageOwnershipRetainedError"
        }])
        assert.deepStrictEqual(yield* state.get(run.runId), { ...run, phase: "Reserved" })
        if (partial) {
          assert.strictEqual(
            yield* Effect.promise(() => readFile(`${run.rootPath}/${run.runId}/profile/keep`, "utf8")),
            "unknown allocation"
          )
        } else assert.isTrue(yield* missing(`${run.rootPath}/${run.runId}`))
      }))
  )
}

for (const mode of ["before", "after"]) {
  it.live.skipIf(!available)(
    `recovers status-free recorded discard after acknowledgment report loss ${mode}`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/recovery-discard-ack-`))
        const run = yield* Effect.scoped(Effect.gen(function*() {
          const state = yield* StorageState.make({ directory })
          yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
          const allocated = yield* state.reserve()
          yield* NodeStorageOwnership.execute({ ownerPath, request: { ...allocated, action: "create-run" } })
          yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
          yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, mode, { mode: 0o600 }))
          const peer = fileURLToPath(new URL("./StorageStateFaultPeer.py", import.meta.url))
          assert.deepStrictEqual(
            yield* StorageRecovery.run({ ownerPath: peer }).pipe(
              Effect.provideService(StorageState.StorageState, state)
            ),
            [{
              _tag: "Retained",
              record: { ...allocated, phase: "DiscardRecorded" },
              errorTag: "StorageOwnershipRetainedError"
            }]
          )
          return allocated
        }))
        const state = yield* StorageState.make({ directory })
        assert.deepStrictEqual(yield* recover.pipe(Effect.provideService(StorageState.StorageState, state)), [{
          _tag: "Discarded",
          run
        }])
        assert.deepStrictEqual(yield* state.list(), [])
      }))
  )
}

it.live.skipIf(!available)(
  "refuses a missing Root with retained obligations without replacing it",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/recovery-missing-root-`))
      const state = yield* StorageState.make({ directory })
      const run = yield* state.reserve()
      const error = yield* recover.pipe(Effect.provideService(StorageState.StorageState, state), Effect.flip)
      assert.strictEqual(error._tag, "StorageOwnershipRetainedError")
      assert.deepStrictEqual(yield* state.list(), [{ ...run, phase: "Reserved" }])
      assert.isTrue(yield* missing(state.root.rootPath))
    }))
)

it.live.skipIf(!available)(
  "refuses unmarked existing Root data even when the journal is empty",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/recovery-unmarked-`))
      const state = yield* StorageState.make({ directory })
      yield* Effect.promise(() => mkdir(state.root.rootPath, { mode: 0o700 }))
      yield* Effect.promise(() => writeFile(`${state.root.rootPath}/unowned-data`, "unrelated", { mode: 0o600 }))
      const error = yield* recover.pipe(Effect.provideService(StorageState.StorageState, state), Effect.flip)
      assert.strictEqual(error._tag, "StorageOwnershipRetainedError")
      assert.strictEqual(
        yield* Effect.promise(() => readFile(`${state.root.rootPath}/unowned-data`, "utf8")),
        "unrelated"
      )
      assert.deepStrictEqual(yield* state.list(), [])
      assert.isTrue(yield* missing(`${state.root.rootPath}/root`))
    }))
)

for (const mode of ["before", "after"]) {
  it.live.skipIf(!available)(
    `retries recorded acknowledgment after report loss ${mode} consumption`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/recovery-ack-`))
        const run = yield* Effect.scoped(Effect.gen(function*() {
          const state = yield* StorageState.make({ directory })
          yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
          const allocated = yield* completed(state)
          yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
          yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, mode, { mode: 0o600 }))
          const peer = fileURLToPath(new URL("./StorageStateFaultPeer.py", import.meta.url))
          assert.deepStrictEqual(
            yield* StorageRecovery.run({ ownerPath: peer }).pipe(
              Effect.provideService(StorageState.StorageState, state)
            ),
            [{
              _tag: "Retained",
              record: { ...allocated, phase: "RemovalRecorded", browserStatus: 0 },
              errorTag: "StorageOwnershipRetainedError"
            }]
          )
          return allocated
        }))
        const state = yield* StorageState.make({ directory })
        assert.deepStrictEqual(yield* state.list(), [{ ...run, phase: "RemovalRecorded", browserStatus: 0 }])
        assert.deepStrictEqual(yield* recover.pipe(Effect.provideService(StorageState.StorageState, state)), [
          { _tag: "Resolved", run, browserStatus: 0 }
        ])
        assert.deepStrictEqual(yield* state.list(), [])
      }))
  )
}

const browserPath = process.env["XRIO_BROWSER_PATH"] ?? ""
const browserVersion = process.env["XRIO_BROWSER_VERSION"] ?? ""
const browserOptions = {
  ownerPath,
  browser: {
    executablePath: browserPath,
    headless: true,
    screen: { width: 1920, height: 1080 },
    webRtcPolicy: "disable_non_proxied_udp",
    environment: { LANG: "C" }
  }
} satisfies typeof BrowserRun.Options.Type
class RecoveryFixtureUnavailable extends Schema.TaggedError<RecoveryFixtureUnavailable>()(
  "RecoveryFixtureUnavailable",
  { reason: Schema.String }
) {}

it.live.skipIf(!available || browserPath === "")(
  "protects an active actual Browser while reporting its retained Run",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/recovery-active-`))
      const state = yield* StorageState.make({ directory })
      const result = yield* BrowserRun.use(browserOptions, (browser) =>
        Effect.gen(function*() {
          const records = yield* state.list()
          assert.strictEqual(records.length, 1)
          const record = records[0]
          if (record === undefined) {
            return yield* new RecoveryFixtureUnavailable({ reason: "The active Browser has no ownership record" })
          }
          const outcomes = yield* recover
          assert.strictEqual(outcomes.length, 1)
          assert.deepStrictEqual(outcomes[0], {
            _tag: "Retained",
            record,
            errorTag: "StorageOwnershipRetainedError"
          })
          assert.strictEqual(
            (yield* browser.connection.send("Browser.getVersion", {})).product,
            `Chrome/${browserVersion}`
          )
          assert.deepStrictEqual(yield* state.list(), records)
          return "live Browser protected"
        })).pipe(Effect.provideService(StorageState.StorageState, state))
      assert.strictEqual(result.browserStatus, 0)
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

it.live.skipIf(!available || browserPath === "")(
  "recovers actual BrowserRun ownership after exact caller SIGKILL",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/recovery-caller-kill-`))
      const script = fileURLToPath(new URL("./StorageRecoveryProcess.ts", import.meta.url))
      const child = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            spawn(process.execPath, [script, directory, ownerPath, browserPath], {
              env: { LANG: "C" },
              stdio: ["ignore", "pipe", "pipe"]
            }),
          catch: () => new RecoveryFixtureUnavailable({ reason: "The owned Browser caller could not start" })
        }),
        (processOwner) =>
          Effect.callback<void>((resume) => {
            if (processOwner.exitCode !== null || processOwner.signalCode !== null) {
              resume(Effect.void)
              return Effect.void
            }
            processOwner.once("close", () => resume(Effect.void))
            processOwner.kill("SIGKILL")
            return Effect.void
          }).pipe(Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.void }))
      )
      child.stderr.resume()
      yield* Effect.callback<void, RecoveryFixtureUnavailable>((resume) => {
        let frame = ""
        child.stdout.on("data", (bytes: Buffer) => {
          frame += bytes.toString("utf8")
          if (frame === "BROWSER_READY\n") resume(Effect.void)
          else if (frame.length > 32 || frame.includes("\n")) {
            resume(Effect.fail(new RecoveryFixtureUnavailable({ reason: "Invalid Browser readiness frame" })))
          }
        })
        child.once(
          "error",
          () => resume(Effect.fail(new RecoveryFixtureUnavailable({ reason: "The Browser caller failed" })))
        )
        child.once("exit", () => {
          if (frame !== "BROWSER_READY\n") {
            resume(
              Effect.fail(new RecoveryFixtureUnavailable({ reason: "The Browser caller exited before readiness" }))
            )
          }
        })
      }).pipe(Effect.timeout("10 seconds"))
      const signal = yield* Effect.callback<string | null>((resume) => {
        child.once("close", (_code, observedSignal) => resume(Effect.succeed(observedSignal)))
        child.kill("SIGKILL")
      }).pipe(Effect.timeout("10 seconds"))
      assert.strictEqual(signal, "SIGKILL")
      const state = yield* StorageState.make({ directory })
      const records = yield* state.list()
      assert.strictEqual(records.length, 1)
      assert.strictEqual(records[0]?.phase, "LaunchRequested")
      let outcomes = yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
      for (let attempt = 0; attempt < 200 && outcomes[0]?._tag === "Retained"; attempt++) {
        yield* Effect.sleep("25 millis")
        outcomes = yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
      }
      assert.strictEqual(outcomes[0]?._tag, "Resolved")
      assert.deepStrictEqual(yield* state.list(), [])
      const run = records[0]
      assert.isDefined(run)
      if (run !== undefined) {
        assert.isTrue(yield* missing(`${run.rootPath}/${run.runId}`))
        assert.isTrue(yield* missing(`${run.rootPath}/retired-${run.runId}`))
      }
    }))
)

it.live.skipIf(!available)(
  "recovers other Runs and later retries a real partial deletion failure",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/recovery-deletion-`))
      const state = yield* StorageState.make({ directory })
      yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
      const blocked = yield* completed(state)
      const done = yield* completed(state)
      const locked = `${blocked.rootPath}/${blocked.runId}/profile/locked`
      yield* Effect.promise(() => mkdir(locked, { mode: 0o700 }))
      yield* Effect.promise(() => writeFile(`${locked}/keep`, "recoverable", { mode: 0o600 }))
      yield* Effect.promise(() => chmod(locked, 0o500))
      const outcomes = yield* recover.pipe(
        Effect.provideService(StorageState.StorageState, state),
        Effect.ensuring(Effect.promise(() => chmod(locked, 0o700)))
      )
      assert.deepStrictEqual(outcomes.find((outcome) => outcome._tag === "Resolved"), {
        _tag: "Resolved",
        run: done,
        browserStatus: 0
      })
      assert.deepStrictEqual(outcomes.find((outcome) => outcome._tag === "Retained"), {
        _tag: "Retained",
        record: { ...blocked, phase: "LaunchRequested" },
        errorTag: "StorageOwnershipRetainedError"
      })
      assert.strictEqual(yield* Effect.promise(() => readFile(`${locked}/keep`, "utf8")), "recoverable")
      assert.isFalse(yield* missing(`${blocked.rootPath}/retired-${blocked.runId}`))
      assert.deepStrictEqual(yield* recover.pipe(Effect.provideService(StorageState.StorageState, state)), [
        { _tag: "Resolved", run: blocked, browserStatus: 0 }
      ])
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

it.live.skipIf(!available)(
  "preserves the actual winner when recovery and retirement share a snapshot",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/recovery-race-`))
      const state = yield* StorageState.make({ directory })
      yield* recover.pipe(Effect.provideService(StorageState.StorageState, state))
      const run = yield* completed(state)
      yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
      const peer = fileURLToPath(new URL("./StorageRecoveryRacePeer.py", import.meta.url))
      const recovery = yield* StorageRecovery.run({ ownerPath: peer }).pipe(
        Effect.provideService(StorageState.StorageState, state),
        Effect.forkChild
      )
      for (let attempt = 0; attempt < 200 && (yield* missing(`${directory}/admission-started`)); attempt++) {
        yield* Effect.sleep("25 millis")
      }
      assert.isFalse(yield* missing(`${directory}/admission-started`))
      const resolution = yield* state.retire(run.runId, ownerPath).pipe(Effect.result, Effect.forkChild)
      yield* Effect.yieldNow
      yield* Effect.promise(() => writeFile(`${directory}/admission-resume`, "resume", { mode: 0o600 }))
      const resolved = yield* Fiber.join(resolution)
      const outcomes = yield* Fiber.join(recovery)
      if (resolved._tag === "Success") {
        assert.strictEqual(resolved.success, 0)
        assert.deepStrictEqual(outcomes, [{ _tag: "ResolvedElsewhere", run }])
      } else {
        assert.strictEqual(resolved.failure._tag, "StorageStateUnavailable")
        assert.deepStrictEqual(outcomes, [{ _tag: "Resolved", run, browserStatus: 0 }])
      }
      assert.deepStrictEqual(yield* state.list(), [])
      assert.isTrue(yield* missing(`${run.rootPath}/${run.runId}`))
      assert.isTrue(yield* missing(`${run.rootPath}/retired-${run.runId}`))
    }))
)
