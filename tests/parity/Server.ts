// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

/** A local site whose pages report what a page can read about its browser. */
interface Site {
  /** The probe page, on 127.0.0.1. */
  readonly url: string
  /** The User-Agent header of every request, by path. */
  readonly userAgents: ReadonlyMap<string, string>
}

const inputProbe = `const input = () => ({
  fine: matchMedia('(pointer: fine)').matches,
  coarse: matchMedia('(pointer: coarse)').matches,
  none: matchMedia('(pointer: none)').matches,
  anyFine: matchMedia('(any-pointer: fine)').matches,
  hover: matchMedia('(hover: hover)').matches,
  anyHover: matchMedia('(any-hover: hover)').matches,
  touchPoints: navigator.maxTouchPoints
})`

/**
 * The probe page frames a page on `localhost`, another site, so the frame runs
 * in a renderer process of its own, as cross-site frames do on desktop. The
 * page's `window.report` then resolves to what the page, the frame and a
 * dedicated worker each read.
 */
const pages = (port: number): Record<string, { readonly type: string; readonly body: string }> => ({
  "/": {
    type: "text/html",
    body: `<!DOCTYPE html>
<script>
${inputProbe}
const fromFrame = new Promise((resolve) => addEventListener("message", (event) => resolve(event.data)))
const fromWorker = new Promise((resolve) => { new Worker("/worker.js").onmessage = (event) => resolve(event.data) })
window.report = Promise.all([fromFrame, fromWorker]).then(([frame, worker]) =>
  ({ page: { webdriver: navigator.webdriver, userAgent: navigator.userAgent, input: input() }, frame, worker }))
window.input = input
</script>
<button style="position:fixed;left:10px;top:10px;width:100px;height:40px" onclick="window.clicked = event.isTrusted">click</button>
<iframe src="http://localhost:${port}/frame"></iframe>`
  },
  "/frame": {
    type: "text/html",
    body: `<!DOCTYPE html>
<script>${inputProbe}
parent.postMessage({ webdriver: navigator.webdriver, userAgent: navigator.userAgent, input: input() }, "*")</script>`
  },
  "/worker.js": {
    type: "text/javascript",
    body: "postMessage({ userAgent: navigator.userAgent })"
  }
})

/** Serves the probe site on a free port of the loopback interface until the scope closes. */
export const serve = Effect.gen(function*() {
  const userAgents = new Map<string, string>()
  const server = createServer()
  const port = yield* Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        resume(
          address === null || typeof address === "string" ? Effect.die("no port") : Effect.succeed(address.port)
        )
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections()
        server.close(() => resume(Effect.void))
      })
  )
  const site = pages(port)
  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    const path = request.url ?? "/"
    userAgents.set(path, request.headers["user-agent"] ?? "")
    const page = site[path]
    if (page === undefined) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { "content-type": page.type, "cache-control": "no-store" }).end(page.body)
  })
  const served: Site = { url: `http://127.0.0.1:${port}/`, userAgents }
  return served
})
