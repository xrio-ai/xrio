// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { Telemetry } from "@xrio-dev/engine"
import { engineLayer } from "@xrio-dev/engine/test/ArticleSite"
import { isolated, makeCollector } from "@xrio-dev/engine/test/Collector"
import { makeTextSite, type Received, type TextAnswer } from "@xrio-dev/engine/test/Servers"
import { Context, Effect, Layer, Schema } from "effect"
import { ErrorBody, MapResponse } from "xrio-contract"
import { decoder, requestOf, withHandler } from "./RestClient.ts"

// The browser to test, usually a build of Xrio Browser: the Engine starts it as it starts.
const executablePath = process.env["XRIO_BROWSER_PATH"]

const decodeMap = decoder(MapResponse)
const decodeError = decoder(ErrorBody)

/** What a caller keeps from others, written into the start URL's query and fragment and into its rules. */
const secret = "MAPSECRET7731"

/** The local site a Map reads, with its origin and the request line of each request it was sent. */
class MappedSite extends Context.Service<MappedSite, {
  readonly origin: string
  readonly received: ReadonlyArray<Received>
}>()("test/MappedSite") {}

const page = (...hrefs: ReadonlyArray<string>): TextAnswer => ({
  status: 200,
  type: "text/html; charset=utf-8",
  body: `<!doctype html><title>A page</title>${hrefs.map((href) => `<a href="${href}">a link</a>`).join("")}`
})

/** What a caller keeps from others, in a start URL's query that the site writes into the path it sends the page to. */
const movedSecret = "MAPSECRET8842"

/** A page the site refuses, as a site refuses a client it does not trust. */
const refusal: TextAnswer = {
  status: 403,
  type: "text/html; charset=utf-8",
  body: "<!DOCTYPE html><html><head><title>Access denied</title></head><body><h1>Access denied</h1></body></html>"
}

/**
 * The Engine, with a browser, beside a local site whose robots.txt
 * disallows `/private`, whose sitemap lists `/a` and `/private/x`, and whose
 * start page, asked for with the caller's query, links to `/b`; asked for
 * with `movedSecret` in its query, it sends the browser on to a path that
 * holds it, which it refuses.
 */
const mappingEngine = Layer.unwrap(Effect.gen(function*() {
  // Read as each request comes, so that the sitemap, written once the site's origin is known, names it.
  const answers: Record<string, TextAnswer> = {
    "/robots.txt": { status: 200, body: "User-agent: *\nDisallow: /private\n" },
    [`/?token=${secret}`]: page("/b"),
    "/a": page(),
    "/b": page(),
    [`/?token=${movedSecret}`]: { status: 302, body: "", headers: { location: `/${movedSecret}` } },
    [`/${movedSecret}`]: refusal
  }
  const { origin, received } = yield* makeTextSite(answers)
  answers["/sitemap.xml"] = {
    status: 200,
    type: "application/xml",
    body: `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${
      ["/a", "/private/x"].map((path) => `<url><loc>${origin}${path}</loc></url>`).join("")
    }</urlset>`
  }
  return Layer.succeed(MappedSite)(MappedSite.of({ origin, received }))
})).pipe(Layer.provideMerge(engineLayer()))

describe.skipIf(executablePath === undefined)("The REST API's Map with a browser", () => {
  layer(mappingEngine, { excludeTestServices: true, timeout: 180_000 })("through its routes", (it) => {
    it.effect(
      "maps a local site through the Engine's Fetcher, and exports no part of the start URL's query or fragment or of its rules",
      () =>
        Effect.gen(function*() {
          const site = yield* MappedSite
          const collector = yield* makeCollector()
          const telemetry = Telemetry.layer({
            collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
          }).pipe(Layer.orDie)
          const body = {
            url: `${site.origin}/?token=${secret}#${secret}`,
            include: ["/a", "/b", `/${secret}`],
            exclude: [`/x${secret}`]
          }
          // Disposing of the handler closes the telemetry it ran with, which sends what it holds.
          const answered = yield* withHandler(async (handler) => {
            const response = await handler(requestOf({ path: "/v1/map", body }))
            return { status: response.status, text: await response.text() }
          }, telemetry)
          assert.strictEqual(answered.status, 200, answered.text)
          const { data } = decodeMap(JSON.parse(answered.text))
          // The start page is loaded for its links whatever the include rules say, and listed only if they take it.
          assert.deepStrictEqual(data.urls.map(({ foundBy, url }) => [url, foundBy]), [
            [`${site.origin}/a`, "sitemap"],
            [`${site.origin}/b`, "link"]
          ])
          assert.strictEqual(data.ended, "complete")
          // The start page was asked for with the caller's query, and nothing robots.txt disallows was.
          const lines = site.received.map(({ line }) => line)
          assert.include(lines, `GET /?token=${secret} HTTP/1.1`)
          assert.isFalse(lines.some((line) => line.includes("/private")), lines.join("\n"))
          // The Map's own spans were exported, and none of the caller's text is in them or in its log lines.
          const traces = collector.received.filter((sent) => sent.path === "/v1/traces").map((sent) => sent.body)
          assert.include(traces.join("\n"), "RestApi.map")
          assert.include(traces.join("\n"), "Mapper.map")
          assert.notInclude(collector.received.map((sent) => sent.body).join("\n"), secret)
        }).pipe(Effect.scoped, isolated),
      { timeout: 120_000 }
    )

    it.effect(
      "exports no part of a start URL's query that its page redirects into a path the site refuses",
      () =>
        Effect.gen(function*() {
          const site = yield* MappedSite
          const collector = yield* makeCollector()
          const telemetry = Telemetry.layer({
            collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
          }).pipe(Layer.orDie)
          // The refused page is tried again under the Retry Rules while its Fetch, given the Map's time left, has time
          // for another attempt, and ends blocked once it has none, before the Map's time ends: a short time keeps the
          // test short.
          const body = { url: `${site.origin}/?token=${movedSecret}`, sources: "links", timeoutMs: 20_000 }
          // Disposing of the handler closes the telemetry it ran with, which sends what it holds.
          const answered = yield* withHandler(async (handler) => {
            const response = await handler(requestOf({ path: "/v1/map", body }))
            return { status: response.status, text: await response.text() }
          }, telemetry)
          const { error } = decodeError(JSON.parse(answered.text))
          assert.deepStrictEqual([answered.status, error.type], [502, "blocked"], answered.text)
          assert.notInclude(error.message, movedSecret)
          // The browser followed the redirect to the path that holds the query, which the site then refused: the case
          // this test is for, and not a Map that stopped at the redirect.
          const lines = site.received.map(({ line }) => line)
          assert.include(lines, `GET /${movedSecret} HTTP/1.1`)
          // The Map's own spans were exported, and none of the query is in them or in its log lines.
          const traces = collector.received.filter((sent) => sent.path === "/v1/traces").map((sent) => sent.body)
          assert.include(traces.join("\n"), "RestApi.map")
          assert.notInclude(collector.received.map((sent) => sent.body).join("\n"), movedSecret)
        }).pipe(Effect.scoped, isolated),
      { timeout: 180_000 }
    )
  })
})
