// SPDX-License-Identifier: AGPL-3.0-only
import { Cause, Clock, Deferred, Duration, Effect, Exit, Option, Queue, Schema, Scope, Stream } from "effect"
import {
  type CdpBrowserError,
  CdpConnectionClosed,
  type CdpError,
  CdpMessageTooLarge,
  CdpProtocolError,
  CdpTargetGone,
  CdpTimeout
} from "./Errors.ts"
import * as Frames from "./Frames.ts"
import { checkedFrom, last, type LimitOf, type Received, type TooLong } from "./Framing.ts"
import type { Commands, Events } from "./generated/protocol.ts"
import { acquireReleaseDetached } from "./Scopes.ts"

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

/**
 * A command that a DevTools client outside the driver wrote, which the
 * connection passes on to the browser as it is but for its `id`, which is the
 * connection's own (`Connection.forward`).
 */
export interface ForwardedCommand {
  readonly method: string
  readonly params?: Readonly<Record<string, unknown>> | undefined
  /** The channel it goes on: a target's, or absent for the browser's own. */
  readonly cdpSessionId?: CdpSessionId | undefined
}

/** How the browser refuses a command, as it writes the refusal. */
export interface ForwardedRefusal {
  readonly code: number
  readonly message: string
  readonly data?: string
}

/** The browser's answer to a forwarded command, as it wrote it: its result, or its refusal. */
export type ForwardedAnswer = { readonly result: unknown } | { readonly error: ForwardedRefusal }

/** An event too long to read, which the connection let go, as `Connection.observeEvery` tells of one. */
export interface LostEvent {
  /** Its method, as its start names it, if it does. */
  readonly method: string | undefined
  readonly cdpSessionId: CdpSessionId
  /** Its length, in bytes, and the most the connection reads of one. */
  readonly bytes: number
  readonly maxBytes: number
}

/** An event as the browser sent it, of any method, with the channel it came on: absent for the browser's own. */
export interface ForwardedEvent {
  readonly method: string
  readonly params: unknown
  readonly cdpSessionId: CdpSessionId | undefined
}

/** Options for sending one command. */
export interface SendOptions {
  /** How long to wait for the answer. Defaults to 30 seconds. */
  readonly timeout?: Duration.Input
  /**
   * Runs once the transport has taken the command for the browser, in the
   * same step, which an interruption cannot split, and before its answer is
   * awaited. A command refused before that, as on a closed connection, never
   * runs it. It must not wait on anything: it runs with interruption
   * disabled, so the command's timeout, and any stop, wait for it to end.
   * With it, the transport's `send` runs with interruption disabled too, so
   * a transport given it must take the command without waiting, as the
   * pipe transport does by queueing it.
   */
  readonly onSent?: Effect.Effect<void>
  /**
   * Checked in the step the command goes to the transport in, right before
   * the transport takes it: when it answers false, the command is not sent,
   * and the send fails as one past its deadline does, with `CdpTimeout` and
   * `sent: false`. For a command whose reason to go can end while it waits
   * to be sent, as an answer to a dialog that has closed. It must not wait
   * on anything.
   */
  readonly sendIf?: () => boolean
  /**
   * When the command must have been answered by, in milliseconds since the
   * epoch, by the effect's clock. Read once the message is made: past it,
   * nothing is sent, and the command fails with a `CdpTimeout` whose `sent`
   * is `false`. Otherwise the message goes to the transport with it, which
   * drops it should it pass before the message is written, and the answer is
   * waited for until it at most, and within `timeout` too. An answer read past
   * it, by the clock the connection was made with, which reads the answers, a
   * result or the browser's refusal, a target's session not found among them,
   * fails as a `CdpTimeout` too, though it beat the timer; a target's
   * detach, which is no answer, fails as `CdpTargetGone` whenever it is read;
   * and a deadline that is no number has passed.
   */
  readonly deadline?: number
  /**
   * The longest answer to read, in bytes (`MessageBytes`); the connection's
   * own limit unless given, or when that is lower, and never less than
   * `Framing.checkedFrom`. A longer answer fails the command with
   * `CdpMessageTooLarge`, and no more of it is kept than its start and end.
   */
  readonly maxBytes?: MessageBytes
  /**
   * Given an answer longer than `maxBytes`, its first bytes as text, at most
   * 256, before the command fails with `CdpMessageTooLarge`: what the caller
   * can still read of it, such as an image's size from its header. Only this
   * caller is given them, so an answer's content never reaches the error. It
   * runs on the command's own fiber, so that a callback that throws fails
   * that command alone.
   */
  readonly onTooLarge?: (head: string) => void
}

/**
 * A number of bytes that bounds a message: a whole number, at least 1, which
 * only a decode of this schema makes, or `make` for one known to be such, so
 * that what takes one need not check it. Any other, `Infinity` among them,
 * would bound nothing.
 */
export const MessageBytes = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(Schema.brand("MessageBytes"))
export type MessageBytes = typeof MessageBytes.Type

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
   * Every message from the browser, each kept up to the limit `limitOf`
   * gives it, and `TooLong` past it, with `heard` run as each piece of the
   * pipe arrives, given how many of its bytes went to long messages, and
   * `recheckWith` handed a function that asks the limit of the message being
   * read again at once (`Framing.decodeMessages`), and ending after a
   * message past a `Last` limit. A message past its limit is taken for a
   * command's answer only when it starts with its `id`, a JSON number, as
   * Chrome writes every answer, and for an event otherwise. Ends when the
   * connection does. Run it once only: a second run would split the
   * messages between the two.
   */
  readonly incoming: (
    limitOf: LimitOf,
    heard?: (longBytes: number) => void,
    recheckWith?: (recheck: () => void) => void
  ) => Stream.Stream<Received, CdpConnectionClosed>
  /**
   * Sends one message. With `deadline`, in milliseconds since the epoch by
   * the effect's clock, a transport that holds messages before it writes
   * them drops one whose deadline has passed by then. Fails once it takes no
   * more messages, which closes the connection.
   */
  readonly send: (message: string, deadline?: number) => Effect.Effect<void, CdpConnectionClosed>
}

/**
 * The commands and events of the browser itself, or of one attached target.
 * `Failure` is how its commands can fail. A target's channel can also fail
 * with `CdpTargetGone`, since the target can go; the browser's own cannot.
 */
export interface Channel<Failure extends CdpError = CdpError> {
  /**
   * Sends a command and waits for its result. On a target's channel, it fails
   * with `CdpTargetGone`, at once, once the browser has said that the target
   * detached, or that the target it was attached below did.
   */
  readonly send: <M extends CommandName>(
    method: M,
    ...args: CommandArgs<M>
  ) => Effect.Effect<CommandResult<M>, Failure>
  /**
   * Subscribes to an event. The subscription starts when this effect runs, so
   * subscribe before sending the command that triggers the event. Events are
   * queued until the stream reads them; the stream ends after the last event
   * that arrived before the connection closed, or before the subscription's
   * scope closed. On a target's channel, it also ends after the last event
   * that arrived before the browser said that the target detached, or that
   * the target it was attached below did, as when its page closed: no event
   * comes on that channel after, so a wait on its events alone ends then
   * instead of at its own time. A subscription made after that is not ended:
   * no event comes to it.
   */
  readonly listen: <E extends EventName>(event: E) => Effect.Effect<Stream.Stream<EventParams<E>>, never, Scope.Scope>
  /** Subscribes to several events at once, delivered in the order they arrived, as `listen` does. */
  readonly listenAll: <const E extends EventName>(
    events: ReadonlyArray<E>
  ) => Effect.Effect<Stream.Stream<EventMessage<E>>, never, Scope.Scope>
  /**
   * Calls `handle` with each of these events, in the order they arrived, as
   * the connection reads it, from when this effect runs until the calling
   * scope closes. It runs before the connection reads its next message, so
   * what `handle` records of an event is in place before the answer to any
   * command that the browser sent after the event: a stream's reader runs in
   * a fiber of its own and can fall behind. `handle` must neither throw nor
   * take long, since the connection reads nothing else meanwhile.
   */
  readonly observe: <const E extends EventName>(
    events: ReadonlyArray<E>,
    handle: (event: EventMessage<E>) => void
  ) => Effect.Effect<void, never, Scope.Scope>
  /**
   * Fails once nothing more comes on the channel, at once when nothing does
   * already, and never succeeds, with why it ended. On a target's channel,
   * with `CdpTargetGone` naming `during`, the command or wait it ends, once
   * the browser has said that the target detached, or that the target it was
   * attached below did: the channel keeps that reason though the connection
   * closes after. With the connection's own `CdpConnectionClosed`, with why
   * it closed, once it has closed, on the browser's own channel, on a
   * target's channel whose target the close found attached, and on one that
   * never found its target attached, as a command sent then fails. So a wait
   * whose events have ended learns why without sending anything, which a
   * channel that has gone could leave unanswered past the wait's time.
   *
   * A target's channel finds its target's attachment, which the browser
   * reports by `Target.attachedToTarget` before it answers
   * `Target.attachToTarget`, when the channel is made, or else as this
   * effect runs or `hasEnded` is called, and keeps it. One that finds none,
   * its target not reported attached, has ended already, as one made after
   * its target ended has.
   */
  readonly ended: (during: string) => Effect.Effect<never, Extract<Failure, CdpConnectionClosed | CdpTargetGone>>
  /**
   * Whether the channel has ended, so that `ended` fails at once: read in the
   * step it is called in, as the connection has read the browser's messages
   * so far. For a decision that must not take a channel that has ended for
   * one still live, made in that same step. A target's channel that has not
   * found its attachment yet looks for it, as `ended` does, and keeps it.
   */
  readonly hasEnded: () => boolean
}

/**
 * A connection to a browser over the Chrome DevTools Protocol. As a `Channel`,
 * it reaches the browser itself, whose channel lasts as long as the connection.
 */
export interface Connection extends Channel<CdpBrowserError> {
  /** Fails once the connection has closed, with why it closed; the browser's own channel ends only so. */
  readonly ended: () => Effect.Effect<never, CdpConnectionClosed>
  /** The channel of one target, which `ended` and `hasEnded` read as attached while the browser reports it so. */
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
  /**
   * Passes on a command of a DevTools client outside the driver, whose method
   * and parameters it takes as they are, on the channel the command names,
   * and calls `answered` with the browser's answer in the step the
   * connection reads it, before it reads the next message: so that a client
   * given both its answers and its events as they are read (`observeEvery`)
   * gets them in the order the browser sent them. It waits only for the
   * transport to take the command, and the answer is waited for as long as
   * the connection lasts. An answer longer than the connection reads of one
   * is given as the browser's own refusal of a command it cannot answer,
   * `-32000`, with a message that says so; a command on a target's channel
   * whose target the browser has said is gone, or the target it was
   * attached below, as the browser refuses one on a channel it no longer
   * has, `-32001`. Once the connection has closed, it fails with
   * `CdpConnectionClosed`, and a command still waiting is given no answer.
   * `answered` must neither throw nor take long, as `observe`'s `handle`.
   */
  readonly forward: (
    command: ForwardedCommand,
    answered: (answer: ForwardedAnswer) => void
  ) => Effect.Effect<void, CdpConnectionClosed>
  /**
   * Calls `handle` with every event, of any method, that comes on a channel
   * `accepts` takes, the browser's own being `undefined`, as the connection
   * reads it, from when this effect runs until the calling scope closes.
   * `accepts` is asked in that same step, after `handle` has had the events
   * before, so that a channel `handle` learns of from one event, as from
   * `Target.attachedToTarget`, can be taken for the next. Neither may throw
   * nor take long, as `observe`'s `handle`. An event of an accepted target's
   * channel too long to read is let go, and the `lost` of the first observer
   * that accepts that channel is called in its place, while the connection
   * goes on for every other channel, as `make` says; one on the browser's own
   * channel ends the connection, as any other does. `lost` must neither throw
   * nor take long either.
   */
  readonly observeEvery: (
    accepts: (cdpSessionId: CdpSessionId | undefined) => boolean,
    handle: (event: ForwardedEvent) => void,
    lost: (event: LostEvent) => void
  ) => Effect.Effect<void, never, Scope.Scope>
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
  /**
   * How many bytes of long messages the browser has sent since the
   * connection opened, those of a message of at least `Framing.checkedFrom`
   * so far, its last piece included: a count that only grows, which a caller
   * reads before and after a wait to learn how much of a long message, which
   * the browser's answers to other commands come after, came meanwhile.
   * Short messages, whole or split across reads, tell nothing of an answer
   * that does not come.
   */
  readonly longBytesReceived: () => number
}

/** How long a command waits for the browser's answer unless it says otherwise. */
export const defaultTimeout = Duration.seconds(30)

/**
 * Asks the browser to make what the calling scope holds and `release` undoes,
 * as `acquireReleaseDetached` holds it: `send` sends the command `method`
 * with the options it is given. The caller waits for the answer as long as
 * for any command's, and fails past it with a `CdpTimeout`, as such a command
 * does. The answer is read for as long as the connection lasts, though, so
 * that what the browser makes however late is still released.
 *
 * `send` must pass on the options it is given, which the types cannot
 * require: without them, the command keeps a timeout of its own, and what
 * the browser makes after it is never released.
 */
export const acquireMade = <M extends CommandName, A, E>(
  method: M,
  send: (method: M, options: SendOptions) => Effect.Effect<A, E>,
  release: (made: A) => Effect.Effect<void>
): Effect.Effect<A, E | CdpTimeout, Scope.Scope> =>
  acquireReleaseDetached(send(method, { timeout: Duration.infinity }), release).pipe(
    Effect.timeoutOrElse({
      duration: defaultTimeout,
      orElse: () => Effect.fail(new CdpTimeout({ method, timeoutMs: Duration.toMillis(defaultTimeout) }))
    })
  )

/**
 * The longest message the connection reads from the browser, unless told a
 * lower limit, and the most it can be told: 500 MiB, which decodes to fewer
 * characters than V8's longest string, 2^29 - 24, past which joining the
 * message would fail. A message counts in bytes of UTF-8, so one whose text
 * is longer in bytes than in characters, or base64 of a body between 375 and
 * 384 MiB, is past it though V8 could hold it.
 */
export const defaultMaxMessageBytes = 500 * 1024 * 1024

/** How a connection reads the browser's messages. */
export interface ConnectionOptions {
  /**
   * The longest message to read, in bytes (`MessageBytes`):
   * `defaultMaxMessageBytes` unless given, and never more; taken as
   * `Framing.checkedFrom`, 64 KiB, when it is less, as a shorter message is
   * never checked; a `CdpMessageTooLarge` gives the limit applied.
   */
  readonly maxMessageBytes?: MessageBytes
}

// What a reader that cannot ask a message's limit again does instead.
const nothing = () => {}

// The start of a command's answer, which Chrome writes with its `id` first: the whole of the number, as JSON
// writes one, so that it is read as the answer's own decoding reads it.
const answerStart = /^\s*\{\s*"id"\s*:\s*(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*[,}]/
const answerId = (head: string): number | undefined => {
  const id = answerStart.exec(head)?.[1]
  return id === undefined ? undefined : Number(id)
}
// The start of an event, which Chrome writes with its `method` first.
const eventStart = /^\s*\{\s*"method"\s*:\s*"([^"]+)"/
// The end of a target's event, which Chrome writes with the channel's `sessionId` last.
const eventChannel = /"sessionId"\s*:\s*"([^"\\]+)"\s*\}\s*$/

/** A command waiting for its answer. */
interface Pending {
  readonly method: string
  /** The longest answer it asked to read, in bytes, as it asked; `limitOf` applies the connection's bounds. */
  readonly maxBytes: number | undefined
  /** Ends its wait as any channel's command can end. */
  readonly settle: (exit: Exit.Exit<unknown, CdpBrowserError>) => void
  /** The target's channel it was sent on, which can go; absent on the browser's, which cannot. */
  readonly target: { readonly cdpSessionId: CdpSessionId; readonly gone: () => void } | undefined
}

// Chromium's code for a channel it no longer has (`SESSION_NOT_FOUND`, in
// its protocol dispatcher): its answer to a command sent on the channel of a
// target that has gone.
const sessionNotFound = -32001

/** How the browser refuses a command on a channel it no longer has, as Chromium's dispatcher words it. */
export const channelGone: ForwardedRefusal = { code: sessionNotFound, message: "Session with given id not found." }

/** Chromium's code for a command it could not carry out (`kServerError`), as it refuses a command it may not run. */
export const serverError = -32000

/**
 * A forwarded command's answer, from how its wait ended: none once the
 * connection has closed, as no answer can come then.
 */
const forwardedAnswer = (exit: Exit.Exit<unknown, CdpBrowserError>): ForwardedAnswer | undefined => {
  if (Exit.isSuccess(exit)) return { result: exit.value }
  const error = Option.getOrUndefined(Exit.findErrorOption(exit))
  switch (error?._tag) {
    case "CdpProtocolError":
      return {
        error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) }
      }
    case "CdpMessageTooLarge":
      return {
        error: {
          code: serverError,
          message: `The answer is ${error.bytes} bytes long, past the ${error.maxBytes} the connection reads of one`
        }
      }
    default:
      return undefined
  }
}

// The one field the connection reads of the events that open and end a
// target's channel; the rest of their payload is the listeners'.
const decodeChannelEvent = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String }))

// The channel of a listener that receives every channel's events.
const everyChannel = Symbol("everyChannel")

interface Listener {
  /** The channel whose events it receives: a target's, the browser's (none), or every channel. */
  readonly channel: CdpSessionId | undefined | typeof everyChannel
  /** Takes an event, as the connection reads it. */
  readonly deliver: (event: ForwardedEvent) => void
  /** Ends what it delivers to, once no event will follow. */
  readonly end: () => void
}

/**
 * Opens a CDP connection over a transport. The connection lives as long as the
 * scope: closing the scope stops reading, and every command still waiting for
 * an answer fails with `CdpConnectionClosed`. It closes too, with the
 * transport's reason, once the transport refuses a message as closed, though
 * the browser's messages may still come, since no command can reach the
 * browser after.
 *
 * No more of a message from the browser is kept than
 * `connectionOptions.maxMessageBytes`, or the limit its command asks for
 * (`SendOptions.maxBytes`), or 64 KiB for an answer nothing waits for any
 * more: past it, all but its start and end is let go as it comes. An answer
 * too long fails its command with `CdpMessageTooLarge`, and the connection
 * goes on; once a command stops waiting, as when it times out, what was
 * kept of its answer is let go at once, past 64 KiB, though no more of it
 * comes. An event too long ends the connection as soon as it passes the
 * limit, before the rest of it comes, with a reason that says so: what it
 * said is lost, and no page or module can go on without it, so every
 * command waiting fails with `CdpConnectionClosed`, every subscription
 * ends, `closed` completes, and nothing more is read, rather than the
 * browser going on as if it had been read. The event is then logged as an
 * error, after the close, so that no failure of the log changes the close.
 * While an observer of a client's channels is registered (`observeEvery`),
 * an event too long is read to its end instead, all but its start and end
 * let go as it comes, so that its channel, which the browser names last,
 * can be read: one of a channel such an observer takes is that observer's
 * loss alone, told to the first that takes it (`lost`) and logged as a warning, and the
 * connection goes on; any other ends the connection, as above, once its end
 * has come.
 */
export const make = Effect.fn("Connection.make")(function*(
  transport: Transport,
  connectionOptions: ConnectionOptions = {}
) {
  const given = connectionOptions.maxMessageBytes
  // Never under `checkedFrom`, as a shorter message is never checked, nor over the default.
  const maxMessageBytes = Math.min(Math.max(given ?? defaultMaxMessageBytes, checkedFrom), defaultMaxMessageBytes)
  // The bytes of long messages received, as the framing counts them.
  let longBytes = 0
  const pending = new Map<number, Pending>()
  // Listeners by event name, so that each event is queued only for listeners
  // that asked for it.
  const listeners = new Map<string, Set<Listener>>()
  // The observers of every event on the channels each takes (`observeEvery`).
  const everyEvent = new Set<{
    readonly accepts: (cdpSessionId: CdpSessionId | undefined) => boolean
    readonly handle: (event: ForwardedEvent) => void
    readonly lost: (event: LostEvent) => void
  }>()
  const closed = yield* Deferred.make<void>()
  // Each target's channel the browser has reported attached and not yet
  // detached, with the channel it was attached below, the browser's (none)
  // for a page, and its end: done once the browser says the channel ended,
  // or failed with why the connection closed, once it has. So a wait whose
  // events have ended learns why without asking the browser, and keeps the
  // reason it ended for, whatever the connection reads after. A target's
  // channel ends with that of the target it was attached below, which the
  // browser may report alone. Kept only while attached, so that nothing of
  // an ended channel stays here.
  const channels = new Map<
    CdpSessionId,
    { readonly parent: CdpSessionId | undefined; readonly end: Deferred.Deferred<void, CdpConnectionClosed> }
  >()
  let nextId = 1
  // Why the connection closed, once it has, which every command after fails with.
  let closedBy: CdpConnectionClosed | undefined

  // When the connection read each command's answer, a result or a refusal, by the clock of the connection's
  // own fiber, which reads them: only an answer can be late, not a target's detach, and only by when it was read,
  // not by when its caller comes to it.
  const clock = yield* Clock.Clock
  const answeredAt = new WeakMap<Pending, number>()
  // The first bytes of each command's answer too long to read, for its `onTooLarge`, which its own fiber runs, so
  // that what the callback does touches no other command.
  const tooLongHeads = new WeakMap<Pending, string>()

  const answer = (frame: Frames.Response) => {
    const request = pending.get(frame.id)
    // Absent when the command has already timed out.
    if (request === undefined) return
    pending.delete(frame.id)
    answeredAt.set(request, clock.currentTimeMillisUnsafe())
    if (frame.error === undefined) {
      request.settle(Exit.succeed(frame.result ?? {}))
    } else if (request.target !== undefined && frame.error.code === sessionNotFound) {
      request.target.gone()
    } else {
      request.settle(
        Exit.fail(
          new CdpProtocolError({
            method: request.method,
            code: frame.error.code,
            message: frame.error.message,
            ...(frame.error.data === undefined ? {} : { data: frame.error.data })
          })
        )
      )
    }
  }

  // The channel and those attached below it, below them included.
  const below = (cdpSessionId: CdpSessionId): ReadonlyArray<CdpSessionId> => [
    cdpSessionId,
    ...[...channels].filter(([, { parent }]) => parent === cdpSessionId).flatMap(([child]) => below(child))
  ]

  // Keeps the channels the browser opens and ends, and fails at once the
  // commands waiting on a channel that ended, which the browser never
  // answers, and ends the subscriptions to its events, which it never sends.
  const track = (frame: Frames.Event) => {
    if (frame.method !== "Target.attachedToTarget" && frame.method !== "Target.detachedFromTarget") return
    const event = decodeChannelEvent(frame.params)
    if (Option.isNone(event)) return
    const { sessionId: cdpSessionId } = event.value
    if (frame.method === "Target.attachedToTarget") {
      channels.set(cdpSessionId, {
        parent: frame.sessionId,
        end: Deferred.makeUnsafe<void, CdpConnectionClosed>()
      })
      return
    }
    const ended = new Set(below(cdpSessionId))
    // Every channel below is recorded as ended, its commands and listeners
    // taken, before anything waiting on them is woken: a waiter a completion
    // resumes at once finds every channel below ended, and a close it makes
    // finds none of their commands still pending.
    const ends: Array<Deferred.Deferred<void, CdpConnectionClosed>> = []
    for (const channel of ended) {
      const attachment = channels.get(channel)
      channels.delete(channel)
      if (attachment !== undefined) ends.push(attachment.end)
    }
    const gone: Array<() => void> = []
    for (const [id, request] of pending) {
      if (request.target === undefined || !ended.has(request.target.cdpSessionId)) continue
      // The browser never answers them: it drops a channel's commands with the channel.
      pending.delete(id)
      gone.push(request.target.gone)
    }
    const stopping: Array<Listener> = []
    for (const group of listeners.values()) {
      for (const listener of group) {
        if (typeof listener.channel !== "string" || !ended.has(listener.channel)) continue
        group.delete(listener)
        stopping.push(listener)
      }
    }
    // The ends before the streams, so that a reader whose stream ends finds why; the streams after the events that
    // came before, which they still give.
    for (const end of ends) Deferred.doneUnsafe(end, Exit.void)
    for (const fail of gone) fail()
    for (const listener of stopping) listener.end()
  }

  const dispatch = (frame: Frames.Event) => {
    for (const listener of listeners.get(frame.method) ?? []) {
      if (listener.channel === everyChannel || listener.channel === frame.sessionId) {
        listener.deliver({ method: frame.method, params: frame.params ?? {}, cdpSessionId: frame.sessionId })
      }
    }
    for (const observer of everyEvent) {
      if (observer.accepts(frame.sessionId)) {
        observer.handle({ method: frame.method, params: frame.params ?? {}, cdpSessionId: frame.sessionId })
      }
    }
  }

  // An event past the connection's limit, once one is: what the log says of it, after the close, its bytes those
  // read of it up to and with the piece of the pipe that passed the limit, not its whole length.
  let overflowed: { readonly method: string | undefined; readonly bytesRead: number } | undefined

  // A command's own limit, from the `id` the start of its answer names; the
  // least for an answer nothing waits for any more, as one whose command
  // timed out, which is let go however it ends. Anything else is an event,
  // the last read once it passes the limit: the framing gives it at once,
  // after the messages before it, and `tooLong` ends the connection. While a
  // client's channels are observed, an event is read to its end instead, so
  // that `tooLong` finds its channel in its end.
  const limitOf: LimitOf = (head) => {
    const id = answerId(head)
    if (id === undefined) return everyEvent.size === 0 ? last(maxMessageBytes) : maxMessageBytes
    const request = pending.get(id)
    if (request === undefined) return checkedFrom
    const asked = request.maxBytes
    return asked === undefined ? maxMessageBytes : Math.min(maxMessageBytes, Math.max(asked, checkedFrom))
  }

  // An answer too long fails its command. An event too long, given as soon
  // as it passed the limit, before its end, ends the connection; one read to
  // its end, of a channel a client's observer takes, is that observer's loss.
  const tooLong = (message: TooLong) =>
    Effect.suspend((): Effect.Effect<void> => {
      const id = answerId(message.head)
      if (id === undefined) {
        if (closedBy !== undefined) return Effect.void
        const method = eventStart.exec(message.head)?.[1]
        const channel = eventChannel.exec(message.tail)?.[1]
        const observer = channel === undefined
          ? undefined
          : [...everyEvent].find((candidate) => candidate.accepts(channel))
        if (channel !== undefined && observer !== undefined) {
          observer.lost({ method, cdpSessionId: channel, bytes: message.bytes, maxBytes: maxMessageBytes })
          return Effect.logWarning("Let go of an event from the browser too long to read, on a client's channel").pipe(
            Effect.annotateLogs({
              bytes: message.bytes,
              maxBytes: maxMessageBytes,
              ...(method === undefined ? {} : { method })
            })
          )
        }
        overflowed = { method, bytesRead: message.bytes }
        shutDownNow(
          `The browser sent an event${method === undefined ? "" : ` (${method})`} longer than the ${maxMessageBytes} `
            + "bytes the connection reads of one, so the connection closed"
        )
        return Effect.void
      }
      const request = pending.get(id)
      // Absent when the command has already timed out.
      if (request === undefined) return Effect.void
      pending.delete(id)
      answeredAt.set(request, clock.currentTimeMillisUnsafe())
      tooLongHeads.set(request, message.head)
      request.settle(
        Exit.fail(new CdpMessageTooLarge({ method: request.method, bytes: message.bytes, maxBytes: message.limit }))
      )
      return Effect.void
    }).pipe(Effect.withSpan("Connection.tooLong"))

  // The event that ended the connection, logged once the connection has closed, a failure of the log ignored.
  const logOverflow = Effect.suspend(() =>
    overflowed === undefined
      ? Effect.void
      : Effect.logError("Closed the connection for an event from the browser too long to read").pipe(
        Effect.annotateLogs({
          bytesRead: overflowed.bytesRead,
          maxBytes: maxMessageBytes,
          ...(overflowed.method === undefined ? {} : { method: overflowed.method })
        }),
        Effect.catchCause(() => Effect.void)
      )
  )

  const receive = (incoming: Received): Effect.Effect<void> => {
    if (typeof incoming !== "string") return tooLong(incoming)
    const message = incoming
    const frame = Frames.readFrame(message)
    if (frame === undefined) {
      // Its length alone: any part of it could cut a URL where its secrets no longer read as a URL's.
      return Effect.logWarning("Ignored a malformed message from the browser").pipe(
        Effect.annotateLogs({ length: message.length })
      )
    }
    return Effect.sync(() => {
      if ("response" in frame) {
        answer(frame.response)
      } else {
        track(frame.event)
        dispatch(frame.event)
      }
    })
  }

  // Synchronous, so that no command or listener can register halfway through.
  const shutDownNow = (reason: string, defect = false) => {
    if (closedBy !== undefined) return
    const closing = new CdpConnectionClosed(defect ? { reason, defect } : { reason })
    closedBy = closing
    // Everything taken before anything waiting on it is woken, as on a target's detach.
    const requests = [...pending.values()]
    pending.clear()
    const ends = [...channels.values()].map(({ end }) => end)
    channels.clear()
    const stopping = [...listeners.values()].flatMap((group) => [...group])
    listeners.clear()
    everyEvent.clear()
    for (const request of requests) request.settle(Exit.fail(closing))
    // Before the streams end, as on a target's detach; each then finds the connection's reason.
    for (const end of ends) Deferred.doneUnsafe(end, Exit.fail(closing))
    for (const listener of stopping) listener.end()
    Deferred.doneUnsafe(closed, Exit.void)
  }
  const shutDown = (reason: string, defect = false) => Effect.sync(() => shutDownNow(reason, defect))

  const heard = (bytes: number) => {
    longBytes += bytes
  }
  // Asks the limit of the message being read again, as when a command stops waiting for it.
  let recheck: () => void = nothing
  yield* transport.incoming(limitOf, heard, (apply) => {
    recheck = apply
  }).pipe(
    Stream.runForEach(receive),
    // Nothing more is read once the connection has closed, as for an event too long.
    Effect.raceFirst(Deferred.await(closed)),
    Effect.matchEffect({
      onFailure: (error) => shutDown(error.reason),
      onSuccess: () => shutDown("The browser closed the connection")
    }),
    // Logged however the reading ends, interrupted as its scope closes included; and what was being read let go.
    Effect.ensuring(Effect.andThen(
      Effect.sync(() => {
        recheck = nothing
      }),
      logOverflow
    )),
    // A defect ends the reading too, such as an observer's handler that throws on an event it cannot read: the
    // connection closes first, so that no command waits for an answer it would never read, and only then is the
    // defect logged, whatever it is.
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        // One step, uninterrupted, so that a scope closing as soon as the
        // connection has closed does not cut the log short.
        : Effect.uninterruptible(
          shutDown("The connection stopped reading the browser's messages", true).pipe(
            Effect.andThen(Effect.logError("The connection stopped reading the browser's messages", cause))
          )
        )
    ),
    Effect.forkScoped
  )
  yield* Effect.addFinalizer(() => shutDown("The connection was closed"))

  // A transport that refuses a write as closed takes none after it, though the browser's messages may still come, as
  // when its command pipe closed before its event pipe: the connection closes with that reason in the same step, so
  // that `hasEnded` holds at once and no later command waits for an answer to one never written.
  // Traced on a refusal only, so that a write the transport takes starts no span of its own.
  const closeOnRefusedWrite = Effect.fn("Connection.closeOnRefusedWrite")(function*(closing: CdpConnectionClosed) {
    yield* shutDown(closing.reason)
  })
  const write = (message: string, deadline?: number) =>
    transport.send(message, deadline).pipe(Effect.tapError(closeOnRefusedWrite))

  // Sends a command on the browser's channel or a target's. `waiting` makes
  // its entry and its deferred, which fails only as that channel's commands can.
  const request = <Failure extends CdpError>(
    method: string,
    params: unknown,
    options: SendOptions | undefined,
    waiting: () => { readonly entry: Pending; readonly deferred: Deferred.Deferred<unknown, Failure> }
  ): Effect.Effect<unknown, Failure | CdpConnectionClosed | CdpTimeout> =>
    Effect.suspend(() => {
      if (closedBy !== undefined) return Effect.fail(closedBy)
      // Registered in the same step as the check above, so that a connection
      // closing later always finds this command and fails it.
      const id = nextId++
      const { entry, deferred } = waiting()
      pending.set(id, entry)
      const timeout = options?.timeout ?? defaultTimeout
      const message = JSON.stringify({
        id,
        method,
        params: params ?? {},
        ...(entry.target === undefined ? {} : { sessionId: entry.target.cdpSessionId })
      })
      const deadline = options?.deadline
      const onSent = options?.onSent
      const sendIf = options?.sendIf
      return Effect.flatMap(Clock.currentTimeMillis, (now) => {
        // Read once the message is made, right before it goes to the transport. A deadline that is no number,
        // `NaN`, has passed.
        if (deadline !== undefined && !(now < deadline)) {
          return Effect.fail(new CdpTimeout({ method, timeoutMs: 0, sent: false }))
        }
        // The wait a deadline leaves, which is finite even when `timeout` is not, is what a timeout reports.
        const wait = deadline === undefined
          ? Duration.fromInputUnsafe(timeout)
          : Duration.min(Duration.fromInputUnsafe(timeout), Duration.millis(deadline - now))
        const taken = write(message, deadline)
        // Checked in the step the transport takes the command in, should the caller give a reason for it to go.
        const sent: Effect.Effect<void, CdpConnectionClosed | CdpTimeout> = sendIf === undefined ?
          taken :
          Effect.suspend((): Effect.Effect<void, CdpConnectionClosed | CdpTimeout> =>
            sendIf() ? taken : Effect.fail(new CdpTimeout({ method, timeoutMs: 0, sent: false }))
          )
        return (onSent === undefined && sendIf === undefined
          ? sent
          : Effect.uninterruptible(onSent === undefined ? sent : Effect.andThen(sent, onSent))).pipe(
            Effect.andThen(Deferred.await(deferred)),
            Effect.timeoutOrElse({
              duration: wait,
              orElse: () => Effect.fail(new CdpTimeout({ method, timeoutMs: Math.round(Duration.toMillis(wait)) }))
            }),
            // An answer read past the deadline, a result or the browser's refusal, a target's session not found
            // among them, is late, though it beat the timer, as it can when the thread was busy. A target's detach,
            // which is no answer, is reported as it is.
            Effect.exit,
            Effect.flatMap((outcome) => {
              const readAt = answeredAt.get(entry)
              return deadline === undefined || readAt === undefined || readAt <= deadline
                ? outcome
                : Effect.fail(new CdpTimeout({ method, timeoutMs: Math.round(Duration.toMillis(wait)) }))
            }),
            // Only for a command that ends with its answer too long, not one whose answer came past its deadline.
            Effect.tapError((error) => {
              const head = tooLongHeads.get(entry)
              const onTooLarge = options?.onTooLarge
              return error._tag !== "CdpMessageTooLarge" || head === undefined || onTooLarge === undefined
                ? Effect.void
                : Effect.sync(() => onTooLarge(head))
            })
          )
      }).pipe(
        Effect.ensuring(Effect.sync(() => {
          pending.delete(id)
          // What was kept of its answer, should it be coming, is let go now, past 64 KiB.
          recheck()
        }))
      )
    }).pipe(Effect.withSpan("Connection.send", { attributes: { method } }))

  // Registers `listener` for `events` until the calling scope closes.
  const register = (events: ReadonlyArray<string>, listener: Listener) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        // One for no events, which none can come to, ends at once, as on a closed connection.
        if (closedBy !== undefined || events.length === 0) {
          listener.end()
          return
        }
        for (const event of events) listeners.set(event, (listeners.get(event) ?? new Set()).add(listener))
      }),
      // Ended as well as removed, so that a stream still read once its
      // scope closes ends after the events that came before.
      () =>
        Effect.sync(() => {
          for (const event of events) listeners.get(event)?.delete(listener)
          listener.end()
        })
    )

  const subscribe = (events: ReadonlyArray<string>, channel: Listener["channel"]) =>
    Effect.gen(function*() {
      const queue = yield* Queue.unbounded<ForwardedEvent, Cause.Done>()
      yield* register(events, {
        channel,
        deliver: (event) => Queue.offerUnsafe(queue, event),
        end: () => Queue.endUnsafe(queue)
      })
      return Stream.fromQueue(queue)
    })

  // Each kind of channel makes its commands' waits with their own failures,
  // so that only a target's can fail with `CdpTargetGone`.
  const browserRequest = (method: string, params: unknown, options: SendOptions | undefined) =>
    request(method, params, options, () => {
      const deferred = Deferred.makeUnsafe<unknown, CdpBrowserError>()
      const entry: Pending = {
        method,
        maxBytes: options?.maxBytes,
        settle: (exit) => Deferred.doneUnsafe(deferred, exit),
        target: undefined
      }
      return { entry, deferred }
    })

  const targetRequest =
    (cdpSessionId: CdpSessionId) => (method: string, params: unknown, options: SendOptions | undefined) =>
      request(method, params, options, () => {
        const deferred = Deferred.makeUnsafe<unknown, CdpError>()
        const entry: Pending = {
          method,
          maxBytes: options?.maxBytes,
          settle: (exit) => Deferred.doneUnsafe(deferred, exit),
          target: { cdpSessionId, gone: () => Deferred.doneUnsafe(deferred, Exit.fail(new CdpTargetGone({ method }))) }
        }
        return { entry, deferred }
      })

  // Fails with why the connection closed, as recorded when it closed, for a wait that gives the close as its end.
  const connectionClosed = Effect.suspend(() =>
    Effect.fail(closedBy ?? new CdpConnectionClosed({ reason: "The connection was closed" }))
  )

  // The end of one channel `attached` makes for a target: its attachment's, which it keeps once it has found it,
  // so that, once the attachment has gone with its target, the channel still gives the reason it ended for, though
  // the connection closes after. Taken as the channel is made, as the driver makes a page's once the browser has
  // reported it attached, or else looked for as each `ended` runs and each `hasEnded` is called, until found, so
  // that a channel made before its attachment was reported finds it.
  const targetEnd = (cdpSessionId: CdpSessionId) => {
    let kept = channels.get(cdpSessionId)?.end
    const keptAttachment = () => kept ??= channels.get(cdpSessionId)?.end
    const ended = (during: string) =>
      Effect.suspend((): Effect.Effect<never, CdpConnectionClosed | CdpTargetGone> => {
        const attachment = keptAttachment()
        if (attachment === undefined) {
          return closedBy === undefined ? Effect.fail(new CdpTargetGone({ method: during })) : connectionClosed
        }
        // The reason the channel ended for, as it ended, whatever the connection reads after.
        return Effect.andThen(Deferred.await(attachment), Effect.fail(new CdpTargetGone({ method: during })))
      })
    // Read from the attachments, which a detach updates whole before it wakes anything, so that a waiter it wakes
    // finds every channel below ended though their ends are still being completed; the attachment is kept too.
    const hasEnded = () => {
      keptAttachment()
      return closedBy !== undefined || !channels.has(cdpSessionId)
    }
    return { ended, hasEnded }
  }

  const channel = <Failure extends CdpError>(
    cdpSessionId: CdpSessionId | undefined,
    send: (method: string, params: unknown, options: SendOptions | undefined) => Effect.Effect<unknown, Failure>,
    ended: Channel<Failure>["ended"],
    hasEnded: () => boolean
  ): Channel<Failure> => ({
    ended,
    hasEnded,
    send: <M extends CommandName>(method: M, ...[params, options]: CommandArgs<M>) =>
      send(method, params, options).pipe(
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
      ),
    // A listener of its own each time the effect runs, so that one scope's close removes none of another's.
    observe: Effect.fn("Connection.observe")(
      function*<const E extends EventName>(events: ReadonlyArray<E>, handle: (event: EventMessage<E>) => void) {
        yield* register(events, {
          channel: cdpSessionId,
          // Trusted like `listen`: the method names an event of the same protocol.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion
          deliver: ({ method, params }) => handle({ method, params } as EventMessage<E>),
          end: () => {}
        })
      }
    )
  })

  // A command a client outside the driver wrote, waiting in `pending` as any other, but answered through
  // `answered` in the step its answer is read, and with no time of its own. The close is checked and the command
  // registered in one step, as `request` does, so that a connection closing later always finds it.
  const forward = Effect.fn("Connection.forward")(function*(
    command: ForwardedCommand,
    answered: (answer: ForwardedAnswer) => void
  ) {
    const { cdpSessionId, method, params } = command
    yield* Effect.annotateCurrentSpan({ method })
    if (closedBy !== undefined) return yield* closedBy
    const id = nextId++
    pending.set(id, {
      method,
      maxBytes: undefined,
      settle: (exit) => {
        const reply = forwardedAnswer(exit)
        if (reply !== undefined) answered(reply)
      },
      target: cdpSessionId === undefined
        ? undefined
        : { cdpSessionId, gone: () => answered({ error: channelGone }) }
    })
    const message = JSON.stringify({
      id,
      method,
      params: params ?? {},
      ...(cdpSessionId === undefined ? {} : { sessionId: cdpSessionId })
    })
    // Not waited for, should the transport not take it, or the caller stop before it does.
    return yield* write(message).pipe(Effect.onError(() => Effect.sync(() => pending.delete(id))))
  })

  const observeEvery = Effect.fn("Connection.observeEvery")(function*(
    accepts: (cdpSessionId: CdpSessionId | undefined) => boolean,
    handle: (event: ForwardedEvent) => void,
    lost: (event: LostEvent) => void
  ) {
    // An observer of its own each time, so that one scope's close removes none of another's.
    const observer = { accepts, handle, lost }
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        if (closedBy === undefined) everyEvent.add(observer)
      }),
      () => Effect.sync(() => everyEvent.delete(observer))
    )
  })

  const browserEnded = () => Effect.andThen(Deferred.await(closed), connectionClosed)
  const connection: Connection = {
    ...channel(undefined, browserRequest, browserEnded, () => closedBy !== undefined),
    ended: browserEnded,
    attached: (cdpSessionId) => {
      const { ended, hasEnded } = targetEnd(cdpSessionId)
      return channel(cdpSessionId, targetRequest(cdpSessionId), ended, hasEnded)
    },
    listenEverywhere: <const E extends EventName>(events: ReadonlyArray<E>) =>
      subscribe(events, everyChannel).pipe(
        // Trusted like `listen`: the method names an event of the same protocol.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        Effect.map(Stream.map((received) => received as ChannelEventMessage<E>))
      ),
    forward,
    observeEvery,
    closed: Deferred.await(closed),
    abandon: shutDown,
    longBytesReceived: () => longBytes
  }
  return connection
})
