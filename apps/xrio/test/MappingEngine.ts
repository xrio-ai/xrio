// SPDX-License-Identifier: AGPL-3.0-only
import { Guard, Mapper } from "@xrio-dev/engine"
import { Effect, Layer } from "effect"
import { ActionFailed, Blocked, type FetchRequest, type FetchResponse, type HttpUrl } from "xrio-contract"
import { idleEngine } from "./IdleEngine.ts"

// An Engine whose Maps read Sites a stand-in writes, as their servers would
// answer, so that a Map runs through the routes and the clients without a
// browser or the network. Its Mapper checks hosts with a real Guard, which
// lets through no private destination.

/** A Site whose robots.txt disallows `/private`, whose sitemap lists three pages, and whose start page links to two. */
export const mappedSite = "https://example.com"

/** A Site whose start page the site refuses, and which has no sitemap. */
export const refusedSite = "https://refused.example"

/** A Site whose robots.txt answers with a 503, so that it cannot be read. */
export const unreachableSite = "https://unreachable.example"

/**
 * A Site none of whose files ever comes, its robots.txt among them, so that
 * a Map's time ends while that is still read.
 */
export const hangingSite = "https://hanging.example"

/** Each file of `hangingSite` asked for, in order. */
export const hangingFilesAsked: Array<string> = []

/**
 * A Site whose start page's Fetch fails with an action's error, which a page
 * a Map loads, taking no action, never gives: so that a test can show what
 * the route answers for an error it does not declare.
 */
export const actingSite = "https://acting.example"

/** A Site whose sitemap lists `manyUrls`, and whose start page links to none. */
export const manySite = "https://many.example"

/**
 * The URLs `manySite`'s sitemap lists: 1,000, each about 60 characters,
 * numbered so that the order of their text is the order of their numbers,
 * enough that a list of them is longer than a part of an MCP tool's result.
 */
export const manyUrls = Array.from(
  { length: 1_000 },
  (_, index) => `${manySite}/rivers/${String(index).padStart(4, "0")}/a-river-of-the-north`
)

/** The request id each page's Fetch was given, in order. */
export const pageRequestIds: Array<string | undefined> = []

const encode = (text: string) => new TextEncoder().encode(text)

/** What each Site's server answers, by URL: a file's status and body, or a page's links. */
const files: Readonly<Record<string, { readonly status: number; readonly body: string }>> = {
  [`${mappedSite}/robots.txt`]: { status: 200, body: "User-agent: *\nDisallow: /private\n" },
  [`${mappedSite}/sitemap.xml`]: {
    status: 200,
    body: `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${
      [["/a", "2026-11-30"], ["/b", undefined], ["/private/c", undefined]].map(([path, date]) =>
        `<url><loc>${mappedSite}${path}</loc>${date === undefined ? "" : `<lastmod>${date}</lastmod>`}</url>`
      ).join("")
    }</urlset>`
  },
  [`${unreachableSite}/robots.txt`]: { status: 503, body: "" },
  [`${manySite}/sitemap.xml`]: {
    status: 200,
    body: `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${
      manyUrls.map((url) => `<url><loc>${url}</loc></url>`).join("")
    }</urlset>`
  }
}

const links: Readonly<Record<string, ReadonlyArray<string>>> = {
  [`${mappedSite}/`]: [`${mappedSite}/a`, `${mappedSite}/d`]
}

/** A page's Fetch as the Fetcher answers one, at `url`, its links `pageLinks`. */
const answered = (url: string, pageLinks: ReadonlyArray<string>, requestId: string): FetchResponse => ({
  data: { url, links: [...pageLinks] },
  meta: {
    requestId,
    status: 200,
    verdict: "ok",
    mode: "headless",
    session: { id: "session-1", os: "windows" },
    cached: false,
    attempts: 1,
    timingsMs: { total: 100 },
    cost: { bytes: 1_000, browserMs: 10 }
  }
})

/**
 * The Fetcher's part a Map uses, answering from the Sites above, and 404 or a
 * page with no links for any other URL; a file of `hangingSite` never.
 */
const fetcher: Mapper.MapFetcher = {
  fetch: (request: FetchRequest, options) => {
    pageRequestIds.push(options?.requestId)
    const { origin } = new URL(request.url)
    if (origin === refusedSite) {
      return Effect.fail(
        new Blocked({ message: "The site refused the page", verdict: "captcha", status: 403, attempts: 1 })
      )
    }
    if (origin === actingSite) return Effect.fail(new ActionFailed({ message: "The action failed", index: 0 }))
    return Effect.succeed(answered(request.url, links[request.url] ?? [], options?.requestId ?? ""))
  },
  fetchFile: (url: HttpUrl, options) =>
    new URL(url).origin === hangingSite
      ? Effect.andThen(Effect.sync(() => hangingFilesAsked.push(url)), Effect.never)
      : Effect.sync(() => {
        options.countCost?.({ bytes: 100, browserMs: 1 })
        const file = files[url]
        return file === undefined
          ? { url, status: 404, body: new Uint8Array(0), whole: true }
          : { url, status: file.status, body: file.status === 200 ? encode(file.body) : new Uint8Array(0), whole: true }
      })
}

/** The Engine with a Mapper over `fetcher` in place of its own, which would need a browser and the network. */
export const mappingEngine: typeof idleEngine = Layer.merge(
  idleEngine,
  Layer.effect(Mapper.Mapper, Effect.flatMap(Guard.make({ allow: [] }), (guard) => Mapper.make(fetcher, guard)))
)
