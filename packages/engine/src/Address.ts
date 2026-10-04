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
