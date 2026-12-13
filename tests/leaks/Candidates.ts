// SPDX-License-Identifier: AGPL-3.0-only
// How a leak test reads the ICE candidates and SDP lines a page gives it.
import { addressesIn, canonicalAddress } from "./Addresses.ts"

/** The fields of an ICE candidate line: its address, port and type, and its related address and port, if any. */
export const fieldsOf = (candidate: string) => {
  const parts = candidate.split(" ")
  const type = parts[parts.indexOf("typ") + 1]
  const related = parts.indexOf("raddr")
  return {
    protocol: parts[2],
    address: parts[4],
    type,
    related: related === -1 ? undefined : `${parts[related + 1]} ${parts[related + 3]}`
  }
}

/**
 * The addresses written in `line`, a candidate or an SDP line, that the
 * exit's address `exit` may not be among, each as `canonicalAddress` writes
 * it. `exit` names the exit, and not the machine, in two places alone: a
 * server-reflexive candidate's own address field, and an SDP's connection
 * line, which carries the default candidate's address. So those two leave
 * it out; a server-reflexive candidate's related address, and every other
 * field of every line, keep it.
 */
const heldIn = (line: string, exit: string): ReadonlyArray<string> => {
  if (line.startsWith("c=")) return addressesIn(line).filter((address) => address !== exit)
  const { address, type } = fieldsOf(line)
  if (type !== "srflx" || canonicalAddress(address ?? "") !== exit) return addressesIn(line)
  return addressesIn(line.split(" ").filter((_, index) => index !== 4).join(" "))
}

/**
 * Each address of `machine`, the machine's addresses as `canonicalAddress`
 * writes them, that `lines`, a page's candidates and its SDP's candidate
 * and connection lines, show, but the exit's address `exit` where it names
 * the exit (`heldIn`). Off Linux the exit's IPv4 address is the loopback's,
 * one of the machine's, so it is excused there and nowhere else.
 */
export const machineAddressesShown = (
  lines: ReadonlyArray<string>,
  machine: ReadonlySet<string>,
  exit: string
): ReadonlyArray<string> =>
  lines.flatMap((line) => heldIn(line, canonicalAddress(exit)).filter((address) => machine.has(address)))
