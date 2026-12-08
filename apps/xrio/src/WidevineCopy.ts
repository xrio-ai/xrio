// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Google's Widevine module, copied at the user's request from Google
 * Chrome's own, as `xrio browser widevine copy` copies it, and put in the
 * Widevine folder as a downloaded one is (`WidevineFolder.putInPlace`).
 * Nothing is fetched: the module is read from a folder on this machine,
 * one the user names or one of the two Chrome keeps one in
 * (`Folders.chromePackageWidevineFolder`, `Folders.chromeUpdatesWidevineFolder`).
 *
 * A copied module carries no signature to check, as a downloaded one does,
 * so what vouches for it is where it is read from: a folder that no account
 * but this user and the system's may change, nor any folder above it, as
 * the system resolves its path (`WidevineFolder.closedChainProblem`); its
 * folders and files within it read without following a link, each this
 * user's or the system's and closed to others' writes. Its manifest must
 * name a version as the updater writes one, and its library must be a
 * 64-bit ELF file for x86-64, the one kind Xrio Browser on Linux x64 loads.
 */
import { SystemErrors } from "@xrio-dev/engine"
import { Effect, Option, Schema } from "effect"
import { readdir } from "node:fs/promises"
import { joinedAsWritten } from "./Folders.ts"
import * as LinuxMove from "./LinuxMove.ts"
import * as PrivateFile from "./PrivateFile.ts"
import * as VerifiedDownload from "./VerifiedDownload.ts"
import * as WidevineFolder from "./WidevineFolder.ts"
import { libraryPath, maxManifestBytes, notSupplied, Version, type WidevineNotSupplied } from "./WidevineFolder.ts"

/** The longest library read: Chrome's was 21,965,296 bytes in December 2026. */
const maxLibraryBytes = 128 * 1024 * 1024

/** A module as read from a folder: the folder, as the system resolves it, its version, and its two files' bytes. */
interface Found {
  readonly folder: string
  readonly version: string
  readonly manifest: Uint8Array
  readonly library: Uint8Array
}

/**
 * Where Google Chrome keeps a module: its package's folder, and the folder
 * of its updates' folders, or why that one cannot be named, as from a
 * variable that names no folder that can be used, which keeps no module in
 * the package's folder from being copied.
 */
export interface ChromePlaces {
  readonly installed: string
  readonly updated: Effect.Effect<string, WidevineNotSupplied>
}

/**
 * The bytes of `file`, as `PrivateFile.read` reads one: by its name without
 * following a link, opened without waiting and not through a link, from the
 * entry it found, and read to its end, however few bytes each read gives,
 * up to `limit`; taken only where it is a regular file of this user's or
 * the system's, that neither its group nor others may write. So a named
 * pipe, a link, or a file another account could change in its place is
 * never taken.
 */
const readClosedFile = Effect.fn("WidevineCopy.readClosedFile")(function*(file: string, limit: number) {
  const read = yield* PrivateFile.read(file, limit).pipe(
    Effect.mapError((error) => notSupplied(`${file} cannot be read: ${error.message}`))
  )
  const refused = (problem: string) => notSupplied(`${file}: ${problem}`)
  if (read === undefined) return yield* refused("it is not there")
  if (read.kind !== "File") {
    return yield* refused(
      read.kind === "SymbolicLink"
        ? "it is a link"
        : read.kind === "Replaced"
        ? "it was replaced as it was read"
        : "it is not a regular file"
    )
  }
  // Linux alone, the one system the copy runs on, gives a file's owner and mode; Windows gives an access list.
  if (!("uid" in read)) return yield* refused("its owner and mode cannot be read on this system")
  if (read.uid !== 0 && read.uid !== process.getuid?.()) return yield* refused("it is another user's")
  if ((read.mode & 0o022) !== 0) return yield* refused("others may write it")
  if (read.bytes === undefined) return yield* refused(`it is longer than ${limit} bytes`)
  return new Uint8Array(read.bytes)
})

/** Whether `bytes` start as a 64-bit, little-endian ELF file for x86-64 does: its class, its order and its machine. */
const isElfForX64 = (bytes: Uint8Array) =>
  bytes.length >= 20
  && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46
  && bytes[4] === 2 && bytes[5] === 1
  && bytes[18] === 0x3e && bytes[19] === 0

/**
 * The module in `folder`, as the module's comment says it is read, or why
 * none can be taken from there: none where `folder` is not there.
 */
const readModule = Effect.fn("WidevineCopy.readModule")(function*(folder: string) {
  // Only a path that is not there counts as no module: one that cannot be resolved, as through a folder this user
  // cannot search, or that resolves to a path that is not UTF-8, is named with why.
  const resolved = yield* WidevineFolder.resolved(folder)
  if (Option.isNone(resolved)) return Option.none<Found>()
  const chain = yield* WidevineFolder.closedChainProblem(resolved.value, "the folder")
  if (chain !== undefined) return yield* notSupplied(chain)
  // The folders between it and the library, which may be neither links nor open to others.
  for (let depth = 1; depth < libraryPath.length; depth += 1) {
    const inner = joinedAsWritten(resolved.value, ...libraryPath.slice(0, depth))
    const entry = yield* WidevineFolder.entryAt(inner)
    const problem = Option.isNone(entry)
      ? "it is not there"
      : entry.value.isSymbolicLink()
      ? "it is a link"
      : !entry.value.isDirectory()
      ? "it is not a folder"
      : entry.value.uid !== 0 && entry.value.uid !== process.getuid?.()
      ? "it is another user's"
      : (entry.value.mode & 0o022) !== 0
      ? "others may write in it"
      : undefined
    if (problem !== undefined) return yield* notSupplied(`${inner}: ${problem}`)
  }
  const manifest = yield* readClosedFile(joinedAsWritten(resolved.value, "manifest.json"), maxManifestBytes)
  const version = WidevineFolder.versionInManifest(new TextDecoder().decode(manifest))
  if (Option.isNone(version)) {
    return yield* notSupplied(`${resolved.value}'s manifest.json names no version of four numbers`)
  }
  const library = yield* readClosedFile(joinedAsWritten(resolved.value, ...libraryPath), maxLibraryBytes)
  if (!isElfForX64(library)) {
    return yield* notSupplied(`${resolved.value}'s ${libraryPath.join("/")} is no 64-bit ELF library for x86-64`)
  }
  return Option.some<Found>({ folder: resolved.value, version: version.value, manifest, library })
})

/** The order of two versions of four numbers each: below 0 where `a` is older. */
const compareVersions = (a: string, b: string) => {
  const [left, right] = [a.split(".").map(Number), b.split(".").map(Number)]
  for (let at = 0; at < 4; at += 1) {
    const difference = (left[at] ?? 0) - (right[at] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * The folders Chrome's updates made in `updated`, each named by its
 * module's version, or why they cannot be listed: none where `updated` is
 * not there. Anything else there, as the file that names the latest, is
 * not one.
 */
const updatesIn = Effect.fn("WidevineCopy.updatesIn")(function*(updated: string) {
  return yield* Effect.tryPromise({
    try: () =>
      readdir(updated).then(
        (names) => names.filter(Schema.is(Version)).map((version) => joinedAsWritten(updated, version)),
        (error: unknown) => SystemErrors.isMissing(error) ? [] : Promise.reject(error)
      ),
    catch: (error) =>
      notSupplied(`${updated} cannot be listed: ${error instanceof Error ? error.message : String(error)}`)
  })
})

/**
 * The module to copy: from `named`, a folder the user names, where given,
 * which must hold one; otherwise the newest of those in Chrome's folders,
 * which `places` gives, read only then: its package's, and each version's
 * folder its updates made. A module found that cannot be taken, a folder of
 * updates that cannot be named or listed, is passed over for another, and
 * named in the refusal where none can be taken. Only the newest module
 * read so far is kept, with its library.
 */
const found = Effect.fn("WidevineCopy.found")(function*(named: Option.Option<string>, places: ChromePlaces) {
  if (Option.isSome(named)) {
    const module = yield* readModule(named.value).pipe(
      Effect.mapError((error) => notSupplied(`No module can be copied from ${named.value}: ${error.message}`))
    )
    if (Option.isNone(module)) return yield* notSupplied(`No module can be copied from ${named.value}: it is not there`)
    return module.value
  }
  const { installed } = places
  const passedOver: Array<string> = []
  const passOver = (error: WidevineNotSupplied) => Effect.sync(() => passedOver.push(error.message))
  // The updates' folder only where it can be named: the package's folder is read whatever keeps it from being so.
  const updated = yield* places.updated.pipe(Effect.tapError(passOver), Effect.option)
  const updates = Option.isNone(updated) ? [] : yield* updatesIn(updated.value).pipe(
    Effect.catch((error) => passOver(error).pipe(Effect.as([])))
  )
  let newest: Found | undefined
  for (const folder of [installed, ...updates]) {
    const module = yield* readModule(folder).pipe(Effect.result)
    if (module._tag === "Failure") passedOver.push(module.failure.message)
    else if (
      Option.isSome(module.success)
      && (newest === undefined || compareVersions(module.success.value.version, newest.version) > 0)
    ) {
      newest = module.success.value
    }
  }
  if (newest !== undefined) return newest
  // A folder of updates that cannot be named is among those passed over.
  if (passedOver.length > 0 || Option.isNone(updated)) {
    return yield* notSupplied(`No module of Google Chrome's can be copied: ${passedOver.join("; ")}`)
  }
  return yield* notSupplied(
    `Google Chrome's Widevine module is in neither ${installed} nor ${updated.value}: install Google Chrome, `
      + "or name a folder that holds the module with --from"
  )
})

/** What a copy did: the module put in place, or found there, and the folder it was read from. */
interface Copied extends WidevineFolder.Placed {
  readonly from: string
}

/**
 * Copies the module `found` gives for `named` and `places` into
 * `widevineFolder`, opened as `WidevineFolder.open` opens it: its manifest
 * and its library, which are what Xrio Browser reads of a module, put in
 * place by `WidevineFolder.putInPlace`. Where a module of its version is in
 * place already whose library and manifest are both the ones it would copy
 * (`WidevineFolder.inPlace`), downloaded or copied, nothing is copied; one
 * of that version with another library or another manifest is refused, and
 * left as it is.
 */
export const copy = Effect.fn("WidevineCopy.copy")(function*(
  widevineFolder: string,
  named: Option.Option<string>,
  places: ChromePlaces
) {
  // Where the module could not be put in place, as on a Node without node:ffi, nothing is read or copied.
  yield* LinuxMove.ready().pipe(
    Effect.mapError((error) => notSupplied(`The module cannot be put in place on this system: ${error.message}`))
  )
  const module = yield* found(named, places)
  const resolved = yield* WidevineFolder.open(widevineFolder)
  const folder = joinedAsWritten(resolved, module.version)
  const sha256 = VerifiedDownload.sha256Of(module.library)
  const manifestSha256 = VerifiedDownload.sha256Of(module.manifest)
  const wanted: WidevineFolder.Wanted = (record) =>
    record.sha256 !== sha256
      ? `it holds another library than the one in ${module.folder}`
      : record.manifest !== manifestSha256
      ? `it holds another manifest than the one in ${module.folder}`
      : undefined
  if (yield* WidevineFolder.inPlace(folder, module.version, wanted)) {
    return { version: module.version, folder, inPlaceAlready: true, from: module.folder } satisfies Copied
  }
  const placed = yield* WidevineFolder.putInPlace({
    widevineFolder: resolved,
    version: module.version,
    library: module.library,
    manifest: module.manifest,
    source: { kind: "copy" },
    wanted,
    write: (staged) =>
      WidevineFolder.writeFiles(staged, [
        { name: "manifest.json", bytes: module.manifest },
        { name: libraryPath.join("/"), bytes: module.library }
      ])
  })
  return { ...placed, from: module.folder } satisfies Copied
})
