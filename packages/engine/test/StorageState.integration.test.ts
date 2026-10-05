// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import * as NodeBrowserOwner from "@xrio/driver/NodeBrowserOwner"
import * as NodeStorageOwnership from "@xrio/driver/NodeStorageOwnership"
import { Effect, Schema, Stream } from "effect"
import { execFile, spawn } from "node:child_process"
import { mkdtemp, stat, unlink, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import * as StorageState from "../src/StorageState.ts"

class StateFixtureUnavailable
  extends Schema.TaggedError<StateFixtureUnavailable>()("StateFixtureUnavailable", { reason: Schema.String })
{}

const ownerPath = process.env["XRIO_BROWSER_OWNER_PATH"] ?? ""
const writerPath = process.env["XRIO_OWNER_WRITER_PATH"] ?? ""
const fixtureRoot = process.env["XRIO_OWNER_FIXTURE_ROOT"]
const available = process.platform === "linux" && ownerPath !== "" && writerPath !== "" && fixtureRoot !== undefined

it.live.skipIf(!available)(
  "persists ownership and resolves real native removal before forgetting the Run",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/state-`))
      const state = yield* StorageState.make({ directory })
      const run = yield* state.reserve()
      yield* NodeStorageOwnership.execute({ ownerPath, request: { ...state.root, action: "initialize" } })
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
      assert.strictEqual(yield* state.retire(run.runId, ownerPath), 0)
      assert.deepStrictEqual(yield* state.list(), [])
      assert.strictEqual(
        yield* Effect.promise(() =>
          stat(`${run.rootPath}/${run.runId}`).then(
            () => "present",
            (failure: unknown) => failure instanceof Error && "code" in failure ? failure.code : "unknown"
          )
        ),
        "ENOENT"
      )
      assert.strictEqual(
        yield* Effect.promise(() =>
          stat(`${run.rootPath}/retired-${run.runId}`).then(() => "present", (error: unknown) =>
            error instanceof Error && "code" in error ? error.code : "unknown")
        ),
        "ENOENT"
      )
    }))
)

for (const mode of ["before", "after"]) {
  it.live.skipIf(!available)(
    `resumes durable removal after acknowledgment loss ${mode} native consumption`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/state-restart-`))
        const allocated = yield* Effect.scoped(Effect.gen(function*() {
          const state = yield* StorageState.make({ directory })
          const run = yield* state.reserve()
          yield* NodeStorageOwnership.execute({ ownerPath, request: { ...state.root, action: "initialize" } })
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
          yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
          yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, mode, { mode: 0o600 }))
          const peer = fileURLToPath(new URL("./StorageStateFaultPeer.py", import.meta.url))
          const error = yield* Effect.flip(state.retire(run.runId, peer))
          assert.strictEqual(error._tag, "StorageOwnershipRetainedError")
          assert.deepStrictEqual(yield* state.list(), [{ ...run, phase: "RemovalRecorded", browserStatus: 0 }])
          assert.strictEqual((yield* Effect.flip(state.requestLaunch(run.runId)))._tag, "StorageStateUnavailable")
          const proof = yield* Effect.promise(() =>
            stat(`${run.rootPath}/retired-${run.runId}`).then(
              () => "present",
              (failure: unknown) => failure instanceof Error && "code" in failure ? failure.code : "unknown"
            )
          )
          assert.strictEqual(proof, mode === "before" ? "present" : "ENOENT")
          return run
        }))
        const state = yield* StorageState.make({ directory })
        assert.deepStrictEqual(yield* state.list(), [{ ...allocated, phase: "RemovalRecorded", browserStatus: 0 }])
        assert.strictEqual(yield* state.retire(allocated.runId, ownerPath), 0)
        assert.deepStrictEqual(yield* state.list(), [])
      }))
  )
}

it.live.skipIf(!available || process.env["XRIO_STORAGE_STATE_FULL_FILESYSTEM"] !== "1")(
  "commits and resolves an existing obligation with its journal already allocated on a full filesystem",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/state-full-`))
      const allocated = yield* Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory })
        const run = yield* state.reserve()
        yield* NodeStorageOwnership.execute({ ownerPath, request: { ...state.root, action: "initialize" } })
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
        yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
        yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, "space", { mode: 0o600 }))
        const control = Effect.gen(function*() {
          const peer = fileURLToPath(new URL("./StorageStateFaultPeer.py", import.meta.url))
          assert.strictEqual(yield* state.retire(run.runId, peer), 0)
          assert.isAbove((yield* Effect.promise(() => stat(`${directory}/state-full`))).size, 0)
          assert.deepStrictEqual(yield* state.list(), [])
        })
        yield* control.pipe(
          Effect.ensuring(Effect.promise(() => unlink(`${directory}/state-full`).catch(() => undefined)))
        )
        return run
      }))
      const state = yield* StorageState.make({ directory })
      assert.deepStrictEqual(state.root, { rootId: allocated.rootId, rootPath: allocated.rootPath })
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

it.live.skipIf(!available)(
  "reopens durable launch intent after its exact caller is killed",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/state-killed-`))
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          spawn(process.execPath, [fileURLToPath(new URL("./StorageStateProcess.ts", import.meta.url)), directory], {
            env: {},
            stdio: ["ignore", "pipe", "ignore"]
          })
        ),
        (process) =>
          Effect.sync(() => {
            process.kill("SIGKILL")
          })
      )
      const output = yield* Effect.callback<string, StateFixtureUnavailable>((resume) => {
        let frame = ""
        child.stdout?.on("data", (chunk: Buffer) => {
          frame += chunk.toString("utf8")
          if (frame.includes("\n")) resume(Effect.succeed(frame))
        })
        child.once("error", () =>
          resume(Effect.fail(new StateFixtureUnavailable({ reason: "The owned state fixture did not start" }))))
        child.once("exit", () => {
          if (!frame.includes("\n")) {
            resume(Effect.fail(new StateFixtureUnavailable({ reason: "The state fixture exited before committing" })))
          }
        })
      }).pipe(Effect.timeout("10 seconds"))
      const recorded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(StorageState.Record), {
        onExcessProperty: "error"
      })(output)
      assert.strictEqual(recorded.phase, "LaunchRequested")
      const stopped = yield* Effect.callback<string | null>((resume) => {
        child.once("close", (_code, signal) =>
          resume(Effect.succeed(signal)))
        child.kill("SIGKILL")
      }).pipe(Effect.timeout("10 seconds"))
      assert.strictEqual(stopped, "SIGKILL")
      const state = yield* StorageState.make({ directory })
      assert.deepStrictEqual(yield* state.list(), [recorded])
      assert.deepStrictEqual(state.root, { rootId: recorded.rootId, rootPath: recorded.rootPath })
    }))
)

it.live.skipIf(!available)(
  "keeps native proof when kernel-denied SQLite writes prevent durable recording",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/state-write-denied-`))
      const allocated = yield* Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory })
        const run = yield* state.reserve()
        yield* NodeStorageOwnership.execute({ ownerPath, request: { ...state.root, action: "initialize" } })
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
      }))
      const peer = fileURLToPath(new URL("../../../tests/native/StorageStateWriteDenied.py", import.meta.url))
      const output = yield* Effect.callback<string, StateFixtureUnavailable>((resume) => {
        const child = execFile(peer, [directory, ownerPath, process.execPath], {
          env: {},
          timeout: 10_000,
          killSignal: "SIGKILL",
          maxBuffer: 4096
        }, (error, stdout) => {
          if (error === null) resume(Effect.succeed(stdout))
          else {resume(
              Effect.fail(
                new StateFixtureUnavailable({ reason: "The kernel-denied state fixture failed before reporting" })
              )
            )}
        })
        return Effect.sync(() => {
          child.kill("SIGKILL")
        })
      })
      const report = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Struct({ errorTag: Schema.Literal("StorageStateUnavailable") })),
        { onExcessProperty: "error" }
      )(output)
      assert.strictEqual(report.errorTag, "StorageStateUnavailable")
      assert.isAbove((yield* Effect.promise(() => stat(`${allocated.rootPath}/retired-${allocated.runId}`))).size, 0)
      const state = yield* StorageState.make({ directory })
      assert.deepStrictEqual(yield* state.list(), [{ ...allocated, phase: "LaunchRequested" }])
      assert.strictEqual(yield* state.retire(allocated.runId, ownerPath), 0)
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)
