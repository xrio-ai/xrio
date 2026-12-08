// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Google's Widevine module, copied at the user's request from Google
 * Chrome's own, as `xrio browser widevine copy` copies it, and put in the
 * Widevine folder as a downloaded one is (`WidevineFolder.putInPlace`).
 * Nothing is fetched: the module is read from a folder on this machine,
 * one the user names or one of the two Chrome keeps one in
 * (`Folders.chromeWidevineFolders`).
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
import { SessionPool } from "@xrio-dev/engine"
import { Effect, Option, Result, Schema } from "effect"
import { constants } from "node:fs"
import { open, readdir } from "node:fs/promises"
import { joinedAsWritten } from "./Folders.ts"
import * as WidevineFolder from "./WidevineFolder.ts"
import { libraryPath, notSupplied, Version } from "./WidevineFolder.ts"

/** The longest manifest read: Chrome's is about 1,500 bytes. */
const maxManifestBytes = 64 * 1024

/** The longest library read: Chrome's was about 20 MB in December 2026. */
const maxLibraryBytes = 128 * 1024 * 1024

/** A module as read from a folder: the folder, as the system resolves it, its version, and its two files' bytes. */
export interface Found {
  readonly folder: string
  readonly version: string
  readonly manifest: Uint8Array
  readonly library: Uint8Array
}

/** Why a call failed, in words. */
const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error)

/**
 * The bytes of `file`, opened without waiting and not through a link, and
 * read only once the open file shows it is a regular file, this user's or
 * the system's, that neither its group nor others may write, of `limit`
 * bytes at most; or why it is refused. So a named pipe, a link, or a file
 * another account could change in its place is never read.
 */
const readClosedFile = (file: string, limit: number): Effect.Effect<Uint8Array, WidevineFolder.WidevineNotSupplied> =>
  Effect.gen(function*() {
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
    const handle = yield* Effect.tryPromise({
      try: () => open(file, flags),
      catch: (error) =>
        notSupplied(
          `${file} cannot be read: ${
            error instanceof Error && "code" in error && error.code === "ELOOP" ? "it is a link" : reasonOf(error)
          }`
        )
    })
    return yield* Effect.gen(function*() {
      const info = yield* Effect.tryPromise({
        try: () => handle.stat(),
        catch: (error) => notSupplied(`${file} cannot be read: ${reasonOf(error)}`)
      })
      const problem = !info.isFile()
        ? "it is not a regular file"
        : info.uid !== 0 && info.uid !== process.getuid?.()
        ? "it is another user's"
        : (info.mode & 0o022) !== 0
        ? "others may write it"
        : info.size > limit
        ? `it is longer than ${limit} bytes`
        : undefined
      if (problem !== undefined) return yield* notSupplied(`${file}: ${problem}`)
      // One byte past its size, so that a file grown since its size was read is refused too.
      const buffer = Buffer.alloc(info.size + 1)
      const { bytesRead } = yield* Effect.tryPromise({
        try: () => handle.read(buffer, 0, buffer.length, 0),
        catch: (error) => notSupplied(`${file} cannot be read: ${reasonOf(error)}`)
      })
      if (bytesRead !== info.size) return yield* notSupplied(`${file}: it changed as it was read`)
      return new Uint8Array(buffer.subarray(0, bytesRead))
    }).pipe(Effect.ensuring(Effect.ignore(Effect.tryPromise(() => handle.close()))))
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
export const readModule = Effect.fn("WidevineCopy.readModule")(function*(folder: string) {
  const resolved = yield* SessionPool.resolvedBySystem(folder)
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
 * The module to copy: from `named`, a folder the user names, where given,
 * which must hold one; otherwise the newest of those in Chrome's folders,
 * `places`: its package's, and each version's folder its updates made. A
 * module found that cannot be taken is passed over for another, and named
 * in the refusal where none can be taken.
 */
export const found = Effect.fn("WidevineCopy.found")(function*(
  named: Option.Option<string>,
  places: { readonly installed: string; readonly updated: string }
) {
  if (Option.isSome(named)) {
    const module = yield* readModule(named.value).pipe(
      Effect.mapError((error) => notSupplied(`No module can be copied from ${named.value}: ${error.message}`))
    )
    if (Option.isNone(module)) return yield* notSupplied(`No module can be copied from ${named.value}: it is not there`)
    return module.value
  }
  const updates = yield* SessionPool.resolvedBySystem(places.updated)
  // Each folder Chrome's updates made is named by its module's version; anything else there is not one.
  const versions = Option.isNone(updates)
    ? []
    : yield* Effect.tryPromise(() => readdir(updates.value)).pipe(
      Effect.map((names) => names.filter(Schema.is(Version))),
      Effect.orElseSucceed((): ReadonlyArray<string> => [])
    )
  const folders = [places.installed, ...versions.map((version) => joinedAsWritten(places.updated, version))]
  const taken: Array<Found> = []
  const passedOver: Array<string> = []
  for (const folder of folders) {
    const module = yield* readModule(folder).pipe(Effect.result)
    if (Result.isFailure(module)) passedOver.push(module.failure.message)
    else if (Option.isSome(module.success)) taken.push(module.success.value)
  }
  const newest = taken.toSorted((a, b) => compareVersions(b.version, a.version))[0]
  if (newest !== undefined) return newest
  return yield* notSupplied(
    passedOver.length === 0
      ? `Google Chrome's Widevine module is in neither ${places.installed} nor ${places.updated}: install Google Chrome, `
        + "or name a folder that holds the module with --from"
      : `No module of Google Chrome's can be copied: ${passedOver.join("; ")}`
  )
})

/** What a copy did: the module put in place, or found there, and the folder it was read from. */
export interface Copied extends WidevineFolder.Placed {
  readonly from: string
}

/**
 * Copies the module `found` gives for `named` and `places` into
 * `widevineFolder`, opened as `WidevineFolder.open` opens it: its manifest
 * and its library, which are what Xrio Browser reads of a module, put in
 * place by `WidevineFolder.putInPlace`. Where a module of its version is in
 * place already (`WidevineFolder.inPlace`), nothing is copied.
 */
export const copy = Effect.fn("WidevineCopy.copy")(function*(
  widevineFolder: string,
  named: Option.Option<string>,
  places: { readonly installed: string; readonly updated: string }
) {
  const module = yield* found(named, places)
  const resolved = yield* WidevineFolder.open(widevineFolder)
  const folder = joinedAsWritten(resolved, module.version)
  if (yield* WidevineFolder.inPlace(folder, module.version)) {
    return { version: module.version, folder, inPlaceAlready: true, from: module.folder } satisfies Copied
  }
  const placed = yield* WidevineFolder.putInPlace({
    widevineFolder: resolved,
    version: module.version,
    library: module.library,
    write: (staged) =>
      WidevineFolder.writeFiles(staged, [
        { name: "manifest.json", bytes: module.manifest },
        { name: libraryPath.join("/"), bytes: module.library }
      ])
  })
  return { ...placed, from: module.folder } satisfies Copied
})
