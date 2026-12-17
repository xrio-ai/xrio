// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Path,
  Ref,
  References,
  Schedule,
  Schema,
  SchemaTransformation,
  Scope,
  Stream,
  Tracer
} from "effect"
import { MaxOpsBeforeYield } from "effect/Scheduler"
import * as SqlClient from "effect/sql/SqlClient"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { TestClock } from "effect/testing"
import { statSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { maxBatchPageRequestBytes, maxBatchPageResultBytes } from "xrio-contract"
import * as JobQueue from "../src/JobQueue.ts"
import * as Monotonic from "../src/Monotonic.ts"
import * as Politeness from "../src/Politeness.ts"
import { maxSiteBytes, Site } from "../src/Site.ts"
import * as Stopwatch from "../src/Stopwatch.ts"
import * as Storage from "../src/Storage.ts"
import { assertRefusedForNewer, errorsLogged, findNewer, migrateAsNewer, readAsNewer, refusal } from "./NewerEngine.ts"
import { newStateDirectory } from "./Paths.ts"
import { capRoomAt, floorFor, roomUnderCap, setRoom } from "./SmallDisk.ts"
import { hour, steppedBy } from "./WallClock.ts"

/** `count` positions from `first` on. */
const positionsFrom = (first: number, count: number) => Array.from({ length: count }, (_, index) => first + index)

/** Every item of a job, which the tests' jobs are few enough to read in one part. */
const everyItem = <Item, Result, Failure>(
  queue: JobQueue.JobQueue["Service"],
  kind: JobQueue.JobKind<Item, Result, Failure>,
  job: JobQueue.JobId
) => Effect.map(queue.items(kind, job, { limit: 1_000 }), (part) => part.items)

// Items are words: `fail <word>` fails with the word and `die` dies; any
// other word succeeds in capitals.
const Echo = JobQueue.makeKind("echo", {
  item: Schema.String,
  result: Schema.String,
  error: Schema.Struct({ word: Schema.String })
})

// Items of an object whose field may be null, each ending at once: for a path into an item that is not a string.
const Nullable = JobQueue.makeKind("nullable", {
  item: Schema.Struct({ field: Schema.NullOr(Schema.String) }),
  result: Schema.String,
  error: Schema.String
})

const echo = (word: string) =>
  word === "die"
    ? Effect.die(new Error("the handler broke"))
    : word.startsWith("fail ")
    ? Effect.fail({ word: word.slice("fail ".length) })
    : Effect.succeed(word.toUpperCase())

/**
 * A logger of the warnings logged with `message`, as a logger and as a
 * Layer: how many there were, the reason of the error each carries, and
 * each one's annotations.
 */
const warningsOf = (message: string) => {
  const reasons: Array<string> = []
  const annotations: Array<Readonly<Record<string, unknown>>> = []
  const logger = Logger.make(({ cause, fiber, logLevel, message: logged }) => {
    if (logLevel !== "Warn" || (Array.isArray(logged) ? logged[0] : logged) !== message) return
    annotations.push(fiber.getRef(References.CurrentLogAnnotations))
    // The error, logged beside the message or as its cause.
    const error = Array.isArray(logged) ? logged.find((part) => part instanceof JobQueue.JobQueueFailed) : undefined
    const failure = error ?? Cause.squash(cause)
    reasons.push(failure instanceof JobQueue.JobQueueFailed ? failure.reason : Cause.pretty(cause))
  })
  return {
    logger,
    layer: Logger.layer([logger]),
    reasons: Effect.sync(() => [...reasons]),
    annotations: Effect.sync(() => [...annotations]),
    count: Effect.sync(() => reasons.length)
  }
}

/** A logger of the info lines logged with `message`, as a Layer, and how many there were. */
const infoOf = (message: string) => {
  let count = 0
  const logger = Logger.make(({ logLevel, message: logged }) => {
    if (logLevel === "Info" && (Array.isArray(logged) ? logged[0] : logged) === message) count++
  })
  return { logger, layer: Logger.layer([logger]), count: Effect.sync(() => count) }
}

/** The tags of `job`'s events, a job of `Sited` items, until one `until` takes. */
const tagsOfSited = (queue: JobQueue.JobQueue["Service"], job: JobQueue.JobId, until: (tag: string) => boolean) =>
  queue.events(Sited, job).pipe(
    Stream.map((event) => event._tag),
    Stream.takeUntil(until),
    Stream.runCollect,
    Effect.timeout("10 seconds")
  )

// A logger that fails on every line it is given.
const failingLogs = Logger.layer([Logger.make(() => {
  throw new Error("the logger failed")
})])

/** A hook for each read of a job's events that runs it inside `around`, its events delivered once read. */
const delivering = (around: <A, E>(read: Effect.Effect<A, E>) => Effect.Effect<A, E>): JobQueue.EachRead => (read) =>
  Effect.map(around(read), (value) => ({ value, delivered: Effect.void }))

/** Storage in memory, open until the scope closes. */
const memoryStorage = Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))

/**
 * `memoryStorage`, returned once the checkpoint Storage runs in a fiber of its
 * own as it opens has ended, told by the end of its span: for a case whose
 * starts are read against the test clock, so that the queue's first claim
 * does not race that checkpoint for the connection, which one more statement
 * of Storage's opening could let either win. The span is found by its name
 * in Storage: should Storage rename it, the case waits here until its limit.
 */
const openedMemoryStorage = Effect.suspend(() => afterOpeningCheckpoint(memoryStorage))

/**
 * Storage as `opening` gives it, once the checkpoint Storage runs in a fiber
 * of its own as it opens has ended, told by the end of its span, found by its
 * name in Storage: should Storage rename it, the case waits here until its
 * limit, and that is where to look.
 */
const afterOpeningCheckpoint = <E, R>(opening: Effect.Effect<Storage.Storage["Service"], E, R>) =>
  Effect.gen(function*() {
    const checkpointed = yield* Deferred.make<void>()
    const tracer = Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options)
        if (options.name === "Storage.checkpointWriteAheadLog") {
          const end = span.end.bind(span)
          span.end = (endTime, exit) => {
            end(endTime, exit)
            Deferred.doneUnsafe(checkpointed, Effect.void)
          }
        }
        return span
      }
    })
    const storage = yield* opening.pipe(Effect.provideService(Tracer.Tracer, tracer))
    yield* Deferred.await(checkpointed)
    return storage
  })

/**
 * A job of 25 echo items, more than one read of events takes, on a queue on
 * `storage` that keeps an ended job for no time, ended a second in, while a
 * follower holds at its first event until `gate`, and then runs `eachEvent`
 * as it takes each; so that the follower reads the job's events again past
 * its time.
 */
const followedJob = (storage: Storage.Storage["Service"], eachEvent: Effect.Effect<void> = Effect.void) =>
  Effect.gen(function*() {
    const words = Array.from({ length: 25 }, (_, index) => `word${index}`)
    const start = yield* Deferred.make<void>()
    const queue = yield* openQueue(storage, {
      handlers: [
        JobQueue.handle(
          Echo,
          (word) => word === "word0" ? echo(word) : Effect.andThen(Deferred.await(start), echo(word))
        )
      ],
      concurrency: 1,
      keepEndedFor: 0
    })
    const job = yield* queue.submit(Echo, words)
    const reached = yield* Deferred.make<void>()
    const gate = yield* Deferred.make<void>()
    const following = yield* Stream.runCollect(
      Stream.tap(queue.events(Echo, job), (event) =>
        event.sequence === 1
          ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(gate)), Effect.andThen(eachEvent))
          : eachEvent)
    ).pipe(Effect.forkScoped)
    yield* Deferred.await(reached)
    yield* later("1 second")
    yield* Deferred.succeed(start, undefined)
    for (let wait = 0; (yield* rowsLeft(storage, job)).events < words.length + 1 && wait < 1_000; wait++) {
      yield* Effect.yieldNow
    }
    assert.deepStrictEqual(yield* rowsLeft(storage, job), { items: 25, inputs: 25, events: 26, jobs: 1 })
    return { queue, job, gate, following }
  })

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

/**
 * Opens a queue on a database of its own, submits a job with `submit` and
 * cancels it, and runs `read` on it while another Engine's connection
 * commits a removal of it, `remove`, before the reader's statement numbered
 * `before`: what `read` gave, and the statement the removal came before,
 * none when the reader made fewer. Only the reader's statements are
 * counted, once the job is there, and only statements, not a fragment built
 * for one, such as a column list. The queue's own removal looks for jobs
 * past their time as it opens, and not again on the test's clock: the read
 * starts once that look has run, so that none of its statements are counted
 * as the reader's.
 */
const removalAsItReads = <A, E>(
  before: number,
  submit: (queue: JobQueue.JobQueue["Service"]) => Effect.Effect<JobQueue.JobId, unknown>,
  remove: (other: DatabaseSync, job: JobQueue.JobId) => void,
  read: (queue: JobQueue.JobQueue["Service"], job: JobQueue.JobId) => Effect.Effect<A, E>
) =>
  Effect.gen(function*() {
    const path = yield* Path.Path
    const directory = yield* newStateDirectory
    const storage = yield* diskStorage(directory)
    const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
    yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
    let job: JobQueue.JobId | undefined
    let statements = 0
    let removedBefore: string | undefined
    const removalLooked = yield* Deferred.make<void>()
    const sql = new Proxy(storage.sql, {
      apply: (target, self, args: Parameters<typeof storage.sql>) => {
        const [strings] = args
        if (job === undefined && Array.isArray(strings) && strings[0]?.includes("FROM jobs j WHERE j.expires_at <=")) {
          const look: unknown = Reflect.apply(target, self, args)
          if (Effect.isEffect(look)) return Effect.tap(look, () => Deferred.succeed(removalLooked, undefined))
        }
        // A statement, not a fragment built for one, such as a column list.
        if (job !== undefined && Array.isArray(strings) && /^(SELECT|WITH)\b/u.test(strings[0]?.trimStart() ?? "")) {
          statements++
          if (statements === before) {
            removedBefore = strings.join("?")
            remove(other, job)
          }
        }
        return Reflect.apply(target, self, args)
      }
    })
    const reading = yield* openQueue<never>({ ...storage, sql }, { handlers: [], concurrency: 0 })
    yield* Deferred.await(removalLooked)
    const submitted = yield* Effect.orDie(submit(reading))
    yield* reading.cancel(submitted)
    job = submitted
    const exit = yield* Effect.exit(read(reading, submitted))
    return { exit, removedBefore }
  })

/** That `exit` failed with `JobNotFound`, for the case `label`. */
const assertJobNotFound = <A, E extends { readonly _tag: string }>(exit: Exit.Exit<A, E>, label: string) =>
  assert.deepStrictEqual(
    Exit.findErrorOption(exit).pipe(Option.map((error) => error._tag)),
    Option.some("JobNotFound"),
    label
  )

/** Whether each event a stream of a job's events gives has a value at its input's path, and which. */
const valuesOf = <Result, Failure>(events: Stream.Stream<JobQueue.JobEvent<Result, Failure>, unknown>) =>
  Effect.map(
    Stream.runCollect(events),
    (given) => given.map((event) => event._tag === "ItemEnded" ? ["inputValue" in event, event.inputValue] : [])
  )

/** The items of a job of echo items, each as its status and outcome. */
const outcomesOf = (queue: JobQueue.JobQueue["Service"], job: JobQueue.JobId) =>
  Effect.map(everyItem(queue, Echo, job), (items) => items.map(({ status, outcome }) => ({ status, outcome })))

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

/** Whether `error` is SQLite refusing a write for a full disk or database, SQLITE_FULL. */
const isFull = (error: unknown) => error instanceof SqlError && ((Storage.sqliteCodeOf(error) ?? 0) & 0xff) === 13

// Words again, whose items end with an error of their own when their outcome
// is not kept for its size: `ran` when their job kept no more, `unstarted`
// when it never started once its job reached its bound, `started before` when
// it had started before and was not started again, and `too large` with the
// bytes it took when it took more than one item's may, 2,000.
const Bounded = JobQueue.makeKind("bounded", {
  item: Schema.String,
  result: Schema.String,
  error: Schema.Struct({ word: Schema.String })
}, {
  maxOutcomeBytes: 2_000,
  overBoundError: (detail) => ({
    word: detail.bound === "item"
      ? `too large: ${detail.bytes}`
      : detail.outcome !== undefined
      ? `ran: ${detail.outcome._tag}`
      : detail.started
      ? "started before"
      : "unstarted"
  })
})

// A word that encodes as itself the first time, and `times` as long after:
// an item whose inputs are written longer than they were measured.
const shifting = (times: number, maxInputBytes?: number) => {
  let encodings = 0
  return JobQueue.makeKind("shifting", {
    item: Schema.String.pipe(Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transform({
        decode: (word) => word,
        encode: (word) => (encodings += 1) === 1 ? word : word.repeat(times)
      })
    )),
    result: Schema.String,
    error: Schema.String
  }, maxInputBytes === undefined ? {} : { maxInputBytes })
}

// A kind whose items' Sites are their words' first `maxSiteBytes`
// characters, the most a Site takes, or as many as `siteLength` gives.
const sitedKind = (siteLength: () => number = () => maxSiteBytes) =>
  JobQueue.makeKind("sited", { item: Schema.String, result: Schema.String, error: Schema.String }, {
    siteOf: (word) => Site.make(word.slice(0, siteLength()))
  })

const Sited = sitedKind()

// A kind of its own bound for one item's input.
const inputBounded = (maxInputBytes: number) =>
  JobQueue.makeKind("input", { item: Schema.String, result: Schema.String, error: Schema.String }, { maxInputBytes })

// A kind of its own bound for one item's outcome.
const smallKind = (maxOutcomeBytes: number) =>
  JobQueue.makeKind("small", { item: Schema.String, result: Schema.String, error: Schema.String }, {
    maxOutcomeBytes
  })

// Words of a bound of 1,024 bytes for one outcome, whose error for an
// outcome not kept for its size takes more than that.
const Wordy = JobQueue.makeKind("wordy", {
  item: Schema.String,
  result: Schema.String,
  error: Schema.Struct({ word: Schema.String })
}, {
  maxOutcomeBytes: JobQueue.minOutcomeBytes,
  overBoundError: () => ({ word: "w".repeat(2_000) })
})

// Words whose results can be anything, so that one can be made that cannot
// be written as one string, as V8 refuses a string past its longest.
const Unwritable = JobQueue.makeKind("unwritable", {
  item: Schema.String,
  result: Schema.Unknown,
  error: Schema.Struct({ word: Schema.String })
}, {
  maxOutcomeBytes: 2_000,
  overBoundError: (detail) => ({
    word: detail.bound === "item"
      ? `too large: ${detail.bytes ?? "more than one string holds"}`
      : detail.outcome !== undefined
      ? `ran: ${detail.outcome._tag}`
      : "unstarted"
  })
})

// A JSON value as Effect reads it, whose `toJSON`, which it does not see,
// throws what `thrown` gives.
const refusingToJson = (thrown: () => unknown): unknown =>
  Object.defineProperty({}, "toJSON", {
    enumerable: false,
    value: () => {
      throw thrown()
    }
  })

// A result whose JSON V8 cannot write, as it cannot one longer than its
// longest string, without making one that long: a JSON value as Effect reads
// it, whose `toJSON`, which it does not see, refuses as V8 does.
const tooLongToWrite: unknown = refusingToJson(() => new RangeError("Invalid string length"))

/** A thousand characters, a result whose size is known. */
const thousand = "x".repeat(1_000)

/** The bytes an item's result of `thousand` takes as it is kept. */
const thousandOutcomeBytes = Buffer.byteLength(JSON.stringify({ _tag: "Succeeded", result: thousand }))

/** A handler of `kind` that gives `thousand` for every item and records which items start, in order. */
const thousands = <Failure>(kind: JobQueue.JobKind<string, string, Failure>) =>
  Effect.map(Ref.make<ReadonlyArray<string>>([]), (started) => ({
    handler: JobQueue.handle(
      kind,
      (word) => Ref.update(started, (words) => [...words, word]).pipe(Effect.as(thousand))
    ),
    started: Ref.get(started)
  }))

/** A job's events of kind `Bounded` as their tags, until it ends or `until` holds of the last. */
const tagsUntil = (
  queue: JobQueue.JobQueue["Service"],
  job: JobQueue.JobId,
  until: (event: JobQueue.JobEvent<string, { readonly word: string }>) => boolean = () => false
) =>
  queue.events(Bounded, job).pipe(
    Stream.takeUntil(until),
    Stream.runCollect,
    Effect.map((events) => events.map((event) => event._tag))
  )

// The room a floor of `floorBytes` needs for `items` items of `Bounded`
// running, each of whose outcomes may write 2,000 bytes, written twice.
const roomForItems = (floorBytes: number, items: number) => ({
  fileSystem: floorBytes + 2 * items * Storage.writtenBytesOfValue(2_000),
  database: 0
})

// Reads `read` every 10 milliseconds until what it reads passes `done`, for
// up to 4 seconds.
const waitUntil = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  read.pipe(Effect.repeat({ until: done, schedule: Schedule.spaced("10 millis") }), Effect.timeout("4 seconds"))

// A floor of `floorBytes` with a megabyte of a cache's file being written
// beside a room a megabyte over it: the file lands, its bytes released, as
// the room is first read, and that read gives the room as it was before;
// later reads give it as it is once the file has landed.
const landingRoom = (storage: Storage.Storage["Service"], floorBytes: number, megabyte: number) =>
  Effect.gen(function*() {
    const written = yield* Scope.make()
    let reads = 0
    const room = Effect.suspend(() => {
      reads += 1
      return Effect.as(reads === 1 ? Scope.close(written, Exit.void) : Effect.void, reads === 1)
    }).pipe(
      Effect.flatMap((first) =>
        Effect.map(Storage.runningItems(storage.sql), (running) => ({
          fileSystem: floorBytes + (first ? megabyte : 0),
          database: 0,
          running
        }))
      ),
      Effect.orDie
    )
    const floor = yield* floorFor(floorBytes, room)
    yield* floor.pending.hold(() => Effect.succeed(megabyte)).pipe(Scope.provide(written))
    return { floor }
  })

// What removing an item of `input` and `result` writes, with its outcome's
// JSON beside its input, and no Site.
const removalOf = (input: string, result: string) =>
  Storage.writtenBytesOfRemoval(
    Buffer.byteLength(input) + Buffer.byteLength(JSON.stringify({ _tag: "Succeeded", result }))
  )

// A floor of `floorBytes` for a Batch's bounds, as the Engine makes it: the
// most a page's outcome and its request may take.
const batchFloor = (floorBytes: number, room: Storage.Floor["room"]) =>
  floorFor(floorBytes, room, maxBatchPageResultBytes, maxBatchPageRequestBytes)

// What the part of the floor kept for one removal counts beside an item's
// worst case, for the transaction of a job's events, which goes on its own:
// each of its 20 events but the first may lie apart from the one before it.
const eventsApartBytes = 19 * Storage.writtenBytesOfApartRow

// What the part of a Batch's floor the file system keeps alone counts for
// the copy of a key in the index of keys, and for a transaction's events
// apart: an item of the floor's bound for one input may be all key, of a
// kind with keys, and any Engine removes a job of any kind, whatever kinds
// it runs.
const batchKeyCopyBytes = Storage.writtenBytesOfRemoval(
  maxBatchPageResultBytes + maxSiteBytes + maxBatchPageRequestBytes +
    Storage.writtenBytesOfRemovedKey(maxBatchPageRequestBytes) + eventsApartBytes
) - Storage.writtenBytesOfRemoval(maxBatchPageResultBytes + maxSiteBytes + maxBatchPageRequestBytes)

// What a removal leaves of a floor of `floorBytes` on the file system, for a
// queue of `Echo` items, whose outcomes and inputs have no bound: the
// removal of an item of no input but its Site's, and of an empty key's copy
// in the index of keys, which a job of a kind with keys may hold, beside a
// transaction's events apart.
const echoKept = (floorBytes: number) =>
  Storage.keptBesideRemoval(
    floorBytes,
    Storage.writtenBytesOfRemoval(maxSiteBytes + Storage.writtenBytesOfRemovedKey(0) + eventsApartBytes)
  )

// A job's rows left: its items, their inputs, its events and its own.
const RowsLeft = Schema.Tuple([
  Schema.Struct({ items: Schema.Int, inputs: Schema.Int, events: Schema.Int, jobs: Schema.Int })
])

const rowsLeft = (storage: Storage.Storage["Service"], job: JobQueue.JobId) =>
  storage.sql`SELECT
      (SELECT COUNT(*) FROM job_items WHERE job_id = ${job}) AS items,
      (SELECT COUNT(*) FROM job_item_inputs WHERE job_id = ${job}) AS inputs,
      (SELECT COUNT(*) FROM job_events WHERE job_id = ${job}) AS events,
      (SELECT COUNT(*) FROM jobs WHERE id = ${job}) AS jobs`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(RowsLeft)),
    Effect.map(([row]) => row),
    Effect.orDie
  )

// A job's events as the database keeps them, in order.
const storedTags = (storage: Storage.Storage["Service"], job: string) =>
  Effect.map(
    storage.sql<{ readonly type: string }>`SELECT type FROM job_events WHERE job_id = ${job} ORDER BY sequence`,
    (rows) => rows.map((row) => row.type)
  )

// Items of `Bounded` that each wait, once started, until the test lets them
// all end, and record which started.
const gatedBounded = Effect.gen(function*() {
  const gate = yield* Deferred.make<void>()
  const startedRef = yield* Ref.make<ReadonlyArray<string>>([])
  const handler = JobQueue.handle(
    Bounded,
    (word) =>
      Ref.update(startedRef, (all) => [...all, word]).pipe(Effect.andThen(Deferred.await(gate)), Effect.as(word))
  )
  return { handler, started: Ref.get(startedRef), finish: Deferred.succeed(gate, undefined) }
})

/** Moves the test clock on by `duration`, and lets what it wakes run. */
const later = (duration: Duration.Input) => TestClock.adjust(duration).pipe(Effect.andThen(Effect.yieldNow))

// An item whose job reached its bound, whose kind's error in place of its
// outcome is refused for good: it ends with why.
const endsWithWhyWhenRefused = () =>
  Effect.gen(function*() {
    const storage = yield* memoryStorage
    const { handler, started } = yield* thousands(Bounded)
    // The error in place of the outcome is refused, as a full disk refuses it.
    yield* storage.sql`CREATE TRIGGER refuse_error BEFORE UPDATE OF status ON job_items
      WHEN NEW.outcome GLOB '*ran: *' BEGIN SELECT RAISE(ABORT, 'the error is refused'); END`
    // No room for any result.
    const queue = yield* openQueue(storage, {
      handlers: [handler],
      concurrency: 1,
      maxStoredBytes: Buffer.byteLength(JSON.stringify("a"))
    })
    const job = yield* queue.submit(Bounded, ["a"])
    yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
    const [item] = yield* everyItem(queue, Bounded, job)
    assert.deepStrictEqual([item?.status, item?.attempts], ["abandoned", 1])
    assert.match(
      item?.outcome?._tag === "Abandoned" ? item.outcome.reason : "",
      /^its outcome could not be written: .*the error is refused/
    )
    assert.deepStrictEqual(yield* started, ["a"])
  }).pipe(Effect.scoped)

describe("JobQueue", () => {
  it.live("reads a job's events at most ten at a time, each with its item's outcome", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // The rows each read of a job's events gives, by its statement.
      const reads: Array<number> = []
      const sql = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const [strings] = args
          const statement: unknown = Reflect.apply(target, self, args)
          if (
            Array.isArray(strings) && strings.join("").includes("FROM job_events e JOIN jobs j") &&
            Effect.isEffect(statement)
          ) {
            return Effect.tap(
              statement,
              (rows) => Effect.sync(() => reads.push(Array.isArray(rows) ? rows.length : -1))
            )
          }
          return statement
        }
      })
      const queue = yield* openQueue({ ...storage, sql }, { handlers: [JobQueue.handle(Echo, echo)], concurrency: 4 })
      const words = Array.from({ length: 25 }, (_, index) => `word${index}`)
      const job = yield* queue.submit(Echo, words)
      // A follower that starts once the job has ended reads its 26 stored
      // events in three reads, of ten, ten and six.
      yield* eventsOf(queue, job)
      reads.length = 0
      const events = yield* Stream.runCollect(queue.events(Echo, job))
      assert.deepStrictEqual([reads, events.length], [[10, 10, 6], 26])
      // Each item's event carries that item's own outcome.
      const ended = events.flatMap((event) => event._tag === "ItemEnded" ? [event] : [])
      assert.deepStrictEqual(
        ended.map(({ position }) => position).toSorted((a, b) => a - b),
        words.map((_, index) => index)
      )
      for (const { position, outcome } of ended) {
        assert.deepStrictEqual(outcome, { _tag: "Succeeded", result: `WORD${position}` }, String(position))
      }
      assert.deepStrictEqual(events.at(-1), { _tag: "JobEnded", sequence: 26, status: "completed" })
      // The eleventh event's outcome no longer reads as the kind's: the first
      // read of ten never decodes it, and the second fails on it.
      const eleventh = ended[10]?.position
      yield* storage.sql`UPDATE job_items SET outcome = 'not JSON' WHERE job_id = ${job} AND position = ${eleventh}`
      assert.strictEqual((yield* Stream.runCollect(Stream.take(queue.events(Echo, job), 10))).length, 10)
      assert.strictEqual((yield* Effect.flip(Stream.runCollect(queue.events(Echo, job))))._tag, "JobQueueFailed")
    }))

  it.live("reads only as many items as their inputs and outcomes keep within a range's bytes, and the first however large", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const queue = yield* openQueue(storage, { handlers: [JobQueue.handle(Echo, echo)], concurrency: 4 })
      // Words of lengths that make the parts' sizes differ, two longer than the bound below.
      const words = [5, 40, 3, 300, 7, 7, 7, 900, 2, 60, 60, 60].map((length, index) => `${index}`.padEnd(length, "w"))
      const job = yield* queue.submit(Echo, words)
      yield* eventsOf(queue, job)
      // What each item keeps, as SQLite counts it.
      const kept = yield* storage.sql<{ readonly position: number; readonly bytes: number }>`SELECT i.position,
          octet_length(q.input) + octet_length(i.outcome) AS bytes
        FROM job_items i JOIN job_item_inputs q ON q.job_id = i.job_id AND q.position = i.position
        WHERE i.job_id = ${job} ORDER BY i.position`
      const sizes = kept.map(({ bytes }) => bytes)
      for (const maxBytes of [0, 50, 200, 700, 10_000]) {
        for (const limit of [1, 4, 25]) {
          const parts: Array<ReadonlyArray<number>> = []
          let after: number | undefined
          while (true) {
            const { items, next } = yield* queue.items(Echo, job, { after, limit, maxBytes })
            parts.push(items.map(({ position }) => position))
            if (next === undefined) break
            after = next
          }
          // Every item once, in order, each part the longest run from its first that fits, or its first alone.
          assert.deepStrictEqual(parts.flat(), positionsFrom(0, words.length), `${maxBytes}, ${limit}`)
          for (const part of parts) {
            const [first = 0] = part
            const took = part.reduce((total, position) => total + (sizes[position] ?? 0), 0)
            assert.isTrue(part.length === 1 || took <= maxBytes, `${maxBytes}, ${limit}: ${part.join(",")}`)
            const following = first + part.length
            const fitsOneMore = following < words.length && part.length < limit
              && took + (sizes[following] ?? 0) <= maxBytes
            assert.isFalse(fitsOneMore, `${maxBytes}, ${limit}: ${part.join(",")} could hold ${following}`)
          }
        }
      }
      // Items not yet ended count their inputs alone: "aa" and "bb" keep 4 bytes each as JSON.
      const idle = yield* echoQueue(0)
      const waiting = yield* idle.submit(Echo, ["aa", "bb", "cc"])
      const waitingPart = yield* idle.items(Echo, waiting, { limit: 10, maxBytes: 8 })
      assert.deepStrictEqual([waitingPart.items.map(({ position }) => position), waitingPart.next], [[0, 1], 1])
      for (const maxBytes of [-1, 1.5, Number.NaN]) {
        assert.deepStrictEqual(
          yield* Effect.flip(queue.items(Echo, job, { limit: 10, maxBytes })),
          new JobQueue.JobQueueFailed({
            reason: `a range's bound on its bytes must be a whole number, not ${maxBytes}`
          })
        )
      }
    }))

  it.live("reads a part, or events, bounded in bytes in the order of their key, so that SQLite sorts none of their content", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // The queue's own statement for a part bounded in bytes, asked again of SQLite for its plan.
      const plans: Array<ReadonlyArray<unknown>> = []
      const sql = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const [strings, ...values] = args
          if (Array.isArray(strings) && strings[0]?.trimStart().startsWith("WITH sized AS")) {
            const asked: Array<string> = Array.from(strings)
            asked[0] = `EXPLAIN QUERY PLAN ${asked[0] ?? ""}`
            const explained = Object.assign(asked, { raw: [...asked] })
            const plan: unknown = Reflect.apply(target, self, [explained, ...values])
            const statement: unknown = Reflect.apply(target, self, args)
            if (Effect.isEffect(plan) && Effect.isEffect(statement)) {
              return Effect.tap(
                plan,
                (rows) => Effect.sync(() => plans.push(Array.isArray(rows) ? rows : []))
              ).pipe(Effect.andThen(statement))
            }
          }
          return Reflect.apply(target, self, args)
        }
      })
      const queue = yield* openQueue({ ...storage, sql }, { handlers: [JobQueue.handle(Echo, echo)], concurrency: 1 })
      const job = yield* queue.submit(Echo, ["one", "two", "three"])
      yield* eventsOf(queue, job)
      // The first part, and one after a position, as a cursor reads it.
      assert.strictEqual((yield* queue.items(Echo, job, { limit: 10, maxBytes: 1_000_000 })).items.length, 3)
      assert.strictEqual((yield* queue.items(Echo, job, { after: 0, limit: 10, maxBytes: 1_000_000 })).items.length, 2)
      // And a read of its events bounded in bytes, all four in one read.
      assert.strictEqual((yield* Stream.runCollect(queue.events(Echo, job, { maxBytes: 1_000_000 }))).length, 4)
      assert.strictEqual(plans.length, 3)
      for (const plan of plans) {
        const details = plan.map((row) => JSON.stringify(row))
        assert.isFalse(details.some((detail) => detail.includes("TEMP B-TREE")), details.join("\n"))
      }
    }))

  it.live("gives each item's value at a path of its input when asked, none where the path finds nothing", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo), JobQueue.handle(Nullable, () => Effect.succeed("ended"))],
        concurrency: 1
      })
      const job = yield* queue.submit(Echo, ["one", "fail two"])
      yield* eventsOf(queue, job)
      const valuesAt = (inputPath?: string) =>
        valuesOf(queue.events(Echo, job, inputPath === undefined ? undefined : { inputPath }))
      // An echo item is a string, which is its input's whole JSON, `$`: given for each item, failed or not.
      assert.deepStrictEqual(yield* valuesAt("$"), [[true, "one"], [true, "fail two"], []])
      // A path that finds nothing gives no value, and no path none either.
      assert.deepStrictEqual(yield* valuesAt("$.word"), [[false, undefined], [false, undefined], []])
      assert.deepStrictEqual(yield* valuesAt(), [[false, undefined], [false, undefined], []])
      // A JSON null there is given as one: an item whose input holds a null at the path.
      const nulls = yield* queue.submit(Nullable, [{ field: null }, { field: "set" }])
      yield* Stream.runDrain(queue.events(Nullable, nulls))
      assert.deepStrictEqual(yield* valuesOf(queue.events(Nullable, nulls, { inputPath: "$.field" })), [
        [true, null],
        [true, "set"],
        []
      ])
      // A path SQLite cannot read fails the stream.
      const failed = yield* Effect.flip(Stream.runCollect(queue.events(Echo, job, { inputPath: "$..word" })))
      assert.strictEqual(failed._tag, "JobQueueFailed")
    }))

  it.live("reads only as many of a job's events as their inputs and outcomes keep within a read's bytes, the first however large", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // The events each read gives, by its statement.
      const reads: Array<ReadonlyArray<number>> = []
      const sql = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const [strings] = args
          const statement: unknown = Reflect.apply(target, self, args)
          if (
            Array.isArray(strings) && strings.join("").includes("FROM job_events e JOIN jobs j") &&
            /^(SELECT|WITH)\b/u.test(strings[0]?.trimStart() ?? "") && Effect.isEffect(statement)
          ) {
            return Effect.tap(statement, (rows) =>
              Effect.sync(() =>
                reads.push(
                  Array.isArray(rows)
                    ? rows.map((row: unknown) =>
                      typeof row === "object" && row !== null && "sequence" in row ? Number(row.sequence) : -1
                    )
                    : []
                )
              ))
          }
          return statement
        }
      })
      const queue = yield* openQueue({ ...storage, sql }, { handlers: [JobQueue.handle(Echo, echo)], concurrency: 1 })
      // Words of lengths that make the reads' sizes differ, two longer than the bound below.
      const words = [5, 40, 3, 300, 7, 7, 7, 900, 2, 60, 60, 60].map((length, index) => `${index}`.padEnd(length, "w"))
      const job = yield* queue.submit(Echo, words)
      yield* eventsOf(queue, job)
      // What each event's item keeps as its input and outcome, as SQLite counts them, by the event's number.
      const kept = yield* storage.sql<{ readonly sequence: number; readonly bytes: number }>`SELECT e.sequence,
          COALESCE(octet_length(i.outcome), 0) + COALESCE(octet_length(q.input), 0) AS bytes
        FROM job_events e LEFT JOIN job_items i ON i.job_id = e.job_id AND i.position = e.position
          LEFT JOIN job_item_inputs q ON q.job_id = e.job_id AND q.position = e.position
        WHERE e.job_id = ${job} ORDER BY e.sequence`
      const sizes = new Map(kept.map(({ bytes, sequence }) => [sequence, bytes]))
      for (const maxBytes of [0, 50, 200, 700, 10_000]) {
        reads.length = 0
        const events = yield* Stream.runCollect(queue.events(Echo, job, { maxBytes }))
        const read = reads.filter((sequences) => sequences.length > 0)
        // Every event once, in order, each read the longest run from its first that fits, or its first alone.
        assert.deepStrictEqual(
          events.map(({ sequence }) => sequence),
          positionsFrom(1, words.length + 1),
          `${maxBytes}`
        )
        assert.deepStrictEqual(read.flat(), positionsFrom(1, words.length + 1), `${maxBytes}`)
        for (const sequences of read) {
          const [first = 0] = sequences
          const took = sequences.reduce((total, sequence) => total + (sizes.get(sequence) ?? 0), 0)
          assert.isTrue(sequences.length === 1 || took <= maxBytes, `${maxBytes}: ${sequences.join(",")}`)
          const following = first + sequences.length
          const fitsOneMore = following <= words.length + 1 && sequences.length < 10 &&
            took + (sizes.get(following) ?? 0) <= maxBytes
          assert.isFalse(fitsOneMore, `${maxBytes}: ${sequences.join(",")} could hold ${following}`)
        }
      }
      for (const maxBytes of [-1, 1.5, Number.NaN]) {
        assert.deepStrictEqual(
          yield* Effect.flip(Stream.runCollect(queue.events(Echo, job, { maxBytes }))),
          new JobQueue.JobQueueFailed({ reason: `a read's bound on its bytes must be a whole number, not ${maxBytes}` })
        )
      }
    }))

  it.live("runs each read of a job's events inside the follower's hook, and its waits for the next event outside it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // Whether a read is inside the hook as each statement of the job's events runs.
      let inside = false
      const insideAtEachRead: Array<boolean> = []
      const sql = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const [strings] = args
          const statement: unknown = Reflect.apply(target, self, args)
          // Recorded as it runs, which is after it is built.
          if (
            Array.isArray(strings) && strings.join("").includes("FROM job_events e JOIN jobs j") &&
            /^(SELECT|WITH)\b/u.test(strings[0]?.trimStart() ?? "") && Effect.isEffect(statement)
          ) {
            return Effect.andThen(
              Effect.sync(() => {
                insideAtEachRead.push(inside)
              }),
              statement
            )
          }
          return statement
        }
      })
      const held = yield* heldHandler
      const queue = yield* openQueue({ ...storage, sql }, { handlers: [held.handler], concurrency: 1 })
      const job = yield* queue.submit(Echo, ["one", "two"])
      let reads = 0
      const eachRead = <A, E>(read: Effect.Effect<A, E>): Effect.Effect<A, E> =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            inside = true
            reads++
          }),
          () => read,
          () =>
            Effect.sync(() => {
              inside = false
            })
        )
      const seen = yield* Ref.make(0)
      const follower = yield* queue.events(Echo, job, { eachRead: delivering(eachRead) }).pipe(
        Stream.runForEach(() => Ref.update(seen, (count) => count + 1)),
        Effect.forkScoped
      )
      yield* held.release("one")
      yield* Ref.get(seen).pipe(Effect.repeat({ until: (count) => count === 1 }))
      yield* held.awaitStarted("two")
      // The follower waits for the next event, outside the hook.
      yield* Effect.sleep("50 millis")
      assert.isFalse(inside)
      yield* held.release("two")
      yield* Fiber.join(follower)
      assert.strictEqual(yield* Ref.get(seen), 3)
      // Every read of the events ran inside the hook, once a read.
      assert.isTrue(insideAtEachRead.length > 0)
      assert.deepStrictEqual(insideAtEachRead, insideAtEachRead.map(() => true))
      assert.strictEqual(reads, insideAtEachRead.length)
    }).pipe(Effect.scoped))

  it.live("reads a range of a job's items, and decodes no outcome outside it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const queue = yield* openQueue(storage, { handlers: [JobQueue.handle(Echo, echo)], concurrency: 4 })
      const words = Array.from({ length: 25 }, (_, index) => `word${index}`)
      const job = yield* queue.submit(Echo, words)
      yield* eventsOf(queue, job)
      const positions = (range: JobQueue.ItemRange) =>
        Effect.map(queue.items(Echo, job, range), ({ items, next }) => ({
          positions: items.map(({ position }) => position),
          next
        }))
      assert.deepStrictEqual(yield* positions({ limit: 10 }), { positions: positionsFrom(0, 10), next: 9 })
      assert.deepStrictEqual(yield* positions({ after: 9, limit: 10 }), { positions: positionsFrom(10, 10), next: 19 })
      assert.deepStrictEqual(yield* positions({ after: 19, limit: 10 }), {
        positions: positionsFrom(20, 5),
        next: undefined
      })
      assert.deepStrictEqual(yield* positions({ after: 14, limit: 10 }), {
        positions: positionsFrom(15, 10),
        next: undefined
      })
      assert.deepStrictEqual(yield* positions({ after: 24, limit: 10 }), { positions: [], next: undefined })
      // SQLite reads a negative limit as none, which would read every outcome:
      // refused for what it is, on a job every outcome of which still reads.
      for (const limit of [0, -1, 1.5]) {
        assert.deepStrictEqual(
          yield* Effect.flip(queue.items(Echo, job, { limit })),
          new JobQueue.JobQueueFailed({ reason: `a range's limit must be a whole number above 0, not ${limit}` })
        )
      }
      // An outcome past the range that no longer reads as the kind's is not read.
      yield* storage.sql`UPDATE job_items SET outcome = 'not JSON' WHERE job_id = ${job} AND position = 24`
      assert.deepStrictEqual(yield* positions({ limit: 10 }), { positions: positionsFrom(0, 10), next: 9 })
      assert.strictEqual((yield* Effect.flip(queue.items(Echo, job, { limit: 25 })))._tag, "JobQueueFailed")
    }))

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
      assert.deepStrictEqual(yield* everyItem(queue, Echo, job), [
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

  it.live("gives a job's events as they happen, those after the one a follower saw last, and the end again at or past it", () =>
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
      // A follower at or past the end of a job that ended gets its end again, under its own number, and nothing
      // more, so that a stream of an ended job ends with it unless it fails.
      for (const after of [3, 4, Number.MAX_SAFE_INTEGER]) {
        assert.deepStrictEqual(
          (yield* eventsOf(queue, job, after)).map((event) => [event._tag, event.sequence]),
          [["JobEnded", 3]],
          String(after)
        )
      }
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
      // Cancelling gives the job as it then stands, as reading it does.
      assert.deepStrictEqual(yield* queue.cancel(job), yield* queue.get(job))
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

  it.live("gives a job it keeps for no time once it ends as cancelled, though reading it then finds nothing", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 0, keepEndedFor: 0 })
      const job = yield* queue.submit(Echo, ["one", "two"])
      const cancelled = yield* queue.cancel(job)
      assert.deepStrictEqual([cancelled.status, cancelled.items.cancelled, cancelled.expiresAt], [
        "cancelled",
        2,
        cancelled.endedAt
      ])
      assert.deepStrictEqual(yield* Effect.flip(queue.get(job)), new JobQueue.JobNotFound({ job }))
    }).pipe(Effect.scoped))

  it.effect("gives a follower that was following as its job ended every event to its end, though the job is kept for no time", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // The last item ends once the follower has seen the first: so the job ends while it follows.
      const release = yield* Deferred.make<void>()
      const queue = yield* openQueue(storage, {
        handlers: [
          JobQueue.handle(Echo, (word) => word === "last" ? Effect.as(Deferred.await(release), "LAST") : echo(word))
        ],
        concurrency: 1,
        keepEndedFor: 0
      })
      // Past the epoch, as any job's time is but under a test's clock, where the epoch is a removal's mark.
      yield* later("1 second")
      const job = yield* queue.submit(Echo, ["one", "two", "last"])
      const seen = yield* Deferred.make<void>()
      const following = yield* Stream.runCollect(
        Stream.tap(queue.events(Echo, job), () => Deferred.succeed(seen, undefined))
      ).pipe(Effect.forkScoped)
      yield* Deferred.await(seen)
      yield* Deferred.succeed(release, undefined)
      const events = yield* Fiber.join(following)
      assert.deepStrictEqual(
        events.map((event) => event._tag === "ItemEnded" ? [event.position, event.outcome] : [event._tag]),
        [
          [0, { _tag: "Succeeded", result: "ONE" }],
          [1, { _tag: "Succeeded", result: "TWO" }],
          [2, { _tag: "Succeeded", result: "LAST" }],
          ["JobEnded"]
        ]
      )
      // A follower that comes once the job is gone finds nothing.
      assert.deepStrictEqual(
        yield* Effect.flip(Stream.runCollect(queue.events(Echo, job))),
        new JobQueue.JobNotFound({ job })
      )
    }).pipe(Effect.scoped))

  it.effect("leaves a job kept for no time to a follower here for a minute past its time, then removes it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const followed = yield* followedJob(storage)
      // The pass a minute in, 59 seconds past the job's time, leaves it to the follower.
      yield* later("1 minute")
      assert.deepStrictEqual(yield* rowsLeft(storage, followed.job), { items: 25, inputs: 25, events: 26, jobs: 1 })
      yield* Deferred.succeed(followed.gate, undefined)
      const events = yield* Fiber.join(followed.following)
      assert.deepStrictEqual(events.map((event) => event._tag === "ItemEnded" ? event.position : event._tag), [
        ...positionsFrom(0, 25),
        "JobEnded"
      ])
      // Once it stops following, the next pass removes the job.
      yield* later("1 minute")
      assert.deepStrictEqual(yield* rowsLeft(storage, followed.job), { items: 0, inputs: 0, events: 0, jobs: 0 })
    }).pipe(Effect.scoped))

  it.effect("removes a job a follower here stopped reading a pass after, and the follower then fails, given no part", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const followed = yield* followedJob(storage)
      // The pass two minutes in, a minute and 59 seconds past the job's time, removes it though it is followed.
      yield* later("1 minute")
      yield* later("1 minute")
      assert.deepStrictEqual(yield* rowsLeft(storage, followed.job), { items: 0, inputs: 0, events: 0, jobs: 0 })
      yield* Deferred.succeed(followed.gate, undefined)
      assert.deepStrictEqual(
        yield* Effect.flip(Fiber.join(followed.following)),
        new JobQueue.JobNotFound({ job: followed.job })
      )
    }).pipe(Effect.scoped))

  it.effect("leaves a job kept for no time to a follower here while its read waits in its caller's hook, however long", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const words = Array.from({ length: 25 }, (_, index) => `word${index}`)
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 1,
        keepEndedFor: 0
      })
      const job = yield* queue.submit(Echo, words)
      // The follower's second read waits in its hook, as for a place to send it, until the gate opens.
      const waiting = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      let reads = 0
      const eachRead = <A, E>(read: Effect.Effect<A, E>): Effect.Effect<A, E> =>
        Effect.suspend(() => {
          reads++
          return reads === 2
            ? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(gate)), Effect.andThen(read))
            : read
        })
      // Following from before the job ends, as a follower of a job kept for no time must.
      const following = yield* Stream.runCollect(queue.events(Echo, job, { eachRead: delivering(eachRead) })).pipe(
        Effect.forkScoped
      )
      for (let wait = 0; (yield* rowsLeft(storage, job)).events < words.length + 1 && wait < 1_000; wait++) {
        yield* later("10 millis")
      }
      assert.deepStrictEqual(yield* rowsLeft(storage, job), { items: 25, inputs: 25, events: 26, jobs: 1 })
      yield* Deferred.await(waiting)
      // Two passes of the removal, two minutes past the job's end and its follower's last take: it is left.
      yield* later("1 minute")
      yield* later("1 minute")
      assert.deepStrictEqual(yield* rowsLeft(storage, job), { items: 25, inputs: 25, events: 26, jobs: 1 })
      yield* Deferred.succeed(gate, undefined)
      const events = yield* Fiber.join(following)
      assert.deepStrictEqual(events.map((event) => event._tag === "ItemEnded" ? event.position : event._tag), [
        ...positionsFrom(0, 25),
        "JobEnded"
      ])
    }).pipe(Effect.scoped))

  it.effect("leaves a job kept for no time to a follower here until its caller has delivered a read, however long", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const words = Array.from({ length: 25 }, (_, index) => `word${index}`)
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 1,
        keepEndedFor: 0
      })
      const job = yield* queue.submit(Echo, words)
      // The caller takes the first read's events, then delivers them slowly: until `delivered` opens, as a send of a
      // large event to a slow client.
      const delivered = yield* Deferred.make<void>()
      const taken = yield* Deferred.make<void>()
      let reads = 0
      const eachRead: JobQueue.EachRead = (read) =>
        Effect.map(read, (value) => {
          reads++
          return { value, delivered: reads === 1 ? Deferred.await(delivered) : Effect.void }
        })
      const following = yield* Stream.runCollect(
        Stream.tap(
          queue.events(Echo, job, { eachRead }),
          (event) =>
            event.sequence === 1
              ? Deferred.succeed(taken, undefined).pipe(Effect.andThen(Deferred.await(delivered)))
              : Effect.void
        )
      ).pipe(Effect.forkScoped)
      for (let wait = 0; (yield* rowsLeft(storage, job)).events < words.length + 1 && wait < 1_000; wait++) {
        yield* later("10 millis")
      }
      yield* Deferred.await(taken)
      // Two passes of the removal, two minutes past the job's end and the follower's last take: it is left.
      yield* later("1 minute")
      yield* later("1 minute")
      assert.deepStrictEqual(yield* rowsLeft(storage, job), { items: 25, inputs: 25, events: 26, jobs: 1 })
      yield* Deferred.succeed(delivered, undefined)
      const events = yield* Fiber.join(following)
      assert.deepStrictEqual(events.map((event) => event._tag === "ItemEnded" ? event.position : event._tag), [
        ...positionsFrom(0, 25),
        "JobEnded"
      ])
    }).pipe(Effect.scoped))

  it.effect("ends a read's hold when its stream ends straight after it, so that another follower's stop still loses the job", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const words = Array.from({ length: 25 }, (_, index) => `word${index}`)
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 1,
        keepEndedFor: 0
      })
      const job = yield* queue.submit(Echo, words)
      // One follower stops taking events at its first, and so reads no more; another takes one event and ends,
      // straight after its first read.
      const stopped = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const stopping = yield* Stream.runCollect(
        Stream.tap(
          queue.events(Echo, job),
          (event) =>
            event.sequence === 1
              ? Deferred.succeed(stopped, undefined).pipe(Effect.andThen(Deferred.await(gate)))
              : Effect.void
        )
      ).pipe(Effect.forkScoped)
      yield* Deferred.await(stopped)
      assert.strictEqual((yield* Stream.runCollect(Stream.take(queue.events(Echo, job), 1))).length, 1)
      for (let wait = 0; (yield* rowsLeft(storage, job)).events < words.length + 1 && wait < 1_000; wait++) {
        yield* later("10 millis")
      }
      // The pass two minutes in removes the job: no read's hold is left of the follower that ended.
      yield* later("1 minute")
      yield* later("1 minute")
      assert.deepStrictEqual(yield* rowsLeft(storage, job), { items: 0, inputs: 0, events: 0, jobs: 0 })
      yield* Deferred.succeed(gate, undefined)
      assert.strictEqual((yield* Effect.flip(Fiber.join(stopping)))._tag, "JobNotFound")
    }).pipe(Effect.scoped))

  it.effect("leaves a job to a follower here that takes an event a minute at least, however long it reads", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // An event every 15 seconds: 26 of them take six and a half minutes, and six passes of the removal.
      const followed = yield* followedJob(storage, later("15 seconds"))
      yield* Deferred.succeed(followed.gate, undefined)
      const events = yield* Fiber.join(followed.following)
      assert.deepStrictEqual(events.map((event) => event._tag === "ItemEnded" ? event.position : event._tag), [
        ...positionsFrom(0, 25),
        "JobEnded"
      ])
      yield* later("1 minute")
      assert.deepStrictEqual(yield* rowsLeft(storage, followed.job), { items: 0, inputs: 0, events: 0, jobs: 0 })
    }).pipe(Effect.scoped))

  it.effect("leaves a job to a follower here that takes an event once a minute, to the minute", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // 59 seconds after its first take, then a minute after each: its second take comes at 60 seconds, a minute
      // before the pass at 120, which finds it exactly a minute back.
      let takes = 0
      const followed = yield* followedJob(
        storage,
        Effect.suspend(() => later(takes++ === 0 ? "59 seconds" : "1 minute"))
      )
      yield* Deferred.succeed(followed.gate, undefined)
      const events = yield* Fiber.join(followed.following)
      assert.strictEqual(events.length, 26)
      assert.strictEqual(events.at(-1)?._tag, "JobEnded")
    }).pipe(Effect.scoped))

  it.effect("keeps no job for a follower here that is refused as it starts, past the job's time", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const followed = yield* followedJob(storage)
      // Followers that come every minute, half a minute before each pass, each refused: the stalled follower's
      // hold still ends at the pass two minutes in.
      for (const _ of [1, 2, 3]) {
        yield* later("30 seconds")
        assert.deepStrictEqual(
          yield* Effect.flip(Stream.runCollect(followed.queue.events(Echo, followed.job))),
          new JobQueue.JobNotFound({ job: followed.job })
        )
        yield* later("30 seconds")
      }
      assert.deepStrictEqual(yield* rowsLeft(storage, followed.job), { items: 0, inputs: 0, events: 0, jobs: 0 })
    }).pipe(Effect.scoped))

  it.effect("fails a follower whose job another Engine is removing, rather than give it a part of the job's events", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const followed = yield* followedJob(storage)
      // Another Engine on the same database, which knows of no follower here, removes the job as it opens, past
      // its time: its removal stops after its first transaction, whose next fails, as one that loses its disk
      // would, which leaves the job as that transaction left it.
      let eventReads = 0
      const failing = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const [strings] = args
          if (
            Array.isArray(strings) && strings[0]?.startsWith("SELECT rowid AS id FROM job_events") && ++eventReads > 1
          ) {
            return Effect.fail(new SqlError({ reason: new UnknownError({ cause: new Error("the disk is gone") }) }))
          }
          return Reflect.apply(target, self, args)
        }
      })
      yield* openQueue<never>({ ...storage, sql: failing }, { handlers: [], concurrency: 0 })
      yield* Effect.repeat(Effect.yieldNow, { until: () => eventReads > 1, times: 1_000 })
      assert.deepStrictEqual(yield* rowsLeft(storage, followed.job), { items: 25, inputs: 25, events: 6, jobs: 1 })
      yield* Deferred.succeed(followed.gate, undefined)
      assert.deepStrictEqual(
        yield* Effect.flip(Fiber.join(followed.following)),
        new JobQueue.JobNotFound({ job: followed.job })
      )
    }).pipe(Effect.scoped))

  it.effect("fails a follower whose job an Engine of an earlier version is removing, which marks it with the epoch", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const followed = yield* followedJob(storage)
      // That Engine's removal's first transaction, as it writes it: the job's time set to the epoch, written as
      // the literal it is, and the job's first 20 events gone: the one the follower has taken, and all of those it has
      // not but the last six.
      yield* storage.sql.withTransaction(Effect.gen(function*() {
        yield* storage.sql`UPDATE jobs SET expires_at = 0 WHERE id = ${followed.job}`
        yield* storage.sql`DELETE FROM job_events WHERE rowid IN
          (SELECT rowid FROM job_events WHERE job_id = ${followed.job} LIMIT 20)`
      }))
      yield* Deferred.succeed(followed.gate, undefined)
      assert.deepStrictEqual(
        yield* Effect.flip(Fiber.join(followed.following)),
        new JobQueue.JobNotFound({ job: followed.job })
      )
    }).pipe(Effect.scoped))

  it.effect("follows a job before it looks for it, so that no removal here begins between the look and the read", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // The follower's look for the job is the statement after `armed` is set: as it returns, the job is
      // cancelled, past its time at once, and the removal's pass a minute in runs.
      let armed = false
      let cancelling: Effect.Effect<void> = Effect.void
      const sql = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const [strings] = args
          const statement: unknown = Reflect.apply(target, self, args)
          if (armed && Array.isArray(strings) && strings[0]?.includes("SELECT kind, status FROM jobs j")) {
            armed = false
            if (Effect.isEffect(statement)) return Effect.tap(statement, () => cancelling)
          }
          return statement
        }
      })
      const queue = yield* openQueue<never>({ ...storage, sql }, { handlers: [], concurrency: 0, keepEndedFor: 0 })
      const job = yield* queue.submit(Echo, ["one", "two"])
      yield* later("1 second")
      cancelling = queue.cancel(job).pipe(
        Effect.andThen(later("1 minute")),
        Effect.andThen(Effect.repeat(Effect.yieldNow, { times: 100 })),
        Effect.orDie
      )
      armed = true
      const events = yield* Stream.runCollect(queue.events(Echo, job))
      assert.deepStrictEqual(events.map((event) => event._tag), ["JobEnded"])
    }).pipe(Effect.scoped))

  it.live("gives a job as it was queued, even one that ends and is past its time as it is queued", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 0, keepEndedFor: 0 })
      const waiting = yield* queue.submitAndRead(Echo, ["one", "two"])
      assert.deepStrictEqual([waiting.status, waiting.items.total, waiting.items.queued], ["running", 2, 2])
      assert.deepStrictEqual(yield* queue.get(waiting.id), waiting)
      // A job without items ends as it is queued, and one kept for no time is gone before anyone could read it.
      const ended = yield* queue.submitAndRead(Echo, [])
      assert.deepStrictEqual([ended.status, ended.items.total], ["completed", 0])
      assert.deepStrictEqual(yield* Effect.flip(queue.get(ended.id)), new JobQueue.JobNotFound({ job: ended.id }))
    }).pipe(Effect.scoped))

  it.live("finds no job another cancel ended and its time passed while this cancel waited between its check and its transaction", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 0, keepEndedFor: 0 })
      const job = yield* queue.submit(Echo, ["one"])
      // A clock of the first cancel's own, which holds it at its second reading, the one after its check that the
      // job is there and before its transaction, until the other cancel has ended the job.
      const real = yield* Clock.Clock
      const reached = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      let readings = 0
      const holding: Clock.Clock = {
        currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe(),
        currentTimeMillis: Effect.suspend(() => {
          readings += 1
          return readings === 2
            ? Deferred.succeed(reached, undefined).pipe(
              Effect.andThen(Deferred.await(go)),
              Effect.andThen(real.currentTimeMillis)
            )
            : real.currentTimeMillis
        }),
        currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe(),
        currentTimeNanos: real.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: real.monotonicTimeNanos,
        sleep: (duration) => real.sleep(duration)
      }
      const first = yield* Effect.forkChild(queue.cancel(job).pipe(Effect.provideService(Clock.Clock, holding)))
      yield* Deferred.await(reached)
      // The other ends it, kept for no time, so that it is past its time at once.
      assert.strictEqual((yield* queue.cancel(job)).status, "cancelled")
      yield* Deferred.succeed(go, undefined)
      // The first changed nothing, so it reads the job as any read finds it: not at all, its removal free to begin.
      assert.deepStrictEqual(yield* Effect.flip(Fiber.join(first)), new JobQueue.JobNotFound({ job }))
      // Held at its second of three readings: were the readings to move, the hold would no longer be where it tests.
      assert.strictEqual(readings, 3)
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
      assert.deepStrictEqual(yield* Effect.flip(everyItem(queue, Other, job)), new JobQueue.JobNotFound({ job }))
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
        (yield* everyItem(queue, Echo, job)).map(({ status, attempts }) => ({ status, attempts })),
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

  it.live("ends an item whose outcome fails to commit with why, and goes on running items", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // A deferred foreign key that recording `break`'s result breaks, which
      // SQLite reports only when the transaction commits.
      yield* storage.sql`PRAGMA foreign_keys = ON`
      yield* storage.sql`CREATE TABLE parents (id TEXT PRIMARY KEY)`
      yield* storage.sql`CREATE TABLE children (
        parent TEXT REFERENCES parents (id) DEFERRABLE INITIALLY DEFERRED
      )`
      yield* storage.sql`CREATE TRIGGER break_commit AFTER UPDATE OF status ON job_items
        WHEN (SELECT q.input FROM job_item_inputs q WHERE q.job_id = NEW.job_id AND q.position = NEW.position) = '"break"' AND NEW.status = 'succeeded'
        BEGIN INSERT INTO children (parent) VALUES ('missing'); END`
      const warnings = warningsOf(
        "A job's item's outcome could not be written, so the queue tries to write why in its place"
      )
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 1,
        lease: "300 millis"
      }).pipe(Effect.provide(warnings.layer))
      const broken = yield* queue.submit(Echo, ["break"])
      yield* eventsOf(queue, broken).pipe(Effect.timeout("4 seconds"))
      const [item] = yield* everyItem(queue, Echo, broken)
      assert.strictEqual(item?.status, "abandoned")
      assert.strictEqual(item?.attempts, 1)
      assert.match(
        item?.outcome?._tag === "Abandoned" ? item.outcome.reason : "",
        /^its outcome could not be written: .*FOREIGN KEY constraint failed/
      )
      assert.strictEqual(yield* warnings.count, 1)
      // The item loop went on.
      const after = yield* queue.submit(Echo, ["one"])
      yield* eventsOf(queue, after).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(yield* outcomesOf(queue, after), [{
        status: "succeeded",
        outcome: { _tag: "Succeeded", result: "ONE" }
      }])
    }).pipe(Effect.scoped))

  it.live("leaves an item to its lease when its short outcome is refused too, and goes on running items", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // Recording `break`'s result breaks a deferred foreign key, and its
      // short outcome in its place is refused for a reason of its own, both
      // at its first start.
      yield* storage.sql`PRAGMA foreign_keys = ON`
      yield* storage.sql`CREATE TABLE parents (id TEXT PRIMARY KEY)`
      yield* storage.sql`CREATE TABLE children (
        parent TEXT REFERENCES parents (id) DEFERRABLE INITIALLY DEFERRED
      )`
      yield* storage.sql`CREATE TRIGGER break_commit AFTER UPDATE OF status ON job_items
        WHEN (SELECT q.input FROM job_item_inputs q WHERE q.job_id = NEW.job_id AND q.position = NEW.position) = '"break"' AND NEW.status = 'succeeded' AND NEW.attempts = 1
        BEGIN INSERT INTO children (parent) VALUES ('missing'); END`
      yield* storage.sql`CREATE TRIGGER refuse_short AFTER UPDATE OF status ON job_items
        WHEN (SELECT q.input FROM job_item_inputs q WHERE q.job_id = NEW.job_id AND q.position = NEW.position) = '"break"' AND NEW.status = 'abandoned' AND NEW.attempts = 1
        BEGIN SELECT RAISE(ABORT, 'the short outcome is refused'); END`
      const tried = warningsOf(
        "A job's item's outcome could not be written, so the queue tries to write why in its place"
      )
      const failedRounds = warningsOf("The job queue could not run its items")
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 1,
        lease: "300 millis"
      }).pipe(Effect.provide(Logger.layer([tried.logger, failedRounds.logger])))
      const broken = yield* queue.submit(Echo, ["break"])
      // The short outcome was tried and refused, and the item loop went on:
      // the item runs again once its lease runs out, and its second record
      // commits.
      const reasons = yield* failedRounds.reasons.pipe(
        Effect.repeat({ until: (logged) => logged.length > 0 }),
        Effect.timeout("4 seconds")
      )
      assert.strictEqual(yield* tried.count, 1)
      assert.match(reasons[0] ?? "", /the short outcome is refused/)
      const after = yield* queue.submit(Echo, ["one"])
      yield* eventsOf(queue, after).pipe(Effect.timeout("4 seconds"))
      yield* eventsOf(queue, broken).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(
        (yield* everyItem(queue, Echo, broken)).map(({ status, attempts }) => ({ status, attempts })),
        [{ status: "succeeded", attempts: 2 }]
      )
    }).pipe(Effect.scoped))

  it.live("writes why in an outcome's place for a full database, and leaves to its lease an outcome whose refusal may pass", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // Recording `flaky`'s result fails at its first start with a plain
      // SQLITE_ERROR, malformed JSON, which a retry need not meet again.
      yield* storage.sql`CREATE TRIGGER flaky AFTER UPDATE OF status ON job_items
        WHEN (SELECT q.input FROM job_item_inputs q WHERE q.job_id = NEW.job_id AND q.position = NEW.position) = '"flaky"' AND NEW.status = 'succeeded' AND NEW.attempts = 1
        BEGIN SELECT json('{'); END`
      const tried = warningsOf(
        "A job's item's outcome could not be written, so the queue tries to write why in its place"
      )
      const failedRounds = warningsOf("The job queue could not run its items")
      // `large` gives a result far larger than the room the database is left below.
      const handler = JobQueue.handle(Echo, (word) => Effect.succeed(word === "large" ? "x".repeat(1_000_000) : word))
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1, lease: "300 millis" }).pipe(
        Effect.provide(Logger.layer([tried.logger, failedRounds.logger]))
      )
      const [counted] = yield* storage.sql<
        { readonly pages: number }
      >`SELECT page_count AS pages FROM pragma_page_count()`
      // A pragma takes no parameters; the number is the test's own. SQLite
      // refuses a write past it as it refuses one on a full disk.
      yield* storage.sql.unsafe(`PRAGMA max_page_count = ${(counted?.pages ?? 0) + 64}`)
      const job = yield* queue.submit(Echo, ["flaky", "large"])
      yield* eventsOf(queue, job).pipe(Effect.timeout("4 seconds"))
      const [flaky, large] = yield* everyItem(queue, Echo, job)
      // The refusal that may pass: no short outcome, and the item's second start recorded.
      assert.deepStrictEqual([flaky?.status, flaky?.attempts], ["succeeded", 2])
      assert.strictEqual(yield* failedRounds.count, 1)
      // The full database: why, in the outcome's place, at the first start.
      assert.deepStrictEqual([large?.status, large?.attempts], ["abandoned", 1])
      assert.match(
        large?.outcome?._tag === "Abandoned" ? large.outcome.reason : "",
        /^its outcome could not be written: .*database or disk is full/
      )
      // Tried once, for the full database alone.
      const reasons = yield* tried.reasons
      assert.strictEqual(reasons.length, 1)
      assert.match(reasons[0] ?? "", /database or disk is full/)
    }).pipe(Effect.scoped))

  it.live("ends an item whose outcome a full database refuses with why, written in its place, and starts it once", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const runs = yield* Ref.make(0)
      // A result far larger than the room the database is left below.
      const large = JobQueue.handle(
        Echo,
        (word) =>
          Ref.update(runs, (count) => count + 1).pipe(Effect.as(word === "large" ? "x".repeat(1_000_000) : word))
      )
      const queue = yield* openQueue(storage, { handlers: [large], concurrency: 1, lease: "300 millis" })
      // SQLite refuses a write past this as it refuses one on a full disk,
      // with SQLITE_FULL: the database stands in for a small disk.
      const [counted] = yield* storage.sql<
        { readonly pages: number }
      >`SELECT page_count AS pages FROM pragma_page_count()`
      // A pragma takes no parameters; the number is the test's own.
      yield* storage.sql.unsafe(`PRAGMA max_page_count = ${(counted?.pages ?? 0) + 64}`)
      const job = yield* queue.submit(Echo, ["large"])
      yield* eventsOf(queue, job).pipe(Effect.timeout("4 seconds"))
      const [item] = yield* everyItem(queue, Echo, job)
      assert.strictEqual(item?.status, "abandoned")
      assert.match(
        item?.outcome?._tag === "Abandoned" ? item.outcome.reason : "",
        /^its outcome could not be written: .*database or disk is full/
      )
      assert.strictEqual(yield* Ref.get(runs), 1)
      assert.strictEqual((yield* queue.get(job)).status, "completed")
    }).pipe(Effect.scoped))

  it.live("ends the item whose outcome would take its job past maxStoredBytes, and the items not yet started, never starting them", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const { handler, started } = yield* thousands(Bounded)
      const items = ["a", "b", "c", "d", "e"]
      // Each input is a word in quotes: three bytes. Two results fit, and the
      // third does not.
      const maxStoredBytes = 3 * items.length + 2 * thousandOutcomeBytes + thousandOutcomeBytes - 1
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1, maxStoredBytes })
      const job = yield* queue.submit(Bounded, items)
      const events = yield* Stream.runCollect(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(
        (yield* everyItem(queue, Bounded, job)).map(({ status, attempts, outcome }) => ({ status, attempts, outcome })),
        [
          { status: "succeeded", attempts: 1, outcome: { _tag: "Succeeded", result: thousand } },
          { status: "succeeded", attempts: 1, outcome: { _tag: "Succeeded", result: thousand } },
          { status: "failed", attempts: 1, outcome: { _tag: "Failed", error: { word: "ran: Succeeded" } } },
          { status: "failed", attempts: 0, outcome: { _tag: "Failed", error: { word: "unstarted" } } },
          { status: "failed", attempts: 0, outcome: { _tag: "Failed", error: { word: "unstarted" } } }
        ]
      )
      assert.deepStrictEqual(yield* started, ["a", "b", "c"])
      // One event for each item, in order, and the job's.
      assert.deepStrictEqual(
        events.map((event) =>
          event._tag === "ItemEnded" ? event.position : event._tag === "JobEnded" ? event.status : event._tag
        ),
        [0, 1, 2, 3, 4, "completed"]
      )
      assert.deepStrictEqual(events.map((event) => event.sequence), [1, 2, 3, 4, 5, 6])
      // What it keeps: the inputs and the two results it kept, within the bound.
      const [kept] = yield* storage.sql<{ readonly stored: number }>`SELECT stored_bytes AS stored FROM jobs`
      assert.strictEqual(kept?.stored, 3 * items.length + 2 * thousandOutcomeBytes)
    }).pipe(Effect.scoped))

  it.live("ends an item whose outcome takes more than one item's may with its kind's error, and goes on with the others", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const handler = JobQueue.handle(Bounded, (word) => Effect.succeed(word === "large" ? "x".repeat(3_000) : word))
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1 })
      const job = yield* queue.submit(Bounded, ["large", "small"])
      yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      const tooLarge = Buffer.byteLength(JSON.stringify({ _tag: "Succeeded", result: "x".repeat(3_000) }))
      assert.deepStrictEqual(
        (yield* everyItem(queue, Bounded, job)).map(({ status, outcome }) => ({ status, outcome })),
        [
          { status: "failed", outcome: { _tag: "Failed", error: { word: `too large: ${tooLarge}` } } },
          { status: "succeeded", outcome: { _tag: "Succeeded", result: "small" } }
        ]
      )
      // The short error is not counted: the job keeps its inputs and the result it kept.
      const [kept] = yield* storage.sql<{ readonly stored: number }>`SELECT stored_bytes AS stored FROM jobs`
      assert.strictEqual(
        kept?.stored,
        Buffer.byteLength(`"large""small"`) + Buffer.byteLength(JSON.stringify({ _tag: "Succeeded", result: "small" }))
      )
    }).pipe(Effect.scoped))

  it.live("keeps its job from starting more items in the same transaction that finds an outcome no room, before it ends them", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const { handler, started } = yield* thousands(Bounded)
      const items = ["a", "b", "c"]
      const maxStoredBytes = 3 * items.length + thousandOutcomeBytes + thousandOutcomeBytes - 1
      // The first Engine's client, paused after the transaction that finds
      // `b`'s outcome no room, while a second Engine claims.
      const noRoom = yield* Deferred.make<void>()
      const goOn = yield* Deferred.make<void>()
      let paused = false
      const pausing = new Proxy(storage.sql, {
        get: (target, property, receiver) =>
          property === "withTransaction"
            ? <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              target.withTransaction(effect).pipe(Effect.tap((value) => {
                if (paused || value !== "over") return Effect.void
                paused = true
                return Deferred.succeed(noRoom, undefined).pipe(Effect.andThen(Deferred.await(goOn)))
              }))
            : Reflect.get(target, property, receiver)
      })
      const first = yield* openQueue(Storage.Storage.of({ sql: pausing, newer: Storage.neverNewer }), {
        handlers: [handler],
        concurrency: 1,
        maxStoredBytes
      })
      const job = yield* first.submit(Bounded, items)
      yield* Deferred.await(noRoom).pipe(Effect.timeout("4 seconds"))
      yield* openQueue(storage, { handlers: [handler], concurrency: 1, maxStoredBytes })
      // The second Engine takes up `c` while the first is paused: it ends it, or, without the bound kept, starts it.
      yield* everyItem(first, Bounded, job).pipe(
        Effect.repeat({ until: (all) => all[2]?.status !== "queued" }),
        Effect.timeout("4 seconds")
      )
      yield* Deferred.succeed(goOn, undefined)
      yield* Stream.runDrain(first.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(yield* started, ["a", "b"])
      assert.deepStrictEqual(
        (yield* everyItem(first, Bounded, job)).map(({ outcome }) => outcome),
        [
          { _tag: "Succeeded", result: thousand },
          { _tag: "Failed", error: { word: "ran: Succeeded" } },
          { _tag: "Failed", error: { word: "unstarted" } }
        ]
      )
    }).pipe(Effect.scoped))

  it.live("keeps its job from starting more items in the transaction that finds an outcome past both bounds", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const runs = yield* Ref.make<ReadonlyArray<string>>([])
      const handler = JobQueue.handle(
        Bounded,
        (word) => Ref.update(runs, (all) => [...all, word]).pipe(Effect.as(word === "large" ? "x".repeat(3_000) : word))
      )
      const items = ["large", "b"]
      const maxStoredBytes = items.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0) + 100
      const noRoom = yield* Deferred.make<void>()
      const goOn = yield* Deferred.make<void>()
      let paused = false
      const pausing = new Proxy(storage.sql, {
        get: (target, property, receiver) =>
          property === "withTransaction"
            ? <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              target.withTransaction(effect).pipe(Effect.tap((value) => {
                if (paused || value !== "over") return Effect.void
                paused = true
                return Deferred.succeed(noRoom, undefined).pipe(Effect.andThen(Deferred.await(goOn)))
              }))
            : Reflect.get(target, property, receiver)
      })
      const first = yield* openQueue(Storage.Storage.of({ sql: pausing, newer: Storage.neverNewer }), {
        handlers: [handler],
        concurrency: 1,
        maxStoredBytes
      })
      const job = yield* first.submit(Bounded, items)
      yield* Deferred.await(noRoom).pipe(Effect.timeout("4 seconds"))
      yield* openQueue(storage, { handlers: [handler], concurrency: 1, maxStoredBytes })
      yield* everyItem(first, Bounded, job).pipe(
        Effect.repeat({ until: (all) => all[1]?.status !== "queued" }),
        Effect.timeout("4 seconds")
      )
      yield* Deferred.succeed(goOn, undefined)
      yield* Stream.runDrain(first.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(yield* Ref.get(runs), ["large"])
      assert.deepStrictEqual(
        (yield* everyItem(first, Bounded, job)).map(({ outcome }) => outcome),
        [{ _tag: "Failed", error: { word: "ran: Succeeded" } }, { _tag: "Failed", error: { word: "unstarted" } }]
      )
    }).pipe(Effect.scoped))

  it.live("ends an item that had started before its job reached its bound with the error for that, and one never started with its own", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const waiting = yield* openQueue(storage, { handlers: [JobQueue.handle(Bounded, echo)], concurrency: 0 })
      const job = yield* waiting.submit(Bounded, ["a", "b"])
      // As an Engine leaves an item it stopped while running it, and a job
      // that reached its bound.
      yield* storage.sql`UPDATE job_items SET started = 1 WHERE position = 0`
      yield* storage.sql`UPDATE jobs SET bounded = 1, max_stored_bytes = 10`
      const { handler, started } = yield* thousands(Bounded)
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1 })
      yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(
        (yield* everyItem(queue, Bounded, job)).map(({ outcome }) => outcome),
        [{ _tag: "Failed", error: { word: "started before" } }, { _tag: "Failed", error: { word: "unstarted" } }]
      )
      assert.deepStrictEqual(yield* started, [])
    }).pipe(Effect.scoped))

  it.live("ends the item that reached its job's bound with its error, and runs the jobs after it, when one of its items waiting cannot end", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const { handler, started } = yield* thousands(Bounded)
      const items = Array.from({ length: 300 }, (_, index) => `item ${index}`)
      // Ending the last item while it waits in the queue is refused, as a
      // full disk refuses a write.
      yield* storage.sql`CREATE TRIGGER refuse_last BEFORE UPDATE OF status ON job_items
        WHEN NEW.position = 299 AND OLD.status = 'queued' AND NEW.status = 'failed'
        BEGIN SELECT RAISE(ABORT, 'refused'); END`
      // No room for any result: the first ends the job.
      const inputs = items.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0)
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1, maxStoredBytes: inputs })
      const job = yield* queue.submit(Bounded, items)
      const first = yield* everyItem(queue, Bounded, job).pipe(
        Effect.map(([item]) => item),
        Effect.repeat({ until: (item) => item?.status === "failed" }),
        Effect.timeout("4 seconds")
      )
      assert.deepStrictEqual([first?.attempts, first?.outcome], [1, {
        _tag: "Failed",
        error: { word: "ran: Succeeded" }
      }])
      // A job queued after it goes on, though its last item cannot end.
      const after = yield* queue.submit(Bounded, ["later"])
      yield* Stream.runDrain(queue.events(Bounded, after)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(yield* started, ["item 0", "later"])
    }).pipe(Effect.scoped))

  it.live("bounds a job submitted before jobs had bounds by the Engine's own", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const { handler, started } = yield* thousands(Bounded)
      const items = ["a", "b", "c"]
      // Submitted with no bound, as a job queued before the bound was is kept.
      const before = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
      const job = yield* before.submit(Bounded, items)
      const maxStoredBytes = 3 * items.length + thousandOutcomeBytes + thousandOutcomeBytes - 1
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1, maxStoredBytes })
      yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(
        (yield* everyItem(queue, Bounded, job)).map(({ outcome }) =>
          outcome?._tag === "Failed" ? outcome.error.word : "kept"
        ),
        ["kept", "ran: Succeeded", "unstarted"]
      )
      assert.deepStrictEqual(yield* started, ["a", "b"])
    }).pipe(Effect.scoped))

  it.live("ends its job's items not yet started when an outcome is larger than one item's may and its job could not have held it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const handler = JobQueue.handle(Bounded, (word) => Effect.succeed(word === "large" ? "x".repeat(3_000) : word))
      const items = ["large", "b"]
      const maxStoredBytes = items.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0) + 100
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1, maxStoredBytes })
      const job = yield* queue.submit(Bounded, items)
      yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(
        (yield* everyItem(queue, Bounded, job)).map(({ outcome }) => outcome),
        [{ _tag: "Failed", error: { word: "ran: Succeeded" } }, { _tag: "Failed", error: { word: "unstarted" } }]
      )
    }).pipe(Effect.scoped))

  it.live("counts none of the queue's own short outcomes, and never puts its job's error in their place", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // `die` dies, which the queue keeps as a short reason of its own.
      const items = ["die", "b"]
      const inputs = items.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0)
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Bounded, echo)],
        concurrency: 1,
        maxStoredBytes: inputs
      })
      const job = yield* queue.submit(Bounded, items)
      yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      const [died, b] = yield* everyItem(queue, Bounded, job)
      assert.deepStrictEqual(died?.outcome, { _tag: "Abandoned", reason: "it died: the handler broke" })
      assert.deepStrictEqual(b?.outcome, { _tag: "Failed", error: { word: "ran: Succeeded" } })
    }).pipe(Effect.scoped))

  it.live("ends an item whose outcome is too long to write as one string with its kind's error for one too large", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const handler = JobQueue.handle(Unwritable, (word) => Effect.succeed(word === "long" ? tooLongToWrite : word))
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1 })
      const job = yield* queue.submit(Unwritable, ["long", "short"])
      yield* Stream.runDrain(queue.events(Unwritable, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual((yield* everyItem(queue, Unwritable, job)).map(({ outcome }) => outcome), [
        { _tag: "Failed", error: { word: "too large: more than one string holds" } },
        { _tag: "Succeeded", result: "short" }
      ])
    }).pipe(Effect.scoped))

  it.live("ends its job's items waiting when an outcome too long to write is more than its job's room", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const handler = JobQueue.handle(Unwritable, (word) => Effect.succeed(word === "long" ? tooLongToWrite : word))
      // Room for 100,000,000 bytes, and such an outcome takes more than 536,870,888.
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1, maxStoredBytes: 100_000_000 })
      const job = yield* queue.submit(Unwritable, ["long", "short"])
      yield* Stream.runDrain(queue.events(Unwritable, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual((yield* everyItem(queue, Unwritable, job)).map(({ outcome }) => outcome), [
        { _tag: "Failed", error: { word: "ran: Succeeded" } },
        { _tag: "Failed", error: { word: "unstarted" } }
      ])
    }).pipe(Effect.scoped))

  it.live("ends its job's items waiting when an outcome too long to write leaves its job exactly as many bytes as one string holds", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const handler = JobQueue.handle(Unwritable, (word) => Effect.succeed(word === "long" ? tooLongToWrite : word))
      const items = ["long", "short"]
      const inputs = items.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0)
      // Such an outcome takes more characters than one string holds, each at
      // least a byte, so this room is not enough for it.
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        maxStoredBytes: inputs + JobQueue.maxStringLength
      })
      const job = yield* queue.submit(Unwritable, items)
      yield* Stream.runDrain(queue.events(Unwritable, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual((yield* everyItem(queue, Unwritable, job)).map(({ outcome }) => outcome), [
        { _tag: "Failed", error: { word: "ran: Succeeded" } },
        { _tag: "Failed", error: { word: "unstarted" } }
      ])
    }).pipe(Effect.scoped))

  it.live("ends an item of a job that reached its bound whose Engine stopped while it ran, once its lease runs out, as one started before", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const waiting = yield* openQueue(storage, { handlers: [JobQueue.handle(Bounded, echo)], concurrency: 0 })
      const job = yield* waiting.submit(Bounded, ["a", "b"])
      // As an Engine that died while running `a` leaves it, and a job at its bound.
      yield* storage.sql`UPDATE job_items
        SET status = 'running', lease = 'gone', lease_expires_at = 0, attempts = 1, started = 1 WHERE position = 0`
      yield* storage.sql`UPDATE jobs SET bounded = 1, max_stored_bytes = 10`
      const { handler, started } = yield* thousands(Bounded)
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1 })
      yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(
        (yield* everyItem(queue, Bounded, job)).map(({ outcome }) => outcome),
        [{ _tag: "Failed", error: { word: "started before" } }, { _tag: "Failed", error: { word: "unstarted" } }]
      )
      assert.strictEqual((yield* queue.get(job)).status, "completed")
      assert.deepStrictEqual(yield* started, [])
    }).pipe(Effect.scoped))

  it.live("leaves to run an item of a job that reached its bound whose lease was renewed as the queue went to end it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const waiting = yield* openQueue(storage, { handlers: [JobQueue.handle(Bounded, echo)], concurrency: 0 })
      const job = yield* waiting.submit(Bounded, ["a"])
      yield* storage.sql`UPDATE job_items
        SET status = 'running', lease = 'live', lease_expires_at = 0, attempts = 1, started = 1`
      yield* storage.sql`UPDATE jobs SET bounded = 1, max_stored_bytes = 10`
      // The queue's first transaction, which would end `a`, waits until the
      // Engine running `a` has renewed its lease, and then says what it did.
      const reached = yield* Deferred.make<void>()
      const renewed = yield* Deferred.make<void>()
      const result = yield* Deferred.make<unknown>()
      let first = true
      const waitingForRenewal = new Proxy(storage.sql, {
        get: (target, property, receiver) =>
          property === "withTransaction"
            ? <A, E, R>(effect: Effect.Effect<A, E, R>) => {
              if (!first) return target.withTransaction(effect)
              first = false
              return Deferred.succeed(reached, undefined).pipe(
                Effect.andThen(Deferred.await(renewed)),
                Effect.andThen(target.withTransaction(effect)),
                Effect.tap((value) => Deferred.succeed(result, value))
              )
            }
            : Reflect.get(target, property, receiver)
      })
      yield* openQueue(Storage.Storage.of({ sql: waitingForRenewal, newer: Storage.neverNewer }), {
        handlers: [JobQueue.handle(Bounded, echo)],
        concurrency: 1
      })
      yield* Deferred.await(reached).pipe(Effect.timeout("4 seconds"))
      yield* storage.sql`UPDATE job_items SET lease_expires_at = ${Date.now() + 60_000}`
      yield* Deferred.succeed(renewed, undefined)
      assert.strictEqual(yield* Deferred.await(result).pipe(Effect.timeout("4 seconds")), "lost")
      const [item] = yield* everyItem(waiting, Bounded, job)
      assert.deepStrictEqual([item?.status, item?.outcome], ["running", undefined])
    }).pipe(Effect.scoped))

  it.live("tries again an item of a job that reached its bound whose end was refused, and ends the other jobs' meanwhile", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const waiting = yield* openQueue(storage, { handlers: [JobQueue.handle(Bounded, echo)], concurrency: 0 })
      const stuck = yield* waiting.submit(Bounded, ["a", "b"])
      const other = yield* waiting.submit(Bounded, ["c"])
      yield* storage.sql`UPDATE jobs SET bounded = 1, max_stored_bytes = 10`
      // Ending `a` is refused, as a full disk refuses it, until the trigger goes.
      yield* storage.sql`CREATE TRIGGER refuse_a BEFORE UPDATE OF status ON job_items
        WHEN (SELECT q.input FROM job_item_inputs q WHERE q.job_id = NEW.job_id AND q.position = NEW.position) = '"a"' AND NEW.status = 'failed' BEGIN SELECT RAISE(ABORT, 'refused'); END`
      const queue = yield* openQueue(storage, { handlers: [JobQueue.handle(Bounded, echo)], concurrency: 1 })
      yield* Stream.runDrain(queue.events(Bounded, other)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual((yield* everyItem(queue, Bounded, stuck)).map(({ status }) => status), [
        "queued",
        "failed"
      ])
      // Room returns, and nothing tells the queue: it tries again by itself.
      yield* storage.sql`DROP TRIGGER refuse_a`
      yield* Stream.runDrain(queue.events(Bounded, stuck)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual((yield* everyItem(queue, Bounded, stuck)).map(({ status }) => status), [
        "failed",
        "failed"
      ])
    }).pipe(Effect.scoped))

  it.live("tries again an item of a job that reached its bound whose end was refused, though the wall clock stepped back meanwhile", () =>
    Effect.gen(function*() {
      // The live clock, but for its wall time, which steps an hour back once the refusal has come.
      const wall = steppedBy(yield* Clock.Clock, -hour)
      const storage = yield* memoryStorage
      const waiting = yield* openQueue(storage, { handlers: [JobQueue.handle(Bounded, echo)], concurrency: 0 })
      const stuck = yield* waiting.submit(Bounded, ["a"])
      const other = yield* waiting.submit(Bounded, ["b"])
      yield* storage.sql`UPDATE jobs SET bounded = 1, max_stored_bytes = 10`
      yield* storage.sql`CREATE TRIGGER refuse_a BEFORE UPDATE OF status ON job_items
        WHEN (SELECT q.input FROM job_item_inputs q WHERE q.job_id = NEW.job_id AND q.position = NEW.position) = '"a"' AND NEW.status = 'failed' BEGIN SELECT RAISE(ABORT, 'refused'); END`
      const queue = yield* openQueue(storage, { handlers: [JobQueue.handle(Bounded, echo)], concurrency: 1 }).pipe(
        Effect.provideService(Clock.Clock, wall.clock)
      )
      // `a` comes first, so it has been refused once `b` has ended.
      yield* Stream.runDrain(queue.events(Bounded, other)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual((yield* everyItem(queue, Bounded, stuck)).map(({ status }) => status), ["queued"])
      wall.step()
      yield* storage.sql`DROP TRIGGER refuse_a`
      // Tried again a second after its refusal, not an hour and a second.
      yield* Stream.runDrain(queue.events(Bounded, stuck)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual((yield* everyItem(queue, Bounded, stuck)).map(({ status }) => status), ["failed"])
    }).pipe(Effect.scoped))

  it.effect("ends an item of a job that reached its bound after more refused ones than one claim tries, before trying them again, however long each refusal takes", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const waiting = yield* openQueue(storage, { handlers: [JobQueue.handle(Bounded, echo)], concurrency: 0 })
      yield* waiting.submit(Bounded, Array.from({ length: 40 }, (_, index) => `stuck ${index}`))
      const after = yield* waiting.submit(Bounded, ["after"])
      yield* storage.sql`UPDATE jobs SET bounded = 1, max_stored_bytes = 10`
      // Ending any of `stuck`'s items is refused, as a full disk refuses it,
      // and each refusal takes 60 milliseconds of the test's clock: 20 of
      // them, as many as one claim ends at most, take longer than a refused
      // item waits. The client counts the refusals, and how many there had
      // been when `after` first reads as ended.
      yield* storage.sql`CREATE TRIGGER refuse_stuck BEFORE UPDATE OF status ON job_items
        WHEN (SELECT q.input FROM job_item_inputs q WHERE q.job_id = NEW.job_id AND q.position = NEW.position) GLOB '"stuck *' AND NEW.status = 'failed' BEGIN SELECT RAISE(ABORT, 'refused'); END`
      let refusals = 0
      let refusalsBeforeAfter: number | undefined
      const slow = new Proxy(storage.sql, {
        get: (target, property, receiver) =>
          property === "withTransaction"
            ? <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              target.withTransaction(effect).pipe(
                Effect.tapError(() =>
                  Effect.sync(() => (refusals += 1)).pipe(Effect.andThen(TestClock.adjust("60 millis")))
                ),
                Effect.tap(() =>
                  refusalsBeforeAfter !== undefined
                    ? Effect.void
                    : target<{ readonly status: string }>`SELECT i.status FROM job_items i
                      JOIN job_item_inputs q ON q.job_id = i.job_id AND q.position = i.position WHERE q.input = '"after"'`
                      .pipe(
                        Effect.map(([item]) => {
                          if (item?.status === "failed") refusalsBeforeAfter = refusals
                        }),
                        Effect.orDie
                      )
                )
              )
            : Reflect.get(target, property, receiver)
      })
      const queue = yield* openQueue(Storage.Storage.of({ sql: slow, newer: Storage.neverNewer }), {
        handlers: [JobQueue.handle(Bounded, echo)],
        concurrency: 1
      })
      yield* Stream.runDrain(queue.events(Bounded, after)).pipe(Effect.timeout("10 seconds"))
      // Every stuck item was tried once, and none again, before `after` ended.
      assert.strictEqual(refusalsBeforeAfter, 40)
    }).pipe(Effect.scoped))

  it.live(
    "ends with why an item whose job reached its bound, when its kind's error in place of its outcome is refused for good",
    endsWithWhyWhenRefused
  )

  it.live("ends with why an item whose job reached its bound, when its kind's error in place of its outcome is refused for good, though the logger fails on every line", () =>
    endsWithWhyWhenRefused().pipe(Effect.provide(failingLogs)))

  it("raises a kind's bound for one item's outcome to a whole number that holds the queue's own outcome", () => {
    assert.strictEqual(smallKind(33).maxOutcomeBytes, 1024)
    assert.strictEqual(smallKind(1500.5).maxOutcomeBytes, 1501)
    assert.strictEqual(smallKind(2000).maxOutcomeBytes, 2000)
    assert.strictEqual(smallKind(Number.NaN).maxOutcomeBytes, 1024)
    assert.strictEqual(smallKind(-Infinity).maxOutcomeBytes, 1024)
    // As one left out.
    assert.strictEqual(smallKind(Infinity).maxOutcomeBytes, undefined)
  })

  it.live("gives up on an item whose kind's error in place of its outcome takes more than one item's outcome may", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const handler = JobQueue.handle(Wordy, (word) => Effect.succeed(word.repeat(1_000)))
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1 })
      const job = yield* queue.submit(Wordy, ["a"])
      yield* Stream.runDrain(queue.events(Wordy, job)).pipe(Effect.timeout("4 seconds"))
      const [item] = yield* everyItem(queue, Wordy, job)
      assert.deepStrictEqual(item?.outcome, {
        _tag: "Abandoned",
        reason: "its outcome took 1032 bytes, more than the 1024 bytes one item's may"
      })
    }).pipe(Effect.scoped))

  it.live("cuts short why it gave up on an item whose reason would be too long for one string as JSON, and logs its start", () => {
    // The lines the log wrote as JSON, as the command line writes it.
    const lines: Array<string> = []
    return Effect.gen(function*() {
      const storage = yield* memoryStorage
      // Each NUL is six characters as JSON: 540,000,000 of them, more than
      // one string holds. The handler dies with an `Error` of them, with the
      // string itself, or with an object holding a value that refuses to be
      // written as JSON, as V8 refuses one past its longest string, which
      // Effect cannot render for a log.
      const message = "\u0000".repeat(90_000_000)
      const defects: Record<string, unknown> = {
        error: new Error(message),
        string: message,
        object: { data: tooLongToWrite }
      }
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, (word) => Effect.die(defects[word]))],
        concurrency: 1
      })
      const job = yield* queue.submit(Echo, ["error", "string", "object"])
      yield* eventsOf(queue, job).pipe(Effect.timeout("4 seconds"))
      const items = yield* everyItem(queue, Echo, job)
      assert.deepStrictEqual(items.map(({ status }) => status), ["abandoned", "abandoned", "abandoned"])
      for (const item of items.slice(0, 2)) {
        const reason = item.outcome?._tag === "Abandoned" ? item.outcome.reason : ""
        // Why, then as many NULs as fit, then an ellipsis.
        assert.isAbove(reason.length, 1000)
        assert.strictEqual(reason, `it died: ${"\u0000".repeat(reason.length - 10)}…`)
      }
      // One line for each, with the start of its message alone.
      const died = lines.filter((line) => line.includes("A job's item died"))
      assert.strictEqual(died.length, 3)
      for (const line of died) assert.include(line, "begins:")
      assert.include(died[2] ?? "", "that cannot be rendered")
    }).pipe(
      Effect.scoped,
      Effect.provide(Logger.layer([Logger.map(Logger.formatJson, (line) => {
        lines.push(line)
      })]))
    )
  })

  it.live("ends at its first start an item whose defect does not convert to text, or has no message of text, and one that died, when the logger fails on every line", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const defects: Record<string, unknown> = {
        bare: Object.create(null),
        // As Effect makes one, as `Effect.fromNullishOr` does.
        none: new Cause.NoSuchElementError(),
        null: Object.assign(new Error("original"), { message: null })
      }
      const queue = yield* openQueue(storage, {
        handlers: [
          JobQueue.handle(Echo, (word) => word in defects ? Effect.die(defects[word]) : echo(word))
        ],
        concurrency: 1
      })
      const job = yield* queue.submit(Echo, ["bare", "none", "null", "die"])
      yield* eventsOf(queue, job).pipe(Effect.timeout("4 seconds"))
      const items = yield* everyItem(queue, Echo, job)
      assert.deepStrictEqual(items.map(({ attempts }) => attempts), [1, 1, 1, 1])
      assert.deepStrictEqual(yield* outcomesOf(queue, job), [
        {
          status: "abandoned",
          outcome: { _tag: "Abandoned", reason: "it died: a defect that cannot be written as text" }
        },
        { status: "abandoned", outcome: { _tag: "Abandoned", reason: "it died: NoSuchElementError" } },
        { status: "abandoned", outcome: { _tag: "Abandoned", reason: "it died: Error: null" } },
        { status: "abandoned", outcome: { _tag: "Abandoned", reason: "it died: the handler broke" } }
      ])
    }).pipe(Effect.scoped, Effect.provide(failingLogs)))

  it.live("ends at its first start an item whose outcome's writing throws what does not convert to text", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // One throws an object with no prototype; one a `RangeError` whose
      // message cannot be read.
      const refusing: Record<string, unknown> = {
        bare: refusingToJson(() => Object.create(null)),
        unread: refusingToJson(() =>
          Object.defineProperty(new RangeError("Invalid string length"), "message", {
            get: () => {
              throw new Error("the message cannot be read")
            }
          })
        )
      }
      const handler = JobQueue.handle(Unwritable, (word) => Effect.succeed(refusing[word]))
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1 })
      const job = yield* queue.submit(Unwritable, ["bare", "unread"])
      yield* Stream.runDrain(queue.events(Unwritable, job)).pipe(Effect.timeout("4 seconds"))
      const items = yield* everyItem(queue, Unwritable, job)
      assert.deepStrictEqual(items.map(({ attempts, outcome }) => [attempts, outcome]), [[1, {
        _tag: "Abandoned",
        reason: "its outcome cannot be kept: an error that cannot be written as text"
      }], [1, {
        _tag: "Abandoned",
        reason: "its outcome cannot be kept: an error that cannot be written as text"
      }]])
    }).pipe(Effect.scoped))

  it.live("cuts short why it gave up on an item, to one item's bound and at most 16,384 bytes, without splitting a character", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // A defect whose message alone, of quotes and characters of four
      // bytes, takes far more than either bound.
      const message = "\"🦊".repeat(50_000)
      const dies = () => Effect.die(new Error(message))
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Bounded, dies), JobQueue.handle(Echo, dies)],
        concurrency: 1
      })
      const bounded = yield* queue.submit(Bounded, ["a"])
      const unbounded = yield* queue.submit(Echo, ["b"])
      yield* Stream.runDrain(queue.events(Bounded, bounded)).pipe(Effect.timeout("4 seconds"))
      yield* eventsOf(queue, unbounded)
      const rows = yield* storage.sql<{ readonly bytes: number }>`SELECT octet_length(i.outcome) AS bytes
        FROM job_items i JOIN jobs j ON j.id = i.job_id ORDER BY j.sequence`
      const [boundedItem] = yield* everyItem(queue, Bounded, bounded)
      const [unboundedItem] = yield* everyItem(queue, Echo, unbounded)
      for (const [item, row, most] of [[boundedItem, rows[0], 2000], [unboundedItem, rows[1], 16_384]] as const) {
        assert.isAtMost(row?.bytes ?? Infinity, most)
        assert.isAbove(row?.bytes ?? 0, most - 12)
        assert.match(item?.outcome?._tag === "Abandoned" ? item.outcome.reason : "", /^it died: ("🦊)+"?…$/u)
      }
    }).pipe(Effect.scoped))

  it.live("stops looking again for an item whose end was refused once its job is cancelled", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const waiting = yield* openQueue(storage, { handlers: [JobQueue.handle(Bounded, echo)], concurrency: 0 })
      const job = yield* waiting.submit(Bounded, ["a"])
      yield* storage.sql`UPDATE jobs SET bounded = 1, max_stored_bytes = 10`
      // Ending `a` is refused, as a full disk refuses it; the queue's client
      // counts its transactions, and says when the first was refused.
      yield* storage.sql`CREATE TRIGGER refuse_a BEFORE UPDATE OF status ON job_items
        WHEN NEW.status = 'failed' BEGIN SELECT RAISE(ABORT, 'refused'); END`
      const refused = yield* Deferred.make<void>()
      let transactions = 0
      const counting = new Proxy(storage.sql, {
        get: (target, property, receiver) =>
          property === "withTransaction"
            ? <A, E, R>(effect: Effect.Effect<A, E, R>) => {
              transactions += 1
              return target.withTransaction(effect).pipe(
                Effect.tapError(() => Deferred.succeed(refused, undefined))
              )
            }
            : Reflect.get(target, property, receiver)
      })
      const queue = yield* openQueue(Storage.Storage.of({ sql: counting, newer: Storage.neverNewer }), {
        handlers: [JobQueue.handle(Bounded, echo)],
        concurrency: 1
      })
      yield* Deferred.await(refused).pipe(Effect.timeout("4 seconds"))
      yield* queue.cancel(job)
      const before = transactions
      // Past the second after which the refused item would be tried again.
      yield* Effect.sleep("2 seconds")
      assert.isAtMost(transactions - before, 5)
    }).pipe(Effect.scoped))

  it.live("keeps with a job submitted before jobs had bounds the bound that refused its outcome, for every Engine after", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const before = yield* openQueue(storage, { handlers: [JobQueue.handle(Echo, echo)], concurrency: 0 })
      const job = yield* before.submit(Echo, ["a", "b"])
      // The first Engine, which keeps 100 bytes, finds no room for `a`'s
      // outcome, and then pauses, before it ends `a` or `b`.
      const noRoom = yield* Deferred.make<void>()
      const goOn = yield* Deferred.make<void>()
      let paused = false
      const pausing = new Proxy(storage.sql, {
        get: (target, property, receiver) =>
          property === "withTransaction"
            ? <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              target.withTransaction(effect).pipe(Effect.tap((value) => {
                if (paused || value !== "over") return Effect.void
                paused = true
                return Deferred.succeed(noRoom, undefined).pipe(Effect.andThen(Deferred.await(goOn)))
              }))
            : Reflect.get(target, property, receiver)
      })
      const { handler } = yield* thousands(Echo)
      const first = yield* openQueue(Storage.Storage.of({ sql: pausing, newer: Storage.neverNewer }), {
        handlers: [handler],
        concurrency: 1,
        maxStoredBytes: 100
      })
      yield* Deferred.await(noRoom).pipe(Effect.timeout("4 seconds"))
      // An Engine that keeps 1,000 bytes ends `b` with the bound that refused `a`.
      yield* openQueue(storage, { handlers: [handler], concurrency: 1, maxStoredBytes: 1000 })
      yield* outcomesOf(first, job).pipe(
        Effect.repeat({ until: (all) => all[1]?.status !== "queued" }),
        Effect.timeout("4 seconds")
      )
      yield* Deferred.succeed(goOn, undefined)
      yield* eventsOf(first, job).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual((yield* outcomesOf(first, job)).map(({ outcome }) => outcome), [
        { _tag: "Abandoned", reason: "its job keeps at most 100 bytes, and its outcome would have taken it past them" },
        { _tag: "Abandoned", reason: "its job keeps at most 100 bytes, and had reached them, so it never started" }
      ])
    }).pipe(Effect.scoped))

  it.live("abandons an item past its job's bound, with why, when its kind names no error for it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const { handler } = yield* thousands(Echo)
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1, maxStoredBytes: 10 })
      const job = yield* queue.submit(Echo, ["a", "b"])
      yield* eventsOf(queue, job).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(yield* outcomesOf(queue, job), [
        {
          status: "abandoned",
          outcome: {
            _tag: "Abandoned",
            reason: "its job keeps at most 10 bytes, and its outcome would have taken it past them"
          }
        },
        {
          status: "abandoned",
          outcome: {
            _tag: "Abandoned",
            reason: "its job keeps at most 10 bytes, and had reached them, so it never started"
          }
        }
      ])
    }).pipe(Effect.scoped))

  it.live("refuses a job whose inputs, as it writes them, take more than maxStoredBytes, though they took less as it measured them", () =>
    Effect.gen(function*() {
      const Shifting = shifting(500)
      const storage = yield* memoryStorage
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Shifting, Effect.succeed)],
        concurrency: 0,
        maxStoredBytes: 5
      })
      const refused = yield* Effect.flip(queue.submit(Shifting, ["a"]))
      assert.instanceOf(refused, JobQueue.JobOverBound)
      assert.deepStrictEqual([refused.bytes, refused.maxStoredBytes], [502, 5])
      assert.deepStrictEqual(yield* queue.list, [])
    }).pipe(Effect.scoped))

  it.live("refuses a job whose inputs take more than maxStoredBytes as encoded the second time, before writing one, on a disk without room for it", () =>
    Effect.gen(function*() {
      const Shifting = shifting(100_000)
      const storage = yield* memoryStorage
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Shifting, Effect.succeed)],
        concurrency: 0,
        maxStoredBytes: 5
      })
      // One page to spare: the input as written, of 100,002 bytes, does not fit.
      const [counted] = yield* storage.sql<
        { readonly pages: number }
      >`SELECT page_count AS pages FROM pragma_page_count`
      yield* storage.sql.unsafe(`PRAGMA max_page_count = ${(counted?.pages ?? 0) + 1}`)
      const refused = yield* Effect.flip(queue.submit(Shifting, ["a"]))
      assert.instanceOf(refused, JobQueue.JobOverBound)
      assert.deepStrictEqual([refused.bytes, refused.maxStoredBytes], [100_002, 5])
    }).pipe(Effect.scoped))

  it.live("counts a job's inputs as it writes them, when they take more than it measured but fit", () =>
    Effect.gen(function*() {
      const Shifting = shifting(500)
      const storage = yield* memoryStorage
      // The input is written as 502 bytes, and its outcome, the 500 `a`s,
      // takes 532: more than the 1,000 the job keeps, though 3 and 532 fit.
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Shifting, Effect.succeed)],
        concurrency: 1,
        maxStoredBytes: 1000
      })
      const job = yield* queue.submit(Shifting, ["a"])
      yield* Stream.runDrain(queue.events(Shifting, job)).pipe(Effect.timeout("4 seconds"))
      const [item] = yield* everyItem(queue, Shifting, job)
      assert.deepStrictEqual(item?.outcome, {
        _tag: "Abandoned",
        reason: "its job keeps at most 1000 bytes, and its outcome would have taken it past them"
      })
    }).pipe(Effect.scoped))

  it.live("refuses a job one of whose items' inputs takes more than its kind keeps of one, and keeps nothing of it", () =>
    Effect.gen(function*() {
      const Bounded100 = JobQueue.makeKind("bounded-input", {
        item: Schema.String,
        result: Schema.String,
        error: Schema.String
      }, { maxInputBytes: 100 })
      const queue = yield* openQueue<never>(yield* memoryStorage, { handlers: [], concurrency: 0 })
      // Each word in quotes, in UTF-8: the second takes 202 bytes.
      const refused = yield* Effect.flip(queue.submit(Bounded100, ["a", "x".repeat(200)]))
      assert.instanceOf(refused, JobQueue.JobItemOverBound)
      assert.deepStrictEqual([refused.position, refused.bytes, refused.maxInputBytes], [1, 202, 100])
      assert.deepStrictEqual(yield* queue.list, [])
    }).pipe(Effect.scoped))

  it.effect("keeps on the file system alone the removal of an item whose input takes the floor's bound for one and whose Site takes the most a Site may, though no kind run here bounds its inputs", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // A floor of a gibibyte, of which the file system keeps 64 MiB and the
      // removal alone.
      const floorBytes = 2 ** 30
      // Inputs of up to a megabyte, as another Engine's kinds may keep.
      const inputBytes = 1_000_000
      const { room } = yield* setRoom(storage, { fileSystem: 1_000, database: 1_000_000_000 })
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 0,
        floor: yield* floorFor(floorBytes, room, 0, inputBytes)
      })
      const refused = yield* Effect.flip(queue.submit(Echo, ["a"]))
      assert.instanceOf(refused, JobQueue.JobNoRoom)
      assert.deepStrictEqual(
        [refused.short, refused.keptBytes],
        [
          "fileSystem",
          Storage.keptOnFileSystem(
            floorBytes,
            Storage.writtenBytesOfRemoval(
              inputBytes + Storage.writtenBytesOfRemovedKey(inputBytes) + maxSiteBytes + eventsApartBytes
            )
          )
        ]
      )
    }).pipe(Effect.scoped))

  it.live("refuses a job one of whose items' inputs takes more than its kind keeps of one as encoded the second time", () =>
    Effect.gen(function*() {
      // `a` encodes as 3 bytes the first time, and 102 the second.
      const Shifting = shifting(100, 100)
      const queue = yield* openQueue<never>(yield* memoryStorage, { handlers: [], concurrency: 0 })
      const refused = yield* Effect.flip(queue.submit(Shifting, ["a"]))
      assert.instanceOf(refused, JobQueue.JobItemOverBound)
      assert.deepStrictEqual([refused.position, refused.bytes, refused.maxInputBytes], [0, 102, 100])
      assert.deepStrictEqual(yield* queue.list, [])
    }).pipe(Effect.scoped))

  it("raises a kind's bound for one item's input to a whole number, takes one that is not a number as 0, and positive infinity as none", () => {
    assert.strictEqual(inputBounded(1.5).maxInputBytes, 2)
    assert.strictEqual(inputBounded(Number.NaN).maxInputBytes, 0)
    assert.strictEqual(inputBounded(-1).maxInputBytes, 0)
    assert.isUndefined(inputBounded(Infinity).maxInputBytes)
  })

  it.live("refuses a job whose inputs alone take more than maxStoredBytes, and keeps nothing of it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 0,
        maxStoredBytes: 5
      })
      // Each word in quotes, in UTF-8: `"ab"` four bytes, `"狐"` five.
      const refused = yield* Effect.flip(queue.submit(Echo, ["ab", "狐"]))
      assert.instanceOf(refused, JobQueue.JobOverBound)
      assert.deepStrictEqual([refused.bytes, refused.maxStoredBytes], [9, 5])
      assert.deepStrictEqual(yield* queue.list, [])
      // Inputs that fit are queued.
      yield* queue.submit(Echo, ["狐"])
      assert.strictEqual((yield* queue.list).length, 1)
    }).pipe(Effect.scoped))

  it.live("starts no item while the room would not hold the floor, so that at a concurrency of 16 no outcome is refused, and goes on once room returns", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // Any warning that a write failed: none should.
      let failedWrites = 0
      const failures = Logger.make(({ logLevel, message }) => {
        const text = String(Array.isArray(message) ? message[0] : message)
        if (logLevel === "Warn" && /could not be written|could not run its items/.test(text)) failedWrites++
      })
      const { handler } = yield* thousands(Bounded)
      // Each outcome takes about a thousand bytes, of the 2,000 its kind keeps room for.
      const items = Array.from({ length: 400 }, (_, index) => `item ${index}`)
      // Submitted through a queue without a floor, which checks no room,
      // before the one that runs it opens, so that its first claims find it.
      const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, items)
      // Room for some of the items' outcomes, not for all.
      yield* capRoomAt(storage, 450 * 1_024)
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 16,
        floor: yield* floorFor(16 * 1_024, roomUnderCap(storage))
      }).pipe(Effect.provide(Logger.layer([failures])))
      yield* tagsUntil(queue, job, (event) => event._tag === "JobWaiting").pipe(Effect.timeout("10 seconds"))
      // Those running as it began to wait end as they would, their outcomes
      // written, and then nothing starts.
      const waiting = yield* waitUntil(
        everyItem(queue, Bounded, job),
        (all) => all.every((item) => item.status !== "running")
      )
      const ended = waiting.filter((item) => item.outcome !== undefined)
      assert.isAbove(ended.length, 0)
      assert.isBelow(ended.length, items.length)
      assert.isTrue(ended.every((item) => item.status === "succeeded"), "no outcome was refused")
      assert.strictEqual(waiting.filter((item) => item.status === "running").length, 0)
      assert.strictEqual(failedWrites, 0)
      // Room returns, and every item ends.
      yield* storage.sql.unsafe("PRAGMA max_page_count = 1073741823")
      const tags = yield* tagsUntil(queue, job).pipe(Effect.timeout("10 seconds"))
      assert.deepStrictEqual(tags.filter((tag) => tag !== "ItemEnded"), ["JobWaiting", "JobResumed", "JobEnded"])
      const all = yield* everyItem(queue, Bounded, job)
      assert.isTrue(all.every((item) => item.status === "succeeded"))
    }).pipe(Effect.scoped))

  it.live("holds the next item back while the room keeps the floor for the outcomes of those running and not one more, at a concurrency of 16", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const { room, reads } = yield* setRoom(storage, roomForItems(floorBytes, 3))
      const { handler, started, finish } = yield* gatedBounded
      // Submitted through a queue without a floor, which checks no room,
      // before the one that runs it opens: on the same connection, it does
      // not see the other's changes, so its first claims must find the job,
      // which is followed through it.
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
      const job = yield* queue.submit(Bounded, Array.from({ length: 10 }, (_, index) => `item ${index}`))
      const floored = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 16,
        floor: yield* floorFor(floorBytes, room)
      })
      yield* waitUntil(started, (all) => all.length === 3)
      // Room for the outcomes of the three running, and not a fourth: two
      // more decisions of the floor's, as other loops look, start none.
      const decided = yield* reads
      yield* waitUntil(reads, (count) => count >= decided + 2)
      assert.strictEqual((yield* started).length, 3)
      assert.deepStrictEqual(yield* storedTags(storage, job), [])
      // As each ends, the next starts, and all end.
      yield* finish
      yield* Stream.runDrain(floored.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual((yield* storedTags(storage, job)).filter((tag) => tag !== "ItemEnded"), ["JobEnded"])
    }).pipe(Effect.scoped))

  it.live("counts an item whose handler has ended as running until its outcome is written", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const { room, reads } = yield* setRoom(storage, roomForItems(floorBytes, 1))
      const started = yield* Ref.make(0)
      const handler = JobQueue.handle(
        Bounded,
        (word) => Ref.update(started, (count) => count + 1).pipe(Effect.as(word))
      )
      // The first item's outcome waits to be written, after its handler has
      // ended, until the test lets it go on.
      const writing = yield* Deferred.make<void>()
      const goOn = yield* Deferred.make<void>()
      let paused = false
      const pausing = new Proxy(storage.sql, {
        get: (target, property, receiver) =>
          property === "withTransaction"
            ? <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              Effect.currentSpan.pipe(
                Effect.option,
                Effect.flatMap((span) => {
                  if (paused || Option.getOrUndefined(span)?.name !== "JobQueue.endClaimed") return Effect.void
                  paused = true
                  return Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(goOn)))
                }),
                Effect.andThen(target.withTransaction(effect))
              )
            : Reflect.get(target, property, receiver)
      })
      const queue = yield* openQueue(Storage.Storage.of({ sql: pausing, newer: Storage.neverNewer }), {
        handlers: [handler],
        concurrency: 2,
        floor: yield* floorFor(floorBytes, room)
      })
      // Submitted through a queue without a floor, which checks no room.
      const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, [
        "a",
        "b"
      ])
      yield* Deferred.await(writing).pipe(Effect.timeout("4 seconds"))
      // Two more decisions of the floor's, as the other loop looks, start
      // no second item.
      const decided = yield* reads
      yield* waitUntil(reads, (count) => count >= decided + 2)
      assert.strictEqual(yield* Ref.get(started), 1)
      yield* Deferred.succeed(goOn, undefined)
      yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.strictEqual(yield* Ref.get(started), 2)
    }).pipe(Effect.scoped))

  it.live("counts the items another Engine on the database runs in the room it keeps for those running", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      // Room for the job's submit, as its rows may take, and its first item.
      const { set, room, reads } = yield* setRoom(storage, roomForItems(floorBytes, 30))
      const { handler, started, finish } = yield* gatedBounded
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* floorFor(floorBytes, room)
      })
      const job = yield* queue.submit(Bounded, ["a", "b"])
      yield* waitUntil(started, (all) => all.length === 1)
      // Room for the one running, and not a second. The other Engine opens
      // only now, so that its claims, each a decision of the floor's, find
      // the job.
      yield* Ref.set(set, roomForItems(floorBytes, 1))
      yield* openQueue(storage, { handlers: [handler], concurrency: 1, floor: yield* floorFor(floorBytes, room) })
      const decided = yield* reads
      yield* waitUntil(reads, (count) => count >= decided + 2)
      assert.strictEqual((yield* started).length, 1)
      yield* finish
      yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
    }).pipe(Effect.scoped))

  it.live(
    "goes on only once the room is a quarter of the floor above what it needs, and tells a job submitted meanwhile that it waits",
    () =>
      Effect.gen(function*() {
        const storage = yield* memoryStorage
        const { handler, started } = yield* thousands(Bounded)
        const floorBytes = 64 * 1_024
        const { set, room } = yield* setRoom(storage, roomForItems(floorBytes, 2))
        const queue = yield* openQueue(storage, {
          handlers: [handler],
          concurrency: 0
        })
        const first = yield* queue.submit(Bounded, ["a"])
        const second = yield* queue.submit(Bounded, ["b"])
        // Room for the floor alone.
        yield* Ref.set(set, roomForItems(floorBytes, 0))
        const floored = yield* openQueue(storage, {
          handlers: [handler],
          concurrency: 1,
          floor: yield* floorFor(floorBytes, room)
        })
        yield* waitUntil(storedTags(storage, second), (tags) => tags.length > 0)
        const third = yield* queue.submit(Bounded, ["c"])
        yield* waitUntil(storedTags(storage, third), (tags) => tags.length > 0)
        // Room for the floor and one outcome, a byte short of the quarter of
        // the floor more that going on again needs.
        yield* Ref.set(set, { fileSystem: roomForItems(floorBytes, 1).fileSystem + floorBytes / 4 - 1, database: 0 })
        yield* Effect.sleep("2500 millis")
        assert.deepStrictEqual(yield* started, [])
        for (const job of [first, second, third]) {
          assert.deepStrictEqual(yield* storedTags(storage, job), ["JobWaiting"])
        }
        // With the margin, all go on, each told once.
        yield* Ref.set(set, { fileSystem: roomForItems(floorBytes, 2).fileSystem + floorBytes / 4, database: 0 })
        for (const job of [first, second, third]) {
          yield* Stream.runDrain(floored.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
          assert.deepStrictEqual(yield* storedTags(storage, job), ["JobWaiting", "JobResumed", "ItemEnded", "JobEnded"])
        }
      }).pipe(Effect.scoped),
    15_000
  )

  it.live(
    "keeps a job's wait for room with the job, so that an Engine opened later keeps its margin and tells it that it goes on",
    () =>
      Effect.gen(function*() {
        const storage = yield* memoryStorage
        const { handler, started } = yield* thousands(Bounded)
        const floorBytes = 64 * 1_024
        const { set, room } = yield* setRoom(storage, roomForItems(floorBytes, 2))
        const floor = yield* floorFor(floorBytes, room)
        const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
        const job = yield* queue.submit(Bounded, ["a"])
        yield* Ref.set(set, roomForItems(floorBytes, 0))
        // An Engine that finds too little room, and then stops.
        const firstScope = yield* Scope.make()
        yield* openQueue(storage, { handlers: [handler], concurrency: 1, floor }).pipe(Scope.provide(firstScope))
        yield* waitUntil(storedTags(storage, job), (tags) => tags.length > 0)
        yield* Scope.close(firstScope, Exit.void)
        // The next, with room for the floor and one outcome but not the margin.
        yield* Ref.set(set, roomForItems(floorBytes, 1))
        const next = yield* openQueue(storage, { handlers: [handler], concurrency: 1, floor })
        yield* Effect.sleep("1500 millis")
        assert.deepStrictEqual(yield* started, [])
        // Room for the floor, one outcome and the margin.
        yield* Ref.set(set, { fileSystem: roomForItems(floorBytes, 1).fileSystem + floorBytes / 4, database: 0 })
        yield* Stream.runDrain(next.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
        assert.deepStrictEqual(yield* storedTags(storage, job), ["JobWaiting", "JobResumed", "ItemEnded", "JobEnded"])
      }).pipe(Effect.scoped),
    15_000
  )

  it.live(
    "tells no job that it waits whose items all run, and tells none that it goes on until an item can start",
    () =>
      Effect.gen(function*() {
        const storage = yield* memoryStorage
        // A floor whose quarter is less than one item's outcome, written
        // twice, so that the margin alone cannot make room for a second.
        const floorBytes = 16 * 1_024
        // Room for the floor and one item's outcome: `a` starts, and `b` is
        // held back for the room `a` keeps.
        const { set, room } = yield* setRoom(storage, roomForItems(floorBytes, 1))
        const { handler, started, finish } = yield* gatedBounded
        // Submitted through an Engine without a floor, which checks no room.
        const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
        const running = yield* queue.submit(Bounded, ["a"])
        const waiting = yield* queue.submit(Bounded, ["b"])
        const floored = yield* openQueue(storage, {
          handlers: [handler],
          concurrency: 2,
          floor: yield* floorFor(floorBytes, room)
        })
        yield* waitUntil(started, (all) => all.length === 1)
        // Room for the floor alone: the job with an item left to start waits,
        // and the one whose only item runs is not told it does.
        yield* Ref.set(set, roomForItems(floorBytes, 0))
        yield* waitUntil(storedTags(storage, waiting), (tags) => tags.length > 0)
        assert.deepStrictEqual(yield* storedTags(storage, running), [])
        // Room for one more outcome, with the margin, but not for the one
        // running and the next: nothing can start, so the wait goes on.
        yield* Ref.set(set, { fileSystem: roomForItems(floorBytes, 1).fileSystem + floorBytes / 4, database: 0 })
        yield* Effect.sleep("1500 millis")
        assert.deepStrictEqual(yield* storedTags(storage, waiting), ["JobWaiting"])
        assert.deepStrictEqual(yield* started, ["a"])
        // Room for both: it goes on, and the first ends never having waited.
        yield* Ref.set(set, { fileSystem: roomForItems(floorBytes, 2).fileSystem + floorBytes / 4, database: 0 })
        yield* waitUntil(storedTags(storage, waiting), (tags) => tags.length > 1)
        yield* finish
        yield* Stream.runDrain(floored.events(Bounded, waiting)).pipe(Effect.timeout("4 seconds"))
        assert.deepStrictEqual(yield* storedTags(storage, waiting), [
          "JobWaiting",
          "JobResumed",
          "ItemEnded",
          "JobEnded"
        ])
        yield* Stream.runDrain(floored.events(Bounded, running)).pipe(Effect.timeout("4 seconds"))
        assert.deepStrictEqual(yield* storedTags(storage, running), ["ItemEnded", "JobEnded"])
      }).pipe(Effect.scoped),
    15_000
  )

  it.live("reads the room again a second after it could not, though the wall clock stepped back meanwhile", () =>
    Effect.gen(function*() {
      // The live clock, but for its wall time, which steps an hour back as a
      // claim reads the room, after it has read both clocks. With no item
      // queued, a room that cannot be read is the queue's one reason to look
      // again.
      const wall = steppedBy(yield* Clock.Clock, -hour)
      const storage = yield* memoryStorage
      const { room, reads } = yield* setRoom(storage, "unreadable")
      yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 1,
        floor: yield* floorFor(1_024, Effect.tapError(room, () => Effect.sync(() => wall.step())))
      }).pipe(Effect.provideService(Clock.Clock, wall.clock))
      // A second after the first read, not an hour and a second.
      yield* waitUntil(reads, (count) => count >= 2)
    }).pipe(Effect.scoped))

  it.live("keeps its jobs waiting while it cannot read the room", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const { handler, started } = yield* thousands(Bounded)
      const floorBytes = 64 * 1_024
      const { set, room } = yield* setRoom(storage, roomForItems(floorBytes, 2))
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
      const job = yield* queue.submit(Bounded, ["a"])
      yield* Ref.set(set, roomForItems(floorBytes, 0))
      const floored = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* floorFor(floorBytes, room)
      })
      yield* waitUntil(storedTags(storage, job), (tags) => tags.length > 0)
      yield* Ref.set(set, "unreadable")
      yield* Effect.sleep("1500 millis")
      assert.deepStrictEqual(yield* started, [])
      assert.deepStrictEqual(yield* storedTags(storage, job), ["JobWaiting"])
      // Room for the floor, one outcome and the margin.
      yield* Ref.set(set, { fileSystem: roomForItems(floorBytes, 1).fileSystem + floorBytes / 4, database: 0 })
      yield* Stream.runDrain(floored.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(yield* storedTags(storage, job), ["JobWaiting", "JobResumed", "ItemEnded", "JobEnded"])
    }).pipe(Effect.scoped), 15_000)

  it.live("holds items back without saying its job waits while the room holds the floor and one more item, however many run", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // Each item runs a while, so that as many run at once as the room
      // allows: one, since the room holds the floor and one item's outcome
      // and not two.
      const handler = JobQueue.handle(Bounded, (word) => Effect.sleep("50 millis").pipe(Effect.as(word)))
      const floorBytes = 4_096
      const { set, room } = yield* setRoom(storage, roomForItems(floorBytes, 30))
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 8,
        floor: yield* floorFor(floorBytes, room)
      })
      const job = yield* queue.submit(Bounded, Array.from({ length: 20 }, (_, index) => `item ${index}`))
      yield* Ref.set(set, { fileSystem: roomForItems(floorBytes, 2).fileSystem - 1, database: 0 })
      yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("10 seconds"))
      assert.deepStrictEqual((yield* storedTags(storage, job)).filter((tag) => tag !== "ItemEnded"), ["JobEnded"])
      assert.isTrue((yield* everyItem(queue, Bounded, job)).every((item) => item.status === "succeeded"))
    }).pipe(Effect.scoped))

  it.live("counts in a submit each item's Site, kept beside its input, and refuses a job that fits only without them", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 4_096
      const word = "x".repeat(20_000)
      const bytes = Buffer.byteLength(JSON.stringify(word))
      // Room for the floor and the input, as written twice, and not with its
      // Site, the most a Site takes.
      const { room } = yield* setRoom(storage, {
        fileSystem: floorBytes + 2 * Storage.writtenBytesOfRows(bytes, 1),
        database: 0
      })
      const queue = yield* openQueue<never>(storage, {
        handlers: [],
        concurrency: 0,
        floor: yield* floorFor(floorBytes, room)
      })
      const refused = yield* Effect.flip(queue.submit(Sited, [word]))
      assert.instanceOf(refused, JobQueue.JobNoRoom)
      assert.strictEqual(refused.writtenBytes, Storage.writtenBytesOfRows(bytes + maxSiteBytes, 1))
      assert.deepStrictEqual(yield* queue.list, [])
    }).pipe(Effect.scoped))

  it.live("refuses a job one of whose items' Sites takes more than any host that can be fetched, for that and not for room, and keeps nothing of it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // No room at all: the job is refused for its Site before its room is read.
      const { room } = yield* setRoom(storage, { fileSystem: 0, database: 0 })
      const queue = yield* openQueue<never>(storage, {
        handlers: [],
        concurrency: 0,
        floor: yield* floorFor(4_096, room)
      })
      const LongSited = sitedKind(() => maxSiteBytes + 1)
      const refused = yield* Effect.flip(queue.submit(LongSited, ["a", "x".repeat(300)]))
      assert.instanceOf(refused, JobQueue.JobSiteOverBound)
      assert.deepStrictEqual([refused.position, refused.bytes, refused.maxSiteBytes], [1, 254, 253])
      assert.deepStrictEqual(yield* queue.list, [])
    }).pipe(Effect.scoped))

  it.live("refuses a job one of whose items' Sites takes more than any host that can be fetched the second time it is read", () =>
    Effect.gen(function*() {
      const queue = yield* openQueue<never>(yield* memoryStorage, { handlers: [], concurrency: 0 })
      // The Site of the first reading fits; the second's does not.
      let reads = 0
      const Shifting = sitedKind(() => (reads += 1) === 1 ? maxSiteBytes : maxSiteBytes + 1)
      const refused = yield* Effect.flip(queue.submit(Shifting, ["x".repeat(300)]))
      assert.instanceOf(refused, JobQueue.JobSiteOverBound)
      assert.deepStrictEqual([refused.position, refused.bytes], [0, 254])
      assert.deepStrictEqual(yield* queue.list, [])
    }).pipe(Effect.scoped))

  it.live("keeps no Site past the most a Site takes for an item queued without one, and runs it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // An item queued before its kind's items named Sites, or before the
      // bound: its Site is found as it is first claimed.
      yield* storage.sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('old', 'sited', 'running', 0)`
      yield* storage.sql`INSERT INTO job_items (job_id, position, status, started) VALUES ('old', 0, 'queued', 0)`
      yield* storage.sql`INSERT INTO job_item_inputs (job_id, position, input) VALUES ('old', 0, ${
        JSON.stringify("x".repeat(300))
      })`
      const LongSited = sitedKind(() => maxSiteBytes + 1)
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(LongSited, (word) => Effect.succeed(word.length.toString()))],
        concurrency: 1
      })
      const job = JobQueue.JobId.make("old")
      yield* Stream.runDrain(queue.events(LongSited, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual((yield* everyItem(queue, LongSited, job)).map(({ status }) => status), ["succeeded"])
      const [row] = yield* storage.sql<{ readonly site: string | null }>`SELECT site FROM job_items`
      assert.strictEqual(row?.site, "")
    }).pipe(Effect.scoped))

  it.live("refuses a job whose inputs, as encoded the second time, no longer fit above the floor, and keeps nothing of it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 4_096
      // `a` encodes as 3 bytes the first time, which the room holds, and as
      // 100,002 the second, which it does not.
      const Shifting = shifting(100_000)
      const { room } = yield* setRoom(storage, {
        fileSystem: floorBytes + 2 * Storage.writtenBytesOfRows(3, 1),
        database: 0
      })
      const queue = yield* openQueue<never>(storage, {
        handlers: [],
        concurrency: 0,
        floor: yield* floorFor(floorBytes, room)
      })
      const refused = yield* Effect.flip(queue.submit(Shifting, ["a"]))
      assert.instanceOf(refused, JobQueue.JobNoRoom)
      assert.deepStrictEqual([refused.bytes, refused.writtenBytes], [100_002, Storage.writtenBytesOfRows(100_002, 1)])
      assert.deepStrictEqual(yield* queue.list, [])
    }).pipe(Effect.scoped))

  it.live("refuses a job whose inputs, as rows take more than their bytes, do not fit above the floor, and keeps nothing of it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 4_096
      // Room for the floor and twice the input's bytes, as written twice,
      // but not for the room rows take more than their bytes.
      const input = "x".repeat(5_000)
      const bytes = Buffer.byteLength(JSON.stringify(input))
      const { room } = yield* setRoom(storage, { fileSystem: floorBytes + 2 * bytes, database: 0 })
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 0,
        floor: yield* floorFor(floorBytes, room)
      })
      const refused = yield* Effect.flip(queue.submit(Echo, [input]))
      assert.instanceOf(refused, JobQueue.JobNoRoom)
      assert.deepStrictEqual(
        [refused.fileSystemBytes, refused.databaseBytes, refused.floorBytes, refused.bytes, refused.writtenBytes],
        [floorBytes + 2 * bytes, 0, floorBytes, bytes, Storage.writtenBytesOfRows(bytes, 1)]
      )
      assert.deepStrictEqual(yield* queue.list, [])
    }).pipe(Effect.scoped))

  it.live("refuses the second of two jobs submitted at once that the room holds only one of", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const input = "x".repeat(20_000)
      const written = Storage.writtenBytesOfRows(Buffer.byteLength(JSON.stringify(input)), 1)
      // The first submit's transaction waits to begin until the second has
      // been queued, as when two read the room at once.
      const entered = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      let first = true
      const late = new Proxy(storage.sql, {
        get: (target, property, receiver) =>
          property === "withTransaction"
            ? <A, E, R>(effect: Effect.Effect<A, E, R>) => {
              if (!first) return target.withTransaction(effect)
              first = false
              return Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(second)),
                Effect.andThen(target.withTransaction(effect))
              )
            }
            : Reflect.get(target, property, receiver)
      })
      const floor = yield* floorFor(floorBytes, roomUnderCap(storage))
      const lateQueue = yield* openQueue<never>(Storage.Storage.of({ sql: late, newer: Storage.neverNewer }), {
        handlers: [],
        concurrency: 0,
        floor
      })
      const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 0, floor })
      // Room for one job's inputs as the queue counts them, written twice,
      // and less once the first is written.
      yield* capRoomAt(storage, floorBytes + 2 * written + 10_000)
      const firstSubmit = yield* Effect.forkScoped(Effect.flip(lateQueue.submit(Echo, [input])))
      yield* Deferred.await(entered).pipe(Effect.timeout("4 seconds"))
      yield* queue.submit(Echo, [input])
      yield* Deferred.succeed(second, undefined)
      assert.instanceOf(yield* Fiber.join(firstSubmit), JobQueue.JobNoRoom)
      assert.strictEqual((yield* queue.list).length, 1)
    }).pipe(Effect.scoped))

  it.live("keeps the room of an item whose lease ran out, since its writer may still write its outcome", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      // Room for the job's submit, as its rows may take, and its first item.
      const { set, room } = yield* setRoom(storage, roomForItems(floorBytes, 30))
      const { handler, started } = yield* gatedBounded
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* floorFor(floorBytes, room)
      })
      yield* queue.submit(Bounded, ["a"])
      yield* waitUntil(started, (all) => all.length === 1)
      // Room for another job's input as written, and not with what `a` may
      // still write; and `a`'s lease has run out, though it runs on.
      const input = Storage.writtenBytesOfRows(Buffer.byteLength(JSON.stringify("b")), 1)
      yield* Ref.set(set, { fileSystem: floorBytes + 2 * input + Storage.writtenBytesOfValue(2_000), database: 0 })
      yield* storage.sql`UPDATE job_items SET lease_expires_at = 0 WHERE status = 'running'`
      const refused = yield* Effect.flip(queue.submit(Bounded, ["b"]))
      assert.instanceOf(refused, JobQueue.JobNoRoom)
    }).pipe(Effect.scoped))

  it.live("counts the pages a submit's transaction writes whole beside its rows, so that one small job is refused on a near-full disk", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // 16 KiB free and a floor of 4 KiB: more than the input's bytes twice
      // over, and less than the pages its transaction changes.
      const { room } = yield* setRoom(storage, { fileSystem: 16 * 1_024, database: 0 })
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 0,
        floor: yield* floorFor(4_096, room)
      })
      const refused = yield* Effect.flip(queue.submit(Echo, ["a"]))
      assert.instanceOf(refused, JobQueue.JobNoRoom)
      assert.strictEqual(refused.short, "fileSystem")
      assert.deepStrictEqual(yield* queue.list, [])
    }).pipe(Effect.scoped))

  it.live("goes on once the database's free pages hold what fell short, when the room above the floor was, though the file system's free space is as it was", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      // The default floor and a Batch's bounds, and 300 MiB on the file
      // system, with room for a key's copy, with no free pages: it holds an
      // item's log copy and the part of the floor it keeps alone, though not
      // the pages the item would add to the database, which free pages may
      // give.
      const floorBytes = 1_024 * megabyte
      const fileSystem = 300 * megabyte + batchKeyCopyBytes
      const { set, room } = yield* setRoom(storage, { fileSystem, database: 0 })
      const handler = JobQueue.handle(Bounded, (word) => Effect.succeed(word))
      // Submitted through a queue without a floor, which checks no room,
      // before the one that runs it opens, whose first claim then finds it.
      const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, ["a"])
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* batchFloor(floorBytes, room)
      })
      yield* tagsUntil(queue, job, (event) => event._tag === "JobWaiting").pipe(Effect.timeout("10 seconds"))
      const [mark] = yield* storage.sql<{ readonly mark: number }>`SELECT waiting_for_room AS mark FROM jobs`
      assert.strictEqual(mark?.mark, 1)
      // A removal leaves 2 GiB of free pages, and the file system as it was.
      yield* Ref.set(set, { fileSystem, database: 2_048 * megabyte })
      const tags = yield* tagsUntil(queue, job).pipe(Effect.timeout("10 seconds"))
      assert.deepStrictEqual(tags, ["JobWaiting", "JobResumed", "ItemEnded", "JobEnded"])
    }).pipe(Effect.scoped))

  it.live("marks a job submitted while another waits for the file system with what it fell short of itself, and starts it once that returns", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      const floorBytes = 1_024 * megabyte
      // 250 MiB on the file system, which cannot hold an item's log copy and
      // the part of the floor it keeps alone: the first job waits for it.
      const { set, room } = yield* setRoom(storage, { fileSystem: 250 * megabyte, database: 0 })
      const handler = JobQueue.handle(Bounded, (word) => Effect.succeed(word))
      const submitting = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
      const first = yield* submitting.submit(Bounded, ["a"])
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* batchFloor(floorBytes, room)
      })
      yield* tagsUntil(queue, first, (event) => event._tag === "JobWaiting").pipe(Effect.timeout("10 seconds"))
      // The file system holds that now, though not with the first's margin,
      // and the room above the floor falls short: the second waits for that.
      yield* Ref.set(set, { fileSystem: 450 * megabyte, database: 650 * megabyte })
      const second = yield* submitting.submit(Bounded, ["b"])
      yield* tagsUntil(queue, second, (event) => event._tag === "JobWaiting").pipe(Effect.timeout("10 seconds"))
      const marks = yield* storage.sql<
        { readonly mark: number }
      >`SELECT waiting_for_room AS mark FROM jobs ORDER BY sequence`
      assert.deepStrictEqual(marks.map(({ mark }) => mark), [2, 1])
      // The first cancelled, and a removal's free pages: the second goes on.
      yield* queue.cancel(first)
      yield* Ref.set(set, { fileSystem: 450 * megabyte, database: 2_048 * megabyte })
      const tags = yield* tagsUntil(queue, second).pipe(Effect.timeout("10 seconds"))
      assert.deepStrictEqual(tags, ["JobWaiting", "JobResumed", "ItemEnded", "JobEnded"])
    }).pipe(Effect.scoped))

  it.live("holds a job only behind another's margin without telling it that it waits, and starts it once that margin ends", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      const floorBytes = 1_024 * megabyte
      const margin = warningsOf(
        "The job queue starts no item: its disk has room above its floor, but not the margin jobs that wait ask"
      )
      // The first job waits for the file system at 250 MiB.
      const { set, room, reads } = yield* setRoom(storage, { fileSystem: 250 * megabyte, database: 0 })
      const handler = JobQueue.handle(Bounded, (word) => Effect.succeed(word))
      const submitting = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
      const first = yield* submitting.submit(Bounded, ["a"])
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* batchFloor(floorBytes, room)
      })
        .pipe(Effect.provide(margin.layer))
      yield* tagsUntil(queue, first, (event) => event._tag === "JobWaiting").pipe(Effect.timeout("10 seconds"))
      // The room holds the floor and an item, though not with the first's
      // margin: the second waits behind it, told nothing, as the queue warns.
      yield* Ref.set(set, { fileSystem: 450 * megabyte, database: 800 * megabyte })
      const second = yield* submitting.submit(Bounded, ["b"])
      const decided = yield* reads
      yield* waitUntil(reads, (count) => count >= decided + 3)
      const marks = yield* storage.sql<
        { readonly mark: number }
      >`SELECT waiting_for_room AS mark FROM jobs ORDER BY sequence`
      assert.deepStrictEqual(marks.map(({ mark }) => mark), [2, 0])
      assert.strictEqual(yield* margin.count, 1)
      // The first cancelled: the second starts, with no event of a wait.
      yield* queue.cancel(first)
      const tags = yield* tagsUntil(queue, second).pipe(Effect.timeout("10 seconds"))
      assert.deepStrictEqual(tags, ["ItemEnded", "JobEnded"])
    }).pipe(Effect.scoped))

  it.live("tells no job that it waits whose items a claim would not start: their Sites held back, held since the claim or as the room is read, not known yet, or no attempt left", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      const { room } = yield* setRoom(storage, { fileSystem: 250 * megabyte, database: 0 })
      const handler = JobQueue.handle(Sited, (word) => Effect.succeed(word))
      const submitting = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
      // A Site held back for good; one free, whose job the claim finds; one
      // held from the second time the holds are read, as after the claim;
      // and one held as the room is read the second time, as the marks read it.
      const held = yield* submitting.submit(Sited, ["held.test"])
      const free = yield* submitting.submit(Sited, ["free.test"])
      const late = yield* submitting.submit(Sited, ["late.test"])
      const during = yield* submitting.submit(Sited, ["during.test"])
      // Items queued before their kind's items named Sites, one at a free
      // Site and one at a held one, which count once a claim has come to
      // them, and none has, as each stops at the free job; and one whose
      // lease ran out after its last attempt, which a claim ends.
      yield* storage.sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('legacy', 'sited', 'running', 0),
        ('legacy-held', 'sited', 'running', 0), ('spent', 'sited', 'running', 0)`
      yield* storage.sql`INSERT INTO job_items (job_id, position, status, started)
        VALUES ('legacy', 0, 'queued', 0), ('legacy-held', 0, 'queued', 0)`
      yield* storage
        .sql`INSERT INTO job_items (job_id, position, status, attempts, lease, lease_expires_at, site, started)
        VALUES ('spent', 0, 'running', 3, 'gone', 0, 'spent.test', 1)`
      yield* storage.sql`INSERT INTO job_item_inputs (job_id, position, input)
        VALUES ('legacy', 0, ${JSON.stringify("legacy.test")}), ('legacy-held', 0, ${JSON.stringify("held.test")}),
          ('spent', 0, ${JSON.stringify("spent.test")})`
      const heldSites = new Set(["held.test"])
      let holdReads = 0
      let roomReads = 0
      yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* batchFloor(
          1_024 * megabyte,
          room.pipe(Effect.tap(() => Effect.sync(() => (roomReads += 1) === 2 && heldSites.add("during.test"))))
        ),
        sites: {
          maxInFlight: 16,
          intervalMs: 0,
          holds: Effect.sync(() => {
            if ((holdReads += 1) === 2) heldSites.add("late.test")
            return new Map([...heldSites].map((site) => [Site.make(site), Monotonic.at(Number.POSITIVE_INFINITY)]))
          })
        }
      })
      const marks = storage.sql<{ readonly id: string; readonly mark: number }>`SELECT id, waiting_for_room AS mark
        FROM jobs ORDER BY sequence`
      const marked = yield* waitUntil(marks, (rows) => rows.some((row) => row.id === free && row.mark !== 0))
      const names = new Map([[held, "held"], [free, "free"], [late, "late"], [during, "during"]])
      assert.deepStrictEqual(marked.map((row) => [names.get(JobQueue.JobId.make(row.id)) ?? row.id, row.mark]), [
        ["held", 0],
        ["free", 2],
        ["late", 0],
        ["during", 0],
        ["legacy", 0],
        ["legacy-held", 0],
        ["spent", 0]
      ])
    }).pipe(Effect.scoped))

  it.live("tells a job queued before the bound on a Site that it waits, when its Site, past the bound, is kept as none", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      const { room } = yield* setRoom(storage, { fileSystem: 250 * megabyte, database: 0 })
      const LongSited = sitedKind(() => maxSiteBytes + 1)
      // Its item starts without a Site, as its Site cannot be kept.
      yield* storage.sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('old', 'sited', 'running', 0)`
      yield* storage.sql`INSERT INTO job_items (job_id, position, status, started) VALUES ('old', 0, 'queued', 0)`
      yield* storage.sql`INSERT INTO job_item_inputs (job_id, position, input) VALUES ('old', 0, ${
        JSON.stringify("x".repeat(300))
      })`
      yield* openQueue(storage, {
        handlers: [JobQueue.handle(LongSited, (word) => Effect.succeed(word))],
        concurrency: 1,
        floor: yield* batchFloor(1_024 * megabyte, room)
      })
      const marks = storage.sql<{ readonly mark: number }>`SELECT waiting_for_room AS mark FROM jobs`
      yield* waitUntil(marks, (rows) => rows.every((row) => row.mark === 2))
    }).pipe(Effect.scoped))

  it.live("asks no margin of other jobs for a job that waits while its Site is held back", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      // The first job waits for the file system at 250 MiB.
      const { set, room } = yield* setRoom(storage, { fileSystem: 250 * megabyte, database: 0 })
      const handler = JobQueue.handle(Sited, (word) => Effect.succeed(word))
      const heldSites = new Set<string>()
      const first = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Sited, [
        "first.test"
      ])
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* batchFloor(1_024 * megabyte, room),
        sites: {
          maxInFlight: 16,
          intervalMs: 0,
          holds: Effect.sync(() =>
            new Map([...heldSites].map((site) => [Site.make(site), Monotonic.at(Number.POSITIVE_INFINITY)]))
          )
        }
      })
      yield* waitUntil(
        storage.sql<{ readonly mark: number }>`SELECT waiting_for_room AS mark FROM jobs`,
        (rows) => rows[0]?.mark === 2
      )
      // Its Site held back since, and room for an item without its margin:
      // another job starts, and it keeps its mark.
      heldSites.add("first.test")
      yield* Ref.set(set, { fileSystem: 450 * megabyte, database: 2_048 * megabyte })
      const second = yield* queue.submit(Sited, ["second.test"])
      yield* Stream.runDrain(queue.events(Sited, second)).pipe(Effect.timeout("10 seconds"))
      const [kept] = yield* storage.sql<{ readonly mark: number }>`SELECT waiting_for_room AS mark FROM jobs
        WHERE id = ${first}`
      assert.strictEqual(kept?.mark, 2)
    }).pipe(Effect.scoped))

  it.live("asks no margin of other jobs for a waiting job whose items' Sites are not known yet, or that reached its bound", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      const { set, room, reads } = yield* setRoom(storage, { fileSystem: 450 * megabyte, database: 2_048 * megabyte })
      const handler = JobQueue.handle(Sited, (word) => Effect.succeed(word))
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* batchFloor(1_024 * megabyte, room)
      })
      // Once the queue has opened: two jobs that wait for the file system,
      // one whose item's Site is not known, which no claim has come to, and
      // one at its bound, which starts no item.
      yield* waitUntil(reads, (count) => count >= 1)
      yield* storage.sql`INSERT INTO jobs (sequence, id, kind, status, submitted_at, waiting_for_room) VALUES
        (1000000, 'unknown', 'sited', 'running', 0, 2)`
      yield* storage.sql`INSERT INTO jobs (id, kind, status, submitted_at, waiting_for_room, bounded) VALUES
        ('full', 'sited', 'running', 0, 2, 1)`
      yield* storage.sql`INSERT INTO job_items (job_id, position, status, site, started) VALUES
        ('unknown', 0, 'queued', NULL, 0), ('full', 0, 'queued', 'full.test', 0)`
      yield* storage.sql`INSERT INTO job_item_inputs (job_id, position, input) VALUES
        ('unknown', 0, ${JSON.stringify("unknown.test")}), ('full', 0, ${JSON.stringify("full.test")})`
      // Another job, before them, which a claim comes to first, and room for
      // an item without a margin: it starts, once a job of no items wakes
      // the queue.
      yield* storage.sql`INSERT INTO jobs (sequence, id, kind, status, submitted_at) VALUES
        (10, 'other', 'sited', 'running', 0)`
      yield* storage.sql`INSERT INTO job_items (job_id, position, status, site, started) VALUES
        ('other', 0, 'queued', 'other.test', 0)`
      yield* storage.sql`INSERT INTO job_item_inputs (job_id, position, input) VALUES
        ('other', 0, ${JSON.stringify("other.test")})`
      yield* Ref.set(set, { fileSystem: 450 * megabyte, database: 2_048 * megabyte })
      yield* queue.submit(Sited, [])
      yield* Stream.runDrain(queue.events(Sited, JobQueue.JobId.make("other"))).pipe(Effect.timeout("10 seconds"))
    }).pipe(Effect.scoped))

  it.live("gives the items queued without a Site theirs, at most 200 in one claim, and goes on in the next", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // Three jobs of 500 items each, queued before their kind named Sites,
      // all at a Site held back, so that each claim gives Sites and starts
      // none.
      for (const job of ["one", "two", "three"]) {
        yield* storage.sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES (${job}, 'sited', 'running', 0)`
        yield* storage.sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 499)
          INSERT INTO job_items (job_id, position, status, started) SELECT ${job}, i, 'queued', 0 FROM n`
        yield* storage.sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 499)
          INSERT INTO job_item_inputs (job_id, position, input) SELECT ${job}, i, '"held.test"' FROM n`
      }
      // The most Sites one transaction gives.
      let inTransaction = 0
      let most = 0
      const counted = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const [strings] = args
          if (Array.isArray(strings) && strings[0]?.startsWith("UPDATE job_items SET site")) {
            inTransaction++
            most = Math.max(most, inTransaction)
          }
          return Reflect.apply(target, self, args)
        },
        get: (target, property, receiver) =>
          property === "withTransaction"
            ? <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              Effect.suspend(() => {
                inTransaction = 0
                return target.withTransaction(effect)
              })
            : Reflect.get(target, property, receiver)
      })
      yield* openQueue(Storage.Storage.of({ sql: counted, newer: Storage.neverNewer }), {
        handlers: [JobQueue.handle(Sited, (word) => Effect.succeed(word))],
        concurrency: 1,
        sites: {
          maxInFlight: 16,
          intervalMs: 0,
          holds: Effect.succeed(new Map([[Site.make("held.test"), Monotonic.at(Number.POSITIVE_INFINITY)]]))
        }
      })
      const siteless = storage.sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM job_items WHERE site IS NULL`
      yield* waitUntil(siteless, ([row]) => row?.n === 0)
      assert.strictEqual(most, 200)
      const [sample] = yield* storage.sql<{ readonly site: string }>`SELECT site FROM job_items
        WHERE job_id = 'three' AND position = 499`
      assert.strictEqual(sample?.site, "held.test")
    }).pipe(Effect.scoped))

  it.live("keeps a waiting job's margin for a page a claim has just given its Site, and starts it once the margin is met", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      const { set, room, reads } = yield* setRoom(storage, { fileSystem: 250 * megabyte, database: 0 })
      const returned = infoOf("The job queue starts items again: its disk has room above its floor")
      const handler = JobQueue.handle(Sited, (word) => Effect.succeed(word))
      const heldSites = new Set<string>()
      // Two pages, the second queued as before Sites were kept.
      const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Sited, [
        "first.test",
        "second.test"
      ])
      yield* storage.sql`UPDATE job_items SET site = NULL WHERE position = 1`
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* batchFloor(1_024 * megabyte, room),
        sites: {
          maxInFlight: 16,
          intervalMs: 0,
          holds: Effect.sync(() =>
            new Map([...heldSites].map((site) => [Site.make(site), Monotonic.at(Number.POSITIVE_INFINITY)]))
          )
        }
      }).pipe(Effect.provide(returned.layer))
      // Its events' tags, until one `until` takes.
      const tagsOf = (until: (tag: string) => boolean) =>
        queue.events(Sited, job).pipe(
          Stream.map((event) => event._tag),
          Stream.takeUntil(until),
          Stream.runCollect,
          Effect.timeout("10 seconds")
        )
      // It waits for the file system, for its first page.
      yield* tagsOf((tag) => tag === "JobWaiting")
      // Its first page's Site held, and room for a page without the margin:
      // the claim gives the second page its Site, and still keeps the margin.
      heldSites.add("first.test")
      yield* Ref.set(set, { fileSystem: 450 * megabyte, database: 2_048 * megabyte })
      const decided = yield* reads
      yield* waitUntil(reads, (count) => count >= decided + 3)
      const [second] = yield* storage.sql<{ readonly site: string | null; readonly status: string }>`SELECT site, status
        FROM job_items WHERE position = 1`
      assert.deepStrictEqual(second, { site: "second.test", status: "queued" })
      // Nor does it say the room returned, as the room it read first did
      // before the second page had its Site.
      assert.strictEqual(yield* returned.count, 0)
      // With the margin met, it goes on.
      yield* Ref.set(set, { fileSystem: 600 * megabyte, database: 2_048 * megabyte })
      const tags = yield* tagsOf((tag) => tag === "ItemEnded")
      assert.deepStrictEqual(tags, ["JobWaiting", "JobResumed", "ItemEnded"])
      assert.strictEqual(yield* returned.count, 1)
    }).pipe(Effect.scoped))

  it.live("keeps a waiting job waiting when the room cannot be read again after a claim gives its page a Site", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      const { set, room } = yield* setRoom(storage, { fileSystem: 250 * megabyte, database: 0 })
      // Once armed, the second read of the room fails: a claim's read after
      // it gives a page its Site.
      let armed = false
      let readsSinceArmed = 0
      const flaky = Effect.suspend(() =>
        armed && (readsSinceArmed += 1) === 2
          ? Effect.fail(new Storage.StorageUnavailable({ path: ":memory:", reason: "the test's room cannot be read" }))
          : room
      )
      const handler = JobQueue.handle(Sited, (word) => Effect.succeed(word))
      const heldSites = new Set<string>()
      const submitting = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
      // A job of two pages, its second queued as before Sites were kept.
      const waiting = yield* submitting.submit(Sited, ["first.test", "second.test"])
      yield* storage.sql`UPDATE job_items SET site = NULL WHERE job_id = ${waiting} AND position = 1`
      yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* batchFloor(1_024 * megabyte, flaky),
        sites: {
          maxInFlight: 16,
          intervalMs: 0,
          holds: Effect.sync(() =>
            new Map([...heldSites].map((site) => [Site.make(site), Monotonic.at(Number.POSITIVE_INFINITY)]))
          )
        }
      })
      yield* waitUntil(
        storage.sql<{ readonly mark: number }>`SELECT waiting_for_room AS mark FROM jobs WHERE id = ${waiting}`,
        (rows) => rows[0]?.mark === 2
      )
      // Its first page's Site held, room for a page, and the read after the
      // claim gives its second page a Site failing: the job, which waits,
      // keeps waiting, as with any room that cannot be read.
      heldSites.add("first.test")
      yield* Ref.set(set, { fileSystem: 450 * megabyte, database: 2_048 * megabyte })
      armed = true
      yield* waitUntil(Effect.sync(() => readsSinceArmed), (count) => count >= 4)
      const [second] = yield* storage.sql<{ readonly site: string | null; readonly status: string }>`SELECT site, status
        FROM job_items WHERE job_id = ${waiting} AND position = 1`
      assert.deepStrictEqual(second, { site: "second.test", status: "queued" })
    }).pipe(Effect.scoped))

  it.live("says the room returned when only the read after a claim gives a Site holds an item, and warns again of the next shortage", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      const short = warningsOf(
        "The job queue starts no item: its disk's file system has too little free space for an item's log copy and the part of the floor it keeps alone"
      )
      const returned = infoOf("The job queue starts items again: its disk has room above its floor")
      const low = { fileSystem: 250 * megabyte, database: 2_048 * megabyte }
      const { set, room } = yield* setRoom(storage, low)
      // The room as short while the job queued without a Site has none, as
      // the claim that gives it reads it first, and as it is from then:
      // the claim's second read is the first that holds an item.
      const seen: Array<"short" | "set"> = []
      const first = storage.sql<{ readonly site: string | null }>`SELECT site FROM job_items WHERE job_id = 'old'`.pipe(
        Effect.orDie,
        Effect.flatMap(([old]) => {
          const unset = old !== undefined && old.site === null
          seen.push(unset ? "short" : "set")
          return unset ? Effect.succeed({ ...low, running: 0 }) : room
        })
      )
      const handler = JobQueue.handle(Sited, (word) => Effect.succeed(word))
      const submitting = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
      const waiting = yield* submitting.submit(Sited, ["a.test"])
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* batchFloor(1_024 * megabyte, first)
      }).pipe(Effect.provide(Logger.layer([short.logger, returned.logger])))
      yield* waitUntil(short.count, (count) => count === 1)
      // A job queued as before Sites were kept, room enough, and a claim
      // whose first read is short: it gives the job's page its Site, reads
      // the room again, and starts it.
      yield* storage.sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('old', 'sited', 'running', 0)`
      yield* storage.sql`INSERT INTO job_items (job_id, position, status, started) VALUES ('old', 0, 'queued', 0)`
      yield* storage.sql`INSERT INTO job_item_inputs (job_id, position, input) VALUES ('old', 0, ${
        JSON.stringify("old.test")
      })`
      yield* Ref.set(set, { fileSystem: 4_096 * megabyte, database: 0 })
      yield* queue.cancel(waiting)
      yield* Stream.runDrain(queue.events(Sited, JobQueue.JobId.make("old"))).pipe(Effect.timeout("10 seconds"))
      assert.strictEqual(yield* returned.count, 1)
      // A read that found the room short was followed by one that held it.
      assert.include(seen.join(" "), "short set")
      // Short again: a new job is warned of.
      yield* Ref.set(set, low)
      const next = yield* queue.submit(Sited, ["b.test"])
      yield* waitUntil(
        storage.sql<{ readonly mark: number }>`SELECT waiting_for_room AS mark FROM jobs WHERE id = ${next}`,
        (rows) => rows[0]?.mark === 2
      )
      assert.strictEqual(yield* short.count, 2)
    }).pipe(Effect.scoped))

  it.live("says nothing of the room's return from a claim the Sites it gave cut short", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      const returned = infoOf("The job queue starts items again: its disk has room above its floor")
      const { set, room, reads } = yield* setRoom(storage, { fileSystem: 250 * megabyte, database: 2_048 * megabyte })
      const handler = JobQueue.handle(Sited, (word) => Effect.succeed(word))
      const submitting = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
      const first = yield* submitting.submit(Sited, ["a.test"])
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* batchFloor(1_024 * megabyte, room),
        sites: {
          maxInFlight: 16,
          intervalMs: 0,
          holds: Effect.succeed(new Map([[Site.make("held.test"), Monotonic.at(Number.POSITIVE_INFINITY)]]))
        }
      }).pipe(Effect.provide(returned.layer))
      yield* tagsOfSited(queue, first, (tag) => tag === "JobWaiting")
      // A job that waits for the file system, of 200 pages queued as before
      // Sites were kept: the first 199 at a Site held back, the 200th at a
      // free one, which makes it ask its margin again.
      yield* storage.sql`INSERT INTO jobs (id, kind, status, submitted_at, waiting_for_room) VALUES
        ('old', 'sited', 'running', 0, 2)`
      yield* storage.sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 199)
        INSERT INTO job_items (job_id, position, status, started) SELECT 'old', i, 'queued', 0 FROM n`
      yield* storage.sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 199)
        INSERT INTO job_item_inputs (job_id, position, input)
        SELECT 'old', i, CASE WHEN i < 199 THEN '"held.test"' ELSE '"free.test"' END FROM n`
      // Room for a page, though not with its margin, and the first job gone.
      yield* Ref.set(set, { fileSystem: 450 * megabyte, database: 2_048 * megabyte })
      yield* queue.cancel(first)
      const given = storage.sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM job_items
        WHERE job_id = 'old' AND site IS NOT NULL`
      yield* waitUntil(given, ([row]) => row?.n === 200)
      // The next claim's read of the room, which one item loop makes only
      // once the claim the Sites cut short has ended.
      const after = yield* reads
      yield* waitUntil(reads, (count) => count > after)
      assert.strictEqual(yield* returned.count, 0)
      const [queued] = yield* storage.sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM job_items
        WHERE job_id = 'old' AND status = 'queued'`
      assert.strictEqual(queued?.n, 200)
    }).pipe(Effect.scoped))

  it.live("looks for any item again, not only one whose lease ran out, when the room cannot be read after a claim held back for room gives a Site", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const item = Storage.writtenBytesOfValue(2_000)
      const { set, room } = yield* setRoom(storage, { fileSystem: floorBytes + 60 * item, database: 0 })
      // Once armed, the second read of the room fails: after a claim's
      // first, the claim's after it gives a Site.
      let armed = false
      let readsSinceArmed = 0
      const flaky = Effect.suspend(() =>
        armed && (readsSinceArmed += 1) === 2
          ? Effect.fail(new Storage.StorageUnavailable({ path: ":memory:", reason: "the test's room cannot be read" }))
          : room
      )
      // Items whose words start with `g` or `w` run until the test ends.
      const gate = yield* Deferred.make<void>()
      const started = yield* Ref.make<ReadonlyArray<string>>([])
      const handler = JobQueue.handle(Sited, (word) =>
        Ref.update(started, (all) => [...all, word]).pipe(
          Effect.andThen(/^[gw]/.test(word) ? Deferred.await(gate) : Effect.void),
          Effect.as(word)
        ))
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 3,
        floor: yield* floorFor(floorBytes, flaky, 2_000)
      })
      yield* queue.submit(Sited, ["g1.test", "g2.test"])
      yield* waitUntil(Ref.get(started), (all) => all.length === 2)
      // An older job's queued item, and a waiting job's item whose lease ran
      // out, its Site not known yet, as one queued before Sites were kept.
      yield* storage.sql`INSERT INTO jobs (sequence, id, kind, status, submitted_at) VALUES
        (50, 'older', 'sited', 'running', 0)`
      yield* storage.sql`INSERT INTO jobs (sequence, id, kind, status, submitted_at, waiting_for_room) VALUES
        (1000, 'waits', 'sited', 'running', 0, 1)`
      yield* storage
        .sql`INSERT INTO job_items (job_id, position, status, attempts, lease, lease_expires_at, site, started)
        VALUES ('older', 0, 'queued', 0, NULL, NULL, 'u.test', 0), ('waits', 0, 'running', 1, 'gone', 0, NULL, 1)`
      yield* storage.sql`INSERT INTO job_item_inputs (job_id, position, input) VALUES
        ('older', 0, ${JSON.stringify("u.test")}), ('waits', 0, ${JSON.stringify("w.test")})`
      // A job to cancel, whose cancel wakes the queue without a read of the room.
      yield* storage.sql`INSERT INTO jobs (sequence, id, kind, status, submitted_at) VALUES
        (2000, 'dropped', 'sited', 'running', 0)`
      // Room for one more item, not for those running and another: the
      // claim holds the older item back, looks for one whose lease ran out,
      // gives it its Site, and cannot read the room again. It looks for any
      // item again, and starts the older job's, as without a floor.
      yield* Ref.set(set, { fileSystem: floorBytes + 6 * item, database: 0 })
      armed = true
      yield* queue.cancel(JobQueue.JobId.make("dropped"))
      yield* Stream.runDrain(queue.events(Sited, JobQueue.JobId.make("older"))).pipe(Effect.timeout("4 seconds"))
      const [waiting] = yield* storage.sql<
        { readonly site: string | null; readonly status: string }
      >`SELECT site, status
        FROM job_items WHERE job_id = 'waits'`
      assert.deepStrictEqual(waiting, { site: "w.test", status: "running" })
      yield* Deferred.succeed(gate, undefined)
    }).pipe(Effect.scoped))

  it.live("says nothing of the room's return from a claim that wrote since it read the room, as it ends items with no attempt left", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 16 * 1_024
      const item = Storage.writtenBytesOfValue(2_000)
      const returned = infoOf("The job queue starts items again: its disk has room above its floor")
      const short = warningsOf(
        "The job queue starts no item: its disk's file system has too little free space for an item's log copy and the part of the floor it keeps alone"
      )
      // The room under the database's own cap, its reads counted once the
      // job "spent" has ended: a claim reads the room in its transaction,
      // before it writes, so the claim that ends that job's items is not one.
      let readsAfterSpent = 0
      const counted = roomUnderCap(storage).pipe(
        Effect.tap(() =>
          storage.sql<{ readonly status: string }>`SELECT status FROM jobs WHERE id = 'spent'`.pipe(
            Effect.map(([job]) => {
              if (job !== undefined && job.status !== "running") readsAfterSpent++
            }),
            Effect.orDie
          )
        )
      )
      // A job held for room.
      const job = yield* (yield* openQueue(storage, { handlers: [JobQueue.handle(Bounded, echo)], concurrency: 0 }))
        .submit(Bounded, ["a"])
      yield* capRoomAt(storage, floorBytes)
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Bounded, echo)],
        concurrency: 1,
        floor: yield* floorFor(floorBytes, counted)
      }).pipe(Effect.provide(Logger.layer([returned.logger, short.logger])))
      yield* waitUntil(short.count, (count) => count === 1)
      // 150 items whose leases ran out after their last attempt, which a
      // claim ends, writing why; the job cancelled; and room for an item by
      // a page, which those ends take.
      yield* queue.cancel(job)
      yield* storage.sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('spent', 'bounded', 'running', 0),
        ('dropped', 'bounded', 'running', 0)`
      yield* storage.sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 149)
        INSERT INTO job_items (job_id, position, status, attempts, lease, lease_expires_at, started)
        SELECT 'spent', i, 'running', 3, 'gone', 0, 1 FROM n`
      yield* storage.sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 149)
        INSERT INTO job_item_inputs (job_id, position, input) SELECT 'spent', i, '"spent"' FROM n`
      yield* capRoomAt(storage, floorBytes + 2 * item + 4_096)
      yield* queue.cancel(JobQueue.JobId.make("dropped"))
      yield* Stream.runDrain(queue.events(Bounded, JobQueue.JobId.make("spent"))).pipe(Effect.timeout("10 seconds"))
      // The claim that ended them read room for an item before it wrote;
      // the next, which one item loop makes once that one has ended, reads
      // none, whether it comes before the follower above has read every
      // event or after.
      yield* waitUntil(Effect.sync(() => readsAfterSpent), (count) => count > 0)
      assert.strictEqual(yield* returned.count, 0)
    }).pipe(Effect.scoped))

  it.live("warns again of a shortage after the room held an item", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      const short = warningsOf(
        "The job queue starts no item: its disk's file system has too little free space for an item's log copy and the part of the floor it keeps alone"
      )
      // The info line that the room returned.
      const returnedLines: Array<string> = []
      const returned = {
        logger: Logger.make(({ logLevel, message }) => {
          const text = String(Array.isArray(message) ? message[0] : message)
          if (logLevel === "Info" && text === "The job queue starts items again: its disk has room above its floor") {
            returnedLines.push(text)
          }
        }),
        count: Effect.sync(() => returnedLines.length)
      }
      const { set, room } = yield* setRoom(storage, { fileSystem: 250 * megabyte, database: 0 })
      const handler = JobQueue.handle(Bounded, (word) => Effect.succeed(word))
      const submitting = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
      const first = yield* submitting.submit(Bounded, ["a"])
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* batchFloor(1_024 * megabyte, room)
      })
        .pipe(Effect.provide(Logger.layer([short.logger, returned.logger])))
      yield* tagsUntil(queue, first, (event) => event._tag === "JobWaiting").pipe(Effect.timeout("10 seconds"))
      // The job cancelled, the room ample, and a job of no items, which
      // ends as it is queued and wakes the queue: its claim reads the room
      // with nothing queued, and says the room returned.
      yield* queue.cancel(first)
      yield* Ref.set(set, { fileSystem: 4_096 * megabyte, database: 0 })
      yield* queue.submit(Bounded, [])
      yield* waitUntil(returned.count, (count) => count === 1)
      // Short again of the file system's part, though the room holds the
      // floor and the job's input, and another job, through the queue that
      // runs it, so that it looks at once.
      yield* Ref.set(set, { fileSystem: 250 * megabyte, database: 2_048 * megabyte })
      const second = yield* queue.submit(Bounded, ["b"])
      yield* tagsUntil(queue, second, (event) => event._tag === "JobWaiting").pipe(Effect.timeout("10 seconds"))
      assert.strictEqual(yield* short.count, 2)
    }).pipe(Effect.scoped))

  it.live("warns again when what the room is short of changes, from the room above the floor to the file system's free space", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      const above = warningsOf("The job queue starts no item: its disk has too little room above its floor")
      const short = warningsOf(
        "The job queue starts no item: its disk's file system has too little free space for an item's log copy and the part of the floor it keeps alone"
      )
      // Short of the room above the floor at 300 MiB, with room for a key's
      // copy, and no free pages.
      const { set, room, reads } = yield* setRoom(storage, {
        fileSystem: 300 * megabyte + batchKeyCopyBytes,
        database: 0
      })
      const handler = JobQueue.handle(Bounded, (word) => Effect.succeed(word))
      const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, ["a"])
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* batchFloor(1_024 * megabyte, room)
      }).pipe(Effect.provide(Logger.layer([above.logger, short.logger])))
      yield* tagsUntil(queue, job, (event) => event._tag === "JobWaiting").pipe(Effect.timeout("10 seconds"))
      // Then short of the file system's free space alone.
      yield* Ref.set(set, { fileSystem: 250 * megabyte, database: 2_048 * megabyte })
      const decided = yield* reads
      yield* waitUntil(reads, (count) => count >= decided + 2)
      assert.deepStrictEqual([yield* above.count, yield* short.count], [1, 1])
    }).pipe(Effect.scoped))

  it.live("warns that the file system's free space is what is short when it cannot hold the part of the floor it keeps alone", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const megabyte = 1_024 * 1_024
      const short = warningsOf(
        "The job queue starts no item: its disk's file system has too little free space for an item's log copy and the part of the floor it keeps alone"
      )
      const above = warningsOf("The job queue starts no item: its disk has too little room above its floor")
      // 250 MiB on the file system and 2 GiB of free pages: the room in all
      // holds the default floor, and the file system does not hold its part.
      const { room } = yield* setRoom(storage, { fileSystem: 250 * megabyte, database: 2_048 * megabyte })
      const handler = JobQueue.handle(Bounded, (word) => Effect.succeed(word))
      const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, ["a"])
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* batchFloor(1_024 * megabyte, room)
      }).pipe(Effect.provide(Logger.layer([short.logger, above.logger])))
      yield* tagsUntil(queue, job, (event) => event._tag === "JobWaiting").pipe(Effect.timeout("10 seconds"))
      assert.deepStrictEqual([yield* short.count, yield* above.count], [1, 0])
      // What it had and what it asked: an item's log copy, 112,491,738
      // bytes, and the part of the floor the file system keeps alone,
      // 231,071,003, of which 34,332,480 for a key's copy and a
      // transaction's events apart (`batchKeyCopyBytes`); the free pages
      // hold the item's pages. `EngineOptions.minFreeBytes`'s comment gives
      // that part's figure too.
      const [logged] = yield* short.annotations
      assert.deepStrictEqual(
        [logged?.["fileSystemBytes"], logged?.["fileSystemNeededBytes"], logged?.["keptBytes"]],
        [250 * megabyte, 343_562_741, 231_071_003]
      )
      assert.strictEqual(batchKeyCopyBytes, 34_332_480)
    }).pipe(Effect.scoped))

  it.live(
    "keeps the margin on the file system's free space too, so that a job waits once and goes on once",
    () =>
      Effect.gen(function*() {
        const storage = yield* memoryStorage
        const floorBytes = 64 * 1_024
        const item = Storage.writtenBytesOfValue(2_000)
        // The database's free pages hold far more than the floor, so the file
        // system's free space, which alone holds the log's copy and keeps the
        // floor, under 64 MiB, whole, decides.
        const database = 1_024 * 1_024 * 1_024
        const { set, room, reads } = yield* setRoom(storage, { fileSystem: floorBytes + item - 1, database })
        const { handler } = yield* thousands(Bounded)
        const floored = yield* openQueue(storage, {
          handlers: [handler],
          concurrency: 1,
          floor: yield* floorFor(floorBytes, room)
        })
        const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, ["a"])
        yield* waitUntil(storedTags(storage, job), (tags) => tags.length > 0)
        // A page more than one item's outcome, short of the margin of a
        // quarter of the floor: it waits on, through several decisions.
        yield* Ref.set(set, { fileSystem: floorBytes + item + 4_096, database })
        const decided = yield* reads
        yield* waitUntil(reads, (count) => count >= decided + 2)
        assert.deepStrictEqual(yield* storedTags(storage, job), ["JobWaiting"])
        yield* Ref.set(set, { fileSystem: floorBytes + item + floorBytes / 4, database })
        yield* Stream.runDrain(floored.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
        assert.deepStrictEqual(yield* storedTags(storage, job), ["JobWaiting", "JobResumed", "ItemEnded", "JobEnded"])
      }).pipe(Effect.scoped),
    15_000
  )

  it.live("tells each job that waited that it goes on as its own next item starts", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 16 * 1_024
      const { set, room } = yield* setRoom(storage, roomForItems(floorBytes, 0))
      const { handler, started, finish } = yield* gatedBounded
      const submitting = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
      const first = yield* submitting.submit(Bounded, ["a"])
      const second = yield* submitting.submit(Bounded, ["b"])
      const floored = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 2,
        floor: yield* floorFor(floorBytes, room)
      })
      yield* waitUntil(storedTags(storage, second), (tags) => tags.length > 0)
      // Room for one item, with the margin: the first goes on, and the
      // second is held back for the room the first keeps, still waiting.
      yield* Ref.set(set, { fileSystem: roomForItems(floorBytes, 1).fileSystem + floorBytes / 4, database: 0 })
      yield* waitUntil(started, (all) => all.length === 1)
      assert.deepStrictEqual(yield* storedTags(storage, first), ["JobWaiting", "JobResumed"])
      assert.deepStrictEqual(yield* storedTags(storage, second), ["JobWaiting"])
      yield* finish
      for (const job of [first, second]) {
        yield* Stream.runDrain(floored.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
        assert.deepStrictEqual(yield* storedTags(storage, job), ["JobWaiting", "JobResumed", "ItemEnded", "JobEnded"])
      }
    }).pipe(Effect.scoped), 15_000)

  it.live("tells a job that waited that it goes on when an Engine that keeps no floor starts its item", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const { room } = yield* setRoom(storage, roomForItems(floorBytes, 0))
      const { handler } = yield* thousands(Bounded)
      const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, ["a"])
      const flooredScope = yield* Scope.make()
      yield* openQueue(storage, { handlers: [handler], concurrency: 1, floor: yield* floorFor(floorBytes, room) }).pipe(
        Scope.provide(flooredScope)
      )
      yield* waitUntil(storedTags(storage, job), (tags) => tags.length > 0)
      yield* Scope.close(flooredScope, Exit.void)
      const unfloored = yield* openQueue(storage, { handlers: [handler], concurrency: 1 })
      yield* Stream.runDrain(unfloored.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(yield* storedTags(storage, job), ["JobWaiting", "JobResumed", "ItemEnded", "JobEnded"])
    }).pipe(Effect.scoped))

  it.live("starts again an item whose lease ran out with the room it kept, though the room holds no second item", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const { handler } = yield* thousands(Bounded)
      const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, ["a"])
      // As an Engine that stopped while it ran `a` leaves it.
      yield* storage.sql`UPDATE job_items
        SET status = 'running', lease = 'gone', lease_expires_at = 0, attempts = 1, started = 1`
      const { room } = yield* setRoom(storage, roomForItems(floorBytes, 1))
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* floorFor(floorBytes, room)
      })
      yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      const [item] = yield* everyItem(queue, Bounded, job)
      assert.deepStrictEqual([item?.status, item?.attempts], ["succeeded", 2])
    }).pipe(Effect.scoped))

  it.live("tells the jobs that wait for room that they wait a few at a time, and one at a time where a few are refused", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const { room } = yield* setRoom(storage, roomForItems(floorBytes, 0))
      const { handler } = yield* thousands(Bounded)
      const submitting = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
      const jobs: Array<JobQueue.JobId> = []
      for (let index = 0; index < 45; index++) jobs.push(yield* submitting.submit(Bounded, [`item ${index}`]))
      // The first job's mark is refused, as a full disk refuses a write, so
      // the first group of 20 is refused whole.
      const first = jobs[0] ?? ""
      // A trigger takes no parameters; the id is the test's own.
      yield* storage.sql.unsafe(`CREATE TRIGGER refuse_first BEFORE INSERT ON job_events
        WHEN NEW.job_id = '${first}' AND NEW.type = 'JobWaiting' BEGIN SELECT RAISE(ABORT, 'refused'); END`)
      yield* openQueue(storage, { handlers: [handler], concurrency: 1, floor: yield* floorFor(floorBytes, room) })
      yield* waitUntil(storedTags(storage, jobs[44] ?? ""), (tags) => tags.length > 0)
      for (const job of jobs.slice(1)) assert.deepStrictEqual(yield* storedTags(storage, job), ["JobWaiting"])
      assert.deepStrictEqual(yield* storedTags(storage, first), [])
    }).pipe(Effect.scoped))

  it.live("reads the room again before it tells jobs that they wait, and tells none once room has returned", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      // The claim reads too little room, and the marking that follows it
      // reads the room as it is by then, enough for an item.
      let reads = 0
      const room = Effect.suspend(() => {
        reads += 1
        return Effect.map(Storage.runningItems(storage.sql), (running) => ({
          ...(reads === 1 ? roomForItems(floorBytes, 0) : roomForItems(floorBytes, 2)),
          running
        }))
      }).pipe(Effect.orDie)
      const { handler } = yield* thousands(Bounded)
      const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, ["a"])
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* floorFor(floorBytes, room)
      })
      yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(yield* storedTags(storage, job), ["ItemEnded", "JobEnded"])
    }).pipe(Effect.scoped))

  it.live("starts a page whose lease ran out on the room it kept, while the oldest queued one is held back for a second's", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const { handler, started } = yield* thousands(Bounded)
      const submitting = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
      const older = yield* submitting.submit(Bounded, ["a"])
      const younger = yield* submitting.submit(Bounded, ["b"])
      // As an Engine that stopped while it ran `b` leaves it.
      yield* storage.sql`UPDATE job_items SET status = 'running', lease = 'gone', lease_expires_at = 0, attempts = 1,
        started = 1 WHERE job_id = ${younger}`
      const { room } = yield* setRoom(storage, roomForItems(floorBytes, 1))
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* floorFor(floorBytes, room)
      })
      yield* Stream.runDrain(queue.events(Bounded, younger)).pipe(Effect.timeout("4 seconds"))
      yield* Stream.runDrain(queue.events(Bounded, older)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(yield* started, ["b", "a"])
    }).pipe(Effect.scoped))

  it.live("keeps room for what the write-ahead log holds, which a checkpoint may still copy into the database", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      // Room for the floor and one item, and a log that holds as much again
      // as one item may write.
      const item = Storage.writtenBytesOfValue(2_000)
      const { set, room } = yield* setRoom(storage, { ...roomForItems(floorBytes, 1), checkpointBytes: 2 * item })
      const { handler, started } = yield* thousands(Bounded)
      const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, ["a"])
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* floorFor(floorBytes, room)
      })
      yield* waitUntil(storedTags(storage, job), (tags) => tags.length > 0)
      assert.deepStrictEqual(yield* started, [])
      // Once a checkpoint has copied it and the log is empty, with the margin.
      yield* Ref.set(set, { fileSystem: roomForItems(floorBytes, 1).fileSystem + floorBytes / 4, database: 0 })
      yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(yield* started, ["a"])
    }).pipe(Effect.scoped))

  it.live("starts the items of jobs that do not wait while it cannot read the room, and keeps those that wait waiting", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const { set, room } = yield* setRoom(storage, roomForItems(floorBytes, 0))
      const { handler, started } = yield* thousands(Bounded)
      // Queued before the floored queue opens, so that its first claim finds it.
      const waiting = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, ["a"])
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* floorFor(floorBytes, room)
      })
      yield* waitUntil(storedTags(storage, waiting), (tags) => tags.length > 0)
      yield* Ref.set(set, "unreadable")
      const other = yield* queue.submit(Bounded, ["b"])
      yield* Stream.runDrain(queue.events(Bounded, other)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(yield* started, ["b"])
      assert.deepStrictEqual(yield* storedTags(storage, waiting), ["JobWaiting"])
    }).pipe(Effect.scoped))

  it.live("counts in a submit the cache's files being written, read before the room", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const megabyte = 1_024 * 1_024
      // A megabyte over the floor, and a megabyte of a cache's file being
      // written, which lands, its bytes released, as the submit reads the
      // room; the room it read is what it was before the file landed.
      const { floor } = yield* landingRoom(storage, floorBytes, megabyte)
      // No claim of its own reads the room first.
      const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 0, floor })
      const refused = yield* Effect.flip(queue.submit(Bounded, ["a"]))
      assert.instanceOf(refused, JobQueue.JobNoRoom)
      assert.strictEqual(refused.pendingBytes, megabyte)
      assert.deepStrictEqual(yield* queue.list, [])
    }).pipe(Effect.scoped))

  it.live("counts in a claim the cache's files being written, and starts the item once they are written", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const megabyte = 1_024 * 1_024
      const { handler, started } = yield* thousands(Bounded)
      const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, ["a"])
      // A megabyte over the floor, and a megabyte of a cache's file being
      // written until the test ends it.
      const { room } = yield* setRoom(storage, { fileSystem: floorBytes + megabyte, database: 0 })
      const floor = yield* floorFor(floorBytes, room)
      const again = yield* Scope.make()
      yield* floor.pending.hold(() => Effect.succeed(megabyte)).pipe(Scope.provide(again))
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1, floor })
      yield* waitUntil(storedTags(storage, job), (tags) => tags.length > 0)
      assert.deepStrictEqual(yield* started, [])
      yield* Scope.close(again, Exit.void)
      yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(yield* storedTags(storage, job), ["JobWaiting", "JobResumed", "ItemEnded", "JobEnded"])
    }).pipe(Effect.scoped))

  it.live("reads in a claim the cache's files being written before the room, so that one that lands as it reads counts twice", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const megabyte = 1_024 * 1_024
      const { handler, started } = yield* thousands(Bounded)
      const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, ["a"])
      const { floor } = yield* landingRoom(storage, floorBytes, megabyte)
      yield* openQueue(storage, { handlers: [handler], concurrency: 1, floor })
      yield* waitUntil(storedTags(storage, job), (tags) => tags.length > 0)
      assert.deepStrictEqual(yield* started, [])
    }).pipe(Effect.scoped))

  it.live("tells no job that it waits that ended between the claim and its mark", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const { handler } = yield* thousands(Bounded)
      const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, ["a"])
      // Too little room at every read. At the mark's, the second, the job is
      // cancelled, as another Engine's cancel ends it, through the client.
      let reads = 0
      const room = Effect.suspend(() => {
        reads += 1
        return reads === 2
          ? storage.sql`UPDATE jobs SET status = 'cancelled' WHERE id = ${job}`.pipe(
            Effect.andThen(storage.sql`INSERT INTO job_events (job_id, sequence, type)
              VALUES (${job}, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM job_events WHERE job_id = ${job}), 'JobEnded')`),
            Effect.asVoid
          )
          : Effect.void
      }).pipe(
        Effect.andThen(Storage.runningItems(storage.sql)),
        Effect.map((running) => ({ ...roomForItems(floorBytes, 0), running })),
        Effect.orDie
      )
      yield* openQueue(storage, { handlers: [handler], concurrency: 1, floor: yield* floorFor(floorBytes, room) })
      yield* waitUntil(storedTags(storage, job), (tags) => tags.length > 0)
      yield* waitUntil(Effect.sync(() => reads), (count) => count >= 3)
      assert.deepStrictEqual(yield* storedTags(storage, job), ["JobEnded"])
    }).pipe(Effect.scoped))

  it.live("tells no job that it waits when the room cannot be read at its mark, and starts its item as without a floor", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const { handler, started } = yield* thousands(Bounded)
      const job = yield* (yield* openQueue(storage, { handlers: [handler], concurrency: 0 })).submit(Bounded, ["a"])
      // Too little room at the claim's read, and none that can be read after.
      let reads = 0
      const room = Effect.suspend(() => {
        reads += 1
        return reads === 1
          ? Storage.runningItems(storage.sql).pipe(
            Effect.orDie,
            Effect.map((running) => ({ ...roomForItems(floorBytes, 0), running }))
          )
          : Effect.fail(new Storage.StorageUnavailable({ path: ":memory:", reason: "unreadable" }))
      })
      const queue = yield* openQueue(storage, {
        handlers: [handler],
        concurrency: 1,
        floor: yield* floorFor(floorBytes, room)
      })
      yield* Stream.runDrain(queue.events(Bounded, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(yield* started, ["a"])
      assert.deepStrictEqual(yield* storedTags(storage, job), ["ItemEnded", "JobEnded"])
    }).pipe(Effect.scoped))

  it.live("warns of no job left untold when a refused group's jobs are each told alone", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 64 * 1_024
      const warnings = warningsOf("The job queue could not tell every job that waits for room that it waits")
      const { handler } = yield* thousands(Bounded)
      const submitting = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
      const jobs: Array<JobQueue.JobId> = []
      for (let index = 0; index < 5; index++) jobs.push(yield* submitting.submit(Bounded, [`item ${index}`]))
      // Marks are refused while a flag row exists. The group's read of the
      // room, the second, sets it, and the group's rollback takes it away,
      // so only the group is refused, and each job alone is not.
      yield* storage.sql`CREATE TABLE refuse_marks (x INTEGER)`
      yield* storage.sql`CREATE TRIGGER refuse_while_flagged BEFORE INSERT ON job_events
        WHEN NEW.type = 'JobWaiting' AND EXISTS (SELECT 1 FROM refuse_marks)
        BEGIN SELECT RAISE(ABORT, 'refused'); END`
      let reads = 0
      const room = Effect.suspend(() => {
        reads += 1
        return reads === 2 ? Effect.asVoid(storage.sql`INSERT INTO refuse_marks VALUES (1)`) : Effect.void
      }).pipe(
        Effect.andThen(Storage.runningItems(storage.sql)),
        Effect.map((running) => ({ ...roomForItems(floorBytes, 0), running })),
        Effect.orDie
      )
      yield* openQueue(storage, { handlers: [handler], concurrency: 1, floor: yield* floorFor(floorBytes, room) }).pipe(
        Effect.provide(warnings.layer)
      )
      for (const job of jobs) yield* waitUntil(storedTags(storage, job), (tags) => tags.length > 0)
      // Past the marks' end: the claim's read, the group's, the five jobs'
      // alone, and the next claim's.
      yield* waitUntil(Effect.sync(() => reads), (count) => count >= 8)
      assert.strictEqual(yield* warnings.count, 0)
    }).pipe(Effect.scoped))

  it.live(
    "keeps 64 MiB and an item's worst case of the floor on the file system alone, at which a cancel goes through, free pages holding the rest",
    () =>
      Effect.gen(function*() {
        const storage = yield* memoryStorage
        const megabyte = 1_024 * 1_024
        // A floor of 96 MiB: 64 MiB of it on the file system alone, and the
        // rest in 40 MiB of the database's free pages, which rows removed leave.
        const floorBytes = 96 * megabyte
        yield* storage.sql`CREATE TABLE filler (x BLOB)`
        for (let row = 0; row < 40; row++) yield* storage.sql`INSERT INTO filler VALUES (zeroblob(${megabyte}))`
        yield* storage.sql`DELETE FROM filler`
        const { handler, started } = yield* thousands(Bounded)
        const items = Array.from({ length: 2_000 }, (_, index) => `item ${index}`)
        const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 0 })
        const job = yield* queue.submit(Bounded, items)
        // The file system short of the part of the floor it keeps alone, 64
        // MiB and one item's removal, and the item's own log copy, by less
        // than a page, as the cap rounds down to whole pages, though the room
        // in all holds the floor and the item.
        const [pages] = yield* storage.sql<
          { readonly free: number; readonly size: number }
        >`SELECT f.freelist_count AS free, s.page_size AS size FROM pragma_freelist_count() f, pragma_page_size() s`
        const item = Storage.writtenBytesOfValue(2_000)
        const removal = Storage.writtenBytesOfRemoval(2_000 + maxSiteBytes)
        yield* capRoomAt(
          storage,
          (pages?.free ?? 0) * (pages?.size ?? 4_096) + Storage.keptOnFileSystem(floorBytes, removal) + item - 1
        )
        yield* openQueue(storage, {
          handlers: [handler],
          concurrency: 1,
          floor: yield* floorFor(floorBytes, roomUnderCap(storage))
        })
        yield* waitUntil(storedTags(storage, job), (tags) => tags.length > 0)
        assert.deepStrictEqual(yield* started, [])
        // A cancel of its 2,000 items goes through at that margin. Here the
        // database is in memory and keeps no log, so the free pages alone hold
        // the cancel's writes; that a cancel needs the file system's room for
        // the log, only the run on a real file system shows.
        yield* queue.cancel(job)
        assert.strictEqual((yield* queue.get(job)).status, "cancelled")
      }).pipe(Effect.scoped),
    30_000
  )

  it.live("waits a second between failed reads of other Engines' changes", () =>
    Effect.gen(function*() {
      const warnings = warningsOf("The job queue could not look for other Engines' changes")
      const storageScope = yield* Scope.make()
      const storage = yield* memoryStorage.pipe(Scope.provide(storageScope))
      // Closed before the queue opens, so that every read it makes fails.
      yield* Scope.close(storageScope, Exit.void)
      yield* openQueue<never>(storage, { handlers: [], concurrency: 1 }).pipe(Effect.provide(warnings.layer))
      yield* Effect.sleep("500 millis")
      const count = yield* warnings.count
      assert.isAtLeast(count, 1)
      assert.isAtMost(count, 2)
    }).pipe(Effect.scoped))

  it.effect("keeps an item's lease between a refused outcome and the short one in its place, so that no other Engine starts it again", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const starts = yield* Ref.make(0)
      const handler = JobQueue.handle(
        Echo,
        (word) =>
          Ref.update(starts, (count) => count + 1).pipe(Effect.as(word === "large" ? "x".repeat(1_000_000) : word))
      )
      // The first Engine's client, paused after its first transaction the
      // full database refuses, until the test lets it go on: after the
      // rollback, so the connection is free for renewals and other claims.
      const refused = yield* Deferred.make<void>()
      const goOn = yield* Deferred.make<void>()
      let paused = false
      const pausing = new Proxy(storage.sql, {
        get: (target, property, receiver) =>
          property === "withTransaction"
            ? <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              target.withTransaction(effect).pipe(Effect.tapError((error) => {
                if (paused || !isFull(error)) return Effect.void
                paused = true
                return Deferred.succeed(refused, undefined).pipe(Effect.andThen(Deferred.await(goOn)))
              }))
            : Reflect.get(target, property, receiver)
      })
      const first = yield* openQueue(Storage.Storage.of({ sql: pausing, newer: Storage.neverNewer }), {
        handlers: [handler],
        concurrency: 1,
        lease: "900 millis"
      })
      const [counted] = yield* storage.sql<
        { readonly pages: number }
      >`SELECT page_count AS pages FROM pragma_page_count()`
      // A pragma takes no parameters; the number is the test's own.
      yield* storage.sql.unsafe(`PRAGMA max_page_count = ${(counted?.pages ?? 0) + 64}`)
      const job = yield* first.submit(Echo, ["large"])
      yield* Deferred.await(refused)
      // Another Engine on the same database, and twice the lease gone by.
      yield* openQueue(storage, { handlers: [handler], concurrency: 1, lease: "900 millis" })
      yield* later("1800 millis")
      yield* Deferred.succeed(goOn, undefined)
      yield* eventsOf(first, job)
      const [item] = yield* everyItem(first, Echo, job)
      assert.deepStrictEqual([item?.status, item?.attempts], ["abandoned", 1])
      assert.strictEqual(yield* Ref.get(starts), 1)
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

  it.effect("removes a job's rows in the tables it is given as its removal begins, before its events, and no other's", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const { sql } = storage
      yield* sql`CREATE TABLE notes (job_id TEXT NOT NULL, note TEXT NOT NULL) STRICT`
      yield* sql`CREATE TABLE marks (job_id TEXT NOT NULL, mark INTEGER NOT NULL) STRICT`
      yield* sql`CREATE TABLE others (job_id TEXT NOT NULL) STRICT`
      // As each row of a table given goes: the job's time, which its
      // removal's first transaction sets to `removalBegun`, and its events
      // still kept.
      yield* sql`CREATE TABLE seen (removed TEXT NOT NULL, expires_at INTEGER, events INTEGER NOT NULL) STRICT`
      for (const table of ["notes", "marks"]) {
        yield* sql.unsafe(`CREATE TRIGGER ${table}_removed AFTER DELETE ON ${table} BEGIN
          INSERT INTO seen VALUES ('${table}', (SELECT expires_at FROM jobs WHERE id = old.job_id),
            (SELECT COUNT(*) FROM job_events WHERE job_id = old.job_id));
        END`)
      }
      const queue = yield* openQueue<never>(storage, {
        handlers: [],
        concurrency: 0,
        keepEndedFor: "1 minute",
        jobTables: [{ name: "notes", counted: ["note"] }, { name: "marks", counted: [] }]
      })
      const ended = yield* queue.submit(Echo, [])
      // No handlers, so that a job with items runs until it is cancelled.
      const running = yield* queue.submit(Echo, ["one"])
      for (const job of [ended, running]) {
        yield* sql`INSERT INTO notes VALUES (${job}, 'a'), (${job}, 'b')`
        yield* sql`INSERT INTO marks VALUES (${job}, 1)`
        yield* sql`INSERT INTO others VALUES (${job})`
      }
      const rowsOf = (table: string) =>
        sql<{ readonly job_id: string }>`SELECT job_id FROM ${sql(table)} ORDER BY job_id`.pipe(
          Effect.map((rows) => rows.map((row) => row.job_id))
        )

      yield* later("2 minutes")
      assert.strictEqual((yield* Effect.flip(queue.get(ended)))._tag, "JobNotFound")
      assert.deepStrictEqual(yield* sql`SELECT id FROM jobs`, [{ id: running }])
      assert.deepStrictEqual(yield* sql`SELECT removed, expires_at, events FROM seen`, [
        { removed: "notes", expires_at: JobQueue.removalBegun, events: 1 },
        { removed: "notes", expires_at: JobQueue.removalBegun, events: 1 },
        { removed: "marks", expires_at: JobQueue.removalBegun, events: 1 }
      ])
      assert.deepStrictEqual(yield* rowsOf("notes"), [running, running])
      assert.deepStrictEqual(yield* rowsOf("marks"), [running])
      assert.deepStrictEqual(yield* rowsOf("others"), [ended, running].toSorted())
    }).pipe(Effect.scoped))

  it.effect("keeps what another module keeps beside a job in the transaction that queues it, and queues nothing when that fails", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const { sql } = storage
      yield* sql`CREATE TABLE beside (job_id TEXT NOT NULL, found INTEGER NOT NULL) STRICT`
      const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 0 })
      // Kept beside the job, which its statement finds already written, and its items.
      const job = yield* queue.submit(Echo, ["one"], {
        alsoKeep: (id) =>
          Effect.asVoid(
            sql`INSERT INTO beside SELECT ${id}, COUNT(*) FROM job_items WHERE job_id = ${id}`.pipe(
              Effect.mapError((error) => new JobQueue.JobQueueFailed({ reason: error.message }))
            )
          )
      })
      assert.deepStrictEqual(yield* sql`SELECT job_id, found FROM beside`, [{ job_id: job, found: 1 }])
      // Its failure, after its own write, leaves neither that write nor the job.
      const failed = yield* Effect.flip(queue.submit(Echo, ["two"], {
        alsoKeep: (id) =>
          sql`INSERT INTO beside VALUES (${id}, 0)`.pipe(
            Effect.mapError((error) => new JobQueue.JobQueueFailed({ reason: error.message })),
            Effect.andThen(Effect.fail(new JobQueue.JobQueueFailed({ reason: "kept nothing" })))
          )
      }))
      assert.deepStrictEqual(failed, new JobQueue.JobQueueFailed({ reason: "kept nothing" }))
      assert.deepStrictEqual((yield* queue.list).map((summary) => summary.id), [job])
      assert.deepStrictEqual(yield* sql`SELECT COUNT(*) AS rows FROM beside`, [{ rows: 1 }])
      assert.deepStrictEqual(yield* sql`SELECT COUNT(*) AS rows FROM job_item_inputs`, [{ rows: 1 }])
    }).pipe(Effect.scoped))

  it.effect("keeps a job past its time while the hold names it, for its bound at most, and not one whose removal began", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const { sql } = storage
      yield* sql`CREATE TABLE held (job_id TEXT NOT NULL) STRICT`
      const queue = yield* openQueue<never>(storage, {
        handlers: [],
        concurrency: 0,
        keepEndedFor: "1 minute",
        removalHold: { jobs: (client) => client`(SELECT job_id FROM held)`, atMost: Duration.minutes(10) }
      })
      // Each ends as it is submitted, with no items, a minute before its time to be removed.
      const released = yield* queue.submit(Echo, [])
      const bounded = yield* queue.submit(Echo, [])
      const begun = yield* queue.submit(Echo, [])
      const free = yield* queue.submit(Echo, [])
      yield* sql`INSERT INTO held VALUES (${released}), (${bounded}), (${begun})`
      // The removal of one began, as another Engine's would have, which a hold no longer stops.
      yield* sql`UPDATE jobs SET expires_at = ${JobQueue.removalBegun} WHERE id = ${begun}`
      const kept = sql<{ readonly id: string }>`SELECT id FROM jobs`.pipe(
        Effect.map((rows) => rows.map((row) => row.id).toSorted())
      )
      assert.deepStrictEqual(yield* kept, [released, bounded, begun, free].toSorted())

      // Past their time, the two held are kept, and the others removed.
      yield* later("2 minutes")
      assert.deepStrictEqual(yield* kept, [released, bounded].toSorted())
      // Kept as before their time: every reader finds them; and no other job, past its time, as before.
      assert.deepStrictEqual(
        (yield* queue.list).map((summary) => summary.id).toSorted(),
        [released, bounded].toSorted()
      )
      assert.strictEqual((yield* queue.get(released)).status, "completed")
      const [end] = yield* Stream.runCollect(queue.events(Echo, released))
      assert.strictEqual(end?._tag, "JobEnded")

      // Once the hold no longer names it, the next pass removes it.
      yield* sql`DELETE FROM held WHERE job_id = ${released}`
      assert.strictEqual((yield* Effect.flip(queue.get(released)))._tag, "JobNotFound")
      yield* later("1 minute")
      assert.deepStrictEqual(yield* kept, [bounded])
      // The other, named still, is kept until 10 minutes past its time, at the pass 11 minutes in, then removed.
      yield* later("7 minutes")
      assert.deepStrictEqual(yield* kept, [bounded])
      assert.strictEqual((yield* queue.get(bounded)).status, "completed")
      yield* later("1 minute")
      assert.deepStrictEqual(yield* kept, [])
    }).pipe(Effect.scoped))

  it.effect("gives another module's statement the jobs it will keep at a moment, as its readers would find them then", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const { sql } = storage
      yield* sql`CREATE TABLE held (job_id TEXT NOT NULL) STRICT`
      const hold: JobQueue.RemovalHold = {
        jobs: (client) => client`(SELECT job_id FROM held)`,
        atMost: Duration.minutes(10)
      }
      const queue = yield* openQueue<never>(storage, {
        handlers: [],
        concurrency: 0,
        keepEndedFor: "1 minute",
        removalHold: hold
      })
      // One that has not ended, as no item runs; three that end as they are submitted, with no items.
      const running = yield* queue.submit(Echo, ["one"])
      const free = yield* queue.submit(Echo, [])
      const held = yield* queue.submit(Echo, [])
      const begun = yield* queue.submit(Echo, [])
      yield* sql`INSERT INTO held VALUES (${held}), (${begun})`
      yield* sql`UPDATE jobs SET expires_at = ${JobQueue.removalBegun} WHERE id = ${begun}`
      const now = yield* Clock.currentTimeMillis
      const keptAt = (at: number, given: JobQueue.RemovalHold | undefined) =>
        sql<{ readonly id: string }>`SELECT id FROM ${JobQueue.jobsKeptAt(sql, at, given)}`.pipe(
          Effect.map((rows) => rows.map((row) => row.id).toSorted())
        )

      // Now, every job but the one whose removal began.
      assert.deepStrictEqual(yield* keptAt(now, hold), [running, free, held].toSorted())
      // Past the ended ones' time, the one the hold names too, as every reader would find then.
      assert.deepStrictEqual(yield* keptAt(now + 2 * 60_000, hold), [running, held].toSorted())
      yield* later("2 minutes")
      assert.deepStrictEqual(
        (yield* queue.list).map((summary) => summary.id).toSorted(),
        [running, held].toSorted()
      )
      // Without the hold, not that one; and past what the hold keeps a job for, only the one that has not ended.
      assert.deepStrictEqual(yield* keptAt(now + 2 * 60_000, undefined), [running])
      assert.deepStrictEqual(yield* keptAt(now + 12 * 60_000, hold), [running])
    }).pipe(Effect.scoped))

  it.effect("writes no more of a job's inputs, to the log or the database's pages, than a submit counts, at any size of input", () =>
    Effect.gen(function*() {
      // Inputs of 12 bytes, as JSON, where each row's own bytes are most of
      // it, and of about half a page, each of which takes a page of its own.
      for (const [length, count] of [[10, 2_000], [1_997, 2_000], [2_030, 1_000]] as const) {
        const directory = yield* newStateDirectory
        const storage = yield* diskStorage(directory)
        const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 0 })
        yield* queue.submit(Echo, ["first"])
        // The log emptied and not folded back, so that it holds all the submit wrote.
        yield* storage.sql.unsafe("PRAGMA wal_autocheckpoint = 0")
        yield* storage.sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)")
        const pages = storage.sql<{ readonly pages: number }>`SELECT page_count AS pages FROM pragma_page_count()`.pipe(
          Effect.map(([row]) => row?.pages ?? 0)
        )
        const before = yield* pages
        const words = Array.from({ length: count }, (_, index) => `${index}`.padEnd(length, "x"))
        yield* queue.submit(Echo, words)
        const bytes = words.reduce((sum, word) => sum + Buffer.byteLength(JSON.stringify(word)), 0)
        const allowed = Storage.writtenBytesOfRows(bytes, count)
        const logged = statSync(join(directory, `${Storage.databaseFile}-wal`)).size
        assert.isAtMost(logged, allowed, `the log, for inputs of ${length} characters`)
        assert.isAtMost(((yield* pages) - before) * 4_096, allowed, `the pages, for inputs of ${length} characters`)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect(
    "writes no more for a job of one item than a submit counts, as its tables and indexes split",
    () =>
      Effect.gen(function*() {
        const directory = yield* newStateDirectory
        // Storage's first checkpoint, which it runs in a fiber of its own as
        // it opens, ends before anything is measured. Its next comes each
        // minute of the test's clock, which does not move, or once the log
        // passes `Storage.checkpointAtBytes`, which a few of the submits below
        // take it past: the next submit's write, one transaction, empties it
        // as it begins, so what the log then holds is that submit's alone.
        const storage = yield* afterOpeningCheckpoint(diskStorage(directory))
        const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 0 })
        const logFile = join(directory, `${Storage.databaseFile}-wal`)
        // A request of 380 bytes, with its Site, submitted 1,500 times, each
        // measured by the frames it adds to the log: the log's header of 32
        // bytes, written with the first frame when the log starts empty, is no
        // submit's. Emptying the log before each submit, as this case once
        // did, took two thirds of its time on a Windows runner, each emptying a
        // flush to the disk.
        const word = "x".repeat(378)
        const allowed = Storage.writtenBytesOfRows(Buffer.byteLength(JSON.stringify(word)) + maxSiteBytes, 1)
        let most = 0
        let emptied = 0
        for (let job = 0; job < 1_500; job++) {
          const before = statSync(logFile, { throwIfNoEntry: false })?.size ?? 0
          yield* queue.submit(Sited, [word])
          const after = statSync(logFile, { throwIfNoEntry: false })?.size ?? 0
          if (after < before) emptied++
          most = Math.max(most, after - (after < before ? 32 : Math.max(before, 32)))
        }
        // The log was emptied at least once among them, and each submit measured either way.
        assert.isAtLeast(emptied, 1)
        assert.isAtMost(most, allowed)
        // Past what a fresh database's first job writes: some submits split.
        assert.isAbove(most, 17 * 4_120)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // On hosted Windows runners it took 6 s to 39 s in 28 runs, so there it may take 90 s.
    process.platform === "win32" ? 90_000 : 60_000
  )

  it.effect("cancels, claims and ends items of large inputs writing a few pages to the log, not their inputs", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* diskStorage(directory)
      const logFile = join(directory, `${Storage.databaseFile}-wal`)
      // The log emptied, then the most it held since: SQLite folds it back
      // into the database and writes it again from its start, and never
      // shrinks it.
      const emptyLog = storage.sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)")
      const logBytes = () => statSync(logFile, { throwIfNoEntry: false })?.size ?? 0
      // Inputs of 4 MiB each, which an item's row held before they had a
      // table of their own, so that each change of its size wrote them twice.
      const input = "x".repeat(4 * 1_024 * 1_024)
      const submitting = yield* openQueue<never>(storage, { handlers: [], concurrency: 0 })
      const cancelled = yield* submitting.submit(Echo, [input, input])
      const ran = yield* submitting.submit(Echo, [input, input])
      yield* emptyLog
      yield* submitting.cancel(cancelled)
      assert.isAtMost(logBytes(), 256 * 1_024)
      yield* emptyLog
      const running = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, () => Effect.succeed("done"))],
        concurrency: 1
      })
      yield* Stream.runDrain(running.events(Echo, ran))
      assert.isAtMost(logBytes(), 256 * 1_024)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("removes a job of several large results one at a time, folding the log back between, within the room one result's removal takes", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* diskStorage(directory)
      // While the test measures: the most the log held after any of the
      // queue's transactions, and the most one transaction wrote to it. Storage
      // empties the log as a transaction begins once it is past its size, so a
      // log smaller after a transaction than before holds that transaction's
      // frames alone, after the log's header of 32 bytes.
      const logFile = join(directory, `${Storage.databaseFile}-wal`)
      const logBytes = () => statSync(logFile, { throwIfNoEntry: false })?.size ?? 0
      let measuring = false
      let most = 0
      let mostOfOne = 0
      const measured = new Proxy(storage.sql, {
        get: (target, property, receiver) =>
          property === "withTransaction"
            ? <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              Effect.suspend(() => {
                const before = logBytes()
                return target.withTransaction(effect).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (!measuring) return
                      const after = logBytes()
                      most = Math.max(most, after)
                      mostOfOne = Math.max(mostOfOne, after - (after < before ? 32 : before))
                    })
                  )
                )
              })
            : Reflect.get(target, property, receiver)
      })
      // Six results of 4 MiB each, kept a minute once the job has ended.
      const result = "x".repeat(4 * 1_024 * 1_024)
      const queue = yield* openQueue(Storage.Storage.of({ sql: measured, newer: Storage.neverNewer }), {
        handlers: [JobQueue.handle(Echo, () => Effect.succeed(result))],
        concurrency: 1,
        keepEndedFor: "1 minute"
      })
      const job = yield* queue.submit(Echo, Array.from({ length: 6 }, (_, index) => `word ${index}`))
      yield* Stream.runDrain(queue.events(Echo, job))
      // The log emptied, and the database's own size limit at the pages it
      // has: the removal may not grow the database.
      yield* storage.sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)")
      const [counted] = yield* storage.sql<
        { readonly pages: number }
      >`SELECT page_count AS pages FROM pragma_page_count()`
      yield* storage.sql.unsafe(`PRAGMA max_page_count = ${counted?.pages ?? 0}`)
      measuring = true
      yield* later("2 minutes")
      // Every one of its rows gone, not only past its time.
      assert.deepStrictEqual(yield* rowsLeft(storage, job), { items: 0, inputs: 0, events: 0, jobs: 0 })
      // `secure_delete` overwrote each result's pages through the log, one
      // result a transaction: no transaction wrote more than one result's
      // removal, and the log, folded back by Storage's own checkpoint once it
      // passed `Storage.checkpointAtBytes`, held at most that and one more.
      const removal = Storage.writtenBytesOfValue(Buffer.byteLength(JSON.stringify({ _tag: "Succeeded", result })))
      assert.isAbove(mostOfOne, result.length)
      assert.isAtMost(mostOfOne, removal)
      assert.isAtMost(most, Storage.checkpointAtBytes + removal)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("waits to remove a job past its time while the file system could not hold the removal's log, and removes it at the margin", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 2 ** 20
      // Results of 3 MB, each removed in a transaction of its own; and a file
      // system a byte short of what a removal leaves of the floor and one
      // item's removal through the log, as when a reader keeps the log from
      // being folded back.
      const result = "x".repeat(3_000_000)
      const margin = echoKept(floorBytes) + removalOf(`"a"`, result)
      const { set, room } = yield* setRoom(storage, { fileSystem: margin - 1, database: 0 })
      // Room enough for its claims, whose outcomes this kind does not bound.
      yield* Ref.set(set, { fileSystem: margin + 100_000_000, database: 0 })
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, () => Effect.succeed(result))],
        concurrency: 1,
        keepEndedFor: "1 minute",
        floor: yield* floorFor(floorBytes, room)
      })
      const job = yield* queue.submit(Echo, ["a", "b", "c"])
      yield* Stream.runDrain(queue.events(Echo, job))
      yield* Ref.set(set, { fileSystem: margin - 1, database: 0 })
      yield* later("2 minutes")
      // Its events go, in a transaction of their own, which fits there; its
      // items wait.
      assert.deepStrictEqual(yield* rowsLeft(storage, job), { items: 3, inputs: 3, events: 0, jobs: 1 })
      // At the margin, every row of it goes, the room it read unchanged.
      yield* Ref.set(set, { fileSystem: margin, database: 0 })
      yield* later("1 minute")
      assert.deepStrictEqual(yield* rowsLeft(storage, job), { items: 0, inputs: 0, events: 0, jobs: 0 })
    }).pipe(Effect.scoped))

  it.effect("waits to remove a job past its time while the file system could not hold what a checkpoint still owes the database", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 2 ** 20
      const result = "x".repeat(3_000_000)
      // Room for the removal at its margin, and a megabyte held in the log
      // that a checkpoint may still copy into the database, which has no
      // free pages for it.
      const margin = echoKept(floorBytes) + removalOf(`"a"`, result)
      const { set, room } = yield* setRoom(storage, { fileSystem: margin + 100_000_000, database: 0 })
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, () => Effect.succeed(result))],
        concurrency: 1,
        keepEndedFor: "1 minute",
        floor: yield* floorFor(floorBytes, room)
      })
      const job = yield* queue.submit(Echo, ["a"])
      yield* Stream.runDrain(queue.events(Echo, job))
      yield* Ref.set(set, { fileSystem: margin + 1_000_000 - 1, database: 0, checkpointBytes: 1_000_000 })
      yield* later("2 minutes")
      assert.strictEqual((yield* rowsLeft(storage, job)).items, 1)
      // Once the log is folded back, it goes on.
      yield* Ref.set(set, { fileSystem: margin + 1_000_000 - 1, database: 0, checkpointBytes: 0 })
      yield* later("1 minute")
      assert.deepStrictEqual(yield* rowsLeft(storage, job), { items: 0, inputs: 0, events: 0, jobs: 0 })
    }).pipe(Effect.scoped))

  it.effect("waits to remove a job past its time while the room an item running keeps would be spent", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 2 ** 20
      const result = "x".repeat(3_000_000)
      // Room for the removal at the margin, and not with the room a running
      // item of `Bounded` keeps for its outcome.
      const margin = Storage.keptBesideRemoval(
        floorBytes,
        Storage.writtenBytesOfRemoval(2_000 + maxSiteBytes + Storage.writtenBytesOfRemovedKey(0) + eventsApartBytes)
      ) + removalOf(`"a"`, result)
      const { set, room } = yield* setRoom(storage, { fileSystem: margin + 100_000_000, database: 0 })
      const { handler, started, finish } = yield* gatedBounded
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, () => Effect.succeed(result)), handler],
        concurrency: 2,
        keepEndedFor: "1 minute",
        floor: yield* floorFor(floorBytes, room)
      })
      const ended = yield* queue.submit(Echo, ["a"])
      yield* Stream.runDrain(queue.events(Echo, ended))
      const running = yield* queue.submit(Bounded, ["b"])
      while ((yield* started).length < 1) yield* later("10 millis")
      yield* Ref.set(set, { fileSystem: margin + Storage.writtenBytesOfValue(2_000) - 1, database: 0 })
      yield* later("2 minutes")
      assert.strictEqual((yield* rowsLeft(storage, ended)).items, 1)
      // Once the item running has ended, its room is free.
      yield* finish
      yield* Stream.runDrain(queue.events(Bounded, running))
      yield* later("1 minute")
      assert.strictEqual((yield* rowsLeft(storage, ended)).items, 0)
    }).pipe(Effect.scoped))

  it.effect("removes a job past its time whose items are small while an older one of a large item waits for room", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 2 ** 20
      const large = "x".repeat(3_000_000)
      // Room for the small job's removal, and not the large one's.
      const { set, room } = yield* setRoom(storage, { fileSystem: floorBytes + 100_000_000, database: 0 })
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, (word) => Effect.succeed(word === "large" ? large : word))],
        concurrency: 1,
        keepEndedFor: "1 minute",
        floor: yield* floorFor(floorBytes, room)
      })
      const older = yield* queue.submit(Echo, ["large"])
      yield* Stream.runDrain(queue.events(Echo, older))
      const younger = yield* queue.submit(Echo, ["small"])
      yield* Stream.runDrain(queue.events(Echo, younger))
      yield* Ref.set(set, { fileSystem: echoKept(floorBytes) + removalOf(`"small"`, "small") + 1_000, database: 0 })
      yield* later("2 minutes")
      assert.strictEqual((yield* rowsLeft(storage, older)).items, 1)
      assert.deepStrictEqual(yield* rowsLeft(storage, younger), { items: 0, inputs: 0, events: 0, jobs: 0 })
    }).pipe(Effect.scoped))

  it.effect("counts an item's Site, kept beside its input, in what removing it writes", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 2 ** 20
      const { set, room } = yield* setRoom(storage, { fileSystem: floorBytes + 100_000_000, database: 0 })
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 1,
        keepEndedFor: "1 minute",
        floor: yield* floorFor(floorBytes, room)
      })
      const job = yield* queue.submit(Echo, ["a"])
      yield* Stream.runDrain(queue.events(Echo, job))
      // A Site of a million characters, as a long host gives one.
      yield* storage.sql`UPDATE job_items SET site = substr(hex(zeroblob(500000)), 1, 1000000) WHERE job_id = ${job}`
      // Room for the item's input and outcome, and not with its Site.
      yield* Ref.set(set, { fileSystem: echoKept(floorBytes) + removalOf(`"a"`, "a") + 500_000, database: 0 })
      yield* later("2 minutes")
      assert.strictEqual((yield* rowsLeft(storage, job)).items, 1)
    }).pipe(Effect.scoped))

  it.effect("waits to remove a job's events alone while the file system could not hold the pages that changes", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 2 ** 20
      const { set, room } = yield* setRoom(storage, { fileSystem: floorBytes + 100_000_000, database: 0 })
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 1,
        keepEndedFor: "1 minute",
        floor: yield* floorFor(floorBytes, room)
      })
      // 26 events, of which the first removal takes 20 and no item.
      const job = yield* queue.submit(Echo, Array.from({ length: 25 }, (_, index) => `word ${index}`))
      yield* Stream.runDrain(queue.events(Echo, job))
      const kept = yield* rowsLeft(storage, job)
      assert.isAtLeast(kept.events, 20)
      // A byte short of the pages a removal changes, with no value of it.
      yield* Ref.set(set, { fileSystem: echoKept(floorBytes) + Storage.writtenBytesOfRemoval(0) - 1, database: 0 })
      yield* later("2 minutes")
      assert.deepStrictEqual(yield* rowsLeft(storage, job), kept)
      yield* Ref.set(set, { fileSystem: floorBytes + 100_000_000, database: 0 })
      yield* later("1 minute")
      assert.deepStrictEqual(yield* rowsLeft(storage, job), { items: 0, inputs: 0, events: 0, jobs: 0 })
    }).pipe(Effect.scoped))

  it.effect("removes a job past its time at the room claims leave, with a floor smaller than the most a removal may write", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // A floor of 10 MiB, all of which the file system keeps alone, for
      // items whose outcomes may take 20 MB: one item's removal may take
      // more than the whole floor.
      const floorBytes = 10 * 2 ** 20
      const Small = smallKind(20_000_000)
      const { set, room } = yield* setRoom(storage, { fileSystem: floorBytes + 100_000_000, database: 0 })
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Small, () => Effect.succeed("x".repeat(3_000_000)))],
        concurrency: 1,
        keepEndedFor: "1 minute",
        floor: yield* floorFor(floorBytes, room)
      })
      const job = yield* queue.submit(Small, ["a"])
      yield* Stream.runDrain(queue.events(Small, job))
      // The file system at the floor, the most claims and submits leave: a
      // removal of a 3 MB result goes on there.
      assert.strictEqual(
        Storage.keptOnFileSystem(floorBytes, Storage.writtenBytesOfRemoval(20_000_000 + maxSiteBytes)),
        floorBytes
      )
      yield* Ref.set(set, { fileSystem: floorBytes, database: 0 })
      yield* later("2 minutes")
      assert.deepStrictEqual(yield* rowsLeft(storage, job), { items: 0, inputs: 0, events: 0, jobs: 0 })
    }).pipe(Effect.scoped))

  it.effect("removes a job past its time while it cannot read the room, as without a floor", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 2 ** 20
      const { set, room } = yield* setRoom(storage, { fileSystem: floorBytes + 100_000_000, database: 0 })
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 1,
        keepEndedFor: "1 minute",
        floor: yield* floorFor(floorBytes, room)
      })
      const job = yield* queue.submit(Echo, ["a"])
      yield* Stream.runDrain(queue.events(Echo, job))
      yield* Ref.set(set, "unreadable")
      yield* later("2 minutes")
      assert.deepStrictEqual(yield* rowsLeft(storage, job), { items: 0, inputs: 0, events: 0, jobs: 0 })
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

  it.effect("finds no job once its time has passed, though it has not been removed yet", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 1, keepEndedFor: "30 seconds" })
      const job = yield* queue.submit(Echo, ["one", "two"])
      yield* queue.cancel(job)
      yield* later("31 seconds")
      // The queue next looks for what it no longer keeps at a minute, so the
      // job's rows are still there, but no reader finds it.
      const [rows] = yield* storage.sql<{ readonly items: number }>`SELECT COUNT(*) AS items FROM job_items`
      assert.strictEqual(rows?.items, 2)
      assert.strictEqual((yield* Effect.flip(queue.get(job)))._tag, "JobNotFound")
      assert.strictEqual((yield* Effect.flip(everyItem(queue, Echo, job)))._tag, "JobNotFound")
      assert.deepStrictEqual(yield* queue.list, [])
    }).pipe(Effect.scoped))

  it.effect("gives a reader all of a job or none of it while another Engine, whose clock is ahead, removes it", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const reading = yield* openQueue<never>(yield* diskStorage(directory), {
        handlers: [],
        concurrency: 0,
        keepEndedFor: "1 minute"
      })
      // Another Engine on the same database, whose clock is 30 seconds
      // ahead. Both look for what they no longer keep as they open, at 0
      // seconds by this Engine's clock, and then every minute.
      const clock = yield* Clock.Clock
      const skew = 30_000
      const ahead: Clock.Clock = {
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + skew,
        currentTimeMillis: Effect.sync(() => clock.currentTimeMillisUnsafe() + skew),
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe() + BigInt(skew) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => clock.currentTimeNanosUnsafe() + BigInt(skew) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) => clock.sleep(duration)
      }
      yield* openQueue<never>(yield* diskStorage(directory), { handlers: [], concurrency: 0 }).pipe(
        Effect.provideService(Clock.Clock, ahead)
      )
      const job = yield* reading.submit(Echo, Array.from({ length: 250 }, (_, index) => `word ${index}`))
      // Ended at 10 seconds, so kept until 70. The other Engine's look at
      // 60 seconds, 90 by its clock, removes it a few rows at a time, while
      // this Engine still keeps it.
      yield* later("10 seconds")
      yield* reading.cancel(job)
      yield* later("49 seconds")
      // From just before that look, reads the job as often as the removal
      // lets other fibers run, until it is gone.
      const sizes: Array<number> = []
      const watching = yield* Effect.forkChild(Effect.gen(function*() {
        while (true) {
          const read = yield* Effect.exit(everyItem(reading, Echo, job))
          if (Exit.isFailure(read)) return
          sizes.push(read.value.length)
          yield* Effect.yieldNow
        }
      }))
      yield* later("2 seconds")
      yield* Fiber.join(watching)
      assert.isAbove(sizes.length, 0)
      assert.deepStrictEqual([...new Set(sizes)], [250])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("gives a reader all of a job or none of it when a removal commits between the reader's statements", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const storage = yield* diskStorage(directory)
      // Another Engine's connection, which starts removing the job as the
      // reader reads, as another Engine whose clock is ahead would: in one
      // transaction, the job's time set to where a removal sets it and 20 of
      // its items.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      let job: JobQueue.JobId | undefined
      let removing = false
      const startRemoving = () => {
        if (removing || job === undefined) return
        removing = true
        other.exec("BEGIN IMMEDIATE")
        other.prepare("UPDATE jobs SET expires_at = ? WHERE id = ?").run(JobQueue.removalBegun, job)
        other.prepare("DELETE FROM job_items WHERE rowid IN (SELECT rowid FROM job_items WHERE job_id = ? LIMIT 20)")
          .run(job)
        other.exec("COMMIT")
      }
      // The reader's statements, but that the removal commits as it builds
      // its read of the job's items: after it found the job, before it reads them.
      const sql = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const [strings] = args
          // A statement, not a fragment built for one, such as a column list.
          if (
            Array.isArray(strings) && strings[0]?.trimStart().startsWith("SELECT") &&
            strings.join("").includes("FROM job_items")
          ) {
            startRemoving()
          }
          return Reflect.apply(target, self, args)
        }
      })
      const reading = yield* openQueue<never>({ ...storage, sql }, { handlers: [], concurrency: 0 })
      job = yield* reading.submit(Echo, Array.from({ length: 250 }, (_, index) => `word ${index}`))
      yield* reading.cancel(job)
      const read = yield* Effect.exit(everyItem(reading, Echo, job))
      assert.isTrue(removing)
      if (Exit.isSuccess(read)) {
        assert.strictEqual(read.value.length, 250)
      } else {
        assert.deepStrictEqual(
          Exit.findErrorOption(read).pipe(Option.map((error) => error._tag)),
          Option.some("JobNotFound")
        )
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("gives a reader a part of a job, with where it goes on, or nothing, when a removal commits as it reads", () =>
    Effect.gen(function*() {
      // The removal commits before the reader's first statement, which finds
      // the job; before its second, which reads the part; or before any
      // statement after that, of which there is none: the part gives, in its
      // own statement under the job's check, the position to read the next
      // part after. Each case checks the statement it removed before, so that
      // one of the queue's own, as its removal loop's, cannot take its place.
      // A part bounded in bytes too, whose second statement reads the items' sizes beside their content.
      const cases = [
        { before: 1, statement: "FROM jobs j WHERE id" },
        { before: 2, statement: "FROM job_items i" },
        { before: 3, statement: undefined }
      ]
      for (
        const { before, statement, range } of [{ limit: 10 }, { limit: 10, maxBytes: 1_000_000 }].flatMap((read) =>
          cases.map((removal) => ({ ...removal, range: read }))
        )
      ) {
        const label = `removed before statement ${before} of ${JSON.stringify(range)}`
        // Another Engine's connection, which starts removing the job: its time
        // set to where a removal sets it, and the items after the part, so that a read
        // without the job's check would find the part and no item after it.
        const { exit, removedBefore } = yield* removalAsItReads(
          before,
          (queue) => queue.submit(Echo, Array.from({ length: 15 }, (_, index) => `word ${index}`)),
          (other, job) => {
            other.exec("BEGIN IMMEDIATE")
            other.prepare("UPDATE jobs SET expires_at = ? WHERE id = ?").run(JobQueue.removalBegun, job)
            other.prepare("DELETE FROM job_items WHERE job_id = ? AND position >= 10").run(job)
            other.exec("COMMIT")
          },
          (queue, job) => queue.items(Echo, job, range)
        )
        if (statement === undefined) assert.isUndefined(removedBefore, label)
        else assert.include(removedBefore ?? "", statement, label)
        if (Exit.isSuccess(exit)) {
          assert.deepStrictEqual(
            { positions: exit.value.items.map(({ position }) => position), next: exit.value.next },
            { positions: positionsFrom(0, 10), next: 9 },
            label
          )
        } else {
          assertJobNotFound(exit, label)
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("fails a follower at or past a job's end with JobNotFound once a removal has begun, and never ends it empty", () =>
    Effect.gen(function*() {
      // The follower's statements: the job found as the stream starts, the
      // job read again, its events after the follower's, none, and then its
      // end. Each checks that the job's removal has not begun, so a removal
      // committed before any of them fails the stream; and with no removal, as
      // in the last case, whose fifth statement the follow never makes, the
      // follower gets the end.
      for (
        const { before, ends, statement } of [
          { before: 1, statement: "FROM jobs j WHERE id", ends: "JobNotFound" },
          { before: 2, statement: "FROM jobs j WHERE id", ends: "JobNotFound" },
          { before: 3, statement: "e.sequence >", ends: "JobNotFound" },
          { before: 4, statement: "ORDER BY e.sequence DESC LIMIT 1", ends: "JobNotFound" },
          { before: 5, statement: undefined, ends: "the end" }
        ] as const
      ) {
        const label = `removed before statement ${before}`
        const { exit, removedBefore } = yield* removalAsItReads(
          before,
          (queue) => queue.submit(Echo, ["a word"]),
          (other, job) =>
            void other.prepare("UPDATE jobs SET expires_at = ? WHERE id = ?").run(JobQueue.removalBegun, job),
          (queue, job) => eventsOf(queue, job, 1)
        )
        if (statement === undefined) assert.isUndefined(removedBefore, label)
        else assert.include(removedBefore ?? "", statement, label)
        if (ends === "the end") {
          assert.isTrue(Exit.isSuccess(exit), label)
          if (Exit.isSuccess(exit)) {
            assert.deepStrictEqual(exit.value.map((event) => [event._tag, event.sequence]), [["JobEnded", 1]], label)
          }
        } else {
          assertJobNotFound(exit, label)
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("fails a follower as not found, with no event of its read, when a removal commits before an item's value is read", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const storage = yield* diskStorage(directory)
      // Another Engine's connection, which begins removing the job between the reads of two items' values at the
      // path, of one read of events: its time set to where a removal sets it, and its inputs deleted.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      let job: JobQueue.JobId | undefined
      let removedBefore: string | undefined
      let valueReads = 0
      const sql = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const [strings] = args
          // Before the second item's value, so that the first item's value is read and its event still not given.
          if (
            job !== undefined && removedBefore === undefined && Array.isArray(strings) &&
            strings.join("?").includes("q.input ->") && ++valueReads === 2
          ) {
            removedBefore = strings.join("?")
            other.exec("BEGIN IMMEDIATE")
            other.prepare("UPDATE jobs SET expires_at = ? WHERE id = ?").run(JobQueue.removalBegun, job)
            other.prepare("DELETE FROM job_item_inputs WHERE job_id = ?").run(job)
            other.exec("COMMIT")
          }
          return Reflect.apply(target, self, args)
        }
      })
      const queue = yield* openQueue<never>({ ...storage, sql }, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 1
      })
      const submitted = yield* queue.submit(Echo, ["one", "two", "three"])
      yield* eventsOf(queue, submitted)
      job = submitted
      const given: Array<number> = []
      const followed = yield* Effect.exit(
        Stream.runForEach(queue.events(Echo, submitted, { inputPath: "$" }), (event) =>
          Effect.sync(() => {
            given.push(event.sequence)
          }))
      )
      assert.include(removedBefore ?? "", "q.input ->")
      assert.deepStrictEqual(
        Exit.findErrorOption(followed).pipe(Option.map((error) => error._tag)),
        Option.some("JobNotFound")
      )
      // Every event of the read is given or none: the first item's value was read, and its event held back with the
      // rest of its read, whose second item's value was not there.
      assert.strictEqual(valueReads, 2)
      assert.deepStrictEqual(given, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("removes a large job a few rows at a time, each in a transaction of its own", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const queue = yield* openQueue<never>(yield* diskStorage(directory), {
        handlers: [],
        concurrency: 1,
        keepEndedFor: "30 seconds"
      })
      const job = yield* queue.submit(Echo, Array.from({ length: 250 }, (_, index) => `word ${index}`))
      yield* queue.cancel(job)
      // Another connection reads what each committed transaction left, as
      // often as the removal lets other fibers run.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      const Count = Schema.Struct({ n: Schema.Number })
      const rowsLeftNow = () =>
        Schema.decodeUnknownSync(Count)(
          other.prepare(`SELECT
            (SELECT COUNT(*) FROM job_items) + (SELECT COUNT(*) FROM job_events) + (SELECT COUNT(*) FROM jobs) AS n`)
            .get()
        ).n
      const seen: Array<number> = [rowsLeftNow()]
      const watching = yield* Effect.forkChild(Effect.gen(function*() {
        while (seen.at(-1) !== 0) {
          const left = rowsLeftNow()
          if (left !== seen.at(-1)) seen.push(left)
          yield* Effect.yieldNow
        }
      }))
      yield* later("1 minute")
      yield* Fiber.join(watching)
      // 250 items, the cancel's event and the job.
      assert.strictEqual(seen[0], 252)
      assert.strictEqual(seen.at(-1), 0)
      for (const [index, left] of seen.entries()) {
        if (index > 0) assert.isAtMost((seen[index - 1] ?? 0) - left, 20, JSON.stringify(seen))
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("removes a job's large items no more than about 2 MB at a time, and one alone if it is larger", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const queue = yield* openQueue<never>(yield* diskStorage(directory), {
        handlers: [],
        concurrency: 1,
        keepEndedFor: "30 seconds"
      })
      // Ten items of 600 KB, and one of 3 MB, larger than a transaction takes.
      const words = [
        ...Array.from({ length: 10 }, (_, index) => `${index}`.padEnd(600_000, "x")),
        "y".repeat(3_000_000)
      ]
      const job = yield* queue.submit(Echo, words)
      yield* queue.cancel(job)
      // Another connection reads what each committed transaction left.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      const Bytes = Schema.Struct({ bytes: Schema.Number })
      const bytesLeft = () =>
        Schema.decodeUnknownSync(Bytes)(
          other.prepare("SELECT COALESCE(SUM(octet_length(input)), 0) AS bytes FROM job_item_inputs").get()
        ).bytes
      const seen: Array<number> = [bytesLeft()]
      const watching = yield* Effect.forkChild(Effect.gen(function*() {
        while (seen.at(-1) !== 0) {
          const left = bytesLeft()
          if (left !== seen.at(-1)) seen.push(left)
          yield* Effect.yieldNow
        }
      }))
      yield* later("1 minute")
      yield* Fiber.join(watching)
      const steps = seen.slice(1).map((left, index) => (seen[index] ?? 0) - left)
      // Three items of 600 KB at a time, as JSON with their quotes, and the large one alone.
      assert.deepStrictEqual(steps, [1_800_006, 1_800_006, 1_800_006, 600_002, 3_000_002], JSON.stringify(steps))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("removes at its next look a job another Engine's lock kept a look from removing past its wait", () =>
    Effect.gen(function*() {
      const warnings = warningsOf("The job queue could not remove the jobs it no longer keeps")
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const storage = yield* diskStorage(directory)
      const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 0, keepEndedFor: "1 hour" }).pipe(
        Effect.provide(warnings.layer)
      )
      yield* queue.cancel(yield* queue.submit(Echo, ["one"]))
      yield* later("59 minutes")
      // Another Engine holds the write lock as the job's time comes, for
      // longer than a statement waits.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      yield* later("1 minute")
      yield* later(Storage.lockWait)
      assert.strictEqual(yield* warnings.count, 1)
      other.exec("ROLLBACK")
      const jobs = storage.sql<{ readonly jobs: number }>`SELECT COUNT(*) AS jobs FROM jobs`
      assert.strictEqual((yield* jobs)[0]?.jobs, 1)
      yield* later("1 minute")
      assert.strictEqual((yield* jobs)[0]?.jobs, 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("leaves to its lease an item whose outcome another Engine's lock keeps from being written past its wait, and runs it again", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const storage = yield* diskStorage(directory)
      const { handler, awaitStarted, release } = yield* heldHandler
      const queue = yield* openQueue(storage, { handlers: [handler], concurrency: 1 })
      const job = yield* queue.submit(Echo, ["one"])
      yield* awaitStarted("one")
      // Another Engine takes the write lock while the item runs, and holds it
      // for longer than a statement waits, past the item's end.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      yield* release("one")
      yield* later(Storage.lockWait)
      other.exec("ROLLBACK")
      // No outcome in its place, as for an outcome refused for good: the item
      // keeps its lease, and its start counts.
      const [held] = yield* everyItem(queue, Echo, job)
      assert.deepStrictEqual([held?.status, held?.attempts], ["running", 1])
      // Once its lease runs out, it starts again, and ends.
      yield* later("1 minute")
      const [ended] = yield* everyItem(queue, Echo, job)
      assert.deepStrictEqual([ended?.status, ended?.attempts], ["succeeded", 2])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("never waits for another Engine's write lock in a look that finds nothing to remove", () =>
    Effect.gen(function*() {
      const warnings = warningsOf("The job queue could not remove the jobs it no longer keeps")
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const storage = yield* diskStorage(directory)
      const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 0, keepEndedFor: "1 hour" }).pipe(
        Effect.provide(warnings.layer)
      )
      const job = yield* queue.submit(Echo, ["one"])
      yield* queue.cancel(job)
      // Storage empties its write-ahead log within a minute, so that its
      // checkpoints after that, with nothing written, never wait either.
      yield* later("1 minute")
      // Another connection, which runs no checkpoint of its own and writes
      // nothing as it opens, holds the write lock, as another Engine's job
      // queue or Playbooks do in each of their transactions.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      // Each of the 58 looks until the job's time finds nothing to remove,
      // so takes no write lock: had one waited, it would have given up after
      // Storage's wait for a lock, which the 58 minutes pass, and warned.
      yield* later("58 minutes")
      assert.strictEqual(yield* warnings.count, 0)
      other.exec("ROLLBACK")
      yield* later("2 minutes")
      const [rows] = yield* storage.sql<{ readonly jobs: number }>`SELECT COUNT(*) AS jobs FROM jobs`
      assert.strictEqual(rows?.jobs, 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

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

// Items are visits to a Site, named `<site>/<page>`, as a Batch's pages
// are fetched: each has 20 seconds from when its handler starts, prepares
// for 11 seconds if its page is `late`, then takes a turn among its Site's
// requests and stays in flight for 10 seconds, after which the site answers
// a page named `limited` with a 429 that asks for 2 minutes, one named
// `failing` with a 500, and any other with a 200. A visit that its Site's
// hold keeps from its turn goes back to the queue if the hold ends within
// the queue's wait, and fails otherwise.
const VisitItem = Schema.Struct({ site: Site, page: Schema.String })
const Visit = JobQueue.makeKind("visit", { item: VisitItem, result: Schema.String, error: Schema.String }, {
  siteOf: (visit) => visit.site
})
const visitTo = (name: string) => {
  const [site = "", page = ""] = name.split("/")
  return { site: Site.make(site), page }
}

/**
 * A job queue on a new database in memory that visits Sites under `limits`,
 * honoring a 429's `Retry-After`, `concurrency` at once, and keeps back the visits of Sites that `limits`
 * hold until no later than `maxWaitMs` from now; when each visit started,
 * by name; and how many times the queue read the holds.
 */
const visitQueue = (options: {
  readonly limits?: Politeness.SiteLimitsSettings
  readonly concurrency: number
  readonly maxWaitMs?: number
  readonly storage?: Storage.Storage["Service"]
}) =>
  Effect.gen(function*() {
    const maxWaitMs = options.maxWaitMs ?? 600_000
    const politeness = yield* Politeness.make({ honorRetryAfter: true, ...options.limits })
    const starts = new Map<string, number>()
    let holdReads = 0
    const handler = JobQueue.handle(Visit, ({ site, page }) =>
      Effect.scoped(Effect.gen(function*() {
        const deadline = Monotonic.after(yield* Monotonic.now, 20_000)
        if (page === "late") yield* Effect.sleep("11 seconds")
        const turn = yield* politeness.turn(site, deadline)
        yield* turn.start
        starts.set(`${site}/${page}`, yield* Clock.currentTimeMillis)
        yield* Effect.sleep("10 seconds")
        const status = page === "limited" ? 429 : page === "failing" ? 500 : 200
        yield* turn.answered({ _tag: "Responded", status, retryAfter: status === 429 ? "120" : undefined })
        return page
      })).pipe(Effect.catchTag("NoTurnInTime", (error) =>
        Effect.gen(function*() {
          const now = yield* Clock.currentTimeMillis
          const heldUntil = error.heldUntil ?? Infinity
          return yield* heldUntil - now <= maxWaitMs ? new JobQueue.HandBack() : Effect.fail(error.reason)
        }))))
    const storage = options.storage ?? (yield* openedMemoryStorage)
    const queue = yield* openQueue(storage, {
      handlers: [handler],
      concurrency: options.concurrency,
      sites: {
        maxInFlight: politeness.limits.maxInFlight ?? Number.POSITIVE_INFINITY,
        intervalMs: politeness.limits.intervalMs,
        holds: politeness.holds(maxWaitMs).pipe(Effect.tap(() =>
          Effect.sync(() => {
            holdReads++
          })
        ))
      }
    })
    const submit = (names: ReadonlyArray<string>) => queue.submit(Visit, names.map(visitTo))
    return { queue, storage, submit, starts, holdReads: () => holdReads }
  })

/** The status of each item of `job`, in order. */
const statusesOf = (queue: JobQueue.JobQueue["Service"], job: JobQueue.JobId) =>
  Effect.map(everyItem(queue, Visit, job), (items) => items.map((item) => item.status))

describe("JobQueue with its Sites' politeness limits", () => {
  it.effect("starts every item of a Site at once by default, with no limit in flight and no interval", () =>
    Effect.gen(function*() {
      const { submit, starts } = yield* visitQueue({ concurrency: 4 })
      yield* submit(["shop/1", "shop/2", "shop/3", "shop/4"])
      yield* later("1 minute")
      assert.deepStrictEqual(Object.fromEntries(starts), { "shop/1": 0, "shop/2": 0, "shop/3": 0, "shop/4": 0 })
    }).pipe(Effect.scoped))

  it.effect("starts other Sites' items while a Site's wait for their places", () =>
    Effect.gen(function*() {
      // Two of a Site's requests in flight, a second apart, as the defaults were before every limit was off.
      const { submit, starts } = yield* visitQueue({ limits: { maxInFlight: 2, intervalMs: 1_000 }, concurrency: 4 })
      yield* submit(["shop/1", "shop/2", "shop/3", "shop/4", "news/1", "blog/1"])
      yield* later("1 minute")
      assert.deepStrictEqual(Object.fromEntries(starts), {
        "shop/1": 0,
        "news/1": 0,
        "blog/1": 0,
        "shop/2": 1_000,
        // Each as one of the first two ends.
        "shop/3": 10_000,
        "shop/4": 11_000
      })
    }).pipe(Effect.scoped))

  it.effect("starts other Sites' items while a Site's wait for its interval", () =>
    Effect.gen(function*() {
      const { submit, starts } = yield* visitQueue({ limits: { maxInFlight: 4, intervalMs: 30_000 }, concurrency: 4 })
      yield* submit([...Array.from({ length: 8 }, (_, index) => `shop/${index}`), "news/1"])
      yield* later("1 minute")
      assert.deepStrictEqual(Object.fromEntries(starts), {
        "shop/0": 0,
        "news/1": 0,
        "shop/1": 30_000,
        "shop/2": 60_000
      })
    }).pipe(Effect.scoped))

  it.live("claims a Site's next item at its interval though the wall clock stepped back meanwhile", () =>
    Effect.gen(function*() {
      // The live clock, but for its wall time, which steps an hour back as
      // the claim after the first visit reads the Sites' holds: after that
      // claim has read both clocks, and before its idle loop reads them. The
      // test clock's sleeps would move with its wall time, which a timer's do
      // not.
      const wall = steppedBy(yield* Clock.Clock, -hour)
      // The queue's own interval alone, with no limits in the handler, which
      // notes the first visit and is told of the second.
      let started = false
      const second = yield* Deferred.make<void>()
      const handler = JobQueue.handle(Visit, ({ page }) =>
        Effect.sync(() => {
          started = true
        }).pipe(Effect.andThen(page === "2" ? Deferred.succeed(second, undefined) : Effect.void), Effect.as(page)))
      const holds = Effect.sync(() => {
        if (started) wall.step()
        return new Map<Site, Monotonic.Moment>()
      })
      const queue = yield* openQueue(yield* memoryStorage, {
        handlers: [handler],
        concurrency: 1,
        sites: { maxInFlight: 1, intervalMs: 500, holds }
      }).pipe(Effect.provideService(Clock.Clock, wall.clock))
      yield* queue.submit(Visit, ["shop/1", "shop/2"].map(visitTo))
      // Half a second after the first, not an hour and half a second.
      yield* Deferred.await(second).pipe(Effect.timeout("4 seconds"))
    }).pipe(Effect.scoped))

  it.live("starts a held Site's item as its hold ends though the wall clock stepped back as the queue read the holds", () =>
    Effect.gen(function*() {
      // A 429 holds the Site for a second, the backoff, in the politeness limits, timed from before it is answered.
      const politeness = yield* Politeness.make({ maxInFlight: 1, intervalMs: 0, backoffMs: 1_000 })
      const held = yield* Stopwatch.start
      yield* Effect.scoped(Effect.gen(function*() {
        // A deadline far past the test, on either clock.
        const turn = yield* politeness.turn(Site.make("shop"), Monotonic.at(Number.MAX_SAFE_INTEGER))
        yield* turn.start
        yield* turn.answered({ _tag: "Responded", status: 429, retryAfter: "1" })
      }))
      // The live clock, but for its wall time, which steps an hour back as the
      // queue first reads the holds, after the claim has read both clocks.
      const wall = steppedBy(yield* Clock.Clock, -hour)
      const started = yield* Deferred.make<void>()
      const queue = yield* openQueue(yield* memoryStorage, {
        handlers: [JobQueue.handle(Visit, (visit) => Effect.as(Deferred.succeed(started, undefined), visit.page))],
        concurrency: 1,
        sites: {
          maxInFlight: 1,
          intervalMs: 0,
          holds: Effect.tap(politeness.holds(60_000), () => Effect.sync(wall.step))
        }
      }).pipe(Effect.provideService(Clock.Clock, wall.clock))
      yield* queue.submit(Visit, [visitTo("shop/1")])
      // As the hold ends, a second on, not an hour and a second on, and not before it: a queue that ignored the
      // hold would start the item within milliseconds. Not exactly a second, since the hold's start is read
      // rounded down to the millisecond.
      yield* Deferred.await(started).pipe(Effect.timeout("4 seconds"))
      assert.isAtLeast(yield* held, 900)
    }).pipe(Effect.scoped))

  it.live("starts an item whose lease ran out though the wall clock stepped past it after the claim looked", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const waiting = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Visit, (visit) => Effect.succeed(visit.page))],
        concurrency: 0
      })
      const job = yield* waiting.submit(Visit, [visitTo("shop/1")])
      // As an Engine that stopped while it ran the visit leaves it, its lease an hour from now.
      yield* storage.sql`UPDATE job_items
        SET status = 'running', lease = 'gone', lease_expires_at = ${Date.now() + hour}, attempts = 1, started = 1`
      // The live clock, but for its wall time, which steps an hour and a
      // second forward as the first claim reads the Sites' holds: that
      // claim, which read the wall clock before, leaves the visit to its
      // lease, which has run out once the idle loop reads the clock.
      const wall = steppedBy(yield* Clock.Clock, hour + 1_000)
      const holds = Effect.sync(() => {
        wall.step()
        return new Map<Site, Monotonic.Moment>()
      })
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Visit, (visit) => Effect.succeed(visit.page))],
        concurrency: 1,
        sites: { maxInFlight: 1, intervalMs: 0, holds }
      }).pipe(Effect.provideService(Clock.Clock, wall.clock))
      // At once, not once the hour has passed on the timer.
      yield* Stream.runDrain(queue.events(Visit, job)).pipe(Effect.timeout("4 seconds"))
      assert.deepStrictEqual(yield* statusesOf(queue, job), ["succeeded"])
    }).pipe(Effect.scoped))

  it.effect("keeps a held Site's items in the queue until its hold ends, starting others' meanwhile", () =>
    Effect.gen(function*() {
      // One item at a time, so that an item waiting for its Site in that
      // place would hold back every other.
      const { queue, submit, starts } = yield* visitQueue({ limits: { maxInFlight: 1 }, concurrency: 1 })
      const job = yield* submit(["shop/limited", "shop/after", "news/1", "news/2"])
      yield* later("15 seconds")
      // The 429 holds the Site shop until 2 minutes after it came, at 10 seconds.
      assert.deepStrictEqual(yield* statusesOf(queue, job), ["succeeded", "queued", "running", "queued"])
      yield* later("2 minutes")
      assert.deepStrictEqual(Object.fromEntries(starts), {
        "shop/limited": 0,
        "news/1": 10_000,
        "news/2": 20_000,
        "shop/after": 130_000
      })
    }).pipe(Effect.scoped))

  for (
    const [page, hold, startsAt] of [
      ["limited", "a 429's Retry-After", 141_000],
      ["failing", "the backoff after a 500", 81_000]
    ] as const
  ) {
    it.effect(`hands back an item held past its time by ${hold} after it was claimed, and runs it once the hold ends`, () =>
      Effect.gen(function*() {
        const { queue, submit, starts } = yield* visitQueue({
          limits: { intervalMs: 0, backoffMs: 60_000 },
          concurrency: 2
        })
        // The late page is claimed with the first, and asks for its turn at
        // 11 seconds, once the first's answer holds the Site past its time.
        const job = yield* submit([`shop/${page}`, "shop/late", "news/1", "news/2"])
        yield* later("12 seconds")
        assert.deepStrictEqual(yield* statusesOf(queue, job), ["succeeded", "queued", "running", "running"])
        yield* later("5 minutes")
        // The other Site's items took the places, and the late page started
        // again once the hold ended, its start not counted twice.
        assert.deepStrictEqual(Object.fromEntries(starts), {
          [`shop/${page}`]: 0,
          "news/1": 10_000,
          "news/2": 11_000,
          "shop/late": startsAt
        })
        const items = yield* everyItem(queue, Visit, job)
        assert.deepStrictEqual(items.map((item) => [item.status, item.attempts]), [
          ["succeeded", 1],
          ["succeeded", 1],
          ["succeeded", 1],
          ["succeeded", 1]
        ])
      }).pipe(Effect.scoped))
  }

  it.effect("starts no item before the limits allow, its Site's hold and interval included", () =>
    Effect.gen(function*() {
      const { submit, starts } = yield* visitQueue({ limits: { intervalMs: 5_000 }, concurrency: 4 })
      yield* submit(["shop/limited", "shop/2", "shop/3", "shop/4"])
      yield* later("5 minutes")
      assert.deepStrictEqual(Object.fromEntries(starts), {
        "shop/limited": 0,
        // Claimed at its interval, before the 429 came.
        "shop/2": 5_000,
        // Once the hold that the 429 at 10 seconds asked for ended.
        "shop/3": 130_000,
        "shop/4": 135_000
      })
    }).pipe(Effect.scoped))

  it.effect("starts a Site's items when it is held longer than they wait, and they fail", () =>
    Effect.gen(function*() {
      const { queue, submit } = yield* visitQueue({ limits: { maxInFlight: 1 }, concurrency: 1, maxWaitMs: 60_000 })
      const job = yield* submit(["shop/limited", "shop/after"])
      yield* later("11 seconds")
      assert.deepStrictEqual(yield* statusesOf(queue, job), ["succeeded", "failed"])
    }).pipe(Effect.scoped))

  it.effect("never starts the items of a cancelled job that wait for their Site", () =>
    Effect.gen(function*() {
      const { queue, submit, starts } = yield* visitQueue({ limits: { maxInFlight: 1 }, concurrency: 1 })
      const job = yield* submit(["shop/limited", "shop/2", "shop/3"])
      yield* later("15 seconds")
      yield* queue.cancel(job)
      yield* later("5 minutes")
      assert.deepStrictEqual([...starts.keys()], ["shop/limited"])
      assert.deepStrictEqual(yield* statusesOf(queue, job), ["succeeded", "cancelled", "cancelled"])
    }).pipe(Effect.scoped))

  it.effect("frees a Site's place when its item ends however it ends, and starts its next", () =>
    Effect.gen(function*() {
      const { queue, submit, starts } = yield* visitQueue({ limits: { maxInFlight: 1 }, concurrency: 2 })
      const first = yield* submit(["shop/1"])
      const second = yield* submit(["shop/2"])
      yield* later("1 second")
      // The first is stopped by a cancel, and the second takes its place.
      yield* queue.cancel(first)
      yield* later("1 second")
      assert.deepStrictEqual(Object.fromEntries(starts), { "shop/1": 0, "shop/2": 1_000 })
      yield* later("1 minute")
      assert.strictEqual((yield* queue.get(second)).status, "completed")
    }).pipe(Effect.scoped))

  it.effect("starts an item whose Site's time came while the claim that refused it ran", () =>
    Effect.gen(function*() {
      let startedAt: number | undefined
      const OneSite = JobQueue.makeKind("echo", { item: Schema.String, result: Schema.String, error: Schema.String }, {
        siteOf: () => Site.make("shop")
      })
      // The Site shop is held until 10 seconds, and the clock reaches that
      // as the first claim reads the holds, after it read the time.
      const heldUntil = 10_000
      const queue = yield* openQueue(yield* memoryStorage, {
        handlers: [
          JobQueue.handle(OneSite, (word) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((at) => {
                startedAt = at
                return word
              })
            ))
        ],
        concurrency: 1,
        sites: {
          maxInFlight: 1,
          intervalMs: 0,
          holds: Effect.gen(function*() {
            if ((yield* Clock.currentTimeMillis) >= heldUntil) {
              return new Map()
            }
            yield* TestClock.setTime(heldUntil)
            return new Map([[Site.make("shop"), heldUntil]])
          })
        }
      })
      // Queued before the item loop's first claim, which the scheduler runs later.
      yield* queue.submit(OneSite, ["one"])
      // The loop wakes for the time the claim refused, though it has passed,
      // rather than waiting for a change that may never come.
      for (let step = 0; step < 20; step++) {
        if (startedAt !== undefined) break
        yield* later("1 millis")
      }
      assert.isDefined(startedAt)
      assert.isAtLeast(startedAt ?? 0, heldUntil)
    }).pipe(Effect.scoped))

  it.effect("gives an item queued before its kind's items named Sites its Site, and keeps it back", () =>
    Effect.gen(function*() {
      // A database at the version before the step that keeps items' Sites,
      // with a job of two visits queued then.
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 6))
      yield* storage.sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('old', 'visit', 'running', 0)`
      for (const [position, page] of ["limited", "after"].entries()) {
        const input = JSON.stringify({ site: "shop", page })
        yield* storage.sql`INSERT INTO job_items (job_id, position, input, status)
          VALUES ('old', ${position}, ${input}, 'queued')`
      }
      yield* Storage.migrate(Storage.migrations).pipe(Effect.provideService(SqlClient.SqlClient, storage.sql))
      const { queue, starts, holdReads } = yield* visitQueue({ storage, limits: { maxInFlight: 1 }, concurrency: 1 })
      yield* later("15 seconds")
      const readsBefore = holdReads()
      yield* later("1 minute")
      // Kept back for the 429's hold, not given out and handed back again and again.
      assert.isAtMost(holdReads() - readsBefore, 2)
      yield* later("1 minute")
      assert.deepStrictEqual(Object.fromEntries(starts), { "shop/limited": 0, "shop/after": 130_000 })
      yield* later("15 seconds")
      const job = JobQueue.JobId.make("old")
      assert.deepStrictEqual((yield* everyItem(queue, Visit, job)).map((item) => [item.status, item.attempts]), [
        ["succeeded", 1],
        ["succeeded", 1]
      ])
    }).pipe(Effect.scoped))

  // Live: on the test clock, a wait that ends at once still waits for the
  // clock to move, which would hide a loop that never waits.
  it.live("waits, without looking again and again, for a Site's place for an item whose lease ran out", () =>
    Effect.gen(function*() {
      // Echo items, all of the Site shop, which takes one at a time.
      const OneSite = JobQueue.makeKind("echo", { item: Schema.String, result: Schema.String, error: Schema.String }, {
        siteOf: () => Site.make("shop")
      })
      const release = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      let holdReads = 0
      const storage = yield* memoryStorage
      const queue = yield* openQueue(storage, {
        handlers: [
          JobQueue.handle(
            OneSite,
            (word) =>
              Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as(word))
          )
        ],
        concurrency: 2,
        sites: {
          maxInFlight: 1,
          intervalMs: 0,
          holds: Effect.sync(() => {
            holdReads++
            return new Map()
          })
        }
      })
      const job = yield* queue.submit(OneSite, ["one", "two"])
      yield* Deferred.await(started)
      // The second was taken by an Engine that stopped, and its lease ran
      // out; another job wakes the idle item loop, which finds it.
      yield* storage.sql`UPDATE job_items SET status = 'running', lease = 'gone', lease_expires_at = 0, attempts = 1
        WHERE job_id = ${job} AND position = 1`
      yield* queue.submit(OneSite, [])
      yield* Effect.sleep("200 millis")
      const readsBefore = holdReads
      yield* Effect.sleep("300 millis")
      assert.isAtMost(holdReads - readsBefore, 2)
      // Taken up as soon as the Site's place is free.
      yield* Deferred.succeed(release, undefined)
      yield* Stream.runDrain(queue.events(OneSite, job))
      assert.deepStrictEqual((yield* everyItem(queue, OneSite, job)).map((item) => [item.status, item.attempts]), [
        ["succeeded", 1],
        ["succeeded", 2]
      ])
    }).pipe(Effect.scoped))
})

/** Storage in `directory`, on its own connection, open until the scope closes. */
const diskStorage = (directory: string) =>
  Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))

describe("JobQueue, closing just after a newer Engine migrated the database", () => {
  // On the test clock, so that the queue's look for other Engines' changes, each second, never comes first.
  it.effect("names the item on its last start it hands back as it closes, whose hand back is the first refusal", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* diskStorage(directory)
      const errors = errorsLogged()
      const started = yield* Deferred.make<void>()
      const job = yield* Effect.scoped(Effect.gen(function*() {
        const queue = yield* openQueue(storage, {
          handlers: [
            JobQueue.handle(Echo, () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)))
          ],
          concurrency: 1,
          maxAttempts: 1
        })
        const submitted = yield* queue.submit(Echo, ["last"])
        yield* Deferred.await(started)
        yield* migrateAsNewer(directory)
        assert.isTrue(
          Option.isNone(yield* storage.newer.foundNow),
          "the queue found the newer version before it closed"
        )
        return submitted
        // Each fiber of the queue yielding after each operation, so that its close's interruptions interleave as
        // they can on a busy Engine, rather than one running to its end before the next is delivered.
      })).pipe(Effect.provideService(MaxOpsBeforeYield, 1), Effect.provide(errors.layer))
      // The close handed the item back, which Storage refused: the version is found, and the item named.
      assert.isTrue(Option.isSome(yield* storage.newer.foundNow))
      const named = (yield* errors.logged).filter((error) => error.message.startsWith("A job's item"))
      assert.deepStrictEqual(named.map((error) => error.annotations), [{ job, position: 0, found: refusal.found }])
      assert.deepStrictEqual(readAsNewer(directory, "SELECT status, attempts FROM job_items"), [
        { status: "running", attempts: 1 }
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect(
    "names a held item on its last start exactly once, whichever point from the migration's commit to the queue's own look it closes at",
    () =>
      Effect.gen(function*() {
        // The queue's fibers yield after each operation (`MaxOpsBeforeYield`), and the test clock moves the second
        // to the queue's look for other Engines' changes; the walk then closes the queue after its first `step`
        // yields, for each `step` in turn, until the look has found the newer version before the close. Two kinds of
        // place it cannot reach on their own: a call into SQLite, which `node:sqlite` runs whole on the thread; and a
        // step inside an uninterruptible region, as a claim's or a record's, or Storage's giving of the finding,
        // where the close's interruption lands at the region's end, which the walk reaches.
        let lookFound = false
        let walked = 0
        for (let step = 0; !lookFound && step < 5_000; step++) {
          lookFound = yield* Effect.scoped(Effect.gen(function*() {
            const directory = yield* newStateDirectory
            const storage = yield* diskStorage(directory)
            const errors = errorsLogged()
            const started = yield* Deferred.make<void>()
            const ran = yield* Effect.scoped(Effect.gen(function*() {
              const queue = yield* openQueue(storage, {
                handlers: [
                  JobQueue.handle(Echo, () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)))
                ],
                concurrency: 1,
                maxAttempts: 1
              })
              const job = yield* queue.submit(Echo, ["last"])
              yield* Deferred.await(started)
              yield* migrateAsNewer(directory)
              // The second passes in a fiber of its own, so that the walk's yields interleave with the look it wakes.
              yield* Effect.forkChild(TestClock.adjust("1 second"))
              for (let yielded = 0; yielded < step; yielded++) yield* Effect.yieldNow
              return { job, foundBefore: Option.isSome(yield* storage.newer.foundNow) }
            })).pipe(Effect.provideService(MaxOpsBeforeYield, 1), Effect.provide(errors.layer))
            const named = (yield* errors.logged).filter((error) => error.message.startsWith("A job's item"))
            assert.deepStrictEqual(
              named.map((error) => error.annotations),
              [{ job: ran.job, position: 0, found: refusal.found }],
              `closed after step ${step}`
            )
            return ran.foundBefore
          }))
          walked = step
        }
        assert.isTrue(lookFound, "the queue's look never found the newer version within the walk")
        assert.isAbove(walked, 0, "the look found it before the walk's first close")
      }).pipe(Effect.provide(NodeServices.layer)),
    180_000
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("JobQueue, two Engines on one state directory", (it) => {
  it.effect("lets two Engines in one process read the room in turn without either stalling the other", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      // Each with a connection of its own and the room as the Engine reads
      // it, which each reads while it holds the database's lock, so that
      // the transactions of each wait for the other's in turn.
      const engine = Effect.gen(function*() {
        const storage = yield* diskStorage(directory)
        const room = yield* Storage.roomLayer().pipe(
          Layer.provide(Layer.succeed(Storage.Storage, storage)),
          Layer.provide(Layer.succeed(Storage.StateDirectory, Storage.StateDirectory.of({ path: directory }))),
          Layer.build,
          Effect.map(Context.get(Storage.StorageRoom))
        )
        return yield* openQueue(storage, {
          handlers: [JobQueue.handle(Echo, echo)],
          concurrency: 4,
          floor: yield* floorFor(1_024, room.read)
        })
      })
      const first = yield* engine
      yield* engine
      const job = yield* first.submit(Echo, Array.from({ length: 40 }, (_, index) => `word ${index}`))
      yield* eventsOf(first, job).pipe(Effect.timeout("4 seconds"))
      assert.isTrue((yield* everyItem(first, Echo, job)).every((item) => item.status === "succeeded"))
    }).pipe(Effect.scoped))

  it.effect("stops once a newer Engine has migrated the database, and leaves the item it ran to that Engine's lease", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const started = yield* Deferred.make<void>()
      const stopped = yield* Deferred.make<void>()
      const looks = warningsOf("The job queue could not look for other Engines' changes")
      const errors = errorsLogged()
      const queue = yield* openQueue(yield* diskStorage(directory), {
        handlers: [
          JobQueue.handle(Echo, (word) =>
            word === "hold"
              ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))
              )
              : echo(word))
        ],
        concurrency: 1
      }).pipe(Effect.provide(Logger.layer([looks.logger, errors.logger])))
      const job = yield* queue.submit(Echo, ["hold", "next"])
      yield* Deferred.await(started).pipe(Effect.timeout("4 seconds"))
      yield* migrateAsNewer(directory)
      // The queue's look for other Engines' changes, each second, is the
      // first statement Storage refuses; the queue then stops the item it
      // runs, whose outcome could not be written, and claims nothing more.
      yield* Deferred.await(stopped).pipe(Effect.timeout("4 seconds"))
      const looked = yield* looks.count
      yield* Effect.sleep("2500 millis")
      assert.strictEqual(yield* looks.count, looked, "the queue still looks each second")
      assertRefusedForNewer(yield* Effect.exit(queue.submit(Echo, ["after"])), "A submit")
      assertRefusedForNewer(yield* Effect.exit(queue.cancel(job)), "A cancel")
      assertRefusedForNewer(yield* Effect.exit(queue.get(job)), "A read")
      // The item is still running under this Engine's lease, which runs out
      // for the newer Engine to start it again, and the next is still
      // queued. Neither is named: the item has starts left.
      assert.deepStrictEqual(
        readAsNewer(directory, "SELECT position, status, attempts, outcome FROM job_items ORDER BY position"),
        [
          { position: 0, status: "running", attempts: 1, outcome: null },
          { position: 1, status: "queued", attempts: 0, outcome: null }
        ]
      )
      assert.deepStrictEqual(readAsNewer(directory, "SELECT status FROM jobs"), [{ status: "running" }])
      assert.deepStrictEqual(readAsNewer(directory, "SELECT type FROM job_events"), [])
      assert.deepStrictEqual(yield* errors.messages, [refusal.message])
    }).pipe(Effect.scoped))

  it.effect("names an item on its last start whose end could not be written before a newer Engine migrated the database", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* diskStorage(directory)
      // Its end meets a failure that may pass, as a lock held past the wait, before the newer Engine's migration
      // commits: the item is left to its lease.
      let refusing = false
      const failing = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) =>
          refusing
            ? Effect.fail(new SqlError({ reason: new UnknownError({ cause: new Error("the database is locked") }) }))
            : Reflect.apply(target, self, args)
      })
      const failures = warningsOf("The job queue could not run its items")
      const errors = errorsLogged()
      const queue = yield* openQueue({ ...storage, sql: failing }, {
        handlers: [JobQueue.handle(Echo, (word) => Effect.sync(() => refusing = true).pipe(Effect.as(word)))],
        concurrency: 1,
        maxAttempts: 1
      }).pipe(Effect.provide(Logger.layer([failures.logger, errors.logger])))
      const job = yield* queue.submit(Echo, ["last"])
      for (let wait = 0; (yield* failures.count) === 0 && wait < 400; wait++) yield* Effect.sleep("10 millis")
      assert.isAbove(yield* failures.count, 0, "the item's end never failed")
      refusing = false
      yield* migrateAsNewer(directory)
      const named = () =>
        Effect.map(errors.logged, (logged) => logged.filter((error) => error.message.startsWith("A job's item")))
      for (let wait = 0; (yield* named()).length === 0 && wait < 400; wait++) yield* Effect.sleep("10 millis")
      assert.deepStrictEqual((yield* named()).map((error) => error.annotations), [
        { job, position: 0, found: refusal.found }
      ])
      assert.deepStrictEqual(
        readAsNewer(directory, "SELECT position, status, attempts FROM job_items"),
        [{ position: 0, status: "running", attempts: 1 }]
      )
    }).pipe(Effect.scoped))

  it.effect("names an item on its last start whose own end is the first statement refused for the newer version", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const errors = errorsLogged()
      const queue = yield* openQueue(yield* diskStorage(directory), {
        handlers: [
          JobQueue.handle(
            Echo,
            (word) =>
              Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as(word))
          )
        ],
        concurrency: 1,
        maxAttempts: 1
      }).pipe(Effect.provide(errors.layer))
      const job = yield* queue.submit(Echo, ["last"])
      yield* Deferred.await(started).pipe(Effect.timeout("4 seconds"))
      yield* migrateAsNewer(directory)
      // At once, before the queue's look each second: the item's end is refused, and the claim's run ends with it,
      // while the queue names what it holds.
      yield* Deferred.succeed(release, undefined)
      const named = () =>
        Effect.map(errors.logged, (logged) => logged.filter((error) => error.message.startsWith("A job's item")))
      for (let wait = 0; (yield* named()).length === 0 && wait < 400; wait++) yield* Effect.sleep("10 millis")
      assert.deepStrictEqual((yield* named()).map((error) => error.annotations), [
        { job, position: 0, found: refusal.found }
      ])
    }).pipe(Effect.scoped))

  it.effect("names an item on its last start whose claim committed just before the newer version was found", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* diskStorage(directory)
      // The claim's transaction pauses once it has committed, before the queue goes on with its item.
      const committed = yield* Deferred.make<void>()
      const goOn = yield* Deferred.make<void>()
      let claiming = false
      const pausing = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const [strings] = args
          if (Array.isArray(strings) && strings.some((part) => part.includes("SET status = 'running', lease ="))) {
            claiming = true
          }
          return Reflect.apply(target, self, args)
        },
        get: (target, property, receiver) =>
          property === "withTransaction"
            ? <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              target.withTransaction(effect).pipe(
                Effect.tap(() =>
                  claiming
                    ? Effect.sync(() => claiming = false).pipe(
                      Effect.andThen(Deferred.succeed(committed, undefined)),
                      Effect.andThen(Deferred.await(goOn))
                    )
                    : Effect.void
                )
              )
            : Reflect.get(target, property, receiver)
      })
      const errors = errorsLogged()
      const queue = yield* openQueue({ ...storage, sql: pausing }, {
        handlers: [JobQueue.handle(Echo, echo)],
        concurrency: 1,
        maxAttempts: 1
      }).pipe(Effect.provide(errors.layer))
      const job = yield* queue.submit(Echo, ["last"])
      yield* Deferred.await(committed).pipe(Effect.timeout("4 seconds"))
      yield* findNewer(directory, storage)
      const named = () =>
        Effect.map(errors.logged, (logged) => logged.filter((error) => error.message.startsWith("A job's item")))
      for (let wait = 0; (yield* named()).length === 0 && wait < 300; wait++) yield* Effect.sleep("10 millis")
      yield* Deferred.succeed(goOn, undefined)
      assert.deepStrictEqual((yield* named()).map((error) => error.annotations), [
        { job, position: 0, found: refusal.found }
      ])
      assert.deepStrictEqual(readAsNewer(directory, "SELECT status, attempts FROM job_items"), [
        { status: "running", attempts: 1 }
      ])
    }).pipe(Effect.scoped))

  it.effect("names the item it ran on its last start as it stops, which the newer Engine gives up once its lease runs out", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const started = yield* Deferred.make<void>()
      const stopped = yield* Deferred.make<void>()
      const errors = errorsLogged()
      const queue = yield* openQueue(yield* diskStorage(directory), {
        handlers: [
          JobQueue.handle(Echo, () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))
            ))
        ],
        concurrency: 1,
        maxAttempts: 1
      }).pipe(Effect.provide(errors.layer))
      const job = yield* queue.submit(Echo, ["last", "queued"])
      yield* Deferred.await(started).pipe(Effect.timeout("4 seconds"))
      yield* migrateAsNewer(directory)
      yield* Deferred.await(stopped).pipe(Effect.timeout("4 seconds"))
      const named = (yield* errors.logged).filter((error) => error.message.startsWith("A job's item"))
      assert.deepStrictEqual(named, [{
        message: "A job's item was on its last start as the Engine stopped writing, so the newer Engine gives it up " +
          "once its lease runs out",
        annotations: { job, position: 0, found: refusal.found }
      }])
      // Its one start is counted, so the newer Engine gives it up once the lease runs out; the queued item starts there.
      assert.deepStrictEqual(
        readAsNewer(directory, "SELECT position, status, attempts FROM job_items ORDER BY position"),
        [{ position: 0, status: "running", attempts: 1 }, { position: 1, status: "queued", attempts: 0 }]
      )
    }).pipe(Effect.scoped))

  it.effect("runs a job one submits and the other follows, each seeing what the other changed", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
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
