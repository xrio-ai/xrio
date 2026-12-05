// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { Effect, FileSystem, type Scope } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { spawnSync } from "node:child_process"
import { createSocket } from "node:dgram"
import { promises as dns } from "node:dns"
import { createServer } from "node:http"
import { type CapturedPacket, describedSent, sentFor, startCapture } from "./Capture.ts"
import { output } from "./Command.ts"
import {
  counts,
  listenOn,
  resolverQueries,
  resolversListen,
  searchDomains,
  until,
  withoutSearchDomains
} from "./Fixtures.ts"
import { isNamed, type MacBrowser, macBrowser } from "./MacBrowser.ts"
import { macListeningSockets, macMemberships } from "./MacSockets.ts"
import { sentBetween, sentOffLoopback } from "./Packets.ts"
import { asFindings, poll, type Readings } from "./Poll.ts"
import { describedListening, isLoopback, listeningSockets, type Membership, multicastGroups } from "./Sockets.ts"
import { type DownloadSession, type Lookup, streamSystemLog } from "./SystemLog.ts"

/** What a machine's witnesses read while they watch, and give when they stop. */
export interface Watch {
  /** Whether a browser has looked up `name` since the watch started. */
  readonly lookedUp: (name: string) => Effect.Effect<boolean, unknown, Requirements>
  /** The packets that have left the machine since the watch started, described, the browsers' alone where the machine can tell. */
  readonly sent: Effect.Effect<ReadonlyArray<string>, unknown, Requirements>
  /** The multicast groups joined since the watch started, as `poll` reads them. */
  readonly joined: Effect.Effect<Readings>
  /** Stops watching, and gives each witness's findings: what was seen but the lookups of `expected` names. */
  readonly stop: (expected: ReadonlyArray<string>) => Effect.Effect<Findings, unknown, Requirements>
}

/** Each witness's findings, by its name. */
export type Findings = Readonly<Record<string, unknown>>

/** What the witnesses need from the test's layer. */
type Requirements = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner

/**
 * How the phone-home check watches the machine its browsers run on, beyond
 * each browser's NetLog and its Session's proxy: which names are looked up,
 * which packets leave, which sockets listen and which multicast groups are
 * joined. Linux's runs in a network namespace that only the test uses, so
 * its witnesses read the whole namespace; macOS's reads the whole Mac, and
 * tells the browsers' traffic by the processes the system marks it with.
 */
export interface Machine {
  /** Shows each witness that the browsers do not set off can fail, by the test's own lookup of `controlName` and the like. */
  readonly controls: (controlName: string) => Effect.Effect<void, unknown, Requirements | Scope.Scope>
  /** Starts watching, from before the browsers start until `stop`. */
  readonly watch: Effect.Effect<Watch, unknown, Requirements | Scope.Scope>
  /** The sockets of process `root` and its descendants that listen off the loopback, described, for `poll`. */
  readonly listening: (root: number) => Effect.Effect<ReadonlyArray<string>, unknown, Requirements>
  /** Whether a browser's join of a group shows however many processes already hold it, as one of the controls needs. */
  readonly seesEveryJoin: boolean
  /** Whether nothing the browsers send reaches past the machine, as in Linux's namespace, whose devices lead nowhere. */
  readonly cutsOff: boolean
  /** The findings of a run in which nothing was seen. */
  readonly quiet: Findings
}

/**
 * Whether the check runs here: on Linux, in the namespace `network.sh`
 * gives it; on macOS, where `tcpdump` runs through `sudo` without a
 * password, as on a build machine whose user has it; nowhere else.
 */
export const machineRunsHere = process.platform === "linux" ||
  (process.platform === "darwin" && spawnSync("sudo", ["-n", "tcpdump", "--version"]).status === 0)

/** Each line of `lines` once, with how many times it was there. */
const tallied = (lines: ReadonlyArray<string>) => {
  const times = new Map<string, number>()
  for (const line of lines) times.set(line, (times.get(line) ?? 0) + 1)
  return [...times].map(([line, count]) => `${line} (${count})`)
}

/** The sockets off the loopback among `sockets`, described. */
const offLoopback = (sockets: ReadonlyArray<Parameters<typeof describedListening>[0]>) =>
  sockets.filter((socket) => !isLoopback(socket.local.address)).map(describedListening)

/**
 * Linux's witnesses, in the namespace `network.sh` makes: its resolvers,
 * which record every query; its devices' counters, which count every packet
 * that leaves; the sockets in each process's descriptors; and the groups
 * the namespace has joined.
 */
const linux: Machine = {
  controls: (controlName) => resolversListen(controlName),
  watch: Effect.gen(function*() {
    const askedBefore = resolverQueries().length
    const sentBefore = yield* sentOffLoopback()
    const groups = yield* poll(
      multicastGroups(process.pid).pipe(
        Effect.map((joined) => joined.map(({ device, group }) => `${device}: ${group}`))
      )
    )
    const sent = Effect.map(sentOffLoopback(), (now) => sentBetween(sentBefore, now))
    return {
      lookedUp: (name) =>
        Effect.sync(() => resolverQueries().slice(askedBefore).some((query) => query.name?.startsWith(name) === true)),
      sent,
      joined: groups.seen,
      stop: (expected) =>
        Effect.gen(function*() {
          const domains = searchDomains()
          // The names as they are, and with the machine's search domains,
          // which its resolver appends to a name it cannot resolve.
          const isExpected = (name: string | null) =>
            expected.some((each) =>
              name === each || withoutSearchDomains(name ?? "", domains) === `${each}.<search domain>`
            )
          return {
            resolved: counts(resolverQueries().filter((query) => !isExpected(query.name)), domains),
            sent: yield* sent,
            joined: asFindings(yield* groups.stop)
          }
        })
    }
  }),
  listening: (root) => Effect.map(listeningSockets(root), offLoopback),
  seesEveryJoin: true,
  cutsOff: true,
  quiet: { resolved: "[]", sent: [], joined: [] }
}

/** A group no process on a Mac joins of its own, in the block a site keeps for its own use, which the macOS control joins. */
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
 * macOS's witnesses, which read the whole Mac and tell the browsers'
 * processes by `browser`'s executables' names and bundle identifier:
 *
 * - mDNSResponder's log, which names the process each lookup is for and a
 *   hash of the name, the same hash the test reads by looking the name up
 *   itself;
 * - a capture of every interface through `pktap`, with the process the
 *   system marks each packet with, and the process a service such as
 *   trustd sends it for;
 * - `lsof`, for the sockets of each browser's processes;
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
  const sentAmong = (packets: ReadonlyArray<CapturedPacket>) =>
    tallied(packets.filter((packet) => sentFor(packet, browser.executables)).map(describedSent))
  return {
    controls: (controlName) =>
      Effect.gen(function*() {
        yield* hashOf(controlName)
        const socket = createSocket("udp4")
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            socket.close()
          })
        )
        yield* Effect.callback<void>((resume) => {
          socket.bind(0, "127.0.0.1", () => resume(Effect.void))
        })
        socket.addMembership(controlGroup)
        yield* until(
          Effect.map(macMemberships(), (groups) => groups.some(({ group }) => group === controlGroup)),
          `netstat's listing of the group ${controlGroup} the test joined`
        )
        socket.dropMembership(controlGroup)
        const requested: Array<string> = []
        const server = createServer((request, response) => {
          requested.push(request.url ?? "")
          response.end("control")
        })
        const port = yield* listenOn(server, "127.0.0.1", "the background download's server")
        const sessionsBefore = (yield* log.entries).length
        yield* downloadInBackground(`http://127.0.0.1:${port}/control`)
        yield* until(
          Effect.map(log.entries, (entries) =>
            requested.includes("/control") && entries.slice(sessionsBefore).some((entry) =>
              entry._tag === "DownloadSession" && entry.bundleIdentifier === "com.apple.osascript"
            )),
          "nsurlsessiond's record of osascript's background download"
        )
      }).pipe(Effect.scoped),
    watch: Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-phone-home-" })
      const entriesBefore = (yield* log.entries).length
      const groupsBefore = new Set((yield* macMemberships()).map(describedMembership))
      const capture = yield* startCapture(directory)
      const groups = yield* poll(
        Effect.map(macMemberships(), (all) => all.map(describedMembership).filter((group) => !groupsBefore.has(group)))
      )
      const since = Effect.map(log.entries, (entries) => entries.slice(entriesBefore))
      return {
        lookedUp: (name) =>
          Effect.gen(function*() {
            const hash = yield* hashOf(name)
            return browsers(lookupsAmong(yield* since)).some((lookup) => lookup.hash === hash)
          }),
        sent: Effect.map(capture.packets, sentAmong),
        joined: groups.seen,
        stop: (expected) =>
          Effect.gen(function*() {
            const expectedHashes = new Set<string>()
            for (const name of expected) expectedHashes.add(yield* hashOf(name))
            const packets = yield* capture.stop
            const entries = yield* since
            return {
              lookups: tallied(
                browsers(lookupsAmong(entries)).filter((lookup) => !expectedHashes.has(lookup.hash))
                  .map((lookup) => `${lookup.process}: <dn:${lookup.hash}>`)
              ),
              sent: sentAmong(packets),
              joined: asFindings(yield* groups.stop),
              sessions: tallied(
                entries.filter((entry): entry is DownloadSession =>
                  entry._tag === "DownloadSession" && entry.bundleIdentifier.startsWith(browser.bundleIdentifier)
                ).map((session) => session.bundleIdentifier)
              )
            }
          })
      } satisfies Watch
    }),
    listening: (root) => Effect.map(macListeningSockets(root), offLoopback),
    seesEveryJoin: false,
    cutsOff: false,
    quiet: { lookups: [], sent: [], joined: [], sessions: [] }
  } satisfies Machine
})

/** A group as a failure's message names it, with its interface. */
const describedMembership = ({ device, group }: Membership) => `${device}: ${group}`

/** The lookups among the system log's `entries`. */
const lookupsAmong = (entries: ReadonlyArray<Lookup | DownloadSession>) =>
  entries.filter((entry): entry is Lookup => entry._tag === "Lookup")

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
