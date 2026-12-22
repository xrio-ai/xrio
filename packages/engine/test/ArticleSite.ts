// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Browser } from "@xrio-ai/driver"
import { Context, Effect, Layer, Schema } from "effect"
import { createServer, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import { HttpUrl } from "xrio-contract"
import * as Engine from "../src/Engine.ts"
import type { SiteLimitsSettings } from "../src/Politeness.ts"
import { page as html } from "./BlockSite.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { newStateDirectory } from "./Paths.ts"
import { listen } from "./Servers.ts"

const paragraph = "The river runs from the mountains to the sea, past farms, towns and old stone bridges. "
  .repeat(6)

// About a megabyte of sections, each with a heading, text and a link.
const longArticle = html(
  "<article><h1>About the long river</h1>"
    + Array.from(
      { length: 1_800 },
      (_, index) => `<h2>Reach ${index}</h2><p>${paragraph}<a href="/reach/${index}">Reach ${index}</a></p>`
    ).join("")
    + "</article>"
)

// Shown a second after the click, so that a page read without waiting for
// it, or never clicked, lacks it.
const actsPage = html(
  "<article><h1>About acts</h1><button id=\"reveal\" onclick=\"setTimeout(() => document.querySelector('article')"
    + ".insertAdjacentHTML('beforeend', '<p id=revealed>Shown after the click</p>'), 1000)\">Reveal</button></article>"
)

/**
 * One page request the site received: its Site's host, its path, when it
 * arrived and was answered, and when its connection closed.
 */
interface Visit {
  readonly host: string
  readonly path: string
  readonly arrivedAt: number
  answeredAt: number | undefined
  closedAt: number | undefined
}

/** Answers with `body`, as HTML. */
const answer = (res: ServerResponse, status: number, body: string) => {
  res.writeHead(status, { "content-type": "text/html" })
  res.end(body)
}

/**
 * A local site, which stands in for the web at two Sites, `127.0.0.1` and
 * `localhost`, until the scope closes. `/trace` is the IP echo endpoint;
 * `/article/<name>` an article, answered after `?ms=` milliseconds;
 * `/long` an article of about a megabyte, long enough that reading it holds
 * a thread for hundreds of milliseconds;
 * `/gone` a 404 page; `/stalled` a page that never answers; `/held` a
 * page that never answers the first time it is asked for; `/limited` a
 * 429 whose `Retry-After` asks for `?s=` seconds, answered after `?ms=`
 * milliseconds; `/acts` a page whose button `#reveal`, clicked, shows
 * `#revealed` a second later; `/links?to=` a page that links to each path
 * of its comma-separated list; `/moved/<path>` a redirect to `/<path>`; and
 * `/robots.txt` a file that disallows `/private`. Every request but the
 * echo endpoint's and the favicon's is recorded in `visits`.
 */
export const makeArticleSite = Effect.gen(function*() {
  const visits: Array<Visit> = []
  const connections = new Set<Socket>()
  let held = 0
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://site.test")
    if (url.pathname === "/trace") {
      res.writeHead(200, { "content-type": "text/plain" })
      res.end("ip=93.184.216.34\n")
      return
    }
    if (url.pathname === "/favicon.ico") return answer(res, 404, "")
    const visit: Visit = {
      host: (req.headers.host ?? "").replace(/:\d+$/, ""),
      path: url.pathname,
      arrivedAt: Date.now(),
      answeredAt: undefined,
      closedAt: undefined
    }
    visits.push(visit)
    req.socket.once("close", () => {
      visit.closedAt = Date.now()
    })
    const end = (status: number, body: string) => {
      visit.answeredAt = Date.now()
      answer(res, status, body)
    }
    if (url.pathname === "/stalled" || (url.pathname === "/held" && held++ === 0)) return
    if (url.pathname === "/gone") return end(404, html("<h1>Not found</h1><p>This page is not here any more.</p>"))
    if (url.pathname === "/limited") {
      const refuse = () => {
        visit.answeredAt = Date.now()
        res.writeHead(429, { "content-type": "text/html", "retry-after": url.searchParams.get("s") ?? "1" })
        res.end(html("<h1>Too many requests</h1>"))
      }
      setTimeout(refuse, Number(url.searchParams.get("ms") ?? "0"))
      return
    }
    if (url.pathname === "/long") return end(200, longArticle)
    if (url.pathname === "/acts") return end(200, actsPage)
    if (url.pathname === "/links") {
      const paths = (url.searchParams.get("to") ?? "").split(",").filter((path) => path !== "")
      return end(200, html(`<ul>${paths.map((path) => `<li><a href="${path}">${path}</a></li>`).join("")}</ul>`))
    }
    if (url.pathname.startsWith("/moved/")) {
      visit.answeredAt = Date.now()
      res.writeHead(302, { location: url.pathname.replace(/^\/moved/, "") })
      res.end()
      return
    }
    if (url.pathname === "/robots.txt") {
      visit.answeredAt = Date.now()
      res.writeHead(200, { "content-type": "text/plain" })
      res.end("User-agent: *\nDisallow: /private\n")
      return
    }
    const name = url.pathname.replace(/^\/article\//, "")
    const respond = () => end(200, html(`<article><h1>About ${name}</h1><p>${paragraph}</p></article>`))
    const ms = Number(url.searchParams.get("ms") ?? "0")
    if (ms > 0) setTimeout(respond, ms)
    else respond()
  })
  const port = yield* listen(server, connections)
  return {
    port,
    /** The URL of `path` at the Site `host`. */
    url: (host: "127.0.0.1" | "localhost", path: string) => Schema.decodeSync(HttpUrl)(`http://${host}:${port}${path}`),
    visits
  }
})

/** The local site beside an Engine that `engineLayer` builds. */
export class ArticleSite
  extends Context.Service<ArticleSite, Effect.Success<typeof makeArticleSite>>()("test/ArticleSite")
{}

/** No politeness limits, unless a case asks for some: the cases share their Sites. */
export const unlimited: SiteLimitsSettings = {
  maxInFlight: 1_000,
  intervalMs: 0,
  backoffMs: 0,
  maxBackoffMs: 0
}

/**
 * The Engine on the browser `XRIO_BROWSER_PATH` names, on `stateDirectory`,
 * or else a new state directory, the article site beside it (`ArticleSite`) and its echo
 * endpoint, `siteLimits`, or else none, `concurrency` pages of jobs at
 * once, or else the default, an ended job kept `keepEndedForMs`, or else the
 * default, `contentWorkers` workers reading pages, or else the default, and
 * `minFreeBytes` of free space kept on its disk, or else the default.
 * Its Guard opens loopback, where the local site
 * stands in for the web, and nothing else.
 */
export const engineLayer = (
  options: {
    readonly siteLimits?: SiteLimitsSettings
    readonly concurrency?: number
    readonly keepEndedForMs?: number
    readonly contentWorkers?: number
    readonly stateDirectory?: string
    readonly minFreeBytes?: number
  } = {}
) =>
  Layer.unwrap(Effect.gen(function*() {
    const site = yield* makeArticleSite
    return Layer.merge(
      Engine.layer({
        browser: {
          executablePath: process.env["XRIO_BROWSER_PATH"] ?? "",
          screen: { width: 1920, height: 1080 },
          environment: Browser.environmentFrom(process.env)
        },
        locationDatabase: yield* temporaryFile(maxMindDb([])),
        stateDirectory: options.stateDirectory ?? (yield* newStateDirectory),
        echoEndpoint: site.url("127.0.0.1", "/trace"),
        allow: ["127.0.0.1", "localhost"],
        siteLimits: options.siteLimits ?? unlimited,
        // No request in auto probes http, so that each loads in headless, as these tests read it.
        playbooks: { probeShare: 0 },
        jobs: {
          ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
          ...(options.keepEndedForMs === undefined ? {} : { keepEndedForMs: options.keepEndedForMs })
        },
        ...(options.contentWorkers === undefined ? {} : { contentWorkers: options.contentWorkers }),
        ...(options.minFreeBytes === undefined ? {} : { minFreeBytes: options.minFreeBytes })
      }),
      Layer.succeed(ArticleSite, site)
    )
  })).pipe(Layer.provideMerge(NodeServices.layer))
