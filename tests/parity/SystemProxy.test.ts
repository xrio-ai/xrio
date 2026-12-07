// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, FileSystem, Path } from "effect"
import { createServer } from "node:http"
import { browserExitBound, launch } from "./Launch.ts"
import { listen } from "./Server.ts"
import { sessionForms } from "./SessionForms.ts"

/**
 * A site, a proxy, and a proxy file that names the proxy, each on a server of
 * its own that records what it was asked.
 */
const fixture = Effect.fn("SystemProxy.fixture")(function*() {
  const directRequests: Array<string> = []
  const proxyRequests: Array<string> = []
  const proxyFileRequests: Array<string> = []
  const origin = createServer((request, response) => {
    directRequests.push(request.url ?? "")
    response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><body>Direct fixture</body>")
  })
  const proxy = createServer((request, response) => {
    proxyRequests.push(request.url ?? "")
    response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><body>Proxy fixture</body>")
  })
  const proxyPort = yield* listen(proxy)
  const proxyFile = createServer((request, response) => {
    proxyFileRequests.push(request.url ?? "")
    response.writeHead(200, { "content-type": "application/x-ns-proxy-autoconfig" })
      .end(`function FindProxyForURL(url, host) { return "PROXY 127.0.0.1:${proxyPort}"; }`)
  })
  return {
    origin: `http://127.0.0.1:${yield* listen(origin)}`,
    proxy: `http://127.0.0.1:${proxyPort}`,
    proxyFile: `http://127.0.0.1:${yield* listen(proxyFile)}/proxy.pac`,
    directRequests,
    proxyRequests,
    proxyFileRequests
  }
})

/**
 * The variables that give the browser a system proxy setting on Linux: a home
 * directory whose KDE settings name a proxy file, and a desktop that says it
 * is KDE. Chromium then reads `kioslaverc` there, and its `ProxyType` 2 has
 * the browser fetch the file itself, as Windows's default setting to detect a
 * proxy has it ask DHCP and look up `wpad`, which a test cannot answer.
 */
const systemProxySettings = Effect.fn("SystemProxy.systemProxySettings")(function*(proxyFile: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-home-" })
  // Without KDE_SESSION_VERSION, which the driver does not pass, Chromium
  // takes the desktop for KDE 4, whose settings are under ~/.kde.
  const settings = path.join(home, ".kde", "share", "config")
  yield* fileSystem.makeDirectory(settings, { recursive: true })
  yield* fileSystem.writeFileString(
    path.join(settings, "kioslaverc"),
    `[Proxy Settings]\nProxyType=2\nProxy Config Script=${proxyFile}\n`
  )
  return { HOME: home, XDG_CURRENT_DESKTOP: "KDE" }
})

const readPage = Effect.fn("SystemProxy.readPage")(function*(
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

layer(NodeServices.layer, { excludeTestServices: true })("A system proxy setting", (it) => {
  for (const form of sessionForms) {
    it.effect(`reaches neither the browser's own contexts nor a Session's proxy, ${form.name}`, (test) =>
      Effect.gen(function*() {
        test.skip(form.skip !== undefined, form.skip)
        const site = yield* fixture()
        const connection = yield* launch([], undefined, yield* systemProxySettings(site.proxyFile))
        const native = yield* BrowserContext.make(connection)
        const proxied = yield* form.make(connection, { proxyServer: site.proxy })

        yield* readPage(native, `${site.origin}/native`, "Direct fixture")
        yield* readPage(proxied, `${site.origin}/proxied`, "Proxy fixture")
        assert.include(site.directRequests, "/native")
        assert.include(site.proxyRequests, `${site.origin}/proxied`)
        assert.notInclude(site.directRequests, "/proxied")
        // A context's request waits for the proxy file the browser decides
        // with, so by now the browser would have asked for it.
        assert.deepStrictEqual(site.proxyFileRequests, [])
        yield* connection.send("Browser.close", {})
        assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
      }).pipe(Effect.scoped))
  }

  // Shows that the case above would see the browser fetch the file.
  it.effect("is fetched by a browser started without --no-proxy-server", () =>
    Effect.gen(function*() {
      const site = yield* fixture()
      const connection = yield* launch(
        [],
        undefined,
        yield* systemProxySettings(site.proxyFile),
        undefined,
        undefined,
        undefined,
        undefined,
        ["--no-proxy-server"]
      )
      const native = yield* BrowserContext.make(connection)
      yield* readPage(native, `${site.origin}/native`, "Direct fixture")
      assert.include(site.proxyFileRequests, "/proxy.pac")
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
    }).pipe(Effect.scoped))
})
