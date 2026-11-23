// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Context, Duration, Effect, FileSystem, Layer, Path, Schema } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as SqlClient from "effect/sql/SqlClient"
import { SqlError } from "effect/sql/SqlError"

/**
 * The Engine's state is out of reach: its directory or database could not be
 * created, made private to the Engine's user, or opened as a SQLite database.
 */
export class StorageUnavailable extends Schema.TaggedError<StorageUnavailable>()("StorageUnavailable", {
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
}>()("xrio/engine/Storage") {}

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
 * SQLite's result code of a statement it refused, as Node's driver gives it:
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

const failed = (reason: string) => new MigrationFailed({ reason })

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
    if (version > steps.length) {
      return yield* failed(`it is at version ${version}, from a newer Engine; this one knows ${steps.length}`)
    }
    for (const [index, step] of steps.entries()) {
      if (index < version) continue
      yield* step.pipe(Effect.mapError((error) => failed(`step ${index + 1} failed: ${reasonOf(error)}`)))
    }
    // A pragma takes no parameters; the version is an integer of ours.
    yield* sql.unsafe(`PRAGMA user_version = ${steps.length}`)
    return steps.length - version
  })).pipe(
    Effect.catchTag("SqlError", (error) => Effect.fail(failed(reasonOf(error))))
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
 * that holds pages is emptied once a minute, from the opening, and SQLite
 * empties it as the last connection to the database closes. Overwriting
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
  const sql = yield* make({ filename }).pipe(
    Effect.mapError(unavailable(filename)),
    Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)
  )
  yield* sql`PRAGMA secure_delete = ON`.pipe(Effect.mapError(unavailable(filename)))
  yield* migrate(steps).pipe(Effect.provideService(SqlClient.SqlClient, sql))
  // A passive checkpoint never waits for another connection, and says how
  // many pages the log holds. Only a log that holds some is truncated: a
  // truncating checkpoint waits for other connections, and even of an empty
  // log it changes the data version every other Engine on the database
  // reads as a commit of another's. Another Engine's open transaction can
  // keep a checkpoint from finishing; the next one tries again.
  const checkpoint = (mode: "PASSIVE" | "TRUNCATE") =>
    sql.unsafe(`PRAGMA wal_checkpoint(${mode})`).pipe(Effect.flatMap(Schema.decodeUnknownEffect(CheckpointRows)))
  const truncate = checkpoint("TRUNCATE").pipe(
    Effect.flatMap(([{ busy }]) =>
      busy === 0
        ? Effect.void
        : Effect.logWarning("Storage could not checkpoint its write-ahead log while another connection used it")
    )
  )
  const checkpointWriteAheadLog = checkpoint("PASSIVE").pipe(
    Effect.flatMap(([{ log }]) => log > 0 ? truncate : Effect.void),
    Effect.catch((error) => Effect.logWarning("Storage could not checkpoint its write-ahead log", error)),
    Effect.withSpan("Storage.checkpointWriteAheadLog")
  )
  yield* Effect.forkScoped(checkpointWriteAheadLog.pipe(Effect.andThen(Effect.sleep(checkpointEvery)), Effect.forever))
  return Storage.of({ sql })
})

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

/**
 * Creates `directory`, with its parents, if it is missing, and makes it
 * readable, writable and searchable by this user only, tightening it if it
 * is looser: the state directory, or a folder of it.
 */
export const makePrivateDirectory = Effect.fn("Storage.makePrivateDirectory")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  yield* fileSystem.makeDirectory(directory, { recursive: true, mode: privateDirectory })
  yield* fileSystem.chmod(directory, privateDirectory)
})

const prepare = Effect.fn("Storage.prepare")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(directory, databaseFile)
  yield* makePrivateDirectory(directory).pipe(Effect.mapError(unavailable(directory)))
  // Created before SQLite opens it, so it is never readable by others, even
  // for a moment. SQLite gives its journal files the database's permissions.
  yield* fileSystem.writeFile(file, new Uint8Array(), { flag: "a", mode: privateFile }).pipe(
    Effect.andThen(fileSystem.chmod(file, privateFile)),
    Effect.mapError(unavailable(file))
  )
  return file
})

/**
 * Storage in `directory`, the state directory, which it creates if needed,
 * with the database in `engine.db`. Both are made readable and writable by
 * this user only. A row removed from it is overwritten with zeros in
 * `engine.db`, and leaves its write-ahead log within about a minute while
 * the database is open, later while another connection keeps a checkpoint
 * from finishing, or as the last connection to it closes; after an Engine
 * stops without closing it, when it next opens. What the file system or
 * the disk keeps of earlier copies of the files is beyond it. Closing the
 * Layer closes the database.
 */
export const layer = (
  directory: string
): Layer.Layer<Storage, StorageUnavailable | MigrationFailed, FileSystem.FileSystem | Path.Path> =>
  Layer.effect(Storage, Effect.flatMap(prepare(directory), (file) => connect(file, migrations)))

/** Storage in a new database in memory, gone when the Layer closes: for tests of the features that use it. */
export const layerMemory: Layer.Layer<Storage, StorageUnavailable | MigrationFailed> = Layer.effect(
  Storage,
  connectMemory(migrations)
)
