// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { CountryCode, FetchRequest, HttpUrl, SearchRequest } from "@xrio/contract"
import { Context, Effect, Layer, Logger, References, Schema, Tracer } from "effect"
import { Fetcher } from "../src/Fetcher.ts"
import { bing } from "../src/search/Bing.ts"
import * as Searcher from "../src/Searcher.ts"
import { withoutUrlSecrets } from "../src/TelemetryExport.ts"
import { bingPage, type ShownResult } from "./BingPages.ts"
import { page } from "./BlockSite.ts"
import { browserWith } from "./Browsers.ts"
import { engineLayer, executablePath } from "./Fetchers.ts"
import { makeFakeProxy, makeTextSite, makeTlsTextSite } from "./Servers.ts"

// A Search through the Engine's own Fetcher, in a browser, of results pages
// a local site serves in the markup of the Bing backend's engine: the path
// from a results page's URL, through a Fetch with its Retry Rules and its
// Verdict, to the HTML the browser built, read into results.

const query = "sleeper trains of the north"

/** `count` results, numbered from `from`, on a domain reserved for examples. */
const results = (count: number, from = 1): Array<ShownResult> =>
  Array.from({ length: count }, (_, index) => ({
    title: `Result ${from + index}`,
    url: `https://example.com/${from + index}`,
    siteName: "Example",
    snippet: `About ${from + index}.`
  }))

/** The path and query of the backend's results page `index`, from 0, for `query`. */
const pathOf = (index: number) => {
  const url = bing.pageUrl({ query, page: index })
  return url.pathname + url.search
}

/** The local site, standing in for the search engine, and the Engine beside it. */
class SearchSite extends Context.Service<SearchSite, { readonly origin: string }>()("test/SearchSite") {}

/** A page of HTML the local site answers with. */
const html = (body: string) => ({ status: 200, type: "text/html; charset=utf-8", body })

const searchLayer = Layer.unwrap(Effect.gen(function*() {
  const { origin } = yield* makeTextSite({
    "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" },
    [pathOf(0)]: html(bingPage({ results: results(10), next: true, relatedSearches: ["night ferries"] })),
    [pathOf(1)]: html(bingPage({ results: results(10, 11) })),
    // A page the site refuses, as a search engine refuses a client it does not trust.
    "/search?q=refused": {
      status: 403,
      type: "text/html; charset=utf-8",
      body: page("<h1>Access denied</h1><p>You do not have permission to view this page.</p>")
    }
  })
  return Layer.mergeAll(
    engineLayer({ echoEndpoint: `${origin}/trace` }),
    Layer.succeed(SearchSite)(SearchSite.of({ origin }))
  )
})).pipe(Layer.provideMerge(NodeServices.layer))

/**
 * A Searcher on the Engine's Fetcher whose results pages come from the
 * local site: each page's URL has its origin replaced by the site's.
 */
const localSearcher = Effect.gen(function*() {
  const fetcher = yield* Fetcher
  const { origin } = yield* SearchSite
  return yield* Searcher.make((request, options) => {
    const url = new URL(request.url)
    const local = Schema.decodeSync(HttpUrl)(`${origin}${url.pathname}${url.search}`)
    const fields = Schema.encodeSync(FetchRequest)(request)
    return fetcher.fetch(Schema.decodeSync(FetchRequest)({ ...fields, url: local }), options)
  })
})

describe.skipIf(executablePath === undefined)("Searcher with a browser", () => {
  layer(searchLayer, { excludeTestServices: true })((it) => {
    it.effect(
      "reads the results pages a browser built through the Fetcher into results, page after page",
      () =>
        Effect.gen(function*() {
          const searcher = yield* localSearcher
          const { data, meta } = yield* searcher.search(new SearchRequest({ query, limit: 15, backend: "bing" }))
          assert.deepStrictEqual(
            data.results.map((result) => result.position),
            Array.from({ length: 15 }, (_, i) => i + 1)
          )
          assert.deepStrictEqual(data.results[14], {
            position: 15,
            url: Schema.decodeSync(HttpUrl)("https://example.com/15"),
            title: "Result 15",
            siteName: "Example",
            snippet: "About 15."
          })
          assert.deepStrictEqual(data.relatedSearches, ["night ferries"])
          assert.deepStrictEqual(meta.pages.map((read) => [read.status, read.verdict, read.mode]), [
            [200, "ok", "headless"],
            [200, "ok", "headless"]
          ])
          assert.isAbove(meta.cost.bytes, 0)
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "ends with Blocked when the site refuses the results page, after the Retry Rules' attempts",
      () =>
        Effect.gen(function*() {
          const searcher = yield* localSearcher
          const error = yield* searcher.search(new SearchRequest({ query: "refused", backend: "bing" })).pipe(
            Effect.flip
          )
          assert.strictEqual(error._tag, "Blocked")
          if (error._tag === "Blocked") assert.isAbove(error.attempts, 1)
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "puts the query on no log line or span of the Search's, its Fetches' included, as they are written out",
      () =>
        Effect.gen(function*() {
          const searcher = yield* localSearcher
          // Each log line's message and each of its annotations, apart.
          const lines: Array<ReadonlyArray<string>> = []
          const logger = Logger.make((options) => {
            const annotations = Object.values(options.fiber.getRef(References.CurrentLogAnnotations))
            lines.push([String(options.message), ...annotations.map((value) => JSON.stringify(value))])
          })
          const spans: Array<Tracer.Span> = []
          const tracer = Tracer.make({
            span(options) {
              const span = Tracer.nativeTracer.span(options)
              spans.push(span)
              return span
            }
          })
          yield* searcher.search(new SearchRequest({ query, limit: 15, backend: "bing" })).pipe(
            Effect.provide(Logger.layer([logger])),
            Effect.provideService(References.MinimumLogLevel, "Debug"),
            Effect.provideService(Tracer.Tracer, tracer)
          )
          assert.isAbove(lines.length, 2)
          assert.isAbove(spans.length, 3)
          // What leaves the Engine, its log output and its exported spans, has
          // each URL's query cut, each text cut apart from the others, so that
          // the cut of one hides nothing another holds.
          const texts = lines.flat()
          for (const span of spans) {
            texts.push(span.name)
            for (const value of span.attributes.values()) {
              texts.push(typeof value === "string" ? value : JSON.stringify(value))
            }
          }
          const written = texts.map(withoutUrlSecrets)
          for (const word of query.split(" ").filter((part) => part.length > 3)) {
            for (const text of written) assert.notInclude(text, word)
          }
        }),
      { timeout: 120_000 }
    )
  })

  layer(NodeServices.layer, { excludeTestServices: true })("and a Proxy Source", (it) => {
    it.effect.skipIf(process.platform === "win32")(
      "searches from an exit in another country, as a Fetch does, when the Proxy Source has none in the one asked for",
      () =>
        Effect.gen(function*() {
          const germany = Schema.decodeSync(CountryCode)("DE")
          const asked = bing.pageUrl({ query, page: 0, country: germany })
          // Every exit's IP echo answers from the United States.
          const echo = yield* makeTlsTextSite({ "/trace": { status: 200, body: "ip=8.8.8.8\nloc=US\n" } })
          const engineSite = yield* makeTlsTextSite({
            [asked.pathname + asked.search]: html(bingPage({ results: results(10) }))
          })
          const proxy = yield* makeFakeProxy({
            tunnels: {
              [`127.0.0.1:${echo.port}`]: echo.port,
              [`127.0.0.1:${engineSite.port}`]: engineSite.port
            }
          })
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(executablePath ?? "", [
              `--ignore-certificate-errors-spki-list=${echo.pin},${engineSite.pin}`
            ]),
            echoEndpoint: `${echo.origin}/trace`,
            proxySource: { url: `http://user-country-de-session-abc123:secret@127.0.0.1:${proxy.port}` }
          }))
          const fetcher = Context.get(engine, Fetcher)
          const fetched: Array<FetchRequest> = []
          const searcher = yield* Searcher.make((request, options) => {
            fetched.push(request)
            const url = new URL(request.url)
            const local = Schema.decodeSync(HttpUrl)(`${engineSite.origin}${url.pathname}${url.search}`)
            const fields = Schema.encodeSync(FetchRequest)(request)
            return fetcher.fetch(Schema.decodeSync(FetchRequest)({ ...fields, url: local }), options)
          })
          const warnings: Array<string> = []
          const logger = Logger.make((options) => {
            if (options.logLevel === "Warn") warnings.push(String(options.message))
          })
          const { data, meta } = yield* searcher.search(new SearchRequest({ query, country: germany, backend: "bing" }))
            .pipe(Effect.provide(Logger.layer([logger])))
          assert.strictEqual(data.results.length, 10)
          // The Fetch asked for the country, and so did the results page's own parameter.
          assert.strictEqual(fetched[0]?.country, germany)
          assert.strictEqual(new URL(fetched[0]?.url ?? "").searchParams.get("cc"), "DE")
          // The page came from the exit the Session Pool went on with, which meta names, with the Fetch's warning.
          assert.strictEqual(meta.pages[0].session.exitCountry, "US")
          assert.include(warnings, "The Session's Exit IP is in another country than asked for")
        }),
      { timeout: 120_000 }
    )
  })
})
