// SPDX-License-Identifier: AGPL-3.0-only
import { type FetchRequest, FetchResponse, MaxAgeMs } from "@xrio/contract"
import { Clock, Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { createHash, randomUUID } from "node:crypto"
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
   * The Engine's own settings that change what a Fetch returns, as text,
   * such as the private destinations it allows and how its Sessions leave.
   * A result kept under other settings is never taken, so that a page the
   * Engine's Guard no longer lets through, for one, is not returned.
   */
  readonly partition?: string
}

/** What a Fetch is, for the cache: its id, and when it started. */
export interface CacheFetch {
  readonly requestId: string
  readonly startedAt: number
}

/**
 * The results of earlier Fetches, kept for requests that allow a maximum age
 * above 0. Each result is a file in the state directory's `cache` folder,
 * and the index of what is kept, by request, is in Storage.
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
 * `partition`. The first element numbers this choice, so that changing it
 * later leaves the entries of the old one unread rather than misread.
 */
export const keyOf = (request: FetchRequest, partition = ""): string =>
  createHash("sha256").update(JSON.stringify([
    1,
    partition,
    new URL(request.url).href,
    request.formats.toSorted(),
    request.fullPage,
    request.mode,
    request.country ?? null,
    request.persona?.os ?? null,
    // Left out, the referer is the default page; `null` is none.
    request.referer === undefined ? { default: true } : request.referer && new URL(request.referer).href
  ])).digest("hex")

/** A cached result, as its file holds it. */
const Entry = Schema.Struct({ storedAt: Schema.Int, response: FetchResponse })
const EntryJson = Schema.fromJsonString(Entry)

const StoredAt = Schema.Array(Schema.Struct({ stored_at: Schema.Int }))

/** The folder of the state directory that holds the cached results. */
export const cacheFolder = "cache"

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
  const folder = path.join(directory, cacheFolder)
  const fileOf = (key: string) => path.join(folder, `${key}.json`)

  /**
   * The result kept for `key`, with its age, if it is no older than
   * `maxAgeMs` once its file has been read. The age comes from the file,
   * which another Fetch may have replaced since the index was read. A file
   * that is missing, as after a crash, is no result.
   */
  const lookup = Effect.fn("Cache.lookup")(function*(key: string, maxAgeMs: number) {
    const oldest = (yield* Clock.currentTimeMillis) - maxAgeMs
    const rows = yield* sql`SELECT stored_at FROM cache_entries WHERE key = ${key} AND stored_at >= ${oldest}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(StoredAt)),
      Effect.mapError(unavailable)
    )
    if (rows.length === 0) return Option.none()
    const text = yield* fileSystem.readFileString(fileOf(key)).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
      Effect.mapError(unavailable)
    )
    if (Option.isNone(text)) return Option.none()
    const { storedAt, response } = yield* Schema.decodeEffect(EntryJson)(text.value).pipe(
      Effect.mapError((error) => new CacheUnavailable({ reason: `A cached result cannot be read: ${error.message}` }))
    )
    // Read once the file has been: a result never comes out older than the request allows.
    const now = yield* Clock.currentTimeMillis
    const ageMs = Math.max(0, now - storedAt)
    return ageMs <= maxAgeMs ? Option.some({ response, ageMs, now }) : Option.none()
  })

  /**
   * Keeps `response` as the result for `key`, replacing the one before. Its
   * file is written in full under a name of its own and then renamed, so that
   * a reader never sees part of it, and only then indexed.
   */
  const store = Effect.fn("Cache.store")(function*(key: string, response: FetchResponse) {
    const storedAt = yield* Clock.currentTimeMillis
    const text = yield* Schema.encodeEffect(EntryJson)({ storedAt, response }).pipe(
      Effect.mapError((error) => new CacheUnavailable({ reason: `The result cannot be kept: ${error.message}` }))
    )
    const file = fileOf(key)
    // A new file, so its mode is its permissions, whatever the umask leaves.
    const partial = `${file}.${randomUUID()}.partial`
    yield* makePrivateDirectory(folder).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.andThen(fileSystem.writeFileString(partial, text, { mode: privateFile })),
      Effect.andThen(fileSystem.rename(partial, file)),
      Effect.onError(() => fileSystem.remove(partial, { force: true }).pipe(Effect.ignore)),
      Effect.mapError(unavailable)
    )
    yield* sql`INSERT INTO cache_entries (key, stored_at) VALUES (${key}, ${storedAt})
      ON CONFLICT (key) DO UPDATE SET stored_at = excluded.stored_at`.pipe(Effect.mapError(unavailable))
  })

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
        const { response, ageMs, now } = found.value
        const cached: FetchResponse = {
          data: response.data,
          meta: {
            ...response.meta,
            requestId: fetch.requestId,
            cached: true,
            ageMs,
            timingsMs: { total: now - fetch.startedAt },
            cost: { bytes: 0, llmTokens: 0 }
          }
        }
        return cached
      }
      const response = yield* live
      if (response.meta.verdict === "ok") {
        yield* store(key, response).pipe(Effect.catch(warn("The result could not be cached")))
      }
      return response
    }
  )

  return Cache.of({ through })
})

/**
 * The cache in `directory`, the state directory, as a Layer, with `settings`.
 * Removing the state directory, with the Engine stopped, removes the cache
 * with the rest of the Engine's state.
 */
export const layer = (
  directory: string,
  settings: CacheSettings = {}
): Layer.Layer<Cache, InvalidCacheSettings, Storage | FileSystem.FileSystem | Path.Path> =>
  Layer.effect(Cache, make(directory, settings))
