// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { Fetcher, Searcher, Telemetry } from "@xrio-dev/engine"
import { engineLayer } from "@xrio-dev/engine/test/ArticleSite"
import { isolated, makeCollector } from "@xrio-dev/engine/test/Collector"
import { makeTextSite, type Received } from "@xrio-dev/engine/test/Servers"
import { Context, Effect, Layer, Schema } from "effect"
import { ErrorBody, FetchRequest, HttpUrl } from "xrio-contract"
import { decoder, requestOf, withHandler } from "./RestClient.ts"

// The browser to test, usually a build of Xrio Browser: the Engine starts it as it starts.
const executablePath = process.env["XRIO_BROWSER_PATH"]

const decodeError = decoder(ErrorBody)

/** A query whose results page the site redirects onto a path that holds it, which the site then refuses. */
const pathRedirected = "overnight carriages southward"

/** `text`'s words, joined by hyphens, as a path can hold them. */
const hyphenated = (text: string) => text.split(" ").join("-")

/** The local site that stands in for a search engine, with the request line of each request it was sent. */
class SearchSite extends Context.Service<SearchSite, { readonly received: ReadonlyArray<Received> }>()(
  "test/SearchSite"
) {}

/** A page the site refuses, as a search engine refuses a client it does not trust. */
const refusal = {
  status: 403,
  type: "text/html; charset=utf-8",
  body: "<!DOCTYPE html><html><head><title>Access denied</title></head><body><h1>Access denied</h1>"
    + "<p>You do not have permission to view this page.</p></body></html>"
}

/**
 * The Engine, with a browser, whose Searcher fetches each results page
 * through the Engine's own Fetcher from the local site, at `/results`,
 * which sends the browser on to a path that holds the query and refuses
 * it there: as a search engine that moves a query into a path would.
 */
const searchingEngine = Layer.unwrap(Effect.gen(function*() {
  const { origin, received } = yield* makeTextSite({
    "/results": { status: 302, body: "", headers: { location: `/${hyphenated(pathRedirected)}` } },
    [`/${hyphenated(pathRedirected)}`]: refusal
  })
  const localSearcher = Layer.effect(
    Searcher.Searcher,
    Effect.gen(function*() {
      const fetcher = yield* Fetcher.Fetcher
      return yield* Searcher.make((request, options) => {
        const fields = Schema.encodeSync(FetchRequest)(request)
        const local = Schema.decodeSync(HttpUrl)(`${origin}/results`)
        return fetcher.fetch(Schema.decodeSync(FetchRequest)({ ...fields, url: local }), options)
      })
    })
  )
  return Layer.mergeAll(localSearcher, Layer.succeed(SearchSite)(SearchSite.of({ received })))
})).pipe(Layer.provideMerge(engineLayer()))

describe.skipIf(executablePath === undefined)("The REST API's Search with a browser", () => {
  layer(searchingEngine, { excludeTestServices: true, timeout: 180_000 })("through its routes", (it) => {
    it.effect(
      "exports no word of a query whose results page redirects onto a path holding it, which the site refuses",
      () =>
        Effect.gen(function*() {
          const site = yield* SearchSite
          const collector = yield* makeCollector()
          const telemetry = Telemetry.layer({
            collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
          }).pipe(Layer.orDie)
          // Disposing of the handler closes the telemetry it ran with, which sends what it holds.
          const answered = yield* withHandler(async (handler) => {
            const response = await handler(
              requestOf({ path: "/v1/search", body: { query: pathRedirected, backend: "bing" } })
            )
            return { status: response.status, text: await response.text() }
          }, telemetry)
          const { error } = decodeError(JSON.parse(answered.text))
          assert.deepStrictEqual([answered.status, error.type], [502, "blocked"])
          // The browser followed the redirect to the path that holds the query, which the site then refused: the case
          // this test is for, and not a Fetch that stopped at the redirect.
          assert.isTrue(
            site.received.some(({ line }) => line.startsWith(`GET /${hyphenated(pathRedirected)} `)),
            site.received.map(({ line }) => line).join("\n")
          )
          // The Search's own spans were exported, and no word of its query is in them, in its log lines or in the
          // answer, the refused path among them.
          const traces = collector.received.filter((sent) => sent.path === "/v1/traces").map((sent) => sent.body)
          assert.include(traces.join("\n"), "RestApi.search")
          const everything = [...collector.received.map((sent) => sent.body), answered.text].join("\n")
          for (const word of pathRedirected.split(" ")) assert.notInclude(everything, word, word)
        }).pipe(Effect.scoped, isolated),
      { timeout: 120_000 }
    )
  })
})
