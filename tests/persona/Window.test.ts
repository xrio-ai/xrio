// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { BrowserContext } from "@xrio-dev/driver"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { gamutsThrough } from "./Expected.ts"
import { implemented } from "./implemented.ts"
import { type MeasuredWindow, measuredWindows } from "./Measured.ts"
import { linuxMeasuredFor } from "./MeasuredLinux.ts"
import {
  hintedRequests,
  launch,
  linuxSessionsFor,
  measuredWindowSession,
  readFullscreen,
  readLinuxSessions,
  readSessions,
  readTextScaled,
  readViewports,
  requestHeaders,
  runningVersion,
  windowSessionsFor
} from "./Sessions.ts"
import { headerValue, serve, windowScopes } from "./Site.ts"

const measuredById = new Map(measuredWindows.map((window) => [window.id, window]))

/** The measured window with an id. */
const measured = (id: string): MeasuredWindow => {
  const window = measuredById.get(id)
  return window ?? assert.fail(`no measured window ${id}`)
}

/** The measured window a Session is in; a missing capture is a test error. */
const measuredFor = (session: BrowserContext.SessionSettings): MeasuredWindow => measured(session.persona.id)

/** Where a Session's measured window is, as a page reads it. */
const outerOf = (session: BrowserContext.SessionSettings) => {
  const { screenX, screenY, outerWidth, outerHeight } = measuredFor(session).geometry
  return { screenX, screenY, outerWidth, outerHeight }
}

/**
 * The window of the desktop a Linux Session was modeled on: the laptop's
 * under Wayland, the Plasma desktop's under X11, or one of the four desktops
 * with their own distributions' fonts.
 */
const linuxWindowFor = (session: BrowserContext.SessionSettings) => linuxMeasuredFor(session.persona.id).window

layer(NodeServices.layer, { excludeTestServices: true })("Window", (it) => {
  skipAllWithoutPersonas()

  const run = it.effect.skipIf(!implemented.has("window"))

  run("every window reports its own Session's window position and size", () =>
    Effect.gen(function*() {
      const { results } = yield* readSessions(windowSessionsFor)
      for (const { session, report } of results) {
        for (const scope of windowScopes) {
          assert.deepInclude(report[scope].view, outerOf(session), `${session.persona.id} ${scope}`)
        }
      }
    }).pipe(Effect.scoped))

  run("a Windows Session's page is as large as Chrome's toolbars and borders leave it", () =>
    Effect.gen(function*() {
      const { results } = yield* readSessions(windowSessionsFor)
      for (const { session, report } of results) {
        const window = measuredFor(session)
        const { innerWidth, innerHeight } = window.geometry
        assert.deepInclude(report.page.view, { innerWidth, innerHeight }, session.persona.id)
      }
    }).pipe(Effect.scoped))

  run("each Windows Session's requests carry its own pixel ratio and page size", () =>
    Effect.gen(function*() {
      const { site, results } = yield* readSessions(windowSessionsFor)
      for (const { session } of results) {
        const window = measuredFor(session)
        // The page's fetch carries its renderer's inner size. The navigation
        // after it, which the browser sends, carries the page's size in
        // device-independent pixels (DIPs), the whole CSS pixels the browser
        // gives the page before the renderer rounds its device pixels: the
        // whole part of the visual viewport of a page that does not scroll.
        // They differ where that rounding adds a pixel, as at 125%.
        const viewportHints = {
          "/hints": { width: window.geometry.innerWidth, height: window.geometry.innerHeight },
          "/next": { width: Math.floor(window.viewport.width), height: Math.floor(window.viewport.height) }
        }
        // The page asked for these, so its later requests carry them, as bare numbers.
        for (const path of hintedRequests) {
          const hints = requestHeaders(site, session, path)
          const where = `${session.persona.id} ${path}`
          assert.strictEqual(headerValue(hints, "sec-ch-dpr"), String(window.display.devicePixelRatio), where)
          assert.strictEqual(headerValue(hints, "sec-ch-viewport-width"), String(viewportHints[path].width), where)
          assert.strictEqual(headerValue(hints, "sec-ch-viewport-height"), String(viewportHints[path].height), where)
        }
      }
    }).pipe(Effect.scoped))

  run(
    "a Windows Session's visual viewport is its page in device pixels, less the scrollbar on a page that scrolls",
    () =>
      Effect.gen(function*() {
        const browser = yield* launch()
        const site = yield* serve()
        for (const window of measuredWindows) {
          const session = measuredWindowSession(runningVersion(browser), window)
          const { short, tall } = yield* readViewports(browser, site, session)
          const { innerWidth, innerHeight } = window.geometry
          assert.deepStrictEqual(short, {
            innerWidth,
            innerHeight,
            viewportWidth: window.viewport.width,
            viewportHeight: window.viewport.height
          }, `${window.id} short`)
          if (window.scrolledViewport !== undefined) {
            assert.deepStrictEqual(tall, {
              innerWidth,
              innerHeight,
              viewportWidth: window.scrolledViewport.width,
              viewportHeight: window.scrolledViewport.height
            }, `${window.id} tall`)
          }
        }
      }).pipe(Effect.scoped)
  )

  run(
    "a Windows window in fullscreen has the geometry Chrome reports, and returns after it",
    () =>
      Effect.gen(function*() {
        const browser = yield* launch()
        const site = yield* serve()
        for (const window of measuredWindows) {
          if (window.fullscreen === undefined) continue
          const session = measuredWindowSession(runningVersion(browser), window)
          const { windowed, fullscreen, restored } = yield* readFullscreen(browser, site, session)
          assert.deepStrictEqual(windowed, window.geometry, `${window.id} windowed`)
          assert.deepStrictEqual(fullscreen, window.fullscreen, `${window.id} fullscreen`)
          assert.deepStrictEqual(restored, windowed, `${window.id} restored`)
        }
      }).pipe(Effect.scoped)
  )

  for (
    const { surface, name, cases } of [
      {
        surface: "window",
        name: "the text-scale meta tag preserves window sizes with default text size",
        cases: [["measured-125-maximized", undefined], ["measured-100-normal", undefined]]
      },
      {
        surface: "textScale",
        name: "the text-scale meta tag applies the Session's non-default text size",
        cases: [["measured-125-maximized", 1.25]]
      }
    ] as const
  ) {
    // Non-default text size also requires the ordinary window surface.
    it.effect.skipIf(!implemented.has("window") || !implemented.has(surface))(
      name,
      () =>
        Effect.gen(function*() {
          const browser = yield* launch()
          const site = yield* serve()
          for (const [id, textScale] of cases) {
            const window = measured(id)
            const session = measuredWindowSession(runningVersion(browser), window, textScale)
            const scale = textScale ?? 1
            const { display, geometry } = window
            const report = yield* readTextScaled(browser, site, session)
            assert.deepStrictEqual(report, {
              width: Math.round(display.width * scale),
              height: Math.round(display.height * scale),
              availWidth: Math.round(display.availableWidth * scale),
              availHeight: Math.round(display.availableHeight * scale),
              screenX: Math.round(geometry.screenX * scale),
              screenY: Math.round(geometry.screenY * scale),
              outerWidth: Math.round(geometry.outerWidth * scale),
              outerHeight: Math.round(geometry.outerHeight * scale)
            }, session.persona.id)
          }
        }).pipe(Effect.scoped)
    )
  }

  const runLinux = it.effect.skipIf(!implemented.has("linuxWindow"))

  runLinux(
    "every window of a Linux Session reports its screen, and its window as Chrome on Linux places it",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readLinuxSessions
        for (const { session, report } of results) {
          const { display } = session.persona
          const { screenX, screenY, outerWidth, outerHeight } = linuxWindowFor(session).geometry
          for (const scope of windowScopes) {
            // The screen and work area are the display's; Wayland reports no work area, so its screen is all
            // available. The window is where the desktop placed it: 0,0 under Wayland, which reports no position.
            assert.deepInclude(report[scope].view, {
              width: display.width,
              height: display.height,
              availWidth: display.availableWidth,
              availHeight: display.availableHeight,
              availLeft: display.availableLeft,
              availTop: display.availableTop,
              colorDepth: display.colorDepth,
              pixelDepth: display.pixelDepth,
              devicePixelRatio: display.devicePixelRatio,
              colorGamuts: gamutsThrough(display.colorGamut),
              highDynamicRange: display.highDynamicRange,
              deviceSizeMatches: true,
              resolutionMatches: true,
              screenX,
              screenY,
              outerWidth,
              outerHeight
            }, `${session.persona.id} ${scope}`)
          }
        }
      }).pipe(Effect.scoped)
  )

  runLinux(
    "a Linux Session's page is as large as Chrome's frame on its desktop leaves it",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readLinuxSessions
        for (const { session, report } of results) {
          const { innerWidth, innerHeight } = linuxWindowFor(session).geometry
          assert.deepInclude(report.page.view, { innerWidth, innerHeight }, session.persona.id)
        }
      }).pipe(Effect.scoped)
  )

  runLinux("each Linux Session's requests carry its own pixel ratio and page size", () =>
    Effect.gen(function*() {
      const { site, results } = yield* readLinuxSessions
      for (const { session } of results) {
        const reference = linuxWindowFor(session)
        const viewportHints = {
          "/hints": { width: reference.geometry.innerWidth, height: reference.geometry.innerHeight },
          "/next": { width: Math.floor(reference.viewport.width), height: Math.floor(reference.viewport.height) }
        }
        for (const path of hintedRequests) {
          const hints = requestHeaders(site, session, path)
          const where = `${session.persona.id} ${path}`
          assert.strictEqual(headerValue(hints, "sec-ch-dpr"), String(session.persona.display.devicePixelRatio), where)
          assert.strictEqual(headerValue(hints, "sec-ch-viewport-width"), String(viewportHints[path].width), where)
          assert.strictEqual(headerValue(hints, "sec-ch-viewport-height"), String(viewportHints[path].height), where)
        }
      }
    }).pipe(Effect.scoped))

  runLinux(
    "a Linux Session's visual viewport is its page in device pixels, less the scrollbar on a page that scrolls",
    () =>
      Effect.gen(function*() {
        const browser = yield* launch()
        const site = yield* serve()
        for (const session of linuxSessionsFor(runningVersion(browser))) {
          const reference = linuxWindowFor(session)
          const { short, tall } = yield* readViewports(browser, site, session)
          const { innerWidth, innerHeight } = reference.geometry
          assert.deepStrictEqual(short, {
            innerWidth,
            innerHeight,
            viewportWidth: reference.viewport.width,
            viewportHeight: reference.viewport.height
          }, `${session.persona.id} short`)
          assert.deepStrictEqual(tall, {
            innerWidth,
            innerHeight,
            viewportWidth: reference.scrolledViewport.width,
            viewportHeight: reference.scrolledViewport.height
          }, `${session.persona.id} tall`)
        }
      }).pipe(Effect.scoped)
  )
})
