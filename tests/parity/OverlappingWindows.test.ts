// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { visibilityPage, VisibilityReading } from "@xrio-dev/driver/test/VisibilityPage"
import { Effect } from "effect"
import { createServer } from "node:http"
import { evaluate } from "./GraphicsPages.ts"
import { browserEventBound, launch } from "./Launch.ts"
import { listen } from "./Server.ts"

/**
 * Opens a page in each of three BrowserContexts of one browser, as the
 * Engine opens its Sessions' pages: each page's window opens where the one
 * before it did. Returns each page's reading, in the order opened.
 */
const readOverlappingPages = Effect.fn("readOverlappingPages")(function*() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" }).end(visibilityPage)
  })
  const url = `http://127.0.0.1:${yield* listen(server)}/`
  const connection = yield* launch()
  const contexts = yield* Effect.all([
    BrowserContext.make(connection),
    BrowserContext.make(connection),
    BrowserContext.make(connection)
  ])
  const pages = yield* Effect.forEach(contexts, (context) => Page.open(context))
  yield* Effect.forEach(pages, (page) => Page.navigate(page, url, { maxWait: browserEventBound }), {
    concurrency: "unbounded"
  })
  return yield* Effect.forEach(pages, (page) => evaluate(page, "window.reading", VisibilityReading), {
    concurrency: "unbounded"
  })
})

layer(NodeServices.layer, { excludeTestServices: true })("Overlapping windows", (it) => {
  // The driver's switch `--disable-backgrounding-occluded-windows`.
  it.effect("each page stays visible and gets its animation frames while their windows overlap", () =>
    Effect.gen(function*() {
      const readings = yield* readOverlappingPages()
      assert.deepStrictEqual(readings.map(({ hidden }) => hidden), [false, false, false])
      readings.forEach(({ frames }, index) => assert.isAbove(frames, 0, `page ${index}'s animation frames`))
    }))
})
