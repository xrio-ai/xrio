// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { type Cause, Deferred, Effect, Exit, Queue, Schema, Stream } from "effect"
import type * as ConfinedClient from "../src/ConfinedClient.ts"

/** A message `serve` sends a client: an answer, or an event. */
const Message = Schema.Struct({
  id: Schema.optionalKey(Schema.Int),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  result: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Int, message: Schema.String })),
  sessionId: Schema.optionalKey(Schema.String)
})
export type Message = typeof Message.Type
const decodeMessage = Schema.decodeUnknownSync(Schema.fromJsonString(Message))

const TargetInfo = Schema.Struct({ targetId: Schema.String, url: Schema.optionalKey(Schema.String) })
const decodeAttached = Schema.decodeUnknownSync(
  Schema.Struct({ sessionId: Schema.String, targetInfo: TargetInfo, waitingForDebugger: Schema.Boolean })
)
export const decodeTargetEvent = Schema.decodeUnknownSync(Schema.Struct({ targetInfo: TargetInfo }))
export const decodeTargets = Schema.decodeUnknownSync(Schema.Struct({ targetInfos: Schema.Array(TargetInfo) }))

/**
 * A DevTools client in memory: it writes commands and keeps, in the order
 * `serve` sent them, every answer and event, which any number of waits read
 * at once, each from the first.
 */
export const makeDevToolsClient = Effect.gen(function*() {
  const written = yield* Queue.unbounded<string, Cause.Done>()
  const seen: Array<Message> = []
  // Done as the next message comes, then made anew.
  let arrived = Deferred.makeUnsafe<void>()
  let nextId = 1
  const client: ConfinedClient.Client = {
    messages: Stream.fromQueue(written),
    send: (message) => {
      seen.push(decodeMessage(message))
      const waiting = arrived
      arrived = Deferred.makeUnsafe<void>()
      Deferred.doneUnsafe(waiting, Exit.void)
    }
  }
  /** The first message `serve` sent, so far or later, that `matches`. */
  const until = (matches: (message: Message) => boolean): Effect.Effect<Message> => {
    const from = (index: number): Effect.Effect<Message> =>
      Effect.suspend(() => {
        const found = seen.slice(index).find(matches)
        if (found !== undefined) return Effect.succeed(found)
        const next = seen.length
        return Effect.andThen(Deferred.await(arrived), from(next))
      })
    return from(0)
  }
  /** Sends a command and waits for its answer. */
  const call = (method: string, params?: object, sessionId?: string) =>
    Effect.gen(function*() {
      const id = nextId++
      yield* Queue.offer(
        written,
        JSON.stringify({
          id,
          method,
          ...(params === undefined ? {} : { params }),
          ...(sessionId === undefined ? {} : { sessionId })
        })
      )
      return yield* until((message) => message.id === id)
    })
  return {
    client,
    call,
    until,
    /** Writes a message as it is. */
    write: (text: string) => Queue.offer(written, text),
    /** The events of `method` read so far. */
    events: (method: string) => seen.filter((message) => message.method === method),
    /** Every message read so far, in order. */
    seen: () => seen,
    disconnect: Queue.end(written)
  }
})

/** A DevTools client in memory, as `makeDevToolsClient` makes it. */
export type DevToolsClient = Effect.Success<typeof makeDevToolsClient>

/** What an event of `Target.attachedToTarget` tells. */
export const attachedOf = (event: Message | undefined) => decodeAttached(event?.params)

/** The refusal in an answer, which must hold one. */
export const refusalOf = (message: Message) => {
  assert.isDefined(message.error, JSON.stringify(message))
  return message.error ?? { code: 0, message: "" }
}

/** The result in an answer, which must hold one. */
export const resultOf = (message: Message) => {
  assert.isDefined(message.result, JSON.stringify(message))
  return message.result ?? {}
}
