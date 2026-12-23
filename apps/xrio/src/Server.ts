// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest"
import {
  type Batcher,
  type Crawler,
  Engine,
  type Fetcher,
  type Jobs,
  type Mapper,
  type Playbook,
  type ReleaseCheck,
  type Searcher,
  type SessionPool
} from "@xrio-ai/engine"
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
import { isIP } from "node:net"
import type { Duplex } from "node:stream"
import {
  type AutoUpdateInstall,
  bearerScheme,
  EngineKey,
  engineKeyForm,
  engineLocalScheme,
  type EngineSettings,
  ErrorBody,
  errorInfo,
  Internal,
  InvalidRequest,
  isKeylessPath,
  type KeylessPath,
  NotFound,
  RestApi,
  toErrorBody,
  Unauthorized,
  type WebhookSecret,
  type XrioError
} from "xrio-contract"
import { isLoopback } from "./Loopback.ts"
import * as Mcp from "./Mcp.ts"
import * as ReadTurn from "./ReadTurn.ts"
import * as RestHandlers from "./RestHandlers.ts"

/** The Engine's services the routes are run with. */
export type EngineServices =
  | Fetcher.Fetcher
  | Searcher.Searcher
  | Mapper.Mapper
  | Batcher.Batcher
  | Crawler.Crawler
  | Jobs.Jobs
  | Playbook.Playbooks
  | SessionPool.SessionPool
  | ReleaseCheck.ReleaseCheckStatus

/** The address the Engine listens on unless its settings name another: this machine's own, over IPv4. */
export const defaultHost = "127.0.0.1"

/**
 * The Engine was asked to listen on an address other machines may reach
 * with no server's key (`Access.serverKey`), which every request from
 * another machine needs.
 */
class OffLoopback extends Schema.TaggedError<OffLoopback>()("OffLoopback", {
  host: Schema.String
}) {}

/**
 * The Engine was given a way to send jobs' results it cannot use
 * (`RestHandlers.Sending`): a number of reads at once, a stall time, or a
 * keep-alive interval, that is not a whole number of at least `atLeast`, and
 * for a stall time or a keep-alive interval of at most `atMost`: 1 read or
 * more, 1,000 to 2,147,483,647 ms, or 1 to 2,147,483,647 ms, the most Node's
 * timers hold.
 */
export class SendingInvalid extends Schema.TaggedError<SendingInvalid>()("SendingInvalid", {
  setting: Schema.Literals(["atOnce", "stallMs", "keepAliveMs"]),
  value: Schema.Number,
  atLeast: Schema.Number,
  atMost: Schema.optional(Schema.Number)
}) {}

/**
 * The Engine was asked to listen on a host that is no IP address as written,
 * such as a name, which it does not look up, or an IPv6 address in brackets.
 */
class HostNotAnAddress extends Schema.TaggedError<HostNotAnAddress>()("HostNotAnAddress", {
  host: Schema.String
}) {}

/**
 * The Engine was asked to serve requests without its key on an address
 * other machines may reach, which it does on a loopback address alone.
 */
class AuthenticationOffLoopback
  extends Schema.TaggedError<AuthenticationOffLoopback>()("AuthenticationOffLoopback", { host: Schema.String })
{}

/**
 * The Engine was given a server's key and asked to serve requests without a
 * key, which contradict each other.
 */
class AuthenticationOffWithServerKey
  extends Schema.TaggedError<AuthenticationOffWithServerKey>()("AuthenticationOffWithServerKey", {})
{}

/**
 * The Engine was given a server's key outside the form of an Engine's key
 * (`EngineKey`), which no client could send it.
 */
class ServerKeyInvalid extends Schema.TaggedError<ServerKeyInvalid>()("ServerKeyInvalid", {}) {}

/**
 * Whom the Engine serves: those who give a key it takes, the key file's or a
 * server's, or, with its key off, any process on this machine.
 */
export type Access =
  | {
    /** The key in the key file, which a local client reads and sends when it is given no other key. */
    readonly key: Redacted.Redacted
    /**
     * A server's key, taken beside the key file's: the one a client on
     * another machine is given, which listening off loopback needs.
     */
    readonly serverKey?: Redacted.Redacted | undefined
    readonly authentication?: "required" | undefined
  }
  | {
    readonly key: Redacted.Redacted
    /** No server's key with the key off: `Server.layer` refuses one (`AuthenticationOffWithServerKey`). */
    readonly serverKey?: never
    /**
     * Serves a request without a key, on a loopback address alone, where only
     * processes of this machine reach it; there is then no server's key.
     */
    readonly authentication: "off"
  }

/**
 * What the Engine makes of a request before it serves it: refused first, in
 * both modes, for a `Host` that fails the Engine's `Host` check (`oneHost`);
 * then allowed, or refused for want of a key it takes, or, with its key off,
 * refused for an `Origin` or for a `Host` that names no loopback address.
 */
type AccessResult = "allowed" | "unauthorized" | "badHost" | "withOrigin" | "foreignHost"

/**
 * Whether `host`, a `Host` field's value, is in a form the Engine takes, which
 * is the one HTTP gives (RFC 9110, section 7.2, and RFC 3986, section 3.2.2)
 * but for one case below, read whole: a name or an IPv4 address, of the
 * characters a name may hold, a `%` only before two hex digits, or an IPv6
 * address in brackets with no zone, such as `%lo`, which Node's parser of
 * addresses takes and a `Host` never holds; then at most a port, of digits. It
 * may be empty, as HTTP lets it be. An address of a future version in brackets,
 * which RFC 3986 lets a `Host` hold, as `[v1.a]`, is refused on purpose: no
 * such version is defined, so no address of one can name this machine or any
 * other, and no client sends one.
 */
export const isHostForm = (host: string): boolean => {
  const bracketed = /^\[([^\]]*)\](?::\d*)?$/.exec(host)?.[1]
  if (bracketed !== undefined) return !bracketed.includes("%") && isIP(bracketed) === 6
  return /^(?:[\w.~!$&'()*+,;=-]|%[\dA-Fa-f]{2})*(?::\d*)?$/.test(host)
}

/**
 * Whether a request's `Host`, `host`, names this machine's loopback: in a form
 * `isHostForm` takes, an address of it (`isLoopback`), an IPv6 one only in
 * brackets, as URLs write it, or `localhost`, with or without a port, and
 * nothing else; or whether it gives none, as an HTTP/1.0 request may and no
 * browser's does.
 */
export const namesLoopback = (host: string | undefined): boolean => {
  if (host === undefined) return true
  if (!isHostForm(host)) return false
  const bracketed = /^\[([^\]]*)\]/.exec(host)?.[1]
  if (bracketed !== undefined) return isLoopback(bracketed)
  const name = host.split(":")[0] ?? ""
  return name.toLowerCase() === "localhost" || isLoopback(name)
}

/**
 * Whether a request's `Host` passes the Engine's `Host` check: once at most, in
 * a form `isHostForm` takes, and, in a request of HTTP/1.1 (`hostRequired`),
 * once at least. That is what HTTP asks (RFC 9112, section 3.2), and one rule
 * of the Engine's own beside it: `isHostForm` also refuses an address of a
 * future version in brackets, which HTTP's form allows. Node's own refusal of a
 * request of HTTP/1.1 with none is turned off (`nodeServer`), so that the
 * access check refuses one, a `CONNECT` among them, in the contract's shape
 * rather than with Node's empty `400`.
 */
const oneHost = (headers: {
  readonly host?: string | undefined
  readonly hostFields: number
  readonly hostRequired: boolean
}) => headers.hostFields <= 1 && (headers.host === undefined ? !headers.hostRequired : isHostForm(headers.host))

/**
 * The access check of a request, its result by its `Authorization`, `Origin`
 * and `Host` headers, for `access`.
 *
 * A request whose `Host` fails the Engine's `Host` check (`oneHost`), given
 * more than once, not in a form `isHostForm` takes, or missing from a request
 * of HTTP/1.1, is refused first, in both modes, before any key is read, as RFC
 * 9112 asks of HTTP's cases (section 3.2): Node keeps the first of several
 * fields alone, and a second could name anything. That says nothing of what the
 * Engine serves.
 *
 * With the key off, a request is admitted only when it carries no `Origin` and
 * its `Host` names this machine's loopback. A browser sends `Origin` with every
 * request a page makes but a GET or a HEAD, and with every CORS request; the
 * Engine's GET and HEAD routes change nothing, so every request a page could
 * make that acts, a Fetch through the user's Engine and proxy, is refused,
 * though the page could not read its answer. A page whose name a resolver turns
 * into a loopback address sends its own name as `Host`, so the `Host` check
 * refuses its GETs too, which it could read.
 *
 * With the key on, a request is admitted when it gives either key, each
 * compared in constant time (`keyCheck`), every check run and their results
 * joined with no early exit, so that how long the check takes says nothing of
 * which key a request gave.
 */
const accessCheck = (access: Access) => {
  const serverKey = access.serverKey
  const checks = [access.key, ...(serverKey === undefined ? [] : [serverKey])].map(keyCheck)
  return (headers: {
    readonly authorization?: string | undefined
    readonly origin?: string | undefined
    readonly host?: string | undefined
    readonly hostFields: number
    readonly hostRequired: boolean
  }): AccessResult => {
    if (!oneHost(headers)) return "badHost"
    if (access.authentication === "off") {
      if (headers.origin !== undefined) return "withOrigin"
      return namesLoopback(headers.host) ? "allowed" : "foreignHost"
    }
    // Every check's result taken as a number and joined by bitwise or, so that no result decides which runs next.
    const matched = checks.map((check) => Number(check(headers.authorization))).reduce((any, one) => any | one, 0)
    return matched === 1 ? "allowed" : "unauthorized"
  }
}

/**
 * How many `Host` fields `request`, as Node took it, gave, as its client
 * wrote them: Node keeps the first of several alone in its headers.
 */
export const hostFieldsOf = (request: { readonly rawHeaders: ReadonlyArray<string> }): number =>
  // Each header's name, then its value.
  request.rawHeaders.filter((field, index) => index % 2 === 0 && field.toLowerCase() === "host").length

/**
 * The headers `accessCheck` reads, and how many `Host` fields a request gave
 * (`hostFieldsOf`): for a request Node took, `source`, as its client sent them,
 * since Effect's request puts an absolute-form target's authority in place of
 * its `Host` (`inOriginForm`), and Node keeps the first `Host` of several
 * alone; for one from the Web's `Request`, from `headers`, which hold one at
 * most. It also gives whether the request's version asks for a `Host`,
 * `hostRequired`, as HTTP/1.1 does (`oneHost`).
 */
const accessHeaders = (
  headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>,
  source?: unknown
) => {
  const sent = source instanceof IncomingMessage ? source.headers : headers
  const one = (name: string) => {
    const value = sent[name]
    return typeof value === "string" ? value : undefined
  }
  const host = one("host")
  const hostFields = source instanceof IncomingMessage ? hostFieldsOf(source) : host === undefined ? 0 : 1
  // HTTP/1.1 asks every request for a `Host`, HTTP/1.0 none; the Web's `Request` names no version.
  const hostRequired = source instanceof IncomingMessage && source.httpVersion === "1.1"
  return { authorization: one("authorization"), origin: one("origin"), host, hostFields, hostRequired }
}

/**
 * The refusal of a request whose access check gives `result`, its
 * `Authorization` header being `authorization`: `unauthorized` without a key
 * it takes, whose answer carries the challenge a `401` must, from
 * `withChallenge`, or from `answerConnect`'s own write. A request refused
 * for a `Host` that fails the Engine's `Host` check (`oneHost`), or for its
 * `Origin` or its `Host` while the key is off, is `invalid_request`, which no
 * key would change.
 */
const refusalOf = (
  result: Exclude<AccessResult, "allowed">,
  authorization: string | undefined,
  access: Access
): XrioError => {
  if (result === "unauthorized") {
    return new Unauthorized({ message: unauthorizedMessage(authorization, access.serverKey !== undefined) })
  }
  return new InvalidRequest({
    message: result === "badHost"
      ? "The request is missing the Host header HTTP/1.1 requires, gives more than one, or gives one that is not a host the Engine takes, such as a name, an IPv4 address, or an IPv6 address in brackets with no zone, each with or without a port"
      : result === "withOrigin"
      ? "The Engine's key is off, so it refuses a request with an Origin header, which a browser adds to every request a page makes but a GET or a HEAD"
      : "The Engine's key is off, so it serves a request only to this machine's loopback: its Host must name an address of 127.0.0.0/8, [::1] or localhost"
  })
}

const errorResponse = HttpServerResponse.schemaJson(ErrorBody)

/**
 * The type every JSON answer of the Engine's listeners for its clients is
 * sent with: JSON, which is UTF-8, saying so by its charset. A client that
 * reads an answer's text by its charset alone, as Windows PowerShell 5.1's
 * `Invoke-RestMethod` does, reads one that names none as ISO-8859-1, and
 * shows every character outside ASCII as other characters. A client that
 * reads JSON by its media type reads it as before, since it reads no
 * parameter.
 */
const jsonType = "application/json; charset=utf-8"

/** `response`, sent with `jsonType` where it is sent as JSON with no charset, and as it is otherwise. */
const withJsonCharset = (response: HttpServerResponse.HttpServerResponse) =>
  response.headers["content-type"] === "application/json"
    ? HttpServerResponse.setHeader(response, "content-type", jsonType)
    : response

/**
 * Sends each JSON answer of the router it is given to, whatever made it, a
 * route, a refusal, an error or a route's own handler of the answer, with
 * its charset (`jsonType`), as the answer is written: the Engine's
 * listeners for its clients, the REST API's with its MCP server and the raw
 * CDP endpoint's, take it, each before its other global middleware, so that
 * it wraps their refusals too. Its handler is added once the router's app has
 * run, however it ended, and before Effect writes the answer, so that it
 * comes after every handler a route added, which Effect runs in the order
 * they were added: the MCP server's can put an answer of its own in the
 * transport's place.
 */
export const answeringJsonAsUtf8 = HttpRouter.middleware(
  (app) =>
    Effect.onExit(
      app,
      () => HttpEffect.appendPreResponseHandler((_, response) => Effect.succeed(withJsonCharset(response)))
    ),
  { global: true }
)

/**
 * An error as the response to a request: its wire form, encoded by the
 * contract's schema, under `requestId` or else a new request id, as every
 * answer the routes and `answerConnect` write has one, with the HTTP status
 * of its type. An error the contract builds always encodes, so a failure to
 * is a defect.
 */
export const answerWith = (error: XrioError, options: { readonly requestId?: string } = {}) =>
  Effect.suspend(() =>
    errorResponse(toErrorBody(error, options.requestId ?? randomUUID()), { status: errorInfo[error._tag].status })
  ).pipe(Effect.orDie)

/** A key, hashed, so that comparing two takes the same time whatever their lengths. */
const digest = (key: string) => createHash("sha256").update(key).digest()

/**
 * Whether a request's `Authorization` header gives `key`: the key's digest
 * made once for this check, and each header's key compared with it in
 * constant time. Every check of a request's key, `authenticate`'s, the
 * server span's and `answerConnect`'s, is built with this from the same keys
 * (`accessCheck`), so that each lets in the same requests.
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
 * A deliberate departure from RFC 9112 (section 3.2.2), which asks a server to
 * accept a target in absolute form: the Engine takes a path alone, and the last
 * hop to it must send one, the path and any query. A request the routes take
 * with any other target is answered `invalid_request` when the access check
 * lets it in, saying that the Engine takes a path alone, and is refused as
 * `authenticate` refuses any other otherwise; a `CONNECT`, whose target is an
 * authority, is answered apart from the routes (`answerConnect`). Most clients
 * send absolute form only to a proxy, which the Engine is not, and a proxy
 * sends the server a request is for a path, so a client behind one reaches the
 * Engine as any other does; a proxy that forwards to another proxy sends that
 * one absolute form, so a chain works as long as its last hop sends a path. A
 * last hop that passes on unchanged the absolute form its own client sent it
 * would not.
 *
 * Why: Effect's Node server reads an `http:` or `https:` target in absolute
 * form as a URL, before the Engine sees it, which takes its `.` and `..`
 * segments out, and their percent-encoded forms, such as `%2e` and `%2e%2e`, so
 * that `request.url` can name a path other than the one written; it also puts
 * the target's host and port in place of the `Host` header, as RFC 9112 has an
 * origin server take the target's host. Only Node's request keeps the target as
 * written, which this reads. To accept the form, the Engine would route on a
 * path it did not receive, or parse the target itself, for no client that needs
 * either.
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
 * whitespace is not; naming the server's key beside the key file's when the
 * Engine takes one (`withServerKey`). The form is the contract's, and says
 * nothing of this Engine's own keys.
 */
const unauthorizedMessage = (header: string | undefined, withServerKey: boolean) => {
  const given = bearerCredential(header)
  const keys = withServerKey ? "the server's key it was given, or the key in its key file" : "the key in its key file"
  return given === undefined
    ? `The Engine takes requests with a key alone: send ${keys}, as Authorization: Bearer <key>`
    : !isEngineKey(given)
    ? `The key is not in the form of an Engine's key, which is ${engineKeyForm}`
    : withServerKey
    ? "The key is neither the server's key this Engine was given nor the key in its key file"
    : "The key is not the key in this Engine's key file"
}

/**
 * Answers a request that the access check let in and that the REST API failed
 * on with a defect, rather than an answer, where Effect would answer with a
 * bare 400 or 500: a path, query or headers that do not decode, as a
 * `Last-Event-ID` that is no number, with `invalid_request` and the schema's
 * message; any other defect, a response the Engine cannot encode among them,
 * with `internal`, its cause logged first under the request id the answer
 * gives, so that every answer of the routes has the contract's shape. A defect
 * inside an operation never reaches it: the operation answers it under its own
 * id.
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
 * headers carry one, as Effect's does, and `access`, the one `routes` was
 * given, admits the request (`accessCheck`). A request it does not admit,
 * which `authenticate` refuses, starts a trace of the Engine's own, its span
 * a root, whatever its headers name or the span it is served in, so that a
 * client without a key cannot put the Engine's span into a trace it chose,
 * at the user's collector. It records no parameter's value, query, header or address: a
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
  access: Access,
  refusedFirst: (request: HttpServerRequest.HttpServerRequest) => XrioError | undefined = () => undefined
) => {
  const check = accessCheck(access)
  return <E, R>(
    httpApp: Effect.Effect<HttpServerResponse.HttpServerResponse, E, HttpServerRequest.HttpServerRequest | R>
  ) =>
    servedInSpan(
      httpApp,
      // The access check runs only once `refusedFirst` has given no refusal.
      (request) =>
        refusedFirst(request) === undefined && check(accessHeaders(request.headers, request.source)) === "allowed"
    )
}

/** `inServerSpan` for a request that `authorizes` says the access check lets in (`accessCheck`). */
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
 * Why a request the Engine does not serve is refused: naming its method, and
 * nothing of its target, which a client can have written a caller's text
 * into, as a URL with a password pasted as a parameter.
 */
const notServedMessage = (method: string) => `The Engine serves nothing at this path for ${method}`

/**
 * The answer to a request let in, by its `method`, for anything the Engine
 * does not serve: `not_found`, in the contract's shape.
 */
const notServed = (method: string) => answerWith(new NotFound({ message: notServedMessage(method) }))

/**
 * How a listener refuses a request it lets in whose target `requireAccess`
 * does not route: `example`, a path the listener serves, which the answer to
 * a target not in origin form names; and `notServed`, its answer, given the
 * request's method, to a path it does not serve, which a path that holds a
 * `;` gets, since the router would read it only up to the `;`.
 */
export interface TargetRefusals {
  readonly example: string
  readonly notServed: (method: string) => Effect.Effect<HttpServerResponse.HttpServerResponse>
}

/** The REST API's refusals: a `;` path is answered as any path it does not serve (`notServed`). */
const restRefusals: TargetRefusals = { example: "/v1/health", notServed }

/** What a listener's routes take without a key, and how they are refused (`requireAccess`), none unless given. */
export interface KeylessRoutes {
  /** Whether a request the access check refuses for want of a key alone is let in all the same. */
  readonly takes?: (request: HttpServerRequest.HttpServerRequest) => boolean
  /**
   * The message of the one refusal a route gives a request it does not take,
   * whatever key the request carries, which the access check gives such a
   * request before the target's checks, once the access check finds it
   * unauthorized or lets it in, so that no key changes the answer; none for
   * any other request.
   */
  readonly refusal?: (request: HttpServerRequest.HttpServerRequest) => string | undefined
  /** The scheme each `401` names in `WWW-Authenticate` (`withChallenge`), `Bearer` unless given. */
  readonly scheme?: (request: HttpServerRequest.HttpServerRequest) => string
}

/**
 * Runs `app`, a listener's routes, only for a request the access check of
 * `access` lets in (`accessCheck`), or one it refuses for want of a key alone
 * that `keyless` takes, whose target is a path that decodes, refused as
 * `refusals` says, and refuses any other (`refusalOf`). A request `keyless`
 * gives a refusal of the route's own is refused with it once the access check
 * finds it unauthorized or lets it in, whatever key it carries, before its
 * target is checked. So it is for `authenticate`, whose `keyless` takes the
 * Engine's proof, a challenge for its stop and its stop on loopback
 * (`isKeylessRequest`) and refuses them off it as their routes do
 * (`keylessRefusalOf`); and for a listener of its own that checks more first,
 * as the raw CDP endpoint's does, which gives the key file's key alone and
 * takes no request without it. Each `401` it gives names the scheme `keyless`
 * gives for its request, `Bearer` unless given (`withChallenge`).
 */
export const requireAccess = (
  access: Access,
  refusals: TargetRefusals = restRefusals,
  keyless: KeylessRoutes = {}
) => {
  const check = accessCheck(access)
  return <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.gen(function*() {
      const request = yield* HttpServerRequest.HttpServerRequest
      const checked = check(accessHeaders(request.headers, request.source))
      // A request `keyless` takes needs no key, but passes every other check.
      const result = checked === "unauthorized" && keyless.takes?.(request) === true ? "allowed" : checked
      // A route that refuses alike every request it does not take refuses it here, before the target's checks,
      // whatever key it carries, once the access check finds it unauthorized or lets it in.
      const routeRefusal = result === "unauthorized" || result === "allowed" ? keyless.refusal?.(request) : undefined
      if (routeRefusal !== undefined) {
        return withChallenge(
          keyless.scheme?.(request) ?? bearerScheme,
          yield* answerWith(new Unauthorized({ message: routeRefusal }))
        )
      }
      if (result === "allowed") {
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
        if (path.includes(";")) return yield* refusals.notServed(request.method)
        return yield* app
      }
      return withChallenge(
        keyless.scheme?.(request) ?? bearerScheme,
        yield* answerWith(refusalOf(result, request.headers["authorization"], access))
      )
    })
}

/**
 * Refuses every request `access` does not admit (`accessCheck`), before its
 * route is looked up: first, in both modes, one whose `Host` fails the
 * Engine's `Host` check (`oneHost`); then, with the key on, one without a key
 * it takes, but for the Engine's proof, a challenge for its stop and its stop
 * on loopback (`isKeylessRequest`), so that a client without one learns
 * nothing else, not even which paths exist, but for those three, which it
 * refuses from off loopback as their routes do, whatever key a request
 * carries, naming the Engine's own scheme (`keylessRefusalOf`,
 * `restSchemeOf`); with the key off, one with an `Origin` or a `Host` that
 * names no loopback address (`refusalOf`). A key is compared in constant time,
 * and never written anywhere: not in a response, a log line or a span. A
 * request it lets in whose target the router would misread, or answer with no
 * body, is refused here, and one the router finds no route for is answered
 * `not_found` (`answerRouteNotFound`). Once the Engine has found its
 * database at a newer release's version, a request it lets in is answered
 * `engine_outdated` (`answeringOutdated`).
 */
const authenticate = (access: Access) =>
  HttpRouter.middleware(
    (app) =>
      requireAccess(access, restRefusals, { takes: isKeylessRequest, refusal: keylessRefusalOf, scheme: restSchemeOf })(
        Effect.flatMap(
          HttpServerRequest.HttpServerRequest,
          (request) =>
            Effect.map(
              answeringOutdated(request, answerDefects(answerRouteNotFound(app, request)), isKeylessRoute),
              (response) => withChallenge(restSchemeOf(request), response)
            )
        )
      ),
    { global: true }
  )

/**
 * `app`'s answer to `request`, a request the access check let in, or
 * `engine_outdated` in its place once the Engine has found its database at
 * a newer release's version (`Engine.Outdated`), before it runs: for any
 * request, the MCP server's among them, and a path the Engine does not
 * serve, but one the listener `spares`: the REST API's requests to stop the
 * Engine (`isKeylessRoute`), so that the older Engine can be stopped; the raw
 * CDP endpoint, which serves none of them, spares none. An operation found the
 * newer version while it ran, as when Storage refused its own statement,
 * is answered so by its own route, under its request id (`withRequestId`).
 */
export const answeringOutdated = <E, R>(
  request: HttpServerRequest.HttpServerRequest,
  app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  spares: (request: HttpServerRequest.HttpServerRequest) => boolean = () => false
) =>
  spares(request) ? app : Effect.gen(function*() {
    const { now } = yield* Engine.Outdated
    const found = yield* now
    return Option.isSome(found) ? yield* answerWith(found.value) : yield* app
  })

/**
 * `response`, and a `401` with HTTP's authentication challenge (RFC 9110,
 * section 15.5.2), `WWW-Authenticate` naming `scheme`, which every `401` the
 * Engine gives carries: the access check's own refusals (`requireAccess`),
 * and the routes'. `answerConnect` writes its answer raw, and `Bearer` with
 * it. This challenge is HTTP's, not the challenge the Engine gives for a stop.
 */
const withChallenge = (
  scheme: string,
  response: HttpServerResponse.HttpServerResponse
): HttpServerResponse.HttpServerResponse =>
  response.status === 401 && response.headers["www-authenticate"] === undefined
    ? HttpServerResponse.setHeader(response, "www-authenticate", scheme)
    : response

/**
 * The scheme a REST route's `401` names: the Engine's own
 * (`engineLocalScheme`) for the proof, the challenge for a stop and the stop,
 * which take no bearer token, from any address, so that a client off
 * loopback is told the same as one on it; `Bearer` for every other.
 */
const restSchemeOf = (request: HttpServerRequest.HttpServerRequest): string =>
  isKeylessRoute(request) ? engineLocalScheme : bearerScheme

/**
 * The route's own refusal of a request from off loopback to the proof, the
 * challenge for a stop or the stop (`keylessPathOf`), none of which is served
 * there, whatever key it carries (`RestHandlers.keylessRefusals`); none for
 * any other request.
 */
const keylessRefusalOf = (request: HttpServerRequest.HttpServerRequest): string | undefined => {
  const path = keylessPathOf(request)
  return path === undefined || fromLoopback(request) ? undefined : RestHandlers.keylessRefusals[path]
}

/**
 * Effect's own server span turned off for every request the Engine serves,
 * since it records the request's whole URL: each is served in the Engine's
 * own (`inServerSpan`) instead.
 */
export const effectsServerSpanOff = Layer.succeed(HttpMiddleware.TracerDisabledWhen)(() => true)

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
    () => notServed(request.method)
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
 * with the Engine's `Access`, as its middleware, given beside these, since a
 * generic middleware held in an object loses the types each server infers
 * for it.
 */
export const serveOptions = { disableLogger: true, routerConfig } as const

/**
 * What the Engine serves, to whom `options` admits (`authenticate`): the REST
 * API (`RestApi`), its health and its OpenAPI document among its operations,
 * which answer once the Engine has started; its MCP server at `/mcp`
 * (`Mcp.layer`), whose answers are the Model Context Protocol's; and a `HEAD`
 * of each that takes a `GET` as that `GET`, with no body
 * (`answerRouteNotFound`); `not_found` for any other path or method, a path
 * read as `routerConfig` says, one holding a `;` included (`authenticate`); and
 * `invalid_request` for a path that does not decode, or a request the REST API
 * cannot decode. Served with `routerConfig`, and run with the Engine's Fetcher,
 * Searcher, Mapper, Batcher, Crawler, Jobs, Playbooks, Session Pool and release
 * check's status (`EngineServices`), reads of jobs' results, parts' answers and
 * followers' events, sent as `sending` says (`RestHandlers.Sending`), its
 * default unless given, the release of `xrio` it runs, `options.version`,
 * whether a client started it, `options.startedByClient`, and the level of
 * its log, `options.logLevel`, in
 * `GET /v1/engine`'s answer to every request, and the settings it runs with,
 * `options.settings`, and the warnings the Engine gave as it started of what it did not load,
 * `options.startWarnings`, in `GET /v1/engine`'s answer to a request
 * `fromThisMachine` admits, which gives every request it answers the build
 * `autoUpdate` made the default, as `options.lastAutoUpdate` reads it; its
 * proof that it holds the key file's key, to any request on loopback
 * (`isKeylessRequest`); and its stop,
 * `options.stop`, to a request on loopback made with that key for its process
 * (`RestHandlers.Proving`). The MCP server's crawl tool signs a webhook's
 * deliveries with `options.webhookSecret`, and refuses one without it; its
 * fetch tool takes a cached result up to `options.agentMaxAgeMs` old for a
 * call that gives no maxAgeMs, or, with none, as the Engine's setting says,
 * and `GET /v1/engine` gives it, for `xrio fetch` to ask the same.
 */
export const routes = (
  options: Access & {
    readonly sending?: RestHandlers.Sending
    readonly version?: string | undefined
    readonly startedByClient?: boolean | undefined
    readonly logLevel?: string | undefined
    readonly settings?: EngineSettings
    readonly lastAutoUpdate?: Effect.Effect<Option.Option<AutoUpdateInstall>> | undefined
    readonly startWarnings?: ReadonlyArray<string> | undefined
    readonly webhookSecret?: WebhookSecret | undefined
    readonly agentMaxAgeMs?: number | undefined
    readonly stop?: Effect.Effect<void>
    readonly instance?: string | undefined
  }
): Layer.Layer<never, never, HttpRouter.HttpRouter | EngineServices> =>
  Layer.mergeAll(
    // Every route records itself for its span and log line (`recordRoute`), a route added here among them.
    // One turn to read jobs' results for both, so that the MCP server's reads wait for the REST API's.
    Layer.mergeAll(
      HttpApiBuilder.layer(RestApi).pipe(
        Layer.provide([
          RestHandlers.layer({
            sending: options.sending,
            describing: {
              version: options.version,
              startedByClient: options.startedByClient,
              logLevel: options.logLevel,
              agentMaxAgeMs: options.agentMaxAgeMs,
              settings: options.settings,
              showsSettings: fromThisMachine(options),
              lastAutoUpdate: options.lastAutoUpdate,
              startWarnings: options.startWarnings
            },
            proving: {
              key: options.key,
              // A test's listener with no record proves the empty instance, as a record with none is read.
              instance: options.instance ?? "",
              onLoopback: fromLoopback,
              // An Engine run with no stop of its own, as a test's, takes the request and goes on.
              stop: options.stop ?? Effect.void
            }
          }),
          NodeHttpServer.layerHttpServices
        ]),
        Layer.provide(recordRoute)
      ),
      Mcp.layer({
        webhookSecret: Option.fromNullishOr(options.webhookSecret),
        fetchMaxAgeMs: options.agentMaxAgeMs
      }).pipe(Layer.provide(recordRoute))
    ).pipe(Layer.provide(ReadTurn.layer)),
    // Before the access check, so that it wraps the check's refusals too.
    answeringJsonAsUtf8,
    authenticate(options),
    effectsServerSpanOff
  )

const encodeErrorBody = Schema.encodeSync(ErrorBody)

/**
 * The answer to a `CONNECT` request, which Node's server hands to its `connect`
 * listener rather than to the routes, and would otherwise close without a word:
 * the refusal `refusedFirst` gives, when it gives one, before the access check
 * runs, as a listener that checks more first does; otherwise, in both modes,
 * `invalid_request` for a `Host` that fails the Engine's `Host` check
 * (`oneHost`), first; then, with the key on, `unauthorized` without a key it
 * takes, as every request; with the key off, `invalid_request` with an `Origin`
 * or a foreign `Host` (`refusalOf`); and `not_found` for one the access check
 * lets in, since the Engine is no proxy, or `engine_outdated` once the Engine
 * has found its database at a newer release's version (`Engine.Outdated`), as
 * for every other request. It gives the Node listener, which runs
 * each answer as an Effect with the services it was made with, so that each
 * answer is logged with its method and status, as every other answer is
 * (`inServerSpan`), and traced as a span of its own, `Server.connect`, under
 * the span the listener was made in, though every other answer's is a server
 * span. The socket gets an `error` listener of its own before anything is
 * written, since Node has taken its own off it, and a failing client would
 * otherwise end the process; and it is destroyed once the answer is written, so
 * that a client that keeps its side open holds nothing, and a stop does not
 * wait for it.
 *
 * It is no `Effect.fn`, whose span would be the parent of every answer's and
 * end as soon as the listener is made: it takes the services as they are, so
 * that each answer's span sits where Effect's own answers' spans do.
 */
export const answerConnect = (
  access: Access,
  refusedFirst: (request: IncomingMessage) => XrioError | undefined = () => undefined
) =>
  Effect.map(Effect.context(), (services) => {
    const check = accessCheck(access)
    // The answer of a request the access check runs on: `not_found` for one it lets in, or `outdated` once the
    // Engine has found the newer version; its refusal otherwise.
    const checked = (request: IncomingMessage, outdated: XrioError | undefined): XrioError => {
      const result = check(accessHeaders(request.headers, request))
      return result === "allowed"
        ? outdated ?? new NotFound({ message: "The Engine serves no CONNECT: it is no proxy" })
        : refusalOf(result, request.headers["authorization"], access)
    }
    const run = Effect.runForkWith(services)
    const answer = Effect.fn("Server.connect")(function*(request: IncomingMessage, socket: Duplex) {
      const { now } = yield* Engine.Outdated
      const outdated = Option.getOrUndefined(yield* now)
      // The access check runs only once `refusedFirst` has given no refusal.
      const error = refusedFirst(request) ?? checked(request, outdated)
      const body = JSON.stringify(encodeErrorBody(toErrorBody(error, randomUUID())))
      const status = errorInfo[error._tag].status
      yield* Effect.sync(() =>
        socket.end(
          `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\n`
            + `content-type: ${jsonType}\r\n`
            + (error._tag === "Unauthorized" ? `www-authenticate: ${bearerScheme}\r\n` : "")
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
 * the access check refuses is refused in the contract's shape rather than
 * given Node's bare 417; and so is one of HTTP/1.1 with no `Host`, which Node
 * would otherwise answer with a bare `400` of its own (`requireHostHeader`).
 */
export const nodeServer = (
  onConnect: (request: IncomingMessage, socket: Duplex) => void,
  takesUpgrade: (request: IncomingMessage) => boolean
) =>
() => {
  const node = createServer({ shouldUpgradeCallback: takesUpgrade, requireHostHeader: false }).on("connect", onConnect)
  return node.on("checkExpectation", (request, response) => node.emit("request", request, response))
}

/** Whether `request` came over a connection from a loopback address (`isLoopback`): never one not of Node's. */
const fromLoopback = (request: HttpServerRequest.HttpServerRequest): boolean => {
  const incoming: unknown = NodeHttpServerRequest.toIncomingMessage(request)
  const remote = incoming instanceof IncomingMessage ? incoming.socket.remoteAddress : undefined
  // Every request this listener serves is one of Node's; any other is taken for one from off loopback.
  return remote !== undefined && isLoopback(remote)
}

/**
 * Whether a request is given the settings the Engine runs with: one that
 * carries the key file's key, checked as every key is (`keyCheck`), over a
 * connection from a loopback address (`fromLoopback`), whatever `--host` is.
 * Not one with a server's key, which a client on another machine is given:
 * though every value among them that holds text is a digest that only a
 * holder of the key file's key can make, such a client has no use for them,
 * and its key no part in their making. Nor one with no key, with the key
 * off: any process of the machine can then ask, another user's included.
 */
const fromThisMachine = (access: Access) => {
  const fromKeyFile = keyCheck(access.key)
  return (request: HttpServerRequest.HttpServerRequest): boolean =>
    fromLoopback(request) && fromKeyFile(request.headers["authorization"])
}

/**
 * `path` as the router matches it: each segment with its percent-escapes
 * decoded on its own, so that `%70` is `p`; or none for one that does not
 * decode, or whose segment holds an escaped `/`, `%2F`, which the router
 * takes for part of that segment, so that it never joins two segments into a
 * path it serves, as `/v1%2Fengine/proof` would join into the proof's.
 */
const decodedPath = (path: string): string | undefined => {
  try {
    const segments = path.split("/").map((segment) => decodeURIComponent(segment))
    return segments.some((segment) => segment.includes("/")) ? undefined : segments.join("/")
  } catch {
    return undefined
  }
}

/**
 * The REST listener's Node server, `nodeServer`'s with no upgrade taken, for
 * each listen. One request a connection: Node answers it with `Connection:
 * close`, and a request pipelined behind it with its own 503, which never
 * reaches the routes, and `oneRequestAConnection` any Node lets through, as
 * one of HTTP/1.0. What the REST API sends of a Batch is bounded for a
 * connection's one answer (`RestHandlers.Sending`), which a second on the
 * same connection would break. The REST listener's alone: the raw CDP
 * endpoint's server keeps Node's own. Its other limits are Node's, among
 * them `requestTimeout`, 300 s, which ends a request whose body has not all
 * come by then.
 */
export const restNodeServer = (onConnect: (request: IncomingMessage, socket: Duplex) => void) => () => {
  const node = nodeServer(onConnect, () => false)()
  // At its limit Node says `Connection: close` and leaves the closing to the client, or to its idle timeout.
  node.maxRequestsPerSocket = 1
  return node
}

/**
 * Whether `request` asks for the Engine's proof that it holds the key file's
 * key (`POST /v1/engine/proof`), a challenge for its stop
 * (`POST /v1/engine/challenge`) or its stop (`POST /v1/engine/stop`), its path
 * read as the router reads it, its percent-escapes decoded, over a connection
 * from a loopback address: the three requests served without a key. A client
 * of this machine sends them to an Engine it found by its record, where a key
 * sent with them would go to whatever answers there. Each carries digests
 * keyed with the key file's key in its place, which tell nothing of the key:
 * the proof, one the Engine makes of the client's challenge, and the stop, one
 * the client makes of a challenge the Engine gave, for the Engine's process
 * and instance, which the Engine checks (`RestHandlers.Proving`); the
 * challenge, the time it was given with random bytes and a MAC under a secret
 * of the Engine's, tells nothing of the key either. From off loopback none of
 * the three is served, whatever key the request carries
 * (`RestHandlers.Proving.onLoopback`): a client of another machine has no
 * record of the Engine to check, and an Engine in server mode is stopped on
 * its own machine.
 */
const isKeylessRequest = (request: HttpServerRequest.HttpServerRequest): boolean =>
  fromLoopback(request) && isKeylessRoute(request)

/**
 * Which of the three paths served without a key (`keylessPathList`) `request`
 * is a `POST` to, its path read as the router reads it, from any address; none
 * for any other request.
 */
const keylessPathOf = (request: HttpServerRequest.HttpServerRequest): KeylessPath | undefined => {
  if (request.method !== "POST") return undefined
  const path = decodedPath(pathOf(request.url))
  return path !== undefined && isKeylessPath(path) ? path : undefined
}

/** Whether `request` is a `POST` to one of the three paths served without a key (`keylessPathOf`). */
const isKeylessRoute = (request: HttpServerRequest.HttpServerRequest): boolean => keylessPathOf(request) !== undefined

/** Where the Engine listens, and whom it serves (`Access`). */
export type ServerOptions = Access & {
  /**
   * The address to listen on: a loopback address (`isLoopback`), as
   * `defaultHost`, or, with a server's key, any other.
   */
  readonly host: string
  /** The TCP port, or 0 for one the system picks. */
  readonly port: number
  /** How reads of jobs' results, parts' answers and followers' events, are sent, `RestHandlers.layer`'s default unless given. */
  readonly sending?: RestHandlers.Sending
  /** The release of `xrio` the Engine runs (`Version.version`), for `GET /v1/engine`; none unless given. */
  readonly version?: string | undefined
  /** Whether a client started the Engine in the background (`Finder.startedByClient`), for `GET /v1/engine`. */
  readonly startedByClient?: boolean | undefined
  /** The level of the log the Engine writes, as `--log-level` names it, for `GET /v1/engine`; none unless given. */
  readonly logLevel?: string | undefined
  /** The settings the Engine runs with (`Settings.comparable`), for `GET /v1/engine`; none unless given. */
  readonly settings?: EngineSettings
  /**
   * A read of the build `autoUpdate` made the default in the browser
   * directory the Engine's settings name, while it is the default
   * (`BrowserBuilds.lastAutoUpdate`), made for each `GET /v1/engine`, which
   * gives it; none unless given.
   */
  readonly lastAutoUpdate?: Effect.Effect<Option.Option<AutoUpdateInstall>> | undefined
  /**
   * The warnings the Engine gave as it started of what it did not load
   * (`StartWarnings`), held to the contract's
   * bounds (`startWarningsOf`), which `GET /v1/engine` gives where there are
   * any; none unless given.
   */
  readonly startWarnings?: ReadonlyArray<string> | undefined
  /**
   * The secret the MCP server's crawl tool signs a Crawl's webhook
   * deliveries with, the settings' own; with none, the tool refuses a webhook.
   */
  readonly webhookSecret?: WebhookSecret | undefined
  /**
   * How old, in milliseconds, a cached result may be for a Fetch an agent
   * asks for that gives no maxAgeMs, through the MCP server's fetch tool, or
   * `xrio fetch`, which reads it from `GET /v1/engine`; with none, the
   * Engine's own setting, as for any request (`Remembered.agentMaxAgeMsOf`).
   */
  readonly agentMaxAgeMs?: number | undefined
  /**
   * Stops the Engine, as SIGTERM does, once the answer to a stop it was asked
   * for by request (`POST /v1/engine/stop`) has been written, or its
   * connection closed before it was; with none, the request is answered and
   * the Engine goes on.
   */
  readonly stop?: Effect.Effect<void>
  /**
   * The id of this instance of the Engine, as its record gives it
   * (`EngineRecord.instance`), which its proof and a request to stop it
   * cover; the empty one unless given.
   */
  readonly instance?: string | undefined
}

/**
 * Why the Engine warns as it starts to listen with `options`, a line for
 * each: off loopback, that it speaks plain HTTP; with its key off, that any
 * process of this machine can use it.
 */
export const startWarnings = (options: ServerOptions): ReadonlyArray<string> => [
  ...(isLoopback(options.host) ? [] : [
    `The Engine listens off loopback, on ${options.host}, over plain HTTP: its key and every page it returns `
    + "travel unencrypted. Put it behind something that ends TLS, or on a network you trust"
  ]),
  ...(options.authentication === "off" ?
    [
      `The Engine serves requests without its key on ${options.host}: any process of this machine can use it. It `
      + "refuses a request with an Origin header, which a browser adds to every request a page makes but a GET or a "
      + "HEAD, and one whose Host names no loopback address"
    ] :
    [])
]

/** What `listenProblem` reads: where to listen, and the server's key and authentication, as `ServerOptions` give them. */
export interface ListenSettings {
  readonly host: string
  readonly serverKey?: Redacted.Redacted | undefined
  readonly authentication?: "required" | "off" | undefined
}

/** Why the Engine may not listen, each as `listenProblem` gives it. */
export type ListenProblem =
  | ServerKeyInvalid
  | HostNotAnAddress
  | AuthenticationOffLoopback
  | AuthenticationOffWithServerKey
  | OffLoopback

/**
 * Why the Engine may not listen with `settings`, as the error `layer` fails
 * with, or nothing when it may: a server's key outside the key's form; a host
 * that is no IP address, whatever the key, so that no name is looked up and
 * no other text is quoted; the key off anywhere but on loopback; the key off
 * with a server's key; and an address off loopback with no server's key;
 * each checked in that order. The command checks it before anything starts,
 * and `layer` again before it listens, so that one rule decides both.
 */
export const listenProblem = (settings: ListenSettings): ListenProblem | undefined => {
  if (settings.serverKey !== undefined && !isEngineKey(Redacted.value(settings.serverKey))) {
    return new ServerKeyInvalid()
  }
  if (isIP(settings.host) === 0) return new HostNotAnAddress({ host: settings.host })
  const onLoopback = isLoopback(settings.host)
  if (!onLoopback && settings.authentication === "off") return new AuthenticationOffLoopback({ host: settings.host })
  if (settings.serverKey !== undefined && settings.authentication === "off") return new AuthenticationOffWithServerKey()
  if (!onLoopback && settings.serverKey === undefined) return new OffLoopback({ host: settings.host })
  return undefined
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
 * each to whom `options` says (`Access`), until the Layer closes, which stops
 * taking connections and waits for the requests in flight. It serves one
 * request on a connection, and tells its client to close it
 * (`oneRequestAConnection`), so that a client opens a connection for each;
 * one that keeps it is closed after Node's idle time, about six seconds.
 * Before it listens, it refuses what `listenProblem` refuses
 * (`ListenProblem`), so that nothing it starts serves another machine
 * without a key or looks up a name; then a way to send jobs' results it
 * cannot use (`SendingInvalid`). As it starts, it logs `startWarnings` as
 * warnings. The address it listens on is the `HttpServer`'s.
 */
export const layer = (
  options: ServerOptions
): Layer.Layer<
  HttpServer.HttpServer,
  ListenProblem | SendingInvalid | HttpServerError.ServeError,
  EngineServices
> =>
  Layer.unwrap(Effect.gen(function*() {
    const problem = listenProblem(options)
    if (problem !== undefined) return yield* problem
    const refused = options.sending === undefined ? undefined : RestHandlers.sendingRefused(options.sending)
    if (refused !== undefined) return yield* new SendingInvalid(refused)
    // No request is taken for an upgrade: the Engine serves none here, so each, a WebSocket's included, goes to
    // the routes as any other, the access check first, rather than to an upgrade's handling, which can answer
    // one before the check runs.
    const server = restNodeServer(yield* answerConnect(options))
    const servedInServerSpan = inServerSpan(options)
    const served = HttpRouter.serve(routes(options), {
      ...serveOptions,
      middleware: (app) => oneRequestAConnection(servedInServerSpan(app)),
      disableListenLog: true
    }).pipe(
      // The server's requests run in the context it is served in, apart from the routes' own.
      Layer.provide(effectsServerSpanOff),
      Layer.provideMerge(NodeHttpServer.layerServer(server, { host: options.host, port: options.port }))
    )
    // Built once the listener is, so that a warning never comes for an Engine that did not start to listen.
    const warned = Layer.effectDiscard(Effect.forEach(startWarnings(options), (warning) => Effect.logWarning(warning)))
    return warned.pipe(Layer.provideMerge(served))
  }))
