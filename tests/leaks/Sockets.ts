// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem, type PlatformError } from "effect"
import { BlockList, isIPv6 } from "node:net"
import { endianness } from "node:os"

/** An address and port as the kernel lists a socket's. */
export interface Endpoint {
  readonly address: string
  readonly port: number
}

/** A UDP socket of one of a browser's processes. */
export interface UdpSocket {
  /** The process: its Chromium type, from its `--type` switch, or `browser`, then its ID. */
  readonly process: string
  readonly local: Endpoint
  /** All zeros unless the socket is connected. */
  readonly remote: Endpoint
}

/** A multicast group joined on a network device. */
export interface Membership {
  readonly device: string
  readonly group: string
}

/** Whether the machine stores the bytes of a number lowest first, which decides how the kernel writes addresses. */
const lowestFirst = endianness() === "LE"

/**
 * An address the kernel writes in hexadecimal: 8 digits for IPv4 and 32 for
 * IPv6, in 32-bit words of four of the address's bytes each. With
 * `wordsLowestFirst`, each word was written as a number on a machine that
 * stores a number's lowest byte first, so its bytes read backwards.
 */
const kernelAddress = (hex: string, wordsLowestFirst: boolean): string => {
  const bytes: Array<number> = []
  for (let word = 0; word < hex.length; word += 8) {
    const inWord = [0, 2, 4, 6].map((offset) => Number.parseInt(hex.slice(word + offset, word + offset + 2), 16))
    bytes.push(...(wordsLowestFirst ? inWord.toReversed() : inWord))
  }
  if (bytes.length === 4) return bytes.join(".")
  const groups = Array.from(
    { length: 8 },
    (_, group) => (((bytes[2 * group] ?? 0) << 8) | (bytes[2 * group + 1] ?? 0)).toString(16)
  )
  // The shortest form, as WebRTC and Node write IPv6 addresses.
  return new URL(`http://[${groups.join(":")}]`).hostname.slice(1, -1)
}

/** An endpoint as `/proc/net/udp` writes it: the address, a colon, and the port in four hexadecimal digits. */
const endpoint = (field: string, wordsLowestFirst: boolean): Endpoint => {
  const [address = "", port = ""] = field.split(":")
  return { address: kernelAddress(address, wordsLowestFirst), port: Number.parseInt(port, 16) }
}

/** Each socket a `/proc/<pid>/net/udp` or `udp6` table lists: its inode and its endpoints. */
export const udpTable = (
  text: string,
  wordsLowestFirst = lowestFirst
): ReadonlyArray<{ readonly inode: string; readonly local: Endpoint; readonly remote: Endpoint }> =>
  // A header line, then one line per socket: its slot, local and remote
  // endpoints, state, queues, timers, retransmits, owner, timeout and inode.
  text.split("\n").slice(1).flatMap((line) => {
    const fields = line.trim().split(/\s+/)
    const [, local, remote] = fields
    const inode = fields[9]
    return local === undefined || remote === undefined || inode === undefined
      ? []
      : [{ inode, local: endpoint(local, wordsLowestFirst), remote: endpoint(remote, wordsLowestFirst) }]
  })

/**
 * The groups `/proc/net/igmp` lists: a line for each device, then a line,
 * indented, for each group joined on it, written as `udpTable`'s addresses are.
 */
export const igmpGroups = (text: string, wordsLowestFirst = lowestFirst): ReadonlyArray<Membership> => {
  const memberships: Array<Membership> = []
  let device: string | undefined
  for (const line of text.split("\n").slice(1)) {
    const deviceLine = /^\d+\s+(\S+)\s*:/.exec(line)
    const group = /^\s+([0-9A-Fa-f]{8})\s/.exec(line)?.[1]
    if (deviceLine !== null) device = deviceLine[1]
    else if (group !== undefined && device !== undefined) {
      memberships.push({ device, group: kernelAddress(group, wordsLowestFirst) })
    }
  }
  return memberships
}

/** The groups `/proc/net/igmp6` lists: a line for each device and group, the group's bytes in network order. */
export const igmp6Groups = (text: string): ReadonlyArray<Membership> =>
  text.split("\n").flatMap((line) => {
    const [, device, group] = line.trim().split(/\s+/)
    return device === undefined || group === undefined || !/^[0-9a-f]{32}$/i.test(group)
      ? []
      : [{ device, group: kernelAddress(group, false) }]
  })

/**
 * Whether the kernel joins `group` itself: all hosts on every IPv4 device,
 * all nodes and each address's solicited-node group for IPv6. No process
 * asks for these.
 */
export const joinedByTheKernel = (group: string) =>
  group === "224.0.0.1" || group === "ff01::1" || group === "ff02::1" || group.startsWith("ff02::1:ff")

const loopback = new BlockList()
loopback.addSubnet("127.0.0.0", 8, "ipv4")
loopback.addAddress("::1", "ipv6")

/** Whether `address` is a loopback address, an IPv4 one written as IPv6 included. */
export const isLoopback = (address: string) => loopback.check(address, isIPv6(address) ? "ipv6" : "ipv4")

/** An endpoint as a URL writes it, with an IPv6 address in brackets. */
const written = ({ address, port }: Endpoint) => `${isIPv6(address) ? `[${address}]` : address}:${port}`

/** A socket, for a failure's message. */
export const described = ({ local, process, remote }: UdpSocket) =>
  `${process}: ${written(local)} to ${written(remote)}`

/**
 * A process's type, from the `--type` and `--utility-sub-type` switches in
 * its `/proc/<pid>/cmdline`: `browser` without them. Chromium's child
 * processes rewrite it as one line, its switches separated by spaces, not NULs.
 */
export const processType = (cmdline: string) => {
  const switches = cmdline.split(/[\0 ]/)
  const value = (name: string) => switches.find((entry) => entry.startsWith(`--${name}=`))?.slice(name.length + 3)
  const type = value("type")
  return type === undefined ? "browser" : [type, value("utility-sub-type")].filter((part) => part !== undefined)
    .join(" ")
}

/**
 * A process's parent, from its `/proc/<pid>/stat`. The name in parentheses
 * may hold spaces and parentheses itself; the state and the parent follow
 * the last one.
 */
export const parentIn = (stat: string) => Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[1])

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound"

/**
 * Runs `read` on the files of process `pid`, or gives `undefined` if the
 * process has exited meanwhile. A file missing from a process that still
 * runs is a failure.
 */
const unlessExited = <A, R>(pid: number, read: Effect.Effect<A, PlatformError.PlatformError, R>) =>
  read.pipe(Effect.catchIf(isNotFound, (error) =>
    Effect.gen(function*() {
      const running = yield* (yield* FileSystem.FileSystem).exists(`/proc/${pid}`)
      return running ? yield* Effect.fail(error) : undefined
    })))

/** The process `root` and every process descended from it, by each process's parent in `/proc/<pid>/stat`. */
const processTree = Effect.fn("Sockets.processTree")(function*(root: number) {
  const fileSystem = yield* FileSystem.FileSystem
  const children = new Map<number, Array<number>>()
  for (const entry of yield* fileSystem.readDirectory("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    const stat = yield* unlessExited(pid, fileSystem.readFileString(`/proc/${pid}/stat`))
    if (stat === undefined) continue
    const parent = parentIn(stat)
    children.set(parent, [...(children.get(parent) ?? []), pid])
  }
  const tree = [root]
  // The loop reaches the processes it adds, so it goes down every generation.
  for (const pid of tree) tree.push(...(children.get(pid) ?? []))
  return tree
})

/**
 * Every UDP socket that the process `root` and its descendants hold, found
 * by each process's descriptors in its own network namespace's tables. Fails
 * if a process's descriptors cannot be read, rather than miss its sockets.
 */
export const udpSockets = Effect.fn("Sockets.udpSockets")(function*(root: number) {
  const fileSystem = yield* FileSystem.FileSystem
  const sockets: Array<UdpSocket> = []
  for (const pid of yield* processTree(root)) {
    const found = yield* unlessExited(
      pid,
      Effect.gen(function*() {
        const inodes = new Set<string>()
        for (const descriptor of yield* fileSystem.readDirectory(`/proc/${pid}/fd`)) {
          // A descriptor closed since the directory was read has no target.
          const target = yield* fileSystem.readLink(`/proc/${pid}/fd/${descriptor}`).pipe(
            Effect.catchIf(isNotFound, () => Effect.succeed(""))
          )
          const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1]
          if (inode !== undefined) inodes.add(inode)
        }
        const process = `${processType(yield* fileSystem.readFileString(`/proc/${pid}/cmdline`))} ${pid}`
        const table = [
          ...udpTable(yield* fileSystem.readFileString(`/proc/${pid}/net/udp`)),
          ...udpTable(yield* fileSystem.readFileString(`/proc/${pid}/net/udp6`))
        ]
        return table.filter((row) => inodes.has(row.inode)).map(({ local, remote }) => ({ process, local, remote }))
      })
    )
    sockets.push(...(found ?? []))
  }
  return sockets
})

/**
 * The multicast groups joined in the network namespace of process `pid`,
 * but the kernel's own. The kernel lists them by device, not by socket.
 */
export const multicastGroups = Effect.fn("Sockets.multicastGroups")(function*(pid: number) {
  const fileSystem = yield* FileSystem.FileSystem
  return [
    ...igmpGroups(yield* fileSystem.readFileString(`/proc/${pid}/net/igmp`)),
    ...igmp6Groups(yield* fileSystem.readFileString(`/proc/${pid}/net/igmp6`))
  ].filter((membership) => !joinedByTheKernel(membership.group))
})
