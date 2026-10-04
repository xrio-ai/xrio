// SPDX-License-Identifier: AGPL-3.0-only
import { Stream } from "effect"

/**
 * Over `--remote-debugging-pipe`, Chrome exchanges UTF-8 JSON messages, each
 * terminated by a NUL byte.
 */
const terminator = "\0"

const encoder = new TextEncoder()

/** Encodes one message for the browser's input pipe. */
export const encodeMessage = (message: string): Uint8Array => encoder.encode(message + terminator)

/**
 * Splits the browser's output pipe into messages.
 *
 * Incomplete messages are kept as a list of pieces and joined once, when their
 * terminator arrives, so a multi-megabyte message split across many chunks is
 * not copied again for every chunk.
 */
export const decodeMessages = <E, R>(bytes: Stream.Stream<Uint8Array, E, R>): Stream.Stream<string, E, R> =>
  bytes.pipe(
    Stream.decodeText(),
    Stream.mapAccum((): ReadonlyArray<string> => [], (pending, text) => {
      const parts = text.split(terminator)
      if (parts.length === 1) return [[...pending, text], []]
      const messages = [[...pending, parts[0]].join(""), ...parts.slice(1, -1)].filter((message) => message !== "")
      const rest = parts[parts.length - 1] ?? ""
      return [rest === "" ? [] : [rest], messages]
    })
  )
