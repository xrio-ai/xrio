// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { isIPv6 } from "node:net"
import { basename } from "node:path"
import { CommandError, outcome, output } from "./Command.ts"
import { isNamed } from "./MacBrowser.ts"
import {
  type Endpoint,
  isLoopback,
  type ListeningSocket,
  type Membership,
  processType,
  type UdpSocket
} from "./Sockets.ts"

/** A process as `ps -axo pid=,ppid=,comm=` lists it: its ID, its parent's, and its executable's name. */
export interface ListedProcess {
  readonly pid: number
  readonly parent: number
  readonly name: string
}

/** A process as `ps -axo pid=,ppid=,<field>=` lists it: its ID, its parent's, and the rest of its line. */
interface ProcessLine {
  readonly pid: number
  readonly parent: number
  readonly rest: string
}

/** The processes `ps -axo pid=,ppid=,<field>=` lists, one on each line, `<field>` last. */
const processLines = (text: string): ReadonlyArray<ProcessLine> =>
  text.split("\n").flatMap((line) => {
    const parts = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    return parts === null ? [] : [{ pid: Number(parts[1]), parent: Number(parts[2]), rest: parts[3] ?? "" }]
  })

/** The processes `ps -axo pid=,ppid=,comm=` lists, one on each line, the executable's path last. */
export const listedProcesses = (text: string): ReadonlyArray<ListedProcess> =>
  processLines(text).map(({ parent, pid, rest }) => ({ pid, parent, name: basename(rest) }))

/** `root` and its descendants among `processes`, root first. */
export const descendants = <P extends { readonly pid: number; readonly parent: number }>(
  processes: ReadonlyArray<P>,
  root: number
): ReadonlyArray<P> => {
  const found = processes.filter((process) => process.pid === root)
  for (let index = 0; index < found.length; index++) {
    const parent = found[index]?.pid
    found.push(...processes.filter((process) => process.parent === parent && process.pid !== root))
  }
  return found
}

/** A socket as `lsof -F` gives it: the process, the protocol, the local end, the remote end of a connected one, and a TCP socket's state. */
export interface OpenSocket {
  readonly pid: number
  readonly process: string
  readonly protocol: "tcp" | "udp"
  readonly local: Endpoint
  readonly remote?: Endpoint
  readonly state?: string
}

/**
 * An end as `lsof -n -P` writes it: `<address>:<port>`, `*` for the
 * any-address, an IPv6 address in brackets. A socket with no port has `*` for
 * it too, which reads as NaN.
 */
const endOf = (written: string, ipv6: boolean): Endpoint => {
  const colon = written.lastIndexOf(":")
  const address = written.slice(0, colon).replace(/^\[(.*)\]$/, "$1")
  return { address: address === "*" ? (ipv6 ? "::" : "0.0.0.0") : address, port: Number(written.slice(colon + 1)) }
}

/**
 * The TCP and UDP sockets in `lsof -n -P -i -T s -F pctPnT`'s output: a
 * field on each line, its letter first; a process's fields, then those of
 * each of its sockets, each socket's starting with its descriptor's `f`.
 */
export const openSockets = (text: string): ReadonlyArray<OpenSocket> => {
  const sockets: Array<OpenSocket> = []
  let pid = 0
  let process = ""
  let socket: { type?: string; protocol?: string; name?: string; state?: string } | undefined
  const close = () => {
    if (socket?.name === undefined || (socket.protocol !== "TCP" && socket.protocol !== "UDP")) return
    const ipv6 = socket.type === "IPv6"
    const [local = "", remote] = socket.name.split("->")
    sockets.push({
      pid,
      process,
      protocol: socket.protocol === "TCP" ? "tcp" : "udp",
      local: endOf(local, ipv6),
      ...(remote === undefined ? {} : { remote: endOf(remote, ipv6) }),
      ...(socket.state === undefined ? {} : { state: socket.state })
    })
  }
  for (const line of text.split("\n")) {
    const value = line.slice(1)
    switch (line[0]) {
      case "p":
        close()
        socket = undefined
        pid = Number(value)
        break
      case "c":
        process = value
        break
      case "f":
        close()
        socket = {}
        break
      case "t":
        if (socket !== undefined) socket.type = value
        break
      case "P":
        if (socket !== undefined) socket.protocol = value
        break
      case "n":
        if (socket !== undefined) socket.name = value
        break
      case "T":
        if (socket !== undefined && value.startsWith("ST=")) socket.state = value.slice(3)
        break
    }
  }
  close()
  return sockets
}

/**
 * Whether `socket` has a port. A UDP socket with none, which lsof lists as
 * `*:*`, has neither bound nor connected, so nothing can reach it, and it has
 * sent nothing, since a send would have bound it; Linux's socket tables,
 * which `Sockets.ts` reads, never list one. Chromium leaves one so while its
 * IPv6 reachability probe's connect fails, on a machine with no IPv6 route,
 * until the probe closes it.
 */
const hasPort = (socket: OpenSocket): boolean => Number.isInteger(socket.local.port)

/**
 * The sockets among `sockets` that any host may send to, as `Sockets.ts`
 * reads them on Linux: UDP sockets with a port and not connected, and TCP
 * sockets that listen.
 */
export const listeningAmong = (sockets: ReadonlyArray<OpenSocket>): ReadonlyArray<ListeningSocket> =>
  sockets.flatMap((socket) =>
    (socket.protocol === "udp" && socket.remote === undefined && hasPort(socket)) ||
      (socket.protocol === "tcp" && socket.state === "LISTEN")
      ? [{ process: `${socket.process} ${socket.pid}`, protocol: socket.protocol, local: socket.local }]
      : []
  )

/**
 * The sockets among `sockets` connected to a host off the loopback, TCP or
 * UDP: a connected UDP socket that sends nothing makes no packet, so only
 * its listing shows it.
 */
export const connectedAmong = (
  sockets: ReadonlyArray<OpenSocket>
): ReadonlyArray<OpenSocket & { readonly remote: Endpoint }> =>
  sockets.flatMap((socket) =>
    socket.remote === undefined || isLoopback(socket.remote.address) ? [] : [{ ...socket, remote: socket.remote }]
  )

/**
 * The processes of the browser whose process is `root`, among `processes`:
 * it and its descendants, and the helpers of `executables` that macOS has
 * given to PID 1, as Crashpad's handler, which detaches itself at launch. A
 * Mac that runs the check alone runs no other browser's.
 */
export const browserProcesses = (
  processes: ReadonlyArray<ListedProcess>,
  root: number,
  executables: ReadonlySet<string>
): ReadonlyArray<ListedProcess> => {
  const found = descendants(processes, root)
  const pids = new Set(found.map((process) => process.pid))
  return [
    ...found,
    ...processes.filter((process) =>
      process.parent === 1 && !pids.has(process.pid) && isNamed(process.name, executables)
    )
  ]
}

/**
 * The TCP and UDP sockets of the browser whose process is `root`, as
 * `browserProcesses` finds its processes, from `ps` and `lsof`, which reads
 * the sockets of the user's own processes. `lsof` exits with 1 when it
 * finds none, as when every process has exited meanwhile.
 */
export const macSockets = Effect.fn("MacSockets.macSockets")(function*(root: number, executables: ReadonlySet<string>) {
  const processes = browserProcesses(
    listedProcesses(yield* output("ps", ["-axo", "pid=,ppid=,comm="])),
    root,
    executables
  )
  return yield* socketsOf(processes.map((process) => process.pid))
})

/**
 * The UDP sockets among `sockets` off the loopback, connected or not, as
 * `Sockets.ts` reads a UDP socket on Linux: one that is not connected has
 * a remote end of all zeros, and one with no port is not listed.
 */
export const udpOffLoopback = (sockets: ReadonlyArray<OpenSocket>): ReadonlyArray<UdpSocket> =>
  sockets.flatMap((socket) =>
    socket.protocol !== "udp" || !hasPort(socket) || isLoopback(socket.local.address) ? [] : [{
      process: `${socket.process} ${socket.pid}`,
      local: socket.local,
      remote: socket.remote ?? { address: isIPv6(socket.local.address) ? "::" : "0.0.0.0", port: 0 }
    }]
  )

/**
 * The processes of `type`, as `processType` names it from each one's
 * command line, among the process `root` and its descendants, in the
 * output of `ps -axo pid=,ppid=,command=`.
 */
export const processesOfTypeIn = (text: string, root: number, type: string): ReadonlyArray<number> =>
  descendants(processLines(text), root).filter(({ rest }) => processType(rest) === type).map(({ pid }) => pid)

/** The processes of `type` among the process `root` and its descendants, as `processesOfTypeIn` finds them. */
export const macProcessesOfType = Effect.fn("MacSockets.macProcessesOfType")(function*(root: number, type: string) {
  return processesOfTypeIn(yield* output("ps", ["-axo", "pid=,ppid=,command="]), root, type)
})

/**
 * The sentence `lsof` writes to its error output after a warning when what
 * it lists may lack some of what it was asked, whatever its exit code.
 */
const incompleteListing = "Output information may be incomplete"

/**
 * What `lsof` listed, from what it printed and its exit code: with 1 and
 * nothing on its error output, no socket, as when every process asked of
 * has exited; with 1 and something there, it could not read what it was
 * asked, which fails; with any code, a listing it says may be incomplete
 * fails too, so that a reading it could not take whole is not one that
 * found nothing. Any other warning with 0 leaves the listing as it is.
 */
export const lsofListing = (
  ran: { readonly stdout: string; readonly stderr: string; readonly exitCode: number }
): Effect.Effect<string, CommandError> =>
  (ran.exitCode === 1 && ran.stderr.trim() !== "") || ran.stderr.includes(incompleteListing)
    ? Effect.fail(new CommandError({ message: `lsof could not list the sockets: ${ran.stderr.trim()}` }))
    : Effect.succeed(ran.stdout)

/** The TCP and UDP sockets of the processes `pids`, from `lsof`, none for none. */
export const socketsOf = Effect.fn("MacSockets.socketsOf")(function*(pids: ReadonlyArray<number>) {
  if (pids.length === 0) return []
  return openSockets(
    yield* lsofListing(
      yield* outcome("lsof", ["-n", "-P", "-a", "-p", pids.join(","), "-i", "-T", "s", "-F", "pctPnT"], [0, 1])
    )
  )
})

/**
 * The groups `netstat -g -n` lists in its IPv4 and IPv6 sections: after
 * each section's title and header, a line for each group, its address
 * first and its interface last. macOS lists them by interface, not by
 * process, and once for a group however many processes joined it.
 */
export const listedMemberships = (text: string): ReadonlyArray<Membership> => {
  const memberships: Array<Membership> = []
  let inSection = false
  for (const line of text.split("\n")) {
    if (/^IPv[46] Multicast Group Memberships/.test(line)) inSection = true
    else if (/Multicast Group Memberships/.test(line)) inSection = false
    else if (inSection && line.trim() !== "" && !line.startsWith("Group")) {
      const fields = line.trim().split(/\s+/)
      const group = fields[0]
      const device = fields.at(-1)
      if (group !== undefined && device !== undefined && fields.length >= 2) memberships.push({ device, group })
    }
  }
  return memberships
}

/** The multicast groups joined on this Mac, from `netstat -g -n`. */
export const macMemberships = Effect.fn("MacSockets.macMemberships")(function*() {
  return listedMemberships(yield* output("netstat", ["-g", "-n"]))
})
