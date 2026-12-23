// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, FileSystem, Option, Path } from "effect"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { personaLibraryFolder } from "../src/Files.ts"
import { buildLibraryFolder, runnableBuilds } from "../src/SessionPool.ts"

/** A Persona library entry as JSON, which a test may change before a build carries it. */
export type EntryJson = Record<string, unknown>

/**
 * Writes the Engine's own Persona library into `folder`, in `personas`, as a
 * build's archive carries it beside its executable, each entry passed through
 * `change`.
 */
export const libraryInto = (folder: string, change: (entry: EntryJson) => EntryJson = (entry) => entry): void => {
  mkdirSync(join(folder, "personas"), { recursive: true })
  for (const name of readdirSync(personaLibraryFolder)) {
    const entry: EntryJson = JSON.parse(readFileSync(join(personaLibraryFolder, name), "utf8"))
    writeFileSync(join(folder, "personas", name), JSON.stringify(change(entry)))
  }
}

/**
 * The executable path of a build of Xrio Browser in a folder of the calling
 * scope's, which carries the Engine's own Persona library as its archive
 * does (`libraryInto`), each entry passed through `change`. Nothing is at the
 * path itself: a test launches a stand-in in its place.
 */
export const executableOfBuildCarrying = (change: (entry: EntryJson) => EntryJson = (entry) => entry) =>
  Effect.gen(function*() {
    const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
    libraryInto(folder, change)
    return join(folder, "chrome")
  })

/** The key every entry of `unreadableOwnLibrary` has that this release does not know. */
export const unknownKey = "laterField"

/**
 * A copy of the Engine's own Persona library, in a folder of the calling
 * scope's, that this release cannot read: each entry has a key it does not
 * know (`unknownKey`), as the library of a later release may have. Given as
 * `SessionPool.OwnLibraryFolder`, with the name of the entry its read
 * refuses, the first.
 */
export const unreadableOwnLibrary = Effect.gen(function*() {
  const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
  libraryInto(folder, (entry) => ({ ...entry, [unknownKey]: true }))
  const [refused = ""] = readdirSync(personaLibraryFolder).filter((name) => name.endsWith(".json")).toSorted()
  return { folder: join(folder, "personas"), refused }
})

/**
 * The one Persona schema the Engine's own library is in, which a test's
 * archive gives unless the test says otherwise; it fails where its devices
 * give none.
 */
export const ownPersonaSchema = async (): Promise<number> =>
  Option.getOrThrow(
    Option.fromNullishOr(
      (await Effect.runPromise(runnableBuilds().pipe(Effect.provide(NodeServices.layer)))).personaSchema
    )
  )

/**
 * `entry` with its device asking more threads than any machine the tests run
 * on has, the most a Persona may claim, where it presents Windows: so that a
 * library of such entries is too small for every Windows device on any
 * machine, and its Sessions present Linux there, or none starts.
 */
export const windowsBeyondEveryMachine = (entry: EntryJson): EntryJson => {
  const device = entry["device"]
  if (typeof device !== "object" || device === null || !("operatingSystem" in device) || !("hardware" in device)) {
    return entry
  }
  const { operatingSystem, hardware } = device
  const windows = typeof operatingSystem === "object" && operatingSystem !== null && "name" in operatingSystem &&
    operatingSystem.name === "windows"
  return windows && typeof hardware === "object"
    ? { ...entry, device: { ...device, hardware: { ...hardware, concurrency: 4096 } } }
    : entry
}

/** `entry` with its device for `browserVersion`. */
export const forVersion = (browserVersion: string) => (entry: EntryJson): EntryJson => {
  const device = entry["device"]
  return { ...entry, device: { ...(typeof device === "object" ? device : {}), browserVersion } }
}

/**
 * Links the Persona library of the build of Xrio Browser at `executablePath`,
 * the one the Engine reads for it (`SessionPool.buildLibraryFolder`), into
 * `folder`, where a script runs that build in its place: the Engine reads a
 * build's library beside the executable it is named by, which is then the
 * script. Nothing is linked where `folder` holds a library or a link already,
 * or where no build is named, as where its test is skipped.
 */
export const libraryBesideWrapper = (executablePath: string, folder: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const library = path.join(folder, "personas")
    if (executablePath === "") return
    // `exists` follows a link, and a build run from its output folder has no
    // library beside it, so the link an earlier call made there leads nowhere
    // and would read as absent.
    if ((yield* Effect.isSuccess(fileSystem.readLink(library))) || (yield* fileSystem.exists(library))) return
    yield* fileSystem.symlink(yield* buildLibraryFolder(executablePath), library)
  })

/**
 * A folder of the calling scope's for a script that runs the build of Xrio
 * Browser at `executablePath` in its place, with that build's Persona library
 * linked beside it (`libraryBesideWrapper`). `options` as
 * `makeTempDirectoryScoped` takes them.
 */
export const folderForWrapper = (executablePath: string, options?: { readonly prefix?: string }) =>
  Effect.gen(function*() {
    const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(options)
    yield* libraryBesideWrapper(executablePath, folder)
    return folder
  })
