// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Cause, Effect, Exit, Schema } from "effect"
import {
  batchCursor,
  BatchEvent,
  BatchRequest,
  CrawlEvent,
  CrawlPart,
  CrawlRequest,
  CrawlResponse,
  decodeCrawlRequest,
  defaultCrawlLimit,
  FetchRequest,
  HttpUrl,
  JobId,
  maxBatchUrls,
  maxCrawlLimit,
  maxDiscoveryRuleLength,
  maxDiscoveryRules,
  maxDiscoveryUrlLength,
  maxFetchUrls,
  toErrorReport
} from "../src/index.ts"

const start = "https://example.com/docs/"

/** The error report a request that `decodeCrawlRequest` refuses ends with. */
const refusal = (input: unknown) => Effect.flip(decodeCrawlRequest(input)).pipe(Effect.map(toErrorReport))

/** The message of the `InvalidRequest` a request is refused with, and the failure as Effect renders it. */
const refusalWhole = (input: unknown) =>
  Effect.gen(function*() {
    const exit = yield* Effect.exit(decodeCrawlRequest(input))
    if (Exit.isSuccess(exit)) return assert.fail("Expected the request to be refused")
    const error = Cause.squash(exit.cause)
    assert.instanceOf(error, Error)
    return { message: error.message, rendered: Cause.pretty(exit.cause) }
  })

/** What a refusal writes in place of a key the request's schema does not declare. */
const unknownField = "[a field the contract does not know]"

const isTaken = (input: unknown) => Effect.map(Effect.exit(decodeCrawlRequest(input)), Exit.isSuccess)

describe("decodeCrawlRequest", () => {
  it("takes a start URL, the discovery's rules, a limit, and each option of a Batch's as a Batch takes it", () => {
    // Each option is a Batch's own schema of it, so that an option a Batch
    // takes, refuses or bounds otherwise, a Crawl does alike, and one this
    // test does not name fails it. `screenshot` each declares only to refuse.
    const { screenshot: _screenshot, urls: _urls, ...batchFields } = BatchRequest.fields
    const crawlOwn = [
      "url",
      "include",
      "exclude",
      "maxDepth",
      "scope",
      "ignoreRobotsTxt",
      "limit",
      "webhook",
      "screenshot"
    ]
    assert.deepStrictEqual(
      Object.keys(CrawlRequest.fields).toSorted(),
      [...crawlOwn, ...Object.keys(batchFields)].toSorted()
    )
    for (const [name, schema] of Object.entries(batchFields)) {
      assert.strictEqual(Reflect.get(CrawlRequest.fields, name), schema, name)
    }
  })

  it.effect("fills in the discovery's defaults, a limit of 100 and a Fetch's own, and none for the rules or the depth", () =>
    Effect.gen(function*() {
      const crawl = yield* decodeCrawlRequest({ url: start })
      assert.strictEqual(crawl.url, start)
      assert.strictEqual(crawl.scope, "site")
      assert.isFalse(crawl.ignoreRobotsTxt)
      assert.strictEqual(crawl.limit, defaultCrawlLimit)
      assert.strictEqual(defaultCrawlLimit, 100)
      assert.isUndefined(crawl.include)
      assert.isUndefined(crawl.exclude)
      assert.isUndefined(crawl.maxDepth)
      const {
        url: _url,
        include: _include,
        exclude: _exclude,
        maxDepth: _maxDepth,
        scope: _scope,
        ignoreRobotsTxt: _ignoreRobotsTxt,
        limit: _limit,
        ...shared
      } = crawl
      const { url: _fetchUrl, screenshot: _screenshot, ...defaults } = new FetchRequest({
        url: yield* Schema.decodeEffect(HttpUrl)(start)
      })
      assert.deepStrictEqual(shared, defaults)
    }))

  it("fills in the same defaults when a request is constructed in code", () => {
    const crawl = CrawlRequest.make({ url: Schema.decodeSync(HttpUrl)(start) })
    assert.strictEqual(crawl.limit, defaultCrawlLimit)
    assert.strictEqual(crawl.scope, "site")
    assert.isFalse(crawl.ignoreRobotsTxt)
    assert.deepStrictEqual(crawl.formats, new FetchRequest({ url: crawl.url }).formats)
  })

  it.effect("takes the discovery's fields and the limit at their bounds, beside options of a Fetch", () =>
    Effect.gen(function*() {
      const input = {
        url: start,
        include: Array.from({ length: maxDiscoveryRules }, (_, index) => `/docs/${index}*`),
        exclude: [`/${"a".repeat(maxDiscoveryRuleLength - 1)}`, "*.pdf$"],
        maxDepth: 0,
        scope: "path",
        ignoreRobotsTxt: true,
        limit: maxCrawlLimit,
        formats: ["markdown", "links"],
        mode: "http",
        timeoutMs: 30_000,
        maxAgeMs: 0,
        blockedPage: true
      }
      const crawl = yield* decodeCrawlRequest(input)
      assert.lengthOf(crawl.include ?? [], maxDiscoveryRules)
      assert.strictEqual(crawl.maxDepth, 0)
      assert.strictEqual(crawl.scope, "path")
      assert.isTrue(crawl.ignoreRobotsTxt)
      assert.strictEqual(crawl.limit, maxCrawlLimit)
      assert.strictEqual(crawl.mode, "http")
      assert.isTrue(crawl.blockedPage)
      assert.isTrue(yield* isTaken({ url: start, limit: 1 }))
    }))

  it("takes at most as many pages as a job holds items, which is as many as a Batch's URLs", () => {
    assert.strictEqual(maxCrawlLimit, 10_000)
    assert.strictEqual(maxCrawlLimit, maxBatchUrls)
  })

  it.effect.each([
    ["no URL", {}],
    ["a list of URLs, which is a Batch's", { urls: [start] }],
    ["a relative URL", { url: "/docs/" }],
    ["a limit of 0", { url: start, limit: 0 }],
    ["a limit past the greatest", { url: start, limit: maxCrawlLimit + 1 }],
    ["a limit that is no whole number", { url: start, limit: 1.5 }],
    ["a negative depth", { url: start, maxDepth: -1 }],
    ["an unknown scope", { url: start, scope: "web" }],
    ["a rule that is no path pattern", { url: start, include: ["docs"] }],
    ["more rules than a list takes", { url: start, exclude: Array.from({ length: maxDiscoveryRules + 1 }, () => "/") }],
    ["a misspelled option", { url: start, limits: 10 }],
    ["an unknown field within an option", { url: start, retryRules: { unknown: true } }]
  ])("refuses %s with invalid_request", ([, input]) =>
    Effect.gen(function*() {
      const report = yield* refusal(input)
      assert.strictEqual(report.type, "invalid_request")
    }))

  it.effect("refuses a Screenshot, which a Crawl does not take, naming it, however it is decoded", () =>
    Effect.gen(function*() {
      const report = yield* refusal({ url: start, screenshot: { area: "page" } })
      assert.include(report.message, "A Crawl takes no Screenshot")
      assert.include(report.message, `["screenshot"]`)
      const error = yield* Effect.flip(Schema.decodeUnknownEffect(CrawlRequest)({ url: start, screenshot: {} }))
      assert.include(error.message, "A Crawl takes no Screenshot")
    }))

  it.effect("quotes none of the request's rules or its URL in a refusal", () =>
    Effect.gen(function*() {
      const secret = "s3cr3t-token"
      for (
        const input of [
          { url: `${start}?token=${secret}`, include: [`/private/${secret}`], limit: 0 },
          { url: start, exclude: [`/${secret}`, `no-slash-${secret}`] },
          { url: start, include: [`/${secret}`.repeat(maxDiscoveryRuleLength)] }
        ]
      ) {
        const report = yield* refusal(input)
        assert.notInclude(report.message, secret)
      }
    }))

  it.effect("quotes no key the request's schema does not declare, at its top or within an option", () =>
    Effect.gen(function*() {
      const secret = "s3cr3t-token"
      const cases = [
        { input: { url: start, include: [`/${secret}`], [secret]: true }, at: unknownField },
        {
          input: { url: start, [`?token=${secret}`]: true, other: 1 },
          at: unknownField,
          count: "The request holds 2 fields the contract does not know"
        },
        { input: { url: start, include: [`*${secret}$`], [`*${secret}$`]: true }, at: unknownField },
        { input: { url: start, retryRules: { [`*${secret}$`]: true } }, at: `["retryRules"]${unknownField}` },
        {
          input: { url: start, waitFor: { type: "selector", selector: "main", [secret]: true } },
          at: `["waitFor"]${unknownField}`
        }
      ]
      for (const { at, count, input } of cases) {
        const { message, rendered } = yield* refusalWhole(input)
        assert.include(message, `at ${at}`)
        if (count !== undefined) assert.include(message, count)
        for (const text of [message, rendered]) assert.notInclude(text, secret)
      }
    }))

  it.effect("names a key only where the schema declares it, and counts every other at the top", () =>
    Effect.gen(function*() {
      // `selector` is declared within `waitFor` and an action, not at the top.
      const top = yield* refusalWhole({ url: start, selector: true, delay: true, extra: true })
      assert.include(top.message, `at ${unknownField}`)
      assert.notInclude(top.message, `["selector"]`)
      assert.include(top.message, "The request holds 3 fields the contract does not know")
      // `maxAttempts` is declared within the Retry Rules, not within a wait condition.
      const nested = yield* refusalWhole({
        url: start,
        waitFor: { type: "selector", selector: "main", maxAttempts: 1 }
      })
      assert.include(nested.message, `at ["waitFor"]${unknownField}`)
      assert.notInclude(nested.message, "maxAttempts")
    }))

  it.effect("names each key the request's schema declares, within an option too", () =>
    Effect.gen(function*() {
      const cases = [
        { fields: { waitFor: { type: "selector", selector: 5 } }, at: `["waitFor"]["selector"]` },
        { fields: { retryRules: { maxAttempts: "two" } }, at: `["retryRules"]["maxAttempts"]` },
        { fields: { actions: [{ type: "click", selector: 1 }] }, at: `["actions"][0]["selector"]` },
        { fields: { limit: 0 }, at: `["limit"]` }
      ]
      for (const { at, fields } of cases) {
        const { message } = yield* refusalWhole({ url: start, ...fields })
        assert.include(message, `at ${at}`)
      }
    }))
})

const queued = (position: number) => ({ url: `https://example.com/${position}`, status: "queued", depth: 1 })

const meta = {
  requestId: "r1",
  status: 200,
  verdict: "ok",
  mode: "headless",
  session: { id: "s1", os: "windows" },
  cached: false,
  attempts: 1,
  timingsMs: { total: 1_200 },
  cost: { bytes: 2_048, browserMs: 1_150, price: 0.000336 }
}

/** How a page's Fetch ran until the Crawl stopped it, as a skipped page gives it. */
const stoppedMeta = {
  mode: "headless",
  session: { id: "s1", os: "windows" },
  attempts: 1,
  timingsMs: { total: 300 },
  cost: { bytes: 512, browserMs: 280 }
}

const succeeded = {
  url: start,
  status: "succeeded",
  depth: 0,
  links: { found: 12, added: 9, dropped: 0 },
  data: { url: start, markdown: "# Docs" },
  meta
}

describe("CrawlResponse", () => {
  it.effect("gives the Crawl, its limit, its pages by where they are and the URLs dropped, with its request's id alone", () =>
    Effect.gen(function*() {
      const wire = {
        data: {
          kind: "crawl",
          id: "job-1",
          status: "running",
          submittedAt: "2026-12-01T23:00:00.000Z",
          limit: 100,
          pages: { total: 3, queued: 1, running: 1, succeeded: 0, failed: 0, skipped: 1, cancelled: 0 },
          dropped: 0
        },
        meta: { requestId: "r1" }
      }
      const decode = Schema.decodeUnknownEffect(CrawlResponse)
      assert.deepStrictEqual<unknown>(yield* Schema.encodeEffect(CrawlResponse)(yield* decode(wire)), wire)
      for (
        const data of [
          { ...wire.data, kind: "batch" },
          { ...wire.data, limit: 0 },
          { ...wire.data, limit: maxCrawlLimit + 1 }
        ]
      ) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(decode({ ...wire, data }))))
      }
    }))
})

describe("CrawlPart", () => {
  const decode = Schema.decodeUnknownEffect(CrawlPart)
  const encode = Schema.encodeEffect(CrawlPart)

  it.effect("gives pages of every status with their depths, and the cursor to the next part while more remain", () =>
    Effect.gen(function*() {
      const wire = {
        kind: "crawl",
        pages: [
          succeeded,
          {
            url: "https://example.com/old",
            status: "skipped",
            depth: 1,
            reason: "outOfScope",
            redirectedTo: "https://other.example/new"
          },
          { url: start, status: "skipped", depth: 0, reason: "disallowed" },
          {
            url: "https://example.com/moved",
            status: "skipped",
            depth: 2,
            reason: "disallowed",
            redirectedTo: "https://example.com/private/"
          },
          { url: "https://example.com/long", status: "skipped", depth: 1, reason: "tooLong" },
          {
            url: "https://example.com/broken",
            status: "failed",
            depth: 1,
            error: { type: "navigation_failed", message: "The page could not be loaded", retryable: true }
          },
          {
            url: "https://example.com/huge",
            status: "failed",
            depth: 2,
            error: {
              type: "invalid_request",
              message: "The page's result passes the bytes the job keeps",
              retryable: false
            },
            links: { found: 2, added: 0, dropped: 2 }
          },
          queued(4),
          { ...queued(5), status: "running" },
          { ...queued(6), status: "cancelled" }
        ],
        next: batchCursor(JobId.make("job-1"), 6)
      }
      assert.deepStrictEqual<unknown>(yield* encode(yield* decode(wire)), wire)
    }))

  it.effect("gives the start URL's page as the request gave it, every URL of up to 8,000 UTF-16 code units, a page robots.txt disallows at its own URL, and one that redirected with its cost", () =>
    Effect.gen(function*() {
      const longest = `https://example.com/${"a".repeat(maxDiscoveryUrlLength - "https://example.com/".length)}`
      assert.lengthOf(longest, maxDiscoveryUrlLength)
      const pages = [
        { ...succeeded, url: `${start}#intro` },
        { ...queued(1), url: longest },
        { url: start, status: "skipped", depth: 0, reason: "outOfScope", redirectedTo: longest },
        // robots.txt read again may disallow a page found before at its own URL.
        { url: "https://example.com/gone", status: "skipped", depth: 3, reason: "disallowed" },
        // A page that redirected, or went by itself, to a URL that is no http URL, which no redirectedTo holds.
        { url: "https://example.com/data", status: "skipped", depth: 2, reason: "outOfScope", meta: stoppedMeta },
        // A redirect is a page of its own; the page that redirected gives what its Fetch cost until then.
        {
          url: "https://example.com/a",
          status: "skipped",
          depth: 1,
          reason: "redirected",
          redirectedTo: "https://example.com/a/",
          links: { found: 1, added: 1, dropped: 0 },
          meta: stoppedMeta
        }
      ]
      for (const page of pages) {
        const wire = { kind: "crawl", pages: [page] }
        assert.deepStrictEqual<unknown>(yield* encode(yield* decode(wire)), wire)
      }
    }))

  it.effect("refuses a part of no pages or more than a Fetch's, a page without its depth or its links, a skip without where it led, and a URL too long or a found one with its fragment", () =>
    Effect.gen(function*() {
      const many = Array.from({ length: maxFetchUrls + 1 }, (_, index) => queued(index))
      const { depth: _depth, ...noDepth } = queued(0)
      const { links: _links, ...noLinks } = succeeded
      const tooLong = `https://example.com/${"a".repeat(maxDiscoveryUrlLength + 1 - "https://example.com/".length)}`
      assert.lengthOf(tooLong, maxDiscoveryUrlLength + 1)
      for (
        const pages of [
          [],
          many,
          [noDepth],
          [noLinks],
          [{ ...queued(0), depth: -1 }],
          [{ ...succeeded, links: { found: 1, added: 1 } }],
          [{ url: start, status: "skipped", depth: 0, reason: "tooDeep" }],
          [{ url: start, status: "skipped", depth: 1, reason: "excluded" }],
          [{ url: start, status: "skipped", depth: 0, reason: "alreadyFound", redirectedTo: "https://example.com/a" }],
          [{
            url: start,
            status: "skipped",
            depth: 0,
            reason: "redirected",
            links: { found: 1, added: 1, dropped: 0 }
          }],
          // What the Crawl did with a target, for a page that redirected alone.
          [{ url: start, status: "skipped", depth: 0, reason: "redirected", redirectedTo: "https://example.com/a" }],
          [{
            url: start,
            status: "skipped",
            depth: 0,
            reason: "outOfScope",
            redirectedTo: "https://other.example/",
            links: { found: 1, added: 0, dropped: 0 }
          }],
          [{ url: start, status: "skipped", depth: 0, reason: "tooLong", redirectedTo: "https://example.com/" }],
          [{ url: start, status: "skipped", depth: 0, reason: "outOfScope", redirectedTo: "/relative" }],
          [{
            url: start,
            status: "skipped",
            depth: 0,
            reason: "outOfScope",
            redirectedTo: tooLong
          }],
          [{ ...queued(0), url: tooLong }],
          // Code units, not code points: 4,001 characters of two units each.
          [{ ...queued(0), url: `https://example.com/${String.fromCodePoint(0x1f30d).repeat(4_001)}` }],
          [{ ...queued(0), url: "https://example.com/found#part" }],
          [{ ...succeeded, depth: 1, url: "https://example.com/found#part" }],
          [{
            url: start,
            status: "skipped",
            depth: 0,
            reason: "outOfScope",
            redirectedTo: "https://other.example/#part"
          }],
          [{ url: "https://example.com/a#b", status: "skipped", depth: 1, reason: "disallowed" }]
        ]
      ) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(decode({ kind: "crawl", pages }))), JSON.stringify(pages[0]))
      }
    }))

  it.effect("keeps a failed page's meta only once an attempt began, as a Batch's", () =>
    Effect.gen(function*() {
      const failed = {
        url: start,
        status: "failed",
        depth: 0,
        error: {
          type: "forbidden_target",
          message: "The page's address is not one the Engine reaches",
          retryable: false
        },
        meta
      }
      assert.isTrue(Exit.isFailure(yield* Effect.exit(decode({ kind: "crawl", pages: [failed] }))))
    }))
})

describe("CrawlEvent", () => {
  const decode = Schema.decodeUnknownEffect(CrawlEvent)
  const encode = Schema.encodeEffect(CrawlEvent)

  it.effect("gives each page's end, a wait and its end, each of a type a Batch's events do not have, then jobEnded", () =>
    Effect.gen(function*() {
      const events = [
        { type: "crawlPageEnded", sequence: 1, position: 0, page: succeeded },
        { type: "crawlWaiting", sequence: 2, reason: "storage" },
        { type: "crawlResumed", sequence: 3 },
        {
          type: "crawlPageEnded",
          sequence: 4,
          position: 1,
          page: {
            url: "https://example.com/a",
            status: "skipped",
            depth: 1,
            reason: "redirected",
            redirectedTo: "https://example.com/a/",
            links: { found: 1, added: 0, dropped: 0 },
            meta: stoppedMeta
          }
        },
        { type: "jobEnded", kind: "crawl", sequence: 5, status: "completed" }
      ]
      for (const event of events) assert.deepStrictEqual<unknown>(yield* encode(yield* decode(event)), event)
      const types = CrawlEvent.members.map((member) => member.fields.type.literal)
      for (const member of BatchEvent.members) assert.notInclude(types, member.fields.type.literal)
    }))

  it.effect("refuses a page that has not ended, an end of another kind's, a Batch's page event, and a sequence of 0", () =>
    Effect.gen(function*() {
      for (
        const event of [
          { type: "crawlPageEnded", sequence: 1, position: 0, page: queued(0) },
          { type: "jobEnded", kind: "batch", sequence: 2, status: "completed" },
          { type: "jobEnded", kind: "map", sequence: 2, status: "completed" },
          { type: "pageEnded", sequence: 1, position: 0, page: succeeded },
          // The first event is numbered 1, whatever its type.
          { type: "crawlPageEnded", sequence: 0, position: 0, page: succeeded },
          { type: "crawlWaiting", sequence: 0, reason: "storage" },
          { type: "crawlResumed", sequence: 0 },
          { type: "jobEnded", kind: "crawl", sequence: 0, status: "completed" }
        ]
      ) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(decode(event))), event.type)
      }
    }))
})
