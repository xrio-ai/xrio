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

/** The launcher's headless window, 1920 pixels wide at scale 1, unzoomed. */
const unzoomed = { devicePixelRatio: 1, innerWidth: 1920 }

/**
 * Zoom level 1, Chromium's 120%, and level -1, its 83%: each level is a
 * factor of 1.2. Pixel ratios are read to three decimal places.
 */
const zoomedIn = { devicePixelRatio: 1.2, innerWidth: 1600 }
const zoomedOut = { devicePixelRatio: 0.833, innerWidth: 2304 }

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
      assert.deepEqual(regular, { host: zoomedIn, other: zoomedOut })
      const session = {
        host: yield* readZoom(yield* openSessionPage(connection, url)),
        other: yield* readZoom(yield* openSessionPage(connection, other))
      }
      assert.deepEqual(session, { host: unzoomed, other: unzoomed })
      yield* closeBrowser(connection)
    }).pipe(Effect.scoped))

  it.effect("a change to the regular profile's default zoom stays out of an open Session", () =>
    Effect.gen(function*() {
      const url = yield* serveBlankPage()
      const connection = yield* launchWithPreferences({})
      const context = yield* BrowserContext.make(connection)
      assert.deepEqual(yield* readZoom(yield* openPageIn(context, url)), unzoomed)
      // As a person sets it in the browser's settings.
      yield* callSettings(
        connection,
        "chrome://settings/appearance",
        "settingsPrivate",
        "chrome.settingsPrivate.setDefaultZoom(1.5)"
      )
      assert.deepEqual(
        yield* readZoom(yield* openRegularPage(connection, url)),
        { devicePixelRatio: 1.5, innerWidth: 1280 },
        "the regular profile's pages take the new default"
      )
      assert.deepEqual(yield* readZoom(yield* openPageIn(context, url)), unzoomed)
      yield* closeBrowser(connection)
    }).pipe(Effect.scoped))
})
