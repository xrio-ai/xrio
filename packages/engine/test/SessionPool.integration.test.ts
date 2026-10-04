// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Content } from "@xrio/content"
import { CountryCode } from "@xrio/contract"
import { Browser, Page } from "@xrio/driver"
import { Effect, Layer, Schema } from "effect"
import * as Guard from "../src/Guard.ts"
import * as LocationDatabase from "../src/LocationDatabase.ts"
import * as Relay from "../src/Relay.ts"
import * as SessionPool from "../src/SessionPool.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { makeFakeProxy, makeTextSite } from "./Servers.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

const countryCode = Schema.decodeSync(CountryCode)
const maxWait = "10 seconds"

// The timezone a page's scripts see, and its offset on 1 January.
const timezonePage = `<!DOCTYPE html><p id="timezone"></p><script>
document.getElementById("timezone").textContent =
  Intl.DateTimeFormat().resolvedOptions().timeZone + " " + new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset()
</script>`

// A local IP echo endpoint, and a page that shows its timezone.
const site = makeTextSite({
  "/trace": { status: 200, body: "h=127.0.0.1\nip=93.184.216.34\nloc=de\n" },
  "/broken": { status: 500, body: "failed" },
  "/trace-with-cookie": { status: 200, body: "ip=93.184.216.34\n", headers: { "set-cookie": "seen=1; Max-Age=3600" } },
  "/timezone": { status: 200, body: timezonePage, type: "text/html" }
})

/**
 * A Session Pool on the browser under test. Its Guard opens loopback, where
 * local sites stand in for the echo endpoint and for sites, and its location
 * database places 93.184.216.0/24 in Berlin.
 */
const makePool = (options: Omit<SessionPool.SessionPoolOptions, "browser">) =>
  Effect.gen(function*() {
    const berlin = {
      city: { names: { en: "Berlin" } },
      country: { iso_code: "DE" },
      location: { latitude: 52.5244, longitude: 13.4105 }
    }
    const path = yield* temporaryFile(maxMindDb([["93.184.216.0/24", berlin]]))
    return yield* SessionPool.make({
      browser: {
        executablePath: executablePath ?? "",
        headless: true,
        screen: { width: 1920, height: 1080 },
        environment: Browser.environmentFrom(process.env)
      },
      ...options
    }).pipe(
      Effect.provide(Layer.mergeAll(
        Relay.layer().pipe(Layer.provide(Guard.layer({ allow: ["127.0.0.1"] }))),
        LocationDatabase.layer(path),
        Content.layer
      ))
    )
  })

/** The header with which the Relay passes `user` and the password on to the Proxy Source. */
const credentials = (user: string) => `Proxy-Authorization: Basic ${Buffer.from(`${user}:secret`).toString("base64")}`

/** The timezone and offset a Session's page shows. */
const timezoneShown = (session: SessionPool.Session, origin: string) =>
  Effect.gen(function*() {
    const page = yield* session.openPage
    yield* Page.navigate(page, `${origin}/timezone`, { maxWait })
    return /<p id="timezone">([^<]*)<\/p>/.exec(yield* Page.content(page))?.[1]
  })

layer(NodeServices.layer, { excludeTestServices: true })("SessionPool with a browser", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "prepares a Fresh Session: its Exit IP, where that is, and its timezone in every page",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        const session = yield* pool.fresh()
        const germany = countryCode("DE")
        assert.deepStrictEqual(session.exitIp, { address: "93.184.216.34", country: germany })
        assert.deepStrictEqual(session.location, { country: germany, city: "Berlin", timezone: "Europe/Berlin" })
        assert.strictEqual(yield* timezoneShown(session, origin), "Europe/Berlin -60")
        assert.isAbove(yield* session.transferred, 0)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "hands out a Session whose Exit IP cannot be learned, on the browser's own timezone",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/broken` })
        const session = yield* pool.fresh()
        assert.isUndefined(session.exitIp)
        assert.deepStrictEqual(session.location, { country: undefined, city: undefined, timezone: undefined })
        // The browser was started with this process's environment, TZ included.
        const own = `${Intl.DateTimeFormat().resolvedOptions().timeZone} ${
          new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset()
        }`
        assert.strictEqual(yield* timezoneShown(session, origin), own)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "starts a Session without what the check of its Exit IP left behind",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace-with-cookie` })
        const { browserContext, exitIp } = yield* pool.fresh()
        assert.strictEqual(exitIp?.address, "93.184.216.34")
        const { cookies } = yield* browserContext.connection.send("Storage.getCookies", {
          browserContextId: browserContext.id
        })
        assert.deepStrictEqual(cookies, [])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "discards a Session, its BrowserContext included, with its scope",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        const { browserContext } = yield* Effect.scoped(pool.fresh())
        const { browserContextIds } = yield* browserContext.connection.send("Target.getBrowserContexts")
        assert.notInclude(browserContextIds, browserContext.id)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "gives each Session its own sticky session at the Proxy Source, in the country asked for",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const proxy = yield* makeFakeProxy()
        const pool = yield* makePool({
          echoEndpoint: `${origin}/trace`,
          proxySource: {
            url: `http://user-{country}-{session}:secret@127.0.0.1:${proxy.port}`,
            defaultCountry: countryCode("US")
          }
        })
        const asked = yield* pool.fresh({ country: countryCode("DE") })
        const unasked = yield* pool.fresh()
        assert.notStrictEqual(asked.id, unasked.id)
        const sent = proxy.received.flatMap((received) => received.headers)
        assert.include(sent, credentials(`user-DE-${asked.id}`))
        assert.include(sent, credentials(`user-US-${unasked.id}`))
        // The stand-in proxy answers every request with the same text, which holds no address.
        assert.isUndefined(asked.exitIp)
      })
  )
})
