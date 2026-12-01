// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import {
  Cost,
  FetchData,
  FetchRequest,
  FetchUrlsRequest,
  FetchUrlsResponse,
  type Format,
  HttpUrl,
  maxActions,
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
      assert.isTrue(request.humanize)
      assert.isUndefined(request.country)
      assert.isUndefined(request.persona)
      assert.isUndefined(request.referer)
      assert.strictEqual(request.blockedPage, false)
      // A decoded request always has them, so its type says so: this does
      // not compile if they are typed as possibly missing.
      const filled: {
        readonly formats: ReadonlyArray<Format>
        readonly mode: Mode
        readonly fullPage: boolean
        readonly timeoutMs: number
        readonly humanize: boolean
        readonly blockedPage: boolean
      } = request
      assert.strictEqual(filled.timeoutMs, 60_000)
    }))

  it("fills in the same defaults when constructed in code", () => {
    const request = new FetchRequest({ url: Schema.decodeSync(HttpUrl)("https://example.com/") })
    assert.deepStrictEqual(
      [request.formats, request.mode, request.fullPage, request.timeoutMs, request.humanize, request.blockedPage],
      [["markdown"], "auto", false, 60_000, true, false]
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
        timeoutMs: 5_000,
        humanize: false,
        blockedPage: true
      })
      assert.deepStrictEqual(request.formats, ["html", "links"])
      assert.strictEqual(request.country, "DE")
      assert.deepStrictEqual(request.persona, { os: "macos" })
      assert.strictEqual(request.referer, "https://www.example.org/search?q=a")
      assert.strictEqual(request.timeoutMs, 5_000)
      assert.isFalse(request.humanize)
      assert.strictEqual(request.blockedPage, true)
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

  it.effect("takes each action, in order, a scroll's other distance 0 unless given", () =>
    Effect.gen(function*() {
      assert.isUndefined((yield* decode({ url: "https://example.com/" })).actions)
      const actions = [
        { type: "click", selector: "#more" },
        { type: "click", selector: "#inner", frame: "#frame" },
        { type: "click", selector: "#inner", frame: ["#outer", "#nested"] },
        { type: "type", selector: "#q", text: "rivers\n" },
        { type: "scroll", y: 600 },
        { type: "scroll", x: -100_000, selector: "#list", frame: "#frame" },
        { type: "wait", for: { type: "selector", selector: "#results" } },
        { type: "script", code: "return document.title" }
      ]
      assert.deepStrictEqual((yield* decode({ url: "https://example.com/", actions })).actions, [
        { type: "click", selector: "#more" },
        { type: "click", selector: "#inner", frame: "#frame" },
        { type: "click", selector: "#inner", frame: ["#outer", "#nested"] },
        { type: "type", selector: "#q", text: "rivers\n" },
        { type: "scroll", x: 0, y: 600 },
        { type: "scroll", x: -100_000, y: 0, selector: "#list", frame: "#frame" },
        { type: "wait", for: { type: "selector", selector: "#results", visible: false } },
        { type: "script", code: "return document.title" }
      ])
      const fifty = Array.from({ length: maxActions }, () => ({ type: "click", selector: "#more" }))
      assert.strictEqual((yield* decode({ url: "https://example.com/", actions: fifty })).actions?.length, 50)
    }))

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
    ["a Screenshot asked for by a word", { url: "https://example.com/", screenshot: "page" }],
    ["a Screenshot of an unknown area", { url: "https://example.com/", screenshot: { area: "element" } }],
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
    }],
    ["an action of an unknown type", { url: "https://example.com/", actions: [{ type: "hover", selector: "a" }] }],
    ["a click without its selector", { url: "https://example.com/", actions: [{ type: "click" }] }],
    ["an empty selector", { url: "https://example.com/", actions: [{ type: "click", selector: "" }] }],
    ["an empty frame", { url: "https://example.com/", actions: [{ type: "click", selector: "a", frame: "" }] }],
    ["an empty list of frames", {
      url: "https://example.com/",
      actions: [{ type: "click", selector: "a", frame: [] }]
    }],
    ["an empty frame in a list", {
      url: "https://example.com/",
      actions: [{ type: "click", selector: "a", frame: ["#outer", ""] }]
    }],
    ["more than 10 frames, one within another", {
      url: "https://example.com/",
      actions: [{ type: "click", selector: "a", frame: Array.from({ length: 11 }, (_, index) => `#frame-${index}`) }]
    }],
    ["typing without text", { url: "https://example.com/", actions: [{ type: "type", selector: "#q" }] }],
    ["typing empty text", { url: "https://example.com/", actions: [{ type: "type", selector: "#q", text: "" }] }],
    ["a scroll of no distance", { url: "https://example.com/", actions: [{ type: "scroll" }] }],
    ["a scroll of 0 both ways", { url: "https://example.com/", actions: [{ type: "scroll", x: 0, y: 0 }] }],
    ["a scroll too far", { url: "https://example.com/", actions: [{ type: "scroll", y: 100_001 }] }],
    ["a fractional scroll", { url: "https://example.com/", actions: [{ type: "scroll", y: 1.5 }] }],
    ["a scroll's frame without its selector", {
      url: "https://example.com/",
      actions: [{ type: "scroll", y: 100, frame: "#frame" }]
    }],
    ["a wait without its condition", { url: "https://example.com/", actions: [{ type: "wait" }] }],
    ["a script without code", { url: "https://example.com/", actions: [{ type: "script" }] }],
    ["a script of empty code", { url: "https://example.com/", actions: [{ type: "script", code: "" }] }],
    ["a wait for an unknown condition", {
      url: "https://example.com/",
      actions: [{ type: "wait", for: { type: "load" } }]
    }],
    ["more than 50 actions", {
      url: "https://example.com/",
      actions: Array.from({ length: 51 }, () => ({ type: "click", selector: "#more" }))
    }],
    ["an empty list of actions", { url: "https://example.com/", actions: [] }],
    ["actions that are no list", { url: "https://example.com/", actions: { type: "click", selector: "#more" } }],
    ["humanize that is no boolean", { url: "https://example.com/", humanize: "no" }]
  ])("rejects %s", ([, input]) =>
    Effect.gen(function*() {
      const exit = yield* Effect.exit(decode(input))
      assert.isTrue(Exit.isFailure(exit))
    }))
})

describe("Screenshots", () => {
  it.effect("asks for none unless named, and for the viewport alone unless said", () =>
    Effect.gen(function*() {
      assert.isUndefined((yield* decode({ url: "https://example.com/" })).screenshot)
      assert.deepStrictEqual((yield* decode({ url: "https://example.com/", screenshot: {} })).screenshot, {
        area: "viewport"
      })
      const asked = yield* decode({ url: "https://example.com/", screenshot: { area: "page" } })
      assert.deepStrictEqual(asked.screenshot, { area: "page" })
    }))

  it("fills in its defaults when a request that asks for one is constructed in code", () => {
    const request = new FetchRequest({ url: Schema.decodeSync(HttpUrl)("https://example.com/"), screenshot: {} })
    assert.deepStrictEqual(request.screenshot, { area: "viewport" })
  })

  it.effect("accepts as a result's only a PNG in base64 whose size is a whole number of pixels above 0", () =>
    Effect.gen(function*() {
      const decodeData = Schema.decodeUnknownEffect(FetchData)
      const screenshot = { mediaType: "image/png", data: "iVBORw0KGgo=", width: 1920, height: 937 }
      assert.deepStrictEqual((yield* decodeData({ url: "https://example.com/", screenshot })).screenshot, screenshot)
      for (const wrong of [{ mediaType: "image/jpeg" }, { data: "not an image" }, { width: 0 }, { height: 10.5 }]) {
        const exit = yield* Effect.exit(
          decodeData({ url: "https://example.com/", screenshot: { ...screenshot, ...wrong } })
        )
        assert.isTrue(Exit.isFailure(exit), JSON.stringify(wrong))
      }
    }))

  it.effect("are asked of a Fetch of several URLs as of one, a field its pages share", () =>
    Effect.gen(function*() {
      const request = yield* decodeUrls({
        urls: ["https://example.com/a", "https://example.com/b"],
        screenshot: { area: "page" }
      })
      assert.deepStrictEqual(request.screenshot, { area: "page" })
    }))
})

const decodeUrls = Schema.decodeUnknownEffect(FetchUrlsRequest)

/** `count` URLs, each another page of one Site. */
const urls = (count: number) => Array.from({ length: count }, (_, index) => `https://example.com/${index}`)

describe("Script results", () => {
  it.effect("carry an action's index and any JSON value, or none", () =>
    Effect.gen(function*() {
      const decodeData = Schema.decodeUnknownEffect(FetchData)
      const scripts = [{ index: 0, value: { rows: [1, "two", null, true] } }, { index: 3 }, {
        index: 4,
        value: null
      }] as const
      assert.deepStrictEqual((yield* decodeData({ url: "https://example.com/", scripts })).scripts, scripts)
      for (const wrong of [[], [{ index: -1 }], [{ index: 1.5 }], [{ value: 1 }]]) {
        const exit = yield* Effect.exit(decodeData({ url: "https://example.com/", scripts: wrong }))
        assert.isTrue(Exit.isFailure(exit), JSON.stringify(wrong))
      }
    }))
})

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

/** A Fetch of several URLs' response with `pages`: since it obtained nothing of its own, its meta is its id alone. */
const responseOf = (pages: ReadonlyArray<unknown>) => ({ data: { pages }, meta: { requestId: "r0" } })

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
        cost: { bytes: 2_048, browserMs: 1_150, price: 0.000336 }
      }
      const pages = [
        { url: "https://example.com/", status: "succeeded", data: { url: "https://example.com/" }, meta },
        {
          url: "https://example.org/",
          status: "failed",
          error: { type: "timeout", message: "It took too long", retryable: true, requestId: "r2" }
        },
        {
          url: "https://example.net/",
          status: "failed",
          error: {
            type: "blocked",
            message: "The site refused https://example.net/ (HTTP 403)",
            retryable: true,
            requestId: "r3",
            details: { verdict: "challenge", status: 403, attempts: 4 }
          },
          meta: {
            mode: "headless",
            session: { id: "s4", os: "macos", exitCountry: "DE" },
            attempts: 4,
            timingsMs: { total: 9_800 },
            cost: { bytes: 310_000, browserMs: 9_400 }
          }
        }
      ]
      const wire = responseOf(pages)
      const response = yield* Schema.decodeUnknownEffect(FetchUrlsResponse)(wire)
      assert.deepStrictEqual(response.data.pages.map((page) => page.status), ["succeeded", "failed", "failed"])
      assert.deepStrictEqual<unknown>(yield* Schema.encodeEffect(FetchUrlsResponse)(response), wire)
      // A response without its request's id, or with the pages outside data, is not one.
      for (const malformed of [{ data: { pages } }, { pages, meta: { requestId: "r0" } }]) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(Schema.decodeUnknownEffect(FetchUrlsResponse)(malformed))))
      }
      // A refusal before any attempt began has no meta to give.
      const refused = {
        ...pages[2],
        error: { type: "forbidden_target", message: "The Guard refuses it", retryable: false }
      }
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(Schema.decodeUnknownEffect(FetchUrlsResponse)(responseOf([refused]))))
      )
      // One page for each URL of a request, which has 1 to 10.
      for (const some of [[], Array.from({ length: maxFetchUrls + 1 }, () => pages[1])]) {
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(Schema.decodeUnknownEffect(FetchUrlsResponse)(responseOf(some))))
        )
      }
    }))
})

describe("Cost", () => {
  const decodeCost = Schema.decodeUnknownEffect(Cost)

  it.effect("has a price only when the Engine gave one", () =>
    Effect.gen(function*() {
      const counts = { bytes: 52_000, browserMs: 1_100 }
      assert.deepStrictEqual(yield* decodeCost(counts), counts)
      assert.deepStrictEqual(yield* decodeCost({ ...counts, price: 0 }), { ...counts, price: 0 })
    }))

  it.effect("counts traffic and browser time alone, and reads an older Engine's count of language model tokens by leaving it out", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(Object.keys(Cost.fields).toSorted(), ["browserMs", "bytes", "price"])
      const counts = { bytes: 52_000, browserMs: 1_100, price: 0.0004 }
      assert.deepStrictEqual(yield* decodeCost({ ...counts, llmTokens: 0 }), counts)
    }))

  it.effect.each([
    ["negative bytes", { bytes: -1, browserMs: 0 }],
    ["negative browser time", { bytes: 0, browserMs: -1 }],
    ["a fraction of a millisecond", { bytes: 0, browserMs: 0.5 }],
    ["no browser time", { bytes: 0 }],
    ["a negative price", { bytes: 0, browserMs: 0, price: -0.01 }],
    ["an infinite price", { bytes: 0, browserMs: 0, price: Number.POSITIVE_INFINITY }]
  ])("rejects %s", ([, input]) =>
    Effect.gen(function*() {
      assert.isTrue(Exit.isFailure(yield* Effect.exit(decodeCost(input))))
    }))
})
