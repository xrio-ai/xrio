// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Content } from "@xrio/content"
import { FetchRequest } from "@xrio/contract"
import { Browser } from "@xrio/driver"
import { Context, Effect, Layer, Schema, type Scope } from "effect"
import * as Fetcher from "../src/Fetcher.ts"
import * as Guard from "../src/Guard.ts"
import * as LocationDatabase from "../src/LocationDatabase.ts"
import * as Relay from "../src/Relay.ts"
import * as SessionPool from "../src/SessionPool.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { makeStalledSite, makeTextSite, unusedPort } from "./Servers.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

const page = (body: string, head = "") => `<!DOCTYPE html><html><head>${head}</head><body>${body}</body></html>`

const paragraph = "The river runs from the mountains to the sea, past farms, towns and old stone bridges. "
  .repeat(6)

const html = (status: number, body: string, headers: Readonly<Record<string, string>> = {}) => ({
  status,
  type: "text/html",
  body,
  headers
})

// The pages of a local site, and an IP echo endpoint.
const site = makeTextSite({
  "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" },
  "/article": html(
    200,
    page(
      `<article><h1>Rivers of Europe</h1><p>${paragraph}</p><p>${paragraph}</p><a href="/sources">Sources</a></article>`,
      "<title>Rivers</title><meta name=\"description\" content=\"About rivers\">"
    )
  ),
  "/refused": html(403, page("<h1>Access denied</h1>")),
  "/refused-without-body": html(403, ""),
  "/captcha": html(403, page("<div id=\"captcha-box\"></div><p>Please show that you are a person.</p>")),
  "/checking": html(429, page("<p>Checking your browser.</p>", "<meta http-equiv=\"refresh\" content=\"5\">")),
  "/checking-by-header": html(429, page("<p>Checking your browser.</p>"), { refresh: "3" }),
  "/gone": html(404, page("<h1>Not found</h1><p>This page is not here any more.</p>")),
  "/gone-without-body": html(404, ""),
  "/blank": html(200, page("")),
  "/data.csv": {
    status: 200,
    type: "text/csv",
    body: "a,b\n1,2\n",
    headers: { "content-disposition": "attachment; filename=data.csv" }
  }
})

/** The local site the tests fetch from. */
class Site extends Context.Service<Site, { readonly origin: string }>()("test/Site") {}

/**
 * A Fetcher on the browser under test, with the local site beside it. Its
 * Guard opens loopback, where the site stands in for the web, and its
 * location database places 93.184.216.0/24 in Berlin. `echo` gives the IP
 * echo endpoint.
 */
const fetcherLayer = (echo: (origin: string) => Effect.Effect<string, never, Scope.Scope>) =>
  Layer.unwrap(Effect.gen(function*() {
    const { origin } = yield* site
    const berlin = {
      city: { names: { en: "Berlin" } },
      country: { iso_code: "DE" },
      location: { latitude: 52.5244, longitude: 13.4105 }
    }
    const path = yield* temporaryFile(maxMindDb([["93.184.216.0/24", berlin]]))
    const guard = Guard.layer({ allow: ["127.0.0.1"] })
    const pool = SessionPool.layer({
      browser: {
        executablePath: executablePath ?? "",
        headless: true,
        screen: { width: 1920, height: 1080 },
        environment: Browser.environmentFrom(process.env)
      },
      echoEndpoint: yield* echo(origin)
    }).pipe(
      Layer.provide(
        Layer.mergeAll(Relay.layer().pipe(Layer.provide(guard)), LocationDatabase.layer(path), Content.layer)
      )
    )
    return Layer.mergeAll(
      Fetcher.layer.pipe(Layer.provide(Layer.mergeAll(pool, Content.layer, guard))),
      Layer.succeed(Site)(Site.of({ origin }))
    )
  })).pipe(Layer.provideMerge(NodeServices.layer))

const request = Schema.decodeUnknownEffect(FetchRequest)

/** Fetches a path of the local site. */
const fetchPath = (path: string, fields: Readonly<Record<string, unknown>> = {}) =>
  Effect.gen(function*() {
    const fetcher = yield* Fetcher.Fetcher
    const { origin } = yield* Site
    return yield* fetcher.fetch(yield* request({ url: `${origin}${path}`, ...fields }))
  })

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), { excludeTestServices: true })(
    "and a working echo endpoint",
    (it) => {
      it.effect("fetches a page's main content, and says how it was obtained", () =>
        Effect.gen(function*() {
          const { origin } = yield* Site
          const { data, meta } = yield* fetchPath("/article")
          assert.strictEqual(data.url, `${origin}/article`)
          assert.match(data.markdown ?? "", /^# Rivers of Europe/)
          assert.include(data.markdown ?? "", "old stone bridges")
          assert.deepStrictEqual(Object.keys(data).toSorted(), ["markdown", "url"])
          assert.match(meta.requestId, /^[\da-f-]{36}$/)
          assert.match(meta.session.id, /^[\da-f]{16}$/)
          assert.deepStrictEqual(
            [meta.status, meta.verdict, meta.mode, meta.cached, meta.session.exitCountry, meta.cost.llmTokens],
            [200, "ok", "headless", false, "DE", 0]
          )
          assert.isAbove(meta.cost.bytes, data.markdown?.length ?? 0)
          assert.isAbove(meta.timingsMs.total, 0)
        }))

      it.effect("takes the request id it is given", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* Site
          const { meta } = yield* fetcher.fetch(yield* request({ url: `${origin}/article` }), { requestId: "req-1" })
          assert.strictEqual(meta.requestId, "req-1")
        }))

      it.effect("returns the Formats asked for, and only those", () =>
        Effect.gen(function*() {
          const { origin } = yield* Site
          const { data } = yield* fetchPath("/article", { formats: ["links", "metadata"] })
          assert.deepStrictEqual(data.links, [`${origin}/sources`])
          assert.deepStrictEqual(data.metadata, { title: "Rivers", description: "About rivers" })
          assert.deepStrictEqual(Object.keys(data).toSorted(), ["links", "metadata", "url"])
        }))

      it.effect("turns a page the site refused into the error Blocked, of the kind it is", () =>
        Effect.gen(function*() {
          for (
            const [path, verdict] of [
              ["/refused", "blocked"],
              ["/refused-without-body", "blocked"],
              ["/captcha", "captcha"],
              ["/checking", "challenge"],
              ["/checking-by-header", "challenge"]
            ] as const
          ) {
            const error = yield* Effect.flip(fetchPath(path))
            assert.deepStrictEqual(
              [error._tag, error._tag === "Blocked" ? [error.verdict, error.attempts] : error.message],
              ["Blocked", [verdict, 1]],
              path
            )
          }
        }))

      it.effect("returns a site's own error page and an empty page as results, with their status and Verdict", () =>
        Effect.gen(function*() {
          const gone = yield* fetchPath("/gone")
          assert.deepStrictEqual([gone.meta.status, gone.meta.verdict], [404, "ok"])
          assert.include(gone.data.markdown ?? "", "not here any more")
          const blank = yield* fetchPath("/blank")
          assert.deepStrictEqual([blank.meta.status, blank.meta.verdict], [200, "empty"])
          // Without a body, Chrome shows a page of its own, which is not the site's content.
          const bodiless = yield* fetchPath("/gone-without-body", { formats: ["markdown", "rawHtml"] })
          assert.deepStrictEqual(
            [bodiless.meta.status, bodiless.meta.verdict, bodiless.data.markdown, bodiless.data.rawHtml],
            [404, "empty", "", ""]
          )
        }))

      it.effect("fails with Timeout when the site does not answer in time", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          // Chrome shows nothing of a plain-text answer this short that never ends.
          const stalled = yield* makeStalledSite("x")
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: stalled.origin, timeoutMs: 3_000 })))
          assert.deepStrictEqual([error._tag, error._tag === "Timeout" ? error.timeoutMs : 0], ["Timeout", 3_000])
        }))

      it.effect("fails with NavigationFailed when the page cannot be loaded, with the browser's reason", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const url = `http://127.0.0.1:${yield* unusedPort}/`
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url })))
          // The Relay closes a plain-HTTP request it cannot forward without an answer.
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : ""],
            ["NavigationFailed", "ERR_EMPTY_RESPONSE"]
          )
        }))

      it.effect(
        "refuses a private address, a file to download, a Mode not available yet, and a country the route cannot choose",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin } = yield* Site
            const cases = [
              [{ url: "http://10.0.0.1/" }, "ForbiddenTarget"],
              [{ url: `${origin}/data.csv` }, "InvalidRequest"],
              [{ url: `${origin}/article`, mode: "http" }, "InvalidRequest"],
              [{ url: `${origin}/article`, country: "FR" }, "InvalidRequest"]
            ] as const
            for (const [input, tag] of cases) {
              const error = yield* Effect.flip(fetcher.fetch(yield* request(input)))
              assert.strictEqual(error._tag, tag, JSON.stringify(input))
            }
          })
      )
    }
  )

  layer(
    fetcherLayer(() => Effect.map(makeStalledSite("x"), (stalled) => stalled.origin)),
    { excludeTestServices: true }
  )("and an echo endpoint that never answers", (it) => {
    it.effect("fetches the page in the time asked for, without the Exit IP", () =>
      Effect.gen(function*() {
        const { meta } = yield* fetchPath("/article", { timeoutMs: 5_000 })
        assert.deepStrictEqual([meta.status, meta.session.exitCountry], [200, undefined])
        assert.isBelow(meta.timingsMs.total, 5_000)
      }))
  })
})
