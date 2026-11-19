// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a browser's TLS connections show a server before anything is
 * encrypted, and its HTTP/2 connections right after: the ClientHello, and the
 * first HTTP/2 frames. The parsers read raw bytes, so tests can feed them
 * recorded or generated ones, and fail with a typed error on bytes that are
 * not what they should be.
 */
import { Effect, Schema } from "effect"

/** Bytes that are not the ClientHello or HTTP/2 start they should be. */
class TlsParseError extends Schema.TaggedError<TlsParseError>()("TlsParseError", {
  message: Schema.String
}) {}

const fail = (message: string) => Effect.fail(new TlsParseError({ message }))

/** The GREASE values of RFC 8701, section 2, which Chromium sends at random to keep servers tolerant. */
const grease = new Set(Array.from({ length: 16 }, (_, index) => index * 0x1010 + 0x0a0a))

/** A value, or `GREASE` for one of RFC 8701's. */
const named = (value: number): number | "GREASE" => (grease.has(value) ? "GREASE" : value)

/** Reads big-endian fields from `source` in order; a read past its end fails. */
const reader = (source: Uint8Array) => {
  let offset = 0
  const left = () => source.length - offset
  const bytes = (count: number) =>
    count > left() ? fail(`The bytes end early: ${count} wanted, ${left()} left`) : Effect.sync(() => {
      const slice = source.subarray(offset, offset + count)
      offset += count
      return slice
    })
  const number = (count: number) =>
    Effect.map(bytes(count), (slice) => slice.reduce((value, byte) => value * 256 + byte, 0))
  return {
    left,
    bytes,
    u8: () => number(1),
    u16: () => number(2),
    u24: () => number(3),
    u32: () => number(4),
    bytes8: () => Effect.flatMap(number(1), bytes),
    bytes16: () => Effect.flatMap(number(2), bytes),
    /** Fails unless every byte was read: a length that claims less than was sent is malformed too. */
    end: (what: string) => (left() === 0 ? Effect.void : fail(`${what} has ${left()} bytes too many`))
  }
}

/** Reads `item` from `bytes` until they run out. */
const items = <A>(bytes: Uint8Array, item: (read: ReturnType<typeof reader>) => Effect.Effect<A, TlsParseError>) =>
  Effect.gen(function*() {
    const read = reader(bytes)
    const found: Array<A> = []
    while (read.left() > 0) found.push(yield* item(read))
    return found
  })

const list16 = (bytes: Uint8Array) => items(bytes, (read) => Effect.map(read.u16(), named))
const list8 = (bytes: Uint8Array) => items(bytes, (read) => read.u8())
const strings8 = (bytes: Uint8Array) =>
  items(bytes, (read) => Effect.map(read.bytes8(), (slice) => Buffer.from(slice).toString("latin1")))
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex")

/**
 * Each extension's payload, with what differs on every connection left out:
 * key shares keep their groups and lengths, the GREASE Encrypted Client Hello
 * its algorithms and the length of its key, a pre-shared key the lengths of
 * its tickets and binders, and padding only its presence, since its length
 * follows the rest of the ClientHello. Every byte of a parsed payload must be
 * read.
 */
const extensionValue = Effect.fnUntraced(function*(type: number, data: Uint8Array) {
  const read = reader(data)
  const done = <A>(value: A) => Effect.as(read.end(`Extension ${type}`), value)
  switch (type) {
    case 0: {
      // server_name: a list of (type, name).
      const hosts = yield* items(yield* read.bytes16(), (names) =>
        Effect.gen(function*() {
          yield* names.u8()
          return Buffer.from(yield* names.bytes16()).toString("latin1")
        }))
      return yield* done(hosts)
    }
    case 10: // supported_groups
    case 13: // signature_algorithms
      return yield* done(yield* list16(yield* read.bytes16()))
    case 27: // compress_certificate, its algorithms after a one-byte length
    case 43: // supported_versions, the same
      return yield* done(yield* list16(yield* read.bytes8()))
    case 11: // ec_point_formats
    case 45: // psk_key_exchange_modes
      return yield* done(yield* list8(yield* read.bytes8()))
    case 16: // application_layer_protocol_negotiation
    case 17513:
    case 17613: // application_settings, the old and new code points
      return yield* done(yield* strings8(yield* read.bytes16()))
    case 51: {
      // key_share: (group, key) pairs; the keys are new on every connection.
      const shares = yield* items(yield* read.bytes16(), (share) =>
        Effect.gen(function*() {
          const group = named(yield* share.u16())
          return [group, (yield* share.bytes16()).length] as const
        }))
      return yield* done(shares)
    }
    case 65037: {
      // encrypted_client_hello: Chromium sends a GREASE one, its configuration
      // identifier, key and payload random.
      const kind = yield* read.u8()
      const kdf = yield* read.u16()
      const aead = yield* read.u16()
      yield* read.u8()
      const encLength = (yield* read.bytes16()).length
      yield* read.bytes16()
      return yield* done({ kind, kdf, aead, encLength })
    }
    case 41: {
      // pre_shared_key, which a resumption offers: the server's tickets, each
      // with its obfuscated age, then a binder for each, all new on every
      // connection.
      const identities = yield* items(yield* read.bytes16(), (identity) =>
        Effect.gen(function*() {
          const ticket = yield* identity.bytes16()
          yield* identity.u32()
          return ticket.length
        }))
      const binders = yield* items(
        yield* read.bytes16(),
        (binder) => Effect.map(binder.bytes8(), (bytes) => bytes.length)
      )
      return yield* done({ identities, binders })
    }
    case 21: // padding
      return "present"
    default:
      return hex(data)
  }
})

/** A ClientHello, normalized as `extensionValue` says, with its extensions by type and their order left out. */
export interface ClientHello {
  /** The version in the first record's header: 0x0301 by convention for a ClientHello, which servers may see. */
  readonly recordVersion: number
  /** How many records carried it. */
  readonly recordCount: number
  readonly legacyVersion: number
  readonly sessionIdLength: number
  readonly cipherSuites: ReadonlyArray<number | "GREASE">
  readonly compressionMethods: ReadonlyArray<number>
  /** The extension types, without GREASE ones; Chromium sends them in a new order on each connection. */
  readonly extensionTypes: ReadonlyArray<number>
  /** The GREASE extensions' payloads, in hexadecimal, sorted: BoringSSL sends one empty and one of a zero byte. */
  readonly greaseExtensions: ReadonlyArray<string>
  /** Each extension's normalized payload, by type. */
  readonly extensions: Readonly<Record<string, unknown>>
}

/**
 * The length of the first complete ClientHello handshake message in
 * `bytes`, TLS records included, or undefined while more bytes are needed.
 * A ClientHello may span several records, and so may the handshake header
 * that gives its length. A record that is not a handshake ends it, for the
 * parser to refuse.
 */
export const clientHelloRecordsLength = (bytes: Uint8Array): number | undefined => {
  let offset = 0
  const handshake: Array<number> = []
  while (offset + 5 <= bytes.length) {
    const type = bytes[offset] ?? 0
    const length = ((bytes[offset + 3] ?? 0) << 8) | (bytes[offset + 4] ?? 0)
    if (offset + 5 + length > bytes.length) return undefined
    handshake.push(...bytes.subarray(offset + 5, offset + 5 + length))
    offset += 5 + length
    if (type !== 22) return offset
    if (handshake.length >= 4) {
      const needed = 4 + (((handshake[1] ?? 0) << 16) | ((handshake[2] ?? 0) << 8) | (handshake[3] ?? 0))
      if (handshake.length >= needed) return offset
    }
  }
  return undefined
}

/**
 * A ClientHello as compared, and the order its extensions came in on the
 * wire, GREASE ones included, which Chromium changes on every connection and
 * is kept as evidence only.
 */
interface ParsedClientHello {
  readonly hello: ClientHello
  readonly extensionOrder: ReadonlyArray<number | "GREASE">
}

/** Parses the ClientHello in `records`, its TLS handshake records as received, and nothing after them. */
export const parseClientHello = Effect.fn("Tls.parseClientHello")(function*(records: Uint8Array) {
  // Join the records' payloads into the handshake message.
  const outer = reader(records)
  const parts: Array<Uint8Array> = []
  const recordVersions: Array<number> = []
  while (outer.left() > 0) {
    const type = yield* outer.u8()
    recordVersions.push(yield* outer.u16())
    const payload = yield* outer.bytes16()
    if (type !== 22) return yield* fail(`A TLS record of type ${type} came before the ClientHello ended`)
    parts.push(payload)
  }
  const message = reader(Buffer.concat(parts))
  if ((yield* message.u8()) !== 1) return yield* fail("The first handshake message is not a ClientHello")
  const body = reader(yield* message.bytes(yield* message.u24()))
  yield* message.end("The handshake")
  const legacyVersion = yield* body.u16()
  yield* body.bytes(32)
  const sessionIdLength = (yield* body.bytes8()).length
  const cipherSuites = yield* list16(yield* body.bytes16())
  const compressionMethods = yield* list8(yield* body.bytes8())
  const extensions = reader(yield* body.bytes16())
  yield* body.end("The ClientHello")
  const types: Array<number> = []
  const extensionOrder: Array<number | "GREASE"> = []
  const greaseExtensions: Array<string> = []
  const values: Record<string, unknown> = {}
  while (extensions.left() > 0) {
    const type = yield* extensions.u16()
    const data = yield* extensions.bytes16()
    extensionOrder.push(named(type))
    if (grease.has(type)) {
      greaseExtensions.push(hex(data))
      continue
    }
    types.push(type)
    values[String(type)] = yield* extensionValue(type, data)
  }
  const hello: ClientHello = {
    recordVersion: recordVersions[0] ?? 0,
    recordCount: recordVersions.length,
    legacyVersion,
    sessionIdLength,
    cipherSuites,
    compressionMethods,
    extensionTypes: types.toSorted((a, b) => a - b),
    greaseExtensions: greaseExtensions.toSorted(),
    extensions: values
  }
  const parsed: ParsedClientHello = { hello, extensionOrder }
  return parsed
})

/** An HTTP/2 frame as the client sent it, with what its type says about the connection. */
type Http2Frame =
  | {
    readonly type: "SETTINGS"
    readonly stream: number
    readonly ack: boolean
    /** Its parameters, `[identifier, value]`, in the order sent. */
    readonly settings: ReadonlyArray<readonly [number, number]>
  }
  | { readonly type: "WINDOW_UPDATE"; readonly stream: number; readonly increment: number }
  | {
    readonly type: "PRIORITY" | "HEADERS"
    readonly stream: number
    readonly flags: number
    /** Whether it is exclusive, the stream it depends on, and its weight from 1 to 256, if it carries one. */
    readonly priority: readonly [boolean, number, number] | null
  }
  | { readonly type: string; readonly stream: number; readonly flags: number; readonly length: number }

/** The first frames of an HTTP/2 connection, as the client sent them. */
export interface Http2Start {
  /** Every frame up to and including the first HEADERS frame, in the order sent. */
  readonly frames: ReadonlyArray<Http2Frame>
  /** Whether the connection got as far as its first HEADERS frame before it closed. */
  readonly requested: boolean
}

const preface = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", "latin1")

/** HTTP/2's frame types by number (RFC 9113, section 6). */
const frameTypes = [
  "DATA",
  "HEADERS",
  "PRIORITY",
  "RST_STREAM",
  "SETTINGS",
  "PUSH_PROMISE",
  "PING",
  "GOAWAY",
  "WINDOW_UPDATE",
  "CONTINUATION"
]

/** A priority field: whether it is exclusive, the stream it depends on, and its weight from 1 to 256. */
const priorityOf = Effect.fnUntraced(function*(read: ReturnType<typeof reader>) {
  const dependency = yield* read.u32()
  const weight = yield* read.u8()
  return [dependency >= 0x80000000, dependency % 0x80000000, weight + 1] as const
})

/** One frame's content, refusing a length its type does not allow. */
const frameOf = Effect.fnUntraced(function*(type: number, flags: number, stream: number, payload: Uint8Array) {
  const read = reader(payload)
  const name = frameTypes[type] ?? `type ${type}`
  if (type === 4) {
    if (payload.length % 6 !== 0) return yield* fail(`A SETTINGS frame of ${payload.length} bytes, not a multiple of 6`)
    const settings: Array<readonly [number, number]> = []
    while (read.left() > 0) settings.push([yield* read.u16(), yield* read.u32()])
    const frame: Http2Frame = { type: "SETTINGS", stream, ack: (flags & 0x1) !== 0, settings }
    return frame
  }
  if (type === 8) {
    if (payload.length !== 4) return yield* fail(`A WINDOW_UPDATE frame of ${payload.length} bytes, not 4`)
    const frame: Http2Frame = { type: "WINDOW_UPDATE", stream, increment: (yield* read.u32()) % 0x80000000 }
    return frame
  }
  if (type === 2) {
    if (payload.length !== 5) return yield* fail(`A PRIORITY frame of ${payload.length} bytes, not 5`)
    const frame: Http2Frame = { type: "PRIORITY", stream, flags, priority: yield* priorityOf(read) }
    return frame
  }
  if (type === 1) {
    if ((flags & 0x8) !== 0) yield* read.u8()
    const frame: Http2Frame = {
      type: "HEADERS",
      stream,
      flags,
      priority: (flags & 0x20) !== 0 ? yield* priorityOf(read) : null
    }
    return frame
  }
  const frame: Http2Frame = { type: name, stream, flags, length: payload.length }
  return frame
})

/**
 * The first frames of an HTTP/2 connection in `bytes`, the decrypted bytes the
 * client sent, up to its first HEADERS frame. Undefined while that frame has
 * not arrived, unless `closed`, when the connection ended without one: then
 * the frames it did send, if they are complete.
 */
export const parseHttp2Start = Effect.fn("Tls.parseHttp2Start")(function*(bytes: Uint8Array, closed: boolean = false) {
  if (bytes.length < preface.length) {
    return closed ? yield* fail("The connection closed before the HTTP/2 preface") : undefined
  }
  if (!Buffer.from(bytes.subarray(0, preface.length)).equals(preface)) {
    return yield* fail("The connection did not start with the HTTP/2 preface")
  }
  const frames: Array<Http2Frame> = []
  const read = reader(bytes.subarray(preface.length))
  let partial = false
  while (read.left() >= 9) {
    const length = yield* read.u24()
    const type = yield* read.u8()
    const flags = yield* read.u8()
    const stream = (yield* read.u32()) % 0x80000000
    if (length > read.left()) {
      partial = true
      break
    }
    frames.push(yield* frameOf(type, flags, stream, yield* read.bytes(length)))
    if (type === 1) {
      const start: Http2Start = { frames, requested: true }
      return start
    }
  }
  if (!closed) return undefined
  if (partial || read.left() > 0) return yield* fail("The connection closed in the middle of a frame")
  const start: Http2Start = { frames, requested: false }
  return start
})
