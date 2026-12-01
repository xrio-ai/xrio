// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Context, Effect, FileSystem, Layer, Stream } from "effect"
import * as JobQueue from "../src/JobQueue.ts"
import * as Storage from "../src/Storage.ts"
import { links, Pages, start, Words } from "./JobQueueProcess.ts"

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

/** The lines that start with `word`, as a process printed them. */
const linesOf = (lines: ReadonlyArray<string>, word: string) => lines.filter((line) => line.startsWith(`${word} `))

/** The number of each event a process printed, in the order it printed them. */
const sequencesOf = (lines: ReadonlyArray<string>) => linesOf(lines, "event").map((line) => Number(line.split(" ")[1]))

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

  it.effect("finishes a growing job whose Engine was killed after an item added, each item ended once and every added item there, for a follower that goes on after the last event it saw", () =>
    Effect.gen(function*() {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()

      // The first Engine ends `root`, which adds `a`, `held` and `b`, and
      // `a`, which adds `c`. It is killed once `held` has added `c` and `d`
      // and waits, and its follower has printed `a`'s end, the job's second
      // event: no third comes before the kill, since `held` holds the one
      // item this Engine runs at a time.
      const before = yield* Effect.scoped(Effect.gen(function*() {
        const engine = yield* start(directory, ["grow", "root"])
        let holding = false
        let secondPrinted = false
        const lines = yield* engine.lines.pipe(
          Stream.takeUntil((line) => {
            holding ||= line === "holding held"
            secondPrinted ||= line.startsWith("event 2 ")
            return holding && secondPrinted
          }),
          Stream.runCollect
        )
        yield* engine.handle.kill({ killSignal: "SIGKILL" })
        return lines
      }))
      const job = jobOf(before)
      assert.deepStrictEqual(linesOf(before, "started"), ["started root 1", "started a 1", "started held 1"])
      const seen = sequencesOf(before)
      assert.deepStrictEqual(seen, [1, 2])

      // The next goes on after the last event the first printed.
      const after = yield* runToExit(directory, ["follow", job, "2"])
      assert.strictEqual(after.exit._tag, "Success")
      // `held` starts again once its lease runs out, and adds `d` again, its
      // first start's adds having died with its Engine; `c`, which both its
      // starts add, is the one `a` added.
      assert.sameMembers(linesOf(after.lines, "started"), [
        "started b 1",
        "started c 1",
        "started held 2",
        "started d 1",
        "started e 1"
      ])

      const queue = yield* openQueue(directory)
      const items = yield* everyItem(queue, Pages, job)
      assert.deepStrictEqual(
        items.map(({ input, status, attempts }) => ({ input, status, attempts })).toSorted((one, other) =>
          one.input.localeCompare(other.input)
        ),
        ["a", "b", "c", "d", "e", "held", "root"].map((input) => ({
          input,
          status: "succeeded",
          attempts: input === "held" ? 2 : 1
        }))
      )
      // Every page any page links to is there, each once.
      assert.sameMembers(
        [...new Set(items.flatMap((item) => [item.input, ...(links[item.input] ?? [])]))],
        items.map((item) => item.input)
      )

      // The second follower's events are the rest of the job's, each once,
      // in order: one end for each item left, then the job's end, last.
      const printed = [...linesOf(before, "event"), ...linesOf(after.lines, "event")]
      assert.deepStrictEqual(sequencesOf(after.lines), [3, 4, 5, 6, 7, 8])
      assert.strictEqual(printed.at(-1), "event 8 JobEnded")
      // Each item's end, by its page, with how many items it added: `held`'s
      // second start adds `d` alone, the job holding `c`; `c` adds `e`, the
      // job holding `a`.
      const inputAt = new Map(items.map((item) => [item.position, item.input]))
      const ends = printed.slice(0, -1).map((line) => line.split(" "))
      assert.isTrue(ends.every(([, , tag]) => tag === "ItemEnded"))
      assert.deepStrictEqual(
        ends.map(([, , , position, added]) => [inputAt.get(Number(position)), Number(added)]).toSorted((one, other) =>
          String(one[0]).localeCompare(String(other[0]))
        ),
        [["a", 1], ["b", 0], ["c", 1], ["d", 0], ["e", 0], ["held", 1], ["root", 3]]
      )
      assert.strictEqual((yield* queue.get(job)).status, "completed")
    }).pipe(Effect.scoped))

  it.effect("abandons an item that stopped every Engine that started it after it added, and adds none of its items", () =>
    Effect.gen(function*() {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      // `stopper` adds `s1` and `stop`; `stop` adds `lost` each time it runs,
      // then stops its Engine, three times, and the fourth Engine gives up on it.
      const runs = [yield* runToExit(directory, ["grow", "stopper"])]
      const job = jobOf(runs[0]?.lines ?? [])
      while (runs.length < 4) runs.push(yield* runToExit(directory, ["follow", job, "0"]))
      assert.deepStrictEqual(runs.flatMap(({ lines }) => linesOf(lines, "started")), [
        "started stopper 1",
        "started s1 1",
        "started stop 1",
        "started stop 2",
        "started stop 3"
      ])
      assert.deepStrictEqual(runs.map(({ exit }) => exit._tag), ["Failure", "Failure", "Failure", "Success"])

      const queue = yield* openQueue(directory)
      assert.deepStrictEqual(
        (yield* everyItem(queue, Pages, job)).map(({ input, status, attempts }) => [input, status, attempts]),
        [["stopper", "succeeded", 1], ["s1", "succeeded", 1], ["stop", "abandoned", 3]]
      )
      const events = yield* Stream.runCollect(queue.events(Pages, job))
      assert.deepStrictEqual(
        events.map((event) => event._tag === "ItemEnded" ? [event.position, event.added] : [event._tag]),
        [[0, 2], [1, undefined], [2, undefined], ["JobEnded"]]
      )
      assert.strictEqual((yield* queue.get(job)).status, "completed")
    }).pipe(Effect.scoped))
})
