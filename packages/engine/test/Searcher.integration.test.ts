// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { CountryCode, FetchRequest, HttpUrl, SearchRequest } from "@xrio/contract"
import { Cause, Context, Effect, Exit, Layer, Logger, References, Schema, Tracer } from "effect"
import { Fetcher } from "../src/Fetcher.ts"
import { bing } from "../src/search/Bing.ts"
import * as Searcher from "../src/Searcher.ts"
import * as Telemetry from "../src/Telemetry.ts"
import { withoutUrlSecrets } from "../src/TelemetryExport.ts"
import { bingPage, type ShownResult } from "./BingPages.ts"
import { page } from "./BlockSite.ts"
import { browserWith } from "./Browsers.ts"
import { exportedAt, isolated, makeCollector } from "./Collector.ts"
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

/** The path and query of the backend's results page `index`, from 0, for `searched`. */
const pathOf = (index: number, searched = query) => {
  const url = bing.pageUrl({ query: searched, page: index })
  return url.pathname + url.search
}

/** A query whose results page the site redirects onto a path that holds it, which the site then refuses. */
const pathRedirected = "overnight carriages southward"

/** A query whose results page the site redirects onto a host that holds it, which the Guard refuses. */
const hostRedirected = "midnight ferries westward"

/** A query whose one results page a Search reads after another Search has had the browser retired. */
const relaunched = "slow boats along the coast"

/** Text a site writes into a download's path and its media type, which a Fetch is sent on to. */
const downloadText = "wagon lits eastward"

/** `text`'s words, joined by hyphens, as a path or a host name can hold them. */
const hyphenated = (text: string) => text.split(" ").join("-")

/** The local site, standing in for the search engine, and the Engine beside it. */
class SearchSite extends Context.Service<SearchSite, { readonly origin: string }>()("test/SearchSite") {}

/** A page of HTML the local site answers with. */
const html = (body: string) => ({ status: 200, type: "text/html; charset=utf-8", body })

/** A page the site refuses, as a search engine refuses a client it does not trust. */
const refusal = {
  status: 403,
  type: "text/html; charset=utf-8",
  body: page("<h1>Access denied</h1><p>You do not have permission to view this page.</p>")
}

/** `cause` as `Cause.pretty` renders it, and as its JSON. */
const renderings = (cause: Cause.Cause<unknown>) => [Cause.pretty(cause), JSON.stringify(cause)]

/**
 * A logger and a tracer for an effect run under `recorded`, and every value
 * they were given, as `written` gives them: each log line's message, each of
 * its annotations and its cause, and each span's name, each of its
 * attributes and, for one that ended with an error, its cause. A cause is
 * given twice: as `Cause.pretty` renders it, with each error's message and
 * stack, and as its JSON, with each error's fields, which a tracer receives
 * whatever an exporter writes of them.
 */
const recorder = () => {
  const lines: Array<ReadonlyArray<string>> = []
  const logger = Logger.make((options) => {
    const annotations = Object.values(options.fiber.getRef(References.CurrentLogAnnotations))
    lines.push([
      String(options.message),
      ...annotations.map((value) => JSON.stringify(value)),
      ...(options.cause.reasons.length === 0 ? [] : renderings(options.cause))
    ])
  })
  const spans: Array<Tracer.Span> = []
  const tracer = Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options)
      spans.push(span)
      return span
    }
  })
  const recorded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(Logger.layer([logger])),
      Effect.provideService(References.MinimumLogLevel, "Debug"),
      Effect.provideService(Tracer.Tracer, tracer)
    )
  /**
   * Each value, with the Engine's cut of URL secrets, which its log output
   * and its exported spans apply, applied to it apart from the others, so
   * that the cut of one hides nothing another holds.
   */
  const written = () => {
    const texts = lines.flat()
    for (const span of spans) {
      texts.push(span.name)
      for (const value of span.attributes.values()) {
        texts.push(typeof value === "string" ? value : JSON.stringify(value))
      }
      if (span.status._tag === "Ended" && Exit.isFailure(span.status.exit)) {
        texts.push(...renderings(span.status.exit.cause))
      }
    }
    return texts.map(withoutUrlSecrets)
  }
  return { lines, spans, recorded, written }
}

/**
 * The names of `spans` that are not the Searcher's own: a Fetch's, or one of
 * what a Fetch opens, its Session and its Session's connections, or any other.
 * The Searcher's own are its spans and the time limit it holds each page's
 * Fetch to, `TimeLimit.until`, which ends with the error it gives, its URL removed.
 */
const notTheSearchers = (spans: ReadonlyArray<Tracer.Span>) =>
  spans.map((span) => span.name).filter((name) => !name.startsWith("Searcher.") && name !== "TimeLimit.until")

/** The words of `text` that are long enough to tell it by, each of which `texts` must not hold. */
const assertHoldsNoWordOf = (texts: ReadonlyArray<string>, text: string) => {
  for (const word of text.split(" ").filter((part) => part.length > 3)) {
    for (const written of texts) assert.notInclude(written, word)
  }
}

const searchLayer = Layer.unwrap(Effect.gen(function*() {
  const { origin } = yield* makeTextSite({
    "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" },
    [pathOf(0)]: html(bingPage({ results: results(10), next: true, relatedSearches: ["night ferries"] })),
    [pathOf(1)]: html(bingPage({ results: results(10, 11) })),
    [pathOf(0, relaunched)]: html(bingPage({ results: results(10) })),
    // A page the site refuses, as a search engine refuses a client it does not trust.
    "/search?q=refused": refusal,
    // A results page that sends the browser on to a path holding its query, which the site refuses.
    [pathOf(0, pathRedirected)]: { status: 302, body: "", headers: { location: `/${hyphenated(pathRedirected)}` } },
    [`/${hyphenated(pathRedirected)}`]: refusal,
    // A results page that sends the browser on to a host holding its query, under `localhost`, which the Guard
    // refuses by its name, without looking it up.
    [pathOf(0, hostRedirected)]: {
      status: 302,
      body: "",
      headers: { location: `http://${hyphenated(hostRedirected)}.localhost/` }
    },
    // A page that sends the browser on to a download whose media type holds what the site was given.
    "/to-a-download": { status: 302, body: "", headers: { location: `/${hyphenated(downloadText)}` } },
    [`/${hyphenated(downloadText)}`]: {
      status: 200,
      type: `application/${hyphenated(downloadText)}`,
      body: "a file",
      headers: { "content-disposition": "attachment" }
    },
    // A page that sends the browser on to a response a browser shows in a viewer, not as a page, of a media type
    // that holds what the site was given, kept as it was sent.
    "/to-a-video": { status: 302, body: "", headers: { location: `/video-${hyphenated(downloadText)}` } },
    [`/video-${hyphenated(downloadText)}`]: {
      status: 200,
      type: `video/${hyphenated(downloadText)}`,
      body: "a video",
      headers: { "x-content-type-options": "nosniff" }
    }
  })
  return Layer.mergeAll(
    engineLayer({ echoEndpoint: `${origin}/trace` }),
    Layer.succeed(SearchSite)(SearchSite.of({ origin }))
  )
})).pipe(Layer.provideMerge(NodeServices.layer))

/**
 * A Searcher on `fetcher` whose results pages come from the site at
 * `origin`: each page's URL has its origin replaced by the site's.
 */
const searcherOn = (fetcher: Fetcher["Service"], origin: string) =>
  Searcher.make((request, options) => {
    const url = new URL(request.url)
    const local = Schema.decodeSync(HttpUrl)(`${origin}${url.pathname}${url.search}`)
    const fields = Schema.encodeSync(FetchRequest)(request)
    return fetcher.fetch(Schema.decodeSync(FetchRequest)({ ...fields, url: local }), options)
  })

/** A Searcher on the Engine's Fetcher whose results pages come from the local site (`searcherOn`). */
const localSearcher = Effect.gen(function*() {
  return yield* searcherOn(yield* Fetcher, (yield* SearchSite).origin)
})

/** What a collector is sent of traces, as far as these tests read it: each span's trace and name. */
const ExportedTraces = Schema.Struct({
  resourceSpans: Schema.Array(Schema.Struct({
    scopeSpans: Schema.Array(Schema.Struct({
      spans: Schema.Array(Schema.Struct({ traceId: Schema.String, name: Schema.String }))
    }))
  }))
})

/** Every span exported in `received`. */
const exportedSpans = (received: ReadonlyArray<{ readonly path: string; readonly body: string }>) =>
  received.filter((sent) => sent.path === "/v1/traces").flatMap((sent) =>
    Schema.decodeUnknownSync(ExportedTraces)(JSON.parse(sent.body)).resourceSpans.flatMap((resource) =>
      resource.scopeSpans.flatMap((scope) => scope.spans)
    )
  )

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
          const { lines, recorded, spans, written } = recorder()
          yield* recorded(searcher.search(new SearchRequest({ query, limit: 15, backend: "bing" })))
          assert.isAbove(lines.length, 2)
          assert.isAbove(spans.length, 3)
          assertHoldsNoWordOf(written(), query)
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "exports to a collector no span of a Search's page Fetches, each page's span standing for it, and a Fetch's own",
      () =>
        Effect.gen(function*() {
          const searcher = yield* localSearcher
          const fetcher = yield* Fetcher
          const { origin } = yield* SearchSite
          const collector = yield* makeCollector()
          yield* Effect.gen(function*() {
            yield* searcher.search(new SearchRequest({ query, limit: 15, backend: "bing" }))
            // A Fetch not told that its URL is the caller's text.
            yield* fetcher.fetch(new FetchRequest({ url: Schema.decodeSync(HttpUrl)(`${origin}${pathOf(0)}`) }))
          }).pipe(
            Effect.scoped,
            Effect.provide(
              Telemetry.layer({ collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint) })
            )
          )
          const traces = exportedAt(collector.received, "/v1/traces")
          const named = (name: string) => traces.split(`"name":"${name}"`).length - 1
          // The Search read two pages: two spans of the Searcher's, each with how its page ended, and no Fetch's.
          assert.strictEqual(named("Searcher.fetchPage"), 2)
          assert.strictEqual(traces.split(`"key":"search.page.ended","value":{"stringValue":"ok"}`).length - 1, 2)
          assert.strictEqual(named("Fetcher.fetch"), 1)
        }).pipe(isolated),
      { timeout: 120_000 }
    )

    it.effect(
      "exports no span of a browser's targets, and every browser's launch, whichever Fetch's Session asked for it",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* SearchSite
          const collector = yield* makeCollector()
          yield* Effect.gen(function*() {
            // An Engine of its own, so that the collector is there before its Session Pool starts its first
            // browser. Each browser takes two Sessions; the next Session then launches another.
            const engine = yield* Layer.build(
              engineLayer({ echoEndpoint: `${origin}/trace`, browserLimits: { sessionsPerBrowser: 2 } })
            )
            const fetcher = Context.get(engine, Fetcher)
            const searcher = yield* searcherOn(fetcher, origin)
            // Two pages, each a Session on the browser the pool started, which is then retired.
            yield* searcher.search(new SearchRequest({ query, limit: 15, backend: "bing" }))
            // A told Fetch's Session launches the next browser, and a Fetch that is not told takes its other Session.
            yield* searcher.search(new SearchRequest({ query: relaunched, backend: "bing" }))
            yield* fetcher.fetch(new FetchRequest({ url: Schema.decodeSync(HttpUrl)(`${origin}${pathOf(1)}`) }))
          }).pipe(
            Effect.scoped,
            Effect.provide(
              Telemetry.layer({ collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint) })
            )
          )
          const spans = exportedSpans(collector.received)
          const named = (name: string) => spans.filter((span) => span.name === name)
          const [fetched] = named("Fetcher.fetch")
          assert.strictEqual(named("Fetcher.fetch").length, 1)
          const inFetch = (name: string) => named(name).filter((span) => span.traceId === fetched?.traceId)
          // No span of the browsers' targets but those the untold Fetch made from its own fiber, as it followed its
          // Session's targets: none of the event fiber's, which the told Fetches' pages had on the browser the pool
          // started traced.
          assert.deepStrictEqual(
            spans.filter((span) => span.name.startsWith("Targets.") && span.traceId !== fetched?.traceId),
            []
          )
          // Both launches are the pool's, the one a told Fetch's Session asked for among them.
          assert.strictEqual(named("SessionPool.startBrowser").length, 2)
          // The Fetch that is not told, on the browser a told Fetch's Session launched, keeps its own spans: its
          // page's, and the commands it sent, in its trace.
          assert.strictEqual(inFetch("Session.openPage").length, 1)
          assert.isNotEmpty(inFetch("Connection.send"))
        }).pipe(isolated),
      { timeout: 120_000 }
    )

    it.effect(
      "puts the query on no log line, span or error when its results page redirects onto a path holding it",
      () =>
        Effect.gen(function*() {
          const searcher = yield* localSearcher
          const { recorded, spans, written } = recorder()
          const error = yield* recorded(
            searcher.search(new SearchRequest({ query: pathRedirected, backend: "bing" }))
          ).pipe(Effect.flip)
          assert.strictEqual(error._tag, "Blocked")
          assertHoldsNoWordOf([...written(), error.message], pathRedirected)
          // Each page's Fetch, told that its URL is the caller's text, is not traced; the Searcher's spans are.
          assert.deepStrictEqual(notTheSearchers(spans), [])
          assert.isNotEmpty(spans)
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "puts the query on no log line, span or error when its results page redirects onto a host holding it",
      () =>
        Effect.gen(function*() {
          const searcher = yield* localSearcher
          const { recorded, spans, written } = recorder()
          const error = yield* recorded(
            searcher.search(new SearchRequest({ query: hostRedirected, backend: "bing" }))
          ).pipe(Effect.flip)
          assert.strictEqual(error._tag, "NavigationFailed")
          assertHoldsNoWordOf([...written(), error.message], hostRedirected)
          // Neither the page's Fetch nor its Session's connections, which the Guard refused, are traced.
          assert.deepStrictEqual(notTheSearchers(spans), [])
          assert.isNotEmpty(spans)
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "names no media type a site sent, in a Fetch told that its URL is the caller's text",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher
          const { origin } = yield* SearchSite
          const { recorded, spans, written } = recorder()
          const error = yield* recorded(
            fetcher.fetch(
              new FetchRequest({ url: Schema.decodeSync(HttpUrl)(`${origin}/to-a-download`), mode: "http" }),
              { urlHoldsCallerText: true }
            )
          ).pipe(Effect.flip)
          assert.strictEqual(error.message, `${origin} is a file to download; Xrio fetches pages`)
          assertHoldsNoWordOf([...written(), error.message], downloadText)
          // Not traced, so that no failing span holds an error whose fields name the download.
          assert.isEmpty(spans)
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "names no media type a site sent of a response that is no page, in a Fetch told that its URL is the caller's text",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher
          const { origin } = yield* SearchSite
          const { recorded, spans, written } = recorder()
          const error = yield* recorded(
            fetcher.fetch(
              new FetchRequest({ url: Schema.decodeSync(HttpUrl)(`${origin}/to-a-video`), mode: "http" }),
              { urlHoldsCallerText: true }
            )
          ).pipe(Effect.flip)
          assert.strictEqual(error.message, `${origin} is of another type, not a page; Xrio fetches pages`)
          assertHoldsNoWordOf([...written(), error.message], downloadText)
          // Not traced: the Fetcher's own error on its way, `NotAPage`, holds the page's URL and media type.
          assert.isEmpty(spans)
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "names the media type of a response that is no page for a Fetch not told that its URL is the caller's text",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher
          const { origin } = yield* SearchSite
          const error = yield* fetcher.fetch(
            new FetchRequest({ url: Schema.decodeSync(HttpUrl)(`${origin}/to-a-video`), mode: "http" })
          ).pipe(Effect.flip)
          assert.include(error.message, `is video/${hyphenated(downloadText)}, not a page;`)
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "names a download's media type for a Fetch not told that its URL is the caller's text",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher
          const { origin } = yield* SearchSite
          const error = yield* fetcher.fetch(
            new FetchRequest({ url: Schema.decodeSync(HttpUrl)(`${origin}/to-a-download`), mode: "http" })
          ).pipe(Effect.flip)
          assert.include(error.message, `is a file to download, application/${hyphenated(downloadText)};`)
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "keeps the host a connection was refused for in a Fetch's lines when the Fetch was not told its URL is the caller's text",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher
          const { origin } = yield* SearchSite
          const { lines, recorded } = recorder()
          const error = yield* recorded(
            fetcher.fetch(
              new FetchRequest({
                url: Schema.decodeSync(HttpUrl)(`${origin}${pathOf(0, hostRedirected)}`),
                mode: "headless",
                maxAgeMs: 0
              })
            )
          ).pipe(Effect.flip)
          assert.strictEqual(error._tag, "NavigationFailed")
          // The Relay's line about the connection the Guard refused names its host, which tells a user which failed.
          const host = JSON.stringify(`${hyphenated(hostRedirected)}.localhost`)
          assert.isTrue(lines.some((line) => line.includes(host)))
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
