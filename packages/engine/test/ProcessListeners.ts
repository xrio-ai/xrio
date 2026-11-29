// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync, readlinkSync } from "node:fs"
import { SocketAddress } from "node:net"
import { endianness } from "node:os"

/**
 * A TCP socket a process listens on: its port, and the address it is bound
 * to, as `net` writes one: `127.0.0.1` or `::1` for loopback, `0.0.0.0` or
 * `::` for every address of a family, and an IPv4 address in IPv6 form as
 * `::ffff:127.0.0.1`.
 */
export interface Listening {
  readonly address: string
  readonly port: number
}

/** A listening socket, and its inode, the number Linux names the socket by while it is open. */
interface Listener extends Listening {
  readonly inode: string
}

/** The inodes of the sockets `pid` holds open, as the links of `/proc/<pid>/fd` name them, `socket:[<inode>]`. */
const socketInodes = (pid: number): ReadonlySet<string> => {
  const inodes = new Set<string>()
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    try {
      const inode = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1]
      if (inode !== undefined) inodes.add(inode)
    } catch {
      // A descriptor closed between the listing and its read holds no socket now.
    }
  }
  return inodes
}

/**
 * The bytes of one 32-bit word as `/proc/net/tcp` writes it, eight hex digits
 * of the word read in the machine's byte order, in network order: reversed on
 * a little-endian machine.
 */
const wordBytes = (hex: string): ReadonlyArray<number> => {
  const bytes = [0, 2, 4, 6].map((at) => Number.parseInt(hex.slice(at, at + 2), 16))
  return endianness() === "LE" ? bytes.toReversed() : bytes
}

/** An IPv4 address as `/proc/net/tcp` writes it, one word, as `net` writes one. */
const ipv4Of = (hex: string): string => wordBytes(hex).join(".")

/** An IPv6 address as `/proc/net/tcp6` writes it, four words, written by `net` itself. */
const ipv6Of = (hex: string): string => {
  const bytes = [0, 8, 16, 24].flatMap((at) => wordBytes(hex.slice(at, at + 8)))
  const groups = Array.from(
    { length: 8 },
    (_, group) => ((bytes[group * 2] ?? 0) * 256 + (bytes[group * 2 + 1] ?? 0)).toString(16)
  )
  return new SocketAddress({ address: groups.join(":"), family: "ipv6" }).address
}

/**
 * The table `/proc/<pid>/net/<file>`. A kernel built without IPv6 has no
 * `tcp6` table, and lists no IPv6 socket; any other failure to read one is
 * the caller's.
 */
const tableOf = (pid: number | "self", file: "tcp" | "tcp6"): string => {
  try {
    return readFileSync(`/proc/${pid}/net/${file}`, "utf8")
  } catch (error) {
    if (file === "tcp6" && error instanceof Error && "code" in error && error.code === "ENOENT") return ""
    throw error
  }
}

/**
 * The TCP sockets in the listening state (`0A`) of the network namespace
 * `/proc/<pid>/net` shows, whichever process holds each: those of its `tcp`
 * and `tcp6` tables.
 */
const listenersIn = (pid: number | "self"): ReadonlyArray<Listener> => {
  const found: Array<Listener> = []
  for (const [file, addressOf] of [["tcp", ipv4Of], ["tcp6", ipv6Of]] as const) {
    for (const line of tableOf(pid, file).split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/)
      const [local, state, inode] = [fields[1], fields[3], fields[9]]
      if (local === undefined || state !== "0A" || inode === undefined) continue
      const [address = "", port = ""] = local.split(":")
      found.push({ address: addressOf(address), port: Number.parseInt(port, 16), inode })
    }
  }
  return found
}

/** The listening sockets the process `pid` itself holds: those of its network namespace whose inode it holds open. */
const ownListeners = (pid: number): ReadonlyArray<Listener> => {
  const inodes = socketInodes(pid)
  return listenersIn(pid).filter((listener) => inodes.has(listener.inode))
}

/**
 * The TCP sockets the process `pid` itself listens on, on Linux: those of
 * `/proc/<pid>/net/tcp` and `tcp6` in the listening state (`0A`) whose inode
 * is one of the process's own open sockets. So another process's listener on
 * the same port is never taken for the process's, whatever it answers.
 */
export const listeningOf = (pid: number): ReadonlyArray<Listening> =>
  ownListeners(pid).map(({ address, port }) => ({ address, port }))

/** The inodes of the sockets the process `pid` itself listens on at `port`, on Linux, as `listeningOf` finds them. */
export const listenerInodes = (pid: number, port: number): ReadonlySet<string> =>
  new Set(ownListeners(pid).filter((listener) => listener.port === port).map((listener) => listener.inode))

/**
 * Whether a socket of `inodes` still listens in this process's network
 * namespace, whichever process holds it now, on Linux. Linux numbers each
 * socket it opens from a count that goes up, so a socket opened after one
 * closed has a number of its own: another listener that is given the port
 * of one closed is never taken for it, whatever it answers.
 */
export const stillListening = (inodes: ReadonlySet<string>): boolean =>
  listenersIn("self").some((listener) => inodes.has(listener.inode))
