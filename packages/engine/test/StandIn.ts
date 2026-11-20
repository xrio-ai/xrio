// SPDX-License-Identifier: AGPL-3.0-only
import { type CdpConnectionClosed, Connection, type Page } from "@xrio/driver"
import { type Cause, Effect, Queue, Schema, Stream } from "effect"

const Command = Schema.fromJsonString(Schema.Struct({
  id: Schema.Int,
  method: Schema.String,
  params: Schema.optionalKey(Schema.Unknown),
  sessionId: Schema.optionalKey(Schema.String)
}))
const decodeCommand = Schema.decodeUnknownSync(Command)

/** A command the stand-in browser received: its method and its parameters. */
export interface Received {
  readonly method: string
  readonly params: unknown
}

/** Sends an event as the stand-in browser, on the page's channel. */
export type Emit = (method: string, params: object) => Effect.Effect<void>

/** The channel of the stand-in's one page. */
const pageChannel = "S1"

/**
 * A connection to a stand-in browser, and its one page, a local fixture for
 * tests that need a browser's answers without a browser. `answer` gives each
 * command's result, or undefined to leave it unanswered, and may first send
 * events through `emit`, as a browser reports what a command did before it
 * answers it.
 */
export const makeStandIn = (answer: (command: Received, emit: Emit) => Effect.Effect<object | undefined>) =>
  Effect.gen(function*() {
    const incoming = yield* Queue.unbounded<string, CdpConnectionClosed | Cause.Done>()
    const emit: Emit = (method, params) =>
      Effect.asVoid(Queue.offer(incoming, JSON.stringify({ method, params, sessionId: pageChannel })))
    const transport: Connection.Transport = {
      incoming: Stream.fromQueue(incoming),
      send: (message) =>
        Effect.gen(function*() {
          const { id, method, params, sessionId } = decodeCommand(message)
          const result = yield* answer({ method, params }, emit)
          if (result === undefined) return
          yield* Queue.offer(
            incoming,
            JSON.stringify({ id, result, ...(sessionId === undefined ? {} : { sessionId }) })
          )
        })
    }
    const connection = yield* Connection.make(transport)
    // The stand-in's one page, on its channel.
    const page: Page.Page = {
      type: "page",
      targetId: "F1",
      cdpSessionId: pageChannel,
      ...connection.attached(pageChannel)
    }
    return { connection, page }
  })
