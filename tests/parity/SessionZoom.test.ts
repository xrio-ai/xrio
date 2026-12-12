// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { openRegularPage } from "../RegularPage.ts"
import { openPageIn, openSessionPage } from "../SessionPage.ts"
import { chromiumTime, closeBrowser, launchWithPreferences } from "./Launch.ts"
import { crossSite, serveBlankPage } from "./Server.ts"
import { callSettings } from "./SettingsPage.ts"

/** What a page reads of its zoom: zooming in raises the pixel ratio and narrows the CSS viewport. */
const Zoom = Schema.Struct({ devicePixelRatio: Schema.Finite, innerWidth: Schema.Finite })

/**
 * Zoom level 1, Chromium's 120%, and level -1, its 83%: each level is a
 * factor of 1.2. Pixel ratios are read to three decimal places.
 */
const zoomedIn = 1.2
const zoomedOut = 1 / 1.2

type Zoom = typeof Zoom.Type

/**
 * Holds a page's reading to zoom `factor` over an unzoomed viewport `width`
 * CSS pixels wide: its pixel ratio is the factor, and its viewport is the
 * width over the factor, within the pixel Chromium rounds to. The launcher's
 * headless window is 1920 pixels wide, but the viewport is narrower where
 * the system counts a window's borders in its size, as Windows does.
 */
const assertZoomed = (reading: Zoom, factor: number, width: number, what: string) => {
  assert.strictEqual(reading.devicePixelRatio, Math.round(factor * 1000) / 1000, `${what}: pixel ratio`)
  assert.approximately(reading.innerWidth, width / factor, 1, `${what}: viewport width`)
}

/** Holds a page's reading to no zoom, and gives its viewport's width. */
const unzoomedWidth = (reading: Zoom, what: string): number => {
  assert.strictEqual(reading.devicePixelRatio, 1, `${what}: pixel ratio`)
  return reading.innerWidth
}

const readZoom = Effect.fn("SessionZoom.readZoom")(function*(page: Page.Page) {
  const { result } = yield* page.send("Runtime.evaluate", {
    expression: "({ devicePixelRatio, innerWidth })",
    returnByValue: true
  })
  const zoom = yield* Schema.decodeUnknownEffect(Zoom)(result.value)
  // The pixel ratio is a single-precision float.
  return { ...zoom, devicePixelRatio: Math.round(zoom.devicePixelRatio * 1000) / 1000 }
})

layer(NodeServices.layer, { excludeTestServices: true })("Session zoom", (it) => {
  it.effect("a regular profile's per-host and default zoom levels stay out of Sessions", () =>
    Effect.gen(function*() {
      const url = yield* serveBlankPage()
      const other = crossSite(url)
      // Zoom levels are kept per storage partition: "x" is the default one's.
      const connection = yield* launchWithPreferences({
        partition: {
          per_host_zoom_levels: { x: { "127.0.0.1": { zoom_level: 1, last_modified: String(chromiumTime()) } } },
          default_zoom_level: { x: -1 }
        }
      })
      const regular = {
        host: yield* readZoom(yield* openRegularPage(connection, url)),
        other: yield* readZoom(yield* openRegularPage(connection, other))
      }
      const session = {
        host: yield* readZoom(yield* openSessionPage(connection, url)),
        other: yield* readZoom(yield* openSessionPage(connection, other))
      }
      const width = unzoomedWidth(session.host, "a Session's page on the zoomed host")
      assert.deepEqual(session.other, session.host, "a Session's page on another host")
      assertZoomed(regular.host, zoomedIn, width, "the regular profile's page on the zoomed host")
      assertZoomed(regular.other, zoomedOut, width, "the regular profile's page on another host")
      yield* closeBrowser(connection)
    }).pipe(Effect.scoped))

  it.effect("a change to the regular profile's default zoom stays out of an open Session", () =>
    Effect.gen(function*() {
      const url = yield* serveBlankPage()
      const connection = yield* launchWithPreferences({})
      const context = yield* BrowserContext.make(connection)
      const before = yield* readZoom(yield* openPageIn(context, url))
      const width = unzoomedWidth(before, "the Session's page")
      // As a person sets it in the browser's settings.
      yield* callSettings(
        connection,
        "chrome://settings/appearance",
        "settingsPrivate",
        "chrome.settingsPrivate.setDefaultZoom(1.5)"
      )
      assertZoomed(
        yield* readZoom(yield* openRegularPage(connection, url)),
        1.5,
        width,
        "the regular profile's pages take the new default"
      )
      assert.deepEqual(yield* readZoom(yield* openPageIn(context, url)), before)
      yield* closeBrowser(connection)
    }).pipe(Effect.scoped))
})
