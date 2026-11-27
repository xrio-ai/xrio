// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import {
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
import { CallerText } from "@xrio/driver"
import type { Batcher, Fetcher } from "@xrio/engine"
import { Cause, Effect, Layer, Redacted, Schema, type Types } from "effect"
import { HttpRouter, type HttpServer, type HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder, HttpApiError } from "effect/http-api"
import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import { createServer, IncomingMessage, STATUS_CODES } from "node:http"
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

const errorResponse = HttpServerResponse.schemaJson(ErrorBody)

/**
 * An error as the response to a request: its wire form, encoded by the
 * contract's schema, under `requestId` or else a new request id, as every
 * answer the routes and `answerConnect` write has one, with the HTTP status
 * of its type. An error the contract builds always encodes, so a failure to
 * is a defect.
 */
const answerWith = (
  error: XrioError,
  options: { readonly headers?: Readonly<Record<string, string>>; readonly requestId?: string } = {}
) =>
  errorResponse(toErrorBody(error, options.requestId ?? randomUUID()), {
    status: errorInfo[error._tag].status,
    headers: options.headers ?? {}
  }).pipe(Effect.orDie)

/** A key, hashed, so that comparing two takes the same time whatever their lengths. */
const digest = (key: string) => createHash("sha256").update(key).digest()

/**
 * The key an `Authorization` header gives, as `Bearer <key>`: the scheme's
 * name in any case, one or more spaces after it, the key, which holds no
 * whitespace, and any spaces after that; nothing for any other header.
 */
export const bearerKey = (header: string | undefined): string | undefined =>
  header === undefined ? undefined : /^Bearer +(\S+) *$/i.exec(header)?.[1]

/** The path of a request's target, `url`: what comes before its query or fragment. */
const pathOf = (url: string) => url.split(/[?#]/, 1)[0] ?? ""

/**
 * Whether the target a client wrote, which Node keeps on the request Effect
 * reads, is a path, in origin form, rather than a URL or `*`. A request that
 * does not come from Node's server, as in a test's handler of the Web's
 * requests, has only its path.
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

/** Why a request is refused, by whether it gave a key at all. */
const unauthorizedMessage = (given: string | undefined) =>
  given === undefined
    ? "The Engine takes requests with its key alone: send the key in its key file as Authorization: Bearer <key>"
    : "The key is not the key in this Engine's key file"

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

/**
 * Refuses every request without the Engine's key, before its route is looked
 * up, so that a client without it learns nothing, not even which paths exist.
 * The key is compared in constant time, and never written anywhere: not in a
 * response, a log line or a span, whose `Authorization` header Effect's
 * tracing records as redacted.
 */
const authenticate = (key: Redacted.Redacted) => {
  const expected = digest(Redacted.value(key))
  return HttpRouter.middleware(
    (app) =>
      Effect.gen(function*() {
        const request = yield* HttpServerRequest.HttpServerRequest
        if (givesKey(request.headers["authorization"], expected)) {
          // A target in absolute form, as a proxy takes, would be read as a URL first, its `.` and `..`
          // segments taken out, and so name a path other than the one written: the Engine takes a path alone.
          if (!inOriginForm(request.source)) {
            return yield* answerWith(
              new InvalidRequest({ message: "The Engine takes a request's target as a path alone, as /v1/health" })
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
          if (path.includes(";")) {
            return yield* answerWith(new NotFound({ message: `The Engine serves no ${request.method} ${path}` }))
          }
          return yield* answerDefects(app)
        }
        return yield* answerWith(
          new Unauthorized({ message: unauthorizedMessage(bearerKey(request.headers["authorization"])) }),
          { headers: { "www-authenticate": "Bearer" } }
        )
      }),
    { global: true }
  )
}

/** A request with the key for anything the Engine does not serve: `not_found`, in the contract's shape. */
const notServed = Effect.flatMap(
  HttpServerRequest.HttpServerRequest,
  (request) => answerWith(new NotFound({ message: `The Engine serves no ${request.method} ${request.url}` }))
)

/**
 * How the router reads paths: in their case and with no slash ignored, so
 * that `/V1/health`, `/v1//health` and `/v1/health/` are not `/v1/health` but
 * paths the Engine does not serve. Percent-encoding is undone first, as URLs
 * define it, so `/v1/%68ealth` is `/v1/health`. The router would end a path
 * at a `;`, so a path that holds one never reaches it, and a target in
 * absolute form, which would be read as a URL with its `.` and `..` segments
 * taken out, is refused before it does (`authenticate`).
 */
export const routerConfig = { caseSensitive: true, ignoreDuplicateSlashes: false, ignoreTrailingSlash: false }

/**
 * What the Engine serves, every request needing its key: the REST API
 * (`RestApi`), its health and its OpenAPI document among its operations,
 * which answer once the Engine has started; `not_found` for any other path,
 * read as `routerConfig` says, one holding a `;` included; and
 * `invalid_request` for a path that does not decode, or a request the REST
 * API cannot decode. Served with `routerConfig`, and run with the Engine's
 * Fetcher and Batcher.
 */
export const routes = (
  key: Redacted.Redacted
): Layer.Layer<never, never, HttpRouter.HttpRouter | Fetcher.Fetcher | Batcher.Batcher> =>
  Layer.mergeAll(
    HttpApiBuilder.layer(RestApi).pipe(
      Layer.provide([RestHandlers.layer, NodeHttpServer.layerHttpServices])
    ),
    HttpRouter.add("*", "/*", notServed),
    authenticate(key)
  )

/** Whether `header`, a request's `Authorization`, gives the key whose digest is `expected`. */
const givesKey = (header: string | undefined, expected: Buffer) => {
  const given = bearerKey(header)
  return given !== undefined && timingSafeEqual(digest(given), expected)
}

const encodeErrorBody = Schema.encodeSync(ErrorBody)

/**
 * The answer to a `CONNECT` request, which Node's server hands to its
 * `connect` listener rather than to the routes, and would otherwise close
 * without a word: `unauthorized` without the key, as every request, and
 * `not_found` with it, since the Engine is no proxy. It gives the Node
 * listener, which runs each answer as an Effect with the services it was made
 * with, so that each answer is logged as every other answer is, and traced as
 * a span of its own, `Server.connect`, under the span the listener was made
 * in, as Effect's own answers are, though theirs are server spans with the
 * request's HTTP attributes. The socket gets an `error` listener of its own
 * before anything is written, since Node has taken its own off it, and a
 * failing client would otherwise end the process; and it is destroyed once the
 * answer is written, so that a client that keeps its side open holds nothing,
 * and a stop does not wait for it.
 *
 * It is no `Effect.fn`, whose span would be the parent of every answer's and
 * end as soon as the listener is made: it takes the services as they are, so
 * that each answer's span sits where Effect's own answers' spans do.
 */
export const answerConnect = (key: Redacted.Redacted) =>
  Effect.map(Effect.context(), (services) => {
    const expected = digest(Redacted.value(key))
    const run = Effect.runForkWith(services)
    const answer = Effect.fn("Server.connect")(function*(request: IncomingMessage, socket: Duplex) {
      const authorized = givesKey(request.headers["authorization"], expected)
      const error = authorized
        ? new NotFound({ message: "The Engine serves no CONNECT: it is no proxy" })
        : new Unauthorized({ message: unauthorizedMessage(bearerKey(request.headers["authorization"])) })
      const body = JSON.stringify(encodeErrorBody(toErrorBody(error, randomUUID())))
      const status = errorInfo[error._tag].status
      yield* Effect.sync(() =>
        socket.end(
          `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\n`
            + "content-type: application/json\r\n"
            + (authorized ? "" : "www-authenticate: Bearer\r\n")
            + `content-length: ${Buffer.byteLength(body)}\r\n`
            + "connection: close\r\n\r\n"
            + body,
          () => socket.destroy()
        )
      )
      // As Effect's own logger writes each answer it sends, with the target cut as a request's target is
      // (`CallerText.withoutTargetSecrets`), without its query and fragment, then its user info, in its
      // authority form too: a caller's target can hold a secret, and the log can reach a collector.
      yield* Effect.log("Sent HTTP response").pipe(
        Effect.annotateLogs({
          "http.method": "CONNECT",
          "http.url": CallerText.withoutTargetSecrets(request.url ?? ""),
          "http.status": status
        })
      )
    })
    return (request: IncomingMessage, socket: Duplex) => {
      socket.on("error", () => socket.destroy())
      run(answer(request, socket))
    }
  })

/** Where the Engine listens, and the key it takes. */
export interface ServerOptions {
  /** A loopback address (`isLoopback`); `defaultHost` in the CLI's settings. */
  readonly host: string
  /** The TCP port, or 0 for one the system picks. */
  readonly port: number
  /** The key in the key file. */
  readonly key: Redacted.Redacted
}

/**
 * The Engine's HTTP listener, serving `routes` on `options.host` and
 * `options.port`, a request whose `Expect` it does not meet and one that asks
 * for an upgrade among them, and answering a `CONNECT` with `answerConnect`,
 * until the Layer closes, which stops taking connections and waits for the
 * requests in flight. It refuses an address off loopback before it listens
 * (`OffLoopback`), so that nothing it starts is reachable from another
 * machine. The address it listens on is the `HttpServer`'s.
 */
export const layer = (
  options: ServerOptions
): Layer.Layer<HttpServer.HttpServer, OffLoopback | HttpServerError.ServeError, Fetcher.Fetcher | Batcher.Batcher> =>
  Layer.unwrap(Effect.gen(function*() {
    if (!isLoopback(options.host)) return yield* new OffLoopback({ host: options.host })
    const onConnect = yield* answerConnect(options.key)
    const server = () => {
      // No request is taken for an upgrade: the Engine serves none, so each, a WebSocket's included, goes to the
      // routes as any other, the key checked first, rather than to an upgrade's handling, which can answer one
      // before the key is read.
      const node = createServer({ shouldUpgradeCallback: () => false }).on("connect", onConnect)
      // A request with an `Expect` other than `100-continue` goes to the routes, as every other does, so that
      // one without the key is refused with `unauthorized` rather than given Node's bare 417.
      return node.on("checkExpectation", (request, response) => node.emit("request", request, response))
    }
    return HttpRouter.serve(routes(options.key), { disableListenLog: true, routerConfig }).pipe(
      Layer.provideMerge(NodeHttpServer.layerServer(server, { host: options.host, port: options.port }))
    )
  }))
