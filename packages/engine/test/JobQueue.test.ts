// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import {
  Context,
  Deferred,
  type Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Ref,
  Schema,
  Scope,
  Stream
} from "effect"
import { MaxOpsBeforeYield } from "effect/Scheduler"
import * as SqlClient from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import * as JobQueue from "../src/JobQueue.ts"
import * as Storage from "../src/Storage.ts"

// Items are words: `fail <word>` fails with the word and `die` dies; any
// other word succeeds in capitals.
const Echo = JobQueue.makeKind("echo", {
  item: Schema.String,
  result: Schema.String,
  error: Schema.Struct({ word: Schema.String })
})

const echo = (word: string) =>
  word === "die"
    ? Effect.die(new Error("the handler broke"))
    : word.startsWith("fail ")
    ? Effect.fail({ word: word.slice("fail ".length) })
    : Effect.succeed(word.toUpperCase())

/**
 * A logger that counts the warnings logged with `message`, and a way to read
 * the count.
 */
const warningsOf = (message: string) => {
  let count = 0
  const logger = Logger.make(({ logLevel, message: logged }) => {
    if (logLevel === "Warn" && (Array.isArray(logged) ? logged[0] : logged) === message) count++
  })
  return { logger: Logger.layer([logger]), count: Effect.sync(() => count) }
}

/** Storage in memory, open until the scope closes. */
const memoryStorage = Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))

/** A job queue on `storage`, open until the scope closes. */
const openQueue = <R>(storage: Storage.Storage["Service"], options: JobQueue.JobQueueOptions<R>) =>
  JobQueue.layer(options).pipe(
    Layer.provide(Layer.succeed(Storage.Storage, storage)),
    Layer.build,
    Effect.map(Context.get(JobQueue.JobQueue))
  )

/** A job queue on a new database in memory that runs echo items, `concurrency` at once. */
const echoQueue = (concurrency = 1) =>
  Effect.flatMap(
    memoryStorage,
    (storage) => openQueue(storage, { handlers: [JobQueue.handle(Echo, echo)], concurrency })
  )

/** Every event of a job of echo items, until it ends. */
const eventsOf = (queue: JobQueue.JobQueue["Service"], job: JobQueue.JobId, after?: number) =>
  Stream.runCollect(queue.events(Echo, job, after === undefined ? undefined : { after }))

/** The items of a job of echo items, each as its status and outcome. */
const outcomesOf = (queue: JobQueue.JobQueue["Service"], job: JobQueue.JobId) =>
  Effect.map(queue.items(Echo, job), (items) => items.map(({ status, outcome }) => ({ status, outcome })))

/**
 * A handler of echo items that waits, for each, until the test lets it end,
 * and records which started and which were stopped.
 */
const heldHandler = Effect.gen(function*() {
  const started = yield* Ref.make<ReadonlyArray<string>>([])
  const stopped = yield* Ref.make<ReadonlyArray<string>>([])
  const releases = new Map<string, Deferred.Deferred<void>>()
  const releaseOf = (word: string) => {
    const existing = releases.get(word)
    if (existing !== undefined) return existing
    const created = Deferred.makeUnsafe<void>()
    releases.set(word, created)
    return created
  }
  const handler = JobQueue.handle(Echo, (word) =>
    Ref.update(started, (words) => [...words, word]).pipe(
      Effect.andThen(Deferred.await(releaseOf(word))),
      Effect.andThen(echo(word)),
      Effect.onInterrupt(() => Ref.update(stopped, (words) => [...words, word]))
    ))
  /** Waits until `word` has started `times` times in all. */
  const awaitStarted = (word: string, times = 1) =>
    Ref.get(started).pipe(
      Effect.repeat({ until: (words) => words.filter((each) => each === word).length >= times }),
      Effect.asVoid
    )
  return {
    handler,
    started: Ref.get(started),
    stopped: Ref.get(stopped),
    awaitStarted,
    release: (word: string) => Deferred.succeed(releaseOf(word), undefined)
  }
})

/** Moves the test clock on by `duration`, and lets what it wakes run. */
const later = (duration: Duration.Input) => TestClock.adjust(duration).pipe(Effect.andThen(Effect.yieldNow))

describe("JobQueue", () => {
  it.live("runs each item of a job once and records how it ended, with an event for each and one for the job", () =>
    Effect.gen(function*() {
      const queue = yield* echoQueue()
      const job = yield* queue.submit(Echo, ["one", "fail two", "three"])
      assert.deepStrictEqual(yield* eventsOf(queue, job), [
        { _tag: "ItemEnded", sequence: 1, position: 0, outcome: { _tag: "Succeeded", result: "ONE" } },
        { _tag: "ItemEnded", sequence: 2, position: 1, outcome: { _tag: "Failed", error: { word: "two" } } },
        { _tag: "ItemEnded", sequence: 3, position: 2, outcome: { _tag: "Succeeded", result: "THREE" } },
        { _tag: "JobEnded", sequence: 4, status: "completed" }
      ])
      assert.deepStrictEqual(yield* queue.items(Echo, job), [
        { position: 0, input: "one", status: "succeeded", attempts: 1, outcome: { _tag: "Succeeded", result: "ONE" } },
        {
          position: 1,
          input: "fail two",
          status: "failed",
          attempts: 1,
          outcome: { _tag: "Failed", error: { word: "two" } }
        },
        {
          position: 2,
          input: "three",
          status: "succeeded",
          attempts: 1,
          outcome: { _tag: "Succeeded", result: "THREE" }
        }
      ])
      assert.deepStrictEqual(yield* queue.inputs(Echo, job), ["one", "fail two", "three"])
    }).pipe(Effect.scoped))

  it.live("lists its jobs, oldest first, with where their items are", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const held = yield* heldHandler
      const queue = yield* openQueue(storage, { handlers: [held.handler], concurrency: 1 })
      const first = yield* queue.submit(Echo, ["one", "two", "fail three"])
      yield* held.release("one")
      yield* held.awaitStarted("two")
      const second = yield* queue.submit(Echo, [])
      const [running, empty] = yield* queue.list
      assert.strictEqual(running?.id, first)
      assert.strictEqual(running?.kind, "echo")
      assert.strictEqual(running?.status, "running")
      assert.isUndefined(running?.endedAt)
      assert.deepStrictEqual(running?.items, {
        total: 3,
        queued: 1,
        running: 1,
        succeeded: 1,
        failed: 0,
        abandoned: 0,
        cancelled: 0
      })
      // A job without items has nothing to wait for.
      assert.strictEqual(empty?.id, second)
      assert.strictEqual(empty?.status, "completed")
      assert.isDefined(empty?.endedAt)
      assert.strictEqual(empty?.items.total, 0)
      assert.deepStrictEqual(yield* eventsOf(queue, second), [{ _tag: "JobEnded", sequence: 1, status: "completed" }])

      yield* held.release("two")
      yield* held.release("fail three")
      yield* eventsOf(queue, first)
      const ended = yield* queue.get(first)
      assert.strictEqual(ended.status, "completed")
      assert.deepStrictEqual(ended.items, {
        total: 3,
        queued: 0,
        running: 0,
        succeeded: 2,
        failed: 1,
        abandoned: 0,
        cancelled: 0
      })
      assert.isTrue(ended.submittedAt.epochMilliseconds <= (ended.endedAt?.epochMilliseconds ?? 0))
    }).pipe(Effect.scoped))

  it.live("gives a job's events as they happen, and only those after the one a follower saw last", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const held = yield* heldHandler
      const queue = yield* openQueue(storage, { handlers: [held.handler], concurrency: 1 })
      const job = yield* queue.submit(Echo, ["one", "two"])
      const seen = yield* Ref.make<ReadonlyArray<number>>([])
      const follower = yield* queue.events(Echo, job).pipe(
        Stream.runForEach((event) => Ref.update(seen, (sequences) => [...sequences, event.sequence])),
        Effect.forkScoped
      )
      yield* held.release("one")
      // The follower sees the first item end while the second still runs.
      yield* Ref.get(seen).pipe(Effect.repeat({ until: (sequences) => sequences.length === 1 }))
      yield* held.awaitStarted("two")
      assert.deepStrictEqual(yield* Ref.get(seen), [1])
      yield* held.release("two")
      yield* Fiber.join(follower)
      assert.deepStrictEqual(yield* Ref.get(seen), [1, 2, 3])

      assert.deepStrictEqual((yield* eventsOf(queue, job, 1)).map((event) => event.sequence), [2, 3])
      // After the last, a job that ended has nothing more.
      assert.deepStrictEqual(yield* eventsOf(queue, job, 3), [])
    }).pipe(Effect.scoped))

  it.live("cancelling a job stops its running items, never starts the rest, and keeps what ended", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const held = yield* heldHandler
      const queue = yield* openQueue(storage, { handlers: [held.handler], concurrency: 1 })
      const job = yield* queue.submit(Echo, ["one", "two", "three"])
      yield* held.release("one")
      yield* held.awaitStarted("two")

      yield* queue.cancel(job)
      assert.deepStrictEqual(yield* eventsOf(queue, job), [
        { _tag: "ItemEnded", sequence: 1, position: 0, outcome: { _tag: "Succeeded", result: "ONE" } },
        { _tag: "JobEnded", sequence: 2, status: "cancelled" }
      ])
      assert.deepStrictEqual(yield* outcomesOf(queue, job), [
        { status: "succeeded", outcome: { _tag: "Succeeded", result: "ONE" } },
        { status: "cancelled", outcome: undefined },
        { status: "cancelled", outcome: undefined }
      ])
      yield* held.stopped.pipe(Effect.repeat({ until: (words) => words.length > 0 }))
      assert.deepStrictEqual(yield* held.stopped, ["two"])

      // Nothing of it runs afterwards, and cancelling it again changes nothing.
      const after = yield* queue.submit(Echo, ["four"])
      yield* held.release("four")
      yield* eventsOf(queue, after)
      assert.deepStrictEqual(yield* held.started, ["one", "two", "four"])
      yield* queue.cancel(job)
      const cancelled = yield* queue.get(job)
      assert.strictEqual(cancelled.status, "cancelled")
      assert.isDefined(cancelled.endedAt)
      assert.deepStrictEqual(cancelled.items, {
        total: 3,
        queued: 0,
        running: 0,
        succeeded: 1,
        failed: 0,
        abandoned: 0,
        cancelled: 2
      })
    }).pipe(Effect.scoped))

  it.live("leaves a job that ended as it was when it is cancelled", () =>
    Effect.gen(function*() {
      const queue = yield* echoQueue()
      const job = yield* queue.submit(Echo, ["one"])
      const events = yield* eventsOf(queue, job)
      yield* queue.cancel(job)
      assert.strictEqual((yield* queue.get(job)).status, "completed")
      assert.deepStrictEqual(yield* eventsOf(queue, job), events)
    }).pipe(Effect.scoped))

  it.live("finds no job by an id it never gave, or as a kind other than its own", () =>
    Effect.gen(function*() {
      const queue = yield* echoQueue()
      const unknown = JobQueue.JobId.make("no such job")
      assert.deepStrictEqual(yield* Effect.flip(queue.get(unknown)), new JobQueue.JobNotFound({ job: unknown }))
      assert.deepStrictEqual(yield* Effect.flip(queue.cancel(unknown)), new JobQueue.JobNotFound({ job: unknown }))

      const job = yield* queue.submit(Echo, ["one"])
      const Other = JobQueue.makeKind("other", { item: Schema.String, result: Schema.String, error: Schema.String })
      assert.deepStrictEqual(yield* Effect.flip(queue.items(Other, job)), new JobQueue.JobNotFound({ job }))
      assert.deepStrictEqual(
        yield* Effect.flip(Stream.runCollect(queue.events(Other, job))),
        new JobQueue.JobNotFound({ job })
      )
    }).pipe(Effect.scoped))

  it.live("abandons an item whose handler dies, and goes on with the others", () =>
    Effect.gen(function*() {
      const queue = yield* echoQueue()
      const job = yield* queue.submit(Echo, ["one", "die", "three"])
      yield* eventsOf(queue, job)
      const [first, died, third] = yield* outcomesOf(queue, job)
      assert.deepStrictEqual(first, { status: "succeeded", outcome: { _tag: "Succeeded", result: "ONE" } })
      assert.strictEqual(died?.status, "abandoned")
      assert.strictEqual(died?.outcome?._tag, "Abandoned")
      // Its message alone: the stack, with the machine's paths, goes to the log.
      assert.strictEqual(died?.outcome?._tag === "Abandoned" ? died.outcome.reason : "", "it died: the handler broke")
      assert.deepStrictEqual(third, { status: "succeeded", outcome: { _tag: "Succeeded", result: "THREE" } })
      assert.strictEqual((yield* queue.get(job)).status, "completed")
    }).pipe(Effect.scoped))

  it.live("abandons an item whose input no longer reads as its kind's item", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // A later Engine's echo items are numbers.
      const Numbers = JobQueue.makeKind("echo", { item: Schema.Finite, result: Schema.Finite, error: Schema.String })
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Numbers, (number) => Effect.succeed(number * 2))],
        concurrency: 1
      })
      const job = yield* queue.submit(Echo, ["one"])
      const [ended] = yield* Stream.runCollect(queue.events(Numbers, job))
      assert.strictEqual(ended?._tag, "ItemEnded")
      const outcome = ended?._tag === "ItemEnded" ? ended.outcome : undefined
      assert.strictEqual(outcome?._tag, "Abandoned")
      assert.include(outcome?._tag === "Abandoned" ? outcome.reason : "", "no longer reads as an item of kind echo")
    }).pipe(Effect.scoped))

  it.live("runs as many items at once as its concurrency, across jobs", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const held = yield* heldHandler
      const queue = yield* openQueue(storage, { handlers: [held.handler], concurrency: 2 })
      const first = yield* queue.submit(Echo, ["one", "two"])
      const second = yield* queue.submit(Echo, ["three"])
      yield* held.awaitStarted("two")
      // Given time to start a third, it does not.
      yield* Effect.sleep("50 millis")
      assert.deepStrictEqual(yield* held.started, ["one", "two"])
      yield* held.release("one")
      yield* held.awaitStarted("three")
      yield* Effect.forEach(["two", "three"], held.release)
      yield* eventsOf(queue, first)
      yield* eventsOf(queue, second)
    }).pipe(Effect.scoped))

  it.live("leaves the items of a kind it has no handler for queued, for an Engine that has one", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const job = yield* Effect.scoped(Effect.gen(function*() {
        const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 1 })
        const submitted = yield* queue.submit(Echo, ["one"])
        yield* Effect.sleep("50 millis")
        assert.strictEqual((yield* queue.get(submitted)).items.queued, 1)
        return submitted
      }))
      const queue = yield* openQueue(storage, { handlers: [JobQueue.handle(Echo, echo)], concurrency: 1 })
      yield* eventsOf(queue, job)
      assert.deepStrictEqual(yield* outcomesOf(queue, job), [
        { status: "succeeded", outcome: { _tag: "Succeeded", result: "ONE" } }
      ])
    }).pipe(Effect.scoped))

  it.live("hands its running items back when it closes, and the next queue runs them at once, counting one start", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const held = yield* heldHandler
      const job = yield* Effect.scoped(Effect.gen(function*() {
        // A lease long enough that only the hand-back can explain a quick start.
        const queue = yield* openQueue(storage, { handlers: [held.handler], concurrency: 1, lease: "1 hour" })
        const submitted = yield* queue.submit(Echo, ["one", "two"])
        yield* held.release("one")
        yield* held.awaitStarted("two")
        return submitted
      }))
      assert.deepStrictEqual(yield* held.stopped, ["two"])
      const queue = yield* openQueue(storage, { handlers: [held.handler], concurrency: 1, lease: "1 hour" })
      yield* held.awaitStarted("two", 2)
      yield* held.release("two")
      yield* eventsOf(queue, job).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(
        (yield* queue.items(Echo, job)).map(({ status, attempts }) => ({ status, attempts })),
        [{ status: "succeeded", attempts: 1 }, { status: "succeeded", attempts: 1 }]
      )
    }).pipe(Effect.scoped))

  it.live("gives a follower that starts as its job ends every event of it", () =>
    Effect.gen(function*() {
      const queue = yield* echoQueue()
      // While the queue runs these, one after another, the follower of each
      // starts, and a small yield budget (`MaxOpsBeforeYield`, below)
      // interleaves its reads with the job ending. The budget counts
      // operations, not time, so the schedule is the same on every run, and a
      // few jobs are enough: a follower that read its job's status after its
      // events missed one job's events in every run of ten.
      const jobs = yield* Effect.forEach(Array.from({ length: 10 }), () => queue.submit(Echo, ["one"]))
      for (const job of jobs) {
        assert.deepStrictEqual((yield* eventsOf(queue, job)).map((event) => event._tag), ["ItemEnded", "JobEnded"])
      }
    }).pipe(Effect.provideService(MaxOpsBeforeYield, 10), Effect.scoped))

  it.live("stops an item cancelled as soon as it starts, without waiting for its lease's renewal", () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const stopped = yield* Deferred.make<void>()
      const storage = yield* memoryStorage
      const queue = yield* openQueue(storage, {
        handlers: [
          JobQueue.handle(Echo, () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))
            ))
        ],
        concurrency: 1,
        lease: "1 hour"
      })
      const job = yield* queue.submit(Echo, ["one"])
      yield* Deferred.await(started)
      yield* queue.cancel(job)
      yield* Deferred.await(stopped).pipe(Effect.timeout("2 seconds"))
    }).pipe(Effect.scoped))

  it.live("goes on running items after a transaction of the queue fails to commit", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // A deferred foreign key that recording `break`'s first start breaks,
      // which SQLite reports only when the transaction commits.
      yield* storage.sql`PRAGMA foreign_keys = ON`
      yield* storage.sql`CREATE TABLE parents (id TEXT PRIMARY KEY)`
      yield* storage.sql`CREATE TABLE children (
        parent TEXT REFERENCES parents (id) DEFERRABLE INITIALLY DEFERRED
      )`
      yield* storage.sql`CREATE TRIGGER break_commit AFTER UPDATE OF status ON job_items
        WHEN NEW.input = '"break"' AND NEW.status = 'succeeded' AND NEW.attempts = 1
        BEGIN INSERT INTO children (parent) VALUES ('missing'); END`
      const warnings = warningsOf("The job queue could not run its items")
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 1,
        lease: "300 millis"
      }).pipe(Effect.provide(warnings.logger))
      const broken = yield* queue.submit(Echo, ["break"])
      // Its record failed to commit, and the item loop went on: the item runs
      // again once its lease runs out, and its second record commits.
      yield* warnings.count.pipe(Effect.repeat({ until: (count) => count > 0 }), Effect.timeout("4 seconds"))
      const after = yield* queue.submit(Echo, ["one"])
      yield* eventsOf(queue, after).pipe(Effect.timeout("4 seconds"))
      yield* eventsOf(queue, broken).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(
        (yield* queue.items(Echo, broken)).map(({ status, attempts }) => ({ status, attempts })),
        [{ status: "succeeded", attempts: 2 }]
      )
    }).pipe(Effect.scoped))

  it.live("waits a second between failed reads of other Engines' changes", () =>
    Effect.gen(function*() {
      const warnings = warningsOf("The job queue could not look for other Engines' changes")
      const storageScope = yield* Scope.make()
      const storage = yield* memoryStorage.pipe(Scope.provide(storageScope))
      // Closed before the queue opens, so that every read it makes fails.
      yield* Scope.close(storageScope, Exit.void)
      yield* openQueue<never>(storage, { handlers: [], concurrency: 1 }).pipe(Effect.provide(warnings.logger))
      yield* Effect.sleep("500 millis")
      const count = yield* warnings.count
      assert.isAtLeast(count, 1)
      assert.isAtMost(count, 2)
    }).pipe(Effect.scoped))

  it.effect("keeps a job for keepEndedFor once it has ended, then removes it with its items and events", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // No handlers, so that a job with items runs until it is cancelled.
      const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 1, keepEndedFor: "1 minute" })
      const rowsOf = (job: JobQueue.JobId) =>
        Effect.map(
          storage.sql<{ readonly items: number; readonly events: number }>`SELECT
            (SELECT COUNT(*) FROM job_items WHERE job_id = ${job}) AS items,
            (SELECT COUNT(*) FROM job_events WHERE job_id = ${job}) AS events`,
          ([counts]) => counts
        )
      const ended = yield* queue.submit(Echo, [])
      const running = yield* queue.submit(Echo, ["one", "two"])
      const summary = yield* queue.get(ended)
      assert.strictEqual(summary.expiresAt?.epochMilliseconds, (summary.endedAt?.epochMilliseconds ?? 0) + 60_000)
      assert.isUndefined((yield* queue.get(running)).expiresAt)

      // The queue looks for what it no longer keeps once a minute, from its start.
      yield* later("59 seconds")
      assert.strictEqual((yield* queue.get(ended)).status, "completed")
      yield* later("2 seconds")
      assert.strictEqual((yield* Effect.flip(queue.get(ended)))._tag, "JobNotFound")
      // A job still running is kept, however long ago it was submitted.
      assert.strictEqual((yield* queue.get(running)).status, "running")

      yield* queue.cancel(running)
      assert.deepStrictEqual(yield* rowsOf(running), { items: 2, events: 1 })
      yield* later("2 minutes")
      assert.deepStrictEqual(yield* queue.list, [])
      assert.deepStrictEqual(yield* rowsOf(running), { items: 0, events: 0 })
      assert.strictEqual((yield* Effect.flip(Stream.runCollect(queue.events(Echo, running))))._tag, "JobNotFound")
    }).pipe(Effect.scoped))

  it.effect("keeps a job for the time it was given as it ended, whatever another Engine's setting", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const keeping = yield* openQueue<never>(storage, { handlers: [], concurrency: 1, keepEndedFor: "10 minutes" })
      // Another Engine on the same database, which keeps the jobs it ends
      // for a minute, as one set otherwise would.
      const brief = yield* openQueue<never>(storage, { handlers: [], concurrency: 0, keepEndedFor: "1 minute" })
      const job = yield* keeping.submit(Echo, [])
      const expiresAt = (yield* keeping.get(job)).expiresAt
      assert.deepStrictEqual((yield* brief.get(job)).expiresAt, expiresAt)

      yield* later("2 minutes")
      assert.strictEqual((yield* brief.get(job)).status, "completed")
      yield* later("9 minutes")
      assert.strictEqual((yield* Effect.flip(brief.get(job)))._tag, "JobNotFound")
    }).pipe(Effect.scoped))

  it.effect("gives a job that ended before its database had expiries 7 days from its end", () =>
    Effect.gen(function*() {
      // A database at the version before the step that gives jobs their
      // expiry, with a job that ended then.
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 3))
      yield* storage.sql`INSERT INTO jobs (id, kind, status, submitted_at, ended_at)
        VALUES ('old', 'echo', 'completed', 1000, 2000)`
      yield* Storage.migrate(Storage.migrations).pipe(Effect.provideService(SqlClient.SqlClient, storage.sql))
      const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 0, keepEndedFor: "1 minute" })
      const summary = yield* queue.get(JobQueue.JobId.make("old"))
      assert.strictEqual(summary.expiresAt?.epochMilliseconds, 2000 + 7 * 24 * 60 * 60 * 1_000)
    }).pipe(Effect.scoped))
})

/** Storage in `directory`, on its own connection, open until the scope closes. */
const diskStorage = (directory: string) =>
  Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))

layer(NodeServices.layer, { excludeTestServices: true })("JobQueue, two Engines on one state directory", (it) => {
  it.effect("runs a job one submits and the other follows, each seeing what the other changed", () =>
    Effect.gen(function*() {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      // Opened first and idle, so that only the other's submitting can wake it.
      const running = yield* openQueue(yield* diskStorage(directory), {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 1
      })
      const submitting = yield* openQueue<never>(yield* diskStorage(directory), { handlers: [], concurrency: 1 })
      const job = yield* submitting.submit(Echo, ["one", "two"])
      const events = yield* eventsOf(submitting, job).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(events.map((event) => event._tag), ["ItemEnded", "ItemEnded", "JobEnded"])
      assert.strictEqual((yield* running.get(job)).status, "completed")
    }).pipe(Effect.scoped))
})
