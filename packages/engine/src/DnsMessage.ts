// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The two DNS messages (RFC 1035) the Relay exchanges with a name resolver
 * over DNS over HTTPS (RFC 8484): a query for one name's IPv4 or IPv6
 * addresses, and the addresses an answer to it holds.
 */

/** The record types the Relay asks for: IPv4 and IPv6 addresses. */
export type AddressType = "A" | "AAAA"

const typeCodes: Readonly<Record<AddressType, number>> = { A: 1, AAAA: 28 }
const classIn = 1
const headerLength = 12
const nxDomain = 3

/**
 * A query for `name`'s records of `type`, recursion desired, with ID 0, which
 * RFC 8484 recommends so that an HTTP cache can serve repeated queries.
 * Undefined for a name DNS cannot carry: an empty label, one over 63 bytes,
 * a name over 255 bytes, or one that is not ASCII, as a host the WHATWG URL
 * parser has read never is.
 */
export const query = (name: string, type: AddressType): Uint8Array | undefined => {
  const labels = (name.endsWith(".") ? name.slice(0, -1) : name).split(".")
  const encoded: Array<number> = []
  for (const label of labels) {
    // A label is 1 to 63 octets (RFC 1035, section 2.3.4).
    if (label.length === 0 || label.length > 63 || !/^[\x21-\x7e]+$/.test(label)) return undefined
    encoded.push(label.length, ...Buffer.from(label, "ascii"))
  }
  encoded.push(0)
  // The whole name is at most 255 octets, its length bytes and the root's included.
  if (encoded.length > 255) return undefined
  const code = typeCodes[type]
  return Uint8Array.from([
    // ID 0; QR 0, opcode 0, RD 1; QDCOUNT 1; no answer, authority or additional records.
    0,
    0,
    0x01,
    0x00,
    0,
    1,
    0,
    0,
    0,
    0,
    0,
    0,
    ...encoded,
    code >> 8,
    code & 0xff,
    0,
    classIn
  ])
}

/** Where the name starting at `at` ends, following no pointer, or undefined past the message's end. */
const skipName = (message: Uint8Array, at: number): number | undefined => {
  let offset = at
  for (;;) {
    const length = message[offset]
    if (length === undefined) return undefined
    // A pointer (two top bits set) ends the name in its two bytes (RFC 1035, section 4.1.4).
    if ((length & 0xc0) === 0xc0) return offset + 2 <= message.length ? offset + 2 : undefined
    // The other two top-bit patterns are reserved.
    if ((length & 0xc0) !== 0) return undefined
    offset += 1 + length
    if (length === 0) return offset
  }
}

const readUint16 = (message: Uint8Array, at: number): number => ((message[at] ?? 0) << 8) | (message[at + 1] ?? 0)

const formatAddress = (data: Uint8Array, type: AddressType): string => {
  if (type === "A") return Array.from(data).join(".")
  const groups: Array<string> = []
  for (let index = 0; index < 16; index += 2) groups.push(readUint16(data, index).toString(16))
  // The URL parser writes an IPv6 address in its shortest form (RFC 5952).
  return new URL(`http://[${groups.join(":")}]`).hostname.slice(1, -1)
}

/**
 * The addresses of `type` in the answer section of `message`, in order: every
 * A or AAAA record, so those a CNAME chain leads to as well. Empty for an
 * answer without any, such as one saying the name does not exist (NXDOMAIN).
 * Undefined for a message that is not a successful answer: a query, a
 * truncated or malformed message, or any other error code.
 */
export const addresses = (message: Uint8Array, type: AddressType): ReadonlyArray<string> | undefined => {
  if (message.length < headerLength) return undefined
  const flags = readUint16(message, 2)
  const isAnswer = (flags & 0x8000) !== 0
  const truncated = (flags & 0x0200) !== 0
  const code = flags & 0x000f
  if (!isAnswer || truncated) return undefined
  if (code === nxDomain) return []
  if (code !== 0) return undefined
  const questions = readUint16(message, 4)
  const answers = readUint16(message, 6)
  let offset: number | undefined = headerLength
  for (let index = 0; index < questions; index++) {
    offset = skipName(message, offset)
    if (offset === undefined || offset + 4 > message.length) return undefined
    offset += 4
  }
  const wanted = typeCodes[type]
  const dataLength = type === "A" ? 4 : 16
  const found: Array<string> = []
  for (let index = 0; index < answers; index++) {
    offset = skipName(message, offset)
    if (offset === undefined || offset + 10 > message.length) return undefined
    const recordType = readUint16(message, offset)
    const recordClass = readUint16(message, offset + 2)
    const length = readUint16(message, offset + 8)
    const start = offset + 10
    if (start + length > message.length) return undefined
    if (recordType === wanted && recordClass === classIn) {
      if (length !== dataLength) return undefined
      found.push(formatAddress(message.subarray(start, start + length), type))
    }
    offset = start + length
  }
  return found
}
