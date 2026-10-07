// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { BrowserContext } from "@xrio/driver"
import { Effect } from "effect"
import { implemented } from "./implemented.ts"
import {
  hintedRequests,
  launch,
  readFullscreen,
  readSessions,
  readTextScaled,
  readViewports,
  requestHeaders,
  runningVersion,
  screenSessionsFor
} from "./Sessions.ts"
import { headerValue, serve, windowScopes } from "./Site.ts"

// Chrome on Windows draws 87 CSS pixels of tabs and toolbar above the page,
// 34 more with the bookmarks bar; a normal window adds 8 pixels of border
// below the page and on either side of it. A vertical scrollbar takes 15.
const windowsTopChrome = (bookmarksBar: boolean) => 87 + (bookmarksBar ? 34 : 0)
const windowsScrollbar = 15

/** Where a Session's window is, as a page reads it. */
const outerOf = (session: BrowserContext.SessionSettings) => {
  const { display, window } = session.persona
  return window.state === "maximized"
    ? {
      screenX: display.availableLeft,
      screenY: display.availableTop,
      outerWidth: display.availableWidth,
      outerHeight: display.availableHeight
    }
    : {
      screenX: window.screenX,
      screenY: window.screenY,
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight
    }
}

/** A Windows Session's page size, inside Chrome's toolbars and borders. */
const innerOf = (session: BrowserContext.SessionSettings) => {
  const { window } = session.persona
  const outer = outerOf(session)
  const border = window.state === "maximized" ? { width: 0, height: 0 } : { width: 16, height: 8 }
  return {
    innerWidth: outer.outerWidth - border.width,
    innerHeight: outer.outerHeight - windowsTopChrome(window.bookmarksBar) - border.height
  }
}

const windowsSessions = (version: string) =>
  screenSessionsFor(version).filter((session) => session.persona.operatingSystem.name === "windows")

layer(NodeServices.layer, { excludeTestServices: true })("Window", (it) => {
  const run = it.effect.skipIf(!implemented.has("window"))

  run("every window reports its own Session's window position and size", () =>
    Effect.gen(function*() {
      const { results } = yield* readSessions(screenSessionsFor)
      for (const { session, report } of results) {
        for (const scope of windowScopes) {
          assert.deepInclude(report[scope].view, outerOf(session), `${session.persona.id} ${scope}`)
        }
      }
    }).pipe(Effect.scoped))

  run("a Windows Session's page is as large as Chrome's toolbars and borders leave it", () =>
    Effect.gen(function*() {
      const { results } = yield* readSessions(windowsSessions)
      for (const { session, report } of results) {
        assert.deepInclude(report.page.view, innerOf(session), session.persona.id)
      }
    }).pipe(Effect.scoped))

  run("each Windows Session's requests carry its own pixel ratio and page size", () =>
    Effect.gen(function*() {
      const { site, results } = yield* readSessions(windowsSessions)
      for (const { session } of results) {
        const { display } = session.persona
        const { innerWidth, innerHeight } = innerOf(session)
        // The page asked for these, so its later requests carry them, as bare numbers.
        for (const path of hintedRequests) {
          const hints = requestHeaders(site, session, path)
          const where = `${session.persona.id} ${path}`
          assert.strictEqual(headerValue(hints, "sec-ch-dpr"), String(display.devicePixelRatio), where)
          assert.strictEqual(headerValue(hints, "sec-ch-viewport-width"), String(innerWidth), where)
          assert.strictEqual(headerValue(hints, "sec-ch-viewport-height"), String(innerHeight), where)
        }
      }
    }).pipe(Effect.scoped))

  run(
    "a Windows Session's visual viewport loses the scrollbar's width only on a page that scrolls",
    () =>
      Effect.gen(function*() {
        const browser = yield* launch()
        const site = yield* serve()
        for (const session of windowsSessions(runningVersion(browser))) {
          const { short, tall } = yield* readViewports(browser, site, session)
          const { innerWidth, innerHeight } = innerOf(session)
          assert.deepStrictEqual(short, {
            innerWidth,
            innerHeight,
            viewportWidth: innerWidth,
            viewportHeight: innerHeight
          })
          assert.deepStrictEqual(tall, {
            innerWidth,
            innerHeight,
            viewportWidth: innerWidth - windowsScrollbar,
            viewportHeight: innerHeight
          })
        }
      }).pipe(Effect.scoped)
  )

  run(
    "a normal Windows window fills the whole screen in fullscreen and returns after it",
    () =>
      Effect.gen(function*() {
        const browser = yield* launch()
        const site = yield* serve()
        for (const session of windowsSessions(runningVersion(browser))) {
          if (session.persona.window.state !== "normal") continue
          const { display } = session.persona
          const { windowed, fullscreen, restored } = yield* readFullscreen(browser, site, session)
          assert.deepStrictEqual(windowed, { ...outerOf(session), ...innerOf(session) })
          assert.deepStrictEqual(fullscreen, {
            screenX: 0,
            screenY: 0,
            outerWidth: display.width,
            outerHeight: display.height,
            innerWidth: display.width,
            innerHeight: display.height
          })
          assert.deepStrictEqual(restored, windowed)
        }
      }).pipe(Effect.scoped)
  )

  run(
    "a page that declares the text-scale meta tag sees sizes times the Session's text scale",
    () =>
      Effect.gen(function*() {
        const browser = yield* launch()
        const site = yield* serve()
        for (const session of screenSessionsFor(runningVersion(browser))) {
          const { display } = session.persona
          const scale = display.textScale ?? 1
          const outer = outerOf(session)
          const report = yield* readTextScaled(browser, site, session)
          assert.deepStrictEqual(report, {
            width: Math.round(display.width * scale),
            height: Math.round(display.height * scale),
            availWidth: Math.round(display.availableWidth * scale),
            availHeight: Math.round(display.availableHeight * scale),
            screenX: Math.round(outer.screenX * scale),
            screenY: Math.round(outer.screenY * scale),
            outerWidth: Math.round(outer.outerWidth * scale),
            outerHeight: Math.round(outer.outerHeight * scale)
          }, session.persona.id)
        }
      }).pipe(Effect.scoped)
  )
})
