// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema, Stream } from "effect"
import type { IncomingMessage, ServerResponse } from "node:http"
import { UnexpectedResponse, UnknownError, XrioApiError } from "../src/ClientError.ts"
import { ReadBatchEventResponse } from "../src/Reading.ts"
import { clients, rejection, standIn } from "./StandIn.ts"

/** A result's `meta` as an Engine gives it, with each value of a set the contract can grow given by `changes`. */
const meta = (changes: Record<string, unknown> = {}) => ({
  requestId: "r1",
  status: 200,
  verdict: "ok",
  mode: "http",
  session: { id: "s1", os: "windows" },
  cached: false,
  attempts: 1,
  timingsMs: { total: 12 },
  cost: { bytes: 100, browserMs: 0, llmTokens: 0, price: 0 },
  ...changes
})

/** A Batch as an Engine gives it, its status `status`. */
const batch = (status: string) => ({
  id: "j1",
  status,
  submittedAt: "2026-11-27T00:00:00.000Z",
  pages: { total: 1, queued: 0, running: 0, succeeded: 1, failed: 0, cancelled: 0 }
})

/** An error's body, of the wire type `type`. */
const error = (type: string, details?: Record<string, unknown>) => ({
  error: { type, message: `A ${type}`, retryable: true, requestId: "r9", ...(details === undefined ? {} : { details }) }
})

/** An error's `meta`, as a Fetch that ended with it after an attempt began gives it, in the Mode `mode`. */
const failureMeta = (mode: string) => ({
  mode,
  attempts: 1,
  timingsMs: { total: 5_000 },
  cost: { bytes: 0, browserMs: 0, llmTokens: 0, price: 0 }
})

/**
 * What the stand-in answers each request with, by method and path: a
 * status and a body, or events, and then, for a stream that fails, the
 * error its `failed` event reports.
 */
type Answer = { readonly status: number; readonly body: unknown } | {
  readonly events: ReadonlyArray<
    {
      readonly name?: string
      readonly id?: string
      readonly data: { readonly type: string; readonly sequence: number; readonly [field: string]: unknown }
    }
  >
  readonly failed?: unknown
}

/**
 * The errors this client does not know, by the path of the Fetch the
 * stand-in answers with each: one of a type it does not know, one of a known
 * type its operation does not end with, and ones that hold a value it does
 * not know.
 */
const unknownErrors = {
  "unknown-error": { status: 429, body: error("quota_exceeded", { quota: 10 }) },
  "known-elsewhere": { status: 404, body: error("not_found") },
  "unknown-verdict": { status: 502, body: error("blocked", { verdict: "quarantined", status: 403, attempts: 1 }) },
  "unknown-media": {
    status: 502,
    body: error("blocked", {
      verdict: "blocked",
      status: 403,
      attempts: 1,
      page: { url: "https://example.com/", screenshot: { mediaType: "image/webp", data: "AAAA", width: 1, height: 1 } }
    })
  },
  "unknown-mode": { status: 504, body: { ...error("timeout", { timeoutMs: 5_000 }), meta: failureMeta("remote") } }
} as const

/** A page of a Fetch of several URLs, as an Engine gives one, with `changes`. */
const page = (changes: Record<string, unknown>) => ({ url: "https://example.com/", ...changes })

const answers: Readonly<Record<string, Answer>> = {
  // A newer Engine's values of each set the contract can grow, and a field this client does not know.
  "POST /v1/fetch newer": {
    status: 200,
    body: {
      data: {
        url: "https://example.com/",
        markdown: "# Hi",
        screenshot: { mediaType: "image/webp", data: "AAAA", width: 1, height: 1 },
        newer: "a field this client does not know"
      },
      meta: meta({ verdict: "throttled", mode: "remote", session: { id: "s1", os: "android" }, newer: 1 })
    }
  },
  // A known value that is malformed.
  "POST /v1/fetch malformed": {
    status: 200,
    body: { data: { url: "https://example.com/" }, meta: meta({ verdict: 42 }) }
  },
  "POST /v1/fetch pages": {
    status: 200,
    body: {
      data: {
        pages: [
          page({ status: "skipped", reason: "duplicate" }),
          page({ status: "failed", ...error("quota_exceeded") }),
          page({ status: "succeeded", data: { url: "https://example.com/" }, meta: meta({ verdict: "throttled" }) })
        ]
      },
      meta: { requestId: "r1" }
    }
  },
  ...Object.fromEntries(Object.entries(unknownErrors).map(([path, wire]) => [`POST /v1/fetch ${path}`, wire])),
  // Known values where the contract does not take them: the Mode `auto` where a Fetch says the Mode it ran in, a
  // Verdict no Block has, and a `meta` beside an error that never carries one, alone and on a page.
  "POST /v1/fetch auto-mode": {
    status: 200,
    body: { data: { url: "https://example.com/" }, meta: meta({ mode: "auto" }) }
  },
  "POST /v1/fetch auto-mode-error": {
    status: 504,
    body: { ...error("timeout", { timeoutMs: 5_000 }), meta: failureMeta("auto") }
  },
  "POST /v1/fetch ok-block": { status: 502, body: error("blocked", { verdict: "ok", status: 200, attempts: 1 }) },
  "POST /v1/fetch misplaced-meta": {
    status: 403,
    body: { ...error("forbidden_target", { url: "http://10.0.0.1/" }), meta: failureMeta("http") }
  },
  "POST /v1/fetch misplaced-pages": {
    status: 200,
    body: {
      data: {
        pages: [
          page({
            status: "failed",
            ...error("forbidden_target", { url: "http://10.0.0.1/" }),
            meta: failureMeta("http")
          })
        ]
      },
      meta: { requestId: "r1" }
    }
  },
  "GET /v1/jobs/paused": { status: 200, body: { data: batch("paused"), meta: { requestId: "r1" } } },
  "GET /v1/jobs/paused/events": {
    events: [
      { data: { type: "pageEnded", sequence: 1, position: 0, page: page({ status: "skipped", reason: "duplicate" }) } },
      { data: { type: "pageRetried", sequence: 2, position: 0, attempt: 2 } },
      { data: { type: "batchWaiting", sequence: 3, reason: "quota" } },
      { data: { type: "batchEnded", sequence: 4, status: "superseded" } }
    ]
  },
  "GET /v1/jobs/running/events": { events: [{ data: { type: "batchEnded", sequence: 1, status: "running" } }] },
  "GET /v1/jobs/queued/events": {
    events: [{ data: { type: "pageEnded", sequence: 1, position: 0, page: page({ status: "queued" }) } }]
  },
  "GET /v1/jobs/badpage/events": {
    events: [{ data: { type: "pageEnded", sequence: 1, position: 0, page: page({ status: 5 }) } }]
  },
  "GET /v1/jobs/broken/events": {
    events: [{ data: { type: "pageEnded", sequence: 1, position: "first", page: page({ status: "skipped" }) } }]
  },
  // A stream that fails, after an event, with an error the Engine reports on it: one this client knows, and one it does
  // not.
  "GET /v1/jobs/failing/events": {
    events: [{ data: { type: "batchWaiting", sequence: 1, reason: "storage" } }],
    failed: error("internal")
  },
  "GET /v1/jobs/failing-unknown/events": {
    events: [{ data: { type: "batchWaiting", sequence: 1, reason: "storage" } }],
    failed: error("quota_exceeded", { quota: 10 })
  }
}

/** The stand-in's answer to `request`, by its method and path, with the request's Fetch's `url` for a Fetch. */
const answer = (request: IncomingMessage, body: string, response: ServerResponse) => {
  const sent: unknown = request.url === "/v1/fetch" ? JSON.parse(body) : undefined
  // A Fetch is answered by the path of its URL, or of its first URL.
  const fetched = typeof sent !== "object" || sent === null
    ? ""
    : "url" in sent && typeof sent.url === "string"
    ? sent.url
    : "urls" in sent && Array.isArray(sent.urls) && typeof sent.urls[0] === "string"
    ? sent.urls[0]
    : ""
  const name = `${request.method} ${request.url}${fetched === "" ? "" : ` ${new URL(fetched).pathname.slice(1)}`}`
  const found = answers[name]
  if (found === undefined) {
    response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify(error("internal")))
    return
  }
  if ("events" in found) {
    response.writeHead(200, { "content-type": "text/event-stream" })
    for (const event of found.events) {
      const { data } = event
      response.write(
        `id: ${event.id ?? data.sequence}\nevent: ${event.name ?? data.type}\ndata: ${
          JSON.stringify({ data, meta: { requestId: "r2" } })
        }\n\n`
      )
    }
    if (found.failed !== undefined) response.write(`event: failed\ndata: ${JSON.stringify(found.failed)}\n\n`)
    response.end()
    return
  }
  response.writeHead(found.status, { "content-type": "application/json" }).end(JSON.stringify(found.body))
}

/** The stand-in on 127.0.0.1, answering each request by `answer`, and its URL. */
const newerEngine = standIn(answer)

/** An error's report, as it holds it, as JSON, which leaves out each field it does not hold. */
const reportIn = (
  { type, message, status, retryable, requestId, details, meta: beside }: UnknownError | XrioApiError
) => {
  const json: unknown = JSON.parse(
    JSON.stringify({ type, message, status, retryable, requestId, details, meta: beside })
  )
  return json
}

describe("A client of a newer Engine", () => {
  it.effect("passes on a value of each set the contract can grow as its text, and leaves out a field it does not know", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      const read = yield* client.fetch({ url: "https://example.com/newer" })
      assert.deepStrictEqual([read.meta.verdict, read.meta.mode, read.meta.session.os], [
        "throttled",
        "remote",
        "android"
      ])
      assert.strictEqual(read.data.screenshot?.mediaType, "image/webp")
      assert.notProperty(read.data, "newer")
      assert.notProperty(read.meta, "newer")
      const promisedRead = yield* Effect.promise(() => promised.fetch({ url: "https://example.com/newer" }))
      assert.deepStrictEqual([promisedRead.meta.verdict, promisedRead.meta.mode], ["throttled", "remote"])

      const pages = yield* client.fetchUrls({ urls: ["https://example.com/pages"] })
      assert.deepStrictEqual(pages.data.pages.map((each) => each.status), ["skipped", "failed", "succeeded"])
      const failed = pages.data.pages[1]
      assert.strictEqual(failed !== undefined && "error" in failed ? failed.error.type : "", "quota_exceeded")
      // A page of a status this client does not know, handed on with its URL, that status and all it carried.
      const skipped = pages.data.pages[0]
      assert.deepStrictEqual(skipped !== undefined && "payload" in skipped ? skipped.payload : {}, {
        url: "https://example.com/",
        status: "skipped",
        reason: "duplicate"
      })

      const promisedPages = yield* Effect.promise(() => promised.fetchUrls({ urls: ["https://example.com/pages"] }))
      // The Promise client hands on a page of an unknown status as the REST API carried it.
      assert.deepStrictEqual(promisedPages.data.pages[0], page({ status: "skipped", reason: "duplicate" }))

      const paused = yield* client.batch.get("paused")
      assert.strictEqual(paused.data.status, "paused")
      const promisedPaused = yield* Effect.promise(() => promised.batch.get("paused"))
      assert.strictEqual(promisedPaused.data.status, "paused")
    }).pipe(Effect.scoped))

  it.effect("hands on an event of a kind it does not know with its payload, and goes on to the Batch's end", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      const events = yield* Stream.runCollect(client.batch.events("paused"))
      assert.deepStrictEqual(events.map((event) => event.data.type), [
        "pageEnded",
        "pageRetried",
        "batchWaiting",
        "batchEnded"
      ])
      const other = events[1]?.data
      assert.deepStrictEqual(other !== undefined && "payload" in other ? other.payload : {}, {
        type: "pageRetried",
        sequence: 2,
        position: 0,
        attempt: 2
      })
      const first = events[0]?.data
      const skipped = first !== undefined && "page" in first ? first.page : undefined
      assert.strictEqual(skipped !== undefined && "payload" in skipped ? skipped.payload["reason"] : "", "duplicate")
      const ended = events[3]?.data
      assert.strictEqual(ended !== undefined && "status" in ended ? ended.status : "", "superseded")
      const followed: Array<unknown> = []
      yield* Effect.promise(async () => {
        for await (const event of promised.batch.events("paused")) followed.push(event.data)
      })
      // The Promise client hands on each event as the REST API carried it, an unknown kind's and page's included.
      const wire = answers["GET /v1/jobs/paused/events"]
      assert.deepStrictEqual(
        followed,
        wire !== undefined && "events" in wire ? wire.events.map(({ data }) => data) : []
      )
      // As does the reading's own schema, which a program may read the wire's event with.
      const read = Schema.decodeUnknownSync(ReadBatchEventResponse)({
        data: { type: "pageRetried", sequence: 2, position: 0, attempt: 2 },
        meta: { requestId: "r2" }
      })
      assert.deepStrictEqual("payload" in read.data ? read.data.payload["attempt"] : undefined, 2)
    }).pipe(Effect.scoped))

  it.effect("fails with an error it does not know as a general one, with what the wire gives", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      for (const [path, { body, status }] of Object.entries(unknownErrors)) {
        // The whole report, as the wire gave it: the error's fields, the answer's status, and the `meta` beside it.
        const report = { ...body.error, status, ..."meta" in body ? { meta: body.meta } : {} }
        const failure = yield* Effect.flip(client.fetch({ url: `https://example.com/${path}` }))
        assert.instanceOf(failure, UnknownError, path)
        if (failure instanceof UnknownError) assert.deepStrictEqual(reportIn(failure), report, path)
        const rejected = yield* rejection(() => promised.fetch({ url: `https://example.com/${path}` }))
        assert.instanceOf(rejected, XrioApiError, path)
        if (rejected instanceof XrioApiError) assert.deepStrictEqual(reportIn(rejected), report, path)
      }
    }).pipe(Effect.scoped))

  it.effect("fails a stream with the error its failed event reports, at the stream's own status", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      const known = yield* Effect.flip(Stream.runCollect(client.batch.events("failing")))
      assert.strictEqual(known._tag, "Internal")
      // With the id the Engine gave the request, as the failed event's error gave it.
      assert.strictEqual(known._tag === "Internal" ? known.requestId : "", "r9")
      const unknown = yield* Effect.flip(Stream.runCollect(client.batch.events("failing-unknown")))
      assert.instanceOf(unknown, UnknownError)
      if (unknown instanceof UnknownError) {
        assert.deepStrictEqual(reportIn(unknown), { ...error("quota_exceeded", { quota: 10 }).error, status: 200 })
      }
      for (const [id, type] of [["failing", "internal"], ["failing-unknown", "quota_exceeded"]] as const) {
        const followed: Array<string> = []
        const rejected = yield* Effect.promise(async () => {
          try {
            for await (const event of promised.batch.events(id)) followed.push(event.data.type)
          } catch (failure) {
            return failure
          }
          throw new Error("Expected the loop to throw")
        })
        assert.deepStrictEqual(followed, ["batchWaiting"], id)
        assert.instanceOf(rejected, XrioApiError, id)
        assert.deepStrictEqual(
          rejected instanceof XrioApiError ? [rejected.type, rejected.status, rejected.requestId] : [],
          [type, 200, "r9"],
          id
        )
      }
    }).pipe(Effect.scoped))

  it.effect("still fails on a known value that is malformed, naming it, and never takes it for an unknown one", () =>
    Effect.gen(function*() {
      const [client] = yield* clients(yield* newerEngine)
      const malformed = yield* Effect.flip(client.fetch({ url: "https://example.com/malformed" }))
      assert.instanceOf(malformed, UnexpectedResponse)
      assert.include(malformed.message, "verdict")
      const broken = yield* Effect.flip(Stream.runCollect(client.batch.events("broken")))
      assert.instanceOf(broken, UnexpectedResponse)
      assert.include(broken.message, "its pageEnded numbered 1 does not decode")
      // A page's status that is not text is malformed, not unknown; so is a known value where the contract does not
      // take it: a Batch that ends `running`, or a `queued` page among a Batch's ended ones.
      for (const id of ["badpage", "running", "queued"]) {
        const failed = yield* Effect.flip(Stream.runCollect(client.batch.events(id)))
        assert.instanceOf(failed, UnexpectedResponse, id)
      }
    }).pipe(Effect.scoped))

  it.effect("fails on a known value where the contract does not take it, through both clients, naming what is wrong", () =>
    Effect.gen(function*() {
      const [client, promised] = yield* clients(yield* newerEngine)
      for (
        const [path, named] of [
          ["auto-mode", "mode"],
          ["auto-mode-error", "mode"],
          ["ok-block", "verdict"],
          ["misplaced-meta", "Expected no meta beside a forbidden_target error"],
          ["misplaced-pages", "Expected no meta beside a forbidden_target error"]
        ] as const
      ) {
        const url = `https://example.com/${path}`
        const failed = yield* Effect.flip(
          path === "misplaced-pages"
            ? Effect.asVoid(client.fetchUrls({ urls: [url] }))
            : Effect.asVoid(client.fetch({ url }))
        )
        assert.instanceOf(failed, UnexpectedResponse, path)
        assert.include(failed.message, named, path)
        const rejected = yield* rejection(() =>
          path === "misplaced-pages" ? promised.fetchUrls({ urls: [url] }) : promised.fetch({ url })
        )
        assert.instanceOf(rejected, UnexpectedResponse, path)
      }
    }).pipe(Effect.scoped))
})
