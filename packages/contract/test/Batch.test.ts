// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import { Base64Url } from "effect/encoding"
import {
  BatchCursor,
  batchCursor,
  BatchPartResponse,
  BatchRequest,
  BatchResponse,
  decodeBatchPartRequest,
  decodeBatchRequest,
  FetchRequest,
  HttpUrl,
  JobId,
  maxBatchPageRequestBytes,
  maxBatchPageResultBytes,
  maxBatchPartBytes,
  maxBatchUrls,
  maxFetchUrls,
  readBatchCursor,
  toErrorReport
} from "../src/index.ts"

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
          kind: "batch",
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

/** A Batch's id, of any text a string holds whole, as a path can name one. */
const AnyJobId = JobId.check(Schema.isNonEmpty(), Schema.makeFilter((id) => id.isWellFormed()))

/** A position a cursor can name: that of any page but the last of the longest Batch. */
const Position = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxBatchUrls - 2 }))

const base64Url = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

/** `encoded`, of a length that leaves its last character unused bits, with its lowest one set the other way. */
const withUnusedBits = (encoded: string) =>
  encoded.slice(0, -1) + base64Url.charAt(base64Url.indexOf(encoded.charAt(encoded.length - 1)) ^ 1)

/** Text or bytes as base64url writes them, as a cursor is written. */
const written = (text: string | Uint8Array) => Base64Url.encode(text)

/** A page of a part that is waiting for its turn. */
const queuedPage = (index: number) => ({ url: `https://site${index}.example/`, status: "queued" })

const batch = JobId.make("4b0c8a0e-1f4d-4f1e-9a57-6c2f1b7d3e21")
const otherBatch = JobId.make("9d2e7c41-0b6a-4c3f-8e15-2a7f6b0c9d84")

const notACursorRefusal = "The cursor is not one a part of a Batch's pages gives"
const otherBatchRefusal = "The cursor is one of another Batch's, so it names no part of this one"

/** What a cursor read for `batch` ends with: its position, or the message it is refused with. */
const readFor = (cursor: string, id = batch) =>
  readBatchCursor(BatchCursor.make(cursor), id).pipe(
    Effect.match({ onFailure: (error) => ({ refused: error.message }), onSuccess: (position) => ({ position }) })
  )

describe("BatchCursor", () => {
  it.effect.prop(
    "reads back the position it was written with, for the Batch it names",
    [AnyJobId, Position],
    ([id, at]) =>
      Effect.gen(function*() {
        const cursor = batchCursor(id, at)
        assert.isTrue(Schema.is(BatchCursor)(cursor))
        assert.deepStrictEqual(yield* readFor(cursor, id), { position: at })
      })
  )

  it.effect.prop(
    "refuses a cursor written for another Batch, saying so",
    [AnyJobId, AnyJobId, Position],
    ([id, other, at]) =>
      Effect.gen(function*() {
        if (id === other) return
        assert.deepStrictEqual(yield* readFor(batchCursor(other, at), id), { refused: otherBatchRefusal })
      })
  )

  it.effect.prop(
    "reads a cursor with one character changed only as the cursor of the position it gives back",
    [
      Position,
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 63 })),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 63 }))
    ],
    ([at, place, replacement]) =>
      Effect.gen(function*() {
        const cursor = batchCursor(batch, at)
        const index = place % cursor.length
        const changed = cursor.slice(0, index) + base64Url.charAt(replacement) + cursor.slice(index + 1)
        const read = yield* readFor(changed)
        if ("position" in read) assert.strictEqual(batchCursor(batch, read.position), changed)
        else assert.notStrictEqual(changed, cursor)
      })
  )

  it.effect("refuses a cursor that is not one a part gives, however near to one it is", () =>
    Effect.gen(function*() {
      const cases = [
        // Its position with a leading zero, a sign, or past where any Batch has a page after it.
        written(`07.${batch}`),
        written(`-1.${batch}`),
        written(`+1.${batch}`),
        written(`${maxBatchUrls - 1}.${batch}`),
        written(`9007199254740992.${batch}`),
        // A part of it missing.
        written(`.${batch}`),
        written(`7${batch}`),
        written("7."),
        // The same bytes in base64url with the last character's unused bits set; a padded one is no cursor's form.
        withUnusedBits(written(`7.${batch}`)),
        // Not base64url, or not UTF-8, before its position or in its Batch's id.
        "A",
        written(new Uint8Array([0xff, ...new TextEncoder().encode(`7.${batch}`)])),
        written(new Uint8Array([...new TextEncoder().encode("7."), 0xff, ...new TextEncoder().encode(batch)])),
        // Another Batch's, in a form no cursor of it takes.
        withUnusedBits(written(`7.${otherBatch}`)),
        written(`9007199254740992.${otherBatch}`)
      ]
      for (const cursor of cases) assert.deepStrictEqual(yield* readFor(cursor), { refused: notACursorRefusal }, cursor)
      assert.deepStrictEqual(yield* readFor(written(`7.${batch}`)), { position: 7 })
      assert.deepStrictEqual(yield* readFor(written(`${maxBatchUrls - 2}.${batch}`)), { position: maxBatchUrls - 2 })
      // An id that holds a dot is read from the first: this is position 7 of the Batch `5.<id>`.
      assert.deepStrictEqual(yield* readFor(written(`7.5.${batch}`)), { refused: otherBatchRefusal })
    }))
})

describe("decodeBatchPartRequest", () => {
  it.effect("takes a Batch's id and a cursor of base64url's characters, and refuses any other field", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* decodeBatchPartRequest({ id: batch }), { id: batch })
      const cursor = batchCursor(batch, 9)
      assert.deepStrictEqual(yield* decodeBatchPartRequest({ id: batch, cursor }), { id: batch, cursor })
      for (const refused of ["", "a b", "a=", "a+/", 7]) {
        const error = yield* Effect.flip(decodeBatchPartRequest({ id: batch, cursor: refused }))
        assert.strictEqual(error._tag, "InvalidRequest", String(refused))
      }
      // A misspelled cursor would read the first part again and again: it is refused, naming it.
      const misspelled = yield* Effect.flip(decodeBatchPartRequest({ id: batch, cursr: cursor }))
      assert.deepStrictEqual([misspelled._tag, misspelled.message.includes(`["cursr"]`)], ["InvalidRequest", true])
    }))
})

describe("BatchPartResponse", () => {
  it.effect("gives a part of at least one page and at most a Fetch's, with the cursor to the next while more remain", () =>
    Effect.gen(function*() {
      const wire = {
        data: {
          kind: "batch",
          pages: [queuedPage(0), { url: "https://site1.example/", status: "cancelled" }],
          next: batchCursor(batch, 1)
        },
        meta: { requestId: "r1" }
      }
      const decode = Schema.decodeUnknownEffect(BatchPartResponse)
      assert.deepStrictEqual<unknown>(yield* Schema.encodeEffect(BatchPartResponse)(yield* decode(wire)), wire)
      const last = { data: { kind: "batch", pages: [queuedPage(0)] }, meta: { requestId: "r1" } }
      assert.deepStrictEqual<unknown>(yield* Schema.encodeEffect(BatchPartResponse)(yield* decode(last)), last)
      const many = Array.from({ length: maxFetchUrls + 1 }, (_, index) => queuedPage(index))
      for (const pages of [[], many]) {
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(decode({ ...last, data: { ...last.data, pages } }))),
          String(pages.length)
        )
      }
    }))

  it("has room within its bound for the largest page a Batch keeps, its result and its request, and more", () => {
    assert.strictEqual(maxBatchPageResultBytes, 110_728_832)
    assert.strictEqual(maxBatchPartBytes - maxBatchPageResultBytes - maxBatchPageRequestBytes, 6_711_680)
  })
})
