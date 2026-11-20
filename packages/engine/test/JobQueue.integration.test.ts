// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Context, Effect, FileSystem, Layer, Stream } from "effect"
import * as JobQueue from "../src/JobQueue.ts"
import * as Storage from "../src/Storage.ts"
import { start, Words } from "./JobQueueProcess.ts"

/** Every item of a job, which the tests' jobs are few enough to read in one part. */
const everyItem = <Item, Result, Failure>(
  queue: JobQueue.JobQueue["Service"],
  kind: JobQueue.JobKind<Item, Result, Failure>,
  job: JobQueue.JobId
) => Effect.map(queue.items(kind, job, { limit: 1_000 }), (part) => part.items)

/** The job queue in `directory`, as an Engine without handlers sees it, open until the scope closes. */
const openQueue = (directory: string) =>
  JobQueue.layer({ handlers: [], concurrency: 1 }).pipe(
    Layer.provide(Storage.layer(directory)),
    Layer.build,
    Effect.map(Context.get(JobQueue.JobQueue))
  )

/** The id a process printed for its job. */
const jobOf = (lines: ReadonlyArray<string>) => JobQueue.JobId.make((lines[0] ?? "").replace(/^job /, ""))

/** Runs an Engine with `args` until it exits, by itself or killed, and gives the lines it printed and its exit. */
const runToExit = (directory: string, args: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const engine = yield* start(directory, args)
    const lines = yield* Stream.runCollect(engine.lines)
    return { lines, exit: yield* Effect.exit(engine.handle.exitCode) }
  }).pipe(Effect.scoped)

layer(NodeServices.layer, { excludeTestServices: true })("JobQueue, across Engines", (it) => {
  it.effect("finishes a job whose Engine was killed in the middle of an item, recording each item's outcome once", () =>
    Effect.gen(function*() {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()

      // The first Engine runs two items and is killed while the third runs.
      const before = yield* Effect.scoped(Effect.gen(function*() {
        const engine = yield* start(directory, ["submit", "one", "two", "held", "four"])
        const lines = yield* engine.lines.pipe(Stream.takeUntil((line) => line === "started held 1"), Stream.runCollect)
        yield* engine.handle.kill({ killSignal: "SIGKILL" })
        return lines
      }))
      const job = jobOf(before)
      assert.deepStrictEqual(before.slice(1), ["started one 1", "started two 1", "started held 1"])

      // The next runs the item left and takes up the killed one once its
      // lease runs out, in an order that depends on how soon it starts.
      const after = yield* runToExit(directory, ["resume", job])
      assert.sameMembers(after.lines.slice(1), ["started four 1", "started held 2"])
      assert.strictEqual(after.exit._tag, "Success")

      const queue = yield* openQueue(directory)
      assert.deepStrictEqual(
        (yield* everyItem(queue, Words, job)).map(({ input, status, attempts, outcome }) => ({
          input,
          status,
          attempts,
          outcome
        })),
        [
          { input: "one", status: "succeeded", attempts: 1, outcome: { _tag: "Succeeded", result: "ONE" } },
          { input: "two", status: "succeeded", attempts: 1, outcome: { _tag: "Succeeded", result: "TWO" } },
          { input: "held", status: "succeeded", attempts: 2, outcome: { _tag: "Succeeded", result: "HELD" } },
          { input: "four", status: "succeeded", attempts: 1, outcome: { _tag: "Succeeded", result: "FOUR" } }
        ]
      )
      // One event for each item, and one for the job, last.
      const events = yield* Stream.runCollect(queue.events(Words, job))
      assert.sameMembers(
        events.flatMap((event) => event._tag === "ItemEnded" ? [event.position] : []),
        [0, 1, 2, 3]
      )
      assert.deepStrictEqual(events.map((event) => event._tag), [
        "ItemEnded",
        "ItemEnded",
        "ItemEnded",
        "ItemEnded",
        "JobEnded"
      ])
      assert.deepStrictEqual(events.at(-1), { _tag: "JobEnded", sequence: 5, status: "completed" })
      assert.strictEqual((yield* queue.get(job)).status, "completed")
    }).pipe(Effect.scoped))

  it.effect("abandons an item that stopped every Engine that started it, and finishes the job", () =>
    Effect.gen(function*() {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const first = yield* runToExit(directory, ["submit", "one", "stop", "three"])
      const job = jobOf(first.lines)
      assert.deepStrictEqual(first.lines.slice(1), ["started one 1", "started stop 1"])
      assert.strictEqual(first.exit._tag, "Failure")

      // Two more Engines start it again and stop; the fourth gives up on it.
      // Whether one of them first runs the item left depends on how soon it
      // starts, before or after the lease runs out.
      const runs = [first]
      while (runs.length < 4) runs.push(yield* runToExit(directory, ["resume", job]))
      const started = runs.flatMap(({ lines }) => lines.slice(1))
      assert.sameMembers(started, [
        "started one 1",
        "started stop 1",
        "started stop 2",
        "started stop 3",
        "started three 1"
      ])
      assert.deepStrictEqual(runs.map(({ exit }) => exit._tag), ["Failure", "Failure", "Failure", "Success"])

      const queue = yield* openQueue(directory)
      const [one, stop, three] = yield* everyItem(queue, Words, job)
      assert.deepStrictEqual(one?.outcome, { _tag: "Succeeded", result: "ONE" })
      assert.deepStrictEqual(stop?.outcome, {
        _tag: "Abandoned",
        reason: "it started 3 times, and each time its lease ran out before it ended"
      })
      assert.deepStrictEqual(three?.outcome, { _tag: "Succeeded", result: "THREE" })
      assert.strictEqual((yield* queue.get(job)).status, "completed")
    }).pipe(Effect.scoped))
})
