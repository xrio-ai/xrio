// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { maxQuotedKeyLength } from "../src/Decoding.ts"
import {
  decodeBatchRequest,
  decodeCrawlRequest,
  decodeFetchRequest,
  decodeFetchUrlsRequest,
  type FetchRequest,
  type InvalidRequest,
  toErrorReport
} from "../src/index.ts"

const url = "https://example.com/"

/**
 * A case of the tests below: an interface's decoder of a request, a builder
 * of its requests, whether its request takes a Screenshot, and whether a
 * refusal quotes a key its request's schema does not declare.
 */
interface DecoderCase {
  readonly name: string
  readonly decode: (input: unknown) => Effect.Effect<Omit<FetchRequest, "url" | "screenshot">, InvalidRequest>
  /** A request of the decoder's kind with `fields`. */
  readonly requestOf: (fields: object) => object
  /** Whether its request takes a Screenshot, whose fields it then refuses as any other's. */
  readonly screenshot: boolean
  /**
   * Whether a refusal quotes a key the schema does not declare, cut, or,
   * for a request that holds text no refusal may quote, as a Crawl's rules,
   * says only that the request holds a field the contract does not know.
   */
  readonly quotesUnknownKeys: boolean
}

/** What a refusal writes in place of a key the request's schema does not declare, when it quotes none. */
const unknownField = "[a field the contract does not know]"

/** The four requests that take a Fetch's options: a Fetch of one URL, a Fetch of several, a Batch and a Crawl. */
const decoders: ReadonlyArray<DecoderCase> = [
  {
    name: "decodeFetchRequest",
    decode: decodeFetchRequest,
    requestOf: (fields) => ({ url, ...fields }),
    screenshot: true,
    quotesUnknownKeys: true
  },
  {
    name: "decodeFetchUrlsRequest",
    decode: decodeFetchUrlsRequest,
    requestOf: (fields) => ({ urls: [url, "https://example.org/"], ...fields }),
    screenshot: true,
    quotesUnknownKeys: true
  },
  {
    name: "decodeBatchRequest",
    decode: decodeBatchRequest,
    requestOf: (fields) => ({ urls: [url], ...fields }),
    screenshot: false,
    quotesUnknownKeys: true
  },
  {
    name: "decodeCrawlRequest",
    decode: decodeCrawlRequest,
    requestOf: (fields) => ({ url, ...fields }),
    screenshot: false,
    quotesUnknownKeys: false
  }
]

describe.each(decoders)("$name", ({ decode, quotesUnknownKeys, requestOf, screenshot }) => {
  /** The error report a request the decoder refuses ends with. */
  const refusal = (input: unknown) => Effect.flip(decode(input)).pipe(Effect.map(toErrorReport))

  /** A path as a refusal names it, its last step a key the schema does not declare. */
  const pathToUnknown = (path: ReadonlyArray<string | number>) =>
    path.map((step, index) =>
      index === path.length - 1 && !quotesUnknownKeys ? unknownField : `[${JSON.stringify(step)}]`
    ).join("")

  it.effect("decodes a request that names only fields it takes, with a Fetch's defaults", () =>
    Effect.gen(function*() {
      const request = yield* decode(requestOf({
        formats: ["markdown", "links"],
        waitFor: { type: "selector", selector: "main", visible: true },
        actions: [{ type: "click", selector: "#more" }],
        retryRules: {},
        persona: { os: "windows" },
        ...(screenshot ? { screenshot: { area: "page" } } : {})
      }))
      assert.deepStrictEqual(request.waitFor, { type: "selector", selector: "main", visible: true })
      assert.strictEqual(request.mode, "auto")
      assert.strictEqual(request.timeoutMs, 60_000)
    }))

  it.effect.each<{ readonly what: string; readonly fields: object; readonly path: ReadonlyArray<string | number> }>([
    { what: "a field no Fetch takes", fields: { delay: 30_000 }, path: ["delay"] },
    {
      what: "a field within a wait condition",
      fields: { waitFor: { type: "selector", selector: "main", visibel: true } },
      path: ["waitFor", "visibel"]
    },
    {
      what: "a field within an action",
      fields: { actions: [{ type: "click", selector: "#more", button: "right" }] },
      path: ["actions", 0, "button"]
    },
    { what: "a field within the Retry Rules", fields: { retryRules: { tries: 2 } }, path: ["retryRules", "tries"] },
    {
      what: "a field within the Persona",
      fields: { persona: { os: "windows", browser: "edge" } },
      path: ["persona", "browser"]
    }
  ])("refuses $what with invalid_request, naming where it is", ({ fields, path }) =>
    Effect.gen(function*() {
      const report = yield* refusal(requestOf(fields))
      assert.strictEqual(report.type, "invalid_request")
      assert.include(report.message, pathToUnknown(path))
    }))

  it.effect("refuses what the schema refuses, as decoding it does", () =>
    Effect.gen(function*() {
      const report = yield* refusal(requestOf({ timeoutMs: 10 }))
      assert.strictEqual(report.type, "invalid_request")
      assert.include(report.message, `["timeoutMs"]`)
    }))

  it.effect("quotes a long unknown key cut, or not at all, and no value at all, still naming where each is", () =>
    Effect.gen(function*() {
      const long = "k".repeat(10_000)
      const cut = `"${"k".repeat(maxQuotedKeyLength)}" [cut: 9,744 more characters left out]`
      // A decoder that quotes no undeclared key writes the mark in its place, cut or not.
      const cases = [
        {
          fields: { [long]: true },
          problem: "Expected no excess property",
          at: quotesUnknownKeys ? `[${cut}]` : unknownField
        },
        {
          fields: { waitFor: { type: "selector", selector: "main", [long]: true } },
          problem: "Expected no excess property",
          at: `["waitFor"]${quotesUnknownKeys ? `[${cut}]` : unknownField}`
        },
        {
          fields: { k: "v".repeat(10_000) },
          problem: "Expected no excess property",
          at: quotesUnknownKeys ? `["k"]` : unknownField
        },
        { fields: { timeoutMs: "v".repeat(10_000) }, problem: "Expected number | undefined", at: `["timeoutMs"]` },
        // A long value that fails one of the request's own checks, whose message is a fixed text.
        {
          fields: { country: "v".repeat(10_000) },
          problem: "Expected a two-letter country code in upper case, such as US",
          at: `["country"]`
        }
      ]
      for (const { at, fields, problem } of cases) {
        const report = yield* refusal(requestOf(fields))
        assert.strictEqual(report.type, "invalid_request")
        assert.strictEqual(report.message, `${problem}\n  at ${at}`)
      }
    }))

  it.effect("quotes an unknown key, if at all, without a URL's query, fragment or user info, in any form", () =>
    Effect.gen(function*() {
      const cut = " [cut: what may hold a URL's secrets left out]"
      const cases = [
        ["page.html?session=QUERYSECRET1#part", `["page.html"${cut}]`],
        ["orders#FRAGMENTSECRET2", `["orders"${cut}]`],
        ["https://reader:PASSWORDSECRET3@shop.example/p", `["https"${cut}]`],
        ["//reader@shop.example", `[""${cut}]`],
        ["\\\\reader@shop.example", `[""${cut}]`]
      ] as const
      for (const [key, quoted] of cases) {
        const report = yield* refusal(requestOf({ actions: [{ type: "click", selector: "a", [key]: true }] }))
        const at = quotesUnknownKeys ? quoted : unknownField
        assert.isTrue(report.message.endsWith(`at ["actions"][0]${at}`), report.message)
        for (const secret of ["QUERYSECRET1", "FRAGMENTSECRET2", "PASSWORDSECRET3", "reader"]) {
          assert.notInclude(report.message, secret)
        }
      }
    }))

  // How a quoted key is cut needs a decoder that quotes one; the cases above hold the others.
  if (quotesUnknownKeys) {
    it.effect.prop(
      "quotes an unknown key whole within its bound, and cut past it",
      [Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 * maxQuotedKeyLength }))],
      ([length]) =>
        Effect.gen(function*() {
          const key = "x".repeat(length)
          const report = yield* refusal(requestOf({ [key]: true }))
          const quoted = length <= maxQuotedKeyLength
            ? `["${key}"]`
            : `["${"x".repeat(maxQuotedKeyLength)}" [cut: ${length - maxQuotedKeyLength} more ${
              length - maxQuotedKeyLength === 1 ? "character" : "characters"
            } left out]]`
          assert.isTrue(report.message.endsWith(`at ${quoted}`), report.message)
        })
    )
  }

  it.effect.prop(
    "refuses a field it does not know within every object of the request",
    // A key that holds none of the characters a refusal cuts a key at, which it quotes whole.
    [Schema.String.check(Schema.isPattern(/^[^?#@:/\\]*$/u))],
    ([key]) =>
      Effect.gen(function*() {
        const field = `unknown-${key}`
        const unknown = { [field]: true }
        const variants = [
          { fields: unknown, path: [field] },
          { fields: { persona: { os: "windows", ...unknown } }, path: ["persona", field] },
          { fields: { retryRules: unknown }, path: ["retryRules", field] },
          ...(screenshot ? [{ fields: { screenshot: unknown }, path: ["screenshot", field] }] : []),
          ...[
            { type: "selector", selector: "main" },
            { type: "text", text: "Results" },
            { type: "networkQuiet" },
            { type: "time", ms: 100 }
          ].flatMap((condition) => [
            { fields: { waitFor: { ...condition, ...unknown } }, path: ["waitFor", field] },
            {
              fields: { actions: [{ type: "wait", for: { ...condition, ...unknown } }] },
              path: ["actions", 0, "for", field]
            }
          ]),
          ...[
            { type: "click", selector: "#more" },
            { type: "type", selector: "#q", text: "xrio" },
            { type: "scroll", y: 400 },
            { type: "script", code: "return 1" },
            { type: "wait", for: { type: "networkQuiet" } }
          ].map((action) => ({
            fields: { actions: [{ type: "click", selector: "#first" }, { ...action, ...unknown }] },
            path: ["actions", 1, field]
          }))
        ]
        for (const { fields, path } of variants) {
          const report = yield* refusal(requestOf(fields))
          assert.strictEqual(report.type, "invalid_request")
          assert.include(report.message, pathToUnknown(path))
        }
      })
  )
})

describe("A Fetch's decoders", () => {
  it.effect("refuse a page named both ways, since a request names its pages one way", () =>
    Effect.gen(function*() {
      const refusals = [
        { error: yield* Effect.flip(decodeFetchRequest({ url, urls: [url] })), field: `["urls"]` },
        { error: yield* Effect.flip(decodeFetchUrlsRequest({ urls: [url], url })), field: `["url"]` }
      ]
      for (const { error, field } of refusals) {
        const report = toErrorReport(error)
        assert.strictEqual(report.type, "invalid_request")
        assert.include(report.message, field)
      }
    }))
})
