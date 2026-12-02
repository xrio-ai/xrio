// SPDX-License-Identifier: MIT
/**
 * What a Crawl's request names of its webhook: where its deliveries go, the
 * kinds of its events they carry, and the secret they are signed with.
 */
import { Effect, Result, Schema } from "effect"
import { Base64 } from "effect/encoding"
import { HttpUrl, httpUrlRule } from "./Common.ts"
import { maxDiscoveryUrlLength } from "./Discovery.ts"
import { described } from "./Field.ts"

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
export const webhookSecretBytes = (text: string): Uint8Array | undefined => {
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
    webhookSecretBytes(text) === undefined ? `Expected a webhook's secret, ${webhookSecretForm}` : undefined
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
