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
import { LocationDatabase, type ReleaseList, Storage } from "@xrio-dev/engine"
import { Duration, Effect, FileSystem, Option, Result, Schema } from "effect"
import { randomBytes } from "node:crypto"
import { basename, dirname } from "node:path"
import { gunzip } from "node:zlib"
import { joinedAsWritten } from "./Folders.ts"
import * as OwnFiles from "./OwnFiles.ts"
import * as VerifiedDownload from "./VerifiedDownload.ts"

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

/** How long a fetch waits for another to put its database in place before it gives up. */
const lockWait = Duration.seconds(30)

const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)

/**
 * What a fetch records beside the database it put in place, in a file of its
 * own (`recordOf`): the SHA-256 of the file as it wrote it, so that a later
 * fetch tells that file, whole, from one of the same build time cut short or
 * changed since, which its metadata alone may not show.
 */
const Record = Schema.Struct({ sha256: Schema.String })

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(Record))

/** The file beside `file` that records what a fetch put there (`Record`). */
const recordOf = (file: string) => joinedAsWritten(dirname(file), `.${basename(file)}.json`)

/**
 * Whether an account other than this user's may change what `info`, a
 * folder's, holds: it is another user's, others may write in it, or its group
 * may and that group is not this user's own, as a group of its own that many
 * systems give each user, with a umask of 002, is taken to be. For a folder
 * above the database's, `sticky` lets its sticky bit stand for none, since
 * there no other account may rename or remove a folder of this user's, as in
 * `/tmp`. Never where the system gives no owners, as on Windows.
 */
const othersMayChange = (info: FileSystem.File.Info, sticky: boolean) => {
  const user = process.geteuid?.()
  const group = process.getegid?.()
  if (user === undefined || Option.isNone(info.uid)) return false
  if (sticky && (info.mode & 0o1000) !== 0) return false
  if (info.uid.value !== user && !(sticky && info.uid.value === 0)) return true
  return (info.mode & 0o002) !== 0
    || ((info.mode & 0o020) !== 0 && (Option.isNone(info.gid) || info.gid.value !== group))
}

/**
 * The first folder above `folder`, a path as the system resolves it, that an
 * account other than this user's may change (`othersMayChange`), so that it
 * could put another folder in `folder`'s place, if any. The system's own
 * folders, which root owns, are not such folders.
 */
const changeableAbove = Effect.fn("LocationDatabaseFetch.changeableAbove")(function*(folder: string) {
  const fileSystem = yield* FileSystem.FileSystem
  for (let above = dirname(folder);; above = dirname(above)) {
    const info = yield* Effect.option(fileSystem.stat(above))
    if (Option.isSome(info) && othersMayChange(info.value, true)) return Option.some(above)
    if (dirname(above) === above) return Option.none<string>()
  }
})

/** The database at a file, as a fetch judges it: when it was built, and how it stands to the record beside it. */
interface OnDisk {
  /** When it was built, in whole seconds since 1970 UTC (`LocationDatabase.builtAt`). */
  readonly buildEpoch: number
  /**
   * Whether a fetch's record is beside it (`Record`), and whether it is,
   * whole, the file that record says: `None` for a file a fetch did not put
   * there, as one the user put in the default place.
   */
  readonly record: "Same" | "Other" | "None"
}

/**
 * The database at `file` (`OnDisk`), where it is a file no longer than
 * `maxDatabaseBytes` that the Engine opens; none where it is missing or is
 * not, so that it is replaced.
 */
const onDisk = Effect.fn("LocationDatabaseFetch.onDisk")(function*(file: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const info = yield* Effect.option(fileSystem.stat(file))
  if (Option.isNone(info) || info.value.type !== "File" || Number(info.value.size) > maxDatabaseBytes) {
    return Option.none<OnDisk>()
  }
  const bytes = yield* Effect.option(fileSystem.readFile(file))
  if (Option.isNone(bytes)) return Option.none<OnDisk>()
  const built = LocationDatabase.builtAt(bytes.value)
  if (Result.isFailure(built)) return Option.none<OnDisk>()
  const text = yield* OwnFiles.readOwn(recordOf(file)).pipe(Effect.orElseSucceed(() => Option.none<string>()))
  const record = Option.flatMap(text, decodeRecord)
  return Option.some<OnDisk>({
    buildEpoch: built.success,
    record: Option.isNone(record)
      ? "None"
      : record.value.sha256 === VerifiedDownload.sha256Of(bytes.value)
      ? "Same"
      : "Other"
  })
})

/**
 * The build time of the database `found` at the file, where it is as new as
 * the release's, built at `buildEpoch`, or none, so that it is replaced:
 *
 * - the file a fetch put there, whole, as its record says, built as late or
 *   later;
 * - or a file no fetch put there, as one the user put in the default place,
 *   built later.
 *
 * A file whose record says another, as one a fetch put there and that was
 * cut short or changed since, is replaced whatever its build time: the
 * default place is `xrio`'s. Without `trustsUnrecorded`, as where another
 * account could have put a file there, a file no fetch put there is replaced
 * too.
 */
const asNew = (found: Option.Option<OnDisk>, buildEpoch: number, trustsUnrecorded: boolean): Option.Option<number> => {
  const kept = Option.filter(found, (it) =>
    it.record === "Same"
      ? it.buildEpoch >= buildEpoch
      : trustsUnrecorded && it.record === "None" && it.buildEpoch > buildEpoch)
  return Option.map(kept, (it) => it.buildEpoch)
}

/** `packed` unpacked as gzip, refused past `maxDatabaseBytes`. */
const gunzipped = Effect.fn("LocationDatabaseFetch.gunzipped")(function*(packed: Uint8Array) {
  return yield* Effect.tryPromise({
    try: () =>
      new Promise<Buffer>((resolve, reject) =>
        gunzip(packed, { maxOutputLength: maxDatabaseBytes }, (error, bytes) => error ? reject(error) : resolve(bytes))
      ),
    catch: (cause) => notFetched(`it is no gzip file that can be unpacked: ${messageOf(cause)}`)
  })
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
interface Outcome {
  readonly _tag: "AsNew" | "Installed"
  /** When the database now at the file was built, in whole seconds since 1970 UTC. */
  readonly buildEpoch: number
}

/**
 * Puts `usable`, the location database the list at `listUrl` gives a build,
 * at `file`, unless the database there is as new (`asNew`): one missing,
 * older, cut short, or that the Engine does not open is replaced.
 *
 * `file`'s folder is opened as the state directory is
 * (`Storage.openStateDirectory`): made, with any folder above it that is
 * missing, refused when it is another user's, and made private, so that no
 * other account can change a file there while this fetch works on it. A
 * folder of this user's that others could write in, as one made under a
 * umask of 002, is made private rather than refused, since that is the
 * system's default for many users; what it held then is not trusted: its
 * record is removed, and the release's database replaces any file but one
 * another fetch puts there, with its record, once the folder is private. A folder above it that another account
 * may change (`changeableAbove`) is refused, since that account could put
 * another folder in its place. The download goes into a new file only this
 * user can read, there, and is verified against the list's length and SHA-256
 * (`VerifiedDownload.download`); the bytes then unpacked are read once and
 * verified again (`VerifiedDownload.readVerified`). They must unpack as
 * gzip, open as the Engine opens a database, and state the build time the
 * list gives, so that the next fetch, which compares that time, does not
 * download it again.
 *
 * Then, while this fetch alone holds the folder's lock for the file
 * (`OwnFiles.whileLocked`), the database there is judged again, as another
 * fetch may have put a newer one in place meanwhile, which is kept; or else
 * its record is put beside `file` (`Record`), and the unpacked file renamed
 * over it. Whatever fails, or stops it, what it made is removed, and
 * `file` is as it was.
 */
export const fetchInto = Effect.fn("LocationDatabaseFetch.fetchInto")(function*(
  file: string,
  usable: ReleaseList.UsableDatabase,
  listUrl: URL
) {
  const fileSystem = yield* FileSystem.FileSystem
  const { database, url } = usable
  // Read before it is made private: what another account may have put there while it could is not trusted.
  const was = yield* Effect.option(fileSystem.stat(dirname(file)))
  const wasShared = Option.isSome(was) && othersMayChange(was.value, false)
  const folder = yield* Storage.openStateDirectory(dirname(file)).pipe(
    Effect.mapError((error) => notFetched(`its folder ${error.path} cannot hold it: ${error.reason}`))
  )
  const above = yield* changeableAbove(folder)
  if (Option.isSome(above)) {
    return yield* notFetched(
      `its folder ${folder} is inside ${above.value}, which another account may change, so that what is there is `
        + "not sure to be what this fetch verified: name the location database elsewhere"
    )
  }
  const target = joinedAsWritten(folder, basename(file))
  // A record another account could have written says nothing: only a fetch's since the folder was made private does.
  if (wasShared) {
    yield* fileSystem.remove(recordOf(target), { force: true }).pipe(
      Effect.mapError((error) => notFetched(`its record could not be removed: ${error.message}`))
    )
  }
  const before = asNew(yield* onDisk(target), database.buildEpoch, !wasShared)
  if (Option.isSome(before)) return { _tag: "AsNew", buildEpoch: before.value } satisfies Outcome
  // A name of this fetch's own beside the file, which the Engine never reads.
  const scratch = (what: string) =>
    joinedAsWritten(folder, `.${basename(file)}-${what}-${randomBytes(6).toString("hex")}`)
  const packed = scratch("download")
  const unpacked = scratch("unpacked")
  const record = scratch("record")
  return yield* Effect.gen(function*() {
    yield* VerifiedDownload.download(url, listUrl, packed, database)
    const bytes = yield* gunzipped(yield* VerifiedDownload.readVerified(packed, database))
    const built = LocationDatabase.builtAt(bytes)
    if (Result.isFailure(built)) return yield* notFetched(`it holds no database the Engine opens: ${built.failure}`)
    if (built.success !== database.buildEpoch) {
      return yield* notFetched(
        `its metadata gives a build time of ${built.success}, where the list gives ${database.buildEpoch}`
      )
    }
    yield* writeSynced(unpacked, bytes)
    yield* writeSynced(
      record,
      new TextEncoder().encode(`${JSON.stringify({ sha256: VerifiedDownload.sha256Of(bytes) })}\n`)
    )
    return yield* OwnFiles.whileLocked(
      folder,
      `.${basename(file)}.lock`,
      lockWait,
      "another xrio browser update is putting a location database",
      Effect.gen(function*() {
        const now = asNew(yield* onDisk(target), database.buildEpoch, !wasShared)
        if (Option.isSome(now)) return { _tag: "AsNew", buildEpoch: now.value } satisfies Outcome
        // The record, then the database: where the database's rename fails or is cut off, the record names a file
        // the old database is not, so a later fetch replaces it, and the old one is in place as this fetch says.
        yield* Effect.uninterruptible(
          Effect.andThen(fileSystem.rename(record, recordOf(target)), fileSystem.rename(unpacked, target))
        )
        return { _tag: "Installed", buildEpoch: database.buildEpoch } satisfies Outcome
      })
    )
  }).pipe(
    Effect.mapError((error) => error._tag === "LocationDatabaseNotFetched" ? error : notFetched(error.message)),
    Effect.ensuring(
      Effect.all([packed, unpacked, record].map((path) => Effect.ignore(fileSystem.remove(path, { force: true }))), {
        discard: true
      })
    )
  )
})
