// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync, readlinkSync } from "node:fs"
import { isIPv4, type Socket } from "node:net"
import { endianness } from "node:os"

/** One end of a TCP connection: its address and port. */
interface End {
  readonly address: string
  readonly port: number
}

/** A TCP connection's two ends: the client's, which connected, and the server's. */
export interface Ends {
  readonly client: End
  readonly server: End
}

/** The ends of the connection `socket` is the `side` end of. */
export const endsOf = (socket: Socket, side: "client" | "server"): Ends => {
  const own = { address: socket.localAddress ?? "", port: socket.localPort ?? 0 }
  const other = { address: socket.remoteAddress ?? "", port: socket.remotePort ?? 0 }
  return side === "client" ? { client: own, server: other } : { client: other, server: own }
}

/** A connection's ends as one string, the same from either side. */
export const key = ({ client, server }: Ends) => `${client.address}:${client.port} ${server.address}:${server.port}`

const hex = (value: number, digits: number) => value.toString(16).toUpperCase().padStart(digits, "0")

/**
 * An IPv4 end as `/proc/net/tcp` writes it: the address as a word in the
 * host's byte order, then the port, in hexadecimal.
 */
const procEnd = ({ address, port }: End) => {
  const bytes = Buffer.from(address.split(".").map(Number))
  return `${hex(endianness() === "LE" ? bytes.readUInt32LE() : bytes.readUInt32BE(), 8)}:${hex(port, 4)}`
}

/**
 * Whether this process holds the client end of the connection `ends`: the
 * Relay's, or the upstream proxy's, which run here, rather than a browser's.
 * Linux keeps each IPv4 socket's two ends in `/proc/net/tcp`, and its owner's
 * open sockets in `/proc/<pid>/fd`. Both ends are matched, not the port
 * alone, since Linux gives connections to different servers the same local
 * port. The fixtures listen on IPv4 alone, so no connection to them is IPv6.
 */
export const ownedHere = (ends: Ends): boolean => {
  if (!isIPv4(ends.client.address) || !isIPv4(ends.server.address)) return false
  const client = procEnd(ends.client)
  const server = procEnd(ends.server)
  const inodes = new Set<string>()
  for (const line of readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/)
    if (fields[1] === client && fields[2] === server && fields[9] !== undefined) inodes.add(fields[9])
  }
  return readdirSync("/proc/self/fd").some((fd) => {
    try {
      const target = readlinkSync(`/proc/self/fd/${fd}`)
      return target.startsWith("socket:[") && inodes.has(target.slice(8, -1))
    } catch {
      // The descriptor closed while this read the others.
      return false
    }
  })
}
