// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Stream } from "effect"

/**
 * Over `--remote-debugging-pipe`, Chrome exchanges UTF-8 JSON messages, each
 * terminated by a NUL byte. UTF-8 never uses that byte inside a character,
 * so messages can be split on it before they are decoded.
 */
const terminator = 0

const encoder = new TextEncoder()
// The pipe's bytes are one stream of UTF-8, decoded a message at a time: a
// byte order mark is dropped where the stream begins, at the start of its
// first message, and kept anywhere else.
const decoder = new TextDecoder()
const decoderKeepingMark = new TextDecoder("utf-8", { ignoreBOM: true })

/** Encodes one message for the browser's input pipe. */
export const encodeMessage = (message: string): Uint8Array => encoder.encode(`${message}\0`)

/**
 * A message from the browser longer than its limit, of which only its first
 * and last bytes are kept, as text: enough for the `id` a command's answer
 * starts with, and the `sessionId` an event of a target's ends with. One
 * past a `Last` limit is given before its end comes, so its last bytes are
 * those of what was read of it, which may not hold its end.
 */
export interface TooLong {
  readonly _tag: "TooLong"
  /**
   * The message's whole length, in bytes; for one past a `Last` limit, the
   * bytes of it read up to and with the piece of the pipe that passed the
   * limit, which depends on where the pipe's pieces fall.
   */
  readonly bytes: number
  /** The limit it passed, in bytes. */
  readonly limit: number
  readonly head: string
  readonly tail: string
}

/** A message from the browser, as text, or one too long to keep. */
export type Received = string | TooLong

/**
 * A limit past which a message is the last one read: as soon as a piece of
 * the pipe takes it past it, the message is given as `TooLong`, after the
 * messages before it and before its own end comes, and nothing after it is
 * read. A recheck between two pieces does not apply it, as nothing can be
 * given then: the next piece does.
 */
export interface Last {
  readonly _tag: "Last"
  readonly limit: number
}

/** The limit past which a message is the last one read (`Last`). */
export const last = (limit: number): Last => ({ _tag: "Last", limit })

/**
 * The longest a message may be, in bytes, given the start of it, its first
 * `headBytes` as text, from which the reader can tell which command it
 * answers, and its `length` so far, in bytes: a number, or `Last` for one
 * past which nothing more is read. Asked with each piece of a message once
 * it has reached `checkedFrom` bytes, so that a limit that falls meanwhile
 * applies to the rest; shorter ones are never checked, so no limit is lower.
 */
export type LimitOf = (head: string, length: number) => number | Last

// Enough of a message's start for `{"id":` and any command's number, or
// for an event's `method`, which Chrome writes first.
const headBytes = 256
// Enough of its end for `,"sessionId":"` and the 32 hexadecimal digits of a
// channel's id, `"}`, which Chrome adds last to a target's event.
const tailBytes = 256

/** How long a message grows before its limit is asked for: 64 KiB. */
export const checkedFrom = 64 * 1024

/** The message being read: its pieces until it passes its limit, and then only its head and tail. */
interface Reading {
  /** Whether a message has been read before it, so that it is not where the stream begins. */
  after: boolean
  pieces: Array<Uint8Array>
  length: number
  limit: number | undefined
  /** Whether nothing after it is read once it passes its limit (`Last`). */
  isLast: boolean
  /** Its start, as text, once it reached `checkedFrom`, which its limit is asked from. */
  start: string | undefined
  head: Uint8Array | undefined
  tail: Uint8Array | undefined
}

const reading = (): Reading => ({
  after: false,
  pieces: [],
  length: 0,
  limit: undefined,
  isLast: false,
  start: undefined,
  head: undefined,
  tail: undefined
})

const joined = (pieces: ReadonlyArray<Uint8Array>): Uint8Array => Buffer.concat(pieces)

/** The first `count` bytes of `pieces`, copied, so that they hold none of the rest. */
const first = (pieces: ReadonlyArray<Uint8Array>, count: number): Uint8Array => {
  const taken: Array<Uint8Array> = []
  let length = 0
  for (const piece of pieces) {
    if (length >= count) break
    taken.push(piece.subarray(0, count - length))
    length += Math.min(piece.length, count - length)
  }
  return new Uint8Array(joined(taken))
}

/** The last `count` bytes of `pieces`, copied, as `first` copies. */
const lastOf = (pieces: ReadonlyArray<Uint8Array>, count: number): Uint8Array => {
  const taken: Array<Uint8Array> = []
  let length = 0
  for (const piece of pieces.toReversed()) {
    if (length >= count) break
    taken.unshift(piece.subarray(Math.max(0, piece.length - (count - length))))
    length += Math.min(piece.length, count - length)
  }
  return new Uint8Array(joined(taken))
}

/**
 * Asks the limit of a message being read of at least `checkedFrom` bytes,
 * and lets go of all but its first and last bytes once it is past it; a
 * `Last` limit only with a piece of the pipe, not on a recheck.
 */
const applyLimit = (message: Reading, limitOf: LimitOf, rechecking = false) => {
  if (message.tail !== undefined || message.length < checkedFrom) return
  message.start ??= decoder.decode(first(message.pieces, headBytes))
  const limit = limitOf(message.start, message.length)
  if (rechecking && typeof limit !== "number") return
  message.limit = typeof limit === "number" ? limit : limit.limit
  message.isLast = typeof limit !== "number"
  if (message.length > message.limit) {
    message.head = first(message.pieces, headBytes)
    message.tail = lastOf(message.pieces, tailBytes)
    message.pieces = []
  }
}

/**
 * Adds a piece of a message, keeping no more of it than its limit allows.
 * An empty piece, as the terminator alone in a read, asks the limit again
 * all the same, so that one that fell meanwhile applies before the message
 * is decoded.
 */
const add = (message: Reading, piece: Uint8Array, limitOf: LimitOf) => {
  message.length += piece.length
  if (message.tail !== undefined) {
    if (piece.length > 0) message.tail = lastOf([message.tail, piece], tailBytes)
    // Asked still, past the limit, so that a `Last` limit given meanwhile, and passed, ends the reading here.
    if (!message.isLast && message.start !== undefined) {
      const limit = limitOf(message.start, message.length)
      if (typeof limit !== "number" && message.length > limit.limit) {
        message.limit = limit.limit
        message.isLast = true
      }
    }
    return
  }
  if (piece.length > 0) message.pieces.push(piece)
  // Asked again with each piece, as the limit may fall meanwhile, as when
  // the command an answer is for stops waiting for it.
  applyLimit(message, limitOf)
}

/** The message read, and a new one begun; `undefined` for an empty one, or one whose text is empty. */
const finish = (message: Reading): Received | undefined => {
  const { after, head, length, limit, pieces, tail } = message
  Object.assign(message, reading(), { after: true })
  if (length === 0) return undefined
  if (tail !== undefined) {
    return { _tag: "TooLong", bytes: length, limit: limit ?? 0, head: decoder.decode(head), tail: decoder.decode(tail) }
  }
  const text = (after ? decoderKeepingMark : decoder).decode(joined(pieces))
  return text === "" ? undefined : text
}

/**
 * Splits the browser's output pipe into messages, each kept up to the limit
 * `limitOf` gives it, and runs `heard` as each piece of the pipe arrives,
 * with how many of its bytes went to long messages, those of at least
 * `checkedFrom` so far: the piece of each such message, or all of one that
 * has just grown that long, its last piece and its terminator included, 0
 * for none. However the pipe's bytes are cut into pieces, the bytes
 * counted are the same, but for a message past a `Last` limit: counting
 * ends with the piece that passed it, so where that piece ends changes the
 * count, as it changes the message's `bytes`.
 * One longer is not kept: as it comes, all but its first and last bytes are
 * let go, and it becomes `TooLong`, so that no more of a message's bytes are
 * kept than its limit and one piece of the pipe. A message within its limit
 * is decoded into one string, so the limits `limitOf` gives must keep that
 * within the longest V8 allows, as the connection's do; with a higher one,
 * as `Infinity`, decoding a longer message fails. A message within its limit is held several
 * times over while it is read: as its pieces, as their join, and as the text
 * decoded from it, and then as what parsing it makes. Incomplete messages
 * are kept as a list of pieces and joined once, when their terminator
 * arrives, so a multi-megabyte message split across many chunks is not
 * copied again for every chunk. `recheckWith`, if given, is handed a
 * function that asks the limit of the message being read again, at once,
 * as its reader does when the command an answer is for stops waiting, a
 * `Last` limit aside, which only a piece applies. A message past a `Last`
 * limit is the last given, and the stream then ends; what is being read is
 * let go however the stream ends.
 */
export const decodeMessages = (
  limitOf: LimitOf,
  heard?: (longBytes: number) => void,
  recheckWith?: (recheck: () => void) => void
) =>
<E, R>(bytes: Stream.Stream<Uint8Array, E, R>): Stream.Stream<Received, E, R> =>
  Stream.suspend(() => {
    // The message being read, which `recheck` asks the limit of again
    // between two pieces, so that a limit that fell meanwhile lets go of
    // its bytes at once, though no more come.
    const current = reading()
    recheckWith?.(() => applyLimit(current, limitOf, true))
    // The message past a `Last` limit, once one is, after which nothing is read.
    let ended: Received | undefined
    return bytes.pipe(
      Stream.mapAccum(() => current, (message, chunk) => {
        const frames: Array<Received> = []
        if (ended !== undefined) return [message, frames]
        let start = 0
        let long = 0
        for (;;) {
          const end = chunk.indexOf(terminator, start)
          const before = message.length
          add(message, chunk.subarray(start, end === -1 ? chunk.length : end), limitOf)
          // What this read added to long messages: the piece, or, for one that
          // has just grown long, all of it so far.
          if (message.length >= checkedFrom) long += before >= checkedFrom ? message.length - before : message.length
          if (message.isLast && message.tail !== undefined) {
            // Its terminator counted, should it be in this read, as for any message.
            if (end !== -1) long += 1
            // Given now, after the messages before it, and nothing after it read.
            ended = finish(message)
            if (ended !== undefined) frames.push(ended)
            break
          }
          if (end === -1) break
          // Its terminator a byte of it too, so that a read holding that alone counts.
          if (message.length >= checkedFrom) long += 1
          const frame = finish(message)
          if (frame !== undefined) frames.push(frame)
          start = end + 1
        }
        heard?.(long)
        return [message, frames]
      }),
      Stream.takeUntil((frame) => frame === ended),
      // What is being read is let go however the reading ends.
      Stream.ensuring(Effect.sync(() => Object.assign(current, reading())))
    )
  })
