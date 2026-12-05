// SPDX-License-Identifier: AGPL-3.0-only
// The addresses a leak test finds in what a page or the machine gives it,
// and how a failure's message or a log line writes them: never as the
// machine's own, which name its network.
import { BlockList, isIPv6 } from "node:net"
import { networkInterfaces } from "node:os"

/** An IPv4 address as text writes it, apart from the words and numbers around it. */
const writtenIpv4 = /(?<![\w.:])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/g

/** What may be an IPv6 address as text writes it; `isIpv6Written` tells. */
const maybeIpv6 = /(?<![\w:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/gi

/** An IPv4 address written as IPv6, as `::ffff:192.168.1.20`. */
const writtenMappedIpv4 = /(?<![\w:])::ffff:(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/gi

/** Whether `candidate`, found by `maybeIpv6`, is an address: shortened by `::`, or of eight groups. */
const isIpv6Written = (candidate: string) => candidate.includes("::") || candidate.split(":").length === 8

/** Every IPv4 and IPv6 address written in `text`, such as a candidate or an SDP line. */
export const addressesIn = (text: string): ReadonlyArray<string> => [
  ...Array.from(text.matchAll(writtenIpv4), (match) => match[0]),
  ...Array.from(text.matchAll(maybeIpv6), (match) => match[0].toLowerCase()).filter(isIpv6Written)
]

/**
 * `text` with each address `addressesIn` would find in it written as
 * `shownAddress` writes it, with `own` as the machine's own addresses, for
 * a failure's message or a log line: on macOS, a candidate or an SDP holds
 * the Mac's own addresses, which a log should not. An IPv4 address
 * written as IPv6 first, so that it is judged whole, by its IPv4 address.
 */
export const withAddressesShown = (text: string, own: ReadonlySet<string> = interfaceAddresses()) =>
  text.replace(writtenMappedIpv4, (address) => shownAddress(address, own))
    .replace(maybeIpv6, (candidate) => isIpv6Written(candidate) ? shownAddress(candidate, own) : candidate)
    .replace(writtenIpv4, (address) => shownAddress(address, own))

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
 * `address` in one spelling for each address: IPv6 in its shortest form,
 * as a URL writes it, and an IPv4 address written as IPv6, in dotted or in
 * hexadecimal groups, as the IPv4 address in it. Its zone, after `%`, is
 * left out. Anything that is no address is given back in lower case.
 */
export const canonicalAddress = (address: string): string => {
  const bare = address.replace(/%.*$/, "").toLowerCase()
  if (!isIPv6(bare)) return bare
  const shortest = new URL(`http://[${bare}]`).hostname.slice(1, -1)
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(shortest)?.[1]
  if (dotted !== undefined) return dotted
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
    return ownNetwork.check(judged, isIPv6(judged) ? "ipv6" : "ipv4") ? "<local network>" : address
  } catch {
    return address
  }
}
