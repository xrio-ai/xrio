// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import {
  Cost,
  FetchRequest,
  FetchUrlsRequest,
  FetchUrlsResponse,
  type Format,
  HttpUrl,
  maxFetchUrls,
  type Mode
} from "../src/index.ts"

const decode = Schema.decodeUnknownEffect(FetchRequest)

describe("FetchRequest", () => {
  it.effect("fills in the defaults", () =>
    Effect.gen(function*() {
      const request = yield* decode({ url: "https://example.com/" })
      assert.deepStrictEqual(request.formats, ["markdown"])
      assert.strictEqual(request.mode, "auto")
      assert.strictEqual(request.fullPage, false)
      assert.strictEqual(request.timeoutMs, 60_000)
      assert.isUndefined(request.country)
      assert.isUndefined(request.persona)
      assert.isUndefined(request.referer)
      // A decoded request always has them, so its type says so: this does
      // not compile if they are typed as possibly missing.
      const filled: {
        readonly formats: ReadonlyArray<Format>
        readonly mode: Mode
        readonly fullPage: boolean
        readonly timeoutMs: number
      } = request
      assert.strictEqual(filled.timeoutMs, 60_000)
    }))

  it("fills in the same defaults when constructed in code", () => {
    const request = new FetchRequest({ url: Schema.decodeSync(HttpUrl)("https://example.com/") })
    assert.deepStrictEqual(
      [request.formats, request.mode, request.fullPage, request.timeoutMs],
      [["markdown"], "auto", false, 60_000]
    )
  })

  it.effect("keeps explicit values", () =>
    Effect.gen(function*() {
      const request = yield* decode({
        url: "http://example.com/a?b=1",
        formats: ["html", "links"],
        mode: "headless",
        country: "DE",
        persona: { os: "macos" },
        referer: "https://www.example.org/search?q=a",
        fullPage: true,
        timeoutMs: 5_000
      })
      assert.deepStrictEqual(request.formats, ["html", "links"])
      assert.strictEqual(request.country, "DE")
      assert.deepStrictEqual(request.persona, { os: "macos" })
      assert.strictEqual(request.referer, "https://www.example.org/search?q=a")
      assert.strictEqual(request.timeoutMs, 5_000)
    }))

  it.effect("takes each wait condition, an element attached unless it must be visible", () =>
    Effect.gen(function*() {
      const waitFor = (condition: unknown) =>
        decode({ url: "https://example.com/", waitFor: condition }).pipe(Effect.map((request) => request.waitFor))
      assert.isUndefined((yield* decode({ url: "https://example.com/" })).waitFor)
      assert.deepStrictEqual(yield* waitFor({ type: "selector", selector: "#price" }), {
        type: "selector",
        selector: "#price",
        visible: false
      })
      assert.deepStrictEqual(yield* waitFor({ type: "selector", selector: ".price > span", visible: true }), {
        type: "selector",
        selector: ".price > span",
        visible: true
      })
      assert.deepStrictEqual(yield* waitFor({ type: "text", text: "In stock" }), { type: "text", text: "In stock" })
      assert.deepStrictEqual(yield* waitFor({ type: "networkQuiet" }), { type: "networkQuiet" })
      assert.deepStrictEqual(yield* waitFor({ type: "time", ms: 1 }), { type: "time", ms: 1 })
      assert.deepStrictEqual(yield* waitFor({ type: "time", ms: 300_000 }), { type: "time", ms: 300_000 })
    }))

  it("fills in an attached element's default when a request with a wait condition is constructed in code", () => {
    const request = new FetchRequest({
      url: Schema.decodeSync(HttpUrl)("https://example.com/"),
      waitFor: { type: "selector", selector: "#price" }
    })
    assert.deepStrictEqual(request.waitFor, { type: "selector", selector: "#price", visible: false })
  })

  it.effect("takes null for a request that arrives from no page", () =>
    Effect.gen(function*() {
      assert.isNull((yield* decode({ url: "https://example.com/", referer: null })).referer)
    }))

  it.effect("accepts the timeout bounds", () =>
    Effect.gen(function*() {
      assert.strictEqual((yield* decode({ url: "https://example.com/", timeoutMs: 1_000 })).timeoutMs, 1_000)
      assert.strictEqual((yield* decode({ url: "https://example.com/", timeoutMs: 300_000 })).timeoutMs, 300_000)
    }))

  it.effect.each([
    ["a relative URL", { url: "/path" }],
    ["a URL with surrounding whitespace", { url: " https://example.com/ " }],
    ["a URL with a user name and password", { url: "https://user:secret@example.com/" }],
    ["a URL with a user name only", { url: "https://user@example.com/" }],
    ["a non-http URL", { url: "ftp://example.com/" }],
    ["a file URL", { url: "file:///etc/passwd" }],
    ["no formats", { url: "https://example.com/", formats: [] }],
    ["an unknown format", { url: "https://example.com/", formats: ["pdf"] }],
    ["a repeated format", { url: "https://example.com/", formats: ["markdown", "markdown"] }],
    ["a lower-case country", { url: "https://example.com/", country: "us" }],
    ["an unknown operating system", { url: "https://example.com/", persona: { os: "android" } }],
    ["an upper-case operating system", { url: "https://example.com/", persona: { os: "Windows" } }],
    ["a relative referer", { url: "https://example.com/", referer: "/results" }],
    ["a non-http referer", { url: "https://example.com/", referer: "about:blank" }],
    ["a referer with a user name and password", {
      url: "https://example.com/",
      referer: "https://user:secret@a.test/"
    }],
    ["a timeout below one second", { url: "https://example.com/", timeoutMs: 10 }],
    ["a timeout above five minutes", { url: "https://example.com/", timeoutMs: 300_001 }],
    ["a fractional timeout", { url: "https://example.com/", timeoutMs: 1_500.5 }],
    ["a wait condition of an unknown type", { url: "https://example.com/", waitFor: { type: "load" } }],
    ["a wait condition without its type", { url: "https://example.com/", waitFor: { selector: "#price" } }],
    ["an empty selector", { url: "https://example.com/", waitFor: { type: "selector", selector: "" } }],
    ["a selector condition without its selector", { url: "https://example.com/", waitFor: { type: "selector" } }],
    ["a visibility that is no boolean", {
      url: "https://example.com/",
      waitFor: { type: "selector", selector: "#price", visible: "yes" }
    }],
    ["empty text", { url: "https://example.com/", waitFor: { type: "text", text: "" } }],
    ["a wait of no time", { url: "https://example.com/", waitFor: { type: "time", ms: 0 } }],
    ["a wait above five minutes", { url: "https://example.com/", waitFor: { type: "time", ms: 300_001 } }],
    ["a fractional wait", { url: "https://example.com/", waitFor: { type: "time", ms: 1.5 } }],
    ["several wait conditions", {
      url: "https://example.com/",
      waitFor: [{ type: "networkQuiet" }, { type: "time", ms: 1_000 }]
    }]
  ])("rejects %s", ([, input]) =>
    Effect.gen(function*() {
      const exit = yield* Effect.exit(decode(input))
      assert.isTrue(Exit.isFailure(exit))
    }))
})

const decodeUrls = Schema.decodeUnknownEffect(FetchUrlsRequest)

/** `count` URLs, each another page of one Site. */
const urls = (count: number) => Array.from({ length: count }, (_, index) => `https://example.com/${index}`)

describe("FetchUrlsRequest", () => {
  it.effect("takes from 1 to 10 URLs, in order, with a Fetch's defaults for the fields its pages share", () =>
    Effect.gen(function*() {
      const one = yield* decodeUrls({ urls: urls(1) })
      assert.deepStrictEqual<ReadonlyArray<string>>(one.urls, ["https://example.com/0"])
      const ten = yield* decodeUrls({ urls: urls(maxFetchUrls) })
      assert.deepStrictEqual<ReadonlyArray<string>>(ten.urls, urls(10))
      // Every field but the URL is a Fetch's, with its default.
      const { url: _url, ...defaults } = new FetchRequest({ url: Schema.decodeSync(HttpUrl)("https://example.com/") })
      const { urls: _urls, ...shared } = one
      assert.deepStrictEqual(shared, defaults)
      const asked = yield* decodeUrls({ urls: urls(2), formats: ["links"], mode: "http", timeoutMs: 5_000 })
      const page: Omit<FetchRequest, "url"> = asked
      assert.deepStrictEqual([page.formats, page.mode, page.timeoutMs], [["links"], "http", 5_000])
    }))

  it.effect.each([
    ["no URLs", { urls: [] }],
    ["a URL that is not one", { urls: ["https://example.com/", "/path"] }],
    ["a field a Fetch refuses", { urls: urls(2), timeoutMs: 10 }],
    ["a single URL in place of the list", { url: "https://example.com/" }]
  ])("rejects %s", ([, input]) =>
    Effect.gen(function*() {
      assert.isTrue(Exit.isFailure(yield* Effect.exit(decodeUrls(input))))
    }))

  it.effect("rejects 11 URLs, saying that a Batch takes more", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(decodeUrls({ urls: urls(maxFetchUrls + 1) }))
      assert.include(error.message, "Expected at most 10 URLs; a Batch takes more")
    }))
})

describe("FetchUrlsResponse", () => {
  it.effect("gives each page its result or its error, as a Batch's ended page does", () =>
    Effect.gen(function*() {
      const meta = {
        requestId: "r1",
        status: 200,
        verdict: "ok",
        mode: "headless",
        session: { id: "s1", os: "windows" },
        cached: false,
        attempts: 1,
        timingsMs: { total: 1_200 },
        cost: { bytes: 2_048, browserMs: 1_150, llmTokens: 0, price: 0.000336 }
      }
      const wire = {
        pages: [
          { url: "https://example.com/", status: "succeeded", data: { url: "https://example.com/" }, meta },
          {
            url: "https://example.org/",
            status: "failed",
            error: { type: "timeout", message: "It took too long", retryable: true, requestId: "r2" }
          }
        ]
      }
      const response = yield* Schema.decodeUnknownEffect(FetchUrlsResponse)(wire)
      assert.deepStrictEqual(response.pages.map((page) => page.status), ["succeeded", "failed"])
      assert.deepStrictEqual<unknown>(yield* Schema.encodeEffect(FetchUrlsResponse)(response), wire)
      // One page for each URL of a request, which has 1 to 10.
      for (const pages of [[], Array.from({ length: maxFetchUrls + 1 }, () => wire.pages[1])]) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(Schema.decodeUnknownEffect(FetchUrlsResponse)({ pages }))))
      }
    }))
})

describe("Cost", () => {
  const decodeCost = Schema.decodeUnknownEffect(Cost)

  it.effect("has a price only when the Engine gave one", () =>
    Effect.gen(function*() {
      const counts = { bytes: 52_000, browserMs: 1_100, llmTokens: 0 }
      assert.deepStrictEqual(yield* decodeCost(counts), counts)
      assert.deepStrictEqual(yield* decodeCost({ ...counts, price: 0 }), { ...counts, price: 0 })
    }))

  it.effect.each([
    ["negative bytes", { bytes: -1, browserMs: 0, llmTokens: 0 }],
    ["negative browser time", { bytes: 0, browserMs: -1, llmTokens: 0 }],
    ["a fraction of a millisecond", { bytes: 0, browserMs: 0.5, llmTokens: 0 }],
    ["no browser time", { bytes: 0, llmTokens: 0 }],
    ["a negative price", { bytes: 0, browserMs: 0, llmTokens: 0, price: -0.01 }],
    ["an infinite price", { bytes: 0, browserMs: 0, llmTokens: 0, price: Number.POSITIVE_INFINITY }]
  ])("rejects %s", ([, input]) =>
    Effect.gen(function*() {
      assert.isTrue(Exit.isFailure(yield* Effect.exit(decodeCost(input))))
    }))
})
