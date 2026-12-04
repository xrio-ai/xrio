// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The location database a release gives beside its build of Xrio Browser,
 * fetched by `xrio browser update` into the place the setting gives by
 * default (`Folders.defaultLocationDatabase`), so that the Engine finds one
 * without downloading anything itself. The file the release list names is
 * DB-IP Lite City as DB-IP publishes it, compressed with gzip; it is
 * verified by the length and the SHA-256 the list gives before anything of
 * it is used, unpacked, and put in place by a rename, so that an Engine
 * starting meanwhile reads the old file or the new one whole.
 */
import { LocationDatabase, type ReleaseList } from "@xrio-dev/engine"
import { type Duration, Effect, FileSystem, Option, Result, Schema } from "effect"
import { randomBytes } from "node:crypto"
import { basename, dirname } from "node:path"
import { gunzip } from "node:zlib"
import * as BrowserBuilds from "./BrowserBuilds.ts"
import { joinedAsWritten } from "./Folders.ts"

/** The location database could not be fetched or put in place, and why. */
class LocationDatabaseNotFetched extends Schema.TaggedError<LocationDatabaseNotFetched>()(
  "LocationDatabaseNotFetched",
  { message: Schema.String }
) {}

const notFetched = (message: string) => new LocationDatabaseNotFetched({ message })

/**
 * The longest a location database may be unpacked, in bytes: DB-IP Lite City
 * of 2026-12 is 125,263,009, and a file that unpacks past 1 GiB, over eight
 * times as much, is not one. The release's file is verified by its SHA-256
 * before it is unpacked, so this bounds only a list that names another.
 */
const maxDatabaseBytes = 1024 * 1024 * 1024

const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)

/**
 * When the database at `file` was built (`LocationDatabase.builtAt`), where
 * it is a file no longer than `maxDatabaseBytes` that the Engine opens; none
 * where it is missing or is not, so that it is replaced.
 */
const builtOnDisk = Effect.fn("LocationDatabaseFetch.builtOnDisk")(function*(file: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const info = yield* Effect.option(fileSystem.stat(file))
  if (Option.isNone(info) || info.value.type !== "File" || Number(info.value.size) > maxDatabaseBytes) {
    return Option.none<number>()
  }
  const bytes = yield* Effect.option(fileSystem.readFile(file))
  return Option.flatMap(bytes, (read) => Result.getSuccess(LocationDatabase.builtAt(read)))
})

/** `packed` unpacked as gzip, refused past `maxDatabaseBytes`. */
const gunzipped = (packed: Uint8Array) =>
  Effect.tryPromise({
    try: () =>
      new Promise<Buffer>((resolve, reject) =>
        gunzip(packed, { maxOutputLength: maxDatabaseBytes }, (error, bytes) => error ? reject(error) : resolve(bytes))
      ),
    catch: (cause) => notFetched(`it is no gzip file that can be unpacked: ${messageOf(cause)}`)
  })

/** Writes `bytes` to `file`, a new file only this user can read, synced to the disk before it returns. */
const writeSynced = Effect.fn("LocationDatabaseFetch.writeSynced")(function*(file: string, bytes: Uint8Array) {
  const fileSystem = yield* FileSystem.FileSystem
  yield* Effect.scoped(Effect.gen(function*() {
    const handle = yield* fileSystem.open(file, { flag: "wx", mode: 0o600 })
    yield* handle.writeAll(bytes)
    yield* handle.sync
  }))
})

/** What `fetchInto` did: the database there was as new as the release's, or it put the release's in place. */
interface Fetched {
  readonly _tag: "AsNew" | "Fetched"
  /** When the database now at the file was built, in whole seconds since 1970 UTC. */
  readonly buildEpoch: number
}

/** How a fetch is held to time. */
export interface FetchOptions {
  /** How long the download may send nothing before it is given up: 60 seconds by default. */
  readonly quietLimit?: Duration.Duration | undefined
}

/**
 * Puts `usable`, the location database the list at `listUrl` gives a build,
 * at `file`, unless the database there was built as late or later, as its
 * metadata says (`builtOnDisk`): one missing, or that does not open as the
 * Engine opens one, is replaced, so that a file cut short is never kept.
 * The download goes into a new file only this user can read, in `file`'s
 * folder, made with any folder above it that is missing, and is verified
 * against the list's length and SHA-256 (`BrowserBuilds.download`). Then it
 * must unpack as gzip, open as the Engine opens a database, and state the
 * build time the list gives, so that the next fetch, which compares that
 * time, does not download it again. Only then is it renamed over `file`.
 * Whatever fails, or stops it, what it made is removed, and `file` is as it
 * was. Two fetches at once each rename a verified file over it.
 */
export const fetchInto = Effect.fn("LocationDatabaseFetch.fetchInto")(function*(
  file: string,
  usable: ReleaseList.UsableDatabase,
  listUrl: URL,
  options: FetchOptions = {}
) {
  const fileSystem = yield* FileSystem.FileSystem
  const { database, url } = usable
  const onDisk = yield* builtOnDisk(file)
  if (Option.isSome(onDisk) && onDisk.value >= database.buildEpoch) {
    return { _tag: "AsNew", buildEpoch: onDisk.value } satisfies Fetched
  }
  const folder = dirname(file)
  // A name of this fetch's own beside the file, which the Engine never reads.
  const scratch = (what: string) =>
    joinedAsWritten(folder, `.${basename(file)}-${what}-${randomBytes(6).toString("hex")}`)
  const packed = scratch("download")
  const unpacked = scratch("unpacked")
  return yield* Effect.gen(function*() {
    yield* fileSystem.makeDirectory(folder, { recursive: true })
    yield* BrowserBuilds.download(url, listUrl, packed, database, options.quietLimit).pipe(
      Effect.mapError((error) => notFetched(error.message))
    )
    const bytes = yield* gunzipped(yield* fileSystem.readFile(packed))
    const built = LocationDatabase.builtAt(bytes)
    if (Result.isFailure(built)) return yield* notFetched(`it holds no database the Engine opens: ${built.failure}`)
    if (built.success !== database.buildEpoch) {
      return yield* notFetched(
        `its metadata gives a build time of ${built.success}, where the list gives ${database.buildEpoch}`
      )
    }
    yield* writeSynced(unpacked, bytes)
    yield* fileSystem.rename(unpacked, file)
    return { _tag: "Fetched", buildEpoch: database.buildEpoch } satisfies Fetched
  }).pipe(
    Effect.catchTag("PlatformError", (error) => Effect.fail(notFetched(error.message))),
    Effect.ensuring(
      Effect.all([packed, unpacked].map((path) => Effect.ignore(fileSystem.remove(path, { force: true }))), {
        discard: true
      })
    )
  )
})
