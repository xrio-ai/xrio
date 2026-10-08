// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Generates the table of Chrome's interface languages and the languages each
 * one starts with, from a Chromium checkout at the pinned version.
 *
 *   node scripts/generate-chrome-locales.ts CHROMIUM_SRC
 *
 * Inputs, in CHROMIUM_SRC: `build/config/locales.gni` (the interface
 * languages), `components/components_locale_settings.grd` (the English
 * default) and `components/strings/components_locale_settings_*.xtb` (each
 * language's own default). Output: `src/generated/chromeLocales.ts`, which is
 * committed and never edited by hand. Run it again with every new Chromium
 * version.
 */
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, FileSystem, Path, Schema } from "effect"
import { acceptLanguages, desktopLocales, render } from "./ChromeLocales.ts"

class InputError extends Schema.TaggedError<InputError>()("InputError", { reason: Schema.String }) {}

const main = Effect.fn("generateChromeLocales")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const src = process.argv[2]
  if (src === undefined) return yield* new InputError({ reason: "usage: generate-chrome-locales.ts CHROMIUM_SRC" })
  const output = path.join(import.meta.dirname, "..", "src", "generated", "chromeLocales.ts")

  const locales = desktopLocales(yield* fileSystem.readFileString(path.join(src, "build", "config", "locales.gni")))
  if (locales === undefined) return yield* new InputError({ reason: "locales.gni lacks a locale list" })
  const english = acceptLanguages(
    yield* fileSystem.readFileString(path.join(src, "components", "components_locale_settings.grd"))
  )
  if (english === undefined) return yield* new InputError({ reason: "the .grd has no IDS_ACCEPT_LANGUAGES" })

  const rows: Array<readonly [string, ReadonlyArray<string>]> = []
  for (const locale of locales) {
    const xtb = path.join(src, "components", "strings", `components_locale_settings_${locale}.xtb`)
    const own = (yield* fileSystem.exists(xtb)) ? acceptLanguages(yield* fileSystem.readFileString(xtb)) : undefined
    rows.push([locale, own ?? english])
  }
  yield* fileSystem.makeDirectory(path.dirname(output), { recursive: true })
  yield* fileSystem.writeFileString(output, render(rows))
  return yield* Console.log(`Wrote ${output}: ${rows.length} interface languages`)
})

main().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
