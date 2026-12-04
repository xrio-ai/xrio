// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { Fetcher } from "@xrio-dev/engine"
import { ArticleSite, engineLayer } from "@xrio-dev/engine/test/ArticleSite"
import { listen } from "@xrio-dev/engine/test/Servers"
import { timeScale } from "@xrio-dev/engine/test/TimeScale"
import { Effect, Layer, Schema } from "effect"
import { OpenApi } from "effect/http-api"
import { createServer, type Server } from "node:http"
import type { Socket } from "node:net"
import {
  BatchResponse,
  ErrorBody,
  FetchRequest,
  FetchResponse,
  FetchUrlsRequest,
  FetchUrlsResponse,
  JobEventResponse,
  openApiPath,
  RestApi,
  toErrorBody
} from "xrio-contract"
import { decoder, jsonOf, listening, openEvents, sendOver, serverEvents } from "./RestClient.ts"

// The browser to test, usually a build of Xrio Browser: the Engine starts it as it starts.
const executablePath = process.env["XRIO_BROWSER_PATH"]

const decodeError = decoder(ErrorBody)

/** A page on this machine that refuses every visitor, as a site that blocks one does: a 403 saying so. */
const refusingSite = Effect.gen(function*() {
  const server: Server = createServer((_, res) => {
    res.writeHead(403, { "content-type": "text/html; charset=utf-8" })
    res.end("<!doctype html><html><head><title>Access denied</title></head><body><h1>Access denied</h1></body></html>")
  })
  const port = yield* listen(server, new Set<Socket>())
  return `http://127.0.0.1:${port}/refused`
})

/** A port on this machine where nothing listens: a page there cannot be loaded. */
const nowhere = "http://127.0.0.1:2/"

/** What two answers for one request share, whoever made them: what differs from one Fetch to the next left out. */
const comparable = (meta: FetchResponse["meta"]) => ({
  status: meta.status,
  verdict: meta.verdict,
  mode: meta.mode,
  cached: meta.cached,
  attempts: meta.attempts,
  os: meta.session.os
})

/** Each page's URL with its content, or with its error's type. */
const outcomes = (pages: FetchUrlsResponse["data"]["pages"]) =>
  pages.map((page) =>
    page.status === "succeeded" ? { url: page.url, data: page.data } : { url: page.url, type: page.error.type }
  )

describe.skipIf(executablePath === undefined)("The REST API with a browser", () => {
  // Through the Engine's listener on loopback, as a client reaches it.
  layer(listening.pipe(Layer.provideMerge(engineLayer())), { excludeTestServices: true, timeout: 180_000 })(
    "through its listener",
    (it) => {
      it.effect("answers a Fetch with what the Engine's own Fetch of the same request gives", () =>
        Effect.gen(function*() {
          const site = yield* ArticleSite
          const fetcher = yield* Fetcher.Fetcher
          const body = { url: site.url("127.0.0.1", "/article/rivers"), formats: ["markdown", "links", "metadata"] }
          const answered = yield* sendOver({ path: "/v1/fetch", body })
          assert.strictEqual(answered.status, 200)
          const overHttp = decoder(FetchResponse)(jsonOf(answered))
          const own = yield* fetcher.fetch(Schema.decodeUnknownSync(FetchRequest)(body))
          assert.deepStrictEqual(overHttp.data, own.data)
          assert.deepStrictEqual(comparable(overHttp.meta), comparable(own.meta))
          assert.notStrictEqual(overHttp.meta.requestId, own.meta.requestId)
          assert.include(overHttp.data.markdown, "About rivers")
        }))

      it.effect("answers a Fetch of several URLs with each page's result or error, as the Engine gives them", () =>
        Effect.gen(function*() {
          const site = yield* ArticleSite
          const fetcher = yield* Fetcher.Fetcher
          const body = {
            urls: [site.url("127.0.0.1", "/article/lakes"), site.url("127.0.0.1", "/gone"), nowhere],
            timeoutMs: 30_000
          }
          const answered = yield* sendOver({ path: "/v1/fetch", body })
          // One page's failure leaves the response a result.
          assert.strictEqual(answered.status, 200)
          const overHttp = decoder(FetchUrlsResponse)(jsonOf(answered))
          const own = yield* fetcher.fetchUrls(Schema.decodeUnknownSync(FetchUrlsRequest)(body))
          assert.deepStrictEqual(outcomes(overHttp.data.pages), outcomes(own.data.pages))
          assert.deepStrictEqual(overHttp.data.pages.map((page) => page.status), ["succeeded", "succeeded", "failed"])
          assert.deepStrictEqual(Object.keys(overHttp.meta), ["requestId"])
        }))

      it.effect(
        "answers each error a Fetch ends with in the contract's shape, at its status, as the Engine gives it",
        () =>
          Effect.gen(function*() {
            const site = yield* ArticleSite
            const fetcher = yield* Fetcher.Fetcher
            const refused = yield* refusingSite
            const cases = [
              // No wait on the refusal: with no attempt after it, the `blocked` rule's `wait` would last until the
              // page's time runs out, 54 s of the default 60 s, in each of the case's two Fetches.
              { body: { url: refused, retryRules: { maxAttempts: 1, blocked: [] } }, type: "blocked", status: 502 },
              { body: { url: nowhere }, type: "navigation_failed", status: 502 },
              { body: { url: site.url("127.0.0.1", "/stalled"), timeoutMs: 5_000 }, type: "timeout", status: 504 },
              {
                body: {
                  url: site.url("127.0.0.1", "/acts"),
                  actions: [{ type: "script", code: "throw new Error('no')" }]
                },
                type: "action_failed",
                status: 422
              }
            ] as const
            for (const { body, status, type } of cases) {
              const answered = yield* sendOver({ path: "/v1/fetch", body })
              assert.strictEqual(answered.status, status, type)
              const overHttp = decodeError(jsonOf(answered))
              const own = toErrorBody(yield* Effect.flip(fetcher.fetch(Schema.decodeUnknownSync(FetchRequest)(body))))
              assert.deepStrictEqual([overHttp.error.type, own.error.type], [type, type])
              assert.strictEqual(overHttp.error.retryable, own.error.retryable)
              assert.isNotEmpty(overHttp.error.requestId ?? "")
              // Each began an attempt, so each says how its Fetch ran.
              assert.isAtLeast(overHttp.meta?.attempts ?? 0, 1, type)
            }
          }),
        { timeout: 120_000 * timeScale }
      )

      it.effect("runs a Batch to its end, its events followed as they happen, a failed page as the Engine fails it", () =>
        Effect.gen(function*() {
          const site = yield* ArticleSite
          const fetcher = yield* Fetcher.Fetcher
          const submitted = yield* sendOver({
            path: "/v1/batch",
            body: { urls: [site.url("127.0.0.1", "/article/seas"), nowhere] }
          })
          assert.strictEqual(submitted.status, 202)
          const { data: batch } = decoder(BatchResponse)(jsonOf(submitted))
          // Followed from its submission, the stream ends once the Batch has.
          const events = serverEvents((yield* sendOver({ path: `/v1/jobs/${batch.id}/events` })).text)
          assert.deepStrictEqual(events.map(({ event }) => event), ["pageEnded", "pageEnded", "batchEnded"])
          const pages = events.flatMap(({ data }) => {
            const { data: event } = decoder(JobEventResponse)(data)
            return event.type === "pageEnded" ? [event] : []
          })
          const failed = pages.find((event) => event.position === 1)?.page
          const own = toErrorBody(
            yield* Effect.flip(fetcher.fetch(Schema.decodeUnknownSync(FetchRequest)({ url: nowhere })))
          )
          assert.deepStrictEqual(
            failed?.status === "failed"
              ? [failed.error.type, failed.error.retryable, (failed.meta?.attempts ?? 0) > 0]
              : [],
            [own.error.type, own.error.retryable, true]
          )
          const read = decoder(BatchResponse)(jsonOf(yield* sendOver({ path: `/v1/jobs/${batch.id}` })))
          assert.deepStrictEqual([read.data.status, read.data.pages.succeeded, read.data.pages.failed], [
            "completed",
            1,
            1
          ])
        }))

      it.effect("sends a Batch's events as they happen, and cancels it through the listener", () =>
        Effect.gen(function*() {
          const site = yield* ArticleSite
          const submitted = yield* sendOver({
            path: "/v1/batch",
            body: {
              urls: [site.url("127.0.0.1", "/article/bays"), site.url("127.0.0.1", "/stalled")],
              timeoutMs: 60_000
            }
          })
          const { data: batch } = decoder(BatchResponse)(jsonOf(submitted))
          const events = yield* openEvents(`/v1/jobs/${batch.id}/events`)
          assert.strictEqual(events.status, 200)
          // The first page's event arrives while the second, which never answers, still runs: sent as it happens.
          const first = yield* events.until("pageEnded")
          assert.deepStrictEqual(first.map(({ event }) => event), ["pageEnded"])
          // A second follower whose connection is cut while the Batch runs has neither batchEnded nor failed.
          const dropped = yield* openEvents(`/v1/jobs/${batch.id}/events`)
          const beforeTheCut = yield* dropped.until("pageEnded")
          // Cut while the stream was open, everything it read through the cut holds the pageEnded alone.
          const cut = yield* dropped.cut(500)
          assert.isTrue(cut.open)
          assert.deepStrictEqual(cut.events.map(({ event }) => event), ["pageEnded"])
          const running = decoder(BatchResponse)(jsonOf(yield* sendOver({ path: `/v1/jobs/${batch.id}` })))
          assert.deepStrictEqual([running.data.status, running.data.pages.succeeded, running.data.pages.running], [
            "running",
            1,
            1
          ])
          // Cancelled through the listener, it answers with the Batch as cancelled, and its stream ends with that.
          const cancelled = yield* sendOver({ path: `/v1/jobs/${batch.id}`, method: "DELETE" })
          assert.strictEqual(cancelled.status, 200)
          const { data } = decoder(BatchResponse)(jsonOf(cancelled))
          assert.deepStrictEqual([data.status, data.pages.succeeded, data.pages.cancelled], ["cancelled", 1, 1])
          const all = yield* events.until("batchEnded")
          const last = all.at(-1)
          assert.strictEqual(last?.event, "batchEnded")
          assert.deepStrictEqual(decoder(JobEventResponse)(last?.data).data, {
            type: "batchEnded",
            sequence: 2,
            status: "cancelled"
          })
          // The dropped follower, following again from the last event it saw, gets the end.
          const again = yield* openEvents(`/v1/jobs/${batch.id}/events`, { "last-event-id": beforeTheCut[0]?.id ?? "" })
          const after = yield* again.until("batchEnded")
          assert.deepStrictEqual(after.map(({ event, id }) => [id, event]), [["2", "batchEnded"]])
        }).pipe(Effect.scoped))

      it.effect("serves its OpenAPI document", () =>
        Effect.gen(function*() {
          const answered = yield* sendOver({ path: openApiPath })
          assert.strictEqual(answered.status, 200)
          assert.deepStrictEqual(jsonOf(answered), OpenApi.fromApi(RestApi))
        }))
    }
  )
})
