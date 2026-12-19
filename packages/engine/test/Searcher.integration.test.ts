// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { CdpConnectionClosed } from "@xrio-ai/driver"
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Logger,
  References,
  Schema,
  Scope,
  Tracer
} from "effect"
import { gzipSync } from "node:zlib"
import { CountryCode, FetchRequest, HttpUrl, maxPageDepth, type SearchBackendName, SearchRequest } from "xrio-contract"
import { Fetcher } from "../src/Fetcher.ts"
import * as Guard from "../src/Guard.ts"
import * as PageClient from "../src/PageClient.ts"
import * as Politeness from "../src/Politeness.ts"
import * as Relay from "../src/Relay.ts"
import { backends, backendsByDefault } from "../src/search/Backends.ts"
import { bing } from "../src/search/Bing.ts"
import { duckDuckGo } from "../src/search/DuckDuckGo.ts"
import * as Searcher from "../src/Searcher.ts"
import { exitLanguages } from "../src/SessionLanguages.ts"
import { SessionPool } from "../src/SessionPool.ts"
import * as Stopwatch from "../src/Stopwatch.ts"
import * as Telemetry from "../src/Telemetry.ts"
import { withoutUrlSecrets } from "../src/TelemetryExport.ts"
import * as UrlNaming from "../src/UrlNaming.ts"
import { bingPage, type ShownResult } from "./BingPages.ts"
import { failedPage, page } from "./BlockSite.ts"
import { browsersToCompare, browserWith } from "./Browsers.ts"
import { folderForWrapper } from "./BuildFolder.ts"
import { exportedAt, isolated, makeCollector } from "./Collector.ts"
import { duckDuckGoPage, resultHtml } from "./DuckDuckGoPages.ts"
import { engineLayer, executablePath, retryMessage } from "./Fetchers.ts"
import { closestOf } from "./PolitenessStarts.ts"
import { headerOf } from "./RequestIdentity.ts"
import { makeFakeProxy, makeHttp2Site, makeStalledSite, makeTextSite, makeTlsTextSite } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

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

/**
 * `count` results about `searched`, as their snippets say, so that a page of
 * them read as the server sent it is read at once.
 */
const resultsAbout = (searched: string, count: number, from = 1): Array<ShownResult> =>
  results(count, from).map((result) => ({ ...result, snippet: `About ${searched}, ${result.title}.` }))

/**
 * A query whose results page shows results about something else as the server sends it, and, once a browser has run
 * its script, results titled for the query.
 */
const servedOffTopic = "lanterns along the canal"

/** The path and query of the backend's results page `index`, from 0, for `searched`. */
const pathOf = (index: number, searched = query) => {
  const url = bing.pageUrl({ query: searched, page: index })
  return url.pathname + url.search
}

/** A query whose results page the site redirects onto a path that holds it, which the site then refuses. */
const pathRedirected = "overnight carriages southward"

/** A query whose results page the site redirects onto a host that holds it, which the Guard refuses. */
const hostRedirected = "midnight ferries westward"

/**
 * How soon a Search whose results page the site refuses, or redirects onto a
 * path it then refuses, ends: a page as sent and a page a browser builds,
 * each one attempt, with no Retry Rule's wait between them, well inside the
 * Search's 60 seconds, where the waits took it to about 54 seconds: the
 * page's own deadline, which keeps a tenth of the Search's time back.
 */
const refusedWithinMs = 10_000 * timeScale

/** A query whose one results page a Search reads after another Search has had the browser retired. */
const relaunched = "slow boats along the coast"

/** Text a site writes into a download's path and its media type, which a Fetch is sent on to. */
const downloadText = "wagon lits eastward"

/** `text`'s words, joined by hyphens, as a path or a host name can hold them. */
const hyphenated = (text: string) => text.split(" ").join("-")

/** A query whose results page shows 70 results, 15 more each time its button is pressed. */
const manyResults = "night buses across the plains"

/** A query whose results page shows 25 results, its button gone once it has shown them. */
const fewResults = "funiculars of the old towns"

/** A query whose results page shows 25 results, its first 10 holding 8 a Search can give. */
const repeatedResults = "ferries that call twice"

/** A query whose results page on the first backend is blank, as sent and as a browser builds it. */
const blankFirst = "lighthouses along a quiet shore"

/** A query whose results page shows 25 results, its later ones 11 seconds after its button is pressed. */
const slowResults = "tramways through the hills"

/** A query whose results page shows 25 results, its first 10 holding 9, one through the engine's redirect link. */
const wrappedResults = "ferries that call by another name"

/** `url` in the engine's redirect link, as its pages without scripts write a result's link. */
const throughEngine = (url: string) => `//duckduckgo.com/l/?uddg=${encodeURIComponent(url)}&rut=2f40`

/** A query whose results page shows 25 results, its first 10 holding 9 and a block whose title shows nothing. */
const untitledResults = "ferries without a name"

/** A query whose results page shows 25 results, its first 10 holding 9 and a block whose link is empty. */
const unlinkedResults = "ferries that lead nowhere"

/**
 * A query whose results page shows 25 results, its first 10 holding 9 and a
 * block whose title link has no `href`; since those 10 also show their titles
 * alone, with no link to search the site, it shows 9 links before any press,
 * fewer than the Verdict reads a page as leading somewhere by.
 */
const hreflessResults = "ferries without a harbor"

/** A query whose results page draws a CAPTCHA over itself when its button is pressed. */
const challengedResults = "canals behind the locks"

/** A query whose results page puts a check with a CAPTCHA in a form in place of its results when its button is pressed. */
const replacedResults = "canals behind the gates"

/** A query whose results page takes its results away when its button is pressed, and shows no refusal. */
const clearedResults = "canals that run dry"

/** A query whose results page hides a related search's link for a moment as it loads more results. */
const flickeringResults = "trams that blink between stops"

/** A query whose results page a script nests deeper than Xrio parses. */
const nestedResults = "ferries inside ferries"

/** A query whose results page makes more elements than Xrio parses, from what its `<noscript>` holds. */
const reopenedResults = "ferries that open again"

/** A query whose results page a script makes longer than the HTML Xrio parses. */
const builtResults = "ferries built too long"

/** A query whose results page is longer, written as JSON, than one result holds. */
const escapedResults = "ferries with long timetables"

/** A query whose results page, sent with no media type, is longer than the Engine reads of one response. */
const heavyResults = "ferries too heavy to carry"

/** A query whose results page is a file to download. */
const handedResults = "ferries handed over as a file"

/** A query whose results page is a PDF too damaged to read. */
const damagedResults = "ferries in a damaged ledger"

/** A query whose results page keeps its results when its button is pressed, but takes every link off them. */
const unlinkedAfterPress = "trams that lead nowhere"

/** The path and query of the DuckDuckGo backend's results page for `searched`. */
const duckDuckGoPathOf = (searched: string) => {
  const url = duckDuckGo.pageUrl({ query: searched, page: 0 })
  return url.pathname + url.search
}

/**
 * A results page in the DuckDuckGo backend's markup that shows `count`
 * results, 10 at first and 15 more each time its button is pressed, `laterMs`
 * later, as the engine's scripts load them; the button goes once all show.
 * With `repeated`, the first 10 show two results twice, as two blocks that
 * lead to one destination, so that they hold 8 results a Search can give;
 * with `wrapped`, they show the first result again, through the engine's
 * redirect link, in the tenth block, so that they hold 9; with `dropped`,
 * their tenth block's title shows nothing, its link's `href` is empty, or its
 * link has no `href`, which the reader drops, so that they hold 9; with
 * `dropped: "href"`, the first 10 show only their titles, and with no site
 * name no link to search the site, so that the page shows 9 links in all.
 * With `captcha`, a press draws a CAPTCHA over the page and shows no more
 * results; with `replaced`, a press puts a check in place of the results, in
 * the same document: a heading that names it and a CAPTCHA in a form, which
 * the Verdict reads by the page's words and the element named for it, not by
 * where it is drawn; with `cleared`, a press takes the results away and puts
 * a line of text in their place, which is no refusal; with `unlinked`, a
 * press keeps the results and takes every link off them. With `flicker`, the
 * page lists related searches, and a press hides the first one's link from
 * 100 ms to 500 ms after it, as a page that draws a part again while it loads
 * more.
 */
const pressedForMore = (
  count: number,
  options: {
    readonly laterMs?: number
    readonly repeated?: boolean
    readonly wrapped?: boolean
    readonly dropped?: "title" | "link" | "href"
    readonly captcha?: boolean
    readonly replaced?: boolean
    readonly cleared?: boolean
    readonly unlinked?: boolean
    readonly flicker?: boolean
  } = {}
) => {
  const later = Array.from(
    { length: Math.ceil((count - 10) / 15) },
    (_, batch) =>
      results(Math.min(15, count - 10 - batch * 15), 11 + batch * 15).map((result) => resultHtml(result)).join("")
  )
  const script = "<script>const batches = " + JSON.stringify(later).replaceAll("<", "\\u003c") + ";"
    + "const button = document.getElementById('more-results');"
    + "button.addEventListener('click', () => setTimeout(() => {"
    + (options.captcha === true
      ? "const layer = document.createElement('div'); layer.style.cssText = 'position: fixed; inset: 0';"
        + "layer.innerHTML = '<div id=\"captcha-box\" style=\"width: 320px; height: 160px\"></div>';"
        + "document.body.append(layer)"
      : options.replaced === true
      ? "document.querySelector('section[data-testid=mainline] ol').innerHTML = '<li><h2>Human verification</h2>"
        + "<form><div class=\"captcha-box\" style=\"width: 320px; height: 160px\"></div>"
        + "<button type=\"submit\">Verify</button></form></li>'; button.remove()"
      : options.cleared === true
      ? "document.querySelector('section[data-testid=mainline] ol').innerHTML = "
        + "'<li><p>The results of this search are no longer shown here, as the page was asked.</p></li>'"
      : options.unlinked === true
      ? "document.querySelectorAll('section[data-testid=mainline] a').forEach((link) => link.removeAttribute('href'))"
      : "document.querySelector('section[data-testid=mainline] ol').insertAdjacentHTML('beforeend', batches.shift());"
        + "if (batches.length === 0) button.remove()")
    + ` }, ${options.laterMs ?? 200}));`
    + (options.flicker === true
      ? "button.addEventListener('click', () => setTimeout(() => {"
        + "const link = document.querySelector('li[data-layout=related_searches] a'); link.style.display = 'none';"
        + "setTimeout(() => { link.style.display = '' }, 400) }, 100));"
      : "")
    + "</script>"
  const first = options.repeated === true
    ? [...results(8), ...results(2)]
    : options.wrapped === true
    ? [...results(9), ...results(1).map((result) => ({ ...result, url: throughEngine(result.url) }))]
    : options.dropped === "title"
    ? [...results(9), ...results(1, 10).map((result) => ({ ...result, title: " " }))]
    : options.dropped === "link"
    ? [...results(9), ...results(1, 10).map((result) => ({ ...result, url: "" }))]
    : options.dropped === "href"
    ? [...results(9), ...results(1, 10).map((result) => ({ ...result, url: "" }))].map(({ title, url }) => ({
      title,
      url
    }))
    : results(10)
  const shown = duckDuckGoPage({
    results: first,
    more: true,
    ...(options.flicker === true ? { relatedSearches: ["trams at night"] } : {})
  })
  return (options.dropped === "href" ? shown.replace("<a href=\"\" ", "<a ") : shown)
    .replace("</body>", `${script}</body>`)
}

/** The local site, standing in for the search engine, and the Engine beside it. */
class SearchSite extends Context.Service<SearchSite, { readonly origin: string }>()("test/SearchSite") {}

/** A page of HTML the local site answers with. */
const html = (body: string) => ({ status: 200, type: "text/html; charset=utf-8", body })

/** A results page of 10 results about `searched`, as the server sends it. */
const pageAbout = (searched: string) => html(bingPage({ results: resultsAbout(searched, 10) }))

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
  spans.map((span) => span.name).filter((name) =>
    !name.startsWith("Searcher.") && !name.startsWith("SearchSessions.") && name !== "TimeLimit.until"
  )

/** Each span's attributes, as text, so that a test can hold them to the words of a query. */
const attributesOf = (spans: ReadonlyArray<Tracer.Span>) =>
  spans.map((span) => JSON.stringify(Object.fromEntries(span.attributes)))

/** The words of `text` that are long enough to tell it by, each of which `texts` must not hold. */
const assertHoldsNoWordOf = (texts: ReadonlyArray<string>, text: string) => {
  for (const word of text.split(" ").filter((part) => part.length > 3)) {
    for (const written of texts) assert.notInclude(written, word)
  }
}

/** A query whose results page on the Engine's first backend fails, then asks for a CAPTCHA. */
const refusedFirst = "coastal railways at dawn"

/** The path and query of `backend`'s first results page for `searched`. */
const backendPathOf = (backend: SearchBackendName, searched: string) => {
  const url = backends[backend].pageUrl({ query: searched, page: 0 })
  return url.pathname + url.search
}

/** A results page of `count` results in each backend's markup, as the local site serves it. */
const pageOn: { readonly [Name in SearchBackendName]: (count: number) => string } = {
  bing: (count) => bingPage({ results: results(count) }),
  duckduckgo: (count) => pressedForMore(count)
}

/** A refusal that asks for a CAPTCHA, as a search engine shows one to a client it does not trust. */
const captchaRefusal = {
  status: 403,
  type: "text/html; charset=utf-8",
  body: page("<div id=\"captcha-box\"></div><p>Please show that you are a person.</p>")
}

const searchLayer = Layer.unwrap(Effect.gen(function*() {
  const { origin } = yield* makeTextSite({
    "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" },
    [pathOf(0)]: html(bingPage({ results: resultsAbout(query, 10), next: true, relatedSearches: ["night ferries"] })),
    [pathOf(1)]: html(bingPage({ results: resultsAbout(query, 10, 11) })),
    [pathOf(0, relaunched)]: html(bingPage({ results: resultsAbout(relaunched, 10) })),
    // Its results are about something else as the server sends them; a browser runs its script, which titles them
    // with the query.
    [pathOf(0, servedOffTopic)]: html(
      bingPage({ results: results(10) }).replace(
        "</body>",
        `<script>for (const title of document.querySelectorAll("#b_results > li.b_algo h2 a")) `
          + `title.textContent = "${servedOffTopic}, " + title.textContent</script></body>`
      )
    ),
    [duckDuckGoPathOf(manyResults)]: html(pressedForMore(70)),
    [pathOf(0, blankFirst)]: html("<!DOCTYPE html><html><head></head><body></body></html>"),
    [duckDuckGoPathOf(blankFirst)]: html(pressedForMore(25)),
    [duckDuckGoPathOf(fewResults)]: html(pressedForMore(25)),
    [duckDuckGoPathOf(repeatedResults)]: html(pressedForMore(25, { repeated: true })),
    [duckDuckGoPathOf(wrappedResults)]: html(pressedForMore(25, { wrapped: true })),
    [duckDuckGoPathOf(untitledResults)]: html(pressedForMore(25, { dropped: "title" })),
    [duckDuckGoPathOf(unlinkedResults)]: html(pressedForMore(25, { dropped: "link" })),
    [duckDuckGoPathOf(hreflessResults)]: html(pressedForMore(25, { dropped: "href" })),
    [duckDuckGoPathOf(slowResults)]: html(pressedForMore(25, { laterMs: 11_000 })),
    [duckDuckGoPathOf(challengedResults)]: html(pressedForMore(25, { captcha: true })),
    [duckDuckGoPathOf(replacedResults)]: html(pressedForMore(25, { replaced: true })),
    [duckDuckGoPathOf(clearedResults)]: html(pressedForMore(25, { cleared: true })),
    [duckDuckGoPathOf(flickeringResults)]: html(pressedForMore(25, { flicker: true, laterMs: 400 })),
    [duckDuckGoPathOf(unlinkedAfterPress)]: html(pressedForMore(25, { unlinked: true })),
    // A script nests one element more than Xrio parses, as only a script can: the browser's own parser places
    // elements past 512 levels beside their parent. In an element not shown, so that the browser lays none of
    // them out, which that deep would end its renderer.
    [pathOf(0, nestedResults)]: html(
      bingPage({ results: results(10) }).replace(
        "</body>",
        `<div id=nest hidden></div><script>let at = nest; for (let n = 0; n <= ${maxPageDepth}; n++) {`
          + " const div = document.createElement(\"div\"); at.append(div); at = div }</script></body>"
      )
    ),
    // A `<noscript>`, which a browser running scripts keeps as text and Xrio parses as elements, leaving 38 `<b>`s
    // open, which each of the 200 paragraphs after them opens again.
    [pathOf(0, reopenedResults)]: html(
      bingPage({ results: results(10) }).replace(
        "</body>",
        `<noscript><p>${Array.from({ length: 38 }, (_, n) => `<b class=${n}>`).join("")}</p>${
          "<p>x".repeat(200)
        }</noscript></body>`
      )
    ),
    // A script writes 34 Mi characters into an element not shown, past the HTML Xrio parses once the browser
    // writes the page out.
    [pathOf(0, builtResults)]: html(
      bingPage({ results: results(10) }).replace(
        "</body>",
        `<p id=built hidden></p><script>built.textContent = '\\u4e2d'.repeat(${34 * 1024 * 1024})</script></body>`
      )
    ),
    // 17 Mi backslashes in a comment, which Xrio parses, and each of which JSON writes as two, past the
    // 33,554,432 characters one result holds.
    [pathOf(0, escapedResults)]: html(
      bingPage({ results: results(10) }).replace("</body>", `<!--${"\\".repeat(17 * 1024 * 1024)}--></body>`)
    ),
    // With no media type, a browser Mode reads the body itself, and holds it to the Engine's 1 MiB here.
    [pathOf(0, heavyResults)]: {
      status: 200,
      type: null,
      body: bingPage({ results: results(10) }).replace("</body>", `<!--${"x".repeat(1536 * 1024)}--></body>`)
    },
    [pathOf(0, handedResults)]: {
      status: 200,
      type: "application/zip",
      body: "a file",
      headers: { "content-disposition": "attachment" }
    },
    [pathOf(0, damagedResults)]: { status: 200, type: "application/pdf", body: "%PDF-1.7\nnot a PDF at all\n" },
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
    // Bodies of at most 1 MiB, far past every results page but the one served to be heavier.
    engineLayer({ echoEndpoint: `${origin}/trace`, maxBodyMiB: 1 }),
    Layer.succeed(SearchSite)(SearchSite.of({ origin }))
  )
})).pipe(Layer.provideMerge(NodeServices.layer))

/**
 * A Searcher on `fetcher` whose results pages come from the site at
 * `origin`: each page's URL has its origin replaced by the site's. With
 * `takeSession`, it takes each page as sent's Session with it.
 */
const searcherOn = (fetcher: Fetcher["Service"], origin: string, sessions?: Searcher.PageSessions) =>
  Searcher.make(
    (request, options) => {
      const url = new URL(request.url)
      const local = Schema.decodeSync(HttpUrl)(`${origin}${url.pathname}${url.search}`)
      const fields = Schema.encodeSync(FetchRequest)(request)
      return fetcher.fetch(Schema.decodeSync(FetchRequest)({ ...fields, url: local }), options)
    },
    {},
    undefined,
    sessions
  )

/** The Sessions open in the Session Pool once `settled` holds of them, waited for up to 10 seconds, as closes end. */
const openWhen = (settled: (open: number) => boolean) =>
  Effect.gen(function*() {
    for (let waited = 0; waited < 200; waited++) {
      const open = yield* Telemetry.sessionsOpen
      if (settled(open)) return open
      yield* Effect.sleep("50 millis")
    }
    return yield* Telemetry.sessionsOpen
  })

/**
 * A Searcher on the Engine's Fetcher whose results pages come from the local
 * site (`searcherOn`), and the Sessions it lent its pages as sent, none.
 */
const localSearcher = Effect.gen(function*() {
  return { searcher: yield* searcherOn(yield* Fetcher, (yield* SearchSite).origin), lent: () => 0 }
})

/**
 * The same, taking each page as sent's Session from its backend's, kept
 * across Searches, as the Engine's does, and the Sessions it lent its pages
 * as sent that their Fetches readied.
 */
const localKeepingSearcher = Effect.gen(function*() {
  // Limits of their own, which hold no Site, as the Fetcher's hold none of the local site's here.
  const sessions = yield* Searcher.poolSessions(yield* SessionPool, yield* Politeness.make({}))
  const taken: Array<Searcher.PageSession> = []
  const counting: Searcher.PageSessions | undefined = sessions === undefined ? undefined : {
    ...sessions,
    take: (backend, country) =>
      Effect.tap(sessions.take(backend, country), (session) =>
        Effect.sync(() => {
          if (session !== undefined) taken.push(session)
        }))
  }
  return {
    searcher: yield* searcherOn(yield* Fetcher, (yield* SearchSite).origin, counting),
    lent: () => taken.filter((session) => session.readied() !== undefined).length
  }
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

/**
 * A Search of `timeoutMs` that ends in failure, on a browser that launches once, each launch waiting
 * `startTimeout` for the browser to answer: its error, the backend of each results page it asked for, how long
 * it took, and the browser's wrapper, which a launch's error names.
 */
const searchLaunchingOnce = Effect.fn("test.searchLaunchingOnce")(
  function*(timeoutMs: number, startTimeout: Duration.Duration) {
    const fileSystem = yield* FileSystem.FileSystem
    const [firstBackend, nextBackend] = backendsByDefault
    // A browser that launches once: its wrapper replaces itself, as it starts the browser, with one that
    // starts nothing and never ends, until the Engine stops it. With one Session per browser, the page as
    // sent has the first browser, and every later Session waits for a launch that never ends: this machine's
    // state, which the next backend's Session would meet too.
    const wrapper = `${yield* folderForWrapper(executablePath ?? "")}/browser`
    yield* fileSystem.writeFileString(
      wrapper,
      [
        "#!/bin/sh",
        `printf '#!/bin/sh\\nexec sleep 600\\n' > "$0.next" && chmod 755 "$0.next" && mv "$0.next" "$0"`,
        `exec '${(executablePath ?? "").replaceAll("'", "'\\''")}' "$@"`
      ].join("\n") + "\n"
    )
    yield* fileSystem.chmod(wrapper, 0o755)
    // The first backend's page as sent is no results page, so that it is asked for again as a browser builds
    // it; the next backend's site, reached as localhost, a Site of its own, would show results.
    const site = yield* makeTextSite({
      "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" },
      [backendPathOf(firstBackend, query)]: html("<html><body><p>Something else</p></body></html>"),
      [backendPathOf(nextBackend, query)]: html(pageOn[nextBackend](25))
    })
    const engine = yield* Layer.build(engineLayer({
      browser: wrapper,
      echoEndpoint: `${site.origin}/trace`,
      browserLimits: { sessionsPerBrowser: 1 },
      startTimeout
    }))
    const fetcher = Context.get(engine, Fetcher)
    const firstHost = backends[firstBackend].pageUrl({ query, page: 0 }).host
    const origins = { first: site.origin, next: site.origin.replace("127.0.0.1", "localhost") }
    // The backend of each results page the Search asked for.
    const asked: Array<SearchBackendName> = []
    const searcher = yield* Searcher.make((request, options) => {
      const url = new URL(request.url)
      const backend = url.host === firstHost ? firstBackend : nextBackend
      asked.push(backend)
      const fields = Schema.encodeSync(FetchRequest)(request)
      return fetcher.fetch(
        Schema.decodeSync(FetchRequest)({
          ...fields,
          url: `${backend === firstBackend ? origins.first : origins.next}${url.pathname}${url.search}`
        }),
        options
      )
    })
    const started = yield* Clock.currentTimeMillis
    const error = yield* Effect.flip(searcher.search(new SearchRequest({ query, timeoutMs })))
    return { error, asked, tookMs: (yield* Clock.currentTimeMillis) - started, wrapper }
  }
)

describe.skipIf(executablePath === undefined)("Searcher with a browser", () => {
  layer(searchLayer, { excludeTestServices: true })((it) => {
    it.effect(
      "reads the first results page as the server sent it for a Search it can fill, and every page as a browser built it for one that wants more, into results",
      () =>
        Effect.gen(function*() {
          const { searcher } = yield* localSearcher
          const filled = yield* searcher.search(new SearchRequest({ query, limit: 10, backend: "bing" }))
          assert.deepStrictEqual(
            filled.data.results.map((result) => result.position),
            Array.from({ length: 10 }, (_, i) => i + 1)
          )
          assert.deepStrictEqual(filled.meta.pages.map((read) => [read.status, read.verdict, read.mode]), [
            [200, "ok", "http"]
          ])
          // A Search that wants more results than the first page as the server sends it holds reads every page as a
          // browser built it, the first among them.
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
            snippet: `About ${query}, Result 15.`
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
      "reads the results page a browser built when the page as the server sent it was about something else",
      () =>
        Effect.gen(function*() {
          const { searcher } = yield* localSearcher
          // The Mode of each attempt the Fetcher began, from its own line for it.
          const modes: Array<unknown> = []
          const logger = Logger.make((options) => {
            if (String(options.message) === "The request's attempt began") {
              modes.push(options.fiber.getRef(References.CurrentLogAnnotations).mode)
            }
          })
          const { data, meta } = yield* searcher.search(new SearchRequest({ query: servedOffTopic, backend: "bing" }))
            .pipe(Effect.provide(Logger.layer([logger])))
          assert.deepStrictEqual(modes, ["http", "headless"])
          // The results are the browser's, titled by the script it ran, and its page is the one read.
          assert.deepStrictEqual(
            data.results.map((result) => result.title),
            results(10).map((result) => `${servedOffTopic}, ${result.title}`)
          )
          assert.deepStrictEqual(meta.pages.map((read) => [read.status, read.verdict, read.mode]), [
            [200, "ok", "headless"]
          ])
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "shows more results on a page that shows them as its button is pressed, as many as the Search wants",
      () =>
        Effect.gen(function*() {
          const { searcher } = yield* localSearcher
          const many = yield* searcher.search(
            new SearchRequest({ query: manyResults, limit: 30, backend: "duckduckgo" })
          )
          assert.deepStrictEqual(
            many.data.results.map((result) => result.url),
            results(30).map((result) => Schema.decodeSync(HttpUrl)(result.url))
          )
          assert.strictEqual(many.meta.pages.length, 1)
          // A page whose results end before the Search's limit gives what it has, its button gone.
          const few = yield* searcher.search(new SearchRequest({ query: fewResults, limit: 50, backend: "duckduckgo" }))
          assert.strictEqual(few.data.results.length, 25)
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "shows more results until the page holds as many as the Search can give, counting each destination once",
      () =>
        Effect.gen(function*() {
          const { searcher } = yield* localSearcher
          const { data } = yield* searcher.search(
            new SearchRequest({ query: repeatedResults, limit: 10, backend: "duckduckgo" })
          )
          // The first 10 blocks hold 8 destinations, so the button is pressed, and results 11 and 12 follow them.
          assert.deepStrictEqual(
            data.results.map((result) => result.url),
            [...results(8), ...results(2, 11)].map((result) => Schema.decodeSync(HttpUrl)(result.url))
          )
          // A Search that gives no limit takes the first blocks as they load, pressing nothing: their 8 destinations.
          const first = yield* searcher.search(new SearchRequest({ query: repeatedResults, backend: "duckduckgo" }))
          assert.deepStrictEqual(
            first.data.results.map((result) => result.url),
            results(8).map((result) => Schema.decodeSync(HttpUrl)(result.url))
          )
          // A destination shown again through the engine's redirect link counts once too: 9, and result 11.
          const wrapped = yield* searcher.search(
            new SearchRequest({ query: wrappedResults, limit: 10, backend: "duckduckgo" })
          )
          assert.deepStrictEqual(
            wrapped.data.results.map((result) => result.url),
            [...results(9), ...results(1, 11)].map((result) => Schema.decodeSync(HttpUrl)(result.url))
          )
          // A block the reader drops, its title showing nothing or its link empty, is not counted either: 9, and 11.
          // A page that shows 9 links before the press, its tenth title link without `href`, has lost none, and is
          // waited on.
          for (const dropped of [untitledResults, unlinkedResults, hreflessResults]) {
            const kept = yield* searcher.search(new SearchRequest({ query: dropped, limit: 10, backend: "duckduckgo" }))
            assert.deepStrictEqual(
              kept.data.results.map((result) => result.url),
              [...results(9), ...results(1, 11)].map((result) => Schema.decodeSync(HttpUrl)(result.url)),
              dropped
            )
          }
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "goes on to the next backend in a short Search's time when the first backend's results page is blank",
      () =>
        Effect.gen(function*() {
          const { searcher } = yield* localSearcher
          // A blank results page is escalated from the page as sent and taken no further, so that the next
          // backend's page, which a browser builds, has the rest of the Search's 5 seconds.
          const { data, meta } = yield* searcher.search(new SearchRequest({ query: blankFirst, timeoutMs: 5_000 }))
          assert.strictEqual(meta.backend, "duckduckgo")
          assert.isAbove(data.results.length, 0)
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "ends with the CAPTCHA's Verdict when the page draws one after its button is pressed",
      () =>
        Effect.gen(function*() {
          const { searcher } = yield* localSearcher
          const error = yield* searcher.search(
            new SearchRequest({ query: challengedResults, limit: 20, backend: "duckduckgo" })
          ).pipe(Effect.flip)
          assert.strictEqual(error._tag, "Blocked")
          if (error._tag === "Blocked") assert.strictEqual(error.verdict, "captcha")
          // In a Search shorter than the page is given to show more results, which stops waiting once it is drawn.
          const shorter = yield* searcher.search(
            new SearchRequest({ query: challengedResults, limit: 20, backend: "duckduckgo", timeoutMs: 10_000 })
          ).pipe(Effect.flip)
          assert.strictEqual(shorter._tag, "Blocked")
          if (shorter._tag === "Blocked") assert.strictEqual(shorter.verdict, "captcha")
          // And when the page puts a check in a form in place of its results, which shows fewer blocks and links.
          const replaced = yield* searcher.search(
            new SearchRequest({ query: replacedResults, limit: 20, backend: "duckduckgo", timeoutMs: 10_000 })
          ).pipe(Effect.flip)
          assert.strictEqual(replaced._tag, "Blocked")
          if (replaced._tag === "Blocked") assert.strictEqual(replaced.verdict, "captcha")
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "ends with UnreadableResultsPage, never with fewer results, when the page takes its results away as its button is pressed",
      () =>
        Effect.gen(function*() {
          const { searcher } = yield* localSearcher
          const error = yield* searcher.search(
            new SearchRequest({ query: clearedResults, limit: 20, backend: "duckduckgo", timeoutMs: 10_000 })
          ).pipe(Effect.flip)
          assert.strictEqual(error._tag, "UnreadableResultsPage")
          assert.include(error.message, "it showed fewer results after its button was pressed")
          // And when it keeps its results but takes every link off them, so that it leads nowhere.
          const nowhere = yield* searcher.search(
            new SearchRequest({ query: unlinkedAfterPress, limit: 20, backend: "duckduckgo", timeoutMs: 10_000 })
          ).pipe(Effect.flip)
          assert.strictEqual(nowhere._tag, "UnreadableResultsPage")
          assert.include(nowhere.message, "it showed fewer links, and fewer than 10, after its button was pressed")
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "waits on a page that hides a link of its own for a moment as it shows more results",
      () =>
        Effect.gen(function*() {
          const { searcher } = yield* localSearcher
          const { data } = yield* searcher.search(
            new SearchRequest({ query: flickeringResults, limit: 20, backend: "duckduckgo" })
          )
          assert.deepStrictEqual(
            data.results.map((result) => result.url),
            results(20).map((result) => Schema.decodeSync(HttpUrl)(result.url))
          )
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "waits for results the page shows slowly after its button is pressed, within the Search's time",
      () =>
        Effect.gen(function*() {
          const { searcher } = yield* localSearcher
          const { data } = yield* searcher.search(
            new SearchRequest({ query: slowResults, limit: 20, backend: "duckduckgo", timeoutMs: 60_000 })
          )
          assert.strictEqual(data.results.length, 20)
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "ends with Blocked soon when the site refuses the results page as sent and as a browser builds it",
      () =>
        Effect.gen(function*() {
          const { searcher } = yield* localSearcher
          const took = yield* Stopwatch.start
          const error = yield* searcher.search(new SearchRequest({ query: "refused", backend: "bing" })).pipe(
            Effect.flip
          )
          // One attempt for each page, with no Retry Rule's wait between, well inside the Search's 60 seconds.
          assert.isBelow(yield* took, refusedWithinMs)
          assert.deepInclude(error, { _tag: "Blocked", attempts: 2 })
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "ends with UnreadableResultsPage, not InvalidRequest, on a results page the Fetch was served and refuses to read",
      () =>
        Effect.gen(function*() {
          const { searcher } = yield* localSearcher
          const { origin } = yield* SearchSite
          const refusals = [
            [nestedResults, "it holds more than 4,096 elements open inside one another, more than Xrio parses"],
            [
              reopenedResults,
              /^it makes more than [\d,]+ elements from its [\d,]+ characters, one for each two characters and 6, more than Xrio parses$/u
            ],
            [builtResults, "its HTML, as the browser built it, is longer than Xrio parses (33,554,432 characters)"],
            [escapedResults, "its HTML is longer than one result holds (33,554,432 characters of JSON)"],
            [heavyResults, "it sent a body larger than 1 MiB, the most the Engine reads of one response"],
            [handedResults, "it is a file to download"],
            [damagedResults, "it is a PDF too damaged to read"]
          ] as const
          // Every page searched before any is judged, so that a failure names each that ends otherwise.
          const ended: Array<ReadonlyArray<unknown>> = []
          for (const [searched, refusedFor] of refusals) {
            const error = yield* searcher.search(
              new SearchRequest({ query: searched, backend: "bing", timeoutMs: 120_000 })
            ).pipe(Effect.flip)
            ended.push([
              searched,
              error._tag,
              ...(error._tag === "UnreadableResultsPage" ? [error.backend, error.page, error.meta?.attempts] : []),
              typeof refusedFor === "string"
                ? error.message === `The results page could not be read: ${refusedFor}`
                : refusedFor.test(error.message.replace("The results page could not be read: ", "")),
              // Neither the page's origin nor what its query is.
              error.message.includes(origin) || error.message.includes("ferries")
            ])
          }
          assert.deepStrictEqual(
            ended,
            refusals.map(([searched]) => [searched, "UnreadableResultsPage", "bing", 0, 1, true, false])
          )
        }),
      { timeout: 600_000 }
    )

    it.effect(
      "puts the query on no log line or span of the Search's, its Fetches' included, as they are written out",
      () =>
        Effect.gen(function*() {
          const { searcher } = yield* localSearcher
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
          const { searcher } = yield* localSearcher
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

    for (const [sessions, made] of [["Fresh", localSearcher], ["kept", localKeepingSearcher]] as const) {
      it.effect(
        `puts the query on no log line, span or error when its results page redirects onto a path holding it, in ${sessions} Sessions`,
        () =>
          Effect.gen(function*() {
            const { searcher, lent } = yield* made
            const { recorded, spans, written } = recorder()
            const took = yield* Stopwatch.start
            const error = yield* recorded(
              searcher.search(new SearchRequest({ query: pathRedirected, backend: "bing" }))
            ).pipe(Effect.flip)
            assert.isBelow(yield* took, refusedWithinMs)
            assert.strictEqual(error._tag, "Blocked")
            // In kept Sessions, the redirected page as sent was read in one the Search made itself, its Relay opened
            // within the recorded Search, as Xrio Browser's are kept alone.
            assert.strictEqual(lent() > 0, sessions === "kept" && (yield* SessionPool).xrioBrowser)
            assertHoldsNoWordOf([...written(), error.message, ...attributesOf(spans)], pathRedirected)
            // Each page's Fetch, told that its URL is the caller's text, is not traced; the Searcher's spans are.
            assert.deepStrictEqual(notTheSearchers(spans), [])
            assert.isNotEmpty(spans)
          }),
        { timeout: 120_000 }
      )

      it.effect(
        `puts the query on no log line, span or error when its results page redirects onto a host holding it, in ${sessions} Sessions`,
        () =>
          Effect.gen(function*() {
            const { searcher, lent } = yield* made
            const { recorded, spans, written } = recorder()
            const error = yield* recorded(
              searcher.search(new SearchRequest({ query: hostRedirected, backend: "bing" }))
            ).pipe(Effect.flip)
            assert.strictEqual(error._tag, "NavigationFailed")
            assert.strictEqual(lent() > 0, sessions === "kept" && (yield* SessionPool).xrioBrowser)
            assertHoldsNoWordOf([...written(), error.message, ...attributesOf(spans)], hostRedirected)
            // Neither the page's Fetch nor its Session's connections, which the Guard refused, are traced.
            assert.deepStrictEqual(notTheSearchers(spans), [])
            assert.isNotEmpty(spans)
          }),
        { timeout: 120_000 }
      )
    }

    it.effect(
      "logs a later Search's refusal in its backend's kept Session with no earlier Search's request id",
      () =>
        Effect.gen(function*() {
          const { searcher, lent } = yield* localKeepingSearcher
          // Each line logged, with its request id, if any, and whether the first Search had ended.
          const logged: Array<{ readonly message: string; readonly requestId: unknown; readonly second: boolean }> = []
          let second = false
          const logger = Logger.make((options) => {
            logged.push({
              message: String(options.message),
              requestId: options.fiber.getRef(References.CurrentLogAnnotations)["requestId"],
              second
            })
          })
          const recorded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            effect.pipe(
              Effect.provide(Logger.layer([logger])),
              Effect.provideService(References.MinimumLogLevel, "Debug")
            )
          // The first Search makes its backend's Session and keeps it; the second's page, in that Session,
          // redirects onto a host the Guard refuses, which the Session's route logs.
          yield* recorded(searcher.search(new SearchRequest({ query, backend: "bing" })))
          second = true
          yield* recorded(searcher.search(new SearchRequest({ query: hostRedirected, backend: "bing" }))).pipe(
            Effect.flip
          )
          const firstIds = new Set(
            logged.flatMap((line) => !line.second && typeof line.requestId === "string" ? [line.requestId] : [])
          )
          assert.isNotEmpty(firstIds)
          const refused = logged.filter((line) => line.second && line.message === "The Guard refused a destination")
          assert.isNotEmpty(refused)
          for (const line of logged.filter((each) => each.second)) {
            assert.isFalse(typeof line.requestId === "string" && firstIds.has(line.requestId), line.message)
          }
          // Both pages as sent read in the kept Session, in Xrio Browser, whose Sessions alone are kept.
          assert.strictEqual(lent() === 2, (yield* SessionPool).xrioBrowser)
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
      "keeps the naming it runs under, and its origin, in a Fetch told that its URL is the caller's text",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher
          const { origin } = yield* SearchSite
          const { recorded, spans, written } = recorder()
          // A caller's own origin, as a Crawl's start URL's, for a Fetch of a URL a site may have written its text into.
          const caller = "https://caller.example"
          const error = yield* recorded(
            fetcher.fetch(
              new FetchRequest({ url: Schema.decodeSync(HttpUrl)(`${origin}/to-a-video`), mode: "http" }),
              { urlHoldsCallerText: true }
            ).pipe(Effect.provideService(UrlNaming.Current, UrlNaming.callerText(caller)))
          ).pipe(Effect.flip)
          assert.strictEqual(error.message, `${caller} is of another type, not a page; Xrio fetches pages`)
          assertHoldsNoWordOf([...written(), error.message], downloadText)
          for (const line of written()) assert.notInclude(line, origin)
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

  layer(NodeServices.layer, { excludeTestServices: true })("and its Sessions kept across Searches", (it) => {
    it.effect(
      "hands the Fresh Session its first attempt prepared to a caller that takes it, and closes it as before for one that does not",
      () =>
        Effect.gen(function*() {
          const site = yield* makeTextSite({
            "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" },
            "/page": html(bingPage({ results: resultsAbout(query, 10) }))
          })
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${site.origin}/trace` }))
          const fetcher = Context.get(engine, Fetcher)
          const asked = Schema.decodeSync(FetchRequest)({ url: `${site.origin}/page`, mode: "http" })
          const before = yield* openWhen(() => true)
          // With no caller to take it, the Fetch closes its Session, as without one.
          yield* fetcher.fetch(asked)
          assert.strictEqual(yield* openWhen((open) => open <= before), before)
          // A caller that takes it gets it, open, with the scope that closes it.
          const adopted: Array<{ readonly id: string; readonly scope: Scope.Closeable }> = []
          const { meta } = yield* fetcher.fetch(asked, {
            session: {
              adopt: ({ scope, session }) =>
                Effect.sync(() => {
                  adopted.push({ id: session.id, scope })
                })
            }
          })
          assert.deepStrictEqual(adopted.map((each) => each.id), [meta.session.id])
          assert.strictEqual(yield* openWhen((open) => open <= before + 1), before + 1)
          yield* Effect.forEach(adopted, ({ scope }) => Scope.close(scope, Exit.void))
          assert.strictEqual(yield* openWhen((open) => open <= before), before)
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "prepares a Fresh Session when the held Session lent to it cannot be readied, as when its browser has gone, and hands it over",
      () =>
        Effect.gen(function*() {
          const site = yield* makeTextSite({
            "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" },
            "/page": html(bingPage({ results: resultsAbout(query, 10) }))
          })
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${site.origin}/trace` }))
          const fetcher = Context.get(engine, Fetcher)
          const adopted: Array<Scope.Closeable> = []
          const { meta } = yield* fetcher.fetch(
            Schema.decodeSync(FetchRequest)({ url: `${site.origin}/page`, mode: "http" }),
            {
              session: {
                held: { ready: () => Effect.fail(new CdpConnectionClosed({ reason: "the browser has gone" })) },
                adopt: ({ scope }) =>
                  Effect.sync(() => {
                    adopted.push(scope)
                  })
              }
            }
          )
          // Read at once, in the Session the attempt prepared in its place, and handed over.
          assert.strictEqual(meta.verdict, "ok")
          assert.strictEqual(meta.attempts, 1)
          assert.strictEqual(adopted.length, 1)
          yield* Effect.forEach(adopted, (scope) => Scope.close(scope, Exit.void))
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "asks a first page as sent in its backend's kept Session once the interval after the Search before has passed, as every page of its Site",
      () =>
        Effect.gen(function*() {
          const intervalMs = 3_000
          const queries = [
            "spaced trains one",
            "spaced trains two",
            "spaced trains three",
            "spaced trains four",
            "spaced trains five"
          ] as const
          // The third and fourth Searches' pages stay in flight a while, each answered late.
          const late: Readonly<Record<string, number>> = { [queries[2]]: 1_000, [queries[3]]: 2_000 }
          const echo = yield* makeTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" } })
          const site = yield* makeTlsTextSite(
            Object.fromEntries(queries.map((each) => {
              const delayMs = late[each]
              return [pathOf(0, each), delayMs === undefined ? pageAbout(each) : { ...pageAbout(each), delayMs }]
            })),
            { http2: true }
          )
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(executablePath ?? "", [`--ignore-certificate-errors-spki-list=${site.pin}`]),
            echoEndpoint: `${echo.origin}/trace`,
            siteLimits: { intervalMs }
          }))
          const searcher = yield* searcherOn(
            Context.get(engine, Fetcher),
            site.origin,
            yield* Searcher.poolSessions(Context.get(engine, SessionPool), yield* Politeness.make({}))
          )
          const keeps = Context.get(engine, SessionPool).xrioBrowser
          const searchFor = (searched: string) =>
            searcher.search(new SearchRequest({ query: searched, backend: "bing", timeoutMs: 30_000 }))
          const arrivalOf = (searched: string) =>
            site.received.find((received) => received.line.startsWith(`GET ${pathOf(0, searched)} `))?.at
          // Until the site has received a Search's page, which is then in flight.
          const arrived = (searched: string) =>
            Effect.gen(function*() {
              while (arrivalOf(searched) === undefined) yield* Effect.sleep("20 millis")
            })
          // One Search after another, the second and third in the Session the first made and kept. While the
          // third's page is in flight, so holding that Session, the fourth takes a Fresh Session; while the
          // fourth's page is in flight, the fifth takes the kept Session again.
          const one = yield* searchFor(queries[0])
          const two = yield* searchFor(queries[1])
          const [three, [four, five]] = yield* Effect.all([
            searchFor(queries[2]),
            Effect.andThen(
              arrived(queries[2]),
              Effect.all([searchFor(queries[3]), Effect.andThen(arrived(queries[3]), searchFor(queries[4]))], {
                concurrency: "unbounded"
              })
            )
          ], { concurrency: "unbounded" })
          const kept = one.meta.pages[0].session.id
          const searched = [one, two, three, four, five]
          // In Xrio Browser, whose Sessions alone are kept.
          assert.deepStrictEqual(
            searched.map((each, index) => index > 0 && each.meta.pages[0].session.id === kept),
            [false, keeps, keeps, false, keeps]
          )
          // Every page waits for the interval after the page before, less what its way to the site took apart
          // from that page's: the second and third too, in the kept Session one Search after another.
          const arrivals = queries.map((each) => arrivalOf(each) ?? Number.NaN)
          for (const [index, at] of arrivals.entries()) {
            if (index === 0) continue
            assert.isAtLeast(at - (arrivals[index - 1] ?? Number.NaN), intervalMs - 250, `page ${index}`)
          }
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "asks the first pages of Searches at once of their backend's Site under the default per-Site limits, which are none",
      () =>
        Effect.gen(function*() {
          const queries = ["unspaced trains one", "unspaced trains two", "unspaced trains three"] as const
          // Each page stays in flight a while, answered late.
          const delayMs = 4_000
          const echo = yield* makeTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" } })
          const site = yield* makeTlsTextSite(
            Object.fromEntries(queries.map((each) => [pathOf(0, each), { ...pageAbout(each), delayMs }])),
            { http2: true }
          )
          const engine = yield* Layer.build(
            engineLayer({
              browser: yield* browserWith(executablePath ?? "", [`--ignore-certificate-errors-spki-list=${site.pin}`]),
              echoEndpoint: `${echo.origin}/trace`,
              siteLimits: {}
            })
          )
          const searcher = yield* searcherOn(
            Context.get(engine, Fetcher),
            site.origin,
            yield* Searcher.poolSessions(Context.get(engine, SessionPool), yield* Politeness.make({}))
          )
          yield* Effect.all(
            queries.map((each) =>
              searcher.search(new SearchRequest({ query: each, backend: "bing", timeoutMs: 30_000 }))
            ),
            { concurrency: "unbounded" }
          )
          const arrivals = queries.map((each) =>
            site.received.find((received) => received.line.startsWith(`GET ${pathOf(0, each)} `))?.at ?? Number.NaN
          )
          // All three reached the site while the first was still in flight:
          // under the former defaults, two in flight at most, the third would
          // have waited for the first's answer, `delayMs` after it arrived.
          assert.isBelow(Math.max(...arrivals) - Math.min(...arrivals), delayMs - 1_000, JSON.stringify(arrivals))
          // And with no second between them: under the former interval, which the browser's own time to send a page
          // narrows by up to 250 ms, as the case above allows, no two came closer than 750 ms.
          assert.isBelow(closestOf(arrivals.toSorted((a, b) => a - b)), 600, JSON.stringify(arrivals))
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "counts the Fresh Session a page's Fetch prepared for its backend's keeper when the Fetch got no turn",
      () =>
        Effect.gen(function*() {
          const site = yield* makeTextSite({
            "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" },
            "/page": html(bingPage({ results: resultsAbout(query, 10) }))
          })
          const engine = yield* Layer.build(engineLayer({
            echoEndpoint: `${site.origin}/trace`,
            siteLimits: { maxInFlight: 1, intervalMs: 0 },
            // Every Session checks its Exit IP, whose traffic the Session then has used.
            directExitIpMaxAgeMs: 0
          }))
          const sessions = yield* Searcher.poolSessions(Context.get(engine, SessionPool), yield* Politeness.make({}))
          // Only Xrio Browser's Sessions are kept.
          assert.strictEqual(sessions !== undefined, Context.get(engine, SessionPool).xrioBrowser)
          if (sessions === undefined) return
          const fetcher = Context.get(engine, Fetcher)
          // A page of the same Site, 127.0.0.1, that never ends, holds the Site's one place for as long as the
          // page's Fetch runs, which so prepares its Fresh Session and then gets no turn, its error carrying no
          // `meta` that counts that Session.
          const stalled = yield* makeStalledSite("Loading")
          yield* Effect.forkScoped(
            fetcher.fetch(Schema.decodeSync(FetchRequest)({ url: stalled.origin, mode: "http", timeoutMs: 60_000 }))
          )
          for (let waited = 0; waited < 200 && stalled.requests() === 0; waited++) yield* Effect.sleep("50 millis")
          assert.strictEqual(stalled.requests(), 1)
          const taken = yield* sessions.take("bing", undefined)
          assert.isDefined(taken)
          if (taken === undefined) return
          const error = yield* fetcher.fetch(
            Schema.decodeSync(FetchRequest)({ url: `${site.origin}/page`, mode: "http", timeoutMs: 3_000 }),
            taken.options
          ).pipe(Effect.flip)
          assert.isFalse("meta" in error && error.meta !== undefined)
          // The Exit IP check's traffic, among what the Session used, which the Search counts for such a page.
          assert.isAbove((yield* taken.cost).bytes, 0)
        }).pipe(Effect.scoped),
      { timeout: 120_000 }
    )

    it.effect(
      "asks each first page as sent in the Session the Search before kept, on its connection and without its cookies, and in a new one after a degraded page",
      () =>
        Effect.gen(function*() {
          const queries = ["kept trains one", "kept trains two", "kept trains three", "kept trains four"] as const
          const echo = yield* makeTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" } })
          const site = yield* makeTlsTextSite({
            // The first page sets a cookie, which the browser keeps though it holds the page.
            [pathOf(0, queries[0])]: {
              ...pageAbout(queries[0]),
              headers: { "set-cookie": "visitor=kept; Path=/; Secure" }
            },
            [pathOf(0, queries[1])]: pageAbout(queries[1]),
            // Redirected on its first load, as the engine marks such a page, so that it is degraded.
            [pathOf(0, queries[2])]: { status: 302, body: "", headers: { location: `${pathOf(0, queries[2])}&rdr=1` } },
            [`${pathOf(0, queries[2])}&rdr=1`]: pageAbout(queries[2]),
            [pathOf(0, queries[3])]: pageAbout(queries[3])
          }, { http2: true })
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(executablePath ?? "", [`--ignore-certificate-errors-spki-list=${site.pin}`]),
            echoEndpoint: `${echo.origin}/trace`
          }))
          const fetcher = Context.get(engine, Fetcher)
          // The parameters each results page was asked with, before its URL is made the local site's, with its query.
          const sent: Array<URLSearchParams> = []
          const searcher = yield* Searcher.make(
            (request, options) => {
              const url = new URL(request.url)
              sent.push(url.searchParams)
              const local = new URL(`${site.origin}${url.pathname}`)
              local.searchParams.set("q", url.searchParams.get("q") ?? "")
              const fields = Schema.encodeSync(FetchRequest)(request)
              return fetcher.fetch(Schema.decodeSync(FetchRequest)({ ...fields, url: local.href }), options)
            },
            {},
            undefined,
            yield* Searcher.poolSessions(Context.get(engine, SessionPool), yield* Politeness.make({}))
          )
          // Only Xrio Browser's Sessions are kept: another browser, as stock Chrome, takes a Fresh Session for each
          // page.
          const keeps = Context.get(engine, SessionPool).xrioBrowser
          // The first Search makes its Session in its own path, which the keeper keeps for the next.
          const searchFor = (searched: string) =>
            searcher.search(new SearchRequest({ query: searched, backend: "bing" }))
          const one = yield* searchFor(queries[0])
          const two = yield* searchFor(queries[1])
          const [first] = one.meta.pages
          assert.deepStrictEqual([first.mode, two.meta.pages[0].mode], ["http", "http"])
          assert.strictEqual(two.meta.pages[0].session.id === first.session.id, keeps)
          // Asked with no country or language the Search did not name.
          assert.deepStrictEqual([sent[0]?.get("cc"), sent[0]?.get("setlang")], [null, null])
          // Both pages came on one connection, the site's over HTTP/2 as a search engine's is, when the Session was
          // kept, and the second without the cookie the first page set.
          const askedFor = (path: string) => site.received.find((received) => received.line.startsWith(`GET ${path} `))
          const before = askedFor(pathOf(0, queries[0]))
          const next = askedFor(pathOf(0, queries[1]))
          assert.isDefined(before?.connection)
          assert.strictEqual(next?.connection === before?.connection, keeps)
          assert.isTrue(next?.headers.every((header) => !/^cookie:/iu.test(header)))
          // A page degraded as sent gives its Session back unkept: the next Search takes a new one.
          yield* Effect.flip(searchFor(queries[2]))
          const four = yield* searchFor(queries[3])
          assert.strictEqual(four.meta.pages[0].mode, "http")
          assert.notStrictEqual(four.meta.pages[0].session.id, first.session.id)
        }),
      { timeout: 120_000 }
    )

    it.effect(
      "renews the Session after a page whose redirect asked for a client hint, and sends no Search's page a hint a page before asked for",
      () =>
        Effect.gen(function*() {
          const queries = ["hinted trains one", "hinted trains two", "hinted trains three"] as const
          const hint = "Sec-CH-UA-Full-Version-List"
          const echo = yield* makeTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" } })
          const site = yield* makeTlsTextSite({
            // The first page asks for a client hint from then on as it redirects, which the browser keeps for the
            // origin and sends on the redirect's next request, and nothing that readies a Session clears.
            [pathOf(0, queries[0])]: {
              status: 302,
              body: "",
              headers: { location: `${pathOf(0, queries[0])}&hop=1`, "accept-ch": hint }
            },
            [`${pathOf(0, queries[0])}&hop=1`]: pageAbout(queries[0]),
            // The second asks for it on its final response, as a site may of every page it sends.
            [pathOf(0, queries[1])]: { ...pageAbout(queries[1]), headers: { "accept-ch": hint } },
            [pathOf(0, queries[2])]: pageAbout(queries[2])
          }, { http2: true })
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(executablePath ?? "", [`--ignore-certificate-errors-spki-list=${site.pin}`]),
            echoEndpoint: `${echo.origin}/trace`
          }))
          const fetcher = Context.get(engine, Fetcher)
          const searcher = yield* searcherOn(
            fetcher,
            site.origin,
            yield* Searcher.poolSessions(Context.get(engine, SessionPool), yield* Politeness.make({}))
          )
          const searched = yield* Effect.forEach(
            queries,
            (each) => searcher.search(new SearchRequest({ query: each, backend: "bing" }))
          )
          // Every page as sent; the first came by a redirect, so the second takes a new Session, which the third
          // takes again in Xrio Browser, whose Sessions alone are kept.
          const [one, two, three] = searched.map((each) => each.meta.pages[0])
          assert.deepStrictEqual([one?.mode, two?.mode, three?.mode], ["http", "http", "http"])
          assert.notStrictEqual(two?.session.id, one?.session.id)
          assert.strictEqual(three?.session.id === two?.session.id, Context.get(engine, SessionPool).xrioBrowser)
          const hinted = (path: string) => {
            const asked = site.received.find((received) => received.line.startsWith(`GET ${path} `))
            assert.isDefined(asked, path)
            return asked?.headers.some((header) => header.toLowerCase().startsWith(`${hint.toLowerCase()}:`))
          }
          // Asked for on the redirect, the hint was sent on its next request in that Search, and on no later
          // Search's page; asked for on the second page's final response, it was not sent on the third.
          assert.isTrue(hinted(`${pathOf(0, queries[0])}&hop=1`))
          assert.isFalse(hinted(pathOf(0, queries[1])))
          assert.isFalse(hinted(pathOf(0, queries[2])))
        }),
      { timeout: 120_000 }
    )
  })

  layer(NodeServices.layer, { excludeTestServices: true })("and what its Sessions show of their exit", (it) => {
    // Xrio Browser, whose Sessions present a Persona's device on Linux, and the reference browser, whose Sessions
    // present the machine, as every Session on macOS and Windows does.
    for (const browser of browsersToCompare) {
      it.effect(
        `learns the exit from a Session a Fetch made, the languages it presents, makes no Session of its own for it, and reads a Search's first page without a browser in them${
          browser === executablePath ? "" : ", with the reference browser"
        }`,
        () =>
          Effect.gen(function*() {
            // The test's location database places the echo's address in Germany.
            const site = yield* makeTextSite({
              "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" },
              "/page": { status: 200, type: "text/html", body: "<!doctype html><title>A page</title><p>A page</p>" }
            })
            const made: Array<string> = []
            const tracer = Tracer.make({
              span(options) {
                if (options.name === "SessionPool.fresh") made.push(options.name)
                return Tracer.nativeTracer.span(options)
              }
            })
            yield* Effect.gen(function*() {
              const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${site.origin}/trace`, browser }))
              const pool = Context.get(engine, SessionPool)
              if (browser !== executablePath) assert.isFalse(pool.presentsPersonas, "the reference browser")
              // The client's own Relay, whose UDP sockets bind the loopback, for no Route of a Proxy Source here.
              const relay = Relay.layer({ udpAddresses: { v4: "127.0.0.1", v6: "::1" } }).pipe(
                Layer.provide(Layer.merge(Guard.layer({ allow: [] }), NodeServices.layer))
              )
              const direct = yield* Searcher.directPages(pool).pipe(
                Effect.provide(Layer.mergeAll(Guard.layer({ allow: [] }), Politeness.layer({}), relay))
              )
              assert.isTrue(direct.direct, "a Direct pool")
              // Nothing before a Session has served a page, and no Session made to learn it.
              assert.isUndefined(yield* direct.exit)
              assert.strictEqual(made.length, 0)
              yield* Context.get(engine, Fetcher).fetch(Schema.decodeSync(FetchRequest)({ url: `${site.origin}/page` }))
              const exit = yield* direct.exit
              // With a Persona's device, its exit's country's; presenting the machine, as on macOS and Windows,
              // the browser's own, which its page asked in.
              const asked = site.received.find((request) => request.line.startsWith("GET /page "))
              const firstAsked = asked === undefined ? undefined : headerOf(asked, "accept-language").split(/[,;]/)[0]
              assert.isDefined(firstAsked)
              if (pool.presentsPersonas) {
                assert.deepStrictEqual(exit?.languages, exitLanguages(Schema.decodeSync(CountryCode)("DE")))
              } else {
                assert.strictEqual(exit?.languages[0], firstAsked)
              }
              assert.strictEqual(exit?.country, "DE")
              // A Search then reads its first page without a browser, in what the Session showed: the Engine's own
              // client, asking a site on this machine in place of the backend's.
              const backend = yield* makeHttp2Site((stream) => {
                stream.respond({ ":status": 200, "content-encoding": "gzip", "content-type": "text/html" })
                stream.end(gzipSync(bingPage({ results: resultsAbout(query, 10) })))
              })
              const client = yield* PageClient.make({
                browserVersion: pool.browserVersion,
                certificates: backend.certificates
              }).pipe(
                Effect.provide(Layer.mergeAll(Guard.layer({ allow: ["127.0.0.1"] }), Politeness.layer({}), relay))
              )
              const fetcher = Context.get(engine, Fetcher)
              const searcher = yield* Searcher.make(
                // A page asked for in a Session goes to the site on this machine too, never to the backend's.
                (request, options) => {
                  const { pathname, search } = new URL(request.url)
                  const local = Schema.decodeSync(HttpUrl)(`${site.origin}${pathname}${search}`)
                  return fetcher.fetch(
                    Schema.decodeSync(FetchRequest)({ ...Schema.encodeSync(FetchRequest)(request), url: local }),
                    options
                  )
                },
                {},
                pool.checkNetworkServiceOf,
                undefined,
                {
                  ...direct,
                  read: (url, ask) => {
                    const { pathname, search } = new URL(url)
                    return client.read(
                      Schema.decodeSync(HttpUrl)(`${backend.origin}${pathname}${search}`),
                      ask
                    )
                  }
                }
              )
              const answer = yield* searcher.search(new SearchRequest({ query, backend: "bing" }))
              assert.strictEqual(answer.data.results.length, 10)
              assert.deepStrictEqual(answer.meta.pages.map((each) => each.mode), ["http"])
              assert.strictEqual(answer.meta.cost.browserMs, 0)
              const sent = new URLSearchParams(backend.asked[0]?.path.split("?")[1])
              // The exit's country, and no language the Search did not name.
              assert.deepStrictEqual([sent.get("setlang"), sent.get("cc")], [null, "DE"])
              // The Fetch's Session alone.
              assert.strictEqual(made.length, 1)
            }).pipe(Effect.provideService(Tracer.Tracer, tracer))
          }),
        { timeout: 120_000 }
      )
    }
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

    it.effect.skipIf(process.platform === "win32")(
      "asks each Search's first page as sent in a Fresh Session of its own, with a sticky proxy session of its own, keeping none",
      () =>
        Effect.gen(function*() {
          const queries = ["proxied trains one", "proxied trains two"] as const
          const echo = yield* makeTlsTextSite({ "/trace": { status: 200, body: "ip=8.8.8.8\nloc=US\n" } })
          const engineSite = yield* makeTlsTextSite(
            Object.fromEntries(queries.map((each) => [pathOf(0, each), pageAbout(each)]))
          )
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
            proxySource: { url: `http://user-session-abc123:secret@127.0.0.1:${proxy.port}` }
          }))
          const searcher = yield* searcherOn(
            Context.get(engine, Fetcher),
            engineSite.origin,
            yield* Searcher.poolSessions(Context.get(engine, SessionPool), yield* Politeness.make({}))
          )
          // One Search after another, as a kept Session would serve them.
          const sessions: Array<string> = []
          for (const searched of queries) {
            const { meta } = yield* searcher.search(
              new SearchRequest({ query: searched, backend: "bing", timeoutMs: 60_000 })
            )
            assert.deepStrictEqual(meta.pages.map((each) => each.mode), ["http"])
            sessions.push(meta.pages[0].session.id)
          }
          // Each page in a Session of its own, whose name is its own sticky session at the proxy.
          assert.strictEqual(new Set(sessions).size, queries.length)
        }),
      { timeout: 120_000 }
    )

    it.effect.skipIf(process.platform === "win32")(
      "searches once more on the Engine's next backend when a Search that names none ends refused, though its page's first attempt failed",
      () =>
        Effect.gen(function*() {
          const [firstBackend, nextBackend] = backendsByDefault
          const echo = yield* makeTlsTextSite({ "/trace": { status: 200, body: "ip=8.8.8.8\nloc=US\n" } })
          const engineSite = yield* makeTlsTextSite({
            // The first backend's page fails at its first attempt, served as a page that says only that something
            // went wrong, which the Retry Rules try again from another exit, and asks for a CAPTCHA at every later
            // one; the next backend's page shows results.
            [backendPathOf(firstBackend, refusedFirst)]: [html(failedPage), captchaRefusal],
            [backendPathOf(nextBackend, refusedFirst)]: html(pageOn[nextBackend](25))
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
            proxySource: { url: `http://user-session-abc123:secret@127.0.0.1:${proxy.port}` }
          }))
          const searcher = yield* searcherOn(Context.get(engine, Fetcher), engineSite.origin)
          // The Fetch's own line for each attempt the Retry Rules tried again: its number and its Verdict.
          const retried: Array<readonly [unknown, unknown]> = []
          const logger = Logger.make((options) => {
            const annotations = options.fiber.getRef(References.CurrentLogAnnotations)
            if (String(options.message) === retryMessage) {
              retried.push([annotations.attempt, annotations.verdict])
            }
          })
          const { data, meta } = yield* searcher.search(new SearchRequest({ query: refusedFirst, timeoutMs: 240_000 }))
            .pipe(Effect.provide(Logger.layer([logger])))
          assert.strictEqual(meta.backend, nextBackend)
          assert.strictEqual(data.results.length, 10)
          // The first backend's first attempt failed, which the Retry Rules tried again; the attempts after it met
          // the CAPTCHA, which a results page takes no Retry Rule for, so that each ended its Fetch with Blocked at
          // once.
          assert.deepStrictEqual(retried, [[1, "error"]])
        }),
      { timeout: 300_000 }
    )
  })

  layer(NodeServices.layer, { excludeTestServices: true })("and a Site whose 429 holds it", (it) => {
    it.effect(
      "searches once more on the Engine's next backend when a 429 whose body has not come by the page as sent's time holds the first backend's Site",
      () =>
        Effect.gen(function*() {
          const [firstBackend, nextBackend] = backendsByDefault
          // The first backend's site, at 127.0.0.1, answers at once with a 429 and a Retry-After of ten minutes,
          // whose body never ends. The Fetcher judges a refusal on its body, so the page as sent's Fetch ends with
          // Timeout once its own time, a fifth of the Search's, runs out, and the Retry-After holds the Site past
          // the Search's time, so that the page a browser builds gets no attempt.
          const stalled = yield* makeStalledSite("Too many requests", {
            status: 429,
            headers: { "retry-after": "600" }
          })
          // The next backend's site, reached as localhost, a Site of its own, shows results.
          const site = yield* makeTextSite({
            "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" },
            [backendPathOf(nextBackend, query)]: html(pageOn[nextBackend](25))
          })
          const engine = yield* Layer.build(engineLayer({
            echoEndpoint: `${site.origin}/trace`,
            // Retry-After honored in full, as the settings may ask.
            siteLimits: { maxInFlight: 1_000, intervalMs: 0, backoffMs: 0, maxBackoffMs: 0, honorRetryAfter: true }
          }))
          const fetcher = Context.get(engine, Fetcher)
          const firstHost = backends[firstBackend].pageUrl({ query, page: 0 }).host
          const origins = { first: new URL(stalled.origin).origin, next: site.origin.replace("127.0.0.1", "localhost") }
          const searcher = yield* Searcher.make((request, options) => {
            const url = new URL(request.url)
            const origin = url.host === firstHost ? origins.first : origins.next
            const fields = Schema.encodeSync(FetchRequest)(request)
            return fetcher.fetch(
              Schema.decodeSync(FetchRequest)({ ...fields, url: `${origin}${url.pathname}${url.search}` }),
              options
            )
          })
          const { data, meta } = yield* searcher.search(
            new SearchRequest({ query, timeoutMs: 60_000 * timeScale })
          )
          assert.strictEqual(meta.backend, nextBackend)
          assert.strictEqual(data.results.length, 10)
          // The page as sent's one request; the page a browser builds made none.
          assert.strictEqual(stalled.requests(), 1)
        }),
      { timeout: 300_000 }
    )
  })

  layer(NodeServices.layer, { excludeTestServices: true })("and a browser that never finishes launching", (it) => {
    // The wrapper is a shell script, which Windows does not run as a browser.
    it.effect.skipIf(process.platform === "win32")(
      "ends a Search with the Timeout of its Session not prepared in time, asking the other backend only at half its time, when the browser never finishes launching",
      () =>
        Effect.gen(function*() {
          const [firstBackend, nextBackend] = backendsByDefault
          const timeoutMs = 20_000 * timeScale
          // A launch waits past the Search's time, so that the page's deadline ends the wait for its Session before
          // the launch's own limit does, at any time scale.
          const { error, asked, tookMs } = yield* searchLaunchingOnce(timeoutMs, Duration.millis(2 * timeoutMs))
          // The first backend's page as the server sends it, then as a browser builds it, whose Session was not
          // prepared in time; and the next backend's, asked in full once half the Search's time has passed without
          // an answer, whose Session waits for the same launch. The Search ends with a page's own Timeout, before
          // its deadline.
          assert.deepStrictEqual(asked, [firstBackend, firstBackend, nextBackend])
          assert.deepStrictEqual(
            [error._tag, error.message],
            ["Timeout", "The Session to load the results page was not prepared in the page's time"]
          )
          assert.isBelow(tookMs, timeoutMs)
        }),
      { timeout: 300_000 }
    )

    it.effect.skipIf(process.platform === "win32")(
      "ends a Search with Internal naming the launch's limit, trying no other backend, when the browser does not answer within it while the page has time",
      () =>
        Effect.gen(function*() {
          const [firstBackend] = backendsByDefault
          const timeoutMs = 60_000 * timeScale
          // Long enough for the first launch, of the browser itself, and well before the page's deadline.
          const startTimeout = Duration.seconds(15 * timeScale)
          const { error, asked, tookMs, wrapper } = yield* searchLaunchingOnce(timeoutMs, startTimeout)
          // The page as a browser builds it waits for a launch that does not answer within its limit, with the
          // page's time left: the Engine's failure, not the request's time, so the Search ends with it and asks the
          // next backend for nothing, whose Session would wait for the same launch.
          assert.deepStrictEqual(asked, [firstBackend, firstBackend])
          assert.deepStrictEqual(
            [error._tag, error.message],
            [
              "Internal",
              `The browser: Could not start a browser for the Session: The browser at ${wrapper} did not answer within ${
                Duration.format(startTimeout)
              } of starting`
            ]
          )
          assert.isBelow(tookMs, timeoutMs)
        }),
      { timeout: 300_000 }
    )
  })
})
