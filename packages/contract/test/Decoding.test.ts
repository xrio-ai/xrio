// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { maxQuotedKeyLength } from "../src/Decoding.ts"
import {
  decodeBatchRequest,
  decodeFetchRequest,
  decodeFetchUrlsRequest,
  type FetchRequest,
  type InvalidRequest,
  toErrorReport
} from "../src/index.ts"

const url = "https://example.com/"

/**
 * A case of the tests below: an interface's decoder of a request, a builder
 * of its requests, and whether its request takes a Screenshot.
 */
interface DecoderCase {
  readonly name: string
  readonly decode: (input: unknown) => Effect.Effect<Omit<FetchRequest, "url" | "screenshot">, InvalidRequest>
  /** A request of the decoder's kind with `fields`. */
  readonly requestOf: (fields: object) => object
  /** Whether its request takes a Screenshot, whose fields it then refuses as any other's. */
  readonly screenshot: boolean
}

/** The three requests that name pages: a Fetch of one URL, a Fetch of several, and a Batch. */
const decoders: ReadonlyArray<DecoderCase> = [
  {
    name: "decodeFetchRequest",
    decode: decodeFetchRequest,
    requestOf: (fields) => ({ url, ...fields }),
    screenshot: true
  },
  {
    name: "decodeFetchUrlsRequest",
    decode: decodeFetchUrlsRequest,
    requestOf: (fields) => ({ urls: [url, "https://example.org/"], ...fields }),
    screenshot: true
  },
  {
    name: "decodeBatchRequest",
    decode: decodeBatchRequest,
    requestOf: (fields) => ({ urls: [url], ...fields }),
    screenshot: false
  }
]

describe.each(decoders)("$name", ({ decode, requestOf, screenshot }) => {
  /** The error report a request the decoder refuses ends with. */
  const refusal = (input: unknown) => Effect.flip(decode(input)).pipe(Effect.map(toErrorReport))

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

  it.effect.each<{ readonly what: string; readonly fields: object; readonly field: string }>([
    { what: "a field no Fetch takes", fields: { timeout: 30_000 }, field: `["timeout"]` },
    {
      what: "a field within a wait condition",
      fields: { waitFor: { type: "selector", selector: "main", visibel: true } },
      field: `["waitFor"]["visibel"]`
    },
    {
      what: "a field within an action",
      fields: { actions: [{ type: "click", selector: "#more", button: "right" }] },
      field: `["actions"][0]["button"]`
    },
    { what: "a field within the Retry Rules", fields: { retryRules: { tries: 2 } }, field: `["retryRules"]["tries"]` },
    {
      what: "a field within the Persona",
      fields: { persona: { os: "windows", browser: "edge" } },
      field: `["persona"]["browser"]`
    }
  ])("refuses $what with invalid_request, naming it", ({ fields, field }) =>
    Effect.gen(function*() {
      const report = yield* refusal(requestOf(fields))
      assert.strictEqual(report.type, "invalid_request")
      assert.include(report.message, field)
    }))

  it.effect("refuses what the schema refuses, as decoding it does", () =>
    Effect.gen(function*() {
      const report = yield* refusal(requestOf({ timeoutMs: 10 }))
      assert.strictEqual(report.type, "invalid_request")
      assert.include(report.message, `["timeoutMs"]`)
    }))

  it.effect("quotes a long unknown key cut, and no value at all, still naming where each is", () =>
    Effect.gen(function*() {
      const long = "k".repeat(10_000)
      const cut = `"${"k".repeat(maxQuotedKeyLength)}" [cut: 9,744 more characters left out]`
      const cases = [
        { fields: { [long]: true }, problem: "Expected no excess property", at: `[${cut}]` },
        {
          fields: { waitFor: { type: "selector", selector: "main", [long]: true } },
          problem: "Expected no excess property",
          at: `["waitFor"][${cut}]`
        },
        { fields: { k: "v".repeat(10_000) }, problem: "Expected no excess property", at: `["k"]` },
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

  it.effect("quotes an unknown key without a URL's query, fragment or user info, in any form", () =>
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
        assert.isTrue(report.message.endsWith(`at ["actions"][0]${quoted}`), report.message)
        for (const secret of ["QUERYSECRET1", "FRAGMENTSECRET2", "PASSWORDSECRET3", "reader"]) {
          assert.notInclude(report.message, secret)
        }
      }
    }))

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
          assert.include(report.message, path.map((step) => `[${JSON.stringify(step)}]`).join(""))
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
