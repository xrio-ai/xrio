// SPDX-License-Identifier: AGPL-3.0-only
import { Page } from "@xrio-ai/driver"
import { Context, Effect, Exit, Layer, Schema, Scope } from "effect"
import { randomUUID } from "node:crypto"
import {
  type Cost,
  FailureMeta,
  FetchRequest,
  HttpUrl,
  InvalidRequest,
  type MapEnd,
  type MapFoundBy,
  type MapRequest,
  type MapResponse,
  type MapUrl
} from "xrio-contract"
import * as Costs from "./Cost.ts"
import * as Discovery from "./Discovery.ts"
import { Fetcher, type FetchError } from "./Fetcher.ts"
import { checkTarget, Guard } from "./Guard.ts"
import * as Monotonic from "./Monotonic.ts"
import * as RobotsTxt from "./RobotsTxt.ts"
import * as RobotsTxts from "./RobotsTxts.ts"
import * as Site from "./Site.ts"
import * as Sitemap from "./Sitemap.ts"
import * as TimeLimit from "./TimeLimit.ts"

/**
 * The most pages a Map loads at once: 4, twice a Site's places in flight by
 * default, so that a Site whose limits allow more has its places filled.
 * Each page still waits for its turn among its Site's requests, so the
 * politeness limits hold however many wait; each that waits holds a
 * Session.
 */
export const pagesAtOnce = 4

/**
 * The most sitemaps a Map reads: 1,000, a sitemap index among them,
 * `/sitemap.xml` and those robots.txt names included. A sitemap index names
 * up to 50,000; past this bound the rest are left out, so that the URLs of
 * the sitemaps a Map still has to read are at most 1,000 of at most
 * `Discovery.maxUrlLength` characters each, whatever an index names. Only a
 * sitemap a Map may read (`judgeSitemap`'s first checks) counts.
 */
export const maxSitemaps = 1_000

/**
 * The most sitemap indexes in a row a Map follows: 2. A sitemap robots.txt
 * names, or `/sitemap.xml`, is read; when it is an index, the sitemaps it
 * names are read; and when one of those is an index too, which sitemaps.org
 * does not allow, its sitemaps are read, but an index among them is not
 * followed. One index inside another is read rather than left out, as a
 * reader that holds to the protocol would leave it, since its sitemaps are
 * a Site's own; the bound keeps a chain of them from going on.
 */
export const maxIndexesInRow = 2

/** The least time a page's Fetch can be given (`FetchRequest.timeoutMs`). */
const minPageTimeMs = 1_000

/** The most redirects a Map follows in a row to read a sitemap: five, as a robots.txt's read follows. */
export const maxSitemapRedirects = RobotsTxts.maxRedirects

/** How to run a Map. */
export interface MapOptions {
  /** The request's id, a new one if not given: in `meta`, and on every log line and span of its pages' Fetches. */
  readonly requestId?: string
}

/** The errors a Map can end with. */
export type MapError = InvalidRequest | RobotsTxts.RobotsTxtUnreachable | FetchError

/** Maps Sites. */
export class Mapper extends Context.Service<Mapper, {
  /**
   * Maps the Site of `request.url`: finds the URLs the request's rules take
   * (`Discovery`), from the Site's sitemaps and the links of its pages, as
   * `request.sources` says, and gives them without the pages' content, each
   * once by its key (`Discovery.keyOf`), in the order of their text, with
   * how and where it was found first, and the date a sitemap gives it, until
   * nothing is left to read, it has `request.limit` URLs, or its time ends,
   * which `data.ended` says. Its time counts from its first step, a reading
   * of the monotonic clock, and the work its time stops finishes closing
   * what it opened once the Map has answered, with the URLs found by then.
   *
   * A start URL whose host the Guard refuses fails the Map with
   * `ForbiddenTarget` before anything is read, as a Fetch of it fails, and
   * not as a robots.txt that cannot be read, which a caller would ask again.
   * A start URL's query is the caller's text: when it has one, its page's
   * Fetch names its origin alone and is not traced
   * (`FetchOptions.urlHoldsCallerText`), so that a site that writes the query
   * into where it sends the page, as into a path, puts none of it in a log
   * line or a span. Any other page's URL is the site's text, named as a
   * Fetch names one, without its query.
   *
   * The start URL is listed when the rules take it, and, unless the request
   * reads sitemaps alone, its page is loaded first, whether or not the
   * include and exclude rules take it, as `Discovery.judgeStart` says. Its
   * origin's robots.txt is read first, unless the request ignores it: the
   * Map fails with `RobotsTxtUnreachable` while it cannot be read, as RFC
   * 9309 has a crawler load nothing of the origin then. A start page whose
   * Fetch fails, but for a redirect the rules refuse, fails the Map with its
   * error once its sitemaps are read, unless they gave a URL; any other
   * page's failure leaves its links unread. The start page's own redirects,
   * those that answer a request for the start URL or for a URL they led to,
   * however it was made, are judged as the start URL is
   * (`Discovery.judgeStartRedirect`), by their Site and robots.txt alone, so
   * that a start URL that leads to its Site's page, as from `/` to `/en/` or
   * from the bare host to `www`, is read whatever the scope and the include
   * and exclude rules say. Where the start page's Fetch ended decides the
   * rest. Ended at a URL of that chain, the start URL itself among them, that
   * URL stands in the start's place: it is judged again as the start URL is,
   * since its origin's robots.txt may have been read again since its
   * redirects were judged, and the Map goes on as one that starts there
   * (`Discovery.Rules.startingAt`), its scope and sitemaps read from there;
   * the page is listed there where the rules take it, found by `redirect`,
   * and read for its links whatever they say. Ended elsewhere, by a
   * navigation of the page's own, as by script, the Map goes on by the rules
   * from where the chain last led, by which each redirect after that
   * navigation is judged, and the page is judged at its final URL as a URL
   * found at depth 0. Two stated limits: a Fetch whose failed attempt's chain
   * led somewhere, and whose retry then went elsewhere by itself with no
   * redirect, goes on by the rules from where the failed attempt led, since a
   * redirect's judge is not told which attempt it is of; and a start page
   * whose Fetch is refused a redirect or fails was not read, so nothing
   * stands in its place, and the sitemaps are read from the request's start
   * URL, wherever its chain had led.
   *
   * Then the sitemaps, unless the request reads links alone: `/sitemap.xml`
   * of the origin of the start the Map goes on from, as above, and the
   * sitemaps it names, then those its robots.txt names, so that a robots.txt
   * slow to come keeps none of the first from being read, one at a time, each
   * queued once by its key, a name in robots.txt measured as written, and
   * read once by where its redirects led, though a redirect may lead to one
   * asked for already; at most `maxSitemaps`, through `maxIndexesInRow`
   * indexes in a row. A stated limit: a sitemap is read once, so an index
   * first reached at that bound, whose sitemaps are left unread, is not read
   * again when a shorter way to it is found later. A sitemap is read only on
   * the start URL's Site, and, unless the request ignores it, where its
   * origin's robots.txt allows it, and each of its redirects is judged so
   * before it is followed. It is read as one of its Site's requests in
   * flight, under its politeness limits, as `Sitemap.read` reads one, of at
   * most `Sitemap.maxBytes`, its parsing stopped once the Map's time is over,
   * within a step the parser cannot interrupt, as its stated limit says, and
   * each URL it lists is judged as a link from the start URL.
   *
   * Then the pages, a depth at a time, at most `pagesAtOnce` at once, each
   * loaded live, in a Fetch of its `links` Format alone that the cache
   * neither answers nor keeps, under its Site's politeness limits and the
   * Retry Rules by default: those the start page links to and the sitemaps
   * list, then those they link to, and so on. A page is loaded when it is
   * listed and the URLs it links to are no deeper than `request.maxDepth`,
   * once its rules are read again, robots.txt among them, which a URL they
   * no longer take leaves unlisted and unloaded. Each URL listed is loaded
   * as a page of its own at most once, though a redirect may lead to one
   * asked for already, and each page's links are read once, wherever a
   * redirect led, and only while the rules take that page. Each redirect
   * of a page's document is judged by the rules at the page's depth before
   * it is followed (`Fetcher.RedirectOptions`), so that a target the rules
   * refuse is never requested, and the page's links are left unread. A page
   * the browser goes to by itself, as by script, is judged at its final
   * URL: refused, its links are left unread; taken, it is listed as where
   * its page redirected, found in the URL that redirected to it, or, when no
   * redirect led to it, the last URL its page asked for.
   *
   * A URL whose origin's robots.txt cannot be read is left out, as one it
   * disallows is, and a page or sitemap redirected there is not followed.
   * When an origin's robots.txt is read again, as after the Map let go of it,
   * a URL of the origin listed already that it now disallows is unlisted,
   * whatever ended the Map, and once its time is over the rest of the
   * origin's URLs are unlisted without being matched, so that no URL is given
   * that the file as last read disallows: a file read again once the time is
   * over, or whose matching the time ends, so leaves out URLs of its origin
   * that it allows, all of them when it is read after the time is over and
   * before the Map answers; and a page is judged again after its Fetch, so
   * that its links are read only while the file as last read allows it. Two
   * stated limits: a file read again that cannot be read leaves in their
   * places the URLs of its origin listed while it could be read, and nothing
   * more of the origin is loaded then; and a page judged just before its
   * Fetch is requested though the file, read again while the Fetch waits for
   * its Session and its Site's turn, disallows it, since nothing judges it
   * again before its first request, though its links are left unread and it
   * is unlisted. A URL unlisted still counts toward `request.limit`, so that
   * a Map that ends at its limit may give fewer URLs, and so that what it
   * keeps of the URLs it listed, they, their keys by origin and the keys of
   * the pages it asked for and read, is bounded by `request.limit` URLs of at
   * most `Discovery.maxUrlLength` characters each. Once it has its limit, it
   * lists and dates nothing more, and unlists only as a robots.txt read then
   * does, what it disallows and, once the time is over too, what it has not
   * matched, and says so whatever then ends it. A Map holds that, the
   * sitemaps still to read and those read, at most `maxSitemaps` URLs, one
   * sitemap's body and entries, and the links of at most `pagesAtOnce` pages
   * at once.
   *
   * Its `meta.cost` counts every page's Fetch and every read of a sitemap or
   * a robots.txt that ended before the Map answered, one that failed or was
   * refused a redirect included. A read or a Fetch its time or its limit
   * stopped, which finishes stopping after the Map has answered, is not
   * counted.
   */
  readonly map: (request: MapRequest, options?: MapOptions) => Effect.Effect<MapResponse, MapError>
}>()("xrio/engine/Mapper") {}

/** What a Map's reading of a page or a sitemap needs of the Fetcher. */
export type MapFetcher = Pick<Fetcher["Service"], "fetch" | "fetchFile">

/** What a Map needs of the Guard: its check of the start URL's host. */
export type MapGuard = Pick<Guard["Service"], "checkHost">

/** Why a Map takes no URL: the rules' judgment, or `Unreachable` when its origin's robots.txt cannot be read. */
const NotTaken = Schema.Literals([
  "TooLong",
  "OutOfScope",
  "TooDeep",
  "Excluded",
  "NotIncluded",
  "Disallowed",
  "Unreachable"
])
type NotTaken = typeof NotTaken.Type

/**
 * A redirect the Map's rules refuse, and why, with the `meta` of the page's
 * Fetch it ended, once one of its attempts began, for the Map's cost.
 */
class RedirectNotTaken extends Schema.TaggedError<RedirectNotTaken>()("RedirectNotTaken", {
  judgment: NotTaken,
  meta: Schema.optionalKey(FailureMeta)
}) {
  /** This refusal with the `meta` of the Fetch it ended (`Fetcher.RedirectRefusal`). */
  withMeta(meta: FailureMeta) {
    return new RedirectNotTaken({ judgment: this.judgment, meta })
  }
}

/** A Map has found its `limit` URLs. */
class LimitReached extends Schema.TaggedError<LimitReached>()("LimitReached", {}) {}

/** A Map's time ran out. */
class OutOfTime extends Schema.TaggedError<OutOfTime>()("OutOfTime", {}) {}

const isHttpUrl = Schema.is(HttpUrl)

/** `text`, a URL as a site wrote it, as an `HttpUrl`, or none when it is no http or https URL without credentials. */
const httpUrlOf = (text: string): HttpUrl | undefined => {
  const href = URL.parse(text)?.href
  return href !== undefined && isHttpUrl(href) ? href : undefined
}

/**
 * `text`, a URL as a site wrote it, as `httpUrlOf` reads it, or none when it
 * is past `Discovery.maxUrlLength` as written: measured before it is parsed,
 * since parsing could shorten it, and parsing one past the bound costs the
 * time the bound is there to spare.
 */
const boundedHttpUrlOf = (text: string): HttpUrl | undefined =>
  text.length > Discovery.maxUrlLength ? undefined : httpUrlOf(text)

/** `url`'s key, as an `HttpUrl`, or none past `Discovery.maxUrlLength`. */
const keyUrlOf = (url: HttpUrl): HttpUrl | undefined => {
  const key = Discovery.keyOf(url)
  return key === undefined ? undefined : HttpUrl.make(key)
}

/**
 * The origin of `key`, a URL's key, read from its text without parsing it: a
 * key is an http or https URL as the URL parser writes it, with no user
 * info, so its origin is all before the first `/` after its `//`, as
 * `URL.origin` writes it.
 */
export const originOf = (key: HttpUrl): string => key.slice(0, key.indexOf("/", key.indexOf("//") + 2))

/**
 * The rules and discovery from where a Map's start page's redirects last led
 * (`Discovery.Rules.startingAt`).
 */
interface Landed {
  readonly rules: Discovery.Rules
  readonly discovery: Discovery.Discovery
}

/** A URL a Map has listed, by its key, at the depth it was found. */
interface Listed {
  readonly url: HttpUrl
  readonly depth: number
}

/** A sitemap a Map is to read, by its key, after `indexes` sitemap indexes in a row. */
interface SitemapToRead {
  readonly url: HttpUrl
  readonly indexes: number
}

/**
 * One Map as it runs: what it finds goes into `entries`, and what it reads
 * into its counts, as each is found, so that a Map its time ends answers
 * with what was found by then.
 */
interface MapRun {
  readonly request: MapRequest
  readonly rules: Discovery.Rules
  readonly requestId: string
  readonly deadline: Monotonic.Moment
  /** The URLs listed, by their keys. */
  readonly entries: Map<string, MapUrl>
  /** What its pages' Fetches and its sitemaps' reads cost together, a sum kept as each ends. */
  cost: Cost
  sitemaps: number
  pages: number
  /** How many URLs it has listed, one unlisted since included, which `request.limit` bounds. */
  listed: number
  /**
   * Whether it has listed `request.limit` URLs, after which it lists and dates nothing more, and unlists only as a
   * robots.txt read then does (`robotsTxtRead`).
   */
  limitReached: boolean
  /** Whether a sitemap listed a URL the rules take, whatever found it first. */
  fromSitemaps: boolean
  /** What it does with an origin's robots.txt as each is read: nothing until it runs, which gives its own. */
  robotsTxtRead: (origin: string, robots: RobotsTxt.RobotsTxt) => void
}

/**
 * The Mapper over `fetcher`, its start URLs' hosts checked by `guard`. A
 * Map's work that its time stops finishes closing what it opened in the
 * scope it is made in, once the Map has answered, so that the scope's close
 * waits for it.
 */
export const make = Effect.fn("Mapper.make")(function*(fetcher: MapFetcher, guard: MapGuard) {
  const stopped = yield* Effect.scope

  /**
   * Runs `mapRun` as `Mapper.map` says, reading robots.txt through
   * `robotsTxts`, whose reads it is told of, within `limit`, which its caller
   * holds it to.
   */
  const run = Effect.fn("Mapper.run")(function*(
    mapRun: MapRun,
    robotsTxts: RobotsTxts.RobotsTxts,
    limit: TimeLimit.TimeLimit
  ) {
    const { request, entries } = mapRun
    // The rules and their discovery: the start URL's, then, once the start page has loaded, those from the URL that
    // stands in its place, or, when its Fetch ended elsewhere, from where its redirects last led
    // (`Discovery.Rules.startingAt`), so that the Map goes on as one that starts there. They change at most once, as
    // the start page's load ends, before the sitemaps and the other pages, and keep `obeysRobotsTxt` and the Site:
    // every judgment after that load is by the rules from there.
    let rules = mapRun.rules
    let discovery = Discovery.make(rules, robotsTxts)
    // The start URL the request gives, which the rules' `start` is until the start page moves.
    const requestStart = rules.start
    // Its key, which `Discovery.rulesOf` has found to exist.
    const startKey = keyUrlOf(requestStart) ?? requestStart
    // A start URL's query is the caller's text, which a site can write into where it sends the page, as its path.
    const startHoldsCallerText = new URL(requestStart).search !== ""
    const readsLinks = request.sources !== "sitemaps"
    // The keys of the URLs asked for as pages, and of the pages whose links were read.
    const asked = new Set<string>()
    const linksRead = new Set<string>()
    // The keys of the URLs listed, by their origins, so that a robots.txt read is matched against its origin's alone.
    const listedByOrigin = new Map<string, Set<HttpUrl>>()

    /** Counts `cost`, of a page's Fetch or a sitemap's read, into the Map's. */
    const countCost = (cost: Cost) => {
      mapRun.cost = Costs.total([mapRun.cost, cost])
    }

    /** Whether the URLs a page `depth` links from the start URL links to are taken, so that it is worth loading. */
    const loadable = (depth: number) => readsLinks && (request.maxDepth === undefined || depth < request.maxDepth)

    /**
     * The rules' judgment of `url`, found `depth` links from the start URL,
     * by the Map's discovery unless `by` is given, with a robots.txt that
     * cannot be read as `Unreachable`.
     */
    const judged = (url: HttpUrl, depth: number, by: Discovery.Discovery = discovery) =>
      by.judge(url, depth).pipe(
        Effect.catchTag("RobotsTxtUnreachable", () => Effect.succeed<NotTaken>("Unreachable"))
      )

    /** The rules' judgment of a redirect of the start page to `target` (`Discovery.judgeStartRedirect`), as `judged` gives one. */
    const judgedStartRedirect = (target: HttpUrl) =>
      discovery.judgeStartRedirect(target).pipe(
        Effect.catchTag("RobotsTxtUnreachable", () => Effect.succeed<NotTaken>("Unreachable"))
      )

    /**
     * Whether the Map may still list, date, or unlist by a judgment of its own: neither its time is over nor its
     * limit reached. A robots.txt read unlists whatever these say, as `robotsTxtRead` says.
     */
    const mayChange = () => !limit.isOver() && !mapRun.limitReached

    /** Gives the URL listed by `key` a sitemap's `lastModified`, when it has none and the Map may still change. */
    const addLastModified = (key: string, lastModified: string | undefined) => {
      const known = entries.get(key)
      if (known === undefined || lastModified === undefined || known.lastModified !== undefined) return
      if (mayChange()) entries.set(key, { ...known, lastModified })
    }

    /** Lists `entry` by its URL, its key, under its origin too. */
    const setEntry = (entry: MapUrl) => {
      entries.set(entry.url, entry)
      const origin = originOf(entry.url)
      const keys = listedByOrigin.get(origin)
      if (keys === undefined) listedByOrigin.set(origin, new Set([entry.url]))
      else keys.add(entry.url)
    }

    /** Unlists the URL listed by `key`, whatever the Map's time or limit. */
    const remove = (key: HttpUrl) => {
      if (!entries.delete(key)) return
      const origin = originOf(key)
      const keys = listedByOrigin.get(origin)
      keys?.delete(key)
      if (keys?.size === 0) listedByOrigin.delete(origin)
    }

    /** Unlists the URL listed by `key`, when the Map may still change. */
    const unlist = (key: HttpUrl) => {
      if (mayChange()) remove(key)
    }

    /**
     * Unlists each URL of `origin` listed already that `robots`, its robots.txt
     * as just read, disallows, unless the request ignores robots.txt, so that
     * no URL is given that the file last read for it disallows, its limit
     * reached or not. Every read is checked, and nothing kept of which origins
     * were read: a first read finds none of its origin's URLs listed, since a
     * URL is listed only once its origin's robots.txt has been read. Only the
     * origin's own keys are matched, and the time is asked before each: once
     * the Map's time is over, the rest are unlisted without being matched, a
     * step for each that `request.limit` bounds, so that matching them holds
     * no answer past its time and none it has not matched is given.
     *
     * A stated limit: a file read again that cannot be read is not told
     * here, so the URLs of its origin listed while it could be read keep
     * their places; nothing more of the origin is loaded while it cannot be
     * read, as RFC 9309 has it.
     */
    mapRun.robotsTxtRead = (origin, robots) => {
      if (!rules.obeysRobotsTxt) return
      for (const key of listedByOrigin.get(origin) ?? []) {
        if (limit.isOver() || !RobotsTxt.allows(robots, new URL(key))) remove(key)
      }
    }

    /** Succeeds while fewer than `request.limit` URLs are listed, and fails with `LimitReached` after, which it marks. */
    const belowLimit = () => {
      if (mapRun.listed < request.limit) return Effect.succeed(true)
      mapRun.limitReached = true
      return Effect.fail(new LimitReached())
    }

    /**
     * Lists `entry` by its URL, its key, unless the Map may no longer change
     * or it is listed already, and fails with `LimitReached` once that makes
     * `request.limit` URLs listed, all in one step, so that no other listing
     * comes between the count and the entry. Whether it listed it.
     */
    const add = (entry: MapUrl) =>
      Effect.suspend(() => {
        if (!mayChange() || entries.has(entry.url)) return Effect.succeed(false)
        if (mapRun.listed >= request.limit) return belowLimit()
        setEntry(entry)
        mapRun.listed++
        return belowLimit()
      })

    /**
     * Lists `url`, found `depth` links from the start URL, as `foundBy` in
     * `foundIn`, when the rules take it and it is not listed yet: by its key,
     * which it gives, or none. A URL whose origin's robots.txt cannot be read
     * is not taken. A URL listed already keeps how it was found first, and
     * takes `lastModified`, a sitemap's, when it has none, so that a sitemap
     * gives its date whatever found the URL first. A sitemap's entry is judged
     * at its own depth though its URL is listed already, so that it dates the
     * URL, and counts as a sitemap's finding, only where the rules take it.
     * Fails with `LimitReached` once `request.limit` URLs are listed. Once the
     * Map's time is over, lists nothing more.
     */
    const list = Effect.fn("Mapper.list")(function*(
      url: HttpUrl,
      depth: number,
      foundBy: Exclude<MapFoundBy, "start">,
      foundIn: HttpUrl,
      lastModified?: string
    ) {
      const key = keyUrlOf(url)
      if (key === undefined || (foundBy !== "sitemap" && entries.has(key))) return undefined
      if ((yield* judged(url, depth)) !== "Load") return undefined
      const entry = { url: key, foundBy, foundIn, ...(lastModified === undefined ? {} : { lastModified }) }
      // Listed by `add` only when no other listing has come between, as during the judgment.
      const added = yield* add(entry)
      if (!added) addLastModified(key, lastModified)
      if (foundBy === "sitemap" && entries.has(key)) mapRun.fromSitemaps = true
      return added ? key : undefined
    })

    /** The Map's time left, in whole milliseconds, at least `least`. */
    const timeLeftMs = (least: number) =>
      Effect.map(Monotonic.nowExact, (now) => Math.max(least, Math.ceil(mapRun.deadline - now)))

    /**
     * The listed page `url`, `depth` links from the start URL, fetched live
     * for its links, each redirect of its document judged by the rules at its
     * depth, but for the start page's, which are judged as the start URL is,
     * with the last redirect taken, the URL it came from and where it led,
     * and, for the start page, the keys of its chain, `startChain`, and the
     * rules from where its redirects last led, `landed`, by which any other
     * redirect of its Fetch is judged; or how it failed: a redirect the rules
     * refused, or the Fetch's error. A redirect is the start page's when it
     * answers a request for the start URL, or for a target of its chain
     * taken, however the request was made, as by a retry or a reload: it is
     * that URL's own redirect. Any other, as of a document the page went to
     * by itself, is a found URL's. A defect of the Fetch is the Map's.
     */
    const fetchPage = Effect.fn("Mapper.fetchPage")(function*(url: HttpUrl, depth: number) {
      let redirect: { readonly from: string; readonly target: HttpUrl } | undefined
      // The keys of the start page's chain: its URL and the targets of its redirects taken.
      const startChain = new Set<string>(depth === 0 ? [url] : [])
      let landed: Landed | undefined
      const fetched = yield* fetcher.fetch(
        // At least the least time a Fetch takes, which the Map's own time cuts short.
        // Without the refused page: a Map takes no option for it, and its error says only that its start page was
        // refused, as it did before a Fetch carried the page by default.
        new FetchRequest({
          url,
          formats: ["links"],
          maxAgeMs: 0,
          timeoutMs: yield* timeLeftMs(minPageTimeMs),
          blockedPage: false
        }),
        {
          requestId: mapRun.requestId,
          // The start page's Fetch names its origin alone and is not traced, as a Search's results page's is.
          ...(url === startKey && startHoldsCallerText ? { urlHoldsCallerText: true } : {}),
          judgeRedirect: (target: HttpUrl, from: string) => {
            // One past the bound is of no chain.
            const fromUrl = boundedHttpUrlOf(from)
            const fromKey = fromUrl === undefined ? undefined : keyUrlOf(fromUrl)
            const ofStart = fromKey !== undefined && startChain.has(fromKey)
            const judging = ofStart ? judgedStartRedirect(target) : judged(target, depth, landed?.discovery)
            return Effect.flatMap(judging, (judgment) => {
              if (judgment !== "Load") return Effect.fail(new RedirectNotTaken({ judgment }))
              redirect = { from, target }
              const key = keyUrlOf(target)
              if (ofStart && key !== undefined) {
                startChain.add(key)
                const moved = rules.startingAt(target)
                landed = { rules: moved, discovery: Discovery.make(moved, robotsTxts) }
              }
              return Effect.void
            })
          }
        }
      ).pipe(
        Effect.map((response) => ({ _tag: "Fetched" as const, response })),
        // Its failures alone: a defect is the Map's.
        Effect.catch((error) => Effect.succeed({ _tag: "Failed" as const, error }))
      )
      if (fetched._tag === "Failed") {
        const { error } = fetched
        if ("meta" in error && error.meta !== undefined) countCost(error.meta.cost)
        if (error instanceof RedirectNotTaken) return { _tag: "Refused" as const, judgment: error.judgment }
        return { _tag: "Failed" as const, error }
      }
      mapRun.pages++
      countCost(fetched.response.meta.cost)
      return { ...fetched, redirect, startChain, landed }
    })

    /**
     * Loads the listed page `url`, `depth` links from the start URL, unless it
     * was asked for already or its links were read where a redirect led, and
     * lists where it redirected and the URLs it links to, adding those worth
     * loading to `next`. A page past the start URL is judged again first,
     * since its origin's robots.txt may have been read again since it was
     * listed, and every page once more after its Fetch, wherever it ended,
     * since the file may have been read again while it was fetched: one the
     * rules no longer take is unlisted, and neither loaded nor read for its
     * links; one whose origin's robots.txt can no longer be read keeps its
     * place and is neither, as `robotsTxtRead`'s stated limit says. A stated
     * limit: the Fetch is not judged again before its first request, so a
     * file read again while it waits for its Session and its Site's turn,
     * which disallows the page, does not stop that request. Gives the
     * start page's failure, its Fetch's error, which the Map ends with unless
     * its sitemaps give a URL; any other page's leaves its links unread.
     */
    const loadPage = Effect.fn("Mapper.loadPage")(function*(url: HttpUrl, depth: number, next: Array<Listed>) {
      if (asked.has(url) || linksRead.has(url)) return undefined
      asked.add(url)
      if (depth > 0) {
        const judgment = yield* judged(url, depth)
        if (judgment !== "Load") {
          if (judgment !== "Unreachable") unlist(url)
          yield* Effect.logDebug("A page the rules no longer take is not loaded").pipe(
            Effect.annotateLogs({ depth, judgment })
          )
          return undefined
        }
      }
      const page = yield* fetchPage(url, depth)
      if (page._tag === "Refused") {
        yield* Effect.logDebug("A page redirected where the Map's rules do not go; its links are unread").pipe(
          Effect.annotateLogs({ depth, judgment: page.judgment })
        )
        return undefined
      }
      if (page._tag === "Failed") {
        yield* Effect.logDebug("A page's Fetch failed; its links are unread").pipe(
          Effect.annotateLogs({ depth, error: page.error._tag })
        )
        return depth === 0 ? page.error : undefined
      }
      const { landed, redirect, response, startChain } = page
      // The page's own URL, after its redirects and any page it went to by itself.
      const final = httpUrlOf(response.data.url)
      const finalKey = final === undefined ? undefined : keyUrlOf(final)
      if (final === undefined || finalKey === undefined) return undefined
      // Where the start page's Fetch ended decides. Ended at a URL of its chain, the start URL among them, that URL
      // stands in the start's place, judged again as the start URL is, against the start URL's Site, since its
      // origin's robots.txt may have been read again since its redirects were judged, and the Map goes on as one that
      // starts there. Ended elsewhere, by a navigation of the page's own, the Map goes on by the rules from where its
      // redirects last led, and the page is judged below as a URL found at its depth.
      const standsInStart = startChain.has(finalKey)
      if (standsInStart) {
        const judgment = yield* judgedStartRedirect(final)
        if (judgment !== "Load") {
          if (judgment !== "Unreachable") unlist(finalKey)
          return undefined
        }
        if (finalKey !== url) {
          rules = rules.startingAt(final)
          discovery = Discovery.make(rules, robotsTxts)
        }
      } else if (landed !== undefined) {
        rules = landed.rules
        discovery = landed.discovery
      }
      if (finalKey !== url) {
        // The URL that redirected to it, or, when no redirect led there, the last one the page asked for.
        const byRedirect = redirect !== undefined && keyUrlOf(redirect.target) === finalKey
        const from = byRedirect ? boundedHttpUrlOf(redirect.from) : redirect?.target ?? url
        yield* list(final, depth, "redirect", (from === undefined ? undefined : keyUrlOf(from)) ?? url)
      }
      // Judged again whatever its final URL, though judged before its Fetch or listed before, since its origin's
      // robots.txt may have been read again since; the start page where it stands in the start's place, above.
      const judgment = standsInStart ? "Load" : yield* judged(final, depth)
      if (judgment !== "Load") {
        if (judgment !== "Unreachable") unlist(finalKey)
        return undefined
      }
      // A page that moved is read for its links where the rules list it; the start page wherever it stands.
      if (finalKey !== url && !standsInStart && !entries.has(finalKey)) return undefined
      if (linksRead.has(finalKey)) return undefined
      linksRead.add(finalKey)
      for (const link of response.data.links ?? []) {
        const found = httpUrlOf(link)
        if (found === undefined) continue
        const listed = yield* list(found, depth + 1, "link", finalKey)
        if (listed !== undefined && loadable(depth + 1)) next.push({ url: listed, depth: depth + 1 })
      }
      return undefined
    })

    /**
     * Whether a sitemap may be asked for at `url`, as `mayRead` says, and,
     * unless the request ignores robots.txt, where its origin's robots.txt
     * allows it. Fails with `RedirectNotTaken` where not, so that a redirect
     * there is not followed either.
     */
    const judgeSitemap = Effect.fn("Mapper.judgeSitemap")(function*(url: HttpUrl) {
      const judgment: NotTaken | "Load" = Discovery.keyOf(url) === undefined
        ? "TooLong"
        : !mayRead(url)
        ? "OutOfScope"
        : !rules.obeysRobotsTxt
        ? "Load"
        : yield* robotsTxts.allows(url).pipe(
          Effect.map((allowed) => allowed ? "Load" as const : "Disallowed" as const),
          Effect.catchTag("RobotsTxtUnreachable", () => Effect.succeed("Unreachable" as const))
        )
      return judgment === "Load" ? undefined : yield* new RedirectNotTaken({ judgment })
    })

    /**
     * Whether a sitemap at `url` may be read for its length and its Site:
     * within `Discovery.maxUrlLength`, on the start URL's Site.
     */
    const mayRead = (url: HttpUrl) => Discovery.keyOf(url) !== undefined && Site.of(url) === Site.of(requestStart)

    /**
     * Reads `sitemap` and lists the URLs it lists, adding those worth loading
     * to `next`, or, for an index, queues the sitemaps it names through
     * `queue`, unless a sitemap where its redirects led has been read
     * already (`read`). One that cannot be read is left out. A defect is the
     * Map's.
     */
    const readSitemap = Effect.fn("Mapper.readSitemap")(function*(
      sitemap: SitemapToRead,
      queue: (url: HttpUrl, indexes: number) => void,
      read: Set<string>,
      next: Array<Listed>
    ) {
      const fetched = yield* judgeSitemap(sitemap.url).pipe(
        Effect.andThen(timeLeftMs(1)),
        Effect.flatMap((timeoutMs) =>
          fetcher.fetchFile(sitemap.url, {
            maxBytes: Page.BodyBytes.make(Sitemap.maxBytes),
            maxRedirects: maxSitemapRedirects,
            timeoutMs,
            // A file read for itself, which no page's redirect judge waits for, so it takes its place.
            place: "InFlight",
            countCost,
            judgeRedirect: judgeSitemap
          })
        ),
        Effect.map((file) => ({ _tag: "Read" as const, file })),
        // Its failures alone: a defect is the Map's.
        Effect.catch((error) => Effect.succeed({ _tag: "NotRead" as const, error }))
      )
      if (fetched._tag === "NotRead") {
        const { error } = fetched
        yield* Effect.logDebug("A sitemap was not read").pipe(
          Effect.annotateLogs({ error: error instanceof RedirectNotTaken ? error.judgment : error._tag })
        )
        return
      }
      const { file } = fetched
      if (file.status < 200 || file.status > 299) return
      // What its entries resolve against, and where they were found: its URL after the redirects followed.
      const base = httpUrlOf(file.url) ?? sitemap.url
      const where = keyUrlOf(base) ?? sitemap.url
      if (read.has(where)) return
      read.add(where)
      const parsed = yield* Sitemap.read(file.body, base, limit.isOver)
      if (parsed._tag === "Other") return
      mapRun.sitemaps++
      if (parsed._tag === "Index") {
        if (sitemap.indexes < maxIndexesInRow) {
          for (const named of parsed.sitemaps) queue(named, sitemap.indexes + 1)
        }
        return
      }
      for (const entry of parsed.urls) {
        const listed = yield* list(entry.url, 1, "sitemap", where, entry.lastModified)
        if (listed !== undefined && loadable(1)) next.push({ url: listed, depth: 1 })
      }
    })

    /**
     * Reads the start URL's sitemaps, as `Mapper.map` says, adding the URLs
     * worth loading to `next`. A sitemap counts toward `maxSitemaps` only
     * once it may be read for its length and its Site, and `/sitemap.xml`
     * is queued first and read with the sitemaps it names before robots.txt
     * is waited for, so that neither a robots.txt slow to come, which a
     * request that ignores it otherwise never reads, nor any number of other
     * sitemaps it names keeps it out. A name in robots.txt longer than
     * `Discovery.maxUrlLength` as written is left out before it is parsed,
     * which could shorten it.
     */
    const readSitemaps = Effect.fn("Mapper.readSitemaps")(function*(next: Array<Listed>) {
      const queued = new Set<string>()
      const read = new Set<string>()
      const toRead: Array<SitemapToRead> = []
      const queue = (url: HttpUrl, indexes: number) => {
        const key = keyUrlOf(url)
        if (key === undefined || !mayRead(key) || queued.has(key) || queued.size >= maxSitemaps) return
        queued.add(key)
        toRead.push({ url: key, indexes })
      }
      const readQueued = Effect.fn("Mapper.readQueued")(function*() {
        for (let sitemap = toRead.shift(); sitemap !== undefined; sitemap = toRead.shift()) {
          yield* readSitemap(sitemap, queue, read, next)
        }
      })
      queue(HttpUrl.make(`${new URL(rules.start).origin}/sitemap.xml`), 0)
      yield* readQueued()
      const named = yield* robotsTxts.sitemaps(rules.start).pipe(
        Effect.catchTag("RobotsTxtUnreachable", () => Effect.succeed([]))
      )
      for (const text of named) {
        const url = boundedHttpUrlOf(text)
        if (url !== undefined) queue(url, 0)
      }
      yield* readQueued()
    })

    const startLoaded = (yield* discovery.judgeStart()) === "Load"
    if (startLoaded && rules.judge(requestStart, 0) === "Load") yield* add({ url: startKey, foundBy: "start" })
    // The pages to load, a depth at a time: the start page, then those 1 link from it, and so on.
    let level: Array<Listed> = []
    const startFailure = startLoaded && readsLinks ? yield* loadPage(startKey, 0, level) : undefined
    if (request.sources !== "links") yield* readSitemaps(level)
    // The start page's failure is the Map's when its sitemaps gave no URL the rules take, whatever found it first.
    yield* startFailure === undefined || mapRun.fromSitemaps ? Effect.void : Effect.fail(startFailure)
    while (level.length > 0) {
      const next: Array<Listed> = []
      yield* Effect.forEach(level, ({ depth, url }) => loadPage(url, depth, next), {
        concurrency: pagesAtOnce,
        discard: true
      })
      level = next
    }
  })

  const map = Effect.fn("Mapper.map")(function*(request: MapRequest, options: MapOptions = {}) {
    // The Map's first step, before all of its own work, so that its time counts that work too.
    const started = yield* Monotonic.nowExact
    const requestId = options.requestId ?? randomUUID()
    yield* Effect.annotateCurrentSpan({
      "map.requestId": requestId,
      "map.sources": request.sources,
      "map.scope": request.scope,
      "map.limit": request.limit
    })
    const rules = yield* Discovery.rulesOf(request.url, {
      ...(request.include === undefined ? {} : { include: request.include }),
      ...(request.exclude === undefined ? {} : { exclude: request.exclude }),
      ...(request.maxDepth === undefined ? {} : { maxDepth: request.maxDepth }),
      scope: request.scope,
      ignoreRobotsTxt: request.ignoreRobotsTxt
    }).pipe(
      Effect.mapError((error) =>
        new InvalidRequest({ message: `The Map's request cannot be followed: ${error.reason}` })
      )
    )
    // Before its origin's robots.txt is read, whose read the Guard would refuse too, as a file that cannot be read.
    yield* checkTarget(request.url, guard)
    // The Map's robots.txt files, read in a scope of their own, which is
    // closed once the Map has answered, without waiting for it, as its
    // stopped work's is.
    const reads = yield* Scope.fork(stopped)
    const mapRun: MapRun = {
      request,
      rules,
      requestId,
      deadline: Monotonic.after(started, request.timeoutMs),
      entries: new Map(),
      cost: Costs.total([]),
      sitemaps: 0,
      pages: 0,
      listed: 0,
      limitReached: false,
      fromSitemaps: false,
      robotsTxtRead: () => {}
    }
    const robotsTxts = yield* RobotsTxts.make(fetcher, {
      onRead: (origin, robots) => mapRun.robotsTxtRead(origin, robots)
    }).pipe(Scope.provide(reads))
    const ending: MapEnd = yield* TimeLimit.until(
      mapRun.deadline,
      stopped,
      (limit) => run(mapRun, robotsTxts, limit),
      () => Effect.fail(new OutOfTime())
    ).pipe(
      Effect.as("complete" as const),
      Effect.catchTags({
        LimitReached: () => Effect.succeed("limit" as const),
        OutOfTime: () => Effect.succeed("timeout" as const)
      }),
      Effect.ensuring(Effect.forkIn(Scope.close(reads, Exit.void), stopped))
    )
    // Its limit, once reached, is what ended it, though its time ran out as it stopped the rest of its work.
    const ended: MapEnd = mapRun.limitReached ? "limit" : ending
    const urls = [...mapRun.entries.values()].toSorted((first, second) => first.url < second.url ? -1 : 1)
    yield* Effect.annotateCurrentSpan({
      "map.ended": ended,
      "map.urls": urls.length,
      "map.pages": mapRun.pages,
      "map.sitemaps": mapRun.sitemaps
    })
    const response: MapResponse = {
      data: { urls, ended },
      meta: {
        requestId,
        sitemaps: mapRun.sitemaps,
        pages: mapRun.pages,
        // Rounded down, so that a Map answered within its time reports a total below its limit.
        timingsMs: { total: Math.floor((yield* Monotonic.nowExact) - started) },
        cost: Costs.total([mapRun.cost, robotsTxts.cost()])
      }
    }
    return response
  })

  return Mapper.of({ map })
})

/** The Mapper, reading through the Engine's Fetcher, its start URLs checked by the Engine's Guard. */
export const layer = Layer.effect(
  Mapper,
  Effect.gen(function*() {
    return yield* make(yield* Fetcher, yield* Guard)
  })
)
