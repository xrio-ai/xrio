// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The location database a release gives beside its build of Xrio Browser,
 * fetched by `xrio browser install` and `update`, and by `autoUpdate` once it
 * has installed a build, into the place the setting gives by default
 * (`Folders.defaultLocationDatabase`), through the step each takes
 * (`LocationDatabaseStep.take`), so that an Engine finds one as it starts,
 * with nothing to download then. The file the release list names is
 * DB-IP Lite City as DB-IP publishes it, compressed with gzip; it is
 * verified by the length and the SHA-256 the list gives before anything of
 * it is used, unpacked, and put in place by a rename, so that an Engine
 * starting meanwhile reads the old file or the new one whole.
 */
import { LocationDatabase, type ReleaseList, Storage } from "@xrio-dev/engine"
import { Duration, Effect, FileSystem, Option, Result, Schema } from "effect"
import { basename, dirname } from "node:path"
import { joinedAsWritten } from "./Folders.ts"
import * as OwnFiles from "./OwnFiles.ts"
import * as VerifiedDownload from "./VerifiedDownload.ts"

/** The location database could not be fetched or put in place, and why. */
class LocationDatabaseNotFetched extends Schema.TaggedError<LocationDatabaseNotFetched>()(
  "LocationDatabaseNotFetched",
  { message: Schema.String }
) {}

const notFetched = (message: string) => new LocationDatabaseNotFetched({ message })

/** How long a fetch waits for another to put its database in place before it gives up. */
const lockWait = Duration.seconds(30)

/** The lock file beside `file`'s database, which a fetch holds while it puts that database and its record in place. */
const lockNameOf = (file: string) => `.${basename(file)}.lock`

/** What a wait for that lock says where it gives up. */
const lockBusy = "another xrio browser install or update is putting a location database"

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
 * `LocationDatabase.maxBytes` that the Engine opens; none where it is
 * missing or is not, so that it is replaced.
 */
const onDisk = Effect.fn("LocationDatabaseFetch.onDisk")(function*(file: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const info = yield* Effect.option(fileSystem.stat(file))
  if (Option.isNone(info) || info.value.type !== "File" || Number(info.value.size) > LocationDatabase.maxBytes) {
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
 * default place is `xrio`'s.
 */
const asNew = (found: Option.Option<OnDisk>, buildEpoch: number): Option.Option<number> => {
  const kept = Option.filter(
    found,
    (it) => it.record === "Same" ? it.buildEpoch >= buildEpoch : it.record === "None" && it.buildEpoch > buildEpoch
  )
  return Option.map(kept, (it) => it.buildEpoch)
}

/**
 * Opens `file`'s folder as the browser directory is opened
 * (`Storage.openStateDirectory` with `refuseShared`), as `fetchInto` says,
 * and gives it with the path of `file` in it.
 */
const openFolderOf = Effect.fn("LocationDatabaseFetch.openFolderOf")(function*(file: string) {
  const folder = yield* Storage.openStateDirectory(dirname(file), { refuseShared: true }).pipe(
    Effect.mapError((error) => notFetched(`its folder ${error.path} cannot hold it: ${error.reason}`))
  )
  return { folder, target: joinedAsWritten(folder, basename(file)) }
})

/**
 * The build time of the database at `file`, where it is as new as a
 * release's built at `buildEpoch`, as `fetchInto` judges it (`asNew`), or
 * none, where `fetchInto` would replace it. Its folder is opened first, as
 * `fetchInto` opens it, and refused alike, so that a file is judged here
 * only where `fetchInto` would judge it. It downloads nothing: a caller
 * that knows a release's build time before it reads the list, as from the
 * pin, reads the list only where this gives none.
 *
 * A fetch renames its record into place, then its database, under a lock
 * (`OwnFiles.whileLocked`). A read between the two renames finds the one's
 * file beside the other's record, which `asNew` replaces; it never finds a
 * pair that it keeps and that no fetch left, since a file kept by its record
 * is the file that record names, and a file with no record is judged by its
 * own build time. So a database found as new is kept with no lock taken, and
 * a lock left behind by a holder that cannot be told to have ended does not
 * stop the database it finds from being kept. Only one it would replace is
 * read again while this holds the lock, so that it is judged as one fetch
 * left it.
 */
export const asNewAt = Effect.fn("LocationDatabaseFetch.asNewAt")(function*(file: string, buildEpoch: number) {
  const { folder, target } = yield* openFolderOf(file)
  const judged = Effect.map(onDisk(target), (found) => asNew(found, buildEpoch))
  const first = yield* judged
  if (Option.isSome(first)) return first
  return yield* OwnFiles.whileLocked(folder, lockNameOf(file), lockWait, lockBusy, judged).pipe(
    Effect.mapError((error) => notFetched(error.message))
  )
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
 * older, or that the Engine does not open is replaced, and so is one a fetch
 * put there that its record shows was cut short or changed since. A file no
 * fetch put there is judged by its build time alone, so one cut short that
 * the Engine still opens is kept when built later.
 *
 * `file`'s folder is opened as the browser directory is
 * (`Storage.openStateDirectory` with `refuseShared`): made, with any folder
 * above it that is missing; refused when it is another user's, or its group
 * or all users may write in it, before anything in it is changed, so that
 * the fetch never makes what it holds private, and so trusted; and made
 * private, so that no other account can change a file there while this fetch
 * works on it. The folders above it are not checked, as those above the
 * state directory and the browser directory are not: where these folders sit
 * is the user's choice, and one above that another account may rename or
 * replace is not refused. The download goes into a new file only this user
 * can read, there, and is verified against the list's length and SHA-256
 * (`VerifiedDownload.download`); the bytes then unpacked are read once and
 * verified again (`VerifiedDownload.readVerified`), and are the ones it
 * returns: the downloaded file is read nowhere else. They must unpack as
 * gzip, open as the Engine opens a database, and state the build time the
 * list gives, so that the next fetch, which compares that time, does not
 * download it again.
 *
 * Then, while this fetch alone holds the folder's lock for the file
 * (`OwnFiles.whileLocked`), the database there is judged again, as another
 * fetch may have put a newer one in place meanwhile, which is kept; or else
 * its record is put beside `file` (`Record`), and the unpacked file renamed
 * over it. Whatever fails, or stops it, its scratch files are removed, and
 * `file` is as it was; where the database's rename fails after the
 * record's, that record stays, naming the file that was not put in place.
 */
export const fetchInto = Effect.fn("LocationDatabaseFetch.fetchInto")(function*(
  file: string,
  usable: ReleaseList.UsableDatabase,
  listUrl: URL
) {
  const fileSystem = yield* FileSystem.FileSystem
  const { database, url } = usable
  const { folder, target } = yield* openFolderOf(file)
  const before = asNew(yield* onDisk(target), database.buildEpoch)
  if (Option.isSome(before)) return { _tag: "AsNew", buildEpoch: before.value } satisfies Outcome
  // A name of this fetch's own beside the file, which the Engine never reads.
  const scratch = (what: string) => joinedAsWritten(folder, OwnFiles.scratchName(`${basename(file)}-${what}`))
  const packed = scratch("download")
  const unpacked = scratch("unpacked")
  const record = scratch("record")
  return yield* Effect.gen(function*() {
    yield* VerifiedDownload.download(url, listUrl, packed, database)
    // Verified by its SHA-256 before it is unpacked, so the bound on unpacking holds only for a list that names
    // another file.
    const { bytes, facts } = yield* LocationDatabase.unpacked(yield* VerifiedDownload.readVerified(packed, database))
      .pipe(
        Effect.mapError(({ refusal }) =>
          notFetched(
            refusal._tag === "NotGzip"
              ? `it is no gzip file that can be unpacked: ${refusal.cause}`
              : `it holds no database the Engine opens: ${LocationDatabase.whyNot(refusal)}`
          )
        )
      )
    // The fetch's bar: the build time `builtAt` gives a database on disk, which the next fetch compares, and the list's.
    const built = LocationDatabase.buildTimeOf(facts)
    if (Result.isFailure(built)) return yield* notFetched(`it holds no database the Engine opens: ${built.failure}`)
    if (built.success !== database.buildEpoch) {
      return yield* notFetched(
        `its metadata gives a build time of ${built.success}, where the list gives ${database.buildEpoch}`
      )
    }
    yield* OwnFiles.writeSynced(unpacked, bytes)
    yield* OwnFiles.writeSynced(
      record,
      new TextEncoder().encode(`${JSON.stringify({ sha256: VerifiedDownload.sha256Of(bytes) })}\n`)
    )
    return yield* OwnFiles.whileLocked(
      folder,
      lockNameOf(file),
      lockWait,
      lockBusy,
      Effect.gen(function*() {
        const now = asNew(yield* onDisk(target), database.buildEpoch)
        if (Option.isSome(now)) return { _tag: "AsNew", buildEpoch: now.value } satisfies Outcome
        // The record, then the database: where the database's rename fails or is cut off, the old database is in
        // place as this fetch says, and the record names a file it is not, so the next fetch replaces it, however new,
        // with the database the list gives the release that runs that fetch, verified: one that release was tested
        // with.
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
