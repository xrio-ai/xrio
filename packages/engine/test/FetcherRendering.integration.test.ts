// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { Effect, Logger, References } from "effect"
import { createServer } from "node:http"
import type { Socket } from "node:net"
import * as Fetcher from "../src/Fetcher.ts"
import * as Stopwatch from "../src/Stopwatch.ts"
import { page } from "./BlockSite.ts"
import { executablePath, fetcherLayer, paragraph, request } from "./Fetchers.ts"
import { listen } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// The Fetcher's tests with a browser of how long a page with no wait condition
// and no actions is waited on before it is read: an app that draws its page
// from data it asks for after its load is read once that data has come.

/** How long the app's site takes to answer each request for its data: well past the page's load. */
const dataMs = 2_000 * timeScale

/** The line the Engine logs once it has waited on a page until its network went idle, or its wait's time ran out. */
const idleMessage = "The page's network went idle, or its wait ended, so the attempt judges it again"

/** A box of the app's own beside its main content, with words enough that the page is no empty one without it. */
const sideBox = `<aside><h2>Trending</h2><ol>${
  ["Winter tides", "Harbour lights", "Mountain passes", "River ferries", "Old stone bridges"]
    .map((topic) => `<li>${topic}</li>`).join("")
}</ol><p>Privacy, Terms and Help</p></aside>`

/**
 * A site that stands in for the web's apps: `/app` draws its main content
 * from two requests for data that its script makes as it loads, which the
 * site answers `dataMs` later, so that the page's network goes quiet as
 * Chrome first measures it, at most two connections open for half a second,
 * long before the page is drawn; `/static` is drawn in its own document;
 * `/held` is drawn in its own document too, but holds one request that the
 * site never answers, as a page that keeps a request open does.
 */
const makeAppSite = Effect.gen(function*() {
  const connections = new Set<Socket>()
  const article = `<article><h1>Rivers of Europe</h1><p>${paragraph.repeat(8)}</p></article>`
  const server = createServer((incoming, response) => {
    const { pathname } = new URL(incoming.url ?? "/", "http://127.0.0.1")
    const answer = (body: string, head = "") =>
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(body, head))
    if (pathname === "/app") {
      answer(
        `${sideBox}<main id="main"></main><script>Promise.all([fetch("/data/title"), fetch("/data/posts")].map((asked) => asked.then((answered) => answered.text()))).then(([title, posts]) => { document.title = title; document.getElementById("main").innerHTML = "<article><h1>" + title + "</h1>" + posts + "</article>" })</script>`,
        "<title>Loading</title>"
      )
    } else if (pathname === "/data/title") {
      setTimeout(() => response.writeHead(200, { "content-type": "text/plain" }).end("Rivers of Europe"), dataMs)
    } else if (pathname === "/data/posts") {
      setTimeout(
        () => response.writeHead(200, { "content-type": "text/plain" }).end(`<p>${paragraph.repeat(8)}</p>`),
        dataMs
      )
    } else if (pathname === "/static") {
      answer(`${sideBox}${article}`, "<title>Rivers of Europe</title>")
    } else if (pathname === "/held") {
      answer(`${sideBox}${article}<script>fetch("/never")</script>`, "<title>Rivers of Europe</title>")
    } else if (pathname === "/never") {
      // Never answered: the request stays open until the test's site closes.
    } else response.writeHead(404).end()
  })
  return `http://127.0.0.1:${yield* listen(server, connections)}`
})

/** A Fetch of `url` with the request's defaults, with how long it took and the idle waits it logged. */
const fetchTimed = (url: string) =>
  Effect.gen(function*() {
    const fetcher = yield* Fetcher.Fetcher
    const idleWaits: Array<Readonly<Record<string, unknown>>> = []
    const logger = Logger.make((options) => {
      if (String(options.message) === idleMessage) {
        idleWaits.push({ ...options.fiber.getRef(References.CurrentLogAnnotations) })
      }
    })
    const took = yield* Stopwatch.start
    const result = yield* fetcher.fetch(yield* request({ url, formats: ["markdown", "metadata"] })).pipe(
      Effect.provide(Logger.layer([logger]))
    )
    return { result, tookMs: yield* took, idleWaits }
  })

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), { excludeTestServices: true })(
    "and an app's site",
    (it) => {
      it.effect(
        "reads a page an app draws from data it asks for after its load once that data has come",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/app`)
            assert.deepStrictEqual([meta.verdict, meta.mode, meta.attempts], ["ok", "headless", 1])
            assert.include(data.markdown ?? "", "Rivers of Europe")
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.strictEqual(data.metadata?.title, "Rivers of Europe")
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true])
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect("reads a page drawn in its own document without waiting on it", () =>
        Effect.gen(function*() {
          const origin = yield* makeAppSite
          const { idleWaits, result: { data, meta }, tookMs } = yield* fetchTimed(`${origin}/static`)
          assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
          assert.include(data.markdown ?? "", "Rivers of Europe")
          // Its network is idle as soon as it is quiet, so nothing waits on it.
          assert.deepStrictEqual(idleWaits, [])
          assert.isBelow(tookMs, 5_000 * timeScale)
        }), { timeout: 60_000 * timeScale })

      it.effect(
        "waits on a page whose request stays open no longer than the idle wait's bound",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/held`)
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.include(data.markdown ?? "", "Rivers of Europe")
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [false])
            assert.isBelow(Number(idleWaits[0]?.["waitedMs"]), Fetcher.idleWaitMs + 1_000 * timeScale)
          }),
        { timeout: 60_000 * timeScale }
      )
    }
  )
})
