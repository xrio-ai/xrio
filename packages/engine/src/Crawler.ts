// SPDX-License-Identifier: AGPL-3.0-only
import { Array as Arr, Context, Effect, Layer, Option, Schema, Stream } from "effect"
import { randomUUID } from "node:crypto"
import {
  type BatchCursor,
  batchCursor,
  Blocked,
  type Crawl,
  type CrawlEndedPage,
  type CrawlEvent,
  type CrawlPage,
  type CrawlPart,
  CrawlRequest,
  CrawlSkipReason,
  FailureMeta,
  failureMetaOf,
  type FetchData,
  FetchRequest,
  FetchResponse,
  type ForbiddenTarget,
  HttpUrl,
  Internal,
  InvalidRequest,
  type JobId,
  maxBatchPageRequestBytes,
  maxBatchPageResultBytes,
  maxFetchUrls,
  NavigationFailed,
  NotFound,
  readBatchCursor,
  robotsTxtUnreachable,
  toErrorBody,
  toErrorReport
} from "xrio-contract"
import * as Discovery from "./Discovery.ts"
import { checkPageOptions, Fetcher, type FetchError, type SiteHeld, unsafeRedirect } from "./Fetcher.ts"
import { checkTarget, Guard } from "./Guard.ts"
import * as JobPages from "./JobPages.ts"
import * as JobQueue from "./JobQueue.ts"
import { remade } from "./Remade.ts"
import * as RobotsTxts from "./RobotsTxts.ts"
import * as Site from "./Site.ts"
import * as UrlNaming from "./UrlNaming.ts"
import * as WebhookOutbox from "./WebhookOutbox.ts"
import * as WebhookPost from "./WebhookPost.ts"

/**
 * One page of a Crawl, as the job queue keeps it: its URL, a URL's key
 * (`Discovery.keyOf`) but for the start URL's, kept as the request gave it,
 * and how many links from the start URL it was found; the Crawl's request,
 * which each page carries, as a Batch's page carries its options, so that a
 * page is fetched from its own item, by any Engine, after a restart too;
 * once the start page's redirect has led elsewhere, `start`, the URL its
 * rules are read from in the request's place (`Discovery.Rules.startingAt`);
 * and `holdsCallerText` for the start page of a start URL with a query,
 * which is the caller's text, and each page a redirect of such a page led
 * to, whose URL a site may have written that text into.
 */
const CrawlItem = Schema.Struct({
  page: Schema.Struct({ url: HttpUrl, depth: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  start: Schema.optionalKey(HttpUrl),
  holdsCallerText: Schema.optionalKey(Schema.Boolean),
  // Never with its webhook, whose secret is kept once beside the Crawl (`WebhookOutbox`), not with every page.
  request: CrawlRequest.check(
    Schema.makeFilter((request) => request.webhook === undefined ? undefined : "Expected a request without its webhook")
  )
})
type CrawlItem = typeof CrawlItem.Type

/**
 * A page of a Crawl that did not fail: `Fetched`, with the Fetch's response,
 * and how many URLs it links to (`found`); or `Skipped`, why, where it led,
 * and how its Fetch ran until the Crawl stopped it, once it had begun.
 */
const PageResult = Schema.Union([
  Schema.TaggedStruct("Fetched", { response: FetchResponse, found: Schema.Int }),
  Schema.TaggedStruct("Skipped", {
    reason: CrawlSkipReason,
    redirectedTo: Schema.optionalKey(HttpUrl),
    requestId: Schema.optionalKey(Schema.String),
    meta: Schema.optionalKey(FailureMeta)
  })
])
type PageResult = typeof PageResult.Type

/**
 * A page's error, as a Batch's, with how many URLs it links to when they
 * were read before it failed, as for a page whose result was not kept for
 * its size, whose links the Crawl may have added from: 1, its target, for a
 * page skipped redirected.
 */
const PageFailure = Schema.Struct({ ...JobPages.PageFailure.fields, found: Schema.optionalKey(Schema.Int) })
type PageFailure = typeof PageFailure.Type

type PageOutcome = JobQueue.ItemOutcome<PageResult, PageFailure>

/** How a page whose result was not kept ran, for its error. */
const ranAs = (result: PageResult): JobPages.Ran =>
  result._tag === "Fetched"
    ? JobPages.ranAsFetched(result.response)
    : { requestId: result.requestId, meta: result.meta, got: "This page was skipped, but its record" }

/** The error of a page whose result is not kept for its size, with the count of its links, when it has one. */
const overBoundError = (detail: JobQueue.OverBound<PageResult, PageFailure>): PageFailure => {
  const error = JobPages.overBoundError("Crawl", ranAs)(detail)
  const { outcome } = detail
  // A page skipped redirected found one URL, its target.
  const found = outcome?._tag === "Succeeded"
    ? outcome.result._tag === "Fetched" ? outcome.result.found : outcome.result.reason === "redirected" ? 1 : undefined
    : outcome?._tag === "Failed"
    ? outcome.error.found
    : undefined
  return found === undefined ? error : { ...error, found }
}

/** The label of a page that was skipped, which a Crawl's summary counts. */
const skippedLabel = "skipped"

/**
 * Crawl as a kind of job: each item is one page, of its URL's Site, held
 * once in its job by its URL's key, so that a page is added once however many
 * pages link to it; a page skipped is labelled so.
 */
export const kind = JobQueue.makeKind(
  "crawl",
  { item: CrawlItem, result: PageResult, error: PageFailure },
  {
    siteOf: (item) => Site.of(item.page.url),
    // Every URL a Crawl keeps has a key: its start URL is refused past the bound, and a URL found is added only once
    // the rules have taken it, which they never do past it.
    keyOf: (item) => Discovery.keyOf(item.page.url) ?? item.page.url,
    maxOutcomeBytes: maxBatchPageResultBytes,
    maxInputBytes: maxBatchPageRequestBytes,
    overBoundError,
    lighter: JobPages.withoutRefusedPage("Crawl"),
    labelOf: (result) => result._tag === "Skipped" ? skippedLabel : undefined
  }
)

/**
 * A page's error while a robots.txt it needs cannot be read: retryable, and
 * naming the origin alone, with why where the page's naming names what sites
 * wrote; a page that holds the caller's text names the start URL's origin in
 * its place, and not why (`UrlNaming`).
 */
const unreachable = (error: RobotsTxts.RobotsTxtUnreachable, meta?: FailureMeta) =>
  new NavigationFailed({
    message: `The robots.txt of ${UrlNaming.siteText(error.origin, UrlNaming.named(error.origin))} could not be ` +
      `read${UrlNaming.siteText(` (${error.reason})`)}, so the page was not kept`,
    reason: robotsTxtUnreachable,
    ...(meta === undefined ? {} : { meta })
  })

/**
 * Why a Crawl skips a page for each judgment of the rules. `TooDeep` never
 * comes for a page: one is added only at a depth its rules take, and judged
 * at it, so it is read as out of scope, which a depth is part of.
 */
const reasons: { readonly [Judgment in Exclude<Discovery.Judgment, "Load">]: CrawlSkipReason } = {
  Disallowed: "disallowed",
  Excluded: "excluded",
  NotIncluded: "notIncluded",
  TooLong: "tooLong",
  OutOfScope: "outOfScope",
  TooDeep: "outOfScope"
}

/**
 * A redirect of a page, which a Crawl never follows within the page: its
 * target, as a key, none past the bound, the rules' judgment of it, whether
 * it was judged as the start URL's own (`ofStart`), and the `meta` of the
 * page's Fetch it ended once one of its attempts began.
 */
class Redirected extends Schema.TaggedError<Redirected>()("Redirected", {
  target: Schema.optionalKey(HttpUrl),
  judgment: Discovery.Judgment,
  ofStart: Schema.Boolean,
  meta: Schema.optionalKey(FailureMeta)
}) {
  /** This redirect with the `meta` of the Fetch it ended (`Fetcher.RedirectRefusal`). */
  withMeta(meta: FailureMeta) {
    return new Redirected({
      judgment: this.judgment,
      ofStart: this.ofStart,
      ...(this.target === undefined ? {} : { target: this.target }),
      meta
    })
  }
}

/** A redirect whose target's origin's robots.txt cannot be read, so that it can be neither taken nor refused. */
class RedirectUnjudged extends Schema.TaggedError<RedirectUnjudged>()("RedirectUnjudged", {
  error: RobotsTxts.RobotsTxtUnreachable,
  meta: Schema.optionalKey(FailureMeta)
}) {
  /** This redirect with the `meta` of the Fetch it ended (`Fetcher.RedirectRefusal`). */
  withMeta(meta: FailureMeta) {
    return new RedirectUnjudged({ error: this.error, meta })
  }
}

const isHttpUrl = Schema.is(HttpUrl)

/**
 * `text`, a URL as a site wrote it, as the key of an `HttpUrl`; or why it has
 * none: `TooLong`, past `Discovery.maxUrlLength` as written, measured first,
 * before it is parsed, which could shorten it, or as its key; `NotHttp`, no
 * http or https URL without credentials.
 */
const keyOrWhyNot = (text: string): HttpUrl | "TooLong" | "NotHttp" => {
  if (text.length > Discovery.maxUrlLength) return "TooLong"
  const href = URL.parse(text)?.href
  if (href === undefined || !isHttpUrl(href)) return "NotHttp"
  const key = Discovery.keyOf(href)
  return key === undefined ? "TooLong" : HttpUrl.make(key)
}

/** A key `keyOrWhyNot` gave, or none for why it gave none. */
const keyed = (key: HttpUrl | "TooLong" | "NotHttp"): HttpUrl | undefined =>
  key === "TooLong" || key === "NotHttp" ? undefined : key

/** `text`, a URL as a site wrote it, as the key of an `HttpUrl`, or none when it has none (`keyOrWhyNot`). */
const keyOfText = (text: string): HttpUrl | undefined => keyed(keyOrWhyNot(text))

/** The discovery options a Crawl's request gives. */
const discoveryOptionsOf = (request: CrawlRequest): Discovery.Options => ({
  ...(request.include === undefined ? {} : { include: request.include }),
  ...(request.exclude === undefined ? {} : { exclude: request.exclude }),
  ...(request.maxDepth === undefined ? {} : { maxDepth: request.maxDepth }),
  scope: request.scope,
  ignoreRobotsTxt: request.ignoreRobotsTxt
})

/**
 * The Fetch of `url` with a Crawl's options, which reads its links whether
 * or not `formats` names them, so that the Crawl can follow them, and takes
 * a result from the cache no older than `maxAgeMs`, the request's unless
 * given.
 */
const fetchRequestOf = (request: CrawlRequest, url: HttpUrl, maxAgeMs = request.maxAgeMs) => {
  const {
    exclude: _exclude,
    ignoreRobotsTxt: _ignoreRobotsTxt,
    include: _include,
    limit: _limit,
    maxDepth: _maxDepth,
    scope: _scope,
    screenshot: _screenshot,
    url: _url,
    // A page's request holds none; its secret goes to no Fetch whatever does.
    webhook: _webhook,
    ...options
  } = request
  const formats: FetchRequest["formats"] = options.formats.includes("links")
    ? options.formats
    : [...options.formats, "links"]
  return new FetchRequest({ ...options, url, formats, ...(maxAgeMs === undefined ? {} : { maxAgeMs }) })
}

/** `data`, a page's data or its encoding, with no links. */
const withoutLinks = <Data extends { readonly links?: unknown }>(data: Data): Omit<Data, "links"> => {
  const { links: _links, ...rest } = data
  return rest
}

/** `data` with no links, unless the Crawl's request asked for them. */
const dataAsAsked = (request: CrawlRequest, data: FetchData): FetchData =>
  request.formats.includes("links") ? data : withoutLinks(data)

/** `response` with no links, unless the Crawl's request asked for them. */
const asAsked = (request: CrawlRequest, response: FetchResponse): FetchResponse => ({
  ...response,
  data: dataAsAsked(request, response.data)
})

const remadeBlocked = remade(Blocked)

/**
 * `error`'s page, when it gives one, with no links, unless the Crawl's
 * request asked for them; every other field as `error` has it, a field
 * `Blocked` gains later included (`remade`).
 */
const blockedAsAsked = (request: CrawlRequest, error: Blocked): Effect.Effect<Blocked> =>
  error.page === undefined || request.formats.includes("links")
    ? Effect.succeed(error)
    : remadeBlocked(
      error,
      (fields) => fields.page === undefined ? fields : { ...fields, page: withoutLinks(fields.page) }
    )

/**
 * `error` without the page the site refused, which is at a URL the Crawl's
 * rules do not take, as one its page went to by itself, by script, outside
 * its scope, or at a host whose robots.txt the Crawl has not read, which it
 * does not read for a page it only keeps: its message says the page was left
 * out, and why, so that the block is not read as one of a page that could
 * not be read; every other field as `error` has it (`remade`).
 */
const withoutRefusedPageOutside = (error: Blocked): Effect.Effect<Blocked> =>
  remadeBlocked(error, ({ page: _page, ...fields }) => ({
    ...fields,
    message: `${fields.message}. The page the site refused is not kept with this error: the page went by itself ` +
      "to a URL the Crawl does not take, or whose robots.txt it has not read"
  }))

/** The two calls of the Fetcher a Crawl's pages make: to load a page, and to read a robots.txt. */
export type CrawlFetcher = Pick<Fetcher["Service"], "fetchUnlessHeld" | "fetchFile">

/** How a Crawl's pages are fetched. */
export interface HandlerOptions {
  /** As a Batch's (`Batcher.HandlerOptions.maxSiteWaitMs`): how long a page waits for a hold of its Site. */
  readonly maxSiteWaitMs: number
}

/**
 * Fetches each page of a Crawl, for the job queue to run, through `fetcher`,
 * every page's host checked by `guard`, and reads its origin's robots.txt
 * through `robotsTxts`, which every Crawl the queue runs shares.
 *
 * A page whose host the Guard refuses fails with `ForbiddenTarget` before
 * anything is asked of it, as a Fetch of it does. Any other is judged again
 * as it starts, since its origin's robots.txt may have been read again since
 * it was found: the Crawl's start, the page at its start URL, by robots.txt
 * alone, as a Map's is; any other by the rules at its depth. One robots.txt
 * disallows is skipped, and one whose origin's robots.txt cannot be read
 * fails, retryable, as RFC 9309 has a crawler load nothing of the origin
 * then.
 *
 * Its Fetch, of its own id, follows no redirect: each is judged, a redirect
 * of the start URL itself as the start URL is (`Discovery.judgeStartRedirect`),
 * any other, one of a document the start page went to by itself among them,
 * as a URL found at the page's depth, and refused whatever the judgment, so
 * that its target is never requested from the page. The page is skipped,
 * with the reason the rules give, or `redirected` when they take the target,
 * which its end then adds as a page of the Crawl at the page's depth: the
 * target of the start URL's own redirect as the start the Crawl goes on
 * from, its rules read from there, and any other as a URL found. A redirect
 * to a URL of another scheme or with credentials, which the Fetcher follows
 * for no one and refuses before any judge (`unsafeRedirect`), is one the
 * Crawl never takes: the page is skipped `outOfScope`, with no
 * `redirectedTo`, which cannot hold its target. One to no URL led nowhere,
 * so nothing was out of scope, and the page fails as a Fetch of it does. A
 * redirect whose target's origin's robots.txt cannot be read fails the page,
 * retryable, and adds nothing, as no URL the rules have not taken is added.
 * A result from the cache whose URL is not the page's, which a redirect or a
 * navigation of the page's own may have led to, is not taken, since nothing
 * of it was judged: the page is fetched again live, so that each redirect
 * is judged. A page the browser went to by itself, as by script, is judged
 * at its final URL by the rules at its depth, and skipped where they do not
 * take it: `tooLong` past the longest URL taken, measured first, and
 * `outOfScope` at a URL that is no http or https URL without credentials,
 * which the Crawl never takes, with no `redirectedTo`. One that ended blocked
 * there is no skipped page: it fails with its block wherever it went, and
 * keeps the page the site refused only where the rules take its URL, by its
 * origin's robots.txt as read already (`withoutRefusedPageOutside`).
 *
 * A page kept is read for its links, whether or not its request asked for
 * them, and each link the rules take at the next depth, by robots.txt too, is
 * added, once by its key; one whose origin's robots.txt cannot be read is
 * left out, as a Map leaves it out. Its links are given in its result, and in
 * a blocked page's error, only when its request asked for them. A page whose
 * Site is held past its time, but within `maxSiteWaitMs`, goes back to the
 * queue, as a Batch's does.
 *
 * The Fetcher reads a page's Formats as it loads it, `links` among them,
 * before the Crawl judges where a navigation of the page's own ended, and
 * before it can know that the page is blocked. So a page whose Formats pass
 * their bound fails with that, wherever it ended; and a blocked page whose
 * Formats fit without `links` but not with them fails so too, where a Fetch
 * of it as asked would give its page with the block. Nothing of either page
 * is kept either way.
 *
 * A page that `holdsCallerText` runs under the naming of the start URL's
 * origin (`UrlNaming.callerText`), which its Fetch, told that its URL is its
 * caller's text (`FetchOptions.urlHoldsCallerText`), keeps: what it logs
 * and its errors name that origin in place of any URL, and none of its work
 * is traced, since a site may have written the start URL's query into the
 * path or the host of a URL that such a page redirects to, whose page so
 * holds the caller's text too, whichever URL sets the scope. A link found
 * after it is the site's text, named as any Fetch names its URL, as a Map's
 * are.
 */
export const makeHandler = (
  fetcher: CrawlFetcher,
  guard: Pick<Guard["Service"], "checkHost">,
  robotsTxts: RobotsTxts.RobotsTxts,
  options: HandlerOptions
) =>
  JobQueue.handle(kind, (item, context) => {
    const fetchPage = Effect.gen(function*() {
      const { page, request } = item
      const { depth } = page
      const requestId = randomUUID()
      const fail = (error: PageFailure["error"], found?: number): Effect.Effect<never, PageFailure> =>
        Effect.fail({ requestId, error, ...(found === undefined ? {} : { found }) })
      const start = item.start ?? request.url
      const rules = yield* Discovery.rulesOf(start, discoveryOptionsOf(request)).pipe(
        Effect.catch((error) => fail(new InvalidRequest({ message: `The Crawl cannot be followed: ${error.reason}` })))
      )
      const discovery = Discovery.make(rules, robotsTxts)
      const pageKey = Discovery.keyOf(page.url)
      // The Crawl's start, at its start URL, which its own redirects may move: a page at depth 0 that is not, as one a
      // redirect of a document the start page went to by itself led to, is judged as any URL found at its depth.
      const isStart = depth === 0 && pageKey === Discovery.keyOf(start)
      const added = (url: HttpUrl, at: number): CrawlItem => ({
        page: { url, depth: at },
        ...(item.start === undefined ? {} : { start: item.start }),
        request
      })

      /**
       * The page skipped for a redirect to `target`, none past the bound, as
       * the rules judged it, with how its Fetch ran: `redirected` when they
       * take it, which its end then adds, as the start the Crawl goes on from
       * when it was judged as the start URL's own (`ofStart`), and otherwise
       * as a URL found at the page's depth.
       */
      const redirected = (redirect: Redirected) =>
        Effect.gen(function*() {
          const { target, judgment, ofStart, meta } = redirect
          if (judgment === "Load" && target !== undefined) {
            yield* context.add([{
              ...added(target, depth),
              ...(ofStart ? { start: target } : {}),
              // A site may write the caller's text into where it sends a page, whichever URL sets the scope.
              ...(item.holdsCallerText === true ? { holdsCallerText: true } : {})
            }])
          }
          return skipped(judgment === "Load" ? "redirected" : reasons[judgment], target, judgment, meta)
        })

      /** The page skipped for `reason`, where it led unless past the bound, and how its Fetch ran. */
      const skipped = (
        reason: CrawlSkipReason,
        target: HttpUrl | undefined,
        judgment: Redirected["judgment"] | undefined,
        meta: FailureMeta | undefined
      ): PageResult => ({
        _tag: "Skipped",
        reason,
        ...(target === undefined || judgment === "TooLong" ? {} : { redirectedTo: target }),
        requestId,
        ...(meta === undefined ? {} : { meta })
      })

      /**
       * A redirect of this page to `target` from `from`, the URL the browser
       * asked for, as the rules judge it: as the start URL's own when it
       * answers the start URL itself, and otherwise as a URL found at the
       * page's depth, a redirect of a document the start page went to by
       * itself among them. Fails with the redirect, whatever the judgment,
       * since a Crawl follows none within a page.
       */
      const judgeRedirect = (target: HttpUrl, from: string) => {
        const ofStart = isStart && keyOfText(from) === pageKey
        return (ofStart ? discovery.judgeStartRedirect(target) : discovery.judge(target, depth)).pipe(
          Effect.matchEffect({
            onFailure: (error) => Effect.fail(new RedirectUnjudged({ error })),
            onSuccess: (judgment) => {
              const key = keyOfText(target)
              return Effect.fail(new Redirected({ judgment, ofStart, ...(key === undefined ? {} : { target: key }) }))
            }
          })
        )
      }

      /**
       * Where the page ended, when it is not its own URL, as the rules judge
       * it at its depth, with how its Fetch ran: a page skipped where they do
       * not take it, or none. A URL with no key is never taken: past the
       * longest URL taken, `tooLong`, and out of scope as no http or https
       * URL without credentials, whose text no `redirectedTo` holds.
       */
      const judgeMoved = (url: string, meta: FailureMeta | undefined) =>
        Effect.gen(function*() {
          const final = keyOrWhyNot(url)
          if (final === pageKey) return undefined
          const judgment = final === "TooLong"
            ? "TooLong" as const
            : final === "NotHttp"
            ? "OutOfScope" as const
            : yield* discovery.judge(final, depth).pipe(
              Effect.catchTag("RobotsTxtUnreachable", (error) => fail(unreachable(error, meta)))
            )
          return judgment === "Load" ? undefined : skipped(reasons[judgment], keyed(final), judgment, meta)
        })

      // Whether the rules take `url` as this page, as `judgeMoved` judges where the page went by itself, by its
      // origin's robots.txt only as it is kept already: a refused page is kept with its block, never loaded, so no
      // read of a file begins for it, and the block is recorded at once.
      const takes = (url: string) =>
        Effect.gen(function*() {
          const final = keyOrWhyNot(url)
          if (final === pageKey) return true
          if (final === "TooLong" || final === "NotHttp") return false
          return yield* discovery.takesAsKept(final, depth)
        })

      // Before its origin's robots.txt is read, whose read the Guard would refuse too, as a file that cannot be read.
      yield* checkTarget(page.url, guard).pipe(Effect.catch((error) => fail(error)))
      // Judged again before its request goes out: robots.txt may have been read again since the page was found.
      const before = yield* (isStart ? discovery.judgeStart() : discovery.judge(page.url, depth)).pipe(
        Effect.catchTag("RobotsTxtUnreachable", (error) => fail(unreachable(error)))
      )
      if (before !== "Load") return skipped(reasons[before], undefined, undefined, undefined)

      /** The page's Fetch of `fetchRequest`, or how it failed. */
      const fetchAs = (fetchRequest: FetchRequest) =>
        fetcher.fetchUnlessHeld<Redirected | RedirectUnjudged>(fetchRequest, {
          requestId,
          maxSiteWaitMs: options.maxSiteWaitMs,
          ...(item.holdsCallerText === true ? { urlHoldsCallerText: true } : {}),
          judgeRedirect
        }).pipe(
          Effect.map((response) => ({ _tag: "Fetched" as const, response })),
          Effect.catch((error: FetchError | SiteHeld | Redirected | RedirectUnjudged) =>
            Effect.succeed({ _tag: "Failed" as const, error })
          )
        )
      const first = yield* fetchAs(fetchRequestOf(request, page.url))
      // Nothing of a result from the cache was judged, so one at another URL than the page's, which a redirect or
      // a navigation of the page's own may have led to, is not taken: the page is fetched again, live, so that each
      // redirect is judged.
      const fetched = first._tag === "Fetched" && first.response.meta.cached &&
          keyOrWhyNot(first.response.data.url) !== pageKey
        ? yield* fetchAs(fetchRequestOf(request, page.url, 0))
        : first
      if (fetched._tag === "Failed") {
        const { error } = fetched
        if (error._tag === "SiteHeld") return yield* new JobQueue.HandBack()
        if (error._tag === "RedirectUnjudged") return yield* fail(unreachable(error.error, error.meta))
        if (error._tag === "Redirected") return yield* redirected(error)
        // A redirect to a URL of another scheme or with credentials, which the Fetcher follows for no one.
        if (error._tag === "NavigationFailed" && error.reason === unsafeRedirect) {
          return skipped("outOfScope", undefined, undefined, error.meta)
        }
        if (error._tag === "Blocked") {
          // A block ends its page `blocked` wherever the page went by itself, as one whose error carries no refused
          // page to say where that was always has; the refused page is kept only where the rules take the URL it is
          // at, so that the Crawl keeps nothing from outside them.
          const taken = error.page === undefined || (yield* takes(error.page.url))
          return yield* fail(yield* blockedAsAsked(request, taken ? error : yield* withoutRefusedPageOutside(error)))
        }
        return yield* fail(error)
      }

      const { response } = fetched
      const moved = yield* judgeMoved(response.data.url, failureMetaOf(response.meta))
      if (moved !== undefined) return moved

      const links = response.data.links ?? []
      // Each once by its key, so that two spellings of a URL take one of the most a page adds.
      const keys = new Set<HttpUrl>()
      for (const link of links) {
        const url = keyOfText(link)
        if (url !== undefined) keys.add(url)
      }
      const taken: Array<CrawlItem> = []
      for (const url of keys) {
        const judgment = yield* discovery.judge(url, depth + 1).pipe(
          // Left out, as no URL the rules have not taken is added.
          Effect.catchTag("RobotsTxtUnreachable", () => Effect.succeed("Unreachable" as const))
        )
        if (judgment === "Load") taken.push(added(url, depth + 1))
      }
      if (taken.length > 0) yield* context.add(taken)
      yield* Effect.annotateCurrentSpan({
        "crawl.depth": depth,
        "crawl.links": links.length,
        "crawl.taken": taken.length
      })
      return { _tag: "Fetched" as const, response: asAsked(request, response), found: links.length }
    })
    return item.holdsCallerText === true
      ? fetchPage.pipe(
        Effect.provideService(UrlNaming.Current, UrlNaming.callerText(new URL(item.request.url).origin)),
        Effect.withTracerEnabled(false)
      )
      : fetchPage
  })

/** Runs Crawls on the job queue. */
export class Crawler extends Context.Service<Crawler, {
  /**
   * Queues a Crawl, its start URL's page alone, which adds the rest as it
   * and they end, and gives its id at once. A Crawl whose options every page
   * would refuse (`checkPageOptions`) or whose rules cannot be followed
   * (`Discovery.rulesOf`) fails with `InvalidRequest`, as does one whose
   * request takes more than a page's (`maxBatchPageRequestBytes`) or than
   * the bytes a job keeps; one whose request the Engine's disk has too little
   * room for above its floor fails with `Internal`. One whose webhook's URL
   * the webhooks' Guard refuses fails with `ForbiddenTarget`
   * (`WebhookPost.check`). None of them is queued. A Crawl's webhook is kept
   * in the outbox, in the transaction that queues it, and its pages keep
   * the request without it.
   */
  readonly submit: (request: CrawlRequest) => Effect.Effect<JobId, InvalidRequest | ForbiddenTarget | Internal>
  /** Queues a Crawl as `submit` does, and gives it as it was queued, read as it was queued, as a Batch's is. */
  readonly submitAndRead: (
    request: CrawlRequest
  ) => Effect.Effect<Crawl, InvalidRequest | ForbiddenTarget | Internal>
  /** A Crawl, and how many of its pages are where. */
  readonly get: (crawl: JobId) => Effect.Effect<Crawl, NotFound | Internal>
  /**
   * A part of a Crawl's pages, in the order it added them, read as a
   * Batch's are (`Batcher.pages`), with what the Crawl did with the links of
   * each it fetched.
   */
  readonly pages: (
    crawl: JobId,
    options?: { readonly cursor?: BatchCursor }
  ) => Effect.Effect<CrawlPart, NotFound | InvalidRequest | Internal>
  /** A Crawl's progress events, read and followed as a Batch's are (`Batcher.events`). */
  readonly events: (
    crawl: JobId,
    options?: { readonly after?: number; readonly eachRead?: JobQueue.EachRead }
  ) => Stream.Stream<CrawlEvent, NotFound | Internal>
  /**
   * A Crawl's event numbered `sequence`, read without any later page's, so
   * that a read holds no page but its own however large the pages are: it
   * takes, besides its own, only the later events that carry no page, as a
   * wait or the Crawl's end, which are small. It reads a Crawl while it is
   * kept, as every reader does, past its time too while deliveries to its
   * webhook keep it (`WebhookOutbox.removalHold`), and fails with `NotFound`
   * once it is not. For a Crawl that has not reached
   * the event yet, it waits for it, as a follower of the Crawl's events
   * does; it gives none when the Crawl ended before it. With `eachRead`, its
   * read of the events runs inside it, as for `events`.
   */
  readonly event: (
    crawl: JobId,
    sequence: number,
    options?: { readonly eachRead?: JobQueue.EachRead }
  ) => Effect.Effect<Option.Option<CrawlEvent>, NotFound | Internal>
  /**
   * Cancels a Crawl: its pages that have not started never will, those
   * being fetched stop and add nothing, and those that ended keep their
   * results. Gives the Crawl as it then stands, as a Batch's cancel does,
   * with where its webhook's deliveries are as read just before the cancel,
   * so not yet counting the end the cancel adds.
   */
  readonly cancel: (crawl: JobId) => Effect.Effect<Crawl, NotFound | Internal>
}>()("xrio/engine/Crawler") {}

/** A page that ended, as the contract gives it, with what its end added and dropped of its links. */
const endedPage = (
  item: CrawlItem["page"],
  outcome: PageOutcome,
  adds: { readonly added: number; readonly dropped: number } | undefined
): CrawlEndedPage => {
  const { url, depth } = item
  const links = (found: number) => ({ found, added: adds?.added ?? 0, dropped: adds?.dropped ?? 0 })
  if (outcome._tag === "Succeeded") {
    const { result } = outcome
    if (result._tag === "Fetched") {
      const { data, meta } = result.response
      return { url, status: "succeeded", depth, data, meta, links: links(result.found) }
    }
    const { reason, redirectedTo, meta } = result
    return {
      url,
      status: "skipped",
      depth,
      reason,
      ...(redirectedTo === undefined ? {} : { redirectedTo }),
      // Whether the page's end added the URL it redirected to, or dropped it, or neither, as the Crawl had it.
      ...(reason === "redirected" ? { links: links(1) } : {}),
      ...(meta === undefined ? {} : { meta })
    }
  }
  if (outcome._tag === "Failed") {
    const { error, requestId, found } = outcome.error
    return {
      url,
      status: "failed",
      depth,
      ...toErrorBody(error, requestId),
      ...(found === undefined ? {} : { links: links(found) })
    }
  }
  return {
    url,
    status: "failed",
    depth,
    error: toErrorReport(new Internal({ message: `Xrio gave up on the page: ${outcome.reason}` }))
  }
}

/** The contract's errors for the queue's on a read of a Crawl or a change to it. */
const asContractError = JobPages.readError("Crawl", "read or changed")

/**
 * A Crawl's job's summary as the Crawl, with where its webhook's deliveries
 * are when it has one: a page the queue gave up on failed, and one skipped is
 * not a success.
 */
const crawlFrom = (summary: JobQueue.JobSummary, deliveries: Option.Option<WebhookOutbox.Progress>): Crawl => {
  const { total, queued, running, succeeded, failed, abandoned, cancelled } = summary.items
  const skipped = summary.labels[skippedLabel] ?? 0
  return {
    kind: "crawl",
    id: summary.id,
    status: summary.status,
    submittedAt: summary.submittedAt,
    ...(summary.endedAt === undefined ? {} : { endedAt: summary.endedAt }),
    ...(summary.expiresAt === undefined ? {} : { expiresAt: summary.expiresAt }),
    // A Crawl is always submitted with its limit.
    limit: summary.maxItems ?? JobQueue.maxItemsOfJob,
    pages: { total, queued, running, succeeded: succeeded - skipped, failed: failed + abandoned, skipped, cancelled },
    dropped: summary.droppedItems,
    ...Option.match(deliveries, {
      onNone: () => ({}),
      onSome: ({ settledThrough, givenUp, pending }) => ({ webhook: { settledThrough, givenUp, pending } })
    })
  }
}

const decodePage = Schema.decodeUnknownEffect(CrawlItem.fields.page)

/** Each event of a Crawl's job as the Crawl's: a page's with the URL and depth its event read. */
const toEvent = (
  event: JobQueue.JobEvent<PageResult, PageFailure>
): Effect.Effect<CrawlEvent, JobQueue.JobQueueFailed> => {
  if (event._tag === "JobEnded") {
    return Effect.succeed({ type: "jobEnded", kind: "crawl", sequence: event.sequence, status: event.status })
  }
  if (event._tag === "JobWaiting") {
    return Effect.succeed({ type: "crawlWaiting", sequence: event.sequence, reason: event.reason })
  }
  if (event._tag === "JobResumed") return Effect.succeed({ type: "crawlResumed", sequence: event.sequence })
  const adds = event.added === undefined ? undefined : { added: event.added, dropped: event.dropped ?? 0 }
  return decodePage(event.inputValue).pipe(
    Effect.mapError(() =>
      new JobQueue.JobQueueFailed({ reason: `event ${event.sequence} names a page that does not read as one` })
    ),
    Effect.map((page): CrawlEvent => ({
      type: "crawlPageEnded",
      sequence: event.sequence,
      position: event.position,
      page: endedPage(page, event.outcome, adds)
    }))
  )
}

/** Builds the Crawler on the job queue. */
export const make = Effect.fn("Crawler.make")(function*() {
  const queue = yield* JobQueue.JobQueue
  const outbox = yield* WebhookOutbox.WebhookOutbox
  const webhooks = yield* WebhookPost.WebhookPost

  // The job `crawl`'s summary, as `read` gives it, as a Crawl, with where
  // its webhook's deliveries are, read before it: a removal deletes a
  // webhook's rows in its first transaction, which also makes the job no
  // longer found, so a summary read after the rows were found was read of a
  // Crawl that had them, and one read after they were gone finds no Crawl.
  // So no Crawl with a webhook is answered as one without. Another kind's
  // job is no Crawl.
  const crawlRead = <E>(crawl: JobId, read: Effect.Effect<JobQueue.JobSummary, E>) =>
    Effect.gen(function*() {
      const deliveries = yield* outbox.progress(crawl).pipe(
        Effect.mapError((error) => new Internal({ message: `The Crawl's webhook could not be read: ${error.reason}` }))
      )
      const summary = yield* read
      return summary.kind === kind.name
        ? crawlFrom(summary, deliveries)
        : yield* Effect.fail(JobPages.notFound("Crawl"))
    })

  const submitAndRead = Effect.fn("Crawler.submitAndRead")(function*(request: CrawlRequest) {
    // What every page would fail with is refused before anything is queued, as a Batch's is.
    yield* checkPageOptions(request)
    yield* Discovery.rulesOf(request.url, discoveryOptionsOf(request)).pipe(
      Effect.mapError((error) =>
        new InvalidRequest({ message: `The Crawl's request cannot be followed: ${error.reason}` })
      )
    )
    const { webhook, ...pageRequest } = request
    if (webhook !== undefined) yield* webhooks.check(webhook.url)
    const start: CrawlItem = {
      page: { url: request.url, depth: 0 },
      // A start URL's query is the caller's text, which a site can write into where it sends the page.
      ...(new URL(request.url).search === "" ? {} : { holdsCallerText: true }),
      request: new CrawlRequest(pageRequest)
    }
    // The webhook kept in the transaction that queues the Crawl, so that no Crawl is kept without it, and where its
    // deliveries are read there too, so that the answer is the Crawl as it was queued, read after nothing commits.
    // Its failure's reason names no URL and no secret.
    let kept = Option.none<WebhookOutbox.Progress>()
    const alsoKeep = webhook === undefined ? undefined : (job: JobId) =>
      outbox.keep(job, webhook).pipe(
        Effect.map((progress) => {
          kept = Option.some(progress)
        }),
        Effect.mapError((error) =>
          new JobQueue.JobQueueFailed({
            reason: error._tag === "JobNotFound" ? "the Crawl was not found as its webhook was kept" : error.reason
          })
        )
      )
    const summary = yield* queue.submitAndRead(kind, [start], { maxItems: request.limit, alsoKeep }).pipe(
      Effect.mapError(JobPages.submitError("Crawl"))
    )
    yield* Effect.annotateCurrentSpan({ crawl: summary.id, limit: request.limit })
    return crawlFrom(summary, kept)
  })

  const submit = Effect.fn("Crawler.submit")(function*(request: CrawlRequest) {
    return (yield* submitAndRead(request)).id
  })

  const get = Effect.fn("Crawler.get")(function*(crawl: JobId) {
    return yield* crawlRead(crawl, queue.get(crawl).pipe(Effect.mapError(asContractError)))
  })

  const pages = Effect.fn("Crawler.pages")(function*(crawl: JobId, options: { readonly cursor?: BatchCursor } = {}) {
    const after = options.cursor === undefined ? undefined : yield* readBatchCursor(options.cursor, crawl)
    const { items, next } = yield* queue.items(kind, crawl, {
      after,
      limit: maxFetchUrls,
      maxBytes: JobPages.maxPartKeptBytes
    })
      .pipe(Effect.mapError(asContractError))
    const part = items.map(({ input, status, outcome, adds }): CrawlPage => {
      if (outcome !== undefined) return endedPage(input.page, outcome, adds)
      // A page ends with an outcome unless a cancel stopped it.
      const { url, depth } = input.page
      return { url, status: status === "cancelled" ? "cancelled" : status === "queued" ? "queued" : "running", depth }
    })
    if (!Arr.isReadonlyArrayNonEmpty(part)) {
      // A Crawl's pages keep their positions, and a cursor is given only while pages follow it.
      return yield* new InvalidRequest({
        message: "The cursor names this Crawl's last page or a later one, after which no part follows"
      })
    }
    const kindNamed = { kind: "crawl" } as const
    return next === undefined
      ? { ...kindNamed, pages: part }
      : { ...kindNamed, pages: part, next: batchCursor(crawl, next) }
  })

  const events = (
    crawl: JobId,
    options?: { readonly after?: number; readonly eachRead?: JobQueue.EachRead }
  ): Stream.Stream<CrawlEvent, NotFound | Internal> =>
    // A page's event gives its URL and depth, the one part of its item a
    // follower needs, and nothing of the Crawl's request it carries.
    queue.events(kind, crawl, { ...options, inputPath: "$.page", maxBytes: JobPages.maxPartKeptBytes }).pipe(
      Stream.mapEffect(toEvent),
      Stream.mapError(asContractError),
      Stream.withSpan("Crawler.events")
    )

  const event = Effect.fn("Crawler.event")(function*(
    crawl: JobId,
    sequence: number,
    options: { readonly eachRead?: JobQueue.EachRead } = {}
  ) {
    // A read's bound of no bytes takes its first event, and after it only
    // events whose items take no bytes, which no page's does. The stream of
    // an ended job gives its end again to a follower past it, under the
    // end's own number, which is then not `sequence`.
    const first = yield* queue.events(kind, crawl, {
      ...options,
      after: sequence - 1,
      inputPath: "$.page",
      maxBytes: 0
    }).pipe(Stream.take(1), Stream.runHead)
    return Option.isSome(first) && first.value.sequence === sequence
      ? Option.some(yield* toEvent(first.value))
      : Option.none<CrawlEvent>()
  }, Effect.mapError(asContractError))

  const cancel = Effect.fn("Crawler.cancel")(function*(crawl: JobId) {
    // Another kind's job is not cancelled as a Crawl.
    const found = yield* queue.get(crawl).pipe(Effect.mapError(asContractError))
    if (found.kind !== kind.name) return yield* Effect.fail(JobPages.notFound("Crawl"))
    return yield* crawlRead(crawl, queue.cancel(crawl).pipe(Effect.mapError(asContractError)))
  })

  return Crawler.of({ submit, submitAndRead, get, pages, events, event, cancel })
})

/** The Crawler as a Layer, on the job queue, whose Engine runs a handler of `makeHandler`. */
export const layer = Layer.effect(Crawler, make())

/**
 * The handler of Crawls on the Engine's Fetcher and Guard, with one set of
 * robots.txt files for every Crawl the Engine runs, read in the scope it is
 * made in, whose close stops the reads still going on.
 */
export const handler = Effect.fn("Crawler.handler")(function*(options: HandlerOptions) {
  const fetcher = yield* Fetcher
  return makeHandler(fetcher, yield* Guard, yield* RobotsTxts.make(fetcher), options)
})
