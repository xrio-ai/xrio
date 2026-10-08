// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio/driver"
import { Effect } from "effect"
import { openRegularPage } from "../RegularPage.ts"
import { implemented } from "./implemented.ts"
import {
  hdrScreenSessionsFor,
  launch,
  readScreenDetails,
  readSessions,
  runningVersion,
  screenSessionsFor
} from "./Sessions.ts"
import { serve, windowScopes } from "./Site.ts"

// A screen matches its own color gamut and every narrower one.
const gamuts = ["srgb", "p3", "rec2020"] as const
const gamutsThrough = (gamut: (typeof gamuts)[number]) => gamuts.slice(0, gamuts.indexOf(gamut) + 1)

layer(NodeServices.layer, { excludeTestServices: true })("Display", (it) => {
  for (
    const { surface, name, sessionsFor } of [
      {
        surface: "display",
        name: "permissioned SDR Session screens match native headless identity and assigned geometry",
        sessionsFor: screenSessionsFor
      },
      {
        surface: "displayHighDynamicRange",
        name: "permissioned HDR Session screens match native headless identity and assigned geometry",
        sessionsFor: hdrScreenSessionsFor
      }
    ] as const
  ) {
    it.effect.skipIf(!implemented.has("display") || !implemented.has(surface))(
      name,
      () =>
        Effect.gen(function*() {
          const browser = yield* launch()
          const site = yield* serve()
          const permission = {
            permission: { name: "window-management" as const },
            setting: "granted" as const,
            origin: site.url
          }
          yield* browser.connection.send("Browser.setPermission", permission)
          const regular = yield* openRegularPage(browser.connection, new URL("/plain", site.url).href)
          // Assigned display delivery currently supports headless launches only.
          // Physical panel labels and internal status belong to pending headed delivery.
          const expectedScreen = { label: "", internal: false, primary: true }
          // The native baseline detects upstream changes to default headless identity.
          const baseline = yield* readScreenDetails(regular)
          assert.isFalse(baseline.extended)
          assert.lengthOf(baseline.screens, 1)
          for (const screen of [...baseline.screens, baseline.current]) assert.deepInclude(screen, expectedScreen)
          const sessions = sessionsFor(runningVersion(browser))
          yield* Effect.forEach(sessions, (session) =>
            Effect.gen(function*() {
              const context = yield* BrowserContext.make(browser.connection, { session })
              yield* browser.connection.send("Browser.setPermission", { ...permission, browserContextId: context.id })
              const page = yield* Page.open(context)
              yield* Page.navigate(page, new URL("/plain", site.url).href, { maxWait: "30 seconds" })
              const { colorGamut: _gamut, highDynamicRange: _range, textScale: _textScale, ...display } =
                session.persona.display
              const expected = { ...display, left: 0, top: 0, ...expectedScreen }
              assert.deepStrictEqual(
                yield* readScreenDetails(page),
                { extended: false, screens: [expected], current: expected },
                session.persona.id
              )
              assert.deepStrictEqual(yield* readScreenDetails(regular), baseline)
            }).pipe(Effect.scoped), { concurrency: "unbounded" })
          assert.deepStrictEqual(yield* readScreenDetails(regular), baseline)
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
