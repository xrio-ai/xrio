// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Duration, Effect, Fiber, Stream } from "effect"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Page from "../src/Page.ts"
import { makeTestServer, unusedPort } from "./TestServer.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

/** Launches a browser and opens a page in a new BrowserContext. */
const openPage = (options: BrowserContext.BrowserContextOptions = {}) =>
  Effect.gen(function*() {
    const { connection } = yield* Browser.launch({
      executablePath: executablePath ?? "",
      headless: true,
      screen: { width: 1920, height: 1080 },
      webRtcPolicy: "default",
      environment: Browser.environmentFrom(process.env)
    })
    return yield* Page.open(yield* BrowserContext.make(connection, options))
  })

const maxWait = "10 seconds"

layer(NodeServices.layer, { excludeTestServices: true })("Page", (it) => {
  it.effect.skipIf(executablePath === undefined)("loads a page and reads its HTML", () =>
    Effect.gen(function*() {
      const server = yield* makeTestServer
      const page = yield* openPage()
      const navigation = yield* Page.navigate(page, `${server.origin}/`, { maxWait })
      assert.deepStrictEqual(
        [navigation.url, navigation.response?.status, navigation.loaded, navigation.networkQuiet],
        [`${server.origin}/`, 200, true, true]
      )
      const html = yield* Page.content(page)
      assert.match(html, /^<!DOCTYPE html><html>/)
      assert.include(html, "<p id=\"marker\">Home</p>")
    }))

  it.effect.skipIf(executablePath === undefined)(
    "returns an HTTP error as a navigation with its status",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const navigation = yield* Page.navigate(yield* openPage(), `${server.origin}/missing`, { maxWait })
        assert.strictEqual(navigation.response?.status, 404)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "returns an HTTP error without a body with its status, the site's URL, and Chrome's page marked",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const url = `${server.origin}/empty-403`
        const page = yield* openPage()
        const navigation = yield* Page.navigate(page, url, { maxWait })
        assert.deepStrictEqual([navigation.response?.status, navigation.url, navigation.errorPage], [403, url, true])
        // The document is Chrome's own, not anything the site sent.
        assert.include(yield* Page.content(page), "HTTP ERROR 403")
        const home = yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        assert.isFalse(home.errorPage)
      })
  )

  it.effect.skipIf(executablePath === undefined)("tells a download from a page", () =>
    Effect.gen(function*() {
      const server = yield* makeTestServer
      const error = yield* Effect.flip(Page.navigate(yield* openPage(), `${server.origin}/download`, { maxWait }))
      assert.isTrue(error._tag === "NavigationError" && error.download, String(error))
    }))

  it.effect.skipIf(executablePath === undefined)(
    "fails at once when the page crashes while loading",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        const url = `${server.origin}/never-loads`
        const navigated = yield* page.listen("Page.frameNavigated")
        const navigating = yield* Effect.forkChild(Effect.flip(Page.navigate(page, url, { maxWait })))
        // The browser refuses to crash a page while a navigation is pending,
        // so the crash waits for the document to commit, however long a
        // browser just launched takes to start the request. The page then
        // goes on loading, since its image never arrives. A navigation that
        // ends without committing fails the case at once with its result.
        const committed = navigated.pipe(Stream.filter(({ frame }) => frame.url === url), Stream.runHead)
        yield* Effect.raceFirst(committed, Effect.flatMap(Fiber.join(navigating), (ended) => Effect.fail(ended)))
        // The browser answers only to refuse: the renderer dies before it can
        // answer, and the browser answers for it only once the page is alive
        // again. A refusal fails the case at once.
        const crash = Effect.andThen(page.send("Page.crash"), Effect.never)
        const [elapsed, error] = yield* Effect.timed(Effect.raceFirst(Fiber.join(navigating), crash))
        assert.strictEqual(error._tag, "PageCrashed")
        assert.isBelow(Duration.toMillis(elapsed), 5_000)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads the content of shadow roots, open and closed, but never the browser's own",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        yield* Page.navigate(page, `${server.origin}/shadow`, { maxWait })
        const html = yield* Page.content(page)
        assert.include(html, "<template shadowrootmode=\"open\"><h2><slot name=\"title\"></slot></h2>")
        assert.include(html, "<template shadowrootmode=\"closed\"><p>Closed text</p></template>")
        // The video's controls and the input's editor are user-agent shadow
        // roots, which would add the browser's internals to every page.
        assert.notInclude(html, "<template shadowrootmode=\"user-agent\"")
        assert.match(html, /<video controls=""><\/video><input value="typed">/)
      })
  )

  it.effect.skipIf(executablePath === undefined)("follows HTTP and scripted redirects", () =>
    Effect.gen(function*() {
      const server = yield* makeTestServer
      const page = yield* openPage()
      const redirected = yield* Page.navigate(page, `${server.origin}/redirect`, { maxWait })
      assert.deepStrictEqual([redirected.url, redirected.response?.status], [`${server.origin}/`, 200])
      const scripted = yield* Page.navigate(page, `${server.origin}/script-redirect`, { maxWait })
      assert.deepStrictEqual([scripted.url, scripted.response?.status], [`${server.origin}/final`, 200])
      assert.include(yield* Page.content(page), "Final")
    }))

  it.effect.skipIf(executablePath === undefined)("fails when nothing answers", () =>
    Effect.gen(function*() {
      const url = `http://127.0.0.1:${yield* unusedPort}/`
      const error = yield* Effect.flip(Page.navigate(yield* openPage(), url, { maxWait }))
      assert.deepStrictEqual([error._tag, error._tag === "NavigationError" ? error.reason : ""], [
        "NavigationError",
        "net::ERR_CONNECTION_REFUSED"
      ])
    }))

  it.effect.skipIf(executablePath === undefined)(
    "says whether a failed navigation's request was sent or redirected",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const nowhere = `http://127.0.0.1:${yield* unusedPort}/`
        const page = yield* openPage()
        const failures = [
          yield* Effect.flip(Page.navigate(page, nowhere, { maxWait })),
          yield* Effect.flip(
            Page.navigate(page, `${server.origin}/redirect-to/${encodeURIComponent(nowhere)}`, { maxWait })
          )
        ]
        assert.deepStrictEqual(
          failures.map((error) => error._tag === "NavigationError" ? [error.reason, error.requestSent] : error._tag),
          [["net::ERR_CONNECTION_REFUSED", false], ["net::ERR_CONNECTION_REFUSED", true]]
        )
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "says a failed navigation's request was sent when a busy browser reports it after the failure",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        // Commands that keep the browser's main thread busy, as a loaded machine
        // does, so that the failure, which comes at a higher priority, goes
        // before the report of the request the site read.
        for (let busy = 0; busy < 4; busy++) {
          yield* Effect.forkChild(Effect.forever(page.send("Browser.getHistograms")))
        }
        const failures = yield* Effect.forEach(
          [1, 2, 3],
          () => Effect.flip(Page.navigate(page, `${server.origin}/reset`, { maxWait }))
        )
        assert.deepStrictEqual(
          failures.map((error) => error._tag === "NavigationError" ? [error.reason, error.requestSent] : error._tag),
          [1, 2, 3].map(() => ["net::ERR_CONNECTION_RESET", true])
        )
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "sends every request of a proxied BrowserContext through the proxy",
    () =>
      Effect.gen(function*() {
        const proxy = yield* makeTestServer
        const page = yield* openPage({ proxyServer: proxy.origin })
        yield* Page.navigate(page, "http://xrio.test/", { maxWait })
        assert.include(yield* Page.content(page), "Via the proxy: http://xrio.test/")
        // Loopback too, which Chrome would otherwise reach directly.
        const loopback = `http://127.0.0.1:${yield* unusedPort}/`
        yield* Page.navigate(page, loopback, { maxWait })
        assert.include(proxy.proxied, loopback)
      })
  )
})
