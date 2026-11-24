// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { BatchRequest, decodeBatchRequest, FetchRequest, HttpUrl, toErrorReport } from "../src/index.ts"

const url = "https://example.com/"

/** A Batch request of one URL with `fields`. */
const batchOf = (fields: object) => ({ urls: [url], ...fields })

/** The error report a request that `decodeBatchRequest` refuses ends with. */
const refusal = (input: unknown) => Effect.flip(decodeBatchRequest(input)).pipe(Effect.map(toErrorReport))

describe("decodeBatchRequest", () => {
  it.effect("takes every field of a Fetch but its URL and its Screenshot, with a Fetch's defaults", () =>
    Effect.gen(function*() {
      // A new field of a Fetch is a Batch's too unless `Batch.ts` leaves it
      // out, so a Batch's documentation, which lists them, must say whether
      // it takes it. `screenshot` is declared only to be refused.
      const { screenshot: _refused, ...taken } = BatchRequest.fields
      assert.deepStrictEqual(Object.keys(taken).toSorted(), [
        "actions",
        "blockedPage",
        "country",
        "formats",
        "fullPage",
        "httpInAuto",
        "humanize",
        "maxAgeMs",
        "mode",
        "persona",
        "referer",
        "retryRules",
        "timeoutMs",
        "urls",
        "waitFor"
      ])
      const batch = yield* decodeBatchRequest({ urls: [url] })
      const { url: _url, screenshot: _screenshot, ...defaults } = new FetchRequest({
        url: yield* Schema.decodeEffect(HttpUrl)(url)
      })
      const { urls: _urls, ...shared } = batch
      assert.deepStrictEqual(shared, defaults)
    }))

  it.effect("decodes a request that names each field a Batch takes", () =>
    Effect.gen(function*() {
      const batch = yield* decodeBatchRequest({
        urls: [url, "https://example.org/"],
        formats: ["markdown", "links"],
        mode: "auto",
        httpInAuto: true,
        country: "DE",
        persona: { os: "windows" },
        referer: null,
        fullPage: true,
        timeoutMs: 30_000,
        waitFor: { type: "selector", selector: "main", visible: true },
        actions: [{ type: "click", selector: "#more" }, { type: "wait", for: { type: "networkQuiet" } }],
        humanize: false,
        maxAgeMs: 0,
        retryRules: {},
        blockedPage: true
      })
      assert.strictEqual(batch.blockedPage, true)
      assert.strictEqual(batch.httpInAuto, true)
      assert.deepStrictEqual(batch.waitFor, { type: "selector", selector: "main", visible: true })
      assert.strictEqual(batch.actions?.length, 2)
      assert.isFalse(batch.humanize)
    }))

  it.effect("refuses a Screenshot, which a Batch does not take, with invalid_request naming it", () =>
    Effect.gen(function*() {
      const report = yield* refusal({ urls: [url], screenshot: { area: "page" } })
      assert.strictEqual(report.type, "invalid_request")
      assert.include(report.message, "A Batch takes no Screenshot")
      assert.include(report.message, `["screenshot"]`)
    }))

  it.effect("refuses a Screenshot even when BatchRequest is decoded with Effect's default options", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(Schema.decodeUnknownEffect(BatchRequest)({ urls: [url], screenshot: {} }))
      assert.include(error.message, "A Batch takes no Screenshot")
      assert.include(error.message, `["screenshot"]`)
    }))

  it.effect.each<{ readonly what: string; readonly input: unknown; readonly field: string }>([
    { what: "a field no Fetch takes", input: { urls: [url], timeout: 30_000 }, field: `["timeout"]` },
    {
      what: "a field within a wait condition",
      input: { urls: [url], waitFor: { type: "selector", selector: "main", visibel: true } },
      field: `["waitFor"]["visibel"]`
    },
    {
      what: "a field within an action",
      input: { urls: [url], actions: [{ type: "click", selector: "#more", button: "right" }] },
      field: `["actions"][0]["button"]`
    },
    {
      what: "a field within the Retry Rules",
      input: { urls: [url], retryRules: { tries: 2 } },
      field: `["retryRules"]["tries"]`
    },
    { what: "a single URL beside the list", input: { urls: [url], url }, field: `["url"]` }
  ])("refuses $what, naming it", ({ input, field }) =>
    Effect.gen(function*() {
      const report = yield* refusal(input)
      assert.strictEqual(report.type, "invalid_request")
      assert.include(report.message, field)
    }))

  it.effect.prop(
    "refuses a field it does not know within every object of the request",
    [Schema.String],
    ([key]) =>
      Effect.gen(function*() {
        const field = `unknown-${key}`
        const unknown = { [field]: true }
        const variants = [
          { input: batchOf(unknown), path: [field] },
          { input: batchOf({ persona: { os: "windows", ...unknown } }), path: ["persona", field] },
          { input: batchOf({ retryRules: unknown }), path: ["retryRules", field] },
          ...[
            { type: "selector", selector: "main" },
            { type: "text", text: "Results" },
            { type: "networkQuiet" },
            { type: "time", ms: 100 }
          ].flatMap((condition) => [
            { input: batchOf({ waitFor: { ...condition, ...unknown } }), path: ["waitFor", field] },
            {
              input: batchOf({ actions: [{ type: "wait", for: { ...condition, ...unknown } }] }),
              path: ["actions", 0, "for", field]
            }
          ]),
          ...[
            { type: "click", selector: "#more" },
            { type: "type", selector: "#q", text: "xrio" },
            { type: "scroll", y: 400 },
            { type: "wait", for: { type: "networkQuiet" } }
          ].map((action) => ({
            input: batchOf({ actions: [{ type: "click", selector: "#first" }, { ...action, ...unknown }] }),
            path: ["actions", 1, field]
          }))
        ]
        for (const { input, path } of variants) {
          const report = yield* refusal(input)
          assert.strictEqual(report.type, "invalid_request")
          assert.include(report.message, path.map((step) => `[${JSON.stringify(step)}]`).join(""))
        }
      })
  )

  it.effect("refuses what a Batch's own schema refuses, as decoding it does", () =>
    Effect.gen(function*() {
      const report = yield* refusal({ urls: [url], timeoutMs: 10 })
      assert.strictEqual(report.type, "invalid_request")
      assert.include(report.message, `["timeoutMs"]`)
    }))
})
