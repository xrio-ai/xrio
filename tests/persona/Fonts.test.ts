// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { BrowserContext } from "@xrio/driver"
import { Effect } from "effect"
import { implemented } from "./implemented.ts"
import { fontSessionsFor, readSessions } from "./Sessions.ts"
import { loadedFamilies, measuredFamilies, windowScopes } from "./Site.ts"

type Pack = BrowserContext.SessionSettings["persona"]["fonts"]["packs"][number]

// Of the families the probe looks for, those in Microsoft's lists of the
// fonts Windows 10 and Windows 11 install, and those of each language pack.
const windows10Families = [
  "Arial",
  "Arial Black",
  "Times New Roman",
  "Comic Sans MS",
  "Impact",
  "Segoe UI",
  "Calibri",
  "Cambria Math",
  "Consolas",
  "Bahnschrift",
  "Ink Free",
  "Yu Gothic",
  "HoloLens MDL2 Assets"
]
// HoloLens MDL2 Assets is in Microsoft's Windows 11 list, but it was not on
// the Windows 11 measured, whose platformVersion 19 these Sessions share.
const windows11Families = [
  ...windows10Families.filter((family) => family !== "HoloLens MDL2 Assets"),
  "Cascadia Code",
  "Segoe Fluent Icons"
]
const packFamilies: Record<Pack, ReadonlyArray<string>> = {
  arabic: ["Traditional Arabic"],
  bangla: ["Vrinda"],
  canadianAboriginal: ["Euphemia"],
  cherokee: ["Plantagenet Cherokee"],
  chineseSimplified: ["SimHei"],
  chineseTraditional: ["DFKai-SB"],
  devanagari: ["Mangal"],
  ethiopic: ["Nyala"],
  gujarati: ["Shruti"],
  gurmukhi: ["Raavi"],
  hebrew: ["David"],
  japanese: ["Meiryo", "MS Mincho"],
  kannada: ["Tunga"],
  khmer: ["DaunPenh"],
  korean: ["Batang", "Gulim"],
  lao: ["DokChampa"],
  malayalam: ["Kartika"],
  odia: ["Kalinga"],
  panEuropean: ["Verdana Pro"],
  sinhala: ["Iskoola Pota"],
  syriac: ["Estrangelo Edessa"],
  tamil: ["Latha"],
  telugu: ["Gautami"],
  thai: ["Leelawadee"]
}

// Names that are not families. Text set in "Segoe UI Light" finds Segoe UI
// at that weight, since Chrome on Windows retries a name without a weight
// suffix such as " light"; it does not retry without " bold". local() finds
// "Arial Bold" by its full name and "ArialMT" by its PostScript name.
const windowsMeasuredFaces = ["Segoe UI Light"]
const windowsLoadedFaces = ["Arial Bold", "ArialMT"]

// Names macOS installs too. Xrio does not present macOS's own fonts yet, so a
// Mac Session is checked only for the Persona's fonts, Windows' own, and the
// fonts of a Linux host.
const macNames = new Set([
  "Arial",
  "Arial Black",
  "Arial Bold",
  "ArialMT",
  "Times New Roman",
  "Comic Sans MS",
  "Impact",
  "Yu Gothic",
  "Noto Sans",
  "Helvetica Neue",
  "Menlo",
  "Plantagenet Cherokee"
])

// The fonts Chrome on Windows sets for each generic family.
const windowsGenericFamilies = {
  serif: "Times New Roman",
  "sans-serif": "Arial",
  monospace: "Consolas",
  cursive: "Comic Sans MS",
  fantasy: "Impact",
  "system-ui": "Segoe UI",
  math: "Cambria Math"
}

// Shared and service workers have no page's font settings, so each generic
// family there is the same fallback font, and a family with its widths
// measures as missing. Their measurement is checked only for finding no
// family the device lacks.
const settingsScopes = ["page", "frame", "worker"] as const
const settinglessScopes = ["sharedWorker", "serviceWorker"] as const

const isWindows11 = (session: BrowserContext.SessionSettings) =>
  Number(session.persona.operatingSystem.platformVersion.split(".")[0]) >= 13

/**
 * Whether a Session's device has a font by a name, as measurement or local()
 * looks it up, or `undefined` where the test does not know.
 */
const hasFont = (session: BrowserContext.SessionSettings, lookup: "measured" | "loaded") => {
  const { operatingSystem, fonts } = session.persona
  const windows = operatingSystem.name === "windows"
  const ownFonts = windows
    ? [
      ...(isWindows11(session) ? windows11Families : windows10Families),
      ...(lookup === "measured" ? windowsMeasuredFaces : windowsLoadedFaces)
    ]
    : []
  const names = new Set([
    ...ownFonts,
    ...fonts.packs.flatMap((pack) => packFamilies[pack]),
    ...fonts.extraFamilies
  ])
  return (name: string) => names.has(name) ? true : !windows && macNames.has(name) ? undefined : false
}

layer(NodeServices.layer, { excludeTestServices: true })("Fonts", (it) => {
  const run = it.effect.skipIf(!implemented.has("fonts"))

  run("every scope finds the fonts its Session's device has, and no others", () =>
    Effect.gen(function*() {
      const { results } = yield* readSessions(fontSessionsFor)
      for (const { session, report } of results) {
        const measuredHas = hasFont(session, "measured")
        const loadedHas = hasFont(session, "loaded")
        const check = (
          found: ReadonlyArray<string>,
          names: ReadonlyArray<string>,
          expect: typeof measuredHas,
          where: string,
          exact: boolean
        ) => {
          for (const name of names) {
            const expected = expect(name)
            if (expected === undefined) continue
            if (exact) assert.strictEqual(found.includes(name), expected, `${session.persona.id} ${where} ${name}`)
            else if (found.includes(name)) assert.isTrue(expected, `${session.persona.id} ${where} ${name}`)
          }
        }
        for (const scope of [...settingsScopes, ...settinglessScopes]) {
          const { measured, loaded } = report[scope].fonts
          check(loaded, loadedFamilies, loadedHas, `${scope} local()`, true)
          check(
            measured,
            measuredFamilies,
            measuredHas,
            `${scope} canvas`,
            settingsScopes.some((settings) => settings === scope)
          )
        }
        for (const scope of windowScopes) {
          check(report[scope].view?.fonts.measured ?? [], measuredFamilies, measuredHas, `${scope} elements`, true)
        }
      }
    }).pipe(Effect.scoped))

  run("a Windows Session's generic families are the fonts Chrome on Windows sets", () =>
    Effect.gen(function*() {
      const { results } = yield* readSessions(fontSessionsFor)
      for (const { session, report } of results) {
        if (session.persona.operatingSystem.name !== "windows") continue
        const measurements = [
          ...settingsScopes.map((scope) => [`${scope} canvas`, report[scope].fonts.widths] as const),
          ...windowScopes.map((scope) => [`${scope} elements`, report[scope].view?.fonts.widths ?? {}] as const)
        ]
        for (const [where, widths] of measurements) {
          for (const [generic, family] of Object.entries(windowsGenericFamilies)) {
            assert.strictEqual(widths[generic], widths[family], `${session.persona.id} ${where} ${generic}`)
          }
        }
      }
    }).pipe(Effect.scoped))

  run("a Windows Session's Japanese text is set in the default its fonts give it", () =>
    Effect.gen(function*() {
      const { results } = yield* readSessions(fontSessionsFor)
      for (const { session, report } of results) {
        if (session.persona.operatingSystem.name !== "windows") continue
        // Chrome sets Japanese sans-serif to the first of Meiryo and Yu Gothic installed.
        const family = session.persona.fonts.packs.includes("japanese") ? "Meiryo" : "Yu Gothic"
        for (const scope of windowScopes) {
          const widths = report[scope].view?.fonts.widths ?? {}
          assert.strictEqual(widths["ja sans-serif"], widths[family], `${session.persona.id} ${scope}`)
        }
      }
    }).pipe(Effect.scoped))
})
