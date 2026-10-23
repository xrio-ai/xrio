// SPDX-License-Identifier: AGPL-3.0-only
import { isIP } from "node:net"

/**
 * An IP address written the one way it can be, so that the same address
 * always compares equal and is looked up alike: IPv6 compressed and in lower
 * case, and an IPv4 address written in IPv6 form (`::ffff:203.0.113.9`) as
 * IPv4. Undefined for what is not an address, or one with a zone, which only
 * a local network has.
 */
export const canonicalAddress = (address: string): string | undefined => {
  if (address.includes("%")) return undefined
  if (isIP(address) === 4) return address
  if (isIP(address) !== 6) return undefined
  const compressed = new URL(`http://[${address}]`).hostname.slice(1, -1)
  const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/.exec(compressed)
  if (mapped === null) return compressed
  const [high, low] = [Number.parseInt(mapped[1] ?? "0", 16), Number.parseInt(mapped[2] ?? "0", 16)]
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".")
}

/** A host and port: the host a name, or an address, an IPv6 one without brackets. */
export interface Endpoint {
  readonly host: string
  readonly port: number
}

/** The numbers of an IPv6 address's groups, written in hex and separated by colons. */
const hexGroups = (part: string | undefined): Array<number> =>
  part === undefined || part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16))

/**
 * The bytes of an IP address, four for IPv4 and sixteen for IPv6, as a
 * protocol carries it. Undefined for what is not an address, or one with a
 * zone, which no proxy can reach. The URL parser writes an IPv6 address's
 * IPv4 tail in hex, so only hex groups and at most one `::` remain.
 */
export const addressBytes = (address: string): Array<number> | undefined => {
  if (isIP(address) === 4) return address.split(".").map(Number)
  if (isIP(address) !== 6) return undefined
  const url = URL.parse(`http://[${address}]`)
  if (url === null) return undefined
  const [head = "", tail] = url.hostname.slice(1, -1).split("::")
  const before = hexGroups(head)
  const after = hexGroups(tail)
  const words = tail === undefined
    ? before
    : [...before, ...Array<number>(8 - before.length - after.length).fill(0), ...after]
  return words.flatMap((word) => [word >> 8, word & 0xff])
}

/** The address that four or sixteen bytes hold, written as {@link canonicalAddress} writes it. */
export const addressOfBytes = (bytes: Uint8Array): string => {
  if (bytes.length === 4) return Array.from(bytes).join(".")
  const words = Array.from(
    { length: 8 },
    (_, index) => (((bytes[2 * index] ?? 0) << 8) | (bytes[2 * index + 1] ?? 0)).toString(16)
  )
  return canonicalAddress(words.join(":")) ?? words.join(":")
}
