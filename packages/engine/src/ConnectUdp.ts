// SPDX-License-Identifier: AGPL-3.0-only
/**
 * UDP proxying over HTTP/1.1 (RFC 9298), as the Relay speaks it: the
 * request, the capsules of RFC 9297 that carry datagrams on the connection
 * once it is upgraded, and the bound form, in which one connection carries
 * datagrams to and from any peer, each with its peer's address and port
 * (draft-ietf-masque-connect-udp-listen-16).
 */
import { isIP } from "node:net"
import { addressBytes, addressOfBytes, type Endpoint } from "./Address.ts"
import { incomplete, malformed, type Parsed, read } from "./Parsed.ts"

/** The Upgrade token of UDP proxying. */
export const upgradeToken = "connect-udp"

/** The path, on the proxy, that asks for any peer: both of the URI template's variables `*`, percent-encoded. */
export const boundPath = "/.well-known/masque/udp/%2A/%2A/"

/** The path, on the proxy, that asks for UDP to `target`, an IPv6 address's colons percent-encoded. */
const targetPath = (target: Endpoint): string =>
  `/.well-known/masque/udp/${encodeURIComponent(target.host)}/${target.port}/`

/**
 * The head of a request for UDP proxying, sent to the proxy at `authority`,
 * for `target` or, with `"any"`, bound to any peer, with the proxy's
 * `authorization` when given.
 */
export const requestHead = (
  target: Endpoint | "any",
  authority: string,
  authorization?: string
): string => {
  const lines = [
    `GET ${target === "any" ? boundPath : targetPath(target)} HTTP/1.1`,
    `Host: ${authority}`,
    "Connection: Upgrade",
    `Upgrade: ${upgradeToken}`,
    "Capsule-Protocol: ?1",
    ...(target === "any" ? ["Connect-UDP-Bind: ?1"] : []),
    ...(authorization === undefined ? [] : [`Proxy-Authorization: ${authorization}`])
  ]
  return `${lines.join("\r\n")}\r\n\r\n`
}

/** The answer that accepts bound UDP proxying. */
export const boundAnswer = [
  "HTTP/1.1 101 Switching Protocols",
  "Connection: Upgrade",
  `Upgrade: ${upgradeToken}`,
  "Capsule-Protocol: ?1",
  "Connect-UDP-Bind: ?1"
].join("\r\n") + "\r\n\r\n"

/** Whether a header's value is the structured field boolean true (RFC 8941), as `?1`. */
export const isTrue = (value: string | ReadonlyArray<string> | undefined): boolean =>
  typeof value === "string" && value.trim() === "?1"

/** The capsule types the Relay reads and writes. */
export const capsuleTypes = {
  /** RFC 9297's: one HTTP datagram. */
  datagram: 0x00,
  /** The bound form's: a context for a peer, or for any with IP version 0. */
  compressionAssign: 0x11,
  compressionAck: 0x12,
  compressionClose: 0x13
} as const

/** A variable-length integer (RFC 9000, section 16), of a value up to 2^53 - 1. */
export const varint = (value: number): Array<number> => {
  if (value < 0x40) return [value]
  if (value < 0x4000) return [0x40 | (value >> 8), value & 0xff]
  if (value < 0x40000000) return [0x80 | (value >>> 24), (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
  const high = Math.floor(value / 2 ** 32)
  const low = value >>> 0
  return [
    0xc0 | (high >>> 24),
    (high >>> 16) & 0xff,
    (high >>> 8) & 0xff,
    high & 0xff,
    low >>> 24,
    (low >>> 16) & 0xff,
    (low >>> 8) & 0xff,
    low & 0xff
  ]
}

/** The variable-length integer at `at`; one over 2^53 - 1, which no capsule here needs, is malformed. */
export const readVarint = (bytes: Uint8Array, at: number): Parsed<number> => {
  const first = bytes[at]
  if (first === undefined) return incomplete
  const length = 1 << (first >> 6)
  if (bytes.length < at + length) return incomplete
  let value = first & 0x3f
  for (let index = 1; index < length; index++) value = value * 256 + (bytes[at + index] ?? 0)
  return Number.isSafeInteger(value) ? read(value, length) : malformed("a number too large for this proxy")
}

/** A capsule: its type and its value. */
export interface Capsule {
  readonly type: number
  readonly value: Uint8Array
}

/** A capsule of `type` holding `value`, as the connection carries it. */
export const capsule = (type: number, value: Uint8Array): Uint8Array =>
  Buffer.concat([Uint8Array.from([...varint(type), ...varint(value.length)]), value])

/** The capsule at the start of `bytes`; one whose value is longer than `maxLength` is malformed. */
export const readCapsule = (bytes: Uint8Array, maxLength: number): Parsed<Capsule> => {
  const type = readVarint(bytes, 0)
  if (type._tag !== "Read") return type
  const length = readVarint(bytes, type.length)
  if (length._tag !== "Read") return length
  if (length.value > maxLength) return malformed(`a capsule of ${length.value} bytes`)
  const start = type.length + length.length
  if (bytes.length < start + length.value) return incomplete
  return read({ type: type.value, value: bytes.subarray(start, start + length.value) }, start + length.value)
}

/** A datagram with its peer: where it goes, from the client, or where it came from, from the proxy. */
export interface Datagram {
  readonly peer: Endpoint
  readonly payload: Uint8Array
}

/**
 * A DATAGRAM capsule in the uncompressed context `contextId`: the peer's IP
 * version, address and port, then the payload. Undefined for a peer that is
 * not an address.
 */
export const uncompressedDatagram = (contextId: number, datagram: Datagram): Uint8Array | undefined => {
  const address = addressBytes(datagram.peer.host)
  if (address === undefined) return undefined
  const head = Uint8Array.from([
    ...varint(contextId),
    isIP(datagram.peer.host),
    ...address,
    datagram.peer.port >> 8,
    datagram.peer.port & 0xff
  ])
  return capsule(capsuleTypes.datagram, Buffer.concat([head, datagram.payload]))
}

/** A DATAGRAM capsule of context `contextId` holding `payload` alone, as a context for one peer carries it. */
export const contextDatagram = (contextId: number, payload: Uint8Array): Uint8Array =>
  capsule(capsuleTypes.datagram, Buffer.concat([Uint8Array.from(varint(contextId)), payload]))

/** An HTTP datagram: its context and what follows the context's ID. */
export interface HttpDatagram {
  readonly contextId: number
  readonly rest: Uint8Array
}

/** A DATAGRAM capsule's value, read as an HTTP datagram. */
export const readHttpDatagram = (value: Uint8Array): HttpDatagram | undefined => {
  const contextId = readVarint(value, 0)
  return contextId._tag === "Read" ? { contextId: contextId.value, rest: value.subarray(contextId.length) } : undefined
}

/**
 * What follows the context's ID in an uncompressed context, or undefined for
 * what is not a datagram of one, or one for port 0, which UDP cannot send to.
 */
export const readUncompressed = (rest: Uint8Array): Datagram | undefined => {
  const version = rest[0]
  const length = version === 4 ? 4 : version === 6 ? 16 : undefined
  if (length === undefined || rest.length < 1 + length + 2) return undefined
  const port = ((rest[1 + length] ?? 0) << 8) | (rest[2 + length] ?? 0)
  if (port === 0) return undefined
  return {
    peer: { host: addressOfBytes(rest.subarray(1, 1 + length)), port },
    payload: rest.subarray(3 + length)
  }
}

/** A COMPRESSION_ASSIGN capsule's context and IP version; 0, the uncompressed context, has no address. */
export interface Assignment {
  readonly contextId: number
  readonly ipVersion: number
}

/** A COMPRESSION_ASSIGN capsule's value, or undefined for one that holds what the draft does not send. */
export const readAssignment = (value: Uint8Array): Assignment | undefined => {
  const contextId = readVarint(value, 0)
  if (contextId._tag !== "Read") return undefined
  const ipVersion = value[contextId.length]
  const expected = ipVersion === 0 ? 1 : ipVersion === 4 ? 7 : ipVersion === 6 ? 19 : undefined
  if (ipVersion === undefined || expected === undefined || value.length !== contextId.length + expected) {
    return undefined
  }
  return { contextId: contextId.value, ipVersion }
}

/** A COMPRESSION_ASSIGN capsule for the uncompressed context `contextId`. */
export const assignUncompressed = (contextId: number): Uint8Array =>
  capsule(capsuleTypes.compressionAssign, Uint8Array.from([...varint(contextId), 0]))

/** A COMPRESSION_ACK or COMPRESSION_CLOSE capsule for `contextId`. */
export const contextCapsule = (
  type: typeof capsuleTypes.compressionAck | typeof capsuleTypes.compressionClose,
  contextId: number
): Uint8Array => capsule(type, Uint8Array.from(varint(contextId)))
