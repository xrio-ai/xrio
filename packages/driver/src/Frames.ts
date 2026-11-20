// SPDX-License-Identifier: AGPL-3.0-only
import { Exit, Schema } from "effect"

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

/** The browser's answer to a command. */
export type Response = typeof ResponseFrame.Type

/** An event the browser sent. */
export type Event = typeof EventFrame.Type

const decodeFrame = Schema.decodeUnknownExit(Schema.fromJsonString(Schema.Union([ResponseFrame, EventFrame])))

/**
 * One message the browser sent, as the driver reads it: a response when it
 * reads as one, else an event when it reads as one, else nothing, a
 * malformed message the driver ignores. A message is the text between two NUL
 * bytes of the browser's output, which `Framing.decodeMessages` splits.
 */
export const readFrame = (message: string): { readonly response: Response } | { readonly event: Event } | undefined => {
  const frame = decodeFrame(message)
  if (Exit.isFailure(frame)) return undefined
  const value = frame.value
  return "id" in value ? { response: value } : { event: value }
}
