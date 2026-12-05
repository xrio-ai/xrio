// SPDX-License-Identifier: AGPL-3.0-only
import { Cause, Clock, Deferred, Duration, Effect, Fiber, FileSystem, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { BlockList, isIPv6 } from "node:net"
import { networkInterfaces } from "node:os"
import { CommandError, output } from "./Command.ts"
import { isNamed } from "./MacBrowser.ts"
import type { Endpoint } from "./Sockets.ts"

/** A process as a capture marks a packet with it: its name, as the kernel keeps it, and its ID. */
interface Marked {
  readonly name: string
  readonly pid: number
}

/** An end of a packet: its address, and its port for TCP and UDP. */
interface PacketEnd {
  readonly address: string
  readonly port?: number
}

/**
 * A packet as `tcpdump -r <file> -n -k NPD` prints it from a capture of
 * macOS's `pktap` interface: the process the system marks it with, which
 * for a packet coming in is the kernel's; the effective process, the one a
 * service such as trustd sends for, or whose socket a packet coming in is
 * for; the direction; and its ends and protocol, from the rest of the line.
 */
export interface CapturedPacket {
  readonly process?: Marked
  readonly effective?: Marked
  readonly direction?: "in" | "out"
  readonly source?: PacketEnd
  readonly destination?: PacketEnd
  /** `tcp` or `udp` for a packet with ports, and otherwise the first word tcpdump decodes it as, such as `ICMP6`. */
  readonly protocol: string
}

/** The metadata `-k NPD` prints in parentheses after the time, each part optional, then the rest of the line. */
const line = /^\S+ \((?:proc (.*?):(\d+))?(?:(?:, )?eproc (.*?):(\d+))?(?:(?:, )?(in|out))?\) (.*)$/s

/** An address and port as tcpdump writes them with `-n`: the port after the address's last dot, for TCP and UDP. */
const endpoint = (written: string, family: "IP" | "IP6"): PacketEnd => {
  const dot = written.lastIndexOf(".")
  const port = written.slice(dot + 1)
  const address = written.slice(0, dot)
  const hasPort = dot !== -1 && /^\d+$/.test(port) &&
    (family === "IP" ? address.split(".").length === 4 : address.includes(":"))
  return hasPort ? { address, port: Number(port) } : { address: written }
}

/** The packet `text`, one line of `tcpdump -r -n -k NPD`, describes, or nothing for a line that is not a packet's. */
export const capturedPacket = (text: string): CapturedPacket | undefined => {
  const parts = line.exec(text)
  if (parts === null) return undefined
  const [, processName, processId, effectiveName, effectiveId, direction, rest = ""] = parts
  const ends = /^(IP6?) (\S+) > (\S+?):(?: (.*))?$/s.exec(rest)
  const family = ends?.[1] === "IP6" ? "IP6" : "IP"
  const source = ends?.[2] === undefined ? undefined : endpoint(ends[2], family)
  const destination = ends?.[3] === undefined ? undefined : endpoint(ends[3], family)
  const decoded = ends?.[4] ?? ""
  const protocol = destination?.port === undefined
    ? decoded.split(/[\s,]/)[0] || "unknown"
    : decoded.startsWith("Flags [")
    ? "tcp"
    : "udp"
  return {
    ...(processName === undefined ? {} : { process: { name: processName, pid: Number(processId) } }),
    ...(effectiveName === undefined ? {} : { effective: { name: effectiveName, pid: Number(effectiveId) } }),
    ...(direction === "in" || direction === "out" ? { direction } : {}),
    ...(source === undefined ? {} : { source }),
    ...(destination === undefined ? {} : { destination }),
    protocol
  }
}

/**
 * The service whose packets a capture leaves to another witness: it makes
 * the machine's name lookups, which the system log names by the process
 * that asked for each, and its queries carry no mark.
 */
const lookups = "mDNSResponder"

/**
 * Whether `packet` left the machine for one of `executables`' processes:
 * not coming in, and marked with one of them as its process or as its
 * effective process. A lookup's packets are left to the system log.
 */
export const sentFor = (packet: CapturedPacket, executables: ReadonlySet<string>) =>
  packet.direction !== "in" && packet.process?.name !== lookups &&
  [packet.process, packet.effective].some((marked) => marked !== undefined && isNamed(marked.name, executables))

/**
 * A socket that listens, as `reachesListener` finds it among others, or the
 * socket a packet goes to: its protocol, address and port.
 */
export const listenerKey = ({ protocol, local }: { readonly protocol: string; readonly local: Endpoint }) =>
  `${protocol} ${local.address} ${local.port}`

/**
 * Whether `packet` goes to one of the sockets `listeners` names by
 * `listenerKey`, by its protocol, address and port. A socket on IPv4's
 * any-address takes IPv4's addresses, and one on IPv6's takes both
 * families', as Node opens it unless told to take IPv6's alone.
 */
export const reachesListener = (packet: CapturedPacket, listeners: ReadonlySet<string>) => {
  const to = packet.destination
  const port = to?.port
  if (to === undefined || port === undefined) return false
  const anyAddresses = isIPv6(to.address) ? ["::"] : ["0.0.0.0", "::"]
  return [to.address, ...anyAddresses].some((address) =>
    listeners.has(listenerKey({ protocol: packet.protocol, local: { address, port } }))
  )
}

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
 * The addresses of this machine's interfaces but its loopback's, whatever
 * their scope: a global address of the machine's names it as much as a
 * private one does.
 */
export const interfaceAddresses = (): ReadonlySet<string> =>
  new Set(
    Object.values(networkInterfaces()).flatMap((entries) =>
      (entries ?? []).filter((entry) => !entry.internal).map((entry) => entry.address.toLowerCase().replace(/%.*$/, ""))
    )
  )

/**
 * `address` for a failure's message or a log line: one of the machine's own
 * network or of `own`, by default its interfaces' addresses, as `<local
 * network>`. An IPv4 address written as IPv6, as `::ffff:192.168.1.20`, is
 * judged by the IPv4 address in it.
 */
export const shownAddress = (address: string, own: ReadonlySet<string> = interfaceAddresses()) => {
  const bare = address.replace(/%.*$/, "").toLowerCase()
  const judged = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(bare)?.[1] ?? bare
  if (own.has(bare) || own.has(judged)) return "<local network>"
  try {
    return ownNetwork.check(judged, isIPv6(judged) ? "ipv6" : "ipv4") ? "<local network>" : address
  } catch {
    return address
  }
}

/**
 * A packet that left for the browser, for a failure's message: the process
 * that sent it, or the one it was sent for, its protocol and where it went.
 * Never the machine's own address.
 */
export const describedSent = (packet: CapturedPacket) => {
  const sender = packet.effective !== undefined && packet.effective.name !== packet.process?.name
    ? `${packet.process?.name ?? "?"} for ${packet.effective.name}`
    : packet.process?.name ?? packet.effective?.name ?? "?"
  const to = packet.destination === undefined
    ? "?"
    : `${shownAddress(packet.destination.address)}${
      packet.destination.port === undefined ? "" : `.${packet.destination.port}`
    }`
  return `${sender}: ${packet.protocol} to ${to}`
}

/**
 * How much of each packet a capture keeps: `pktap`'s own header, 156 bytes,
 * then 74 of the packet, which reach the end of TCP's fixed header behind
 * Ethernet's and IPv6's, so that a new connection still shows as one. Over
 * IPv4 that also keeps up to 20 bytes after a TCP header and 32 after a UDP
 * one, of every process on the machine: the file is the user's alone, and
 * is deleted as the capture's scope closes, once the check has read it.
 */
const snapLength = 230

/** The `pktap` pseudo interfaces the system has, which a capture of it adds one to while it runs. */
const pktapInterfaces = Effect.fn("Capture.pktapInterfaces")(function*() {
  return (yield* output("ifconfig", ["-l"])).trim().split(/\s+/).filter((name) => name.startsWith("pktap"))
})

/** How many packets tcpdump says the kernel dropped, in what it printed as it ended, or none if it said nothing of it. */
export const droppedIn = (messages: ReadonlyArray<string>) =>
  messages.reduce((dropped, message) => {
    const count = /^(\d+) packets? dropped by kernel$/.exec(message.trim())?.[1]
    return count === undefined ? dropped : dropped + Number(count)
  }, 0)

/** tcpdump's counts so far, as it reports them while it runs. */
export interface Counts {
  /** The packets it has read and written. */
  readonly captured: number
  /** The packets its filter has taken, read or not. */
  readonly received: number
  readonly dropped: number
}

/**
 * The counts in `message`, as tcpdump writes them on one line when asked
 * for them while it runs, by SIGINFO, or nothing for any other line, the
 * lines it writes as it ends among them.
 */
export const reportedCounts = (message: string): Counts | undefined => {
  const counts =
    /^tcpdump: (\d+) packets? captured, (\d+) packets? received by filter, (\d+) packets? dropped by kernel$/
      .exec(message.trim())
  return counts === null
    ? undefined
    : { captured: Number(counts[1]), received: Number(counts[2]), dropped: Number(counts[3]) }
}

/** How long `stop` waits for tcpdump's counts, and for it to read every packet its filter took before the stop. */
const countsBound = Duration.seconds(5)

/** How long `catchUp` waits between two asks while tcpdump has not caught up. */
const askInterval = Duration.millis(100)

/**
 * Waits until tcpdump has read every packet its filter had taken when it
 * was first asked, and gives both counts: `ask` asks it for its counts and
 * gives them, or fails, within the time it is given, which is what is left
 * of `bound` from the first ask on. Fails once `bound` has passed with
 * tcpdump behind, so that no count given after it is taken as caught up.
 */
export const catchUp = Effect.fn("Capture.catchUp")(function*<E, R>(
  ask: (within: Duration.Duration) => Effect.Effect<Counts, E, R>,
  bound: Duration.Duration
) {
  const started = yield* Clock.currentTimeMillis
  const left = Effect.map(
    Clock.currentTimeMillis,
    (now) => Duration.millis(Math.max(0, Duration.toMillis(bound) - (now - started)))
  )
  const first = yield* ask(bound)
  let latest = first
  while (latest.captured < first.received) {
    yield* Effect.sleep(askInterval)
    const within = yield* left
    if (Duration.isZero(within)) break
    latest = yield* ask(within)
  }
  if (latest.captured < first.received) {
    return yield* new CommandError({
      message: `The capture read ${latest.captured} of the ${first.received} packets its filter had taken ` +
        `when it was stopped, within ${Duration.format(bound)}`
    })
  }
  return { taken: first.received, read: latest.captured }
})

/**
 * Captures, until the scope closes or `stop`, every packet on every
 * interface of this Mac, the loopback's among them, through `pktap`, with
 * the process each is marked with, into `capture.pcapng` in `directory`, a
 * file the test makes and only its user may read. `packets` reads what it
 * has captured so far, and `stop` ends the capture and reads it whole.
 * The kernel holds each packet the capture's filter takes until tcpdump
 * reads it, and one still held as tcpdump ends is never written, so `stop`
 * first asks tcpdump for its counts and waits until it has read every
 * packet its filter had taken by then, within `countsBound`; then it ends
 * it. It fails if tcpdump does not catch up, or if the kernel dropped any
 * packet, which the capture then lacks. Packets taken after that first
 * count are the machine's after the watch, and no check needs them. The
 * file is deleted as the scope closes.
 *
 * tcpdump adds a `pktap` interface as it starts and removes it as it ends,
 * and names it nowhere, so a capture cannot tell its own from another's
 * that started meanwhile. A `pktap` interface that came after the capture
 * started and is still there once it has ended, as one killed before it
 * could remove its own leaves, is named in a warning and left as it is,
 * since another capture may hold it.
 */
export const startCapture = Effect.fn("Capture.startCapture")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const file = `${directory}/capture.pcapng`
  yield* fileSystem.writeFileString(file, "", { mode: 0o600 })
  yield* Effect.addFinalizer(() => fileSystem.remove(file).pipe(Effect.ignore))
  const before = new Set(yield* pktapInterfaces())
  // Added before the capture starts, so it runs once the capture has ended.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function*() {
      const left = (yield* pktapInterfaces()).filter((name) => !before.has(name))
      if (left.length > 0) {
        yield* Effect.logWarning(
          `The pktap interfaces ${left.join(", ")} came during the capture and are left as they are, ` +
            "since another capture may hold them"
        )
      }
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning(`Could not list the pktap interfaces: ${Cause.pretty(cause)}`))
    )
  )
  const handle = yield* spawner.spawn(
    ChildProcess.make("sudo", [
      "-n",
      "tcpdump",
      "-i",
      "pktap,all",
      "-k",
      "-n",
      "-U",
      // Each packet read as it comes, not once the kernel's buffer fills or
      // its wait runs out: a packet still held there as tcpdump ends is
      // never written, and a capture that ends before its first read writes
      // no file header either.
      "--immediate-mode",
      "-s",
      String(snapLength),
      "-w",
      "-"
    ], { stdin: "ignore" })
  )
  const writing = yield* handle.stdout.pipe(Stream.run(fileSystem.sink(file, { flag: "a" })), Effect.forkScoped)
  const listening = yield* Deferred.make<void>()
  const messages: Array<string> = []
  const reports: Array<Counts> = []
  const reporting = yield* handle.stderr.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((message) =>
      Effect.sync(() => {
        messages.push(message)
        const counts = reportedCounts(message)
        if (counts !== undefined) reports.push(counts)
      }).pipe(
        Effect.andThen(message.includes("listening on") ? Deferred.succeed(listening, undefined) : Effect.void)
      )
    ),
    Effect.forkScoped
  )
  const started = yield* Deferred.await(listening).pipe(Effect.timeoutOption(Duration.seconds(10)))
  if (started._tag === "None") {
    return yield* new CommandError({ message: `tcpdump did not start: ${messages.join("; ")}` })
  }
  // tcpdump itself, the child of the `sudo` the capture started, which its
  // counts are asked of: the same process for the capture's life.
  const tcpdump = (yield* output("pgrep", ["-P", String(handle.pid), "-x", "tcpdump"])).trim()
  /** Asks tcpdump for its counts, and gives them once it has written them, within `within`. */
  const askCounts = Effect.fn("Capture.askCounts")(function*(within: Duration.Duration) {
    const reported = reports.length
    yield* output("sudo", ["-n", "kill", "-INFO", tcpdump])
    const answered = yield* Effect.sleep("50 millis").pipe(
      Effect.repeat({ until: () => reports.length > reported }),
      Effect.timeoutOption(within)
    )
    const counts = reports.at(-1)
    if (answered._tag === "None" || counts === undefined) {
      return yield* new CommandError({ message: `tcpdump gave no counts within ${Duration.format(within)}` })
    }
    return counts
  })
  const read = Effect.fn("Capture.read")(function*(accepted: ReadonlyArray<number>) {
    return (yield* output("tcpdump", ["-r", file, "-n", "-k", "NPD"], accepted)).split("\n")
      .flatMap((text) => capturedPacket(text) ?? [])
  })
  return {
    // A capture still being written can end in a packet half written, which
    // tcpdump reads up to, saying so and exiting with 1.
    packets: read([0, 1]),
    stop: Effect.gen(function*() {
      const counted = yield* catchUp(askCounts, countsBound)
      yield* Effect.logInfo(
        `The capture read ${counted.read} packets, every one of the ${counted.taken} its filter had taken ` +
          "when it was stopped"
      )
      yield* handle.kill({ killSignal: "SIGTERM" })
      const exitCode = yield* handle.exitCode
      // What it says as it ends, the packets the kernel dropped among it,
      // is read whole before it is judged.
      yield* Fiber.join(writing)
      yield* Fiber.join(reporting)
      if (exitCode !== 0) {
        return yield* new CommandError({ message: `tcpdump exited with ${exitCode}: ${messages.join("; ")}` })
      }
      const dropped = droppedIn(messages)
      if (dropped > 0) {
        return yield* new CommandError({ message: `The capture lacks ${dropped} packets the kernel dropped` })
      }
      return yield* read([0])
    })
  }
})
