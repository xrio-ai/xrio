// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Google's Widevine module, downloaded at the user's request from the
 * server Chromium's component updater asks, as `xrio browser widevine
 * download` asks for it, and put in a folder of its own, by version, in the
 * Widevine folder (`Folders.defaultWidevineFolder`).
 *
 * The update check is one request of the updater's protocol, version 4.0,
 * for the component alone, saying no more than the server needs to choose a
 * module: the protocol, the formats Chromium accepts, the browser's version
 * and its system and processor. It carries no identifier of the machine,
 * the user or an install. The CRX3 file the answer names is downloaded and
 * verified against the length and SHA-256 the answer gives
 * (`VerifiedDownload`), then against the component's key, which Chromium
 * pins by its SHA-256, and Google's publisher key (`Crx3.verifiedArchive`).
 * Only then is its archive unpacked (`ZipArchive`), into a folder of this
 * download's own, with a record of its library's length and SHA-256
 * (`recordName`), and put in place by a rename once its manifest names the
 * version the server gave and its library is the one its record gives, so
 * that a browser starting meanwhile finds the module whole or not at all.
 */
import { ReleaseList, Storage } from "@xrio-dev/engine"
import { Context, Duration, Effect, FileSystem, Option, Result, Schema } from "effect"
import { rmdir } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { dirname, resolve } from "node:path"
import * as Crx3 from "./Crx3.ts"
import { joinedAsWritten } from "./Folders.ts"
import * as OwnFiles from "./OwnFiles.ts"
import * as VerifiedDownload from "./VerifiedDownload.ts"
import * as ZipArchive from "./ZipArchive.ts"

/** The module could not be downloaded or put in place, and why. */
export class WidevineNotDownloaded extends Schema.TaggedError<WidevineNotDownloaded>()("WidevineNotDownloaded", {
  message: Schema.String
}) {}

const notDownloaded = (message: string) => new WidevineNotDownloaded({ message })

/** Where the module comes from, and the keys that must have signed it. */
export interface Source {
  /** The update server's address. */
  readonly server: URL
  readonly keys: Crx3.RequiredKeys
}

/**
 * Google's: the update server Chromium's component updater asks by default
 * (`kUpdaterJSONDefaultUrl`), the SHA-256 of Widevine's key, which
 * Chromium's installer for the component pins (`kWidevineSha2Hash`), and
 * that of Google's publisher key, which Chromium's verifier pins for every
 * component (`kPublisherKeyHash`).
 */
export const google: Source = {
  server: new URL("https://update.googleapis.com/service/update2/json"),
  keys: {
    component: "e8cecf4206d093496dd989e14104864a8fbd8612b9589bfb4fbb1ba9d38537ef",
    publisher: "61f7f2a6bfcf74cd0bc1fe2497cc9b04254c658f79f2145392867ea8366367cf"
  }
}

/**
 * The source a download asks: Google's (`google`). Users have no setting for
 * another; tests give one of their own, on this machine.
 */
export const UpdateSource = Context.Reference<Source>("xrio/xrio/WidevineDownload/UpdateSource", {
  defaultValue: () => google
})

/**
 * Where, within a module's folder, its library for Linux x64 is, as
 * Chromium looks for it (`widevine_cdm_common.h`'s `kWidevineCdmLibraryName`
 * under `_platform_specific/linux_x64`).
 */
export const libraryPath = ["_platform_specific", "linux_x64", "libwidevinecdm.so"] as const

/**
 * The record a download writes in a module's folder, before it puts the
 * folder in place: the length and SHA-256 of the module's library, as the
 * verified archive held it. A folder of a version counts as that version's
 * module only where its library is the one its record gives, so that one
 * cut short or changed since is never taken for it.
 */
export const recordName = ".xrio-module.json"

const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))

const ModuleRecord = Schema.Struct({ length: Schema.Int, sha256: Sha256 })

/** The longest answer to an update check read: a few kilobytes are expected. */
const maxAnswerBytes = 1024 * 1024

/** The largest download taken: the module was 21,970,001 bytes on 2026-12-08. */
const maxDownloadBytes = 128 * 1024 * 1024

/** How long an update check may take, from its request to its answer's end. */
const maxWait = Duration.minutes(1)

/**
 * The formats an update check says it accepts: Chromium's own list. Asked
 * with fewer, crx3 and download among them, Google's server answered
 * `error-inexpressible` on 2026-12-08, and with these, a pipeline of a
 * download and a crx3 step, the one kind this download runs.
 */
const acceptedFormats = "crx3,download,puff,run,xz,zucc"

/** The update check's body for the component of `keys`, for a browser of `browserVersion`. */
const checkBody = (keys: Crx3.RequiredKeys, browserVersion: string): string =>
  JSON.stringify({
    request: {
      protocol: "4.0",
      acceptformat: acceptedFormats,
      "@updater": "chromium",
      updaterversion: browserVersion,
      prodversion: browserVersion,
      "@os": "linux",
      arch: "x64",
      os: { platform: "Linux", arch: "x86_64" },
      apps: [{ appid: Crx3.idOfKeyHash(keys.component), version: "0.0.0.0", updatecheck: {} }]
    }
  })

/** A version as the updater writes one, four numbers, which also names a module's folder. */
const Version = Schema.String.check(Schema.isPattern(/^\d{1,9}(\.\d{1,9}){3}$/u))

const Operation = Schema.Struct({
  type: Schema.String,
  size: Schema.optionalKey(Schema.Number),
  out: Schema.optionalKey(Schema.Struct({ sha256: Schema.String })),
  in: Schema.optionalKey(Schema.Struct({ sha256: Schema.String })),
  urls: Schema.optionalKey(Schema.Array(Schema.Struct({ url: Schema.String })))
})

/** The parts of an update check's answer this download reads; the server may give more. */
const Answer = Schema.fromJsonString(Schema.Struct({
  response: Schema.Struct({
    protocol: Schema.Literal("4.0"),
    apps: Schema.Array(Schema.Struct({
      appid: Schema.String,
      status: Schema.String,
      updatecheck: Schema.optionalKey(Schema.Struct({
        status: Schema.String,
        nextversion: Schema.optionalKey(Schema.String),
        pipelines: Schema.optionalKey(Schema.Array(Schema.Struct({ operations: Schema.Array(Operation) })))
      }))
    }))
  })
}))

/** What the server offers: the module's version, and its CRX3 file's length, SHA-256 and addresses. */
export interface Offer {
  readonly version: string
  readonly size: number
  readonly sha256: string
  readonly urls: ReadonlyArray<URL>
}

/**
 * The module `text`, the update server's answer for the component `id`,
 * offers, or why it offers none that can be taken. The answer starts with
 * `)]}'`, as Chromium's parser expects. Of its pipelines, the first that is
 * a download of the file and then its crx3 step, with one SHA-256 for both,
 * a length up to `maxDownloadBytes` and an address an https URL, or http to
 * this machine alone (`ReleaseList.releaseUrlProblem`), is taken: the
 * others, as a patch from a version this machine does not have, are passed
 * over.
 */
export const offerIn = (text: string, id: string): Result.Result<Offer, string> => {
  if (!text.startsWith(")]}'")) return Result.fail("its answer does not start as the protocol's does")
  const answer = Schema.decodeUnknownOption(Answer)(text.slice(4))
  if (Option.isNone(answer)) return Result.fail("its answer is not one of the update protocol's version 4.0")
  const app = answer.value.response.apps.find((each) => each.appid === id)
  if (app === undefined) return Result.fail(`its answer says nothing of ${id}`)
  if (app.status !== "ok") return Result.fail(`it answered ${JSON.stringify(app.status)} for ${id}`)
  const check = app.updatecheck
  if (check?.status === "noupdate") return Result.fail("it offers no module for this browser's version")
  if (check?.status !== "ok") return Result.fail(`it answered ${JSON.stringify(check?.status)} to the update check`)
  const version = Schema.decodeUnknownOption(Version)(check.nextversion)
  if (Option.isNone(version)) return Result.fail("it offers a module of no version that can be read")
  for (const { operations } of check.pipelines ?? []) {
    const [download, crx3] = operations
    if (operations.length !== 2 || download?.type !== "download" || crx3?.type !== "crx3") continue
    const sha256 = Schema.decodeUnknownOption(Sha256)(download.out?.sha256)
    const size = download.size ?? 0
    if (Option.isNone(sha256) || crx3.in?.sha256 !== sha256.value) continue
    if (!Number.isSafeInteger(size) || size <= 0 || size > maxDownloadBytes) continue
    const urls = (download.urls ?? []).flatMap(({ url }) => {
      const parsed = URL.parse(url)
      return parsed !== null && ReleaseList.releaseUrlProblem(parsed) === undefined ? [parsed] : []
    })
    if (urls.length > 0) return Result.succeed({ version: version.value, size, sha256: sha256.value, urls })
  }
  return Result.fail("it offers no download of the whole module over https")
}

/**
 * Sends `body` to `server` as the one POST of an update check, with no
 * header but those HTTP and the body need: no user agent, cookie, language
 * or identifier. The answer, read up to `maxAnswerBytes`, must be a 200;
 * the whole exchange may take `maxWait`.
 */
const post = Effect.fn("WidevineDownload.post")(function*(server: URL, body: string) {
  return yield* Effect.callback<string, WidevineNotDownloaded>((resume) => {
    const bytes = Buffer.from(body)
    const headers = {
      Host: server.host,
      Connection: "close",
      "Content-Type": "application/json",
      "Content-Length": String(bytes.length)
    }
    const outbound = (server.protocol === "https:" ? httpsRequest : httpRequest)(
      server,
      { method: "POST", agent: false, headers, setHost: false },
      (response) => {
        if (response.statusCode !== 200) {
          response.destroy()
          resume(Effect.fail(notDownloaded(`The update server answered ${response.statusCode ?? 0}`)))
          return
        }
        const chunks: Array<Buffer> = []
        let length = 0
        response.on("data", (chunk: Buffer) => {
          length += chunk.length
          if (length > maxAnswerBytes) {
            response.destroy()
            resume(Effect.fail(notDownloaded(`The update server's answer is longer than ${maxAnswerBytes} bytes`)))
            return
          }
          chunks.push(chunk)
        })
        response.on("end", () => resume(Effect.succeed(Buffer.concat(chunks).toString("utf8"))))
        response.on(
          "error",
          (error) => resume(Effect.fail(notDownloaded(`The update server failed: ${error.message}`)))
        )
      }
    )
    outbound.on("error", (error) => resume(Effect.fail(notDownloaded(`The update server failed: ${error.message}`))))
    outbound.end(bytes)
    return Effect.sync(() => outbound.destroy())
  }).pipe(
    Effect.timeoutOrElse({
      duration: maxWait,
      orElse: () => Effect.fail(notDownloaded(`The update server did not answer in ${Duration.format(maxWait)}`))
    })
  )
})

/** What a download did: the module's version, and its folder, which it put in place or found there already. */
export interface Downloaded {
  readonly version: string
  readonly folder: string
  readonly inPlaceAlready: boolean
}

/**
 * Asks the update server of the source in `UpdateSource` for the module for
 * a browser of `browserVersion` and puts it in `widevineFolder`, in a folder
 * named by its version. First, before anything is made or its mode changed,
 * each folder above the Widevine folder, or, where it is missing, the folder
 * it would be made in and each above that, must be this user's or the
 * system's, and closed to others' writes unless sticky (`sharedAbove`), so
 * that no other account can change what this download verified, nor put
 * another folder in its place. Then the Widevine folder is opened as the
 * browser directory is (`Storage.openStateDirectory`): refused where it is
 * not this user's own or others may write in it, before anything in it is
 * read; otherwise made, with the folders above it that are missing, and
 * made private. A folder of the version offered there already stands for it
 * where it holds a module of that version (`checkModule`), and nothing is
 * downloaded; one that does not is refused, and left as it is. Otherwise the
 * offer's addresses are tried in turn, each download verified as the
 * module's comment says. The module is put in place by making its version's
 * folder, which fails where one is there, and renaming the unpacked module
 * onto that empty folder of its own, both in one step a stop does not cut:
 * so it never replaces a folder another made meanwhile, and once that step
 * has begun the module is put in place, whatever stops the download. Where
 * the rename fails, as when another put files in that folder meanwhile, the
 * folder is removed only while it is empty, so that what another put there
 * stays. Whatever fails or stops it before then, nothing of its own is left
 * but the Widevine folder itself.
 */
export const download = Effect.fn("WidevineDownload.download")(function*(
  widevineFolder: string,
  browserVersion: string
) {
  const fileSystem = yield* FileSystem.FileSystem
  const source = yield* UpdateSource
  const id = Crx3.idOfKeyHash(source.keys.component)
  const offer = offerIn(yield* post(source.server, checkBody(source.keys, browserVersion)), id)
  if (Result.isFailure(offer)) return yield* notDownloaded(`The update server ${offer.failure}`)
  const { version } = offer.success
  const shared = yield* sharedAbove(widevineFolder)
  if (shared !== undefined) {
    return yield* notDownloaded(
      `The Widevine folder ${widevineFolder} cannot be used: ${shared}, so another account could put another folder in `
        + "its place"
    )
  }
  const resolved = yield* Storage.openStateDirectory(widevineFolder, { refuseShared: true }).pipe(
    Effect.mapError((error) => notDownloaded(`The Widevine folder ${error.path} cannot be used: ${error.reason}`))
  )
  const folder = joinedAsWritten(resolved, version)
  const placed = (inPlaceAlready: boolean): Downloaded => ({ version, folder, inPlaceAlready })
  const failed = (what: string) => (error: { readonly message: string }) => notDownloaded(`${what}: ${error.message}`)
  /** Whether `folder` is there and holds a module of `version`, or the refusal of one there that does not. */
  const inPlace = Effect.gen(function*() {
    if (!(yield* fileSystem.exists(folder).pipe(Effect.mapError(failed(`${folder} cannot be read`))))) return false
    yield* checkModule(folder, version).pipe(
      Effect.mapError((error) =>
        notDownloaded(
          `${folder} is there and is no module of version ${version}: ${error.message}; remove it, and run again`
        )
      )
    )
    return true
  })
  if (yield* inPlace) return placed(true)
  const crxFile = joinedAsWritten(resolved, OwnFiles.scratchName("download"))
  const unpacked = joinedAsWritten(resolved, OwnFiles.scratchName("module"))
  const putInPlace = Effect.gen(function*() {
    let file: Uint8Array | undefined
    const problems: Array<string> = []
    for (const url of offer.success.urls) {
      const got = yield* VerifiedDownload.download(url, source.server, crxFile, {
        size: offer.success.size,
        sha256: offer.success.sha256,
        from: "the update server's answer"
      }).pipe(
        Effect.andThen(VerifiedDownload.readVerified(crxFile, offer.success)),
        Effect.result
      )
      yield* Effect.ignore(fileSystem.remove(crxFile, { force: true }))
      if (Result.isSuccess(got)) {
        file = got.success
        break
      }
      problems.push(`${url.host}: ${got.failure.message}`)
    }
    if (file === undefined) return yield* notDownloaded(`The module could not be downloaded: ${problems.join("; ")}`)
    const archive = Crx3.verifiedArchive(file, source.keys)
    if (Result.isFailure(archive)) {
      return yield* notDownloaded(`The module's file is refused: ${archive.failure.reason}`)
    }
    const entries = ZipArchive.entriesOf(archive.success, maxDownloadBytes * 4)
    if (Result.isFailure(entries)) return yield* notDownloaded(`The module's archive is refused: ${entries.failure}`)
    const libraryEntry = entries.success.find(({ kind, name }) => kind === "File" && name === libraryPath.join("/"))
    if (libraryEntry === undefined) {
      return yield* notDownloaded(`The module's archive holds no ${libraryPath.join("/")}`)
    }
    yield* unpack(unpacked, entries.success)
    const record = { length: libraryEntry.bytes.length, sha256: VerifiedDownload.sha256Of(libraryEntry.bytes) }
    yield* OwnFiles.writeSynced(joinedAsWritten(unpacked, recordName), new TextEncoder().encode(JSON.stringify(record)))
      .pipe(Effect.mapError(failed("The module's record could not be written")))
    yield* checkModule(unpacked, version)
    // One step a stop does not cut, so that the cleanup below runs after it, never beside it: the version's folder made,
    // which fails where another made one meanwhile, and the module renamed onto that empty folder of this download's.
    const published = yield* Effect.uninterruptible(Effect.gen(function*() {
      const claimed = yield* Effect.result(fileSystem.makeDirectory(folder, { mode: 0o700 }))
      if (Result.isFailure(claimed)) return Result.fail(claimed.failure)
      const moved = yield* Effect.result(fileSystem.rename(unpacked, folder))
      if (Result.isSuccess(moved)) return Result.succeed(true)
      // Removed only while empty: what another put in it meanwhile, as a copy of the module, stays.
      yield* Effect.ignore(Effect.tryPromise(() => rmdir(folder)))
      return yield* failed(`The module could not be put at ${folder}`)(moved.failure)
    }))
    if (Result.isSuccess(published)) return placed(false)
    // Another download, or anything else, made the version's folder meanwhile: it stands only where it holds the module.
    if (yield* inPlace) return placed(true)
    return yield* failed(`The module could not be put at ${folder}`)(published.failure)
  })
  return yield* putInPlace.pipe(
    Effect.ensuring(Effect.ignore(fileSystem.remove(crxFile, { force: true }))),
    Effect.ensuring(Effect.ignore(fileSystem.remove(unpacked, { recursive: true, force: true })))
  )
})

/** Why the module's archive could not be unpacked. */
const unpackFailed = (error: { readonly message: string }) =>
  notDownloaded(`The module's archive could not be unpacked: ${error.message}`)

/**
 * Writes `entries` into `folder`, a new folder only this user can open, each
 * file only this user's. Each folder is made in a step a stop does not cut,
 * as each file is (`OwnFiles.writeSynced`), so that a stop leaves nothing
 * made after the caller's cleanup has removed `folder`.
 */
const unpack = Effect.fn("WidevineDownload.unpack")(function*(
  folder: string,
  entries: ReadonlyArray<ZipArchive.Entry>
) {
  const fileSystem = yield* FileSystem.FileSystem
  yield* Effect.uninterruptible(fileSystem.makeDirectory(folder, { mode: 0o700 })).pipe(Effect.mapError(unpackFailed))
  for (const entry of entries) {
    const path = joinedAsWritten(folder, ...entry.name.split("/"))
    const parent = entry.kind === "Folder" ? path : joinedAsWritten(folder, ...entry.name.split("/").slice(0, -1))
    yield* Effect.uninterruptible(fileSystem.makeDirectory(parent, { recursive: true, mode: 0o700 })).pipe(
      Effect.mapError(unpackFailed)
    )
    if (entry.kind === "File") yield* OwnFiles.writeSynced(path, entry.bytes).pipe(Effect.mapError(unpackFailed))
  }
})

/**
 * Why a folder above `widevineFolder` could let another account put another
 * folder in its place, or none. Read before anything is made or its mode
 * changed, from the nearest folder of the path that is there, as the system
 * resolves it: where the Widevine folder is there, each folder above it;
 * where it is missing, the folder it would be made in, and each above that.
 * Each one up to the root must be this user's or the system's (user 0), and
 * closed to the writes of its group and of others unless it is sticky, as
 * `/tmp` is, where no account may rename or remove another's entry. Linux
 * alone, the one system the download runs on; elsewhere none is read.
 */
const sharedAbove = Effect.fn("WidevineDownload.sharedAbove")(function*(widevineFolder: string) {
  const fileSystem = yield* FileSystem.FileSystem
  if (process.platform === "win32") return undefined
  const user = process.getuid?.()
  const whole = resolve(widevineFolder)
  let first: string | undefined
  for (let at = whole; first === undefined; at = dirname(at)) {
    const real = yield* fileSystem.realPath(at).pipe(Effect.option)
    if (Option.isSome(real)) first = at === whole ? dirname(real.value) : real.value
    else if (dirname(at) === at) return "no folder of its path is there"
  }
  for (let above = first;; above = dirname(above)) {
    const info = yield* fileSystem.stat(above).pipe(Effect.option)
    if (Option.isNone(info)) return `${above} above it cannot be read`
    const owner = Option.getOrUndefined(info.value.uid)
    if (owner !== 0 && owner !== user) return `${above} above it is another user's`
    if ((info.value.mode & 0o022) !== 0 && (info.value.mode & 0o1000) === 0) {
      return `${above} above it may be changed by other users`
    }
    if (dirname(above) === above) return undefined
  }
})

/** A module's manifest, the field this download reads of it. */
const Manifest = Schema.fromJsonString(Schema.Struct({ version: Schema.String }))

/**
 * Checks that `folder` holds a module of `version`: its `manifest.json`, a
 * regular file read as `OwnFiles.readOwnFile` reads one, so that a named
 * pipe or a long file in its place holds up nothing, names that version;
 * its record (`recordName`), read the same way, gives a length and a
 * SHA-256; and its library (`libraryPath`) is a regular file of that length
 * and SHA-256, as one cut short by a stopped copy, or changed since, is
 * not. Whether the browser can load it is the browser's to judge, as it
 * reads the manifest.
 */
const checkModule = Effect.fn("WidevineDownload.checkModule")(function*(folder: string, version: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const manifest = yield* OwnFiles.readOwnFile(joinedAsWritten(folder, "manifest.json")).pipe(
    Effect.map(Option.flatMap(({ text }) => Schema.decodeUnknownOption(Manifest)(text))),
    Effect.orElseSucceed(() => Option.none())
  )
  if (Option.isNone(manifest) || manifest.value.version !== version) {
    return yield* notDownloaded(`The module's manifest does not name version ${version}, which the server gave`)
  }
  const record = yield* OwnFiles.readOwn(joinedAsWritten(folder, recordName)).pipe(
    Effect.map(Option.flatMap(Schema.decodeUnknownOption(Schema.fromJsonString(ModuleRecord)))),
    Effect.orElseSucceed(() => Option.none())
  )
  if (Option.isNone(record)) {
    return yield* notDownloaded(`The module holds no record of its library (${recordName}) that a download wrote`)
  }
  const { length, sha256 } = record.value
  const libraryFile = joinedAsWritten(folder, ...libraryPath)
  const notTheLibrary = notDownloaded(
    `The module's ${libraryPath.join("/")} is not the library of ${length} bytes its record gives`
  )
  const library = yield* fileSystem.stat(libraryFile).pipe(Effect.option)
  if (Option.isNone(library) || library.value.type !== "File" || Number(library.value.size) !== length) {
    return yield* notTheLibrary
  }
  const bytes = yield* fileSystem.readFile(libraryFile).pipe(Effect.option)
  return yield* Option.isSome(bytes) && VerifiedDownload.sha256Of(bytes.value) === sha256
    ? Effect.void
    : Effect.fail(notTheLibrary)
})
