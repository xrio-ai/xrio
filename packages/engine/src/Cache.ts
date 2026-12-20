// SPDX-License-Identifier: AGPL-3.0-only
import { Cause, Clock, Context, Duration, Effect, FileSystem, Layer, Option, Path, Result, Schema } from "effect"
import { SqlError } from "effect/sql/SqlError"
import type * as Statement from "effect/sql/Statement"
import { createHash, randomUUID } from "node:crypto"
import { defaultCacheRetentionMs, type FetchRequest, FetchResponse, MaxAgeMs } from "xrio-contract"
import type * as Stopwatch from "./Stopwatch.ts"
import {
  defaultBlockBytes,
  type Floor,
  holds,
  makePrivateDirectory,
  privateFile,
  reasonOf,
  type Room,
  Storage,
  untilNewer,
  writtenBytesOfFile,
  writtenBytesOfIndexRow,
  writtenBytesOfMovedRows,
  writtenBytesOfValue
} from "./Storage.ts"

/** The cache's settings cannot be used. */
export class InvalidCacheSettings extends Schema.TaggedError<InvalidCacheSettings>()("InvalidCacheSettings", {
  reason: Schema.String
}) {}

/** The cache could not be read or written: its index or one of its files. */
export class CacheUnavailable extends Schema.TaggedError<CacheUnavailable>()("CacheUnavailable", {
  reason: Schema.String
}) {}

/** The cache's settings, as the Engine takes them. */
export interface CacheSettings {
  /**
   * The maximum age, in milliseconds, of a request that names none: 0 unless
   * given, which takes nothing from the cache and adds nothing new to it,
   * its `ok` result kept only in place of one cached for the same request.
   */
  readonly maxAgeMs?: number
  /**
   * How long, in milliseconds, a result is kept once it is cached: 7 days
   * unless given (`defaultCacheRetentionMs`), at most a century, and never
   * less than `maxAgeMs`. Each result keeps the time it was given as it was
   * cached, but an Engine given this setting removes a result sooner, once
   * it is older than this Engine's own time, whoever cached it: only the
   * Engine reads what the cache keeps, and a user who shortens this setting
   * expects older pages gone, not kept for the time they were given. Left
   * out, the default lowers nothing, and neither does a shorter `maxAgeMs`,
   * which says how old a result a request takes, not how long results are
   * kept, so that one command does not remove what another kept on request.
   */
  readonly keepCachedForMs?: number
  /**
   * The Engine's own settings that change what a Fetch returns, as text,
   * such as the private destinations it allows and how its Sessions leave.
   * A result kept under other settings is never taken, so that a page the
   * Engine's Guard no longer lets through, for one, is not returned.
   */
  readonly partition?: string
  /**
   * The free space the Engine keeps on its state directory's disk, and how
   * to read the room there: a result whose file, in whole blocks, and row in
   * the index would leave the room under it, once the job items running
   * have written the most their outcomes may and the other files this
   * Engine, and only this one, is writing have been written, is not kept,
   * with a warning, and its Fetch returns it all the same.
   * A cache's file is outside the database, so only the file system's free
   * space holds it, and the database's free pages count for none of the
   * floor. Without it, every result is kept.
   */
  readonly floor?: Floor
}

// The bytes of a row of the cache's index besides its key: the times it was
// kept and is to be removed, and the row's header.
const indexRowBytes = 32

// What a transaction of the cache's ended with, as a failure of the cache's:
// a rollback that fails, which the SQL client gives as a defect, and the
// failures it gives as defects beside it, the cache's own refusal among
// them, are failures of the cache's like any other, never of the Fetch. An
// interruption, or a defect of another kind, stays as it was.
const asCacheFailure = (cause: Cause.Cause<CacheUnavailable | SqlError>) => {
  for (const reason of cause.reasons) {
    const value = Cause.isFailReason(reason) ? reason.error : Cause.isDieReason(reason) ? reason.defect : undefined
    if (value instanceof CacheUnavailable) return Effect.fail(value)
    if (value instanceof SqlError) return Effect.fail(unavailable(value))
  }
  return Effect.failCause(cause)
}

/** What a Fetch is, for the cache: its id, and how long it has taken so far. */
export interface CacheFetch {
  readonly requestId: string
  readonly elapsed: Stopwatch.Elapsed
}

/**
 * The results of earlier Fetches, kept for requests that allow a maximum age
 * above 0, for as long as the settings keep them, each replaced by a later
 * fresh read of the same request whose Verdict is `ok`. Each result is a file in
 * the state directory's `cache` folder, and the index of what is kept, by
 * request, is in Storage.
 */
export class Cache extends Context.Service<Cache, {
  /**
   * The result of `request`: the one cached for the same request, if the
   * request allows a maximum age and it is no older, and otherwise `live`'s,
   * which is then cached if its Verdict is `ok` and the request allows a
   * maximum age, or, for a request that allows none, a fresh read, in place
   * of a result cached for the same request (`replaceKept`). A cached result
   * has `meta.cached` and `meta.ageMs`, this Fetch's
   * id and time, and no cost. A cache that cannot be read or written leaves
   * the result to `live`, with a warning, so that it never fails a Fetch.
   */
  readonly through: <E, R>(
    request: FetchRequest,
    fetch: CacheFetch,
    live: Effect.Effect<FetchResponse, E, R>
  ) => Effect.Effect<FetchResponse, E, R>
}>()("xrio/engine/Cache") {}

/**
 * What makes two requests the same for the cache, as the contract documents
 * on `FetchRequest.maxAgeMs`: a digest of each field of the request that
 * changes what a Fetch returns, and of the Engine's own such settings,
 * `partition`. The first element numbers this choice and the format of the
 * result kept under it, so that changing either later leaves the entries of
 * the old one unread rather than misread: 10 since the Engine acts on a
 * request's `humanize`, so that no result kept while it did not, its input sent
 * at once, is taken for one sent at a person's pace; 9 before since a request's
 * `humanize` counts; 8 before since a page's Screenshot is bounded
 * (`maxScreenshotLength`), so that a result kept before, whose Screenshot may
 * pass the bound, is never served; 7 before since a request in `auto` starts an
 * attempt in `http` only when it says so (`httpInAuto`); 6 before since a
 * page's Formats are bounded (`maxFormatsLength`), likewise; 5 before since a
 * result may carry a Screenshot, which a request's key names, and 4 before that
 * since a request's actions count. Whether a block carries its page
 * (`blockedPage`) does not count, since a block is never kept.
 */
export const keyOf = (request: FetchRequest, partition = ""): string =>
  createHash("sha256").update(JSON.stringify([
    10,
    partition,
    new URL(request.url).href,
    request.formats.toSorted(),
    request.fullPage,
    request.mode,
    request.httpInAuto,
    request.waitFor ?? null,
    request.actions ?? null,
    request.humanize,
    request.country ?? null,
    request.persona?.os ?? null,
    // Left out, the referer is the default page; `null` is none.
    request.referer === undefined ? { default: true } : request.referer && new URL(request.referer).href,
    request.screenshot === undefined ? null : { area: request.screenshot.area }
  ])).digest("hex")

/** A cached result, as its file holds it. */
const Entry = Schema.Struct({ storedAt: Schema.Int, response: FetchResponse })
const EntryJson = Schema.fromJsonString(Entry)

const StoredAt = Schema.Array(Schema.Struct({ stored_at: Schema.Int }))
const Stored = Schema.Array(Schema.Struct({ stored_at: Schema.Int, expires_at: Schema.Int }))
const Scanned = Schema.Array(Schema.Struct({ key: Schema.String, time: Schema.Int, stored: Schema.Int }))
const Keys = Schema.Array(Schema.Struct({ key: Schema.String }))
const RowIds = Schema.Array(Schema.Struct({ id: Schema.Int }))

/** The folder of the state directory that holds the cached results. */
export const cacheFolder = "cache"

// The longest a result is kept: a century, which keeps the time it is
// removed, when it was kept plus this, well inside what a date can hold.
const maxKeepCachedForMs = 100 * 365 * 24 * 60 * 60 * 1_000

/**
 * How long a cached result is kept, for the time to keep results,
 * `keepCachedForMs`, and the maximum age a request takes by default,
 * `maxAgeMs`: the longer, so that this Engine never removes a result its own
 * maximum age allows before it is that old; another with a shorter setting
 * may. The sum with a time stored stays an integer a number holds exactly.
 */
export const retentionOf = (keepCachedForMs: number, maxAgeMs: number): number => Math.max(keepCachedForMs, maxAgeMs)

/**
 * How long, in milliseconds, a cached result is kept before it is removed
 * (`CacheSettings.keepCachedForMs`): a whole number from 0 to a century.
 */
export const KeepCachedForMs = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxKeepCachedForMs }))

/**
 * How often the cache removes the results it no longer keeps, beside once
 * as it opens. A result past its time is never taken in between, so this
 * bounds only how long its file outlives it.
 */
const removeEvery = Duration.hours(1)

/**
 * How many results one step of a pass takes from the index, to lower their
 * times or to remove them: SQLite runs a statement without yielding, so a
 * pass over many results holds the Engine's thread for one step at a time.
 */
const passBatch = 500

/**
 * How long a write may take before what it is making may be removed: far
 * longer than any write takes, so that one in progress, in this Engine or
 * in another on the same state directory, keeps its row and its unfinished
 * file. A write stalled longer may lose its row or its unfinished file, and
 * then keeps nothing, or a file no row names, which a later pass removes.
 */
const writeTimeLimitMs = 60 * 60 * 1_000

/** The end of a result's file's name: `<key>.json`. */
const resultSuffix = ".json"

/** The end of the name a write gives its file until it is complete: `<key>.json.<id>.partial`. */
const unfinishedSuffix = ".partial"

// What the cache logs as each removal ends, with how many results and stray
// files it removed.
const removedMessage = "The cache removed what it no longer keeps"

const unavailable = (error: { readonly message: string }) => new CacheUnavailable({ reason: reasonOf(error) })

// The cache never fails a Fetch: what it cannot do, it says and leaves to the live load.
const warn = (message: string) => (error: CacheUnavailable) =>
  Effect.logWarning(message).pipe(Effect.annotateLogs({ reason: error.reason }))

/**
 * The cache in `directory`, the state directory, with its index in Storage.
 * Its `cache` folder is created, readable by this user only, when it first
 * keeps a result, so that a folder it cannot use stops no Engine.
 */
export const make = Effect.fn("Cache.make")(function*(directory: string, settings: CacheSettings = {}) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { sql, newer } = yield* Storage
  const defaultMaxAgeMs = yield* Schema.decodeEffect(MaxAgeMs)(settings.maxAgeMs ?? 0).pipe(
    Effect.mapError((error) => new InvalidCacheSettings({ reason: `maxAgeMs: ${error.message}` }))
  )
  const keepCachedForMs = yield* Schema.decodeEffect(KeepCachedForMs)(
    settings.keepCachedForMs ?? defaultCacheRetentionMs
  ).pipe(
    Effect.mapError((error) => new InvalidCacheSettings({ reason: `keepCachedForMs: ${error.message}` }))
  )
  const retentionMs = retentionOf(keepCachedForMs, defaultMaxAgeMs)
  // This Engine's time to keep results, when it was given one: then it
  // takes no result older, whoever cached it, and lowers any longer time
  // to it. Left at the default, it does neither.
  const givenRetentionMs = settings.keepCachedForMs === undefined ? undefined : retentionMs
  const expiresAtFor = (storedAt: number) => Math.min(storedAt + retentionMs, Number.MAX_SAFE_INTEGER)
  const folder = path.join(directory, cacheFolder)
  const fileOf = (key: string) => path.join(folder, `${key}${resultSuffix}`)

  // The condition that leaves out, at `now`, a row stored longer ago than this Engine's time to keep results, when it
  // was given one, which applies at once, before a pass lowers the row's time.
  const withinOwnTime = (now: number) =>
    givenRetentionMs === undefined ? sql.literal("") : sql`AND stored_at > ${now - givenRetentionMs}`

  /**
   * The result kept for `key`, with its age, if it is no older than
   * `maxAgeMs` once its file has been read and has not expired, by its own
   * time or, when this Engine was given a time to keep results, by that
   * time, which applies at once, before a pass lowers the row's time. The
   * age comes from the file, which another Fetch may have replaced since the
   * index was read. A file that is missing, as after a crash or once it has
   * been removed, is no result, and so is one older than its row, which a
   * write that failed after indexing its result left, or one that renamed
   * its file into place after a later write had: the row's time to be
   * removed is not that file's.
   */
  const lookup = Effect.fn("Cache.lookup")(function*(key: string, maxAgeMs: number) {
    const now = yield* Clock.currentTimeMillis
    const rows = yield* sql`SELECT stored_at FROM cache_entries
      WHERE key = ${key} AND stored_at >= ${now - maxAgeMs} AND expires_at > ${now} ${withinOwnTime(now)}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(StoredAt)),
      Effect.mapError(unavailable)
    )
    const [row] = rows
    if (row === undefined) return Option.none()
    const text = yield* fileSystem.readFileString(fileOf(key)).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
      Effect.mapError(unavailable)
    )
    if (Option.isNone(text)) return Option.none()
    const { storedAt, response } = yield* Schema.decodeEffect(EntryJson)(text.value).pipe(
      Effect.mapError((error) => new CacheUnavailable({ reason: `A cached result cannot be read: ${error.message}` }))
    )
    if (storedAt < row.stored_at) return Option.none()
    // Read once the file has been: a result never comes out older than the request allows.
    const readAt = yield* Clock.currentTimeMillis
    const ageMs = Math.max(0, readAt - storedAt)
    return ageMs <= maxAgeMs ? Option.some({ response, ageMs }) : Option.none()
  })

  /**
   * The index's row of the result kept for `key`, its times to be stored and
   * removed, when a request that allows a maximum age could still take it,
   * whatever its age: a row not expired, by its own time or this Engine's,
   * whose file is there and is that row's, as `lookup` reads one. So a row
   * left after the cache's folder was removed to empty it is none.
   */
  const keptRow = Effect.fn("Cache.keptRow")(function*(key: string) {
    const now = yield* Clock.currentTimeMillis
    const [row] = yield* sql`SELECT stored_at, expires_at FROM cache_entries
      WHERE key = ${key} AND expires_at > ${now} ${withinOwnTime(now)}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Stored)),
      Effect.mapError(unavailable)
    )
    if (row === undefined) return Option.none()
    const found = yield* lookup(key, Number.MAX_SAFE_INTEGER)
    return Option.isSome(found) ? Option.some(row) : Option.none()
  })

  // Puts back a row as it was before a replacement stored at `replacedAt` whose file was not written, which indexed its
  // own time first, so that the file still there is read as its row's again (`lookup`), with its own times to be
  // stored and removed. Only while the row is still that replacement's: one another Fetch has indexed since names that
  // Fetch's result, which is kept.
  const restoreRow = Effect.fn("Cache.restoreRow")(
    function*(key: string, row: typeof Stored.Type[number], replacedAt: number) {
      yield* sql`UPDATE cache_entries SET stored_at = ${row.stored_at}, expires_at = ${row.expires_at}
        WHERE key = ${key} AND stored_at = ${replacedAt}`.pipe(Effect.mapError(unavailable))
    }
  )

  // Indexes the result, with the time it is to be removed.
  const indexEntry = (key: string, storedAt: number) =>
    sql`INSERT INTO cache_entries (key, stored_at, expires_at) VALUES (${key}, ${storedAt}, ${expiresAtFor(storedAt)})
      ON CONFLICT (key) DO UPDATE SET stored_at = excluded.stored_at, expires_at = excluded.expires_at`

  // Writes the result's file under a name of its own and renames it.
  const writeFile = Effect.fn("Cache.writeFile")(function*(key: string, text: string) {
    const file = fileOf(key)
    // A new file, so its mode is its permissions, whatever the umask leaves.
    const partial = `${file}.${randomUUID()}${unfinishedSuffix}`
    yield* makePrivateDirectory(folder).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.andThen(fileSystem.writeFileString(partial, text, { mode: privateFile })),
      Effect.andThen(fileSystem.rename(partial, file)),
      Effect.onError(() => fileSystem.remove(partial, { force: true }).pipe(Effect.ignore)),
      Effect.mapError(unavailable)
    )
  })

  // Holds room for a result's file of `bytes`, for `key`, until the scope
  // closes, or fails when it would leave the file system's free space under
  // the floor, once its file's blocks and its row in the index have been
  // written, the job items running have written the most their outcomes
  // may, and the other files this Engine is writing have been written. Run
  // in the transaction that indexes the result, which holds the database's
  // lock, so that no claim or submit decides between the read and the
  // hold; the bytes held are read before the room, so that a file that
  // lands meanwhile is counted twice rather than not at all. The file is
  // outside the database, so the cache counts none of its free pages: the
  // floor it keeps is on the file system alone. Room that cannot be read is
  // no reason to keep nothing, and is logged.
  const roomForFile = Effect.fn("Cache.roomForFile")(function*(key: string, bytes: number) {
    const { floor } = settings
    if (floor === undefined) return undefined
    const indexBytes = writtenBytesOfIndexRow(Buffer.byteLength(key) + indexRowBytes)
    const itemBytes = writtenBytesOfValue(floor.itemBytes)
    let short: Room | undefined
    let fileBytes = writtenBytesOfFile(bytes, defaultBlockBytes)
    // The bytes held are read first, and the room in the decision after them.
    yield* floor.pending.hold((pending) =>
      Effect.option(floor.room).pipe(
        Effect.map((read) => {
          // A room that cannot be read, which its reader logs, keeps the result.
          if (Option.isNone(read)) return fileBytes
          const room = read.value
          fileBytes = writtenBytesOfFile(bytes, room.blockBytes ?? defaultBlockBytes)
          // The cache counts none of the database's free pages: the whole
          // floor is the file system's.
          const fits = holds({ ...room, database: 0 }, floor.bytes, room.running * itemBytes + indexBytes, {
            kept: floor.bytes,
            outside: fileBytes + pending
          })
          if (!fits) short = room
          return fits ? fileBytes : undefined
        })
      )
    )
    return short === undefined
      ? undefined
      : yield* new CacheUnavailable({
        reason: `the disk has ${short.fileSystem} bytes free on its file system, its database's log holding ` +
          `${short.checkpointBytes ?? 0} that may still be copied into its pages, too few to write this ` +
          `result's ${bytes}, in ${fileBytes} of its blocks, and its index's row, and keep the floor of ` +
          `${floor.bytes} the Engine keeps free there, with what the ${short.running} job items running and its ` +
          "other results being written may take"
      })
  })

  /**
   * Keeps `response` as the result for `key`, replacing the one before. It
   * is indexed first, with the time it is to be removed, so that a write
   * that fails or is killed leaves no result's file that no row names: a
   * row whose file is missing or older is no result, and is removed as it
   * expires. Only a write that outlasts its row leaves a result's file no
   * row names, which a later pass removes (`removeStrays`), as it does the
   * unfinished file of a killed write. Its file is written in full under a
   * name of its own and then renamed, so that a reader never sees part of
   * it. Its time to be stored is `storedAt`.
   */
  const store = Effect.fn("Cache.store")(function*(key: string, response: FetchResponse, storedAt: number) {
    const text = yield* Schema.encodeEffect(EntryJson)({ storedAt, response }).pipe(
      Effect.mapError((error) => new CacheUnavailable({ reason: `The result cannot be kept: ${error.message}` }))
    )
    yield* Effect.scoped(Effect.gen(function*() {
      yield* sql.withTransaction(Effect.gen(function*() {
        yield* roomForFile(key, Buffer.byteLength(text))
        yield* indexEntry(key, storedAt)
      })).pipe(
        Effect.catchCause(asCacheFailure),
        // Never runs: `asCacheFailure` leaves no `SqlError` failure. It is
        // there for the type, which still names one.
        Effect.catchTag("SqlError", (error) => Effect.fail(unavailable(error)))
      )
      yield* writeFile(key, text)
    }))
  })

  /** Whether the cache's folder is there, as a folder: without it, no result has a file to remove. */
  const hasFolder = fileSystem.stat(folder).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false))
  )

  /**
   * Removes the results that expired by `now`, a batch at a time: those past
   * their own time, in the order of those times, and then, when this Engine
   * was given a time to keep results, those stored longer ago than that, in the order
   * they were stored. Each file first, then its row, unless another Fetch
   * has kept a result for the same request since, whose row then stays
   * though the pass may have removed its file, so that the next Fetch loads
   * it live. A row indexed within the time a write may take is left, though
   * it has expired, so that only a write that takes longer renames a file
   * into place after its row is gone. A file that cannot be removed keeps
   * its row for the next pass, and the pass goes on past it. Stopped
   * halfway, a pass leaves rows whose files are gone, which are no results
   * and are removed next time, never a result's file without a row. Gives
   * how many results it removed, and the reasons of the files it could not.
   */
  const removeExpired = Effect.fn("Cache.removeExpired")(function*(now: number, withFiles: boolean) {
    const indexedBefore = now - writeTimeLimitMs
    let removed = 0
    const failures: Array<string> = []
    // The keys whose files could not be removed, which a later scan of the
    // same pass leaves for the next pass.
    const failed = new Set<string>()
    // Removes the results `scan` gives, a batch at a time: a scan by an
    // indexed column, `time`, from its cursor, so that each statement reads
    // at most `passBatch` results past their time, in the index's order. A
    // result stored within the time a write may take is passed over here,
    // not in the statement, so that a statement never reads on past many of
    // those to find one it may remove.
    const removeAll = Effect.fn("Cache.removeAll")(function*(
      scan: (after: { readonly time: number; readonly key: string }) => Statement.Fragment,
      past: Statement.Fragment
    ) {
      let after = { time: Number.MIN_SAFE_INTEGER, key: "" }
      while (true) {
        const rows = yield* sql`${scan(after)} LIMIT ${passBatch}`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Scanned))
        )
        const last = rows.at(-1)
        if (last === undefined) return
        after = { time: last.time, key: last.key }
        // The keys whose files are gone.
        const keys: Array<string> = []
        for (const { key, stored } of rows) {
          if (failed.has(key) || stored > indexedBefore) continue
          const gone = withFiles ? yield* Effect.result(fileSystem.remove(fileOf(key), { force: true })) : undefined
          if (gone === undefined || Result.isSuccess(gone)) keys.push(key)
          else {
            failures.push(reasonOf(gone.failure))
            failed.add(key)
          }
        }
        if (keys.length > 0) {
          const deleted = yield* sql`DELETE FROM cache_entries WHERE ${sql.in("key", keys)}
              AND ${past} AND stored_at <= ${indexedBefore} RETURNING key`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Keys))
          )
          removed += deleted.length
        }
        if (rows.length < passBatch) return
        // A batch of results passed over writes nothing, and the next
        // statement would follow at once: the Engine's other work runs
        // between them.
        yield* Effect.yieldNow
      }
    })
    // Past their own time, in the order they expired.
    yield* removeAll(
      (after) =>
        sql`SELECT key, expires_at AS time, stored_at AS stored FROM cache_entries
          WHERE expires_at <= ${now} AND (expires_at, key) > (${after.time}, ${after.key})
          ORDER BY expires_at, key`,
      sql`expires_at <= ${now}`
    )
    // Past this Engine's time to keep results, when it was given one, in
    // the order they were stored, whether or not their own time was lowered.
    if (givenRetentionMs !== undefined) {
      const storedBy = Math.min(now - givenRetentionMs, indexedBefore)
      yield* removeAll(
        (after) =>
          sql`SELECT key, stored_at AS time, stored_at AS stored FROM cache_entries
            WHERE stored_at <= ${storedBy} AND (stored_at, key) > (${after.time}, ${after.key})
            ORDER BY stored_at, key`,
        sql`stored_at <= ${storedBy}`
      )
    }
    return { removed, failures }
  })

  /**
   * Brings each result's time to be removed down to `keptForMs` after it was
   * stored, where it was given a longer one: by an Engine whose time was
   * longer, this one before its setting was lowered, or another on the same
   * state directory. The pass runs it only when this Engine was given a time
   * to keep results (`keepCachedForMs`). It reads which results are longer
   * before it writes, a batch at a time, so that it takes no write lock when
   * it finds none, and holds the thread for one batch at a time when it
   * lowers many. It goes in the order the rows are stored in, not the order
   * of their keys: a key is a digest, so key order jumps across the table,
   * and lowering in that order reads its rows from pages scattered across
   * it. On an Apple M4 Pro, at 100,000 results, in six runs, one statement
   * lowering them all took 61 to 165 ms, which is why the pass works in
   * batches. The look for results to lower, finding none, took 3.4 to 4.4 ms
   * in storage order against 58 to 67 ms in key order. Lowering them all,
   * the longest batch took 4 to 26 ms and the whole 105 to 253 ms in storage
   * order, against 108 to 166 ms and 4.9 to 6.4 seconds in key order. A
   * result kept again meanwhile, which takes its time from the Engine that
   * keeps it, is left as it is unless that time is longer too.
   */
  const shorten = Effect.fn("Cache.shorten")(function*(keptForMs: number) {
    // Where the last batch ended, in the order the rows are stored in.
    let after = 0
    while (true) {
      const rows = yield* sql`SELECT rowid AS id FROM cache_entries
        WHERE rowid > ${after} AND expires_at > stored_at + ${keptForMs}
        ORDER BY rowid LIMIT ${passBatch}`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(RowIds)))
      const last = rows.at(-1)
      if (last === undefined) return "done" as const
      const lowered = yield* sql.withTransaction(Effect.gen(function*() {
        if (!(yield* roomForRows(rows.length))) return false
        yield* sql`UPDATE cache_entries SET expires_at = stored_at + ${keptForMs}
          WHERE ${sql.in("rowid", rows.map(({ id }) => id))} AND expires_at > stored_at + ${keptForMs}`
        return true
      }))
      if (!lowered) return "held" as const
      if (rows.length < passBatch) return "done" as const
      after = last.id
      yield* Effect.yieldNow
    }
  })

  // Whether the file system's free space holds the floor once `rows` rows
  // of the index have been given lower times, their pages lying anywhere
  // in the table and its index (`writtenBytesOfMovedRows`), beside the room
  // the job items running keep and the files being written, as the cache
  // counts a result's room.
  // Read in the transaction that changes them. Room that cannot be read, or
  // no floor, is no reason to wait.
  const roomForRows = Effect.fn("Cache.roomForRows")(function*(rows: number) {
    const { floor } = settings
    if (floor === undefined) return true
    const pending = yield* floor.pending.bytes
    const read = yield* Effect.option(floor.room)
    if (Option.isNone(read)) return true
    const room = read.value
    return holds(
      { ...room, database: 0 },
      floor.bytes,
      room.running * writtenBytesOfValue(floor.itemBytes) + writtenBytesOfMovedRows(rows),
      { kept: floor.bytes, outside: pending }
    )
  })

  /**
   * Removes the files in the cache's folder that no row names, once they are
   * old enough that no write can still be making them: the unfinished files
   * of writes killed partway, and the files of results whose writes outlasted
   * their rows. A file whose row was written before the pass read the index
   * stays. One renamed into place by a write whose row came after may be
   * removed, and then its row stays without it, so that the next Fetch loads
   * it live. Gives how many it removed, and the reasons of the files it could
   * not.
   */
  const removeStrays = Effect.fn("Cache.removeStrays")(function*(now: number) {
    const names = yield* fileSystem.readDirectory(folder).pipe(
      // Removed during the pass.
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed<ReadonlyArray<string>>([]))
    )
    const strayNames = names.filter((name) => name.endsWith(unfinishedSuffix))
    const resultNames = names.filter((name) => name.endsWith(resultSuffix))
    for (let start = 0; start < resultNames.length; start += passBatch) {
      const batch = resultNames.slice(start, start + passBatch).map((name) => name.slice(0, -resultSuffix.length))
      const rows = yield* sql`SELECT key FROM cache_entries WHERE ${sql.in("key", batch)}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Keys))
      )
      const indexed = new Set(rows.map((row) => row.key))
      strayNames.push(...batch.filter((key) => !indexed.has(key)).map((key) => `${key}${resultSuffix}`))
    }
    let removed = 0
    const failures: Array<string> = []
    for (const name of strayNames) {
      const file = path.join(folder, name)
      const outcome = yield* fileSystem.stat(file).pipe(
        Effect.flatMap((info) =>
          Option.exists(info.mtime, (modified) => modified.getTime() <= now - writeTimeLimitMs)
            ? Effect.as(fileSystem.remove(file, { force: true }), true)
            : Effect.succeed(false)
        ),
        // Removed meanwhile, by its write's end or by another Engine.
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
        Effect.result
      )
      if (Result.isFailure(outcome)) failures.push(reasonOf(outcome.failure))
      else if (outcome.success) removed++
    }
    return { removed, failures }
  })

  /**
   * Removes what the cache no longer keeps: the results that have expired,
   * by their own time, or sooner by this Engine's time, when it was given
   * one, and the files no row names. It runs beside the Fetches, which never
   * wait for it, and what it cannot do, it says and tries again next time.
   */
  // Whether the last pass waited for room to lower the times of results
  // kept longer, so that each change is logged once.
  let shortenHeld = false
  const removeStale = Effect.gen(function*() {
    const now = yield* Clock.currentTimeMillis
    const withFiles = yield* hasFolder
    // What expired removed first, by its own time or this Engine's, which
    // frees room and needs no lowering; then the times of those kept longer
    // lowered, for every Engine that reads them, which waits for room.
    const expired = yield* removeExpired(now, withFiles)
    const lowered = givenRetentionMs === undefined ? "done" : yield* shorten(givenRetentionMs)
    if (lowered === "held" && !shortenHeld) {
      yield* Effect.logWarning(
        "The cache waits to lower the time it keeps some results: its disk has too little room for the change"
      )
    }
    shortenHeld = lowered === "held"
    const strays = withFiles ? yield* removeStrays(now) : { removed: 0, failures: [] }
    const failures = [...expired.failures, ...strays.failures]
    if (failures.length > 0) {
      yield* Effect.logWarning("The cache could not remove some of the files it no longer keeps").pipe(
        Effect.annotateLogs({ files: failures.length, reason: failures[0] })
      )
    }
    const results = expired.removed
    const strayFiles = strays.removed
    // Each pass is logged, but one that removed nothing only for debugging.
    yield* Effect.logWithLevel(results + strayFiles > 0 ? "Info" : "Debug")(removedMessage).pipe(
      Effect.annotateLogs({ results, strayFiles })
    )
  }).pipe(
    Effect.mapError(unavailable),
    Effect.catch(warn("The cache could not remove what it no longer keeps")),
    Effect.withSpan("Cache.removeStale")
  )

  /**
   * Keeps `response`, a fresh read of `request`, one that took no cached
   * result, in place of the result kept for the same request, when one is
   * and its Verdict is `ok`: so that the next request that allows a maximum
   * age takes the newer read, not the one it was asked again to replace.
   * Where none is kept, it keeps nothing, so that a caller that never allows
   * a maximum age, as a Search reading its results pages, adds nothing to the
   * cache, though its `ok` read replaces one kept for the same request, and
   * one whose result's file is gone, as after its folder was removed to
   * empty it, keeps nothing either (`keptRow`). A cache that cannot be read says
   * nothing, as for any request that allows no maximum age. A read that
   * cannot be kept in the place found, or whose write is interrupted, as
   * when its client goes away, leaves the older result as it was, its row
   * put back (`restoreRow`), and one that cannot be kept says so.
   *
   * Its limits, which take no lock: two writes of one request in the same
   * instant, a fresh read's among them, leave one of their results or none,
   * never one older than its row says, and an interruption in the instant
   * after the file is in place may cost the result. Either way the next
   * Fetch reads live, or takes one of two results read at the same time.
   */
  const replaceKept = Effect.fn("Cache.replaceKept")(function*(request: FetchRequest, response: FetchResponse) {
    if (response.meta.verdict !== "ok" || retentionMs === 0) return
    const key = keyOf(request, settings.partition)
    const kept = yield* keptRow(key).pipe(Effect.catch(() => Effect.succeedNone))
    if (Option.isNone(kept)) return
    const storedAt = yield* Clock.currentTimeMillis
    yield* store(key, response, storedAt).pipe(
      Effect.onError(() =>
        restoreRow(key, kept.value, storedAt).pipe(
          Effect.catch(warn("The cached result could not be put back after a fresh read failed to replace it"))
        )
      ),
      Effect.catch(warn("The fresh read could not replace the cached result"))
    )
  })

  const through = Effect.fn("Cache.through")(
    function*<E, R>(request: FetchRequest, fetch: CacheFetch, live: Effect.Effect<FetchResponse, E, R>) {
      const maxAgeMs = request.maxAgeMs ?? defaultMaxAgeMs
      if (maxAgeMs === 0) return yield* Effect.tap(live, (response) => replaceKept(request, response))
      const key = keyOf(request, settings.partition)
      const found = yield* lookup(key, maxAgeMs).pipe(
        Effect.catch((error) =>
          Effect.as(warn("The cache could not be read, so the page is loaded live")(error), Option.none())
        )
      )
      if (Option.isSome(found)) {
        const { response, ageMs } = found.value
        const cached: FetchResponse = {
          data: response.data,
          meta: {
            ...response.meta,
            requestId: fetch.requestId,
            cached: true,
            ageMs,
            timingsMs: { total: yield* fetch.elapsed },
            cost: { bytes: 0, browserMs: 0 }
          }
        }
        return cached
      }
      const response = yield* live
      // A result kept for no time could never be taken.
      if (response.meta.verdict === "ok" && retentionMs > 0) {
        yield* store(key, response, yield* Clock.currentTimeMillis).pipe(
          Effect.catch(warn("The result could not be cached"))
        )
      }
      return response
    }
  )

  // Until the Engine stops writing, when every removal would be refused.
  yield* Effect.forkScoped(
    untilNewer(newer, removeStale.pipe(Effect.andThen(Effect.sleep(removeEvery)), Effect.forever))
  )

  return Cache.of({ through })
})

/**
 * The cache in `directory`, the state directory, as a Layer, with `settings`.
 * While it is open, it removes each result once its time to be kept has
 * passed, as it opens and every hour. Removing the state directory's
 * `cache` folder, whether or not the Engine runs, empties the cache and
 * leaves the rest of the Engine's state: the rows that named its files are
 * no results then, and are removed as they expire.
 */
export const layer = (
  directory: string,
  settings: CacheSettings = {}
): Layer.Layer<Cache, InvalidCacheSettings, Storage | FileSystem.FileSystem | Path.Path> =>
  Layer.effect(Cache, make(directory, settings))
