// SPDX-License-Identifier: AGPL-3.0-only
/** Modules put in place in a Widevine folder for tests, each with a stand-in library, never Google's module. */
import { Effect } from "effect"
import * as WidevineFolder from "../src/WidevineFolder.ts"

/** A stand-in for the module's library: the first bytes of a 64-bit ELF file for x86-64, and then text. */
export const library = (() => {
  const bytes = new Uint8Array(4096)
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])
  // Its machine, x86-64, as the copy reads it.
  bytes.set([0x3e, 0], 18)
  bytes.set(new TextEncoder().encode("a stand-in for the module's library"), 64)
  return bytes
})()

/** A manifest as Chrome's module's gives one, naming `version`. */
const manifestOf = (version: string) =>
  new TextEncoder().encode(JSON.stringify({ name: "WidevineCdm", version, "x-cdm-interface-versions": "10" }))

/**
 * Puts a module of `version` in place in `widevineFolder`, as the copy and
 * the download do (`WidevineFolder.putInPlace`), and gives its folder.
 */
export const placed = (widevineFolder: string, version: string) =>
  Effect.gen(function*() {
    const opened = yield* WidevineFolder.open(widevineFolder)
    const manifest = manifestOf(version)
    const done = yield* WidevineFolder.putInPlace({
      widevineFolder: opened,
      version,
      library,
      manifest,
      source: { kind: "copy" },
      wanted: () => undefined,
      write: (folder) =>
        WidevineFolder.writeFiles(folder, [
          { name: "manifest.json", bytes: manifest },
          { name: WidevineFolder.libraryPath.join("/"), bytes: library }
        ])
    })
    return done.folder
  })
