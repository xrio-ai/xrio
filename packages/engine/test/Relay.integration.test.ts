// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, Stream } from "effect"
import * as Guard from "../src/Guard.ts"
import * as Relay from "../src/Relay.ts"
import { makeFakeProxy, makeFakeSocks5Proxy, makeHttpSite, makeSlowBodySite } from "./Servers.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]
const maxWait = "10 seconds"

/** Opens a page in a new BrowserContext whose traffic goes through a Relay port for `route`. */
const openPage = (route: Relay.Route, allow: ReadonlyArray<string> = []) =>
  Effect.gen(function*() {
    const relay = yield* Relay.make().pipe(Effect.provide(Guard.layer({ allow })))
    const { proxyServer } = yield* relay.open(route)
    const { connection } = yield* Browser.launch({
      executablePath: executablePath ?? "",
      headless: true,
      screen: { width: 1920, height: 1080 },
      webRtcPolicy: "disable_non_proxied_udp",
      environment: Browser.environmentFrom(process.env)
    })
    return yield* Page.open(yield* BrowserContext.make(connection, { proxyServer }))
  })

layer(NodeServices.layer, { excludeTestServices: true })("Relay with a browser", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "sends a Session through its Proxy Source with the credentials",
    () =>
      Effect.gen(function*() {
        const proxy = yield* makeFakeProxy()
        const page = yield* openPage({ _tag: "ProxySource", url: `http://user:secret@127.0.0.1:${proxy.port}` })
        yield* Page.navigate(page, "http://xrio.test/", { maxWait })
        assert.include(yield* Page.content(page), "from upstream")
        const request = proxy.received.find((received) => received.line === "GET http://xrio.test/ HTTP/1.1")
        assert.isDefined(request)
        assert.include(
          request?.headers ?? [],
          `Proxy-Authorization: Basic ${Buffer.from("user:secret").toString("base64")}`
        )
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "sends a Session through a SOCKS5 Proxy Source, which resolves the page's name",
    () =>
      Effect.gen(function*() {
        const site = yield* makeHttpSite()
        const proxy = yield* makeFakeSocks5Proxy({ tunnels: { [`xrio.test:${site.port}`]: site.port } })
        const page = yield* openPage({ _tag: "ProxySource", url: `socks5://user:secret@127.0.0.1:${proxy.port}` })
        const navigation = yield* Page.navigate(page, `http://xrio.test:${site.port}/page`, { maxWait })
        assert.strictEqual(navigation.response?.status, 200)
        assert.include(yield* Page.content(page), "from the site")
        assert.deepStrictEqual(proxy.received[0]?.target, { type: 3, host: "xrio.test", port: site.port })
        assert.deepStrictEqual(proxy.received[0]?.credentials, { user: "user", password: "secret" })
        assert.strictEqual(site.received[0]?.line, "GET /page HTTP/1.1")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "keeps a page from reaching the machine itself",
    () =>
      Effect.gen(function*() {
        const site = yield* makeHttpSite()
        const page = yield* openPage({ _tag: "Direct" })
        for (
          const url of [
            `http://127.0.0.1:${site.port}/`,
            `https://127.0.0.1:${site.port}/`,
            `http://localhost:${site.port}/`
          ]
        ) {
          const error = yield* Effect.flip(Page.navigate(page, url, { maxWait }))
          assert.strictEqual(error._tag, "NavigationError", url)
        }
        assert.deepStrictEqual(site.received, [])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "sends a Direct Session to an allowed site as a browser without a proxy would",
    () =>
      Effect.gen(function*() {
        const site = yield* makeHttpSite()
        const page = yield* openPage({ _tag: "Direct" }, ["127.0.0.1"])
        const navigation = yield* Page.navigate(page, `http://127.0.0.1:${site.port}/page`, { maxWait })
        assert.strictEqual(navigation.response?.status, 200)
        assert.include(yield* Page.content(page), "from the site")
        const headers = site.received[0]?.headers ?? []
        assert.include(headers, "Connection: keep-alive")
        assert.isFalse(headers.some((header) => header.toLowerCase().startsWith("proxy-")), headers.join("\n"))
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "gives the page its answer as the site sends its head, before the body",
    () =>
      Effect.gen(function*() {
        const site = yield* makeSlowBodySite("<p>at last</p>")
        const page = yield* openPage({ _tag: "Direct" }, ["127.0.0.1"])
        // The site sends its body only once the browser reports the answer,
        // so a Relay that held the head until the body came would leave the
        // navigation waiting until it gave up.
        const responses = yield* Page.observeDocumentResponses(page)
        const got = Stream.filter(responses, (response) => response._tag === "Page")
        yield* Effect.forkScoped(Stream.runForEach(Stream.take(got, 1), () => Effect.sync(site.release)))
        const navigation = yield* Page.navigate(page, `http://127.0.0.1:${site.port}/`, { maxWait })
        assert.strictEqual(navigation.response?.status, 200)
        assert.include(yield* Page.content(page), "at last")
      })
  )
})
