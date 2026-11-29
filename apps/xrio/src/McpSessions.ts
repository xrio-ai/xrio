// SPDX-License-Identifier: AGPL-3.0-only
import { ByteSize, Clock, Deferred, Effect, Exit, Layer, Option, Schedule, Schema, Scope, Semaphore } from "effect"
import { HttpEffect, HttpIncomingMessage, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

/**
 * How long a session of the MCP server may go without a request before the
 * Engine ends it: 30 minutes from the end of its last request, or of the last
 * stream of its answers, so that a client that went away without ending its
 * session does not leave it held until the Engine stops. It is counted on a
 * clock that only goes forward, so that the system's clock set forward ends
 * no session early.
 */
export const sessionIdleMs = 30 * 60_000

/**
 * How many sessions the MCP server holds at once. An `initialize` that makes
 * one more ends the session idle longest, as `sessionIdleMs` counts, never the
 * one it made, so that clients that went away never lock a new one out. While
 * every other session has a request in flight or a stream open, none can be
 * ended, so the new one is: its client gets `503` with a JSON-RPC error.
 * Since the transport makes a session as it reads an `initialize`, before its
 * answer, `initialize`s reach it one at a time, each once its body has come:
 * so it holds one more than `maxSessions` at most, the one whose
 * `initialize` has the turn, until room is made for it or it is refused.
 *
 * What one costs is what the transport keeps of it: its `initialize`'s
 * capabilities, client info and `_meta`, bounded by the request's body alone,
 * `bounded`'s `maxBodyBytes`. No client needs more than a few kilobytes there,
 * but 64 opened by one holder of the key could make the Engine hold a multiple
 * of 64 times the body's bound, parsed JSON taking several times its text,
 * until each is ended: while it is in use, and after it until the first sweep
 * once it has been idle `sessionIdleMs`. That is a stated limit, which a
 * bound on an `initialize`'s body of its own would close.
 */
export const maxSessions = 64

/**
 * How long a client refused for `maxSessions` is told to wait before it
 * initializes again, as `Retry-After`: the sessions in use end as their
 * requests and streams do, which nothing here can foresee.
 */
export const retryAfterSeconds = 10

/** The JSON-RPC error code of a refusal for `maxSessions`, of the range JSON-RPC leaves to a server. */
export const atCapacityCode = -32000

/** How often the Engine looks for sessions idle past `sessionIdleMs`. */
export const sweepEveryMs = 60_000

/** The header of the Streamable HTTP transport that names a session, as Node gives it, in lower case. */
const sessionHeader = "mcp-session-id"

/** What the Engine keeps of one session: when it was last used, and what of it is in progress. */
interface McpSession {
  /** When its last request or stream ended, or, while one is in progress, when the last began. */
  lastUsedAt: number
  /** Its requests in flight, and its answers' streams still open. */
  inProgress: number
  /** Set once the Engine has begun to end it, and done once it has. */
  ending: Deferred.Deferred<void> | undefined
}

/** A JSON-RPC error answer, as the Engine writes the one it refuses an `initialize` with. */
const JsonRpcError = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.Union([Schema.Number, Schema.String, Schema.Null]),
  error: Schema.Struct({ code: Schema.Int, message: Schema.String })
})

/**
 * The answer to an `initialize` refused for `maxSessions`, in place of the
 * transport's: `503` with `Retry-After`, and a JSON-RPC error under the
 * `initialize`'s id, `id`, read from its own body, whatever form the
 * transport's answer takes, a stream of it too, with no session's id.
 */
const refusedAtCapacity = (id: string | number | null) =>
  HttpServerResponse.schemaJson(JsonRpcError)({
    jsonrpc: "2.0",
    id,
    error: {
      code: atCapacityCode,
      message: `The MCP server holds ${maxSessions} sessions, the most it keeps, and each has a request in flight or `
        + `an answer's stream open: initialize again once one has ended, after ${retryAfterSeconds} seconds`
    }
  }, { status: 503, headers: { "retry-after": String(retryAfterSeconds) } }).pipe(Effect.orDie)

/**
 * Whether `response`, to a request of a session, says the transport does not
 * have the session: its own answer to one, `404` with no body. A `404` with a
 * body is a JSON-RPC error of another kind, as a method a sessionless request
 * names that the server does not serve, which says nothing of the session.
 */
const isNoSuchSession = (response: HttpServerResponse.HttpServerResponse) =>
  response.status === 404 && response.body._tag === "Empty"

/** A JSON-RPC message's method and id, when it is one message that has a method. */
const decodeMethod = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({
    method: Schema.String,
    id: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String, Schema.Null]))
  }))
)

/** Whether a request may make a session, and the id its `initialize` has, for a refusal of it. */
type Opening = { readonly _tag: "Opens"; readonly id: string | number | null } | { readonly _tag: "Opens not" }
const opensNot: Opening = { _tag: "Opens not" }

/**
 * Whether `request` may make a session: a `POST` that names none and whose
 * body is one JSON-RPC `initialize`, read to the bound `bounded` sets for
 * every read at its path; the transport then reads the body again from this
 * read's cache.
 * Every such body is read first, whatever its headers, so that whether a
 * request takes the turn rests on no check of the transport's copied here:
 * one the transport refuses for its headers waits for its own body, within
 * the body's bound and the listener's timeouts, and holds back no other
 * client, since the turn is taken only once the body has come. A body that
 * cannot be read, or is something else, makes none, and the transport
 * answers it as it does without this.
 */
const opens = (request: HttpServerRequest.HttpServerRequest): Effect.Effect<Opening> =>
  request.method !== "POST" || request.headers[sessionHeader] !== undefined
    ? Effect.succeed(opensNot)
    : request.text.pipe(
      Effect.map((body): Opening => {
        const read = Option.getOrUndefined(decodeMethod(body))
        return read?.method === "initialize" ? { _tag: "Opens", id: read.id ?? null } : opensNot
      }),
      Effect.orElseSucceed(() => opensNot)
    )

/** The transport's own answer to a DELETE, as it adds its route for one. */
type EndRoute = (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<HttpServerResponse.HttpServerResponse>

/** What the middleware found of a request's session, as it counted it. */
type Admitted =
  | { readonly _tag: "None" }
  | { readonly _tag: "Ending"; readonly ended: Deferred.Deferred<void> }
  | { readonly _tag: "Counted"; readonly id: string; readonly session: McpSession }

/**
 * The MCP server's sessions as the Engine bounds them, around `transport`,
 * the transport's layer at `path`: each session the transport has given out
 * and not ended, by its id, which is the transport's and which nothing here
 * logs, traces or sends elsewhere. A sweep every `sweepEveryMs` ends those
 * idle past `sessionIdleMs`, and an `initialize` past `maxSessions` ends the
 * one idle longest, or is refused, until the Layer closes.
 *
 * The transport is built on the Engine's router, but that its route for a
 * DELETE at `path` is kept as it is added, so that the Engine ends a session
 * as a client's DELETE does: through the transport's own route, in the
 * Engine's process, with no request over the network. Its routes run within
 * a middleware that counts each request of a session from before the
 * transport reads it until the request's scope closes, which is once its
 * answer has been written, a stream of it included, however it ends, and that
 * reads each answer as written, after the transport's own pre-response
 * handlers, which set a session's id. A session with a request in flight or a
 * stream open is never ended: a request that comes while the Engine ends its
 * session waits until it has, and then has the transport's answer to a
 * session it does not have, `404`, as one after would.
 *
 * `maxBodyBytes` is the bound of every read of a request's body at `path`,
 * this middleware's and the transport's alike, which reads it again from
 * where the first read keeps it: no request makes the Engine hold more, and
 * one longer is the transport's JSON-RPC parse error.
 */
export const bounded = <E, R>(
  transport: Layer.Layer<never, E, R>,
  path: string,
  maxBodyBytes: number
): Layer.Layer<never, E, Exclude<R, HttpRouter.HttpRouter> | HttpRouter.HttpRouter> =>
  Layer.effectDiscard(Effect.gen(function*() {
    const router = yield* HttpRouter.HttpRouter
    // The clock of the Engine's layer, which each request's time is read from too, so that the sweep and the
    // requests count time alike, on its monotonic time.
    const clock = yield* Clock.Clock
    const now = () => Number(clock.monotonicTimeNanosUnsafe()) / 1_000_000
    const sessions = new Map<string, McpSession>()
    // The turn of a request that may make a session, which the transport makes as it reads an `initialize`.
    const opening = yield* Semaphore.make(1)
    let endRoute: EndRoute | undefined

    // Ends the session `id` through the transport's own route for a DELETE, unless it is in use, and lets go of it
    // once the transport has answered.
    // With `idleOnly`, as the sweep ends one, only if it is still idle past `sessionIdleMs` as it is reached.
    // With `ownInitialize`, of a session whose one thing in progress is its own `initialize`, whose client will not
    // get the session.
    const end = Effect.fn("McpSessions.end")(
      function*(id: string, options: { readonly idleOnly?: boolean; readonly ownInitialize?: boolean } = {}) {
        const session = sessions.get(id)
        const inUse = session !== undefined && session.inProgress > (options.ownInitialize === true ? 1 : 0)
        if (session === undefined || inUse || session.ending !== undefined || endRoute === undefined) {
          return
        }
        if (options.idleOnly === true && now() - session.lastUsedAt < sessionIdleMs) return
        const ended = Deferred.makeUnsafe<void>()
        session.ending = ended
        const request = HttpServerRequest.fromWeb(
          new Request(`http://127.0.0.1/`, { method: "DELETE", headers: { [sessionHeader]: id } })
        )
        yield* endRoute(request).pipe(
          Effect.ignore,
          Effect.ensuring(Effect.sync(() => {
            sessions.delete(id)
            Deferred.doneUnsafe(ended, Effect.void)
          }))
        )
      }
    )

    // How many sessions are held and not being ended.
    const held = () => [...sessions.values()].filter((session) => session.ending === undefined).length

    // Ends the sessions idle longest while more than `maxSessions` are held, never one in progress, as the session
    // an `initialize` being answered made is.
    // The candidates are read again after each end, so that one with a request in flight when `end` reaches it,
    // which `end` keeps, gives way to the next idle one rather than to a refusal; each pass ends one, or finds it
    // in use and so no longer a candidate, so the passes come to an end.
    const endPastBound: Effect.Effect<void> = Effect.suspend(() => {
      if (held() <= maxSessions) return Effect.void
      const idleLongest = [...sessions]
        .filter(([, session]) => session.inProgress === 0 && session.ending === undefined)
        .toSorted(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)[0]
      if (idleLongest === undefined) return Effect.void
      return end(idleLongest[0]).pipe(Effect.andThen(endPastBound))
    })

    const sweep = Effect.suspend(() => {
      const at = now()
      const idle = [...sessions]
        .filter(([, session]) =>
          session.inProgress === 0 && session.ending === undefined && at - session.lastUsedAt >= sessionIdleMs
        )
        .map(([id]) => id)
      return Effect.forEach(idle, (id) => end(id, { idleOnly: true }), { discard: true })
    })
    yield* sweep.pipe(Effect.repeat(Schedule.spaced(sweepEveryMs)), Effect.forkScoped)

    // Finds the request's session and counts it, at once, so that no end begins between the look and the count.
    const admit = (id: string | undefined): Admitted => {
      const session = id === undefined ? undefined : sessions.get(id)
      if (id === undefined || session === undefined) return { _tag: "None" }
      if (session.ending !== undefined) return { _tag: "Ending", ended: session.ending }
      session.inProgress += 1
      session.lastUsedAt = now()
      return { _tag: "Counted", id, session }
    }

    // Marks the end of one request of `session`, with its answer's stream if it has one.
    const finished = (admitted: Admitted) =>
      Effect.sync(() => {
        if (admitted._tag !== "Counted") return
        admitted.session.inProgress -= 1
        admitted.session.lastUsedAt = now()
      })

    // Reads the answer to a request of a session as written: lets go of the session when the answer ends it or
    // says the transport does not have it.
    const lettingGo = (method: string, id: string, session: McpSession) =>
      HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.sync(() => {
          if ((method === "DELETE" && response.status < 300) || isNoSuchSession(response)) {
            if (sessions.get(id) === session) sessions.delete(id)
          }
          return response
        })
      )

    // Reads an answer that gives a session's id, an `initialize`'s, as written: learns of the session, and ends
    // others past `maxSessions`; when none of the others can be ended, ends this one, and answers its client with
    // `refusedAtCapacity` in place of the transport's answer. An answer that names a session its client does not
    // get, as Effect's `499` for a client that left before it was written or any other of `300` or more, ends the
    // session at once: the transport keeps one it has made whatever becomes of its answer, and its client is not
    // to use it, so nothing else would end it but the sweep. Every end in progress is waited for before the
    // count, each until the transport has answered its DELETE, so that a session still held there is counted.
    // The turn, when the request took it, is let go once this has counted the session or refused it, so that an
    // answer its client reads slowly holds back no other `initialize`: the session stays counted in progress.
    const learning = (asked: Opening, own: { session: McpSession | undefined }, letGo: Effect.Effect<void>) =>
      HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.gen(function*() {
          const given = response.headers[sessionHeader]
          if (given === undefined || sessions.has(given)) return response
          // In progress until its `initialize`'s request ends, its answer written, so that no end reaches it before.
          const made: McpSession = { lastUsedAt: now(), inProgress: 1, ending: undefined }
          sessions.set(given, made)
          own.session = made
          if (response.status >= 300) {
            yield* end(given, { ownInitialize: true })
            return response
          }
          yield* endsDone
          yield* endPastBound
          if (held() <= maxSessions) return response
          yield* end(given, { ownInitialize: true })
          return yield* refusedAtCapacity(asked._tag === "Opens" ? asked.id : null)
        }).pipe(Effect.ensuring(letGo))
      )

    // The ends in progress, each until the transport has answered its DELETE.
    const endsInProgress = () =>
      [...sessions.values()].flatMap((session) => session.ending === undefined ? [] : [session.ending])

    // Waits until no end is in progress: the sweep's ends run one at a time, each finishing, so this ends.
    const endsDone: Effect.Effect<void> = Effect.suspend(() => {
      const ends = endsInProgress()
      return ends.length === 0
        ? Effect.void
        : Effect.forEach(ends, Deferred.await, { discard: true }).pipe(Effect.andThen(endsDone))
    })

    // Every read of a request's body at `path`, this middleware's and the transport's, which reads it again from
    // where the first read keeps it, takes `maxBodyBytes` as its bound: one setting of it, for every request.
    const tracked = HttpRouter.middleware((app) =>
      Effect.gen(function*() {
        const request = yield* HttpServerRequest.HttpServerRequest
        const admitted = yield* Effect.acquireRelease(
          Effect.sync(() => admit(request.headers[sessionHeader])),
          finished
        )
        if (admitted._tag === "Ending") {
          // Once it has ended, the transport answers as it does a session it does not have.
          yield* Deferred.await(admitted.ended)
        }
        if (admitted._tag !== "Counted") {
          const opened = yield* opens(request)
          // The turn, once taken, held in a scope of its own within the request's, which `learning` closes once it
          // has counted the session or refused it, and the request's scope closes in any case: so the permit and
          // its release are taken in one uninterruptible step, as `takeScoped` takes them, and a second close does
          // nothing.
          const turn = yield* Scope.fork(yield* Scope.Scope)
          const letGo = Scope.close(turn, Exit.void)
          if (opened._tag === "Opens") {
            // One at a time, once its body has come and once no end is in progress, until `learning` has counted
            // the session or refused it: so the transport, which makes a session as it reads an `initialize`, holds
            // one more than `maxSessions` at most, the one whose `initialize` has the turn, until `learning` makes
            // room for it or refuses it. Room is made only once the transport has made the session, so a request it
            // refuses ends no other.
            yield* opening.takeScoped(1).pipe(Scope.provide(turn))
            yield* endsDone
          }
          // The session this request's answer makes, counted in progress until the request ends.
          const own: { session: McpSession | undefined } = { session: undefined }
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (own.session === undefined) return
              own.session.inProgress -= 1
              own.session.lastUsedAt = now()
            })
          )
          // Read on every exit of the transport's handling, an interruption by a client that left among them.
          return yield* Effect.onExit(app, () => learning(opened, own, letGo))
        }
        const response = yield* app
        yield* lettingGo(request.method, admitted.id, admitted.session)
        return response
      }).pipe(Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBodyBytes)))
    ).layer

    const keeping = HttpRouter.HttpRouter.of({
      ...router,
      add: (method, route, handler, options) => {
        if (method === "DELETE" && route === path && typeof handler === "function") {
          // The route's context is the router's, per request, and so not known here; the transport's route for a
          // DELETE reads only the request's headers, which it is given, and the tests end sessions through it.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion
          endRoute = handler as EndRoute
        }
        return router.add(method, route, handler, options)
      }
    })

    yield* Layer.build(transport.pipe(
      Layer.provide(tracked),
      Layer.provide(Layer.succeed(HttpRouter.HttpRouter, keeping))
    ))
    // A transport that added no DELETE route at `path` as a function, as a later Effect might: no session could be
    // ended, so the Engine does not start with a bound it cannot keep.
    yield* Effect.suspend(() =>
      endRoute === undefined
        ? Effect.die(new Error(`The MCP transport added no route for a DELETE at ${path} to end sessions by`))
        : Effect.void
    )
  }))
