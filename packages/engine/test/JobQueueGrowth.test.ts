// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import {
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Ref,
  Schema,
  SchemaTransformation,
  Semaphore,
  Stream
} from "effect"
import { TestClock } from "effect/testing"
import { createHash } from "node:crypto"
import { statSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import * as JobQueue from "../src/JobQueue.ts"
import { maxSiteBytes, Site } from "../src/Site.ts"
import * as Storage from "../src/Storage.ts"
import { newStateDirectory } from "./Paths.ts"
import { floorFor, setRoom } from "./SmallDisk.ts"

/** Storage in memory, open until the scope closes. */
const memoryStorage = Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))

/** Storage in `directory`, on its own connection, open until the scope closes. */
const diskStorage = (directory: string) =>
  Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))

/** A job queue on `storage`, open until the scope closes. */
const openQueue = <R>(storage: Storage.Storage["Service"], options: JobQueue.JobQueueOptions<R>) =>
  JobQueue.layer(options).pipe(
    Layer.provide(Layer.succeed(Storage.Storage, storage)),
    Layer.build,
    Effect.map(Context.get(JobQueue.JobQueue))
  )

// Pages by name, each held once in its job by its name, as a Crawl's pages
// are by their URLs. A page succeeds with the length of its name, a result
// as short whatever the page, but one named `fail ...` fails, and one named
// `die` dies.
const Page = JobQueue.makeKind("page", { item: Schema.String, result: Schema.Number, error: Schema.String }, {
  keyOf: (page) => page
})

/** A handler of pages that adds the pages `links` gives each, before it ends as its name says. */
const linking = (links: (page: string) => ReadonlyArray<string>) =>
  JobQueue.handle(Page, (page, context) =>
    context.add(links(page)).pipe(
      Effect.andThen(
        page === "die"
          ? Effect.die(new Error("the handler broke"))
          : page.startsWith("fail")
          ? Effect.fail(page)
          : Effect.succeed(page.length)
      )
    ))

/** A key of 301 bytes, as a long URL's, that sorts as `number` does. */
const keyOfNumber = (number: number) => String(number).padStart(6, "0").padEnd(301, "x")

/** A page of 60 letters `letter`. */
const long = (letter: string) => letter.repeat(60)

/** The links of each page, as a map gives them: none for a page it does not name. */
const graph = (pages: Readonly<Record<string, ReadonlyArray<string>>>) => (page: string) => pages[page] ?? []

/** Every event of a job of pages, until it ends. */
const eventsOf = (queue: JobQueue.JobQueue["Service"], job: JobQueue.JobId) =>
  Stream.runCollect(queue.events(Page, job)).pipe(Effect.timeout("10 seconds"))

/** The position of each item whose handler added any, with how many its end added and dropped. */
const countsOf = (events: ReadonlyArray<JobQueue.JobEvent<number, string>>) =>
  events.flatMap((event) =>
    event._tag === "ItemEnded" && event.added !== undefined ? [[event.position, event.added, event.dropped]] : []
  )

/** A job's items, in order, as many as the tests' jobs hold. */
const itemsOf = (queue: JobQueue.JobQueue["Service"], job: JobQueue.JobId) =>
  Effect.map(queue.items(Page, job, { limit: 2_000 }), (part) => part.items)

/** The pages of a job, in order. */
const pagesOf = (queue: JobQueue.JobQueue["Service"], job: JobQueue.JobId) =>
  Effect.map(itemsOf(queue, job), (items) => items.map((item) => item.input))

/** The first event of a job whose item ended. */
const firstEnded = (queue: JobQueue.JobQueue["Service"], job: JobQueue.JobId) =>
  queue.events(Page, job).pipe(
    Stream.filter((event) => event._tag === "ItemEnded"),
    Stream.take(1),
    Stream.runCollect,
    Effect.map((events) => countsOf(events)),
    Effect.timeout("10 seconds")
  )

/** What a job keeps by its own count, and what its items' inputs, keys and outcomes take. */
const storedOf = (storage: Storage.Storage["Service"], job: JobQueue.JobId) =>
  storage.sql<{ readonly counted: number; readonly taken: number; readonly dropped: number }>`SELECT
      j.stored_bytes AS counted, j.dropped_items AS dropped,
      (SELECT SUM(octet_length(q.input) + COALESCE(octet_length(q.key), 0) + COALESCE(octet_length(i.outcome), 0))
        FROM job_items i JOIN job_item_inputs q ON q.job_id = i.job_id AND q.position = i.position
        WHERE i.job_id = j.id) AS taken
    FROM jobs j WHERE j.id = ${job}`.pipe(Effect.map(([row]) => row), Effect.orDie)

type CommitObserver = (written: number) => Effect.Effect<void>

/**
 * Storage in `directory`, on its own connection, whose transactions are
 * measured: `most`, the most one of them added to the database's write-ahead
 * log since `emptyLog` last emptied it and stopped SQLite from folding it
 * back, so that the frames each transaction adds are its own, and none
 * before the first `emptyLog`; an optional observer that takes each
 * transaction's WAL growth after its commit; and the log's size, `logBytes`.
 */
const measuredStorage = (directory: string) =>
  Effect.gen(function*() {
    const storage = yield* diskStorage(directory)
    const logFile = join(directory, `${Storage.databaseFile}-wal`)
    const logBytes = () => statSync(logFile, { throwIfNoEntry: false })?.size ?? 0
    // The connection serializes SQL, but a waiting transaction can sample
    // the log before the one ahead of it commits. Keep both measurements
    // and the observer within the same permit as their transaction.
    const transactions = yield* Semaphore.make(1)
    let measuring = false
    let most = 0
    let observeCommit: CommitObserver | undefined
    const sql = new Proxy(storage.sql, {
      get: (target, property, receiver) =>
        property === "withTransaction"
          ? <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            transactions.withPermit(Effect.suspend(() => {
              if (!measuring) return target.withTransaction(effect)
              const before = logBytes()
              return target.withTransaction(effect).pipe(
                Effect.tap(() =>
                  Effect.suspend(() => {
                    // A log SQLite began again from its start holds this transaction's frames alone.
                    const after = logBytes()
                    const added = after >= before ? after - before : after
                    most = Math.max(most, added)
                    return observeCommit?.(added) ?? Effect.void
                  })
                )
              )
            }))
          : Reflect.get(target, property, receiver)
    })
    const emptyLog = (observer?: CommitObserver) =>
      transactions.withPermit(
        Effect.gen(function*() {
          yield* storage.sql.unsafe("PRAGMA wal_autocheckpoint = 0")
          yield* storage.sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)")
          most = 0
          observeCommit = observer
          measuring = true
        }).pipe(Effect.orDie)
      )
    return {
      storage,
      measured: Storage.Storage.of({ sql, newer: Storage.neverNewer }),
      emptyLog,
      most: () => most,
      logBytes
    }
  })

/**
 * Moves the clock past an ended job's time to be kept, and waits until its
 * removal has removed every row `count`, a query of one number, counts, as
 * another connection to the database in `directory` reads what each committed
 * transaction left: how much each step removed, in order. The removal yields
 * after each transaction, so that connection reads each.
 */
const removalSteps = (directory: string, count: string) =>
  Effect.gen(function*() {
    const other = new DatabaseSync(join(directory, Storage.databaseFile))
    yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
    const Remaining = Schema.Struct({ remaining: Schema.Number })
    const remaining = () =>
      Schema.decodeUnknownSync(Remaining)(other.prepare(`SELECT (${count}) AS remaining`).get()).remaining
    const seen: Array<number> = [remaining()]
    const watching = yield* Effect.forkChild(Effect.gen(function*() {
      while (seen.at(-1) !== 0) {
        const now = remaining()
        if (now !== seen.at(-1)) seen.push(now)
        yield* Effect.yieldNow
      }
    }))
    yield* TestClock.adjust(Duration.minutes(1))
    yield* Fiber.join(watching)
    return seen.slice(1).map((now, index) => (seen[index] ?? 0) - now)
  })

// Whether a row of `id`, if any, follows the row of `previous` in its table,
// by their row ids, as a removal reads it.
const follows = (id: number | null, previous: number | null) =>
  id === null || (previous !== null && id === previous + 1)

// What the part of the floor kept for one removal counts beside an item's
// worst case, for the transaction of a job's events, which goes on its own:
// each of its 20 events but the first may lie apart from the one before it.
const eventsApartBytes = 19 * Storage.writtenBytesOfApartRow

const RemovedRows = Schema.Array(Schema.Struct({ id: Schema.Number }))

const RemovedItems = Schema.Array(Schema.Struct({
  id: Schema.Number,
  input_id: Schema.NullOr(Schema.Number),
  bytes: Schema.Number,
  key_bytes: Schema.NullOr(Schema.Number)
}))

/**
 * Moves the clock past `job`'s time to be kept, and waits until its removal
 * has removed all of it, as another connection to the database in
 * `directory` reads what each committed transaction removed: each
 * transaction's rows and its WAL allowance reconstructed from those rows.
 * The allowance counts each item's input, outcome and Site, its key
 * in its row and its copy as the index of keys gives it up
 * (`Storage.writtenBytesOfRemovedKey`), and a row apart
 * (`Storage.writtenBytesOfApartRow`) for each of its events, and each of its
 * items' two rows, whose row id does not follow the one removed before it in
 * the same transaction; with how many of each it removed. The measured
 * writer waits for the observation before its next transaction can start.
 */
const removalCounts = (
  directory: string,
  job: JobQueue.JobId,
  emptyLog: (observe: CommitObserver) => Effect.Effect<void>
) =>
  Effect.gen(function*() {
    const other = new DatabaseSync(join(directory, Storage.databaseFile))
    yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
    const items = Schema.decodeUnknownSync(RemovedItems)(
      other.prepare(`SELECT i.rowid AS id, q.rowid AS input_id,
          COALESCE(octet_length(q.input), 0) + COALESCE(octet_length(i.outcome), 0)
            + COALESCE(octet_length(i.site), 0) AS bytes, octet_length(q.key) AS key_bytes
        FROM job_items i LEFT JOIN job_item_inputs q ON q.job_id = i.job_id AND q.position = i.position
        WHERE i.job_id = ? ORDER BY i.position`).all(job)
    )
    const idsOf = (table: "job_events" | "job_items") =>
      new Set(
        Schema.decodeUnknownSync(RemovedRows)(
          other.prepare(`SELECT rowid AS id FROM ${table} WHERE job_id = ?`).all(job)
        )
          .map(({ id }) => id)
      )
    const jobLeft = () => other.prepare("SELECT 1 FROM jobs WHERE id = ?").get(job) !== undefined
    const countOf = (events: ReadonlyArray<number>, removed: ReadonlyArray<(typeof items)[number]>) => {
      const sorted = events.toSorted((a, b) => a - b)
      const eventsApart = sorted.filter((id, index) => index > 0 && !follows(id, sorted[index - 1] ?? null)).length
      const itemsBytes = removed.reduce((sum, item, index) => {
        const before = removed[index - 1]
        const apart = before === undefined ? 0 : (follows(item.id, before.id) ? 0 : 1) +
          (follows(item.input_id, before.input_id) ? 0 : 1)
        const key = item.key_bytes === null ? 0 : item.key_bytes + Storage.writtenBytesOfRemovedKey(item.key_bytes)
        return sum + item.bytes + key + apart * Storage.writtenBytesOfApartRow
      }, 0)
      return Storage.writtenBytesOfRemoval(itemsBytes + eventsApart * Storage.writtenBytesOfApartRow)
    }
    const read = () => ({ events: idsOf("job_events"), items: idsOf("job_items"), job: jobLeft() })
    let state = read()
    const finished = yield* Deferred.make<void>()
    const steps: Array<{
      readonly rows: number
      readonly events: number
      readonly items: number
      readonly removedJob: boolean
      readonly counted: number
      readonly written: number
    }> = []
    yield* emptyLog((written) =>
      Effect.suspend(() => {
        const now = state.job ? read() : state
        const events = [...state.events].filter((id) => !now.events.has(id))
        const removed = items.filter(({ id }) => state.items.has(id) && !now.items.has(id))
        const removedJob = state.job && !now.job
        if (written > 0 || events.length > 0 || removed.length > 0 || removedJob) {
          steps.push({
            rows: events.length + removed.length,
            events: events.length,
            items: removed.length,
            removedJob,
            counted: countOf(events, removed),
            written
          })
        }
        state = now
        return removedJob ? Effect.asVoid(Deferred.succeed(finished, undefined)) : Effect.void
      })
    )
    yield* TestClock.adjust(Duration.minutes(1))
    yield* Deferred.await(finished)
    return steps
  })

/** A key of `bytes` made of the digest of `page`, in no order of the pages'. */
const digestOf = (page: string, bytes: number) =>
  createHash("sha256").update(page).digest("hex").repeat(Math.ceil(bytes / 64)).slice(0, bytes)

/**
 * `storage`, whose queue tells `renewed` once it has first run the statement
 * that renews an item's lease, whether or not it found the lease. It knows
 * that statement by its text, `UPDATE job_items SET lease_expires_at`, as
 * `JobQueue`'s `renew` writes it: should that text change, `renewed` never
 * resolves, and a test that waits for it ends at its timeout.
 */
const renewalsSeen = (storage: Storage.Storage["Service"]) =>
  Effect.gen(function*() {
    const renewed = yield* Deferred.make<void>()
    const sql = new Proxy(storage.sql, {
      apply: (target, self, args: Parameters<typeof storage.sql>) => {
        const statement: unknown = Reflect.apply(target, self, args)
        const [strings] = args
        return Effect.isEffect(statement) && Array.isArray(strings) &&
            String(strings[0]).startsWith("UPDATE job_items SET lease_expires_at")
          ? Effect.tap(statement, () => Deferred.succeed(renewed, undefined))
          : statement
      }
    })
    return { storage: Storage.Storage.of({ sql, newer: Storage.neverNewer }), renewed }
  })

/**
 * Pages each recorded as the queue encodes it and again as it reads its key
 * (`read`), and whose results' encoding, once `waitInEncoding` has run, says
 * so and waits; with a queue on given storage whose handler gives its
 * context to `given` and then ends as it is told, and a job of one page on
 * it (`started`).
 */
const watchedPages = () => {
  const read: Array<string> = []
  let encoding: { readonly started: Deferred.Deferred<void>; readonly resume: Deferred.Deferred<void> } | undefined
  const Watched = JobQueue.makeKind("watched page", {
    item: Schema.String.pipe(Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transformEffect<string, string>({
        decode: (page) => Effect.succeed(page),
        encode: (page) =>
          Effect.sync(() => {
            read.push(page)
            return page
          })
      })
    )),
    result: Schema.Number.pipe(Schema.decodeTo(
      Schema.Number,
      SchemaTransformation.transformEffect<number, number>({
        decode: (result) => Effect.succeed(result),
        encode: (result) =>
          encoding === undefined ? Effect.succeed(result) : Deferred.succeed(encoding.started, undefined).pipe(
            Effect.andThen(Deferred.await(encoding.resume)),
            Effect.as(result)
          )
      })
    )),
    error: Schema.String
  }, {
    keyOf: (page) => {
      read.push(page)
      return page
    }
  })
  /** The position of the job's first item to end, and what its end added. */
  const endedOf = (queue: JobQueue.JobQueue["Service"], job: JobQueue.JobId) =>
    queue.events(Watched, job).pipe(
      Stream.filter((event) => event._tag === "ItemEnded"),
      Stream.take(1),
      Stream.runCollect,
      Effect.map(([event]) => event?._tag === "ItemEnded" ? [event.position, event.added] : []),
      Effect.timeout("10 seconds")
    )
  /** The pages of a job, in order. */
  const inputsOf = (queue: JobQueue.JobQueue["Service"], job: JobQueue.JobId) =>
    Effect.map(queue.items(Watched, job, { limit: 10 }), (part) => part.items.map((item) => item.input))
  const started = (
    storage: Storage.Storage["Service"],
    exit: () => Effect.Effect<number, string | JobQueue.HandBack>
  ) =>
    Effect.gen(function*() {
      const given = yield* Deferred.make<JobQueue.ItemContext<string>>()
      const queue = yield* openQueue(storage, {
        handlers: [
          JobQueue.handle(Watched, (_, context) => Deferred.succeed(given, context).pipe(Effect.andThen(exit())))
        ],
        concurrency: 1
      })
      const job = yield* queue.submit(Watched, ["root"])
      return { queue, job, given }
    })
  /** Makes the results' encoding say when it starts and wait to be resumed. */
  const waitInEncoding = Effect.gen(function*() {
    const waiting = { started: yield* Deferred.make<void>(), resume: yield* Deferred.make<void>() }
    encoding = waiting
    return waiting
  })
  return { Watched, read, endedOf, inputsOf, started, waitInEncoding }
}

// A collection, which Node gives a test only once V8 is told to expose it.
setFlagsFromString("--expose-gc")
const collect: unknown = runInNewContext("gc")

/** The heap V8 uses once a full collection has freed what nothing holds. */
const heapAfterCollection = () => {
  if (typeof collect !== "function") throw new Error("V8 gave no collection to call")
  Reflect.apply(collect, undefined, [])
  return process.memoryUsage().heapUsed
}

/**
 * A string of `bytes` letters, whole in V8's heap from the start: `repeat`
 * alone gives a rope that takes its bytes only once something reads it, and a
 * string decoded from a `Buffer` is kept outside the heap. Changing its case
 * writes a new string out whole.
 */
const heapString = (letter: string, bytes: number) => letter.repeat(bytes).toUpperCase()

/** An add of `late` through the first context `given` holds, made after its handler exited. */
const lateAdd = (given: Deferred.Deferred<JobQueue.ItemContext<string>>, late: string) =>
  Deferred.await(given).pipe(Effect.flatMap((context) => context.add([late])))

describe("JobQueue, a job that grows", () => {
  it.effect("adds what a handler adds after every item its job holds, each key once, and completes once none is left to start", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const queue = yield* openQueue(storage, {
        handlers: [linking(graph({ a: ["b", "c"], b: ["c", "d", "b"], c: ["a"] }))],
        concurrency: 1
      })
      const job = yield* queue.submit(Page, ["a"])
      const events = yield* eventsOf(queue, job)
      assert.deepStrictEqual(yield* pagesOf(queue, job), ["a", "b", "c", "d"])
      assert.deepStrictEqual((yield* itemsOf(queue, job)).map((item) => [item.status, item.attempts]), [
        ["succeeded", 1],
        ["succeeded", 1],
        ["succeeded", 1],
        ["succeeded", 1]
      ])
      // Each page that linked to any: `b` adds `d` alone, the job holding
      // `c`, and `b` itself; `c` adds nothing, the job holding `a`; and `d`
      // links to none, so its event says nothing of adds.
      assert.deepStrictEqual(countsOf(events), [[0, 2, 0], [1, 1, 0], [2, 0, 0]])
      assert.deepStrictEqual(events.map((event) => event._tag), [
        "ItemEnded",
        "ItemEnded",
        "ItemEnded",
        "ItemEnded",
        "JobEnded"
      ])
      const summary = yield* queue.get(job)
      assert.deepStrictEqual([summary.status, summary.items.total, summary.items.succeeded], ["completed", 4, 4])
      // The keys each take their room, as the inputs do.
      const stored = yield* storedOf(storage, job)
      assert.deepStrictEqual([stored?.counted, stored?.dropped], [stored?.taken, 0])
    }).pipe(Effect.scoped))

  it.effect("starts added items after the items before them, oldest job first", () =>
    Effect.gen(function*() {
      const started = yield* Ref.make<ReadonlyArray<string>>([])
      const gate = yield* Deferred.make<void>()
      const links = graph({ a: ["c"] })
      const queue = yield* openQueue(yield* memoryStorage, {
        handlers: [
          JobQueue.handle(Page, (page, context) =>
            Ref.update(started, (pages) => [...pages, page]).pipe(
              Effect.andThen(page === "a" ? Deferred.await(gate) : Effect.void),
              Effect.andThen(context.add(links(page))),
              Effect.as(page.length)
            ))
        ],
        concurrency: 1
      })
      const first = yield* queue.submit(Page, ["a", "b"])
      const second = yield* queue.submit(Page, ["z"])
      yield* Deferred.succeed(gate, undefined)
      yield* eventsOf(queue, first)
      yield* eventsOf(queue, second)
      assert.deepStrictEqual(yield* Ref.get(started), ["a", "b", "c", "z"])
    }).pipe(Effect.scoped))

  it.effect("adds with its kind's error, and nothing for a start that dies or that its job's cancel stops", () =>
    Effect.gen(function*() {
      const queue = yield* openQueue(yield* memoryStorage, {
        handlers: [linking(graph({ die: ["from die"], "fail one": ["from fail"] }))],
        concurrency: 1
      })
      const job = yield* queue.submit(Page, ["die", "fail one"])
      const events = yield* eventsOf(queue, job)
      assert.deepStrictEqual(
        (yield* itemsOf(queue, job)).map((item) => [item.input, item.status]),
        [["die", "abandoned"], ["fail one", "failed"], ["from fail", "succeeded"]]
      )
      assert.deepStrictEqual(countsOf(events), [[1, 1, 0]])

      // A start its job's cancel stops, after it added.
      const added = yield* Deferred.make<void>()
      const stopping = yield* openQueue(yield* memoryStorage, {
        handlers: [
          JobQueue.handle(Page, (page, context) =>
            context.add([`from ${page}`]).pipe(
              Effect.andThen(Deferred.succeed(added, undefined)),
              Effect.andThen(Effect.never)
            ))
        ],
        concurrency: 1
      })
      const cancelled = yield* stopping.submit(Page, ["held"])
      yield* Deferred.await(added)
      yield* stopping.cancel(cancelled)
      // The stopped start leaves nothing to write: the job holds its one item.
      for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
      assert.deepStrictEqual(yield* pagesOf(stopping, cancelled), ["held"])
      assert.deepStrictEqual(
        (yield* Stream.runCollect(stopping.events(Page, cancelled))).map((event) => event._tag),
        ["JobEnded"]
      )
    }).pipe(Effect.scoped))

  for (
    const [exited, exit] of [
      ["succeeded", Effect.succeed(4)],
      ["failed with its kind's error", Effect.fail("failed")],
      ["died", Effect.die(new Error("the handler broke"))]
    ] as const
  ) {
    it.effect(`refuses an add made after its handler ${exited}, and neither encodes nor reads it`, () =>
      Effect.gen(function*() {
        const { read, endedOf, inputsOf, started } = watchedPages()
        const { queue, job, given } = yield* started(yield* memoryStorage, () => exit)
        assert.deepStrictEqual(yield* endedOf(queue, job), [0, undefined])
        yield* lateAdd(given, "late")
        assert.notInclude(read, "late")
        assert.deepStrictEqual(yield* inputsOf(queue, job), ["root"])
      }).pipe(Effect.scoped))
  }

  it.effect("refuses an add made after its handler handed its item back, while the item's next start runs", () =>
    Effect.gen(function*() {
      const { read, endedOf, inputsOf, started } = watchedPages()
      const handedBack = yield* Deferred.make<void>()
      const runningAgain = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const { queue, job, given } = yield* started(yield* memoryStorage, () =>
        Effect.gen(function*() {
          if (!(yield* Deferred.isDone(handedBack))) {
            yield* Deferred.succeed(handedBack, undefined)
            return yield* new JobQueue.HandBack()
          }
          yield* Deferred.succeed(runningAgain, undefined)
          yield* Deferred.await(resume)
          return 4
        }))
      yield* Deferred.await(runningAgain)
      // `given` holds the first start's context: a Deferred is done once.
      yield* lateAdd(given, "late")
      yield* Deferred.succeed(resume, undefined)
      assert.deepStrictEqual(yield* endedOf(queue, job), [0, undefined])
      assert.notInclude(read, "late")
      assert.deepStrictEqual(yield* inputsOf(queue, job), ["root"])
    }).pipe(Effect.scoped))

  it.effect("refuses an add made after its handler was stopped, as its Engine closed its queue", () =>
    Effect.gen(function*() {
      const { read, inputsOf, started } = watchedPages()
      const storage = yield* memoryStorage
      // The queue closes as its scope does, which stops the handler, and
      // waits for it to end.
      const { job, given } = yield* Effect.scoped(Effect.gen(function*() {
        const opened = yield* started(storage, () => Effect.never)
        yield* Deferred.await(opened.given)
        return opened
      }))
      yield* lateAdd(given, "late")
      assert.notInclude(read, "late")
      const reading = yield* openQueue<never>(storage, { handlers: [], concurrency: 0 })
      assert.deepStrictEqual(yield* inputsOf(reading, job), ["root"])
    }).pipe(Effect.scoped))

  it.effect("refuses an add made after its handler returned, while its outcome is encoded, which yields", () =>
    Effect.gen(function*() {
      const { read, endedOf, inputsOf, started, waitInEncoding } = watchedPages()
      const encoding = yield* waitInEncoding
      const { queue, job, given } = yield* started(yield* memoryStorage, () => Effect.succeed(4))
      yield* Deferred.await(encoding.started)
      yield* lateAdd(given, "late")
      yield* Deferred.succeed(encoding.resume, undefined)
      assert.deepStrictEqual(yield* endedOf(queue, job), [0, undefined])
      assert.notInclude(read, "late")
      assert.deepStrictEqual(yield* inputsOf(queue, job), ["root"])
    }).pipe(Effect.scoped))

  it.effect("refuses an add made after its handler exited before it waits for the turn of an earlier add, whose encoding a fiber that outlives the handler holds", () =>
    Effect.gen(function*() {
      // Pages whose encoding of `held` says so and waits to be released.
      const holding = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const Held = JobQueue.makeKind("held page", {
        item: Schema.String.pipe(Schema.decodeTo(
          Schema.String,
          SchemaTransformation.transformEffect<string, string>({
            decode: (page) => Effect.succeed(page),
            encode: (page) =>
              page === "held"
                ? Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as(page))
                : Effect.succeed(page)
          })
        )),
        result: Schema.Number,
        error: Schema.String
      }, { keyOf: (page) => page })
      const given = yield* Deferred.make<JobQueue.ItemContext<string>>()
      // A handler that adds `held` from a fiber that outlives it, and
      // returns once that add's encoding holds its start's turn.
      const queue = yield* openQueue(yield* memoryStorage, {
        handlers: [
          JobQueue.handle(Held, (page, context) =>
            page === "root"
              ? Effect.forkDetach(context.add(["held"])).pipe(
                Effect.andThen(Deferred.await(holding)),
                Effect.andThen(Deferred.succeed(given, context)),
                Effect.as(page.length)
              )
              : Effect.never)
        ],
        concurrency: 1
      })
      const job = yield* queue.submit(Held, ["root"])
      yield* queue.events(Held, job).pipe(
        Stream.filter((event) => event._tag === "ItemEnded"),
        Stream.take(1),
        Stream.runDrain,
        Effect.timeout("10 seconds")
      )
      // The late add returns while `held`'s encoding still waits.
      const late = yield* Effect.forkChild((yield* Deferred.await(given)).add(["late"]))
      for (let turn = 0; turn < 50 && late.pollUnsafe() === undefined; turn++) yield* Effect.yieldNow
      assert.isDefined(late.pollUnsafe())
      yield* Deferred.succeed(release, undefined)
      const part = yield* queue.items(Held, job, { limit: 10 })
      assert.deepStrictEqual(part.items.map((item) => item.input), ["root"])
    }).pipe(Effect.scoped))

  it.effect("adds every item of a kind that names no keys, and abandons a start whose adds its kind cannot keep", () =>
    Effect.gen(function*() {
      const Word = JobQueue.makeKind("word", {
        item: Schema.String.check(Schema.isMinLength(1)),
        result: Schema.Number,
        error: Schema.String
      })
      const queue = yield* openQueue(yield* memoryStorage, {
        handlers: [
          JobQueue.handle(
            Word,
            (word, context) =>
              context.add(word === "a" ? ["b", "b"] : word === "empty" ? [""] : []).pipe(Effect.as(word.length))
          )
        ],
        concurrency: 1
      })
      const job = yield* queue.submit(Word, ["a", "empty"])
      yield* Stream.runCollect(queue.events(Word, job)).pipe(Effect.timeout("10 seconds"))
      const items = (yield* queue.items(Word, job, { limit: 10 })).items
      assert.deepStrictEqual(items.map((item) => [item.input, item.status]), [
        ["a", "succeeded"],
        ["empty", "abandoned"],
        ["b", "succeeded"],
        ["b", "succeeded"]
      ])
      const outcome = items[1]?.outcome
      assert.include(
        outcome?._tag === "Abandoned" ? outcome.reason : "",
        "its adds cannot be kept: the item it added at 0 is not an item of kind word"
      )
    }).pipe(Effect.scoped))

  it.effect("reads what one start adds as its handler gives it, and drops what passes the most one item adds without reading it", () =>
    Effect.gen(function*() {
      const pages = Array.from({ length: JobQueue.maxAddsPerItem + 500 }, (_, index) => `p${index}`)
      // Pages whose keys are counted as the queue reads them.
      let keyed = 0
      // The keys read by the time the handler's add returned, before the
      // handler returns: each item is measured as it is given, not held
      // until its start ends.
      let keyedInHandler: number | undefined
      const Counted = JobQueue.makeKind("counted page", {
        item: Schema.String,
        result: Schema.Number,
        error: Schema.String
      }, {
        keyOf: (page) => {
          keyed++
          return page
        }
      })
      const queue = yield* openQueue(yield* memoryStorage, {
        // The pages added wait, so that the job holds them as they were added.
        handlers: [
          JobQueue.handle(
            Counted,
            (page, context) =>
              page === "root"
                ? Effect.sync(() => keyed = 0).pipe(
                  Effect.andThen(context.add(pages)),
                  Effect.andThen(Effect.sync(() => keyedInHandler = keyed)),
                  Effect.as(page.length)
                )
                : Effect.never
          )
        ],
        concurrency: 1
      })
      const job = yield* queue.submit(Counted, ["root"])
      const [ended] = yield* queue.events(Counted, job).pipe(
        Stream.filter((event) => event._tag === "ItemEnded"),
        Stream.take(1),
        Stream.runCollect,
        Effect.timeout("10 seconds")
      )
      assert.deepStrictEqual(
        ended?._tag === "ItemEnded" ? [ended.added, ended.dropped] : [],
        [JobQueue.maxAddsPerItem, 500]
      )
      // The keys of the pages kept, and not of those past them, each read
      // as the handler gave it.
      assert.deepStrictEqual([keyedInHandler, keyed], [JobQueue.maxAddsPerItem, JobQueue.maxAddsPerItem])
      yield* queue.cancel(job)
      const part = yield* queue.items(Counted, job, { limit: 2_000 })
      assert.deepStrictEqual(part.items.map((item) => item.input), ["root", ...pages.slice(0, JobQueue.maxAddsPerItem)])
    }).pipe(Effect.scoped))

  it.effect("keeps to the most one start adds when its handler adds from several fibers at once", () =>
    Effect.gen(function*() {
      const pages = Array.from({ length: JobQueue.maxAddsPerItem + 500 }, (_, index) => `p${index}`)
      // Pages whose encoding yields, so that the fibers that add them take turns as each is encoded.
      const Yielding = JobQueue.makeKind("yielding page", {
        item: Schema.String.pipe(Schema.decodeTo(
          Schema.String,
          SchemaTransformation.transformEffect<string, string>({
            decode: (page) => Effect.succeed(page),
            encode: (page) => Effect.as(Effect.yieldNow, page)
          })
        )),
        result: Schema.Number,
        error: Schema.String
      }, { keyOf: (page) => page })
      const queue = yield* openQueue(yield* memoryStorage, {
        handlers: [
          JobQueue.handle(
            Yielding,
            (page, context) =>
              page === "root"
                ? Effect.forEach(pages, (each) => context.add([each]), { concurrency: "unbounded", discard: true })
                  .pipe(Effect.as(page.length))
                : Effect.never
          )
        ],
        concurrency: 1
      })
      const job = yield* queue.submit(Yielding, ["root"])
      const [ended] = yield* queue.events(Yielding, job).pipe(
        Stream.filter((event) => event._tag === "ItemEnded"),
        Stream.take(1),
        Stream.runCollect,
        Effect.timeout("10 seconds")
      )
      assert.deepStrictEqual(
        ended?._tag === "ItemEnded" ? [ended.added, ended.dropped] : [],
        [JobQueue.maxAddsPerItem, 500]
      )
      const summary = yield* queue.cancel(job)
      assert.strictEqual(summary.items.total, 1 + JobQueue.maxAddsPerItem)
    }).pipe(Effect.scoped))

  it.effect("encodes one item of a start at a time, however many fibers of its handler add at once", () =>
    Effect.gen(function*() {
      const pages = Array.from({ length: 64 }, (_, index) => `p${index}`)
      // Pages whose encoding yields while it runs, counting the encodings
      // running at once and the most there were.
      let encoding = 0
      let most = 0
      const Counted = JobQueue.makeKind("counted page", {
        item: Schema.String.pipe(Schema.decodeTo(
          Schema.String,
          SchemaTransformation.transformEffect<string, string>({
            decode: (page) => Effect.succeed(page),
            encode: (page) =>
              Effect.sync(() => {
                encoding++
                most = Math.max(most, encoding)
              }).pipe(
                Effect.andThen(Effect.yieldNow),
                Effect.andThen(Effect.yieldNow),
                Effect.andThen(Effect.sync(() => encoding--)),
                Effect.as(page)
              )
          })
        )),
        result: Schema.Number,
        error: Schema.String
      }, { keyOf: (page) => page })
      const queue = yield* openQueue(yield* memoryStorage, {
        handlers: [
          JobQueue.handle(
            Counted,
            (page, context) =>
              page === "root"
                ? Effect.forEach(pages, (each) => context.add([each]), { concurrency: "unbounded", discard: true })
                  .pipe(Effect.as(page.length))
                : Effect.never
          )
        ],
        concurrency: 1
      })
      const job = yield* queue.submit(Counted, ["root"])
      const [ended] = yield* queue.events(Counted, job).pipe(
        Stream.filter((event) => event._tag === "ItemEnded"),
        Stream.take(1),
        Stream.runCollect,
        Effect.timeout("10 seconds")
      )
      assert.deepStrictEqual(ended?._tag === "ItemEnded" ? [ended.added, ended.dropped] : [], [64, 0])
      assert.strictEqual(most, 1)
      yield* queue.cancel(job)
    }).pipe(Effect.scoped))

  it.effect("stops adding at the most items its submit asks, and refuses a bound that is not one or that its items pass", () =>
    Effect.gen(function*() {
      const queue = yield* openQueue(yield* memoryStorage, {
        handlers: [linking(graph({ a: ["b", "c", "d", "e"] }))],
        concurrency: 1
      })
      const job = yield* queue.submit(Page, ["a"], { maxItems: 3 })
      const events = yield* eventsOf(queue, job)
      assert.deepStrictEqual(countsOf(events), [[0, 2, 2]])
      assert.deepStrictEqual(yield* pagesOf(queue, job), ["a", "b", "c"])
      for (const maxItems of [-1, 1.5, JobQueue.maxItemsOfJob + 1, Number.NaN]) {
        const refused = yield* Effect.flip(queue.submit(Page, ["a"], { maxItems }))
        assert.strictEqual(refused._tag, "JobQueueFailed", String(maxItems))
      }
      const passed = yield* Effect.flip(queue.submit(Page, ["a", "b"], { maxItems: 1 }))
      assert.deepStrictEqual(
        passed,
        new JobQueue.JobQueueFailed({ reason: "a job of 2 items cannot hold at most 1" })
      )
    }).pipe(Effect.scoped))

  it.effect(
    "stops adding at the queue's most items for a job whose submit asks no bound",
    () =>
      Effect.gen(function*() {
        const pages = Array.from({ length: JobQueue.maxItemsOfJob - 1 }, (_, index) => `q${index}`)
        const queue = yield* openQueue(yield* memoryStorage, {
          handlers: [
            JobQueue.handle(
              Page,
              (page, context) =>
                page === "q0" ? context.add(["new 1", "new 2"]).pipe(Effect.as(page.length)) : Effect.never
            )
          ],
          concurrency: 1
        })
        const job = yield* queue.submit(Page, pages)
        assert.deepStrictEqual(yield* firstEnded(queue, job), [[0, 1, 1]])
        const summary = yield* queue.cancel(job)
        assert.strictEqual(summary.items.total, JobQueue.maxItemsOfJob)
      }).pipe(Effect.scoped),
    60_000
  )

  it.effect("drops an add past the bytes its job keeps, its key counted, and goes on", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const queue = yield* openQueue(storage, {
        handlers: [linking(graph({ a: [long("b"), long("c"), long("d")] }))],
        concurrency: 1,
        // The first page, its outcome, and one page added with its key and
        // its outcome, and not two.
        maxStoredBytes: 200
      })
      const job = yield* queue.submit(Page, ["a"])
      const events = yield* eventsOf(queue, job)
      assert.deepStrictEqual(countsOf(events), [[0, 1, 2]])
      assert.deepStrictEqual(yield* pagesOf(queue, job), ["a", long("b")])
      assert.strictEqual((yield* queue.get(job)).status, "completed")
      const stored = yield* storedOf(storage, job)
      assert.deepStrictEqual([stored?.counted, stored?.dropped], [stored?.taken, 2])
    }).pipe(Effect.scoped))

  it.effect("counts each add as dropped once its job keeps no more", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const BoundedPage = JobQueue.makeKind("bounded page", {
        item: Schema.String,
        result: Schema.Number,
        error: Schema.String
      }, { keyOf: (page) => page, overBoundError: () => "over" })
      const queue = yield* openQueue(storage, {
        handlers: [
          JobQueue.handle(BoundedPage, (page, context) => context.add(["b", "c"]).pipe(Effect.as(page.length)))
        ],
        concurrency: 1,
        // The page, and not its outcome.
        maxStoredBytes: 10
      })
      const job = yield* queue.submit(BoundedPage, ["a"])
      const events = yield* Stream.runCollect(queue.events(BoundedPage, job)).pipe(Effect.timeout("10 seconds"))
      const [ended] = events
      assert.deepStrictEqual(ended, {
        _tag: "ItemEnded",
        sequence: 1,
        position: 0,
        outcome: { _tag: "Failed", error: "over" },
        added: 0,
        dropped: 2
      })
      assert.strictEqual((yield* queue.get(job)).items.total, 1)
      assert.strictEqual((yield* storedOf(storage, job))?.dropped, 2)
    }).pipe(Effect.scoped))

  it.effect("drops an add that does not fit above the floor of free space, and goes on", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 1_000_000
      const { room, set } = yield* setRoom(storage, { fileSystem: 1_000_000_000, database: 0 })
      const floor = yield* floorFor(floorBytes, room)
      // As the floor counts them: the item that ended, as if running, and
      // the rows of one page added, of `b` or `c`, each its input and key,
      // with its key's copy in the index of keys.
      const itemBytes = Storage.writtenBytesOfValue(0)
      const oneRow = Storage.writtenBytesOfRows(4, 1) + Storage.writtenBytesOfAddedKey(1) + itemBytes
      const queue = yield* openQueue(storage, {
        handlers: [
          JobQueue.handle(Page, (page, context) =>
            // Room for one page's rows and no more, as the first page ends.
            (page === "a"
              ? Ref.set(set, { fileSystem: floorBytes + 2 * oneRow, database: 0 })
              : Effect.void).pipe(
                Effect.andThen(context.add(page === "a" ? ["b", "c", "d"] : [])),
                Effect.as(page.length)
              ))
        ],
        concurrency: 1,
        floor
      })
      const job = yield* queue.submit(Page, ["a"])
      assert.deepStrictEqual(yield* firstEnded(queue, job), [[0, 1, 2]])
      yield* Ref.set(set, { fileSystem: 1_000_000_000, database: 0 })
      yield* eventsOf(queue, job)
      assert.deepStrictEqual(yield* pagesOf(queue, job), ["a", "b"])
      assert.strictEqual((yield* queue.get(job)).status, "completed")
    }).pipe(Effect.scoped))

  it.effect("drops an added item past its kind's bound for one input with its key, or of a Site past the most one takes", () =>
    Effect.gen(function*() {
      const far = "s".repeat(maxSiteBytes + 1)
      const SitedPage = JobQueue.makeKind("sited page", {
        item: Schema.String,
        result: Schema.Number,
        error: Schema.String
      }, {
        keyOf: (page) => page,
        siteOf: (page) => Site.make(page === "far" ? far : "example.test"),
        // A page of 20 letters fits alone, as 22 bytes of JSON, and not with its key.
        maxInputBytes: 30
      })
      const twenty = "x".repeat(20)
      const queue = yield* openQueue(yield* memoryStorage, {
        handlers: [
          JobQueue.handle(
            SitedPage,
            (page, context) => context.add(page === "a" ? ["b", twenty, "far"] : []).pipe(Effect.as(page.length))
          )
        ],
        concurrency: 1
      })
      const job = yield* queue.submit(SitedPage, ["a"])
      const events = yield* Stream.runCollect(queue.events(SitedPage, job)).pipe(Effect.timeout("10 seconds"))
      assert.deepStrictEqual(countsOf(events), [[0, 1, 2]])
      const part = yield* queue.items(SitedPage, job, { limit: 10 })
      assert.deepStrictEqual(part.items.map((item) => item.input), ["a", "b"])
    }).pipe(Effect.scoped))

  it.effect("refuses a job of two items of a key, and counts each key with its input toward the bounds of one input and of its job", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const queue = yield* openQueue<never>(storage, { handlers: [], concurrency: 0, maxStoredBytes: 7 })
      // Of a job within its bytes, as one past them holds no key.
      const unbounded = yield* openQueue<never>(storage, { handlers: [], concurrency: 0 })
      assert.deepStrictEqual(
        yield* Effect.flip(unbounded.submit(Page, ["a", "b", "a"])),
        new JobQueue.JobQueueFailed({ reason: "item 2 has the key of item 0" })
      )
      // `"ab"` and its key `ab` take 6 bytes; `"abc"` and `abc` take 8.
      const job = yield* queue.submit(Page, ["ab"])
      assert.strictEqual((yield* storedOf(storage, job))?.counted, 6)
      assert.deepStrictEqual(
        yield* Effect.flip(queue.submit(Page, ["abc"])),
        new JobQueue.JobOverBound({ bytes: 8, maxStoredBytes: 7 })
      )
      const Small = JobQueue.makeKind("small page", {
        item: Schema.String,
        result: Schema.Number,
        error: Schema.String
      }, {
        keyOf: (page) => page,
        maxInputBytes: 7
      })
      assert.deepStrictEqual(
        yield* Effect.flip(queue.submit(Small, ["abc"])),
        new JobQueue.JobItemOverBound({ position: 0, bytes: 8, maxInputBytes: 7 })
      )
    }).pipe(Effect.scoped))

  it.effect("keeps no key past the bytes its job keeps, and refuses the job with what all its items take", () =>
    Effect.gen(function*() {
      const queue = yield* openQueue<never>(yield* memoryStorage, {
        handlers: [],
        concurrency: 0,
        maxStoredBytes: 1_000
      })
      // Each page 202 bytes with its key, its JSON's 102 and the key's 100:
      // the fifth takes the job past its bound, and the keys known are then
      // dropped, so the last page, of the key of the one before it, is not
      // found as a second of its key.
      const pages = Array.from({ length: 1_000 }, (_, index) => `${index}`.padEnd(100, "p"))
      assert.deepStrictEqual(
        yield* Effect.flip(queue.submit(Page, [...pages, ...pages.slice(-1)])),
        new JobQueue.JobOverBound({ bytes: 1_001 * 202, maxStoredBytes: 1_000 })
      )
    }).pipe(Effect.scoped))

  it.effect("holds no key once its job is past the bytes it keeps, neither the key of the item that took it past them nor the next item's own, as it encodes the next item", () =>
    Effect.gen(function*() {
      // Keys of 64 MiB, each its own string apart from its item's, and the
      // heap V8 uses once a collection has freed what nothing holds, read as
      // the next item is encoded, before its key is read.
      const keyBytes = 64 * 2 ** 20
      let heapInNext: number | undefined
      const Large = JobQueue.makeKind("large keyed page", {
        item: Schema.String.pipe(Schema.decodeTo(
          Schema.String,
          SchemaTransformation.transformEffect<string, string>({
            decode: (page) => Effect.succeed(page),
            encode: (page) =>
              Effect.sync(() => {
                if (page === "next") heapInNext = heapAfterCollection()
                return page
              })
          })
        )),
        result: Schema.Number,
        error: Schema.String
      }, { keyOf: (page) => heapString(page.charAt(0), keyBytes) })
      const queue = yield* openQueue<never>(yield* memoryStorage, {
        handlers: [],
        concurrency: 0,
        maxStoredBytes: 1_000
      })
      const before = heapAfterCollection()
      // `"large"` and its key take the job past its bound; then `"next"`, 6 and its key of `keyBytes`.
      assert.deepStrictEqual(
        yield* Effect.flip(queue.submit(Large, ["large", "next"])),
        new JobQueue.JobOverBound({ bytes: 7 + keyBytes + 6 + keyBytes, maxStoredBytes: 1_000 })
      )
      assert.isBelow((heapInNext ?? Infinity) - before, keyBytes / 2)
    }).pipe(Effect.scoped))

  it.effect("holds no earlier item's encoding as it encodes the next item", () =>
    Effect.gen(function*() {
      // A page whose encoding, a string of its own, takes 64 MiB, and the
      // heap read as the next page is encoded, as above.
      const pageBytes = 64 * 2 ** 20
      let heapInNext: number | undefined
      const Measured = JobQueue.makeKind("measured page", {
        item: Schema.String.pipe(Schema.decodeTo(
          Schema.String,
          SchemaTransformation.transformEffect<string, string>({
            decode: (page) => Effect.succeed(page),
            encode: (page) =>
              Effect.sync(() => {
                if (page === "next") heapInNext ??= heapAfterCollection()
                return page
              })
          })
        )),
        result: Schema.Number,
        error: Schema.String
      })
      const queue = yield* openQueue<never>(yield* memoryStorage, {
        handlers: [],
        concurrency: 0,
        maxStoredBytes: 1_000
      })
      const pages = [heapString("l", pageBytes), "next"]
      const before = heapAfterCollection()
      assert.deepStrictEqual(
        yield* Effect.flip(queue.submit(Measured, pages)),
        new JobQueue.JobOverBound({ bytes: pageBytes + 2 + 6, maxStoredBytes: 1_000 })
      )
      assert.isBelow((heapInNext ?? Infinity) - before, pageBytes / 2)
    }).pipe(Effect.scoped))

  it.effect("refuses a job past the bytes it keeps with what all its items take, after any item's own refusal, for a kind without keys", () =>
    Effect.gen(function*() {
      // Words as a Batch's pages' requests are: of no key, each of a bound.
      const Word = JobQueue.makeKind("word", { item: Schema.String, result: Schema.Number, error: Schema.String }, {
        maxInputBytes: 700
      })
      const queue = yield* openQueue<never>(yield* memoryStorage, {
        handlers: [],
        concurrency: 0,
        maxStoredBytes: 1_000
      })
      // Each word 620 bytes as JSON: the second takes the job past its bound.
      const words = Array.from({ length: 10 }, (_, index) => `${index}`.padEnd(618, "w"))
      assert.deepStrictEqual(
        yield* Effect.flip(queue.submit(Word, words)),
        new JobQueue.JobOverBound({ bytes: 6_200, maxStoredBytes: 1_000 })
      )
      // A later word past the bound for one, of 802 bytes as JSON, is refused for that.
      assert.deepStrictEqual(
        yield* Effect.flip(queue.submit(Word, [...words, "x".repeat(800)])),
        new JobQueue.JobItemOverBound({ position: 10, bytes: 802, maxInputBytes: 700 })
      )
    }).pipe(Effect.scoped))

  it.effect("refuses a job of more items than the queue's most for a submit that asks no bound", () =>
    Effect.gen(function*() {
      const queue = yield* openQueue<never>(yield* memoryStorage, { handlers: [], concurrency: 0 })
      const pages = Array.from({ length: JobQueue.maxItemsOfJob + 1 }, (_, index) => `p${index}`)
      assert.deepStrictEqual(
        yield* Effect.flip(queue.submit(Page, pages)),
        new JobQueue.JobQueueFailed({
          reason: `a job of ${JobQueue.maxItemsOfJob + 1} items cannot hold at most ${JobQueue.maxItemsOfJob}`
        })
      )
    }).pipe(Effect.scoped))

  it.effect("drops what one start adds past the most bytes one start's adds take, given one at a time, for a kind that bounds no input", () =>
    Effect.gen(function*() {
      const Word = JobQueue.makeKind("word", { item: Schema.String, result: Schema.Number, error: Schema.String })
      // Each a mebibyte of letters, a few bytes more as JSON: fifteen fit, and not sixteen.
      const words = Array.from({ length: 64 }, (_, index) => `${index}`.padEnd(2 ** 20, "w"))
      const queue = yield* openQueue(yield* memoryStorage, {
        handlers: [
          JobQueue.handle(
            Word,
            (word, context) =>
              word === "root"
                ? Effect.forEach(words, (each) => context.add([each]), { discard: true }).pipe(Effect.as(word.length))
                : Effect.never
          )
        ],
        concurrency: 1
      })
      const job = yield* queue.submit(Word, ["root"])
      const [ended] = yield* queue.events(Word, job).pipe(
        Stream.filter((event) => event._tag === "ItemEnded"),
        Stream.take(1),
        Stream.runCollect,
        Effect.timeout("10 seconds")
      )
      assert.deepStrictEqual(
        ended?._tag === "ItemEnded" ? [ended.added, ended.dropped] : [],
        [Math.floor(JobQueue.maxAddBytesPerItem / Buffer.byteLength(JSON.stringify(words[0]))), 49]
      )
      const summary = yield* queue.cancel(job)
      assert.strictEqual(summary.items.total, 16)
    }).pipe(Effect.scoped))

  it.effect("keeps the outcome of an item whose adds the database refuses for good, each it does not hold counted as dropped", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const pages = Array.from({ length: 30 }, (_, index) => `${index}`.padEnd(20_000, "x"))
      // No page more than the database holds and a few, as the first page
      // ends: room for its outcome and its event, and not for its adds,
      // which no floor reads the room for.
      const capped = Effect.gen(function*() {
        const [counted] = yield* storage.sql<{ readonly pages: number }>`SELECT page_count AS pages
          FROM pragma_page_count()`
        yield* storage.sql.unsafe(`PRAGMA max_page_count = ${(counted?.pages ?? 0) + 4}`)
      }).pipe(Effect.orDie)
      const queue = yield* openQueue(storage, {
        handlers: [
          JobQueue.handle(Page, (page, context) =>
            page === "a"
              ? capped.pipe(
                // Its own key, and one of them again, which the job holds, or will: neither counted.
                Effect.andThen(context.add([...pages, "a", ...pages.slice(0, 1)])),
                Effect.as(page.length)
              )
              : Effect.succeed(page.length))
        ],
        concurrency: 1
      })
      const job = yield* queue.submit(Page, ["a"])
      assert.deepStrictEqual(yield* firstEnded(queue, job), [[0, 0, 30]])
      yield* storage.sql.unsafe("PRAGMA max_page_count = 1073741823")
      yield* eventsOf(queue, job)
      assert.deepStrictEqual((yield* itemsOf(queue, job)).map((item) => [item.input, item.status, item.outcome]), [
        ["a", "succeeded", { _tag: "Succeeded", result: 1 }]
      ])
      assert.strictEqual((yield* storedOf(storage, job))?.dropped, 30)
    }).pipe(Effect.scoped))

  it.effect("keeps a key well formed, so that the queue and the database tell the same keys apart", () =>
    Effect.gen(function*() {
      // Two keys that differ by a lone surrogate alone, which UTF-8 writes
      // as the same replacement character.
      const high = `a${String.fromCharCode(0xd800)}`
      const other = `a${String.fromCharCode(0xdbff)}`
      const queue = yield* openQueue(yield* memoryStorage, {
        handlers: [linking(graph({ [high]: [other, "b"] }))],
        concurrency: 1
      })
      assert.deepStrictEqual(
        yield* Effect.flip(queue.submit(Page, [high, other])),
        new JobQueue.JobQueueFailed({ reason: "item 1 has the key of item 0" })
      )
      const job = yield* queue.submit(Page, [high])
      const events = yield* eventsOf(queue, job)
      assert.deepStrictEqual(countsOf(events), [[0, 1, 0]])
      assert.deepStrictEqual((yield* itemsOf(queue, job)).map((item) => [item.input, item.status]), [
        [high, "succeeded"],
        ["b", "succeeded"]
      ])
    }).pipe(Effect.scoped))

  it.live("looks up each key an add holds alone, through the index of keys, by its job and the key, and its job's next position through the index of its items", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // The queue's own statements for an add's keys and for its job's next
      // position, each asked again of SQLite for its plan, and how many
      // values each of the first binds.
      const plans: Array<ReadonlyArray<{ readonly detail?: unknown }>> = []
      const nextPlans: Array<ReadonlyArray<{ readonly detail?: unknown }>> = []
      const bound: Array<number> = []
      const sql = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const [strings, ...values] = args
          const start = Array.isArray(strings) ? strings[0]?.trimStart() : undefined
          const keys = start?.startsWith("SELECT key FROM job_item_inputs") === true
          const next = start?.startsWith("SELECT bounded, max_items") === true
          if (Array.isArray(strings) && (keys || next)) {
            const asked: Array<string> = Array.from(strings)
            asked[0] = `EXPLAIN QUERY PLAN ${asked[0] ?? ""}`
            const explained = Object.assign(asked, { raw: [...asked] })
            const plan: unknown = Reflect.apply(target, self, [explained, ...values])
            const statement: unknown = Reflect.apply(target, self, args)
            if (Effect.isEffect(plan) && Effect.isEffect(statement)) {
              if (keys) bound.push(values.length)
              return Effect.tap(
                plan,
                (rows) => Effect.sync(() => (keys ? plans : nextPlans).push(Array.isArray(rows) ? rows : []))
              ).pipe(Effect.andThen(statement))
            }
          }
          return Reflect.apply(target, self, args)
        }
      })
      const queue = yield* openQueue({ ...storage, sql }, {
        handlers: [linking(graph({ a: Array.from({ length: 200 }, (_, index) => `p${index}`) }))],
        concurrency: 1
      })
      // A job of many items, so that a scan of them would show in the plan.
      const job = yield* queue.submit(Page, ["a", ...Array.from({ length: 500 }, (_, index) => `q${index}`)])
      yield* eventsOf(queue, job)
      // One statement a key, each binding its job and its key alone, so
      // that none builds a temporary table of keys.
      assert.deepStrictEqual([plans.length, new Set(bound)], [200, new Set([2])])
      for (const plan of plans) {
        assert.deepStrictEqual(
          plan.map((row) => row.detail),
          ["SEARCH job_item_inputs USING COVERING INDEX job_item_inputs_key (job_id=? AND key=?)"]
        )
      }
      // The job's next position, read under the database's lock as the add
      // is written, by a seek of its job's items alone, never a scan of
      // every job's.
      assert.strictEqual(nextPlans.length, 1)
      assert.deepStrictEqual(nextPlans[0]?.map((row) => row.detail), [
        "SEARCH jobs USING INDEX sqlite_autoindex_jobs_1 (id=?)",
        "SCALAR SUBQUERY 1",
        "SEARCH job_items USING COVERING INDEX sqlite_autoindex_job_items_1 (job_id=?)"
      ])
    }).pipe(Effect.scoped))

  it.live(
    "writes no more to the log or the database's pages, for keyed items submitted or added, than it counts",
    () =>
      Effect.gen(function*() {
        for (
          const [length, count] of [[12, 1_000], [600, 1_000], [1_100, 1_000], [3_000, 400], [100_000, 20], [
            2_500_000,
            2
          ]] as const
        ) {
          const pages = Array.from({ length: count }, (_, index) => `${index}`.padEnd(length, "x"))
          // Each page's input, its JSON, with its key, the page itself; and the key's copy in its index.
          const bytes = pages.reduce((sum, page) => sum + Buffer.byteLength(JSON.stringify(page)) + page.length, 0)
          const keyBytes = pages.reduce((sum, page) => sum + Storage.writtenBytesOfKey(page.length), 0)
          const allowed = Storage.writtenBytesOfRows(bytes, count) + keyBytes
          const directory = yield* newStateDirectory
          const { storage, measured, emptyLog, most, logBytes } = yield* measuredStorage(directory)
          const pageCount = storage.sql<{ readonly pages: number }>`SELECT page_count AS pages FROM pragma_page_count()`
            .pipe(Effect.map(([row]) => row?.pages ?? 0), Effect.orDie)
          // A submit of them all, after a first job, so that the tables are there.
          const submitting = yield* openQueue<never>(measured, {
            handlers: [],
            concurrency: 0
          })
          const first = yield* submitting.submit(Page, ["first"])
          yield* emptyLog()
          const before = yield* pageCount
          const submitted = yield* submitting.submit(Page, pages)
          assert.isAtMost(logBytes(), allowed, `the log of a submit, for keys of ${length} bytes`)
          assert.isAtMost(((yield* pageCount) - before) * 4_096, allowed, `the pages of a submit, for ${length}`)
          // Ended, so that the queue that adds runs no item of theirs.
          yield* submitting.cancel(first)
          yield* submitting.cancel(submitted)
          // An add of them all, by the first page of a job of its own, whose
          // end writes its outcome with them.
          const added = pages.map((page) => `added ${page}`)
          const addedBytes = added.reduce((sum, page) => sum + Buffer.byteLength(JSON.stringify(page)) + page.length, 0)
          const outcomeBytes = Buffer.byteLength(JSON.stringify({ _tag: "Succeeded", result: 4 }))
          const adding = yield* openQueue(measured, {
            handlers: [
              JobQueue.handle(Page, (page, context) =>
                page === "root"
                  ? emptyLog().pipe(Effect.andThen(context.add(added)), Effect.as(page.length))
                  : Effect.never)
            ],
            concurrency: 1
          })
          const job = yield* adding.submit(Page, ["root"])
          assert.deepStrictEqual(yield* firstEnded(adding, job), [[0, count, 0]])
          assert.isAtMost(
            most(),
            Storage.writtenBytesOfValue(outcomeBytes) + Storage.writtenBytesOfRows(addedBytes, count) +
              added.reduce((sum, page) => sum + Storage.writtenBytesOfAddedKey(page.length), 0),
            `the log of an add, for keys of ${length} bytes`
          )
          yield* adding.cancel(job)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000
  )

  it.live(
    "writes no more to the log, for keys added among those of a job of many items, than it counts",
    () =>
      Effect.gen(function*() {
        const directory = yield* newStateDirectory
        const { measured, emptyLog, most } = yield* measuredStorage(directory)
        // Keys of 301 bytes, as a long URL's: the job's 8,999 at even numbers,
        // and the 1,000 its first page adds at odd numbers spread among them,
        // so that each falls on a page of the index of keys already filled.
        const held = Array.from({ length: 8_999 }, (_, index) => keyOfNumber(2 * index))
        const added = Array.from({ length: 1_000 }, (_, index) => keyOfNumber(18 * index + 1))
        const queue = yield* openQueue(measured, {
          handlers: [
            JobQueue.handle(Page, (page, context) =>
              page === "root"
                ? emptyLog().pipe(Effect.andThen(context.add(added)), Effect.as(page.length))
                : Effect.never)
          ],
          concurrency: 1
        })
        const job = yield* queue.submit(Page, ["root", ...held])
        assert.deepStrictEqual(yield* firstEnded(queue, job), [[0, 1_000, 0]])
        const addedBytes = added.reduce((sum, page) => sum + Buffer.byteLength(JSON.stringify(page)) + page.length, 0)
        const outcomeBytes = Buffer.byteLength(JSON.stringify({ _tag: "Succeeded", result: 4 }))
        assert.isAtMost(
          most(),
          Storage.writtenBytesOfValue(outcomeBytes) + Storage.writtenBytesOfRows(addedBytes, added.length) +
            added.length * Storage.writtenBytesOfAddedKey(301)
        )
        yield* queue.cancel(job)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.effect("keeps on the file system alone the removal of an item all key, of the floor's bound for one, whatever kinds its Engine runs", () =>
    Effect.gen(function*() {
      // A floor of a gibibyte, of which the file system keeps 64 MiB and the
      // removal alone.
      const floorBytes = 2 ** 30
      // Inputs of up to a megabyte, the floor's figure for a kind that
      // bounds none: one of pages may be all key, and its key's copy in the
      // index of keys is removed with it, by any Engine, as any Engine
      // removes any job: one that runs pages, one that runs a kind without
      // keys, and one that runs none.
      const inputBytes = 1_000_000
      const Word = JobQueue.makeKind("word", { item: Schema.String, result: Schema.Number, error: Schema.String })
      for (
        const [runs, handlers] of [
          ["pages", [linking(graph({}))]],
          ["words", [JobQueue.handle(Word, (word) => Effect.succeed(word.length))]],
          ["none", []]
        ] as const
      ) {
        const storage = yield* memoryStorage
        const { room } = yield* setRoom(storage, { fileSystem: 1_000, database: 1_000_000_000 })
        const queue = yield* openQueue<never>(storage, {
          handlers,
          concurrency: 0,
          floor: yield* floorFor(floorBytes, room, 0, inputBytes)
        })
        const refused = yield* Effect.flip(queue.submit(Page, ["a"]))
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
          ],
          `an Engine that runs ${runs}`
        )
      }
    }).pipe(Effect.scoped))

  it.effect("removes an ended job's item all key at the part of the floor it keeps, though it runs no kind with keys, and not at the part kept without the key's copy", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // A floor of a gibibyte, for inputs of up to 16 MiB, as a Batch's, and
      // an Engine that runs only a kind without keys.
      const floorBytes = 2 ** 30
      const inputBytes = 16 * 2 ** 20
      const Word = JobQueue.makeKind("word", { item: Schema.String, result: Schema.Number, error: Schema.String })
      const { set, room } = yield* setRoom(storage, { fileSystem: 10 * floorBytes, database: 0 })
      const queue = yield* openQueue(storage, {
        handlers: [JobQueue.handle(Word, (word) => Effect.succeed(word.length))],
        concurrency: 0,
        keepEndedFor: "1 minute",
        floor: yield* floorFor(floorBytes, room, 0, inputBytes)
      })
      // A page of 7 MiB, its own key, as a long URL is: 14 MiB with its key,
      // within the floor's figure for one input, and the key's copy in the
      // index of keys besides. Ended, so that it is removed past its time.
      const job = yield* queue.submit(Page, ["u".repeat(7 * 2 ** 20)])
      yield* queue.cancel(job)
      // The part of the floor this Engine keeps, as a submit it refuses for
      // the file system's free space says.
      yield* Ref.set(set, { fileSystem: 1_000, database: 0 })
      const refused = yield* Effect.flip(queue.submit(Word, ["a"]))
      assert.instanceOf(refused, JobQueue.JobNoRoom)
      const itemsLeft = storage.sql<{ readonly items: number; readonly inputs: number }>`SELECT
          (SELECT COUNT(*) FROM job_items WHERE job_id = ${job}) AS items,
          (SELECT COUNT(*) FROM job_item_inputs WHERE job_id = ${job}) AS inputs`.pipe(
        Effect.map(([row]) => [row?.items, row?.inputs]),
        Effect.orDie
      )
      // At the part kept without the key's copy, its removal waits.
      yield* Ref.set(set, {
        fileSystem: Storage.keptOnFileSystem(floorBytes, Storage.writtenBytesOfRemoval(inputBytes + maxSiteBytes)),
        database: 0
      })
      yield* TestClock.adjust(Duration.minutes(2))
      yield* Effect.yieldNow
      assert.deepStrictEqual(yield* itemsLeft, [1, 1])
      // At the part this Engine keeps, the item, its input and its key go.
      yield* Ref.set(set, { fileSystem: refused.keptBytes, database: 0 })
      yield* TestClock.adjust(Duration.minutes(1))
      yield* Effect.yieldNow
      assert.deepStrictEqual(yield* itemsLeft, [0, 0])
    }).pipe(Effect.scoped))

  it.effect(
    "removes a job's items, each key counted in its row and in its index as the index gives it up, writing no more to the log than it counts, its keys in the order of its items or in none",
    () =>
      Effect.gen(function*() {
        // Keys of `length` bytes, each its item's name made long, in the
        // order of the items, or a digest of it, in none of theirs, as a
        // Crawl's URLs are: then each key a removal takes lies on a page of
        // its own in the index of keys. Of the lengths measured, from 16 to
        // 4,000 bytes, 450 wrote the most beyond what a submit writes for a
        // key, on a job of as many items as a job holds.
        for (
          const [length, count, each, order] of [
            [600_000, 4, 1, "items"],
            [1_100, 40, 20, "items"],
            [450, JobQueue.maxItemsOfJob, 20, "none"]
          ] as const
        ) {
          const directory = yield* newStateDirectory
          const LongKeyed = JobQueue.makeKind("long keyed", {
            item: Schema.String,
            result: Schema.Number,
            error: Schema.String
          }, { keyOf: (page) => order === "items" ? page.padEnd(length, "k") : digestOf(page, length) })
          const { measured, emptyLog, most } = yield* measuredStorage(directory)
          const queue = yield* openQueue<never>(measured, {
            handlers: [],
            concurrency: 1,
            keepEndedFor: "30 seconds"
          })
          const job = yield* queue.submit(LongKeyed, Array.from({ length: count }, (_, index) => `${index}`))
          yield* queue.cancel(job)
          yield* emptyLog()
          const steps = yield* removalSteps(
            directory,
            "SELECT COALESCE(SUM(octet_length(key)), 0) FROM job_item_inputs"
          )
          // The rows a removal takes at most, a job's event among them, and
          // within its bytes: a large key alone, each counted in its row and
          // in its index.
          assert.isTrue(steps.every((step) => step <= each * length), JSON.stringify(steps))
          if (each === 1) assert.deepStrictEqual(steps, Array.from({ length: count }, () => length))
          // An item, counted as a removal counts it: its input, its key in
          // its row, and its key's copy in the index.
          const counted = Buffer.byteLength(JSON.stringify(`${count - 1}`)) + length +
            Storage.writtenBytesOfRemovedKey(length)
          assert.isAbove(most(), 0)
          assert.isAtMost(most(), Storage.writtenBytesOfRemoval(each * counted), `keys of ${length} bytes`)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // On a hosted Windows runner it took up to 61.1 s where it passed,
    // and ran past 60 s in three runs of code that passed elsewhere, so there
    // it may take 300 s, about 5 times its slowest green time, as a slow
    // runner takes up to twice a quick one's time for the whole job.
    process.platform === "win32" ? 300_000 : 60_000
  )

  // Skipped on Windows, where it ran past its limit of 120 s alone on a hosted runner; it takes 17 s on Linux. Why it
  // takes that long there is not yet known.
  it.effect.skipIf(process.platform === "win32")(
    "removes the items a job's handlers added among other jobs' rows, with their keys, keeping each transaction within its row and WAL limits",
    () =>
      Effect.gen(function*() {
        // Each page but the last adds the next once a job of 100 words has
        // ended, run by a second Engine on the same database: so that each
        // page's rows, and its event, lie apart from those of the page before
        // it, among the words', as the items and events of jobs that run side
        // by side lie. Then the pages' job is removed, each removal measured:
        // with the words' jobs still kept, as jobs kept longer are; or once
        // they are removed, as jobs that ended sooner are, which leaves the
        // pages that held them underfull. Pages of a kind without keys, small,
        // whose rows each lie on a page of their own; and pages of 1,800 bytes
        // keyed by a digest of 450 bytes, with outcomes of 2,300.
        for (
          const [keyBytes, pageBytes, outcomeBytes, others] of [
            [0, 4, 1, "kept"],
            [0, 4, 1, "removed"],
            [450, 1_800, 2_300, "kept"]
          ] as const
        ) {
          const directory = yield* newStateDirectory
          const pages = 120
          const pageOf = (index: number) => `${index}`.padEnd(pageBytes, "p")
          const outcome = "o".repeat(outcomeBytes)
          const Grown = JobQueue.makeKind(
            "grown",
            { item: Schema.String, result: Schema.String, error: Schema.String },
            keyBytes === 0 ? {} : { keyOf: (page) => digestOf(page, keyBytes) }
          )
          const Word = JobQueue.makeKind("word", { item: Schema.String, result: Schema.Number, error: Schema.String })
          const opened = yield* Deferred.make<JobQueue.JobQueue["Service"]>()
          // Advancing the queue's clock must leave Storage's periodic
          // checkpoint asleep while the test measures the removal.
          const { measured, emptyLog } = yield* measuredStorage(directory).pipe(
            Effect.provide(TestClock.layer({ warningDelay: Duration.infinity }))
          )
          const queue = yield* openQueue(measured, {
            handlers: [
              JobQueue.handle(Grown, (page, context) => {
                const index = Number.parseInt(page)
                return index + 1 === pages ? Effect.succeed(outcome) : Deferred.await(opened).pipe(
                  Effect.flatMap((words) =>
                    words.submit(Word, Array.from({ length: 100 }, (_, word) => `${index} ${word}`)).pipe(
                      Effect.flatMap((wordJob) => Stream.runDrain(words.events(Word, wordJob)))
                    )
                  ),
                  Effect.orDie,
                  Effect.andThen(context.add([pageOf(index + 1)])),
                  Effect.as(outcome)
                )
              })
            ],
            concurrency: 1,
            keepEndedFor: others === "kept" ? "30 seconds" : "90 seconds"
          })
          const job = yield* Effect.scoped(Effect.gen(function*() {
            const words = yield* openQueue(yield* diskStorage(directory), {
              handlers: [JobQueue.handle(Word, (word) => Effect.succeed(word.length))],
              concurrency: 8,
              keepEndedFor: others === "kept" ? "10 minutes" : "30 seconds"
            })
            yield* Deferred.succeed(opened, words)
            const grown = yield* queue.submit(Grown, [pageOf(0)])
            yield* Stream.runDrain(queue.events(Grown, grown))
            return grown
          }))
          const summary = yield* queue.get(job)
          assert.deepStrictEqual([summary.status, summary.items.total, summary.items.succeeded], [
            "completed",
            pages,
            pages
          ])
          if (others === "removed") {
            // The words' last job row can outlive its last item by one
            // commit. Wait for that write before measuring this job.
            const wordsLeft = measured.sql<{ readonly jobs: number }>`SELECT COUNT(*) AS jobs FROM jobs
              WHERE id != ${job}`.pipe(Effect.map(([row]) => row?.jobs ?? 0), Effect.orDie)
            yield* TestClock.adjust(Duration.minutes(1))
            while ((yield* wordsLeft) > 0) yield* Effect.yieldNow
          }
          const steps = yield* removalCounts(directory, job, emptyLog)
          // Every item gone, a few at a time: at most as many as the rows a
          // removal takes, its job's events among them; and their inputs and
          // keys with them.
          assert.isTrue(steps.length >= (2 * pages + 1) / 20, JSON.stringify(steps))
          assert.isTrue(steps.every(({ rows }) => rows <= 20), JSON.stringify(steps))
          // A job's events in transactions of their own, never with items.
          assert.isTrue(steps.every(({ events, items }) => events === 0 || items === 0), JSON.stringify(steps))
          assert.deepStrictEqual(
            yield* measured.sql`SELECT COUNT(*) AS inputs, COUNT(key) AS keys FROM job_item_inputs
              WHERE job_id = ${job}`.pipe(Effect.orDie),
            [{ inputs: 0, keys: 0 }]
          )
          assert.instanceOf(yield* Effect.flip(queue.get(job)), JobQueue.JobNotFound)
          // Reconstruct each transaction's WAL allowance from its removed rows.
          for (const [index, { counted, removedJob, rows, written }] of steps.entries()) {
            const transaction = `keys of ${keyBytes} bytes, words ${others}, transaction ${index}`
            assert.isTrue(rows > 0 || removedJob, `WAL grew without a removal in ${transaction}`)
            assert.isAbove(written, 0, `WAL did not grow in ${transaction}`)
            assert.isAtMost(written, counted, transaction)
          }
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000
  )

  it.effect("waits to remove an ended job's keyed item until the file system holds its key's copy as the index of keys gives it up, not only as a submit writes it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // A floor of a gibibyte, of which a removal leaves 64 MiB to the file
      // system alone, and an Engine that runs no kind.
      const floorBytes = 2 ** 30
      const { set, room } = yield* setRoom(storage, { fileSystem: 10 * floorBytes, database: 0 })
      const queue = yield* openQueue<never>(storage, {
        handlers: [],
        concurrency: 0,
        keepEndedFor: "1 minute",
        floor: yield* floorFor(floorBytes, room, 0, 1_000_000)
      })
      // A page of 450 bytes, its own key, ended without an outcome.
      const page = "u".repeat(450)
      const job = yield* queue.submit(Page, [page])
      yield* queue.cancel(job)
      const itemsLeft = storage.sql<{ readonly items: number }>`SELECT COUNT(*) AS items FROM job_items`.pipe(
        Effect.map(([row]) => row?.items),
        Effect.orDie
      )
      // What its removal writes, counted as a removal counts it, and what
      // it leaves to the file system alone beside it.
      const needed = (keyCopyBytes: number) =>
        Storage.writtenBytesOfRemoval(Buffer.byteLength(JSON.stringify(page)) + page.length + keyCopyBytes) +
        Storage.fileSystemFloorBytes
      // Room for the key's copy as a submit writes it, but not for the pages
      // a removal there writes beside it: the item waits.
      assert.isBelow(
        needed(Storage.writtenBytesOfKey(page.length)),
        needed(Storage.writtenBytesOfRemovedKey(page.length))
      )
      yield* Ref.set(set, { fileSystem: needed(Storage.writtenBytesOfRemovedKey(page.length)) - 1, database: 0 })
      yield* TestClock.adjust(Duration.minutes(2))
      yield* Effect.yieldNow
      assert.strictEqual(yield* itemsLeft, 1)
      // Room for both: it goes.
      yield* Ref.set(set, { fileSystem: needed(Storage.writtenBytesOfRemovedKey(page.length)), database: 0 })
      yield* TestClock.adjust(Duration.minutes(1))
      yield* Effect.yieldNow
      assert.strictEqual(yield* itemsLeft, 0)
    }).pipe(Effect.scoped))

  it.effect("waits to remove an ended job's events, then its added item, until the file system holds their rows apart from those before them, each in transactions of their own", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 2 ** 30
      const { set, room } = yield* setRoom(storage, { fileSystem: 10 * floorBytes, database: 0 })
      const Word = JobQueue.makeKind("word", { item: Schema.String, result: Schema.Number, error: Schema.String })
      const opened = yield* Deferred.make<JobQueue.JobQueue["Service"]>()
      // Each page ends once a job of a word has ended, and `a` then adds
      // `b`: the job of `a`'s word has its rows between theirs, and the job of
      // `b`'s word its events between their events.
      const queue = yield* openQueue(storage, {
        handlers: [
          JobQueue.handle(Page, (page, context) =>
            Deferred.await(opened).pipe(
              Effect.flatMap((running) =>
                running.submit(Word, [page]).pipe(
                  Effect.flatMap((wordJob) => Stream.runDrain(running.events(Word, wordJob)))
                )
              ),
              Effect.orDie,
              Effect.andThen(page === "a" ? context.add(["b"]) : Effect.void),
              Effect.as(1)
            )),
          JobQueue.handle(Word, (word) => Effect.succeed(word.length))
        ],
        concurrency: 2,
        keepEndedFor: "1 minute",
        floor: yield* floorFor(floorBytes, room, 0, 1_000_000)
      })
      yield* Deferred.succeed(opened, queue)
      const job = yield* queue.submit(Page, ["a"])
      yield* eventsOf(queue, job)
      const left = storage.sql<{ readonly items: number; readonly events: number }>`SELECT
          (SELECT COUNT(*) FROM job_items WHERE job_id = ${job}) AS items,
          (SELECT COUNT(*) FROM job_events WHERE job_id = ${job}) AS events`.pipe(
        Effect.map(([row]) => ({ items: row?.items, events: row?.events })),
        Effect.orDie
      )
      const { events } = yield* left
      // What a removal writes, counted as it counts it, of `items` items
      // with `apart` rows apart, and what it leaves to the file system
      // alone beside it: of the job's events alone, `b`'s apart from `a`'s;
      // then of both items, `b`'s two rows each apart from `a`'s.
      const item = Buffer.byteLength(JSON.stringify("a")) +
        Buffer.byteLength(JSON.stringify({ _tag: "Succeeded", result: 1 })) + 1 + Storage.writtenBytesOfRemovedKey(1)
      const needed = (items: number, apart: number) =>
        Storage.writtenBytesOfRemoval(items * item + apart * Storage.writtenBytesOfApartRow) +
        Storage.fileSystemFloorBytes
      // Room for the events, but not for the page their event apart
      // changes: nothing goes.
      yield* Ref.set(set, { fileSystem: needed(0, 1) - 1, database: 0 })
      yield* TestClock.adjust(Duration.minutes(2))
      yield* Effect.yieldNow
      assert.deepStrictEqual(yield* left, { items: 2, events })
      // Room for that page too: the events go, alone, and the items wait,
      // as they would beside them.
      yield* Ref.set(set, { fileSystem: needed(0, 1), database: 0 })
      yield* TestClock.adjust(Duration.minutes(1))
      yield* Effect.yieldNow
      assert.deepStrictEqual(yield* left, { items: 2, events: 0 })
      // Room for the two items, but not for the pages their rows apart
      // change: they wait.
      yield* Ref.set(set, { fileSystem: needed(2, 2) - 1, database: 0 })
      yield* TestClock.adjust(Duration.minutes(1))
      yield* Effect.yieldNow
      assert.deepStrictEqual(yield* left, { items: 2, events: 0 })
      // Room for those pages too: they go.
      yield* Ref.set(set, { fileSystem: needed(2, 2), database: 0 })
      yield* TestClock.adjust(Duration.minutes(1))
      yield* Effect.yieldNow
      assert.deepStrictEqual(yield* left, { items: 0, events: 0 })
    }).pipe(Effect.scoped))

  it.effect("removes an ended job at the part of the floor kept for one removal, though its last events and its first item, of an outcome at its kind's bound, need more together than that part held before it counted a job's events apart", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 2 ** 30
      const { set, room } = yield* setRoom(storage, { fileSystem: 10 * floorBytes, database: 0 })
      // Pages each its own key, of outcomes of up to 2 MB.
      const outcomeBytes = 2_000_000
      const Large = JobQueue.makeKind("large", { item: Schema.String, result: Schema.String, error: Schema.String }, {
        keyOf: (page) => page,
        maxOutcomeBytes: outcomeBytes
      })
      const Word = JobQueue.makeKind("word", { item: Schema.String, result: Schema.Number, error: Schema.String })
      // `a`'s outcome takes all its kind's bound.
      const result = "o".repeat(outcomeBytes - Buffer.byteLength(JSON.stringify({ _tag: "Succeeded", result: "" })))
      const opened = yield* Deferred.make<JobQueue.JobQueue["Service"]>()
      // Each page ends once a job of a word has ended, and `a` then adds
      // `b`: the job of `b`'s word has its events between theirs.
      const queue = yield* openQueue(storage, {
        handlers: [
          JobQueue.handle(Large, (page, context) =>
            Deferred.await(opened).pipe(
              Effect.flatMap((running) =>
                running.submit(Word, [page]).pipe(
                  Effect.flatMap((wordJob) => Stream.runDrain(running.events(Word, wordJob)))
                )
              ),
              Effect.orDie,
              Effect.andThen(page === "a" ? context.add(["b"]) : Effect.void),
              Effect.as(page === "a" ? result : page)
            )),
          JobQueue.handle(Word, (word) => Effect.succeed(word.length))
        ],
        concurrency: 2,
        keepEndedFor: "1 minute",
        // The floor's figure for one input, which `a` and its key take.
        floor: yield* floorFor(floorBytes, room, 0, 4)
      })
      yield* Deferred.succeed(opened, queue)
      const job = yield* queue.submit(Large, ["a"])
      yield* Stream.runDrain(queue.events(Large, job))
      // The part of the floor kept for one removal, as a submit it refuses
      // for the file system's free space says, and nothing beside it.
      yield* Ref.set(set, { fileSystem: 1_000, database: 0 })
      const refused = yield* Effect.flip(queue.submit(Word, ["c"]))
      assert.instanceOf(refused, JobQueue.JobNoRoom)
      yield* Ref.set(set, { fileSystem: refused.keptBytes, database: 0 })
      const left = storage.sql<{ readonly rows: number }>`SELECT
          (SELECT COUNT(*) FROM job_items WHERE job_id = ${job})
            + (SELECT COUNT(*) FROM job_events WHERE job_id = ${job})
            + (SELECT COUNT(*) FROM jobs WHERE id = ${job}) AS rows`.pipe(
        Effect.map(([row]) => row?.rows),
        Effect.orDie
      )
      // Past its time, all of it goes, a transaction at a time.
      yield* TestClock.adjust(Duration.minutes(2))
      for (let pass = 0; pass < 5 && (yield* left) !== 0; pass++) {
        yield* TestClock.adjust(Duration.minutes(1))
        yield* Effect.yieldNow
      }
      assert.strictEqual(yield* left, 0)
    }).pipe(Effect.scoped))

  it.effect("removes an ended job at the part of the floor kept for one removal, its events apart within it, when one item's figure is smaller than a transaction of events apart takes", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 2 ** 30
      const { set, room } = yield* setRoom(storage, { fileSystem: 10 * floorBytes, database: 0 })
      const Word = JobQueue.makeKind("word", { item: Schema.String, result: Schema.Number, error: Schema.String })
      const opened = yield* Deferred.make<JobQueue.JobQueue["Service"]>()
      // Each page ends once a job of a word has ended, `a` then adding `b`
      // and `b` adding `c`: the jobs of the words have their events between
      // the pages' events.
      const queue = yield* openQueue(storage, {
        handlers: [
          JobQueue.handle(Page, (page, context) =>
            Deferred.await(opened).pipe(
              Effect.flatMap((running) =>
                running.submit(Word, [page]).pipe(
                  Effect.flatMap((wordJob) => Stream.runDrain(running.events(Word, wordJob)))
                )
              ),
              Effect.orDie,
              Effect.andThen(page === "a" ? context.add(["b"]) : page === "b" ? context.add(["c"]) : Effect.void),
              Effect.as(1)
            )),
          JobQueue.handle(Word, (word) => Effect.succeed(word.length))
        ],
        concurrency: 2,
        keepEndedFor: "1 minute",
        // A floor whose figure for one item is a one-letter page's: no
        // outcome, and an input of four bytes, which a page and its key take.
        floor: yield* floorFor(floorBytes, room, 0, 4)
      })
      yield* Deferred.succeed(opened, queue)
      const job = yield* queue.submit(Page, ["a"])
      yield* eventsOf(queue, job)
      // Its events lie apart from one another, more of them than the figure
      // for one item holds.
      const eventIds = (yield* storage.sql<{ readonly id: number }>`SELECT rowid AS id FROM job_events
        WHERE job_id = ${job} ORDER BY rowid`.pipe(Effect.orDie)).map(({ id }) => id)
      const apart = eventIds.filter((id, index) => index > 0 && !follows(id, eventIds[index - 1] ?? null)).length
      const itemFigure = maxSiteBytes + 4 + Storage.writtenBytesOfRemovedKey(4)
      assert.isAbove(apart * Storage.writtenBytesOfApartRow, itemFigure)
      yield* Ref.set(set, { fileSystem: 1_000, database: 0 })
      const refused = yield* Effect.flip(queue.submit(Word, ["z"]))
      assert.instanceOf(refused, JobQueue.JobNoRoom)
      yield* Ref.set(set, { fileSystem: refused.keptBytes, database: 0 })
      const left = storage.sql<{ readonly rows: number }>`SELECT
          (SELECT COUNT(*) FROM job_items WHERE job_id = ${job})
            + (SELECT COUNT(*) FROM job_events WHERE job_id = ${job})
            + (SELECT COUNT(*) FROM jobs WHERE id = ${job}) AS rows`.pipe(
        Effect.map(([row]) => row?.rows),
        Effect.orDie
      )
      // Past its time, all of it goes, its events in a transaction whose
      // rows apart the part kept for one removal counts.
      yield* TestClock.adjust(Duration.minutes(2))
      for (let pass = 0; pass < 5 && (yield* left) !== 0; pass++) {
        yield* TestClock.adjust(Duration.minutes(1))
        yield* Effect.yieldNow
      }
      assert.strictEqual(yield* left, 0)
    }).pipe(Effect.scoped))

  it.effect("removes an ended job at the part of the floor kept for one removal, its items' transactions within it, when one item's figure is smaller than the bytes a transaction takes", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 2 ** 30
      const { set, room } = yield* setRoom(storage, { fileSystem: 10 * floorBytes, database: 0 })
      // A floor whose figure for one item is a small page's: no outcome, and
      // an input of four bytes, which a page of one letter and its key take.
      const queue = yield* openQueue<never>(storage, {
        handlers: [],
        concurrency: 0,
        keepEndedFor: "1 minute",
        floor: yield* floorFor(floorBytes, room, 0, 4)
      })
      // Twenty pages, as many as a transaction takes, ended without an
      // outcome: together more than the part kept for one removal counts.
      const pages = Array.from({ length: 20 }, (_, index) => String.fromCharCode(97 + index))
      const job = yield* queue.submit(Page, pages)
      yield* queue.cancel(job)
      const page = Buffer.byteLength(JSON.stringify("a")) + 1 + Storage.writtenBytesOfRemovedKey(1)
      const figure = maxSiteBytes + 4 + Storage.writtenBytesOfRemovedKey(4) + eventsApartBytes
      assert.isAbove(pages.length * page, figure)
      yield* Ref.set(set, { fileSystem: 1_000, database: 0 })
      const refused = yield* Effect.flip(queue.submit(Page, ["z"]))
      assert.instanceOf(refused, JobQueue.JobNoRoom)
      assert.strictEqual(
        refused.keptBytes,
        Storage.keptOnFileSystem(floorBytes, Storage.writtenBytesOfRemoval(figure))
      )
      yield* Ref.set(set, { fileSystem: refused.keptBytes, database: 0 })
      const left = storage.sql<{ readonly rows: number }>`SELECT
          (SELECT COUNT(*) FROM job_items WHERE job_id = ${job})
            + (SELECT COUNT(*) FROM jobs WHERE id = ${job}) AS rows`.pipe(
        Effect.map(([row]) => row?.rows),
        Effect.orDie
      )
      yield* TestClock.adjust(Duration.minutes(2))
      for (let pass = 0; pass < 5 && (yield* left) !== 0; pass++) {
        yield* TestClock.adjust(Duration.minutes(1))
        yield* Effect.yieldNow
      }
      assert.strictEqual(yield* left, 0)
    }).pipe(Effect.scoped))

  it.effect("removes a submitted job's items at the room their bytes count, their rows lying together", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 2 ** 30
      const { set, room } = yield* setRoom(storage, { fileSystem: 10 * floorBytes, database: 0 })
      const queue = yield* openQueue<never>(storage, {
        handlers: [],
        concurrency: 0,
        keepEndedFor: "1 minute",
        floor: yield* floorFor(floorBytes, room, 0, 1_000_000)
      })
      const job = yield* queue.submit(Page, ["a", "b"])
      yield* queue.cancel(job)
      const itemsLeft = storage.sql<{ readonly items: number }>`SELECT COUNT(*) AS items FROM job_items`.pipe(
        Effect.map(([row]) => row?.items),
        Effect.orDie
      )
      // What removing both writes, each its input, its key and its key's
      // copy, and no row apart; and what it leaves to the file system alone.
      const item = Buffer.byteLength(JSON.stringify("a")) + 1 + Storage.writtenBytesOfRemovedKey(1)
      const needed = Storage.writtenBytesOfRemoval(2 * item) + Storage.fileSystemFloorBytes
      yield* Ref.set(set, { fileSystem: needed - 1, database: 0 })
      yield* TestClock.adjust(Duration.minutes(2))
      yield* Effect.yieldNow
      assert.strictEqual(yield* itemsLeft, 2)
      yield* Ref.set(set, { fileSystem: needed, database: 0 })
      yield* TestClock.adjust(Duration.minutes(1))
      yield* Effect.yieldNow
      assert.strictEqual(yield* itemsLeft, 0)
    }).pipe(Effect.scoped))
})

layer(NodeServices.layer, { excludeTestServices: true })("JobQueue, a job that grows on two Engines", (it) => {
  it.effect("adds an item of a key once between two Engines on one database on disk", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const nodes = Array.from({ length: 30 }, (_, index) => `n${index}`)
      const leaves = Array.from({ length: 30 }, (_, index) => `x${index}`)
      // Every page of the root's links links to every leaf, so that both
      // Engines end pages that add the same keys.
      const links = (page: string) => page === "root" ? nodes : page.startsWith("n") ? leaves : []
      const ran = yield* Ref.make<ReadonlyArray<string>>([])
      const engine = (name: string) =>
        Effect.gen(function*() {
          return yield* openQueue(yield* diskStorage(directory), {
            handlers: [
              JobQueue.handle(Page, (page, context) =>
                Ref.update(ran, (engines) => [...engines, name]).pipe(
                  // Long enough that the other Engine, which looks at the
                  // database each second, takes pages too.
                  Effect.andThen(page.startsWith("n") ? Effect.sleep("300 millis") : Effect.void),
                  Effect.andThen(context.add(links(page))),
                  Effect.as(page.length)
                ))
            ],
            concurrency: 4
          })
        })
      const first = yield* engine("first")
      yield* engine("second")
      const job = yield* first.submit(Page, ["root"])
      const events = yield* Stream.runCollect(first.events(Page, job)).pipe(Effect.timeout("30 seconds"))
      const items = yield* itemsOf(first, job)
      assert.deepStrictEqual(
        items.map((item) => item.input).toSorted(),
        ["root", ...nodes, ...leaves].toSorted()
      )
      assert.isTrue(items.every((item) => item.status === "succeeded" && item.attempts === 1))
      const added = countsOf(events).reduce((sum, [, count]) => sum + (count ?? 0), 0)
      assert.strictEqual(added, nodes.length + leaves.length)
      const engines = new Set(yield* Ref.get(ran))
      assert.deepStrictEqual([...engines].toSorted(), ["first", "second"])
    }).pipe(Effect.scoped), 60_000)

  it.effect(
    "adds nothing for a start that ends after another Engine cancelled its job, before its own Engine has seen the cancel",
    () =>
      Effect.gen(function*() {
        const directory = yield* newStateDirectory
        const added = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const returned = yield* Deferred.make<void>()
        const { storage, renewed } = yield* renewalsSeen(yield* diskStorage(directory))
        // A lease long enough that its Engine, which renews it as the start
        // begins and then every third of it, does not look again before the
        // start ends. The start goes on only once that first renewal is
        // written, so that the cancel comes after it: one before it would
        // stop the start at once, and the start would never end.
        const running = yield* openQueue(storage, {
          handlers: [
            JobQueue.handle(Page, (page, context): Effect.Effect<number> =>
              page === "held"
                ? context.add(["from held"]).pipe(
                  Effect.andThen(Deferred.await(renewed)),
                  Effect.andThen(Deferred.succeed(added, undefined)),
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(Deferred.succeed(returned, undefined)),
                  Effect.as(page.length)
                )
                : Effect.succeed(page.length))
          ],
          concurrency: 1,
          lease: "1 minute"
        })
        const cancelling = yield* openQueue<never>(yield* diskStorage(directory), { handlers: [], concurrency: 0 })
        const job = yield* running.submit(Page, ["held"])
        yield* Deferred.await(added)
        yield* cancelling.cancel(job)
        yield* Deferred.succeed(release, undefined)
        // The start returned, so its Engine did not stop it: it had not seen
        // the cancel. Its Engine runs one item at a time, so the next job's
        // item starts only once that start's end has been tried.
        yield* Deferred.await(returned)
        const next = yield* running.submit(Page, ["next"])
        yield* eventsOf(running, next)

        assert.deepStrictEqual(
          (yield* itemsOf(running, job)).map((item) => [item.input, item.status]),
          [["held", "cancelled"]]
        )
        assert.deepStrictEqual((yield* eventsOf(running, job)).map((event) => event._tag), ["JobEnded"])
        assert.strictEqual((yield* running.get(job)).status, "cancelled")
      }).pipe(Effect.scoped),
    60_000
  )
})
