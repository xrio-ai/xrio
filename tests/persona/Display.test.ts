// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { type Browser, BrowserContext, Page } from "@xrio-dev/driver"
import { Effect } from "effect"
import type { PersonaDisplay } from "xrio-contract"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { openRegularPage } from "../RegularPage.ts"
import { gamutsThrough } from "./Expected.ts"
import { implemented } from "./implemented.ts"
import {
  hdrScreenSessionsFor,
  launch,
  readScreenDetails,
  readSessions,
  runningVersion,
  screenIdentitySessionsFor,
  screenSessionsFor
} from "./Sessions.ts"
import { serve, windowScopes } from "./Site.ts"

/**
 * What a permissioned page reads of a Session's one screen: its Persona's, at
 * the origin, with each identity value the Persona leaves out as headless
 * Chrome's, an empty label and a screen that is not built in.
 */
const assignedScreen = (display: PersonaDisplay) => ({
  width: display.width,
  height: display.height,
  availableWidth: display.availableWidth,
  availableHeight: display.availableHeight,
  availableLeft: display.availableLeft,
  availableTop: display.availableTop,
  colorDepth: display.colorDepth,
  pixelDepth: display.pixelDepth,
  devicePixelRatio: display.devicePixelRatio,
  left: 0,
  top: 0,
  label: display.label ?? "",
  internal: display.isInternal ?? false,
  primary: true
})

/**
 * Opens every Session at once on the probe site, each with the window
 * management permission, then reads each page while all of them are open:
 * each reads its own Persona's screen, and the regular profile's page reads
 * what it read before. Returns that baseline.
 */
const assertEachSessionsScreen = Effect.fn("Display.assertEachSessionsScreen")(function*(
  browser: Browser.Browser,
  sessions: ReadonlyArray<BrowserContext.SessionSettings>
) {
  const site = yield* serve()
  const url = new URL("/plain", site.url).href
  const permission = {
    permission: { name: "window-management" as const },
    setting: "granted" as const,
    origin: site.url
  }
  yield* browser.connection.send("Browser.setPermission", permission)
  const regular = yield* openRegularPage(browser.connection, url)
  const baseline = yield* readScreenDetails(regular)
  const pages = yield* Effect.forEach(sessions, (session) =>
    Effect.gen(function*() {
      const context = yield* BrowserContext.make(browser.connection, { session })
      yield* browser.connection.send("Browser.setPermission", { ...permission, browserContextId: context.id })
      const page = yield* Page.open(context)
      yield* Page.navigate(page, url, { maxWait: "30 seconds" })
      return { session, page }
    }), { concurrency: "unbounded" })
  for (const { session, page } of pages) {
    const expected = assignedScreen(session.persona.display)
    assert.deepStrictEqual(
      yield* readScreenDetails(page),
      { extended: false, screens: [expected], current: expected },
      session.persona.id
    )
  }
  assert.deepStrictEqual(yield* readScreenDetails(regular), baseline)
  return baseline
})

layer(NodeServices.layer, { excludeTestServices: true })("Display", (it) => {
  skipAllWithoutPersonas()

  for (
    const { surface, name, sessionsFor } of [
      {
        surface: "display",
        name: "permissioned SDR Session screens match their Persona's identity and assigned geometry",
        sessionsFor: screenSessionsFor
      },
      {
        surface: "displayHighDynamicRange",
        name: "permissioned HDR Session screens match their Persona's identity and assigned geometry",
        sessionsFor: hdrScreenSessionsFor
      }
    ] as const
  ) {
    it.effect.skipIf(!implemented.has("display") || !implemented.has(surface))(
      name,
      () =>
        Effect.gen(function*() {
          const browser = yield* launch()
          const baseline = yield* assertEachSessionsScreen(browser, sessionsFor(runningVersion(browser)))
          // The regular profile keeps headless Chrome's unnamed, external
          // screen, so the baseline detects an upstream change to it.
          assert.isFalse(baseline.extended)
          assert.lengthOf(baseline.screens, 1)
          for (const screen of [...baseline.screens, baseline.current]) {
            assert.deepInclude(screen, { label: "", internal: false, primary: true })
          }
        }).pipe(Effect.scoped)
    )
  }

  for (
    const { headless, name } of [
      { headless: true, name: "a headless launch" },
      { headless: false, name: "a launch with windows" }
    ]
  ) {
    it.effect.skipIf(
      !implemented.has("display") || !implemented.has("screenIdentity") || !implemented.has("linuxIdentity") ||
        !implemented.has("linuxFontSets")
    )(
      `in ${name}, each Session's permissioned pages read its Persona's screen label and whether it is built in`,
      () =>
        Effect.gen(function*() {
          const browser = yield* launch(headless)
          yield* assertEachSessionsScreen(browser, screenIdentitySessionsFor(runningVersion(browser)))
        }).pipe(Effect.scoped)
    )
  }

  for (
    const { surface, name, sessionsFor } of [
      { surface: "display", name: "every window reports its own Session's SDR screen", sessionsFor: screenSessionsFor },
      {
        surface: "displayHighDynamicRange",
        name: "every window reports its own Session's HDR screen",
        sessionsFor: hdrScreenSessionsFor
      }
    ] as const
  ) {
    // HDR isolation also requires the SDR base surface.
    it.effect.skipIf(!implemented.has("display") || !implemented.has(surface))(
      name,
      () =>
        Effect.gen(function*() {
          const { results } = yield* readSessions(sessionsFor)
          for (const { session, report } of results) {
            const { display } = session.persona
            for (const scope of windowScopes) {
              assert.deepInclude(report[scope].view, {
                width: display.width,
                height: display.height,
                availWidth: display.availableWidth,
                availHeight: display.availableHeight,
                colorDepth: display.colorDepth,
                pixelDepth: display.pixelDepth,
                devicePixelRatio: display.devicePixelRatio,
                availLeft: display.availableLeft,
                availTop: display.availableTop,
                colorGamuts: gamutsThrough(display.colorGamut),
                highDynamicRange: display.highDynamicRange
              }, `${session.persona.id} ${scope}`)
              const view = report[scope].view
              assert.isTrue(view?.deviceSizeMatches, `${session.persona.id} ${scope}: device-width and device-height`)
              assert.isTrue(view?.resolutionMatches, `${session.persona.id} ${scope}: resolution`)
              assert.strictEqual(
                view?.colorBits,
                display.highDynamicRange ? 10 : 8,
                `${session.persona.id} ${scope}: color`
              )
            }
          }
        }).pipe(Effect.scoped)
    )
  }
})
