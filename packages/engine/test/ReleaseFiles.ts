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

/** The header of a 64-bit little-endian ELF executable for `machine`, whole, as far as the writer reads one. */
export const elfFor = (machine: number) => {
  const header = Buffer.alloc(64)
  header.write("\u007fELF", 0, "latin1")
  header.set([2, 1, 1], 4)
  header.writeUInt16LE(2, 16)
  header.writeUInt16LE(machine, 18)
  return header
}

/** The Mach-O CPU types of arm64 and x86-64. */
export const [machOArm64, machOX64] = [0x0100000c, 0x01000007]

/**
 * The header of a 64-bit little-endian Mach-O file for `cpu`, of the file
 * type `fileType`, an executable (`MH_EXECUTE`) by default, whole, as far
 * as the writer reads one.
 */
export const machOFor = (cpu: number, fileType = 2) => {
  const header = Buffer.alloc(32)
  header.writeUInt32LE(0xfeedfacf, 0)
  header.writeUInt32LE(cpu, 4)
  header.writeUInt32LE(fileType, 12)
  return header
}

/** The start of a universal Mach-O file that holds one file, for arm64, as a universal build's executable starts. */
export const universalArm64 = (() => {
  const header = Buffer.alloc(48)
  header.writeUInt32BE(0xcafebabe, 0)
  header.writeUInt32BE(1, 4)
  header.writeUInt32BE(machOArm64, 8)
  return header
})()

/** The PE machines of x86-64 and arm64 (`IMAGE_FILE_MACHINE_AMD64` and `IMAGE_FILE_MACHINE_ARM64`). */
export const [peX64, peArm64] = [0x8664, 0xaa64]

/** How a test's PE file differs from the start of a Windows build's `chrome.exe`. */
export interface PeOptions {
  /** Where its PE header starts, as its DOS header gives it: 0x78 by default, where lld puts it. */
  readonly at?: number
  /**
   * Its COFF header's characteristics: by default an executable image
   * (0x0002) that handles addresses past 2 GB (0x0020), as `chrome.exe`'s;
   * with 0x2000, a DLL's.
   */
  readonly characteristics?: number
  /** Its optional header's magic: PE32+'s 0x20b by default, or PE32's 0x10b. */
  readonly magic?: number
  /**
   * Its optional header's length, as its COFF header gives it and as the
   * file holds it: 240 by default, PE32+'s fixed fields and its 16 data
   * directories, as `chrome.exe`'s.
   */
  readonly optionalHeader?: number
}

/**
 * The start of a PE file for `machine`, as `options` say, whole as far as
 * the writer reads one: its DOS header, then its PE header, the signature,
 * the COFF header and the optional header, all zeros but its magic.
 */
export const peFor = (machine: number, options: PeOptions = {}) => {
  const at = options.at ?? 0x78
  const optionalHeader = options.optionalHeader ?? 240
  const header = Buffer.alloc(at + 24 + Math.max(optionalHeader, 2))
  header.write("MZ", 0, "latin1")
  header.writeUInt32LE(at, 0x3c)
  header.write("PE\0\0", at, "latin1")
  header.writeUInt16LE(machine, at + 4)
  header.writeUInt16LE(optionalHeader, at + 20)
  header.writeUInt16LE(options.characteristics ?? 0x0022, at + 22)
  header.writeUInt16LE(options.magic ?? 0x20b, at + 24)
  return header
}

/** A Windows build's executable, at its archive's top, which the list gives as a Windows build's. */
export const windowsExecutable = "chrome.exe"

/** The app bundle at the top of a macOS build's archive, as the packing tool names it. */
export const macBundle = "Chromium.app"

/** The app bundle's executable, which the list gives as a macOS build's. */
export const macExecutable = `${macBundle}/Contents/MacOS/Chromium`

/** How a test's archive differs from one the packing tool makes. */
export interface Contents {
  /**
   * Laid out as a macOS build's archive: the app bundle, `macBundle`, with
   * its executable, `macExecutable`, in `chrome`'s place, a Mach-O executable
   * for arm64, beside a framework and the link to its current version.
   */
  readonly macOS?: boolean
  /**
   * Laid out as a Windows build's archive: its executable, `chrome.exe`, in
   * `chrome`'s place, a PE32+ executable for x86-64.
   */
  readonly windows?: boolean
  /** Its executable's bytes, in place of an executable built for its platform. */
  readonly executableBytes?: Uint8Array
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
  /** Include the four license files the packer puts in a release archive. */
  readonly licenses?: boolean
  /** Its `xrio-build.json` as a folder holding one of that name, in place of the file. */
  readonly buildFileInFolder?: boolean
  /** The ELF machine its `chrome` is built for: x86-64 by default. */
  readonly machine?: number
  /**
   * Its executable, `chrome` or, laid out for macOS or Windows,
   * `macExecutable` or `windowsExecutable`: by
   * default, an executable its user may run; one that may not be run; a
   * script; a link; a folder holding an executable; two executables of that
   * name; or none.
   */
  readonly executable?: "runnable" | "not runnable" | "script" | "link" | "folder" | "twice" | "none"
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
 * `xrio-build.json` that names its build, a `chrome` its user may run, a
 * macOS build's app bundle or a Windows build's `chrome.exe`, and a file of
 * its resources at its top, compressed with xz.
 */
export const archiveIn = (folder: string, name: string, contents: Contents = {}) => {
  const tree = `${folder}/${name}.tree`
  mkdirSync(tree, { recursive: true })
  const entries = ["resources.pak"]
  writeFileSync(`${tree}/resources.pak`, `resources of ${name}`)
  if (contents.licenses) {
    for (const license of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.html", "xrio-browser.spdx.json"]) {
      writeFileSync(`${tree}/${license}`, `Fixture for ${license} in ${name}\n`)
      entries.push(license)
    }
  }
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
  const kind = contents.executable ?? "runnable"
  const macOS = contents.macOS === true
  const windows = contents.windows === true
  const executable = macOS ? macExecutable : windows ? windowsExecutable : "chrome"
  const bytes = contents.executableBytes
    ?? (macOS ? machOFor(machOArm64) : windows ? peFor(peX64) : elfFor(contents.machine ?? x64))
  if (macOS) {
    // The bundle's other parts, as the packing tool keeps them: its framework, and the link to its current version.
    const framework = `${tree}/${macBundle}/Contents/Frameworks/Chromium Framework.framework`
    mkdirSync(`${framework}/Versions/A`, { recursive: true })
    writeFileSync(`${framework}/Versions/A/Chromium Framework`, machOFor(machOArm64, 6), { mode: 0o755 })
    symlinkSync("A", `${framework}/Versions/Current`)
    mkdirSync(`${tree}/${macBundle}/Contents/MacOS`)
  }
  if (kind === "link") symlinkSync(macOS ? "../Info.plist" : "resources.pak", `${tree}/${executable}`)
  else if (kind === "folder") {
    mkdirSync(`${tree}/${executable}`)
    writeFileSync(`${tree}/${executable}/chrome`, bytes, { mode: 0o755 })
  } else if (kind !== "none") {
    writeFileSync(`${tree}/${executable}`, kind === "script" ? "#!/bin/sh\n" : bytes, {
      mode: kind === "not runnable" ? 0o644 : 0o755
    })
  }
  if (macOS) {
    writeFileSync(`${tree}/${macBundle}/Contents/Info.plist`, "<plist/>")
    // The whole bundle, each folder before what it holds, as the packing tool writes it.
    entries.push(macBundle)
  } else if (kind === "folder") {
    // A folder's file alone, with no entry for the folder, as an archive may hold it.
    entries.push(`${executable}/chrome`)
  } else if (kind !== "none") entries.push(executable)
  const archive = `${folder}/${name}`
  // Named twice, the executable goes in twice, each a file of its own rather than a link to the first.
  const [options, again] = kind === "twice" ? [["--hard-dereference"], [executable]] : [[], []]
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
