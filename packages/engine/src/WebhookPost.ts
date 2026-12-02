// SPDX-License-Identifier: AGPL-3.0-only
/**
 * One try of a delivery to a Crawl's webhook: a POST that the Engine itself
 * sends, over this machine's own connection, to an address a caller named.
 * It is held to the rule a page's request is held to: it reaches no private,
 * loopback, link-local or cloud-metadata address unless the user opened it,
 * here with a list of webhook destinations of its own, apart from the
 * Guard's list for pages, so that opening a printer to pages does not open it
 * to every caller who can submit a Crawl.
 */
import { ForbiddenTarget, type HttpUrl, webhookHeaders } from "@xrio/contract"
import { Array as Arr, Context, type Duration, Effect, Layer, Schema } from "effect"
import { type ClientRequest, request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { isIP } from "node:net"
import * as Guard from "./Guard.ts"
import { checkedLookup, systemResolve } from "./Relay.ts"

/**
 * A try may not go where its URL leads: the Guard refuses its host, as when
 * the webhooks' allow-list changed since the Crawl was submitted, or an
 * address its name resolves to; or it is plain http to a destination the list
 * does not open, or names port 0. The reason names the receiver's host and an
 * address, never the URL's path or query.
 */
export class WebhookRefused extends Schema.TaggedError<WebhookRefused>()("WebhookRefused", {
  reason: Schema.String
}) {}

/**
 * A try got no answer: the name did not resolve, the connection or its TLS
 * failed, or no answer's head came within the try's time. Node's own
 * messages, which the reason passes on, can name the receiver's host and
 * port, as `connect ECONNREFUSED 127.0.0.1:8080` does, never the URL's path.
 */
export class WebhookUnanswered extends Schema.TaggedError<WebhookUnanswered>()("WebhookUnanswered", {
  reason: Schema.String
}) {}

/** How to build the webhooks' sender. */
export interface WebhookPostOptions {
  /**
   * The webhooks' own allow-list, in the form of the Guard's: the private
   * destinations a webhook may reach, and the only ones it may reach over
   * plain http.
   */
  readonly allow: ReadonlyArray<string>
  /** Resolves a name to its addresses; the machine's resolver by default. */
  readonly resolve?: (host: string) => Effect.Effect<ReadonlyArray<string>>
  /** Certificates to trust in place of the system's, such as a test's. */
  readonly certificates?: string
}

/** A try of a delivery, signed as `signWebhook` signs it. */
export interface WebhookAttempt {
  readonly url: HttpUrl
  /** The delivery's id, the same at each try (`webhookDeliveryId`). */
  readonly id: string
  /** The `webhook-timestamp` and `webhook-signature` that `signWebhook` gave for this try. */
  readonly signed: { readonly timestamp: string; readonly signature: string }
  /** The delivery's JSON, in UTF-8, as it was signed. */
  readonly body: Uint8Array
  /** How long the try waits, from its start until the answer's head has come. */
  readonly maxWait: Duration.Input
}

/**
 * Sends a Crawl's deliveries to its webhook, under a Guard of the webhooks'
 * own allow-list.
 */
export class WebhookPost extends Context.Service<WebhookPost, {
  /**
   * Refuses `url` with `ForbiddenTarget` when the Guard refuses its host,
   * read without resolving it, when it is plain http to a destination the
   * allow-list does not open, or when it names port 0, which Node would take
   * for no port, before a Crawl that names it is taken. The
   * refusal names the URL's origin alone, since a webhook's path often holds
   * its own secret.
   */
  readonly check: (url: HttpUrl) => Effect.Effect<void, ForbiddenTarget>
  /**
   * Posts one try and gives the status it was answered with, without
   * reading the answer's body. The URL is checked again as `check` checks
   * it, the addresses its name resolves to are checked as the Guard checks a
   * page's (`checkResolved`: one refused refuses the name, and a name on the
   * list opens every address it resolves to), and the connection goes only
   * to those addresses, so that a name that resolves elsewhere later is
   * caught (DNS rebinding). A redirect is not followed: its status
   * is the answer, which a receiver that takes the delivery gives as 2xx.
   */
  readonly post: (attempt: WebhookAttempt) => Effect.Effect<number, WebhookRefused | WebhookUnanswered>
}>()("xrio/engine/WebhookPost") {}

/**
 * Why plain http may not go to a destination the allow-list does not open:
 * whoever is on the way would read each delivery, and a page's whole result
 * is in it.
 */
const plainHttpReason = "plain http goes only to a destination the webhooks' allow-list opens"

/** An IPv6 address as a URL brackets it, without the brackets, for Node to connect to. */
const unbracket = (host: string): string => host.startsWith("[") ? host.slice(1, -1) : host

/**
 * The status of the answer to `outbound`, once its head has come; the answer
 * is then closed unread. A `101`, which Node gives as an upgrade and not as a
 * response, is an answer too. A connection closed before any answer is
 * Node's error, so it ends the try at once, not at its time.
 */
const statusOf = (outbound: ClientRequest, body: Uint8Array) =>
  Effect.callback<number, WebhookUnanswered>((resume) => {
    outbound.on("response", (response) => {
      resume(Effect.succeed(response.statusCode ?? 0))
      response.destroy()
    })
    outbound.on("upgrade", (response, socket) => {
      resume(Effect.succeed(response.statusCode ?? 0))
      socket.destroy()
    })
    outbound.on("error", (error) => resume(Effect.fail(new WebhookUnanswered({ reason: error.message }))))
    outbound.end(body)
    return Effect.sync(() => outbound.destroy())
  })

/**
 * The request target of `url`: its path and its query, an empty one with its
 * `?` included, without its fragment, which is the receiver's page's own and
 * is not sent.
 */
const requestTarget = (url: URL): string => {
  const sent = new URL(url)
  sent.hash = ""
  return sent.href.slice(sent.origin.length)
}

/** Builds the webhooks' sender. */
export const make = Effect.fn("WebhookPost.make")(function*(options: WebhookPostOptions) {
  const guard = yield* Guard.make({ allow: options.allow })
  const resolve = options.resolve ?? systemResolve

  // Why `url` may not be posted to, read without resolving it, or none. Node
  // takes port 0 for no port, and would send to the scheme's own.
  const urlRefusal = (url: URL): Effect.Effect<string | undefined> =>
    url.port === "0" ? Effect.succeed("port 0, which no connection reaches") : guard.checkHost(url.hostname).pipe(
      Effect.map((host) => url.protocol === "http:" && !guard.opens(host) ? plainHttpReason : undefined),
      Effect.catch((error) => Effect.succeed(error.reason))
    )

  const check = Effect.fn("WebhookPost.check")(function*(url: HttpUrl) {
    const parsed = new URL(url)
    const reason = yield* urlRefusal(parsed)
    return yield* reason === undefined ? Effect.void : Effect.fail(
      new ForbiddenTarget({
        message: `The webhook at ${parsed.origin} cannot be used: ${reason}`,
        url: parsed.origin
      })
    )
  })

  const post = Effect.fn("WebhookPost.post")(function*(attempt: WebhookAttempt) {
    const url = new URL(attempt.url)
    const host = unbracket(url.hostname)
    yield* Effect.annotateCurrentSpan({ "webhook.host": url.hostname })
    const refusal = yield* urlRefusal(url)
    if (refusal !== undefined) return yield* new WebhookRefused({ reason: `${url.hostname}: ${refusal}` })
    const status = yield* Effect.gen(function*() {
      const addresses = isIP(host) === 0 ? yield* resolve(host) : [host]
      if (!Arr.isReadonlyArrayNonEmpty(addresses)) {
        return yield* new WebhookUnanswered({ reason: `${url.hostname} does not resolve` })
      }
      yield* guard.checkResolved(host, addresses).pipe(
        Effect.mapError((error) => new WebhookRefused({ reason: `${url.hostname}: ${error.reason}` }))
      )
      const https = url.protocol === "https:"
      // Node throws for a request it cannot make, which no `HttpUrl` is
      // known to reach; a try that meets one has no answer.
      const outbound = yield* Effect.try({
        try: () =>
          (https ? httpsRequest : httpRequest)({
            host,
            port: url.port === "" ? (https ? 443 : 80) : Number(url.port),
            path: requestTarget(url),
            method: "POST",
            // With an agent of this request's alone, which `false` gives, so
            // that no connection is kept or shared, and with no host of
            // Node's own, so that it sends just these headers.
            agent: false,
            setHost: false,
            headers: {
              Host: url.host,
              Connection: "close",
              "Content-Type": "application/json",
              "Content-Length": String(attempt.body.length),
              [webhookHeaders.id]: attempt.id,
              [webhookHeaders.timestamp]: attempt.signed.timestamp,
              [webhookHeaders.signature]: attempt.signed.signature
            },
            lookup: checkedLookup(addresses),
            ...(options.certificates === undefined ? {} : { ca: options.certificates })
          }),
        catch: (error) =>
          new WebhookUnanswered({ reason: error instanceof Error ? error.message : "the request could not be made" })
      })
      return yield* statusOf(outbound, attempt.body)
    }).pipe(
      Effect.timeoutOrElse({
        duration: attempt.maxWait,
        orElse: () => Effect.fail(new WebhookUnanswered({ reason: `${url.hostname} did not answer in time` }))
      })
    )
    yield* Effect.annotateCurrentSpan({ "http.status": status })
    return status
  })

  return WebhookPost.of({ check, post })
})

/** The webhooks' sender as a Layer, for the Engine to provide. */
export const layer = (options: WebhookPostOptions) => Layer.effect(WebhookPost, make(options))
