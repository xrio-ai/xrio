// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Content } from "@xrio/content"
import { CountryCode } from "@xrio/contract"
import { Browser, BrowserContext, type Connection, Page } from "@xrio/driver"
import { Effect, Layer, Path, Schema } from "effect"
import * as Guard from "../src/Guard.ts"
import * as LocationDatabase from "../src/LocationDatabase.ts"
import * as PersonaLibrary from "../src/PersonaLibrary.ts"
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

// The processors and memory a page's scripts see.
const hardwarePage = `<!DOCTYPE html><p id="hardware"></p><script>
document.getElementById("hardware").textContent = navigator.hardwareConcurrency + " " + navigator.deviceMemory
</script>`

// A local IP echo endpoint, and pages that show their timezone and hardware.
const site = makeTextSite({
  "/trace": { status: 200, body: "h=127.0.0.1\nip=93.184.216.34\nloc=de\n" },
  "/broken": { status: 500, body: "failed" },
  "/trace-with-cookie": { status: 200, body: "ip=93.184.216.34\n", headers: { "set-cookie": "seen=1; Max-Age=3600" } },
  "/timezone": { status: 200, body: timezonePage, type: "text/html" },
  "/hardware": { status: 200, body: hardwarePage, type: "text/html" }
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

/** The timezone and offset `page` shows. */
const timezoneIn = (page: Page.Page, origin: string) =>
  Effect.gen(function*() {
    yield* Page.navigate(page, `${origin}/timezone`, { maxWait })
    return /<p id="timezone">([^<]*)<\/p>/.exec(yield* Page.content(page))?.[1]
  })

/** The timezone and offset a Session's page shows. */
const timezoneShown = (session: SessionPool.Session, origin: string) =>
  Effect.flatMap(session.openPage, (page) => timezoneIn(page, origin))

/**
 * Whether the browser is Xrio Browser, asked here rather than of the Session
 * Pool: Xrio Browser refuses a Persona for another browser version, where any
 * other Chrome does not know the command.
 */
const isXrioBrowser = (connection: Connection.Connection) =>
  Effect.gen(function*() {
    const path = yield* Path.Path
    const [first] = yield* PersonaLibrary.read(path.join(import.meta.dirname, "..", "personas"))
    const persona = first === undefined
      ? undefined
      : PersonaLibrary.complete(first[1].device, "en-US", "light", { unloadBucket: 0, unloadRolloutPercent: 80 })
    if (persona === undefined) return false
    return yield* connection.send("Xrio.createSessionContext", { persona: { ...persona, browserVersion: "1.0.0.0" } })
      .pipe(
        Effect.as(true),
        Effect.catchTag("CdpProtocolError", (error) => Effect.succeed(!error.message.includes("wasn't found")))
      )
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
    "presents a Windows Persona in Xrio Browser on Linux, and the machine in any other browser",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        const session = yield* pool.fresh()
        const personas = process.platform === "linux" && (yield* isXrioBrowser(session.browserContext.connection))
        assert.strictEqual(pool.presentsPersonas, personas)
        const machine = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux"
        assert.strictEqual(session.os, personas ? "windows" : machine)
        assert.strictEqual(yield* timezoneShown(session, origin), "Europe/Berlin -60")
        if (personas) {
          // Without the Session Pool's per-page override: the browser sets it for the whole BrowserContext.
          const page = yield* Page.open(session.browserContext)
          assert.strictEqual(yield* timezoneIn(page, origin), "Europe/Berlin -60")
        }
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "presents the machine's own operating system as the machine, and refuses one it cannot present",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        const machine = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux"
        const session = yield* pool.fresh({ os: machine })
        assert.strictEqual(session.os, machine)
        // As the machine: the timezone only in the Session's own pages, not for its whole BrowserContext.
        assert.strictEqual(yield* timezoneShown(session, origin), "Europe/Berlin -60")
        const page = yield* Page.open(session.browserContext)
        const own = yield* Effect.flatMap(
          Page.open(yield* BrowserContext.make(session.browserContext.connection)),
          (p) => timezoneIn(p, origin)
        )
        assert.strictEqual(yield* timezoneIn(page, origin), own)
        // No library holds macOS devices yet, and Linux is no other machine's own.
        const unavailable = machine === "linux" ? "macos" : "linux"
        const error = yield* Effect.flip(pool.fresh({ os: unavailable }))
        assert.deepStrictEqual([error._tag, error._tag === "OsUnavailable" ? error.os : ""], [
          "OsUnavailable",
          unavailable
        ])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "sees the machine as the browser does: no more threads, and the same memory bucket",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        // The machine's own operating system draws no Persona, so this runs on a machine no device fits.
        const machine = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux"
        const { connection } = (yield* pool.fresh({ os: machine })).browserContext
        // A BrowserContext without a Persona shows the machine's own values.
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        yield* Page.navigate(page, `${origin}/hardware`, { maxWait })
        const shown = /<p id="hardware">([^<]*)<\/p>/.exec(yield* Page.content(page))?.[1]
        const [threads, memory] = (shown ?? "").split(" ").map(Number)
        assert.isAtMost(SessionPool.host.threads, threads ?? 0)
        assert.strictEqual(SessionPool.host.memory, memory)
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform !== "linux")(
    "keeps a Session's Persona when Xrio Browser refuses its timezone, on the browser's own timezone",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        const { connection } = (yield* pool.fresh()).browserContext
        if (!(yield* isXrioBrowser(connection))) return
        const path = yield* Path.Path
        const device = yield* PersonaLibrary.anyDevice(path.join(import.meta.dirname, "..", "personas"))
        const persona = PersonaLibrary.complete(device, "en-US", "light", { unloadBucket: 0, unloadRolloutPercent: 80 })
        assert.isDefined(persona)
        // The connection, recording each Session command it sends.
        const sent: Array<unknown> = []
        const recording: Connection.Connection = {
          ...connection,
          send: (method, ...args) => {
            if (method === "Xrio.createSessionContext") sent.push(args[0])
            return connection.send(method, ...args)
          }
        }
        const warnings: Array<string> = []
        const settings = { persona, timezone: "Mars/Olympus", languages: ["en-US", "en"] }
        const browserContext = yield* SessionPool.makeSessionContext(
          recording,
          undefined,
          settings,
          (message, reason) => Effect.sync(() => warnings.push(`${message}: ${reason}`))
        )
        assert.lengthOf(warnings, 1)
        assert.include(warnings[0], "timezone")
        // Retried with the same Persona and languages, without the refused timezone.
        assert.deepStrictEqual(sent, [settings, { persona, languages: ["en-US", "en"] }])
        const shown = yield* Effect.flatMap(Page.open(browserContext), (page) => timezoneIn(page, origin))
        const plain = yield* BrowserContext.make(connection)
        const own = yield* Effect.flatMap(Page.open(plain), (page) => timezoneIn(page, origin))
        assert.strictEqual(shown, own)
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
    "gives each Session its own -session- value at the proxy, in the country asked for or the proxy's own",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const proxy = yield* makeFakeProxy()
        const pool = yield* makePool({
          echoEndpoint: `${origin}/trace`,
          proxySource: { url: `http://user-country-us-session-abc123:secret@127.0.0.1:${proxy.port}` }
        })
        const asked = yield* pool.fresh({ country: countryCode("DE") })
        const unasked = yield* pool.fresh()
        assert.notStrictEqual(asked.id, unasked.id)
        const sent = proxy.received.flatMap((received) => received.headers)
        assert.include(sent, credentials(`user-country-de-session-${asked.id}`))
        assert.include(sent, credentials(`user-country-us-session-${unasked.id}`))
        // The stand-in proxy answers every request with the same text, which holds no address.
        assert.isUndefined(asked.exitIp)
      })
  )
})
