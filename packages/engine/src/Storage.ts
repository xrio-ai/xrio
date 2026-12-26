// SPDX-License-Identifier: AGPL-3.0-only
import type * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient"
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  type PlatformError,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Stream
} from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as SqlClient from "effect/sql/SqlClient"
import type * as Connection from "effect/sql/SqlConnection"
import { LockTimeoutError, SqlError, UnknownError } from "effect/sql/SqlError"
import * as Statement from "effect/sql/Statement"
import { closeSync, openSync, readSync, statfsSync, statSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { join, win32 } from "node:path"
import { folderNameOf, nameOf, type NameToOpen, type WindowsReading } from "xrio-contract/windows"
import * as AccessList from "./AccessList.ts"
import * as Monotonic from "./Monotonic.ts"
import { maxSiteBytes } from "./Site.ts"
import * as SystemErrors from "./SystemErrors.ts"
import * as WindowsEntryCalls from "./WindowsEntryCalls.ts"
import * as WindowsPaths from "./WindowsPaths.ts"
import * as WindowsSecurity from "./WindowsSecurity.ts"

/**
 * The Engine's state is out of reach: its directory is not a folder, belongs
 * to another user, or could not be created or made private to the Engine's
 * user, or its database could not be opened as a SQLite database.
 */
export class StorageUnavailable extends Schema.TaggedError<StorageUnavailable>()("StorageUnavailable", {
  path: Schema.String,
  reason: Schema.String
}) {}

/**
 * A path a setting names, refused before anything opens it on Windows, as a
 * pipe's name, or a link or a junction where its resolve would follow one
 * to a place not read first (`systemPath`, `ownFolderPath`): the setting
 * cannot be used as written, so its reader refuses it with this reason,
 * rather than give the path as written to what opens it next.
 */
export class RefusedAtDoor extends Schema.TaggedError<RefusedAtDoor>()("RefusedAtDoor", {
  path: Schema.String,
  reason: Schema.String
}) {}

/**
 * The database's schema could not be brought to this Engine's version: a step
 * failed, and the database kept the version it had, or a newer Engine wrote
 * it, and it was left untouched.
 */
export class MigrationFailed extends Schema.TaggedError<MigrationFailed>()("MigrationFailed", {
  reason: Schema.String
}) {}

/**
 * The Engine's durable state: one database, its schema at this Engine's
 * version. Each feature that keeps state, such as the job queue, Playbooks or
 * the cache's index, adds a step to `migrations` that creates its tables,
 * and reads and writes them through `sql`.
 */
export class Storage extends Context.Service<Storage, {
  /** The database. A backend other than SQLite would be another dialect of the same client. */
  readonly sql: SqlClient.SqlClient
  /** What Storage has found of a newer Engine's version of the database (`Newer`). */
  readonly newer: Newer
}>()("xrio/engine/Storage") {}

/**
 * What Storage has found of a newer Engine's version of its database, once
 * open: the `NewerDatabase` of the first statement it refused for one
 * (`checkedConnection`), after which it refuses every statement. The Engine
 * stops its work in the background then (`untilNewer`), and its interfaces
 * answer every request with the contract's `EngineOutdated`.
 */
export interface Newer {
  /** Waits until Storage has refused a statement for a newer version, and gives what it found. */
  readonly found: Effect.Effect<NewerDatabase>
  /** What Storage has found so far: the newer version, once it refused a statement for one. */
  readonly foundNow: Effect.Effect<Option.Option<NewerDatabase>>
}

/**
 * The `Newer` of a database no other Engine can move, as one in memory,
 * whose version is never checked: it never finds one.
 */
export const neverNewer: Newer = { found: Effect.never, foundNow: Effect.succeedNone }

/**
 * `work`, a module's work in the background, until Storage finds a newer
 * Engine's version of the database (`Newer`): then `first`, while `work`
 * still runs, so that it can say what `work` leaves, and then `work` is
 * interrupted, since every statement it would run is refused from then on,
 * and its failures would only be logged again each time it ran.
 */
export const untilNewer = <A, E, R, R2 = never>(
  newer: Newer,
  work: Effect.Effect<A, E, R>,
  first: (found: NewerDatabase) => Effect.Effect<void, never, R2> = () => Effect.void
): Effect.Effect<void, E, R | R2> => Effect.raceFirst(Effect.asVoid(work), Effect.flatMap(newer.found, first))

/**
 * One step of the schema, from the version before it to its own: the first
 * takes an empty database to version 1. A database never runs a step twice,
 * so a step that has shipped never changes: the next change is a new step.
 */
export type Migration = Effect.Effect<void, SqlError, SqlClient.SqlClient>

/** The Engine's schema, step by step, oldest first; its version is their number. */
export const migrations: ReadonlyArray<Migration> = [
  // 1. The job queue (`JobQueue`): its jobs, numbered in the order they were
  // submitted; their items, by position, each with the lease of the Engine
  // running it and, once it ended, its outcome, both as JSON; and the events
  // that report a job's progress, numbered from 1 within each job.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE jobs (
      sequence INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'cancelled')),
      submitted_at INTEGER NOT NULL,
      ended_at INTEGER
    ) STRICT`
    // Finding the next item to run reads only the jobs still running,
    // however many have ended.
    yield* sql`CREATE INDEX jobs_running ON jobs (sequence) WHERE status = 'running'`
    yield* sql`CREATE TABLE job_items (
      job_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      input TEXT NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'abandoned', 'cancelled')),
      attempts INTEGER NOT NULL DEFAULT 0,
      lease TEXT,
      lease_expires_at INTEGER,
      outcome TEXT,
      ended_at INTEGER,
      PRIMARY KEY (job_id, position)
    ) STRICT`
    // And only the items that have not ended, however many have.
    yield* sql`CREATE INDEX job_items_pending ON job_items (job_id, position)
      WHERE status IN ('queued', 'running')`
    yield* sql`CREATE TABLE job_events (
      job_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('ItemEnded', 'JobEnded')),
      position INTEGER,
      PRIMARY KEY (job_id, sequence)
    ) STRICT`
  }),
  // 2. Playbooks (`Playbook`): one row per attempt kept, numbered in the
  // order they were recorded. Mode and Verdict are checked as they are
  // written and read rather than by the table, so that a later Engine can
  // add one without rebuilding it.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE playbook_attempts (
      sequence INTEGER PRIMARY KEY,
      site TEXT NOT NULL,
      mode TEXT NOT NULL,
      verdict TEXT NOT NULL,
      cleared_after_ms INTEGER CHECK (cleared_after_ms >= 0)
    ) STRICT`
    // A Site's attempts in a Mode, in order, for reading and forgetting them.
    yield* sql`CREATE INDEX playbook_attempts_site ON playbook_attempts (site, mode, sequence)`
  }),
  // 3. The cache's index (`Cache`): when the result kept for each request was
  // stored, by the digest that names the request and the result's file.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE cache_entries (
      key TEXT PRIMARY KEY,
      stored_at INTEGER NOT NULL
    ) STRICT`
  }),
  // 4. When the job queue removes each job that has ended: set as it ends,
  // from its Engine's setting then, so that another Engine's setting never
  // shortens it. A job that ended before this step is kept 7 days from its
  // end, the default.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE jobs ADD COLUMN expires_at INTEGER`
    yield* sql`UPDATE jobs SET expires_at = ended_at + ${7 * 24 * 60 * 60 * 1_000} WHERE ended_at IS NOT NULL`
    // Removing what has expired reads only the jobs that have ended.
    yield* sql`CREATE INDEX jobs_expiring ON jobs (expires_at) WHERE expires_at IS NOT NULL`
  }),
  // 5. When the cache removes each result: set as it is kept, from its
  // Engine's setting then, and brought down by any Engine given a shorter time
  // to keep results (`Cache`). A result kept before this step is removed 7
  // days after it was stored, the default. The column's default only lets it
  // be added to a table that has rows: the cache sets it on each row it
  // writes.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE cache_entries ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0`
    yield* sql`UPDATE cache_entries SET expires_at = stored_at + ${7 * 24 * 60 * 60 * 1_000}`
    // Removing what has expired reads only the results that have.
    yield* sql`CREATE INDEX cache_entries_expiring ON cache_entries (expires_at)`
  }),
  // 6. When each Site's latest attempt was, for the Playbooks to forget a
  // Site with no attempt for as long as their setting says. A Site with
  // attempts from before this step counts this step as its latest attempt,
  // so it is kept as long as one attempted now.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const now = yield* Clock.currentTimeMillis
    yield* sql`CREATE TABLE playbook_sites (
      site TEXT PRIMARY KEY,
      last_attempt_at INTEGER NOT NULL
    ) STRICT`
    // Finding the Sites to forget reads only them, however many are kept.
    yield* sql`CREATE INDEX playbook_sites_last_attempt ON playbook_sites (last_attempt_at)`
    yield* sql`INSERT INTO playbook_sites (site, last_attempt_at)
      SELECT DISTINCT site, ${now} FROM playbook_attempts`
  }),
  // 7. The Site each item of the job queue loads, for the kinds whose items
  // name one, so that the queue can start first the items whose Sites can
  // take a request. An item queued before this step is given its Site when
  // the queue first comes to it.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE job_items ADD COLUMN site TEXT`
  }),
  // 8. The HTTP status of each Batch page that ended `Blocked`, which the
  // error now carries as `status`. Before this step, only its message held it:
  // every Engine that wrote one ended the message with the last attempt's
  // status, as "(HTTP 403)", and an HTTP status has three digits. So the step
  // reads it from there, once, into the stored error; any outcome it does not
  // find in that shape is left as it was.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`UPDATE job_items
      SET outcome = json_set(
        outcome,
        '$.error.error.status',
        CAST(substr(json_extract(outcome, '$.error.error.message'), -4, 3) AS INTEGER)
      )
      WHERE status = 'failed'
        AND job_id IN (SELECT id FROM jobs WHERE kind = 'batch')
        AND json_valid(outcome)
        AND json_extract(outcome, '$._tag') = 'Failed'
        AND json_extract(outcome, '$.error.error._tag') = 'Blocked'
        AND json_type(outcome, '$.error.error.status') IS NULL
        AND json_extract(outcome, '$.error.error.message') GLOB '*(HTTP [0-9][0-9][0-9])'`
  }),
  // 9. What each job keeps (`JobQueue`): the bytes of its items' inputs and
  // of the outcomes its handlers gave, as SQLite keeps them; the most it may
  // keep, as the Engine that queued it was set; and whether it reached that,
  // after which its items that have not started never will; and whether
  // each item has ever started, for the error one ends with then. A job
  // queued before this step counts what it holds as one queued after it
  // does, its inputs and its handlers' outcomes, not the queue's own for an
  // item it gave up on. It has no bound of its own: each Engine checks it
  // against its own, and the first to find it full keeps that one with it.
  // Each of its items counts as started, since a start handed back left no
  // trace, so none is told it was never fetched.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE jobs ADD COLUMN stored_bytes INTEGER NOT NULL DEFAULT 0`
    yield* sql`ALTER TABLE jobs ADD COLUMN max_stored_bytes INTEGER`
    yield* sql`ALTER TABLE jobs ADD COLUMN bounded INTEGER NOT NULL DEFAULT 0 CHECK (bounded IN (0, 1))`
    // Its default is for the items already kept, so adding it rewrites none
    // of them, on a disk that may be full; each item queued from now on says
    // it has not started.
    yield* sql`ALTER TABLE job_items ADD COLUMN started INTEGER NOT NULL DEFAULT 1 CHECK (started IN (0, 1))`
    yield* sql`UPDATE jobs SET stored_bytes = (
      SELECT COALESCE(SUM(
        octet_length(input) + CASE WHEN status = 'abandoned' THEN 0 ELSE COALESCE(octet_length(outcome), 0) END
      ), 0)
      FROM job_items WHERE job_id = jobs.id
    )`
  }),
  // 10. How many characters each attempt's page showed (`Playbook`), for
  // the Playbook to count a near-empty page in `http` as no success. An
  // attempt kept before this step has none, and counts by its Verdict alone,
  // as it did when it was learned.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE playbook_attempts ADD COLUMN shown_characters INTEGER CHECK (shown_characters >= 0)`
  }),
  // 11. Waiting for room (`JobQueue`): whether a job's items wait, since the
  // Engine keeps a floor of free space and the disk has too little above
  // it, and whether for the room above the floor (1) or for the file
  // system's free space (2), kept with the job so that every Engine on the database, and the next
  // to open it, knows; an index of the items running, counted for the room
  // each may still write; and two more kinds of a job's events, that its
  // items wait and that they go on. SQLite cannot change a table's check, so
  // the table of events is made again with its rows, which takes room for a
  // copy of them.
  //
  // And the cache's results indexed by when they expire and when they were
  // stored, each with its key, as the cache's removal reads them; building
  // the two takes room for an index of every cached result's key and time,
  // a state directory with no job among them.
  //
  // And each item's input in a table of its own, written once and deleted
  // only with its item: SQLite writes a row whole when a change alters its
  // size, as a claim, a cancel and an outcome do, and with `secure_delete`
  // overwrites the pages it frees too, so an item's row held its input
  // through each of them, writing about twice its size. The inputs are moved
  // there, and dropping their column writes the items' rows again, their
  // outcomes with them, which takes room for a copy of the inputs and of the
  // items' rows too. A Site past the most a
  // DNS name takes (`maxSiteBytes`), which no host can be fetched at, is
  // forgotten, '' for none, as the queue keeps for an item whose Site it
  // cannot keep. The Playbooks forget such a Site too, which they now never keep,
  // so that no row they change or remove later holds one; removing their
  // rows of it takes room for about their size in the log.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE job_item_inputs (
      job_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      input TEXT NOT NULL,
      PRIMARY KEY (job_id, position)
    ) STRICT`
    yield* sql`INSERT INTO job_item_inputs (job_id, position, input)
      SELECT job_id, position, input FROM job_items`
    yield* sql`ALTER TABLE job_items DROP COLUMN input`
    yield* sql`UPDATE job_items SET site = '' WHERE octet_length(site) > ${maxSiteBytes}`
    // The cache removes the results past their time, by their own and by an
    // Engine's own time to keep results, reading only those, in the order
    // of each index, its key last, as its cursor reads them.
    yield* sql`DROP INDEX cache_entries_expiring`
    yield* sql`CREATE INDEX cache_entries_expiring ON cache_entries (expires_at, key)`
    yield* sql`CREATE INDEX cache_entries_stored ON cache_entries (stored_at, key)`
    yield* sql`DELETE FROM playbook_attempts WHERE octet_length(site) > ${maxSiteBytes}`
    yield* sql`DELETE FROM playbook_sites WHERE octet_length(site) > ${maxSiteBytes}`
    yield* sql`ALTER TABLE jobs ADD COLUMN waiting_for_room INTEGER NOT NULL DEFAULT 0
      CHECK (waiting_for_room IN (0, 1, 2))`
    yield* sql`CREATE INDEX job_items_running ON job_items (status) WHERE status = 'running'`
    yield* sql`CREATE TABLE job_events_next (
      job_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('ItemEnded', 'JobEnded', 'JobWaiting', 'JobResumed')),
      position INTEGER,
      PRIMARY KEY (job_id, sequence)
    ) STRICT`
    yield* sql`INSERT INTO job_events_next (job_id, sequence, type, position)
      SELECT job_id, sequence, type, position FROM job_events`
    yield* sql`DROP TABLE job_events`
    yield* sql`ALTER TABLE job_events_next RENAME TO job_events`
  }),
  // 12. The release check (`ReleaseCheck`): for each release list, by the
  // target its request asks for, when an Engine last claimed its read, which
  // the claim's one statement sets, so that the Engines on one state
  // directory send it one request a day at most between them, as their
  // clocks read, whatever those read within a day of each other; the claim
  // whose read's result was last kept, so that an Engine that finds a read
  // under way waits for it; and the versions of the security builds it
  // named for this machine's platform, as JSON, so that each Engine compares
  // them with the browser it runs.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE release_checks (
      list TEXT PRIMARY KEY,
      checked_at INTEGER NOT NULL,
      read_claim INTEGER,
      security_versions TEXT
    ) STRICT`
  }),
  // 13. The release check: what a list's read named for each platform it has
  // a download for, by Node's platform name, as JSON: the versions of its
  // security builds, and of those whose download this release of `xrio` can
  // install, so that every Engine on the state directory, whatever platform
  // it runs on, compares its own platform's with the browser it runs, and
  // the warning names `xrio browser update` only for a build it can
  // install. `security_versions`, which held one platform's builds alone, as
  // the Engine that read the list ran on, is no longer read: a row a read
  // kept before knows no builds until the next read.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE release_checks ADD COLUMN found_by_platform TEXT`
  }),
  // 14. What a job that grows keeps, for the job queue (`JobQueue`), whose
  // handler that ends an item may add items to its job. `key`: an item's key, for a kind that names its items'
  // keys, kept with its input, which is written once and deleted only with
  // its item, so that its job's removal takes the key with it. The index
  // holds each key once within its job, so that whether an item is new is
  // decided by the database, for every Engine on it, not by one Engine's
  // memory. An item of a kind that names no key, as a Batch's page, and
  // every item queued before this step, has none, and the index holds no row
  // of it. `added` and `dropped`: on an item's `ItemEnded`, how many items its
  // end added, and how many it found and could not add, past a bound of its
  // job's. `dropped_items`: how many a job could not add in all, kept as a
  // count, as `stored_bytes` is, so that reading a job reads one number
  // rather than all of its events. An event or a job from before this step
  // added none: its events say nothing of adds, and its count is 0. Adding
  // the columns rewrites no row of the tables, and the index has no row yet,
  // but the step still takes a few pages, for the index and the schema's own
  // rows, each written to the log too, so on a disk with no page to spare it
  // fails and the database keeps version 13. SQLite checks each new column's
  // check against every row of its table, so the step reads every job and
  // every event, and takes longer the more events are kept.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE job_item_inputs ADD COLUMN key TEXT`
    yield* sql`CREATE UNIQUE INDEX job_item_inputs_key ON job_item_inputs (job_id, key) WHERE key IS NOT NULL`
    yield* sql`ALTER TABLE job_events ADD COLUMN added INTEGER CHECK (added >= 0)`
    yield* sql`ALTER TABLE job_events ADD COLUMN dropped INTEGER CHECK (dropped >= 0)`
    yield* sql`ALTER TABLE jobs ADD COLUMN dropped_items INTEGER NOT NULL DEFAULT 0 CHECK (dropped_items >= 0)`
  }),
  // 15. The most items a job may hold, as its submit set it, so that every
  // Engine that runs it stops adding to it at the same count. A job submitted
  // without one, as every job before this step was, has none, and holds at
  // most the queue's own (`JobQueue.maxItemsOfJob`). Adding the column
  // rewrites no row: SQLite checks its check against every job, each of which
  // holds NULL there, which passes.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE jobs ADD COLUMN max_items INTEGER CHECK (max_items >= 0)`
  }),
  // 16. What an item's end added to its job and dropped, kept in the item's
  // own row, written in the one statement that records its outcome, so that a
  // part of a job's items reads them in its own statement; and the label its
  // kind gave its result (`JobQueue.makeKind`'s `labelOf`), as a Crawl labels
  // a page it skipped, kept on its `ItemEnded` event, written in the same
  // transaction, so that a job's summary counts its items by label from its
  // events, read by their key's prefix, its job, and reads no item's row past
  // its status, where an outcome of several MiB would lie on the way. Its 32
  // bytes are `JobQueue.maxLabelBytes` as this step wrote them: a greater
  // bound needs a step of its own. An item or an event from before this step
  // has none of them. Adding the columns rewrites no row: SQLite checks their
  // checks against every row, each NULL there.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE job_items ADD COLUMN added INTEGER CHECK (added >= 0)`
    yield* sql`ALTER TABLE job_items ADD COLUMN dropped INTEGER CHECK (dropped >= 0)`
    yield* sql`ALTER TABLE job_events ADD COLUMN label TEXT CHECK (octet_length(label) BETWEEN 1 AND 32)`
  }),
  // 17. The longest time a request may give, `timeoutMs`, went from 300,000
  // ms to 290,000, under the five minutes an HTTP client may wait for an
  // answer's headers. A Batch page queued before this step with more no
  // longer reads as a Fetch, so it would never be fetched and its Batch's
  // pages could not be read; it is given 290,000, the most it can have now,
  // whatever its status. Its figure is written here, not read from the
  // contract, as a step never changes: a later bound needs a step of its own.
  // Its job's bytes (step 9) follow its input's, which keeps its length as
  // SQLite writes JSON without spaces, as the queue does, and a six-digit
  // figure for another. As every step, it brings the rows there are when it
  // runs: a page that an older Engine, kept running on the same state
  // directory, queues with more after it is not brought, and so is not read.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const over = (input: Statement.Fragment) =>
      sql`json_valid(${input}) AND json_type(${input}, '$.timeoutMs') = 'integer'
        AND json_extract(${input}, '$.timeoutMs') > 290000`
    yield* sql`UPDATE jobs SET stored_bytes = stored_bytes + (
      SELECT COALESCE(SUM(octet_length(json_set(q.input, '$.timeoutMs', 290000)) - octet_length(q.input)), 0)
      FROM job_item_inputs q WHERE q.job_id = jobs.id AND ${over(sql`q.input`)}
    )
    WHERE kind = 'batch'`
    yield* sql`UPDATE job_item_inputs SET input = json_set(input, '$.timeoutMs', 290000)
      WHERE job_id IN (SELECT id FROM jobs WHERE kind = 'batch') AND ${over(sql`input`)}`
  }),
  // 18. A Crawl's webhook, and how far its deliveries have gone
  // (`WebhookOutbox`). `crawl_webhooks`: where the Crawl's events are sent,
  // the kinds of its job's events sent there, as the webhook names them,
  // in JSON, and the secret each delivery is signed with, as its text;
  // written once, as the Crawl is submitted. `webhook_deliveries`: the
  // number of the job's last event whose delivery was taken or given up, or
  // that was passed over, of a kind not sent, the deliveries still to send
  // being the job's events after it; how many tries of the next failed, and
  // when it may be tried again; when the last was given out, or, before the
  // first, when the webhook was kept, the lease it went under, until when,
  // and whether its try began under it; how many deliveries were given up,
  // and the event last given up since one was taken, until which each later
  // delivery gets fewer tries; and whether the webhook could not be read,
  // after which none is sent. A table of its own, so that a change of
  // its few numbers, which may alter the row's size, does not write the URL
  // again, as SQLite writes a row whole (step 11). Both rows of a Crawl go
  // as its job's removal begins. No delivery's body is kept: each is made
  // from its event as it is sent. No job before this step has a webhook, so
  // both tables start empty.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE crawl_webhooks (
      job_id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      events TEXT NOT NULL,
      secret TEXT NOT NULL
    ) STRICT`
    yield* sql`CREATE TABLE webhook_deliveries (
      job_id TEXT PRIMARY KEY,
      sent_through INTEGER NOT NULL DEFAULT 0 CHECK (sent_through >= 0),
      tries INTEGER NOT NULL DEFAULT 0 CHECK (tries >= 0),
      next_try_at INTEGER,
      given_out_at INTEGER,
      lease TEXT,
      lease_expires_at INTEGER,
      begun INTEGER NOT NULL DEFAULT 0 CHECK (begun IN (0, 1)),
      given_up INTEGER NOT NULL DEFAULT 0 CHECK (given_up >= 0),
      given_up_at INTEGER CHECK (given_up_at > 0),
      unreadable INTEGER NOT NULL DEFAULT 0 CHECK (unreadable IN (0, 1))
    ) STRICT`
  }),
  // 19. The release lists the state directory has verified (`VerifiedLists`), each as it was served: for each list, by
  // the target its request asks for, the greatest list each key verified, by the key's identifier; and, with `*` as its
  // key, an inbox, the list read last, whatever key verified it. Which list is greater is read from the signed lists
  // alone, never kept beside them. Each Engine checks those its release's keys verify again, and judges their downloads
  // by its own rules, so that Engines of releases that trust other keys, or judge a download otherwise, can share the
  // state directory. What steps 12 and 13 kept of a list, judged by the Engine that read it and signed by no key, is
  // dropped: no Engine that reads it opens the database at this version, and a row knows no list until its next read.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE release_lists (
      list TEXT NOT NULL,
      key TEXT NOT NULL,
      served TEXT NOT NULL,
      PRIMARY KEY (list, key)
    ) STRICT`
    yield* sql`ALTER TABLE release_checks DROP COLUMN security_versions`
    yield* sql`ALTER TABLE release_checks DROP COLUMN found_by_platform`
  }),
  // 20. How a Site's early reads held (`Playbook`): one row per page an early answer was scored for, numbered in the
  // order they were recorded, with its number among the pages the Engine has scored, which orders a Site's pages,
  // and how much of the browser's read of the page the early read held, or none when the Engine never had both. No
  // time of a page is kept. A Site from before this step has none, and is decided as one never scored.
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE playbook_early_reads (
      sequence INTEGER PRIMARY KEY,
      site TEXT NOT NULL,
      scored INTEGER NOT NULL,
      coverage REAL CHECK (coverage >= 0 AND coverage <= 1)
    ) STRICT`
    // A Site's rows in the order they were scored, for keeping its latest and forgetting it.
    yield* sql`CREATE INDEX playbook_early_reads_site ON playbook_early_reads (site, scored, sequence)`
  })
]

// SQLite keeps the schema's version in the database's header, where `migrate`
// sets it in the same transaction as the steps.
const UserVersion = Schema.Tuple([Schema.Struct({ user_version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) })])

/**
 * What went wrong with the database, in SQLite's words too: the client's
 * message is a summary, such as "Failed to configure database", and SQLite's
 * own, such as "file is not a database", is in its cause.
 */
export const reasonOf = (error: { readonly message: string }) => {
  const cause = error instanceof SqlError ? error.reason.cause : undefined
  return cause instanceof Error ? `${error.message}: ${cause.message}` : error.message
}

/**
 * SQLite's result code of a statement it refused, as Node's driver gives it,
 * or `SQLITE_BUSY`, which Storage gives a try past its `CurrentLockCutoff`:
 * an extended code, whose low byte is its primary code, such as 13,
 * `SQLITE_FULL`, for a full disk or database. Effect's client sorts most
 * refusals into one kind of error, a full disk and a failed write among
 * them, so only this number tells them apart.
 */
export const sqliteCodeOf = (error: SqlError): number | undefined => {
  const cause: unknown = error.reason.cause
  if (typeof cause !== "object" || cause === null || !("errcode" in cause)) return undefined
  return typeof cause.errcode === "number" && Number.isInteger(cause.errcode) ? cause.errcode : undefined
}

/**
 * How a module's transactions fail, in its own error: `statement` for the
 * SqlError a transaction fails with, a failed statement's or a refused
 * `COMMIT`'s once Effect's SQL client has rolled the transaction back; and
 * `end` for a SqlError the client gives as a defect, when the `ROLLBACK`
 * after either failed too, which may carry the statement's SqlError rather
 * than the `ROLLBACK`'s.
 */
export interface TransactionFailures<F> {
  readonly statement: (error: SqlError) => F
  readonly end: (error: SqlError) => F
}

/**
 * Runs an effect in one of `sql`'s transactions, every failure of the
 * database given as the module's own (`failures`), so that the modules that
 * call it, the job queue and the webhook outbox, map them the same way. A
 * SqlError the transaction fails with, as a failed statement's, or a
 * `COMMIT` that SQLite refused, such as on a full disk, once the
 * transaction is rolled back, goes to `statement`; a SqlError Effect's SQL
 * client gives as a defect, when that `ROLLBACK` fails too, goes to `end`.
 * Any other defect is a bug, and stays one.
 */
export const inTransaction =
  <F>(sql: Pick<SqlClient.SqlClient, "withTransaction">, failures: TransactionFailures<F>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, Exclude<E, SqlError> | F, R> =>
    sql.withTransaction(effect).pipe(
      Effect.catchIf(
        (error): error is SqlError => error instanceof SqlError,
        (error) => Effect.fail(failures.statement(error))
      ),
      Effect.catchDefect((defect) =>
        defect instanceof SqlError ? Effect.fail(failures.end(defect)) : Effect.die(defect)
      )
    )

const failed = (reason: string) => new MigrationFailed({ reason })

const newerReason = (found: number, known: number) =>
  `it is at version ${found}, from a newer Engine; this one knows ${known}`

/**
 * Brings the database to the version of the last of `steps` by running, in
 * order, each step after its version. All of them run in one transaction, so
 * if one fails, the database keeps the version it had. The transaction holds
 * the database's write lock from its start, before the version is read, so
 * two Engines opening the database at once never run a step twice. Gives the
 * number of steps it ran.
 */
export const migrate = Effect.fn("Storage.migrate")(function*(steps: ReadonlyArray<Migration>) {
  const sql = yield* SqlClient.SqlClient
  return yield* sql.withTransaction(Effect.gen(function*() {
    const [{ user_version: version }] = yield* sql`PRAGMA user_version`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(UserVersion)),
      Effect.mapError((error) => failed(`its version could not be read: ${reasonOf(error)}`))
    )
    // Running an older Engine on it must not undo or misread a newer one's work.
    if (version > steps.length) return yield* failed(newerReason(version, steps.length))
    for (const [index, step] of steps.entries()) {
      if (index < version) continue
      yield* step.pipe(Effect.mapError((error) => failed(`step ${index + 1} failed: ${reasonOf(error)}`)))
    }
    // A pragma takes no parameters; the version is an integer of ours.
    yield* sql.unsafe(`PRAGMA user_version = ${steps.length}`)
    return steps.length - version
  })).pipe(
    // Storage's own client refuses the transaction itself once it reads the
    // newer version (`NewerDatabase`), before the check above.
    Effect.catchTag("SqlError", (error) => {
      const newer = newerOf(error)
      return Effect.fail(failed(newer === undefined ? reasonOf(error) : newerReason(newer.found, newer.known)))
    })
  )
})

const unavailable = (path: string) => (error: { readonly message: string }) =>
  new StorageUnavailable({ path, reason: reasonOf(error) })

// How often the write-ahead log is checkpointed, from the database's
// opening: how long a removed row may stay readable in the log while the
// Engine runs, against a checkpoint's few milliseconds.
const checkpointEvery = Duration.minutes(1)

// What a checkpoint reports: whether another connection kept it from
// finishing, and how many pages the log holds: -1 for a database without
// one, or while another connection's checkpoint runs, which is emptying the
// log, so a passive checkpoint's own `busy` needs no warning.
const CheckpointRows = Schema.Tuple([Schema.Struct({ busy: Schema.Int, log: Schema.Int })])

// Whether another connection kept a checkpoint from finishing.
const checkpointBlocked = ([{ busy }]: typeof CheckpointRows.Type) => busy !== 0

/**
 * How long a statement goes on trying for a lock another connection holds,
 * as SQLite's own wait in Effect's client did: a write that meets another
 * Engine's transaction, or a truncating checkpoint that meets its reads.
 * Counted on the monotonic clock from the first try that met the lock, so
 * that a step of the system's clock neither cuts it short nor lengthens it.
 * It bounds when a statement may still try: no try starts once it has
 * passed, and the statement then fails with SQLite's `SQLITE_BUSY`. It is
 * not a bound on the moment that failure is returned. A try that waits for
 * this Engine's own connection when the wait ends fails once it gets the
 * connection, as late as the Engine's own statement ahead of it holds it:
 * about 20 ms for the job queue's removals, up to about a second for the
 * largest outcome of a Batch's page. And a transaction's `BEGIN IMMEDIATE`
 * whose try started within the wait can reach SQLite a few milliseconds
 * after it, across a pause of the scheduler, and then has the lock. While a
 * write waits, a later write of this Engine's can land before it
 * (`lockWaitsOffTheThread`).
 */
export const lockWait = Duration.seconds(5)

/**
 * A moment on the monotonic clock after which an effect's statements on
 * their own, and its transactions' starts, run no more. A try, first or
 * not, that gets this Engine's connection only after it fails with
 * `SQLITE_BUSY`. One that met a lock tries no more once it, or the end of
 * `lockWait`, has come, whichever is first. For a write that must give up
 * by a moment of its own, as a Fetch's Playbook recording does by its
 * page's deadline (`Fetcher.recordWithin`). A statement inside a
 * transaction under way, and its `COMMIT`, are not held to it. None unless
 * given.
 */
export const CurrentLockCutoff = Context.Reference<Monotonic.Moment | undefined>(
  "xrio/engine/Storage/CurrentLockCutoff",
  { defaultValue: () => undefined }
)

/**
 * The longest sleep a statement that met a lock asks for between its tries:
 * it asks for 1 ms first, doubling to this, so that one that meets a short
 * transaction goes on soon after it ends, and one that waits long costs a
 * try about this often. A sleep lasts as long as the system's timers make
 * it, at least their tick where they are not that fine: a sleep of 1 ms took
 * about 16 ms on a hosted Windows runner, so there the first tries come that
 * much later.
 */
export const longestLockRetrySleep = Duration.millis(25)

const firstLockRetrySleep = Duration.millis(1)

// SQLite's primary result code for a lock another connection holds.
const sqliteBusy = 5

/**
 * Whether `error`'s statement gave up for a lock: SQLite refused it for one
 * another connection holds, or Storage refused it with the same code at its
 * cutoff (`CurrentLockCutoff`).
 */
export const isLocked = (error: SqlError) => ((sqliteCodeOf(error) ?? 0) & 0xff) === sqliteBusy

/** Whether `exit` failed because another connection held the lock, as `isLocked` reads its error. */
export const failedLocked = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) &&
  Option.exists(Cause.findErrorOption(exit.cause), (error) => error instanceof SqlError && isLocked(error))

/**
 * One try of what may meet a lock. `inTime` fails with the last try's
 * failure once the wait for the lock is over, and, for a first try, with
 * `beforeCutoff`'s once a `CurrentLockCutoff` has passed: a statement on its
 * own and a transaction's start, which first wait for this Engine's
 * connection, ask it once they hold the connection, so that one that got it
 * only after the wait ended runs nothing. The wait runs from the first try
 * that met the lock, so a later try's wait for this Engine's connection,
 * behind the Engine's own statements, counts against it; the first try's
 * does not, as no statement's did when SQLite waited.
 */
export type Try<A, E, R> = (inTime: Effect.Effect<void, E>) => Effect.Effect<A, E, R>

/**
 * What lets a sleep between tries be interrupted where the tries run under
 * a mask, as a transaction's start and the release check's claim do: the
 * mask's `restore`.
 */
export type Interruptible = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

const asItIs: Interruptible = (effect) => effect

// Tries `attempt` again after `first`, its try that met a lock, as
// `retryingOnLock` says.
const waitForUnlock = Effect.fn("Storage.waitForUnlock")(function*<A, E, R>(
  attempt: Try<A, E, R>,
  locked: (exit: Exit.Exit<A, E>) => boolean,
  first: Exit.Exit<A, E>,
  interruptible: Interruptible
) {
  const cutoff = yield* CurrentLockCutoff
  const waited = Monotonic.after(yield* Monotonic.now, Duration.toMillis(lockWait))
  const deadline = cutoff === undefined || waited < cutoff ? waited : cutoff
  let last = first
  const inTime = Effect.flatMap(Monotonic.now, (now) => now < deadline ? Effect.void : Effect.asVoid(last))
  let sleep = Duration.toMillis(firstLockRetrySleep)
  while (true) {
    const left = deadline - (yield* Monotonic.now)
    if (left <= 0) return yield* last
    yield* interruptible(Effect.sleep(Duration.millis(Math.min(sleep, left))))
    if ((yield* Monotonic.now) >= deadline) return yield* last
    last = yield* Effect.exit(attempt(inTime))
    if (!locked(last)) return yield* last
    sleep = Math.min(2 * sleep, Duration.toMillis(longestLockRetrySleep))
  }
})

/**
 * Runs `attempt`, and, for as long as `locked` says another connection kept
 * it from its work, again after a sleep of 1 ms doubling up to
 * `longestLockRetrySleep`, until `lockWait` has passed on the monotonic
 * clock since its first try, or `CurrentLockCutoff` has come, whichever is
 * first; gives its last outcome. No try starts after that, and a try that
 * asks `inTime` runs nothing once it is past (`Try`); one that does not, as
 * the log's checkpoint, may run once after it. `firstInTime` is the first
 * try's `inTime`: for a statement on its own and a transaction's start,
 * `beforeCutoff`, which reads the clock only under a `CurrentLockCutoff`.
 * Only the sleeps are made `interruptible`. Otherwise an attempt that meets
 * no lock, as most do, runs as it would without this: the clock is read
 * only once one has. Exported for a write that holds a connection of its own
 * reserving, as the release check's claim does, so that it waits for a lock
 * as Storage's statements do.
 */
export const retryingOnLock = <A, E, R>(
  attempt: Try<A, E, R>,
  locked: (exit: Exit.Exit<A, E>) => boolean,
  interruptible: Interruptible = asItIs,
  firstInTime: Effect.Effect<void, E> = Effect.void
) =>
  Effect.flatMap(
    Effect.exit(attempt(firstInTime)),
    (first) => locked(first) ? waitForUnlock(attempt, locked, first, interruptible) : first
  )

/**
 * What a first try that holds the connection asks before its statement when
 * the effect has a `CurrentLockCutoff`: it fails, as a statement that met a
 * lock to the end of its wait does, with SQLite's `SQLITE_BUSY`, once the
 * cutoff has passed, so that a write held to a moment of its own starts
 * nothing after it, even one that waited for this Engine's connection.
 */
const beforeCutoff = Effect.flatMap(CurrentLockCutoff, (cutoff) =>
  cutoff === undefined
    ? Effect.void
    : Effect.flatMap(Monotonic.now, (now) =>
      now <= cutoff
        ? Effect.void
        : Effect.fail(
          new SqlError({
            reason: new LockTimeoutError({
              message: "The statement's cutoff had passed when it got this Engine's connection",
              operation: "execute",
              cause: Object.assign(new Error("SQLITE_BUSY"), { errcode: sqliteBusy })
            })
          })
        )))

/**
 * `effect` in a scope of its own, within the current one, which closes as
 * soon as `effect` fails, so that a failed try leaves nothing it opened
 * open: a connection, or this Engine's lease of one.
 */
const inScopeOfItsOwn = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.scope, (outer) =>
    Effect.flatMap(Scope.fork(outer), (own) =>
      effect.pipe(
        Scope.provide(own),
        Effect.onError((cause) => Scope.close(own, Exit.failCause(cause)))
      )))

// Whether the SQLite client's connection is in a transaction, as SQLite
// reports it: Effect's client keeps it on the connection it lends, for its
// own acquirers, which Storage's client takes the place of.
const transactionOpen = (connection: Connection.Connection): (() => boolean) | undefined => {
  const isTransaction: unknown = Reflect.get(connection, "isTransaction")
  return typeof isTransaction === "function"
    ? () => Reflect.apply(isTransaction, connection, []) === true
    : undefined
}

/**
 * Effect's SQLite client on `filename`, opened with no wait for a lock on
 * the thread (`busy_timeout` 0): the opening's switch to the write-ahead log
 * gives up at once when another connection, such as another Engine creating
 * the database, holds a lock, and the opening is tried again as a statement
 * is (`retryingOnLock`), each try in a scope of its own.
 */
const open = (make: typeof SqliteClient.make, filename: string) =>
  retryingOnLock(() => inScopeOfItsOwn(make({ filename, busyTimeout: Duration.zero })), failedLocked)

// Runs a statement of transaction control on `connection`, unprepared, as
// Effect's client runs its own.
const unprepared = (connection: Connection.Connection, statement: string) =>
  Effect.asVoid(connection.executeUnprepared(statement, [], undefined))

/**
 * The database is at a version of its schema this Engine does not know: an
 * Engine of a newer release, sharing the state directory, migrated it after
 * this one opened it. This Engine then reads and writes nothing more there,
 * so that none of the newer one's rows is written over or misread. Found as
 * the database opens, it is `migrate`'s to report, as `MigrationFailed`.
 */
export class NewerDatabase extends Schema.TaggedError<NewerDatabase>()("NewerDatabase", {
  /** The version the database is at. */
  found: Schema.Int,
  /** The newest version this Engine knows: the number of its schema's steps. */
  known: Schema.Int
}) {
  override get message() {
    return `The database is at version ${this.found} of its schema, from a newer release of xrio, and this ` +
      `Engine knows ${this.known}, so it reads and writes nothing more there: stop this older xrio, or start it ` +
      "again on the newer release"
  }
}

/** The `NewerDatabase` that Storage refused `error`'s statement for, if it did. */
export const newerOf = (error: SqlError): NewerDatabase | undefined => {
  const cause: unknown = error.reason.cause
  return cause instanceof NewerDatabase ? cause : undefined
}

/**
 * How Storage checks the database's version before each statement it runs
 * for the Engine (`check`): it reads `PRAGMA user_version`, which SQLite
 * keeps in the database's header, on `connection`, and refuses the
 * statement, as a `SqlError` whose cause is a `NewerDatabase`, when the
 * version has passed `known`. The first refusal once the database is open
 * (`opened`) is logged as an error, so that the Engine says why it stopped,
 * and given to `newer`, which the Engine's stop waits on; one as it opens is
 * `migrate`'s to report. A log line that fails is dropped.
 */
const versionCheck = Effect.fnUntraced(function*(known: number) {
  const state = yield* Ref.make<"opening" | "open" | "told">("opening")
  const first = yield* Deferred.make<NewerDatabase>()
  // The finding is marked, given to `newer` and logged in one step that no
  // interruption cuts, as of a caller gone away: marked and not given, it
  // would never be given, and the Engine would go on answering.
  const refuse = (newer: NewerDatabase) =>
    Ref.modify(state, (was) => [was === "open", was === "open" ? "told" : was] as const).pipe(
      Effect.flatMap((tell) =>
        tell
          ? Deferred.succeed(first, newer).pipe(
            Effect.andThen(Effect.logError(newer.message)),
            Effect.annotateLogs({ found: newer.found, known: newer.known }),
            Effect.ignoreCause
          )
          : Effect.void
      ),
      Effect.uninterruptible,
      Effect.andThen(Effect.fail(
        new SqlError({
          reason: new UnknownError({ message: "Storage refused the statement", cause: newer, operation: "execute" })
        })
      ))
    )
  const check = (connection: Connection.Connection): Effect.Effect<void, SqlError> =>
    connection.execute("PRAGMA user_version", [], undefined).pipe(
      Effect.flatMap((rows) =>
        Schema.decodeUnknownEffect(UserVersion)(rows).pipe(
          Effect.mapError((cause) =>
            new SqlError({
              reason: new UnknownError({
                message: "The database's version could not be read",
                cause,
                operation: "execute"
              })
            })
          )
        )
      ),
      Effect.flatMap(([{ user_version: found }]) =>
        found <= known ? Effect.void : refuse(new NewerDatabase({ found, known }))
      )
    )
  const newer: Newer = {
    found: Deferred.await(first),
    foundNow: Effect.flatMap(
      Deferred.isDone(first),
      (done) => done ? Effect.asSome(Deferred.await(first)) : Effect.succeedNone
    )
  }
  return { check, opened: Ref.set(state, "open"), newer }
})

// What `checkedConnection` runs as it is: a checkpoint of the log, and a
// statement that begins or ends a transaction or a savepoint.
const runsAsItIs = /^\s*(?:PRAGMA\s+wal_checkpoint\b|BEGIN\b|COMMIT\b|END\b|ROLLBACK\b|SAVEPOINT\b|RELEASE\b)/i

/**
 * `connection` with each statement run after `check` of the database's
 * version (`versionCheck`), in one transaction with it: the one open, if
 * any; otherwise a deferred one of its own, begun before the check and
 * committed after the statement, whose snapshot the check's read fixes. A
 * statement that writes after another Engine committed since that read,
 * such as a step of its schema, is refused by SQLite with
 * `SQLITE_BUSY_SNAPSHOT`, which Storage tries again as a lock (`isLocked`),
 * and the next try's check reads the version that Engine left. So no
 * statement runs once the version has passed this Engine's own. A stream is
 * read whole within its transaction: none of the Engine's modules streams.
 *
 * In a transaction Storage began, whose `BEGIN` read the version already
 * (`leaseAndBegin`), `inOwnTransaction` is `trust`, and a statement runs as
 * it is while that transaction is open. Once SQLite has ended it, as it
 * does by itself on some failures, such as a full disk, a statement the
 * transaction's effect still runs is checked as one outside a transaction
 * is, in a transaction of its own that commits it, rather than written
 * unchecked; and a nested transaction's `SAVEPOINT`, which begins a
 * transaction of its own then, is followed by the check, as any statement
 * that begins one is.
 *
 * Two kinds of statement run as they are (`runsAsItIs`). A checkpoint of
 * the write-ahead log (`PRAGMA wal_checkpoint`), unchecked: SQLite cannot
 * run one in a transaction, and it writes no row, only copies into the
 * database pages another connection committed. And a statement that begins
 * or ends a transaction or a savepoint, which cannot run inside another
 * transaction: one that began a transaction, as a `BEGIN`, or a `SAVEPOINT`
 * with no transaction open, is followed by the check, in that transaction,
 * which is rolled back when the check refuses it; a later statement in it
 * reads the version first too, as in any open transaction, but in one of
 * Storage's own (`inOwnTransaction`).
 */
const checkedConnection = (
  connection: Connection.Connection,
  isTransaction: () => boolean,
  check: (connection: Connection.Connection) => Effect.Effect<void, SqlError>,
  inOwnTransaction: "check" | "trust"
): Connection.Connection => {
  const end = <A>(exit: Exit.Exit<A, SqlError>) =>
    !isTransaction()
      ? Effect.void
      : Exit.isFailure(exit)
      ? unprepared(connection, "ROLLBACK")
      : unprepared(connection, "COMMIT").pipe(
        Effect.tapError(() => isTransaction() ? unprepared(connection, "ROLLBACK") : Effect.void)
      )
  // A statement that began a transaction, as a `BEGIN`, or a `SAVEPOINT`
  // with none open, is followed by the check, in the transaction it began,
  // which is rolled back when the check refuses it.
  const checkWhatItBegan = <A>(statement: Effect.Effect<A, SqlError>) =>
    isTransaction() ? statement : Effect.tap(
      statement,
      () =>
        isTransaction()
          ? check(connection).pipe(
            Effect.tapError(() => isTransaction() ? unprepared(connection, "ROLLBACK") : Effect.void)
          )
          : Effect.void
    )
  const run = <A>(sql: string, statement: Effect.Effect<A, SqlError>): Effect.Effect<A, SqlError> =>
    runsAsItIs.test(sql)
      ? checkWhatItBegan(statement)
      : isTransaction()
      ? inOwnTransaction === "trust" ? statement : Effect.andThen(check(connection), statement)
      : Effect.uninterruptibleMask((restore) =>
        unprepared(connection, "BEGIN").pipe(
          Effect.andThen(Effect.exit(restore(Effect.andThen(check(connection), statement)))),
          Effect.flatMap((exit) => Effect.andThen(end(exit), exit))
        )
      )
  return {
    execute: (sql, params, transformRows) => run(sql, connection.execute(sql, params, transformRows)),
    executeRaw: (sql, params) => run(sql, connection.executeRaw(sql, params)),
    executeStream: (sql, params, transformRows) =>
      Stream.unwrap(Effect.map(run(sql, connection.execute(sql, params, transformRows)), Stream.fromIterable)),
    executeValues: (sql, params) => run(sql, connection.executeValues(sql, params)),
    executeValuesUnprepared: (sql, params) => run(sql, connection.executeValuesUnprepared(sql, params)),
    executeUnprepared: (sql, params, transformRows) =>
      run(sql, connection.executeUnprepared(sql, params, transformRows))
  }
}

// What every span of Storage's statements carries, as Effect's SQLite client sets it.
const spanAttributes: ReadonlyArray<readonly [string, unknown]> = [["db.system.name", "sqlite"]]

// How Storage begins a transaction, unless the effect is given another
// statement: with the write lock from its start, as Effect's SQLite client
// does, so that no statement inside it meets another writer.
const beginImmediate = "BEGIN IMMEDIATE"

/**
 * The SQL client on `client`'s connection, whose statements never wait for a
 * lock on the Engine's thread, nor keep the connection from the Engine's
 * other work while they wait. `node:sqlite` runs each statement on the
 * process's one thread, and SQLite waits for another connection's lock
 * there without yielding, which holds every fiber of the Engine for as long
 * as the other's transaction, and, when that other connection is another
 * Engine in the same process, keeps its transaction from going on at all
 * until the wait gives up. So the connection waits for none (`open`), and
 * what meets a lock tries again after a sleep, which yields the thread
 * (`retryingOnLock`): a statement outside a transaction, and a
 * transaction's `BEGIN IMMEDIATE`, each of which holds the connection only
 * for its try, so that the Engine's reads, which the write-ahead log lets
 * run beside another connection's write, go on between them. A statement
 * inside a transaction, which already holds the write lock, is not tried
 * again: SQLite asks that its transaction be rolled back instead, as a
 * failure does; nor is its `COMMIT`, which, holding that lock, meets none.
 * Past `lockWait`, what met the lock fails with SQLite's `SQLITE_BUSY`, as
 * it did when SQLite waited.
 *
 * So a write of this Engine's that waits for another Engine's lock can land
 * after a later write of this Engine's, which may meet no lock at all, as
 * one does that starts, once the lock is let go, while the first sleeps
 * between its tries: each tries on its own, and lets the connection go
 * between its tries, where SQLite's wait held the thread and so kept this
 * Engine's writes in the order they began. For the Site Playbooks, a
 * recording of an attempt can land after a reset of its Site has returned,
 * so that an attempt made before the reset is in its Playbook after it, or
 * after a later recording of its Site in the same Mode, so that the Playbook
 * keeps it among that Mode's latest attempts in place of a newer one. What
 * bounds either is when the waiting recording may still begin a try, not
 * when it lands: until its page's cut, or `Fetcher.lateRecordingMs` from its
 * coming for one that came after the cut (`Fetcher.recordWithin`), and one
 * whose transaction began by then can still commit after it.
 */
const lockWaitsOffTheThread = Effect.fnUntraced(function*(
  filename: string,
  client: SqlClient.SqlClient,
  known: number,
  // Run on the connection before a statement outside a transaction, or a
  // transaction of Storage's own, begins: so that a log a write before took
  // past its size is checkpointed before the next write adds to it.
  beforeWrite: (connection: Connection.Connection) => Effect.Effect<void>
) {
  // A database in memory is this connection's alone: no other Engine can
  // move its version, so it is not checked.
  const checking = filename !== ":memory:"
  const connection = yield* client.reserve.pipe(Effect.mapError(unavailable(filename)))
  const isTransaction = transactionOpen(connection)
  if (isTransaction === undefined) {
    return yield* new StorageUnavailable({
      path: filename,
      reason: "its SQLite client does not say whether a transaction is open"
    })
  }
  const acquirers = SqlClient.makeSqliteAcquirers({
    connection: Effect.succeed(connection),
    semaphore: yield* Semaphore.make(1),
    isTransaction
  })
  const version = yield* versionCheck(known)
  const check = checking ? version.check : () => Effect.void
  const checked = checking ? checkedConnection(connection, isTransaction, check, "check") : connection
  // The connection a transaction of Storage's own lends its statements.
  const ownTransactions = checking ? checkedConnection(connection, isTransaction, check, "trust") : connection
  // A statement outside a transaction borrows the connection for each try,
  // and runs as its version check says (`checkedConnection`); one inside a
  // transaction runs on the transaction's connection, which the client
  // lends it without the borrower, after its `BEGIN` checked the version.
  const borrower: Connection.Borrower = <A, E, R>(run: (connection: Connection.Connection) => Effect.Effect<A, E, R>) =>
    retryingOnLock<A, E | SqlError, R>(
      (inTime) =>
        acquirers.borrower(() =>
          Effect.andThen(
            // Not within a transaction a statement opened, which SQLite
            // cannot checkpoint in: the statement after its commit does.
            Effect.suspend(() => isTransaction() ? Effect.void : beforeWrite(connection)),
            Effect.andThen(inTime, run(checked))
          )
        ),
      failedLocked,
      asItIs,
      beforeCutoff
    )
  const sql = yield* SqlClient.make({
    driver: client.driver,
    // A connection leased rather than borrowed is checked as a borrowed one
    // is: the client reserves one, as the release check's claim takes it,
    // with `transactionAcquirer`, whose transactions `withTransaction` below
    // replaces.
    acquirer: Effect.as(acquirers.acquirer, checked),
    borrower,
    // A connection reserved, as the release check's claim takes one, which
    // the client leases with this, checkpoints a log past its size as it is
    // reserved, before the claim's own cutoff and cancellation are read.
    transactionAcquirer: Effect.as(Effect.tap(acquirers.transactionAcquirer, () => beforeWrite(connection)), checked),
    compiler: Statement.makeCompilerSqlite(),
    spanAttributes
  })
  // A statement that ends a transaction or a savepoint, run only while
  // SQLite still has the transaction open, as Effect's client runs its own:
  // a failure such as a full disk may have rolled it back already.
  const ifTransactionOpen = (leased: Connection.Connection, statement: string) =>
    isTransaction() ? unprepared(leased, statement) : Effect.void
  // A transaction leases the connection and begins in one try, which lets
  // the connection go when its `BEGIN` meets a lock, so that the Engine's
  // other statements run while it sleeps; then it holds the lease until it
  // ends, as the client's own transactions do. Only the wait for the lease
  // and the sleeps can be interrupted: a `BEGIN` that SQLite took always
  // reaches the transaction, whose end rolls it back. The version is read
  // once it has begun: a `BEGIN IMMEDIATE` holds the write lock, so no other
  // Engine can move it before the `COMMIT`; under a deferred `BEGIN`, a
  // write after another Engine's commit is refused by SQLite
  // (`SQLITE_BUSY_SNAPSHOT`, as `checkedConnection` says).
  const leaseAndBegin = (restore: Interruptible) => (inTime: Effect.Effect<void, SqlError>) =>
    inScopeOfItsOwn(Effect.gen(function*() {
      const statement = (yield* SqlClient.BeginTransaction) ?? beginImmediate
      const leased = yield* restore(acquirers.transactionAcquirer)
      // The checkpoint first, then the cutoff: a checkpoint that took the
      // write past its cutoff leaves it refused, not begun late.
      yield* beforeWrite(leased)
      yield* inTime
      yield* unprepared(leased, statement)
      yield* check(leased).pipe(Effect.tapError(() => ifTransactionOpen(leased, "ROLLBACK")))
      // The client's one connection, as each statement of the transaction
      // gets it (`checkedConnection`).
      return ownTransactions
    }))
  // In place of the client's own transactions, which would wait for the
  // lock holding the lease. They run these statements as Effect's client
  // runs its own, on this client's connection and transaction service.
  const withTransaction = SqlClient.makeWithTransaction({
    transactionService: sql.transactionService,
    spanAttributes,
    acquireConnection: (restore) => retryingOnLock(leaseAndBegin(restore), failedLocked, restore, beforeCutoff),
    // Begun as its connection was leased.
    begin: () => Effect.void,
    savepoint: (leased, id) => unprepared(leased, `SAVEPOINT effect_sql_${id}`),
    releaseSavepoint: (leased, id) => ifTransactionOpen(leased, `RELEASE SAVEPOINT effect_sql_${id}`),
    commit: (leased) => unprepared(leased, "COMMIT"),
    onCommitFailure: acquirers.onCommitFailure,
    rollback: (leased) => ifTransactionOpen(leased, "ROLLBACK"),
    rollbackSavepoint: (leased, id) => ifTransactionOpen(leased, `ROLLBACK TO SAVEPOINT effect_sql_${id}`)
  })
  // What only Storage itself runs, unchecked, on the connection as a
  // statement outside a transaction borrows it: its settings, set as the
  // database opens, before `migrate` reports a newer version as its own;
  // and its minute's checkpoint, for as long as the Engine runs, which needs
  // no check of the version and runs as it is written.
  const unchecked = <A, E, R>(run: (connection: Connection.Connection) => Effect.Effect<A, E, R>) =>
    retryingOnLock<A, E | SqlError, R>(
      (inTime) => acquirers.borrower((borrowed) => Effect.andThen(inTime, run(borrowed))),
      failedLocked
    )
  return {
    sql: Object.assign(sql, { withTransaction }),
    unchecked,
    opened: version.opened,
    newer: checking ? version.newer : neverNewer
  }
})

/**
 * Opens the SQLite database at `filename`, or a new one in memory for
 * `:memory:`, and migrates it with `steps`. Closing the scope closes it. A
 * file is expected to have been made private first (`prepare`).
 *
 * The state holds what the user fetched, so a row removed from it, such as
 * a Site the Playbooks forgot or a job past its time, must not stay readable
 * in the files. SQLite leaves a removed row's bytes in place until it reuses
 * them, so `secure_delete` has it overwrite them with zeros as it removes
 * the row. The write-ahead log still holds the pages as they were before,
 * until a checkpoint copies it into the database and empties it, so a log
 * that holds pages is checkpointed once a minute, from the opening, and once
 * it passes `checkpointAtBytes`, and emptied unless another connection keeps
 * it; and SQLite empties it as the last connection to the database closes. Overwriting
 * happens in the files; what the file system or the disk keeps of earlier
 * copies of them, such as snapshots or a solid-state disk's old blocks, is
 * beyond it.
 */
const connect = Effect.fn("Storage.connect")(function*(filename: string, steps: ReadonlyArray<Migration>) {
  // Loaded only here, so that a Node built without SQLite fails as
  // `StorageUnavailable`, with its reason, rather than as the Engine loads.
  const { make } = yield* Effect.tryPromise({
    try: () => import("@effect/sql-sqlite-node/SqliteClient"),
    // Such as a Node built without SQLite.
    catch: (cause) => new StorageUnavailable({ path: filename, reason: `SQLite cannot be loaded: ${String(cause)}` })
  })
  // The log's size, as its file holds it; a database in memory has none.
  const logFile = filename === ":memory:" ? undefined : `${filename}-wal`
  const logBytes = () => {
    if (logFile === undefined) return 0
    try {
      return statSync(logFile, { throwIfNoEntry: false })?.size ?? 0
    } catch {
      return 0
    }
  }
  // The size past which the log is checkpointed: after each checkpoint, a
  // log another connection kept from being emptied is checkpointed again
  // only once it has grown by `checkpointAtBytes` again, not before each
  // statement.
  let checkpointAt = checkpointAtBytes
  // The log's salts, which SQLite writes anew in its header each time the log
  // starts again, by any connection: so a log another Engine emptied and
  // filled again since this one's checkpoint was kept from it is told apart
  // from the log it was kept from, whatever their sizes.
  const logSalts = () => {
    if (logFile === undefined) return undefined
    let file: number | undefined
    try {
      file = openSync(logFile, "r")
      const salts = Buffer.alloc(8)
      return readSync(file, salts, 0, 8, 16) === 8 ? salts.toString("hex") : undefined
    } catch {
      return undefined
    } finally {
      if (file !== undefined) closeSync(file)
    }
  }
  // The salts of the log a checkpoint was kept from emptying, while the
  // size is raised past it.
  let keptSalts: string | undefined
  // After a checkpoint that began on the log of `saltsBefore`
  // (`checkpointAfter`).
  const rearm = (saltsBefore: string | undefined) =>
    Effect.sync(() => {
      const saltsAfter = logSalts()
      checkpointAt = checkpointAfter(logBytes(), saltsBefore, saltsAfter)
      keptSalts = saltsAfter
    })
  // The checkpoint of a log past `checkpointAt`, on `connection`, outside any
  // transaction: copied into the database and emptied, so that the log holds
  // at most the size and the one write that took it past, and one more of
  // each other Engine writing on the database at that moment, which checks
  // the size before it takes SQLite's write lock; unless another connection
  // keeps it from being emptied, which it does not wait for
  // (`busy_timeout` 0); the log is then checkpointed again once it has grown
  // by the size again, or by the minute's checkpoint. `node:sqlite` runs it
  // on the Engine's thread, so the Engine's timers and requests wait for it
  // as its statements do.
  const checkpointPastSize = Effect.fn("Storage.checkpointPastSize")(function*(connection: Connection.Connection) {
    const saltsBefore = logSalts()
    yield* unprepared(connection, "PRAGMA wal_checkpoint(TRUNCATE)").pipe(
      Effect.catch((error) => Effect.logWarning("Storage could not checkpoint its write-ahead log", error))
    )
    yield* rearm(saltsBefore)
  })
  // Before a statement outside a transaction, or a transaction, begins on
  // `connection`: the commit that passed the size does not wait for its
  // checkpoint, the statement after it does. A log another connection has
  // emptied since a checkpoint here was kept from it, seen by its size or by
  // its salts, is held to the size again.
  const beforeWrite = (connection: Connection.Connection) =>
    Effect.suspend(() => {
      const size = logBytes()
      if (size <= checkpointAtBytes || (checkpointAt > checkpointAtBytes && logSalts() !== keptSalts)) {
        checkpointAt = checkpointAtBytes
      }
      return size <= checkpointAt ? Effect.void : checkpointPastSize(connection)
    })
  const { sql, unchecked, opened, newer } = yield* open(make, filename).pipe(
    Effect.mapError(unavailable(filename)),
    Effect.flatMap((client) => lockWaitsOffTheThread(filename, client, steps.length, beforeWrite)),
    Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)
  )
  // SQLite's own checkpoint, a passive one, once the log passes 1,000 pages,
  // would copy it into the database before the commit that passed them
  // returns: 1 to 3 seconds a time on Windows, measured on a hosted runner.
  // Storage checkpoints it itself instead: once a minute, and once it passes
  // `checkpointAtBytes`.
  yield* unchecked((connection) =>
    Effect.andThen(
      unprepared(connection, "PRAGMA secure_delete = ON"),
      unprepared(connection, "PRAGMA wal_autocheckpoint = 0")
    )
  ).pipe(Effect.mapError(unavailable(filename)))
  yield* migrate(steps).pipe(Effect.provideService(SqlClient.SqlClient, sql))
  yield* opened
  // A passive checkpoint never waits for another connection, and says how
  // many pages the log holds. Only a log that holds some is truncated: a
  // truncating checkpoint needs other connections to be done with the log,
  // and even of an empty log it changes the data version every other Engine
  // on the database reads as a commit of another's. One another connection
  // keeps from finishing tries again as a statement that meets a lock does,
  // and past `lockWait` the next minute's tries again.
  // On the connection as it is, not through the statements' check of the
  // log's size, so that the minute's checkpoint runs as it is written,
  // passive first, and leaves that check to every other statement.
  const checkpoint = Effect.fn("Storage.checkpoint")(function*(mode: "PASSIVE" | "TRUNCATE") {
    yield* Effect.annotateCurrentSpan({ mode })
    return yield* unchecked((connection) =>
      connection.executeUnprepared(`PRAGMA wal_checkpoint(${mode})`, [], undefined)
    ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(CheckpointRows)))
  })
  const truncate = retryingOnLock(
    () => checkpoint("TRUNCATE"),
    (exit) => Exit.isSuccess(exit) && checkpointBlocked(exit.value)
  ).pipe(
    Effect.flatMap((rows) =>
      checkpointBlocked(rows)
        ? Effect.logWarning("Storage could not checkpoint its write-ahead log while another connection used it")
        : Effect.void
    )
  )
  const checkpointWriteAheadLog = Effect.fn("Storage.checkpointWriteAheadLog")(function*() {
    const saltsBefore = logSalts()
    yield* checkpoint("PASSIVE").pipe(
      Effect.flatMap(([{ log }]) => log > 0 ? truncate : Effect.void),
      Effect.catch((error) => Effect.logWarning("Storage could not checkpoint its write-ahead log", error))
    )
    yield* rearm(saltsBefore)
  })
  yield* Effect.forkScoped(
    Effect.suspend(checkpointWriteAheadLog).pipe(Effect.andThen(Effect.sleep(checkpointEvery)), Effect.forever)
  )
  return Storage.of({ sql, newer })
})

/**
 * The room left for the Engine's state: what the state directory's file
 * system has free for this user, and what the database's free pages hold,
 * which a removed job leaves and later writes to the database reuse, though
 * the file never shrinks, in bytes; how many job items run, in any Engine on
 * the database, each of which may still write its outcome; the size of the
 * file system's blocks, in which a file outside the database takes its room,
 * 4 KiB if not given; and the write-ahead log's size, the most of what was
 * written that a checkpoint may still have to copy into the database's
 * pages, as a reader can keep it from, 0 if not given.
 */
export interface Room {
  readonly fileSystem: number
  readonly database: number
  readonly running: number
  readonly blockBytes?: number
  readonly checkpointBytes?: number
}

/**
 * What a check of the room asks besides the floor and a write: `kept`, the
 * part of the floor the file system keeps alone; `outside`, a file written
 * beside the database, and the Engine's other files being written; and
 * `margin` and `fileSystemMargin`, what one that waits asks before it goes
 * on, of the room above the floor and of the file system's free space.
 */
export interface RoomCheck {
  readonly kept: number
  readonly outside?: number
  readonly margin?: number
  readonly fileSystemMargin?: number
}

/**
 * Which part of `room` would fall short, if any, once `writtenBytes` have
 * been written to the database and a file of `outside` bytes beside it, as
 * a cache's is: `fileSystem` if its free space cannot hold them and `kept`,
 * the part of the floor it keeps alone (`keptOnFileSystem`), or `floor` if
 * the room left would be under `floorBytes`; with `fileSystemMargin` bytes
 * more of the first and `margin` more of the second, as one that waits asks
 * before it goes on (`neededOf`). What is written to the database goes to
 * its write-ahead log first, outside its pages, and then to its pages, its
 * free ones first, so it takes as much of the file system again; the log's
 * own room is counted though it is reused once a checkpoint has copied it.
 * What the log holds already (`checkpointBytes`) may still have to be
 * copied into the pages too.
 */
export const shortOf = (
  room: Room,
  floorBytes: number,
  writtenBytes: number,
  options: RoomCheck
): "fileSystem" | "floor" | undefined => {
  const needed = neededOf(room, floorBytes, writtenBytes, options)
  if (room.fileSystem - (options.outside ?? 0) < needed.fileSystem) return "fileSystem"
  if (room.fileSystem - (options.outside ?? 0) + room.database < needed.room) return "floor"
  return undefined
}

/**
 * What `shortOf` asks of `room`: of the file system's free space, beside a
 * file of `outside` bytes, and of the room in all, the database's free
 * pages with it.
 */
export const neededOf = (
  room: Room,
  floorBytes: number,
  writtenBytes: number,
  options: RoomCheck
): { readonly fileSystem: number; readonly room: number } => {
  const { kept, margin = 0, fileSystemMargin = 0 } = options
  // What the database's pages must still take: this write, and what the
  // log holds that a checkpoint may not have copied yet.
  const pages = writtenBytes + (room.checkpointBytes ?? 0)
  return {
    fileSystem: writtenBytes + Math.max(0, pages - room.database) + kept + fileSystemMargin,
    room: floorBytes + writtenBytes + pages + margin
  }
}

/**
 * 64 MiB: the part of a floor the file system's free space keeps alone
 * beside one transaction of a removal (`keptOnFileSystem`). The floor
 * leaves room for the Engine's own writes, a claim, a cancel, a submit or
 * its start, and each passes through the write-ahead log, a file the
 * database's free pages cannot hold, which a reader that pins the log keeps
 * from being folded back. 64 MiB is about thirteen times the largest such write measured, 4.9
 * MB of the log for the cancel of a job of 10,000 items.
 */
export const fileSystemFloorBytes = 64 * 2 ** 20

/**
 * 16 MiB: the size of the write-ahead log past which Storage checkpoints it,
 * before the next statement or transaction begins, outside any transaction,
 * beside its checkpoint once a minute. A quarter of `fileSystemFloorBytes`,
 * which keeps the room for the log beside a removal's transaction
 * (`keptOnFileSystem`), so that the log holds at most this and the one write
 * that took it past, and one more of each other Engine writing on the
 * database at that moment, unless another connection keeps it from being
 * emptied.
 * SQLite's own checkpoint, which copied the log back within the commit that
 * passed 1,000 pages, about 4 MiB, is off: on a hosted Windows runner most
 * took 1 to 3 seconds. Storage's took 2.3 seconds on average there, the
 * longest seen 7.3 seconds, about a quarter as often, between transactions
 * rather than within one; the statement that runs one waits for it, and,
 * since `node:sqlite` runs it on the Engine's thread, so does the rest of
 * the Engine.
 */
export const checkpointAtBytes = fileSystemFloorBytes / 4

/**
 * The size of the log past which Storage next checkpoints it, after a
 * checkpoint that began on the log whose salts were `saltsBefore` and left
 * `left` bytes in the log whose salts are `saltsAfter`: `checkpointAtBytes`,
 * unless the checkpoint was kept from emptying that same log, which is then
 * checkpointed again once it has grown by `checkpointAtBytes` more. SQLite
 * writes the salts anew in the log's header each time the log starts again,
 * by any connection: a log another Engine emptied and filled again meanwhile
 * has others, and is held to `checkpointAtBytes`, whatever its size.
 */
export const checkpointAfter = (
  left: number,
  saltsBefore: string | undefined,
  saltsAfter: string | undefined
): number =>
  left > checkpointAtBytes && saltsBefore !== undefined && saltsBefore === saltsAfter
    ? left + checkpointAtBytes
    : checkpointAtBytes

/**
 * The part of a floor of `floorBytes` the file system's free space keeps
 * alone: `fileSystemFloorBytes`, and what one transaction of a removal may
 * write, `removalWrittenBytes`: one item's input, Site and outcome, and the
 * pages a transaction of a job's events changes, which a removal takes
 * apart from its items; or all of a smaller floor. Removing a stored item
 * overwrites its pages, as `secure_delete` asks, and so writes about its own
 * size to the log: the room for one transaction lets the Engine remove a
 * job, whatever it holds, and so make room come back. That holds as long as
 * the job queue's removal writes no more than `removalWrittenBytes` a
 * transaction, and Storage's own checkpoint folds the log back once it passes
 * `checkpointAtBytes`, a quarter of `fileSystemFloorBytes`: the log then holds
 * at most that and the one write that took it past, and one more of each
 * other Engine writing at that moment, unless another connection keeps it
 * from being emptied: a quarter of the 64 MiB of `fileSystemFloorBytes` and
 * a few writes. This part is fixed by the floor, whatever the log holds, and
 * all of a floor smaller than it; each check of the room counts the log as it
 * is besides (`Room.checkpointBytes`). A removal the file system could not
 * hold waits.
 */
export const keptOnFileSystem = (floorBytes: number, removalWrittenBytes: number): number =>
  Math.min(floorBytes, fileSystemFloorBytes + removalWrittenBytes)

/**
 * What a removal leaves of the part of a floor of `floorBytes` the file
 * system keeps alone (`keptOnFileSystem`): all but what one transaction of
 * a removal may write, `removalWrittenBytes`, which that part keeps for it,
 * so that a removal can always spend it and make room come back. 64 MiB of a floor
 * large enough, and none of one smaller than a removal.
 */
export const keptBesideRemoval = (floorBytes: number, removalWrittenBytes: number): number =>
  Math.max(0, keptOnFileSystem(floorBytes, removalWrittenBytes) - removalWrittenBytes)

/** Whether `room` holds what `shortOf` checks. */
export const holds = (room: Room, floorBytes: number, writtenBytes: number, options: RoomCheck): boolean =>
  shortOf(room, floorBytes, writtenBytes, options) === undefined

const pageBytes = 4_096

// The pages of the tables and indexes an item's outcome's transaction
// changes besides those that hold the outcome, each written whole to the
// write-ahead log: the item's row and its indexes, its job's row, and an
// event and its index.
const outcomePages = 8

// The pages a job's submit changes besides those that hold its inputs and
// Sites, each written whole: the job's row and its indexes, its items' rows
// and their inputs' in their tables and indexes, and those a split of any of
// them adds. Of 4,000 jobs of one item submitted one at a time, each after a
// truncating checkpoint, the most log one wrote was 103,032 bytes, 25 pages,
// at splits.
const submitPages = 48

/**
 * The most bytes a write of `bytes` of one value, an item's outcome, takes
 * in the database: its own, a sixty-fourth more for the pages that hold it
 * and their headers, which measured 0.7% of a large one, and the pages its
 * transaction changes beside it (`outcomePages`), each written whole.
 */
export const writtenBytesOfValue = (bytes: number): number => Math.ceil(bytes * 65 / 64) + outcomePages * pageBytes

// The pages a removal's transaction changes besides those that held the
// values it deletes: the job's row and its indexes, up to 20 events and
// their index, and its items' rows and their indexes. Of 100 jobs of 25
// items and 26 events each among 3,000, removed as the job queue removes
// them, each transaction after a truncating checkpoint, the most log one
// wrote was 61,832 bytes, 15 pages.
const removalPages = 32

/**
 * The most bytes a removal of values of `bytes` in all, its items' inputs,
 * Sites and outcomes, writes to the database's log: as `secure_delete`
 * overwrites the pages it frees, their own and a sixty-fourth more, and the
 * pages its transaction changes beside them (`removalPages`), each written
 * whole.
 */
export const writtenBytesOfRemoval = (bytes: number): number => Math.ceil(bytes * 65 / 64) + removalPages * pageBytes

/**
 * The most bytes a removal of `rows` rows of `bytes` in all writes to the
 * database's log, rows that may lie anywhere in their table, as the
 * Playbooks' attempts at a Site do: a removal's own (`writtenBytesOfRemoval`) and, for each row, a page of its table and
 * one of its index, each written whole. Of 5 Sites of 60 attempts each,
 * scattered among 300 Sites, the removal changed 71 pages, as measured
 * (`Playbook.test.ts`).
 */
export const writtenBytesOfScatteredRows = (bytes: number, rows: number): number =>
  writtenBytesOfRemoval(bytes) + 2 * rows * pageBytes

// The pages a change of one row's indexed time may write beside the
// transaction's own (`removalPages`), as these lie apart: its table's page,
// its index's page at the time it had, and where it goes, which may split
// when full, as many pages of an index the upgrade has just built are:
// SQLite then balances that page with up to two of its siblings into up to
// five, and writes their parent, and two more for a split of that parent.
// Of 250,000 results stored about 21 seconds apart, one in 500 kept past
// seven days, through indexes built over them all, lowering 500 of them to
// seven days wrote at most 10,897,432 bytes of log, 2,645 pages, 5.3 a row;
// through indexes that grew as the rows came, 3.1 (`Storage.test.ts`).
const movedRowPages = 10

/**
 * The most bytes a change of the indexed time of `rows` rows writes to the
 * database's log, rows that may lie anywhere in their table and their index,
 * as the cache lowering its results' times: the pages of a removal's
 * transaction (`removalPages`), and `movedRowPages` for each row, each
 * written whole.
 */
export const writtenBytesOfMovedRows = (rows: number): number =>
  writtenBytesOfRemoval(0) + movedRowPages * rows * pageBytes

/**
 * Whether `room` holds a removal that writes `writtenBytes` to the log, as
 * `secure_delete` writes it (`writtenBytesOfRemoval`), on the file system's
 * free space beside `pending` bytes of files being written, the room the
 * items running keep, `itemWrittenBytes` each, and `keptBytes`, what a
 * removal leaves of the floor's part on the file system
 * (`keptBesideRemoval`), and the room a checkpoint may still take to copy
 * what the log holds into the database, beyond its free pages. A removal
 * short of that waits, as when a reader keeps the log from being folded
 * back.
 */
export const holdsRemoval = (
  room: Room,
  pending: number,
  writtenBytes: number,
  itemWrittenBytes: number,
  keptBytes: number
): boolean =>
  room.fileSystem - pending >=
    writtenBytes + Math.max(0, (room.checkpointBytes ?? 0) - room.database) + room.running * itemWrittenBytes +
      keptBytes

/**
 * The most bytes `items` rows of `bytes` in all take in the database, a
 * job's inputs and Sites, each item with a row of its input and a row of its
 * own, and their indexes: twice their bytes and 512 bytes a row, and the
 * pages their transaction changes beside them (`submitPages`), each written
 * whole. Twice, as an input just over half a page takes a page of its own:
 * as measured, 4,000 inputs of 1,999 bytes wrote 17,439,992 bytes to the
 * log, 2.18 times their bytes, and 4,000 of 12 bytes wrote 290 bytes a row.
 * Of the sizes measured, from 12 bytes to 100 KB, with and without Sites,
 * none wrote more than 97% of what this allows (`JobQueue.test.ts`).
 */
export const writtenBytesOfRows = (bytes: number, items: number): number =>
  2 * bytes + 512 * items + submitPages * pageBytes

// A key of this many bytes or more is counted as one whose index cell spills
// to overflow pages. SQLite keeps at most 1,002 bytes of an index's cell on
// its own page of 4,096 bytes, the key with its job's id, 36 bytes, its row's
// id and the cell's header, so a key spills from somewhat under 1,002 bytes;
// counting it from 512 leaves a margin for that header and for keys near the
// edge, at no more than a page each for keys that would fit.
const spilledKeyBytes = 512

/**
 * The most bytes the copy of an item's key of `bytes` takes in the index that
 * holds each key once in its job (`job_item_inputs_key`), beside its row's
 * own (`writtenBytesOfRows`), which holds the key too, as a submit writes it
 * into the part of the index its new job takes: twice its bytes, as a row is
 * counted, and 256 for its cell; or, for a key that may spill to overflow
 * pages of its own (`spilledKeyBytes`), each written whole, a page. Of the
 * sizes measured, from 12 bytes to 2.5 MB, none wrote more than this allows
 * with its row's (`JobQueueGrowth.test.ts`).
 */
export const writtenBytesOfKey = (bytes: number): number => 2 * bytes + (bytes < spilledKeyBytes ? 256 : pageBytes)

/**
 * The most bytes the copy of an item's key of `bytes` takes in the index of
 * keys as an add writes it (`writtenBytesOfKey`), into the part of the index
 * its job already fills: a page more, written whole, since each key added
 * may fall on a page of its own there that the add changes. Of 1,000 keys of
 * 301 bytes added among those of a job of 9,000 items, none wrote more than
 * this allows with its row's (`JobQueueGrowth.test.ts`).
 */
export const writtenBytesOfAddedKey = (bytes: number): number => writtenBytesOfKey(bytes) + pageBytes

/**
 * The most bytes a removal writes, beside a row's own, for a row that lies
 * apart from the one it removed before it, in a table or an index that holds
 * them in another order than it removes them by: the page the row leaves,
 * and the two pages beside it that SQLite balances that page with once
 * removals leave it underfull, each written whole. That is a bound, the most
 * SQLite's balancing of a page with its two siblings writes, not a measured
 * figure. Measured outside the test suite, removals of jobs grown among other
 * jobs' rows, with 7 to 100 rows between items whose inputs and outcomes
 * took 6 to 2,332 bytes, wrote at most about a page an item more than their
 * bytes and keys count, for an item's two rows apart. The test suite holds
 * the bound, each removal transaction's log within its count with three
 * pages for each row apart (`JobQueueGrowth.test.ts`). Rows that lie
 * together fill pages that their bytes count.
 */
export const writtenBytesOfApartRow = 3 * pageBytes

/**
 * The most bytes the removal of an item's key of `bytes` writes for its copy
 * in the index of keys, as `secure_delete` overwrites it, beside its row's:
 * as a submit writes it (`writtenBytesOfKey`), and as a row apart
 * (`writtenBytesOfApartRow`), since that index holds a job's keys in their
 * own order, not in the order of the items' positions, by which a removal
 * takes them. Measured outside the test suite, on jobs of 2,000 and 10,000
 * items with keys of 16 to 4,000 bytes in no order of their positions,
 * removed as the job queue removes them, none wrote more than
 * `writtenBytesOfKey` allows by more than 2.2 pages a key; the test suite
 * holds a job of 10,000 items with keys of 450 bytes, the length that wrote
 * the most (`JobQueueGrowth.test.ts`).
 */
export const writtenBytesOfRemovedKey = (bytes: number): number => writtenBytesOfKey(bytes) + writtenBytesOfApartRow

/**
 * The most bytes a file of `bytes` takes on a file system whose blocks are
 * `blockBytes`: whole blocks.
 */
export const writtenBytesOfFile = (bytes: number, blockBytes: number): number =>
  Math.ceil(bytes / blockBytes) * blockBytes

// The pages a cached result's row in the cache's index changes besides the
// one that holds it: the indexes of its key, of the time it is to be removed
// and of when it was stored, their parents and the table's, and those a
// split of any adds. Of 10,000 rows stored a millisecond apart and kept seven
// days, added one at a time, each after a truncating checkpoint, the most log
// one wrote was 98,912 bytes, 24 pages, at splits (`Storage.test.ts`).
const indexRowPages = 48

/**
 * The most bytes one row of `bytes` in the cache's index takes in the
 * database, a cached result's: twice its bytes and 256, as a job's rows are
 * counted, and the pages its write changes beside it (`indexRowPages`), each
 * written whole.
 */
export const writtenBytesOfIndexRow = (bytes: number): number => 2 * bytes + 256 + indexRowPages * pageBytes

/**
 * The bytes the Engine is writing outside the database, a cache's files, so
 * that the room each write checks is what the others leave. `hold` decides,
 * with the bytes held already, how many more may be written, or none, one
 * decision at a time, and holds them until its scope closes. Another
 * Engine's are not counted.
 */
export interface Pending {
  readonly bytes: Effect.Effect<number>
  readonly hold: <E, R>(
    decide: (pending: number) => Effect.Effect<number | undefined, E, R>
  ) => Effect.Effect<boolean, E, R | Scope.Scope>
}

/** A new count of the bytes being written outside the database. */
export const makePending: Effect.Effect<Pending> = Effect.gen(function*() {
  const held = yield* Ref.make(0)
  const deciding = yield* Semaphore.make(1)
  return {
    bytes: Ref.get(held),
    hold: (decide) =>
      deciding.withPermit(
        Effect.flatMap(Ref.get(held), decide).pipe(
          Effect.flatMap((bytes) =>
            bytes === undefined
              ? Effect.succeed(false)
              : Effect.acquireRelease(Ref.update(held, (all) => all + bytes), () =>
                Ref.update(held, (all) => all - bytes)).pipe(Effect.as(true))
          )
        )
      )
  }
})

/** The size of the file system's blocks when a room does not give it: 4 KiB, what most allocate. */
export const defaultBlockBytes = 4_096

/**
 * The free space the Engine keeps on its state directory's disk for its own
 * writes, `bytes`; how to read the room left, a reader that logs a room it
 * cannot read once at each change (`watchedRoom`), as the job queue and the
 * cache rely on; the most bytes one job item running may still write as its
 * outcome, `itemBytes`, and the most one item's input takes, `inputBytes`,
 * for the room its removal takes; and what it is writing outside the
 * database, so that what it stores, such as a job's results or a cached
 * page, never takes the room claiming a page, cancelling a job or opening
 * the database needs. `makeFloor` makes one.
 */
export interface Floor {
  readonly bytes: number
  readonly room: Effect.Effect<Room, StorageUnavailable>
  readonly itemBytes: number
  readonly inputBytes: number
  readonly pending: Pending
}

/**
 * `room` as the floor reads it: a read that fails after one that did not is
 * logged as a warning, and the first that does not after it as news, so
 * that the job queue's claims and submits and the cache, which each go on
 * as without a floor while it fails, say so once. A log line that fails is
 * dropped.
 */
export const watchedRoom = (room: Effect.Effect<Room, StorageUnavailable>) =>
  Effect.map(Ref.make(true), (readable) =>
    room.pipe(
      Effect.tapError((error) =>
        Ref.getAndSet(readable, false).pipe(
          Effect.flatMap((was) =>
            was
              ? Effect.logWarning(
                "The Engine could not read the room left on its disk, so it goes on as without a floor, but for " +
                  "the jobs that wait for room",
                error
              ).pipe(Effect.catchCause(() => Effect.void))
              : Effect.void
          )
        )
      ),
      Effect.tap(() =>
        Ref.getAndSet(readable, true).pipe(
          Effect.flatMap((was) =>
            was
              ? Effect.void
              : Effect.logInfo("The Engine reads the room left on its disk again").pipe(
                Effect.catchCause(() => Effect.void)
              )
          )
        )
      )
    ))

/**
 * A floor of `bytes` read with `room`, watched (`watchedRoom`), for items
 * each of which may still write `itemBytes` as its outcome and keeps an
 * input of at most `inputBytes`, with a count of its own of the files being
 * written outside the database.
 */
export const makeFloor = (
  bytes: number,
  room: Floor["room"],
  itemBytes: number,
  inputBytes = 0
): Effect.Effect<Floor> =>
  Effect.map(
    Effect.all([watchedRoom(room), makePending]),
    ([watched, pending]): Floor => ({ bytes, room: watched, itemBytes, inputBytes, pending })
  )

/** Reads the room left for the Engine's state (`Room`). */
export class StorageRoom extends Context.Service<StorageRoom, {
  readonly read: Effect.Effect<Room, StorageUnavailable>
}>()("xrio/engine/StorageRoom") {}

const RunningRows = Schema.Tuple([Schema.Struct({ running: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) })])

/**
 * How many job items run in any Engine on the database `sql` reads: each,
 * whether its lease has run out or not, until the transaction that writes
 * its outcome, since a writer whose lease ran out may still write it.
 */
export const runningItems = Effect.fn("Storage.runningItems")((sql: SqlClient.SqlClient) =>
  sql`SELECT COUNT(*) AS running FROM job_items WHERE status = 'running'`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(RunningRows)),
    Effect.map(([{ running }]) => running)
  )
)

const FreePagesRows = Schema.Tuple([Schema.Struct({ free: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) })])

/**
 * The room left in the state directory as Storage opened it, and in the database
 * Storage holds there: the file system's free space as `statfs` gives it to
 * this user, the database's free pages times their size, and the job items
 * running (`runningItems`). The free space is read at once, not awaited,
 * since the job queue reads it in a transaction that holds the database's
 * lock, which every other Engine's write waits for meanwhile. Each call makes a
 * Layer of its own, so that an Engine built where another's Layers are
 * reads its own room, not the other's.
 */
export const roomLayer = (): Layer.Layer<StorageRoom, never, Storage | StateDirectory> =>
  Layer.effect(
    StorageRoom,
    Effect.gen(function*() {
      const { sql } = yield* Storage
      const { path: directory } = yield* StateDirectory
      // What only falls as writes land, the items running, is read before
      // the free space, so that one that lands in between is counted twice
      // rather than not at all.
      const read = Effect.gen(function*() {
        const running = yield* runningItems(sql).pipe(Effect.mapError(unavailable(directory)))
        const [{ free }] = yield* sql`SELECT f.freelist_count * p.page_size AS free
          FROM pragma_freelist_count() f, pragma_page_size() p`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(FreePagesRows)),
          Effect.mapError(unavailable(directory))
        )
        const stats = yield* Effect.try({
          try: () => statfsSync(directory),
          catch: (cause) =>
            new StorageUnavailable({ path: directory, reason: `its free space cannot be read: ${String(cause)}` })
        })
        // The log, which is missing until the database is first written.
        const checkpointBytes = yield* Effect.try({
          try: () => {
            const log = statSync(join(directory, `${databaseFile}-wal`), { throwIfNoEntry: false })
            return log === undefined ? 0 : log.size
          },
          catch: (cause) =>
            new StorageUnavailable({ path: directory, reason: `its write-ahead log cannot be read: ${String(cause)}` })
        })
        return {
          fileSystem: stats.bavail * stats.bsize,
          database: free,
          running,
          blockBytes: stats.bsize,
          checkpointBytes
        } satisfies Room
      }).pipe(Effect.withSpan("StorageRoom.read"))
      return StorageRoom.of({ read })
    })
  )

/**
 * Storage in a new database in memory, migrated with `steps`, until the scope
 * closes: for tests of the schema itself.
 */
export const connectMemory = (steps: ReadonlyArray<Migration>) => connect(":memory:", steps)

/** The database's file in the state directory. */
export const databaseFile = "engine.db"

// Only the Engine's user may read or change its state: it holds what
// Sessions and jobs saw. Permissions are set rather than trusted, whatever
// the umask, and tightened on a directory or file that is looser.
const privateDirectory = 0o700

/** The permissions of a file in the state directory: readable and writable by the Engine's user only. */
export const privateFile = 0o600

/** Whether this is Windows, where who may read or change an entry is its access list, not its mode. */
const onWindows = process.platform === "win32"

/**
 * Makes the folder `directory` readable, writable and searchable by this
 * user only: mode `0700`. What it holds is not judged: `openStateDirectory`
 * judges all the state directory holds. On Windows it is left as it is: it
 * is the state directory as `openStateDirectory` made or found it private,
 * or a folder within one, or within a browser directory opened so, which
 * takes its list from that folder, as the open required of all it held, and
 * as a folder made there does.
 */
const restrictFolder = (fileSystem: FileSystem.FileSystem, directory: string) =>
  onWindows ? Effect.void : fileSystem.chmod(directory, privateDirectory)

/**
 * Makes the file `file`, in the state directory as `openStateDirectory`
 * opened it, readable and writable by this user only: mode `0600`. On
 * Windows its access list is left as it is: opening the state directory
 * refused it if its list gave another account a right, and a new file takes
 * the private list its folder passes on. A list is not reset to the
 * folder's, since a hard link to the file from outside the folder shares
 * its list, which the reset would change for that name too.
 */
const restrictFile = (fileSystem: FileSystem.FileSystem, file: string) =>
  onWindows ? Effect.void : fileSystem.chmod(file, privateFile)

/**
 * Creates `directory`, with its parents, if it is missing, and, on Linux and
 * macOS, makes it readable, writable and searchable by this user only,
 * tightening it if it is looser (`restrictFolder`): the state directory, or
 * a folder of it. On Windows it changes no list: a folder made in a folder
 * opened private takes that folder's list.
 */
export const makePrivateDirectory = Effect.fn("Storage.makePrivateDirectory")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  yield* fileSystem.makeDirectory(directory, { recursive: true, mode: privateDirectory })
  // Only the folder itself: one within the state directory, which `openStateDirectory` checked with all it holds,
  // or a build's folder just made, which holds nothing yet.
  yield* restrictFolder(fileSystem, directory)
})

/** How `openStateDirectory` and `findStateDirectory` check the state directory. */
export interface StateDirectoryOptions {
  /** The user who must own the state directory: this process's effective user by default. */
  readonly owner?: number | undefined
  /**
   * Whether a folder that was there before is refused when other users may
   * write in it, before its permissions are changed, so that what it already
   * holds is never made private, and so trusted, as the browser directory
   * is. A folder `openStateDirectory` makes is not, since it holds nothing
   * yet. On Windows it asks nothing more: a folder that was there is never
   * changed there, and is refused unless it is private already.
   */
  readonly refuseShared?: boolean | undefined
}

/**
 * How Windows reads a path and a share's name (`WindowsSecurity.reading`),
 * for a call about `path`; `path` refused first where it holds a NUL, by a
 * reason that names it. Windows reads a path only up to its first NUL, and
 * Node refuses one that holds it, so each later check would read another
 * path than the one given and refuse it for another reason, as a part that
 * ends in a period or a space (`refuseAnotherEntry`).
 */
const windowsReading = Effect.fn("Storage.windowsReading")(function*(path: string) {
  if (path.includes("\0")) {
    return yield* new StorageUnavailable({ path, reason: "it holds a NUL character, which no path may hold" })
  }
  return yield* WindowsSecurity.reading(path).pipe(
    Effect.mapError((failure) => new StorageUnavailable({ path, reason: failure.reason }))
  )
})

/**
 * Refuses `path` where Windows' reading of it, or the reading Node's own
 * file calls open, is not a folder on one drive or share
 * (`WindowsPaths.problemOf`), by `windows`; reads text and opens nothing.
 */
const refusedByReading = Effect.fn("Storage.refusedByReading")(function*(path: string, windows: WindowsReading) {
  const problem = yield* Effect.try({
    try: () => WindowsPaths.problemOf(path, windows),
    catch: (cause) =>
      new StorageUnavailable({ path, reason: `reading the full path Windows reads it as failed: ${String(cause)}` })
  })
  return problem === undefined ? undefined : yield* new StorageUnavailable({ path, reason: problem })
})

/**
 * On Windows, refuses `path`, a state directory, a browser directory, a file
 * a setting names or a part of one's path, before anything opens, stats or
 * resolves it, where Windows' reading of it, or the reading Node's own file
 * calls open, is not one on a drive or share (`WindowsPaths.problemOf`): a
 * path that is not fully qualified, one read as naming no drive and no
 * share, as a pipe's, a mailslot's, the null device's or a volume's name
 * does, one in a share of pipes, and one Node would open elsewhere than
 * Windows reads it. On Windows `realpath` and `readlink` open the path, and
 * opening a pipe's name connects to whatever process serves it. No link is
 * followed here: each way in refuses a link or a junction where the
 * resolve would meet one at its end before anything resolves the path, at
 * its door, the read of the path a way in makes before anything opens it
 * (`refuseAtDoor`, `refuseLinkAtEnd`), and a link within the path, before
 * its end, is opened as a folder, which a pipe is not, so no part of a path
 * beyond it reaches one. Elsewhere nothing is refused here.
 */
const heldToWindowsReading = Effect.fn("Storage.heldToWindowsReading")(function*(path: string) {
  if (!onWindows) return undefined
  return yield* refusedByReading(path, yield* windowsReading(path))
})

/**
 * On Windows, why `path`, a file or a folder a command names, would not be
 * opened as written, by how Windows reads it and Node opens it
 * (`heldToWindowsReading`), as a pipe's name would not, by `rule`, a
 * folder's (`folderNameOf`) unless a caller gives a file's (`nameOf`), which
 * also refuses a separator at its end; `undefined` where it would be, and on
 * every other system. Reads text and opens nothing, so a caller asks it
 * before anything opens, stats or resolves the path.
 */
export const windowsProblemOf = Effect.fn("Storage.windowsProblemOf")(function*(
  path: string,
  rule: (path: string, windows: WindowsReading) => NameToOpen = folderNameOf
) {
  return yield* windowsNameOf(path, rule).pipe(
    Effect.flatMap((named) => named === undefined ? Effect.void : refuseAnotherEntry(path, named.name)),
    Effect.as<string | undefined>(undefined),
    Effect.catchTag("StorageUnavailable", (refused) => Effect.succeed(refused.reason))
  )
})

/**
 * `path` as the system reads it, by `fs.promises.realpath`, which has
 * `realpath(3)`'s reading: Effect's `realPath` is Node's JavaScript
 * `fs.realpath`, which reads a `..` by the path's text. A missing entry
 * gives `undefined`. The result is read as bytes and taken only when they
 * are UTF-8, as decoding and encoding them again gives them back: Node would
 * put U+FFFD in place of a byte that is not, giving the path of another
 * folder, or of none. On Windows the path is first held to how Windows reads
 * it (`heldToWindowsReading`), since `realpath` opens it.
 */
const realPathOf = (path: string) =>
  Effect.andThen(
    heldToWindowsReading(path),
    Effect.tryPromise({
      try: () =>
        realpath(path, { encoding: "buffer" }).then(
          (bytes) => {
            const text = bytes.toString("utf8")
            return Buffer.from(text, "utf8").equals(bytes) ? text : Promise.reject(notUtf8)
          },
          (cause: unknown) => (SystemErrors.isMissing(cause) ? undefined : Promise.reject(cause))
        ),
      catch: (cause) =>
        new StorageUnavailable({
          path,
          reason: cause === notUtf8
            ? "the system resolves it to a path whose name is not UTF-8, which Node cannot give back as it is"
            : cause instanceof Error
            ? cause.message
            : String(cause)
        })
    })
  )

/** What `realPathOf` rejects with for a resolved path whose bytes are not UTF-8: a value of its own, which no error of Node's can be. */
const notUtf8 = Symbol("not UTF-8")

/**
 * The part of `path`, given in Windows' extended form, `\\?\` or `\\.\`
 * before it, that is `.` or `..`, if one is, between either separator, `\`
 * or `/`, as the path module splits it: Windows and the path module do not
 * read such a part alike there, as the path module drops it where Windows
 * may keep it, so `xrio` refuses it, and every place that reads the path
 * reads it alike. On Windows alone: elsewhere such a text is an ordinary
 * name.
 */
const dotInExtended = (path: string) =>
  onWindows && /^\\\\[?.]\\/u.test(path)
    ? path.slice(4).split(/[\\/]/u).find((part) => part === "." || part === "..")
    : undefined

/**
 * The longest part of `path` that exists, as written and as the system
 * resolves it (`realPathOf`), and the parts after it, as written, which do
 * not exist yet, but for a `.`, which the system reads as the folder it is
 * in, and which is dropped. A `..` among those is refused: it would lead
 * back to a folder that exists, perhaps another, once a folder had been
 * made, and the path can be written without it. Windows reads an ordinary
 * path's `..` by the path's text before it looks up any entry, so there
 * `new\..` reaches the folder above whether `new` exists or not, and is
 * among the parts still missing only where the folder it leads to by the
 * text is missing too, as `new\gone\..\other` with `new` missing is. On
 * Windows, a path given in its extended form with a `.` or `..` part is
 * refused first, by that part (`dotInExtended`), before any part is read or
 * dropped, so that neither the open nor a setting resolved through
 * `systemPath` reads it as the folder itself or the one above. There `root`,
 * the root of the drive or the share Windows reads the path as on, which a
 * door read (`windowsNameOf`), ends the walk up as a part that is there,
 * taken as written and not resolved: Node's `dirname` gives a drive's root
 * in the extended form, `\\?\C:\`, which `realpath` opens as the volume
 * `\\?\C:`, and walks past a share's root. Elsewhere `root` is `undefined`.
 * Only a missing entry counts as missing; any other failure of the system's
 * is the path's refusal.
 */
const existingPart = Effect.fn("Storage.existingPart")(function*(path: string, root: string | undefined) {
  const paths = yield* Path.Path
  const dot = dotInExtended(path)
  if (dot !== undefined) {
    return yield* new StorageUnavailable({
      path,
      reason: `its part ${JSON.stringify(dot)} is not read in a path given in its extended form, where Windows and `
        + "the path module may read it otherwise: name the folder without it"
    })
  }
  let reached = path
  let resolved = yield* realPathOf(reached)
  const missing: Array<string> = []
  while (resolved === undefined && paths.dirname(reached) !== reached) {
    const name = paths.basename(reached)
    // A `.` names the folder it is in, as the system reads it, and so no part of its own.
    if (name !== ".") missing.unshift(name)
    reached = paths.dirname(reached)
    // Node's reading of a part and Windows' are held to one drive or share at the door (`refusedByReading`).
    if (root !== undefined && WindowsPaths.isRoot(openedByNode(reached), root)) break
    resolved = yield* realPathOf(reached)
  }
  const up = missing.indexOf("..")
  if (up >= 0) {
    // With no second separator after one `reached` ends with, as at the root.
    const from = [reached.endsWith(paths.sep) ? reached.slice(0, -1) : reached, ...missing.slice(0, up)].join(paths.sep)
    return yield* new StorageUnavailable({ path, reason: `it goes up from ${from}, which does not exist` })
  }
  return { reached, resolved: resolved ?? reached, missing }
})

/**
 * What a part of a path that reads as missing is, by the link at `link`:
 * `Missing`, no link, so an entry that does not exist; `Dangling`, a link or
 * junction to `target`, which leads to nothing that exists, as `realpath(3)`
 * finds no entry there, though the link is one; or `Resolved`, a link that
 * resolves by now, as when its target was made between the read that found
 * the part missing and this one, so that the path is read again; on Windows,
 * `Appeared` for any link there, which came since the door read the path
 * (`refuseLinkAtEnd`), and which is not followed.
 */
const missingPartAt = Effect.fn("Storage.missingPartAt")(function*(link: string) {
  const fileSystem = yield* FileSystem.FileSystem
  // `readlink` opens the path, as `realpath` does.
  yield* heldToWindowsReading(link)
  const target = yield* fileSystem.readLink(link).pipe(Effect.option)
  if (Option.isNone(target)) return { _tag: "Missing" } as const
  // On Windows the door found no link at the end of the part that is there, so this one came since, and it is not
  // followed: `realpath` would open what it leads to, which nothing read first.
  if (onWindows) return { _tag: "Appeared" } as const
  return (yield* realPathOf(link)) === undefined
    ? { _tag: "Dangling", target: target.value } as const
    : { _tag: "Resolved" } as const
})

/** Why a path that meets `link`, a link to `target` that leads to nothing that exists, is refused. */
const danglingLink = (link: string, target: string) =>
  `${link} is a link to ${target}, which leads to nothing that exists`

/**
 * `path`, absolute, as the system reads it where it reaches (`existingPart`):
 * the part that exists with each link followed and each `..` read where the
 * path has reached, as `realpath(3)` reads it, then the parts not made yet,
 * as written, as `mkdir(2)` would make them. A tool that names a file before
 * it is made, as an AppArmor profile names the browser, names it so. A link
 * that leads to nothing that exists, itself or through a chain of links, is
 * refused, naming what it names: `realpath(3)` finds no entry there, though
 * the link is one, and once its target is made the path reaches that
 * target, which the path as written does not name. Each of its callers
 * reads the path at a door first (`systemPath`, `ownFolderPath`), which
 * gives `root`, the root of its drive or share as Windows reads it, on
 * Windows alone (`existingPart`): there the door finds no link at the end of
 * the part that is there, so one met here came since, and is refused, not
 * followed (`missingPartAt`).
 */
const resolvedPath = Effect.fn("Storage.resolvedPath")(function*(path: string, root: string | undefined) {
  const paths = yield* Path.Path
  for (;;) {
    const { reached, resolved, missing } = yield* existingPart(path, root)
    const [first] = missing
    if (first !== undefined) {
      // As written, so that a `..` before it is read as the walk read it.
      const link = `${reached.endsWith(paths.sep) ? reached : `${reached}${paths.sep}`}${first}`
      const part = yield* missingPartAt(link)
      if (part._tag === "Appeared") return yield* new RefusedAtDoor({ path, reason: linkAppeared(link) })
      if (part._tag === "Dangling") {
        return yield* new StorageUnavailable({ path, reason: danglingLink(link, part.target) })
      }
      // Read again, so that the link, which resolves by now, is followed.
      if (part._tag === "Resolved") continue
    }
    return missing.length === 0 ? resolved : paths.join(resolved, ...missing)
  }
})

/**
 * Why a door, or the walk after it, refuses a path whose resolve would meet a
 * link or a junction at its end: `what`, the path or a part of it and how it
 * is one, then what follows from it, said of `where` the resolve meets it,
 * then `instead`, what to name in its place. One sentence for each such refusal, so that they say it alike.
 */
const linkAtEnd = (what: string, instead: string, where = "at its end") =>
  `${what}, so what the resolve opens ${where} is what it leads to, which is not read before the path is resolved: `
  + instead

/** Why a link at `link`, which came since the door read the path, is refused (`missingPartAt`). */
const linkAppeared = (link: string) =>
  linkAtEnd(`${link} became a link or a junction after the path was read`, "name what it leads to", "there")

/**
 * A door's refusal of `path` as the setting's (`RefusedAtDoor`): the door
 * fails only where the path is not to be opened as written.
 */
const refusedAtDoor = (refused: StorageUnavailable) => new RefusedAtDoor({ path: refused.path, reason: refused.reason })

/**
 * `path`, a file a setting names that `xrio` runs or reads and does not keep
 * private, the browser's or the location database's, as the system reads it
 * where it reaches (`resolvedPath`), once, on Windows, it passes the door of
 * such a file: its reading as Windows reads a file's path, made once
 * (`windowsNameOf` by `nameOf`) and passed on, each part of it
 * held to how Windows reads it (`refusePartsByReading`), and no link or
 * junction where the resolve meets the path's end (`refuseLinkAtEnd`). Its
 * refusals are the setting's (`RefusedAtDoor`).
 */
export const systemPath = Effect.fn("Storage.systemPath")(function*(path: string) {
  const named = yield* windowsNameOf(path, nameOf).pipe(
    Effect.tap((read) => Effect.andThen(refusePartsByReading(path, read), refuseLinkAtEnd(path, read))),
    Effect.mapError(refusedAtDoor)
  )
  return yield* resolvedPath(path, named?.root)
})

/**
 * `path`, a folder of `xrio`'s own that is no state directory, as the
 * browser directory is, as the system reads it where it reaches
 * (`resolvedPath`), once, on Windows, it passes the door a state directory
 * passes (`refuseAtDoor`), with each part of it held to how Windows reads it
 * (`refusePartsByReading`), both given the one reading of the path
 * (`windowsNameOf`): `xrio` writes into it what it then runs, so the folder
 * that holds it is judged, and no link or junction is followed at its end.
 * Its refusals are the setting's (`RefusedAtDoor`).
 */
export const ownFolderPath = Effect.fn("Storage.ownFolderPath")(function*(path: string) {
  const named = yield* windowsNameOf(path).pipe(
    Effect.tap((read) => Effect.andThen(refusePartsByReading(path, read), refuseAtDoor(path, read))),
    Effect.mapError(refusedAtDoor)
  )
  return yield* resolvedPath(path, named?.root)
})

/** Why the system refused to make a folder, in words, by its error code; a code not listed keeps Effect's message. */
const unmadeReasons: Readonly<Record<string, string>> = {
  EROFS: "its file system can only be read",
  EACCES: "this user may not make a folder there",
  EPERM: "this user may not make a folder there",
  ENOSPC: "its file system, or this user's share of it, is full",
  EDQUOT: "its file system, or this user's share of it, is full",
  ENOTDIR: "a part of its path is not a folder",
  ENAMETOOLONG: "its name is too long",
  ELOOP: "its path goes through too many symbolic links"
}

/** Why the system refused to make the folder `made`, from `error`: in words where its code is listed (`unmadeReasons`). */
const unmadeReason = (made: string, error: PlatformError.PlatformError) => {
  const code = error.reason._tag === "BadArgument" ? undefined : SystemErrors.codeOf(error.reason.cause)
  const words = code === undefined ? undefined : unmadeReasons[code]
  return words === undefined ? error.message : `${made} could not be made: ${words} (${code})`
}

/**
 * A part of the state directory `directory`, `made`, that `mkdir` found
 * there already: taken as made where it is a folder, or a link to one, and
 * otherwise refused, naming what is there: a link that leads to nothing that
 * exists, as `realpath(3)` reads it, by what it names (`danglingLink`), or
 * an entry that is not a folder.
 */
const thereAlready = Effect.fn("Storage.thereAlready")(function*(directory: string, made: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const info = yield* fileSystem.stat(made).pipe(Effect.option)
  if (Option.isSome(info) && info.value.type === "Directory") return undefined
  const part = yield* missingPartAt(made)
  return yield* new StorageUnavailable({
    path: directory,
    reason: part._tag === "Dangling"
      ? danglingLink(made, part.target)
      : `${made} could not be made: an entry that is not a folder is there (EEXIST)`
  })
})

/**
 * Makes the parts of the state directory `directory` still `missing`, each
 * in the one before it, from `from`, the folder that exists as the system
 * resolves it, each private from the call that makes it, as a recursive
 * `mkdir` makes them; a part that is there already is taken as made only
 * where it is a folder, or a link to one, as another process may have made
 * it meanwhile (`thereAlready`). One part at a time, so that a refusal
 * names the part and the system's own code, in words where it is listed
 * (`unmadeReasons`): Node's recursive `mkdir` gives `ENOENT` where a
 * read-only file system refuses a part, before Node 26.15, and Effect's file
 * system names the codes it does not list as unknown.
 */
const makeMissingParts = Effect.fn("Storage.makeMissingParts")(function*(
  directory: string,
  from: string,
  missing: ReadonlyArray<string>
) {
  const fileSystem = yield* FileSystem.FileSystem
  let folder = from
  for (const part of missing) {
    const made = join(folder, part)
    yield* fileSystem.makeDirectory(made, { mode: privateDirectory }).pipe(
      Effect.catch((error) =>
        error.reason._tag === "AlreadyExists"
          ? thereAlready(directory, made)
          : Effect.fail(new StorageUnavailable({ path: directory, reason: unmadeReason(made, error) }))
      )
    )
    folder = made
  }
})

/**
 * Opens `directory` as the state directory and gives its path as the system
 * resolves it, each symbolic link followed and each `..` read where the path
 * has reached, as `realpath(3)` reads it. Storage opens its database there,
 * and gives the path as `StateDirectory` for every other user of the state
 * directory, so that the folder made private, the database and its log, the
 * cache's folder, the key file and the disk whose free space is read are one
 * folder. Node's `path.join`, and the `fs.realpath` Effect's file system
 * calls, read a `..` by the path's text instead, as the folder the link is
 * in, so neither is given the path as written.
 *
 * A folder that exists is checked before anything is written in it or its
 * permissions changed: an entry that is not a folder is refused, and so is a
 * folder another user owns, since what it holds, a key file among it, is only
 * as private as the folder; on Windows, where the system gives no user id,
 * the owner is read as below. A folder that is missing is created with its
 * parents, as `mkdir(2)` reads the path, each private from the call that
 * makes it, so that no other account can put an entry in one first; a `..`
 * among its parts still missing is refused, since it would lead back to a
 * folder that exists, perhaps another user's, after a folder had been
 * created in it, and the path can be written without it. A part the system
 * refuses to make is named, with why in words (`makeMissingParts`). The
 * folder is then made readable, writable and searchable by this user only
 * (`restrictFolder`).
 *
 * On Windows, which keeps no mode, that is by access lists and owners, by
 * three rules (`openOnWindows`), once the path, and each part of it that is
 * read, is held to how Windows reads it and Node opens it, before anything
 * opens it (`heldToWindowsReading`). An owner may change its folder's list
 * whatever the list says, so each folder whose owner they read must be owned
 * by this user, the system or the administrators (`AccessList.ownerProblemOf`):
 *
 * - the folder the state directory is in, or the first part of its path
 *   that is missing, must be owned so, be no link or junction, and let no
 *   account but this user, the system and the administrators add, rename or
 *   delete what it holds, so that no other account made the folder or can
 *   put one of its own in its place; and the state directory, where it is
 *   there, must be no link or junction, read before anything resolves the
 *   path (`refuseAtDoor`), since the resolve would follow one by its name to
 *   a folder that is not read first;
 * - a part `xrio` makes is private from the call that makes it
 *   (`AccessList.makePrivateFolder`);
 * - a folder that was there must be owned so, and is never changed: it is
 *   used only where its access list is already the one private form, which
 *   gives this user every right, may give the system and the
 *   administrators any, gives an owner other than this user only the
 *   reading of the list, and gives no one else any, and each entry
 *   within takes its list from the folder alone, with no entry of its own,
 *   no second name, no link and no name that ends in a period or a space
 *   (`AccessList.requirePrivate`). Any other is refused, saying in words
 *   what is not private and what a private folder's list is, and left as it
 *   is.
 *
 * A path any part of which, as the system resolves it, ends in a period or a
 * space is refused by that part's name before any list or owner is read, and
 * so is one with a part still missing that ends so, as written, before
 * anything is made, since Windows reads such a name by an ordinary path as
 * another (`refuseAnotherName`). The owners are read through `node:ffi`, so
 * on Windows a Node without it is refused, naming the release needed. Any
 * account may open a file by its full path through a folder it cannot list,
 * and what a folder not yet private holds may already have been read, as
 * Linux refuses a key file others may read. No folder above the one the
 * state directory is in is read: one of those that another account owns or
 * may change could put the whole path in another place.
 */
export const openStateDirectory = Effect.fn("Storage.openStateDirectory")(function*(
  directory: string,
  options: StateDirectoryOptions = {}
) {
  if (onWindows) return yield* openOnWindows(directory, options)
  const fileSystem = yield* FileSystem.FileSystem
  let resolved = yield* realPathOf(directory)
  if (resolved === undefined) {
    // Refused for a `..` among the parts `mkdir` would make.
    const { resolved: from, missing } = yield* existingPart(directory, undefined)
    yield* makeMissingParts(directory, from, missing)
    resolved = yield* realPathOf(directory)
    if (resolved === undefined) {
      return yield* new StorageUnavailable({ path: directory, reason: "it was gone once created" })
    }
  }
  const info = yield* checkOwnFolder(resolved, options)
  if (info === undefined) return yield* new StorageUnavailable({ path: resolved, reason: "it was gone once resolved" })
  // Whether or not it was there at the look: another process of this user may make it, open to others, between the
  // look and `mkdir`, which then makes nothing. One `mkdir` made is private under any umask, and passes.
  if (options.refuseShared === true) yield* refuseShared(resolved, info.mode)
  yield* restrictFolder(fileSystem, resolved).pipe(Effect.mapError(unavailable(resolved)))
  return resolved
})

/** An access list's failure as Storage's, with its path and its reason. */
const fromAccessList = (error: AccessList.AccessListUnavailable) =>
  new StorageUnavailable({ path: error.path, reason: error.reason })

/**
 * On Windows, what the entry at `path` is, read from one handle on it as
 * `AccessList.readEntry` reads it, on this process's worker thread
 * (`WindowsEntryCalls.Calls`): those are synchronous calls through
 * `node:ffi`, and a file system that stalls at an open, as a share can,
 * then holds the worker and not this thread, so that a caller's deadline,
 * as `xrio status`'s look or a client's wait for an Engine sets, still ends
 * the call (`WindowsEntryCalls.readEntry`).
 */
const readEntry = WindowsEntryCalls.readEntry

/**
 * On Windows, makes the folder `folder`, missing, private in the call that
 * makes it, as `AccessList.makePrivateFolder` makes it, on the same worker
 * thread as the reads (`readEntry`), for the same reason: `true` once it is
 * made, `false` where an entry of that name appeared meanwhile.
 */
const makePrivateFolder = (folder: string) =>
  Effect.flatMap(WindowsEntryCalls.Calls, (calls) => calls.makePrivateFolder(folder))

/**
 * Refuses `folder`, a state directory or a browser directory, or a part of
 * its path, when `parent`, the folder it is in, lets another account add,
 * rename or delete what it holds (`AccessList.parentListProblem`), or when
 * another account than this user, the system and the administrators owns
 * `parent` (`AccessList.ownerProblemOf`), since its owner may change its list
 * whatever the list says: that account could make the folder before `xrio`
 * does, or put one of its own in its place. Its list and its owner are read
 * from one handle on it (`readEntry`), so that both are judged of one
 * folder.
 */
const refuseSharedParent = Effect.fn("Storage.refuseSharedParent")(function*(parent: string, folder: string) {
  const read = yield* readEntry(parent).pipe(Effect.mapError(fromAccessList))
  if (read === undefined) {
    return yield* new StorageUnavailable({ path: folder, reason: `the folder it is in, ${parent}, is not there` })
  }
  return yield* judgeParent(parent, folder, read)
})

/** Refuses `folder` when `parent`, the folder it is in, read as `read`, lets another account change what it holds or is owned by one (`refuseSharedParent`). */
const judgeParent = Effect.fn("Storage.judgeParent")(function*(parent: string, folder: string, read: AccessList.Read) {
  const user = yield* AccessList.user.pipe(Effect.mapError(fromAccessList))
  const problem = AccessList.parentListProblem(read.list, user)
  if (problem !== undefined) {
    return yield* new StorageUnavailable({
      path: folder,
      reason: `the folder it is in, ${parent}: ${problem}, so another account could make it, or put a folder of its `
        + `own in its place: choose a folder within one only this user may change, as one under this user's `
        + `profile, or take those rights away from ${parent}`
    })
  }
  const owned = AccessList.ownerProblemOf(read.owner, user)
  return owned === undefined ? undefined : yield* new StorageUnavailable({
    path: folder,
    reason: `the folder it is in, ${parent}: ${owned}, so that account could make it, or put a folder of its own in `
      + `its place: choose a folder within one this user, the system or the administrators own, as one under this `
      + `user's profile`
  })
})

/**
 * On Windows, refuses `path`, a path a setting names, which its door read as
 * `named` (`windowsNameOf`), where a folder above it as written, up to its
 * root as Windows reads it, which no part is, is refused by how Windows
 * reads it (`heldToWindowsReading`), naming that part: the walk to the part
 * that is there reads each, and `realpath` opens it, so that a part Windows
 * reads as a device, as the `NUL` of `<folder>\NUL\state` is, would be
 * opened as one. The path itself was held to it in its reading. Reads text
 * and opens nothing; elsewhere, where `named` is `undefined`, refuses
 * nothing.
 */
const refusePartsByReading = Effect.fn("Storage.refusePartsByReading")(function*(
  path: string,
  named: WindowsName | undefined
) {
  if (named === undefined) return undefined
  const paths = yield* Path.Path
  for (let part = paths.dirname(path);; part = paths.dirname(part)) {
    const at = part
    // The root of the drive or the share, as Windows reads it, holds every part and is no part of its own: Node's
    // `dirname` walks past a share's root, and gives an extended drive's root in a form Node reads as the volume.
    // Node's reading of a part and Windows' are held to one drive or share in the path's (`refusedByReading`).
    if (WindowsPaths.isRoot(openedByNode(at), named.root)) return undefined
    yield* heldToWindowsReading(at).pipe(
      Effect.mapError((refused) => new StorageUnavailable({ path, reason: `its part ${at}: ${refused.reason}` }))
    )
    if (paths.dirname(at) === at) return undefined
  }
})

/**
 * `path` as Node's file calls open it on Windows, in the extended form
 * (`win32.toNamespacedPath`), a device path's `\\.\` read as `\\?\`, as
 * the contract writes Windows' reading of it.
 */
const openedByNode = (path: string) => win32.toNamespacedPath(path).replace(/^\\\\\.\\/u, "\\\\?\\")

/** `name`, a name in the extended form, as `refuseAnotherEntry` compares it: without its ending separators, in one case. */
const comparableName = (name: string) => WindowsPaths.withoutEndingSeparators(name).toUpperCase()

/**
 * Refuses `path` where Node's file calls, which resolve it, would reach
 * another entry than `judged`, Windows' reading of it in the extended form,
 * which a door read: a part that ends in a period or a space, which Windows
 * drops and Node keeps, so that `<folder>\State.\file` is Windows'
 * `<folder>\State\file` and Node's `<folder>\State.\file`. The two are
 * compared in the extended form, `\\.\` read as `\\?\`, without the
 * separators at their end and in one letter case. Reads text and opens
 * nothing.
 */
const refuseAnotherEntry = Effect.fn("Storage.refuseAnotherEntry")(function*(path: string, judged: string) {
  const opened = openedByNode(path)
  return comparableName(opened) === comparableName(judged) ? undefined : yield* new StorageUnavailable({
    path,
    reason: `Windows reads it as ${judged}, and Node, which resolves it, as ${opened}, another entry: name it as `
      + "Windows reads it, without a period or a space at the end of a part"
  })
})

/** A path as Windows reads it, in the extended form, with the root of its drive or share (`windowsNameOf`). */
type WindowsName = Extract<NameToOpen, { readonly _tag: "Open" }>

/**
 * On Windows, `path` as Windows reads it, in the extended form, with the root
 * of its drive or share, by `rule`, a folder's (`folderNameOf`) unless a
 * caller gives a file's (`nameOf`), which also refuses a separator at the
 * end, once it is held to how Windows reads it and Node opens it
 * (`refusedByReading`), so that a pipe's name is refused as one; reads text
 * and opens nothing. Each door makes this reading once and passes the result
 * on to its checks and its walks. Within it Windows is asked for the path's
 * full path twice, by the rule on its and Node's readings and by `rule`, and
 * each `realpath` after it still holds what it opens (`realPathOf`).
 * Elsewhere `undefined`.
 */
const windowsNameOf = Effect.fn("Storage.windowsNameOf")(function*(
  path: string,
  rule: (path: string, windows: WindowsReading) => NameToOpen = folderNameOf
) {
  if (!onWindows) return undefined
  const windows = yield* windowsReading(path)
  yield* refusedByReading(path, windows)
  const named = yield* Effect.try({
    try: () => rule(path, windows),
    catch: (cause) =>
      new StorageUnavailable({ path, reason: `reading the full path Windows reads it as failed: ${String(cause)}` })
  })
  // `refusedByReading` holds the same rule and refuses first; refused here too, failing closed.
  return named._tag === "Refused" ? yield* new StorageUnavailable({ path, reason: named.reason }) : named
})

/**
 * On Windows, refuses `path`, a file a setting names that `xrio` runs or
 * reads, the browser's or the location database's, before anything resolves
 * it, where the resolve would meet a link or a junction at its end: given
 * `named`, its reading as Windows reads a file's path, which its door read
 * (`windowsNameOf` by `nameOf`) and which refuses a separator at its end,
 * since through a share Windows opens a file by such a name, and held to
 * Node's reading of it naming the same entry (`refuseAnotherEntry`), the
 * nearest entry of its path that
 * is there, from its own name up, read as itself from one handle, must be
 * no link or junction, since the resolve would follow one by its name to a
 * place not read first, and a link to a pipe's name connects as the name
 * does. Unlike a folder of `xrio`'s own (`refuseAtDoor`), the folder that
 * holds it is not judged: a browser's is often one the system's installer
 * may change, as one under `Program Files` is, and an account that may
 * change it may replace the file itself, which `xrio` runs or reads, though
 * it could also put a link in place between this read and the resolve. A
 * link or a junction above that entry is opened as a folder, which a pipe is
 * not. Elsewhere, where `named` is `undefined`, nothing is refused here.
 */
const refuseLinkAtEnd = Effect.fn("Storage.refuseLinkAtEnd")(function*(path: string, named: WindowsName | undefined) {
  if (named === undefined) return undefined
  yield* refuseAnotherEntry(path, named.name)
  const end = WindowsPaths.withoutEndingSeparators(named.name)
  for (
    let at = end;
    !WindowsPaths.isRoot(at, named.root);
    at = WindowsPaths.folderAbove(at, named.root) ?? named.root
  ) {
    const entry = at
    const read = yield* readEntry(entry).pipe(
      Effect.mapError((unread) =>
        new StorageUnavailable({
          path,
          reason: `${entry === end ? "it" : `${entry}, a part of it,`} cannot be read: ${unread.reason}`
        })
      )
    )
    if (read === undefined) continue
    if (!read.reparsePoint) return undefined
    return yield* new StorageUnavailable({
      path,
      reason: entry === end
        ? linkAtEnd("it is a link or a junction", "name what it leads to")
        : linkAtEnd(
          `${entry}, the nearest part of it that is there, is a link or a junction`,
          "name the path through what it leads to"
        )
    })
  }
  return undefined
})

/**
 * On Windows, refuses `path`, a state directory or a browser directory as
 * given, before anything resolves it, unless no other account can change
 * what the resolve opens at its end, which it opens by its name again. The
 * door follows no link, so that it has one rule to hold and nothing further
 * on:
 *
 * - the path is held to how Windows reads it and Node opens it
 *   (`refusedByReading`), so that a pipe's name is refused as one, in
 *   `named`, its reading, which its caller read (`windowsNameOf`), and to
 *   Node's reading of it naming the same entry (`refuseAnotherEntry`);
 * - the folder that holds it, the one above Windows' reading of it
 *   (`folderNameOf`), not above its text, so that the folder that holds
 *   `<folder>\state\.` is `<folder>`, or, where that is not there yet, the
 *   nearest folder above it that is, must be no link or junction, and let
 *   no account but this user, the system and the administrators add, rename
 *   or delete what it holds, nor be owned by another, by its owner and access
 *   list read from one handle (`judgeParent`);
 * - the entry at the path's end, where it is there, must be no link or
 *   junction, read as itself from one handle, since the resolve would follow
 *   it to a place the door did not read.
 *
 * A link or a junction at either is refused, saying to name the folder it
 * leads to. Each is read, and named in a refusal, in the extended form, which
 * Windows opens as written. A link or a junction above the folder that holds
 * the path is still followed by the resolve, and no folder above that one is
 * read, as `openStateDirectory` says. Elsewhere, where `named` is
 * `undefined`, nothing is refused here.
 */
const refuseAtDoor = Effect.fn("Storage.refuseAtDoor")(function*(path: string, named: WindowsName | undefined) {
  if (named === undefined) return undefined
  yield* refuseAnotherEntry(path, named.name)
  // The entry at the path's end, by its name without the separators a folder's name may end with. A drive's or a
  // share's root, which no folder holds and which is no link, has nothing to read.
  const end = WindowsPaths.withoutEndingSeparators(named.name)
  if (WindowsPaths.isRoot(end, named.root)) return undefined
  let holder = WindowsPaths.folderAbove(named.name, named.root)
  while (holder !== undefined) {
    const at = holder
    const read = yield* readEntry(at).pipe(
      Effect.mapError((unread) =>
        new StorageUnavailable({ path, reason: `the folder it is in, ${at}, cannot be read: ${unread.reason}` })
      )
    )
    if (read !== undefined) {
      if (read.reparsePoint) {
        return yield* new StorageUnavailable({
          path,
          reason: `the folder it is in, ${at}, is a link or a junction, so the folder that holds it is the one it `
            + "leads to, which is not read before the path is resolved: name the path through the folder it leads to"
        })
      }
      yield* judgeParent(at, path, read)
      break
    }
    holder = WindowsPaths.folderAbove(at, named.root)
  }
  if (holder === undefined) return yield* new StorageUnavailable({ path, reason: "no folder above it is there" })
  const found = yield* readEntry(end).pipe(
    Effect.mapError((unread) => new StorageUnavailable({ path, reason: `it cannot be read: ${unread.reason}` }))
  )
  return found?.reparsePoint === true
    ? yield* new StorageUnavailable({
      path,
      reason: linkAtEnd("it is a link or a junction", "name the folder it leads to")
    })
    : undefined
})

/**
 * On Windows, refuses `resolved`, a path as the system resolves it, by the
 * name of its first part that ends in a period or a space
 * (`AccessList.readAsAnotherName`), before any list or owner is read: a
 * junction may lead to such a folder, and the system's resolution keeps the
 * name as it is; its list and its owner are read by the extended path, which
 * reaches the folder as named, but what the Engine then writes there, its
 * database among it, is opened by an ordinary path, which reaches the folder
 * of the name without it, so that the folder judged would not be the folder
 * used. Elsewhere a name is read as it is written.
 */
const refuseAnotherName = Effect.fn("Storage.refuseAnotherName")(function*(resolved: string) {
  if (!onWindows) return undefined
  const part = resolved.slice(win32.parse(resolved).root.length).split(win32.sep).find(AccessList.readAsAnotherName)
  return part === undefined ? undefined : yield* anotherName(resolved, part)
})

/**
 * The refusal of `path` for `part`, one of its parts, whose name ends in a
 * period or a space (`refuseAnotherName`, `openOnWindows`).
 */
const anotherName = (path: string, part: string) =>
  new StorageUnavailable({
    path,
    reason: `its part ${JSON.stringify(part)} ends in a period or a space, which Windows drops from a name it reads by `
      + "an ordinary path, so that its access list could be read of another folder: name a folder whose path has no "
      + "such part"
  })

/**
 * `openStateDirectory` on Windows. The folder it is in must be owned by this
 * user, the system or the administrators, and let no other account add,
 * rename or delete what it holds (`refuseSharedParent`), or the folder is
 * refused before anything is made or changed, and so is a path any part of
 * which, as the system resolves it, ends in a period or a space, by that
 * part's name, before any list or owner is read (`refuseAnotherName`), and
 * one with a part still missing that ends so, as written, by its name,
 * before anything is made (`anotherName`), as is a path in the extended form
 * with a `.` or `..` part (`dotInExtended`). Each missing part of the path
 * is made, from the top down, private in the call that makes it
 * (`AccessList.makePrivateFolder`), each in a folder that lets no other
 * account change what it holds; a part that appears meanwhile is taken as
 * one that was there before. A part that reads as missing but is a link or
 * a junction, which came since the door read the path, is refused, naming
 * it, and not followed. A folder that was there is then used
 * only where it is private already, with all it holds
 * (`AccessList.requirePrivate`), and owned by this user, the system or the
 * administrators (`checkOwnFolder`); otherwise it is refused and left as it
 * is. `refuseShared` asks nothing more here: a folder not private is refused
 * whether it is asked or not.
 */
const openOnWindows = Effect.fn("Storage.openOnWindows")(function*(
  directory: string,
  options: StateDirectoryOptions
) {
  const paths = yield* Path.Path
  const named = yield* windowsNameOf(directory)
  yield* refuseAtDoor(directory, named)
  for (;;) {
    // Refused for a `..` among the parts still missing.
    const { missing, resolved: reached } = yield* existingPart(directory, named?.root)
    const [next] = missing
    if (next === undefined) break
    // Made by an ordinary path, which drops such an end, a part would be made under another name, and found missing
    // by its own again and again.
    const unmade = missing.find(AccessList.readAsAnotherName)
    if (unmade !== undefined) return yield* anotherName(directory, unmade)
    yield* refuseAnotherName(reached)
    yield* refuseSharedParent(reached, directory)
    const part = paths.join(reached, next)
    // The door found no link at the path's end, and the folder that holds it lets no other account change it, so a
    // link here came since by this user's or the system's hand; it is refused, naming it, and not followed.
    if ((yield* missingPartAt(part))._tag === "Appeared") {
      return yield* new StorageUnavailable({ path: part, reason: linkAppeared(part) })
    }
    const placed = yield* makePrivateFolder(part).pipe(Effect.mapError(fromAccessList))
    // An entry that appeared meanwhile is taken as one there before, once it resolves; one that does not is refused.
    if (!placed && (yield* realPathOf(part)) === undefined) {
      return yield* new StorageUnavailable({
        path: part,
        reason: "an entry appeared there that the system cannot resolve: remove it, or name another folder"
      })
    }
  }
  const resolved = yield* realPathOf(directory)
  if (resolved === undefined) {
    return yield* new StorageUnavailable({ path: directory, reason: "it was gone once created" })
  }
  yield* refuseAnotherName(resolved)
  yield* refuseSharedParent(paths.dirname(resolved), resolved)
  const own = yield* checkOwnFolder(resolved, options)
  if (own === undefined) return yield* new StorageUnavailable({ path: resolved, reason: "it was gone once resolved" })
  // The list read with its owner, from one handle.
  yield* AccessList.requirePrivate(resolved, own.list, readEntry).pipe(Effect.mapError(fromAccessList))
  return resolved
})

/**
 * Refuses `resolved`, a folder of mode `mode`, when other users may write in
 * it by its mode. On Windows, where the mode says nothing of who may, a
 * folder not private is refused whether this is asked or not
 * (`refuseNotPrivate`, `AccessList.requirePrivate`).
 */
const refuseShared = Effect.fn("Storage.refuseShared")(function*(resolved: string, mode: number) {
  if (onWindows || (mode & 0o022) === 0) return undefined
  return yield* new StorageUnavailable({
    path: resolved,
    reason: "other users may write in it, so what it holds may not be this user's: make it writable by this user alone"
  })
})

/**
 * On Windows, refuses `resolved`, a folder found and not opened, when the
 * folder it is in lets another account add, rename or delete what it holds
 * (`refuseSharedParent`), as `openStateDirectory` refuses it: that account
 * could have put the folder there, or one of its own in its place.
 * Elsewhere its owner, checked already, says whose it is.
 */
const refuseSharedParentOnWindows = Effect.fn("Storage.refuseSharedParentOnWindows")(function*(resolved: string) {
  return onWindows ? yield* refuseSharedParent(win32.dirname(resolved), resolved) : undefined
})

/**
 * On Windows, refuses `resolved`, a folder found and not opened, unless its
 * own access list is the one private form, as an Engine's open refuses it,
 * with the same reason (`AccessList.refusalOf`): there no user id says whose
 * it is, and its list is what keeps others from reading it, changing it, or
 * putting a file of theirs in place of one it holds. A look reads the
 * folder's own list alone, not what it holds, which an Engine's open walks
 * too, so a look may take a folder whose entries an open refuses. `list` is
 * the one read with its owner (`checkOwnFolder`), and none elsewhere, where
 * its owner, checked already, says whose it is.
 */
const refuseNotPrivate = Effect.fn("Storage.refuseNotPrivate")(function*(
  resolved: string,
  list: AccessList.AccessList | undefined
) {
  if (list === undefined) return undefined
  const user = yield* AccessList.user.pipe(Effect.mapError(fromAccessList))
  const refusal = AccessList.refusalOf(list, user)
  return refusal === undefined ? undefined : yield* new StorageUnavailable({ path: resolved, reason: refusal })
})

/**
 * Refuses `resolved`, a path as the system resolves it, unless it is a
 * folder this user owns (`StateDirectoryOptions.owner`), as
 * `openStateDirectory`, `findOwnFolder` and `findStateDirectory` check it,
 * and gives its mode, with, on Windows, its access list. There, where the
 * system gives no user id, its kind, its owner and its list are read from
 * one handle on it (`readEntry`), so that the list a caller
 * judges is the one of the folder whose owner was judged; its owner must be
 * this user, the system or the administrators (`AccessList.ownerProblemOf`),
 * and a folder another account owns is refused and left as it is. Gives
 * `undefined` for a folder gone since it was resolved.
 */
const checkOwnFolder = Effect.fn("Storage.checkOwnFolder")(function*(
  resolved: string,
  options: StateDirectoryOptions
) {
  if (onWindows) {
    const { read, user } = yield* Effect.all({ read: readEntry(resolved), user: AccessList.user }).pipe(
      Effect.mapError(fromAccessList)
    )
    if (read === undefined) return undefined
    if (read.kind !== "Folder") return yield* new StorageUnavailable({ path: resolved, reason: "it is not a folder" })
    const problem = AccessList.ownerProblemOf(read.owner, user)
    return problem === undefined ? { mode: 0, list: read.list } : yield* new StorageUnavailable({
      path: resolved,
      reason: `${problem}, so what the Engine keeps there would not be private, and xrio leaves it as it is: name a `
        + "folder of this user's own"
    })
  }
  const fileSystem = yield* FileSystem.FileSystem
  const found = yield* fileSystem.stat(resolved).pipe(
    Effect.map(Option.some),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(Option.none<FileSystem.File.Info>())),
    Effect.mapError(unavailable(resolved))
  )
  if (Option.isNone(found)) return undefined
  const info = found.value
  if (info.type !== "Directory") return yield* new StorageUnavailable({ path: resolved, reason: "it is not a folder" })
  const owner = options.owner ?? process.geteuid?.()
  if (owner !== undefined && Option.isSome(info.uid) && info.uid.value !== owner) {
    return yield* new StorageUnavailable({
      path: resolved,
      reason:
        `it belongs to another user (uid ${info.uid.value}), not to this one (uid ${owner}), so what the Engine keeps `
        + "there would not be private: name a folder of this user's own"
    })
  }
  return { mode: info.mode, list: undefined }
})

/**
 * `directory` as the system resolves it, as `openStateDirectory` resolves
 * it, when it exists, without creating it or changing its permissions:
 * refused unless it is a folder this user owns that no other user may write
 * in, so that what it holds was put there by this user, and on Windows
 * unless Windows reads it, and Node opens it, as a folder on a drive or a
 * share, and neither it nor the folder it is in is a link or a junction,
 * before anything opens it (`refuseAtDoor`), no part of its path ends in a
 * period or a space (`refuseAnotherName`), the folder it is in lets no other
 * account change what it holds (`refuseSharedParentOnWindows`) and its
 * access list makes it private (`refuseNotPrivate`). None when it is
 * missing. For a folder whose files
 * `xrio` runs, as the browser directory's.
 */
export const findOwnFolder = Effect.fn("Storage.findOwnFolder")(function*(
  directory: string,
  options: StateDirectoryOptions = {}
) {
  yield* refuseAtDoor(directory, yield* windowsNameOf(directory))
  const resolved = yield* realPathOf(directory)
  if (resolved === undefined) return Option.none<string>()
  yield* refuseAnotherName(resolved)
  const own = yield* checkOwnFolder(resolved, options)
  if (own === undefined) return Option.none<string>()
  yield* refuseSharedParentOnWindows(resolved)
  yield* refuseShared(resolved, own.mode)
  yield* refuseNotPrivate(resolved, own.list)
  return Option.some(resolved)
})

/**
 * `directory` as `openStateDirectory` resolves it, if it is there, for what
 * only looks in a state directory, such as `xrio status`: read as the system
 * reads it and checked as `openStateDirectory` checks it, an entry that is
 * not a folder and a folder another user owns refused, and on Windows one
 * that Windows does not read, or Node would not open, as a folder on a drive
 * or a share, or that or whose folder is a link or a junction, before
 * anything opens it (`refuseAtDoor`), one a part of whose path ends in a
 * period or a space (`refuseAnotherName`), one in a
 * folder that lets another account change what it holds
 * (`refuseSharedParentOnWindows`) or one its access list does not make
 * private (`refuseNotPrivate`), but neither created nor its permissions
 * changed. Gives `undefined` when there is no folder there, which no Engine
 * can hold, one gone between its resolving and its check among them.
 */
export const findStateDirectory = Effect.fn("Storage.findStateDirectory")(function*(
  directory: string,
  options: StateDirectoryOptions = {}
) {
  yield* refuseAtDoor(directory, yield* windowsNameOf(directory))
  const resolved = yield* realPathOf(directory)
  if (resolved === undefined) return undefined
  yield* refuseAnotherName(resolved)
  const own = yield* checkOwnFolder(resolved, options)
  if (own === undefined) return undefined
  yield* refuseSharedParentOnWindows(resolved)
  if (options.refuseShared === true) yield* refuseShared(resolved, own.mode)
  yield* refuseNotPrivate(resolved, own.list)
  return resolved
})

/**
 * The state directory as Storage opened it (`openStateDirectory`): the one
 * path, as the system resolves it, of its database, which the Engine's
 * cache, its measure of free space and whatever else keeps a file there,
 * such as the key file of `xrio serve`, take too.
 */
export class StateDirectory extends Context.Service<StateDirectory, {
  readonly path: string
}>()("xrio/engine/StateDirectory") {}

const prepare = Effect.fn("Storage.prepare")(function*(given: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* openStateDirectory(given)
  const file = path.join(directory, databaseFile)
  // Created before SQLite opens it, so it is never readable by others, even
  // for a moment. SQLite gives its journal files the database's permissions.
  yield* fileSystem.writeFile(file, new Uint8Array(), { flag: "a", mode: privateFile }).pipe(
    Effect.andThen(restrictFile(fileSystem, file)),
    Effect.mapError(unavailable(file))
  )
  return { directory, file }
})

/**
 * Storage in `directory`, the state directory, which it opens once, as
 * `openStateDirectory` does, with the database in `engine.db` there, and
 * gives the path it opened as `StateDirectory`. The folder and `engine.db`
 * are made readable and writable by this user only. A row removed from it is
 * overwritten with zeros in `engine.db`, and leaves its write-ahead log
 * within about a minute while the database is open, later while another
 * connection keeps a checkpoint from finishing, or as the last connection to
 * it closes; after an Engine stops without closing it, when it next opens.
 * What the file system or the disk keeps of earlier copies of the files is
 * beyond it. Closing the Layer closes the database.
 *
 * The database's schema is that of `steps`, the Engine's own unless a test
 * of the schema gives others, such as those of a newer Engine. Once another
 * Engine on the state directory has brought the database past them, every
 * statement is refused with `NewerDatabase` (`checkedConnection`).
 */
export const layer = (
  directory: string,
  steps: ReadonlyArray<Migration> = migrations
): Layer.Layer<Storage | StateDirectory, StorageUnavailable | MigrationFailed, FileSystem.FileSystem | Path.Path> =>
  Layer.unwrap(Effect.map(prepare(directory), (opened) =>
    Layer.merge(
      Layer.effect(Storage, connect(opened.file, steps)),
      Layer.succeed(StateDirectory, StateDirectory.of({ path: opened.directory }))
    )))

/** Storage in a new database in memory, gone when the Layer closes: for tests of the features that use it. */
export const layerMemory: Layer.Layer<Storage, StorageUnavailable | MigrationFailed> = Layer.effect(
  Storage,
  connectMemory(migrations)
)
