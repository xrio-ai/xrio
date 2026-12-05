// SPDX-License-Identifier: AGPL-3.0-only
// Where the files the Engine reads at run time are: its own Persona library,
// beside the Engine's sources, and the one each build of Xrio Browser
// carries. The `xrio` package's build copies the Engine's library to the same
// place beside its bundle, which holds this module, so the one path serves
// both (apps/xrio/scripts/build.ts).
import { dirname, sep } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * The folder of the Engine's own Persona library, one JSON file for each
 * device: what tells the version of Xrio Browser this release is made for,
 * and what it probes a browser with. Sessions present the library of the
 * build they run in (`buildLibraryName`).
 */
export const personaLibraryFolder: string = fileURLToPath(new URL("../personas", import.meta.url))

/** The folder at the top of a build's archive, beside its executable, that holds its Persona library. */
export const buildLibraryName = "personas"

/** The file at the top of a build's archive, beside its executable, that names the build: its version and identifier. */
export const buildFileName = "xrio-build.json"

/**
 * Where `name`, a file or folder at the top of a build's archive, is for the
 * build of Xrio Browser at `executablePath`: beside its executable, as the
 * archive holds it. The path is taken as given, and not normalized, so that
 * the system resolves its parts as it resolves the executable's:
 * `/work/link/../chrome`, where `link` leads to `/build/child`, is
 * `/build/chrome`, beside which is `/build/personas`, not `/work/personas`.
 * Which path the Engine looks beside, as named or resolved, is
 * `SessionPool.foundBesideBuild`'s.
 */
export const besideBuild = (executablePath: string, name: string): string => `${dirname(executablePath)}${sep}${name}`
