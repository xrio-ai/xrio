// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio-dev/driver"
import { Guard, Relay } from "@xrio-dev/engine"
import { Duration, Effect, FileSystem, Layer, Option } from "effect"
import { type Route, start } from "./Browsers.ts"
import { type Fixture, serve } from "./Fixture.ts"
import { checkIsolated, executable } from "./Setup.ts"

type Method = "navigate" | "held"

const screen = { width: 1920, height: 1080 }

// Where a Fetch in Xrio Browser arrives from when its caller names nothing,
// as the Fetcher asks for it: a link on Google's results.
const arrival = { referrer: "https://www.google.com/", referrerPolicy: "origin" } as const

/**
 * What the fixture and the upstream proxy saw of fetching the HTTPS fixture's
 * page by `method`, in a Session of its own on `route`: `navigate` loads it,
 * as `headless` Mode does, and `held` holds it at its response, as `http`
 * Mode does.
 */
const read = (fixture: Fixture, connection: Browser.Browser["connection"], method: Method, route: Route) =>
  Effect.scoped(Effect.gen(function*() {
    const run = `${method}-${route}`
    const relay = yield* Relay.Relay
    const { proxyServer } = yield* relay.open(
      route === "Direct"
        ? { _tag: "Direct" }
        : { _tag: "ProxySource", url: fixture.proxyUrl.replace("http://", `http://user-session-${run}:secret@`) }
    )
    const context = yield* BrowserContext.make(connection, { proxyServer })
    // A cookie the Session already holds, which the document's request carries.
    yield* connection.send("Storage.setCookies", {
      browserContextId: context.id,
      cookies: [{ name: "held", value: "1", domain: "localhost", path: "/", secure: true }]
    })
    const page = yield* Page.open(context)
    fixture.begin(run)
    const options = { maxWait: Duration.seconds(30), ...arrival }
    if (method === "navigate") {
      yield* Page.navigate(page, fixture.tlsUrl(run), options)
    } else {
      const held = yield* Page.navigateHeld(page, fixture.tlsUrl(run), {
        ...options,
        maxBodyBytes: Page.BodyBytes.make(1024 * 1024)
      })
      assert.isTrue(Option.isSome(held), run)
    }
    yield* fixture.settle(run)
    const network = fixture.network(run)
    return {
      requests: fixture.requests(run).map((request) => ({
        method: request.method,
        target: request.target,
        headers: request.headers
      })),
      hello: network.hellos[0]?.hello,
      http2: network.http2[0]?.start,
      proxied: fixture.proxied(run).map((request) => ({
        method: request.method,
        target: request.target,
        credentials: request.credentials
      }))
    }
  }))

layer(NodeServices.layer, { excludeTestServices: true })("http Mode's held navigation", (it) => {
  it.effect(
    "sends what a navigation sends, Direct and through a Proxy Source: the ClientHello, the first HTTP/2 frames and every header in order, cookies included, and nothing after",
    () =>
      Effect.gen(function*() {
        yield* checkIsolated()
        const fixture = yield* serve()
        const executablePath = yield* executable("XRIO_BROWSER_PATH", "a build of Xrio Browser")
        const fileSystem = yield* FileSystem.FileSystem
        const options: Browser.LaunchOptions = {
          executablePath,
          headless: true,
          screen,
          webRtcPolicy: "disable_non_proxied_udp",
          environment: Browser.environmentFrom(process.env)
        }
        const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-reference-http-" })
        yield* Browser.prepareUserDataDir(userDataDir)
        const { connection } = yield* start(executablePath, [
          `--ignore-certificate-errors-spki-list=${fixture.spkiPin}`,
          ...Browser.requestSwitches(Browser.requestSettings),
          ...Browser.switches(options, userDataDir)
        ], options.environment)
        for (const route of ["Direct", "ProxySource"] as const) {
          const loaded = yield* read(fixture, connection, "navigate", route)
          const held = yield* read(fixture, connection, "held", route)
          // The loaded page goes on to ask for its favicon; the held one asks for nothing more.
          assert.lengthOf(held.requests, 1, route)
          assert.deepStrictEqual(held.requests[0], loaded.requests[0], route)
          const cookies = (held.requests[0]?.headers ?? []).filter(([name]) => name.toLowerCase() === "cookie")
          assert.deepStrictEqual(cookies.map(([, value]) => value), ["held=1"], route)
          assert.isDefined(held.hello, route)
          assert.deepStrictEqual(held.hello, loaded.hello, route)
          assert.deepStrictEqual(held.http2, loaded.http2, route)
          // Through a Proxy Source, the held navigation opens the tunnels the
          // loaded one opens first: a Session preconnects a second socket to
          // a page it navigates to, as a regular profile does.
          assert.deepStrictEqual(held.proxied, loaded.proxied.slice(0, held.proxied.length), route)
          assert.strictEqual(held.proxied.length > 0, route === "ProxySource", route)
        }
      }).pipe(
        Effect.scoped,
        // The fixtures and the upstream proxy are on loopback, which the Relay's Guard otherwise refuses.
        Effect.provide(
          Relay.layer().pipe(Layer.provide(Guard.layer({ allow: ["127.0.0.1", "127.0.0.2", "localhost"] })))
        )
      ),
    { timeout: 300_000 }
  )
})
