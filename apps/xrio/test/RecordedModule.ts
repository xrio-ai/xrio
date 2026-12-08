// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A whole module written by hand in a Widevine folder, as `xrio browser
 * widevine copy` lays one out and records it, with a stand-in for its
 * library, never Google's module. Node's alone, with no module of `xrio`'s,
 * so that the packed command's check (`infra/packages/command-check.mjs`)
 * writes the same module, which the tests from source show a browser is
 * given where the release switch is on.
 */
import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** The SHA-256 of `text`, as a module's record gives one. */
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

/**
 * Writes a whole module of `version` in `widevineFolder`, making each
 * folder missing on its way closed to others, each file this user's alone,
 * and gives its folder: its manifest, its library and the record of both
 * (`WidevineFolder.recordName`), from a copy.
 */
export const writeRecordedModule = (widevineFolder: string, version: string) => {
  const module = join(widevineFolder, version)
  const libraryFolder = join(module, "_platform_specific", "linux_x64")
  mkdirSync(libraryFolder, { recursive: true, mode: 0o700 })
  const manifest = JSON.stringify({ name: "WidevineCdm", version, "x-cdm-interface-versions": "10" })
  const library = "a stand-in for the module's library"
  writeFileSync(join(module, "manifest.json"), manifest, { mode: 0o600 })
  writeFileSync(join(libraryFolder, "libwidevinecdm.so"), library, { mode: 0o600 })
  writeFileSync(
    join(module, ".xrio-module.json"),
    JSON.stringify({
      length: Buffer.byteLength(library),
      sha256: sha256(library),
      manifest: sha256(manifest),
      source: { kind: "copy" }
    }),
    { mode: 0o600 }
  )
  return module
}
