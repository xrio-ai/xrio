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
import { Array as Arr, Clock, Context, Duration, Effect, Layer, Schema } from "effect"
import { type ClientRequest, request as httpRequest } from "node:http"
import { request as httpsRequest, type RequestOptions } from "node:https"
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
 * A try got no answer it could take: the name did not resolve, the try's time
 * ended before its request was made, the connection or its TLS failed, no
 * answer's head came within the try's time, or the connection closed after a
 * 2xx's head but before the delivery's body had gone out. Node's own
 * messages, which the reason passes on, can name the receiver's host and
 * port, as `connect ECONNREFUSED 127.0.0.1:8080` does, never the URL's path.
 */
export class WebhookUnanswered extends Schema.TaggedError<WebhookUnanswered>()("WebhookUnanswered", {
  reason: Schema.String
}) {}

/**
 * An entry of the webhooks' allow-list is not a host name, an IP address or a
 * CIDR range, as the Guard reads one.
 */
export class InvalidWebhookAllowEntry extends Schema.TaggedError<InvalidWebhookAllowEntry>()(
  "InvalidWebhookAllowEntry",
  { entry: Schema.String }
) {}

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
  /**
   * The moment the try must end by, in milliseconds since 1970 by the
   * Engine's clock: a timer ends the whole of `post`, its URL's check
   * included, at that moment, though an answer already on its way may still
   * be given just after it, and no request is made once it has come.
   */
  readonly endsBy: number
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
   * A timer set for the attempt's `endsBy` ends the whole call, its URL's
   * check included, with `WebhookUnanswered` when no answer has come by then.
   * An answer whose callback runs before that timer's is still given, though
   * it may come just after the moment, so a caller that must take nothing
   * after it reads its clock again. The clock is read again in the one
   * synchronous step that makes the request, and none is made at or after
   * that moment by that reading, however long the name took to resolve.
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
 * is then closed unread. A 2xx, which takes a delivery, counts only once the
 * whole body has also been handed to the connection, that is to the
 * operating system, which `finish` tells, not read by the receiver: a
 * receiver may answer before it has read the body, and closing the
 * connection then would cut the body it goes on to read, so such an answer
 * waits for the body to go out, its own body read and dropped meanwhile. Any
 * other answer takes nothing, so it is the answer at once, the body sent or
 * not, as when a receiver refuses a body too large and stops reading it. A
 * `101`, which Node gives as an upgrade and not as a response, is such an
 * answer, and its connection, which Node takes from the request, is closed
 * then, since nothing would close it later. A connection that closes before
 * a 2xx has its body sent ends the try at once with no answer, as does
 * Node's error.
 */
const statusOf = (outbound: ClientRequest, body: Uint8Array) =>
  Effect.callback<number, WebhookUnanswered>((resume) => {
    let status: number | undefined
    let sent = false
    let ended = false
    // The request is destroyed before the try is settled: `resume` can run
    // the caller on at once, and a delivery settled while its upload still
    // runs would let the next one go to the receiver beside it.
    const end = (result: Effect.Effect<number, WebhookUnanswered>) => {
      if (ended) return
      ended = true
      outbound.destroy()
      resume(result)
    }
    const answerOnceSent = () => {
      if (status !== undefined && sent) end(Effect.succeed(status))
    }
    outbound.on("finish", () => {
      sent = true
      answerOnceSent()
    })
    outbound.on("response", (response) => {
      const answered = response.statusCode ?? 0
      if (answered < 200 || answered >= 300) return end(Effect.succeed(answered))
      status = answered
      response.resume()
      answerOnceSent()
    })
    outbound.on("upgrade", (response, socket) => {
      socket.destroy()
      end(Effect.succeed(response.statusCode ?? 0))
    })
    outbound.on("close", () =>
      end(
        Effect.fail(new WebhookUnanswered({ reason: "the connection closed before the body was sent and taken" }))
      ))
    outbound.on("error", (error) => end(Effect.fail(new WebhookUnanswered({ reason: error.message }))))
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
  const guard = yield* Guard.make({ allow: options.allow }).pipe(
    Effect.mapError((error) => new InvalidWebhookAllowEntry({ entry: error.entry }))
  )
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
    const clock = yield* Clock.Clock
    const left = attempt.endsBy - clock.currentTimeMillisUnsafe()
    if (left <= 0) return yield* new WebhookUnanswered({ reason: `no time was left for a try to ${url.hostname}` })
    const status = yield* Effect.gen(function*() {
      const refusal = yield* urlRefusal(url)
      if (refusal !== undefined) return yield* new WebhookRefused({ reason: `${url.hostname}: ${refusal}` })
      const addresses = isIP(host) === 0 ? yield* resolve(host) : [host]
      if (!Arr.isReadonlyArrayNonEmpty(addresses)) {
        return yield* new WebhookUnanswered({ reason: `${url.hostname} does not resolve` })
      }
      yield* guard.checkResolved(host, addresses).pipe(
        Effect.mapError((error) => new WebhookRefused({ reason: `${url.hostname}: ${error.reason}` }))
      )
      const https = url.protocol === "https:"
      const requestOptions: RequestOptions = {
        host,
        port: url.port === "" ? (https ? 443 : 80) : Number(url.port),
        path: requestTarget(url),
        method: "POST",
        // With an agent of this request's alone, which `false` gives, so
        // that no connection is kept or shared, and with no host of Node's
        // own, so that it sends just these headers.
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
      }
      // The clock is read again in the one synchronous step that makes the
      // request, its options built before, so that no request begins at or
      // after the try's end by that reading, however long the name took to
      // resolve or the options to build, and before the timer below is seen
      // to have run out. Node throws for a request it cannot make, which no
      // `HttpUrl` is known to reach; a try that meets one has no answer.
      const outbound = yield* Effect.try({
        try: () =>
          clock.currentTimeMillisUnsafe() < attempt.endsBy
            ? (https ? httpsRequest : httpRequest)(requestOptions)
            : undefined,
        catch: (error) =>
          new WebhookUnanswered({ reason: error instanceof Error ? error.message : "the request could not be made" })
      })
      if (outbound === undefined) {
        return yield* new WebhookUnanswered({ reason: `${url.hostname}: the try's time ended before its request` })
      }
      return yield* statusOf(outbound, attempt.body)
    }).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(left),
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
