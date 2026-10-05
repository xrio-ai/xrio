// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Schema, Stream } from "effect"
import { mkdtemp, readFile, stat } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import * as NodeBrowserOwner from "../src/NodeBrowserOwner.ts"
import * as NodeStorageOwnership from "../src/NodeStorageOwnership.ts"
import { recordDiscard, recordRemoval } from "./StorageRemovalFixture.ts"

const ownerPath = process.env["XRIO_BROWSER_OWNER_PATH"]
const writerPath = process.env["XRIO_OWNER_WRITER_PATH"]
const fixtureRoot = process.env["XRIO_OWNER_FIXTURE_ROOT"]
const peerPath = fileURLToPath(new URL("./StorageProtocolPeer.py", import.meta.url))
const available = process.platform === "linux" && ownerPath !== undefined && writerPath !== undefined &&
  fixtureRoot !== undefined

const started = Effect.fn("NodeStorageOwnershipTest.started")(function*(path: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const exists = yield* Effect.promise(() => stat(path).then(() => true, () => false))
    if (exists) return
    yield* Effect.sleep("10 millis")
  }
  assert.fail("The OS peer did not acknowledge its mutation")
})

it.live.skipIf(!available)(
  "passes literal arguments and excludes the caller environment",
  () =>
    Effect.gen(function*() {
      const home = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/storage-peer-`))
      const rootPath = `${home}/literal $HOME; $(command) `
      const previous = process.env["XRIO_STORAGE_TEST_PRIVATE"]
      process.env["XRIO_STORAGE_TEST_PRIVATE"] = "fixture-only"
      try {
        assert.deepStrictEqual(
          yield* NodeStorageOwnership.execute({
            ownerPath: peerPath,
            request: { action: "initialize", rootId: "0".repeat(32), rootPath }
          }),
          { outcome: "initialized" }
        )
      } finally {
        if (previous === undefined) delete process.env["XRIO_STORAGE_TEST_PRIVATE"]
        else process.env["XRIO_STORAGE_TEST_PRIVATE"] = previous
      }
      const marker = yield* Effect.promise(() => readFile(`${rootPath}/started`, "utf8"))
      const report = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
        arguments: Schema.Array(Schema.String),
        privateValue: Schema.Null
      })))(marker)
      assert.deepStrictEqual(report.arguments, ["--storage-root", "initialize", "0".repeat(32), rootPath])
    })
)

for (const mode of ["malformed", "oversized", "stderr-overflow", "lost-report", "wrong-exit", "retained", "timeout"]) {
  it.live.skipIf(!available)(
    `retains an OS protocol fault after the peer mutation: ${mode}`,
    () =>
      Effect.gen(function*() {
        const home = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/storage-peer-`))
        const rootPath = `${home}/${mode}`
        const error = yield* NodeStorageOwnership.execute({
          ownerPath: peerPath,
          request: { action: "initialize", rootId: "0".repeat(32), rootPath },
          timeoutMillis: mode === "timeout" ? 250 : 5_000
        }).pipe(Effect.flip)
        assert.strictEqual(error._tag, "StorageOwnershipRetainedError")
        if (error._tag === "StorageOwnershipRetainedError") {
          assert.strictEqual(error.errno, mode === "retained" ? 13 : undefined)
        }
        yield* started(`${rootPath}/started`)
      })
  )
}

it.live.skipIf(!available)(
  "cancellation cannot admit an already mutated command as success",
  () =>
    Effect.gen(function*() {
      const home = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/storage-peer-`))
      const rootPath = `${home}/cancel`
      const waiting = yield* NodeStorageOwnership.execute({
        ownerPath: peerPath,
        request: { action: "initialize", rootId: "0".repeat(32), rootPath }
      }).pipe(Effect.forkScoped)
      yield* started(`${rootPath}/started`)
      yield* Fiber.interrupt(waiting)
      const cancelled = yield* Fiber.await(waiting)
      assert.isTrue(Exit.isFailure(cancelled))
      assert.isAbove((yield* Effect.promise(() => stat(`${rootPath}/started`))).size, 0)
      const frame = yield* Effect.promise(() => readFile(`${rootPath}/started`, "utf8"))
      const peer = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({ pid: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })) })
        )
      )(frame)
      // This is an owned process-liveness control, not storage deletion proof.
      const alive = yield* Effect.sync(() => {
        try {
          process.kill(peer.pid, 0)
          return true
        } catch (error) {
          return !(error instanceof Error && "code" in error && error.code === "ESRCH")
        }
      })
      assert.isFalse(alive, "The SIGTERM-resistant command survived caller cancellation")
    })
)

it.live.skipIf(!available)(
  "real native commands construct, protect and retire one writer-owned Run",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const home = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/storage-node-`))
      const root = { rootId: "0123456789abcdef0123456789abcdef", rootPath: `${home}/storage` }
      const run = { ...root, runId: "a".repeat(32) }
      const command = Effect.fn("NodeStorageOwnershipTest.command")((
        request: typeof NodeStorageOwnership.CommandOptions.Type["request"]
      ) => NodeStorageOwnership.execute({ ownerPath: ownerPath ?? "", request }))
      assert.deepStrictEqual(yield* command({ ...root, action: "initialize" }), { outcome: "initialized" })
      assert.deepStrictEqual(yield* command({ ...root, action: "check-root" }), { outcome: "owned" })
      assert.deepStrictEqual(yield* command({ ...run, action: "create-run" }), { outcome: "created" })
      assert.deepStrictEqual(yield* command({ ...run, action: "check-run" }), { outcome: "owned" })
      const unstarted = yield* command({ ...run, action: "check-completed-run" }).pipe(Effect.flip)
      assert.strictEqual(unstarted._tag, "StorageOwnershipRetainedError")
      if (unstarted._tag === "StorageOwnershipRetainedError") assert.isAbove(unstarted.errno ?? 0, 0)
      const marker = `${root.rootPath}/${run.runId}/profile/native-marker`
      const owner = yield* NodeBrowserOwner.launch({
        ownerPath: ownerPath ?? "",
        executablePath: writerPath ?? "",
        arguments: [marker],
        environment: {},
        ownedRun: run
      })
      const acknowledgement = yield* owner.events.pipe(Stream.take(1), Stream.runCollect)
      assert.strictEqual(new TextDecoder().decode(acknowledgement[0]), "R")
      const completion = yield* owner.completion.pipe(Effect.timeout("10 seconds"))
      assert.strictEqual(completion.browserStatus, 0)
      assert.isAbove((yield* Effect.promise(() => readFile(marker))).length, 0)
      assert.deepStrictEqual(yield* command({ ...run, action: "check-completed-run" }), {
        outcome: "completed",
        browserStatus: 0
      })
      assert.deepStrictEqual(yield* command({ ...run, action: "remove-run" }), { outcome: "removed", browserStatus: 0 })
      const proof = `${root.rootPath}/retired-${run.runId}`
      assert.isAbove((yield* Effect.promise(() => stat(proof))).size, 0)
      // This outside-Run fixture record supplies the caller prerequisite, not a
      // production journal or permission to infer completion from missing proof.
      const recorded = yield* recordRemoval(home, run, 0)
      assert.deepStrictEqual(yield* command({ ...run, action: "acknowledge-run" }), { outcome: "acknowledged" })
      assert.deepStrictEqual(yield* command({ ...run, action: "acknowledge-run" }), { outcome: "acknowledged" })
      assert.strictEqual(yield* Effect.promise(() => readFile(`${home}/removed-${run.runId}`, "utf8")), recorded)
      const gone = yield* Effect.promise(async () => {
        try {
          await stat(proof)
          return "present"
        } catch (error) {
          return error instanceof Error && "code" in error ? error.code : "unknown"
        }
      })
      assert.strictEqual(gone, "ENOENT")
    }))
)

it.live.skipIf(!available)(
  "real native commands discard an unstarted Run without browser status",
  () =>
    Effect.gen(function*() {
      const home = yield* Effect.promise(() => mkdtemp(`${fixtureRoot}/storage-discard-`))
      const root = { rootId: "0123456789abcdef0123456789abcdef", rootPath: `${home}/storage` }
      const run = { ...root, runId: "b".repeat(32) }
      const command = Effect.fn("NodeStorageOwnershipTest.discardCommand")((
        request: typeof NodeStorageOwnership.CommandOptions.Type["request"]
      ) => NodeStorageOwnership.execute({ ownerPath: ownerPath ?? "", request }))
      yield* command({ ...root, action: "initialize" })
      yield* command({ ...run, action: "create-run" })
      assert.deepStrictEqual(yield* command({ ...run, action: "discard-run" }), { outcome: "discarded" })
      const recorded = yield* recordDiscard(home, run)
      assert.deepStrictEqual(yield* command({ ...run, action: "discard-run" }), { outcome: "discarded" })
      assert.deepStrictEqual(yield* command({ ...run, action: "acknowledge-discard" }), {
        outcome: "discard-acknowledged"
      })
      assert.deepStrictEqual(yield* command({ ...run, action: "acknowledge-discard" }), {
        outcome: "discard-acknowledged"
      })
      assert.strictEqual(
        yield* Effect.promise(() => readFile(`${home}/discard-observed-${run.runId}`, "utf8")),
        recorded
      )
      const gone = yield* Effect.promise(() =>
        stat(`${root.rootPath}/discarded-${run.runId}`).then(() => false, () => true)
      )
      assert.isTrue(gone)
    })
)
