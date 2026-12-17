// SPDX-License-Identifier: AGPL-3.0-only
// The modules the package's bundles take others in the place of, for build.ts's bundle and the startup snapshot's
// (SnapshotBundle.ts) alike.
import { fileURLToPath } from "node:url"
import type { Plugin } from "rolldown"
import { widevineShips } from "../src/WidevineRelease.ts"

/**
 * Each module the bundle takes another in the place of, with that other: the
 * workspace modules of where scripts the bundle starts are, the content
 * package's (`Files.ts`, and `BundledFiles.ts` in its place), the
 * Engine's (`Scripts.ts`, and `BundledScripts.ts`), the driver's
 * (`Scripts.ts`, and `BundledDriverScripts.ts`) and the CLI's own
 * (`OutputScripts.ts`, and `BundledOutputScripts.ts`); and, while
 * `widevineShips` is off, the Widevine commands (`WidevineCommand.ts`, and
 * `NoWidevineCommand.ts`).
 */
export const bundledInPlace: ReadonlyMap<string, string> = new Map([
  [
    fileURLToPath(import.meta.resolve("@xrio-ai/content/Files")),
    fileURLToPath(new URL("./BundledFiles.ts", import.meta.url))
  ],
  [
    fileURLToPath(import.meta.resolve("@xrio-ai/engine/Scripts")),
    fileURLToPath(new URL("./BundledScripts.ts", import.meta.url))
  ],
  [
    fileURLToPath(import.meta.resolve("@xrio-ai/driver/Scripts")),
    fileURLToPath(new URL("./BundledDriverScripts.ts", import.meta.url))
  ],
  [
    fileURLToPath(new URL("../src/OutputScripts.ts", import.meta.url)),
    fileURLToPath(new URL("./BundledOutputScripts.ts", import.meta.url))
  ],
  ...(widevineShips ? [] : [
    [
      fileURLToPath(new URL("../src/WidevineCommand.ts", import.meta.url)),
      fileURLToPath(new URL("./NoWidevineCommand.ts", import.meta.url))
    ] as const
  ])
])

/**
 * Resolves every import of a module `bundledInPlace` names to the bundle's
 * module in its place. Their imports are written `./Files.ts`,
 * `./Scripts.ts`, `./OutputScripts.ts` and `./WidevineCommand.ts`, which the
 * filter matches before the resolution says which module each is.
 */
export const bundledModulesInPlace: Plugin = {
  name: "xrio-bundled-modules",
  resolveId: {
    filter: { id: /(^|\/)(Files|Scripts|OutputScripts|WidevineCommand)\.ts$/ },
    handler: async function(source, importer, options) {
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
      const inPlace = resolved === null ? undefined : bundledInPlace.get(resolved.id)
      return inPlace ?? resolved
    }
  }
}
