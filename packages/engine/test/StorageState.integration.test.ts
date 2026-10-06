// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import * as NodeBrowserOwner from "@xrio/driver/NodeBrowserOwner"
import * as NodeStorageOwnership from "@xrio/driver/NodeStorageOwnership"
import { Effect, Exit, Fiber, Schema, Stream } from "effect"
import { execFile, spawn } from "node:child_process"
import { mkdtemp, readFile, stat, unlink, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import * as StorageState from "../src/StorageState.ts"
import * as Version1Fixture from "./StorageStateVersion1Fixture.ts"

class StateFixtureUnavailable
  extends Schema.TaggedError<StateFixtureUnavailable>()("StateFixtureUnavailable", { reason: Schema.String })
{}

const ownerPath = process.env["XRIO_BROWSER_OWNER_PATH"] ?? ""
const writerPath = process.env["XRIO_OWNER_WRITER_PATH"] ?? ""
const fixtureRoot = process.env["XRIO_OWNER_FIXTURE_ROOT"]
const available = process.platform === "linux" && ownerPath !== "" && writerPath !== "" && fixtureRoot !== undefined

it.live.skipIf(!available)(
  "joins overlapping real native removals through the same State service",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/state-concurrent-`))
      const state = yield* StorageState.make({ directory })
      yield* NodeStorageOwnership.execute({ ownerPath, request: { ...state.root, action: "initialize" } })
      const runs = []
      for (let index = 0; index < 2; index++) {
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
        yield* owner.events.pipe(Stream.take(1), Stream.runCollect)
        assert.strictEqual((yield* owner.completion).browserStatus, 0)
        runs.push(run)
      }
      const first = runs[0]
      const second = runs[1]
      if (first === undefined || second === undefined) return yield* Effect.die("Two completed Runs were required")
      // A real payload keeps the first native Root lock held after retirement
      // proof publication, so the second removal reaches that same authority.
      yield* Effect.forEach(Array.from({ length: 20_000 }, (_, index) => index), (index) =>
        Effect.promise(() =>
          writeFile(`${first.rootPath}/${first.runId}/profile/item-${index}`, "", { mode: 0o600 })
        ), { concurrency: 64 })
      const firstRemoval = yield* state.retire(first.runId, ownerPath).pipe(Effect.exit, Effect.forkChild)
      yield* Effect.gen(function*() {
        while (true) {
          const published = yield* Effect.promise(() =>
            stat(`${first.rootPath}/retired-${first.runId}`).then(() =>
              true, () => false)
          )
          if (published) return
          yield* Effect.sleep("1 millis")
        }
      }).pipe(Effect.timeout("5 seconds"))
      const secondRemoval = yield* Effect.exit(state.retire(second.runId, ownerPath))
      const firstResult = yield* Fiber.join(firstRemoval)
      // Resolve a failed overlap before reporting its captured outcome, so a
      // regression failure still joins native work and leaves no fixture debt.
      if (Exit.isFailure(secondRemoval)) yield* state.retire(second.runId, ownerPath)
      assert.isTrue(Exit.isSuccess(firstResult))
      assert.isTrue(Exit.isSuccess(secondRemoval), JSON.stringify(secondRemoval))
      assert.deepStrictEqual(yield* state.list(), [])
      return undefined
    }))
)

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

for (const phase of ["Reserved", "LaunchRequested"] as const) {
  it.live.skipIf(!available)(
    `records and resolves real status-free discard from ${phase}`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/state-discard-`))
        const state = yield* StorageState.make({ directory })
        const run = yield* state.reserve()
        yield* NodeStorageOwnership.execute({ ownerPath, request: { ...state.root, action: "initialize" } })
        yield* NodeStorageOwnership.execute({ ownerPath, request: { ...run, action: "create-run" } })
        if (phase === "LaunchRequested") yield* state.requestLaunch(run.runId)
        yield* Effect.promise(() =>
          writeFile(`${run.rootPath}/${run.runId}/profile/payload`, "unstarted", { mode: 0o600 })
        )
        assert.strictEqual(yield* state.discard(run.runId, ownerPath), undefined)
        assert.strictEqual(yield* state.get(run.runId), undefined)
        assert.deepStrictEqual(yield* state.list(), [])
        for (const path of [`${run.rootPath}/${run.runId}`, `${run.rootPath}/discarded-${run.runId}`]) {
          assert.strictEqual(
            yield* Effect.promise(() =>
              stat(path).then(
                () => "present",
                (error: unknown) => error instanceof Error && "code" in error ? error.code : "unknown"
              )
            ),
            "ENOENT"
          )
        }
        assert.strictEqual((yield* Effect.flip(state.discard(run.runId, ownerPath)))._tag, "StorageStateUnavailable")
      }))
  )
}

it.live.skipIf(!available)(
  "protects active and completed real writers from unstarted discard",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/state-discard-writer-`))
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
      const readiness = yield* owner.events.pipe(Stream.take(1), Stream.runCollect)
      assert.strictEqual(new TextDecoder().decode(readiness[0]), "R")
      assert.strictEqual(
        (yield* Effect.flip(state.discard(run.runId, ownerPath)))._tag,
        "StorageOwnershipRetainedError"
      )
      assert.deepStrictEqual(yield* state.get(run.runId), { ...run, phase: "LaunchRequested" })
      assert.strictEqual((yield* owner.completion).browserStatus, 0)
      assert.strictEqual(
        (yield* Effect.flip(state.discard(run.runId, ownerPath)))._tag,
        "StorageOwnershipRetainedError"
      )
      assert.strictEqual(yield* state.retire(run.runId, ownerPath), 0)
    }))
)

it.live.skipIf(!available)(
  "retains native discard proof when kernel-denied SQLite pages prevent recording",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/state-discard-write-denied-`))
      const run = yield* Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory })
        const reserved = yield* state.reserve()
        yield* NodeStorageOwnership.execute({ ownerPath, request: { ...state.root, action: "initialize" } })
        yield* NodeStorageOwnership.execute({ ownerPath, request: { ...reserved, action: "create-run" } })
        return reserved
      }))
      const peer = fileURLToPath(new URL("../../../tests/native/StorageStateWriteDenied.py", import.meta.url))
      const output = yield* Effect.callback<string, StateFixtureUnavailable>((resume) => {
        const child = execFile(peer, [directory, ownerPath, process.execPath, "discard"], {
          env: {},
          timeout: 10_000,
          killSignal: "SIGKILL",
          maxBuffer: 4096
        }, (error, stdout) =>
          error === null
            ? resume(Effect.succeed(stdout))
            : resume(Effect.fail(new StateFixtureUnavailable({ reason: "The denied discard caller did not report" }))))
        return Effect.sync(() => child.kill("SIGKILL"))
      })
      assert.deepStrictEqual(
        yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ errorTag: Schema.Literal("StorageStateUnavailable") })),
          { onExcessProperty: "error" }
        )(output),
        { errorTag: "StorageStateUnavailable" }
      )
      assert.isAbove(
        (yield* Effect.promise(() => stat(`${run.rootPath}/discarded-${run.runId}`))).size,
        0
      )
      const state = yield* StorageState.make({ directory })
      assert.deepStrictEqual(yield* state.list(), [{ ...run, phase: "Reserved" }])
      assert.strictEqual(yield* state.discard(run.runId, ownerPath), undefined)
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

it.live.skipIf(!available)(
  "retains every legacy obligation when kernel-denied pages abort explicit migration",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/state-migration-write-denied-`))
      const fixture = yield* Version1Fixture.create(directory, [
        { runId: "1".repeat(32), phase: "Reserved", browserStatus: null },
        { runId: "2".repeat(32), phase: "LaunchRequested", browserStatus: null },
        { runId: "3".repeat(32), phase: "RemovalRecorded", browserStatus: 9 * 256 }
      ])
      const peer = fileURLToPath(new URL("../../../tests/native/StorageStateWriteDenied.py", import.meta.url))
      const output = yield* Effect.callback<string, StateFixtureUnavailable>((resume) => {
        const child = execFile(peer, [directory, ownerPath, process.execPath, "migrate"], {
          env: {},
          timeout: 10_000,
          killSignal: "SIGKILL",
          maxBuffer: 4096
        }, (error, stdout) =>
          error === null
            ? resume(Effect.succeed(stdout))
            : resume(
              Effect.fail(new StateFixtureUnavailable({ reason: "The denied migration caller did not report" }))
            ))
        return Effect.sync(() => child.kill("SIGKILL"))
      })
      assert.deepStrictEqual(
        yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ errorTag: Schema.Literal("StorageStateUnavailable") })),
          { onExcessProperty: "error" }
        )(output),
        { errorTag: "StorageStateUnavailable" }
      )
      assert.strictEqual((yield* Effect.flip(StorageState.make({ directory })))._tag, "StorageStateUnavailable")
      const state = yield* StorageState.make({ directory, migration: "Version1" })
      assert.deepStrictEqual(state.root, fixture.root)
      assert.deepStrictEqual(yield* state.list(), fixture.records)
    }))
)

it.live.skipIf(!available)(
  "migrates legacy obligations without changing native payload or either removal authority",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/state-migration-native-`))
      const fixture = yield* Version1Fixture.create(directory, [
        { runId: "1".repeat(32), phase: "Reserved", browserStatus: null },
        { runId: "2".repeat(32), phase: "LaunchRequested", browserStatus: null },
        { runId: "3".repeat(32), phase: "RemovalRecorded", browserStatus: 0 }
      ])
      yield* NodeStorageOwnership.execute({ ownerPath, request: { ...fixture.root, action: "initialize" } })
      for (const record of fixture.records) {
        const ownedRun = { rootId: record.rootId, rootPath: record.rootPath, runId: record.runId }
        yield* NodeStorageOwnership.execute({ ownerPath, request: { ...ownedRun, action: "create-run" } })
        if (record.phase !== "Reserved") {
          const owner = yield* NodeBrowserOwner.launch({
            ownerPath,
            executablePath: writerPath,
            arguments: [`${record.rootPath}/${record.runId}/profile/marker`],
            environment: {},
            ownedRun
          })
          const readiness = yield* owner.events.pipe(Stream.take(1), Stream.runCollect)
          assert.strictEqual(new TextDecoder().decode(readiness[0]), "R")
          assert.strictEqual((yield* owner.completion).browserStatus, 0)
        }
        if (record.phase === "RemovalRecorded") {
          const removed = yield* NodeStorageOwnership.execute({
            ownerPath,
            request: { ...ownedRun, action: "remove-run" }
          })
          assert.deepStrictEqual(removed, { outcome: "removed", browserStatus: 0 })
        }
      }
      const paths = [
        `${fixture.root.rootPath}/root`,
        `${fixture.root.rootPath}/${"1".repeat(32)}/identity`,
        `${fixture.root.rootPath}/${"1".repeat(32)}/owner`,
        `${fixture.root.rootPath}/${"2".repeat(32)}/profile/marker`,
        `${fixture.root.rootPath}/${"2".repeat(32)}/writers-stopped`,
        `${fixture.root.rootPath}/retired-${"3".repeat(32)}`
      ]
      const before = yield* Effect.forEach(paths, (path) =>
        Effect.promise(async () => {
          const identity = await stat(path)
          return { path, device: identity.dev, inode: identity.ino, bytes: await readFile(path) }
        }))
      const state = yield* StorageState.make({ directory, migration: "Version1" })
      assert.deepStrictEqual(state.root, fixture.root)
      assert.deepStrictEqual(yield* state.list(), fixture.records)
      for (const expected of before) {
        const identity = yield* Effect.promise(() => stat(expected.path))
        assert.strictEqual(identity.dev, expected.device)
        assert.strictEqual(identity.ino, expected.inode)
        assert.deepStrictEqual(yield* Effect.promise(() => readFile(expected.path)), expected.bytes)
      }
      assert.strictEqual(yield* state.discard("1".repeat(32), ownerPath), undefined)
      assert.strictEqual(yield* state.retire("2".repeat(32), ownerPath), 0)
      assert.strictEqual(yield* state.retire("3".repeat(32), ownerPath), 0)
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

it.live.skipIf(!available)(
  "contains an actual early-exit migration child without sending a raw parent PID signal",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/state-migration-early-exit-`))
      yield* Version1Fixture.create(directory, [])
      const peer = fileURLToPath(new URL("../../../tests/native/StorageStateInterruptedEarlyExit.py", import.meta.url))
      const output = yield* Effect.callback<string, StateFixtureUnavailable>((resume) => {
        const child = execFile(
          peer,
          [directory],
          { env: {}, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 4096 },
          (error, stdout) =>
            error === null ?
              resume(Effect.succeed(stdout))
              : resume(Effect.fail(new StateFixtureUnavailable({ reason: "The early-exit control did not report" })))
        )
        return Effect.sync(() => child.kill("SIGKILL"))
      })
      assert.deepStrictEqual(
        yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({
            rawParentSignalObserved: Schema.Boolean,
            expectedEarlyExit: Schema.Boolean
          })),
          { onExcessProperty: "error" }
        )(output),
        { rawParentSignalObserved: false, expectedEarlyExit: true }
      )
    }))
)

it.live.skipIf(!available)(
  "cold-recovers explicit migration after exact caller SIGKILL during an identified database page write",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/state-migration-killed-`))
      const fixture = yield* Version1Fixture.create(directory, [
        { runId: "1".repeat(32), phase: "Reserved", browserStatus: null },
        { runId: "2".repeat(32), phase: "LaunchRequested", browserStatus: null },
        { runId: "3".repeat(32), phase: "RemovalRecorded", browserStatus: 9 * 256 }
      ])
      const peer = fileURLToPath(new URL("../../../tests/native/StorageStateInterrupted.py", import.meta.url))
      const output = yield* Effect.callback<string, StateFixtureUnavailable>((resume) => {
        const child = execFile(peer, [directory, process.execPath], {
          env: {},
          timeout: 15_000,
          killSignal: "SIGKILL",
          maxBuffer: 4096
        }, (error, stdout) =>
          error === null
            ? resume(Effect.succeed(stdout))
            : resume(Effect.fail(new StateFixtureUnavailable({ reason: "The interrupted migration did not report" }))))
        return Effect.sync(() => child.kill("SIGKILL"))
      })
      assert.deepStrictEqual(
        yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({
            signal: Schema.Literal("SIGKILL"),
            identifiedDatabasePageWritten: Schema.Literal(true)
          })),
          { onExcessProperty: "error" }
        )(output),
        {
          signal: "SIGKILL",
          identifiedDatabasePageWritten: true
        }
      )
      const state = yield* StorageState.make({ directory, migration: "Version1" })
      assert.deepStrictEqual(state.root, fixture.root)
      assert.deepStrictEqual(yield* state.list(), fixture.records)
    }))
)

for (const mode of ["before", "after", "discarded"]) {
  it.live.skipIf(!available)(
    `resumes status-free caller progress after report loss ${mode}`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/state-discard-restart-`))
        const run = yield* Effect.scoped(Effect.gen(function*() {
          const state = yield* StorageState.make({ directory })
          const allocated = yield* state.reserve()
          yield* NodeStorageOwnership.execute({ ownerPath, request: { ...state.root, action: "initialize" } })
          yield* NodeStorageOwnership.execute({ ownerPath, request: { ...allocated, action: "create-run" } })
          yield* Effect.promise(() => writeFile(`${directory}/native-owner`, ownerPath, { mode: 0o600 }))
          yield* Effect.promise(() => writeFile(`${directory}/acknowledgment-fault`, mode, { mode: 0o600 }))
          const peer = fileURLToPath(new URL("./StorageStateFaultPeer.py", import.meta.url))
          assert.strictEqual(
            (yield* Effect.flip(state.discard(allocated.runId, peer)))._tag,
            "StorageOwnershipRetainedError"
          )
          const expected: StorageState.Record = {
            ...allocated,
            phase: mode === "discarded" ? "Reserved" : "DiscardRecorded"
          }
          assert.deepStrictEqual(yield* state.get(allocated.runId), expected)
          assert.deepStrictEqual(yield* state.list(), [expected])
          if (mode !== "discarded") {
            assert.strictEqual(
              (yield* Effect.flip(state.requestLaunch(allocated.runId)))._tag,
              "StorageStateUnavailable"
            )
            assert.strictEqual(
              (yield* Effect.flip(state.retire(allocated.runId, ownerPath)))._tag,
              "StorageStateUnavailable"
            )
          }
          assert.strictEqual(
            yield* Effect.promise(() =>
              stat(`${allocated.rootPath}/discarded-${allocated.runId}`).then(
                () => "present",
                (error: unknown) => error instanceof Error && "code" in error ? error.code : "unknown"
              )
            ),
            mode === "after" ? "ENOENT" : "present"
          )
          return allocated
        }))
        const state = yield* StorageState.make({ directory })
        assert.strictEqual(yield* state.discard(run.runId, ownerPath), undefined)
        assert.deepStrictEqual(yield* state.list(), [])
      }))
  )
}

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
