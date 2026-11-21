// SPDX-License-Identifier: AGPL-3.0-only
import { defaultJobRetentionMs, JobId, JobStatus } from "@xrio/contract"
import {
  Cause,
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  PubSub,
  Schema,
  Semaphore,
  Stream
} from "effect"
import { SqlError } from "effect/sql/SqlError"
import type * as Statement from "effect/sql/Statement"
import { randomUUID } from "node:crypto"
import { Site } from "./Site.ts"
import { reasonOf, sqliteCodeOf, Storage } from "./Storage.ts"

export { JobId, JobStatus }

/** No job has this id, or none of the kind asked for. */
export class JobNotFound extends Schema.TaggedError<JobNotFound>()("JobNotFound", {
  job: Schema.String
}) {}

/**
 * The queue could not do what was asked: its storage failed, an item or
 * outcome could not be written or read as its kind's schemas say, or a range
 * of items it was asked for is not one.
 */
export class JobQueueFailed extends Schema.TaggedError<JobQueueFailed>()("JobQueueFailed", {
  reason: Schema.String,
  /**
   * SQLite's result code, when the database refused a statement, such as 13
   * for a full disk: an extended code carries its primary one in its low byte.
   */
  sqliteCode: Schema.optionalKey(Schema.Int)
}) {}

/**
 * How an item ended: with its kind's result or error, or abandoned by the
 * queue, which gives the reason: its handler died with a defect, its input no
 * longer reads as its kind's item, its outcome could not be encoded or the
 * database refused to write it, or its lease ran out each of the
 * `maxAttempts` times it started.
 */
export type ItemOutcome<Result, Failure> =
  | { readonly _tag: "Succeeded"; readonly result: Result }
  | { readonly _tag: "Failed"; readonly error: Failure }
  | { readonly _tag: "Abandoned"; readonly reason: string }

/**
 * A kind of job, such as Batch: a name, unique among kinds, and the schemas
 * of its items, of what an item gives when it succeeds, and of its errors.
 * Items and outcomes are kept as JSON, so each schema needs a JSON form,
 * which Effect derives for most schemas. A job's items, outcomes and events
 * are read only as its own kind. A kind whose items each load a Site, as a
 * Batch's pages do, names each item's Site, so that the queue can start
 * them as their Sites' politeness limits allow ({@link SiteGate}).
 */
export interface JobKind<Item, Result, Failure> {
  readonly name: string
  /** @internal Items as they are kept. */
  readonly itemJson: Schema.Codec<Item, string>
  /** @internal Outcomes as they are kept. */
  readonly outcomeJson: Schema.Codec<ItemOutcome<Result, Failure>, string>
  /** @internal The Site an item loads, kept beside it. */
  readonly siteOf: ((item: Item) => Site) | undefined
}

/**
 * Defines a kind of job: its name, the schemas of its items, results and
 * errors, and, for items that each load a Site, how to find an item's Site.
 */
export const makeKind = <Item, ItemEncoded, Result, ResultEncoded, Failure, FailureEncoded>(
  name: string,
  schemas: {
    readonly item: Schema.Codec<Item, ItemEncoded>
    readonly result: Schema.Codec<Result, ResultEncoded>
    readonly error: Schema.Codec<Failure, FailureEncoded>
  },
  options: { readonly siteOf?: (item: Item) => Site } = {}
): JobKind<Item, Result, Failure> => ({
  name,
  siteOf: options.siteOf,
  itemJson: Schema.fromJsonString(Schema.toCodecJson(schemas.item)),
  outcomeJson: Schema.fromJsonString(Schema.toCodecJson(Schema.Union([
    Schema.TaggedStruct("Succeeded", { result: schemas.result }),
    Schema.TaggedStruct("Failed", { error: schemas.error }),
    Schema.TaggedStruct("Abandoned", { reason: Schema.String })
  ])))
})

const EndedItemStatus = Schema.Literals(["succeeded", "failed", "abandoned"])

const ItemStatusSchema = Schema.Literals(["queued", "running", "cancelled", ...EndedItemStatus.literals])

/** Where an item is: waiting, running under a lease, ended with an outcome, or cancelled. */
export type ItemStatus = typeof ItemStatusSchema.Type

/** A job and how many of its items are where. */
export interface JobSummary {
  readonly id: JobId
  readonly kind: string
  readonly status: JobStatus
  readonly submittedAt: DateTime.Utc
  readonly endedAt: DateTime.Utc | undefined
  /**
   * When the queue stops finding it, once it has ended: `keepEndedFor`
   * after it ended, as the Engine that ended it was set, or sooner by as
   * much as the clock of another Engine on the same database is ahead,
   * since that Engine then removes it sooner. It is removed within a minute
   * after.
   */
  readonly expiresAt: DateTime.Utc | undefined
  readonly items: { readonly total: number } & { readonly [Status in ItemStatus]: number }
}

/** One item of a job: its position in the job, from 0, its input, and, once it ended, its outcome. */
export interface ItemState<Item, Result, Failure> {
  readonly position: number
  readonly input: Item
  readonly status: ItemStatus
  /**
   * How many of its starts count toward `maxAttempts`: a start that its
   * Engine handed back on closing does not, so two starts can share a number.
   */
  readonly attempts: number
  /** Set once it succeeded, failed or was abandoned; a cancelled item has none. */
  readonly outcome: ItemOutcome<Result, Failure> | undefined
}

/** Which of a job's items to read: at most `limit` of them, after the position `after`, from the first without it. */
export interface ItemRange {
  readonly after?: number | undefined
  readonly limit: number
}

/** A part of a job's items, and while more follow, the position to read the next part after. */
export interface ItemsPart<Item, Result, Failure> {
  readonly items: ReadonlyArray<ItemState<Item, Result, Failure>>
  readonly next?: number
}

/**
 * A step in a job's progress, numbered from 1 within the job, so that a
 * follower can go on after the last one it saw. A job ends with exactly one
 * `JobEnded`; items that a cancel stopped have no `ItemEnded`.
 */
export type JobEvent<Result, Failure> =
  | {
    readonly _tag: "ItemEnded"
    readonly sequence: number
    readonly position: number
    readonly outcome: ItemOutcome<Result, Failure>
  }
  | { readonly _tag: "JobEnded"; readonly sequence: number; readonly status: Exclude<JobStatus, "running"> }

/**
 * The Engine's durable queue of jobs, such as Batch and Crawl: long
 * operations, made of items, that survive the Engine stopping. An Engine runs
 * each item under a lease that it renews while the item runs; when an Engine
 * stops without ending an item, its lease runs out and an Engine takes the
 * item up again. An item may therefore start more than once, but its outcome
 * is recorded once: only the holder of its current lease can record it, or,
 * once that lease ran out, the Engine that abandons it.
 *
 * Several Engines may share one database: the followers and idle item loops
 * of each learn of what the others change within about a second, and of
 * what it changes itself at once.
 */
export class JobQueue extends Context.Service<JobQueue, {
  /** Queues a job of `kind` with `items`, in order, and gives its id at once. */
  readonly submit: <Item, Result, Failure>(
    kind: JobKind<Item, Result, Failure>,
    items: ReadonlyArray<Item>
  ) => Effect.Effect<JobId, JobQueueFailed>
  /** A job, of any kind. */
  readonly get: (job: JobId) => Effect.Effect<JobSummary, JobNotFound | JobQueueFailed>
  /** Every job, of any kind, oldest first. */
  readonly list: Effect.Effect<ReadonlyArray<JobSummary>, JobQueueFailed>
  /**
   * A part of a job's items, in order, with the outcome of each that ended:
   * at most `range.limit` of them after the position `range.after`, from the
   * first without it, and while more follow, the position to read the next
   * part after. Only the items given are read and decoded, so that a reader
   * of a job of many large outcomes holds no more of them than it asks for.
   * A limit that is not a whole number above 0 fails with `JobQueueFailed`.
   */
  readonly items: <Item, Result, Failure>(
    kind: JobKind<Item, Result, Failure>,
    job: JobId,
    range: ItemRange
  ) => Effect.Effect<ItemsPart<Item, Result, Failure>, JobNotFound | JobQueueFailed>
  /**
   * A job's items' inputs, in order, without their outcomes: for a reader
   * that needs only what each item was, such as a follower of its events.
   */
  readonly inputs: <Item, Result, Failure>(
    kind: JobKind<Item, Result, Failure>,
    job: JobId
  ) => Effect.Effect<ReadonlyArray<Item>, JobNotFound | JobQueueFailed>
  /**
   * A job's progress events after the one numbered `after` (from the first
   * without it): those already recorded, then each as it happens, until the
   * job ends.
   */
  readonly events: <Item, Result, Failure>(
    kind: JobKind<Item, Result, Failure>,
    job: JobId,
    options?: { readonly after?: number }
  ) => Stream.Stream<JobEvent<Result, Failure>, JobNotFound | JobQueueFailed>
  /**
   * Cancels a job, of any kind: its items that have not started never will,
   * and those that ended keep their outcomes. Its items running in this
   * Engine stop at once; in another Engine, at that Engine's next renewal of
   * their leases. A job that already ended is left as it is.
   */
  readonly cancel: (job: JobId) => Effect.Effect<void, JobNotFound | JobQueueFailed>
}>()("xrio/engine/JobQueue") {}

/**
 * What a handler fails with to hand its item back to the queue, which starts
 * it again later without counting this start: for an item that cannot run
 * yet, such as a page whose Site its errors or `Retry-After` hold. The
 * item's Site, which its kind names, keeps it in the queue until the Site
 * can take a request ({@link SiteGate}), so only a kind that names its Sites,
 * in a queue given the gate, hands an item back.
 */
export class HandBack extends Schema.TaggedError<HandBack>()("HandBack", {}) {}

const isHandBack = (error: unknown): error is HandBack => error instanceof HandBack

/** Which item of which job a handler is running. */
export interface ItemContext {
  readonly job: JobId
  readonly position: number
  /**
   * Which of the item's starts this is, counting as `maxAttempts` does: a
   * start that was handed back, by its Engine on closing or by its handler,
   * is not counted, so the next start has the same number.
   */
  readonly attempt: number
}

/** What an Engine runs for each item of one kind of job. */
export interface JobHandler<R> {
  readonly kind: string
  /** @internal Runs a kept item and gives its outcome as it is kept, or none when its handler hands it back. */
  readonly run: (input: string, context: ItemContext) => Effect.Effect<Option.Option<EndedItem>, never, R>
  /**
   * @internal The Site of a kept item, if its kind names one and its input
   * still reads: for an item kept before its kind named Sites.
   */
  readonly siteOf: (input: string) => Effect.Effect<Site | undefined>
}

interface EndedItem {
  readonly status: typeof EndedItemStatus.Type
  readonly outcome: string
}

// What a defect says, without its stack.
const defectMessage = (defect: unknown) => defect instanceof Error ? defect.message : String(defect)

// An item the queue gave up on, as it is kept. Written directly, since a
// string always encodes: the queue never loses why it gave up.
const abandoned = (reason: string): EndedItem => ({
  status: "abandoned",
  outcome: JSON.stringify({ _tag: "Abandoned", reason })
})

/**
 * Runs each item of `kind` with `run`. Its error ends the item as failed, but
 * for `HandBack`, which returns it to the queue, and a defect abandons it,
 * without starting it again. It is interrupted when its job is cancelled,
 * when its Engine closes the queue, and when its lease was lost, which
 * happens only if its Engine could not renew it in time; an interrupted run
 * records nothing. After its Engine stops, it may run again.
 */
export const handle = <Item, Result, Failure, R>(
  kind: JobKind<Item, Result, Failure>,
  run: (item: Item, context: ItemContext) => Effect.Effect<Result, Failure | HandBack, R>
): JobHandler<R> => {
  const decodeInput = Schema.decodeEffect(kind.itemJson)
  const encodeOutcome = Schema.encodeEffect(kind.outcomeJson)
  const ended = (status: "succeeded" | "failed", outcome: ItemOutcome<Result, Failure>) =>
    encodeOutcome(outcome).pipe(
      Effect.map((encoded): EndedItem => ({ status, outcome: encoded })),
      Effect.catch((error) => Effect.succeed(abandoned(`its outcome cannot be kept: ${error.message}`))),
      Effect.map(Option.some)
    )
  const { siteOf } = kind
  return {
    kind: kind.name,
    siteOf: (input) =>
      siteOf === undefined
        ? Effect.succeed(undefined)
        : decodeInput(input).pipe(Effect.map(siteOf), Effect.catch(() => Effect.succeed(undefined))),
    run: (input, context) =>
      decodeInput(input).pipe(
        Effect.matchEffect({
          onFailure: (error) =>
            Effect.succeed(
              Option.some(abandoned(`its input no longer reads as an item of kind ${kind.name}: ${error.message}`))
            ),
          onSuccess: (item) =>
            run(item, context).pipe(
              Effect.exit,
              Effect.flatMap(Exit.match({
                onSuccess: (result) => ended("succeeded", { _tag: "Succeeded", result }),
                onFailure: (cause) =>
                  Option.match(Cause.findErrorOption(cause), {
                    onSome: (error: Failure | HandBack) =>
                      isHandBack(error)
                        ? Effect.succeed(Option.none())
                        : ended("failed", { _tag: "Failed", error }),
                    onNone: () =>
                      // The reason is kept and shown to whoever reads the
                      // item, so it gives the defect's message alone; the
                      // cause, with its stack, goes to the log.
                      Effect.logWarning("A job's item died", cause).pipe(
                        Effect.as(Option.some(abandoned(`it died: ${defectMessage(Cause.squash(cause))}`)))
                      )
                  })
              }))
            )
        })
      )
  }
}

/**
 * What the queue reads of the politeness limits, so that an item whose Site
 * can take no request now waits in the queue, where it holds none of the
 * places of the items running, and other Sites' items start meanwhile. The
 * limits still decide when each request starts: this only keeps the queue
 * from handing out items that would wait for them.
 */
export interface SiteGate {
  /** How many of a Site's items run at once in this Engine at most: as many as its requests in flight. */
  readonly maxInFlight: number
  /** The least time between two of a Site's items starting in this Engine: as between its requests' starts. */
  readonly intervalMs: number
  /** The Sites whose items wait in the queue for now, each with when they may start again, in milliseconds since the epoch. */
  readonly holds: Effect.Effect<ReadonlyMap<Site, number>>
}

/** How the Engine runs jobs. */
export interface JobQueueOptions<R> {
  /** What runs each kind of job this Engine runs; a job of any other kind waits for an Engine that has its handler. */
  readonly handlers: ReadonlyArray<JobHandler<R>>
  /** How many items run at once, across all jobs. */
  readonly concurrency: number
  /**
   * How long an item's lease lasts unless renewed, which its Engine does
   * every third of it while the item runs: after an Engine stops, its items
   * can start again once their leases run out. 30 seconds by default.
   */
  readonly lease?: Duration.Input
  /**
   * How many times an item may start before the queue abandons it, so that
   * an item that stops its Engine each time it runs does not stop every
   * Engine after it. A start that ended because its Engine closed the queue
   * is not counted. 3 by default.
   */
  readonly maxAttempts?: number
  /**
   * How long a job that this Engine ends is kept, with its items' outcomes
   * and its events: 7 days by default. Then it is no longer found, and any
   * Engine's queue removes it within a minute. A job keeps the time it was
   * given as it ended, which its summary told its client, whatever the
   * setting of another Engine, or of this one later.
   */
  readonly keepEndedFor?: Duration.Input
  /**
   * The politeness limits, for the items of kinds that name their Sites:
   * without them, items start in their order however busy their Sites are.
   */
  readonly sites?: SiteGate
}

const Count = Schema.Natural

const JobRows = Schema.Array(Schema.Struct({ kind: Schema.String, status: JobStatus }))

const SummaryRows = Schema.Array(Schema.Struct({
  id: JobId,
  kind: Schema.String,
  status: JobStatus,
  submitted_at: Schema.DateTimeUtcFromMillis,
  ended_at: Schema.NullOr(Schema.DateTimeUtcFromMillis),
  expires_at: Schema.NullOr(Schema.DateTimeUtcFromMillis),
  total: Count,
  queued: Count,
  running: Count,
  succeeded: Count,
  failed: Count,
  abandoned: Count,
  cancelled: Count
}))

const ItemRows = Schema.Array(Schema.Struct({
  position: Count,
  // Whether any item of the job follows this one, as `EXISTS` gives it.
  more: Schema.Literals([0, 1]),
  input: Schema.String,
  status: ItemStatusSchema,
  attempts: Count,
  outcome: Schema.NullOr(Schema.String)
}))

const InputRows = Schema.Array(Schema.Struct({ input: Schema.String }))

const EventRows = Schema.Array(Schema.Struct({
  sequence: Count,
  type: Schema.Literals(["ItemEnded", "JobEnded"]),
  position: Schema.NullOr(Count),
  outcome: Schema.NullOr(Schema.String),
  job_status: JobStatus
}))

const ClaimRows = Schema.Array(Schema.Struct({
  job_id: JobId,
  position: Count,
  input: Schema.String,
  attempts: Count,
  lease: Schema.NullOr(Schema.String),
  kind: Schema.String,
  site: Schema.NullOr(Site)
}))

const DueRows = Schema.Array(Schema.Struct({ id: JobId }))

const ItemSizeRows = Schema.Array(Schema.Struct({ id: Schema.Int, bytes: Count }))

/**
 * The first of `items`, in order, whose sizes together fit `bytes`, and
 * always the first, however large: the items one transaction removes.
 */
const itemsWithin = (items: ReadonlyArray<{ readonly id: number; readonly bytes: number }>, bytes: number) => {
  const chosen: Array<number> = []
  let total = 0
  for (const item of items) {
    if (chosen.length > 0 && total + item.bytes > bytes) break
    chosen.push(item.id)
    total += item.bytes
  }
  return chosen
}

const NextExpiryRows = Schema.Tuple([Schema.Struct({ next: Schema.NullOr(Schema.Int) })])

const DataVersionRows = Schema.Tuple([Schema.Struct({ data_version: Schema.Int })])

/** An item an Engine holds the lease of. */
interface Claim {
  readonly job: JobId
  readonly position: number
  readonly input: string
  readonly kind: string
  readonly attempt: number
  readonly lease: string
  readonly site: Site | undefined
}

/**
 * What a claim gave: an item, or, when it took none, when it looked and the
 * Sites it kept back, each with when it may start one, so that the idle
 * loop wakes for what this claim refused, however long it took.
 */
type ClaimResult =
  | { readonly _tag: "Claimed"; readonly claim: Claim }
  | { readonly _tag: "NoneReady"; readonly at: number; readonly kept: ReadonlyMap<Site, number> }

// A running item's lease was taken from it: its job was cancelled, or its
// Engine could not renew the lease in time and another Engine took it up.
class LeaseLost extends Schema.TaggedError<LeaseLost>()("LeaseLost", {}) {}

// Lets an uninterruptible region be interrupted again inside it.
type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

// How many events one read of a job's events gives at most: ten, since an
// item's event brings its whole outcome, and ten outcomes are as many as one
// Fetch's results. A reader that starts after a large job has ended, or falls
// behind one, holds no more than that at once: at 500, such a read of a
// Batch's pages could take more memory than the Engine has.
const eventPage = 10

// How often an Engine looks for what other Engines on the same database
// changed: they cannot tell it, as it tells its own followers and item loops.
const recheckEvery = Duration.seconds(1)

// How often an Engine removes the jobs it no longer keeps.
const removeEvery = Duration.minutes(1)

// How many rows, of a job's events, items and its own, one transaction
// removes, and how many bytes of items' inputs and outcomes, but for one
// item, however large, when the rows leave room for one. SQLite runs a
// statement without yielding, so the jobs past their time, which a Batch
// of 10,000 pages with their content makes large, are removed in short
// transactions, between which the Engine's Fetches and item loops take
// their turns. A transaction's time grows with the bytes it removes, which
// `secure_delete` overwrites, so both are bounded. Measured on an Apple M4
// Pro: a job of 1,000 pages of 200 KB each held the thread 592 to 1,221 ms
// in one transaction, 199 to 238 ms in transactions of 100 rows and 18 to
// 22 ms in transactions of 20; a job of 60 pages of 5 MB each, 919 to 1,044
// ms in one transaction and 340 to 396 ms in transactions of 20 rows. Under
// 2 MB as well, the first held 11 to 14 ms, nine pages at a time, and the
// second 17 to 20 ms, a page at a time, but for one run's 233 ms at a load
// average of 17.
const removePerTransaction = 20
const removeBytesPerTransaction = 2_000_000

// Waits for `job` to be cancelled in this Engine, as `cancelled` tells.
const cancellationOf = (cancelled: PubSub.Subscription<JobId>, job: JobId) =>
  Effect.gen(function*() {
    while ((yield* PubSub.take(cancelled)) !== job) {
      // Another job's.
    }
  })

const storageFailed = (error: SqlError, reason = reasonOf(error)) => {
  const sqliteCode = sqliteCodeOf(error)
  return new JobQueueFailed(sqliteCode === undefined ? { reason } : { reason, sqliteCode })
}

// SQLite's primary result codes of the refusals an item's outcome would most
// likely meet again at each of its few starts, each start running its handler
// again, as a Batch's fetches its page again: a full disk or database, which clears only as room is freed, a value
// past SQLite's length limit, and a constraint the write breaks. A lock
// another connection holds may pass, and so may an I/O error, which a full
// disk can also give, as when the write-ahead log's shared memory cannot
// grow: those leave the item to its lease.
const sqliteFull = 13
const sqliteTooBig = 18
const sqliteConstraint = 19
const refusedForGood = (error: JobQueueFailed) =>
  error.sqliteCode !== undefined && [sqliteFull, sqliteTooBig, sqliteConstraint].includes(error.sqliteCode & 0xff)

// Reads what the queue keeps, which a bug or another program could have left
// unreadable.
const decode = <A, I>(schema: Schema.Codec<A, I>) => (stored: unknown) =>
  Schema.decodeUnknownEffect(schema)(stored).pipe(
    Effect.mapError((error) => new JobQueueFailed({ reason: `the queue holds what it cannot read: ${error.message}` }))
  )

/**
 * The job queue in Storage, with `options.concurrency` items of the kinds
 * `options.handlers` names running at once while the Layer is open. Each
 * item starts in its order, oldest job first, unless `options.sites` keeps
 * it back: then the first item that its Site can take starts instead.
 * Closing the Layer stops the items running and hands them back to the
 * queue, which starts them again at once in the next Engine.
 */
export const layer = <R = never>(options: JobQueueOptions<R>): Layer.Layer<JobQueue, never, Storage | R> =>
  Layer.effect(
    JobQueue,
    Effect.gen(function*() {
      const { sql } = yield* Storage
      const leaseMillis = Duration.toMillis(options.lease ?? Duration.seconds(30))
      const renewEvery = Duration.millis(leaseMillis / 3)
      const maxAttempts = options.maxAttempts ?? 3
      const keepEndedForMillis = Duration.toMillis(options.keepEndedFor ?? Duration.millis(defaultJobRetentionMs))
      const handlers = new Map(options.handlers.map((handler) => [handler.kind, handler]))
      const kinds = [...handlers.keys()]
      const sites = options.sites
      // How many of each Site's items run in this Engine, and when it last
      // claimed one, counted as they are claimed, one claim at a time, so
      // that two item loops never both take a Site's last place or start.
      const runningOfSite = new Map<Site, number>()
      const lastClaimOfSite = new Map<Site, number>()
      const claiming = yield* Semaphore.make(1)
      // Told that the database changed, by this Engine after each commit, or
      // by another, as `watchOtherEngines` finds: followers and idle item
      // loops read again. One that missed some notices still gets the last.
      const changes = yield* PubSub.sliding<void>(1)
      // Told which job was cancelled here, so its running items stop at once.
      const cancellations = yield* PubSub.unbounded<JobId>()

      const notify = PubSub.publish(changes, undefined)

      // Runs `effect` in a transaction. A COMMIT that SQLite refused, such as
      // on a full disk, fails with its SqlError once Effect's SQL client has
      // rolled the transaction back; only when that ROLLBACK fails too are both
      // reported as defects carrying their SqlErrors. Either way, here it is a
      // storage failure like any other. A ROLLBACK that fails after a failed
      // statement is reported as the statement's failure. Any other defect is
      // a bug, and stays one.
      const transaction = <A, E, Services>(effect: Effect.Effect<A, E, Services>) =>
        sql.withTransaction(effect).pipe(
          Effect.catchIf(
            (error): error is SqlError => error instanceof SqlError,
            (error) => Effect.fail(storageFailed(error))
          ),
          Effect.catchDefect((defect) =>
            defect instanceof SqlError
              ? Effect.fail(
                storageFailed(defect, `a transaction could not be committed or rolled back: ${reasonOf(defect)}`)
              )
              : Effect.die(defect)
          )
        )

      // Records an event of `job`, numbered after its last.
      const appendEvent = (job: JobId, type: "ItemEnded" | "JobEnded", position: number | null) =>
        sql`INSERT INTO job_events (job_id, sequence, type, position)
          VALUES (${job}, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM job_events WHERE job_id = ${job}), ${type},
            ${position})`

      // Completes `job` if none of its items is left to run.
      const completeIfDone = Effect.fn("JobQueue.completeIfDone")(function*(job: JobId, now: number) {
        const completed = yield* sql`UPDATE jobs
          SET status = 'completed', ended_at = ${now}, expires_at = ${now + keepEndedForMillis}
          WHERE id = ${job} AND status = 'running' AND NOT EXISTS (
            SELECT 1 FROM job_items WHERE job_id = ${job} AND status IN ('queued', 'running')
          ) RETURNING id`
        if (completed.length > 0) yield* appendEvent(job, "JobEnded", null)
      })

      // Records how an item ended, if `lease` is still the one it holds (none
      // for a queued item), and completes its job if it was the last. Gives
      // whether it recorded it: never twice, and never for a lost lease.
      const endItem = Effect.fn("JobQueue.endItem")(
        function*(job: JobId, position: number, lease: string | null, ended: EndedItem, now: number) {
          const updated = yield* sql`UPDATE job_items
            SET status = ${ended.status}, outcome = ${ended.outcome}, lease = NULL, lease_expires_at = NULL,
              ended_at = ${now}
            WHERE job_id = ${job} AND position = ${position} AND lease IS ${lease}
              AND status IN ('queued', 'running')
            RETURNING position`
          if (updated.length === 0) return false
          yield* appendEvent(job, "ItemEnded", position)
          yield* completeIfDone(job, now)
          return true
        }
      )

      // Whether the job a query names `j` is still kept at `now`: a job past
      // its time is no longer found, though its removal, which takes several
      // transactions for a large job, may not have ended. A removal sets its
      // job's time to the epoch in the transaction that removes its first
      // rows, so a statement that reads a job and its rows together, with
      // this, finds either all of it or nothing, whatever time it read.
      const jobStillKept = (now: number) => sql`(j.expires_at IS NULL OR j.expires_at > ${now})`

      // The `columns` of a job's items, in order, read in one statement with
      // `jobStillKept`, so that they are all its items, or all of those in
      // `range`, or none once its removal has begun. Reads the job again when
      // there are none, which fails if it is gone.
      const itemsOfKeptJob = <Row, Encoded>(
        job: JobId,
        kind: string,
        columns: Statement.Fragment,
        rows: Schema.Codec<ReadonlyArray<Row>, Encoded>,
        range?: ItemRange
      ) =>
        Effect.gen(function*() {
          yield* findJob(job, kind)
          const now = yield* Clock.currentTimeMillis
          const after = range?.after === undefined ? sql.literal("") : sql`AND i.position > ${range.after}`
          const limit = range === undefined ? sql.literal("") : sql`LIMIT ${range.limit}`
          const found = yield* sql`SELECT ${columns} FROM job_items i
            WHERE i.job_id = ${job} ${after}
              AND EXISTS (SELECT 1 FROM jobs j WHERE j.id = ${job} AND ${jobStillKept(now)})
            ORDER BY i.position ${limit}`.pipe(Effect.mapError(storageFailed), Effect.flatMap(decode(rows)))
          if (found.length === 0) yield* findJob(job, kind)
          return found
        })

      const findJob = (job: JobId, kind?: string) =>
        Effect.flatMap(
          Clock.currentTimeMillis,
          (now) => sql`SELECT kind, status FROM jobs j WHERE id = ${job} AND ${jobStillKept(now)}`
        ).pipe(
          Effect.mapError(storageFailed),
          Effect.flatMap(decode(JobRows)),
          Effect.flatMap(([row]) =>
            row === undefined || (kind !== undefined && row.kind !== kind)
              ? Effect.fail(new JobNotFound({ job }))
              : Effect.succeed(row)
          )
        )

      const submit = Effect.fn("JobQueue.submit")(function*<Item, Result, Failure>(
        kind: JobKind<Item, Result, Failure>,
        items: ReadonlyArray<Item>
      ) {
        const encode = Schema.encodeEffect(kind.itemJson)
        const inputs = yield* Effect.forEach(items, (item, position) =>
          encode(item).pipe(
            Effect.map((input) => ({ input, site: kind.siteOf?.(item) ?? null })),
            Effect.mapError((error) =>
              new JobQueueFailed({ reason: `item ${position} is not an item of kind ${kind.name}: ${error.message}` })
            )
          ))
        const job = JobId.make(randomUUID())
        const now = yield* Clock.currentTimeMillis
        yield* transaction(Effect.gen(function*() {
          yield* sql`INSERT INTO jobs (id, kind, status, submitted_at)
            VALUES (${job}, ${kind.name}, 'running', ${now})`
          yield* Effect.forEach(
            inputs,
            ({ input, site }, position) =>
              sql`INSERT INTO job_items (job_id, position, input, site, status)
                VALUES (${job}, ${position}, ${input}, ${site}, 'queued')`,
            { discard: true }
          )
          // A job without items has nothing to wait for.
          yield* completeIfDone(job, now)
        }))
        yield* notify
        yield* Effect.annotateCurrentSpan({ job, kind: kind.name, items: items.length })
        return job
      })

      const summaries = (job?: JobId) =>
        Effect.flatMap(
          Clock.currentTimeMillis,
          (now) =>
            sql`SELECT j.id, j.kind, j.status, j.submitted_at, j.ended_at, j.expires_at,
            COUNT(i.position) AS total,
            COUNT(CASE WHEN i.status = 'queued' THEN 1 END) AS queued,
            COUNT(CASE WHEN i.status = 'running' THEN 1 END) AS running,
            COUNT(CASE WHEN i.status = 'succeeded' THEN 1 END) AS succeeded,
            COUNT(CASE WHEN i.status = 'failed' THEN 1 END) AS failed,
            COUNT(CASE WHEN i.status = 'abandoned' THEN 1 END) AS abandoned,
            COUNT(CASE WHEN i.status = 'cancelled' THEN 1 END) AS cancelled
          FROM jobs j LEFT JOIN job_items i ON i.job_id = j.id
          WHERE ${jobStillKept(now)} ${job === undefined ? sql`` : sql`AND j.id = ${job}`}
          GROUP BY j.sequence ORDER BY j.sequence`
        ).pipe(
          Effect.mapError(storageFailed),
          Effect.flatMap(decode(SummaryRows)),
          Effect.map((rows) =>
            rows.map(({ id, kind, status, submitted_at, ended_at, expires_at, ...items }): JobSummary => ({
              id,
              kind,
              status,
              submittedAt: submitted_at,
              endedAt: ended_at ?? undefined,
              expiresAt: expires_at ?? undefined,
              items
            }))
          )
        )

      const get = Effect.fn("JobQueue.get")(function*(job: JobId) {
        const [summary] = yield* summaries(job)
        return summary ?? (yield* new JobNotFound({ job }))
      })

      const list = summaries().pipe(Effect.withSpan("JobQueue.list"))

      const items = Effect.fn("JobQueue.items")(function*<Item, Result, Failure>(
        kind: JobKind<Item, Result, Failure>,
        job: JobId,
        range: ItemRange
      ) {
        // SQLite reads a negative limit as none, so one is refused here.
        if (!Number.isSafeInteger(range.limit) || range.limit < 1) {
          return yield* new JobQueueFailed({
            reason: `a range's limit must be a whole number above 0, not ${range.limit}`
          })
        }
        const rows = yield* itemsOfKeptJob(
          job,
          kind.name,
          // Whether an item follows each, by the job's key, without reading it,
          // in the same statement, so that it agrees with the part read.
          sql`i.position, i.input, i.status, i.attempts, i.outcome,
            EXISTS (SELECT 1 FROM job_items n WHERE n.job_id = i.job_id AND n.position > i.position) AS more`,
          ItemRows,
          range
        )
        const last = rows.at(-1)
        const decodeInput = decode(kind.itemJson)
        const decodeOutcome = decode(kind.outcomeJson)
        const decoded = yield* Effect.forEach(rows, (row) =>
          Effect.all({
            input: decodeInput(row.input),
            outcome: row.outcome === null ? Effect.succeed(undefined) : decodeOutcome(row.outcome)
          }).pipe(Effect.map(({ input, outcome }): ItemState<Item, Result, Failure> => ({
            position: row.position,
            input,
            status: row.status,
            attempts: row.attempts,
            outcome
          }))))
        return last !== undefined && last.more === 1 ? { items: decoded, next: last.position } : { items: decoded }
      })

      const inputs = Effect.fn("JobQueue.inputs")(function*<Item, Result, Failure>(
        kind: JobKind<Item, Result, Failure>,
        job: JobId
      ) {
        const rows = yield* itemsOfKeptJob(job, kind.name, sql`i.input`, InputRows)
        return yield* Effect.forEach(rows, (row) => decode(kind.itemJson)(row.input))
      })

      const events = <Item, Result, Failure>(
        kind: JobKind<Item, Result, Failure>,
        job: JobId,
        from?: { readonly after?: number }
      ): Stream.Stream<JobEvent<Result, Failure>, JobNotFound | JobQueueFailed> =>
        Stream.unwrap(Effect.gen(function*() {
          // Subscribed before the first read, so no change after it is missed.
          const changed = yield* PubSub.subscribe(changes)
          yield* findJob(job, kind.name)
          const decodeOutcome = decode(kind.outcomeJson)
          const toEvent = (
            row: typeof EventRows.Type[number]
          ): Effect.Effect<JobEvent<Result, Failure>, JobQueueFailed> => {
            const { sequence, position, outcome, job_status: status } = row
            if (row.type === "JobEnded" && status !== "running") {
              return Effect.succeed({ _tag: "JobEnded", sequence, status })
            }
            if (row.type === "ItemEnded" && position !== null && outcome !== null) {
              return decodeOutcome(outcome).pipe(
                Effect.map((decoded) => ({ _tag: "ItemEnded", sequence, position, outcome: decoded }))
              )
            }
            return Effect.fail(new JobQueueFailed({ reason: `event ${sequence} of job ${job} does not match its job` }))
          }
          const read = (after: number) =>
            Effect.flatMap(
              Clock.currentTimeMillis,
              (now) =>
                sql`SELECT e.sequence, e.type, e.position, i.outcome, j.status AS job_status
              FROM job_events e JOIN jobs j ON j.id = e.job_id
              LEFT JOIN job_items i ON i.job_id = e.job_id AND i.position = e.position
              WHERE e.job_id = ${job} AND e.sequence > ${after} AND ${jobStillKept(now)}
              ORDER BY e.sequence LIMIT ${eventPage}`
            ).pipe(
              Effect.mapError(storageFailed),
              Effect.flatMap(decode(EventRows)),
              Effect.flatMap(Effect.forEach(toEvent))
            )
          return Stream.paginate(from?.after ?? 0, (after) =>
            Effect.gen(function*() {
              while (true) {
                // Read before the events: a job ends in the same transaction
                // as its last event, so once it reads as ended, the events
                // read next include every one it has.
                const { status } = yield* findJob(job)
                const page = yield* read(after)
                const last = page.at(-1)
                if (last !== undefined) {
                  return [page, last._tag === "JobEnded" ? Option.none() : Option.some(last.sequence)] as const
                }
                if (status !== "running") {
                  // Its events read as none once its removal has begun, so
                  // it is read again, which fails if it is gone.
                  yield* findJob(job)
                  return [page, Option.none<number>()] as const
                }
                yield* PubSub.takeAll(changed)
              }
            }))
        })).pipe(Stream.withSpan("JobQueue.events"))

      const cancel = Effect.fn("JobQueue.cancel")(function*(job: JobId) {
        yield* findJob(job)
        const now = yield* Clock.currentTimeMillis
        const cancelled = yield* transaction(Effect.gen(function*() {
          const updated = yield* sql`UPDATE jobs
            SET status = 'cancelled', ended_at = ${now}, expires_at = ${now + keepEndedForMillis}
            WHERE id = ${job} AND status = 'running' RETURNING id`
          if (updated.length === 0) return false
          // Clearing the leases takes running items from their Engines, which
          // stop them: this one at once, and others at their next renewal.
          yield* sql`UPDATE job_items SET status = 'cancelled', lease = NULL, lease_expires_at = NULL, ended_at = ${now}
            WHERE job_id = ${job} AND status IN ('queued', 'running')`
          yield* appendEvent(job, "JobEnded", null)
          return true
        }))
        if (cancelled) {
          yield* PubSub.publish(cancellations, job)
          yield* notify
        }
      })

      // The Sites whose items wait in the queue for now, each with when it
      // may start one, if that is known: those the limits hold, those with
      // an item claimed here less than the interval ago, and those with as
      // many items running here as they allow, until one ends.
      const keptBack = Effect.fn("JobQueue.keptBack")(function*(now: number) {
        const kept = new Map<Site, number>()
        if (sites === undefined) return kept
        for (const [site, until] of yield* sites.holds) kept.set(site, until)
        for (const [site, claimedAt] of lastClaimOfSite) {
          const next = claimedAt + sites.intervalMs
          if (next <= now) lastClaimOfSite.delete(site)
          else kept.set(site, Math.max(next, kept.get(site) ?? 0))
        }
        for (const [site, running] of runningOfSite) {
          if (running >= sites.maxInFlight) kept.set(site, Infinity)
        }
        return kept
      })

      // Counts out an item of a Site that stopped running here, and tells
      // the idle item loops when that frees one of the Site's places.
      const leave = (claim: Claim) =>
        Effect.suspend(() => {
          if (claim.site === undefined) return Effect.void
          const running = runningOfSite.get(claim.site) ?? 0
          if (running <= 1) runningOfSite.delete(claim.site)
          else runningOfSite.set(claim.site, running - 1)
          return sites !== undefined && running === sites.maxInFlight ? notify : Effect.void
        })

      // Takes the next item a handler here can run, oldest job first, whose
      // Site is not kept back: a queued one, or one whose lease ran out. An
      // item already started `maxAttempts` times is abandoned instead, and
      // an item kept before its kind named Sites is given its Site first.
      const claimNext = Effect.fn("JobQueue.claim")(function*() {
        let abandonedAny = false
        // One time for all it reads, so that what it refuses is what the
        // idle loop then waits for.
        const now = yield* Clock.currentTimeMillis
        const keptSites = yield* keptBack(now)
        const kept = [...keptSites.keys()]
        const claimed = yield* transaction(Effect.gen(function*() {
          while (true) {
            const [next] = yield* sql`SELECT i.job_id, i.position, i.input, i.attempts, i.lease, j.kind, i.site
              FROM jobs j JOIN job_items i ON i.job_id = j.id
              WHERE j.status = 'running' AND ${sql.in("j.kind", kinds)}
                AND i.status IN ('queued', 'running')
                AND (i.status = 'queued' OR i.lease_expires_at <= ${now})
                AND (i.site IS NULL OR i.site NOT IN ${sql.in(kept)})
              ORDER BY j.sequence, i.position LIMIT 1`.pipe(Effect.flatMap(decode(ClaimRows)))
            if (next === undefined) return Option.none<Claim>()
            if (next.site === null) {
              const site = yield* (handlers.get(next.kind)?.siteOf(next.input) ?? Effect.succeed(undefined))
              if (site !== undefined) {
                yield* sql`UPDATE job_items SET site = ${site} WHERE job_id = ${next.job_id} AND position = ${next.position}`
                continue
              }
            }
            if (next.attempts >= maxAttempts) {
              const reason = `it started ${next.attempts} times, and each time its lease ran out before it ended`
              yield* endItem(next.job_id, next.position, next.lease, abandoned(reason), now)
              abandonedAny = true
              continue
            }
            const lease = randomUUID()
            yield* sql`UPDATE job_items
              SET status = 'running', lease = ${lease}, lease_expires_at = ${now + leaseMillis}, attempts = attempts + 1
              WHERE job_id = ${next.job_id} AND position = ${next.position}`
            return Option.some<Claim>({
              job: next.job_id,
              position: next.position,
              input: next.input,
              kind: next.kind,
              attempt: next.attempts + 1,
              lease,
              site: next.site ?? undefined
            })
          }
        }))
        if (abandonedAny) yield* notify
        if (Option.isNone(claimed)) return { _tag: "NoneReady", at: now, kept: keptSites } satisfies ClaimResult
        const { site } = claimed.value
        if (site !== undefined) {
          runningOfSite.set(site, (runningOfSite.get(site) ?? 0) + 1)
          lastClaimOfSite.set(site, now)
        }
        return { _tag: "Claimed", claim: claimed.value } satisfies ClaimResult
      }, (claim) => claiming.withPermit(claim))

      // Extends the lease of `claim`, and tells whether it still holds it.
      const renew = (claim: Claim) =>
        Effect.flatMap(
          Clock.currentTimeMillis,
          (now) =>
            sql`UPDATE job_items SET lease_expires_at = ${now + leaseMillis}
            WHERE job_id = ${claim.job} AND position = ${claim.position} AND lease = ${claim.lease}
              AND status = 'running'
            RETURNING position`
        ).pipe(
          Effect.map((renewed) => renewed.length > 0),
          // Tried again at the next renewal; until the lease runs out, the
          // item is still this Engine's.
          Effect.catch((error) =>
            Effect.logWarning("A job's item lease could not be renewed", error).pipe(Effect.as(true))
          )
        )

      // Renews the lease of `claim` at once, which finds a cancel committed
      // before `cancelled` subscribed, and then every third of its length or
      // when its job is cancelled here; fails once the lease is gone.
      const keepLease = Effect.fn("JobQueue.keepLease")(
        function*(claim: Claim, cancelled: PubSub.Subscription<JobId>) {
          while (true) {
            if (!(yield* renew(claim))) return yield* new LeaseLost()
            yield* Effect.raceFirst(Effect.sleep(renewEvery), cancellationOf(cancelled, claim.job))
          }
        }
      )

      // Hands an item back to the queue when this Engine stops it, or its
      // handler hands it back, without counting the start: the next Engine
      // runs it at once, or the next claim once its Site can take it.
      const release = Effect.fn("JobQueue.release")(function*(claim: Claim) {
        yield* sql`UPDATE job_items SET status = 'queued', lease = NULL, lease_expires_at = NULL, attempts = attempts - 1
          WHERE job_id = ${claim.job} AND position = ${claim.position} AND lease = ${claim.lease}
            AND status = 'running'`
        yield* notify
      }, Effect.catch((error) => Effect.logWarning("A job's item could not be handed back", error)))

      // Runs a claimed item and records its outcome, or hands it back if its
      // handler did. Called uninterruptibly: only its handler can be
      // interrupted, and then it hands the item back.
      const runClaimed = Effect.fn("JobQueue.run")(function*(claim: Claim, restore: Restore) {
        yield* Effect.annotateCurrentSpan({ job: claim.job, position: claim.position, attempt: claim.attempt })
        const handler = handlers.get(claim.kind)
        // Never: it claims only items of the kinds it has handlers for.
        if (handler === undefined) return
        const outcome = yield* Effect.scoped(Effect.gen(function*() {
          // Subscribed before the handler starts, so that a cancel is seen at once.
          const cancelled = yield* PubSub.subscribe(cancellations)
          const context: ItemContext = { job: claim.job, position: claim.position, attempt: claim.attempt }
          return yield* restore(handler.run(claim.input, context).pipe(Effect.raceFirst(keepLease(claim, cancelled))))
        })).pipe(Effect.ensuring(leave(claim)), Effect.onInterrupt(() => release(claim)), Effect.option)
        if (Option.isNone(outcome)) return
        if (Option.isNone(outcome.value)) {
          yield* release(claim)
          return
        }
        const now = yield* Clock.currentTimeMillis
        const end = (ended: EndedItem) => transaction(endItem(claim.job, claim.position, claim.lease, ended, now))
        // An outcome the database refuses for good, as a full disk refuses a
        // large one, gives way to a short one that says why: left to its
        // lease, the item would start again and lose its outcome each time,
        // until its last start was abandoned for a reason that is not why.
        // Should the short outcome be refused too, or the first refusal be
        // one that may pass, the item is left to its lease.
        const record = end(outcome.value.value).pipe(
          Effect.catchIf(refusedForGood, (error) =>
            Effect.logWarning(
              "A job's item's outcome could not be written, so the queue tries to write why in its place",
              error
            ).pipe(Effect.andThen(end(abandoned(`its outcome could not be written: ${error.reason}`)))))
        )
        // The lease is renewed while its outcome is written, as while its
        // handler ran, so that no other loop takes the item between the two
        // writes.
        const recorded = yield* Effect.scoped(
          Effect.forkScoped(Effect.sleep(renewEvery).pipe(Effect.andThen(renew(claim)), Effect.forever)).pipe(
            Effect.andThen(record)
          )
        )
        if (recorded) yield* notify
      })

      // Waits until the database changed, until the first lease of an item
      // this Engine could run runs out after the claim that took nothing
      // looked, or until the first Site that claim kept back may start one.
      // A lease that had run out by then belongs to an item the claim kept
      // back, whose Site wakes the loop instead: as its time comes, or as
      // one of its items here ends. A time that passed since the claim
      // wakes the loop at once, for a claim that no longer refuses it.
      const idle = Effect.fn("JobQueue.idle")(function*(
        changed: PubSub.Subscription<void>,
        refused: Extract<ClaimResult, { readonly _tag: "NoneReady" }>
      ) {
        const [{ next }] = yield* sql`SELECT MIN(i.lease_expires_at) AS next
          FROM jobs j JOIN job_items i ON i.job_id = j.id
          WHERE j.status = 'running' AND ${sql.in("j.kind", kinds)} AND i.status = 'running'
            AND i.lease_expires_at > ${refused.at}`.pipe(
          Effect.mapError(storageFailed),
          Effect.flatMap(decode(NextExpiryRows))
        )
        const wakeAt = Math.min(next ?? Infinity, ...refused.kept.values())
        const wake = wakeAt === Infinity
          ? Effect.never
          : Effect.flatMap(Clock.currentTimeMillis, (at) => Effect.sleep(Duration.millis(Math.max(0, wakeAt - at))))
        yield* Effect.raceFirst(PubSub.takeAll(changed), wake)
      })

      // Claims, runs and records items, one at a time, until the Layer closes.
      // Closing it interrupts a handler or a wait, never a claim or a record
      // half done, so no item is left to its lease while this Engine stops.
      const itemLoop = Effect.gen(function*() {
        const changed = yield* PubSub.subscribe(changes)
        return yield* Effect.uninterruptibleMask((restore) =>
          claimNext().pipe(
            Effect.flatMap((result) =>
              result._tag === "Claimed" ? runClaimed(result.claim, restore) : restore(idle(changed, result))
            )
          )
        ).pipe(
          // A failure, even a defect, ends this round, not the loop; only
          // closing the Layer ends the loop.
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning("The job queue could not run its items", cause).pipe(
                Effect.andThen(Effect.sleep("1 second"))
              )
          ),
          Effect.forever
        )
      }).pipe(Effect.scoped)

      // SQLite's data version changes when another connection, such as
      // another Engine's, commits to the database, and never for this one's
      // own commits, which it notices as it makes them.
      const dataVersion = sql`PRAGMA data_version`.pipe(
        Effect.mapError(storageFailed),
        Effect.flatMap(decode(DataVersionRows)),
        Effect.map(([row]) => row.data_version)
      )

      const watchOtherEngines = Effect.gen(function*() {
        let seen: number | undefined
        while (true) {
          const read = yield* Effect.exit(dataVersion)
          if (Exit.isSuccess(read)) {
            if (seen !== undefined && read.value !== seen) yield* notify
            seen = read.value
          } else {
            // `seen` is kept, so the next read that succeeds still finds what
            // another Engine committed in the meantime.
            yield* Effect.logWarning("The job queue could not look for other Engines' changes", read.cause)
          }
          yield* Effect.sleep(recheckEvery)
        }
      })

      // Removes, from the first job whose time to be kept passed by `now`, up
      // to `removePerTransaction` rows, and only as many of its items as fit
      // `removeBytesPerTransaction` of inputs and outcomes, at least one when
      // the rows leave room for one: its events, then its items, then the
      // job itself once nothing of it is left. It looks for the job before
      // taking the database's write lock, and takes it only when there is
      // one: SQLite waits for another Engine's lock without yielding, which
      // holds this Engine's every fiber, so a look that finds nothing due
      // never waits. Gives whether it found none, removed some of one, or
      // removed the last of one.
      const removeSome = Effect.fn("JobQueue.removeSome")(function*(now: number) {
        const [due] = yield* sql`SELECT id FROM jobs WHERE expires_at <= ${now} ORDER BY expires_at LIMIT 1`.pipe(
          Effect.mapError(storageFailed),
          Effect.flatMap(decode(DueRows))
        )
        if (due === undefined) return "none" as const
        return yield* transaction(Effect.gen(function*() {
          // So that no reader finds the job once any of it is gone ({@link jobStillKept}).
          yield* sql`UPDATE jobs SET expires_at = 0 WHERE id = ${due.id}`
          const removedEvents = yield* sql`DELETE FROM job_events WHERE rowid IN (
            SELECT rowid FROM job_events WHERE job_id = ${due.id} LIMIT ${removePerTransaction}) RETURNING sequence`
          const left = removePerTransaction - removedEvents.length
          if (left === 0) return "part" as const
          // The next items' sizes, which SQLite keeps beside each value, so
          // reading them reads none of the content.
          const next = yield* sql`SELECT rowid AS id, octet_length(input) + COALESCE(octet_length(outcome), 0) AS bytes
            FROM job_items WHERE job_id = ${due.id} ORDER BY position LIMIT ${left}`.pipe(
            Effect.flatMap(decode(ItemSizeRows))
          )
          const chosen = itemsWithin(next, removeBytesPerTransaction)
          if (chosen.length > 0) yield* sql`DELETE FROM job_items WHERE ${sql.in("rowid", chosen)}`
          if (next.length === left || chosen.length < next.length) return "part" as const
          // Another Engine on the database may have removed it meanwhile.
          const removedJob = yield* sql`DELETE FROM jobs WHERE id = ${due.id} RETURNING id`
          return removedJob.length > 0 ? "whole" as const : "part" as const
        }))
      })

      // Removes every job whose time to be kept has passed, with its items
      // and events, a few rows at a time, now and then every `removeEvery`.
      // A job keeps the time it was given as it ended, which its summary
      // gave its client, so a setting lowered since, here or in another
      // Engine, never removes it sooner.
      const removeExpired = Effect.gen(function*() {
        const now = yield* Clock.currentTimeMillis
        let removed = 0
        while (true) {
          const some = yield* removeSome(now)
          if (some === "none") break
          if (some === "whole") removed++
          yield* Effect.yieldNow
        }
        if (removed > 0) {
          yield* Effect.logInfo("The job queue removed the jobs it no longer keeps").pipe(
            Effect.annotateLogs({ jobs: removed })
          )
          yield* notify
        }
      }).pipe(
        Effect.catch((error) => Effect.logWarning("The job queue could not remove the jobs it no longer keeps", error)),
        Effect.withSpan("JobQueue.removeExpired")
      )

      yield* Effect.forkScoped(watchOtherEngines)
      yield* Effect.forkScoped(removeExpired.pipe(Effect.andThen(Effect.sleep(removeEvery)), Effect.forever))
      if (handlers.size > 0) {
        yield* Effect.forkScoped(Effect.forEach(
          Array.from({ length: options.concurrency }),
          () => itemLoop,
          { concurrency: "unbounded", discard: true }
        ))
      }

      return JobQueue.of({ submit, get, list, items, inputs, events, cancel })
    })
  )
