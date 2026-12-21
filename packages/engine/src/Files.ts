// SPDX-License-Identifier: AGPL-3.0-only
// Where the files the Engine reads at run time are: its own Persona library
// and its complete reads' score, beside the Engine's sources, and the Persona
// library each build of Xrio Browser carries. The `xrio` package's build
// copies the Engine's files to the same place beside its bundle, which holds
// this module, so the one path serves both (apps/xrio/scripts/build.ts).
import { basename, dirname, sep } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * The folder of the Engine's own Persona library, one JSON file for each
 * device: what tells the version of Xrio Browser this release is made for,
 * and what it probes a browser with. Sessions present the library of the
 * build they run in (`buildLibraryName`).
 */
export const personaLibraryFolder: string = fileURLToPath(new URL("../personas", import.meta.url))

/**
 * The file of the score that decides whether `auto` may return a page's read
 * before the browser's read of it (`CompleteReadScore`), beside the Engine's
 * sources as the Persona library is, and copied by the `xrio` package's build
 * to the same place beside its bundle.
 */
export const completeReadScoreFile: string = fileURLToPath(new URL("../score/complete-read.json", import.meta.url))

/** The folder at the top of a build's archive (`besideBuild`) that holds its Persona library. */
export const buildLibraryName = "personas"

/** The file at the top of a build's archive (`besideBuild`) that names the build: its version and identifier. */
export const buildFileName = "xrio-build.json"

/**
 * The folder at the top of the archive of the build of Xrio Browser whose
 * executable is at `executablePath`: the executable's own, as a Linux or a
 * Windows build's archive holds it at its top; or, for an executable at
 * `<name>.app/Contents/MacOS/<file>`, the folder that holds `<name>.app`,
 * since a macOS build's archive holds its app bundle at its top, and its
 * Persona library and build file beside it, outside the bundle its
 * signature covers. Told by the path's last parts alone, on any system.
 */
const archiveTop = (executablePath: string): string => {
  const folder = dirname(executablePath)
  const contents = dirname(folder)
  const bundle = dirname(contents)
  const inBundle = basename(folder) === "MacOS" && basename(contents) === "Contents" &&
    basename(bundle).endsWith(".app") && basename(bundle) !== ".app"
  return inBundle ? dirname(bundle) : folder
}

/**
 * Where `name`, a file or folder at the top of a build's archive, is for the
 * build of Xrio Browser at `executablePath`: at the top of its archive
 * (`archiveTop`), as the archive holds it. The path is taken as given, and
 * not normalized, so that the system resolves its parts as it resolves the
 * executable's: `/work/link/../chrome`, where `link` leads to
 * `/build/child`, is `/build/chrome`, beside which is `/build/personas`,
 * not `/work/personas`. Which path the Engine looks beside, as named or
 * resolved, is `SessionPool.foundBesideBuild`'s.
 */
export const besideBuild = (executablePath: string, name: string): string =>
  `${archiveTop(executablePath)}${sep}${name}`
