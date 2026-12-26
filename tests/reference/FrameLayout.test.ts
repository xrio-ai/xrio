// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio-ai/driver"
import { Effect } from "effect"
import { createServer } from "node:http"
import { listen } from "../parity/Server.ts"
import { addFrame } from "./Probe.ts"
import { checkIsolated, executable } from "./Setup.ts"

/**
 * A page that adds a same-site frame as the probe page does, then keeps its
 * main thread busy for 300 ms, as load can, so that the frame's document can
 * commit before the page lays the frame out. Its response asks for the
 * viewport hints, which the frame's subresource requests then send.
 */
const page = `<!doctype html><title>Page</title><body><script>
(${addFrame})("/frame")
const until = performance.now() + 300
while (performance.now() < until) {}
</script>`

const frame = `<!doctype html><title>Frame</title><link rel="stylesheet" href="/style.css"><img src="/image.svg">`

/**
 * Serves the page and its frame on loopback, never to be cached, so that each
 * load requests the subresources again, and keeps each subresource's viewport
 * hints.
 */
const serve = Effect.fn("FrameLayout.serve")(function*() {
  const hints: Array<string> = []
  const server = createServer((request, response) => {
    const url = request.url ?? "/"
    if (url === "/style.css" || url === "/image.svg") {
      const { "sec-ch-viewport-height": height, "sec-ch-viewport-width": width } = request.headers
      hints.push(`${url} ${String(width)}x${String(height)}`)
      response.writeHead(200, {
        "content-type": url === "/style.css" ? "text/css" : "image/svg+xml",
        "cache-control": "no-store"
      }).end(
        url === "/style.css" ? "" : `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`
      )
    } else if (url === "/frame") {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(frame)
    } else {
      response.writeHead(200, {
        "content-type": "text/html",
        "cache-control": "no-store",
        "accept-ch": "Sec-CH-Viewport-Width, Sec-CH-Viewport-Height"
      }).end(page)
    }
  })
  const port = yield* listen(server)
  return { url: `http://127.0.0.1:${port}/`, hints }
})

layer(NodeServices.layer, { excludeTestServices: true })("the probe's frames", (it) => {
  it.effect.each([
    { browser: "Xrio Browser", variable: "XRIO_BROWSER_PATH", what: "a build of Xrio Browser" },
    {
      browser: "Chrome",
      variable: "XRIO_REFERENCE_PATH",
      what: "Chrome for Testing of the reference's version (packages/engine/tools/chrome-for-testing-version.sh)"
    }
  ])("send their size in their subresources' viewport hints, however busy the page, in $browser", ({
    variable,
    what
  }) =>
    Effect.gen(function*() {
      yield* checkIsolated()
      const fixture = yield* serve()
      const { connection } = yield* Browser.launch({
        executablePath: yield* executable(variable, what),
        headless: true,
        screen: { width: 1920, height: 1080 },
        webRtcPolicy: "default",
        environment: Browser.environmentFrom(process.env)
      })
      const loads: Array<string> = []
      // With the frame given its source before it was laid out, this page's
      // loads sent 0 by 0 in 15 of 15 in Chrome and 2 of 15 in Xrio Browser.
      for (let load = 0; load < 5; load++) {
        yield* Effect.scoped(Effect.gen(function*() {
          const opened = yield* Page.open(yield* BrowserContext.make(connection))
          // The first load teaches the origin which hints to send.
          yield* Page.navigate(opened, `${fixture.url}?first`, { until: "load", maxWait: "10 seconds" })
          fixture.hints.length = 0
          yield* Page.navigate(opened, fixture.url, { until: "load", maxWait: "10 seconds" })
          loads.push(fixture.hints.toSorted().join(", "))
        }))
      }
      assert.deepStrictEqual(loads, Array.from({ length: 5 }, () => "/image.svg 300x150, /style.css 300x150"))
    }))
})
