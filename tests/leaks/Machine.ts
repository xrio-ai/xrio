// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { Duration, Effect, FileSystem, type PlatformError, type Scope } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { spawnSync } from "node:child_process"
import { createSocket } from "node:dgram"
import { promises as dns } from "node:dns"
import { realpathSync } from "node:fs"
import { createServer } from "node:http"
import { win32 } from "node:path"
import { shownAddress } from "./Addresses.ts"
import { type CapturedPacket, describedSent, listenerKey, reachesListener, sentFor, startCapture } from "./Capture.ts"
import { type CommandError, output } from "./Command.ts"
import {
  counts,
  LeakSetupError,
  listenOn,
  nameservers,
  readUntil,
  resolverQueries,
  resolversListen,
  searchDomains,
  until,
  withoutSearchDomains
} from "./Fixtures.ts"
import { isNamed, type MacBrowser, macBrowser } from "./MacBrowser.ts"
import {
  connectedAmong,
  listeningAmong,
  macMemberships,
  macProcessesOfType,
  macSockets,
  type OpenSocket,
  socketsOf,
  udpOffLoopback
} from "./MacSockets.ts"
import { capturePacketMonitor, type Query } from "./PacketMonitor.ts"
import { sentBetween, sentOffLoopback } from "./Packets.ts"
import { asFindings, poll, type Readings, untilUnchanged } from "./Poll.ts"
import {
  describedListening,
  isLoopback,
  joinedByTheKernel,
  type ListeningSocket,
  listeningSockets,
  type Membership,
  multicastGroups,
  processesOfType,
  processType,
  type UdpSocket,
  udpSockets
} from "./Sockets.ts"
import { type DownloadSession, type Lookup, streamSystemLog } from "./SystemLog.ts"
import { type AuditedConnection, auditsConnections, connectionsSince, isProgram, newestRecord } from "./WindowsAudit.ts"
import { windowsDescendants, windowsMemberships, windowsProcesses, windowsSockets } from "./WindowsSockets.ts"

/** How a witness fails to read what it reads: a command, a fixture or a file. */
export type WitnessError = CommandError | LeakSetupError | PlatformError.PlatformError

/** What the witnesses need from the test's layer. */
type Requirements = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner

/** Each witness's findings, by its name. */
type Findings = Readonly<Record<string, unknown>>

/** What a machine's witnesses read while they watch, and give when they stop. */
interface Watch {
  /** Whether a browser has looked up `name` since the watch started. */
  readonly lookedUp: (name: string) => Effect.Effect<boolean, WitnessError, Requirements>
  /**
   * The packets that have left the machine since the watch started,
   * described, the browsers' alone where the machine can tell; on macOS and
   * Windows also those to a socket on its loopback that none of the test's
   * servers listens on, which do not leave it.
   */
  readonly sent: Effect.Effect<ReadonlyArray<string>, WitnessError, Requirements>
  /** The multicast groups joined since the watch started, as `poll` reads them. */
  readonly joined: Effect.Effect<Readings>
  /** Stops watching, and gives each witness's findings: what was seen but the lookups of `expected` names. */
  readonly stop: (expected: ReadonlyArray<string>) => Effect.Effect<Findings, WitnessError, Requirements>
}

/**
 * How the leak tests and the phone-home check watch the machine their
 * browsers run on, beyond each browser's own reports and its Session's
 * proxy: which names are looked up,
 * which packets leave, which sockets listen and which multicast groups are
 * joined. Linux's runs in a network namespace that only the test uses, so
 * its witnesses read the whole namespace; macOS's reads the whole Mac, and
 * tells the browsers' traffic by the processes the system marks it with;
 * Windows's reads the whole machine, and tells the browsers' traffic by the
 * program its audit names each connection's process by.
 */
export interface Machine {
  /** Shows each witness that the browsers do not set off can fail, by the test's own lookup of `controlName` and the like. */
  readonly controls: (controlName: string) => Effect.Effect<void, WitnessError, Requirements>
  /** Starts watching, from before the browsers start until `stop`. */
  readonly watch: Effect.Effect<Watch, WitnessError, Requirements | Scope.Scope>
  /** The sockets of the browser whose process is `root` that listen off the loopback, described, for `poll`. */
  readonly listening: (root: number) => Effect.Effect<ReadonlyArray<string>, WitnessError, Requirements>
  /**
   * The sockets of the browser whose process is `root` that are connected
   * to a host off the loopback, described, for `poll`: on macOS, where a
   * connection that sends nothing makes no packet, and on Windows, TCP's
   * alone, since Windows lists no UDP socket's remote end; on Linux none,
   * since nothing the browser sends reaches past the namespace.
   */
  readonly connected: (root: number) => Effect.Effect<ReadonlyArray<string>, WitnessError, Requirements>
  /**
   * The UDP sockets of the browser whose process is `root` off the loopback,
   * connected or not, as a check reads them at one moment, such as while a
   * page's peer connection is open.
   */
  readonly udpSockets: (root: number) => Effect.Effect<ReadonlyArray<UdpSocket>, WitnessError, Requirements>
  /** The processes of `type`, as `Sockets.processType` names it, among the process `root` and its descendants. */
  readonly processesOfType: (
    root: number,
    type: string
  ) => Effect.Effect<ReadonlyArray<number>, WitnessError, Requirements>
  /** Whether a browser's join of a group shows however many processes already hold it, as one of the controls needs. */
  readonly seesEveryJoin: boolean
  /**
   * Whether the machine has an IPv6 address WebRTC gathers on, so that a
   * peer connection without the WebRTC policy sends STUN over IPv6: Linux's
   * namespace gives it one, while a Mac's own network may have none.
   */
  readonly gathersOverIpv6: boolean
  /** Whether nothing the browsers send reaches past the machine, as in Linux's namespace, whose devices lead nowhere. */
  readonly cutsOff: boolean
  /**
   * Waits until what a control's browser left the machine to send has been
   * sent, so that a later watch does not count it: on Linux, until no packet
   * has left the namespace for `settledAfter`, within `settledBound`, since
   * the kernel reports a group's leave again some time after the process
   * that left it has exited; on macOS nothing, where the capture tells each
   * packet's process.
   */
  readonly settled: Effect.Effect<void, WitnessError, Requirements>
  /** The findings of a run in which nothing was seen. */
  readonly quiet: Findings
}

/** How long no packet may leave the namespace for `Machine.settled` to take it as settled. */
const settledAfter = Duration.seconds(3)

/** How long `Machine.settled` waits for the namespace to settle. */
const settledBound = Duration.seconds(15)

/**
 * Whether the leak tests and the phone-home check run here: on Linux, in
 * the namespace `network.sh` gives them; on macOS, where `tcpdump` runs
 * through `sudo` without a password, as on a build machine whose user has
 * it; on Windows, as an administrator, where Windows audits each connection
 * with its process, as a check's own runner is set up to; nowhere else.
 */
export const machineRunsHere = process.platform === "linux" ||
  (process.platform === "darwin" && spawnSync("sudo", ["-n", "tcpdump", "--version"]).status === 0) ||
  (process.platform === "win32" && auditsConnections())

/**
 * Whether the controls that start a browser without the Engine's WebRTC
 * policy run here. Each opens WebRTC's sockets on every interface of the
 * machine but the loopback, and lets its mDNS responder announce a name on
 * them: on Linux, in the test's network namespace, whose devices lead
 * nowhere; elsewhere, on the machine's own network, any VPN's or tailnet's
 * interface among them, which only the machine's owner can allow. So off
 * Linux they run only where `XRIO_TEST_HOST_WEBRTC` is `allowed`, which such
 * an owner sets for a run under a watch of the machine's listeners. The
 * driver's case of the default WebRTC policy reads the same variable.
 */
export const webRtcControlsRunHere = process.platform === "linux" ||
  process.env["XRIO_TEST_HOST_WEBRTC"] === "allowed"

/** Why a control without the WebRTC policy skips where `webRtcControlsRunHere` is false. */
export const withoutHostWebRtc =
  "off Linux, WebRTC's default policy opens UDP sockets on the machine's own network, which XRIO_TEST_HOST_WEBRTC has not allowed"

/** Each line of `lines` once, with how many times it was there. */
const tallied = (lines: ReadonlyArray<string>) => {
  const times = new Map<string, number>()
  for (const line of lines) times.set(line, (times.get(line) ?? 0) + 1)
  return [...times].map(([line, count]) => `${line} (${count})`)
}

/** The sockets off the loopback among `sockets`, described. */
const offLoopback = (sockets: ReadonlyArray<ListeningSocket>) =>
  sockets.filter((socket) => !isLoopback(socket.local.address)).map(describedListening)

/** A group as a failure's message names it, with its interface. */
const describedMembership = ({ device, group }: Membership) => `${device}: ${group}`

/**
 * The browsers' packets among `packets` that left the machine, or that went
 * to a port on its loopback where none of `listeners`, by `listenerKey`,
 * listens, described, each once with how many times it was there: on macOS
 * and Windows the loopback is the machine's, not the test's alone.
 */
const describedSends = (packets: ReadonlyArray<CapturedPacket>, listeners: ReadonlySet<string>) =>
  tallied(
    packets.flatMap((packet) => {
      const to = packet.destination
      if (to === undefined || !isLoopback(to.address)) return [describedSent(packet)]
      return to.port === undefined || reachesListener(packet, listeners)
        ? []
        : [`${describedSent(packet)}, where no server of the test's listens`]
    })
  )

/**
 * Linux's witnesses, in the namespace `network.sh` makes: its resolvers,
 * which record every query; its devices' counters, which count every packet
 * that leaves; the sockets in each process's descriptors; and the groups
 * the namespace has joined.
 */
const linux: Machine = {
  controls: Effect.fn("Machine.controls")(function*(controlName: string) {
    yield* resolversListen(controlName)
  }),
  watch: Effect.gen(function*() {
    const askedBefore = resolverQueries().length
    const sentBefore = yield* sentOffLoopback()
    const groups = yield* poll(Effect.map(multicastGroups(process.pid), (joined) => joined.map(describedMembership)))
    const sent = Effect.map(sentOffLoopback(), (now) => sentBetween(sentBefore, now))
    return {
      lookedUp: Effect.fn("Machine.lookedUp")((name: string) =>
        Effect.sync(() => resolverQueries().slice(askedBefore).some((query) => query.name?.startsWith(name) === true))
      ),
      sent,
      joined: groups.seen,
      stop: Effect.fn("Machine.stop")(function*(expected: ReadonlyArray<string>) {
        const domains = searchDomains()
        // The names as they are, and with the machine's search domains,
        // which its resolver appends to a name it cannot resolve.
        const isExpected = (name: string | null) =>
          expected.some((each) =>
            name === each || withoutSearchDomains(name ?? "", domains) === `${each}.<search domain>`
          )
        return {
          // Since the watch started: the namespace's log is shared by every
          // file `network.sh` runs, and an earlier file's controls are in it.
          resolved: counts(resolverQueries().slice(askedBefore).filter((query) => !isExpected(query.name)), domains),
          sent: yield* sent,
          joined: asFindings(yield* groups.stop)
        }
      })
    } satisfies Watch
  }),
  listening: Effect.fn("Machine.listening")(function*(root: number) {
    return offLoopback(yield* listeningSockets(root))
  }),
  connected: Effect.fn("Machine.connected")(() => Effect.succeed<ReadonlyArray<string>>([])),
  udpSockets: Effect.fn("Machine.udpSockets")(function*(root: number) {
    return (yield* udpSockets(root)).filter((socket) => !isLoopback(socket.local.address))
  }),
  processesOfType,
  seesEveryJoin: true,
  gathersOverIpv6: true,
  cutsOff: true,
  settled: untilUnchanged(
    // Each device's count of the packets it has sent, as one reading.
    Effect.map(sentOffLoopback(), (now) => sentBetween(new Map(), now).join()),
    settledAfter,
    settledBound
  ).pipe(Effect.flatMap((quiet) =>
    quiet ? Effect.void : Effect.fail(
      new LeakSetupError({
        message: `Packets went on leaving the namespace for ${Duration.format(settledBound)} after a control`
      })
    )
  )),
  quiet: { resolved: "[]", sent: [], joined: [] }
}

/**
 * A group no process on a Mac joins of its own, in the block a site keeps
 * for its own use, which the macOS control joins on the loopback, so that
 * its membership reaches no network.
 */
const controlGroup = "239.255.71.54"

/**
 * Starts a background download of `url` through nsurlsessiond for
 * `osascript`, as an application would, and waits for it to end. The
 * session's identifier is the same each time, so that nsurlsessiond keeps
 * one record of it however often this runs.
 */
const downloadInBackground = Effect.fn("Machine.downloadInBackground")(function*(url: string) {
  return yield* output("osascript", [
    "-l",
    "JavaScript",
    "-e",
    `function run([url]) {
      ObjC.import("Foundation")
      const configuration = $.NSClassFromString("NSURLSessionConfiguration")
        .backgroundSessionConfigurationWithIdentifier("dev.xrio.phone-home.control")
      const session = $.NSClassFromString("NSURLSession").sessionWithConfiguration(configuration)
      const task = session.downloadTaskWithURL($.NSURL.URLWithString(url))
      task.resume
      for (let waited = 0; waited < 100 && task.state !== 3; waited++) delay(0.1)
      session.finishTasksAndInvalidate
      return String(task.state)
    }`,
    url
  ])
})

/**
 * Joins `controlGroup` on the loopback until the scope closes, as a process
 * would join a group, for the macOS control of the groups witness.
 */
const joinControlGroup = Effect.fn("Machine.joinControlGroup")(function*() {
  const socket = createSocket("udp4")
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      socket.close()
    })
  )
  yield* Effect.callback<void, LeakSetupError>((resume) => {
    socket.once(
      "error",
      (error) => resume(Effect.fail(new LeakSetupError({ message: `The group control's socket: ${error.message}` })))
    )
    socket.bind(0, "127.0.0.1", () => resume(Effect.void))
  })
  // A later error, which nothing here waits for, would otherwise end the
  // test's process; the control's own reading says what was missing.
  socket.on("error", () => {})
  yield* Effect.try({
    try: () => socket.addMembership(controlGroup, "127.0.0.1"),
    catch: (error) =>
      new LeakSetupError({ message: `The group control could not join ${controlGroup}: ${String(error)}` })
  })
})

/** The lookups among the system log's `entries`. */
const lookupsAmong = (entries: ReadonlyArray<Lookup | DownloadSession>) =>
  entries.filter((entry): entry is Lookup => entry._tag === "Lookup")

/** The groups this Mac has joined, but those the kernel joins itself, which no process asks for. */
const joinedOnMac = Effect.map(
  macMemberships(),
  (groups) => groups.filter(({ group }) => !joinedByTheKernel(group.replace(/%.*$/, "")))
)

/** The sockets the test's own process listens on, its servers' and the Relay's, which runs in it, by `listenerKey`. */
const ownListeners = Effect.map(socketsOf([process.pid]), (open) => listeningAmong(open).map(listenerKey))

/** The sockets among `open` connected to a host off the loopback, for a failure's message. */
const describedConnected = (open: ReadonlyArray<OpenSocket>) =>
  connectedAmong(open).map(({ pid, process, protocol, remote }) =>
    `${process} ${pid}: ${protocol} connected to ${shownAddress(remote.address)}.${remote.port}`
  )

/**
 * Where the macOS control's UDP socket is connected, an address reserved
 * for documentation, which no host has, and the discard port: connecting a
 * UDP socket sends nothing.
 */
const controlPeer = { address: "203.0.113.9", port: 9 }

/**
 * Connects a UDP socket on the loopback to `controlPeer` until the scope
 * closes, as a browser would connect one it has not yet sent on, for the
 * macOS control of the connections witness. Bound to the loopback first, it
 * never takes datagrams from off the Mac.
 */
const connectControlSocket = Effect.fn("Machine.connectControlSocket")(function*() {
  const socket = createSocket("udp4")
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      socket.close()
    })
  )
  yield* Effect.callback<void, LeakSetupError>((resume) => {
    // Without a callback, a failed bind or connect is an `error` event.
    socket.once(
      "error",
      (error) =>
        resume(Effect.fail(new LeakSetupError({ message: `The connection control's socket: ${error.message}` })))
    )
    socket.once("connect", () => resume(Effect.void))
    socket.bind(0, "127.0.0.1", () => socket.connect(controlPeer.port, controlPeer.address))
  })
  // A later error, which nothing here waits for, would otherwise end the
  // test's process; the control's own reading says what was missing.
  socket.on("error", () => {})
})

/**
 * A service type no one offers, which the macOS control browses for, as the
 * system browses for cast devices for the browser: its name names nothing.
 */
const controlServiceType = "_qv7ht._tcp"

/** How long `dns-sd` may take to exit once it is asked to end. */
const browseEndBound = Duration.seconds(5)

/**
 * Starts a browse for `controlServiceType` through mDNSResponder with
 * `dns-sd`, for the macOS control of the lookups witness's reading of a
 * browse. Gives its process's ID, which mDNSResponder's log names it by,
 * and `end`, which asks it to end and fails unless it has exited within
 * `browseEndBound`. Should the control fail first, it is asked to end as
 * the scope closes.
 */
const startBrowse = Effect.fn("Machine.startBrowse")(function*() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(
    ChildProcess.make("dns-sd", ["-B", controlServiceType], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  )
  // dns-sd ends by the signal, whose exit the spawner gives as a failure:
  // that an exit is given at all is what shows it ended.
  const ended = handle.kill({ killSignal: "SIGTERM" }).pipe(
    Effect.andThen(Effect.exit(handle.exitCode)),
    Effect.timeoutOption(browseEndBound)
  )
  yield* Effect.addFinalizer(() => Effect.ignore(ended))
  return {
    pid: Number(handle.pid),
    end: Effect.flatMap(ended, (exited) =>
      exited._tag === "Some"
        ? Effect.void
        : Effect.fail(
          new LeakSetupError({ message: `dns-sd's browse did not exit within ${Duration.format(browseEndBound)}` })
        ))
  }
})

/**
 * macOS's witnesses, which read the whole Mac and tell the browsers'
 * processes by `browser`'s executables' names and bundle identifier:
 *
 * - mDNSResponder's log, which names the process each lookup is for and a
 *   hash of the name, the same hash the test reads by looking the name up
 *   itself, and each browse for a service type, as the system makes one
 *   for the browser's discovery of cast devices, by a hash of the type;
 * - a capture of every interface through `pktap`, with the process the
 *   system marks each packet with, and the process a service such as
 *   trustd sends it for: no packet of the browsers' may leave the Mac, nor
 *   reach a port on the loopback where none of the test's servers listens,
 *   by protocol, address and port, since the loopback is the Mac's, not
 *   the test's alone;
 * - `lsof`, for the sockets of each browser's processes that listen, and
 *   those connected to a host off the loopback, since a connection that
 *   sends nothing makes no packet;
 * - `netstat -g`, for the groups the Mac has joined, by interface;
 * - nsurlsessiond's log, which names the application each background
 *   download session is for.
 */
const mac = Effect.fn("Machine.mac")(function*(browser: MacBrowser) {
  const log = yield* streamSystemLog()
  const lookups = Effect.map(log.entries, lookupsAmong)
  const hashes = new Map<string, string>()
  /** The hash mDNSResponder's log gives `name`, which the test reads by looking it up itself the first time. */
  const hashOf = Effect.fn("Machine.hashOf")(function*(name: string) {
    const known = hashes.get(name)
    if (known !== undefined) return known
    const before = (yield* lookups).length
    yield* Effect.promise(() => dns.lookup(name).catch(() => undefined))
    yield* until(
      Effect.map(lookups, (all) => all.slice(before).some((lookup) => lookup.pid === process.pid)),
      `the system log's record of the test's own lookup of ${name}`
    )
    const hash = (yield* lookups).slice(before).find((lookup) => lookup.pid === process.pid)?.hash
    assert.isDefined(hash)
    hashes.set(name, hash)
    return hash
  })
  const browsers = (entries: ReadonlyArray<Lookup>) =>
    entries.filter((lookup) => isNamed(lookup.process, browser.executables))
  /** The packets among `packets` that the browsers sent, as `describedSends` describes them. */
  const sentAmong = (packets: ReadonlyArray<CapturedPacket>, listeners: ReadonlySet<string>) =>
    describedSends(packets.filter((packet) => sentFor(packet, browser.executables)), listeners)
  return {
    controls: Effect.fn("Machine.controls")(function*(controlName: string) {
      yield* hashOf(controlName)
      yield* Effect.scoped(Effect.gen(function*() {
        yield* connectControlSocket()
        yield* until(
          Effect.map(
            socketsOf([process.pid]),
            (open) =>
              connectedAmong(open).some(({ protocol, remote }) =>
                protocol === "udp" && remote.address === controlPeer.address && remote.port === controlPeer.port
              )
          ),
          `lsof's listing of the test's UDP socket connected to ${controlPeer.address}, which sent nothing`
        )
      }))
      yield* Effect.scoped(Effect.gen(function*() {
        const entriesBefore = (yield* log.entries).length
        const browse = yield* startBrowse()
        yield* until(
          Effect.map(
            log.entries,
            (entries) => lookupsAmong(entries.slice(entriesBefore)).some((lookup) => lookup.pid === browse.pid)
          ),
          `mDNSResponder's record of the test's browse for ${controlServiceType}`
        )
        yield* browse.end
      }))
      yield* Effect.scoped(Effect.gen(function*() {
        yield* joinControlGroup()
        yield* until(
          Effect.map(joinedOnMac, (groups) => groups.some(({ group }) => group === controlGroup)),
          `netstat's listing of the group ${controlGroup} the test joined`
        )
      }))
      yield* Effect.scoped(Effect.gen(function*() {
        const requested: Array<string> = []
        const server = createServer((request, response) => {
          requested.push(request.url ?? "")
          response.end("control")
        })
        const port = yield* listenOn(server, "127.0.0.1", "the background download's server")
        const entriesBefore = (yield* log.entries).length
        yield* downloadInBackground(`http://127.0.0.1:${port}/control`)
        yield* until(
          Effect.map(
            log.entries,
            (entries) =>
              requested.includes("/control") &&
              entries.slice(entriesBefore).some((entry) =>
                entry._tag === "DownloadSession" && entry.bundleIdentifier === "com.apple.osascript"
              )
          ),
          "nsurlsessiond's record of osascript's background download"
        )
      }))
    }),
    watch: Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-phone-home-" })
      const entriesBefore = (yield* log.entries).length
      const groupsBefore = new Set((yield* joinedOnMac).map(describedMembership))
      const listenersBefore = yield* ownListeners
      const capture = yield* startCapture(directory)
      const groups = yield* poll(
        Effect.map(joinedOnMac, (all) => all.map(describedMembership).filter((group) => !groupsBefore.has(group)))
      )
      const ownListened = yield* poll(ownListeners)
      const listeners = Effect.map(ownListened.seen, ({ found }) => new Set([...listenersBefore, ...found]))
      const since = Effect.map(log.entries, (entries) => entries.slice(entriesBefore))
      return {
        lookedUp: Effect.fn("Machine.lookedUp")(function*(name: string) {
          const hash = yield* hashOf(name)
          return browsers(lookupsAmong(yield* since)).some((lookup) => lookup.hash === hash)
        }),
        sent: Effect.gen(function*() {
          return sentAmong(yield* capture.packets, yield* listeners)
        }),
        joined: groups.seen,
        stop: Effect.fn("Machine.stop")(function*(expected: ReadonlyArray<string>) {
          const expectedHashes = new Set<string>()
          for (const name of expected) expectedHashes.add(yield* hashOf(name))
          const packets = yield* capture.stop
          const entries = yield* since
          return {
            lookups: tallied(
              browsers(lookupsAmong(entries)).filter((lookup) => !expectedHashes.has(lookup.hash))
                .map((lookup) => `${lookup.process}: <dn:${lookup.hash}>`)
            ),
            sent: sentAmong(packets, yield* listeners),
            joined: asFindings(yield* groups.stop),
            downloadSessions: tallied(
              entries.filter((entry): entry is DownloadSession =>
                entry._tag === "DownloadSession" && entry.bundleIdentifier.startsWith(browser.bundleIdentifier)
              ).map((session) => session.bundleIdentifier)
            )
          }
        })
      } satisfies Watch
    }),
    listening: Effect.fn("Machine.listening")(function*(root: number) {
      return offLoopback(listeningAmong(yield* macSockets(root, browser.executables)))
    }),
    connected: Effect.fn("Machine.connected")(function*(root: number) {
      return describedConnected(yield* macSockets(root, browser.executables))
    }),
    udpSockets: Effect.fn("Machine.udpSockets")(function*(root: number) {
      return udpOffLoopback(yield* macSockets(root, browser.executables))
    }),
    processesOfType: macProcessesOfType,
    seesEveryJoin: false,
    gathersOverIpv6: false,
    cutsOff: false,
    settled: Effect.void,
    quiet: { lookups: [], sent: [], joined: [], downloadSessions: [] }
  } satisfies Machine
})

/** The port name lookups go to, whose packets `pktmon` reads on Windows. */
const lookupPort = 53

/**
 * How long the last reading of a watch waits on Windows, so that a query
 * sent just before it is in the capture's file, which its event session
 * writes each second: three of those seconds, where a query took up to 1.7 s
 * on a hosted runner from its send to the reading that found it.
 */
const captureFlushed = Duration.seconds(3)

/** Whether `queried`, as a lookup asked it, is `name`, or `name` with a search domain the resolver appended. */
const isNameOrUnder = (queried: string, name: string) =>
  queried === name.toLowerCase() || queried.startsWith(`${name.toLowerCase()}.`)

/** The source ports of the sends among `connections` to `lookupPort`, from which a lookup's queries went. */
const lookupPorts = (connections: ReadonlyArray<AuditedConnection>) =>
  new Set(
    connections.filter((connection) => connection.outbound && connection.destination.port === lookupPort)
      .map((connection) => connection.source.port)
  )

/** The queries among `queries` sent from one of `ports`. */
const queriesFrom = (queries: ReadonlyArray<Query>, ports: ReadonlySet<number>) =>
  queries.filter((query) => ports.has(query.sourcePort))

/** An audited connection as the capture's packets are described, its process named by its program's file. */
const asPacket = ({ application, destination, pid, protocol, source }: AuditedConnection): CapturedPacket => ({
  process: { name: win32.basename(application), pid },
  direction: "out",
  source,
  destination,
  protocol: protocol === 6 ? "tcp" : protocol === 17 ? "udp" : `protocol ${protocol}`
})

/**
 * Windows's witnesses, which read the whole machine and tell the browsers'
 * processes by their program, the file `executablePath` names, as the
 * audit names each connection's process by its program:
 *
 * - the Filtering Platform's audit, event 5156 of every connection it
 *   allows, TCP or UDP, with its process: no connection of the browsers'
 *   may leave the machine, nor reach a port on the loopback where none of
 *   the test's servers listens, by protocol, address and port, since the
 *   loopback is the machine's, not the test's alone;
 * - `pktmon`, Windows's own packet monitor, on port 53 alone, whose capture
 *   gives each query's name and source port: a query is the browsers' when the
 *   audit shows one of their processes sending to port 53 from that port.
 *   Chromium sends its own queries on Windows, not through the system's
 *   resolver, whose log would not name them. A lookup over DNS-over-HTTPS
 *   would not show by name, nor the browsers' send to port 53; the Engine
 *   gives the browser no such server, and with its default settings
 *   Chromium sends its queries to port 53. A lookup Chromium hands to
 *   Windows's own resolver is sent by its DNS Client service, which the
 *   audit records as no process of the browser's, so it is not seen; the
 *   Engine's switch against the system's proxy keeps the one such lookup
 *   the browser makes of its own accord, `wpad`'s, from being made. A send
 *   to port 53 of a host that is not one of the machine's resolvers counts
 *   as a send;
 * - `netstat`, with `Win32_Process` for which processes are the browser's,
 *   for the sockets of each browser's processes that listen, and its TCP
 *   connections to a host off the loopback; Windows lists no UDP socket's
 *   remote end, so a UDP socket off the loopback is taken as one that
 *   listens, but for the sockets the browser's own resolver sends its
 *   queries from, which the lookups witness reads;
 * - `netsh`, for the groups the machine has joined, by interface.
 *
 * It runs on a machine set up for it, as a check's hosted runner is, and is
 * not cut off: a request the browser makes leaves it.
 */
const windows = Effect.fn("Machine.windows")(function*(executablePath: string) {
  // Its long form, as the audit names a program: Windows can give a path
  // its short (8.3) names.
  const program = yield* Effect.try({
    try: () => realpathSync.native(executablePath),
    catch: (cause) =>
      new LeakSetupError({ message: `The browser at ${executablePath} cannot be read: ${String(cause)}` })
  })
  // The machine's resolvers, the sends to whose port 53 are lookups the
  // lookups witness reads by name; a send to port 53 elsewhere is a send.
  const resolvers = new Set(nameservers())
  const isBrowser = (connection: AuditedConnection) => isProgram(connection.application, program)
  const monitor = yield* capturePacketMonitor()
  const since = yield* newestRecord()
  /**
   * The sockets of the processes of the browser whose process is `root`,
   * each with its process's name, but those its own resolver sends from:
   * the audit is read after the sockets, so that a send from a socket they
   * list has been recorded.
   */
  const browserSockets = Effect.fn("Machine.browserSockets")(function*(root: number) {
    const processes = windowsDescendants(yield* windowsProcesses(), root)
    const names = new Map(processes.map((process) => [process.pid, process.name]))
    const sockets = (yield* windowsSockets()).flatMap((socket) => {
      const name = names.get(socket.pid)
      return name === undefined ? [] : [{ ...socket, process: name }]
    })
    if (!sockets.some((socket) => socket.protocol === "udp" && !isLoopback(socket.local.address))) return sockets
    const resolverPorts = lookupPorts(
      (yield* connectionsSince(since)).filter((connection) => names.has(connection.pid))
    )
    return sockets.filter((socket) => socket.protocol !== "udp" || !resolverPorts.has(socket.local.port))
  })
  /** The sockets the test's own process listens on, its servers' and the Relay's, which runs in it, by `listenerKey`. */
  const testListeners = Effect.map(
    windowsSockets(),
    (all) => listeningAmong(all.filter((socket) => socket.pid === process.pid)).map(listenerKey)
  )
  return {
    controls: Effect.fn("Machine.controls")(function*(controlName: string) {
      const after = yield* newestRecord()
      const queriesBefore = (yield* monitor.queries).length
      // Straight to the machine's resolvers, past Windows's cache, which
      // would answer a name an earlier case looked up without a query. The
      // audit records no send of Windows's own resolver service.
      yield* Effect.promise(() => new dns.Resolver().resolve4(controlName).catch(() => undefined))
      const seen = Effect.gen(function*() {
        return {
          queries: (yield* monitor.queries).slice(queriesBefore),
          ports: lookupPorts(yield* connectionsSince(after))
        }
      })
      const recorded = yield* readUntil(
        Effect.map(
          seen,
          ({ ports, queries }) => queriesFrom(queries, ports).some((query) => query.name === controlName)
        )
      )
      if (!recorded) {
        // What each witness read, so that the failure says which one missed it.
        const { ports, queries } = yield* seen
        assert.fail(
          `No record of the test's own query for ${controlName} from a port the audit saw send to port 53: ` +
            `pktmon read ${
              JSON.stringify(queries.map(({ name, sourcePort, type }) => `${type}? ${name} from ${sourcePort}`))
            }, the audit read sends from ${JSON.stringify([...ports])}`
        )
      }
      yield* Effect.scoped(Effect.gen(function*() {
        yield* joinControlGroup()
        yield* until(
          Effect.map(windowsMemberships(), (groups) => groups.some(({ group }) => group === controlGroup)),
          `netsh's listing of the group ${controlGroup} the test joined`
        )
      }))
    }),
    watch: Effect.gen(function*() {
      const after = yield* newestRecord()
      const queriesBefore = (yield* monitor.queries).length
      const groupsBefore = new Set((yield* windowsMemberships()).map(describedMembership))
      const listenersBefore = yield* testListeners
      const groups = yield* poll(
        Effect.map(
          windowsMemberships(),
          (all) => all.map(describedMembership).filter((group) => !groupsBefore.has(group))
        )
      )
      const ownListened = yield* poll(testListeners)
      const listeners = Effect.map(ownListened.seen, ({ found }) => new Set([...listenersBefore, ...found]))
      const sends = Effect.map(
        connectionsSince(after),
        (connections) => connections.filter((connection) => connection.outbound && isBrowser(connection))
      )
      const lookups = Effect.gen(function*() {
        return queriesFrom((yield* monitor.queries).slice(queriesBefore), lookupPorts(yield* sends))
      })
      const sent = Effect.gen(function*() {
        return describedSends(
          (yield* sends).filter((send) =>
            send.destination.port !== lookupPort || !resolvers.has(send.destination.address)
          ).map(asPacket),
          yield* listeners
        )
      })
      return {
        lookedUp: Effect.fn("Machine.lookedUp")(function*(name: string) {
          return (yield* lookups).some((query) => isNameOrUnder(query.name, name))
        }),
        sent,
        joined: groups.seen,
        stop: Effect.fn("Machine.stop")(function*(expected: ReadonlyArray<string>) {
          // A query sent just before the stop reaches the capture's file at
          // its next flush, each second.
          yield* Effect.sleep(captureFlushed)
          return {
            lookups: tallied(
              (yield* lookups).filter((query) => !expected.some((name) => isNameOrUnder(query.name, name)))
                .map((query) => `${query.type}? ${query.name}`)
            ),
            sent: yield* sent,
            joined: asFindings(yield* groups.stop)
          }
        })
      } satisfies Watch
    }),
    listening: Effect.fn("Machine.listening")(function*(root: number) {
      return offLoopback(listeningAmong(yield* browserSockets(root)))
    }),
    connected: Effect.fn("Machine.connected")(function*(root: number) {
      return describedConnected(yield* browserSockets(root))
    }),
    udpSockets: Effect.fn("Machine.udpSockets")(function*(root: number) {
      return udpOffLoopback(yield* browserSockets(root))
    }),
    processesOfType: Effect.fn("Machine.processesOfType")(function*(root: number, type: string) {
      return windowsDescendants(yield* windowsProcesses(), root).filter(({ commandLine }) =>
        processType(commandLine) === type
      )
        .map(({ pid }) => pid)
    }),
    seesEveryJoin: false,
    gathersOverIpv6: false,
    cutsOff: false,
    settled: Effect.void,
    quiet: { lookups: [], sent: [], joined: [] }
  } satisfies Machine
})

/**
 * The witnesses of this system, for the browser `XRIO_BROWSER_PATH` names:
 * on macOS they read the system log, and on Windows `pktmon`'s capture, from
 * now until the scope closes.
 */
export const machineHere = Effect.fn("Machine.machineHere")(function*() {
  if (process.platform === "linux") return linux
  const executablePath = process.env["XRIO_BROWSER_PATH"]
  assert.isDefined(executablePath, "XRIO_BROWSER_PATH names the build of Xrio Browser to test")
  if (process.platform === "win32") return yield* windows(executablePath)
  return yield* mac(yield* macBrowser(executablePath))
})
