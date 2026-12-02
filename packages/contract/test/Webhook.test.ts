// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Redacted, Schema } from "effect"
import { Base64 } from "effect/encoding"
import { createHmac } from "node:crypto"
import { inspect } from "node:util"
import {
  allCrawlWebhookEvents,
  CrawlDelivery,
  CrawlEvent,
  CrawlWebhook,
  decodeBatchRequest,
  JobId,
  maxCrawlLimit,
  maxWebhookSecretBytes,
  maxWebhookUrlLength,
  minWebhookSecretBytes,
  omittedPageCursor,
  readBatchCursor,
  signWebhook,
  webhookDeliveryId,
  WebhookSecret,
  WebhookSecretText
} from "../src/index.ts"

const isSecretText = Schema.is(WebhookSecretText)
const decodeWebhook = Schema.decodeUnknownEffect(CrawlWebhook)
const encodeWebhook = Schema.encodeEffect(CrawlWebhook)
const decodeSecret = Schema.decodeUnknownEffect(WebhookSecret)

const secretText = (bytes: Uint8Array) => `whsec_${Base64.encode(bytes)}`
const secretOf = (length: number, fill = 7) => secretText(new Uint8Array(length).fill(fill))

/** Any byte, as a secret's bytes may be. */
const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const SecretBytes = Schema.Array(Byte).check(
  Schema.isMinLength(minWebhookSecretBytes),
  Schema.isMaxLength(maxWebhookSecretBytes)
)
/** A length of bytes no secret holds: fewer than the fewest, or more than the most, up to twice it. */
const OtherLength = Schema.Union([
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: minWebhookSecretBytes - 1 })),
  Schema.Int.check(Schema.isBetween({ minimum: maxWebhookSecretBytes + 1, maximum: 2 * maxWebhookSecretBytes }))
])

const job = JobId.make("4b0f5d8e-2c1a-4f7e-9d3b-6a5c8e1f2d40")

/** The HMAC-SHA256 the Standard Webhooks specification asks for, made by Node's own code, apart from the contract's. */
const nodeSignature = (key: Uint8Array, id: string, timestamp: string, body: Uint8Array) =>
  createHmac("sha256", key).update(Buffer.concat([Buffer.from(`${id}.${timestamp}.`), Buffer.from(body)])).digest(
    "base64"
  )

describe("WebhookSecret", () => {
  it.prop("takes any 24 to 64 bytes as padded base64 writes them", [SecretBytes], ([bytes]) => {
    assert.isTrue(isSecretText(secretText(new Uint8Array(bytes))))
  })

  it.prop("refuses fewer than 24 bytes, or from 65 up to twice the most", [OtherLength], ([length]) => {
    assert.isFalse(isSecretText(secretOf(length)))
  })

  it("refuses another prefix or alphabet, no padding, white space, or another spelling of the same bytes", () => {
    const taken = secretOf(32)
    const encoded = taken.slice("whsec_".length)
    for (
      const other of [
        "",
        encoded,
        `WHSEC_${encoded}`,
        `whsec_${encoded.replace(/=+$/u, "")}`,
        `whsec_${Base64.encode(new Uint8Array(32).fill(0xfb))}`.replaceAll("+", "-").replaceAll("/", "_"),
        ` ${taken}`,
        `${taken}\n`,
        // The last character's low bits set: the same bytes in a second spelling, which an encoder never writes.
        `${taken.slice(0, -2)}B=`
      ]
    ) {
      assert.isFalse(isSecretText(other), JSON.stringify(other))
    }
  })

  it.effect("decodes into Redacted, which shows none of it, and encodes back to the text given", () =>
    Effect.gen(function*() {
      const text = secretOf(40)
      const webhook = yield* decodeWebhook({ url: "https://receiver.example/hook", secret: text })
      assert.isTrue(Redacted.isRedacted(webhook.secret))
      assert.strictEqual(Redacted.value(webhook.secret), text)
      assert.notInclude(JSON.stringify(webhook), text)
      assert.notInclude(inspect(webhook), text)
      assert.strictEqual((yield* encodeWebhook(webhook)).secret, text)
    }))

  it.effect("refuses a secret outside the form without quoting it", () =>
    Effect.gen(function*() {
      const text = secretOf(minWebhookSecretBytes - 1)
      const error = yield* Effect.flip(decodeSecret(text))
      assert.notInclude(error.message, text)
    }))
})

describe("CrawlWebhook", () => {
  const secret = secretOf(32)

  it("asks for every type of event a Crawl has, and no other", () => {
    const types = CrawlEvent.members.map((member) => member.fields.type.ast)
    const named = types.flatMap((ast) => ast._tag === "Literal" ? [ast.literal] : [])
    assert.strictEqual(named.length, types.length)
    assert.sameMembers([...allCrawlWebhookEvents], named)
  })

  it.effect("sends every kind of event when it names none, and the kinds it names otherwise", () =>
    Effect.gen(function*() {
      const all = yield* decodeWebhook({ url: "https://receiver.example/", secret })
      assert.deepStrictEqual(all.events, allCrawlWebhookEvents)
      const named = yield* decodeWebhook({ url: "https://receiver.example/", secret, events: ["jobEnded"] })
      assert.deepStrictEqual(named.events, ["jobEnded"])
      const made = CrawlWebhook.make({ url: all.url, secret: Redacted.make(WebhookSecretText.make(secret)) })
      assert.deepStrictEqual(made.events, allCrawlWebhookEvents)
    }))

  it.effect("refuses no secret, no kind of event, a kind twice, a kind it does not know, and a URL it cannot send to, port 0 among them", () =>
    Effect.gen(function*() {
      const url = "https://receiver.example/"
      for (
        const input of [
          { url },
          { url, secret, events: [] },
          { url, secret, events: ["jobEnded", "jobEnded"] },
          { url, secret, events: ["batchEnded"] },
          { url: "ftp://receiver.example/", secret },
          { url: "https://user:password@receiver.example/", secret },
          { url: "/hook", secret },
          { url: `https://receiver.example/${"a".repeat(maxWebhookUrlLength)}`, secret },
          { url: "https://receiver.example:0/", secret },
          { url: "http://127.0.0.1:0/hook", secret }
        ]
      ) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(decodeWebhook(input))), JSON.stringify(input.url))
      }
      const longest = `https://receiver.example/${"a".repeat(maxWebhookUrlLength - "https://receiver.example/".length)}`
      assert.isTrue(Exit.isSuccess(yield* Effect.exit(decodeWebhook({ url: longest, secret }))))
      for (const port of ["https://receiver.example:1/", "https://receiver.example:65535/"]) {
        assert.isTrue(Exit.isSuccess(yield* Effect.exit(decodeWebhook({ url: port, secret }))), port)
      }
    }))

  it.effect("refuses a URL it cannot parse as an issue when every issue is collected, not as a defect", () =>
    Effect.gen(function*() {
      for (const url of ["/hook", "not a url", "https://"]) {
        const error = yield* Effect.flip(
          Schema.decodeUnknownEffect(CrawlWebhook)({ url, secret }, { errors: "all" })
        )
        assert.strictEqual(error._tag, "SchemaError", url)
      }
    }))

  // Held before this change too, by the decoder's refusal of any field a Batch does not declare: kept here since a
  // Crawl's request is to take the field, and a Batch's must not with it.
  it.effect("is no field of a Batch, whose decoder refuses it", () =>
    Effect.gen(function*() {
      const webhook = { url: "https://receiver.example/", secret }
      const error = yield* Effect.flip(decodeBatchRequest({ urls: ["https://example.com/"], webhook }))
      assert.strictEqual(error._tag, "InvalidRequest")
      assert.notInclude(error.message, secret)
    }))
})

describe("signWebhook", () => {
  const body = new TextEncoder().encode("{\"test\": 2432232314}")

  it.effect("signs as the Standard Webhooks specification's own example does", () =>
    Effect.gen(function*() {
      const secret = yield* decodeSecret("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw")
      const signed = yield* signWebhook({
        secret,
        id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
        sentAtMs: 1614265330_000,
        body
      })
      assert.deepStrictEqual(signed, {
        timestamp: "1614265330",
        signature: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE="
      })
    }))

  it.effect.prop(
    "is an HMAC-SHA256 of the id, the time in whole seconds and the body's bytes, keyed by any secret's bytes",
    [SecretBytes, Schema.Array(Byte), Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_102_444_800_000 }))],
    ([key, bytes, sentAtMs]) =>
      Effect.gen(function*() {
        const keyBytes = new Uint8Array(key)
        const secret = yield* decodeSecret(secretText(keyBytes))
        const id = webhookDeliveryId(job, 12)
        const signed = yield* signWebhook({ secret, id, sentAtMs, body: new Uint8Array(bytes) })
        const timestamp = String(Math.floor(sentAtMs / 1_000))
        assert.strictEqual(signed.timestamp, timestamp)
        assert.strictEqual(signed.signature, `v1,${nodeSignature(keyBytes, id, timestamp, new Uint8Array(bytes))}`)
      })
  )

  it.effect("gives the time as the whole second it signed, whatever the milliseconds", () =>
    Effect.gen(function*() {
      const secret = yield* decodeSecret(secretOf(32))
      const at = (sentAtMs: number) => signWebhook({ secret, id: "a", sentAtMs, body })
      const first = yield* at(1_800_000_000_000)
      assert.deepStrictEqual(yield* at(1_800_000_000_999), first)
      const next = yield* at(1_800_000_001_000)
      assert.strictEqual(next.timestamp, "1800000001")
      assert.notStrictEqual(next.signature, first.signature)
    }))
})

describe("webhookDeliveryId", () => {
  it("is the same for an event at every try, and differs between events and between jobs", () => {
    assert.strictEqual(webhookDeliveryId(job, 3), webhookDeliveryId(job, 3))
    assert.notStrictEqual(webhookDeliveryId(job, 3), webhookDeliveryId(job, 4))
    assert.notStrictEqual(webhookDeliveryId(job, 3), webhookDeliveryId(JobId.make("another"), 3))
  })
})

/** A page's end without the page, at `position`, with `cursor` when given. */
const omitted = (position: number, cursor: unknown, url = "https://example.com/large") => ({
  type: "crawlPageEnded",
  sequence: 9,
  position,
  pageOmitted: {
    url,
    status: "succeeded",
    depth: position === 0 ? 0 : 2,
    ...(cursor === undefined ? {} : { cursor })
  }
})

describe("CrawlDelivery", () => {
  const decode = Schema.decodeUnknownEffect(CrawlDelivery)
  const decodeEvent = Schema.decodeUnknownEffect(CrawlEvent)
  const events = [
    { type: "crawlWaiting", sequence: 2, reason: "storage" },
    { type: "crawlResumed", sequence: 3 },
    {
      type: "crawlPageEnded",
      sequence: 4,
      position: 1,
      page: {
        url: "https://example.com/a",
        status: "skipped",
        depth: 1,
        reason: "redirected",
        redirectedTo: "https://example.com/b",
        links: { found: 1, added: 1, dropped: 0 }
      }
    },
    { type: "jobEnded", kind: "crawl", sequence: 5, status: "completed" }
  ]
  it.effect("carries an event as a follower of the Crawl's events reads it", () =>
    Effect.gen(function*() {
      for (const event of events) {
        const delivery = yield* decode({ kind: "crawl", id: job, event })
        assert.deepStrictEqual(delivery.event, yield* decodeEvent(event))
      }
    }))

  it.effect.prop(
    "gives each page past the first the cursor whose part starts at it",
    [Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxCrawlLimit - 1 }))],
    ([position]) =>
      Effect.gen(function*() {
        const cursor = omittedPageCursor(job, position)
        assert.isDefined(cursor)
        if (cursor === undefined) return
        // The part a cursor reads starts after the position it names.
        assert.strictEqual(yield* readBatchCursor(cursor, job), position - 1)
      })
  )

  it.effect("carries a page's end without the page, with a cursor past the first page and none at it", () =>
    Effect.gen(function*() {
      assert.isUndefined(omittedPageCursor(job, 0))
      for (const event of [omitted(7, omittedPageCursor(job, 7)), omitted(0, undefined)]) {
        const delivery = yield* decode({ kind: "crawl", id: job, event })
        assert.deepStrictEqual<unknown>(delivery.event, event)
        // A follower's decoder, which needs the page, does not take it for a whole event.
        assert.isTrue(Exit.isFailure(yield* Effect.exit(decodeEvent(event))))
      }
    }))

  it.effect("refuses a page's end without the page that has no cursor past the first page, or one at it", () =>
    Effect.gen(function*() {
      for (const event of [omitted(7, undefined), omitted(0, omittedPageCursor(job, 7))]) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(decode({ kind: "crawl", id: job, event }))))
      }
    }))

  it.effect("refuses a page's end without the page whose cursor starts at another page, or reads another Crawl", () =>
    Effect.gen(function*() {
      for (
        const event of [
          omitted(7, omittedPageCursor(job, 8)),
          omitted(7, omittedPageCursor(job, 6)),
          omitted(7, omittedPageCursor(JobId.make("6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a09"), 7))
        ]
      ) {
        const exit = yield* Effect.exit(decode({ kind: "crawl", id: job, event }))
        assert.isTrue(Exit.isFailure(exit), JSON.stringify(event.pageOmitted))
      }
    }))

  it.effect("refuses a page found with its URL's fragment, as every form of a Crawl's page does", () =>
    Effect.gen(function*() {
      const event = omitted(7, omittedPageCursor(job, 7), "https://example.com/large#part")
      assert.isTrue(Exit.isFailure(yield* Effect.exit(decode({ kind: "crawl", id: job, event }))))
    }))

  it.effect("refuses a delivery of another kind, or an event of a Batch", () =>
    Effect.gen(function*() {
      for (
        const input of [
          { kind: "batch", id: job, event: events[0] },
          { kind: "crawl", id: job, event: { type: "batchEnded", sequence: 1, status: "completed" } }
        ]
      ) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(decode(input))))
      }
    }))
})
