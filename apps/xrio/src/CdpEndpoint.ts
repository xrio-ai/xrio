// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest"
import { Internal, InvalidRequest, NotFound } from "@xrio/contract"
import { type CdpError, ConfinedClient } from "@xrio/driver"
import { SessionPool } from "@xrio/engine"
import {
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  Match,
  Option,
  Queue,
  type Redacted,
  Schema,
  Stream,
  type Types
} from "effect"
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { NetAddress } from "effect/net"
import * as Socket from "effect/socket/Socket"
import { randomUUID } from "node:crypto"
import type { IncomingHttpHeaders, IncomingMessage } from "node:http"
import * as Server from "./Server.ts"

/**
 * The address the raw CDP endpoint listens on, always: this machine's own,
 * over IPv4, whatever address the Engine's other listener is given, so that
 * no setting of that one exposes this one to another machine.
 */
export const host = "127.0.0.1"

/**
 * The one path the endpoint serves, as a WebSocket, where Chrome serves a
 * browser's: `ws://127.0.0.1:<port>/devtools/browser`, written so, with no
 * byte of it percent-encoded. It takes no id: each connection gets a Session
 * of its own, so none is chosen by its URL.
 */
export const path = "/devtools/browser"

/** The raw CDP endpoint, once it listens: the URL a DevTools client connects to. */
export class CdpEndpoint extends Context.Service<CdpEndpoint, { readonly url: string }>()("xrio/xrio/CdpEndpoint") {}

/** The endpoint could not listen on its port, as when another process holds it. */
class CdpEndpointUnavailable extends Schema.TaggedError<CdpEndpointUnavailable>()("CdpEndpointUnavailable", {
  port: Schema.Int,
  reason: Schema.String
}) {}

/** Where the endpoint listens, and the key it takes. */
export interface CdpEndpointOptions {
  /** The TCP port on `host`, or 0 for one the system picks. */
  readonly port: number
  /** The key in the key file, which every connection sends as `Authorization: Bearer <key>`. */
  readonly key: Redacted.Redacted
}

/**
 * Whether `header`, a request's `Host`, names the endpoint itself: its own
 * address, or `localhost`, in any case, with the port it listens on, which a
 * client writes but for port 80. Any other is a name that a web page made
 * resolve to this machine, as a page that rebinds its own name's address does,
 * so that its requests reach the endpoint as the page's own origin's.
 */
const namesEndpoint = (header: string | undefined, port: number): boolean => {
  if (header === undefined) return false
  const names = [host, "localhost"]
  const given = header.toLowerCase()
  return names.some((name) => given === `${name}:${port}` || (port === 80 && given === name))
}

/**
 * Why a request to the endpoint on `port` comes from a web page or by a name
 * not its own, which it refuses before its key is read, a `CONNECT` too; or
 * nothing:
 *
 * - **An `Origin` header**, of any value, is refused, whatever key it gives.
 *   A browser sends one with every WebSocket it opens, every request a page
 *   makes in CORS mode and every one but a GET or a HEAD, `null` from a file
 *   or a sandboxed frame. A page's GET or HEAD to another origin without
 *   CORS, as a `no-cors` fetch, an image or a navigation, carries none, and
 *   is refused for the key instead: the browser leaves a page's own
 *   `Authorization` header out of such a request, which carries only the
 *   CORS-safelisted headers a page sets, and one that sends the page's
 *   `Authorization` is a CORS request, which carries an `Origin`. The
 *   browser's own HTTP authentication may still add an `Authorization` of a
 *   scheme such as Basic, which the endpoint refuses: it takes the key as
 *   `Bearer` alone. A DevTools client such as Playwright, Puppeteer or
 *   Node's own `WebSocket` sends no `Origin`.
 * - **A `Host` that does not name the endpoint** (`namesEndpoint`) is
 *   refused, against a page that rebinds its own name to this machine, whose
 *   GET and HEAD requests are then of its own origin, carry no `Origin`, and
 *   may carry any header the page sets, `Authorization` among them, but
 *   never a `Host` of its choosing, which no page can set: they name the
 *   page's own host. So is a request with no `Host`, or with more than one,
 *   of which Node keeps the first alone.
 *
 * Both are read from `request` as Node took it, as the client sent them:
 * Effect's request gives an absolute-form target's authority as its `Host`.
 */
const refusedFirst = (
  request: { readonly headers: IncomingHttpHeaders; readonly rawHeaders: ReadonlyArray<string> },
  port: number
) => {
  const { headers } = request
  if (headers["origin"] !== undefined) {
    return new InvalidRequest({
      message: "The raw CDP endpoint takes no request a web page makes: one with an Origin header is refused"
    })
  }
  const named = headers["host"]
  // Each header's name, then its value, as the client wrote them.
  const hosts = request.rawHeaders.filter((field, index) => index % 2 === 0 && field.toLowerCase() === "host")
  if (hosts.length !== 1 || typeof named !== "string" || !namesEndpoint(named, port)) {
    return new InvalidRequest({
      message: `The raw CDP endpoint takes requests to ${host}:${port} or localhost:${port} alone`
    })
  }
  return undefined
}

/**
 * A request with the key for anything the endpoint does not serve:
 * `not_found`, in the contract's shape, quoting nothing of the request, whose
 * target may hold what its client would not have written anywhere. Each
 * answer has a request id of its own.
 */
const notServed = (requestId?: string) =>
  Server.answerWith(
    new NotFound({ message: `The raw CDP endpoint serves nothing but ${path}, as a WebSocket` }),
    requestId === undefined ? {} : { requestId }
  )

/**
 * Runs `app`, the endpoint's routes, only for a request that `refusal` does
 * not refuse, one with no `Origin` and by the endpoint's own name
 * (`refusedFirst`), and then only with the Engine's key, in that order, each
 * refused before anything more of it is read: no web page can make one.
 * The key, and the target's form, are checked as the Engine's other listener
 * checks them (`Server.requireKey`), but that a path holding a `;` is
 * answered as any other path the endpoint does not serve, quoting nothing of
 * it. A defect of the routes is answered `internal`, its cause logged first
 * (`Server.answerDefects`).
 */
const checked = (
  key: Redacted.Redacted,
  refusal: (request: HttpServerRequest.HttpServerRequest) => InvalidRequest | undefined
) => {
  const withKey = Server.requireKey(key, { example: path, semicolon: () => notServed() })
  return (app: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>) =>
    Effect.gen(function*() {
      const refused = refusal(yield* HttpServerRequest.HttpServerRequest)
      if (refused !== undefined) return yield* Server.answerWith(refused)
      return yield* withKey(Server.answerDefects(app))
    })
}

/** Whether a request whose `Upgrade` header is `upgrade` asks to become a WebSocket, which the listener takes. */
const asksForWebSocket = (upgrade: string | undefined) => upgrade?.toLowerCase() === "websocket"

/** A WebSocket's key, as RFC 6455 gives it: 16 bytes in base64. */
const webSocketKey = /^[+/0-9A-Za-z]{22}==$/

/** The endpoint's refusal of a WebSocket's opening handshake that `lacks` what RFC 6455 gives one. */
const handshakeRefusal = (lacks: string) =>
  `The raw CDP endpoint takes a WebSocket's opening handshake as RFC 6455 gives it, with ${lacks}`

/**
 * Why the endpoint refuses a WebSocket's opening handshake, before any
 * Session starts; or nothing. It refuses one without what the server's
 * WebSocket library takes, a `Sec-WebSocket-Key` of 16 bytes in base64,
 * which RFC 6455 gives, and a `Sec-WebSocket-Version` of 13, which it gives,
 * or 8, an earlier draft's, which the library takes too, so that no
 * Session starts for a handshake the library would refuse; and, by its own
 * rule, one that offers a subprotocol, since it speaks none: the library
 * would answer with the first one offered, and a DevTools client offers
 * none.
 */
const handshakeProblem = (headers: Readonly<Record<string, string | undefined>>) => {
  const key = headers["sec-websocket-key"]
  if (key === undefined || !webSocketKey.test(key)) return handshakeRefusal("a Sec-WebSocket-Key of 16 bytes in base64")
  const version = headers["sec-websocket-version"]
  if (version !== "13" && version !== "8") return handshakeRefusal("a Sec-WebSocket-Version of 13")
  if (headers["sec-websocket-protocol"] !== undefined) {
    return "The raw CDP endpoint speaks no WebSocket subprotocol: send no Sec-WebSocket-Protocol"
  }
  return undefined
}

/** What went wrong with the browser, for a Session that could not start and a connection that closed alike. */
const browserProblem = (error: Exclude<CdpError, { readonly _tag: "CdpTargetGone" }>) =>
  Match.valueTags(error, {
    CdpProtocolError: (refused) => `the browser refused ${refused.method}: ${refused.message}`,
    CdpConnectionClosed: (closed) => closed.reason,
    CdpTimeout: (late) => `the browser did not answer ${late.method} in time`,
    CdpMessageTooLarge: (long) => `the browser's answer to ${long.method} was too long to read`
  })

/** Why a Session could not start for a connection, as each kind of failure says it. */
const notStarted = (error: Effect.Error<ReturnType<SessionPool.SessionPool["Service"]["fresh"]>>) =>
  Match.valueTags(error, {
    CountryUnavailable: (unavailable) => unavailable.reason,
    OsUnavailable: (unavailable) => unavailable.reason,
    HeadedUnavailable: (unavailable) => unavailable.reason,
    InvalidProxySource: (invalid) => `the Proxy Source: ${invalid.reason}`,
    RelayUnavailable: (unavailable) => `the Relay: ${unavailable.reason}`,
    PersonaUnavailable: (unavailable) => `no Persona for the Session: ${unavailable.reason}`,
    CdpTargetGone: (gone) => `the browser's target went away during ${gone.method}`,
    CdpProtocolError: browserProblem,
    CdpConnectionClosed: browserProblem,
    CdpTimeout: browserProblem,
    CdpMessageTooLarge: browserProblem
  })

/** Why a client's connection closed, for its close frame and the log. */
const whyClosed = (error: CdpError | ConfinedClient.ClientConnectionEnded | Socket.SocketError) =>
  Match.valueTags(error, {
    ClientConnectionEnded: (ended) => ended.reason,
    CdpTargetGone: () => "the client's browser channel closed",
    SocketError: () => "the client's WebSocket failed",
    CdpProtocolError: browserProblem,
    CdpConnectionClosed: browserProblem,
    CdpTimeout: browserProblem,
    CdpMessageTooLarge: browserProblem
  })

/**
 * The longest reason a WebSocket's close may give, in bytes: what is left of
 * the 125 a control frame holds once its two bytes of code are written.
 */
const maxCloseReasonBytes = 123

/**
 * `reason` cut to what a close frame holds, a code point at a time from its
 * end, so that no character is split, one of two UTF-16 units included.
 */
const closeReason = (reason: string) => {
  const characters = Array.from(reason)
  while (Buffer.byteLength(characters.join("")) > maxCloseReasonBytes) characters.pop()
  return characters.join("")
}

/**
 * Serves one DevTools client on `socket`, a WebSocket, confined to `session`
 * (`ConfinedClient.serve`), until it disconnects. Each message is one text
 * frame, as a DevTools client writes and reads one. Should the client be
 * served no more, as when the Session's browser has gone, the socket is
 * closed with code 1011 and why.
 */
const serveSocket = Effect.fn("CdpEndpoint.serveSocket")(function*(
  session: SessionPool.Session,
  socket: Socket.Socket
) {
  // The reader first, which completes the WebSocket's handshake.
  const pull = yield* Socket.readerString(socket)
  const writer = yield* socket.writer
  // Each message the browser sends the client, in the order the connection read them, written one after another.
  const outgoing = yield* Queue.unbounded<string>()
  const writing = yield* Stream.fromQueue(outgoing).pipe(Stream.runForEach(writer.write), Effect.forkScoped)
  const client: ConfinedClient.Client = {
    // The client's frames until it closes the socket, however it closes it.
    messages: Stream.fromPull(Effect.succeed(pull)).pipe(Stream.catchTag("SocketError", () => Stream.empty)),
    send: (message) => {
      Queue.offerUnsafe(outgoing, message)
    }
  }
  yield* Effect.logInfo("A DevTools client connected to the raw CDP endpoint").pipe(
    Effect.annotateLogs({ "session.id": session.id })
  )
  const served = yield* ConfinedClient.serve(session.browserContext, session.follow, client).pipe(
    // The writing ends only should the socket fail, which ends the serving too.
    Effect.raceFirst(Fiber.join(writing)),
    Effect.exit
  )
  if (Exit.isFailure(served)) {
    const why = Option.match(Exit.findErrorOption(served), {
      onNone: () => "the client could not be served",
      onSome: whyClosed
    })
    yield* Effect.logWarning("The raw CDP endpoint closed a client's connection").pipe(
      Effect.annotateLogs({ "session.id": session.id, reason: why })
    )
    yield* Effect.ignore(writer.write(new Socket.CloseEvent(1011, closeReason(why))))
  } else {
    yield* Effect.logInfo("A DevTools client disconnected from the raw CDP endpoint").pipe(
      Effect.annotateLogs({ "session.id": session.id })
    )
  }
})

/**
 * The endpoint's one operation: a WebSocket at `path`, written so, with no
 * query, for which a Client Session starts, of the pool's, with its pop-ups'
 * dialogs left to the client, before the WebSocket opens, and is discarded
 * once it closes. A Session that cannot start is answered with `internal`,
 * and no WebSocket opens. A query is refused, so that nothing in a URL
 * chooses anything of the Session, a browser flag, a Persona or a Proxy
 * Source among them, nor does any header: the Session's options are the
 * Engine's, and none of the request's. Before any Session starts, a request
 * that Node does not hand over as a WebSocket's upgrade, as one without
 * `Connection: Upgrade`, is refused too, and so is one whose handshake the
 * endpoint refuses (`handshakeProblem`); and a target that only decodes to
 * `path`, as `/devtools/%62rowser`, is answered as one the endpoint does not
 * serve. A WebSocket served is answered, in the log, with its handshake's
 * 101. It runs in a span of its own, `CdpEndpoint.devtools`, that records
 * its request id, which its answers and log lines carry, and the Session's
 * id once it has one.
 */
const devtools = (pool: SessionPool.SessionPool["Service"]) =>
  Effect.suspend(() => {
    const requestId = randomUUID()
    return Effect.gen(function*() {
      const request = yield* HttpServerRequest.HttpServerRequest
      if (request.url.includes("?")) {
        return yield* Server.answerWith(
          new InvalidRequest({
            message: "The raw CDP endpoint takes no query: nothing in its URL chooses what a connection's Session is"
          }),
          { requestId }
        )
      }
      if (request.url !== path) return yield* notServed(requestId)
      // Only a request Node hands over as an upgrade can become a WebSocket: one with `Connection: Upgrade` whose
      // `Upgrade` the listener takes (`asksForWebSocket`). Its socket comes without its handshake, which the
      // socket's reader completes.
      const socket = yield* Effect.option(request.upgrade)
      if (Option.isNone(socket)) {
        return yield* Server.answerWith(
          new InvalidRequest({ message: `The raw CDP endpoint serves ${path} as a WebSocket alone` }),
          { requestId }
        )
      }
      const problem = handshakeProblem(request.headers)
      if (problem !== undefined) {
        return yield* Server.answerWith(new InvalidRequest({ message: problem }), { requestId })
      }
      return yield* pool.fresh({ leavesDialogs: true }).pipe(
        Effect.matchEffect({
          onFailure: (error) =>
            Server.answerWith(new Internal({ message: `The Session could not start: ${notStarted(error)}` }), {
              requestId
            }),
          onSuccess: (session) =>
            Effect.annotateCurrentSpan("session.id", session.id).pipe(
              Effect.andThen(serveSocket(session, socket.value)),
              // What the log records of it: the WebSocket library wrote the 101, and nothing more is written.
              Effect.as(HttpServerResponse.empty({ status: 101 }))
            )
        }),
        // The Session lasts as long as its client's WebSocket.
        Effect.scoped
      )
    }).pipe(
      Effect.withSpan("CdpEndpoint.devtools", { attributes: { "request.id": requestId } }),
      Effect.annotateLogs({ requestId })
    )
  })

/**
 * The raw CDP endpoint, off unless the Engine's settings turn it on: a
 * listener of its own, on `host` alone at `options.port`, where each
 * WebSocket a DevTools client opens at `path`, such as Playwright's
 * `connectOverCDP`, drives a Client Session of its own, confined to it
 * (`ConfinedClient.serve`), and discarded once the client disconnects. Every
 * request must carry no `Origin`, name the endpoint, and give the key in the
 * key file, so that no web page is served (`checked`); a `CONNECT` is
 * refused for its `Origin` or `Host` the same way, before its key is read,
 * and is otherwise answered as the other listener answers one
 * (`Server.answerConnect`). Each answer is logged and traced in the Engine's
 * own server span, which names its route and never its URL
 * (`Server.inServerSpan`), and reads a request's key, for the trace it may
 * join, only once its `Origin` and `Host` are taken. It serves no discovery,
 * no `/json/version`: a client is given the WebSocket's URL, which
 * `CdpEndpoint` holds, built from the address the listener holds. Closing
 * the Layer closes every client's WebSocket, with code 1001, and so their
 * Sessions.
 */
export const layer = (options: CdpEndpointOptions) =>
  Layer.unwrap(Effect.gen(function*() {
    const pool = yield* SessionPool.SessionPool
    // Only a WebSocket's request for an upgrade is taken as one, after the checks of the routes, which run first.
    const server = Server.nodeServer(
      // The port the socket was taken on, as the listener's own is known only once it listens.
      yield* Server.answerConnect(options.key, (request) => refusedFirst(request, request.socket.localPort ?? 0)),
      (request: IncomingMessage) => asksForWebSocket(request.headers.upgrade)
    )
    const served = Layer.unwrap(Effect.gen(function*() {
      const { address } = yield* HttpServer.HttpServer
      // Bound to `host`, an IPv4 address, so the address it holds is one.
      if (address._tag !== "InetAddressV4") return yield* Effect.die("The raw CDP endpoint listens on IPv4 alone")
      // The one refusal of a request's `Origin` and `Host`, which its span and its checks both take, as the client
      // sent them: Effect's request gives an absolute-form target's authority as its `Host`.
      const refusal = (request: HttpServerRequest.HttpServerRequest) =>
        refusedFirst(NodeHttpServerRequest.toIncomingMessage(request), address.port)
      const routes = Layer.mergeAll(
        // Each route records itself for the request's span and log line (`Server.recordRoute`).
        Layer.mergeAll(HttpRouter.add("GET", path, devtools(pool)), HttpRouter.add("*", "/*", notServed())).pipe(
          Layer.provide(Server.recordRoute)
        ),
        HttpRouter.middleware(checked(options.key, refusal), { global: true }),
        Server.effectsServerSpanOff
      )
      return Layer.merge(
        // In the Engine's own server span, as the REST listener's requests are, which names a request's route and
        // never its URL, in a span or a log line: a refused target, which holds what its client wrote, is in none.
        HttpRouter.serve(routes, {
          ...Server.serveOptions,
          // Its key read, for the span's trace, only once the request's `Origin` and `Host` are taken.
          middleware: Server.inServerSpan(options.key, refusal),
          disableListenLog: true
        }).pipe(Layer.provide(Server.effectsServerSpanOff)),
        Layer.succeed(CdpEndpoint, { url: `ws://${NetAddress.formatIp(address.address)}:${address.port}${path}` })
      )
    }))
    return served.pipe(
      Layer.provide(NodeHttpServer.layerServer(server, { host, port: options.port })),
      Layer.catchTag("ServeError", (error) =>
        Layer.effect(
          CdpEndpoint,
          Effect.fail(new CdpEndpointUnavailable({ port: options.port, reason: String(error.cause) }))
        ))
    )
  }))
