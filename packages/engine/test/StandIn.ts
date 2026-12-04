// SPDX-License-Identifier: AGPL-3.0-only
import { type CdpConnectionClosed, Connection, Framing, type Page } from "@xrio-dev/driver"
import { type Cause, Effect, Queue, Schema, Stream } from "effect"

const Command = Schema.fromJsonString(Schema.Struct({
  id: Schema.Int,
  method: Schema.String,
  params: Schema.optionalKey(Schema.Unknown),
  sessionId: Schema.optionalKey(Schema.String)
}))
const decodeCommand = Schema.decodeUnknownSync(Command)

/** A command the stand-in browser received: its method, its parameters, and the deadline it came with, if any. */
export interface Received {
  readonly method: string
  readonly params: unknown
  readonly deadline?: number
}

/** Sends an event as the stand-in browser, on the page's channel. */
export type Emit = (method: string, params: object) => Effect.Effect<void>

/**
 * An answer a stand-in browser gives as a refusal of the command, with the
 * browser's message and its code: the code of most refusals unless given.
 */
export class Refusal {
  readonly message: string
  readonly code: number
  constructor(message: string, code = -32000) {
    this.message = message
    this.code = code
  }
}

/** The channel of the stand-in's one page. */
const pageChannel = "S1"

/**
 * The message a browser sends, at its own level, to report a page's channel
 * attached, as it does before it answers the `Target.attachToTarget` that
 * asked for it.
 */
export const pageAttached = (sessionId: string, targetId: string) =>
  JSON.stringify({
    method: "Target.attachedToTarget",
    params: {
      sessionId,
      targetInfo: { targetId, type: "page", title: "", url: "", attached: true, canAccessOpener: false },
      waitingForDebugger: false
    }
  })

/**
 * A connection to a stand-in browser, and its one page, a local fixture for
 * tests that need a browser's answers without a browser. `answer` gives each
 * command's result, a `Refusal`, or undefined to leave it unanswered, and may
 * first send events through `emit`, as a browser reports what a command did
 * before it answers it.
 */
export const makeStandIn = (answer: (command: Received, emit: Emit) => Effect.Effect<object | undefined>) =>
  Effect.gen(function*() {
    const incoming = yield* Queue.unbounded<string, CdpConnectionClosed | Cause.Done>()
    const emit: Emit = (method, params) =>
      Effect.asVoid(Queue.offer(incoming, JSON.stringify({ method, params, sessionId: pageChannel })))
    const transport: Connection.Transport = {
      // Through the connection's framing, as a browser's pipe, so that the connection's limits apply.
      incoming: (limitOf, heard, recheckWith) =>
        Stream.fromQueue(incoming).pipe(
          Stream.map(Framing.encodeMessage),
          Framing.decodeMessages(limitOf, heard, recheckWith)
        ),
      send: (message, deadline) =>
        Effect.gen(function*() {
          const { id, method, params, sessionId } = decodeCommand(message)
          const result = yield* answer({ method, params, ...(deadline === undefined ? {} : { deadline }) }, emit)
          if (result === undefined) return
          const reply = result instanceof Refusal
            ? { error: { code: result.code, message: result.message } }
            : { result }
          yield* Queue.offer(
            incoming,
            JSON.stringify({ id, ...reply, ...(sessionId === undefined ? {} : { sessionId }) })
          )
        })
    }
    const connection = yield* Connection.make(transport)
    // Reported attached, as a browser reports a page it is asked to attach before it answers, and read by the
    // connection before the page is made, so that the page's channel is a live one.
    yield* Effect.scoped(Effect.gen(function*() {
      const read = yield* connection.listen("Target.attachedToTarget")
      yield* Queue.offer(incoming, pageAttached(pageChannel, "F1"))
      yield* Stream.runHead(read)
    }))
    // The stand-in's one page, on its channel.
    const page: Page.Page = {
      type: "page",
      targetId: "F1",
      cdpSessionId: pageChannel,
      ...connection.attached(pageChannel)
    }
    return { connection, page }
  })
