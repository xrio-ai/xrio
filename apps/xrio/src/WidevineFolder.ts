// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Widevine folder (`Folders.defaultWidevineFolder`), where `xrio browser
 * widevine` puts Google's Widevine module, downloaded (`WidevineDownload`)
 * or copied from Google Chrome (`WidevineCopy`), in a folder of its own,
 * named by its version: how the folder is opened (`open`), how a module
 * there is told whole (`checkModule`, `inPlace`), and how one is put there
 * (`putInPlace`), the same way whichever way it came.
 *
 * The Widevine folder and each version's folder are taken only as real
 * folders of this user's, closed to others, read without following a link,
 * and the folders above the Widevine folder, as the system resolves them,
 * must be closed to others: all read before anything is made, changed or
 * read, and anything else refused and left as it is, so that no other
 * account can change a module once it is checked, nor put another folder in
 * its place.
 */
import { CallerText } from "@xrio-dev/driver"
import { SystemErrors } from "@xrio-dev/engine"
import { Effect, FileSystem, Option, type PlatformError, Schema } from "effect"
import type { Stats } from "node:fs"
import { lstat, realpath } from "node:fs/promises"
import { dirname, isAbsolute } from "node:path"
import { joinedAsWritten } from "./Folders.ts"
import * as LinuxMove from "./LinuxMove.ts"
import * as OwnFiles from "./OwnFiles.ts"
import * as PrivateFile from "./PrivateFile.ts"
import * as VerifiedDownload from "./VerifiedDownload.ts"

/** No module was put in place, downloaded or copied, and why. */
export class WidevineNotSupplied extends Schema.TaggedError<WidevineNotSupplied>()("WidevineNotSupplied", {
  message: Schema.String
}) {}

/** The refusal `message` gives. */
export const notSupplied = (message: string) => new WidevineNotSupplied({ message })

/**
 * Where, within a module's folder, its library for Linux x64 is, as
 * Chromium looks for it (`widevine_cdm_common.h`'s `kWidevineCdmLibraryName`
 * under `_platform_specific/linux_x64`).
 */
export const libraryPath = ["_platform_specific", "linux_x64", "libwidevinecdm.so"] as const

/**
 * The record `putInPlace` writes in a module's folder, before it puts the
 * folder in place: the length and SHA-256 of the module's library and the
 * SHA-256 of its manifest, which the browser reads what the module can do
 * from, as the verified download or the copy read them, and where it came from
 * (`Source`). A folder of a version counts as that version's module only
 * where its library is the one its record gives, so that one cut short or
 * changed since is never taken for it, and where its source is the one the
 * caller asks for, so that a copied module never stands for a download.
 */
export const recordName = ".xrio-module.json"

/** A SHA-256, written as the update protocol writes one: 64 lowercase hexadecimal digits. */
export const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))

/**
 * Where a module came from: the update server's CRX3 file of `crx3`, its
 * SHA-256, verified by Google's signatures; or a copy from Google Chrome,
 * which carries none.
 */
const Source = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("download"), crx3: Sha256 }),
  Schema.Struct({ kind: Schema.Literal("copy") })
])

/** Where a module came from, as its record gives it (`recordName`). */
export type Source = typeof Source.Type

const ModuleRecord = Schema.Struct({
  length: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  sha256: Sha256,
  manifest: Sha256,
  source: Source
})

/** A module's record, as `checkModule` read it: its library's length and SHA-256, its manifest's SHA-256, its source. */
type ModuleRecord = typeof ModuleRecord.Type

/**
 * Why a module, of the record `record`, is not the one a caller asks for, or
 * none where it is: a download asks for one of the CRX3 file the server
 * offers, and a copy for one whose library and manifest are the ones it
 * copies.
 */
export type Wanted = (record: ModuleRecord) => string | undefined

/**
 * A module's version as the updater and the module's manifest write one,
 * four numbers, which also names the module's folder, so that no other
 * text, as one holding a `/` or `..`, ever does.
 */
export const Version = Schema.String.check(Schema.isPattern(/^\d{1,9}(\.\d{1,9}){3}$/u))

/** The longest manifest read, of a module copied or in place: Chrome's is about 1,500 bytes. */
export const maxManifestBytes = 64 * 1024

/** A module's manifest, the field read of it. */
const Manifest = Schema.fromJsonString(Schema.Struct({ version: Schema.String }))

/** The version `text`, a module's `manifest.json`, names, where it names one `Version` takes. */
export const versionInManifest = (text: string): Option.Option<string> =>
  Schema.decodeUnknownOption(Manifest)(text).pipe(
    Option.flatMap(({ version }) => Schema.decodeUnknownOption(Version)(version))
  )

/**
 * How a message, and the span of a read that fails, names a path and a
 * system's error on it: as written, the path whole and the error by Node's
 * message, for the commands, whose output is the user's own; or cleaned
 * (`cleanedNaming`), for a warning the Engine logs and gives, and the spans
 * it exports.
 */
interface Naming {
  readonly path: (path: string) => string
  /** The error, given Node's own text for it, `asWritten`. */
  readonly error: (error: unknown, asWritten: string) => string
  /** The file system's failure on `path`, as the read's span records it and its caller is given it. */
  readonly platformError: (error: PlatformError.PlatformError, path: string) => PlatformError.PlatformError
}

/** Each path whole, and each error by Node's own text. */
const asWrittenNaming: Naming = {
  path: (path) => path,
  error: (_error, asWritten) => asWritten,
  platformError: (error) => error
}

/** Node's own text for `error`, which names the path it failed on. */
const nodeText = (error: unknown) => error instanceof Error ? error.message : String(error)

/**
 * Each path cut on its own as a caller's text is
 * (`CallerText.withoutPlainTextSecrets`), so that what reads as a URL's
 * query, fragment or user info goes and the sentence around it stays; each
 * error by its code alone, as `EACCES`, since Node's message repeats the
 * path uncut; and a file system's failure with its path and description cut
 * the same way, and without the cause that repeats them
 * (`CallerText.withoutPathSecrets`).
 */
const cleanedNaming: Naming = {
  path: CallerText.withoutPlainTextSecrets,
  error: (error) => SystemErrors.codeOf(error) ?? "an error of the system",
  platformError: CallerText.withoutPathSecrets
}

/** What `resolved` rejects with for a resolved path whose bytes are not UTF-8: a value of its own, which no error of Node's can be. */
const notUtf8 = Symbol("not UTF-8")

/**
 * `path` as the system resolves it, links followed, or none where nothing
 * is there: by the system's own call, as `fs.promises.realpath` makes it,
 * since the callback form, which `FileSystem.realPath` uses, reads a `..`
 * after a link as text. The result is read as bytes and taken only where
 * they are UTF-8, as decoding and encoding them again gives them back: Node
 * would put U+FFFD in place of a byte that is not, giving the path of
 * another folder, as one whose name holds U+FFFD itself, or of none. That,
 * and anything else that keeps `path` from being resolved, as a folder on
 * its way this user cannot search, is refused, naming `path` and why, as
 * `naming` names them.
 */
export const resolved = Effect.fn("WidevineFolder.resolved")(function*(path: string, naming: Naming = asWrittenNaming) {
  return yield* Effect.tryPromise({
    try: () =>
      realpath(path, { encoding: "buffer" }).then(
        (bytes) => {
          const text = bytes.toString("utf8")
          return Buffer.from(text, "utf8").equals(bytes) ? Option.some(text) : Promise.reject(notUtf8)
        },
        (error: unknown) => SystemErrors.isMissing(error) ? Option.none<string>() : Promise.reject(error)
      ),
    catch: (error) =>
      notSupplied(`${naming.path(path)} cannot be resolved: ${
        error === notUtf8
          ? "the system resolves it to a path whose name is not UTF-8, which Node cannot give back as it is"
          : naming.error(error, nodeText(error))
      }`)
  })
})

/** What is at `path`, read without following a link, or none where nothing is; a failure named as `naming` names it. */
export const entryAt = Effect.fn("WidevineFolder.entryAt")(function*(path: string, naming: Naming = asWrittenNaming) {
  return yield* Effect.tryPromise({
    try: () =>
      lstat(path).then(
        Option.some,
        (error: unknown) => SystemErrors.isMissing(error) ? Option.none<Stats>() : Promise.reject(error)
      ),
    catch: (error) => notSupplied(`${naming.path(path)} cannot be read: ${naming.error(error, String(error))}`)
  })
})

/**
 * Why `entry`, the Widevine folder or a version's folder as `lstat` reads
 * it, is not a real folder of this user's closed to others, or none: a link,
 * anything but a folder, another account's folder, or one whose group or
 * others may write in it.
 */
const folderProblem = (entry: Stats): string | undefined =>
  entry.isSymbolicLink()
    ? "it is a link"
    : !entry.isDirectory()
    ? "it is not a folder"
    : entry.uid !== process.getuid?.()
    ? "it is another user's"
    : (entry.mode & 0o022) !== 0
    ? "others may write in it"
    : undefined

/**
 * Why `folder`, a whole path as the system resolves it, or any folder above
 * it, could be changed by another account, or none: each must be read by
 * `lstat` as no link, since the system's resolution left none, so that one
 * there now was put in its place since; and each must be this user's or the
 * system's (user 0), and closed to the writes of its group and of others,
 * unless it is sticky, as `/tmp` is, where no account may rename or remove
 * another's entry. Where `own` names `folder`, as "the folder the
 * module is copied from" does, `folder` itself is held to that without the
 * sticky exception, and is called so in the reason; otherwise it counts as
 * one above what the caller reads, as each folder above it does. Each path
 * named as `naming` names it.
 */
export const closedChainProblem = Effect.fn("WidevineFolder.closedChainProblem")(
  function*(folder: string, own?: string, naming: Naming = asWrittenNaming) {
    const user = process.getuid?.()
    for (let at = folder;; at = dirname(at)) {
      const isOwn = own !== undefined && at === folder
      const named = isOwn ? `${own} ${naming.path(at)}` : `${naming.path(at)} above it`
      const entry = yield* entryAt(at, naming)
      if (Option.isNone(entry)) return `${named} cannot be read`
      if (entry.value.isSymbolicLink()) return `${named} is a link`
      const { mode, uid } = entry.value
      if (uid !== 0 && uid !== user) return `${named} is another user's`
      if ((mode & 0o022) !== 0 && (isOwn || (mode & 0o1000) === 0)) return `${named} may be changed by other users`
      if (dirname(at) === at) return undefined
    }
  }
)

/** The path of a Widevine folder refused, and why. */
const refused = (problem: string) => ({ _tag: "Refused" as const, problem })

/**
 * The path of `widevineFolder` read before anything is made, changed or
 * read, in two stretches, or why it could let another account put another
 * folder in its place:
 *
 * - above it, the nearest folder of its path that is there, as the system
 *   resolves it (`resolved`), links followed, since a
 *   link there, as a `/home` that is one, is the system's or this user's
 *   own: that folder and each above it must be closed to others
 *   (`closedChainProblem`), so that no other account can point the path
 *   elsewhere;
 * - from there down, the bound: the folders of the path after it, the
 *   Widevine folder last, which `open` makes or finds one by one, none of
 *   them `..`; the Widevine folder, where it is there, read with `lstat`
 *   and taken only as a real folder of this user's, closed to others
 *   (`folderProblem`).
 *
 * Gives that nearest folder as the system resolves it, the names of the
 * folders after it, and whether the Widevine folder is there. Anything else
 * is refused, any form of it, rather than read further, as is a path the
 * system cannot resolve, or resolves to one that is not UTF-8 (`resolved`).
 * Each path, and each error, named as `naming` names it.
 */
const examinedPath = Effect.fn("WidevineFolder.examinedPath")(function*(
  widevineFolder: string,
  naming: Naming = asWrittenNaming
) {
  if (!isAbsolute(widevineFolder)) return refused("its path is not whole")
  const parts = widevineFolder.split("/").filter((part) => part !== "" && part !== ".")
  const name = parts.at(-1)
  if (name === undefined || name === "..") return refused("its path does not end in a folder's name")
  // The parts above the Widevine folder that are there: the most of them whose path the system resolves.
  const resolvedAbove = (count: number) =>
    resolved(`/${parts.slice(0, count).join("/")}`, naming).pipe(
      Effect.mapError((error) =>
        notSupplied(`The Widevine folder ${naming.path(widevineFolder)} cannot be used: ${error.message}`)
      )
    )
  let above = parts.length - 1
  let nearest = yield* resolvedAbove(above)
  while (Option.isNone(nearest) && above > 0) {
    above -= 1
    nearest = yield* resolvedAbove(above)
  }
  if (Option.isNone(nearest)) return refused("no folder of its path is there")
  const below = parts.slice(above)
  if (below.includes("..")) return refused("its path holds a .. part among the folders still to be made")
  let present = false
  if (above === parts.length - 1) {
    const entry = yield* entryAt(joinedAsWritten(nearest.value, name), naming)
    const notReal = Option.isSome(entry) ? folderProblem(entry.value) : undefined
    if (notReal !== undefined) return refused(notReal)
    present = Option.isSome(entry)
  }
  const chain = yield* closedChainProblem(nearest.value, undefined, naming)
  if (chain !== undefined) return refused(chain)
  return { _tag: "Examined" as const, nearest: nearest.value, below, present }
})

/** Why the Widevine folder `widevineFolder` cannot be used, as `problem` says, in words. */
const unusable = (widevineFolder: string, problem: string) =>
  notSupplied(
    `The Widevine folder ${widevineFolder} cannot be used: ${problem}, so another account could put another folder in `
      + "its place; it is taken only as a real folder of this user's, below folders closed to others"
  )

/**
 * Opens `widevineFolder` to put a module in, after reading its path
 * (`examinedPath`). From the nearest folder there, as the system resolved
 * it, each folder after it is made, private, by one `mkdir` that makes no
 * folder above it, or found there, as another call of this user's may make
 * it meanwhile; and each, made or found, is read with `lstat` and taken
 * only as a real folder of this user's, closed to others (`folderProblem`),
 * before anything is made in it. So nothing is made, nor any mode changed,
 * through a link or in a folder another account made, as it may below a
 * sticky folder such as `/tmp` between the first read and the making: either
 * is refused, and left as it is. The Widevine folder is then made private,
 * and its path, as the system resolves it, is read again whole: it and
 * each folder above it must still be no link, and closed to others
 * (`closedChainProblem`). Gives that path, which every later step uses.
 * Linux alone, the one system a module is put in place on.
 */
export const open = Effect.fn("WidevineFolder.open")(function*(widevineFolder: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const examined = yield* examinedPath(widevineFolder)
  if (examined._tag === "Refused") return yield* unusable(widevineFolder, examined.problem)
  let at = examined.nearest
  for (const name of examined.below) {
    at = joinedAsWritten(at, name)
    const made = at
    yield* Effect.uninterruptible(fileSystem.makeDirectory(made, { mode: 0o700 })).pipe(
      Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void),
      Effect.mapError((error) => notSupplied(`The Widevine folder ${widevineFolder} cannot be made: ${error.message}`))
    )
    const entry = yield* entryAt(made)
    const problem = Option.isNone(entry) ? "it was gone once made" : folderProblem(entry.value)
    if (problem !== undefined) return yield* unusable(widevineFolder, `${made}, as made or found, ${problem}`)
  }
  yield* fileSystem.chmod(at, 0o700).pipe(
    Effect.mapError((error) => notSupplied(`The Widevine folder ${at} cannot be made private: ${error.message}`))
  )
  const after = yield* closedChainProblem(at, "the Widevine folder")
  if (after !== undefined) return yield* unusable(widevineFolder, `once made, ${after}`)
  return at
})

/**
 * Why `entry`, a folder within a module's folder or its library, as `lstat`
 * reads it, is not this user's `kind` closed to others' writes, or none.
 */
const withinProblem = (entry: Option.Option<Stats>, kind: "folder" | "file"): string | undefined =>
  Option.isNone(entry)
    ? "it is not there"
    : entry.value.isSymbolicLink()
    ? "it is a link"
    : (kind === "folder" ? !entry.value.isDirectory() : !entry.value.isFile())
    ? `it is not a ${kind === "folder" ? "folder" : "regular file"}`
    : entry.value.uid !== process.getuid?.()
    ? "it is another user's"
    : (entry.value.mode & 0o022) !== 0
    ? "others may write in it"
    : undefined

/**
 * Checks that `folder` holds a module of `version` that `wanted` takes:
 * its `manifest.json`, a regular file read as `PrivateFile.read` reads one,
 * without following a link and up to `maxManifestBytes`, so that a named
 * pipe or a long file in its place holds up nothing, names that version;
 * its record (`recordName`), read as `OwnFiles.readOwnFile` reads one, gives
 * a length, a SHA-256 and a source, which `wanted` takes, and the SHA-256 of
 * the manifest's bytes as read, never of text decoded from them, in which a
 * byte that is not UTF-8 reads as the U+FFFD another manifest could hold;
 * each folder between
 * it and its library (`libraryPath`) is a real folder, no link, of this
 * user's, closed to others; its manifest and its record, where there, are
 * regular files of this user's, closed to others; and its library is a
 * regular file of this user's, closed to others, of that length and
 * SHA-256, as one cut short by a stopped copy, or changed since, is not. So
 * no other account can change the library, nor what the browser reads of
 * the module, once it is checked. Whether the browser can load it is the
 * browser's to judge, as it reads the manifest. Each path and error its
 * refusal names, and each failed read's span records, as `naming` names it.
 */
const checkModule = Effect.fn("WidevineFolder.checkModule")(function*(
  folder: string,
  version: string,
  wanted: Wanted,
  naming: Naming = asWrittenNaming
) {
  const fileSystem = yield* FileSystem.FileSystem
  // The manifest, which the browser reads what the module can do from, and the record of what was checked, each
  // this user's alone where it is there, as the library is: one another account may write in could be changed, and
  // its digest with it, once checked.
  for (const name of ["manifest.json", recordName]) {
    const entry = yield* entryAt(joinedAsWritten(folder, name), naming)
    const problem = Option.isSome(entry) ? withinProblem(entry, "file") : undefined
    if (problem !== undefined) return yield* notSupplied(`The module's ${name}: ${problem}`)
  }
  const manifestFile = joinedAsWritten(folder, "manifest.json")
  const read = yield* PrivateFile.read(
    manifestFile,
    maxManifestBytes,
    (error) => naming.platformError(error, manifestFile)
  ).pipe(Effect.orElseSucceed(() => undefined))
  const manifestBytes = read?.kind === "File" ? read.bytes : undefined
  const named = manifestBytes === undefined ? Option.none() : versionInManifest(new TextDecoder().decode(manifestBytes))
  if (manifestBytes === undefined || Option.isNone(named) || named.value !== version) {
    return yield* notSupplied(`The module's manifest does not name version ${version}`)
  }
  const manifestSha256 = VerifiedDownload.sha256Of(manifestBytes)
  const record = yield* OwnFiles.readOwn(
    joinedAsWritten(folder, recordName),
    (error) => naming.error(error, nodeText(error))
  ).pipe(
    Effect.map(Option.flatMap(Schema.decodeUnknownOption(Schema.fromJsonString(ModuleRecord)))),
    Effect.orElseSucceed(() => Option.none())
  )
  if (Option.isNone(record)) {
    return yield* notSupplied(`The module holds no record of its library (${recordName}) that xrio wrote`)
  }
  const notWanted = wanted(record.value)
  if (notWanted !== undefined) return yield* notSupplied(notWanted)
  const { length, sha256 } = record.value
  // Each folder down to the library, and the library, read without following a link.
  for (let depth = 1; depth <= libraryPath.length; depth += 1) {
    const at = joinedAsWritten(folder, ...libraryPath.slice(0, depth))
    const problem = withinProblem(yield* entryAt(at, naming), depth < libraryPath.length ? "folder" : "file")
    if (problem !== undefined) {
      return yield* notSupplied(`The module's ${libraryPath.slice(0, depth).join("/")}: ${problem}`)
    }
  }
  const libraryFile = joinedAsWritten(folder, ...libraryPath)
  const notTheLibrary = notSupplied(
    `The module's ${libraryPath.join("/")} is not the library of ${length} bytes its record gives`
  )
  if (manifestSha256 !== record.value.manifest) {
    return yield* notSupplied("The module's manifest.json is not the one its record gives")
  }
  const library = yield* entryAt(libraryFile, naming)
  if (Option.isNone(library) || library.value.size !== length) return yield* notTheLibrary
  const bytes = yield* fileSystem.readFile(libraryFile).pipe(Effect.option)
  return yield* Option.isSome(bytes) && VerifiedDownload.sha256Of(bytes.value) === sha256
    ? Effect.void
    : Effect.fail(notTheLibrary)
})

/**
 * Whether `folder`, a version's folder, is there and is a real folder of
 * this user's (`folderProblem`) that holds a module of `version` that
 * `wanted` takes (`checkModule`): false where nothing is there, and a
 * refusal of one there that is not, or does not, which is left as it is.
 */
export const inPlace = Effect.fn("WidevineFolder.inPlace")(function*(
  folder: string,
  version: string,
  wanted: Wanted
) {
  const entry = yield* entryAt(folder)
  if (Option.isNone(entry)) return false
  const notReal = folderProblem(entry.value)
  if (notReal !== undefined) {
    return yield* notSupplied(
      `${folder} is there and ${notReal}; it is taken only as a real folder of this user's; remove it, and run again`
    )
  }
  yield* checkModule(folder, version, wanted).pipe(
    Effect.mapError((error) =>
      notSupplied(
        `${folder} is there and is no module of version ${version}: ${error.message}; remove it, and run again`
      )
    )
  )
  return true
})

/** What was put in place: the module's version, and its folder, which was put there or found there already. */
export interface Placed {
  readonly version: string
  readonly folder: string
  readonly inPlaceAlready: boolean
}

/**
 * Puts a module of `version`, whose library is `library` and whose manifest
 * is `manifest`, which `write` writes too, from `source`, in
 * its version's folder in `widevineFolder`, a Widevine folder as `open`
 * gave it, that `inPlace` found no module in: `write` writes the module's
 * files into a new folder of this call's own, private, in steps a stop does
 * not cut, as `OwnFiles.writeSynced` and a folder made uninterruptibly are;
 * then the record of `library` and `source` (`recordName`) is written beside
 * them, and the folder is checked as a module of `version` (`checkModule`).
 * Where a folder of the version is made meanwhile, it stands only where
 * `wanted` takes the module it holds. It is put in place
 * by renaming it to its version's folder only where nothing has that name
 * (`LinuxMove.renameWithoutReplacing`), in a step a stop does not cut: so it
 * never replaces a folder another made meanwhile, empty or not, and once
 * that step has begun the module is put in place, whatever stops the call.
 * Where that rename cannot be made, it is refused, and never falls back to
 * one that could replace. Whatever fails or stops it before then, nothing
 * of its own is left in the Widevine folder.
 */
export const putInPlace = Effect.fn("WidevineFolder.putInPlace")(function*<E, R>(input: {
  readonly widevineFolder: string
  readonly version: string
  readonly library: Uint8Array
  readonly manifest: Uint8Array
  readonly source: Source
  readonly wanted: Wanted
  readonly write: (folder: string) => Effect.Effect<void, E, R>
}) {
  const fileSystem = yield* FileSystem.FileSystem
  const { library, manifest, source, version, wanted, widevineFolder } = input
  const folder = joinedAsWritten(widevineFolder, version)
  const placed = (inPlaceAlready: boolean): Placed => ({ version, folder, inPlaceAlready })
  const failed = (what: string) => (error: { readonly message: string }) => notSupplied(`${what}: ${error.message}`)
  if (library.length === 0) return yield* notSupplied(`The module's ${libraryPath.join("/")} has no bytes in it`)
  const staged = joinedAsWritten(widevineFolder, OwnFiles.scratchName("module"))
  return yield* Effect.gen(function*() {
    yield* Effect.uninterruptible(fileSystem.makeDirectory(staged, { mode: 0o700 })).pipe(
      Effect.mapError(failed("The module's folder could not be made"))
    )
    yield* input.write(staged)
    const record: ModuleRecord = {
      length: library.length,
      sha256: VerifiedDownload.sha256Of(library),
      manifest: VerifiedDownload.sha256Of(manifest),
      source
    }
    yield* OwnFiles.writeSynced(joinedAsWritten(staged, recordName), new TextEncoder().encode(JSON.stringify(record)))
      .pipe(Effect.mapError(failed("The module's record could not be written")))
    yield* checkModule(staged, version, () => undefined)
    // One step a stop does not cut, so that the cleanup below runs after it, never beside it: the module renamed to the
    // version's folder only where nothing has that name.
    const taken = yield* LinuxMove.renameWithoutReplacing(staged, folder).pipe(
      Effect.as(false),
      Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(true)),
      Effect.mapError(failed(`The module could not be put at ${folder}`)),
      Effect.uninterruptible
    )
    if (!taken) return placed(false)
    // Another call, or anything else, made the version's folder meanwhile: it stands only where it holds the module.
    if (yield* inPlace(folder, version, wanted)) return placed(true)
    return yield* notSupplied(`The module could not be put at ${folder}: a folder there was gone once looked at`)
  }).pipe(Effect.ensuring(Effect.ignore(fileSystem.remove(staged, { recursive: true, force: true }))))
})

/** Why the module's files could not be written. */
const notWritten = (error: { readonly message: string }) =>
  notSupplied(`The module's files could not be written: ${error.message}`)

/**
 * Writes `files`, each a path within a module's folder and its bytes, into
 * `folder`, a new folder only this user can open, each file only this
 * user's. Each folder is made in a step a stop does not cut, as each file
 * is (`OwnFiles.writeSynced`), so that a stop leaves nothing made after the
 * caller's cleanup has removed `folder`. A path's folders are made before
 * its file; a path of no bytes ending in `/` is a folder alone.
 */
export const writeFiles = Effect.fn("WidevineFolder.writeFiles")(function*(
  folder: string,
  files: ReadonlyArray<{ readonly name: string; readonly bytes?: Uint8Array }>
) {
  const fileSystem = yield* FileSystem.FileSystem
  for (const { name, bytes } of files) {
    const parts = name.split("/").filter((part) => part !== "")
    const parent = joinedAsWritten(folder, ...(bytes === undefined ? parts : parts.slice(0, -1)))
    yield* Effect.uninterruptible(fileSystem.makeDirectory(parent, { recursive: true, mode: 0o700 })).pipe(
      Effect.mapError(notWritten)
    )
    if (bytes !== undefined) {
      yield* OwnFiles.writeSynced(joinedAsWritten(folder, ...parts), bytes).pipe(Effect.mapError(notWritten))
    }
  }
})

/**
 * The order of two `Version`s by their four numbers: below 0 where `a` is
 * older, so that the copy and the Engine take the same module as newest.
 */
export const compareVersions = (a: string, b: string): number => {
  const [left, right] = [a.split(".").map(Number), b.split(".").map(Number)]
  for (let at = 0; at < 4; at += 1) {
    const difference = (left[at] ?? 0) - (right[at] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/** Why the module in `folder` is not loaded, as `found` warns of it. */
const notLoaded = (folder: string, why: string) => `Google's Widevine module in ${folder} is not loaded: ${why}`

/** What `found` gives where it takes no module: `warnings` alone. */
const none = (warnings: ReadonlyArray<string>): Looked => ({ module: Option.none(), warnings })

/** A module `found` takes: its version, and its folder, as the system resolves the Widevine folder above it. */
interface Found {
  readonly version: string
  readonly folder: string
}

/**
 * What `found` read in a Widevine folder: the module it takes, if any, and
 * a warning for each it does not, naming the folder and why, in the order
 * they were read.
 */
export interface Looked {
  readonly module: Option.Option<Found>
  readonly warnings: ReadonlyArray<string>
}

/**
 * The newest module in `widevineFolder`, read without making or changing
 * anything, for a browser to load: its path held to the bound `open` holds
 * it to (`examinedPath`), and each folder in it named as a `Version` checked
 * as `inPlace` checks one, a real folder of this user's closed to others
 * that holds a whole module (`checkModule`), from either source, newest
 * first, until one is. A Widevine folder that is not there gives none and
 * no warning, whatever the folders above it are. A path that fails the
 * bound gives none and its warning; a version's folder
 * that is not whole gives its warning, and the next is read. A name that is
 * no version's, as a folder a stopped `putInPlace` left, is passed over,
 * since no browser is given it. A browser loads whatever library the folder
 * holds, so none is given that could not be checked. Each warning names its
 * paths cut on their own as a caller's text is, and a system's error by its
 * code (`cleanedNaming`), so that it keeps its reason; and each read that
 * fails records its path on its span cut the same way, so that the Engine's
 * traces export none whole.
 */
export const found = Effect.fn("WidevineFolder.found")(function*(widevineFolder: string) {
  const fileSystem = yield* FileSystem.FileSystem
  // Each path a warning names, or a failed read's span records, cut on its own, and each error named by its code, so
  // that the sentence keeps its reason and no span exports what was cut.
  const naming = cleanedNaming
  // A Widevine folder that is not there holds no module whatever the folders above it are, so their bound, which is
  // for a folder a module is read from, is not read: as where a cache folder shared with the user's group holds none.
  // A read that fails for another reason goes on to the bound, which says why.
  const there = yield* entryAt(widevineFolder, naming).pipe(Effect.map(Option.isSome), Effect.orElseSucceed(() => true))
  if (isAbsolute(widevineFolder) && !there) return none([])
  // A path that cannot be read is refused in a sentence of its own, which is the warning.
  const examined = yield* examinedPath(widevineFolder, naming).pipe(
    Effect.catch((error) => Effect.succeed({ _tag: "Failed" as const, warning: error.message }))
  )
  if (examined._tag === "Failed") return none([examined.warning])
  if (examined._tag === "Refused") return none([unusable(naming.path(widevineFolder), examined.problem).message])
  if (!examined.present) return none([])
  const folder = joinedAsWritten(examined.nearest, ...examined.below)
  const names = yield* fileSystem.readDirectory(folder).pipe(Effect.option)
  if (Option.isNone(names)) return none([notLoaded(naming.path(folder), "the folder cannot be read")])
  const versions = names.value.filter((name) => Schema.is(Version)(name)).toSorted((a, b) => compareVersions(b, a))
  const warnings: Array<string> = []
  for (const version of versions) {
    const at = joinedAsWritten(folder, version)
    const entry = yield* entryAt(at, naming).pipe(Effect.option, Effect.map(Option.flatten))
    const notReal = Option.isSome(entry) ? folderProblem(entry.value) : "it cannot be read"
    const problem = notReal ?? (yield* checkModule(at, version, () => undefined, naming).pipe(
      Effect.as(undefined),
      Effect.catch((error) => Effect.succeed(error.message))
    ))
    if (problem === undefined) return { module: Option.some({ version, folder: at }), warnings } satisfies Looked
    warnings.push(notLoaded(naming.path(at), problem))
  }
  return none(warnings)
})
