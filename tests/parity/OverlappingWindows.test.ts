// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { createServer } from "node:http"
import { evaluate } from "./GraphicsPages.ts"
import { browserEventBound, launch } from "./Launch.ts"
import { listen } from "./Server.ts"

// A page whose `window.reading` resolves 3 seconds after it starts to whether
// it read itself hidden at any of its checks every 50 milliseconds, and how
// many animation frames it got in its last second. A covered window's page
// turns hidden about a second after it loads, where the browser follows
// windows' occlusion, as on macOS. It checks by polling rather than with a
// `visibilitychange` listener, so that what the page runs is the same whether
// or not it turns hidden.
const visibilityPage = `<!doctype html><script>
const start = performance.now()
let hidden = false
let frames = 0
setInterval(() => { if (document.visibilityState !== "visible") hidden = true }, 50)
const count = (time) => {
  if (time - start >= 2000) frames++
  requestAnimationFrame(count)
}
requestAnimationFrame(count)
window.reading = new Promise((resolve) => setTimeout(() => resolve({ hidden, frames }), 3000))
</script>`

const Reading = Schema.Struct({ hidden: Schema.Boolean, frames: Schema.Number })

/**
 * Opens a page in each of three BrowserContexts of one browser, as the
 * Engine opens its Sessions' pages: each page's window opens where the one
 * before it did, over it. Returns each page's reading, in the order opened.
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
  return yield* Effect.forEach(pages, (page) => evaluate(page, "window.reading", Reading), {
    concurrency: "unbounded"
  })
})

layer(NodeServices.layer, { excludeTestServices: true })("Overlapping windows", (it) => {
  // The driver's switch `--disable-backgrounding-occluded-windows`.
  it.effect("each page stays visible and gets its animation frames while later pages' windows cover its own", () =>
    Effect.gen(function*() {
      const readings = yield* readOverlappingPages()
      assert.deepStrictEqual(readings.map(({ hidden }) => hidden), [false, false, false])
      readings.forEach(({ frames }, index) => assert.isAbove(frames, 0, `page ${index}'s animation frames`))
    }))
})
