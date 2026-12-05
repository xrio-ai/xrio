// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem, type PlatformError } from "effect"
import { BlockList, isIPv6 } from "node:net"
import { endianness } from "node:os"
import { shownAddress } from "./Addresses.ts"

/** An address and port as the kernel lists a socket's. */
export interface Endpoint {
  readonly address: string
  readonly port: number
}

/** A UDP socket of one of a browser's processes. */
export interface UdpSocket {
  /**
   * The process: on Linux its Chromium type, from its `--type` switch, or
   * `browser`, and on macOS its executable's name; then its ID.
   */
  readonly process: string
  readonly local: Endpoint
  /** All zeros unless the socket is connected. */
  readonly remote: Endpoint
}

/**
 * A socket of one of a browser's processes that any host may send to: a UDP
 * socket that is not connected, or a TCP socket that listens.
 */
export interface ListeningSocket {
  /** The process, as `UdpSocket` names it. */
  readonly process: string
  readonly protocol: "udp" | "tcp"
  readonly local: Endpoint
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

/** A socket a kernel table lists. */
export interface TableRow {
  readonly inode: string
  /** The kernel's state, numbered as for TCP: `tcpListening` for a TCP socket that listens. */
  readonly state: number
  readonly local: Endpoint
  readonly remote: Endpoint
}

/** The state of a TCP socket that listens, as the kernel numbers it. */
export const tcpListening = 0x0a

/** Each socket a `/proc/<pid>/net/udp`, `udp6`, `tcp` or `tcp6` table lists. */
export const socketTable = (text: string, wordsLowestFirst = lowestFirst): ReadonlyArray<TableRow> =>
  // A header line, then one line per socket: its slot, local and remote
  // endpoints, state, queues, timers, retransmits, owner, timeout and inode.
  text.split("\n").slice(1).flatMap((line) => {
    const fields = line.trim().split(/\s+/)
    const [, local, remote, state] = fields
    const inode = fields[9]
    return local === undefined || remote === undefined || state === undefined || inode === undefined
      ? []
      : [{
        inode,
        state: Number.parseInt(state, 16),
        local: endpoint(local, wordsLowestFirst),
        remote: endpoint(remote, wordsLowestFirst)
      }]
  })

/**
 * The groups `/proc/net/igmp` lists: a line for each device, then a line,
 * indented, for each group joined on it, written as `socketTable`'s addresses are.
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

/**
 * An endpoint as a URL writes it, with an IPv6 address in brackets, and an
 * address of the machine's own network as `shownAddress` writes it.
 */
const written = ({ address, port }: Endpoint) => {
  const shown = shownAddress(address)
  return `${isIPv6(address) && shown === address ? `[${address}]` : shown}:${port}`
}

/** A socket, for a failure's message. */
export const described = ({ local, process, remote }: UdpSocket) =>
  `${process}: ${written(local)} to ${written(remote)}`

/**
 * A process's type, from the `--type` and `--utility-sub-type` switches in
 * its command line, its `/proc/<pid>/cmdline` on Linux or as `ps` lists it
 * on macOS: `browser` without them. Chromium's child processes rewrite
 * theirs as one line, its switches separated by spaces, not NULs.
 */
export const processType = (cmdline: string) => {
  const switches = cmdline.split(/[\0 ]/)
  const value = (name: string) => switches.find((entry) => entry.startsWith(`--${name}=`))?.slice(name.length + 3)
  const type = value("type")
  return type === undefined ? "browser" : [type, value("utility-sub-type")].filter((part) => part !== undefined)
    .join(" ")
}

/** The fields of a `/proc/<pid>/stat` after the name in parentheses, which may hold spaces and parentheses itself. */
const afterName = (stat: string) => stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)

/** A process's parent, from its `/proc/<pid>/stat`: the field after its state. */
export const parentIn = (stat: string) => Number(afterName(stat)[1])

/**
 * Whether a process has exited and waits for its parent to reap it, from the
 * state in its `/proc/<pid>/stat`: it holds no descriptors, and the kernel
 * refuses to list them.
 */
export const hasExited = (stat: string) => afterName(stat)[0] === "Z" || afterName(stat)[0] === "X"

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound"

/**
 * Runs `read` on the files of process `pid`, or gives `undefined` if the
 * process has exited meanwhile: if, once `read` fails, the process is gone or
 * has exited a moment later. An exiting process gives up the memory that
 * lets its descriptors be listed, and its network tables, just before the
 * kernel marks it exited, so it is judged after that moment. A failure for a
 * process that still runs, or whose state cannot be read, is a failure.
 */
const unlessExited = <A, R>(pid: number, read: Effect.Effect<A, PlatformError.PlatformError, R>) =>
  read.pipe(Effect.catch((error) =>
    Effect.gen(function*() {
      yield* Effect.sleep("50 millis")
      const stat = yield* (yield* FileSystem.FileSystem).readFileString(`/proc/${pid}/stat`).pipe(
        Effect.catchIf(isNotFound, () => Effect.succeed(undefined))
      )
      return stat === undefined || hasExited(stat) ? undefined : yield* Effect.fail(error)
    })
  ))

/** The process `root` and every process descended from it, by each process's parent in `/proc/<pid>/stat`. */
const processTree = Effect.fn("Sockets.processTree")(function*(root: number) {
  const fileSystem = yield* FileSystem.FileSystem
  const children = new Map<number, Array<number>>()
  for (const entry of yield* fileSystem.readDirectory("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    const stat = yield* unlessExited(pid, fileSystem.readFileString(`/proc/${pid}/stat`))
    if (stat === undefined || hasExited(stat)) continue
    const parent = parentIn(stat)
    children.set(parent, [...(children.get(parent) ?? []), pid])
  }
  const tree = [root]
  // The loop reaches the processes it adds, so it goes down every generation.
  for (const pid of tree) tree.push(...(children.get(pid) ?? []))
  return tree
})

/** The processes of `type`, as `processType` names it, among the process `root` and its descendants. */
export const processesOfType = Effect.fn("Sockets.processesOfType")(function*(root: number, type: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const found: Array<number> = []
  for (const pid of yield* processTree(root)) {
    const cmdline = yield* unlessExited(pid, fileSystem.readFileString(`/proc/${pid}/cmdline`))
    if (cmdline !== undefined && processType(cmdline) === type) found.push(pid)
  }
  return found
})

/** A socket of one of a browser's processes, as its network namespace's tables list it. */
interface ProcessSocket extends Omit<TableRow, "inode"> {
  readonly process: string
  readonly protocol: "udp" | "tcp"
}

/**
 * The UDP and TCP sockets that the process `root` and its descendants hold,
 * found by each process's descriptors in its own network namespace's tables.
 * Fails if a process that still runs cannot be read, rather than miss its
 * sockets.
 */
const processSockets = Effect.fn("Sockets.processSockets")(function*(root: number) {
  const fileSystem = yield* FileSystem.FileSystem
  const sockets: Array<ProcessSocket> = []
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
        const ofProcess: Array<ProcessSocket> = []
        for (const protocol of ["udp", "tcp"] as const) {
          for (const table of [protocol, `${protocol}6`]) {
            for (
              const { inode, local, remote, state } of socketTable(
                yield* fileSystem.readFileString(`/proc/${pid}/net/${table}`)
              )
            ) {
              if (inodes.has(inode)) ofProcess.push({ process, protocol, state, local, remote })
            }
          }
        }
        return ofProcess
      })
    )
    sockets.push(...(found ?? []))
  }
  return sockets
})

/** Every UDP socket that the process `root` and its descendants hold, as `processSockets` finds them. */
export const udpSockets = Effect.fn("Sockets.udpSockets")(function*(root: number) {
  return (yield* processSockets(root)).flatMap(({ local, process, protocol, remote }): Array<UdpSocket> =>
    protocol === "udp" ? [{ process, local, remote }] : []
  )
})

/** Whether `endpoint` is all zeros, as the kernel lists a socket's remote end until it connects. */
const isUnset = ({ address, port }: Endpoint) => port === 0 && (address === "0.0.0.0" || address === "::")

/**
 * Every socket of the process `root` and its descendants that any host may
 * send to, as `processSockets` finds them: UDP sockets that are not
 * connected, and TCP sockets that listen. A connected UDP socket takes
 * datagrams from its peer alone, and those the browser opens to read its
 * own address send nothing and close at once.
 */
export const listeningSockets = Effect.fn("Sockets.listeningSockets")(function*(root: number) {
  return (yield* processSockets(root)).flatMap(({ local, process, protocol, remote, state }): Array<ListeningSocket> =>
    (protocol === "udp" && isUnset(remote)) || (protocol === "tcp" && state === tcpListening)
      ? [{ process, protocol, local }]
      : []
  )
})

/** A listening socket, for a failure's message. */
export const describedListening = ({ local, process, protocol }: ListeningSocket) =>
  `${process}: ${protocol} ${written(local)}`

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
