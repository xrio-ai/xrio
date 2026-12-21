// SPDX-License-Identifier: AGPL-3.0-only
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
  Result,
  Schema,
  Semaphore,
  Stream
} from "effect"
import type * as SqlClient from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import type * as Statement from "effect/sql/Statement"
import { constants } from "node:buffer"
import { randomUUID } from "node:crypto"
import { defaultJobRetentionMs, JobId, JobStatus, maxBatchPageRequestBytes } from "xrio-contract"
import * as Monotonic from "./Monotonic.ts"
import { maxSiteBytes, Site } from "./Site.ts"
import {
  type Floor,
  holds,
  holdsRemoval,
  inTransaction,
  keptBesideRemoval,
  keptOnFileSystem,
  neededOf,
  type NewerDatabase,
  reasonOf,
  type Room,
  shortOf,
  sqliteCodeOf,
  Storage,
  untilNewer,
  writtenBytesOfAddedKey,
  writtenBytesOfApartRow,
  writtenBytesOfKey,
  writtenBytesOfRemoval,
  writtenBytesOfRemovedKey,
  writtenBytesOfRows,
  writtenBytesOfValue
} from "./Storage.ts"

export { JobId, JobStatus }

/** No job has this id, or none of the kind asked for. */
export class JobNotFound extends Schema.TaggedError<JobNotFound>()("JobNotFound", {
  job: Schema.String
}) {}

/**
 * A job was not queued: its items' inputs alone, with their keys, take more than the bytes
 * one job keeps at most (`JobQueueOptions.maxStoredBytes`).
 */
export class JobOverBound extends Schema.TaggedError<JobOverBound>()("JobOverBound", {
  bytes: Schema.Number,
  maxStoredBytes: Schema.Number
}) {}

/**
 * A job was not queued: one of its items' inputs, the one at `position`, with its key,
 * takes `bytes` as it is kept, more than its kind keeps of one
 * (`makeKind`'s `maxInputBytes`).
 */
export class JobItemOverBound extends Schema.TaggedError<JobItemOverBound>()("JobItemOverBound", {
  position: Schema.Number,
  bytes: Schema.Number,
  maxInputBytes: Schema.Number
}) {}

/**
 * A job was not queued: one of its items' Sites, the one at `position`'s,
 * takes `bytes`, more than any Site that can be fetched (`maxSiteBytes`).
 */
export class JobSiteOverBound extends Schema.TaggedError<JobSiteOverBound>()("JobSiteOverBound", {
  position: Schema.Number,
  bytes: Schema.Number,
  maxSiteBytes: Schema.Number
}) {}

/**
 * A job was not queued: its items' inputs do not fit in the room its Engine's
 * disk has above the floor of free space it keeps (`JobQueueOptions.floor`).
 */
export class JobNoRoom extends Schema.TaggedError<JobNoRoom>()("JobNoRoom", {
  /**
   * Which part of the room fell short: `fileSystem`, whose free space could
   * not hold the inputs' log copy, what the free pages do not, and the part
   * of the floor it keeps alone (`keptBytes`), or `floor`, the room they
   * would leave.
   */
  short: Schema.Literals(["fileSystem", "floor"]),
  /** The part of the floor the file system's free space keeps alone (`Storage.keptOnFileSystem`). */
  keptBytes: Schema.Number,
  /** The file system's free space the disk had. */
  fileSystemBytes: Schema.Number,
  /** Of that, what the Engine's cache files being written hold. */
  pendingBytes: Schema.Number,
  /** What the database's write-ahead log holds, which a checkpoint may still copy into its pages. */
  checkpointBytes: Schema.Number,
  /** What the database's free pages held. */
  databaseBytes: Schema.Number,
  floorBytes: Schema.Number,
  /** The bytes of the job's inputs, with their keys. */
  bytes: Schema.Number,
  /**
   * The most the inputs take as written, with what the items running may
   * still write, each in the database's pages, and as much again in its
   * write-ahead log.
   */
  writtenBytes: Schema.Number
}) {}

/**
 * The queue could not do what was asked: its storage failed, an item or
 * outcome could not be written or read as its kind's schemas say, a range
 * of items it was asked for is not one, or a job submitted holds two items of
 * a key, more items than it may (`SubmitOptions.maxItems`, or
 * `maxItemsOfJob`), or a bound on its items that is not one.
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
 * database refused to write it, its outcome was not kept for its size and
 * its kind names no error for that, or one larger than one item's outcome
 * may be, or its lease ran out each of the `maxAttempts` times it started.
 */
export type ItemOutcome<Result, Failure> =
  | { readonly _tag: "Succeeded"; readonly result: Result }
  | { readonly _tag: "Failed"; readonly error: Failure }
  | { readonly _tag: "Abandoned"; readonly reason: string }

/**
 * Why an item's outcome was not kept, for its kind to give the error the item
 * ends with in its place:
 * - `job`: its job keeps no more (`JobQueueOptions.maxStoredBytes`). An item
 *   that ran has the outcome that was not kept; one waiting in the queue has
 *   none, and `started` says whether it had started before, as one an Engine
 *   stopped while it ran had, or never.
 * - `item`: the outcome took more than one item's may (`makeKind`'s
 *   `maxOutcomeBytes`): `bytes` of it, or, with none, more than one string
 *   can hold, `maxStringLength` characters of JSON.
 */
export type OverBound<Result, Failure> =
  | {
    readonly bound: "job"
    readonly maxStoredBytes: number
    readonly outcome: ItemOutcome<Result, Failure> | undefined
    readonly started: boolean
  }
  | {
    readonly bound: "item"
    readonly maxOutcomeBytes: number
    readonly bytes: number | undefined
    readonly outcome: ItemOutcome<Result, Failure>
  }

/** The most characters one JavaScript string holds, as Node says: 2^29 - 24 in V8 today. */
export const maxStringLength: number = constants.MAX_STRING_LENGTH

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
  /** @internal Outcomes as the JSON value they are kept as, before it is written as a string. */
  readonly outcomeJsonValue: Schema.Codec<ItemOutcome<Result, Failure>, unknown>
  /** @internal The Site an item loads, kept beside it. */
  readonly siteOf: ((item: Item) => Site) | undefined
  /** @internal The error an item ends with when its outcome is not kept for its size. */
  readonly overBoundError: ((detail: OverBound<Result, Failure>) => Failure) | undefined
  /**
   * @internal A smaller outcome that still says how an item ended, tried in
   * place of its own when that takes more than its job has room for, or than
   * one item's may, before the item's error takes its place.
   */
  readonly lighter: ((outcome: ItemOutcome<Result, Failure>) => ItemOutcome<Result, Failure> | undefined) | undefined
  /** @internal The most bytes one item's outcome may take as it is kept. */
  readonly maxOutcomeBytes: number | undefined
  /** @internal The most bytes one item's input, with its key, may take as it is kept. */
  readonly maxInputBytes: number | undefined
  /** @internal An item's key, well formed, which its job holds once, kept beside it. */
  readonly keyOf: ((item: Item) => string) | undefined
  /** @internal The label of an item that ended with `result`, kept on its `ItemEnded` event. */
  readonly labelOf: ((result: Result) => string | undefined) | undefined
}

/**
 * The most characters of a label a kind gives an item that ended with a
 * result (`makeKind`'s `labelOf`), each an ASCII letter, digit, `-` or `_`,
 * so each one byte: a short word, as `skipped`. Schema step 16 holds the
 * labels kept on the items' `ItemEnded` events to it.
 */
export const maxLabelBytes = 32

// A label as the queue keeps it: a word of 1 to `maxLabelBytes` ASCII
// letters, digits, `-` and `_`, which SQLite's JSON and its grouping read as
// one and the same text, as they would not one holding a NUL.
const labelForm = new RegExp(`^[A-Za-z0-9_-]{1,${maxLabelBytes}}$`)

// What an item of `input` and `key` takes as it is kept, in UTF-8: its input
// and its key, which counts with it wherever an input counts.
const keptBytesOf = (input: string, key: string | null) => Buffer.byteLength(input) + Buffer.byteLength(key ?? "")

// What the database writes for `key` beyond its row: its copy in the index
// that holds each key once in its job, none for an item without one.
const keyWrittenBytesOf = (key: string | null) => key === null ? 0 : writtenBytesOfKey(Buffer.byteLength(key))

// What a removal writes for a key of `bytes`: the key in its item's row, and
// its copy in the index of keys as a removal writes it. Both the floor's part
// for one removal and each removal's own count use it, so that the one holds
// what the other counts.
const removedKeyBytes = (bytes: number) => bytes + writtenBytesOfRemovedKey(bytes)

// What the removal of an item of up to `inputBytes` of input and key writes
// of them: an item of a kind with keys may be all key.
const inputWithKeyBytes = (inputBytes: number, keyed: boolean) => keyed ? removedKeyBytes(inputBytes) : inputBytes

/**
 * The most items a job holds by its handlers' adds, unless its submit asks
 * for fewer (`SubmitOptions.maxItems`): as many as a Batch's URLs at most,
 * since the free space the queue keeps on the file system alone
 * (`Storage.fileSystemFloorBytes`) was sized by the log a cancel of a job of
 * that many items writes, one statement over every item.
 */
export const maxItemsOfJob = 10_000

/**
 * The most items one start of an item adds to its job (`ItemContext.add`):
 * those past it are dropped and counted. They are all written in the
 * transaction that records the item's outcome, which holds the database's
 * lock, so this bounds how long that takes, and keeps each of the two
 * statements that write them, of at most five values an item, far below
 * SQLite's 32,766 values a statement. A page commonly links to a few hundred
 * pages.
 */
export const maxAddsPerItem = 1_000

/**
 * The most bytes the items one start adds take as they are kept, their
 * inputs with their keys (`ItemContext.add`): those past it are dropped and
 * counted, so that what a start holds and writes as it ends is bounded for a
 * kind that bounds no item's input too. As much as one Batch page's request
 * may take, so that an add's inputs and keys are bounded by the same bytes
 * as the largest such page's input; an add also writes each key's copy in
 * the index of keys (`Storage.writtenBytesOfAddedKey`).
 */
export const maxAddBytesPerItem = maxBatchPageRequestBytes

// An outcome's JSON value that does not write as a string: one too long for
// a string, as V8's `RangeError` says, or for another reason, as a value too
// deep for the stack has.
class OutcomeUnwritten extends Schema.TaggedError<OutcomeUnwritten>()("OutcomeUnwritten", {
  tooLong: Schema.Boolean,
  reason: Schema.String
}) {}

// An outcome's JSON value, and that value as the string it is kept as.
const outcomeCodecs = <Outcome>(jsonValue: Schema.Codec<Outcome, unknown>) => ({
  outcomeJsonValue: jsonValue,
  outcomeJson: Schema.fromJsonString(jsonValue)
})

// A kind's keys, each made well formed.
const keptWellFormed = <Item>(keyOf: ((item: Item) => string) | undefined) =>
  keyOf === undefined ? undefined : (item: Item) => keyOf(item).toWellFormed()

/**
 * The least `maxOutcomeBytes` a kind has, since `makeKind` raises a smaller
 * one to it: room for the queue's own outcome of an item it gave up on, with
 * the gist of why.
 */
export const minOutcomeBytes = 1024

/**
 * Defines a kind of job: its name, the schemas of its items, results and
 * errors, for items that each load a Site, how to find an item's Site, the
 * most bytes one item's outcome may take as it is kept, in UTF-8, and the
 * error an item ends with when its outcome is not kept for its size, because
 * its job keeps no more or it takes more than that. Without that error, such
 * an item is abandoned, with the reason, as it is when that error takes more
 * than the bound. A bound of fewer than `minOutcomeBytes`, or not a whole
 * number, is raised to the next whole number of at least that; one that is
 * not a number, or negative infinity, to `minOutcomeBytes`. Positive
 * infinity is no bound, as one left out is. A kind may bound one item's
 * input as it is kept too (`maxInputBytes`): a job with an item past it is
 * not queued. A bound that is not whole is raised to the next whole number,
 * one that is not a number, or negative, to 0, and positive infinity is no
 * bound. A kind whose handlers add items to their jobs names each item's key
 * (`keyOf`), such as a page's URL, so that a job holds an item of a key once
 * whoever adds it: a key's bytes count with its item's input, toward the
 * bound of one and toward what its job keeps. A key is kept well formed, a
 * lone surrogate in it replaced as UTF-8 replaces it, so that the queue and
 * the database, which keeps text in UTF-8, tell the same keys apart. A kind
 * may label an item that ends with a result (`labelOf`), as a Crawl labels a
 * page it skipped, with a word of 1 to `maxLabelBytes` ASCII letters,
 * digits, `-` and `_`, so that a job's summary counts its items by label
 * (`JobSummary.labels`); a result whose label is of any other form is kept
 * without one. An item whose result is not kept for its size ends with its
 * kind's error, which has none.
 */
export const makeKind = <Item, ItemEncoded, Result, ResultEncoded, Failure, FailureEncoded>(
  name: string,
  schemas: {
    readonly item: Schema.Codec<Item, ItemEncoded>
    readonly result: Schema.Codec<Result, ResultEncoded>
    readonly error: Schema.Codec<Failure, FailureEncoded>
  },
  options: {
    readonly siteOf?: (item: Item) => Site
    readonly maxOutcomeBytes?: number
    readonly maxInputBytes?: number
    readonly overBoundError?: (detail: OverBound<Result, Failure>) => Failure
    readonly lighter?: (outcome: ItemOutcome<Result, Failure>) => ItemOutcome<Result, Failure> | undefined
    readonly keyOf?: (item: Item) => string
    readonly labelOf?: (result: Result) => string | undefined
  } = {}
): JobKind<Item, Result, Failure> => ({
  name,
  keyOf: keptWellFormed(options.keyOf),
  labelOf: options.labelOf,
  maxInputBytes: options.maxInputBytes === undefined || options.maxInputBytes === Infinity
    ? undefined
    : Math.max(0, Number.isFinite(options.maxInputBytes) ? Math.ceil(options.maxInputBytes) : 0),
  siteOf: options.siteOf,
  overBoundError: options.overBoundError,
  lighter: options.lighter,
  maxOutcomeBytes: options.maxOutcomeBytes === undefined || options.maxOutcomeBytes === Infinity
    ? undefined
    : Math.max(Number.isFinite(options.maxOutcomeBytes) ? Math.ceil(options.maxOutcomeBytes) : 0, minOutcomeBytes),
  itemJson: Schema.fromJsonString(Schema.toCodecJson(schemas.item)),
  ...outcomeCodecs(Schema.toCodecJson(Schema.Union([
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
   * since that Engine then removes it sooner. An Engine removes it at its
   * first look after that, once a minute, as the room on its disk allows,
   * but for one that a stream of its own follows, which it leaves to the
   * stream while the stream reads it (`events`).
   */
  readonly expiresAt: DateTime.Utc | undefined
  readonly items: { readonly total: number } & { readonly [Status in ItemStatus]: number }
  /**
   * How many of its items that ended with a result have each label their
   * kind gave them (`makeKind`'s `labelOf`): none for a kind that gives none.
   */
  readonly labels: { readonly [label: string]: number }
  /** The most items it holds, as its submit set it (`SubmitOptions.maxItems`), if it did. */
  readonly maxItems: number | undefined
  /**
   * How many items its handlers gave that it did not add, in all: those past
   * a bound, and those of adds its database refused for good, as a full disk
   * refuses a write; the sum of its `ItemEnded` events' `dropped`.
   */
  readonly droppedItems: number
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
  /**
   * For an item that ended with a result or its kind's error, and whose
   * handler gave `ItemContext.add` at least one item: how many its end added
   * and dropped, as its row keeps them and its `ItemEnded` gives them, both
   * 0 when the job held every one already. None for any other item, an
   * abandoned one among them, which adds nothing; and none for an item that
   * ended before the database's schema step 16, whose row was not given its
   * counts, though its `ItemEnded` holds them.
   */
  readonly adds?: { readonly added: number; readonly dropped: number }
}

/**
 * How a job is queued: `maxItems`, the most items it holds, a whole number
 * from 0 to `maxItemsOfJob`, kept with it, past which its handlers' adds are
 * dropped; `maxItemsOfJob` without it. And `alsoKeep`, what another module
 * keeps beside the job, written once the job and its items are, in the
 * transaction that queues it, so that the job is never kept without it: its
 * failure queues nothing.
 */
export interface SubmitOptions {
  readonly maxItems?: number | undefined
  readonly alsoKeep?: ((job: JobId) => Effect.Effect<void, JobQueueFailed>) | undefined
}

/**
 * Which of a job's items to read: at most `limit` of them, after the
 * position `after`, from the first without it, and with `maxBytes`, only as
 * many as their inputs and outcomes, as kept, take at most together, in
 * UTF-8, but always the first, however large, so that a reader goes on.
 */
export interface ItemRange {
  readonly after?: number | undefined
  readonly limit: number
  readonly maxBytes?: number | undefined
}

/**
 * How a stream of a job's events reads them (`JobQueue.events`): after the
 * event numbered `after`, from the first without it; with `inputPath`, each
 * item's value at that path of its input; with `maxBytes`, each read takes
 * only as many events as their items' inputs and outcomes, as kept, take at
 * most together, in UTF-8, as a part of the items does, so that what an
 * event gives of its input is within it too, but always the first, however
 * large, so that the stream goes on; and with `eachRead`, each read of the events, and of their
 * items' values at `inputPath`, runs inside it, and nothing else does: the
 * stream's waits for its job's next event run outside it, so that a caller
 * can bound how many large reads run at once without holding anything while
 * a stream waits. The hook gives the read's value and `delivered`, which
 * ends once the caller has delivered what the read gave: the stream is held
 * against its job's removal from the read's start until then, as a stream
 * that takes an event is, so a hook that waits, or a caller that delivers
 * slowly, keeps the job until it is done, or the stream ends.
 */
export interface EventsOptions {
  readonly after?: number | undefined
  readonly inputPath?: string | undefined
  readonly maxBytes?: number | undefined
  readonly eachRead?: EachRead | undefined
}

/** A caller's hook for each read of a job's events (`EventsOptions.eachRead`). */
export type EachRead = <A, E>(
  read: Effect.Effect<A, E>
) => Effect.Effect<{ readonly value: A; readonly delivered: Effect.Effect<void> }, E>

/** The hook that runs each read as it is, delivered once read. */
const readAsItIs: EachRead = (read) => Effect.map(read, (value) => ({ value, delivered: Effect.void }))

/** A part of a job's items, and while more follow, the position to read the next part after. */
export interface ItemsPart<Item, Result, Failure> {
  readonly items: ReadonlyArray<ItemState<Item, Result, Failure>>
  readonly next?: number
}

/**
 * A step in a job's progress, numbered from 1 within the job, so that a
 * follower can go on after the last one it saw. A job ends with exactly one
 * `JobEnded`; items that a cancel stopped have no `ItemEnded`. A job whose
 * items wait for room on the Engine's disk gets `JobWaiting` as its next item
 * would have started, and `JobResumed` as they start again.
 */
export type JobEvent<Result, Failure> =
  | {
    readonly _tag: "ItemEnded"
    readonly sequence: number
    readonly position: number
    readonly outcome: ItemOutcome<Result, Failure>
    /**
     * The value at `inputPath` of the item's input, when the stream was
     * asked for one and the path finds one, `null` for a JSON null: the one
     * part of the item a follower needs, given without the rest.
     */
    readonly inputValue?: unknown
    /**
     * For an item whose handler added items to its job (`ItemContext.add`):
     * how many its end added, which follow every item the job held before.
     */
    readonly added?: number
    /**
     * For an item whose handler added items to its job: how many it dropped,
     * past a bound. The bounds checked as the start adds, before the job's
     * keys are read, are `maxAddsPerItem`, `maxAddBytesPerItem`, its kind's
     * bound for one input and `maxSiteBytes`, so an item past one of them is
     * counted here whether or not its job holds its key. Otherwise an item
     * its job held already, by its key, or that an item before it in the
     * same start's adds has, is neither added nor dropped, in a job that
     * keeps no more and when the database refused the adds for good too,
     * where each other item is dropped.
     */
    readonly dropped?: number
  }
  | { readonly _tag: "JobEnded"; readonly sequence: number; readonly status: Exclude<JobStatus, "running"> }
  | { readonly _tag: "JobWaiting"; readonly sequence: number; readonly reason: WaitReason }
  | { readonly _tag: "JobResumed"; readonly sequence: number }

/**
 * Why a job's items wait in the queue: `storage`, the Engine's disk has too
 * little room above the floor of free space it keeps.
 */
export type WaitReason = "storage"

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
  /**
   * Queues a job of `kind` with `items`, in order, and gives its id at once.
   * The job keeps the bytes this Engine's `maxStoredBytes` sets at most, and
   * one whose inputs alone take more is not queued; nor is one with an
   * item's input past its kind's bound or a Site past `maxSiteBytes`, nor
   * one whose inputs do not fit above the Engine's floor of free space, nor,
   * for a kind that names keys, one with two items of a key, nor one of more
   * items than `options.maxItems`, which fails with `JobQueueFailed`. A job
   * of any kind may grow, as its handlers add items to it
   * (`ItemContext.add`), and completes once none of its items is left to
   * start, added ones among them.
   */
  readonly submit: <Item, Result, Failure>(
    kind: JobKind<Item, Result, Failure>,
    items: ReadonlyArray<Item>,
    options?: SubmitOptions
  ) => Effect.Effect<JobId, JobOverBound | JobItemOverBound | JobSiteOverBound | JobNoRoom | JobQueueFailed>
  /**
   * Queues a job as `submit` does, and gives it as it was queued, read in the
   * same transaction: so that a caller has it even when the job ends, and an
   * Engine that keeps no ended job removes it, before the caller could read it.
   */
  readonly submitAndRead: <Item, Result, Failure>(
    kind: JobKind<Item, Result, Failure>,
    items: ReadonlyArray<Item>,
    options?: SubmitOptions
  ) => Effect.Effect<JobSummary, JobOverBound | JobItemOverBound | JobSiteOverBound | JobNoRoom | JobQueueFailed>
  /** A job, of any kind. */
  readonly get: (job: JobId) => Effect.Effect<JobSummary, JobNotFound | JobQueueFailed>
  /**
   * The kind of a job still kept, read alone, without counting its items as
   * `get` does: so that a reader of a job of any kind learns which kind's
   * reader to ask before it reads anything else of the job.
   */
  readonly kindOf: (job: JobId) => Effect.Effect<string, JobNotFound | JobQueueFailed>
  /** Every job, of any kind, oldest first. */
  readonly list: Effect.Effect<ReadonlyArray<JobSummary>, JobQueueFailed>
  /**
   * A part of a job's items, in order, with the outcome of each that ended:
   * at most `range.limit` of them after the position `range.after`, from the
   * first without it, and while more follow, the position to read the next
   * part after. Only the items given are read and decoded, so that a reader
   * of a job of many large outcomes holds no more of them than it asks for:
   * which fit `range.maxBytes` is told from the sizes SQLite keeps beside
   * each value, in the same statement, so that the part agrees with them. A
   * limit that is not a whole number above 0, or a `maxBytes` that is not a
   * whole number, fails with `JobQueueFailed`.
   */
  readonly items: <Item, Result, Failure>(
    kind: JobKind<Item, Result, Failure>,
    job: JobId,
    range: ItemRange
  ) => Effect.Effect<ItemsPart<Item, Result, Failure>, JobNotFound | JobQueueFailed>
  /**
   * A job's progress events after the one numbered `after` (from the first
   * without it): those already recorded, then each as it happens, until the
   * job ends. A job that is gone, or past its time, as the stream starts
   * fails it with `JobNotFound`. Once found, the job's events are given to
   * its end, however soon after it the job's time passes, until its removal
   * begins, which any Engine marks before it deletes anything: then the
   * stream fails with `JobNotFound`, so that it never ends with some of the
   * events left out. Another Engine on the same database knows nothing of
   * this one's streams and removes the job once its time has passed on that
   * Engine's clock: a follower that meets that removal has been given every
   * event up to then, in order, and fails with `JobNotFound`; a client that
   * then asks for the job and finds it gone knows it ended and was kept no
   * longer. This Engine leaves a job that one of its own streams follows to
   * the stream for a minute past the job's time, and after that for as long
   * as the stream takes an event at least once a minute: so a stream that
   * reads at that pace gets every event, and one that stops reading keeps
   * the job until this Engine's first look a minute after its last take,
   * two minutes at most, or later as the room on its disk allows. A stream
   * inside a read, its caller's `eachRead` included, and until the caller has
   * delivered what the read gave, holds the job too, for as long as that
   * takes: a hook that waits, or a caller that delivers slowly, keeps the job
   * until it is done or the stream ends.
   * The stream of an ended job ends with its `JobEnded`, given again under
   * its own number to a follower whose `after` is at it or past it, unless
   * the stream fails, as once the job's removal has begun: so a stream that
   * ends with neither was cut.
   *
   * With `inputPath`, a path in SQLite's JSON syntax such as `$.url`, each
   * `ItemEnded` gives the value at that path of its item's input as
   * `inputValue`, `null` for a JSON null there, or none when the path finds
   * nothing, and no other part of the input reaches JavaScript. SQLite
   * parses the whole input to find it, so each item's is read in a statement
   * of its own, one at a time: a stream holds one item's input in SQLite at
   * once, about twice its size, and the value it gives once more, not the
   * ten of a read of events. A path SQLite cannot read fails the stream with
   * `JobQueueFailed`.
   */
  readonly events: <Item, Result, Failure>(
    kind: JobKind<Item, Result, Failure>,
    job: JobId,
    options?: EventsOptions
  ) => Stream.Stream<JobEvent<Result, Failure>, JobNotFound | JobQueueFailed>
  /**
   * Cancels a job, of any kind: its items that have not started never will,
   * and those that ended keep their outcomes. Its items running in this
   * Engine stop at once; in another Engine, at that Engine's next renewal of
   * their leases. A job that already ended is left as it is. Gives the job as
   * it then stands, read in the same transaction, even one kept for no time
   * once it ends, which asking for it after finds no more.
   */
  readonly cancel: (job: JobId) => Effect.Effect<JobSummary, JobNotFound | JobQueueFailed>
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

// Which item of which job a handler is running, as the queue claimed it.
interface Started {
  readonly job: JobId
  readonly position: number
  readonly attempt: number
}

/** Which item of which job a handler is running, and how it adds items to that job. */
export interface ItemContext<Item> {
  readonly job: JobId
  readonly position: number
  /**
   * Which of the item's starts this is, counting as `maxAttempts` does: a
   * start that was handed back, by its Engine on closing or by its handler,
   * is not counted, so the next start has the same number.
   */
  readonly attempt: number
  /**
   * Adds `items` to the job, in order, after every item it holds, once this
   * start ends with a result or its kind's error: they are written in the
   * transaction that records its outcome, so that an Engine that stops
   * leaves both or neither. A start that hands its item back, dies, or is
   * stopped, as by a cancel, adds nothing. Of a kind that names keys, an
   * item whose key the job holds already, ended or not, as the database
   * finds it for every Engine on it, is not added again, nor one whose key
   * an item before it in this start's adds has; of one that names none,
   * every item is added. Each item is measured as it is given, and kept
   * or dropped then, so that the queue holds no more of them than it keeps:
   * once `maxAddsPerItem` are kept, the rest are dropped without being
   * encoded; and one is dropped past `maxAddBytesPerItem` with the items
   * kept before it, past its kind's bound for one input with its key, or
   * with a Site past `maxSiteBytes`. As its outcome is recorded, an item is
   * dropped past the most items its job holds
   * (`SubmitOptions.maxItems`), the bytes it keeps
   * (`JobQueueOptions.maxStoredBytes`), or the room above the floor of free
   * space: each drop is counted on the item's `ItemEnded` and the job goes
   * on. A job that keeps no more, since an outcome took it past its bytes,
   * adds nothing, and counts as dropped each item whose key it does not
   * hold. Should the database refuse the adds for good, as a full disk does,
   * the outcome is recorded without them, each whose key the job does not
   * hold counted as dropped. Once the handler has exited, however it exited,
   * an add does nothing: it neither encodes nor keeps an item, and returns
   * without waiting for an earlier add whose encoding has not ended.
   */
  readonly add: (items: ReadonlyArray<Item>) => Effect.Effect<void>
}

/** What an Engine runs for each item of one kind of job. */
export interface JobHandler<R> {
  readonly kind: string
  /** @internal Runs a kept item and gives its outcome as it is kept, or none when its handler hands it back. */
  readonly run: (input: string, context: Started) => Effect.Effect<Option.Option<EndedItem>, never, R>
  /**
   * @internal The Site of a kept item, if its kind names one and its input
   * still reads: for an item kept before its kind named Sites.
   */
  readonly siteOf: (input: string) => Effect.Effect<Site | undefined>
  /** @internal Whether its kind's items name Sites. */
  readonly namesSites: boolean
  /**
   * @internal What an item waiting in the queue ends with, as it is kept,
   * once its job keeps no more than `maxStoredBytes`: one that never
   * started, or, with `started`, one that had started before.
   */
  readonly waiting: (maxStoredBytes: number, started: boolean) => Effect.Effect<EndedItem>
  /** @internal The most bytes one item's outcome may take as it is kept, if its kind bounds it. */
  readonly maxOutcomeBytes: number | undefined
  /** @internal The most bytes one item's input may take as it is kept, with its key, if its kind bounds it. */
  readonly maxInputBytes: number | undefined
  /** @internal Whether its kind's items have keys, each copied in the index that holds it once in its job. */
  readonly keyed: boolean
  /** @internal Whether its kind may label an item that ended with a result (`makeKind`'s `labelOf`). */
  readonly givesLabels: boolean
  /**
   * @internal An outcome of its kind, as it is kept, written as its kind's
   * smaller one (`JobKind.lighter`), when its kind gives one for it; none
   * when it gives none, or the outcome no longer reads.
   */
  readonly lighter: (outcome: string) => Effect.Effect<string | undefined>
}

/** Why an outcome is not kept for its size, as the queue tells the item's kind. */
type Refusal =
  | { readonly bound: "job"; readonly maxStoredBytes: number }
  | { readonly bound: "item"; readonly maxOutcomeBytes: number; readonly bytes: number | undefined }

interface EndedItem {
  readonly status: typeof EndedItemStatus.Type
  readonly outcome: string
  /**
   * What the item ends with in place of this outcome when it is not kept
   * for its size, from the outcome as its handler gave it. The queue's own
   * short outcomes have none: they are never refused.
   */
  readonly refused?: (refusal: Refusal) => Effect.Effect<EndedItem>
  /**
   * Why the outcome could not be written, set when it was too long for one
   * string. `outcome` is then empty, and the queue ends the item as one
   * past the bytes one item's outcome may take, or, for a kind that bounds
   * none, abandoned.
   */
  readonly tooLong?: string
  /** What its handler added to its job, if it added any. */
  readonly adds?: Adds
  /** Its kind's label for its result, kept on its `ItemEnded` event, if it has one. */
  readonly label?: string
  /**
   * The smaller outcome its kind gives for this one (`JobKind.lighter`),
   * kept in its place when this one takes more than its job has room for,
   * or than one item's may, and itself counted toward its job's bound.
   */
  readonly lighter?: EndedItem
}

/**
 * The items one start added to its job, each as it is kept, in order, and
 * how many it dropped already, past `maxAddsPerItem`, `maxAddBytesPerItem`,
 * its kind's bound for one input or `maxSiteBytes`.
 */
interface Adds {
  readonly items: ReadonlyArray<{ readonly input: string; readonly key: string | null; readonly site: string | null }>
  readonly dropped: number
}

// How an item's end is recorded beside its outcome: `check`, the handler's
// outcome of `check.bytes` checked against its job's bound, counted toward
// it if `count`, and, when the job has no room for it, its kind's smaller
// one (`smaller`, `EndedItem.lighter`) checked in its place, in the same
// transaction, and, when it has room for neither, both again once the job's
// earlier items are written as their kind's smaller outcomes (`lighter`,
// `JobHandler.lighter`); `adds`, what its handler added; and `addsRefused`,
// whether the database refused those adds for good, so that each is dropped.
interface Ending {
  readonly check?: {
    readonly bytes: number
    readonly count: boolean
    readonly smaller?: { readonly kept: EndedItem; readonly bytes: number } | undefined
    readonly lighter?: JobHandler<unknown>["lighter"] | undefined
  } | undefined
  readonly adds?: Adds | undefined
  readonly addsRefused?: boolean | undefined
}

// Why an item of a kind that names no error for it ended with its outcome not
// kept for its size.
const overBoundReason = (detail: OverBound<unknown, unknown>) => {
  if (detail.bound === "item") {
    const took = detail.bytes === undefined ? `more than ${maxStringLength} characters` : `${detail.bytes} bytes`
    return `its outcome took ${took}, more than the ${detail.maxOutcomeBytes} bytes one item's may`
  }
  const keeps = `its job keeps at most ${detail.maxStoredBytes} bytes, and `
  if (detail.outcome !== undefined) return `${keeps}its outcome would have taken it past them`
  return `${keeps}had reached them, so it ${detail.started ? "was not started again" : "never started"}`
}

// The most bytes the outcome of an item the queue gave up on takes as it is
// kept: enough for any reason of its own, while one with a long error in it,
// as one naming a value that did not encode can be, is cut short. It counts
// toward no job's bound, so it is kept small, and never more than one item's
// outcome may take, for a kind that bounds it, so that what is set aside for
// one item's outcome covers it too.
const maxAbandonedBytes = 16_384

const abandonedOutcome = (reason: string) => JSON.stringify({ _tag: "Abandoned", reason })

// An item the queue gave up on, as it is kept, in at most `maxBytes`, its
// kind's bound for one item's outcome, and at most `maxAbandonedBytes`.
// Written directly, since a string always encodes: the queue never loses
// why it gave up, though it may cut it short.
const abandoned = (reason: string, maxBytes?: number): EndedItem => {
  const most = Math.min(maxBytes ?? maxAbandonedBytes, maxAbandonedBytes)
  // Each character takes at least a byte, so a longer reason cannot fit,
  // and is never written whole: as JSON it could be too long for a string.
  if (reason.length <= most) {
    const whole = abandonedOutcome(reason)
    if (Buffer.byteLength(whole) <= most) return { status: "abandoned", outcome: whole }
  }
  // The first `characters` of it, never half of a character, and an ellipsis.
  const cut = (characters: number) => {
    const code = reason.charCodeAt(characters - 1)
    return abandonedOutcome(`${reason.slice(0, code >= 0xd800 && code <= 0xdbff ? characters - 1 : characters)}…`)
  }
  // The most characters that fit, each one of them at least a byte.
  let fits = 0
  let over = Math.min(reason.length, most) + 1
  while (over - fits > 1) {
    const middle = Math.floor((fits + over) / 2)
    if (Buffer.byteLength(cut(middle)) <= most) fits = middle
    else over = middle
  }
  // A kind's bound is at least `minOutcomeBytes`, which always holds the
  // ellipsis and the start of why.
  return { status: "abandoned", outcome: cut(fits) }
}

// Effect's log lines, made never to fail: a logger that throws, as one
// writing JSON does for a string too long for V8, loses its line, never what
// the queue was doing.
const logWarning = (...message: ReadonlyArray<unknown>) =>
  Effect.logWarning(...message).pipe(Effect.catchCause(() => Effect.void))
const logInfo = (...message: ReadonlyArray<unknown>) =>
  Effect.logInfo(...message).pipe(Effect.catchCause(() => Effect.void))
const logError = (...message: ReadonlyArray<unknown>) =>
  Effect.logError(...message).pipe(Effect.catchCause(() => Effect.void))

// What `write` gives, cut to `maxAbandonedBytes` characters, as many as an
// abandoned outcome could hold, each taking at least a byte, so that what is
// added to it never makes a string too long for V8; or, should it throw, as
// `String` does for a value that does not convert to text, a phrase naming
// `what` as one that does not.
const textOf = (write: () => string, what: string) => {
  try {
    const text = write()
    return text.length > maxAbandonedBytes ? text.slice(0, maxAbandonedBytes) : text
  } catch {
    return `${what} that cannot be written as text`
  }
}

// What a defect says, without its stack. An error without a message of text,
// as Effect's own `NoSuchElementError` can be, is written as `String` writes
// it, and one that does not convert to text, as an object with no prototype
// does not, is named as such.
const defectMessage = (defect: unknown) =>
  textOf(() => {
    const own: unknown = defect instanceof Error ? defect.message : undefined
    return typeof own === "string" ? own : String(defect)
  }, "a defect")

// Whether what `JSON.stringify` threw is V8's refusal of a string past its
// longest, checked so that the check itself never throws, as reading a thrown
// value's `message` can.
const isTooLongForString = (error: unknown) => {
  try {
    return error instanceof RangeError && error.message === "Invalid string length"
  } catch {
    return false
  }
}

// The most characters of a defect's cause, as Effect renders it for a log,
// with its message, its stack and any error it wraps, that the log is given:
// a few stacks' worth, and as JSON, at most six characters each, far below
// the longest string.
const maxLoggedCauseLength = 65_536

// Logs a defect an item died of, with its cause as Effect renders it, unless
// that rendering, which a logger writing JSON writes again, is longer than
// `maxLoggedCauseLength`, as a long message of any kind of defect or of an
// error it wraps makes it, or cannot be built at all, as for an object
// holding a string too long to write as JSON: the log then has the start of
// the defect's message alone.
const logDied = (cause: Cause.Cause<unknown>) =>
  Effect.suspend(() => {
    let rendered: string | undefined
    try {
      rendered = Cause.pretty(cause)
    } catch {
      rendered = undefined
    }
    if (rendered !== undefined && rendered.length <= maxLoggedCauseLength) {
      return logWarning("A job's item died", cause)
    }
    const told = rendered === undefined ? "that cannot be rendered" : `of ${rendered.length} characters as logged`
    return logWarning(
      "A job's item died",
      `of a defect whose cause, ${told}, begins: ${defectMessage(Cause.squash(cause))}`
    )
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
  run: (item: Item, context: ItemContext<Item>) => Effect.Effect<Result, Failure | HandBack, R>
): JobHandler<R> => {
  const decodeInput = Schema.decodeEffect(kind.itemJson)
  const encodeOutcome = Schema.encodeEffect(kind.outcomeJson)
  const decodeOutcome = Schema.decodeEffect(kind.outcomeJson)
  const encodeItem = Schema.encodeEffect(kind.itemJson)
  const { siteOf, overBoundError, lighter, maxOutcomeBytes, maxInputBytes, keyOf, labelOf } = kind
  // A result's label, when its kind gives one of the form the queue keeps.
  const labelled = (result: Result): { readonly label?: string } => {
    const label = labelOf?.(result)
    return label === undefined || !labelForm.test(label) ? {} : { label }
  }
  // What one start adds, kept as it adds it: each item encoded and measured
  // as it is given, and kept within `maxAddsPerItem` items, `maxAddBytesPerItem`
  // bytes and its kind's bounds for one, the rest dropped and counted, so
  // that what the queue holds of a start's adds is bounded however much it
  // gives, and an item past the count is not even encoded. A start's adds
  // run one at a time, however many fibers of its handler add at once, so
  // that one item at most is being encoded, and so held unmeasured, for each
  // start. `close` closes them as the handler exits, however it exits, so
  // that an add after, as from a fiber of the handler's that outlives it, or
  // one given its context, does nothing: it neither encodes nor keeps an
  // item. `taken` gives them then: none if it gave none, or why one could not
  // be kept, as one its kind's schema does not encode.
  const startAdds = () => {
    const items: Array<Adds["items"][number]> = []
    let given = 0
    let dropped = 0
    let bytes = 0
    let unkept: string | undefined
    let closed = false
    const oneAtATime = Semaphore.makeUnsafe(1)
    // One add, in its turn among the start's.
    const addInTurn = (added: ReadonlyArray<Item>) =>
      Effect.gen(function*() {
        for (const item of added) {
          if (closed) return
          const index = given++
          if (unkept !== undefined) continue
          if (items.length >= maxAddsPerItem) {
            dropped++
            continue
          }
          const encoded = yield* Effect.result(encodeItem(item))
          // Checked again once encoded, as the encoding may yield and the
          // handler exit meanwhile.
          if (closed) return
          if (Result.isFailure(encoded)) {
            unkept = `the item it added at ${index} is not an item of kind ${kind.name}: ${encoded.failure.message}`
            continue
          }
          const input = encoded.success
          const key = keyOf?.(item) ?? null
          const site = siteOf?.(item) ?? null
          const itemBytes = keptBytesOf(input, key)
          if (
            (maxInputBytes !== undefined && itemBytes > maxInputBytes) ||
            Buffer.byteLength(site ?? "") > maxSiteBytes || bytes + itemBytes > maxAddBytesPerItem
          ) {
            dropped++
            continue
          }
          bytes += itemBytes
          items.push({ input, key, site })
        }
      })
    const add = Effect.fn("JobQueue.add")(function*(added: ReadonlyArray<Item>) {
      // An add made after the handler has exited is refused before it waits
      // for anything, as for the turn of an earlier add whose encoding a
      // fiber that outlives the handler holds.
      if (closed) return
      yield* oneAtATime.withPermits(1)(addInTurn(added))
    })
    const close = () => {
      closed = true
    }
    const taken = (): { readonly adds: Adds } | { readonly unkept: string } | undefined =>
      unkept !== undefined ? { unkept } : given === 0 ? undefined : { adds: { items: [...items], dropped } }
    return { add, close, taken }
  }
  // The kind's error in place of an outcome, as it is kept; without one, or
  // should it not encode, the item is abandoned with the reason.
  const replacement = (detail: OverBound<Result, Failure>): Effect.Effect<EndedItem> =>
    overBoundError === undefined
      ? Effect.succeed(abandoned(overBoundReason(detail), maxOutcomeBytes))
      : encodeOutcome({ _tag: "Failed", error: overBoundError(detail) }).pipe(
        // Kept only within the kind's bound for one item's outcome, as any
        // outcome is: a larger one gives way to the queue's own, cut to it.
        Effect.flatMap((encoded) =>
          maxOutcomeBytes !== undefined && Buffer.byteLength(encoded) > maxOutcomeBytes
            ? logWarning(
              "A job's item's error in place of its outcome takes more than one item's outcome may, so it is not kept"
            ).pipe(
              Effect.annotateLogs({ kind: kind.name, bytes: Buffer.byteLength(encoded), maxOutcomeBytes }),
              Effect.as(abandoned(overBoundReason(detail), maxOutcomeBytes))
            )
            : Effect.succeed<EndedItem>({ status: "failed", outcome: encoded })
        ),
        Effect.catch((error) =>
          logWarning("A job's item's error in place of its outcome could not be kept", error).pipe(
            Effect.as(abandoned(overBoundReason(detail), maxOutcomeBytes))
          )
        )
      )
  const refusedOf = (outcome: ItemOutcome<Result, Failure>) => (refusal: Refusal) =>
    replacement(refusal.bound === "job" ? { ...refusal, outcome, started: true } : { ...refusal, outcome })
  const encodeJsonValue = Schema.encodeEffect(kind.outcomeJsonValue)
  // The outcome as it is kept: its JSON value, then that value written as a
  // string, apart, so that a value too long for one string is known as such,
  // where Effect's own encoding to a string would say only that it does not
  // encode; the queue decides what such an item ends with. Any other outcome
  // that does not encode ends its item abandoned.
  // The kind's smaller outcome for `outcome`, as it is kept, if it gives one that encodes.
  const lighterOf = (status: "succeeded" | "failed", outcome: ItemOutcome<Result, Failure>) => {
    const smaller = lighter?.(outcome)
    return smaller === undefined
      ? Effect.succeed({})
      : encodeOutcome(smaller).pipe(
        Effect.map((encoded) => ({ lighter: { status, outcome: encoded, refused: refusedOf(smaller) } })),
        Effect.catch(() => Effect.succeed({}))
      )
  }
  const ended = (status: "succeeded" | "failed", outcome: ItemOutcome<Result, Failure>) =>
    encodeJsonValue(outcome).pipe(
      Effect.flatMap((value) =>
        Effect.try({
          try: () => JSON.stringify(value),
          catch: (error) =>
            new OutcomeUnwritten({
              tooLong: isTooLongForString(error),
              reason: textOf(() => String(error), "an error")
            })
        })
      ),
      Effect.map((encoded): EndedItem => ({ status, outcome: encoded, refused: refusedOf(outcome) })),
      Effect.catch((error) =>
        Effect.succeed(
          error._tag === "OutcomeUnwritten" && error.tooLong
            ? { status, outcome: "", refused: refusedOf(outcome), tooLong: error.reason }
            : abandoned(
              `its outcome cannot be kept: ${error._tag === "OutcomeUnwritten" ? error.reason : error.message}`,
              maxOutcomeBytes
            )
        )
      ),
      Effect.flatMap((item) =>
        item.refused === undefined ? Effect.succeed(item) : lighterOf(status, outcome).pipe(
          Effect.map((smaller): EndedItem => ({ ...item, ...smaller }))
        )
      ),
      Effect.map(Option.some)
    )
  return {
    kind: kind.name,
    maxOutcomeBytes,
    maxInputBytes: kind.maxInputBytes,
    keyed: keyOf !== undefined,
    givesLabels: labelOf !== undefined,
    waiting: (maxStoredBytes, started) => replacement({ bound: "job", maxStoredBytes, outcome: undefined, started }),
    lighter: (outcome) => {
      if (lighter === undefined) return Effect.succeed(undefined)
      return decodeOutcome(outcome).pipe(
        Effect.flatMap((decoded) => {
          const smaller = lighter(decoded)
          return smaller === undefined ? Effect.succeed(undefined) : encodeOutcome(smaller)
        }),
        Effect.catch(() => Effect.succeed(undefined))
      )
    },
    namesSites: siteOf !== undefined,
    siteOf: (input) =>
      siteOf === undefined
        ? Effect.succeed(undefined)
        : decodeInput(input).pipe(Effect.map(siteOf), Effect.catch(() => Effect.succeed(undefined))),
    run: (input, started) =>
      decodeInput(input).pipe(
        Effect.matchEffect({
          onFailure: (error) =>
            Effect.succeed(
              Option.some(
                abandoned(
                  `its input no longer reads as an item of kind ${kind.name}: ${error.message}`,
                  maxOutcomeBytes
                )
              )
            ),
          onSuccess: (item) => {
            const { add, close, taken } = startAdds()
            // Its outcome with its adds, for one that gave any and ended with
            // a result or an error: one the queue abandons adds nothing, and
            // so neither does one whose adds cannot be kept, which it
            // abandons for that.
            const withAdds = (outcome: Effect.Effect<Option.Option<EndedItem>>) =>
              Effect.map(outcome, (option) => {
                const adds = taken()
                if (adds === undefined || Option.isNone(option) || option.value.status === "abandoned") return option
                return "unkept" in adds
                  ? Option.some(abandoned(`its adds cannot be kept: ${adds.unkept}`, maxOutcomeBytes))
                  : Option.some({ ...option.value, adds: adds.adds })
              })
            // The adds close as the handler exits, before its outcome is
            // encoded, which may yield, by a finalizer, which runs on every
            // exit, interruption included. The handler is called inside it,
            // never before: a fiber interrupted before its first step runs no
            // finalizer, but then no handler has been given the adds either.
            return Effect.suspend(() => run(item, { ...started, add })).pipe(
              Effect.ensuring(Effect.sync(close)),
              Effect.exit,
              Effect.flatMap(Exit.match({
                onSuccess: (result) =>
                  withAdds(ended("succeeded", { _tag: "Succeeded", result })).pipe(
                    // Never on the queue's own outcome, as one that could not be kept.
                    Effect.map(
                      Option.map((kept) => kept.status === "succeeded" ? { ...kept, ...labelled(result) } : kept)
                    )
                  ),
                onFailure: (cause) =>
                  Option.match(Cause.findErrorOption(cause), {
                    onSome: (error: Failure | HandBack) =>
                      isHandBack(error)
                        ? Effect.succeed(Option.none())
                        : withAdds(ended("failed", { _tag: "Failed", error })),
                    onNone: () =>
                      // The reason is kept and shown to whoever reads the
                      // item, so it gives the defect's message alone; the
                      // cause, with its stack, goes to the log.
                      logDied(cause).pipe(
                        Effect.as(
                          Option.some(abandoned(`it died: ${defectMessage(Cause.squash(cause))}`, maxOutcomeBytes))
                        )
                      )
                  })
              }))
            )
          }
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
  /**
   * How many of a Site's items run at once in this Engine at most: as many as
   * its requests in flight, `Infinity` when they have no limit.
   */
  readonly maxInFlight: number
  /** The least time between two of a Site's items starting in this Engine: as between its requests' starts. */
  readonly intervalMs: number
  /**
   * The Sites whose items wait in the queue for now, each with when they may
   * start again, on the monotonic clock (`Monotonic`), as the politeness
   * limits keep their holds.
   */
  readonly holds: Effect.Effect<ReadonlyMap<Site, Monotonic.Moment>>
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
   * Engine's queue removes it at a look, once a minute, as the room on its
   * disk allows, but for one a stream of that Engine's follows while it
   * reads (`events`). A job keeps the time it was given as it ended, which
   * its summary told its client, whatever the setting of another Engine, or
   * of this one later.
   */
  readonly keepEndedFor?: Duration.Input
  /**
   * How many bytes one job submitted to this Engine keeps at most: its
   * items' inputs, with their keys, and the outcomes its handlers gave, as SQLite keeps them,
   * in UTF-8. A job keeps the bound it was submitted with, whatever the
   * setting of another Engine, or of this one later. One submitted before
   * jobs had bounds is checked against the bound of each Engine that runs
   * it, until one finds it full; that Engine's bound is then kept with it,
   * so that every Engine after tells the same. The outcome that would take
   * it past them is not kept: its item ends with its kind's error for that,
   * and from then each item of the job waiting ends with its kind's error
   * for that, a few at a time, none starting, while those running end as
   * they would, each kept if it fits. Those short outcomes are not counted,
   * nor the queue's own for an item it gave up on, each of at most 16,384
   * bytes. A job whose inputs alone take more is not queued. Without it, a
   * job keeps as much as its items give.
   */
  readonly maxStoredBytes?: number
  /**
   * The free space the queue keeps on its database's disk, how to read the
   * room there, and the most one item running may still write. Before it
   * starts an item, in the transaction that claims it, the room must keep
   * the floor once each item running, in any Engine on the database, and
   * the one it starts have written the most their outcomes may (the
   * floor's `itemBytes`, or a kind's `maxOutcomeBytes` if more): an item
   * counts until the transaction that ends it, and so do the cache's files
   * this Engine is writing. Every write to the database counts twice, in
   * its pages and in its write-ahead log, and what the log holds already
   * counts as pages a checkpoint may still copy. The file system's free
   * space alone keeps 64 MiB of the floor and one transaction of a removal,
   * an item's worst case and a transaction of a job's events apart, or all
   * of a smaller floor (`Storage.keptOnFileSystem`).
   * - Short of room for the floor and one item, no item of any job starts:
   *   each job with an item left to start, its Site not held back, is
   *   marked as waiting, with `JobWaiting`. While any job waits, a start
   *   needs a quarter of the floor more of what it fell short of when it
   *   was marked, the room above the floor or the file system's free
   *   space: the margin that keeps a job from waiting and going on again
   *   and again near the floor, and that room an expiry frees in the
   *   database meets, when it was what fell short. Each job gets
   *   `JobResumed` as its own next item starts, by any Engine, one with no
   *   floor too. The mark is kept with the job, so every Engine, and the
   *   next to open the database, keeps to it.
   * - Short of room only for every item running and the next, or only for
   *   the margin of the jobs that wait, the next waits, without an event,
   *   until one running ends or the margin is met.
   * - Room that cannot be read leaves jobs as they are: those that wait
   *   keep waiting, and the others' items start as without a floor.
   *
   * A job whose inputs, as SQLite keeps them, do not fit above the floor is
   * not queued. Without it, the queue starts items whatever room is left.
   */
  readonly floor?: Floor
  /**
   * The politeness limits, for the items of kinds that name their Sites:
   * without them, items start in their order however busy their Sites are.
   */
  readonly sites?: SiteGate
  /**
   * The tables of other modules that keep rows for a job, whose rows of a
   * job its removal removes first. Without them, a removal removes only the
   * queue's own rows.
   */
  readonly jobTables?: ReadonlyArray<JobTable>
  /**
   * What keeps a job past its time, for another module that finishes what a
   * job began. Without it, a job is no longer found, and is removed, once
   * its time has passed.
   */
  readonly removalHold?: RemovalHold
}

/**
 * What keeps a job past its time, for another module that finishes what a
 * job began after the job ended, as a Crawl's webhook's sender does: while a
 * job is among `jobs`, it is kept as it was before its time, found by every
 * reader, and not removed, for `atMost` past its time at most, after which
 * it is no longer found, and removed, as any other. A removal that has begun
 * goes on whatever `jobs` says.
 */
export interface RemovalHold {
  /**
   * The jobs whose removal waits, as a subquery of the database's that
   * gives their ids in a column `job_id`.
   */
  readonly jobs: (sql: SqlClient.SqlClient) => Statement.Fragment
  readonly atMost: Duration.Duration
}

/**
 * A table of another module's that keeps rows for a job, by a `job_id`
 * column: the queue removes a job's rows there first, in a transaction of
 * their own that begins the job's removal, before any of its events or
 * items. So what they keep is kept no longer than the job can be read, and
 * none of them is left once its removal has begun. That transaction waits,
 * as every one of a removal does, while the floor could not hold the bytes
 * of the rows' `counted` columns; a job's rows in all the tables must fit
 * the part of the floor kept for one removal, which holds an item's input
 * and outcome, or its removal may wait for good at the floor.
 */
export interface JobTable {
  readonly name: string
  /**
   * The columns whose values may be large, whose bytes, as SQLite keeps
   * them, a removal counts against the floor; as of an item's rows, a row's
   * numbers and ids are not counted.
   */
  readonly counted: ReadonlyArray<string>
}

/**
 * The jobs the queue stores, by `id` and `kind`, as a subquery for another
 * module's statements that must check a job in the same statement, so that
 * the queue's tables stay its own to change. A job is among them until its
 * removal has removed it, past its time too, unlike `jobsKeptAt`'s, which
 * are the jobs a reader would find.
 */
export const storedJobs = (sql: SqlClient.SqlClient): Statement.Fragment => sql`(SELECT id, kind FROM jobs)`

/**
 * Every stored job's events, by `job_id`, `sequence`, its number within the
 * job, and `type`, its tag (`JobEvent`), as a subquery for another module's
 * statements that read a job's events beside rows of its own, so that the
 * queue's tables stay its own to change.
 */
export const jobEvents = (sql: SqlClient.SqlClient): Statement.Fragment =>
  sql`(SELECT job_id, sequence, type FROM job_events)`

// Whether the job a query names `j` is kept past its time at `at` by `hold`:
// named by it, no more than `atMost` past its time, and its removal not
// begun, which goes on whatever the hold says.
const heldPastBy = (sql: SqlClient.SqlClient, at: number, hold: RemovalHold | undefined) =>
  hold === undefined ? sql.literal("0") : sql`(j.expires_at <> ${removalBegun}
    AND j.expires_at > ${at - Duration.toMillis(hold.atMost)}
    AND j.id IN (SELECT job_id FROM ${hold.jobs(sql)}))`

// Whether the job a query names `j` is still kept at `at`, with `hold`: a
// job past its time, and not held past it, is no longer found, though its
// removal, which takes several transactions for a large job, may not have
// ended. A removal sets its job's time to `removalBegun`, the epoch, in the
// transaction that removes its first rows, so a statement that reads a job
// and its rows together, with this, finds either all of it or nothing,
// whatever time it read.
const stillKeptBy = (sql: SqlClient.SqlClient, at: number, hold: RemovalHold | undefined) =>
  sql`(j.expires_at IS NULL OR j.expires_at > ${at} OR ${heldPastBy(sql, at, hold)})`

/**
 * The jobs the queue, given `hold` (`JobQueueOptions.removalHold`), keeps at
 * `at`, in milliseconds since 1970, by `id`, as a subquery for another
 * module's statement that must know, in that statement, whether a job will
 * still be found at a moment to come, so that the queue's tables stay its
 * own to change. A job is among them when every reader would find it then,
 * the hold read as it is now: one that has not ended, one whose time comes
 * after `at`, or one the hold names that is no more than its `atMost` past
 * its time by then; never one whose removal has begun.
 */
export const jobsKeptAt = (
  sql: SqlClient.SqlClient,
  at: number,
  hold: RemovalHold | undefined
): Statement.Fragment => sql`(SELECT j.id FROM jobs j WHERE ${stillKeptBy(sql, at, hold)})`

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
  cancelled: Count,
  dropped_items: Count,
  max_items: Schema.NullOr(Count),
  // `json_group_object` gives `{}` for no rows.
  labels: Schema.fromJsonString(Schema.Record(Schema.String, Count))
}))

const ItemRows = Schema.Array(Schema.Struct({
  position: Count,
  // Whether any item of the job follows this one, as `EXISTS` gives it.
  more: Schema.Literals([0, 1]),
  input: Schema.String,
  status: ItemStatusSchema,
  attempts: Count,
  outcome: Schema.NullOr(Schema.String),
  // What its end added and dropped, NULL for an item whose end added none.
  added: Schema.NullOr(Count),
  dropped: Schema.NullOr(Count)
}))

const EventRows = Schema.Array(Schema.Struct({
  sequence: Count,
  type: Schema.Literals(["ItemEnded", "JobEnded", "JobWaiting", "JobResumed"]),
  position: Schema.NullOr(Count),
  added: Schema.NullOr(Count),
  dropped: Schema.NullOr(Count),
  outcome: Schema.NullOr(Schema.String),
  job_status: JobStatus
}))

// The JSON at a path of an item's input, as `->` gives it, NULL when the path
// finds nothing and the text `null` for a JSON null: JSON text, which keeps
// the value as it was written, where a string SQLite gives in UTF-8 could not
// hold a lone surrogate a URL may have.
const InputValueRows = Schema.Array(Schema.Struct({ value: Schema.NullOr(Schema.String) }))

const OutcomeRows = Schema.Array(Schema.Struct({ position: Count, outcome: Schema.String }))

const ClaimRows = Schema.Array(Schema.Struct({
  job_id: JobId,
  position: Count,
  input: Schema.String,
  attempts: Count,
  lease: Schema.NullOr(Schema.String),
  status: Schema.Literals(["queued", "running"]),
  kind: Schema.String,
  site: Schema.NullOr(Site)
}))

const BoundRows = Schema.Array(Schema.Struct({ max_stored_bytes: Schema.NullOr(Count) }))

// What an add reads of its job: whether it keeps no more, its bounds, what
// it keeps, and the position after its last item.
const GrowthRows = Schema.Array(Schema.Struct({
  bounded: Schema.Literals([0, 1]),
  max_items: Schema.NullOr(Count),
  max_stored_bytes: Schema.NullOr(Count),
  stored_bytes: Count,
  next: Count
}))

const WaitingRows = Schema.Array(Schema.Struct({
  job_id: JobId,
  position: Count,
  started: Schema.Literals([0, 1]),
  kind: Schema.String,
  max_stored_bytes: Schema.NullOr(Count)
}))

// The id by which `refusedEnds` knows an item.
const refusedEndId = (item: { readonly job_id: string; readonly position: number }) => `${item.job_id}:${item.position}`

const LeaseRows = Schema.Array(Schema.Struct({ lease: Schema.NullOr(Schema.String) }))

// How many items of jobs that keep no more one claim ends at most, each in a
// transaction of its own, so that the claims take their turns between.
const endsPerCall = 20

// How long an item of a job that keeps no more whose end was refused waits
// before it is tried again: the database tells nothing when room returns.
const recheckRefusedEndEvery = Duration.seconds(1)

const DueRows = Schema.Array(Schema.Struct({ id: JobId }))

const MarkableRows = Schema.Array(Schema.Struct({ id: JobId, sequence: Schema.Int }))

const DueJobRows = Schema.Array(Schema.Struct({ id: JobId, expires_at: Schema.Int }))

const WaitingForRoomRows = Schema.Array(
  Schema.Struct({ floor: Schema.Literals([0, 1]), file_system: Schema.Literals([0, 1]) })
)

// The mark of a job that waits (`waiting_for_room`): for the room above the
// floor, or for the file system's free space.
const markOf = { floor: 1, fileSystem: 2 } as const

// What the queue warns as it starts no item, for what it is short of.
const waitingMessage = {
  fileSystem:
    "The job queue starts no item: its disk's file system has too little free space for an item's log copy and the part of the floor it keeps alone",
  floor: "The job queue starts no item: its disk has too little room above its floor",
  margin: "The job queue starts no item: its disk has room above its floor, but not the margin jobs that wait ask"
} as const

// Whether any job waits for room, for the room above the floor or for the
// file system's free space, with the bytes held for files being written.
interface Waiting {
  readonly pending: number
  readonly waitingForFloor: boolean
  readonly waitingForFileSystem: boolean
}

const RowIds = Schema.Array(Schema.Struct({ id: Schema.Int }))

// How many rows a job keeps in a table of another module's, and their counted bytes.
const JobTableRows = Schema.Tuple([Schema.Struct({ rows: Count, bytes: Count })])

const ItemSizeRows = Schema.Array(
  Schema.Struct({
    id: Schema.Int,
    input_id: Schema.NullOr(Schema.Int),
    position: Schema.Int,
    bytes: Count,
    key_bytes: Schema.NullOr(Count)
  })
)

// Whether a row of `id`, if any, follows the row of `previous` in its table,
// by their row ids: none at all lies apart from it.
const follows = (id: number | null, previous: number | null) =>
  id === null || (previous !== null && id === previous + 1)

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
 * What a claim gave: an item, or, when it took none, when it looked, on the
 * wall clock, and the Sites it kept back, each with when it may start one, on
 * the monotonic clock (`Monotonic`), so that the idle loop wakes for what
 * this claim refused, however long it took.
 */
type ClaimResult =
  | { readonly _tag: "Claimed"; readonly claim: Claim }
  | {
    readonly _tag: "NoneReady"
    readonly at: number
    readonly kept: ReadonlyMap<Site, Monotonic.Moment>
    /**
     * When to look again, on the monotonic clock: at the room, while items
     * wait for it, or for an item whose end was refused.
     */
    readonly recheckAt?: Monotonic.Moment
  }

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

// How many jobs one transaction marks as waiting for room.
const marksPerTransaction = 20

// How often an Engine whose items wait for room on its disk reads the room
// again: a file freed elsewhere, or another Engine's removal, tells it nothing.
const recheckRoomEvery = Duration.seconds(1)

// How many items' Sites one claim gives at most, for the items queued before
// their kinds' items named Sites, so that no claim holds the lock long: the
// next claim goes on with the rest.
const sitesPerTransaction = 200

// How many items' rows a submit writes in one statement: five values each,
// well within SQLite's 32,766 a statement.
const itemRowsPerStatement = 1_000

// How often an Engine removes the jobs it no longer keeps.
const removeEvery = Duration.minutes(1)

// How long an Engine leaves a job that a stream of its own follows to that
// stream, past the job's time and past the last event the stream took: a
// pass of its removal, so that a stream that reads on keeps it, and one
// that stops reading keeps it no longer than two passes.
const followedFor = Duration.toMillis(removeEvery)

/**
 * @internal The time a removal sets its job's to in its first transaction,
 * before it deletes anything: the epoch, as earlier versions of the
 * Engine also wrote. No job's own time is the epoch or before, but under a
 * test's clock, so a time at or before it tells a job whose removal has
 * begun from one whose time passed.
 */
export const removalBegun = 0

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
// The floor of free space relies on a removal writing no more to the log at a
// time than the part of it kept for one removal counts, one item's worst case
// and one transaction's events apart (`Storage.keptOnFileSystem`): a
// transaction of events alone, or of items within that part, stays under
// it, and Storage's own checkpoint folds the log back once it passes
// `Storage.checkpointAtBytes`.
const removePerTransaction = 20
const removeBytesPerTransaction = 2_000_000

// The most a transaction of a job's events writes beside the pages a removal
// counts for its own: each event but the first may lie apart from the one
// before it, among those of the jobs whose items ended between the job's own
// (`writtenBytesOfApartRow`).
const removedEventsApartBytes = (removePerTransaction - 1) * writtenBytesOfApartRow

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
      const { sql, newer } = yield* Storage
      const leaseMillis = Duration.toMillis(options.lease ?? Duration.seconds(30))
      const renewEvery = Duration.millis(leaseMillis / 3)
      const maxAttempts = options.maxAttempts ?? 3
      const keepEndedForMillis = Duration.toMillis(options.keepEndedFor ?? Duration.millis(defaultJobRetentionMs))
      const maxStoredBytes = options.maxStoredBytes
      // A job's bound: its own, or for one submitted before jobs had bounds,
      // this Engine's, so that no job keeps more than an Engine's bound
      // from the upgrade on.
      const boundOf = (column: Statement.Fragment) => sql`COALESCE(${column}, ${maxStoredBytes ?? null})`
      const handlers = new Map(options.handlers.map((handler) => [handler.kind, handler]))
      const kinds = [...handlers.keys()]
      // The kinds run here whose items name Sites.
      const sitedKinds = options.handlers.filter((handler) => handler.namesSites).map((handler) => handler.kind)
      // The kinds run here that give no labels, as a Batch's, by the handler
      // that runs each: a summary of one of their jobs counts none. A kind
      // not run here may give them, as one of a newer Engine on the same
      // database can. A kind is taken to give labels or not by its name
      // alone: should a newer Engine give labels to a kind run here without
      // them, its summaries would count them and this Engine's would not.
      const unlabelledKinds = [...handlers.values()].filter((handler) => !handler.givesLabels).map(({ kind }) => kind)
      const sites = options.sites
      // How many of each Site's items run in this Engine, and when it last
      // claimed one, counted as they are claimed, one claim at a time, so
      // that two item loops never both take a Site's last place or start.
      const runningOfSite = new Map<Site, number>()
      // The items this Engine runs, from their claim until their run ends,
      // and those whose run ended without their end written or their hand
      // back, left to their lease, each with when that runs out, so that it
      // can name those on their last start as it stops writing
      // (`nameLastStarts`).
      const claimsRunning = new Set<Claim>()
      const leftToLease = new Map<Claim, number>()
      // Keeps `claim` among the items left to their lease, from `now`, and
      // drops those whose lease has run out, which any Engine may take up.
      const leaveToLease = (claim: Claim, now: number) => {
        for (const [left, until] of leftToLease) if (until <= now) leftToLease.delete(left)
        leftToLease.set(claim, now + leaseMillis)
      }
      // The streams of this Engine that follow each job's events, how many,
      // when one last took an event, and how many are inside a read, waits
      // for their caller's turn included: this Engine leaves a job they
      // follow to them while one is inside a read, and for `followedFor` past
      // the later of the last take and the job's time, so that they are given
      // every event to its end, even of one kept for no time once it ends.
      const followers = new Map<
        JobId,
        { readonly streams: number; readonly tookAt: number; readonly reading: number }
      >()
      const { floor } = options
      // The most bytes one item running may still write in the database: for
      // the floor's own figure, or the most one item's outcome of the kinds
      // run here may take, whichever is more.
      const outcomeBytes = floor === undefined
        ? 0
        : Math.max(floor.itemBytes, ...options.handlers.map((handler) => handler.maxOutcomeBytes ?? 0))
      const itemWrittenBytes = floor === undefined ? 0 : writtenBytesOfValue(outcomeBytes)
      // The part of the floor the file system keeps alone, for the Engine's
      // own writes and one transaction of a removal: of one item, its input,
      // its Site, at most `maxSiteBytes`, and its outcome, of any kind, since
      // any Engine removes any job past its time: the floor's figures, or
      // those of the kinds run here, whichever are more. An item of a kind with keys may
      // be all key, which its index holds a copy of too: of a kind that
      // bounds no input, as much as the floor's figure for one. The floor's
      // figure counts that copy whatever kinds run here, since the job
      // removed may be of a kind with keys that this Engine does not run.
      // A removal takes a job's events in transactions of their own, of
      // rows that may lie apart (`removedEventsApartBytes`): their sum with
      // the item's holds a transaction of either.
      const removalBytes = floor === undefined ? 0 : outcomeBytes + maxSiteBytes +
        Math.max(
          inputWithKeyBytes(floor.inputBytes, true),
          ...options.handlers.map((handler) =>
            inputWithKeyBytes(handler.maxInputBytes ?? floor.inputBytes, handler.keyed)
          )
        ) + removedEventsApartBytes
      const removalWrittenBytes = floor === undefined ? 0 : writtenBytesOfRemoval(removalBytes)
      // The most of items' values, keys and rows apart that one transaction
      // of a removal takes, but for its first item, which it takes however
      // large: `removeBytesPerTransaction`, and no more than the part of the
      // floor kept for one removal counts, so that every transaction fits
      // that part where one item's figure is the smaller.
      const removeBytes = floor === undefined
        ? removeBytesPerTransaction
        : Math.min(removeBytesPerTransaction, removalBytes)
      const keptBytes = floor === undefined ? 0 : keptOnFileSystem(floor.bytes, removalWrittenBytes)
      // What a removal leaves of it: all but its own most, which it keeps
      // for the removal, so that one can always go on at the room claims
      // and submits leave.
      const keptBesideRemovalBytes = floor === undefined ? 0 : keptBesideRemoval(floor.bytes, removalWrittenBytes)
      // Whether this Engine last found too little room for an item, whether
      // marking jobs as waiting was refused, and whether a removal waited for
      // room, so that each change is logged once.
      let lowOnRoom: "fileSystem" | "floor" | "margin" | undefined
      let marksRefused = false
      let removalHeld = false
      // When this Engine last claimed an item of each Site, on the monotonic
      // clock, as this Engine's own moments are, so that a step of the wall
      // clock, as from a time sync, neither holds back nor brings early the
      // Site's next item.
      const lastClaimOfSite = new Map<Site, Monotonic.Moment>()
      const claiming = yield* Semaphore.make(1)
      // Told that the database changed, by this Engine after each commit, or
      // by another, as `watchOtherEngines` finds: followers and idle item
      // loops read again. One that missed some notices still gets the last.
      const changes = yield* PubSub.sliding<void>(1)
      // Told which job was cancelled here, so its running items stop at once.
      const cancellations = yield* PubSub.unbounded<JobId>()

      const notify = PubSub.publish(changes, undefined)

      // Runs an effect in a transaction, where a SqlError the client gives as
      // a defect, when a rollback fails, is a storage failure like any other.
      const transaction = inTransaction(sql, {
        statement: (error) => storageFailed(error),
        end: (error) => storageFailed(error, `a transaction could not be committed or rolled back: ${reasonOf(error)}`)
      })

      // Records an event of `job`, numbered after its last, with what an
      // item's end added and dropped, if its handler added any, and its
      // kind's label for its result, if it has one.
      const appendEvent = (
        job: JobId,
        type: "ItemEnded" | "JobEnded" | "JobWaiting" | "JobResumed",
        position: number | null,
        { counts, label }: {
          readonly counts?: { readonly added: number; readonly dropped: number } | undefined
          readonly label?: string | undefined
        } = {}
      ) =>
        sql`INSERT INTO job_events (job_id, sequence, type, position, added, dropped, label)
          VALUES (${job}, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM job_events WHERE job_id = ${job}), ${type},
            ${position}, ${counts?.added ?? null}, ${counts?.dropped ?? null}, ${label ?? null})`

      // Adds the items of `adds` to `job`, after every item it holds, in the
      // transaction that records the outcome of the item whose handler added
      // them, before that outcome, which is then written with how many it
      // added and dropped, as it gives them.
      // The transaction began with the database's lock (`BEGIN IMMEDIATE`),
      // so what it reads of the job, its keys among it, is what every Engine
      // on the database has written, until it commits. An item whose key
      // the job holds, or an item before it in `adds` has, is passed over;
      // one past the most items the job holds, the bytes it keeps or the room
      // above the floor is dropped, and the job goes on. A job that keeps no
      // more, its bytes reached, adds none, nor do adds `refused`, whose
      // write the database refused for good: each item of theirs that is not
      // passed over is dropped.
      const addItems = Effect.fn("JobQueue.addItems")(function*(job: JobId, adds: Adds, refused: boolean) {
        const [state] = yield* sql`SELECT bounded, max_items, max_stored_bytes, stored_bytes,
            (SELECT COALESCE(MAX(position), -1) + 1 FROM job_items WHERE job_id = ${job}) AS next
          FROM jobs WHERE id = ${job}`.pipe(Effect.flatMap(decode(GrowthRows)))
        // Never: `endItem` found the item by its lease in this transaction,
        // which holds the database's lock, so its job is there.
        if (state === undefined) return { added: 0, dropped: adds.dropped + adds.items.length }
        const addsNone = refused || state.bounded === 1
        // Each key looked up alone, through the index of keys, so that no
        // statement builds a temporary table of keys, which SQLite may
        // write to a file of its own, outside the room the floor reads.
        const held = new Set<string>()
        for (const key of new Set(adds.items.flatMap((item) => item.key === null ? [] : [item.key]))) {
          const found = yield* sql`SELECT key FROM job_item_inputs WHERE job_id = ${job} AND key = ${key}`
          if (found.length > 0) held.add(key)
        }
        const mostItems = state.max_items ?? maxItemsOfJob
        const bound = state.max_stored_bytes ?? maxStoredBytes
        // The room, read with the item that ends counted as running, as it
        // still is until its outcome is written after its adds, since what
        // it wrote may not have reached the disk before the commit; and a
        // room that cannot be read is no reason to drop, as for a submit.
        let room: { readonly read: Room; readonly pendingBytes: number; readonly guard: Floor } | undefined
        if (floor !== undefined && !addsNone) {
          const pendingBytes = yield* floor.pending.bytes
          const read = yield* Effect.option(floor.room)
          if (Option.isSome(read)) room = { read: read.value, pendingBytes, guard: floor }
        }
        // The rows of `bytes` of inputs and keys and of their Sites, as a
        // submit's are counted, and the keys' copies in their index
        // (`keyBytes`), as an add writes them among those the job holds.
        const fits = (bytes: number, keyBytes: number, items: number) =>
          room === undefined || holds(
            room.read,
            room.guard.bytes,
            writtenBytesOfRows(bytes, items) + keyBytes + room.read.running * itemWrittenBytes,
            { kept: keptBytes, outside: room.pendingBytes }
          )
        const chosen: Array<{ readonly position: number } & Adds["items"][number]> = []
        let next = state.next
        let stored = state.stored_bytes
        let addedBytes = 0
        let addedKeyBytes = 0
        let dropped = adds.dropped
        for (const item of adds.items) {
          if (item.key !== null) {
            if (held.has(item.key)) continue
            held.add(item.key)
          }
          const bytes = keptBytesOf(item.input, item.key)
          const rowBytes = bytes + Buffer.byteLength(item.site ?? "")
          const keyBytes = item.key === null ? 0 : writtenBytesOfAddedKey(Buffer.byteLength(item.key))
          if (
            addsNone || next >= mostItems || (bound !== undefined && stored + bytes > bound) ||
            !fits(addedBytes + rowBytes, addedKeyBytes + keyBytes, chosen.length + 1)
          ) {
            dropped++
            continue
          }
          chosen.push({ position: next, ...item })
          next++
          stored += bytes
          addedBytes += rowBytes
          addedKeyBytes += keyBytes
        }
        // Each table in one statement, as `maxAddsPerItem` keeps it within
        // SQLite's values a statement: five values a row at most.
        const [firstInput, ...otherInputs] = chosen.map(({ position, input, key }) => ({
          job_id: String(job),
          position,
          input,
          key
        }))
        const [firstItem, ...otherItems] = chosen.map(({ position, site }) => ({
          job_id: String(job),
          position,
          site,
          status: "queued",
          started: 0
        }))
        if (firstInput !== undefined && firstItem !== undefined) {
          yield* sql`INSERT INTO job_item_inputs ${sql.insert([firstInput, ...otherInputs])}`
          yield* sql`INSERT INTO job_items ${sql.insert([firstItem, ...otherItems])}`
        }
        if (chosen.length > 0 || dropped > 0) {
          yield* sql`UPDATE jobs SET stored_bytes = ${stored}, dropped_items = dropped_items + ${dropped}
            WHERE id = ${job}`
        }
        return { added: chosen.length, dropped }
      })

      // Completes `job` if none of its items is left to run.
      const completeIfDone = Effect.fn("JobQueue.completeIfDone")(function*(job: JobId, now: number) {
        const completed = yield* sql`UPDATE jobs
          SET status = 'completed', ended_at = ${now}, expires_at = ${now + keepEndedForMillis}
          WHERE id = ${job} AND status = 'running' AND NOT EXISTS (
            SELECT 1 FROM job_items WHERE job_id = ${job} AND status IN ('queued', 'running')
          ) RETURNING id`
        if (completed.length > 0) yield* appendEvent(job, "JobEnded", null)
      })

      // Writes each item of `job` that ended failed as its kind's smaller
      // outcome (`lighter`), where its kind gives one, as a block without the
      // page the site refused, all at once, and gives the bytes that freed,
      // taken off what the job keeps: so that a result is never lost to the
      // room an earlier refused page took. Run in `endItem`'s transaction,
      // once its outcome has found no room.
      const lightenEarlier = Effect.fn("JobQueue.lightenEarlier")(function*(
        job: JobId,
        lighter: JobHandler<unknown>["lighter"]
      ) {
        const rows = yield* sql`SELECT position, outcome FROM job_items
          WHERE job_id = ${job} AND status = 'failed' AND outcome IS NOT NULL`.pipe(Effect.flatMap(decode(OutcomeRows)))
        let freed = 0
        for (const { outcome, position } of rows) {
          const smaller = yield* lighter(outcome)
          const saved = smaller === undefined ? 0 : Buffer.byteLength(outcome) - Buffer.byteLength(smaller)
          if (smaller === undefined || saved <= 0) continue
          yield* sql`UPDATE job_items SET outcome = ${smaller} WHERE job_id = ${job} AND position = ${position}`
          freed += saved
        }
        if (freed > 0) yield* sql`UPDATE jobs SET stored_bytes = stored_bytes - ${freed} WHERE id = ${job}`
        return freed
      })

      // Records how an item ended, as `kept`, if `lease` is still the one it
      // holds (none for a queued item), and completes its job if it was the
      // last. With `check`, its handler's outcome of `check.bytes` is first
      // checked against its job's bound: counted toward it if it fits, as
      // when `kept` is that outcome, or, with `count` false, as when `kept`
      // is the short error in place of an outcome larger than one item's may,
      // only checked, so that its job keeps no more if it could not have held
      // it either. An outcome that does not fit is not recorded, and its job
      // keeps no more, its bound, as this Engine reads it, kept with it, from
      // this transaction on. The queue's own short outcomes are not checked.
      // Gives whether it recorded it, never twice and never for a lost
      // lease, or found no room for it. The check and the mark that the job
      // keeps no more must stay in the one transaction its caller runs this
      // in: split, another item loop, of this Engine or another, could claim
      // an item of the job, or keep a smaller outcome of it, after its job
      // was found full. No test tells the two apart, since the SQL client
      // sees transactions, not what each one runs. With `adds`, what the
      // item's handler added is added to its job, unless the queue abandons
      // the item, once its lease is known to hold, and before its outcome,
      // which is written with how many it added and dropped in one
      // statement, so that its row is written once; its label goes on its
      // `ItemEnded` event, so that a job's summary reads none of its row
      // past its status; and before the job is checked for whether it is
      // done, so that a job never completes with items it just added.
      const endItem = Effect.fn("JobQueue.endItem")(
        function*(
          job: JobId,
          position: number,
          lease: string | null,
          kept: EndedItem,
          now: number,
          { adds, addsRefused, check }: Ending = {}
        ) {
          const adding = adds !== undefined && kept.status !== "abandoned"
          if (check !== undefined || adding) {
            const held = yield* sql`SELECT 1 AS held FROM job_items
              WHERE job_id = ${job} AND position = ${position} AND lease IS ${lease}
                AND status IN ('queued', 'running')`
            if (held.length === 0) return "lost" as const
          }
          // The outcome written: the one given, or, when its job has no room for it, its kind's smaller one.
          let written = kept
          if (check !== undefined) {
            const bound = boundOf(sql`max_stored_bytes`)
            const fitsWith = (bytes: number) => {
              const within = sql`(${bound} IS NULL OR stored_bytes + ${bytes} <= ${bound})`
              return check.count
                ? sql`UPDATE jobs SET stored_bytes = stored_bytes + ${bytes} WHERE id = ${job} AND ${within} RETURNING id`
                : sql`SELECT id FROM jobs WHERE id = ${job} AND ${within}`
            }
            const fitsOrSmaller = Effect.gen(function*() {
              if ((yield* fitsWith(check.bytes)).length > 0) return kept
              if (check.smaller !== undefined && (yield* fitsWith(check.smaller.bytes)).length > 0) {
                return check.smaller.kept
              }
              return undefined
            })
            const fitting = (yield* fitsOrSmaller) ??
              (check.count && check.lighter !== undefined && (yield* lightenEarlier(job, check.lighter)) > 0
                ? yield* fitsOrSmaller
                : undefined)
            if (fitting !== undefined) written = fitting
            else {
              yield* sql`UPDATE jobs SET bounded = 1, max_stored_bytes = ${bound} WHERE id = ${job}`
              return "over" as const
            }
          }
          // Within this transaction, which holds the database's lock, nothing
          // else changes the item between the check of its lease and here.
          const counts = adding ? yield* addItems(job, adds, addsRefused === true) : undefined
          const updated = yield* sql`UPDATE job_items
            SET status = ${written.status}, outcome = ${written.outcome}, lease = NULL, lease_expires_at = NULL,
              ended_at = ${now}, added = ${counts?.added ?? null}, dropped = ${counts?.dropped ?? null}
            WHERE job_id = ${job} AND position = ${position} AND lease IS ${lease}
              AND status IN ('queued', 'running')
            RETURNING position`
          if (updated.length === 0) {
            // Never once its adds are written, its lease having held under the
            // lock: failing rolls them back, so that no add outlives an outcome
            // not recorded.
            if (adding) {
              return yield* new JobQueueFailed({ reason: `the item ${position} of ${job} changed as it ended` })
            }
            return "lost" as const
          }
          yield* appendEvent(job, "ItemEnded", position, { counts, label: written.label })
          yield* completeIfDone(job, now)
          return "recorded" as const
        }
      )

      // Whether the job a query names `j` is kept past its time at `now` by
      // the removal hold (`heldPastBy`), and whether it is still kept then
      // (`stillKeptBy`), as every reader, and `jobsKeptAt`, read them.
      const heldPast = (now: number) => heldPastBy(sql, now, options.removalHold)
      const jobStillKept = (now: number) => stillKeptBy(sql, now, options.removalHold)

      // Whether a job's removal has not begun, though its time may have
      // passed: a removal sets its time to `removalBegun` in its first
      // transaction, before it deletes anything.
      const removalNotBegun = sql`(j.expires_at IS NULL OR j.expires_at > ${removalBegun})`

      // The `columns` of a job's items in `range`, in order, read in one
      // statement with `jobStillKept`, so that they are all of those in
      // `range`, or none once the job's time has passed. Reads the job again
      // when there are none, which fails if it is gone.
      const itemsOfJob = <Row, Encoded>(
        job: JobId,
        kind: string,
        columns: Statement.Fragment,
        rows: Schema.Codec<ReadonlyArray<Row>, Encoded>,
        range: ItemRange
      ) =>
        Effect.gen(function*() {
          yield* findJob(job, { kind })
          const now = yield* Clock.currentTimeMillis
          const after = range.after === undefined ? sql.literal("") : sql`AND i.position > ${range.after}`
          const limit = sql`LIMIT ${range.limit}`
          const jobKept = sql`EXISTS (SELECT 1 FROM jobs j WHERE j.id = ${job} AND ${jobStillKept(now)})`
          // An item's input, `q.input`, is kept in a table of its own.
          const found = yield* (range.maxBytes === undefined
            ? sql`SELECT ${columns}
              FROM job_items i JOIN job_item_inputs q ON q.job_id = i.job_id AND q.position = i.position
              WHERE i.job_id = ${job} ${after} AND ${jobKept}
              ORDER BY i.position ${limit}`
            // The items in range with the bytes they and those before them
            // take, which SQLite reads from beside each value, none of its
            // content: then the content of those within the bound, and of
            // the first, however large, all in one statement, so that no
            // item's ending between two reads makes the part pass it. They
            // are a run from the first, read as a range of the items' key,
            // in its order, so that SQLite sorts none of their content. The
            // job's check is `sized`'s alone: with none of its rows, the
            // range's bound is NULL, and the read finds nothing.
            : sql`WITH sized AS (
                SELECT i.position, SUM(octet_length(q.input) + COALESCE(octet_length(i.outcome), 0))
                  OVER (ORDER BY i.position ROWS UNBOUNDED PRECEDING) AS took
                FROM job_items i JOIN job_item_inputs q ON q.job_id = i.job_id AND q.position = i.position
                WHERE i.job_id = ${job} ${after} AND ${jobKept}
                ORDER BY i.position ${limit}
              )
              SELECT ${columns}
              FROM job_items i JOIN job_item_inputs q ON q.job_id = i.job_id AND q.position = i.position
              WHERE i.job_id = ${job} ${after} AND i.position <= (
                SELECT MAX(position) FROM sized
                WHERE took <= ${range.maxBytes} OR position = (SELECT MIN(position) FROM sized)
              )
              ORDER BY i.position`).pipe(Effect.mapError(storageFailed), Effect.flatMap(decode(rows)))
          if (found.length === 0) yield* findJob(job, { kind })
          return found
        })

      // The job, of `kind` when given: still kept, or with `pastItsTime`, so
      // long as its removal has not begun.
      const findJob = (job: JobId, which: { readonly kind?: string; readonly pastItsTime?: boolean } = {}) =>
        Effect.flatMap(
          Clock.currentTimeMillis,
          (now) =>
            sql`SELECT kind, status FROM jobs j WHERE id = ${job} AND ${
              which.pastItsTime === true ? removalNotBegun : jobStillKept(now)
            }`
        ).pipe(
          Effect.mapError(storageFailed),
          Effect.flatMap(decode(JobRows)),
          Effect.flatMap(([row]) =>
            row === undefined || (which.kind !== undefined && row.kind !== which.kind)
              ? Effect.fail(new JobNotFound({ job }))
              : Effect.succeed(row)
          )
        )

      const submitAndRead = Effect.fn("JobQueue.submitAndRead")(function*<Item, Result, Failure>(
        kind: JobKind<Item, Result, Failure>,
        items: ReadonlyArray<Item>,
        submitOptions: SubmitOptions = {}
      ) {
        const { maxItems } = submitOptions
        if (maxItems !== undefined && !(Number.isSafeInteger(maxItems) && maxItems >= 0 && maxItems <= maxItemsOfJob)) {
          return yield* new JobQueueFailed({
            reason: `the most items a job holds must be a whole number from 0 to ${maxItemsOfJob}, not ${maxItems}`
          })
        }
        // A job holds no more items at its submit than its adds may take it to.
        const mostItems = maxItems ?? maxItemsOfJob
        if (items.length > mostItems) {
          return yield* new JobQueueFailed({
            reason: `a job of ${items.length} items cannot hold at most ${mostItems}`
          })
        }
        const encodeItem = Schema.encodeEffect(kind.itemJson)
        const encode = (item: Item, position: number) =>
          encodeItem(item).pipe(
            Effect.mapError((error) =>
              new JobQueueFailed({ reason: `item ${position} is not an item of kind ${kind.name}: ${error.message}` })
            )
          )
        // Their bytes as SQLite keeps them, in UTF-8, measured one at a
        // time, so that a job refused for its size is never held whole; and
        // their Sites', which are kept beside them, for the room they take.
        // A key counts with its item's input. Each key is known once, so
        // that a job of two items of a key is refused, not left to the
        // database's index, which would refuse it as a failed write.
        // The keys' copies in their index are counted for the room too.
        let bytes = 0
        let siteBytes = 0
        let keyBytes = 0
        const { maxInputBytes, keyOf } = kind
        const firstOfKey = new Map<string, number>()
        // An item's key, read after its encoding and measured with it, kept
        // only while the job is within its bound with the item counted, and
        // dropped with every key known once it is not. It is read here, apart
        // from the loop, so that no variable of the loop's, which would live
        // on through the next item's encoding, ever holds it.
        const measureKey = (item: Item, position: number, inputBytes: number) => {
          const key = keyOf?.(item) ?? null
          const itemBytes = inputBytes + Buffer.byteLength(key ?? "")
          const keyWrittenBytes = keyWrittenBytesOf(key)
          if (maxStoredBytes !== undefined && bytes + itemBytes > maxStoredBytes) firstOfKey.clear()
          else if (key !== null) {
            const repeatOf = firstOfKey.get(key)
            if (repeatOf !== undefined) return { itemBytes, keyWrittenBytes, repeatOf }
            firstOfKey.set(key, position)
          }
          return { itemBytes, keyWrittenBytes, repeatOf: undefined }
        }
        // What the loop holds at any moment: while the job is within its
        // bound, the keys so far, the running totals and the one item in
        // hand; once past it, the running totals and the one item in hand,
        // whose key lives only for its own measuring, after the item's
        // encoding, never across an encoding or into the next item, and no
        // other key. A job past its bound is refused, but every item is
        // still measured, its key with it, so that the refusal gives what all
        // the job's items take, and an item's own refusal comes first, as for
        // a job without keys.
        for (const [position, item] of items.entries()) {
          const inputBytes = Buffer.byteLength(yield* encode(item, position))
          const { itemBytes, keyWrittenBytes, repeatOf } = measureKey(item, position, inputBytes)
          if (repeatOf !== undefined) {
            return yield* new JobQueueFailed({ reason: `item ${position} has the key of item ${repeatOf}` })
          }
          keyBytes += keyWrittenBytes
          if (maxInputBytes !== undefined && itemBytes > maxInputBytes) {
            return yield* new JobItemOverBound({ position, bytes: itemBytes, maxInputBytes })
          }
          bytes += itemBytes
          const itemSiteBytes = Buffer.byteLength(kind.siteOf?.(item) ?? "")
          if (itemSiteBytes > maxSiteBytes) {
            return yield* new JobSiteOverBound({ position, bytes: itemSiteBytes, maxSiteBytes })
          }
          siteBytes += itemSiteBytes
        }
        if (maxStoredBytes !== undefined && bytes > maxStoredBytes) {
          return yield* new JobOverBound({ bytes, maxStoredBytes })
        }
        const job = JobId.make(randomUUID())
        const now = yield* Clock.currentTimeMillis
        const summary = yield* transaction(Effect.gen(function*() {
          // The room is read in the transaction, which holds the database's
          // lock, so that another submit or claim, in this Engine or another,
          // never spends the same room. It must keep the floor once the
          // inputs are written, as rows take more than their bytes, and the
          // items running have written their outcomes. Room that cannot be
          // read is no reason to refuse: the job is queued as without a
          // floor, and its items wait for room if need be.
          // The room read, and a refusal for `inputBytes` of inputs and
          // `sitesBytes` of Sites, and `keysBytes` of the keys' copies in
          // their index, if they do not fit in it.
          let admitted: { readonly guard: Floor; readonly room: Room; readonly pendingBytes: number } | undefined
          const noRoomFor = (inputBytes: number, sitesBytes: number, keysBytes: number) => {
            if (admitted === undefined) return undefined
            const { guard, room, pendingBytes } = admitted
            const writtenBytes = writtenBytesOfRows(inputBytes + sitesBytes, items.length) + keysBytes +
              room.running * itemWrittenBytes
            const short = shortOf(room, guard.bytes, writtenBytes, { kept: keptBytes, outside: pendingBytes })
            return short === undefined ? undefined : new JobNoRoom({
              short,
              keptBytes,
              fileSystemBytes: room.fileSystem,
              pendingBytes,
              checkpointBytes: room.checkpointBytes ?? 0,
              databaseBytes: room.database,
              floorBytes: guard.bytes,
              bytes: inputBytes,
              writtenBytes
            })
          }
          if (floor !== undefined) {
            // The bytes held first, so that a file that lands as the room is
            // read is counted twice rather than not at all.
            const pendingBytes = yield* floor.pending.bytes
            const read = yield* Effect.result(floor.room)
            if (Result.isSuccess(read)) admitted = { guard: floor, room: read.success, pendingBytes }
          }
          const refused = noRoomFor(bytes, siteBytes, keyBytes)
          if (refused !== undefined) return yield* refused
          yield* sql`INSERT INTO jobs (id, kind, status, submitted_at, stored_bytes, max_stored_bytes, max_items)
            VALUES (${job}, ${kind.name}, 'running', ${now}, ${bytes}, ${maxStoredBytes ?? null}, ${maxItems ?? null})`
          // What is written is counted again, should an item encode
          // otherwise the second time, and the job refused if it is more.
          // It is checked before each item is written, so that a job known
          // to be too large is refused for that, not for a disk it filled.
          let written = 0
          let writtenSites = 0
          let writtenKeys = 0
          // The items' own rows, written a group at a time after their
          // inputs, so that a job takes about one statement an item, as
          // before its inputs had a table of their own: a transaction yields
          // between its statements, where the Engine's other fibers take
          // their turns.
          const rows: Array<{ readonly position: number; readonly site: string | null }> = []
          for (const [position, item] of items.entries()) {
            const input = yield* encode(item, position)
            const key = keyOf?.(item) ?? null
            const inputBytes = keptBytesOf(input, key)
            writtenKeys += keyWrittenBytesOf(key)
            if (maxInputBytes !== undefined && inputBytes > maxInputBytes) {
              return yield* new JobItemOverBound({ position, bytes: inputBytes, maxInputBytes })
            }
            written += inputBytes
            if (maxStoredBytes !== undefined && written > maxStoredBytes) {
              return yield* new JobOverBound({ bytes: written, maxStoredBytes })
            }
            const site = kind.siteOf?.(item)
            if (site !== undefined && Buffer.byteLength(site) > maxSiteBytes) {
              return yield* new JobSiteOverBound({ position, bytes: Buffer.byteLength(site), maxSiteBytes })
            }
            writtenSites += Buffer.byteLength(site ?? "")
            // Past what the room was read for, checked again, so that the
            // job is refused before what it writes takes the floor.
            if (written + writtenSites + writtenKeys > bytes + siteBytes + keyBytes) {
              const past = noRoomFor(written, writtenSites, writtenKeys)
              if (past !== undefined) return yield* past
            }
            yield* sql`INSERT INTO job_item_inputs (job_id, position, input, key)
              VALUES (${job}, ${position}, ${input}, ${key})`
            rows.push({ position, site: site ?? null })
          }
          for (let first = 0; first < rows.length; first += itemRowsPerStatement) {
            const [head, ...rest] = rows.slice(first, first + itemRowsPerStatement).map(({ position, site }) => ({
              job_id: String(job),
              position,
              site,
              status: "queued",
              started: 0
            }))
            if (head !== undefined) yield* sql`INSERT INTO job_items ${sql.insert([head, ...rest])}`
          }
          if (written !== bytes) yield* sql`UPDATE jobs SET stored_bytes = ${written} WHERE id = ${job}`
          if (submitOptions.alsoKeep !== undefined) yield* submitOptions.alsoKeep(job)
          // A job without items has nothing to wait for.
          yield* completeIfDone(job, now)
          // Read in the transaction, so that the job is read as it was queued, before any Engine starts it.
          const [queued] = yield* summaries(job, true)
          return queued ?? (yield* new JobQueueFailed({ reason: `the job ${job} it queued could not be read` }))
        }))
        yield* notify
        yield* Effect.annotateCurrentSpan({ job, kind: kind.name, items: items.length })
        return summary
      })

      const submit = Effect.fn("JobQueue.submit")(function*<Item, Result, Failure>(
        kind: JobKind<Item, Result, Failure>,
        items: ReadonlyArray<Item>,
        submitOptions?: SubmitOptions
      ) {
        return (yield* submitAndRead(kind, items, submitOptions)).id
      })

      // Every job still kept, or the job `job`; with `evenIfRemoved`, that job as
      // its rows stand, though it is past its time and asking for it finds nothing.
      const summaries = (job?: JobId, evenIfRemoved = false) =>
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
            COUNT(CASE WHEN i.status = 'cancelled' THEN 1 END) AS cancelled,
            j.dropped_items, j.max_items,
            -- Its items' labels, counted from their ItemEnded events, read
            -- through the events' key by its prefix, the job, and not from
            -- the items' rows, where each ended item's outcome, of up to
            -- several MiB, lies before any column added after it; as a JSON
            -- object of each label's count. A job of a kind run here that
            -- gives none has none, and its events, which the subquery would
            -- read every one of, are not read, since SQLite runs a branch of
            -- CASE only when it is taken.
            CASE WHEN ${sql.in("j.kind", unlabelledKinds)} THEN '{}' ELSE (
              SELECT json_group_object(label, counted) FROM (
                SELECT e.label, COUNT(*) AS counted FROM job_events e
                WHERE e.job_id = j.id AND e.type = 'ItemEnded' AND e.label IS NOT NULL
                GROUP BY e.label
              )
            ) END AS labels
          FROM jobs j LEFT JOIN job_items i ON i.job_id = j.id
          WHERE ${evenIfRemoved ? sql`1` : jobStillKept(now)} ${job === undefined ? sql`` : sql`AND j.id = ${job}`}
          GROUP BY j.sequence ORDER BY j.sequence`
        ).pipe(
          Effect.mapError(storageFailed),
          Effect.flatMap(decode(SummaryRows)),
          Effect.map((rows) =>
            rows.map((
              { id, kind, status, submitted_at, ended_at, expires_at, dropped_items, max_items, labels, ...items }
            ): JobSummary => ({
              id,
              kind,
              status,
              submittedAt: submitted_at,
              endedAt: ended_at ?? undefined,
              expiresAt: expires_at ?? undefined,
              items,
              labels,
              maxItems: max_items ?? undefined,
              droppedItems: dropped_items
            }))
          )
        )

      const get = Effect.fn("JobQueue.get")(function*(job: JobId) {
        const [summary] = yield* summaries(job)
        return summary ?? (yield* new JobNotFound({ job }))
      })

      const kindOf = Effect.fn("JobQueue.kindOf")(function*(job: JobId) {
        return (yield* findJob(job)).kind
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
        if (range.maxBytes !== undefined && (!Number.isSafeInteger(range.maxBytes) || range.maxBytes < 0)) {
          return yield* new JobQueueFailed({
            reason: `a range's bound on its bytes must be a whole number, not ${range.maxBytes}`
          })
        }
        const rows = yield* itemsOfJob(
          job,
          kind.name,
          // Whether an item follows each, by the job's key, without reading it,
          // in the same statement, so that it agrees with the part read; and
          // what each ended item's end added and dropped, kept in its row.
          sql`i.position, q.input, i.status, i.attempts, i.outcome, i.added, i.dropped,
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
            outcome,
            ...(row.added === null ? {} : { adds: { added: row.added, dropped: row.dropped ?? 0 } })
          }))))
        return last !== undefined && last.more === 1 ? { items: decoded, next: last.position } : { items: decoded }
      })

      const events = <Item, Result, Failure>(
        kind: JobKind<Item, Result, Failure>,
        job: JobId,
        from?: EventsOptions
      ): Stream.Stream<JobEvent<Result, Failure>, JobNotFound | JobQueueFailed> =>
        Stream.unwrap(Effect.gen(function*() {
          // Subscribed before the first read, so no change after it is missed.
          const changed = yield* PubSub.subscribe(changes)
          // Followed before it is looked for, so that no removal here can
          // begin between the look and the stream's first read.
          // A stream refused as it starts takes nothing, so it leaves the time
          // of the last take as it was, or 0 for none: the removal counts from
          // the later of that and the job's time, which is never before it.
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const followed = followers.get(job)
              followers.set(job, {
                streams: (followed?.streams ?? 0) + 1,
                tookAt: followed?.tookAt ?? 0,
                reading: followed?.reading ?? 0
              })
            }),
            () =>
              Effect.sync(() => {
                const followed = followers.get(job)
                if (followed === undefined || followed.streams === 1) followers.delete(job)
                else followers.set(job, { ...followed, streams: followed.streams - 1 })
              })
          )
          // Each event the stream gives as it is taken, one at a time, so that
          // a stream that takes them slowly is seen to read.
          const recordTake = Effect.flatMap(Clock.currentTimeMillis, (now) =>
            Effect.sync(() => {
              const followed = followers.get(job)
              if (followed !== undefined) followers.set(job, { ...followed, tookAt: now })
            }))
          if (from?.maxBytes !== undefined && (!Number.isSafeInteger(from.maxBytes) || from.maxBytes < 0)) {
            return yield* new JobQueueFailed({
              reason: `a read's bound on its bytes must be a whole number, not ${from.maxBytes}`
            })
          }
          yield* findJob(job, { kind: kind.name })
          const decodeOutcome = decode(kind.outcomeJson)
          const decodeInputValue = decode(Schema.fromJsonString(Schema.Unknown))
          // The value at `path` of the item at `position`'s input, read alone,
          // under the check that the job's removal has not begun: once it has,
          // the job is read again, which then fails as not found.
          const inputValueAt = (position: number, path: string) =>
            sql`SELECT q.input -> ${path} AS value
              FROM job_item_inputs q JOIN jobs j ON j.id = q.job_id
              WHERE q.job_id = ${job} AND q.position = ${position} AND ${removalNotBegun}`.pipe(
              Effect.mapError(storageFailed),
              Effect.flatMap(decode(InputValueRows)),
              Effect.flatMap(([row]) =>
                row === undefined
                  ? findJob(job, { pastItsTime: true }).pipe(
                    Effect.andThen(Effect.fail(
                      new JobQueueFailed({ reason: `item ${position} of job ${job} has no input` })
                    ))
                  )
                  : row.value === null
                  ? Effect.succeed(Option.none())
                  : Effect.map(decodeInputValue(row.value), Option.some)
              )
            )
          const toEvent = (
            row: typeof EventRows.Type[number]
          ): Effect.Effect<JobEvent<Result, Failure>, JobNotFound | JobQueueFailed> => {
            const { sequence, position, outcome, job_status: status, added, dropped } = row
            if (row.type === "JobEnded" && status !== "running") {
              return Effect.succeed({ _tag: "JobEnded", sequence, status })
            }
            // Room is the one reason a job waits today.
            if (row.type === "JobWaiting") return Effect.succeed({ _tag: "JobWaiting", sequence, reason: "storage" })
            if (row.type === "JobResumed") return Effect.succeed({ _tag: "JobResumed", sequence })
            if (row.type === "ItemEnded" && position !== null && outcome !== null) {
              const path = from?.inputPath
              return Effect.all([
                decodeOutcome(outcome),
                path === undefined ? Effect.succeed(Option.none()) : inputValueAt(position, path)
              ]).pipe(
                Effect.map(([decoded, inputValue]) => ({
                  _tag: "ItemEnded",
                  sequence,
                  position,
                  outcome: decoded,
                  ...(Option.isSome(inputValue) ? { inputValue: inputValue.value } : {}),
                  // Both are written together, for an item whose handler added any.
                  ...(added !== null && dropped !== null ? { added, dropped } : {})
                }))
              )
            }
            return Effect.fail(new JobQueueFailed({ reason: `event ${sequence} of job ${job} does not match its job` }))
          }
          // Its events, past its time too, in the statement that checks its
          // removal has not begun: so that a removal, which marks the job
          // before it deletes anything, leaves the read all of the events
          // after `after` or none of them. With `maxBytes`, the events in
          // range with the bytes their items' inputs and outcomes and those
          // before them take, an item's input standing for what of it an
          // event may give,
          // which SQLite reads from beside each value, none of its content:
          // then the events within the bound, and the first, however large,
          // in the same statement, as a range of the events' key, so that
          // SQLite sorts none of their outcomes. The removal's check is
          // `sized`'s: with none of its rows, the range's bound is NULL, and
          // the read finds nothing. Each item's value at `inputPath` is read
          // after, one item at a time.
          const maxBytes = from?.maxBytes
          const statement = (after: number) =>
            maxBytes === undefined
              ? sql`SELECT e.sequence, e.type, e.position, e.added, e.dropped, i.outcome, j.status AS job_status
                FROM job_events e JOIN jobs j ON j.id = e.job_id
                LEFT JOIN job_items i ON i.job_id = e.job_id AND i.position = e.position
                WHERE e.job_id = ${job} AND e.sequence > ${after} AND ${removalNotBegun}
                ORDER BY e.sequence LIMIT ${eventPage}`
              : sql`WITH sized AS (
                  SELECT e.sequence,
                    SUM(COALESCE(octet_length(i.outcome), 0) + COALESCE(octet_length(q.input), 0))
                      OVER (ORDER BY e.sequence ROWS UNBOUNDED PRECEDING) AS took
                  FROM job_events e JOIN jobs j ON j.id = e.job_id
                  LEFT JOIN job_items i ON i.job_id = e.job_id AND i.position = e.position
                  LEFT JOIN job_item_inputs q ON q.job_id = e.job_id AND q.position = e.position
                  WHERE e.job_id = ${job} AND e.sequence > ${after} AND ${removalNotBegun}
                  ORDER BY e.sequence LIMIT ${eventPage}
                )
                SELECT e.sequence, e.type, e.position, e.added, e.dropped, i.outcome, j.status AS job_status
                FROM job_events e JOIN jobs j ON j.id = e.job_id
                LEFT JOIN job_items i ON i.job_id = e.job_id AND i.position = e.position
                WHERE e.job_id = ${job} AND e.sequence > ${after} AND e.sequence <= (
                  SELECT MAX(sequence) FROM sized
                  WHERE took <= ${maxBytes} OR sequence = (SELECT MIN(sequence) FROM sized)
                )
                ORDER BY e.sequence`
          // Each read inside the caller's `eachRead`, counted as a stream
          // inside a read from before it until after it, whatever it waits for
          // there, and its end as a take: so that a stream that waits for its
          // caller's turn to read is never taken for one that stopped reading.
          const hook = from?.eachRead ?? readAsItIs
          const streamScope = yield* Effect.scope
          const inRead = (by: number) =>
            Effect.flatMap(Clock.currentTimeMillis, (now) =>
              Effect.sync(() => {
                const followed = followers.get(job)
                if (followed !== undefined) {
                  followers.set(job, {
                    ...followed,
                    reading: followed.reading + by,
                    ...(by < 0 ? { tookAt: now } : {})
                  })
                }
              }))
          // Held from the read's start until the caller has delivered it, or the stream ends.
          const eachRead = <A, E>(read: Effect.Effect<A, E>): Effect.Effect<A, E> =>
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function*() {
                yield* inRead(1)
                const { value, delivered } = yield* restore(hook(read)).pipe(Effect.onError(() => inRead(-1)))
                // Started at once, so that its `ensuring` is in place before the read's value goes on: a fiber
                // interrupted before its first step runs none, and the stream may end straight after.
                yield* Effect.forkIn(Effect.ensuring(delivered, inRead(-1)), streamScope, { startImmediately: true })
                return value
              })
            )
          const read = (after: number) =>
            eachRead(
              statement(after).pipe(
                Effect.mapError(storageFailed),
                Effect.flatMap(decode(EventRows)),
                Effect.flatMap(Effect.forEach(toEvent))
              )
            )
          // The end of a job that has ended, for a follower at or past it:
          // its last event, as it is written in the transaction that ends the
          // job, read through the events' key as one row, past the job's time
          // too, as `read` reads, in the statement that checks its removal
          // has not begun.
          // A read of events like the others, so it runs inside `eachRead` too.
          const readEnd = eachRead(
            Effect.suspend(() =>
              sql`SELECT e.sequence, e.type, e.position, e.added, e.dropped, NULL AS outcome, j.status AS job_status
                FROM job_events e JOIN jobs j ON j.id = e.job_id
                WHERE e.job_id = ${job} AND ${removalNotBegun}
                ORDER BY e.sequence DESC LIMIT 1`
            ).pipe(
              Effect.mapError(storageFailed),
              Effect.flatMap(decode(EventRows)),
              Effect.flatMap(Effect.forEach(toEvent))
            )
          )
          return Stream.paginate(from?.after ?? 0, (after) =>
            Effect.gen(function*() {
              while (true) {
                // Read before the events: a job ends in the same transaction
                // as its last event, so once it reads as ended, the events
                // read next include every one it has.
                const { status } = yield* findJob(job, { pastItsTime: true })
                const page = yield* read(after)
                const last = page.at(-1)
                if (last !== undefined) {
                  return [page, last._tag === "JobEnded" ? Option.none() : Option.some(last.sequence)] as const
                }
                if (status !== "running") {
                  // Nothing is after `after`, so the follower is at or past
                  // the job's end: it is given the end again, under its own
                  // number, so that a stream of an ended job ends with it
                  // unless it fails, and one that ends with neither was cut.
                  // The end is read in one statement with the check that the
                  // job's removal has not begun, so it reads as none once
                  // that has begun: the stream then fails, rather than
                  // closing empty.
                  const end = yield* readEnd
                  if (end.length === 0) return yield* new JobNotFound({ job })
                  return [end, Option.none<number>()] as const
                }
                yield* PubSub.takeAll(changed)
              }
            })).pipe(Stream.rechunk(1), Stream.tap(() => recordTake))
        })).pipe(Stream.withSpan("JobQueue.events"))

      const cancel = Effect.fn("JobQueue.cancel")(function*(job: JobId) {
        yield* findJob(job)
        const now = yield* Clock.currentTimeMillis
        const { cancelled, summary } = yield* transaction(Effect.gen(function*() {
          // Read in the transaction, which no removal of the job can
          // come into. The job this cancel ended is read even past its
          // time, as one kept for no time is at once; one that had ended
          // before is read as any read finds it, so that one already past
          // its time, whose removal may have begun, is no longer found.
          const read = (evenIfRemoved: boolean) =>
            Effect.flatMap(
              summaries(job, evenIfRemoved),
              ([found]) => found === undefined ? Effect.fail(new JobNotFound({ job })) : Effect.succeed(found)
            )
          const updated = yield* sql`UPDATE jobs
            SET status = 'cancelled', ended_at = ${now}, expires_at = ${now + keepEndedForMillis}
            WHERE id = ${job} AND status = 'running' RETURNING id`
          if (updated.length === 0) return { cancelled: false, summary: yield* read(false) }
          // Clearing the leases takes running items from their Engines, which
          // stop them: this one at once, and others at their next renewal.
          yield* sql`UPDATE job_items SET status = 'cancelled', lease = NULL, lease_expires_at = NULL, ended_at = ${now}
            WHERE job_id = ${job} AND status IN ('queued', 'running')`
          yield* appendEvent(job, "JobEnded", null)
          return { cancelled: true, summary: yield* read(true) }
        }))
        if (cancelled) {
          yield* PubSub.publish(cancellations, job)
          yield* notify
        }
        return summary
      })

      // The Sites whose items wait in the queue for now, each with when it
      // may start one, if that is known: those the limits hold, those with
      // an item claimed here less than the interval ago, as of
      // `nowMonotonic`, and those with as many items running here as they
      // allow, until one ends.
      const keptBack = Effect.fn("JobQueue.keptBack")(function*(nowMonotonic: Monotonic.Moment) {
        const kept = new Map<Site, Monotonic.Moment>()
        if (sites === undefined) return kept
        for (const [site, until] of yield* sites.holds) kept.set(site, until)
        for (const [site, claimedAt] of lastClaimOfSite) {
          const intervalEnds = Monotonic.after(claimedAt, sites.intervalMs)
          if (intervalEnds <= nowMonotonic) lastClaimOfSite.delete(site)
          else kept.set(site, Monotonic.at(Math.max(intervalEnds, kept.get(site) ?? intervalEnds)))
        }
        for (const [site, running] of runningOfSite) {
          if (running >= sites.maxInFlight) kept.set(site, Monotonic.at(Infinity))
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

      // An item `i` of a job of kind `kind` that a claim would start by
      // `now`: queued or with its lease run out, with an attempt left, and
      // its Site known and not one of `kept`, or none, as '' or for a kind
      // that names none. One of a kind that names Sites whose Site is not
      // known yet, as one queued before Sites were kept, counts once a claim
      // has come to it and given it its Site: until then its job is not told
      // it waits, and asks no margin.
      const startableItem = (now: number, kept: ReadonlyArray<Site>, kind: Statement.Fragment) =>
        sql`i.status IN ('queued', 'running') AND (i.status = 'queued' OR i.lease_expires_at <= ${now})
          AND i.attempts < ${maxAttempts}
          AND (i.site IS NOT NULL AND i.site NOT IN ${sql.in(kept)} OR i.site IS NULL AND ${
          sitedKinds.length === 0 ? sql.literal("1") : sql`${kind} NOT IN ${sql.in(sitedKinds)}`
        })`

      // Marks each running job of a kind run here, that still takes items,
      // with one left to start, as waiting for room, unless it waits
      // already, with `JobWaiting`: a job submitted while items wait gets one
      // as its first item would have started. A job whose items all run has
      // none waiting, and is not marked. The jobs are marked oldest first,
      // `marksPerTransaction` at a time, each group in a transaction of its
      // own that reads the room again and marks none once it holds the floor
      // and one item, as when room returned since the claim looked, or once
      // it cannot be read, as the floor fails open. A group the database
      // refuses, as a disk too full for all of its events refuses it, is
      // tried again one job at a time, so that the events that fit are
      // written; a job refused alone is left for the next claim. Gives
      // whether it marked any.
      const markWaiting = Effect.fn("JobQueue.markWaiting")(
        function*(guard: Floor, now: number, nowMonotonic: Monotonic.Moment) {
          // A job that may be marked: running, of a kind run here, not at its
          // bound, not waiting yet, with an item left to start that has an
          // attempt left. Checked in the transaction that marks it too, so that
          // a job cancelled or ended meanwhile is never told it waits after it
          // ended; whether a claim would start its item is checked there.
          const markable = (kept: ReadonlyArray<Site>) =>
            sql`status = 'running' AND bounded = 0 AND waiting_for_room = 0 AND ${sql.in("kind", kinds)}
            AND EXISTS (
              SELECT 1 FROM job_items i WHERE i.job_id = jobs.id AND ${startableItem(now, kept, sql`jobs.kind`)}
            )`
          // Marks those of `jobs` that may still be marked and have an item a
          // claim would start, unless the room holds an item or cannot be
          // read: gives how many it marked, or that it should mark no more.
          // The Sites held back are read after the room, so that one held as
          // the room is read is counted.
          const markGroup = (jobs: ReadonlyArray<{ readonly id: JobId }>) =>
            transaction(Effect.gen(function*() {
              const read = yield* readRoom(guard, now, Effect.map(keptBack(nowMonotonic), (held) => [...held.keys()]))
              if (read.room === undefined || holdsOne(guard, read, read.room)) return "stop" as const
              // One held only by the margin of those that wait already is not
              // marked: it waits without an event, as one held for the items
              // running does, so that it never waits and goes on again and
              // again at their margin's edge, and starts once that ends.
              const reason = waitOf(guard, read, read.room)
              if (reason === "margin") return "stop" as const
              const marked = yield* sql`UPDATE jobs SET waiting_for_room = ${markOf[reason]}
              WHERE ${sql.in("id", jobs.map(({ id }) => id))} AND ${markable(read.kept)} RETURNING id`.pipe(
                Effect.flatMap(decode(DueRows))
              )
              for (const { id } of marked) yield* appendEvent(id, "JobWaiting", null)
              return marked.length
            }))
          // Each group is looked for after the last, whose jobs were marked or
          // refused: a cursor, not a list of those refused, so that the
          // query's size never grows with them.
          let after = 0
          let markedAny = false
          let refusal: JobQueueFailed | undefined
          while (true) {
            const candidates = yield* sql`SELECT id, sequence FROM jobs WHERE sequence > ${after} AND ${markable([])}
            ORDER BY sequence LIMIT ${marksPerTransaction}`.pipe(
              Effect.mapError(storageFailed),
              Effect.flatMap(decode(MarkableRows))
            )
            const last = candidates.at(-1)
            if (last === undefined) break
            after = last.sequence
            const group = yield* Effect.result(markGroup(candidates))
            if (Result.isSuccess(group)) {
              if (group.success === "stop") break
              if (group.success > 0) markedAny = true
              continue
            }
            let stop = false
            for (const candidate of candidates) {
              const one = yield* Effect.result(markGroup([candidate]))
              if (Result.isFailure(one)) {
                refusal = one.failure
              } else if (one.success === "stop") {
                stop = true
                break
              } else if (one.success > 0) markedAny = true
            }
            if (stop) break
          }
          if (refusal === undefined) marksRefused = false
          else if (!marksRefused) {
            marksRefused = true
            yield* logWarning("The job queue could not tell every job that waits for room that it waits", refusal)
          }
          return markedAny
        }
      )

      // The room, read in the claim's transaction, so that no other Engine on
      // the database claims or submits between the read and the claim: the
      // bytes this Engine's cache files being written hold, read first, so
      // that a file that lands as the room is read is counted twice rather
      // than not at all; whether any job waits for room, and for which; and
      // the room, or none if it cannot be read, which the floor's reader logs.
      const readRoom = Effect.fn("JobQueue.readRoom")(function*(
        guard: Floor,
        now: number,
        heldSites: Effect.Effect<ReadonlyArray<Site>>
      ) {
        const pending = yield* guard.pending.bytes
        const room = yield* Effect.option(guard.room)
        // A job that waits asks its margin of others only while it has an
        // item a claim could start, its Site not held back as the holds are
        // now; one whose Site is held keeps its mark, and asks none.
        const kept = yield* heldSites
        const waitingOf = (mark: 1 | 2) =>
          sql`EXISTS (
            SELECT 1 FROM jobs j WHERE j.status = 'running' AND j.bounded = 0 AND j.waiting_for_room = ${mark}
              AND ${sql.in("j.kind", kinds)} AND EXISTS (
                SELECT 1 FROM job_items i WHERE i.job_id = j.id AND ${startableItem(now, kept, sql`j.kind`)}
              )
          )`
        const [flags] = yield* sql`SELECT ${waitingOf(markOf.floor)} AS floor,
            ${waitingOf(markOf.fileSystem)} AS file_system`.pipe(
          Effect.flatMap(decode(WaitingForRoomRows))
        )
        const waitingForFloor = flags?.floor === 1
        const waitingForFileSystem = flags?.file_system === 1
        return {
          pending,
          waiting: waitingForFloor || waitingForFileSystem,
          waitingForFloor,
          waitingForFileSystem,
          kept,
          room: Option.getOrUndefined(room)
        }
      })

      // What of the room falls short of the floor and one item, if any, with
      // the margin on what fell short for a job that waits: short of that,
      // no item of any job starts.
      const checkOfOne = (guard: Floor, read: Waiting) => ({
        kept: keptBytes,
        outside: read.pending,
        margin: read.waitingForFloor ? guard.bytes / 4 : 0,
        fileSystemMargin: read.waitingForFileSystem ? guard.bytes / 4 : 0
      })
      const shortOfOne = (guard: Floor, read: Waiting, room: Room) =>
        shortOf(room, guard.bytes, itemWrittenBytes, checkOfOne(guard, read))
      const holdsOne = (guard: Floor, read: Waiting, room: Room) => shortOfOne(guard, read, room) === undefined

      // What a job that cannot start waits for, read without any job's
      // margin, so that each waits for what it fell short of itself: the
      // file system's free space, when it cannot hold an item's log copy and
      // the part of the floor it keeps alone, which no free page of the
      // database gives; or the room above the floor, which the free pages a
      // removal leaves may give; or, when the room holds the floor and an
      // item, only the margin of the jobs that wait already.
      const waitOf = (guard: Floor, read: Waiting, room: Room): "fileSystem" | "floor" | "margin" =>
        holds(room, guard.bytes, itemWrittenBytes, { kept: keptBytes, outside: read.pending })
          ? "margin"
          : room.fileSystem - read.pending < itemWrittenBytes + keptBytes
          ? "fileSystem"
          : "floor"

      // Whether the item a claim found may start, given the floor. The room
      // must hold the floor once each item running, in any Engine, and this
      // one have written the most their outcomes may, and this Engine's cache
      // files being written have been: an item counts until the transaction
      // that ends it, and one whose lease ran out, which `reuse` says, is
      // counted already. Short of room for the floor and one item, no item
      // of any job starts, and the jobs with an item left to start are to be
      // marked as waiting. While any job waits, a start needs a quarter of
      // the floor more of what fell short when it was marked, the room above
      // the floor or the file system's free space, the margin that keeps a
      // job from waiting and going on again and again near the floor; each
      // job goes on, told so, as its own next item
      // starts (`claimNext`). The marks are kept with the jobs, so every
      // Engine, and one opened later, keeps the margin. Room for one item but
      // not for every item running and this one holds it back without a
      // mark, until one running ends. Each change is logged once.
      const decide = Effect.fn("JobQueue.decide")(function*(
        guard: Floor,
        read: Waiting & { readonly room: Room },
        reuse: boolean
      ) {
        const { pending, room } = read
        const roomBytes = room.fileSystem + room.database
        if (!holdsOne(guard, read, room)) {
          // Logged once for each reason, and again when it changes.
          const reason = waitOf(guard, read, room)
          if (reason !== lowOnRoom) {
            lowOnRoom = reason
            const needed = neededOf(room, guard.bytes, itemWrittenBytes, checkOfOne(guard, read))
            yield* logWarning(waitingMessage[reason]).pipe(
              Effect.annotateLogs({
                fileSystemBytes: room.fileSystem - pending,
                fileSystemNeededBytes: needed.fileSystem,
                roomBytes: roomBytes - pending,
                roomNeededBytes: needed.room,
                floorBytes: guard.bytes,
                keptBytes,
                itemBytes: itemWrittenBytes
              })
            )
          }
          return "wait" as const
        }
        if (
          !holds(room, guard.bytes, (room.running + (reuse ? 0 : 1)) * itemWrittenBytes, {
            kept: keptBytes,
            outside: pending
          })
        ) {
          return "hold" as const
        }
        return "start" as const
      })

      // Logs, once, that the room holds an item again, after a warning that
      // it did not, so that the next shortage is warned of again.
      const roomReturned = (guard: Floor, room: Room, now: number) =>
        Effect.suspend(() => {
          if (lowOnRoom === undefined) return Effect.void
          lowOnRoom = undefined
          return logInfo("The job queue starts items again: its disk has room above its floor").pipe(
            Effect.annotateLogs({ roomBytes: room.fileSystem + room.database, floorBytes: guard.bytes, at: now })
          )
        })

      // Items of jobs that keep no more whose end the database refused, each
      // with when it was last refused, so that the next calls end others
      // first, and try a refused one again only a while after its refusal.
      // The moment is this Engine's own, on the monotonic clock (`Monotonic`).
      const refusedEnds = new Map<string, Monotonic.Moment>()

      // Ends up to `endsPerCall` items waiting in the queue of jobs that keep
      // no more, each with its kind's error for it: one never started, or one
      // started before, as an Engine stopped while it ran leaves it. Each ends
      // in a transaction of its own, which reads it again, so that one whose
      // lease was renewed since is left to run. Items never refused go
      // first, then those refused longest ago, once `recheckRefusedEndEvery`
      // has passed since their refusal, as a disk too full refuses them, so
      // that each item waiting gets its turn however long the refusals take.
      // Gives whether it ended any, and, while any item waits refused, when
      // the idle loop should look again, on the monotonic clock. `now` and
      // `nowMonotonic` are the claim's readings of the two clocks.
      const endWaitingOfBounded = Effect.fn("JobQueue.endWaitingOfBounded")(
        function*(now: number, nowMonotonic: Monotonic.Moment) {
          const limit = endsPerCall + refusedEnds.size
          const candidates = yield* sql`SELECT i.job_id, i.position, i.started, j.kind, j.max_stored_bytes
          FROM jobs j JOIN job_items i ON i.job_id = j.id
          WHERE j.status = 'running' AND j.bounded = 1 AND ${sql.in("j.kind", kinds)}
            AND i.status IN ('queued', 'running') AND (i.status = 'queued' OR i.lease_expires_at <= ${now})
          ORDER BY j.sequence, i.position LIMIT ${limit}`.pipe(
            Effect.mapError(storageFailed),
            Effect.flatMap(decode(WaitingRows))
          )
          // All of them were read, so a refused item not among them, as one
          // whose job was cancelled, waits no more.
          if (candidates.length < limit) {
            const read = new Set(candidates.map(refusedEndId))
            for (const key of refusedEnds.keys()) if (!read.has(key)) refusedEnds.delete(key)
          }
          const recheck = Duration.toMillis(recheckRefusedEndEvery)
          const refusedAt = (item: typeof candidates[number]) => refusedEnds.get(refusedEndId(item)) ?? 0
          const waiting = [
            ...candidates.filter((item) => !refusedEnds.has(refusedEndId(item))),
            ...candidates.filter((item) =>
              refusedEnds.has(refusedEndId(item)) && refusedAt(item) + recheck <= nowMonotonic
            )
              .toSorted((a, b) => refusedAt(a) - refusedAt(b))
          ].slice(0, endsPerCall)
          let endedAny = false
          let refusedNow = 0
          let refusal: JobQueueFailed | undefined
          for (const item of waiting) {
            const handler = handlers.get(item.kind)
            // Never: the query takes only kinds handled here, and a job that
            // keeps no more has its bound kept with it.
            if (handler === undefined || item.max_stored_bytes === null) continue
            const ended = yield* handler.waiting(item.max_stored_bytes, item.started === 1)
            const result = yield* transaction(Effect.gen(function*() {
              const [still] = yield* sql`SELECT lease FROM job_items
              WHERE job_id = ${item.job_id} AND position = ${item.position}
                AND status IN ('queued', 'running') AND (status = 'queued' OR lease_expires_at <= ${now})`.pipe(
                Effect.flatMap(decode(LeaseRows))
              )
              return still === undefined
                ? "lost" as const
                : yield* endItem(item.job_id, item.position, still.lease, ended, now)
            })).pipe(Effect.result)
            if (Result.isSuccess(result)) {
              refusedEnds.delete(refusedEndId(item))
              if (result.success === "recorded") endedAny = true
              continue
            }
            refusedEnds.set(refusedEndId(item), yield* Monotonic.now)
            refusedNow += 1
            refusal = result.failure
          }
          if (refusal !== undefined) {
            yield* logWarning("The job queue could not end items of jobs that keep no more, for now", refusal)
              .pipe(
                Effect.annotateLogs({ refused: refusedNow, waitingRefused: refusedEnds.size })
              )
          }
          // The oldest refusal, read one at a time: a call of `Math.min` with
          // every one as an argument would fail for very many.
          let oldest: Monotonic.Moment | undefined
          for (const at of refusedEnds.values()) if (oldest === undefined || at < oldest) oldest = at
          return { endedAny, ...(oldest === undefined ? {} : { recheckAt: Monotonic.after(oldest, recheck) }) }
        }
      )

      // Takes the next item a handler here can run, oldest job first, whose
      // Site is not kept back: a queued one, or one whose lease ran out. An
      // item already started `maxAttempts` times is abandoned instead, and
      // an item kept before its kind named Sites is given its Site first.
      // First it ends some items waiting in jobs that keep no more, whose
      // items it never takes.
      const claimNext = Effect.fn("JobQueue.claim")(function*() {
        let abandonedAny = false
        // One time for all it reads, so that what it refuses is what the
        // idle loop then waits for.
        const now = yield* Clock.currentTimeMillis
        const nowMonotonic = yield* Monotonic.now
        const keptSites = yield* keptBack(nowMonotonic)
        const bounded = yield* endWaitingOfBounded(now, nowMonotonic)
        if (bounded.endedAny) yield* notify
        const kept = [...keptSites.keys()]
        let roomMarked = false
        let noRoom: "wait" | "hold" | undefined
        // Whether a job waits for room, or the room could not be read: the
        // room is then read again a second later, as a claim that takes
        // nothing would not otherwise look again.
        let watchRoom = false
        // Whether it gave `sitesPerTransaction` items their Sites and left
        // the rest to the next claim, so that no claim holds the lock long.
        let sitesLeft = false
        // The claim's last read of the room, which says whether it returned,
        // and whether the claim wrote since, as it gives a Site or ends an
        // item with no attempt left, which that read does not count.
        let lastRead: Effect.Success<ReturnType<typeof readRoom>> | undefined
        let wroteSinceRead = false
        // The item the transaction claims, among the held claims from within its
        // own step, before its commit, so that the Engine names it should it
        // stop writing at once (`nameLastStarts`).
        let made: Claim | undefined
        const claimed = yield* transaction(Effect.gen(function*() {
          let sitesFound = 0
          let siteGiven = false
          let read: Effect.Success<ReturnType<typeof readRoom>> | undefined
          // On a room that cannot be read, the jobs that wait for room keep
          // waiting, and the others' items start as without a floor.
          let skipWaiting = false
          // Takes a read of the room, the claim's first or one after it gave
          // a page its Site, for what follows.
          const take = (fresh: typeof read) => {
            read = fresh
            lastRead = fresh
            wroteSinceRead = false
            watchRoom = fresh !== undefined && (fresh.waiting || fresh.room === undefined)
            skipWaiting = fresh !== undefined && fresh.room === undefined
          }
          take(floor === undefined ? undefined : yield* readRoom(floor, now, Effect.succeed(kept)))
          // Held back for the room of a second item, a claim looks for one
          // whose lease ran out, which starts again on the room it kept.
          let expiredOnly = false
          while (true) {
            const [next] =
              yield* sql`SELECT i.job_id, i.position, q.input, i.attempts, i.lease, i.status, j.kind, i.site
              FROM jobs j JOIN job_items i ON i.job_id = j.id
                JOIN job_item_inputs q ON q.job_id = i.job_id AND q.position = i.position
              WHERE j.status = 'running' AND j.bounded = 0 AND ${sql.in("j.kind", kinds)}
                ${skipWaiting ? sql`AND j.waiting_for_room = 0` : sql.literal("")}
                AND ${expiredOnly ? sql`i.status = 'running'` : sql`i.status IN ('queued', 'running')`}
                AND (i.status = 'queued' OR i.lease_expires_at <= ${now})
                AND (i.site IS NULL OR i.site NOT IN ${sql.in(kept)})
              ORDER BY j.sequence, i.position LIMIT 1`.pipe(Effect.flatMap(decode(ClaimRows)))
            if (next === undefined) return Option.none<Claim>()
            if (next.site === null) {
              const site = yield* (handlers.get(next.kind)?.siteOf(next.input) ?? Effect.succeed(undefined))
              // One past the most any host that can be fetched has, kept
              // before the bound, is not kept: the item keeps '' for none,
              // starts as one without a Site, and fails as its host cannot be
              // reached.
              const known = site !== undefined && Buffer.byteLength(site) <= maxSiteBytes ? site : ""
              if (known !== "" || handlers.get(next.kind)?.namesSites === true) {
                yield* sql`UPDATE job_items SET site = ${known} WHERE job_id = ${next.job_id} AND position = ${next.position}`
                sitesFound++
                siteGiven = true
                wroteSinceRead = true
                if (sitesFound < sitesPerTransaction) continue
                sitesLeft = true
                return Option.none<Claim>()
              }
            }
            if (next.attempts >= maxAttempts) {
              const reason = `it started ${next.attempts} times, and each time its lease ran out before it ended`
              const gaveUp = abandoned(reason, handlers.get(next.kind)?.maxOutcomeBytes)
              yield* endItem(next.job_id, next.position, next.lease, gaveUp, now)
              abandonedAny = true
              wroteSinceRead = true
              continue
            }
            // A Site given since the room was read may have made a job that
            // waits one that asks its margin of the others again: the room is
            // read again, and the item looked for again with what it says,
            // from the start, as the jobs that wait are passed over while it
            // cannot be read.
            if (floor !== undefined && siteGiven) {
              take(yield* readRoom(floor, now, Effect.succeed(kept)))
              siteGiven = false
              expiredOnly = false
              continue
            }
            if (floor !== undefined && read?.room !== undefined) {
              const reuse = next.status === "running"
              const decision = yield* decide(floor, { ...read, room: read.room }, reuse)
              if (decision === "hold" && !reuse && !expiredOnly) {
                expiredOnly = true
                noRoom = decision
                continue
              }
              if (decision !== "start") {
                noRoom = decision
                return Option.none<Claim>()
              }
              noRoom = undefined
            }
            // A job that waited for room goes on as its item starts, and is
            // told so, whether or not this Engine keeps a floor.
            const resumed = yield* sql`UPDATE jobs SET waiting_for_room = 0
              WHERE id = ${next.job_id} AND waiting_for_room <> 0 RETURNING id`
            if (resumed.length > 0) {
              yield* appendEvent(next.job_id, "JobResumed", null)
              roomMarked = true
            }
            const lease = randomUUID()
            const expires = now + leaseMillis
            yield* sql`UPDATE job_items
              SET status = 'running', lease = ${lease}, lease_expires_at = ${expires}, attempts = attempts + 1, started = 1
              WHERE job_id = ${next.job_id} AND position = ${next.position}`
            made = {
              job: next.job_id,
              position: next.position,
              input: next.input,
              kind: next.kind,
              attempt: next.attempts + 1,
              lease,
              site: next.site === null || next.site === "" ? undefined : next.site
            }
            claimsRunning.add(made)
            return Option.some(made)
          }
        })).pipe(
          // Rolled back, the item was never claimed.
          Effect.onError(() => Effect.sync(() => made !== undefined && claimsRunning.delete(made)))
        )
        // What follows the commit fails only on a defect; the item claimed is
        // then left to its lease, never run, and leaves the held claims.
        return yield* Effect.gen(function*() {
          // A room that holds an item again, as the claim last read it, ends
          // the last warning, whether or not an item was found to start; a
          // claim that wrote since that read, which may have overturned it,
          // leaves that to the next.
          if (
            !wroteSinceRead && floor !== undefined && lastRead?.room !== undefined &&
            holdsOne(floor, lastRead, lastRead.room)
          ) {
            yield* roomReturned(floor, lastRead.room, now)
          }
          if (sitesLeft) yield* notify
          if (noRoom === "wait" && floor !== undefined && (yield* markWaiting(floor, now, nowMonotonic))) {
            roomMarked = true
          }
          if (abandonedAny || roomMarked) yield* notify
          if (Option.isNone(claimed)) {
            // Items held for room look again as an item ends, which tells the
            // loops, or a second later, for room freed elsewhere.
            const recheckAt = noRoom !== undefined || watchRoom
              ? Monotonic.at(
                Math.min(
                  Monotonic.after(nowMonotonic, Duration.toMillis(recheckRoomEvery)),
                  bounded.recheckAt ?? Infinity
                )
              )
              : bounded.recheckAt
            return {
              _tag: "NoneReady",
              at: now,
              kept: keptSites,
              ...(recheckAt !== undefined ? { recheckAt } : {})
            } satisfies ClaimResult
          }
          const { site } = claimed.value
          if (site !== undefined) {
            runningOfSite.set(site, (runningOfSite.get(site) ?? 0) + 1)
            lastClaimOfSite.set(site, nowMonotonic)
          }
          return { _tag: "Claimed", claim: claimed.value } satisfies ClaimResult
        }).pipe(
          Effect.onError(() =>
            Option.isNone(claimed) ? Effect.void : Clock.clockWith((clock) =>
              Effect.sync(() => {
                leaveToLease(claimed.value, clock.currentTimeMillisUnsafe())
                claimsRunning.delete(claimed.value)
              })
            )
          )
        )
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
          Effect.catch((error) => logWarning("A job's item lease could not be renewed", error).pipe(Effect.as(true)))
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
            AND status = 'running'`.pipe(
          Effect.catch((error) =>
            logWarning("A job's item could not be handed back", error).pipe(
              Effect.andThen(Clock.currentTimeMillis),
              Effect.map((now) => leaveToLease(claim, now))
            )
          )
        )
        yield* notify
      })

      // Ends a claimed item with `kept`, as `endItem` does. An outcome the
      // database refuses for good, as a full disk refuses a large one, gives
      // way to a short one that says why: left to its lease, the item would
      // start again and lose its outcome each time, until its last start was
      // abandoned for a reason that is not why. Should the short outcome be
      // refused too, or the first refusal be one that may pass, the item is
      // left to its lease. The item's adds go with its outcome, and not with
      // the short one, as with any item the queue abandons.
      const endClaimed = Effect.fn("JobQueue.endClaimed")((
        claim: Claim,
        kept: EndedItem,
        now: number,
        ending: Ending = {}
      ) => {
        const write = (addsRefused: boolean) =>
          transaction(endItem(claim.job, claim.position, claim.lease, kept, now, { ...ending, addsRefused }))
        const giveUp = (error: JobQueueFailed) =>
          logWarning(
            "A job's item's outcome could not be written, so the queue tries to write why in its place",
            error
          ).pipe(
            Effect.andThen(
              transaction(
                endItem(
                  claim.job,
                  claim.position,
                  claim.lease,
                  abandoned(
                    `its outcome could not be written: ${error.reason}`,
                    handlers.get(claim.kind)?.maxOutcomeBytes
                  ),
                  now
                )
              )
            )
          )
        const { adds } = ending
        // Adds the database refused for good, as a full disk refuses rows
        // the room's read missed or could not read, give way first: the
        // outcome is written alone, each add whose key its job does not hold
        // counted as dropped, before it gives way to why.
        return write(false).pipe(
          Effect.catchIf(
            refusedForGood,
            (error) =>
              adds === undefined || adds.items.length === 0 || kept.status === "abandoned"
                ? giveUp(error)
                : logWarning(
                  "A job's item's adds could not be written, so the queue writes its outcome without them",
                  error
                ).pipe(
                  Effect.andThen(write(true)),
                  Effect.catchIf(refusedForGood, giveUp)
                )
          )
        )
      })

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
          const context: Started = { job: claim.job, position: claim.position, attempt: claim.attempt }
          return yield* restore(handler.run(claim.input, context).pipe(Effect.raceFirst(keepLease(claim, cancelled))))
        })).pipe(Effect.ensuring(leave(claim)), Effect.onInterrupt(() => release(claim)), Effect.option)
        if (Option.isNone(outcome)) return
        if (Option.isNone(outcome.value)) {
          yield* release(claim)
          return
        }
        const now = yield* Clock.currentTimeMillis
        const ended = outcome.value.value
        const { maxOutcomeBytes } = handler
        // The handler's adds go with whatever its item ends with in place of
        // its outcome, too, but for one the queue abandons.
        const { adds } = ended
        const end = (kept: EndedItem, check?: Ending["check"]) =>
          endClaimed(claim, kept, now, { check: check && { ...check, lighter: handler.lighter }, adds })
        // The queue's own short outcomes are never refused, and count nothing.
        // An outcome larger than one item's may is not kept, but its short
        // error is, which counts nothing, unless its job could not have held
        // the outcome either, which `endItem` decides in the same transaction;
        // so is one too long to write as one string, which would have taken
        // more than `maxStringLength` characters, each at least a byte. For a
        // kind that bounds no item's outcome, that one is abandoned.
        const { refused, tooLong } = ended
        const bytes = tooLong === undefined ? Buffer.byteLength(ended.outcome) : maxStringLength + 1
        // The kind's smaller outcome, when it gives one: kept in place of one too large for one item, when it fits
        // one, and in place of one its job has no room for, when the job has room for it; counted either way.
        const smallerOf = ended.lighter === undefined
          ? undefined
          : { kept: ended.lighter, bytes: Buffer.byteLength(ended.lighter.outcome) }
        const smaller = smallerOf !== undefined && (maxOutcomeBytes === undefined || smallerOf.bytes <= maxOutcomeBytes)
          ? smallerOf
          : undefined
        const tooLarge = maxOutcomeBytes !== undefined && (tooLong !== undefined || bytes > maxOutcomeBytes)
        const first = refused === undefined
          ? end(ended)
          : (tooLarge || tooLong !== undefined) && smaller !== undefined
          ? end(smaller.kept, { bytes: smaller.bytes, count: true })
          : tooLarge
          ? refused({ bound: "item", maxOutcomeBytes, bytes: tooLong === undefined ? bytes : undefined }).pipe(
            Effect.flatMap((tooLargeOutcome) => end(tooLargeOutcome, { bytes, count: false }))
          )
          : tooLong !== undefined
          ? end(abandoned(`its outcome cannot be kept: ${tooLong}`, maxOutcomeBytes))
          : end(ended, { bytes, count: true, smaller })
        // An outcome its job has no room left for, nor for its kind's smaller
        // one, ends the job's items not yet started.
        const record = first.pipe(
          Effect.flatMap((recorded) =>
            recorded === "over" && refused !== undefined
              ? endOverBound(claim, refused, now, adds)
              : Effect.succeed(recorded)
          )
        )
        // The lease is renewed while its outcome is written, as while its
        // handler ran, so that no other loop takes the item between the
        // writes.
        const recorded = yield* Effect.scoped(
          Effect.forkScoped(Effect.sleep(renewEvery).pipe(Effect.andThen(renew(claim)), Effect.forever)).pipe(
            Effect.andThen(record)
          )
        )
        if (recorded === "recorded") yield* notify
      })

      // Ends a claimed item whose outcome its job has no room left for, with
      // its kind's error in its place. The job keeps no more already, so its
      // items waiting in the queue end at the next claims, a few at a time,
      // and the item's adds are each counted as dropped.
      const endOverBound = Effect.fn("JobQueue.endOverBound")(function*(
        claim: Claim,
        refused: NonNullable<EndedItem["refused"]>,
        now: number,
        adds: Adds | undefined
      ) {
        const [row] = yield* sql`SELECT max_stored_bytes FROM jobs WHERE id = ${claim.job}`.pipe(
          Effect.mapError(storageFailed),
          Effect.flatMap(decode(BoundRows))
        )
        // Never: the transaction that found no room kept the bound with the job.
        if (row?.max_stored_bytes === undefined || row.max_stored_bytes === null) return "lost" as const
        const bound = row.max_stored_bytes
        const kept = yield* refused({ bound: "job", maxStoredBytes: bound })
        const recorded = yield* endClaimed(claim, kept, now, { adds })
        if (recorded === "recorded") {
          yield* logInfo("A job reached the bytes it keeps, so its items not yet started never will").pipe(
            Effect.annotateLogs({ job: claim.job, maxStoredBytes: bound })
          )
        }
        return recorded
      })

      // Waits until the database changed, until the first lease of an item
      // this Engine could run runs out after the claim that took nothing
      // looked, until the first Site that claim kept back may start one, or
      // until the first item of a job that keeps no more whose end was
      // refused may be tried again.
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
        // How long until the first of them, each against its own clock, both
        // read now in one step. A lease is a moment on the wall clock, which
        // other Engines set and read, so a step of that clock moves what it
        // means for every Engine. The Sites' holds, which the politeness
        // limits give on the monotonic clock, and the queue's own times are
        // on the monotonic clock, which no step moves. Once begun, the sleep
        // is a timer, which no step moves either.
        const waitMs = yield* Clock.clockWith((clock) =>
          Effect.sync(() => {
            const { now, wallNow } = Monotonic.bothOf(clock)
            let wait = Math.min((next ?? Infinity) - wallNow, (refused.recheckAt ?? Infinity) - now)
            for (const until of refused.kept.values()) if (until - now < wait) wait = until - now
            return wait
          })
        )
        const wake = waitMs === Infinity ? Effect.never : Effect.sleep(Duration.millis(Math.max(0, waitMs)))
        yield* Effect.raceFirst(PubSub.takeAll(changed), wake)
      })

      // Claims, runs and records items, one at a time, until the Layer closes,
      // or until this Engine stops writing (`untilNewer`). Either interrupts
      // a handler or a wait, never a claim or a record half done. Closing the
      // Layer hands each item it runs back, so none is left to its lease
      // while this Engine stops, but one whose hand back is refused for a
      // newer version, which the close names when it was on its last start;
      // the stop of its writing leaves each to its lease, since nothing can
      // be written any more.
      const itemLoop = Effect.gen(function*() {
        const changed = yield* PubSub.subscribe(changes)
        return yield* Effect.uninterruptibleMask((restore) =>
          claimNext().pipe(
            Effect.flatMap((result) =>
              result._tag === "Claimed"
                ? runClaimed(result.claim, restore).pipe(
                  // A run that failed, as on an end the database refused, left the item to its lease.
                  Effect.onExit((exit) =>
                    Clock.clockWith((clock) =>
                      Effect.sync(() => {
                        if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
                          leaveToLease(result.claim, clock.currentTimeMillisUnsafe())
                        }
                        claimsRunning.delete(result.claim)
                      })
                    )
                  )
                )
                : restore(idle(changed, result))
            )
          )
        ).pipe(
          // A failure, even a defect, ends this round, not the loop; only
          // closing the Layer, or this Engine's stop of its writing, ends the
          // loop.
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.failCause(cause)
              : logWarning("The job queue could not run its items", cause).pipe(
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
            yield* logWarning("The job queue could not look for other Engines' changes", read.cause)
          }
          yield* Effect.sleep(recheckEvery)
        }
      })

      // The first job whose time to be kept passed by `now`, after `after`
      // in the order of their times and ids, if any. It looks before taking
      // the database's write lock, which a removal takes only for a job it
      // found, so that a look that finds nothing due never waits for another
      // Engine's lock. A cursor, not a list of the jobs passed over, so that
      // the query's size never grows with them. A job the removal hold keeps
      // past its time is not due (`heldPast`).
      const nextDue = (now: number, after: { readonly expiresAt: number; readonly id: JobId } | undefined) =>
        sql`SELECT j.id, j.expires_at FROM jobs j WHERE j.expires_at <= ${now} AND NOT ${heldPast(now)}
          ${after === undefined ? sql.literal("") : sql`AND (j.expires_at, j.id) > (${after.expiresAt}, ${after.id})`}
          ORDER BY j.expires_at, j.id LIMIT 1`.pipe(Effect.mapError(storageFailed), Effect.flatMap(decode(DueJobRows)))

      // The tables of other modules that keep rows for a job, each with its
      // statements: how many rows a job keeps there, with the bytes of their
      // counted columns, and their removal.
      const jobTables = (options.jobTables ?? []).map((table) => {
        const name = sql(table.name)
        const counted = sql.join(" + ", false, "0")(
          table.counted.map((column) => sql`COALESCE(octet_length(${sql(column)}), 0)`)
        )
        return {
          rowsOf: (job: JobId) =>
            sql`SELECT COUNT(*) AS rows, COALESCE(SUM(${counted}), 0) AS bytes FROM ${name} WHERE job_id = ${job}`
              .pipe(Effect.flatMap(decode(JobTableRows)), Effect.map(([rows]) => rows)),
          remove: (job: JobId) => sql`DELETE FROM ${name} WHERE job_id = ${job}`
        }
      })

      // Removes, from `job`, its rows in the tables of other modules
      // (`jobTables`), if it has any; or, once they are
      // gone, up to `removePerTransaction` of its events; or, once none is
      // left, up to as many of its items, and only as many as
      // fit `removeBytes` of inputs, Sites, outcomes, keys in both their
      // places and rows apart, the first however large; or, once
      // nothing else of it is left, the job itself. Gives whether it removed
      // some of it, the last of it, or found it gone, as another Engine may
      // have removed it, or waits for room.
      const removeSome = Effect.fn("JobQueue.removeSome")(function*(job: JobId) {
        return yield* transaction(Effect.gen(function*() {
          // Its rows in the tables of other modules go first, in a
          // transaction of their own (`JobTable`).
          const tableRows = yield* Effect.forEach(jobTables, (table) => table.rowsOf(job))
          const tablesKept = tableRows.some(({ rows }) => rows > 0)
          const tablesBytes = tableRows.reduce((sum, { bytes }) => sum + bytes, 0)
          const eventIds = tablesKept ? [] : yield* sql`SELECT rowid AS id FROM job_events WHERE job_id = ${job}
            LIMIT ${removePerTransaction}`.pipe(Effect.flatMap(decode(RowIds)))
          // Events go in transactions of their own, never with items, so
          // that each transaction fits the part of the floor kept for one
          // removal, which counts an item's worst case and one transaction's
          // events apart, not both in one (`removalWrittenBytes`).
          const left = tablesKept || eventIds.length > 0 ? 0 : removePerTransaction
          // A job's events lie in the order they were written, by their row
          // ids, among those of the jobs whose items ended between its own:
          // each that does not follow the one before it is a row apart.
          const eventsApartBytes = eventIds.toSorted((a, b) => a.id - b.id).reduce(
            (sum, { id }, index, sorted) =>
              index > 0 && !follows(id, sorted[index - 1]?.id ?? null) ? sum + writtenBytesOfApartRow : sum,
            0
          )
          // The next items' sizes, with their Sites', which SQLite keeps
          // beside each value, so reading them reads none of the content;
          // and their keys', each in its row and in the index of keys, whose
          // pages `secure_delete` overwrites too, as a removal writes them
          // (`removedKeyBytes`). An item's two rows lie in the order they
          // were written, by their row ids: a submitted job's together, but
          // the items a handler adds among the rows of the jobs written since
          // the item before them, so each of an item's rows that does not
          // follow the row before it in its table is counted as a row apart
          // (`writtenBytesOfApartRow`).
          const next = left === 0 ? [] : yield* sql`SELECT i.rowid AS id, q.rowid AS input_id, i.position,
              COALESCE(octet_length(q.input), 0) + COALESCE(octet_length(i.outcome), 0)
                + COALESCE(octet_length(i.site), 0) AS bytes, octet_length(q.key) AS key_bytes
            FROM job_items i LEFT JOIN job_item_inputs q ON q.job_id = i.job_id AND q.position = i.position
            WHERE i.job_id = ${job} ORDER BY i.position LIMIT ${left}`.pipe(
            Effect.flatMap(decode(ItemSizeRows)),
            Effect.map((rows) =>
              rows.map(({ bytes, input_id, key_bytes, ...row }, index) => {
                const before = rows[index - 1]
                const apart = before === undefined
                  ? 0
                  : (follows(row.id, before.id) ? 0 : 1) + (follows(input_id, before.input_id) ? 0 : 1)
                return {
                  ...row,
                  bytes: bytes + (key_bytes === null ? 0 : removedKeyBytes(key_bytes)) + apart * writtenBytesOfApartRow
                }
              })
            )
          )
          const chosen = itemsWithin(next, removeBytes)
          const chosenRows = next.filter((item) => chosen.includes(item.id))
          // `secure_delete` overwrites the pages it frees, through the log:
          // with a reader that keeps the log from being folded back, each
          // removal adds to it. So before it writes anything, a removal that
          // the file system could not hold, with the room the items running
          // keep for their outcomes and the part of the floor the file
          // system keeps alone but for a removal's own (`keptBesideRemoval`),
          // waits for the next pass, once the reader has let go. One of events
          // is checked too, for the pages it changes and its events apart, and
          // one of the rows of other modules' tables, for their counted bytes.
          // Room that cannot be read is no reason to wait.
          if (floor !== undefined) {
            const pending = yield* floor.pending.bytes
            const room = yield* Effect.option(floor.room)
            const bytes = chosenRows.reduce(
              (sum, item) => sum + item.bytes,
              eventsApartBytes + tablesBytes
            )
            if (
              Option.isSome(room) &&
              !holdsRemoval(room.value, pending, writtenBytesOfRemoval(bytes), itemWrittenBytes, keptBesideRemovalBytes)
            ) {
              return "held" as const
            }
          }
          // So that no reader finds the job once any of it is gone
          // ({@link jobStillKept}), nor a stream that follows it past its
          // time ({@link removalNotBegun}).
          yield* sql`UPDATE jobs SET expires_at = ${removalBegun} WHERE id = ${job}`
          if (tablesKept) yield* Effect.forEach(jobTables, (table) => table.remove(job), { discard: true })
          if (eventIds.length > 0) {
            yield* sql`DELETE FROM job_events WHERE ${sql.in("rowid", eventIds.map(({ id }) => id))}`
          }
          if (left === 0) return "part" as const
          if (chosen.length > 0) {
            const positions = chosenRows.map((item) => item.position)
            yield* sql`DELETE FROM job_item_inputs WHERE job_id = ${job} AND ${sql.in("position", positions)}`
            yield* sql`DELETE FROM job_items WHERE ${sql.in("rowid", chosen)}`
          }
          if (next.length === left || chosen.length < next.length) return "part" as const
          const removedJob = yield* sql`DELETE FROM jobs WHERE id = ${job} RETURNING id`
          return removedJob.length > 0 ? "whole" as const : "gone" as const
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
        // Jobs whose removal waits for room in this pass: the others, as
        // ones of smaller items are, are still removed. Each job is removed
        // to its end before the next, which is looked for after it.
        let held = 0
        let after: { readonly expiresAt: number; readonly id: JobId } | undefined
        while (true) {
          const [due] = yield* nextDue(now, after)
          if (due === undefined) break
          after = { expiresAt: due.expires_at, id: due.id }
          // Left to the streams of this Engine that follow it, while one is
          // inside a read or its delivery, or took an event, or its time
          // passed, `followedFor` ago at most.
          const followed = followers.get(due.id)
          if (
            followed !== undefined &&
            (followed.reading > 0 || now - Math.max(followed.tookAt, due.expires_at) <= followedFor)
          ) continue
          while (true) {
            const some = yield* removeSome(due.id)
            yield* Effect.yieldNow
            if (some === "part") continue
            if (some === "held") held++
            if (some === "whole") removed++
            break
          }
        }
        if (held > 0 && !removalHeld) {
          yield* logWarning(
            "The job queue waits to remove some of the jobs it no longer keeps: its disk has too little room for the log"
          ).pipe(Effect.annotateLogs({ jobs: held }))
        }
        removalHeld = held > 0
        if (removed > 0) {
          yield* logInfo("The job queue removed the jobs it no longer keeps").pipe(
            Effect.annotateLogs({ jobs: removed })
          )
          yield* notify
        }
      }).pipe(
        Effect.catch((error) => logWarning("The job queue could not remove the jobs it no longer keeps", error)),
        Effect.withSpan("JobQueue.removeExpired")
      )

      // Names each item on its last start that this Engine runs, or left to
      // its lease within it, as it stops writing: its outcome can no longer
      // be written, nor the item handed back, so it stays under its lease,
      // as for an Engine that stopped; and the newer Engine, which takes it
      // up once the lease runs out, gives up an item that started
      // `maxAttempts` times. One that has starts left starts again there.
      // Named once: as the Engine stops writing, or, should it find the newer
      // version only as it closes, as the close ends (the finalizer before the
      // item loops' fork). Marked and named in one step no interruption cuts,
      // as the close's: marked and not named, the items would go unnamed.
      let named = false
      const nameLastStarts = (found: NewerDatabase) =>
        Effect.uninterruptible(Effect.suspend(() => {
          if (named) return Effect.void
          named = true
          return nameHeld(found)
        }))
      const nameHeld = (found: NewerDatabase) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.forEach(
            // Each once, though a hand back refused as the stop came puts its claim in both.
            [
              ...new Set([
                ...claimsRunning,
                ...[...leftToLease].filter(([, until]) => until > now).map(([claim]) => claim)
              ])
            ]
              .filter((claim) => claim.attempt >= maxAttempts),
            (claim) =>
              logError(
                "A job's item was on its last start as the Engine stopped writing, so the newer Engine gives it up " +
                  "once its lease runs out"
              ).pipe(Effect.annotateLogs({ job: claim.job, position: claim.position, found: found.found })),
            { discard: true }
          ))

      // The queue's work in the background, each until this Engine stops
      // writing (`untilNewer`): it then looks for nothing more, removes
      // nothing more, claims nothing more and stops the items it runs, whose
      // outcomes could not be written, once it has named those on their
      // last start. Each runs on its own, so that a defect of one ends no
      // other.
      yield* Effect.forkScoped(untilNewer(newer, watchOtherEngines))
      yield* Effect.forkScoped(
        untilNewer(newer, removeExpired.pipe(Effect.andThen(Effect.sleep(removeEvery)), Effect.forever))
      )
      if (handlers.size > 0) {
        // Added before the item loops' fork, so run after it ends as the
        // queue closes: an item a loop hands back as the close stops it, the
        // hand back the first statement refused for a newer version, is left
        // to its lease, and named here, since the race that names the others
        // ended with the close (`nameLastStarts`).
        yield* Effect.addFinalizer(() =>
          Effect.flatMap(newer.foundNow, Option.match({ onNone: () => Effect.void, onSome: nameLastStarts }))
        )
        yield* Effect.forkScoped(untilNewer(
          newer,
          Effect.forEach(Array.from({ length: options.concurrency }), () => itemLoop, {
            concurrency: "unbounded",
            discard: true
          }),
          nameLastStarts
        ))
      }
      // Wakes each stream that follows a job's events, which waits for a
      // change only a write of this Engine's or its look would tell of, so
      // that its next read meets the refusal, and it ends saying why.
      yield* Effect.forkScoped(Effect.andThen(newer.found, notify))

      return JobQueue.of({ submit, submitAndRead, get, kindOf, list, items, events, cancel })
    })
  )
