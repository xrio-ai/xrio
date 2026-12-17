// SPDX-License-Identifier: AGPL-3.0-only
/**
 * This machine's loopback addresses, in a module of their own, so that a
 * command that finds a running Engine by its record does not load the
 * Engine's server to check its URL.
 *
 * @module
 */
import { BlockList, isIP } from "node:net"

let made: BlockList | undefined

/**
 * The loopback ranges, made as they are first read rather than as the module
 * loads: a `BlockList` holds a handle of Node's own, which `xrio`'s startup
 * snapshot, holding this module loaded, could not keep.
 */
const loopback = (): BlockList => {
  if (made === undefined) {
    made = new BlockList()
    made.addSubnet("127.0.0.0", 8, "ipv4")
    made.addAddress("::1", "ipv6")
  }
  return made
}

/**
 * Whether `host` is an IP address of this machine's loopback interface, in
 * `127.0.0.0/8` or `::1`, which no other machine can reach. A name, even
 * `localhost`, is none: what it resolves to is up to the system.
 */
export const isLoopback = (host: string): boolean => {
  const family = isIP(host)
  return family === 4 ? loopback().check(host, "ipv4") : family === 6 && loopback().check(host, "ipv6")
}
