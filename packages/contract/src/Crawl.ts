// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"
import { BatchPart, maxBatchUrls } from "./Batch.ts"
import { HttpUrl, httpUrlRule, requestMetaAlone } from "./Common.ts"
import { CrawlWebhook } from "./CrawlWebhook.ts"
import { requestDecoder } from "./Decoding.ts"
import { discoveryFields, maxDiscoveryUrlLength } from "./Discovery.ts"
import { metaOnlyAfterAttempts } from "./Errors.ts"
import { FailedPage, fetchOptionFields, maxFetchUrls, SucceededPage } from "./Fetch.ts"
import { FailureMeta } from "./FetchMeta.ts"
import { described } from "./Field.ts"
import { JobEnded, JobId, JobKind, JobStatus } from "./Job.ts"
import { argumentsJsonSchema, declaredAt } from "./JsonSchemas.ts"

/**
 * The most pages one Crawl takes, its start URL's among them: 10,000, the
 * most items the Engine's job queue holds in one job, which is as many as a
 * Batch's URLs, `maxBatchUrls`. A Crawl is a job whose pages are its items,
 * so a greater limit could not be kept.
 */
export const maxCrawlLimit = maxBatchUrls

/**
 * The most pages a Crawl takes when its request names no `limit`: 100. Each
 * page is loaded in a Session of its own and waits its turn under its Site's
 * politeness limits, which start a new request of a Site at most once a
 * second by default, so 100 pages of one Site take at least 99 seconds
 * between the first's start and the last's, a few minutes as pages commonly
 * load, not hours, and their results stay few
 * enough to read in a sitting. A caller that wants more of a Site names a
 * greater `limit`, up to `maxCrawlLimit`.
 */
export const defaultCrawlLimit = 100

/** A Crawl's `limit`: a whole number of pages from 1 to `maxCrawlLimit`. */
const CrawlLimit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxCrawlLimit }))

/**
 * Crawl a Site: fetch the start URL's page, then the pages it links to that
 * the request's rules take, and theirs in turn, as a job, until no page
 * found is left that the rules take or the Crawl has `limit` pages. Each
 * page is fetched as a Fetch of its URL with this request's other fields
 * would be, in a Fresh Session of its own, and is a request of its Site
 * under the politeness limits; `timeoutMs` is each page's own time, which
 * its wait for a turn counts against.
 *
 * Which found URLs it fetches is the discovery's, as a Map's are: in its
 * `scope`, no deeper than `maxDepth`, matching its `include` rules and none
 * of its `exclude` rules, allowed by their origin's robots.txt unless the
 * request ignores it, and each URL once, however a Site spells it. The start
 * URL is judged by robots.txt alone, since it sets the scope. A redirect is
 * never followed within its page: its page ends `skipped`
 * (`CrawlSkippedPage`), and its target, never requested from that page, is
 * judged as a URL found at the page's depth, and added as a page of its own
 * when the rules take it, so that each URL is requested once, however many
 * pages lead to it. A redirect of the start URL's page is judged as the start
 * URL is, by its Site and robots.txt alone, so that a start URL that leads to
 * its Site's page, as from `http` to `https` or from the bare host to `www`,
 * is crawled from there, as if the request had named it. A redirect to
 * another Site, of the start URL or of the page a redirect within its Site
 * led to, ends the Crawl at that page, since a Crawl never leaves the Site
 * its request named: the page is skipped, `outOfScope`, its target never
 * requested and given in `redirectedTo`, and no other page is taken. A
 * target of a scheme other than `http` or `https` or with a user name or
 * password, which the Fetcher refuses before any rule is asked, skips the
 * page `outOfScope` with no `redirectedTo`; any other target past
 * `maxDiscoveryUrlLength`, whose length is judged before its Site, skips it
 * `tooLong`, with no `redirectedTo` either. As any page, it ends `failed`
 * instead when its result would pass the bytes the job keeps. A caller who
 * wants that other Site starts a Crawl at its `redirectedTo` when the page
 * gives one. A navigation a page starts itself,
 * by a script or a refresh, is judged once it has loaded, at the URL it ended
 * on, and a page refused there is `skipped` too, its content not kept and no
 * page added from its links, which the Engine may have read as it loaded the
 * page.
 *
 * Besides its `url`, its discovery's rules and its `limit`, a Crawl takes
 * these fields of a `FetchRequest`, with their defaults, for each of its
 * pages, as a Batch does: `formats`, `mode`, `httpInAuto`, `country`,
 * `persona`, `referer`, `fullPage`, `timeoutMs`, `waitFor`, `actions`,
 * `humanize`, `maxAgeMs`, `retryRules` and `blockedPage`. It reads each
 * page's links whether or not `formats` names `links`, and gives them only
 * when it does. It takes no `screenshot`, as a Batch takes none: a job's
 * results are kept in the Engine's database, which is no place for images.
 * A request that names one is refused, however it is decoded.
 *
 * A Crawl keeps its pages and their results until it expires, within the
 * same bounds a Batch keeps them in: at most the bytes the Engine's settings
 * give a job, and at most `maxBatchPageResultBytes` for one page's result.
 * Its refused pages count toward those bytes as a Batch's do, so a Crawl
 * near its bound adds fewer of the pages it finds than with
 * `blockedPage: false`, which leaves them out.
 *
 * Decoding this schema leaves out any other field a request names, so an
 * interface decodes a request with `decodeCrawlRequest`, which refuses it.
 */
export class CrawlRequest extends Schema.Class<CrawlRequest>("CrawlRequest")({
  /**
   * The URL to start from: it sets the Site, the host or the path the Crawl
   * keeps to (`scope`), and its page is the first fetched. The Engine
   * refuses one longer than `maxDiscoveryUrlLength` UTF-16 code units, as
   * given or in the one form it keeps each URL by. A redirect to another
   * Site, of this URL or of the page a redirect within its Site led to, ends
   * the Crawl at that page: skipped, `outOfScope`, its target never
   * requested and given in `redirectedTo`; but `outOfScope` with no
   * `redirectedTo` for a target of a scheme other than `http` or `https` or
   * with a user name or password, and otherwise skipped `tooLong`, with no
   * `redirectedTo`, for a target past the longest URL taken. As any page, it
   * ends `failed` instead when its result would pass the bytes the job
   * keeps. A caller who wants that other Site starts a Crawl at its
   * `redirectedTo` when the page gives one.
   */
  url: described(
    HttpUrl,
    `The URL to start from, which sets the Site the Crawl keeps to and is its first page: ${httpUrlRule}; the Engine refuses one longer than ${maxDiscoveryUrlLength} UTF-16 code units, as given or as the Crawl keeps it. A redirect to another Site, of this URL or of the page a redirect within its Site led to, ends the Crawl at that page: skipped, outOfScope, its target never requested and given in redirectedTo; but outOfScope with no redirectedTo for a target of a scheme other than http or https or with a user name or password, and otherwise skipped tooLong, with no redirectedTo, for a target past the longest URL taken. As any page, it ends failed instead when its result would pass the bytes the job keeps. To crawl that other Site, start a Crawl at the page's redirectedTo when it gives one`
  ),
  ...discoveryFields,
  /**
   * The most pages to take, the start URL's among them, from 1 to
   * `maxCrawlLimit`, `defaultCrawlLimit` by default. Once it has that many,
   * the Crawl adds no page it finds after, and ends when they have. A
   * redirect's target is a page of its own, so each redirect takes one.
   */
  limit: described(
    CrawlLimit,
    `The most pages to take, the start URL's among them, from 1 to ${maxCrawlLimit}; once it has that many, the Crawl adds no page it finds after`,
    { default: defaultCrawlLimit }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(defaultCrawlLimit)),
    Schema.withConstructorDefault(Effect.succeed(defaultCrawlLimit))
  ),
  /**
   * Where the Crawl's events are posted as they happen, signed
   * (`CrawlWebhook`). The Engine keeps its secret beside the Crawl, apart
   * from the request each page keeps, until the Crawl is removed. A delivery
   * not yet sent keeps the Crawl past its time, as before it, for a day at
   * most, and is removed with it after that.
   */
  webhook: Schema.optionalKey(described(
    CrawlWebhook,
    "Where each of the Crawl's events of the kinds it names is posted as it happens, signed as the Standard Webhooks specification signs a message. A delivery the receiver does not answer with a 2xx is tried again, with waits between the tries; one whose tries have all failed is given up, never sent again, and counted in the Crawl's webhook.givenUp, and the Crawl's next delivery goes on. A receiver may be sent an event more than once, and tells a repeat by its webhook-id, the same at each try"
  )),
  ...fetchOptionFields,
  /**
   * Never given: a Crawl takes no Screenshot. Declared in place of a
   * Fetch's so that the schema refuses one by name, where it would leave out
   * a field it does not know.
   */
  screenshot: Schema.optionalKey(
    Schema.Never.annotate({
      message: "A Crawl takes no Screenshot",
      description: "Never given: a Crawl takes no Screenshot"
    })
  )
}) {}

/**
 * Decodes a Crawl as an interface receives it. A request that names a field
 * a Crawl does not take, at its top or within one of its fields, as a
 * `screenshot` or a misspelled option, fails with `InvalidRequest` rather
 * than running without it: no caller waits on a Crawl, so an option it went
 * without would show only in its results. The message names the first
 * problem and quotes none of the request's values, neither its URL nor its
 * rules. It names a key where the request's schema declares it, at any
 * depth, as `["waitFor"]["selector"]`, and says of any other, a key the
 * schema declares only elsewhere among them, that the request holds a field
 * the contract does not know, never its name: such a key is the caller's
 * text, and can hold the URL or a rule in any form.
 */
export const decodeCrawlRequest = Effect.fn("CrawlRequest.decode")(
  requestDecoder(CrawlRequest, declaredAt(argumentsJsonSchema(CrawlRequest)))
)

const Count = Schema.Natural

/**
 * A URL of a Crawl's answers, of at most `maxDiscoveryUrlLength` UTF-16 code
 * units, the longest the Crawl takes, as given or as found. The bound is
 * checked in code units, as the Engine measures a URL, so the served
 * document states it in the field's description, not as a `maxLength`,
 * which counts code points.
 */
const CrawlUrl = HttpUrl.check(
  Schema.makeFilter((url: string) =>
    url.length <= maxDiscoveryUrlLength
      ? undefined
      : `Expected a URL of at most ${maxDiscoveryUrlLength} UTF-16 code units`
  )
)

/**
 * Holds a URL to having no fragment, as each URL a Crawl found or a page led
 * to is kept without one: a check a client that reads a Crawl openly makes
 * too.
 */
export const withoutFragment = Schema.makeFilter((url: string) =>
  url.includes("#") ? "Expected a URL without its fragment" : undefined
)

/** A page's URL in a Crawl, beside each field that holds one. */
const crawlPageUrl = {
  url: described(
    CrawlUrl,
    `The page's URL: for the start URL's page, at depth 0, the URL as the request gave it; for every other, the URL found, without its fragment; at most ${maxDiscoveryUrlLength} UTF-16 code units`
  )
}

/**
 * Holds a page's URL to its depth: a page found, at a depth past 0, has its
 * URL without a fragment; the start URL's page has it as the request gave it.
 * A check of every page of a Crawl, which a client that reads one openly
 * makes too.
 */
export const foundWithoutFragment = Schema.makeFilter((page: { readonly url: string; readonly depth: number }) =>
  page.depth === 0 || !page.url.includes("#") ? undefined : "Expected a page found without its URL's fragment"
)

/** How far a page is from the start URL, beside each page of a Crawl. */
const depth = {
  depth: described(
    Count,
    "How many links from the start URL the page was found, 0 for the start URL; a URL a page redirected to counts as many links as the page"
  )
}

/**
 * What a Crawl did with the links of a page it fetched: how many URLs the
 * page links to, as the `links` Format gives them, each once; how many of
 * them it added as pages of its own, each new to the Crawl and taken by its
 * rules and robots.txt; and how many it took but did not add, past its
 * `limit`, past the most one page adds, past the bytes the job keeps, or
 * past the room the Engine keeps free on its disk for its writes, or
 * because its database refused to write them for good, as a full disk does
 * when that room's check passed, so that the page's own result was written
 * without them. The rest it had found already, or its rules or robots.txt
 * refused.
 */
export const CrawlLinks = Schema.Struct({
  found: described(Count, "How many URLs the page links to, each once"),
  added: described(Count, "How many of them the Crawl added as pages of its own"),
  dropped: described(
    Count,
    "How many of them the rules took that the Crawl did not add: past its limit, past the most one page adds, past the bytes the job keeps, past the room the Engine keeps free on its disk, or refused for good by its database, as a full disk refuses a write"
  )
})
export type CrawlLinks = typeof CrawlLinks.Type

/** A page of a Crawl that was fetched, as a Batch's is, with its depth and what the Crawl did with its links. */
export const CrawlSucceededPage = Schema.Struct({
  ...SucceededPage.fields,
  ...crawlPageUrl,
  ...depth,
  links: described(CrawlLinks, "What the Crawl did with the page's links")
}).check(foundWithoutFragment)
export type CrawlSucceededPage = typeof CrawlSucceededPage.Type

/**
 * A page of a Crawl that ended with an error, as a Batch's does, with its
 * depth. A page whose links are too long to read within the bound of a
 * page's Formats fails, as a Fetch of it does, so that no page is given as
 * one that links nowhere when its links were not read. A page that failed
 * after its links were read, as one whose result would pass the bytes the
 * job keeps, has `links` too, since the Crawl may have added pages from it.
 */
export const CrawlFailedPage = Schema.Struct({
  ...FailedPage.fields,
  ...crawlPageUrl,
  ...depth,
  links: Schema.optionalKey(
    described(
      CrawlLinks,
      "What the Crawl did with the page's links, when it read them before the page failed, as when its result would pass the bytes the job keeps"
    )
  )
}).check(metaOnlyAfterAttempts(), foundWithoutFragment)
export type CrawlFailedPage = typeof CrawlFailedPage.Type

/**
 * Why a Crawl did not keep a page, or did not follow it where it led: `disallowed`,
 * its origin's robots.txt disallows it; `outOfScope`, it led outside the
 * Crawl's `scope`, as a redirect to another Site of the page the Crawl
 * starts from does, which ends the Crawl, and a caller who wants that Site
 * starts a Crawl at the page's `redirectedTo` when it gives one; `excluded`,
 * it matches an `exclude` rule; `notIncluded`, there are `include` rules and
 * it matches none; `tooLong`, it is longer than `maxDiscoveryUrlLength`;
 * `redirected`, it redirected to a URL the Crawl takes, which is a page of
 * its own, added unless the Crawl had it already or had no room for it, as
 * the Crawl's `dropped` counts. A reason may be added.
 */
export const CrawlSkipReason = Schema.Literals([
  "disallowed",
  "outOfScope",
  "excluded",
  "notIncluded",
  "tooLong",
  "redirected"
])
export type CrawlSkipReason = typeof CrawlSkipReason.Type

/**
 * What is wrong with a skipped page's fields for its `reason`, or nothing:
 * `links` exactly for `redirected`; no `redirectedTo` for `tooLong`; and one
 * for every reason but `tooLong`, `disallowed` and `outOfScope`. A client
 * that reads a reason it does not know, from a newer Engine, holds a page of
 * a reason it knows to the same.
 */
export const skippedPageProblem = (page: {
  readonly reason: string
  readonly redirectedTo?: string | undefined
  readonly links?: unknown
}): string | undefined => {
  const given = page.redirectedTo !== undefined
  if ((page.links !== undefined) !== (page.reason === "redirected")) {
    return "Expected what the Crawl did with the target for a page that redirected, and for no other"
  }
  if (page.reason === "tooLong") return given ? "Expected no URL where it led past the longest URL taken" : undefined
  // Robots.txt may disallow a page at its own URL, and a page may lead to a URL that is no http URL. Nothing in a
  // page tells that case of `outOfScope` from the others, so every one may go without its URL here: the Engine is
  // what gives it for every other.
  if (page.reason === "disallowed" || page.reason === "outOfScope") return undefined
  return given ? undefined : "Expected the URL the page led to"
}

/**
 * A page of a Crawl it did not keep: one robots.txt disallows at its own
 * URL, as a start URL; one that redirected, which the Crawl never follows
 * within the page, its target never requested from it, and adds as a page of
 * its own where its rules take it (`redirected`); or one that led to a URL
 * the Crawl does not take by a navigation the page started itself, by a
 * script or a refresh, which the browser has loaded by the time the Crawl
 * judges it. Its content is not kept, and no page is added from its links.
 * A page that went there by itself and was refused there is no skipped page:
 * it ends `failed` with `Blocked`, as a refusal at the page's own URL does,
 * and its error keeps no page from that URL (`blockedPage`). Nor does it keep
 * one from another host the Crawl takes whose robots.txt the Crawl has not
 * read yet, which it does not read for a page it only keeps, so that the
 * block is recorded at once.
 *
 * `redirectedTo` gives where the page led, without its fragment: present for
 * every reason but `tooLong`, whose URL is not given, and `disallowed`,
 * which robots.txt may give at the page's own URL; and absent for
 * `outOfScope` when the page redirected, or went by itself, to a URL that is
 * no http or https URL without credentials, which it cannot hold. `links`,
 * for a page that `redirected` alone, gives what the Crawl did with its
 * target, as with a fetched page's links: found once, and added, or dropped
 * as `dropped` says, or neither, when the Crawl had it already. `meta` gives
 * how the page's Fetch ran until the Crawl stopped it, and what it cost, as
 * a failed page's does, once one of its attempts began.
 */
export const CrawlSkippedPage = Schema.Struct({
  ...crawlPageUrl,
  status: described(Schema.Literal("skipped"), "The Crawl did not keep the page, for the reason given"),
  ...depth,
  reason: described(
    CrawlSkipReason,
    "Why: disallowed, by its origin's robots.txt; outOfScope, it led outside the Crawl's scope, as a redirect to another Site of the page the Crawl starts from does, which ends the Crawl, and a caller who wants that Site starts a Crawl at the page's redirectedTo when it gives one; excluded, by an exclude rule; notIncluded, by no include rule; tooLong, past the longest URL taken; redirected, to a URL the Crawl takes, which is a page of its own unless the Crawl had no room for it"
  ),
  redirectedTo: Schema.optionalKey(
    described(
      CrawlUrl.check(withoutFragment),
      `Where the page led, without its fragment, at most ${maxDiscoveryUrlLength} UTF-16 code units: a redirect's target, never requested from this page, or where a navigation the page started itself ended, which the browser loaded. Present but when the reason is tooLong, when it is disallowed at the page's own URL, and when it is outOfScope for a page that redirected, or went by itself, to a URL that is no http or https URL without credentials`
    )
  ),
  links: Schema.optionalKey(
    described(
      CrawlLinks,
      "For a page that redirected alone: what the Crawl did with the URL it redirected to, found once, and added, or dropped, or neither when the Crawl had it already"
    )
  ),
  meta: Schema.optionalKey(
    described(
      FailureMeta,
      "How the page's Fetch ran until the Crawl stopped it, and what it cost, once one of its attempts began"
    )
  )
}).check(foundWithoutFragment, Schema.makeFilter(skippedPageProblem))
export type CrawlSkippedPage = typeof CrawlSkippedPage.Type

/** A page of a Crawl that has ended: fetched, failed, or skipped. */
export const CrawlEndedPage = Schema.Union([CrawlSucceededPage, CrawlFailedPage, CrawlSkippedPage])
export type CrawlEndedPage = typeof CrawlEndedPage.Type

/**
 * One page of a Crawl: waiting for its turn, being fetched, ended, or
 * cancelled before it ended.
 */
export const CrawlPage = Schema.Union([
  Schema.Struct({
    ...crawlPageUrl,
    status: described(
      Schema.Literals(["queued", "running", "cancelled"]),
      "Where the page is: waiting for its turn, being fetched, or cancelled before it ended"
    ),
    ...depth
  }).check(foundWithoutFragment),
  ...CrawlEndedPage.members
])
export type CrawlPage = typeof CrawlPage.Type

/** A Crawl, and how many of its pages are where. */
export const Crawl = Schema.Struct({
  kind: described(JobKind.pick(["crawl"]), "The job's kind: a Crawl"),
  id: described(JobId, "The Crawl's id"),
  status: described(JobStatus, "Where the Crawl is"),
  submittedAt: described(Schema.DateTimeUtcFromString, "When the Crawl was submitted"),
  /** When it completed or was cancelled. */
  endedAt: Schema.optionalKey(described(Schema.DateTimeUtcFromString, "When the Crawl completed or was cancelled")),
  /**
   * When it is removed, with its results, once it has ended: by default 7
   * days after it ended (`defaultJobRetentionMs`). Its results must be read
   * before then. One whose webhook still has deliveries to send then is kept
   * past it, as before it, until they are sent, for a day at most.
   */
  expiresAt: Schema.optionalKey(
    described(
      Schema.DateTimeUtcFromString,
      "When the ended Crawl is removed, with its results; one whose webhook still has deliveries to send then is kept past it, as before it, until they are sent, for a day at most"
    )
  ),
  limit: described(CrawlLimit, "The most pages the Crawl takes, as its request gave it"),
  pages: described(
    Schema.Struct({
      total: described(Count, "How many pages the Crawl has: its start URL's, and each it added"),
      queued: described(Count, "How many wait for their turn"),
      running: described(Count, "How many are being fetched"),
      succeeded: described(Count, "How many ended with a result"),
      failed: described(Count, "How many ended with an error"),
      skipped: described(
        Count,
        "How many the Crawl did not keep: those that redirected, and those robots.txt or its rules refused where they led"
      ),
      cancelled: described(Count, "How many were cancelled before they ended")
    }),
    "How many of the Crawl's pages are where"
  ),
  dropped: described(
    Count,
    "How many URLs its pages link to that the rules took and the Crawl did not add: past its limit, past the most one page adds, past the bytes the job keeps, past the room the Engine keeps free on its disk, or refused for good by its database, as a full disk refuses a write"
  ),
  /**
   * Where the deliveries to its webhook are, for a Crawl submitted with one.
   * A reader takes a field it does not know here, which a newer Engine may
   * add.
   */
  webhook: Schema.optionalKey(described(
    Schema.Struct({
      settledThrough: described(
        Count,
        "The number of the Crawl's last event whose delivery was taken or given up, or that is of a kind the webhook did not ask for, after which the next is sent; 0 before any"
      ),
      givenUp: described(
        Count,
        "How many deliveries were given up, each after its last try failed, and never sent again"
      ),
      pending: described(
        Schema.Boolean,
        "Whether a delivery is still to be sent: its events after the last settled include one of a kind the webhook asked for"
      )
    }),
    "Where the deliveries to the Crawl's webhook are: present only for a Crawl submitted with a webhook, until its removal begins"
  ))
})
export type Crawl = typeof Crawl.Type

/**
 * The answer to a Crawl's submission: the Crawl as it then stands in
 * `data`, and in `meta` the request's id alone. It is read, followed and
 * cancelled after through the job routes, whose answers name its kind.
 */
export const CrawlResponse = Schema.Struct({
  data: described(Crawl, "The Crawl and how many of its pages are where"),
  meta: requestMetaAlone
})
export type CrawlResponse = typeof CrawlResponse.Type

/**
 * A part of a Crawl's pages, read as a Batch's are, by the same routes and
 * cursor: its pages in the order the Crawl added them, from its start URL's,
 * as they stood when it was read, up to `maxFetchUrls` of them and only as
 * many as keep the answer within `maxBatchPartBytes`; and, while pages
 * follow them, the `next` cursor, which reads the part after the last page
 * given. One page's result takes at most `maxBatchPageResultBytes`, as a
 * Batch's does, and each of its URLs at most `maxDiscoveryUrlLength` UTF-16
 * code units, so a part has room for its largest page. A Crawl that is still
 * running may add pages after the last part's: a client that wants every
 * page reads the parts again once the Crawl has ended, or follows its
 * events.
 */
export const CrawlPart = Schema.Struct({
  kind: Crawl.fields.kind,
  pages: described(
    Schema.NonEmptyArray(CrawlPage).check(Schema.isMaxLength(maxFetchUrls)),
    "The part's pages, in the order the Crawl added them, each where it is, an ended one with its result, its error or why it was skipped"
  ),
  // A Batch's own, read by the same route, so that a client is told of a Crawl's cursor what it is told of a Batch's.
  next: BatchPart.fields.next
})
export type CrawlPart = typeof CrawlPart.Type

/** An event's sequence, from 1 within its Crawl, which a stream gives as the event's id. */
const sequence = described(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  "The event's place among the Crawl's events, from 1, and its id in a stream"
)

/**
 * Where a page's end is among a Crawl's events and its pages, beside each form
 * of it: the Crawl's events', and a webhook's that leaves the page out.
 */
export const pageEndedPlace = {
  sequence,
  /** The page's place among the Crawl's pages, from 0, its start URL's. */
  position: described(Count, "The page's place among the Crawl's pages, from 0 for its start URL's")
}

/** A Crawl's page URL as its pages and events give it, for a form of a page's end that gives the URL alone. */
export const CrawlPageUrl = crawlPageUrl.url

/** A Crawl's page's depth as its pages and events give it, for a form of a page's end that gives it alone. */
export const CrawlPageDepth = depth.depth

/**
 * A step in a Crawl's progress, numbered from 1 within the Crawl, so that a
 * follower can go on after the last one it saw: one `crawlPageEnded` for
 * each page as it ends, with its result, its error or why it was skipped,
 * and for a fetched page how many URLs it links to and how many of them the
 * Crawl added; then one `jobEnded`, which names the kind `crawl`. A page
 * that a cancel stopped has no `crawlPageEnded`, and a cancelled Crawl adds
 * no page after it.
 *
 * Between them, `crawlWaiting` and `crawlResumed` say that its pages wait
 * in the queue and why, and that they start again, as a Batch's
 * `batchWaiting` and `batchResumed` do. Each type is a Crawl's own, so that
 * a follower tells a Crawl's events from a Batch's by their types.
 */
export const CrawlEvent = Schema.Union([
  Schema.Struct({
    type: described(Schema.Literal("crawlPageEnded"), "A page ended, with its result, its error or why it was skipped"),
    ...pageEndedPlace,
    page: described(CrawlEndedPage, "The page, with its result, its error or why it was skipped")
  }),
  Schema.Struct({
    type: described(Schema.Literal("crawlWaiting"), "The Crawl's pages wait, and none starts until it resumes"),
    sequence,
    /** Why the Crawl's pages wait; another reason may be added. */
    reason: described(Schema.Literal("storage"), "Why: the disk has too little room for their results")
  }),
  Schema.Struct({
    type: described(Schema.Literal("crawlResumed"), "The Crawl's pages start again after it waited"),
    sequence
  }),
  Schema.Struct({ ...JobEnded.fields, kind: Crawl.fields.kind, sequence })
])
export type CrawlEvent = typeof CrawlEvent.Type
