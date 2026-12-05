// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect } from "effect"
import { createServer } from "node:http"
import { windowsSession } from "../persona/Sessions.ts"
import { browserExitBound, launch } from "./Launch.ts"
import { listen } from "./Server.ts"
import { personasHere, skipAllUnless, withoutPersonas } from "./Skips.ts"

const fixture = Effect.fn("SessionContext.fixture")(function*() {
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
    origin: `http://127.0.0.1:${yield* listen(origin)}`,
    proxy: `http://127.0.0.1:${yield* listen(proxy)}`,
    directRequests,
    proxyRequests
  }
})

const readPage = Effect.fn("SessionContext.readPage")(function*(
  context: BrowserContext.BrowserContext,
  url: string,
  expected: string
) {
  const page = yield* Page.open(context)
  yield* Page.navigate(page, url, { maxWait: "30 seconds" })
  const { root } = yield* page.send("DOM.getDocument", {})
  const { outerHTML } = yield* page.send("DOM.getOuterHTML", { nodeId: root.nodeId })
  assert.include(outerHTML, expected)
}, Effect.scoped)

layer(NodeServices.layer, { excludeTestServices: true })("Session context creation", (it) => {
  skipAllUnless(personasHere, withoutPersonas)
  it.effect("keeps the first navigation and surviving contexts on their own proxy routes", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const site = yield* fixture()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const version = product.replace(/^[^/]*\//, "")
      const windows = windowsSession(version)
      const proxied = yield* BrowserContext.make(connection, { session: windows, proxyServer: site.proxy })
      const direct = yield* BrowserContext.make(connection, {
        session: { ...windows, persona: { ...windows.persona, id: "context-direct" } }
      })
      const native = yield* BrowserContext.make(connection)

      // The driver removes Chromium's implicit loopback proxy bypass.
      yield* readPage(proxied, `${site.origin}/proxied`, "Proxy fixture")
      yield* readPage(direct, `${site.origin}/direct`, "Direct fixture")
      yield* readPage(native, `${site.origin}/native`, "Direct fixture")
      assert.include(site.proxyRequests, `${site.origin}/proxied`)
      assert.notInclude(site.directRequests, "/proxied")
      assert.include(site.directRequests, "/direct")
      assert.include(site.directRequests, "/native")

      const disposed = yield* Effect.gen(function*() {
        const context = yield* BrowserContext.make(connection, { session: windows })
        yield* readPage(context, `${site.origin}/temporary`, "Direct fixture")
        return context.id
      }).pipe(Effect.scoped)
      const remaining = yield* connection.send("Target.getBrowserContexts", {})
      assert.notInclude(remaining.browserContextIds, disposed)
      assert.sameMembers([...remaining.browserContextIds], [proxied.id, direct.id, native.id])
      yield* readPage(proxied, `${site.origin}/after-disposal`, "Proxy fixture")
      assert.include(site.proxyRequests, `${site.origin}/after-disposal`)
      assert.notInclude(site.directRequests, "/after-disposal")
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
    }).pipe(Effect.scoped))

  it.effect("a Session without a proxy does not inherit the browser's proxy", () =>
    Effect.gen(function*() {
      const site = yield* fixture()
      const connection = yield* launch([
        `--proxy-server=${site.proxy}`,
        "--proxy-bypass-list=<-loopback>"
      ])
      const native = yield* BrowserContext.make(connection)
      // Establish that the browser's default proxy is active in this launch.
      yield* readPage(native, `${site.origin}/native-proxy`, "Proxy fixture")
      const { product } = yield* connection.send("Browser.getVersion", {})
      const context = yield* BrowserContext.make(connection, {
        session: windowsSession(product.replace(/^[^/]*\//, ""))
      })
      yield* readPage(context, `${site.origin}/session-direct`, "Direct fixture")
      assert.include(site.directRequests, "/session-direct")
      assert.notInclude(site.proxyRequests, `${site.origin}/session-direct`)
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
    }).pipe(Effect.scoped))
})
