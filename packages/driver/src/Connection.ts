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
/** An event with its name, as `listenAll` delivers it. */
export type EventMessage<E extends EventName> = {
  readonly [K in E]: { readonly method: K; readonly params: EventParams<K> }
}[E]
/** An event with its name and the channel it arrived on, as `listenEverywhere` delivers it. */
export type ChannelEventMessage<E extends EventName> = EventMessage<E> & {
  /** The channel of the attached target it arrived on; absent for the browser's own. */
  readonly cdpSessionId: CdpSessionId | undefined
}

/**
 * Identifies the protocol's channel to one attached target, such as a page,
 * as returned by `Target.attachToTarget`. Not to be confused with a Session.
 */
export type CdpSessionId = string

/** Options for sending one command. */
export interface SendOptions {
  /** How long to wait for the answer. Defaults to 30 seconds. */
  readonly timeout?: Duration.Input
}

/**
 * The arguments that follow a command's name. Parameters may be omitted when
 * the command has no required ones.
 */
export type CommandArgs<M extends CommandName> = {} extends CommandParams<M>
  ? [params?: CommandParams<M>, options?: SendOptions]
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

/** The commands and events of the browser itself, or of one attached target. */
export interface Channel {
  /** Sends a command and waits for its result. */
  readonly send: <M extends CommandName>(
    method: M,
    ...args: CommandArgs<M>
  ) => Effect.Effect<CommandResult<M>, CdpError>
  /**
   * Subscribes to an event. The subscription starts when this effect runs, so
   * subscribe before sending the command that triggers the event. Events are
   * queued until the stream reads them; the stream ends after the last event
   * that arrived before the connection closed, or before the subscription's
   * scope closed.
   */
  readonly listen: <E extends EventName>(event: E) => Effect.Effect<Stream.Stream<EventParams<E>>, never, Scope.Scope>
  /** Subscribes to several events at once, delivered in the order they arrived, as `listen` does. */
  readonly listenAll: <const E extends EventName>(
    events: ReadonlyArray<E>
  ) => Effect.Effect<Stream.Stream<EventMessage<E>>, never, Scope.Scope>
}

/**
 * A connection to a browser over the Chrome DevTools Protocol. As a `Channel`,
 * it reaches the browser itself.
 */
export interface Connection extends Channel {
  /** The channel of one attached target. */
  readonly attached: (cdpSessionId: CdpSessionId) => Channel
  /**
   * Subscribes to events on every channel at once, the browser's and every
   * attached target's, each with the channel it arrived on, as `listenAll`
   * does on one. Auto-attach reports a target's children on that target's
   * own channel, so following every target takes every channel.
   */
  readonly listenEverywhere: <const E extends EventName>(
    events: ReadonlyArray<E>
  ) => Effect.Effect<Stream.Stream<ChannelEventMessage<E>>, never, Scope.Scope>
  /** Completes when the connection has ended. */
  readonly closed: Effect.Effect<void>
  /**
   * Ends the connection at once, for `reason`, without waiting for the
   * browser: every command waiting for an answer, and every later one, fails
   * with `CdpConnectionClosed`, and `closed` completes. For a browser that no
   * longer answers, whose scope would otherwise wait out each command it
   * sends as it closes. Closing that scope still stops the browser.
   */
  readonly abandon: (reason: string) => Effect.Effect<void>
}

/** How long a command waits for the browser's answer unless it says otherwise. */
export const defaultTimeout = Duration.seconds(30)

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

interface ReceivedEvent {
  readonly method: string
  readonly params: unknown
  readonly cdpSessionId: CdpSessionId | undefined
}

// The channel of a listener that receives every channel's events.
const everyChannel = Symbol("everyChannel")

interface Listener {
  /** The channel whose events it receives: a target's, the browser's (none), or every channel. */
  readonly channel: CdpSessionId | undefined | typeof everyChannel
  readonly queue: Queue.Queue<ReceivedEvent, Cause.Done>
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
      if (listener.channel === everyChannel || listener.channel === frame.sessionId) {
        Queue.offerUnsafe(listener.queue, {
          method: frame.method,
          params: frame.params ?? {},
          cdpSessionId: frame.sessionId
        })
      }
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

  const request = (method: string, params: unknown, options: SendOptions | undefined, cdpSessionId?: CdpSessionId) =>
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
        ...(cdpSessionId === undefined ? {} : { sessionId: cdpSessionId })
      })).pipe(
        Effect.andThen(Deferred.await(deferred)),
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () => Effect.fail(new CdpTimeout({ method, timeoutMs: Math.round(Duration.toMillis(timeout)) }))
        }),
        Effect.ensuring(Effect.sync(() => pending.delete(id)))
      )
    }).pipe(Effect.withSpan("Connection.send", { attributes: { method } }))

  const subscribe = (events: ReadonlyArray<string>, channel: Listener["channel"]) =>
    Effect.gen(function*() {
      const listener: Listener = { channel, queue: yield* Queue.unbounded<ReceivedEvent, Cause.Done>() }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          if (closedReason !== undefined) {
            Queue.endUnsafe(listener.queue)
            return
          }
          for (const event of events) listeners.set(event, (listeners.get(event) ?? new Set()).add(listener))
        }),
        // Ended as well as removed, so that a stream still read once its
        // scope closes ends after the events that came before.
        () =>
          Effect.sync(() => {
            for (const event of events) listeners.get(event)?.delete(listener)
            Queue.endUnsafe(listener.queue)
          })
      )
      return Stream.fromQueue(listener.queue)
    })

  const channel = (cdpSessionId?: CdpSessionId): Channel => ({
    send: <M extends CommandName>(method: M, ...[params, options]: CommandArgs<M>) =>
      request(method, params, options, cdpSessionId).pipe(
        // One of the two places where payloads are trusted to match the
        // generated types: the browser is our own build of the protocol they
        // are generated from.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        Effect.map((result) => result as CommandResult<M>)
      ),
    listen: <E extends EventName>(event: E) =>
      subscribe([event], cdpSessionId).pipe(
        // The other place, trusted for the same reason.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        Effect.map(Stream.map((received) => received.params as EventParams<E>))
      ),
    listenAll: <const E extends EventName>(events: ReadonlyArray<E>) =>
      subscribe(events, cdpSessionId).pipe(
        // Trusted like `listen`: the method names an event of the same protocol.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        Effect.map(Stream.map(({ method, params }) => ({ method, params }) as EventMessage<E>))
      )
  })

  const connection: Connection = {
    ...channel(),
    attached: channel,
    listenEverywhere: <const E extends EventName>(events: ReadonlyArray<E>) =>
      subscribe(events, everyChannel).pipe(
        // Trusted like `listen`: the method names an event of the same protocol.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        Effect.map(Stream.map((received) => received as ChannelEventMessage<E>))
      ),
    closed: Deferred.await(closed),
    abandon: shutDown
  }
  return connection
})
