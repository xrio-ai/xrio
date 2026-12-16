// SPDX-License-Identifier: AGPL-3.0-only
/**
 * This machine's loopback addresses, in a module of their own, so that a
 * command that finds a running Engine by its record does not load the
 * Engine's server to check its URL.
 *
 * @module
 */
import { BlockList, isIP } from "node:net"

const loopback = new BlockList()
loopback.addSubnet("127.0.0.0", 8, "ipv4")
loopback.addAddress("::1", "ipv6")

/**
 * Whether `host` is an IP address of this machine's loopback interface, in
 * `127.0.0.0/8` or `::1`, which no other machine can reach. A name, even
 * `localhost`, is none: what it resolves to is up to the system.
 */
export const isLoopback = (host: string): boolean => {
  const family = isIP(host)
  return family === 4 ? loopback.check(host, "ipv4") : family === 6 && loopback.check(host, "ipv6")
}
