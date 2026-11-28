// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest"
import {
  EngineKey,
  engineKeyForm,
  ErrorBody,
  errorInfo,
  Internal,
  InvalidRequest,
  NotFound,
  RestApi,
  toErrorBody,
  Unauthorized,
  type XrioError
} from "@xrio/contract"
import type { Batcher, Fetcher, Playbook } from "@xrio/engine"
import { Cause, Clock, Context, Effect, Exit, Layer, Option, Redacted, Schema, type Types } from "effect"
import {
  HttpEffect,
  HttpMiddleware,
  HttpRouter,
  type HttpServer,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
  HttpTraceContext
} from "effect/http"
import { HttpApiBuilder, HttpApiError } from "effect/http-api"
import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import { createServer, IncomingMessage, maxHeaderSize, STATUS_CODES } from "node:http"
import { BlockList, isIP } from "node:net"
import type { Duplex } from "node:stream"
import * as RestHandlers from "./RestHandlers.ts"

/** The address the Engine listens on unless its settings name another: this machine's own, over IPv4. */
export const defaultHost = "127.0.0.1"

const loopback = new BlockList()
loopback.addSubnet("127.0.0.0", 8, "ipv4")
loopback.addAddress("::1", "ipv6")

/**
 * Whether `host` is an IP address of this machine's loopback interface, in
 * `127.0.0.0/8` or `::1`, which no other machine can reach. A name, even
 * `localhost`, is none: what it resolves to is up to the system.
 */
export const isLoopback = (host: string): boolean => {
  const family = isIP(host)
  return family === 4 ? loopback.check(host, "ipv4") : family === 6 && loopback.check(host, "ipv6")
}

/**
 * The Engine was asked to listen on an address other machines may reach,
 * which needs an API key that this Engine does not take yet.
 */
export class OffLoopback extends Schema.TaggedError<OffLoopback>()("OffLoopback", {
  host: Schema.String
}) {}

/**
 * The Engine was given a way to send Batches' results it cannot use
 * (`RestHandlers.Sending`): a number of reads at once, or a stall time, that
 * is not a whole number of at least `atLeast`, and for a stall time of at
 * most `atMost`: 1 read or more, or 1,000 to 2,147,483,647 ms, the most
 * Node's timers hold.
 */
export class SendingInvalid extends Schema.TaggedError<SendingInvalid>()("SendingInvalid", {
  setting: Schema.Literals(["atOnce", "stallMs"]),
  value: Schema.Number,
  atLeast: Schema.Number,
  atMost: Schema.optional(Schema.Number)
}) {}

const errorResponse = HttpServerResponse.schemaJson(ErrorBody)

/**
 * An error as the response to a request: its wire form, encoded by the
 * contract's schema, under `requestId` or else a new request id, as every
 * answer the routes and `answerConnect` write has one, with the HTTP status
 * of its type. An error the contract builds always encodes, so a failure to
 * is a defect.
 */
export const answerWith = (
  error: XrioError,
  options: { readonly headers?: Readonly<Record<string, string>>; readonly requestId?: string } = {}
) =>
  Effect.suspend(() =>
    errorResponse(toErrorBody(error, options.requestId ?? randomUUID()), {
      status: errorInfo[error._tag].status,
      headers: options.headers ?? {}
    })
  ).pipe(Effect.orDie)

/** A key, hashed, so that comparing two takes the same time whatever their lengths. */
const digest = (key: string) => createHash("sha256").update(key).digest()

/**
 * Whether a request's `Authorization` header gives `key`: the key's digest
 * made once for this check, and each header's key compared with it in
 * constant time. Every check of a request's key, `authenticate`'s, the
 * server span's and `answerConnect`'s, is built with this from the same key,
 * so that each lets in the same requests.
 */
const keyCheck = (key: Redacted.Redacted) => {
  const expected = digest(Redacted.value(key))
  return (header: string | undefined) => {
    const given = bearerKey(header)
    return given !== undefined && timingSafeEqual(digest(given), expected)
  }
}

/**
 * What an `Authorization` header, `header`, gives after the scheme `Bearer`,
 * its name in any case, and one or more spaces after it: the credential as
 * written, any whitespace within it included, without the spaces after it;
 * nothing for another scheme, for no credential, or for no header. It reads
 * the header in time that grows with its length alone, however its spaces
 * run, since it reads what a client without the key sends.
 */
export const bearerCredential = (header: string | undefined): string | undefined => {
  if (header === undefined) return undefined
  const start = /^Bearer +/i.exec(header)?.[0].length
  if (start === undefined) return undefined
  let end = header.length
  while (end > start && header.charCodeAt(end - 1) === 0x20) end--
  return end === start ? undefined : header.slice(start, end)
}

/**
 * The key an `Authorization` header gives, as `Bearer <key>`: its credential
 * (`bearerCredential`) when that holds no whitespace; nothing for any other
 * header.
 */
export const bearerKey = (header: string | undefined): string | undefined => {
  const credential = bearerCredential(header)
  return credential === undefined || /\s/.test(credential) ? undefined : credential
}

/** The path of a request's target, `url`: what comes before its query or fragment. */
const pathOf = (url: string) => url.split(/[?#]/, 1)[0] ?? ""

/**
 * Whether the target a client wrote, which Node keeps on the request Effect
 * reads, is a path, in origin form, rather than a URL or `*`. A request that
 * does not come from Node's server, as in a test's handler of the Web's
 * requests, has only its path.
 *
 * A deliberate departure from RFC 9112 (section 3.2.2), which asks a server
 * to accept a target in absolute form: the Engine takes a path alone, and
 * the last hop to it must send one. A request the routes take with any other
 * target is answered `invalid_request` when it gives the key, saying that
 * the Engine takes a path alone, and `unauthorized` when it does not, as
 * every request without the key; a `CONNECT`, whose target is an authority,
 * is answered apart from the routes (`answerConnect`). Most clients send absolute form only to a proxy, which the
 * Engine is not, and a proxy, forward or reverse, sends the server it
 * forwards to a path, so a client behind one reaches the Engine as any other
 * does; an intermediary that passes the request line on unchanged would not.
 *
 * Why: Effect's Node server reads a target in absolute form as a URL, before
 * the Engine sees it, which takes its `.` and `..` segments out, and their
 * percent-encoded forms, `%2e` and `%2e%2e`, so that `request.url` can name
 * a path other than the one written; it also puts the target's host and port
 * in place of the `Host` header, as RFC 9112 has an origin server take the
 * target's host. Only Node's request keeps the target
 * as written, which this reads. To accept the form, the Engine would route
 * on a path it did not receive, or parse the target itself, for no client
 * that needs either.
 */
const inOriginForm = (source: unknown) => !(source instanceof IncomingMessage) || (source.url ?? "").startsWith("/")

/** Whether `path` decodes: one with a broken percent-encoding names nothing. */
const decodes = (path: string) => {
  try {
    decodeURIComponent(path)
    return true
  } catch {
    return false
  }
}

const isEngineKey = Schema.is(EngineKey)

/**
 * Why a request whose `Authorization` header is `header` is refused: by
 * whether it gave a credential with the scheme `Bearer` at all, and whether
 * that is in the form every Engine's key has (`EngineKey`), as one holding
 * whitespace is not. The form is the contract's, and says nothing of this
 * Engine's own key.
 */
const unauthorizedMessage = (header: string | undefined) => {
  const given = bearerCredential(header)
  return given === undefined
    ? "The Engine takes requests with its key alone: send the key in its key file as Authorization: Bearer <key>"
    : isEngineKey(given)
    ? "The key is not the key in this Engine's key file"
    : `The key is not in the form of an Engine's key, which is ${engineKeyForm}`
}

/**
 * Answers a request with the key that the REST API failed on with a defect
 * rather than an answer, where Effect would answer with a bare 400 or 500:
 * a path, query or headers that do not decode, as a `Last-Event-ID` that is
 * no number, with `invalid_request` and the schema's message; any other
 * defect, a response the Engine cannot encode among them, with `internal`,
 * its cause logged first under the request id the answer gives, so that
 * every answer of the routes has the contract's shape. A defect inside an
 * operation never reaches it: the operation answers it under its own id.
 */
export const answerDefects = (app: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>) =>
  Effect.catchDefect(app, (defect) => {
    if (HttpApiError.HttpApiSchemaError.is(defect) && defect.kind !== "Body" && defect.kind !== "ResponseHeaders") {
      return answerWith(new InvalidRequest({ message: defect.cause.message }))
    }
    const requestId = randomUUID()
    return Effect.logError("The Engine failed to answer a request", Cause.die(defect)).pipe(
      Effect.annotateLogs({ requestId }),
      Effect.andThen(answerWith(new Internal({ message: "The Engine failed to answer the request" }), { requestId }))
    )
  })

/** An answer with a status of 500 or above, which fails the server's span, as OpenTelemetry asks of one. */
class ServerFailed extends Schema.TaggedError<ServerFailed>()("ServerFailed", { status: Schema.Int }) {
  override get message() {
    return `The Engine answered with ${this.status}`
  }
}

/**
 * The origin a request was sent to: the one a Web `Request`'s own URL, which
 * a test's handler is given, holds whole; or else the one its `Host` header
 * names, as Node's server reads one; and nothing for a request with neither,
 * as an HTTP/1.0 one may be, for which Effect would make up `localhost`.
 */
const originOf = (request: HttpServerRequest.HttpServerRequest): string | undefined => {
  if (request.source instanceof Request) return URL.parse(request.source.url)?.origin
  if (request.headers["host"] === undefined) return undefined
  return Option.getOrUndefined(Option.map(HttpServerRequest.toURL(request), (url) => url.origin))
}

/** A route as the router names it, `/v1/jobs/:id`, written as the contract's document does, `/v1/jobs/{id}`. */
const routeTemplate = (route: string) => route.replaceAll(/:(\w+)/g, "{$1}")

/**
 * Where the router's route for the request being served goes once it is
 * found (`recordRoute`), for the request's span and log line to name it:
 * the router itself names it only on a span a collector samples, and the log
 * line on standard error, with no collector, would name none.
 */
class ServedRoute extends Context.Service<ServedRoute, {
  readonly found: (route: string) => void
}>()("xrio/xrio/Server/ServedRoute") {}

/** Tells the request's `ServedRoute` the route the router found for it, as the route's own middleware. */
export const recordRoute = HttpRouter.middleware((app) =>
  Effect.gen(function*() {
    const { route } = yield* HttpRouter.RouteContext
    const served = yield* Effect.serviceOption(ServedRoute)
    if (Option.isSome(served)) served.value.found(route.path)
    return yield* app
  })
).layer

/**
 * Serves a request, `httpApp`, the sending of its answer included, in the
 * Engine's own server span, in place of Effect's, which records the
 * request's whole URL: a path parameter's value in it, percent-encoded,
 * past what the export cuts of a URL's secrets, as a job's id that holds a
 * URL with a password. The span records the request's method; the route the
 * router found, `http.route`, such as `/v1/jobs/:id` (`recordRoute`), and
 * `url.path` and `url.full` as the route's template, `/v1/jobs/{id}`; the
 * answer's status; and the caller's trace, which it joins when the request's
 * headers carry one, as Effect's does, and the request gives `key`, the key
 * `routes` was given. A request without the key, which `authenticate`
 * refuses, starts a trace of the Engine's own, its span a root, whatever its
 * headers name or the span it is served in, so that a client without the key
 * cannot put the Engine's span into a trace it chose, at the user's
 * collector. It records no parameter's value, query, header or address: a
 * handler that has decoded and accepted a parameter may record it in a span
 * of its own.
 *
 * Through the listener it ends once the answer is sent, a stream's included;
 * through a handler of the Web's requests, once the answer is handed back. It
 * ends as Effect's does: an answer that was not sent takes the status
 * Effect gives it, 499 for a client that left first and 503 for an Engine
 * that stopped; a cause with an interrupt, or one of 500 or above, ends it
 * with that cause, the answer taken out of it, so that a client that left is
 * an interrupted span and no failure, a 503 for an Engine that stopped
 * among them; and an answer the Engine sent with a status of 500 or above
 * fails it. Another failure, as a stream that ends with an error after its
 * 200, does not. The log line of each answer, in place of Effect's, which
 * records the URL too, holds the method, the route once the router has
 * found one, the status and how long the request took, under the span, with
 * a collector or without one: an answer `authenticate` gives first, as a
 * request without the key, has no route.
 *
 * A listener that refuses some requests before their key is read gives
 * `refusedFirst`, the refusal it gives a request first, if any, as
 * `answerConnect` takes one: the span reads no key of a request it refuses,
 * and starts a trace of its own for it, as for a request without the key.
 */
export const inServerSpan = (
  key: Redacted.Redacted,
  refusedFirst: (request: HttpServerRequest.HttpServerRequest) => XrioError | undefined = () => undefined
) => {
  const givesKey = keyCheck(key)
  return <E, R>(
    httpApp: Effect.Effect<HttpServerResponse.HttpServerResponse, E, HttpServerRequest.HttpServerRequest | R>
  ) =>
    servedInSpan(
      httpApp,
      // The key is read only once `refusedFirst` has given no refusal.
      (request) => refusedFirst(request) === undefined && givesKey(request.headers["authorization"])
    )
}

/** `inServerSpan` for a request that `authorizes` says gives the key (`keyCheck`). */
const servedInSpan = <E, R>(
  httpApp: Effect.Effect<HttpServerResponse.HttpServerResponse, E, HttpServerRequest.HttpServerRequest | R>,
  authorizes: (request: HttpServerRequest.HttpServerRequest) => boolean
) =>
  Effect.gen(function*() {
    const request = yield* HttpServerRequest.HttpServerRequest
    const authorized = authorizes(request)
    const parent = authorized ? HttpTraceContext.fromHeaders(request.headers) : Option.none()
    const span = yield* Effect.makeSpan(request.method, {
      kind: "server",
      attributes: { "http.request.method": request.method },
      ...(Option.isSome(parent) ? { parent: parent.value } : {}),
      // Without the key, not even a span the Engine runs in is a parent, as Effect would otherwise take one.
      ...(authorized ? {} : { root: true })
    })
    let route: string | undefined
    const exit = yield* httpApp.pipe(
      Effect.withParentSpan(span),
      Effect.provideService(ServedRoute, ServedRoute.of({ found: (found) => void (route = found) })),
      Effect.exit
    )
    const [response, cause] = Exit.isSuccess(exit)
      ? [exit.value, Option.none()]
      : HttpServerError.causeResponseStripped(exit.cause)
    const { status } = response
    span.attribute("http.response.status_code", status)
    if (route !== undefined) {
      const template = routeTemplate(route)
      span.attribute("http.route", route)
      span.attribute("url.path", template)
      const origin = originOf(request)
      if (origin !== undefined) span.attribute("url.full", `${origin}${template}`)
    }
    // A client that left first is no failure of the Engine's, as Effect's logger reads it.
    const failure = Option.filter(
      cause,
      (found) =>
        !found.reasons.every((reason) =>
          reason._tag === "Interrupt" && reason.annotations.has(HttpServerError.ClientAbort.key)
        )
    )
    yield* Effect.log(Option.isSome(failure) ? failure.value : "Sent HTTP response").pipe(
      Effect.annotateLogs({
        "http.method": request.method,
        ...(route === undefined ? {} : { "http.route": route }),
        "http.status": status
      }),
      Effect.withParentSpan(span)
    )
    span.end(
      yield* Clock.currentTimeNanos,
      Option.isSome(cause) && (status >= 500 || Cause.hasInterrupts(cause.value))
        ? Exit.failCause(cause.value)
        : status >= 500
        ? Exit.fail(new ServerFailed({ status }))
        : Exit.void
    )
    return yield* exit
  }).pipe(Effect.withLogSpan("http.span"))

/**
 * How a listener refuses, with the key given, a target `requireKey` does not
 * route: `example`, a path the listener serves, which the answer to a target
 * not in origin form names; and `semicolon`, the answer, given the
 * request's method, to a path that holds a `;`, which the router would read
 * only up to it.
 */
export interface TargetRefusals {
  readonly example: string
  readonly semicolon: (method: string) => Effect.Effect<HttpServerResponse.HttpServerResponse>
}

/** The REST API's refusals: a `;` path is answered `not_found`, naming its method alone (`notServedMessage`). */
const restRefusals: TargetRefusals = {
  example: "/v1/health",
  semicolon: (method) => answerWith(new NotFound({ message: notServedMessage(method) }))
}

/**
 * Runs `app`, a listener's routes, only for a request with the Engine's key
 * (`keyCheck`), whose target is a path that decodes, refused as `refusals`
 * says: as `authenticate`, for a listener of its own that checks more
 * first, as the raw CDP endpoint's does.
 */
export const requireKey = (key: Redacted.Redacted, refusals: TargetRefusals = restRefusals) => {
  const givesKey = keyCheck(key)
  return <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.gen(function*() {
      const request = yield* HttpServerRequest.HttpServerRequest
      if (givesKey(request.headers["authorization"])) {
        // The Engine takes a path alone: `inOriginForm` says why.
        if (!inOriginForm(request.source)) {
          return yield* answerWith(
            new InvalidRequest({
              message: `The Engine takes a request's target as a path alone, as ${refusals.example}`
            })
          )
        }
        const path = pathOf(request.url)
        // Refused here, since the router would answer it with no body at all.
        if (!decodes(path)) {
          return yield* answerWith(
            new InvalidRequest({ message: "The request's path is not percent-encoded as URLs are" })
          )
        }
        // The router would read only what comes before the `;`, and the Engine serves no such path.
        if (path.includes(";")) return yield* refusals.semicolon(request.method)
        return yield* app
      }
      return yield* answerWith(
        new Unauthorized({ message: unauthorizedMessage(request.headers["authorization"]) }),
        { headers: { "www-authenticate": "Bearer" } }
      )
    })
}

/**
 * Refuses every request without the Engine's key, before its route is looked
 * up, so that a client without it learns nothing, not even which paths exist.
 * The key is compared in constant time, and never written anywhere: not in a
 * response, a log line or a span. A request with the key whose target the
 * router would misread, or answer with no body, is refused here, and one the
 * router finds no route for is answered `not_found` (`answerRouteNotFound`).
 */
const authenticate = (key: Redacted.Redacted) =>
  HttpRouter.middleware(
    (app) =>
      requireKey(key)(
        Effect.flatMap(
          HttpServerRequest.HttpServerRequest,
          (request) => answerDefects(answerRouteNotFound(app, request))
        )
      ),
    { global: true }
  )

/**
 * Effect's own server span turned off for every request the Engine serves,
 * since it records the request's whole URL: each is served in the Engine's
 * own (`inServerSpan`) instead.
 */
export const effectsServerSpanOff = Layer.succeed(HttpMiddleware.TracerDisabledWhen)(() => true)

/**
 * Why a request the Engine does not serve is refused: naming its method, and
 * nothing of its target, which a client can have written a caller's text
 * into, as a URL with a password pasted as a parameter.
 */
const notServedMessage = (method: string) => `The Engine serves nothing at this path for ${method}`

/** The answer to `request`, with the key, for anything the Engine does not serve: `not_found`, in the contract's shape. */
const notServed = (request: HttpServerRequest.HttpServerRequest) =>
  answerWith(new NotFound({ message: notServedMessage(request.method) }))

/**
 * `app`, the router's, serving `request`, with the router's `RouteNotFound`
 * answered `notServed`, whatever the request's method, every method Node's
 * server takes among them. The router looks a `HEAD` up as the `GET` of its
 * path when no route of its own matches it, so that a `HEAD` of a path the
 * Engine serves to a `GET` is answered as that `GET` would be, its status,
 * an error's included, and its headers, with no body, which Effect writes
 * for no `HEAD`, a stream's left unread; and a `HEAD` of any other path is
 * `not_found`. A route of every method for every path, in place of this,
 * would match a `HEAD` first, and so answer every one `not_found`.
 */
const answerRouteNotFound = <E, R>(
  app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  request: HttpServerRequest.HttpServerRequest
) =>
  Effect.catchIf(
    app,
    (error) => HttpServerError.isHttpServerError(error) && error.reason._tag === "RouteNotFound",
    () => notServed(request)
  )

/**
 * How the router reads paths: in their case and with no slash ignored, so
 * that `/V1/health`, `/v1//health` and `/v1/health/` are not `/v1/health` but
 * paths the Engine does not serve. Percent-encoding is undone first, as URLs
 * define it, so `/v1/%68ealth` is `/v1/health`. The router would end a path
 * at a `;`, so a path that holds one never reaches it, and a target in
 * absolute form is refused before it does (`authenticate`, `inOriginForm`). A
 * path parameter may be as long as a request's head may be, as Node bounds it,
 * so that every one reaches its route: a Site past 253 bytes is refused there,
 * with `invalid_request` and nothing of it quoted, where the router's own
 * default, 100 characters, would send a longer one to the answer of a path not
 * served.
 */
const routerConfig = {
  caseSensitive: true,
  ignoreDuplicateSlashes: false,
  ignoreTrailingSlash: false,
  maxParamLength: maxHeaderSize
}

/**
 * How the Engine's server serves its routes, the listener and a handler of
 * the Web's requests alike, so that the tests' handler runs the chain
 * `xrio serve` runs: paths read as `routerConfig` says, and Effect's log
 * line turned off, which records the URL. Each also takes `inServerSpan`,
 * with the Engine's key, as its middleware, given beside these, since a
 * generic middleware held in an object loses the types each server infers
 * for it.
 */
export const serveOptions = { disableLogger: true, routerConfig } as const

/**
 * What the Engine serves, every request needing its key: the REST API
 * (`RestApi`), its health and its OpenAPI document among its operations,
 * which answer once the Engine has started, and a `HEAD` of each that takes a
 * `GET` as that `GET`, with no body (`answerRouteNotFound`); `not_found` for
 * any other path or method, a path read as `routerConfig` says, one holding a
 * `;` included (`authenticate`); and `invalid_request` for a path that does not
 * decode, or a request the REST API cannot decode. Served with `routerConfig`,
 * and run with the Engine's Fetcher, Batcher and Playbooks, reads of Batches'
 * results, parts' answers and followers' events, sent as `sending` says
 * (`RestHandlers.Sending`).
 */
export const routes = (
  key: Redacted.Redacted,
  sending: RestHandlers.Sending = RestHandlers.defaultSending
): Layer.Layer<never, never, HttpRouter.HttpRouter | Fetcher.Fetcher | Batcher.Batcher | Playbook.Playbooks> =>
  Layer.mergeAll(
    // Every route records itself for its span and log line (`recordRoute`), a route added here among them.
    HttpApiBuilder.layer(RestApi).pipe(
      Layer.provide([RestHandlers.layer(sending), NodeHttpServer.layerHttpServices]),
      Layer.provide(recordRoute)
    ),
    authenticate(key),
    effectsServerSpanOff
  )

const encodeErrorBody = Schema.encodeSync(ErrorBody)

/**
 * The answer to a `CONNECT` request, which Node's server hands to its
 * `connect` listener rather than to the routes, and would otherwise close
 * without a word: the refusal `refusedFirst` gives, when it gives one,
 * before the key is read, as a listener that checks more first does;
 * otherwise `unauthorized` without the key, as every request, and
 * `not_found` with it, since the Engine is no proxy. It gives the Node
 * listener, which runs each answer as an Effect with the services it was made
 * with, so that each answer is logged with its method and status, as every
 * other answer is (`inServerSpan`), and traced as a span of its own,
 * `Server.connect`, under the span the listener was made in, though every
 * other answer's is a server span. The socket gets an `error` listener of its own
 * before anything is written, since Node has taken its own off it, and a
 * failing client would otherwise end the process; and it is destroyed once the
 * answer is written, so that a client that keeps its side open holds nothing,
 * and a stop does not wait for it.
 *
 * It is no `Effect.fn`, whose span would be the parent of every answer's and
 * end as soon as the listener is made: it takes the services as they are, so
 * that each answer's span sits where Effect's own answers' spans do.
 */
export const answerConnect = (
  key: Redacted.Redacted,
  refusedFirst: (request: IncomingMessage) => XrioError | undefined = () => undefined
) =>
  Effect.map(Effect.context(), (services) => {
    const givesKey = keyCheck(key)
    const run = Effect.runForkWith(services)
    const answer = Effect.fn("Server.connect")(function*(request: IncomingMessage, socket: Duplex) {
      // The key is read only once `refusedFirst` has given no refusal.
      const error = refusedFirst(request)
        ?? (givesKey(request.headers["authorization"])
          ? new NotFound({ message: "The Engine serves no CONNECT: it is no proxy" })
          : new Unauthorized({ message: unauthorizedMessage(request.headers["authorization"]) }))
      const body = JSON.stringify(encodeErrorBody(toErrorBody(error, randomUUID())))
      const status = errorInfo[error._tag].status
      yield* Effect.sync(() =>
        socket.end(
          `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\n`
            + "content-type: application/json\r\n"
            + (error._tag === "Unauthorized" ? "www-authenticate: Bearer\r\n" : "")
            + `content-length: ${Buffer.byteLength(body)}\r\n`
            + "connection: close\r\n\r\n"
            + body,
          () => socket.destroy()
        )
      )
      // As the Engine's server span writes each answer it sends (`inServerSpan`): with its method and its
      // status, and nothing of its target, which a caller can write a secret into, encoded or not.
      yield* Effect.log("Sent HTTP response").pipe(
        Effect.annotateLogs({ "http.method": "CONNECT", "http.status": status })
      )
    })
    return (request: IncomingMessage, socket: Duplex) => {
      socket.on("error", () => socket.destroy())
      run(answer(request, socket))
    }
  })

/**
 * Makes the Node server of one of the Engine's listeners: it answers a
 * `CONNECT` with `onConnect`, as `answerConnect` gives it, takes a request for
 * an upgrade as one only when `takesUpgrade` says so, and sends one whose
 * `Expect` it does not meet to the routes, as every other request, so that one
 * without the key is refused with `unauthorized` rather than given Node's bare
 * 417.
 */
export const nodeServer = (
  onConnect: (request: IncomingMessage, socket: Duplex) => void,
  takesUpgrade: (request: IncomingMessage) => boolean
) =>
() => {
  const node = createServer({ shouldUpgradeCallback: takesUpgrade }).on("connect", onConnect)
  return node.on("checkExpectation", (request, response) => node.emit("request", request, response))
}

/** Where the Engine listens, and the key it takes. */
export interface ServerOptions {
  /** A loopback address (`isLoopback`); `defaultHost` in the CLI's settings. */
  readonly host: string
  /** The TCP port, or 0 for one the system picks. */
  readonly port: number
  /** The key in the key file. */
  readonly key: Redacted.Redacted
  /** How reads of Batches' results, parts' answers and followers' events, are sent, `RestHandlers.defaultSending` unless given. */
  readonly sending?: RestHandlers.Sending
}

/** The connections the listener has taken a request on, each to serve that one alone (`oneRequestAConnection`). */
const servedOn = new WeakSet<object>()

/**
 * Serves `httpApp` for the first request on a connection alone, whatever its
 * HTTP version, and answers any other on it, one pipelined behind it or one
 * sent on a connection its client kept, as Node answers one past
 * `maxRequestsPerSocket`: a bare `503` that says `Connection: close`, which no
 * route serves and which takes no place to send a Batch's results. Node counts
 * requests of HTTP/1.1 alone, so an HTTP/1.0 request that asks to keep its
 * connection would reach the routes again: it is answered with
 * `Connection: close` too, after which Node ends the connection. A request
 * served otherwise, as by a handler of the Web's requests, is served as it is.
 * The connection is still read meanwhile: what a client sends while its
 * answer is sent goes to no route, and keeps no stalled send alive
 * (`RestHandlers` times a stall by what the system takes of what it sends).
 * No `Effect.fn`: its span would stand above the Engine's server span, and a
 * refused request would take one, where Node's own `503` takes none.
 */
const oneRequestAConnection = <E, R>(
  httpApp: Effect.Effect<HttpServerResponse.HttpServerResponse, E, HttpServerRequest.HttpServerRequest | R>
) =>
  Effect.gen(function*() {
    const request = yield* HttpServerRequest.HttpServerRequest
    const incoming: unknown = NodeHttpServerRequest.toIncomingMessage(request)
    if (!(incoming instanceof IncomingMessage)) return yield* httpApp
    if (servedOn.has(incoming.socket)) {
      return HttpServerResponse.empty({ status: 503, headers: { connection: "close" } })
    }
    servedOn.add(incoming.socket)
    if (incoming.httpVersion === "1.1") return yield* httpApp
    // Before the answer is written, which happens inside `httpApp`, the router's handlers sending it.
    return yield* HttpEffect.withPreResponseHandler(
      httpApp,
      (_, response) => Effect.succeed(HttpServerResponse.setHeader(response, "connection", "close"))
    )
  })

/**
 * The Engine's HTTP listener, serving `routes` on `options.host` and
 * `options.port`, a request whose `Expect` it does not meet and one that asks
 * for an upgrade among them, and answering a `CONNECT` with `answerConnect`,
 * until the Layer closes, which stops taking connections and waits for the
 * requests in flight. It serves one request on a connection, and tells its
 * client to close it (`oneRequestAConnection`), so that a client opens a
 * connection for each; one that keeps it is closed after Node's idle time,
 * about six seconds. It refuses an address off loopback before it listens
 * (`OffLoopback`), so that nothing it starts is reachable from another machine,
 * and a way to send Batches' results it cannot use (`SendingInvalid`). The
 * address it listens on is the `HttpServer`'s.
 */
export const layer = (
  options: ServerOptions
): Layer.Layer<
  HttpServer.HttpServer,
  OffLoopback | SendingInvalid | HttpServerError.ServeError,
  Fetcher.Fetcher | Batcher.Batcher | Playbook.Playbooks
> =>
  Layer.unwrap(Effect.gen(function*() {
    if (!isLoopback(options.host)) return yield* new OffLoopback({ host: options.host })
    const refused = options.sending === undefined ? undefined : RestHandlers.sendingRefused(options.sending)
    if (refused !== undefined) return yield* new SendingInvalid(refused)
    // No request is taken for an upgrade: the Engine serves none here, so each, a WebSocket's included, goes to
    // the routes as any other, the key checked first, rather than to an upgrade's handling, which can answer one
    // before the key is read.
    const restServer = nodeServer(yield* answerConnect(options.key), () => false)
    // One request a connection: Node answers it with `Connection: close`, and a request pipelined behind it with
    // its own 503, which never reaches the routes, and `oneRequestAConnection` any Node lets through, as one of
    // HTTP/1.0. What the REST API sends of a Batch is bounded for a connection's one answer
    // (`RestHandlers.Sending`), which a second on the same connection would break. The REST listener's alone: the
    // raw CDP endpoint's server keeps Node's own.
    const server = () => {
      const node = restServer()
      // At its limit Node says `Connection: close` and leaves the closing to the client, or to its idle timeout.
      node.maxRequestsPerSocket = 1
      return node
    }
    const servedInServerSpan = inServerSpan(options.key)
    return HttpRouter.serve(routes(options.key, options.sending), {
      ...serveOptions,
      middleware: (app) => oneRequestAConnection(servedInServerSpan(app)),
      disableListenLog: true
    }).pipe(
      // The server's requests run in the context it is served in, apart from the routes' own.
      Layer.provide(effectsServerSpanOff),
      Layer.provideMerge(NodeHttpServer.layerServer(server, { host: options.host, port: options.port }))
    )
  }))
