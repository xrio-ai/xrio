// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

const html = (body: string) => `<!DOCTYPE html><html><head><title>Test</title></head><body>${body}</body></html>`

const send = (response: ServerResponse, status: number, body: string, headers: Record<string, string> = {}) => {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers })
  response.end(html(body))
}

/** The pages every integration test can use. */
const route = (proxied: Array<string>) => (request: IncomingMessage, response: ServerResponse) => {
  const target = request.url ?? "/"
  // A browser sends a proxy the absolute URL it wants.
  if (target.startsWith("http://")) {
    proxied.push(target)
    return send(response, 200, `<p id="marker">Via the proxy: ${target}</p>`)
  }
  switch (target) {
    case "/":
      return send(response, 200, "<p id=\"marker\">Home</p>")
    case "/missing":
      return send(response, 404, "<p id=\"marker\">Not found</p>")
    case "/redirect":
      response.writeHead(302, { location: "/" })
      return response.end()
    case "/script-redirect":
      return send(response, 200, "<script>location.replace(\"/final\")</script>")
    case "/final":
      return send(response, 200, "<p id=\"marker\">Final</p>")
    case "/empty-403":
      response.writeHead(403)
      return response.end()
    case "/download":
      response.writeHead(200, { "content-type": "text/csv", "content-disposition": "attachment; filename=data.csv" })
      return response.end("a,b\n1,2\n")
    case "/never-loads":
      // The image never arrives, so the page never fires its load event.
      return send(response, 200, "<p id=\"marker\">Loading</p><img src=\"/hang\">")
    case "/hang":
      return
    case "/timezone":
      // The timezone the page's scripts see, and its offset on 1 January.
      return send(
        response,
        200,
        `<p id="timezone"></p><script>
document.getElementById("timezone").textContent =
  Intl.DateTimeFormat().resolvedOptions().timeZone + " " + new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset()
</script>`
      )
    case "/shadow":
      // Web components with an open and a closed shadow root, next to
      // elements whose controls live in the browser's own shadow roots.
      return send(
        response,
        200,
        `<x-card><span slot="title">Open title</span><p>Open body</p></x-card>
<x-secret></x-secret>
<video controls></video><input value="typed">
<script>
customElements.define("x-card", class extends HTMLElement {
  constructor() {
    super()
    this.attachShadow({ mode: "open" }).innerHTML = "<h2><slot name=title></slot></h2><div><slot></slot></div>"
  }
})
customElements.define("x-secret", class extends HTMLElement {
  constructor() {
    super()
    this.attachShadow({ mode: "closed" }).innerHTML = "<p>Closed text</p>"
  }
})
</script>`
      )
    default:
      return send(response, 404, "")
  }
}

/**
 * A local web server for integration tests, on a free port until the scope
 * closes. It also acts as a plain HTTP proxy, recording in `proxied` every
 * URL requested through it.
 */
export const makeTestServer = Effect.gen(function*() {
  const proxied: Array<string> = []
  const server = yield* Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>>((resume) => {
      const created = createServer(route(proxied))
      created.listen(0, "127.0.0.1", () => resume(Effect.succeed(created)))
    }),
    (running) =>
      Effect.callback<void>((resume) => {
        running.closeAllConnections()
        running.close(() => resume(Effect.void))
      })
  )
  const address = server.address()
  if (address === null || typeof address === "string") return yield* Effect.die("The test server has no port")
  return { origin: `http://127.0.0.1:${address.port}`, proxied }
})

/** A local port that nothing listens on: free a moment ago, and allowed by Chrome. */
export const unusedPort = Effect.callback<number>((resume) => {
  const server = createServer()
  server.listen(0, "127.0.0.1", () => {
    const address = server.address()
    server.close(() =>
      resume(address === null || typeof address === "string" ? Effect.die("No port") : Effect.succeed(address.port))
    )
  })
})
