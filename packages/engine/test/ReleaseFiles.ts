// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A release's files as the tests of its scripts make them: archives as the
 * packing tool makes one, and the location database as DB-IP publishes it.
 */
import { execFileSync } from "node:child_process"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { gzipSync } from "node:zlib"
import { type EntryJson, forVersion, libraryInto } from "./BuildFolder.ts"
import { maxMindDb, type WriteOptions as DatabaseOptions } from "./MaxMindDb.ts"

/** The version of an archive's build, unless a test gives another. */
export const archiveVersion = "156.0.8078.80"

/** The identifier of an archive's build, unless a test gives another. */
export const firstBuild = "0123456789abcdef"

/** The ELF machines of the two Linux platforms: x86-64 and AArch64. */
export const [x64, arm64] = [62, 183]

/** The start of a 64-bit little-endian ELF executable for `machine`, as far as the writer reads one. */
const elfFor = (machine: number) => {
  const header = Buffer.alloc(64)
  header.write("\u007fELF", 0, "latin1")
  header.set([2, 1, 1], 4)
  header.writeUInt16LE(2, 16)
  header.writeUInt16LE(machine, 18)
  return header
}

/** How a test's archive differs from one the packing tool makes. */
export interface Contents {
  /** Its build's version: `archiveVersion` by default. */
  readonly version?: string
  /** Its build's identifier: `firstBuild` by default. */
  readonly build?: string
  /** Its build's variant: `release` by default. */
  readonly variant?: string
  /** The Persona schema its `xrio-build.json` gives its library: 1 by default. */
  readonly personaSchema?: number
  /** The text of its `xrio-build.json`, in place of one that names its build, or none. */
  readonly buildFile?: string | null
  /** Its `xrio-build.json` as a folder holding one of that name, in place of the file. */
  readonly buildFileInFolder?: boolean
  /** The ELF machine its `chrome` is built for: x86-64 by default. */
  readonly machine?: number
  /**
   * Its `chrome`: by default, an ELF executable its user may run; one that
   * may not be run; a script; a link; a folder holding an executable; two
   * executables of that name; or none.
   */
  readonly chrome?: "runnable" | "not runnable" | "script" | "link" | "folder" | "twice" | "none"
  /**
   * How each entry of the Persona library it carries, `personas`, the
   * Engine's own for its build's version, is changed; with none given it
   * carries no library, which only the checks that load an archive's
   * library read.
   */
  readonly carried?: (entry: EntryJson) => EntryJson
}

/**
 * An archive, `name` in `folder`, as the packing tool makes one: an
 * `xrio-build.json` that names its build, a `chrome` its user may run and a
 * file of its resources at its top, compressed with xz.
 */
export const archiveIn = (folder: string, name: string, contents: Contents = {}) => {
  const tree = `${folder}/${name}.tree`
  mkdirSync(tree, { recursive: true })
  const entries = ["resources.pak"]
  writeFileSync(`${tree}/resources.pak`, `resources of ${name}`)
  const buildFile = contents.buildFile === undefined
    ? JSON.stringify({
      version: contents.version ?? archiveVersion,
      build: contents.build ?? firstBuild,
      variant: contents.variant ?? "release",
      inputs: "1".repeat(64),
      personaSchema: contents.personaSchema ?? 1
    })
    : contents.buildFile
  if (buildFile !== null) {
    const inFolder = contents.buildFileInFolder === true
    if (inFolder) mkdirSync(`${tree}/xrio-build.json`)
    const at = inFolder ? "xrio-build.json/xrio-build.json" : "xrio-build.json"
    writeFileSync(`${tree}/${at}`, buildFile)
    entries.push(at)
  }
  const carried = contents.carried
  if (carried !== undefined) {
    libraryInto(tree, (entry) => carried(forVersion(contents.version ?? archiveVersion)(entry)))
    entries.push("personas")
  }
  const chrome = contents.chrome ?? "runnable"
  const elf = elfFor(contents.machine ?? x64)
  if (chrome === "link") symlinkSync("resources.pak", `${tree}/chrome`)
  else if (chrome === "folder") {
    mkdirSync(`${tree}/chrome`)
    writeFileSync(`${tree}/chrome/chrome`, elf, { mode: 0o755 })
  } else if (chrome !== "none") {
    writeFileSync(`${tree}/chrome`, chrome === "script" ? "#!/bin/sh\n" : elf, {
      mode: chrome === "not runnable" ? 0o644 : 0o755
    })
  }
  // A folder's file alone, with no entry for the folder, as an archive may hold it.
  if (chrome === "folder") entries.push("chrome/chrome")
  else if (chrome !== "none") entries.push("chrome")
  const archive = `${folder}/${name}`
  // Named twice, `chrome` goes in twice, each a file of its own rather than a link to the first.
  const [options, again] = chrome === "twice" ? [["--hard-dereference"], ["chrome"]] : [[], []]
  execFileSync("tar", [...options, "-cJf", archive, "-C", tree, ...entries, ...again])
  return archive
}

/** The name of the location database's file, as DB-IP names this month's. */
export const databaseName = "dbip-city-lite-2026-12.mmdb.gz"

/**
 * A location database as DB-IP publishes DB-IP Lite City: a MaxMind DB file
 * of city records, of its database type, compressed with gzip; otherwise as
 * `options` say.
 */
export const databaseBytes = (options: DatabaseOptions = {}) =>
  gzipSync(
    maxMindDb([["203.0.113.0/24", { city: { names: { en: "Berlin" } } }]], {
      databaseType: "DBIP-City-Lite",
      ...options
    })
  )

/** A location database, `name` in `folder`, of `bytes`: one of city records by default (`databaseBytes`). */
export const databaseIn = (folder: string, name = databaseName, bytes: Uint8Array = databaseBytes()) => {
  mkdirSync(folder, { recursive: true })
  writeFileSync(`${folder}/${name}`, bytes)
  return `${folder}/${name}`
}
