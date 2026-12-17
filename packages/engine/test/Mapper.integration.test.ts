// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { Effect, Fiber, Schema, Tracer } from "effect"
import { createServer } from "node:http"
import type { Socket } from "node:net"
import { gzipSync } from "node:zlib"
import { HttpUrl, MapRequest } from "xrio-contract"
import * as Fetcher from "../src/Fetcher.ts"
import * as Mapper from "../src/Mapper.ts"
import { executablePath, fetcherLayer, html, request, unlimited } from "./Fetchers.ts"
import { listen, makeTextSite, type Received, type TextAnswer } from "./Servers.ts"

// Maps of local sites through the Engine's Fetcher and a browser. Each site
// is an origin of its own on the Site 127.0.0.1, and reached as `localhost`,
// a Site of its own.

const url = Schema.decodeSync(HttpUrl)

const echo = (origin: string) => Effect.succeed(`${origin}/trace`)

/** A page whose body links to each of `hrefs`. */
const linking = (...hrefs: ReadonlyArray<string>): TextAnswer =>
  html(200, `<!doctype html><title>A page</title>${hrefs.map((href) => `<a href="${href}">a link</a>`).join("")}`)

const redirect = (location: string): TextAnswer => ({ status: 302, body: "", headers: { location } })

const urlset = (...locs: ReadonlyArray<string>) =>
  `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${
    locs.map((loc) => `<url><loc>${loc}</loc></url>`).join("")
  }</urlset>`

/** The paths of `received`'s requests, in order. */
const pathsOf = (received: ReadonlyArray<Received>) => received.map(({ line }) => line.split(" ")[1] ?? "")

/**
 * A site that answers every path with a page linking to `/1` to `/<count>`,
 * but its robots.txt, which disallows every path, recording when each
 * request arrives, on the monotonic clock, in milliseconds.
 */
const makeTimedSite = (count: number) =>
  Effect.gen(function*() {
    const arrivals: Array<{ readonly path: string; readonly at: number }> = []
    const connections = new Set<Socket>()
    const server = createServer((req, res) => {
      const path = req.url ?? ""
      arrivals.push({ path, at: performance.now() })
      const robots = path === "/robots.txt"
      res.writeHead(200, { "content-type": robots ? "text/plain" : "text/html" })
      res.end(
        robots
          ? "User-agent: *\nDisallow: /\n"
          : Array.from({ length: count }, (_, index) => `<a href="/${index + 1}">a page</a>`).join("")
      )
    })
    const port = yield* listen(server, connections)
    return { origin: `http://127.0.0.1:${port}`, arrivals }
  })

/**
 * A site whose `/slow` answers after three seconds, `/sitemap.xml` with a
 * sitemap of `/s`, and any other path with a 404, recording when each
 * request arrives and when `/slow` answered, on the monotonic clock, in
 * milliseconds.
 */
const makeSlowSite = Effect.gen(function*() {
  const arrivals: Array<{ readonly path: string; readonly at: number }> = []
  let slowAnsweredAt = Number.POSITIVE_INFINITY
  const connections = new Set<Socket>()
  const server = createServer((req, res) => {
    const path = req.url ?? ""
    arrivals.push({ path, at: performance.now() })
    if (path === "/slow") {
      setTimeout(() => {
        slowAnsweredAt = performance.now()
        res.writeHead(200, { "content-type": "text/html" })
        res.end("<!doctype html><title>Slow</title>")
      }, 3_000)
      return
    }
    const sitemap = path === "/sitemap.xml"
    res.writeHead(sitemap ? 200 : 404, { "content-type": sitemap ? "application/xml" : "text/plain" })
    res.end(sitemap ? urlset(`http://127.0.0.1:${port}/s`) : "not found")
  })
  const port = yield* listen(server, connections)
  return { origin: `http://127.0.0.1:${port}`, arrivals, slowAnsweredAt: () => slowAnsweredAt }
})

describe.skipIf(executablePath === undefined)("Mapper with a browser", () => {
  layer(fetcherLayer(echo), { excludeTestServices: true })("and Site limits that hold nothing", (it) => {
    it.effect("maps a Site from its sitemaps and its links, and asks for no redirect's target its rules refuse", () =>
      Effect.scoped(Effect.gen(function*() {
        // Out of the Map's scope, its host: another port, and another Site.
        const elsewhere = yield* makeTextSite({ "/target": linking("/never") })
        const offSite = yield* makeTextSite({ "/sitemap.xml": { status: 200, body: urlset("/never") } })
        const answers: Record<string, TextAnswer> = {}
        const site = yield* makeTextSite(answers)
        Object.assign(answers, {
          "/robots.txt": {
            status: 200,
            body: `User-agent: *\nDisallow: /private\nSitemap: ${site.origin}/maps/pages.xml.gz\n`
          },
          "/maps/pages.xml.gz": {
            status: 200,
            type: "application/gzip",
            body: gzipSync(new TextEncoder().encode(urlset(`${site.origin}/s`, `${site.origin}/private/s`)))
          },
          "/sitemap.xml": redirect(`${offSite.origin.replace("127.0.0.1", "localhost")}/sitemap.xml`),
          "/": linking("/a", "/away", "/private/page"),
          "/a": linking("/b", "/#top"),
          "/away": redirect(`${elsewhere.origin}/target`),
          "/b": linking(),
          "/s": linking()
        })
        const mapper = yield* Mapper.Mapper
        const response = yield* mapper.map(new MapRequest({ url: url(`${site.origin}/`), scope: "host" }))
        assert.deepStrictEqual(
          response.data.urls.map((found) => [found.url, found.foundBy, found.foundIn ?? null]),
          [
            [`${site.origin}/`, "start", null],
            [`${site.origin}/a`, "link", `${site.origin}/`],
            [`${site.origin}/away`, "link", `${site.origin}/`],
            [`${site.origin}/b`, "link", `${site.origin}/a`],
            [`${site.origin}/s`, "sitemap", `${site.origin}/maps/pages.xml.gz`]
          ]
        )
        assert.strictEqual(response.data.ended, "complete")
        assert.deepStrictEqual([response.meta.sitemaps, response.meta.pages], [1, 4])
        assert.isAbove(response.meta.cost.bytes, 0)
        assert.isAbove(response.meta.cost.browserMs, 0)
        // Long enough for a request the browser would have sent to arrive.
        yield* Effect.sleep("1 second")
        assert.deepStrictEqual(pathsOf(elsewhere.received), [])
        assert.deepStrictEqual(pathsOf(offSite.received), [])
        assert.notInclude(pathsOf(site.received), "/private/page")
        assert.notInclude(pathsOf(site.received), "/private/s")
      })))
  })

  layer(fetcherLayer(echo, { siteLimits: { ...unlimited, intervalMs: 1_000 } }), { excludeTestServices: true })(
    "and a Site's requests a second apart",
    (it) => {
      it.effect("keeps its Site's spacing when it ignores robots.txt", () =>
        Effect.scoped(Effect.gen(function*() {
          const site = yield* makeTimedSite(3)
          // When each request took its start among the Site's requests, on the
          // site's clock: the browser takes its own time to send a request
          // once it has started, on macOS up to about 200 ms for a page's first
          // navigation, so arrivals alone can come closer than the interval.
          const starts: Array<number> = []
          const tracer = Tracer.make({
            span(options) {
              const span = Tracer.nativeTracer.span(options)
              if (options.name !== "Politeness.start") return span
              const end = span.end.bind(span)
              span.end = (endTime, exit) => {
                starts.push(performance.now())
                end(endTime, exit)
              }
              return span
            }
          })
          const mapper = yield* Mapper.Mapper
          const response = yield* mapper.map(
            new MapRequest({ url: url(`${site.origin}/`), ignoreRobotsTxt: true, sources: "links" })
          ).pipe(Effect.provideService(Tracer.Tracer, tracer))
          assert.deepStrictEqual(response.data.urls.map((found) => new URL(found.url).pathname), [
            "/",
            "/1",
            "/2",
            "/3"
          ])
          // Robots.txt is ignored, and so not read for links alone.
          const pages = site.arrivals.filter(({ path }) => path !== "/favicon.ico")
          assert.deepStrictEqual(pages.map(({ path }) => path).toSorted(), ["/", "/1", "/2", "/3"])
          assert.strictEqual(starts.length, pages.length)
          for (let index = 0; index < pages.length; index++) {
            // The nth page to reach the site comes after the nth start, so none
            // reaches it before as many requests have started.
            assert.isAtLeast(pages[index]?.at ?? 0, starts[index] ?? Number.POSITIVE_INFINITY, `${index}`)
            // A span ends a moment after the start it times.
            if (index > 0) assert.isAtLeast((starts[index] ?? 0) - (starts[index - 1] ?? 0), 990, `${index}`)
          }
        })), { timeout: 60_000 })
    }
  )

  layer(fetcherLayer(echo, { siteLimits: {} }), { excludeTestServices: true })(
    "and the default per-Site limits",
    (it) => {
      it.effect("starts its Site's requests with no second between them", () =>
        Effect.scoped(Effect.gen(function*() {
          const site = yield* makeTimedSite(3)
          // When each request took its start among the Site's requests.
          const starts: Array<number> = []
          const tracer = Tracer.make({
            span(options) {
              const span = Tracer.nativeTracer.span(options)
              if (options.name !== "Politeness.start") return span
              const end = span.end.bind(span)
              span.end = (endTime, exit) => {
                starts.push(performance.now())
                end(endTime, exit)
              }
              return span
            }
          })
          const mapper = yield* Mapper.Mapper
          const response = yield* mapper.map(
            new MapRequest({ url: url(`${site.origin}/`), ignoreRobotsTxt: true, sources: "links" })
          ).pipe(Effect.provideService(Tracer.Tracer, tracer))
          assert.strictEqual(response.data.urls.length, 4)
          assert.strictEqual(starts.length, 4)
          // Under the former default of a second between starts, none came
          // closer than 990 ms; with no interval, a request starts as soon as
          // the Map asks for it.
          const gaps = starts.slice(1).map((start, index) => start - (starts[index] ?? 0))
          assert.isBelow(Math.min(...gaps), 900, JSON.stringify(gaps))
        })), { timeout: 60_000 })
    }
  )

  layer(fetcherLayer(echo, { siteLimits: { ...unlimited, maxInFlight: 1 } }), { excludeTestServices: true })(
    "and one request of a Site in flight at a time",
    (it) => {
      it.effect(
        "reads a sitemap as one of its Site's requests in flight, after the one in flight has answered",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const site = yield* makeSlowSite
            const fetcher = yield* Fetcher.Fetcher
            const held = yield* Effect.forkChild(
              fetcher.fetch(yield* request({ url: `${site.origin}/slow`, mode: "http", timeoutMs: 30_000 }))
            )
            while (!site.arrivals.some(({ path }) => path === "/slow")) yield* Effect.sleep("50 millis")
            const mapper = yield* Mapper.Mapper
            const response = yield* mapper.map(new MapRequest({ url: url(`${site.origin}/`), sources: "sitemaps" }))
            yield* Fiber.join(held)
            assert.deepStrictEqual(response.data.urls.map((found) => new URL(found.url).pathname), ["/", "/s"])
            const sitemap = site.arrivals.find(({ path }) => path === "/sitemap.xml")?.at ?? 0
            assert.isAtLeast(
              sitemap,
              site.slowAnsweredAt(),
              "the sitemap was asked for while the slow page held its place"
            )
          })),
        { timeout: 60_000 }
      )
    }
  )
})
