// SPDX-License-Identifier: AGPL-3.0-only
import { type Cause, Deferred, Duration, Effect, Exit, Queue, Schema, Scope, Stream } from "effect"
import { CdpConnectionClosed, type CdpError, CdpProtocolError, CdpTimeout } from "./Errors.ts"
import type { Commands, Events } from "./generated/protocol.ts"

/** The name of a protocol command, such as `"Page.navigate"`. */
export type CommandName = keyof Commands
/** The parameters of a protocol command. */
export type CommandParams<M extends CommandName> = Commands[M]["params"]
/** The result of a protocol command. */
export type CommandResult<M extends CommandName> = Commands[M]["result"]
/** The name of a protocol event, such as `"Page.loadEventFired"`. */
export type EventName = keyof Events
/** The parameters of a protocol event. */
export type EventParams<E extends EventName> = Events[E]

/**
 * Identifies an attached target. Commands sent without one go to the browser
 * itself; events from the browser itself carry none.
 */
export type SessionId = string

/** Options for sending one command. */
export interface SendOptions {
  /** The attached target that receives the command. Without one, the browser itself does. */
  readonly sessionId?: SessionId
  /** How long to wait for the answer. Defaults to 30 seconds. */
  readonly timeout?: Duration.Input
}

/** Parameters may be omitted when a command has no required ones. */
type SendArgs<M extends CommandName> = {} extends CommandParams<M> ? [params?: CommandParams<M>, options?: SendOptions]
  : [params: CommandParams<M>, options?: SendOptions]

/** A message channel to a browser: the pipe of a child process, or a socket. */
export interface Transport {
  /**
   * Every message from the browser. Ends when the connection does. Run it
   * once only: a second run would split the messages between the two.
   */
  readonly incoming: Stream.Stream<string, CdpConnectionClosed>
  readonly send: (message: string) => Effect.Effect<void, CdpConnectionClosed>
}

/** A connection to a browser over the Chrome DevTools Protocol. */
export interface Connection {
  /** Sends a command and waits for its result. */
  readonly send: <M extends CommandName>(method: M, ...args: SendArgs<M>) => Effect.Effect<CommandResult<M>, CdpError>
  /**
   * Subscribes to an event of one session, or of the browser itself when
   * `sessionId` is absent. The subscription starts when this effect runs, so
   * subscribe before sending the command that triggers the event. Events are
   * queued until the stream reads them; the stream ends after the last event
   * that arrived before the connection closed.
   */
  readonly listen: <E extends EventName>(
    event: E,
    sessionId?: SessionId
  ) => Effect.Effect<Stream.Stream<EventParams<E>>, never, Scope.Scope>
  /** Completes when the connection has ended. */
  readonly closed: Effect.Effect<void>
}

const defaultTimeout = Duration.seconds(30)

// Messages from the browser are validated as protocol frames. Their payloads
// are typed by the generated protocol rather than validated field by field:
// the browser is our own build of the protocol they are generated from.
const ResponseFrame = Schema.Struct({
  id: Schema.Int,
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Struct({
    code: Schema.Int,
    message: Schema.String,
    data: Schema.optionalKey(Schema.String)
  }))
})

const EventFrame = Schema.Struct({
  method: Schema.String,
  params: Schema.optionalKey(Schema.Unknown),
  sessionId: Schema.optionalKey(Schema.String)
})

const decodeFrame = Schema.decodeUnknownExit(Schema.fromJsonString(Schema.Union([ResponseFrame, EventFrame])))

interface Pending {
  readonly method: string
  readonly deferred: Deferred.Deferred<unknown, CdpError>
}

interface Listener {
  readonly sessionId: SessionId | undefined
  readonly queue: Queue.Queue<unknown, Cause.Done>
}

/**
 * Opens a CDP connection over a transport. The connection lives as long as the
 * scope: closing the scope stops reading, and every command still waiting for
 * an answer fails with `CdpConnectionClosed`.
 */
export const make = Effect.fn("Connection.make")(function*(transport: Transport) {
  const pending = new Map<number, Pending>()
  // Listeners by event name, so that each event is queued only for listeners
  // that asked for it.
  const listeners = new Map<string, Set<Listener>>()
  const closed = yield* Deferred.make<void>()
  let nextId = 1
  let closedReason: string | undefined

  const answer = (frame: typeof ResponseFrame.Type) => {
    const request = pending.get(frame.id)
    // Absent when the command has already timed out.
    if (request === undefined) return
    pending.delete(frame.id)
    Deferred.doneUnsafe(
      request.deferred,
      frame.error === undefined
        ? Exit.succeed(frame.result ?? {})
        : Exit.fail(
          new CdpProtocolError({
            method: request.method,
            code: frame.error.code,
            message: frame.error.message,
            ...(frame.error.data === undefined ? {} : { data: frame.error.data })
          })
        )
    )
  }

  const dispatch = (frame: typeof EventFrame.Type) => {
    for (const listener of listeners.get(frame.method) ?? []) {
      if (listener.sessionId === frame.sessionId) Queue.offerUnsafe(listener.queue, frame.params ?? {})
    }
  }

  const receive = (message: string): Effect.Effect<void> => {
    const frame = decodeFrame(message)
    if (Exit.isFailure(frame)) {
      return Effect.logWarning("Ignored a malformed message from the browser", message.slice(0, 200))
    }
    const value = frame.value
    return Effect.sync(() => "id" in value ? answer(value) : dispatch(value))
  }

  // Synchronous, so that no command or listener can register halfway through.
  const shutDown = (reason: string) =>
    Effect.sync(() => {
      if (closedReason !== undefined) return
      closedReason = reason
      for (const request of pending.values()) {
        Deferred.doneUnsafe(request.deferred, Exit.fail(new CdpConnectionClosed({ reason })))
      }
      pending.clear()
      for (const group of listeners.values()) {
        for (const listener of group) Queue.endUnsafe(listener.queue)
      }
      listeners.clear()
      Deferred.doneUnsafe(closed, Exit.void)
    })

  yield* transport.incoming.pipe(
    Stream.runForEach(receive),
    Effect.matchEffect({
      onFailure: (error) => shutDown(error.reason),
      onSuccess: () => shutDown("The browser closed the connection")
    }),
    Effect.forkScoped
  )
  yield* Effect.addFinalizer(() => shutDown("The connection was closed"))

  const send = <M extends CommandName>(method: M, ...[params, options]: SendArgs<M>) =>
    Effect.suspend(() => {
      if (closedReason !== undefined) return Effect.fail(new CdpConnectionClosed({ reason: closedReason }))
      // Registered in the same step as the check above, so that a connection
      // closing later always finds this command and fails it.
      const id = nextId++
      const deferred = Deferred.makeUnsafe<unknown, CdpError>()
      pending.set(id, { method, deferred })
      const timeout = options?.timeout ?? defaultTimeout
      return transport.send(JSON.stringify({
        id,
        method,
        params: params ?? {},
        ...(options?.sessionId === undefined ? {} : { sessionId: options.sessionId })
      })).pipe(
        Effect.andThen(Deferred.await(deferred)),
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () => Effect.fail(new CdpTimeout({ method, timeoutMs: Math.round(Duration.toMillis(timeout)) }))
        }),
        Effect.ensuring(Effect.sync(() => pending.delete(id))),
        // The one place an answer is trusted to match the generated types: the
        // browser is our own build of the protocol they are generated from.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        Effect.map((result) => result as CommandResult<M>)
      )
    }).pipe(Effect.withSpan("Connection.send", { attributes: { method } }))

  const listen = <E extends EventName>(event: E, sessionId?: SessionId) =>
    Effect.gen(function*() {
      const listener: Listener = { sessionId, queue: yield* Queue.unbounded<unknown, Cause.Done>() }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          if (closedReason !== undefined) {
            Queue.endUnsafe(listener.queue)
            return
          }
          const group = listeners.get(event) ?? new Set()
          listeners.set(event, group.add(listener))
        }),
        () => Effect.sync(() => listeners.get(event)?.delete(listener))
      )
      return Stream.fromQueue(listener.queue).pipe(
        // Trusted for the same reason as command results, above.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        Stream.map((params) => params as EventParams<E>)
      )
    })

  const connection: Connection = { send, listen, closed: Deferred.await(closed) }
  return connection
})
