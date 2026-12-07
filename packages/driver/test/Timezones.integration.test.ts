// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Duration, Effect, Schema } from "effect"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import type { Connection } from "../src/Connection.ts"
import * as Page from "../src/Page.ts"
import * as Targets from "../src/Targets.ts"
import * as Timezones from "../src/Timezones.ts"
import { makeTestServer } from "./TestServer.ts"
import { isXrioBrowser } from "./XrioBrowser.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

const maxWait = "10 seconds"

// Xrio Browser sets a Session's timezone in each of its renderers as the
// renderer starts, where DevTools leaves gaps that the cases below show.
const xrioBrowser = await isXrioBrowser()

// A timezone no test machine is expected to be in, and its offset on 1 January.
const timezone = "Asia/Tokyo"
const shown = "Asia/Tokyo -540"

const Scopes = Schema.Struct({
  page: Schema.String,
  frame: Schema.String,
  popup: Schema.String,
  dedicatedWorker: Schema.String,
  sharedWorker: Schema.String,
  serviceWorker: Schema.String
})

const Sibling = Schema.Struct({ before: Schema.String, after: Schema.String, moved: Schema.NullOr(Schema.String) })

const launch = Browser.launch({
  executablePath: executablePath ?? "",
  headless: true,
  screen: { width: 1920, height: 1080 },
  webRtcPolicy: "default",
  environment: Browser.environmentFrom(process.env)
})

/**
 * Runs one of the `/scopes` page's readers. Only the test runs script in
 * the page; the gesture lets it open a pop-up.
 */
const read = <S extends Schema.Top>(page: Page.Page, expression: string, schema: S) =>
  Effect.gen(function*() {
    const evaluation = yield* page.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    }, { timeout: Duration.seconds(15) })
    assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
    return yield* Schema.decodeUnknownEffect(schema)(evaluation.result.value)
  })

/**
 * Makes a Session given the timezone by Xrio Browser's Session command,
 * once a BrowserContext without settings has shown that the browser's own
 * timezone is another, so that a case cannot pass on the machine's.
 */
const makeSession = (connection: Connection, origin: string) =>
  Effect.gen(function*() {
    const plain = yield* Page.open(yield* BrowserContext.make(connection))
    yield* Page.navigate(plain, `${origin}/first-script`, { until: "load", maxWait })
    assert.notStrictEqual(yield* read(plain, "firstSeen", Schema.String), shown)
    return yield* BrowserContext.make(connection, { session: { timezone } })
  })

/** The other site of `origin`, which runs in a renderer of its own. */
const otherSiteOf = (origin: string) => origin.replace("127.0.0.1", "localhost")

/** Fails unless the document `page` shows now is of `origin`'s site and at `pathname`. */
const assertAt = (page: Page.Page, origin: string, pathname: string) =>
  Effect.gen(function*() {
    const { host } = new URL(origin)
    assert.deepStrictEqual(yield* read(page, "[location.host, location.pathname]", Schema.Array(Schema.String)), [
      host,
      pathname
    ])
  })

/** The `/report` requests `received` holds, as their parameters. */
const reportsOf = (received: ReadonlyArray<string>) =>
  received
    .filter((request) => request.startsWith("/report?"))
    .map((request) => new URLSearchParams(request.slice("/report?".length)))

/** Every timezone `reports` read, each once. */
const zonesOf = (reports: ReadonlyArray<URLSearchParams>) => [...new Set(reports.map((report) => report.get("zone")))]

/** Opens the `/scopes` page in `browserContext`. */
const openScopes = (browserContext: BrowserContext.BrowserContext, origin: string) =>
  Effect.gen(function*() {
    const page = yield* Page.open(browserContext)
    yield* Page.navigate(page, `${origin}/scopes`, { maxWait })
    return page
  })

layer(NodeServices.layer, { excludeTestServices: true })("Timezones", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "gives a BrowserContext's pages and frames its timezone, and the workers in their processes, and other BrowserContexts none",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection } = yield* launch
        const targets = yield* Targets.make(connection)
        const given = yield* BrowserContext.make(connection)
        const refusals: Array<string> = []
        yield* Timezones.give(targets, given, timezone, (reason) => Effect.sync(() => refusals.push(reason)))
        const other = yield* BrowserContext.make(connection)

        const page = yield* openScopes(given, server.origin)
        const everywhere = {
          page: shown,
          frame: shown,
          popup: shown,
          dedicatedWorker: shown,
          sharedWorker: shown,
          serviceWorker: shown
        }
        assert.deepStrictEqual(yield* read(page, "readScopes()", Scopes), everywhere)
        // And once the page goes on to another site, in a renderer of its own. A
        // service worker of that site may then start in another of its processes,
        // one the first page's frame left without the timezone, which is not
        // followed: read, not checked, and logged when it differs.
        yield* Page.navigate(page, `${server.origin.replace("127.0.0.1", "localhost")}/scopes`, { maxWait })
        const { serviceWorker, ...followed } = yield* read(page, "readScopes()", Scopes)
        const { serviceWorker: _, ...expected } = everywhere
        assert.deepStrictEqual(followed, expected)
        if (serviceWorker !== shown) {
          yield* Effect.logWarning(`The service worker of the site the page went on to read ${serviceWorker}`)
        }
        assert.deepStrictEqual(refusals, [])

        // The browser's own timezone, everywhere: every target ran.
        const own = yield* read(yield* openScopes(other, server.origin), "readScopes()", Scopes)
        assert.notStrictEqual(own.page, shown)
        assert.deepStrictEqual(Object.values(own), Object.values(own).map(() => own.page))
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "keeps the timezone in a frame whose process another frame leaves",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection } = yield* launch
        const targets = yield* Targets.make(connection)
        // The first frame, removed or sent to a third site, had given the
        // process they share its timezone.
        const port = new URL(server.origin).port
        for (const change of ["remove", `http://third.localhost:${port}`]) {
          const browserContext = yield* BrowserContext.make(connection)
          yield* Timezones.give(targets, browserContext, timezone, () => Effect.void)
          const page = yield* openScopes(browserContext, server.origin)
          const sibling = yield* read(page, `readSibling(${JSON.stringify(change)})`, Sibling)
          assert.deepStrictEqual(
            sibling,
            { before: shown, after: shown, moved: change === "remove" ? null : shown },
            change
          )
        }
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "lets the browser's new pages run once its scope closes",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection } = yield* launch
        yield* Effect.scoped(Effect.gen(function*() {
          const targets = yield* Targets.make(connection)
          yield* Timezones.give(targets, yield* BrowserContext.make(connection), timezone, () => Effect.void)
        }))
        // Held until let run, it would never load.
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        const navigation = yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        assert.isTrue(navigation.loaded)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reports a name the browser does not know as ICU writes it, once, and leaves the browser's own timezone",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection } = yield* launch
        const targets = yield* Targets.make(connection)
        const browserContext = yield* BrowserContext.make(connection)
        const refusals: Array<string> = []
        yield* Timezones.give(
          targets,
          browserContext,
          "asia/tokyo",
          (reason) => Effect.sync(() => refusals.push(reason))
        )
        const scopes = yield* read(yield* openScopes(browserContext, server.origin), "readScopes()", Scopes)
        assert.lengthOf(refusals, 1)
        assert.include(refusals[0], "timezone")
        assert.notStrictEqual(scopes.page, shown)
        assert.deepStrictEqual(Object.values(scopes), Object.values(scopes).map(() => scopes.page))
      })
  )

  for (const by of ["the driver", "the page itself"] as const) {
    it.effect.skipIf(!xrioBrowser)(
      `keeps a Session's timezone in a page's document until it has unloaded, when ${by} sends the page to another site`,
      () =>
        Effect.gen(function*() {
          const server = yield* makeTestServer
          const { connection } = yield* launch
          const page = yield* Page.open(yield* makeSession(connection, server.origin))
          yield* Page.navigate(page, `${server.origin}/reporting`, { until: "load", maxWait })
          yield* Effect.sleep("300 millis")
          // To a renderer of its own: the document left reports its timezone
          // until it has unloaded, every millisecond while it changes. Through
          // DevTools, its process lost the timezone with its target first.
          const otherSite = otherSiteOf(server.origin)
          yield* by === "the driver"
            ? Page.navigate(page, `${otherSite}/reporting`, { until: "load", maxWait })
            : page.send("Runtime.evaluate", {
              expression: `location.href = ${JSON.stringify(`${otherSite}/reporting`)}`
            })
          // The document left has unloaded once its own `pagehide` reached the server.
          const left = new URL(server.origin).host
          const unloaded = () =>
            reportsOf(server.received).some((report) =>
              report.get("from") === "page" && report.get("host") === left && report.get("when") === "pagehide"
            )
          yield* Effect.sleep("50 millis").pipe(
            Effect.repeat({ until: unloaded }),
            Effect.timeout("5 seconds")
          )
          yield* assertAt(page, otherSite, "/reporting")
          yield* Effect.sleep("300 millis")
          assert.deepStrictEqual(zonesOf(reportsOf(server.received)), [shown])
        })
    )
  }

  it.effect.skipIf(!xrioBrowser)(
    "keeps a Session's timezone in a shared worker once the page that started it has gone to another site",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection } = yield* launch
        const session = yield* makeSession(connection, server.origin)
        const creator = yield* Page.open(session)
        yield* Page.navigate(creator, `${server.origin}/shared-reader-page`, { until: "load", maxWait })
        assert.strictEqual(yield* read(creator, "readShared()", Schema.String), shown)
        const holder = yield* Page.open(session)
        yield* Page.navigate(holder, `${server.origin}/shared-reader-page`, { until: "load", maxWait })
        // The worker stays in its creator's process for the holder, a page in
        // a process of its own; through DevTools, that process lost the
        // timezone with the creator.
        const otherSite = otherSiteOf(server.origin)
        yield* Page.navigate(creator, `${otherSite}/first-script`, { until: "load", maxWait })
        yield* assertAt(creator, otherSite, "/first-script")
        yield* Effect.sleep("500 millis")
        assert.strictEqual(yield* read(holder, "readShared()", Schema.String), shown)
      })
  )

  it.effect.skipIf(!xrioBrowser)(
    "gives a Session's timezone to every scope of the site a page goes on to, its service worker among them",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection } = yield* launch
        const page = yield* openScopes(yield* makeSession(connection, server.origin), server.origin)
        yield* read(page, "readScopes()", Scopes)
        // The service worker may start in a process the page's frame left;
        // through DevTools, without the timezone.
        const otherSite = otherSiteOf(server.origin)
        yield* Page.navigate(page, `${otherSite}/scopes`, { maxWait })
        yield* assertAt(page, otherSite, "/scopes")
        const scopes = yield* read(page, "readScopes()", Scopes)
        assert.deepStrictEqual([...new Set(Object.values(scopes))], [shown], JSON.stringify(scopes))
      })
  )
})
