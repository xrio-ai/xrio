// SPDX-License-Identifier: AGPL-3.0-only
/**
 * STUN messages (RFC 8489), as the stand-in ICE and TURN servers of the leak
 * tests read and write them: the header, the attributes they use, the
 * XOR-encoded addresses, MESSAGE-INTEGRITY and FINGERPRINT.
 */
import { createHash, createHmac } from "node:crypto"
import { isIPv6 } from "node:net"
import { crc32 } from "node:zlib"

const magicCookie = 0x2112a442
const headerLength = 20

/** The message types the servers answer or send. */
export const messageTypes = {
  bindingRequest: 0x0001,
  bindingSuccess: 0x0101,
  allocateRequest: 0x0003,
  allocateSuccess: 0x0103,
  allocateError: 0x0113,
  refreshRequest: 0x0004,
  refreshSuccess: 0x0104,
  createPermissionRequest: 0x0008,
  createPermissionSuccess: 0x0108,
  channelBindRequest: 0x0009,
  channelBindSuccess: 0x0109
} as const

/** The attribute types the servers read or write. */
export const attributeTypes = {
  username: 0x0006,
  messageIntegrity: 0x0008,
  errorCode: 0x0009,
  lifetime: 0x000d,
  xorPeerAddress: 0x0012,
  realm: 0x0014,
  nonce: 0x0015,
  xorRelayedAddress: 0x0016,
  xorMappedAddress: 0x0020,
  fingerprint: 0x8028
} as const

/** A STUN message: its type, transaction ID and attributes, in order. */
export interface StunMessage {
  readonly type: number
  readonly transactionId: Uint8Array
  readonly attributes: ReadonlyArray<{ readonly type: number; readonly value: Uint8Array }>
}

/** The length of the whole STUN message at the start of `buffer`, or undefined while its header is incomplete. */
export const messageLength = (buffer: Uint8Array): number | undefined =>
  buffer.length < headerLength ? undefined : headerLength + (((buffer[2] ?? 0) << 8) | (buffer[3] ?? 0))

/** Reads one whole STUN message, or undefined for anything that is not one. */
export const readMessage = (buffer: Uint8Array): StunMessage | undefined => {
  const length = messageLength(buffer)
  if (length === undefined || buffer.length < length) return undefined
  const view = Buffer.from(buffer.buffer, buffer.byteOffset, length)
  if (view.readUInt32BE(4) !== magicCookie) return undefined
  const attributes: Array<{ type: number; value: Uint8Array }> = []
  let at = headerLength
  while (at + 4 <= length) {
    const type = view.readUInt16BE(at)
    const size = view.readUInt16BE(at + 2)
    if (at + 4 + size > length) return undefined
    attributes.push({ type, value: Uint8Array.from(view.subarray(at + 4, at + 4 + size)) })
    at += 4 + size + ((4 - (size % 4)) % 4)
  }
  return { type: view.readUInt16BE(0), transactionId: Uint8Array.from(view.subarray(8, 20)), attributes }
}

/** An attribute's value, or undefined when the message has none of `type`. */
export const attribute = (message: StunMessage, type: number): Uint8Array | undefined =>
  message.attributes.find((entry) => entry.type === type)?.value

const header = (type: number, length: number, transactionId: Uint8Array) => {
  const bytes = Buffer.alloc(headerLength)
  bytes.writeUInt16BE(type, 0)
  bytes.writeUInt16BE(length, 2)
  bytes.writeUInt32BE(magicCookie, 4)
  Buffer.from(transactionId).copy(bytes, 8)
  return bytes
}

const encodeAttribute = (type: number, value: Uint8Array) => {
  const padding = (4 - (value.length % 4)) % 4
  const bytes = Buffer.alloc(4 + value.length + padding)
  bytes.writeUInt16BE(type, 0)
  bytes.writeUInt16BE(value.length, 2)
  Buffer.from(value).copy(bytes, 4)
  return bytes
}

/**
 * Writes a STUN message with `attributes`, then MESSAGE-INTEGRITY keyed by
 * `key` when given, then FINGERPRINT when asked for, each computed over the
 * message as RFC 8489, sections 14.5 and 14.7, say.
 */
export const writeMessage = (
  type: number,
  transactionId: Uint8Array,
  attributes: ReadonlyArray<{ readonly type: number; readonly value: Uint8Array }>,
  options: { readonly key?: Uint8Array; readonly fingerprint?: boolean } = {}
): Buffer => {
  let body = Buffer.concat(attributes.map((entry) => encodeAttribute(entry.type, entry.value)))
  if (options.key !== undefined) {
    // The length counts the integrity attribute, but not what follows it.
    const covered = Buffer.concat([header(type, body.length + 24, transactionId), body])
    const integrity = createHmac("sha1", options.key).update(covered).digest()
    body = Buffer.concat([body, encodeAttribute(attributeTypes.messageIntegrity, integrity)])
  }
  if (options.fingerprint === true) {
    const covered = Buffer.concat([header(type, body.length + 8, transactionId), body])
    const value = Buffer.alloc(4)
    value.writeUInt32BE((crc32(covered) ^ 0x5354554e) >>> 0)
    body = Buffer.concat([body, encodeAttribute(attributeTypes.fingerprint, value)])
  }
  return Buffer.concat([header(type, body.length, transactionId), body])
}

/** An XOR-MAPPED-ADDRESS, XOR-RELAYED-ADDRESS or XOR-PEER-ADDRESS value for `address` and `port`. */
export const xorAddress = (address: string, port: number, transactionId: Uint8Array): Uint8Array => {
  const v6 = isIPv6(address)
  const bytes = Buffer.alloc(v6 ? 20 : 8)
  bytes.writeUInt8(v6 ? 0x02 : 0x01, 1)
  bytes.writeUInt16BE(port ^ (magicCookie >>> 16), 2)
  const raw = v6 ? ipv6Bytes(address) : Buffer.from(address.split(".").map(Number))
  const mask = Buffer.concat([Buffer.alloc(4), Buffer.from(transactionId)])
  mask.writeUInt32BE(magicCookie, 0)
  for (let index = 0; index < raw.length; index++) bytes[4 + index] = (raw[index] ?? 0) ^ (mask[index] ?? 0)
  return bytes
}

/**
 * The address and port an XOR-encoded address attribute holds, or undefined
 * for a value of another family or length, or with a transaction ID that is
 * not 12 bytes.
 */
export const readXorAddress = (
  value: Uint8Array,
  transactionId: Uint8Array
): { address: string; port: number } | undefined => {
  const bytes = Buffer.from(value)
  const length = bytes[1] === 0x01 ? 8 : bytes[1] === 0x02 ? 20 : undefined
  if (length === undefined || bytes.length !== length || transactionId.length !== 12) return undefined
  const port = bytes.readUInt16BE(2) ^ (magicCookie >>> 16)
  const mask = Buffer.concat([Buffer.alloc(4), Buffer.from(transactionId)])
  mask.writeUInt32BE(magicCookie, 0)
  const raw = Buffer.from(bytes.subarray(4).map((byte, index) => byte ^ (mask[index] ?? 0)))
  if (bytes.readUInt8(1) === 0x01) return { address: Array.from(raw).join("."), port }
  const groups: Array<string> = []
  for (let index = 0; index < 16; index += 2) groups.push(raw.readUInt16BE(index).toString(16))
  return { address: new URL(`http://[${groups.join(":")}]`).hostname.slice(1, -1), port }
}

const hexGroups = (part: string): Array<number> =>
  part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16))

const ipv6Bytes = (address: string) => {
  const url = new URL(`http://[${address}]`).hostname.slice(1, -1)
  const [head = "", tail = ""] = url.split("::")
  const front = hexGroups(head)
  const back = hexGroups(tail)
  const all = url.includes("::") ? [...front, ...Array<number>(8 - front.length - back.length).fill(0), ...back] : front
  return Buffer.from(all.flatMap((group) => [group >> 8, group & 0xff]))
}

/** The long-term credential key of RFC 8489, section 9.2.2: MD5 of `username:realm:password`. */
export const longTermKey = (username: string, realm: string, password: string): Uint8Array =>
  createHash("md5").update(`${username}:${realm}:${password}`).digest()

/** A STUN attribute value holding text. */
export const text = (value: string): Uint8Array => Buffer.from(value, "utf8")
