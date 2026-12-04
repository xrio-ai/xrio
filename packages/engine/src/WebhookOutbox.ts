// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Context, Duration, Effect, Layer, Option, Redacted, Schema } from "effect"
import type * as SqlClient from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { randomUUID } from "node:crypto"
import {
  allCrawlWebhookEvents,
  type CrawlWebhook,
  CrawlWebhookEventType,
  HttpUrl,
  JobId,
  type JobKind,
  webhookDeliveryId,
  WebhookSecret
} from "xrio-contract"
import {
  type JobEvent,
  jobEvents,
  JobNotFound,
  jobsKeptAt,
  type JobTable,
  type RemovalHold,
  storedJobs
} from "./JobQueue.ts"
import { inTransaction, reasonOf, Storage } from "./Storage.ts"

// A Crawl's kind as the job queue keeps it, the contract's name for it, as
// the Crawler names its jobs (`Crawler.kind`), which reads this module.
const crawlKind = "crawl" satisfies JobKind

/**
 * The outbox could not read or change what it keeps: its storage failed, or
 * a row could not be read. The reason names no URL and no secret.
 */
export class WebhookOutboxFailed extends Schema.TaggedError<WebhookOutboxFailed>()("WebhookOutboxFailed", {
  reason: Schema.String
}) {}

/**
 * The outbox was given a lease outside `minWebhookLease` and
 * `maxWebhookLease`, or a longest try under 1 millisecond or longer than half
 * its lease, the two compared in the whole milliseconds the outbox uses. A
 * shorter lease could run out before the look that wrote it returns, leaving
 * no time to begin a try, and a longer one would hold a delivery from every
 * other Engine for longer than any try needs, or, past what the database can
 * keep, fail every look. A try begins only with more than its longest time
 * left on its lease, after the look that gave the lease out has returned, so
 * a longest try near the whole lease would let almost no try begin, and the
 * delivery be given out again without end.
 */
export class InvalidWebhookLease extends Schema.TaggedError<InvalidWebhookLease>()("InvalidWebhookLease", {}) {}

/**
 * How long the outbox waits after each failed try of a delivery before it
 * gives it out again, in milliseconds, by the tries failed so far: 5 seconds
 * after the first, then 30 seconds, 2 minutes, 10 minutes, 30 minutes, 1
 * hour and 2 hours, 3 hours, 42 minutes and 35 seconds in all, so that a
 * receiver down for a deploy or a restart gets the delivery, and one down
 * for good holds its Crawl's deliveries for a bounded time.
 */
export const webhookRetryDelaysMs: ReadonlyArray<number> = [
  5_000,
  30_000,
  2 * 60_000,
  10 * 60_000,
  30 * 60_000,
  60 * 60_000,
  2 * 60 * 60_000
]

/**
 * The most failed tries of one delivery: the first and one after each of
 * `webhookRetryDelaysMs`. Once they have all failed, the delivery is given
 * up, and the Crawl's next goes on.
 */
export const maxWebhookTries = webhookRetryDelaysMs.length + 1

/**
 * The tries each delivery of a Crawl gets after one of its deliveries was
 * given up, until one is taken, which gives the next its `maxWebhookTries`
 * again: three, at once, after 5 seconds and after 30 seconds, the first
 * two of `webhookRetryDelaysMs`. So a receiver gone for good holds its
 * Crawl, for each delivery, for about 35 seconds of waits besides its three
 * tries, each of up to `longestTry`, not for all of each one's waits, while
 * one that failed for a moment, or refuses only some deliveries, as one too
 * large for it, is still sent the others.
 */
export const webhookTriesAfterGiveUp = 3

/**
 * How long a delivery given out stays the Engine's that took it, 60 seconds
 * unless the outbox is given another, from the end of the look that gave it
 * out: no other Engine on the database, nor this one once it starts again,
 * is given it until then, nor any later delivery of its Crawl. A try
 * begins only while more than its longest time is left on it
 * (`longestTry`), so that it ends before it does. A lease that runs out
 * after its try began (`begin`) is a failed try, since the receiver may have
 * had it; one that runs out before counts against nothing, since nothing was
 * sent.
 */
export const defaultWebhookLease = Duration.seconds(60)

/** The shortest lease the outbox is built with: 1 second. */
export const minWebhookLease = Duration.seconds(1)

/** The shortest longest try the outbox is built with: 1 millisecond. */
const minWebhookLongestTry = Duration.millis(1)

/** The longest lease the outbox is built with: 1 day. */
export const maxWebhookLease = Duration.days(1)

/**
 * The outbox's tables, each with a row for a Crawl, by its job, which the job
 * queue removes first as the job's removal begins (`JobQueueOptions.jobTables`),
 * so that a webhook's secret is kept no longer than its job can be read, and
 * none of its deliveries is given out once the job's removal has begun. A
 * Crawl's rows hold a URL of at most `maxWebhookUrlLength` UTF-16 code units,
 * three bytes of UTF-8 each at most, its list of kinds, a secret, a lease's id
 * and a few numbers: within the part of the floor kept for one removal, which
 * holds an item's input and outcome.
 */
export const jobTables: ReadonlyArray<JobTable> = [
  { name: "crawl_webhooks", counted: ["url", "events", "secret"] },
  { name: "webhook_deliveries", counted: [] }
]

/**
 * The job queue's names of a job's events, by the kinds of a Crawl's that a
 * webhook names, as it keeps them: so that the queue's names stay its own to
 * change, and only this map with them.
 */
const queueEventTypes = {
  crawlPageEnded: "ItemEnded",
  crawlWaiting: "JobWaiting",
  crawlResumed: "JobResumed",
  jobEnded: "JobEnded"
} as const satisfies Record<CrawlWebhookEventType, JobEvent<unknown, unknown>["_tag"]>

// Whether the webhook `w`'s list of kinds reads as `keep` writes one: a JSON
// array of one or more of the kinds a webhook names, each once, as
// `decodeDue` reads it too. Whether the text is JSON at all is asked first,
// since `json_type` and `json_each` fail on text that is not.
const readableKindsOf = (sql: SqlClient.SqlClient) =>
  sql`CASE WHEN json_valid(w.events) THEN
      json_type(w.events) = 'array' AND json_array_length(w.events) > 0
        AND NOT EXISTS (SELECT 1 FROM json_each(w.events)
          WHERE NOT COALESCE(${sql.in("value", allCrawlWebhookEvents)}, 0))
        AND (SELECT COUNT(DISTINCT value) FROM json_each(w.events)) = json_array_length(w.events)
    ELSE 0 END`

// The next event after `sent_through` of a kind the webhook `w` names, of the
// delivery row `d`; none when there is none yet. A list of kinds that does not
// read as one names every kind, so that its next event is given out, found
// unreadable and marked so (`take`), rather than failing every look, or
// matching no event and passing them all over unseen. The kinds are matched
// to the job queue's names for them (`queueEventTypes`), its events read
// through the query it owns.
const nextEventOf = (sql: SqlClient.SqlClient) =>
  sql`(SELECT e.sequence FROM ${jobEvents(sql)} e
    WHERE e.job_id = d.job_id AND e.sequence > d.sent_through AND (NOT (${readableKindsOf(sql)})
      OR e.type IN (SELECT name.value
        FROM json_each(CASE WHEN json_valid(w.events) THEN w.events ELSE '[]' END) AS kind
        JOIN json_each(${JSON.stringify(queueEventTypes)}) AS name ON name.key = kind.value))
    ORDER BY e.sequence LIMIT 1)`

// Whether the delivery row `d`, of the webhook `w`, has a delivery still to
// send: its webhook could be read, and it has an event to send.
const pendingOf = (sql: SqlClient.SqlClient) => sql`(d.unreadable = 0 AND ${nextEventOf(sql)} IS NOT NULL)`

/**
 * How long past its time a Crawl whose deliveries are still to send is kept
 * at most (`removalHold`): 1 day. A receiver that is down holds one delivery
 * for its `maxWebhookTries`, 3 hours, 42 minutes and 35 seconds of waits
 * besides the tries, each of up to `longestTry`, before it is given up, and
 * each later one for `webhookTriesAfterGiveUp` tries with about 35 seconds of
 * waits between them; so a receiver that comes back within hours is sent
 * what the Crawl's end left, and one gone for good keeps the Crawl, and what
 * it keeps on disk, a day longer at most. Deliveries still to send then are
 * removed with the Crawl, and never sent.
 */
export const webhookRemovalHold = Duration.days(1)

/**
 * What keeps a Crawl past its time while deliveries are still to send to its
 * webhook (`JobQueueOptions.removalHold`): for `webhookRemovalHold` past its
 * time at most, the Crawl is found by every reader as before its time, and
 * not removed, so that its events are read for its deliveries, and a page
 * a delivery left out for its size is read from the Crawl's pages, as the
 * delivery says, while it is still to send.
 */
export const removalHold: RemovalHold = {
  jobs: (sql) =>
    sql`(SELECT d.job_id FROM webhook_deliveries d JOIN crawl_webhooks w ON w.job_id = d.job_id
      WHERE ${pendingOf(sql)})`,
  atMost: webhookRemovalHold
}

/** A delivery given out to be sent: its Crawl's next event of a kind its webhook names. */
export interface Delivery {
  readonly job: JobId
  /** The number of the job's event it sends, which the job's events give. */
  readonly sequence: number
  /** Its id, the same at each try (`webhookDeliveryId`). */
  readonly id: string
  /** How many tries of it failed before this one. */
  readonly tries: number
  /**
   * How many tries it gets: `maxWebhookTries`, or `webhookTriesAfterGiveUp`
   * while a delivery of its Crawl was given up since the last taken.
   */
  readonly triesAllowed: number
  readonly url: HttpUrl
  readonly secret: WebhookSecret
  /** The lease it was given out under, which `settle` must still find. */
  readonly lease: string
  /** When that lease runs out, on the wall clock, in milliseconds. */
  readonly leaseEndsAt: number
}

/** How a delivery's try went: the receiver took it, or it did not. */
export type Outcome = "taken" | "failed"

/**
 * What `settle` did: the delivery was taken, and its Crawl's next is due;
 * it is tried again from `at`, in milliseconds since 1970; it was given up,
 * and its Crawl's next is due; or the lease it was given out under is no
 * longer its own, and nothing was changed: the lease ran out, and the
 * delivery was given out again, to another Engine or to this one, or, its
 * try begun, was counted as a failed try; or the Crawl's removal began. The
 * sender gives `Lost` too, with nothing sent and no try counted, when its
 * try could not begin, or its Crawl is no longer kept
 * (`WebhookSender.deliver`).
 */
export type Settled =
  | { readonly _tag: "Taken" }
  | { readonly _tag: "Retrying"; readonly at: number }
  | { readonly _tag: "GivenUp" }
  | { readonly _tag: "Lost" }

/** Where a Crawl's deliveries are, for its summary and its removal. */
export interface Progress {
  /**
   * The number of the job's last event whose delivery was taken or given up,
   * or that was passed over, of a kind not sent; 0 for none. Kept in the
   * column `sent_through`.
   */
  readonly settledThrough: number
  /** How many of its deliveries were given up. */
  readonly givenUp: number
  /**
   * The number of the event whose delivery was last given up, while none
   * has been taken since; each delivery gets `webhookTriesAfterGiveUp`
   * tries meanwhile.
   */
  readonly givenUpAt: number | undefined
  /** Whether its webhook could not be read, after which none of its deliveries is sent. */
  readonly unreadable: boolean
  /** Whether a delivery is still to be sent. */
  readonly pending: boolean
}

/**
 * The deliveries of Crawls' webhooks still to send, kept in Storage so that
 * they are given out again once the Engine, or another on the same database,
 * opens it again. It keeps, for each Crawl with a webhook, the webhook, and
 * how far its deliveries have gone: the number of the job's last event taken,
 * the deliveries still to send being the job's own events after it, of the
 * kinds the webhook names. No delivery's body is kept: each is made from its
 * event when it is sent. So what it keeps is bounded by its Crawls: one row
 * of a webhook, written once, and one of a few numbers, for each.
 *
 * Each Crawl's deliveries go one at a time, in the order of its events: a
 * delivery is given out under a lease, and the Crawl's next only once it
 * is settled, so a receiver that is slow or down holds its own Crawl's
 * deliveries, never another's.
 */
export class WebhookOutbox extends Context.Service<WebhookOutbox, {
  /**
   * Keeps `webhook` for `job`, a Crawl's, whose deliveries start from its
   * first event: in the transaction that submits it, so that a Crawl is
   * never kept without it. The secret is kept as its text, once, beside the
   * job, until the job's removal begins. Gives where its deliveries are as
   * kept, read in the same transaction. Fails with `JobNotFound` when no
   * Crawl of that id is kept.
   */
  readonly keep: (job: JobId, webhook: CrawlWebhook) => Effect.Effect<Progress, JobNotFound | WebhookOutboxFailed>
  /**
   * Gives out up to `limit` deliveries due now, none for a `limit` under 1,
   * each of another Crawl: for each Crawl whose deliveries no Engine holds,
   * its next event of a kind its webhook names, once the time its last
   * failed try set has come. Crawls take turns: the one whose turn came
   * longest ago goes first, a turn coming at its next try's time after a
   * failed try, and otherwise when its last delivery was given out, or,
   * before its first, when its webhook was kept. Each delivery given out is
   * this Engine's until it is settled or its lease runs out
   * (`defaultWebhookLease`), the leases of one look all counted from one
   * reading of the clock at its end. A delivery whose lease ran out after its
   * try began is counted as a failed try that ended as the lease did, as
   * `settle` counts one, and a webhook that cannot be read is marked so,
   * once, with a warning that names its job.
   */
  readonly take: (limit: number) => Effect.Effect<ReadonlyArray<Delivery>, WebhookOutboxFailed>
  /**
   * Marks a delivery's try as begun, before anything of it is sent, so that
   * a lease that runs out after it is counted as a failed try. Gives the
   * moment the try must end by, in milliseconds since 1970: `longestTry`
   * after `begin`'s reading of the clock, made once it holds the write lock,
   * and so before the lease's end, since it begins the try only when the
   * lease runs longer than that: at its end another Engine's look may take
   * the delivery, so a try that ended then could still be running as it does.
   * Gives none, and changes nothing, when the lease is no longer the
   * delivery's or does not run longer than that, or when its Crawl would no
   * longer be kept at that moment (`JobQueue.jobsKeptAt`, with
   * `removalHold`, which the Engine gives the queue); then nothing may be
   * sent.
   * The try must end by that moment, however long its commit and whatever
   * came after it took, so that no try runs past its lease while another
   * Engine may count it as failed and send the Crawl's next delivery:
   * whatever sends it bounds it by the time left until then, and sends
   * nothing when none is left.
   */
  readonly begin: (delivery: Delivery) => Effect.Effect<Option.Option<number>, WebhookOutboxFailed>
  /**
   * The longest a try may take, in whole milliseconds, counted from `begin`'s
   * reading of the clock: at most half the lease.
   */
  readonly longestTry: Duration.Duration
  /**
   * Settles a delivery given out by `take`, as its try went: taken, so the
   * Crawl's next is due with all its tries; or failed, so it is tried again
   * after the delay its tries call for (`webhookRetryDelaysMs`), or, once it
   * has had the tries it gets (`Delivery.triesAllowed`), given up, and the
   * Crawl's next is due. A delivery whose lease is no longer its own is left
   * as it is (`Lost`).
   */
  readonly settle: (delivery: Delivery, outcome: Outcome) => Effect.Effect<Settled, WebhookOutboxFailed>
  /** Where `job`'s deliveries are; none when it has no webhook, or its removal has begun. */
  readonly progress: (job: JobId) => Effect.Effect<Option.Option<Progress>, WebhookOutboxFailed>
}>()("xrio/engine/WebhookOutbox") {}

/** How to build the outbox. */
export interface WebhookOutboxOptions {
  /**
   * How long a delivery given out stays this Engine's (`defaultWebhookLease`):
   * from `minWebhookLease` to `maxWebhookLease` (`InvalidWebhookLease`).
   */
  readonly lease?: Duration.Input
  /**
   * The longest a try may take (`longestTry`), half the lease unless given:
   * from 1 millisecond to half the lease, the lease taken in whole
   * milliseconds, rounded down, and the longest try rounded up
   * (`InvalidWebhookLease`).
   */
  readonly longestTry?: Duration.Input
}

const failedWith = (reason: string) => (error: SqlError) =>
  new WebhookOutboxFailed({ reason: `${reason}: ${reasonOf(error)}` })

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const DueRows = Schema.Array(Schema.Struct({
  job_id: Schema.String,
  sequence: Count,
  tries: Count,
  begun: Schema.Literals([0, 1]),
  lease: Schema.NullOr(Schema.String),
  lease_expires_at: Schema.NullOr(Schema.Int),
  given_up_at: Schema.NullOr(Count),
  url: Schema.String,
  events: Schema.String,
  readable: Schema.Literals([0, 1]),
  secret: Schema.String
}))

const ProgressRows = Schema.Array(Schema.Struct({
  sent_through: Count,
  given_up: Count,
  given_up_at: Schema.NullOr(Count),
  unreadable: Schema.Literals([0, 1]),
  pending: Schema.Literals([0, 1])
}))

// The job of each row a statement changed.
const JobIdRows = Schema.Array(Schema.Struct({ job_id: Schema.String }))

// A row's webhook as it was kept. A failed decoding's own message would quote
// the value, a secret's among them, so it is not passed on. Its list of kinds
// is read here as `readableKindsOf` reads it in SQL; a row that either finds
// unreadable is marked so (`take`), so that one cannot read a list the other
// does not and send kinds the webhook did not name.
const decodeDue = Schema.decodeUnknownOption(Schema.Struct({
  job: JobId,
  url: HttpUrl,
  events: Schema.fromJsonString(Schema.NonEmptyArray(CrawlWebhookEventType).check(Schema.isUnique())),
  secret: WebhookSecret
}))

const readRows = <A, I>(schema: Schema.Codec<A, I>, what: string) => (rows: unknown) =>
  Schema.decodeUnknownEffect(schema)(rows).pipe(
    Effect.mapError(() => new WebhookOutboxFailed({ reason: `the outbox holds ${what} it cannot read` }))
  )

/** The tries a delivery gets, by whether a delivery of its Crawl was given up since the last taken. */
const triesAllowedAfter = (givenUpAt: number | null) => givenUpAt === null ? maxWebhookTries : webhookTriesAfterGiveUp

/**
 * The delay after a delivery's failed try, with `tries` failed before it, of
 * the `triesAllowed` it gets; none once it has had them all, and is given up.
 */
const retryDelayAfter = (tries: number, triesAllowed: number) =>
  tries + 1 < triesAllowed ? webhookRetryDelaysMs[tries] : undefined

/** Builds the outbox on Storage. */
export const make = Effect.fn("WebhookOutbox.make")(function*(options: WebhookOutboxOptions = {}) {
  const { sql } = yield* Storage
  const leaseFor = Duration.fromInput(options.lease ?? defaultWebhookLease)
  if (
    Option.isNone(leaseFor) ||
    Duration.isLessThan(leaseFor.value, minWebhookLease) ||
    Duration.isGreaterThan(leaseFor.value, maxWebhookLease)
  ) {
    return yield* new InvalidWebhookLease()
  }
  // Whole milliseconds, as the database keeps its times: the lease rounded
  // down and the longest try up, so that a try begun has at least all of it
  // left on its lease, and the two compared as `begin` uses them.
  const leaseMs = Math.floor(Duration.toMillis(leaseFor.value))
  const longestTryFor = options.longestTry === undefined
    ? Option.some(Duration.millis(Math.floor(leaseMs / 2)))
    : Duration.fromInput(options.longestTry)
  if (Option.isNone(longestTryFor) || Duration.isLessThan(longestTryFor.value, minWebhookLongestTry)) {
    return yield* new InvalidWebhookLease()
  }
  const longestTryMs = Math.ceil(Duration.toMillis(longestTryFor.value))
  if (2 * longestTryMs > leaseMs) return yield* new InvalidWebhookLease()

  // Runs `effect` in a transaction, every failure of the database, its
  // commit's and rollback's among them, an outbox failure for `reason`.
  const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>, reason: string) =>
    inTransaction(sql, { statement: failedWith(reason), end: failedWith(reason) })(effect)

  const queueEvents = jobEvents(sql)
  const readableKinds = readableKindsOf(sql)
  const nextEvent = nextEventOf(sql)
  const pending = pendingOf(sql)

  const keep = Effect.fn("WebhookOutbox.keep")(function*(job: JobId, webhook: CrawlWebhook) {
    const events = JSON.stringify(webhook.events)
    return yield* transaction(
      Effect.gen(function*() {
        const now = yield* Clock.currentTimeMillis
        const kept = yield* sql`INSERT INTO crawl_webhooks (job_id, url, events, secret)
          SELECT j.id, ${webhook.url}, ${events}, ${Redacted.value(webhook.secret)} FROM ${storedJobs(sql)} j
          WHERE j.id = ${job} AND j.kind = ${crawlKind}
          RETURNING job_id`
        if (kept.length === 0) return yield* new JobNotFound({ job })
        yield* sql`INSERT INTO webhook_deliveries (job_id, given_out_at) VALUES (${job}, ${now})`
        const progressed = yield* progressOf(job)
        // Read as `progress` reads it, which finds the rows just written.
        return yield* Option.match(progressed, {
          onNone: () => Effect.fail(new JobNotFound({ job })),
          onSome: Effect.succeed
        })
      }),
      "a webhook could not be kept"
    )
  })

  // Counts a failed try of the delivery of the event `sequence` of `job`
  // still under `lease`, after `tries` failed, ended at `endedAt`: it is
  // tried again after the delay its tries call for (`webhookRetryDelaysMs`),
  // or, once it has had `triesAllowed`, given up, and the Crawl's next is
  // due, with `webhookTriesAfterGiveUp` tries until one is taken. The
  // statement returns the row it changed, none when the lease is not its own.
  const failTry = (
    job: string,
    sequence: number,
    tries: number,
    triesAllowed: number,
    endedAt: number,
    lease: string
  ) => {
    const delay = retryDelayAfter(tries, triesAllowed)
    return delay === undefined
      ? sql`UPDATE webhook_deliveries
          SET sent_through = ${sequence}, given_up = given_up + 1, given_up_at = ${sequence}, tries = 0,
            next_try_at = NULL, lease = NULL, lease_expires_at = NULL, begun = 0
          WHERE job_id = ${job} AND lease = ${lease}
          RETURNING job_id`
      : sql`UPDATE webhook_deliveries
          SET tries = ${tries + 1}, next_try_at = ${endedAt + delay}, lease = NULL, lease_expires_at = NULL, begun = 0
          WHERE job_id = ${job} AND lease = ${lease}
          RETURNING job_id`
  }

  const take = Effect.fn("WebhookOutbox.take")(function*(limit: number) {
    return yield* transaction(
      Effect.gen(function*() {
        // Read once the transaction holds the write lock.
        const now = yield* Clock.currentTimeMillis
        // A Crawl with events past its last taken that are not to be sent is
        // moved past them, to the event before its next to send, or its last
        // event, so that no later look reads them again. Its delivery out,
        // if one is, is that next event, which this leaves where it is.
        yield* sql`UPDATE webhook_deliveries AS d
          SET sent_through = later.through
          FROM (SELECT d.job_id,
              COALESCE(${nextEvent} - 1, (SELECT MAX(e.sequence) FROM ${queueEvents} e WHERE e.job_id = d.job_id)) AS through
            FROM webhook_deliveries d JOIN crawl_webhooks w ON w.job_id = d.job_id
            WHERE d.unreadable = 0) AS later
          WHERE later.job_id = d.job_id AND later.through > d.sent_through`
        // The deliveries due, up to `count`, in turn, of Crawls other than `chosen`.
        const due = (count: number, chosen: ReadonlyArray<string>) =>
          sql`SELECT job_id, sequence, tries, begun, lease, lease_expires_at, given_up_at, url, events, readable,
              secret FROM (
            SELECT d.job_id, d.tries, d.begun, d.lease, d.lease_expires_at, d.given_up_at, w.url, w.events,
              ${readableKinds} AS readable, w.secret, COALESCE(d.next_try_at, d.given_out_at, 0) AS turn,
              ${nextEvent} AS sequence
            FROM webhook_deliveries d JOIN crawl_webhooks w ON w.job_id = d.job_id
            WHERE d.unreadable = 0
              AND (d.lease IS NULL OR d.lease_expires_at <= ${now})
              AND (d.next_try_at IS NULL OR d.next_try_at <= ${now})
              AND d.job_id NOT IN (SELECT value FROM json_each(${JSON.stringify(chosen)}))
          )
          WHERE sequence IS NOT NULL
          ORDER BY turn, job_id LIMIT ${count}`.pipe(Effect.flatMap(readRows(DueRows, "deliveries")))
        const most = Math.max(0, Math.floor(limit))
        const chosen: Array<Omit<Delivery, "leaseEndsAt">> = []
        // A Crawl marked unreadable, or whose begun try is counted as failed,
        // is given nothing yet, so the look goes on for the deliveries still
        // due: each round chooses one, or changes a Crawl so that it is not
        // found as it was, so the rounds end.
        while (chosen.length < most) {
          const rows = yield* due(most - chosen.length, chosen.map((delivery) => delivery.job))
          if (rows.length === 0) break
          for (const row of rows) {
            const webhook = row.readable === 1
              ? decodeDue({ job: row.job_id, url: row.url, events: row.events, secret: row.secret })
              : Option.none()
            if (Option.isNone(webhook)) {
              // It could not be signed or sent where it was asked, which no
              // try changes: none of its deliveries is sent.
              yield* sql`UPDATE webhook_deliveries SET unreadable = 1, lease = NULL, lease_expires_at = NULL, begun = 0
                WHERE job_id = ${row.job_id}`
              yield* Effect.logWarning("A Crawl's webhook was kept in a form this Engine cannot read; none is sent")
                .pipe(Effect.annotateLogs({ job: row.job_id }))
              continue
            }
            const triesAllowed = triesAllowedAfter(row.given_up_at)
            if (row.begun === 1 && row.lease !== null) {
              // Its try began, and its lease ran out unsettled: the receiver
              // may have had it, so it is a failed try, which ended by then.
              yield* failTry(
                row.job_id,
                row.sequence,
                row.tries,
                triesAllowed,
                row.lease_expires_at ?? now,
                row.lease
              )
              continue
            }
            // A lease that ran out before its try began sent nothing, and
            // counts against nothing.
            chosen.push({
              job: webhook.value.job,
              url: webhook.value.url,
              secret: webhook.value.secret,
              sequence: row.sequence,
              id: webhookDeliveryId(webhook.value.job, row.sequence),
              tries: row.tries,
              triesAllowed,
              lease: randomUUID()
            })
          }
        }
        if (chosen.length === 0) return []
        const leases = JSON.stringify(Object.fromEntries(chosen.map((delivery) => [delivery.job, delivery.lease])))
        // Every lease of the look counted from one reading of the clock at
        // its end, after its deliveries are chosen and their leases written
        // out as one list, so that choosing them, however slow, spends none
        // of any lease: only the statement below, and the commit after it,
        // run after the reading.
        const leasedAt = yield* Clock.currentTimeMillis
        yield* sql`UPDATE webhook_deliveries AS d
          SET lease = l.value, lease_expires_at = ${leasedAt + leaseMs}, given_out_at = ${leasedAt}, begun = 0
          FROM json_each(${leases}) AS l
          WHERE d.job_id = l.key`
        return chosen.map((delivery): Delivery => ({ ...delivery, leaseEndsAt: leasedAt + leaseMs }))
      }),
      "deliveries could not be given out"
    )
  })

  const begin = Effect.fn("WebhookOutbox.begin")(function*(delivery: Delivery) {
    return yield* transaction(
      Effect.gen(function*() {
        // Read once the transaction holds the write lock, so that however
        // long it waited for it, no try begins without more than its longest
        // time left on its lease, at whose end another Engine's look may
        // count it as failed. The try's end is counted from this reading
        // too, not from when `begin` returns, so that the commit, and
        // whatever runs before the request goes out, spends it.
        const endsBy = (yield* Clock.currentTimeMillis) + longestTryMs
        // Begun only while its Crawl is still kept when the try ends, its
        // hold read as it is now, when this delivery is still to send: so a
        // receiver that reads a page the delivery left out before it answers
        // finds it, however close to the hold's end the try began. The kept
        // jobs are asked for this Crawl by its id, so that SQLite reads it by
        // the jobs' key and a try's begin does not scan `jobs` under the
        // write lock.
        const begun = yield* sql`UPDATE webhook_deliveries SET begun = 1
          WHERE job_id = ${delivery.job} AND lease = ${delivery.lease} AND lease_expires_at > ${endsBy}
            AND EXISTS (SELECT 1 FROM ${jobsKeptAt(sql, endsBy, removalHold)} k WHERE k.id = ${delivery.job})
          RETURNING job_id`.pipe(Effect.flatMap(readRows(JobIdRows, "a delivery")))
        return begun.length > 0 ? Option.some(endsBy) : Option.none()
      }),
      "a delivery's try could not be begun"
    )
  })

  const settle = Effect.fn("WebhookOutbox.settle")(function*(delivery: Delivery, outcome: Outcome) {
    const now = yield* Clock.currentTimeMillis
    const statement = outcome === "taken"
      ? sql`UPDATE webhook_deliveries
          SET sent_through = ${delivery.sequence}, tries = 0, given_up_at = NULL, next_try_at = NULL,
            lease = NULL, lease_expires_at = NULL, begun = 0
          WHERE job_id = ${delivery.job} AND lease = ${delivery.lease}
          RETURNING job_id`
      : failTry(delivery.job, delivery.sequence, delivery.tries, delivery.triesAllowed, now, delivery.lease)
    const rows = yield* statement.pipe(
      Effect.mapError(failedWith("a delivery could not be settled")),
      Effect.flatMap(readRows(JobIdRows, "a delivery"))
    )
    if (rows.length === 0) return { _tag: "Lost" } as const
    if (outcome === "taken") return { _tag: "Taken" } as const
    const delay = retryDelayAfter(delivery.tries, delivery.triesAllowed)
    return delay === undefined ? { _tag: "GivenUp" } as const : { _tag: "Retrying", at: now + delay } as const
  })

  // Where `job`'s deliveries are, as `progress` gives it, in a transaction or not.
  const progressOf = Effect.fnUntraced(function*(job: JobId) {
    const [row] = yield* sql`SELECT d.sent_through, d.given_up, d.given_up_at, d.unreadable,
        ${pending} AS pending
      FROM webhook_deliveries d JOIN crawl_webhooks w ON w.job_id = d.job_id
      WHERE d.job_id = ${job}`.pipe(
      Effect.mapError(failedWith("a Crawl's deliveries could not be read")),
      Effect.flatMap(readRows(ProgressRows, "a Crawl's deliveries"))
    )
    return row === undefined ? Option.none<Progress>() : Option.some<Progress>({
      settledThrough: row.sent_through,
      givenUp: row.given_up,
      givenUpAt: row.given_up_at ?? undefined,
      unreadable: row.unreadable === 1,
      pending: row.pending === 1
    })
  })

  const progress = Effect.fn("WebhookOutbox.progress")(progressOf)

  return WebhookOutbox.of({ keep, take, begin, longestTry: Duration.millis(longestTryMs), settle, progress })
})

/** The outbox on Storage. */
export const layer = (
  options: WebhookOutboxOptions = {}
): Layer.Layer<WebhookOutbox, InvalidWebhookLease, Storage> => Layer.effect(WebhookOutbox, make(options))
