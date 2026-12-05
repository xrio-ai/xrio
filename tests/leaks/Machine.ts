// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { Clock, Duration, Effect, FileSystem, type PlatformError, type Scope } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { spawnSync } from "node:child_process"
import { createSocket } from "node:dgram"
import { promises as dns } from "node:dns"
import { createServer } from "node:http"
import { shownAddress } from "./Addresses.ts"
import { type CapturedPacket, describedSent, listenerKey, reachesListener, sentFor, startCapture } from "./Capture.ts"
import { type CommandError, output } from "./Command.ts"
import {
  counts,
  LeakSetupError,
  listenOn,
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
import { sentBetween, sentOffLoopback } from "./Packets.ts"
import { asFindings, poll, type Readings } from "./Poll.ts"
import {
  describedListening,
  isLoopback,
  joinedByTheKernel,
  type ListeningSocket,
  listeningSockets,
  type Membership,
  multicastGroups,
  processesOfType,
  type UdpSocket,
  udpSockets
} from "./Sockets.ts"
import { type DownloadSession, type Lookup, streamSystemLog } from "./SystemLog.ts"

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
   * described, the browsers' alone where the machine can tell; on macOS
   * also those to a socket on its loopback that none of the test's servers
   * listens on, which do not leave it.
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
 * tells the browsers' traffic by the processes the system marks it with.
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
   * connection that sends nothing makes no packet; on Linux none, since
   * nothing the browser sends reaches past the namespace.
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
 * it; nowhere else.
 */
export const machineRunsHere = process.platform === "linux" ||
  (process.platform === "darwin" && spawnSync("sudo", ["-n", "tcpdump", "--version"]).status === 0)

/**
 * Whether the controls that start a browser without the Engine's WebRTC
 * policy run here. Each opens WebRTC's sockets on every interface of the
 * machine but the loopback, and lets its mDNS responder announce a name on
 * them: on Linux, in the test's network namespace, whose devices lead
 * nowhere. On macOS they would open on the Mac's own network, any VPN's or
 * tailnet's interface among them, which reaches past the local network, so
 * they are skipped there until runs on a Mac may open such sockets. Until
 * then, the witnesses those controls show can fail stand on macOS without
 * them: the sockets witness, the groups witness's reading of the browser's
 * mDNS socket, and the leak tests' STUN server and lookups of a peer's names.
 */
export const webRtcControlsRunHere = process.platform === "linux"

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
  settled: Effect.gen(function*() {
    const sentNow = Effect.map(sentOffLoopback(), (now) => sentBetween(new Map(), now).join())
    let last = yield* sentNow
    let quietSince = yield* Clock.currentTimeMillis
    const quietLongEnough = Effect.gen(function*() {
      yield* Effect.sleep("250 millis")
      const sent = yield* sentNow
      const now = yield* Clock.currentTimeMillis
      if (sent !== last) {
        last = sent
        quietSince = now
      }
      return now - quietSince >= Duration.toMillis(settledAfter)
    })
    const quiet = yield* quietLongEnough.pipe(
      Effect.repeat({ until: (done) => done }),
      Effect.timeoutOption(settledBound)
    )
    if (quiet._tag === "None") {
      return yield* new LeakSetupError({
        message: `Packets went on leaving the namespace for ${Duration.format(settledBound)} after a control`
      })
    }
    return quiet.value
  }).pipe(Effect.asVoid),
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
  /**
   * The packets among `packets` that the browsers sent off the Mac, or to a
   * port on its loopback where none of `listeners`, by `listenerKey`,
   * listens.
   */
  const sentAmong = (packets: ReadonlyArray<CapturedPacket>, listeners: ReadonlySet<string>) =>
    tallied(
      packets.filter((packet) => sentFor(packet, browser.executables)).flatMap((packet) => {
        const to = packet.destination
        if (to === undefined || !isLoopback(to.address)) return [describedSent(packet)]
        return to.port === undefined || reachesListener(packet, listeners)
          ? []
          : [`${describedSent(packet)}, where no server of the test's listens`]
      })
    )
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

/**
 * The witnesses of this system, for the browser `XRIO_BROWSER_PATH` names:
 * on macOS they read the system log from now until the scope closes.
 */
export const machineHere = Effect.fn("Machine.machineHere")(function*() {
  if (process.platform !== "darwin") return linux
  const executablePath = process.env["XRIO_BROWSER_PATH"]
  assert.isDefined(executablePath, "XRIO_BROWSER_PATH names the build of Xrio Browser to test")
  return yield* mac(yield* macBrowser(executablePath))
})
