// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { makeReceiver, signedWell } from "@xrio-dev/engine/test/WebhookReceiver"
import { Duration, Effect, Schema } from "effect"
import { CrawlDelivery, CrawlResponse, ErrorBody, JobResponse, webhookDeliveryId } from "xrio-contract"
import { idleEngineWith } from "./IdleEngine.ts"
import { decoder, jsonOf, send } from "./RestClient.ts"

// `POST /v1/crawl` with a webhook, on an idle Engine whose own list of
// webhook destinations opens 127.0.0.1, where a stand-in receiver listens.

const decodeCrawl = decoder(CrawlResponse)
const decodeJob = decoder(JobResponse)
const decodeError = decoder(ErrorBody)
const decodeDelivery = Schema.decodeUnknownSync(Schema.fromJsonString(CrawlDelivery))

const secretText = `whsec_${Buffer.alloc(32, 5).toString("base64")}`

/** The answer to a Crawl's submission with `webhook`, which the Engine refuses. */
const refusalOf = (webhook: object) =>
  Effect.map(send({ path: "/v1/crawl", body: { url: "https://example.com/start", webhook } }), (answered) => ({
    status: answered.status,
    error: decodeError(jsonOf(answered)).error
  }))

/** The idle Engine, sending webhooks to a receiver on 127.0.0.1, which its webhooks' list opens. */
const engine = idleEngineWith({ webhooks: { allow: ["127.0.0.1"] } })

/** Waits, on the live clock, until `read` gives a value that `done` holds of, for 10 seconds at most. */
const until = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  Effect.gen(function*() {
    for (;;) {
      const value = yield* read
      if (done(value)) return value
      yield* Effect.sleep(Duration.millis(50))
    }
  }).pipe(Effect.timeout("10 seconds"))

describe("The REST API's Crawl with a webhook", () => {
  it.live("submits a Crawl with a webhook and posts its end, signed, to the receiver, its summary saying where it is", () =>
    Effect.gen(function*() {
      const { port, received } = yield* makeReceiver(() => 204)
      const submitted = yield* send({
        path: "/v1/crawl",
        body: {
          url: "https://example.com/start",
          webhook: { url: `http://127.0.0.1:${port}/hook?token=t`, events: ["jobEnded"], secret: secretText }
        }
      })
      assert.strictEqual(submitted.status, 202, submitted.text)
      const crawl = decodeCrawl(jsonOf(submitted)).data
      assert.deepStrictEqual(crawl.webhook, { settledThrough: 0, givenUp: 0, pending: false })
      const path = `/v1/jobs/${crawl.id}`

      // The idle Engine runs no page: its end comes with the cancel, and is the one event the webhook asked for.
      assert.strictEqual((yield* send({ path, method: "DELETE" })).status, 200)
      const read = yield* until(send({ path }), (answered) => {
        const job = decodeJob(jsonOf(answered)).data
        return job.kind === "crawl" && job.webhook?.settledThrough === 1
      })
      const job = decodeJob(jsonOf(read)).data
      assert.deepStrictEqual(job.kind === "crawl" ? job.webhook : undefined, {
        settledThrough: 1,
        givenUp: 0,
        pending: false
      })
      // No answer gives the secret.
      for (const answered of [submitted, read]) assert.notInclude(answered.text, secretText.slice("whsec_".length))

      assert.strictEqual(received.length, 1)
      const [delivery] = received
      assert.deepStrictEqual(
        [delivery?.target, delivery?.headers["webhook-id"], delivery?.headers["content-type"]],
        ["/hook?token=t", webhookDeliveryId(crawl.id, 1), "application/json"]
      )
      assert.isTrue(delivery !== undefined && signedWell(delivery, secretText))
      assert.deepStrictEqual(decodeDelivery(delivery?.body.toString("utf8")), {
        kind: "crawl",
        id: crawl.id,
        event: { type: "jobEnded", kind: "crawl", sequence: 1, status: "cancelled" }
      })
    }).pipe(Effect.scoped, Effect.provide(engine)))

  it.live("refuses a webhook its Guard refuses with forbidden_target, and a secret out of its form, quoting neither", () =>
    Effect.gen(function*() {
      // A private address the list does not open, and plain http to a destination it does not open.
      for (const url of ["https://10.0.0.1/hook?token=t", "http://hooks.example/hook?token=t"]) {
        const { error, status } = yield* refusalOf({ url, secret: secretText })
        assert.deepStrictEqual([status, error.type], [403, "forbidden_target"], url)
        assert.notInclude(error.message, "token")
      }
      // A secret too short, and none.
      const short = `whsec_${Buffer.alloc(16, 5).toString("base64")}`
      for (const webhook of [{ url: "https://hooks.example/", secret: short }, { url: "https://hooks.example/" }]) {
        const { error, status } = yield* refusalOf(webhook)
        assert.deepStrictEqual([status, error.type], [400, "invalid_request"], JSON.stringify(webhook))
        assert.notInclude(error.message, short.slice("whsec_".length))
      }
    }).pipe(Effect.scoped, Effect.provide(engine)))

  it.live("takes no list of destinations in a request, so no caller opens one for its webhook; only the Engine's own list does", () =>
    Effect.gen(function*() {
      const webhook = { url: "http://127.0.0.1:9/hook", secret: secretText }
      for (
        const body of [
          { url: "https://example.com/start", webhook: { ...webhook, allow: ["127.0.0.1"] } },
          { url: "https://example.com/start", webhookAllow: ["127.0.0.1"], webhook },
          { url: "https://example.com/start", allow: ["127.0.0.1"], webhook }
        ]
      ) {
        const answered = yield* send({ path: "/v1/crawl", body })
        assert.deepStrictEqual(
          [answered.status, decodeError(jsonOf(answered)).error.type],
          [400, "invalid_request"],
          JSON.stringify(body)
        )
      }
      const { error, status } = yield* refusalOf(webhook)
      assert.deepStrictEqual([status, error.type], [403, "forbidden_target"])
    }).pipe(Effect.scoped, Effect.provide(idleEngineWith())))

  it.live("refuses a webhook to a destination the Guard's list for pages opens and the webhooks' own does not", () =>
    Effect.gen(function*() {
      const { error, status } = yield* refusalOf({ url: "http://127.0.0.1:9/hook", secret: secretText })
      assert.deepStrictEqual([status, error.type], [403, "forbidden_target"])
    }).pipe(Effect.scoped, Effect.provide(idleEngineWith({ allow: ["127.0.0.1"] }))))
})
