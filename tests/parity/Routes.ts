// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { type BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, type Scope } from "effect"
import { createServer } from "node:http"
import { browserEventBound } from "./Launch.ts"
import { type FixtureServerError, listen } from "./Server.ts"

/** The fixture `routes` makes: the site's origin, the proxy, and what each was asked. */
export interface Routes {
  readonly origin: string
  readonly proxy: string
  readonly directRequests: ReadonlyArray<string>
  readonly proxyRequests: ReadonlyArray<string>
}

/**
 * A site and a proxy, each on a server of its own on loopback that records
 * what it was asked, so that a case can tell which route a page's request
 * took: the site's records hold the path of a request that came directly,
 * and the proxy's the whole URL of one that came through it. The site is
 * reached at `host`, 127.0.0.1 by default; a case that names it otherwise
 * maps the name to loopback itself.
 */
export const routes: (host?: string) => Effect.Effect<Routes, FixtureServerError, Scope.Scope> = Effect.fn(
  "Routes.routes"
)(function*(host: string = "127.0.0.1") {
  const directRequests: Array<string> = []
  const proxyRequests: Array<string> = []
  const origin = createServer((request, response) => {
    directRequests.push(request.url ?? "")
    response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><body>Direct fixture</body>")
  })
  const proxy = createServer((request, response) => {
    proxyRequests.push(request.url ?? "")
    response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><body>Proxy fixture</body>")
  })
  return {
    origin: `http://${host}:${yield* listen(origin)}`,
    proxy: `http://127.0.0.1:${yield* listen(proxy)}`,
    directRequests,
    proxyRequests
  }
})

/** Opens `url` in a new page of `context` and asserts that the page holds `expected`. */
export const readPage = Effect.fn("Routes.readPage")(function*(
  context: BrowserContext.BrowserContext,
  url: string,
  expected: string
) {
  const page = yield* Page.open(context)
  yield* Page.navigate(page, url, { maxWait: browserEventBound })
  const { root } = yield* page.send("DOM.getDocument", {})
  const { outerHTML } = yield* page.send("DOM.getOuterHTML", { nodeId: root.nodeId })
  assert.include(outerHTML, expected)
}, Effect.scoped)
