// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext } from "@xrio-dev/driver"
import { Effect, FileSystem, Path } from "effect"
import { createServer } from "node:http"
import { browserExitBound, launch } from "./Launch.ts"
import { readPage, routes } from "./Routes.ts"
import { listen } from "./Server.ts"
import { sessionForms } from "./SessionForms.ts"
import { onLinux, skipAllUnless, withoutDesktopProxySetting } from "./Skips.ts"

/**
 * The site's name, which `--host-resolver-rules` maps to loopback: a request
 * that goes directly reaches the site, and one sent to the proxy the file
 * names reaches the proxy. A name, rather than loopback's address, keeps the
 * route a request takes from resting on how Chromium treats loopback beside
 * a proxy.
 */
const siteName = "system-proxy.test"

/** A proxy file, on a server of its own that records what it was asked, that names `proxy` for every request. */
const proxyFile = Effect.fn("SystemProxy.proxyFile")(function*(proxy: string) {
  const requests: Array<string> = []
  const server = createServer((request, response) => {
    requests.push(request.url ?? "")
    response.writeHead(200, { "content-type": "application/x-ns-proxy-autoconfig" })
      .end(`function FindProxyForURL(url, host) { return "PROXY ${new URL(proxy).host}"; }`)
  })
  return { url: `http://127.0.0.1:${yield* listen(server)}/proxy.pac`, requests }
})

/**
 * The variables that give the browser a system proxy setting on Linux: a home
 * directory whose KDE settings name a proxy file, and a desktop that says it
 * is KDE. Chromium then reads `kioslaverc` there, and its `ProxyType` 2 has
 * the browser fetch the file itself, as Windows's default setting to detect a
 * proxy has it ask DHCP and look up `wpad`, which a test cannot answer.
 */
const systemProxySettings = Effect.fn("SystemProxy.systemProxySettings")(function*(file: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-home-" })
  // Without KDE_SESSION_VERSION, which the driver does not pass, Chromium
  // takes the desktop for KDE 4, whose settings are under ~/.kde.
  const settings = path.join(home, ".kde", "share", "config")
  yield* fileSystem.makeDirectory(settings, { recursive: true })
  yield* fileSystem.writeFileString(
    path.join(settings, "kioslaverc"),
    `[Proxy Settings]\nProxyType=2\nProxy Config Script=${file}\n`
  )
  return { HOME: home, XDG_CURRENT_DESKTOP: "KDE" }
})

/**
 * Starts the browser with the system proxy setting, the driver's switches
 * but `droppedDriverSwitches`, and the site's name mapped to loopback.
 */
const launchWithSystemProxy = Effect.fn("SystemProxy.launchWithSystemProxy")(function*(
  file: string,
  droppedDriverSwitches: ReadonlyArray<string> = []
) {
  return yield* launch(
    [`--host-resolver-rules=MAP ${siteName} 127.0.0.1`],
    undefined,
    yield* systemProxySettings(file),
    undefined,
    undefined,
    undefined,
    undefined,
    droppedDriverSwitches
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("A system proxy setting", (it) => {
  skipAllUnless(onLinux, withoutDesktopProxySetting)

  for (const form of sessionForms) {
    it.effect(`is neither fetched nor used, and a Session keeps its own proxy, ${form.name}`, (test) =>
      Effect.gen(function*() {
        test.skip(form.skip !== undefined, form.skip)
        const site = yield* routes(siteName)
        const file = yield* proxyFile(site.proxy)
        const connection = yield* launchWithSystemProxy(file.url)
        const native = yield* BrowserContext.make(connection)
        const proxied = yield* form.make(connection, { proxyServer: site.proxy })

        yield* readPage(native, `${site.origin}/native`, "Direct fixture")
        yield* readPage(proxied, `${site.origin}/proxied`, "Proxy fixture")
        assert.include(site.directRequests, "/native")
        assert.notInclude(site.proxyRequests, `${site.origin}/native`)
        assert.include(site.proxyRequests, `${site.origin}/proxied`)
        assert.notInclude(site.directRequests, "/proxied")
        // A context's request waits for the proxy file the browser decides
        // with, so by now the browser would have asked for it.
        assert.deepStrictEqual(file.requests, [])
        yield* connection.send("Browser.close", {})
        assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
      }).pipe(Effect.scoped))
  }

  // Shows that the cases above would see the browser fetch the file and send
  // its own context's request through the proxy the file names.
  it.effect("is fetched and used by a browser started without --no-proxy-server", () =>
    Effect.gen(function*() {
      const site = yield* routes(siteName)
      const file = yield* proxyFile(site.proxy)
      const connection = yield* launchWithSystemProxy(file.url, ["--no-proxy-server"])
      const native = yield* BrowserContext.make(connection)

      yield* readPage(native, `${site.origin}/native`, "Proxy fixture")
      assert.include(file.requests, "/proxy.pac")
      assert.include(site.proxyRequests, `${site.origin}/native`)
      assert.notInclude(site.directRequests, "/native")
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
    }).pipe(Effect.scoped))
})
