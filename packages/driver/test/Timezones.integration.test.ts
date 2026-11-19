// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Duration, Effect, Schema } from "effect"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Page from "../src/Page.ts"
import * as Targets from "../src/Targets.ts"
import * as Timezones from "../src/Timezones.ts"
import { makeTestServer } from "./TestServer.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

const maxWait = "10 seconds"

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
})
