// SPDX-License-Identifier: AGPL-3.0-only
// The addresses a leak test finds in what a page or the machine gives it,
// and how a failure's message or a log line writes them: never as the
// machine's own, which name its network.
import { BlockList, isIP } from "node:net"
import { networkInterfaces } from "node:os"

/**
 * A word that may be an address: a run of the characters any address is
 * written with, hexadecimal digits, `:` and `.`, with a zone after `%`,
 * that no letter, digit or `%` joins on either side. The run is taken as
 * far as it goes, by the lookahead, and never in part, so that the
 * system's parser, in `addressIn`, judges each way of writing an address
 * whole, rather than a pattern for each way.
 */
const word = /(?<![\w%])(?=([0-9a-f:.]+(?:%\w+)?))\1(?![\w%])/gi

/**
 * The address `found`, a `word`, is, as the system's parser reads one: the
 * word itself; the word without a sentence's full stop or a colon after
 * it; or a host with a dotted part, IPv4 or an IPv6 address's IPv4 tail,
 * without the port after it, as `203.0.113.7:3478`. An IPv6 address's port
 * is written after brackets, which no word holds. Undefined for any other
 * word, such as a port, a time or a fingerprint.
 */
const addressIn = (found: string): string | undefined => {
  const trimmed = found.replace(/[.:]+$/, "")
  const host = /^(.*\..*):\d+$/.exec(trimmed)?.[1]
  return [found, trimmed, host].find((written) => written !== undefined && isIP(written) !== 0)
}

/**
 * Every IPv4 and IPv6 address written in `text`, such as a candidate or an
 * SDP line, each as `canonicalAddress` writes it, so that it compares equal
 * to the same address however `text` wrote it.
 */
export const addressesIn = (text: string): ReadonlyArray<string> =>
  Array.from(text.matchAll(word), ([found]) => addressIn(found))
    .filter((address) => address !== undefined)
    .map(canonicalAddress)

/**
 * `text` with each address `addressesIn` would find in it written as
 * `shownAddress` writes it, with `own` as the machine's own addresses, for
 * a failure's message or a log line: on macOS, a candidate or an SDP holds
 * the Mac's own addresses, which a log should not.
 */
export const withAddressesShown = (text: string, own: ReadonlySet<string> = interfaceAddresses()) =>
  text.replace(word, (found) => {
    const address = addressIn(found)
    return address === undefined ? found : `${shownAddress(address, own)}${found.slice(address.length)}`
  })

/**
 * Addresses of the machine's own network, which a failure's message names
 * as such and not by address: private, shared, link-local and unique local
 * ones.
 */
const ownNetwork = new BlockList()
ownNetwork.addSubnet("10.0.0.0", 8, "ipv4")
ownNetwork.addSubnet("100.64.0.0", 10, "ipv4")
ownNetwork.addSubnet("169.254.0.0", 16, "ipv4")
ownNetwork.addSubnet("172.16.0.0", 12, "ipv4")
ownNetwork.addSubnet("192.168.0.0", 16, "ipv4")
ownNetwork.addSubnet("fc00::", 7, "ipv6")
ownNetwork.addSubnet("fe80::", 10, "ipv6")

/**
 * `address` in one spelling for each address, by the system's parsers: IPv6
 * in its shortest form, as the URL parser writes it, and an IPv4 address
 * written as IPv6, which the URL parser writes in hexadecimal groups
 * however it was written, as the IPv4 address in it. Its zone, after `%`,
 * is left out. Anything that is no address is given back in lower case.
 */
export const canonicalAddress = (address: string): string => {
  const bare = address.replace(/%.*$/, "").toLowerCase()
  if (isIP(bare) !== 6) return bare
  const shortest = new URL(`http://[${bare}]`).hostname.slice(1, -1)
  const groups = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(shortest)
  if (groups === null) return shortest
  const [high, low] = [Number.parseInt(groups[1] ?? "0", 16), Number.parseInt(groups[2] ?? "0", 16)]
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".")
}

/** An address of one of this machine's interfaces: the interface's name, the address, and whether it is internal. */
export interface InterfaceAddress {
  readonly name: string
  readonly address: string
  readonly internal: boolean
}

/**
 * Every address of this machine's interfaces, the one reading of them that
 * the tests filter as each needs: the address in lower case, as the system
 * gives it.
 */
export const interfaceAddressList = (): ReadonlyArray<InterfaceAddress> =>
  Object.entries(networkInterfaces()).flatMap(([name, entries]) =>
    (entries ?? []).map((entry) => ({ name, address: entry.address.toLowerCase(), internal: entry.internal }))
  )

/**
 * The addresses of this machine's interfaces but its loopback's, whatever
 * their scope, each as `canonicalAddress` writes it: a global address of the
 * machine's names it as much as a private one does.
 */
const interfaceAddresses = (): ReadonlySet<string> =>
  new Set(interfaceAddressList().filter(({ internal }) => !internal).map(({ address }) => canonicalAddress(address)))

/**
 * `address` for a failure's message or a log line: one of the machine's own
 * network, or one of `own`, by default its interfaces' addresses, as `<local
 * network>`. Each is compared as `canonicalAddress` writes it, so that no
 * other spelling of the same address, an IPv4 address written as IPv6
 * among them, is shown.
 */
export const shownAddress = (address: string, own: ReadonlySet<string> = interfaceAddresses()) => {
  const judged = canonicalAddress(address)
  if ([...own].some((each) => canonicalAddress(each) === judged)) return "<local network>"
  try {
    return ownNetwork.check(judged, isIP(judged) === 6 ? "ipv6" : "ipv4") ? "<local network>" : address
  } catch {
    return address
  }
}
