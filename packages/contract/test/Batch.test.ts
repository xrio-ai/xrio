// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import { BatchRequest, BatchResponse, decodeBatchRequest, FetchRequest, HttpUrl, toErrorReport } from "../src/index.ts"

const url = "https://example.com/"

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

  it.effect("refuses a single URL beside the list, naming it", () =>
    Effect.gen(function*() {
      const report = yield* refusal({ urls: [url], url })
      assert.strictEqual(report.type, "invalid_request")
      assert.include(report.message, `["url"]`)
    }))
})

describe("BatchResponse", () => {
  it.effect("gives the Batch in data and, since a report on a job obtained nothing, its request's id alone in meta", () =>
    Effect.gen(function*() {
      const wire = {
        data: {
          id: "job-1",
          status: "running",
          submittedAt: "2026-11-27T00:00:00.000Z",
          pages: { total: 2, queued: 1, running: 1, succeeded: 0, failed: 0, cancelled: 0 }
        },
        meta: { requestId: "r1" }
      }
      const decode = Schema.decodeUnknownEffect(BatchResponse)
      assert.deepStrictEqual<unknown>(yield* Schema.encodeEffect(BatchResponse)(yield* decode(wire)), wire)
      assert.isTrue(Exit.isFailure(yield* Effect.exit(decode({ data: wire.data }))))
    }))
})
