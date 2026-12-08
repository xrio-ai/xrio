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
 * Only then is its archive unpacked (`ZipArchive`) and put in place, as a
 * copied module is (`WidevineFolder.putInPlace`), so that a browser starting
 * meanwhile finds the module whole or not at all.
 */
import { ReleaseList } from "@xrio-dev/engine"
import { Context, Duration, Effect, FileSystem, Option, Result, Schema } from "effect"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import * as Crx3 from "./Crx3.ts"
import { joinedAsWritten } from "./Folders.ts"
import * as LinuxMove from "./LinuxMove.ts"
import * as OwnFiles from "./OwnFiles.ts"
import * as PathNaming from "./PathNaming.ts"
import * as VerifiedDownload from "./VerifiedDownload.ts"
import { libraryPath, notSupplied as notDownloaded, Sha256, Version, WidevineNotSupplied } from "./WidevineFolder.ts"
import * as WidevineFolder from "./WidevineFolder.ts"
import * as ZipArchive from "./ZipArchive.ts"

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
  return yield* Effect.callback<string, WidevineNotSupplied>((resume) => {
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

/**
 * Asks the update server of the source in `UpdateSource` for the module for
 * a browser of `browserVersion` and puts it in `widevineFolder`, in a folder
 * named by its version. The Widevine folder is opened as
 * `WidevineFolder.open` opens it, its path read before anything is made,
 * changed or read. A folder of the version offered there already stands for
 * it where it is a real folder of this user's that holds a module of that
 * version downloaded from the very file the server offers
 * (`WidevineFolder.inPlace`), and nothing is downloaded; one that is not, or
 * does not, as a module copied from Google Chrome does not, is refused, and
 * left as it is. Otherwise the offer's
 * addresses are tried in turn, each download verified as the module's
 * comment says, and the module put in place (`WidevineFolder.putInPlace`):
 * once that step's rename has begun, the module is put in place, whatever
 * stops the download. Whatever fails or stops it before then, nothing of
 * its own is left but the Widevine folder and the folders made above it.
 * Each path its refusal names, and each step that fails records on its
 * span, named as `naming` names it.
 */
export const download = Effect.fn("WidevineDownload.download")(function*(
  widevineFolder: string,
  browserVersion: string,
  naming: PathNaming.PathNaming = PathNaming.asWritten
) {
  const fileSystem = yield* FileSystem.FileSystem
  const source = yield* UpdateSource
  // Where the module could not be put in place, as on a Node without node:ffi, nothing is asked or downloaded.
  yield* LinuxMove.ready().pipe(
    Effect.mapError((error) => notDownloaded(`The module cannot be put in place on this system: ${error.message}`))
  )
  const id = Crx3.idOfKeyHash(source.keys.component)
  const offer = offerIn(yield* post(source.server, checkBody(source.keys, browserVersion)), id)
  if (Result.isFailure(offer)) return yield* notDownloaded(`The update server ${offer.failure}`)
  const { version } = offer.success
  const resolved = yield* WidevineFolder.open(widevineFolder, naming)
  const folder = joinedAsWritten(resolved, version)
  // Only a module of the very file the server offers, verified when it was downloaded, stands for this download: one
  // copied from Google Chrome carries no signature, and one of another file of the version is not the one offered.
  const wanted: WidevineFolder.Wanted = (record) =>
    record.source.kind === "copy"
      ? "it was copied from Google Chrome, not downloaded from the update server"
      : record.source.crx3 !== offer.success.sha256
      ? `it was downloaded from another file than the one of SHA-256 ${offer.success.sha256} the update server offers`
      : undefined
  if (yield* WidevineFolder.inPlace(folder, version, wanted, naming)) {
    return { version, folder, inPlaceAlready: true } satisfies WidevineFolder.Placed
  }
  const crxFile = joinedAsWritten(resolved, OwnFiles.scratchName("download"))
  return yield* Effect.gen(function*() {
    let file: Uint8Array | undefined
    const problems: Array<string> = []
    for (const url of offer.success.urls) {
      const got = yield* VerifiedDownload.download(url, source.server, crxFile, {
        size: offer.success.size,
        sha256: offer.success.sha256,
        from: "the update server's answer"
      }, { naming }).pipe(
        Effect.andThen(VerifiedDownload.readVerified(crxFile, offer.success, naming)),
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
    if (libraryEntry === undefined || libraryEntry.bytes.length === 0) {
      return yield* notDownloaded(`The module's archive holds no ${libraryPath.join("/")} with bytes in it`)
    }
    const manifestEntry = entries.success.find(({ kind, name }) => kind === "File" && name === "manifest.json")
    if (manifestEntry === undefined || manifestEntry.kind !== "File") {
      return yield* notDownloaded("The module's archive holds no manifest.json")
    }
    return yield* WidevineFolder.putInPlace({
      widevineFolder: resolved,
      version,
      library: libraryEntry.bytes,
      manifest: manifestEntry.bytes,
      source: { kind: "download", crx3: offer.success.sha256 },
      wanted,
      naming,
      write: (staged) =>
        WidevineFolder.writeFiles(
          staged,
          entries.success.map((entry) => entry.kind === "File" ? entry : { name: entry.name }),
          naming
        )
    })
  }).pipe(Effect.ensuring(Effect.ignore(fileSystem.remove(crxFile, { force: true }))))
})
