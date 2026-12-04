// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem, Path } from "effect"
import { personaLibraryFolder } from "../src/Files.ts"
import { load } from "../src/PersonaLibrary.ts"

/**
 * The library's own entries, checked against the Chromium version the browser
 * is built from, with that version.
 */
export const pinnedLibrary = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const repository = path.join(import.meta.dirname, "..", "..", "..")
  const version = (yield* fs.readFileString(path.join(repository, "browser", "chromium_version.txt"))).trim()
  const entries = yield* load(personaLibraryFolder, version)
  return { entries, version }
})
