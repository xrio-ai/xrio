// SPDX-License-Identifier: AGPL-3.0-only
import { defaultCacheRetentionMs, type FetchRequest, FetchResponse, MaxAgeMs } from "@xrio/contract"
import { Clock, Context, Duration, Effect, FileSystem, Layer, Option, Path, Result, Schema } from "effect"
import { createHash, randomUUID } from "node:crypto"
import type * as Stopwatch from "./Stopwatch.ts"
import { makePrivateDirectory, privateFile, reasonOf, Storage } from "./Storage.ts"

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
   * The maximum age, in milliseconds, of a request that names none: 0, which
   * takes nothing from the cache and puts nothing in it, unless given.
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
}

/** What a Fetch is, for the cache: its id, and how long it has taken so far. */
export interface CacheFetch {
  readonly requestId: string
  readonly elapsed: Stopwatch.Elapsed
}

/**
 * The results of earlier Fetches, kept for requests that allow a maximum age
 * above 0, for as long as the settings keep them. Each result is a file in
 * the state directory's `cache` folder, and the index of what is kept, by
 * request, is in Storage.
 */
export class Cache extends Context.Service<Cache, {
  /**
   * The result of `request`: the one cached for the same request, if the
   * request allows a maximum age and it is no older, and otherwise `live`'s,
   * which is then cached if the request allows a maximum age and its Verdict
   * is `ok`. A cached result has `meta.cached` and `meta.ageMs`, this Fetch's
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
 * the old one unread rather than misread: 7 since a request in `auto` starts
 * an attempt in `http` only when it says so (`httpInAuto`); 6 before since a
 * page's Formats are bounded (`maxFormatsLength`), so that a result kept
 * before, which may pass the bound, is never served; 5 before since a result
 * may carry a Screenshot, which a request's key names, and 4 before that
 * since a request's actions count. Whether a block carries its page
 * (`blockedPage`) does not count, since a block is never kept.
 */
export const keyOf = (request: FetchRequest, partition = ""): string =>
  createHash("sha256").update(JSON.stringify([
    7,
    partition,
    new URL(request.url).href,
    request.formats.toSorted(),
    request.fullPage,
    request.mode,
    request.httpInAuto,
    request.waitFor ?? null,
    request.actions ?? null,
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
const Expired = Schema.Array(Schema.Struct({ key: Schema.String, expires_at: Schema.Int }))
const Keys = Schema.Array(Schema.Struct({ key: Schema.String }))
const RowIds = Schema.Array(Schema.Struct({ id: Schema.Int }))

/** The folder of the state directory that holds the cached results. */
export const cacheFolder = "cache"

// The longest a result is kept: a century, which keeps the time it is
// removed, when it was kept plus this, well inside what a date can hold.
const maxKeepCachedForMs = 100 * 365 * 24 * 60 * 60 * 1_000

const KeepCachedForMs = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxKeepCachedForMs }))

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
  const { sql } = yield* Storage
  const defaultMaxAgeMs = yield* Schema.decodeEffect(MaxAgeMs)(settings.maxAgeMs ?? 0).pipe(
    Effect.mapError((error) => new InvalidCacheSettings({ reason: `maxAgeMs: ${error.message}` }))
  )
  const keepCachedForMs = yield* Schema.decodeEffect(KeepCachedForMs)(
    settings.keepCachedForMs ?? defaultCacheRetentionMs
  ).pipe(
    Effect.mapError((error) => new InvalidCacheSettings({ reason: `keepCachedForMs: ${error.message}` }))
  )
  // This Engine never removes a result its own maximum age allows before it
  // is that old; another with a shorter setting may (`keepCachedForMs`). The
  // sum stays an integer a number holds exactly.
  const retentionMs = Math.max(keepCachedForMs, defaultMaxAgeMs)
  // This Engine's time to keep results, when it was given one: then it
  // takes no result older, whoever cached it, and lowers any longer time
  // to it. Left at the default, it does neither.
  const givenRetentionMs = settings.keepCachedForMs === undefined ? undefined : retentionMs
  const expiresAtFor = (storedAt: number) => Math.min(storedAt + retentionMs, Number.MAX_SAFE_INTEGER)
  const folder = path.join(directory, cacheFolder)
  const fileOf = (key: string) => path.join(folder, `${key}${resultSuffix}`)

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
    const withinOwnTime = givenRetentionMs === undefined
      ? sql.literal("")
      : sql`AND stored_at > ${now - givenRetentionMs}`
    const rows = yield* sql`SELECT stored_at FROM cache_entries
      WHERE key = ${key} AND stored_at >= ${now - maxAgeMs} AND expires_at > ${now} ${withinOwnTime}`.pipe(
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
   * Keeps `response` as the result for `key`, replacing the one before. It
   * is indexed first, with the time it is to be removed, so that a write
   * that fails or is killed leaves no result's file that no row names: a
   * row whose file is missing or older is no result, and is removed as it
   * expires. Only a write that outlasts its row leaves a result's file no
   * row names, which a later pass removes (`removeStrays`), as it does the
   * unfinished file of a killed write. Its file is written in full under a
   * name of its own and then renamed, so that a reader never sees part of
   * it.
   */
  const store = Effect.fn("Cache.store")(function*(key: string, response: FetchResponse) {
    const storedAt = yield* Clock.currentTimeMillis
    const text = yield* Schema.encodeEffect(EntryJson)({ storedAt, response }).pipe(
      Effect.mapError((error) => new CacheUnavailable({ reason: `The result cannot be kept: ${error.message}` }))
    )
    yield* sql`INSERT INTO cache_entries (key, stored_at, expires_at) VALUES (${key}, ${storedAt}, ${
      expiresAtFor(storedAt)
    })
      ON CONFLICT (key) DO UPDATE SET stored_at = excluded.stored_at, expires_at = excluded.expires_at`.pipe(
      Effect.mapError(unavailable)
    )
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

  /** Whether the cache's folder is there, as a folder: without it, no result has a file to remove. */
  const hasFolder = fileSystem.stat(folder).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false))
  )

  /**
   * Removes the results that expired by `now`, a batch at a time, in the
   * order they expired: each file first, then its row, unless another Fetch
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
    // Where the last batch ended, in the order the rows are taken.
    let after = { expiresAt: Number.MIN_SAFE_INTEGER, key: "" }
    while (true) {
      const rows = yield* sql`SELECT key, expires_at FROM cache_entries
        WHERE expires_at <= ${now} AND stored_at <= ${indexedBefore}
          AND (expires_at, key) > (${after.expiresAt}, ${after.key})
        ORDER BY expires_at, key LIMIT ${passBatch}`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Expired)))
      const last = rows.at(-1)
      if (last === undefined) return { removed, failures }
      after = { expiresAt: last.expires_at, key: last.key }
      // The keys whose files are gone.
      const keys: Array<string> = []
      for (const { key } of rows) {
        const gone = withFiles ? yield* Effect.result(fileSystem.remove(fileOf(key), { force: true })) : undefined
        if (gone === undefined || Result.isSuccess(gone)) keys.push(key)
        else failures.push(reasonOf(gone.failure))
      }
      if (keys.length > 0) {
        const deleted = yield* sql`DELETE FROM cache_entries WHERE ${sql.in("key", keys)}
          AND expires_at <= ${now} AND stored_at <= ${indexedBefore} RETURNING key`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Keys))
        )
        removed += deleted.length
      }
      if (rows.length < passBatch) return { removed, failures }
    }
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
      if (last === undefined) return
      yield* sql`UPDATE cache_entries SET expires_at = stored_at + ${keptForMs}
        WHERE ${sql.in("rowid", rows.map(({ id }) => id))} AND expires_at > stored_at + ${keptForMs}`
      if (rows.length < passBatch) return
      after = last.id
      yield* Effect.yieldNow
    }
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
  const removeStale = Effect.gen(function*() {
    const now = yield* Clock.currentTimeMillis
    const withFiles = yield* hasFolder
    if (givenRetentionMs !== undefined) yield* shorten(givenRetentionMs)
    const expired = yield* removeExpired(now, withFiles)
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

  const through = Effect.fn("Cache.through")(
    function*<E, R>(request: FetchRequest, fetch: CacheFetch, live: Effect.Effect<FetchResponse, E, R>) {
      const maxAgeMs = request.maxAgeMs ?? defaultMaxAgeMs
      if (maxAgeMs === 0) return yield* live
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
            cost: { bytes: 0, browserMs: 0, llmTokens: 0 }
          }
        }
        return cached
      }
      const response = yield* live
      // A result kept for no time could never be taken.
      if (response.meta.verdict === "ok" && retentionMs > 0) {
        yield* store(key, response).pipe(Effect.catch(warn("The result could not be cached")))
      }
      return response
    }
  )

  yield* Effect.forkScoped(removeStale.pipe(Effect.andThen(Effect.sleep(removeEvery)), Effect.forever))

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
