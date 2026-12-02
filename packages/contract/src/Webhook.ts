// SPDX-License-Identifier: MIT
import { Effect, Redacted, Result, Schema } from "effect"
import { Base64 } from "effect/encoding"
import { type BatchCursor, BatchCursor as BatchCursorSchema, batchCursor } from "./Batch.ts"
import { HttpUrl, httpUrlRule } from "./Common.ts"
import { Crawl, CrawlEvent, CrawlPageDepth, CrawlPageUrl, foundWithoutFragment, pageEndedPlace } from "./Crawl.ts"
import { maxDiscoveryUrlLength } from "./Discovery.ts"
import { described } from "./Field.ts"
import { JobId } from "./Job.ts"

/**
 * The prefix of a webhook's secret, as the Standard Webhooks specification
 * (standardwebhooks.com) writes one, so that a receiver hands the secret as
 * it was given to that specification's libraries, which take it with or
 * without the prefix.
 */
export const webhookSecretPrefix = "whsec_"

/** The fewest bytes a webhook's secret holds: 24, 192 bits, the fewest the Standard Webhooks specification takes. */
export const minWebhookSecretBytes = 24

/** The most bytes a webhook's secret holds: 64, the size of a block of SHA-256, which HMAC-SHA256 takes whole. */
export const maxWebhookSecretBytes = 64

/**
 * The form of a webhook's secret in words, for a refusal of a secret outside
 * it and the document's description of the field.
 */
export const webhookSecretForm =
  `${webhookSecretPrefix} followed by ${minWebhookSecretBytes} to ${maxWebhookSecretBytes} bytes in base64 `
  + "(RFC 4648, section 4), padded, as the Standard Webhooks specification writes a secret"

/**
 * The bytes a secret's text holds, or undefined when it is not in the form:
 * the prefix, then base64 that decodes to between the fewest and the most
 * bytes, written as an encoder writes those bytes, so that each secret has
 * one text and the text a receiver was given is the one it checks with.
 */
const secretBytes = (text: string): Uint8Array | undefined => {
  if (!text.startsWith(webhookSecretPrefix)) return undefined
  const encoded = text.slice(webhookSecretPrefix.length)
  const bytes = Result.getOrUndefined(Base64.decode(encoded))
  if (bytes === undefined || Base64.encode(bytes) !== encoded) return undefined
  return bytes.length >= minWebhookSecretBytes && bytes.length <= maxWebhookSecretBytes ? bytes : undefined
}

/**
 * A webhook's secret as text: `whsec_` and 24 to 64 bytes in padded base64,
 * the Standard Webhooks specification's form, with which the Engine signs
 * each delivery and the receiver checks it. The form says nothing of how a
 * secret was made: one of 24 zero bytes is in it, so a caller makes its
 * secret from a source of random bytes for cryptography.
 */
export const WebhookSecretText = Schema.String.check(
  Schema.makeFilter((text: string) =>
    secretBytes(text) === undefined ? `Expected a webhook's secret, ${webhookSecretForm}` : undefined
  )
).pipe(Schema.brand("WebhookSecret"))
export type WebhookSecretText = typeof WebhookSecretText.Type

/**
 * A webhook's secret, decoded from its text into `Redacted`, so that a log
 * line, a span or an error that holds a request holds none of it; whoever
 * signs or sends it reads it with `Redacted.value`.
 */
export const WebhookSecret = Schema.RedactedFromValue(WebhookSecretText)
export type WebhookSecret = typeof WebhookSecret.Type

/**
 * The most UTF-16 code units a webhook's URL takes: 8,000, the most a URL of
 * a Crawl takes (`maxDiscoveryUrlLength`). It is Xrio's bound on what it is
 * given; a URL of characters outside ASCII is longer once percent-encoded,
 * as it is sent.
 */
export const maxWebhookUrlLength = maxDiscoveryUrlLength

/** The kinds of a Crawl's events, each a webhook may ask for: every type `CrawlEvent` has. */
export const CrawlWebhookEventType = Schema.Literals(["crawlPageEnded", "crawlWaiting", "crawlResumed", "jobEnded"])
export type CrawlWebhookEventType = typeof CrawlWebhookEventType.Type

/** Every kind of a Crawl's events, which a webhook is sent when it names none. */
export const allCrawlWebhookEvents = CrawlWebhookEventType.literals

const eachOnce = Schema.makeFilter((events: ReadonlyArray<string>) =>
  new Set(events).size === events.length ? undefined : "Expected each kind of event once"
)

/**
 * Where a Crawl's progress is sent as it happens, besides its events: each of
 * its events of the kinds `events` names, every kind by default, posted to
 * `url` as a `CrawlDelivery` and signed with `secret` as the Standard
 * Webhooks specification signs a message (`signWebhook`). A delivery the
 * receiver does not take is tried again, and one not yet taken when the
 * Engine stops is sent once it starts again, so a receiver may be sent an
 * event more than once, and tells a repeat by its `webhook-id`, the same at
 * each try.
 *
 * The Engine refuses a URL whose host is a private, loopback, link-local or
 * cloud-metadata address, or a name only a private network resolves, unless
 * its own list of webhook destinations opens it, and checks each address the
 * name resolves to as it connects; it takes plain `http` only to a
 * destination that list opens, and follows no redirect.
 */
export const CrawlWebhook = Schema.Struct({
  url: described(
    HttpUrl.check(
      Schema.makeFilter((url: string) => {
        if (url.length > maxWebhookUrlLength) {
          return `Expected a URL of at most ${maxWebhookUrlLength} UTF-16 code units`
        }
        // A URL takes port 0, which no connection reaches; Node would take it for no port and send to 80 or 443.
        // Read without throwing, since a decode that collects every issue runs this after `HttpUrl` refused the URL.
        return URL.canParse(url) && new URL(url).port === "0" ? "Expected a port from 1 to 65535" : undefined
      })
    ),
    `Where each delivery is posted: ${httpUrlRule}, of at most ${maxWebhookUrlLength} UTF-16 code units, with a port from 1 to 65535 when it names one; plain http only to a destination the Engine's own list of webhook destinations opens. Its fragment is not sent`
  ),
  events: described(
    Schema.NonEmptyArray(CrawlWebhookEventType).check(eachOnce),
    "The kinds of the Crawl's events to send, each once; every kind when none is named",
    { default: allCrawlWebhookEvents }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(allCrawlWebhookEvents)),
    Schema.withConstructorDefault(Effect.succeed(allCrawlWebhookEvents))
  ),
  // Described on its text, the form a request holds and the document serves.
  secret: Schema.RedactedFromValue(
    described(
      WebhookSecretText,
      `The secret each delivery is signed with, ${webhookSecretForm}. The Engine keeps it with the Crawl until the Crawl is removed, and gives it in no answer`
    )
  )
})
export type CrawlWebhook = typeof CrawlWebhook.Type

/**
 * The most bytes of a delivery's body, its JSON in UTF-8: 4 MiB. A page kept
 * with every Format took about 1.6 MB on average over saved pages of real
 * sites (`defaultJobMaxStoredBytes`), so most pages are sent whole, and the
 * bound stays under the 6 MB many hosted functions take in one request. A
 * page whose event would take more is sent without the page
 * (`CrawlPageEndedOmitted`).
 */
export const maxWebhookDeliveryBytes = 4 * 2 ** 20

/**
 * The cursor whose part of a Crawl's pages starts at the page at `position`:
 * the cursor after the page before it, and none for the first page, at
 * position 0, which the first part starts at.
 */
export const omittedPageCursor = (crawl: JobId, position: number): BatchCursor | undefined =>
  position === 0 ? undefined : batchCursor(crawl, position - 1)

/**
 * A page's end whose event would take more than `maxWebhookDeliveryBytes`:
 * the page's place, URL, depth and status, without its result or error,
 * which the job's pages give, read from `cursor` when there is one, and
 * from the first part when there is none, as for the start URL's page. The
 * cursor is the Crawl's own for the page's position (`omittedPageCursor`),
 * which `CrawlDelivery` holds it to, since the Crawl's id is the delivery's.
 */
export const CrawlPageEndedOmitted = Schema.Struct({
  type: described(
    Schema.Literal("crawlPageEnded"),
    "A page ended; its result, its error or why it was skipped is left out"
  ),
  ...pageEndedPlace,
  pageOmitted: described(
    Schema.Struct({
      url: CrawlPageUrl,
      status: described(Schema.Literals(["succeeded", "failed", "skipped"]), "How the page ended"),
      depth: CrawlPageDepth,
      cursor: Schema.optionalKey(
        described(
          BatchCursorSchema,
          "The cursor whose part of the Crawl's pages starts at this page: present for every page but the start URL's, at position 0, which the first part starts at"
        )
      )
    }).check(foundWithoutFragment),
    `The page, without its result or error, which would take the delivery past ${maxWebhookDeliveryBytes} bytes: read it from the job's pages`
  )
})
export type CrawlPageEndedOmitted = typeof CrawlPageEndedOmitted.Type

/**
 * The body of a delivery to a Crawl's webhook, as JSON: the job's kind and
 * id, and one event, in the form a follower of the job's events reads it, or,
 * for a page whose event would take the delivery past
 * `maxWebhookDeliveryBytes`, the page's end without it.
 *
 * It holds the event kinds this contract knows, and refuses another: a newer
 * Engine may send a kind or a field this one does not know, so a receiver
 * reads `event.type` first and skips a kind it does not know before decoding
 * the delivery, and decoding leaves out a field it does not know.
 */
export const CrawlDelivery = Schema.Struct({
  kind: Crawl.fields.kind,
  id: described(JobId, "The Crawl's id"),
  event: described(
    Schema.Union([...CrawlEvent.members, CrawlPageEndedOmitted]),
    "The event, as a follower of the Crawl's events reads it, or a page's end without the page when the page would make the delivery too large"
  )
}).check(
  // A receiver reads a page left out from its cursor, so a cursor of another Crawl or position, or none past the
  // first page, would read a part without it; one is written once, so the cursor is compared as text.
  Schema.makeFilter((delivery: { readonly id: JobId; readonly event: CrawlEvent | CrawlPageEndedOmitted }) => {
    const { event } = delivery
    if (!("pageOmitted" in event)) return undefined
    return event.pageOmitted.cursor === omittedPageCursor(delivery.id, event.position)
      ? undefined
      : "Expected the cursor of this Crawl's page at its position, and none for the page at position 0"
  })
)
export type CrawlDelivery = typeof CrawlDelivery.Type

/**
 * The headers of a delivery, as the Standard Webhooks specification names
 * them: the delivery's id, the same at each try (`webhookDeliveryId`); when
 * the try was signed, in whole seconds since 1970 in UTC; and the signature
 * (`signWebhook`).
 */
export const webhookHeaders = {
  id: "webhook-id",
  timestamp: "webhook-timestamp",
  signature: "webhook-signature"
} as const

/**
 * How old a delivery's `webhook-timestamp` a receiver takes, in seconds: 5
 * minutes either way, as the Standard Webhooks libraries take it. Each try is
 * signed as it is sent, so a delivery tried again, or sent after the Engine
 * started again, is as new as its try; a receiver refuses one older, which
 * someone who saw it may be sending again.
 */
export const webhookTimestampToleranceSeconds = 300

/**
 * A delivery's id, the same at each try of it: the job's id and the event's
 * number, which tells a receiver a delivery it was sent before.
 */
export const webhookDeliveryId = (job: JobId, sequence: number): string => `${job}_${sequence}`

/**
 * A try of a delivery signed as the Standard Webhooks specification signs
 * one, at `sentAtMs`, milliseconds since 1970 in UTC: its `webhook-timestamp`,
 * that time in whole seconds, rounded down; and its `webhook-signature`, `v1,`
 * and the HMAC-SHA256, in padded base64, keyed by the secret's bytes, of the
 * delivery's id, that timestamp and its body, joined by `.`. The timestamp
 * is given with the signature so that the header and the text signed are
 * the same whole number. The body is signed as the bytes sent, so a receiver
 * checks the body as it came, before reading it as JSON.
 */
export const signWebhook = Effect.fn("Webhook.sign")(function*(delivery: {
  readonly secret: WebhookSecret
  readonly id: string
  readonly sentAtMs: number
  readonly body: Uint8Array
}) {
  const timestamp = String(Math.floor(delivery.sentAtMs / 1_000))
  const key = secretBytes(Redacted.value(delivery.secret))
  // A secret of the branded type was decoded or made in the form, so this holds whenever the types do.
  if (key === undefined) return yield* Effect.die(new Error("A webhook's secret is not in its form"))
  const prefix = new TextEncoder().encode(`${delivery.id}.${timestamp}.`)
  const signed = new Uint8Array(prefix.length + delivery.body.length)
  signed.set(prefix)
  signed.set(delivery.body, prefix.length)
  const subtle = globalThis.crypto.subtle
  const signature = yield* Effect.promise(async () => {
    const hmac = await subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    return new Uint8Array(await subtle.sign("HMAC", hmac, signed))
  })
  return { timestamp, signature: `v1,${Base64.encode(signature)}` }
})
