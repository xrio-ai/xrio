// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { BrowserContext } from "@xrio/driver"
import { Effect } from "effect"
import { implemented } from "./implemented.ts"
import { linuxFonts, linuxGenericFamilies, linuxMeasuredFor, linuxStandardGenerics } from "./MeasuredLinux.ts"
import { fontSessionsFor, readLinuxSessions, readSessions } from "./Sessions.ts"
import { loadedFamilies, measuredFamilies, type Report, windowScopes } from "./Site.ts"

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
 * looks it up.
 */
const hasFont = (session: BrowserContext.SessionSettings, lookup: "measured" | "loaded") => {
  const { fonts } = session.persona
  const ownFonts = [
    ...(isWindows11(session) ? windows11Families : windows10Families),
    ...(lookup === "measured" ? windowsMeasuredFaces : windowsLoadedFaces)
  ]
  const names = new Set([
    ...ownFonts,
    ...fonts.packs.flatMap((pack) => packFamilies[pack]),
    ...fonts.extraFamilies
  ])
  return (name: string) => names.has(name)
}

/** The fonts a window's elements measured; a window that read none fails. */
const elementFonts = (report: Report, scope: (typeof windowScopes)[number], where: string) => {
  const { view } = report[scope]
  assert.isNotNull(view, where)
  return view.fonts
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
          const where = `${session.persona.id} ${scope} elements`
          check(elementFonts(report, scope, where).measured, measuredFamilies, measuredHas, `${scope} elements`, true)
        }
      }
    }).pipe(Effect.scoped))

  run("a Windows Session's generic families are the fonts Chrome on Windows sets", () =>
    Effect.gen(function*() {
      const { results } = yield* readSessions(fontSessionsFor)
      for (const { session, report } of results) {
        const measurements = [
          ...settingsScopes.map((scope) => [`${scope} canvas`, report[scope].fonts.widths] as const),
          ...windowScopes.map((scope) =>
            [`${scope} elements`, elementFonts(report, scope, `${session.persona.id} ${scope}`).widths] as const
          )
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
        // Chrome sets Japanese sans-serif to the first of Meiryo and Yu Gothic installed.
        const family = session.persona.fonts.packs.includes("japanese") ? "Meiryo" : "Yu Gothic"
        for (const scope of windowScopes) {
          const where = `${session.persona.id} ${scope}`
          const { widths } = elementFonts(report, scope, where)
          assert.strictEqual(widths["ja sans-serif"], widths[family], where)
        }
      }
    }).pipe(Effect.scoped))

  const runLinux = it.effect.skipIf(!implemented.has("linuxFonts"))

  const ubuntuWidths: Readonly<Record<string, number>> = linuxFonts.widths
  // Ubuntu 26.04's families, as Chrome on Linux found them among those the
  // probe looks for, in the probe's order; MeasuredLinux.unit.test.ts holds
  // each of them to a family the probe reads.
  const ubuntuMeasured: ReadonlyArray<string> = linuxFonts.found
  const ubuntuLoaded: ReadonlyArray<string> = linuxFonts.loaded

  runLinux(
    "every scope of a Linux Session finds its distribution's fonts, and no others",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readLinuxSessions
        for (const { session, report } of results) {
          for (const scope of settingsScopes) {
            const where = `${session.persona.id} ${scope}`
            assert.deepStrictEqual(report[scope].fonts.measured, ubuntuMeasured, `${where} canvas`)
            assert.deepStrictEqual(report[scope].fonts.loaded, ubuntuLoaded, `${where} local()`)
          }
          // Without a page's font settings, a family can measure as missing, never as present when absent.
          for (const scope of settinglessScopes) {
            const where = `${session.persona.id} ${scope}`
            for (const family of report[scope].fonts.measured) assert.include(ubuntuMeasured, family, `${where} canvas`)
            assert.deepStrictEqual(report[scope].fonts.loaded, ubuntuLoaded, `${where} local()`)
          }
          for (const scope of windowScopes) {
            const where = `${session.persona.id} ${scope} elements`
            assert.deepStrictEqual(elementFonts(report, scope, where).measured, ubuntuMeasured, where)
          }
        }
      }).pipe(Effect.scoped)
  )

  runLinux(
    "a Linux Session sets text in its fonts' widths, and system-ui in its desktop's family",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readLinuxSessions
        for (const { session, report } of results) {
          const desktop = session.persona.linuxDesktop
          assert.isDefined(desktop, session.persona.id)
          const systemUi = desktop.systemUiFamily
          for (const scope of settingsScopes) {
            const where = `${session.persona.id} ${scope}`
            const { widths, emoji } = report[scope].fonts
            for (const family of ubuntuMeasured) {
              assert.strictEqual(widths[family], ubuntuWidths[family], `${where} ${family}`)
            }
            for (const [generic, width] of Object.entries(linuxFonts.genericWidths)) {
              assert.strictEqual(widths[generic], width, `${where} ${generic}`)
            }
            // Chrome draws system-ui in the desktop's interface font.
            assert.strictEqual(widths["system-ui"], ubuntuWidths[systemUi], `${where} system-ui`)
            assert.deepStrictEqual(emoji, linuxFonts.emoji, `${where} emoji`)
          }
          // Elements lay text out on another grid, so their widths are checked
          // against the families the generic families set text in.
          for (const scope of windowScopes) {
            const where = `${session.persona.id} ${scope} elements`
            const { widths } = elementFonts(report, scope, where)
            for (const [generic, family] of Object.entries({ ...linuxGenericFamilies, "system-ui": systemUi })) {
              assert.strictEqual(widths[generic], widths[family], `${where} ${generic}`)
            }
            // Without their fonts, the other generic families take the standard one.
            for (const generic of linuxStandardGenerics) {
              assert.strictEqual(widths[generic], widths["serif"], `${where} ${generic}`)
            }
          }
        }
      }).pipe(Effect.scoped)
  )

  runLinux("a Linux Session falls back to its distribution's fonts for each script", () =>
    Effect.gen(function*() {
      const { results } = yield* readLinuxSessions
      for (const { session, report } of results) {
        // Measured on the laptop alone, at its 125%, where elements round text to its device pixels.
        const { scripts } = linuxMeasuredFor(session.persona.id)
        if (scripts === undefined) continue
        for (const scope of windowScopes) {
          const where = `${session.persona.id} ${scope}`
          assert.deepStrictEqual(elementFonts(report, scope, where).scripts, scripts, where)
        }
      }
    }).pipe(Effect.scoped))
})
