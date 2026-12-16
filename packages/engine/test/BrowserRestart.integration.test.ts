// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Content } from "@xrio-ai/content"
import { Browser, BrowserContext, Connection, Page } from "@xrio-ai/driver"
import { startOf } from "@xrio-ai/driver/test/Processes"
import { Clock, Duration, Effect, Exit, Fiber, FileSystem, Layer, Logger, Path, Schedule, Schema, Scope } from "effect"
import { spawnSync } from "node:child_process"
import { createServer, type Socket } from "node:net"
import { FetchRequest, SearchRequest } from "xrio-contract"
import { type BrowserLimitsSettings, networkServiceRecheck } from "../src/BrowserHealth.ts"
import * as Engine from "../src/Engine.ts"
import * as Fetcher from "../src/Fetcher.ts"
import { personaLibraryFolder } from "../src/Files.ts"
import * as Guard from "../src/Guard.ts"
import * as LocationDatabase from "../src/LocationDatabase.ts"
import * as Monotonic from "../src/Monotonic.ts"
import * as PersonaLibrary from "../src/PersonaLibrary.ts"
import * as Playbook from "../src/Playbook.ts"
import * as Relay from "../src/Relay.ts"
import * as Searcher from "../src/Searcher.ts"
import * as SessionPool from "../src/SessionPool.ts"
import * as Site from "../src/Site.ts"
import { bingPage } from "./BingPages.ts"
import { page } from "./BlockSite.ts"
import { browserDirectory, isXrioBrowser } from "./Browsers.ts"
import { folderForWrapper } from "./BuildFolder.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { personasHere } from "./Presenting.ts"
import { eventually, listen, makeTextSite } from "./Servers.ts"
import { signalDescendant } from "./Signals.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

const machine = SessionPool.machineOs
const maxWait = "10 seconds"

// A local IP echo endpoint, and a page to load.
const site = makeTextSite({
  "/trace": { status: 200, body: "ip=93.184.216.34\n" },
  "/article": {
    status: 200,
    body: page("<article><h1>Rivers of Europe</h1><p>The river runs to the sea.</p></article>"),
    type: "text/html"
  }
})

const berlin = {
  city: { names: { en: "Berlin" } },
  country: { iso_code: "DE" },
  location: { latitude: 52.5244, longitude: 13.4105 }
}

const replacing = "Replacing the browser for new Sessions; it closes once its open ones end"
const stoppedAnswering = "The browser stopped answering; replacing it and discarding its Sessions"
const networkServiceStopped =
  "The browser's network service stopped answering; replacing the browser and discarding its Sessions"
const connectionClosed = "The browser connection closed; discarding its Sessions"

/**
 * Runs a test with a logger that keeps the messages logged, each with when it
 * was logged: the Session Pool logs in the fibers of its callers, and in
 * fibers of its own forked from them.
 */
const withLog = <A, E, R>(
  test: (logged: ReadonlyArray<{ readonly message: string; readonly at: number }>) => Effect.Effect<A, E, R>
) =>
  Effect.suspend(() => {
    const logged: Array<{ readonly message: string; readonly at: number }> = []
    const logger = Logger.make((options) => {
      logged.push({ message: String(options.message), at: options.date.getTime() })
    })
    return test(logged).pipe(Effect.provide(Logger.layer([logger])))
  })

/**
 * A Session Pool on the browser under test, with `browserLimits`. Its Guard
 * opens loopback, where the local site stands in for the echo endpoint and
 * for sites.
 */
const makePool = (
  browserLimits: BrowserLimitsSettings,
  browserPath = executablePath ?? "",
  maxMessageBytes?: Connection.MessageBytes
) =>
  Effect.gen(function*() {
    const { origin } = yield* site
    const pool = yield* SessionPool.make({
      browser: {
        executablePath: browserPath,
        screen: { width: 1920, height: 1080 },
        environment: Browser.environmentFrom(process.env),
        ...(maxMessageBytes === undefined ? {} : { maxMessageBytes })
      },
      echoEndpoint: `${origin}/trace`,
      browserLimits
    }).pipe(
      Effect.provide(Layer.mergeAll(
        // Its own UDP sockets on the loopback, so that nothing listens on the machine's network.
        Relay.layer({ udpAddresses: { v4: "127.0.0.1", v6: "::1" } }).pipe(
          Layer.provide(Guard.layer({ allow: ["127.0.0.1", "localhost"] }))
        ),
        LocationDatabase.layer(yield* temporaryFile(maxMindDb([["93.184.216.0/24", berlin]]))),
        Content.layer
      ))
    )
    return { pool, origin }
  })

/** A word quoted for a POSIX shell. */
const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`

/** Whether a page of the Session loads the article. */
const loads = (session: SessionPool.Session, origin: string) =>
  Effect.scoped(Effect.gen(function*() {
    const opened = yield* session.openPage
    yield* Page.navigate(opened, `${origin}/article`, { maxWait })
    return (yield* Page.content(opened)).includes("Rivers of Europe")
  }))

/** The process of the browser on `connection`, its main process: its ID, and its start, read as the browser named it. */
const browserProcess = (connection: Connection.Connection) =>
  Effect.gen(function*() {
    const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo")
    const browser = processInfo.find((info) => info.type === "browser")
    assert.isDefined(browser)
    // Its start, read before anything is awaited after the browser named it, for the check that goes with its signal.
    const id = browser?.id ?? 0
    return { id, started: startOf(id) }
  })

/**
 * Whether the process `processId` still exists. One this process started is
 * gone once it has ended, since Node reaps it.
 */
const running = (processId: number) =>
  Effect.try({ try: () => process.kill(processId, 0), catch: () => "gone" }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false)
  )

/**
 * The network service of the browser whose main process is `browser`: the
 * child of its that `ps` lists with the network service's utility type, its
 * ID and its start, read as `ps` named it. None when there is no such child,
 * as in a browser that runs its network service in its own process.
 */
const networkServiceOf = (browser: number) => {
  const listed = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" })
  for (const line of listed.status === 0 ? listed.stdout.split("\n") : []) {
    const [pid, ppid, ...args] = line.trim().split(/\s+/)
    if (Number(ppid) === browser && args.includes("--utility-sub-type=network.mojom.NetworkService")) {
      const id = Number(pid)
      return { id, started: startOf(id) }
    }
  }
  return undefined
}

/**
 * A proxy on the loopback that resets the connection of every request it
 * gets, as the Relay resets a connection it refuses; with the first line of
 * each request it reset.
 */
const resettingProxy = Effect.gen(function*() {
  const reset: Array<string> = []
  const server = createServer((socket: Socket) => {
    socket.once("data", (chunk: Buffer) => {
      reset.push(chunk.toString("latin1").split("\r\n")[0] ?? "")
      socket.resetAndDestroy()
    })
    socket.on("error", () => socket.destroy())
  })
  const port = yield* listen(server, new Set())
  return { proxyServer: `http://127.0.0.1:${port}`, reset }
})

/**
 * A page in a context of its own of the browser on `connection`, made as
 * the Engine makes a Session's, whose proxy, `proxyServer`, is said to carry
 * UDP, with a Persona where the browser presents Personas: the first of the
 * library's devices.
 */
const pageCarryingUdp = (connection: Connection.Connection, proxyServer: string) =>
  Effect.gen(function*() {
    const [first] = personasHere ? yield* PersonaLibrary.read(personaLibraryFolder) : []
    const persona = first === undefined
      ? undefined
      : PersonaLibrary.complete(first[1].device, "en-US", "light", { unloadBucket: 0, unloadRolloutPercent: 80 })
    const context = yield* BrowserContext.make(connection, {
      proxyServer,
      session: persona === undefined ? { proxyCarriesUdp: true } : { persona, proxyCarriesUdp: true }
    })
    return yield* Page.open(context)
  })

/** Waits until `directory` is gone, as a closed browser's user data directory goes. */
const removed = (directory: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    yield* fileSystem.exists(directory).pipe(
      Effect.filterOrFail((exists) => !exists, () => `${directory} remains`),
      Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 300 })
    )
  })

/**
 * The entries of the browser's `Xrio Sessions` in `directory`, which in Xrio
 * Browser holds the empty file each ended Session leaves. In any other
 * browser it is made here and given such a file, so that removing it is
 * tested there too.
 */
const sessionsLeft = (connection: Connection.Connection, directory: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const sessions = path.join(directory, "Xrio Sessions")
    if (!(yield* isXrioBrowser(connection))) {
      yield* fileSystem.makeDirectory(sessions, { recursive: true })
      yield* fileSystem.writeFileString(path.join(sessions, "ended-session"), "")
    }
    return yield* fileSystem.readDirectory(sessions)
  })

layer(NodeServices.layer, { excludeTestServices: true })("SessionPool's browser limits", (it) => {
  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "replaces a browser that stops answering, within its check's time, and serves the next Sessions",
    () =>
      withLog((logged) =>
        Effect.gen(function*() {
          const checkIntervalMs = 500
          const answerTimeoutMs = 2_000
          const { pool, origin } = yield* makePool({ checkIntervalMs, answerTimeoutMs })
          const stopped = yield* pool.fresh({ os: machine })
          const { connection } = stopped.browserContext
          const directory = yield* browserDirectory(connection)
          const browser = yield* browserProcess(connection)
          const stoppedAt = yield* Clock.currentTimeMillis
          // Stopped, it answers nothing, and only the pool's SIGKILL ends it. Signalled only while it is this
          // process's child with the start read as the browser named it, so that an ID given again, to another of the
          // pool's browsers among others, once the browser ended is not.
          assert.isTrue(
            signalDescendant(browser.id, { ancestor: process.pid, started: browser.started }, "SIGSTOP"),
            "the browser is this process's child of that start"
          )
          yield* removed(directory)
          const found = logged.find((entry) => entry.message === stoppedAnswering)
          assert.isDefined(found)
          // One interval until the check that cannot be answered, and its time,
          // with a second's leeway for a loaded machine.
          assert.isBelow((found?.at ?? Infinity) - stoppedAt, checkIntervalMs + answerTimeoutMs + 1_000)
          const closed = yield* Effect.flip(stopped.openPage)
          assert.strictEqual(closed._tag, "CdpConnectionClosed")
          // It says how long the check waited, its whole wait, not one ask's time.
          const waited = /did not answer in the (\d+) ms its check waited/.exec(
            closed._tag === "CdpConnectionClosed" ? closed.reason : ""
          )
          assert.isAtLeast(Number(waited?.[1] ?? 0), answerTimeoutMs)
          const next = yield* pool.fresh({ os: machine })
          assert.notStrictEqual(next.browserContext.connection, connection)
          assert.isTrue(yield* loads(next, origin))
        })
      )
  )

  // The browser's own process answers every check while its network service,
  // which loads every Session's pages, answers nothing, as when a thread of
  // that service stops serving. Stopped, the service answers nothing, and only
  // the pool's close of the browser ends it.
  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "replaces a browser whose network service stops answering, within its check's time, and serves the next Sessions",
    () =>
      withLog((logged) =>
        Effect.gen(function*() {
          const checkIntervalMs = 500
          const answerTimeoutMs = 2_000
          const { pool, origin } = yield* makePool({ checkIntervalMs, answerTimeoutMs })
          const stopped = yield* pool.fresh({ os: machine })
          const { connection } = stopped.browserContext
          const directory = yield* browserDirectory(connection)
          const browser = yield* browserProcess(connection)
          const network = networkServiceOf(browser.id)
          assert.isDefined(network, "the browser runs its network service in a process of its own")
          const stoppedAt = yield* Clock.currentTimeMillis
          assert.isTrue(
            signalDescendant(network?.id ?? 0, { ancestor: browser.id, started: network?.started }, "SIGSTOP"),
            "the network service is the browser's child of that start"
          )
          yield* removed(directory)
          const found = logged.find((entry) => entry.message === networkServiceStopped)
          assert.isDefined(found)
          // One interval until the check its network service cannot answer,
          // and its time, with a second's leeway for a loaded machine.
          assert.isBelow((found?.at ?? Infinity) - stoppedAt, checkIntervalMs + answerTimeoutMs + 1_000)
          const closed = yield* Effect.flip(stopped.openPage)
          assert.strictEqual(closed._tag, "CdpConnectionClosed")
          assert.match(
            closed._tag === "CdpConnectionClosed" ? closed.reason : "",
            /^The browser's network service did not answer in the \d+ ms its check waited/
          )
          const next = yield* pool.fresh({ os: machine })
          assert.notStrictEqual(next.browserContext.connection, connection)
          assert.isTrue(yield* loads(next, origin))
        })
      )
  )

  // A page's WebRTC UDP goes through its proxy in a connection the browser
  // keeps for it. One the proxy resets, as the Relay resets one it refuses,
  // left a build of Xrio Browser's network service reading that connection's
  // end again and again, so that it loaded no page of any Session while the
  // browser answered every other check. Whether or not the browser does, a
  // Session opened once one check's interval and time have passed loads its
  // page, in the time the page's navigation is given.
  it.effect.skipIf(executablePath === undefined)(
    "serves the next Sessions after a proxy resets a page's WebRTC UDP, once its check's time has passed",
    () =>
      withLog((logged) =>
        Effect.gen(function*() {
          const checkIntervalMs = 500
          const answerTimeoutMs = 2_000
          const { pool, origin } = yield* makePool({ checkIntervalMs, answerTimeoutMs })
          const first = yield* pool.fresh({ os: machine })
          const { connection } = first.browserContext
          // Only Xrio Browser sends a page's WebRTC UDP through its proxy.
          if (!(yield* isXrioBrowser(connection))) return
          const proxy = yield* resettingProxy
          const opened = yield* pageCarryingUdp(connection, proxy.proxyServer)
          yield* opened.send("Runtime.evaluate", {
            expression: "window.peer = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:3478' }] }); "
              + "peer.createDataChannel('probe'); peer.createOffer().then((offer) => peer.setLocalDescription(offer))"
          })
          yield* eventually(() => proxy.reset.some((line) => line.includes("/.well-known/masque/udp/")), "10 seconds")
          // One interval and a check's time for a check to find the network
          // service stuck, if it is, with a second's leeway for a loaded
          // machine: a Session opened then loads its page.
          yield* Effect.sleep(checkIntervalMs + answerTimeoutMs + 1_000)
          const next = yield* pool.fresh({ os: machine })
          assert.isTrue(yield* loads(next, origin))
          // The browser was replaced only if its network service stopped answering.
          assert.strictEqual(
            next.browserContext.connection !== connection,
            logged.some((entry) => entry.message === networkServiceStopped)
          )
        })
      )
  )

  it.effect.skipIf(executablePath === undefined)(
    "closes a browser that sends an event too long to read, failing its Sessions with why, and serves the next Sessions",
    () =>
      withLog((logged) =>
        Effect.gen(function*() {
          const limit = 256 * 1024
          const { pool, origin } = yield* makePool({}, executablePath, Connection.MessageBytes.make(limit))
          const lost = yield* pool.fresh({ os: machine })
          const { connection } = lost.browserContext
          const directory = yield* browserDirectory(connection)
          const opened = yield* lost.openPage
          // Its URL, and so the events that report it, longer than the limit, within Chrome's longest URL.
          const error = yield* Effect.flip(
            Page.navigate(opened, `${origin}/article#${"a".repeat(2 * limit)}`, { maxWait })
          )
          assert.strictEqual(error._tag, "CdpConnectionClosed")
          assert.match(
            error._tag === "CdpConnectionClosed" ? error.reason : "",
            new RegExp(
              `^The browser sent an event \\(.+\\) longer than the ${limit} bytes the connection reads of one`
            )
          )
          // Its connection closed at once, and the pool closed it.
          yield* connection.closed.pipe(Effect.timeout("1 second"))
          yield* removed(directory)
          assert.isTrue(logged.some((entry) => entry.message === connectionClosed))
          assert.strictEqual((yield* Effect.flip(lost.openPage))._tag, "CdpConnectionClosed")
          const next = yield* pool.fresh({ os: machine })
          assert.notStrictEqual(next.browserContext.connection, connection)
          assert.isTrue(yield* loads(next, origin))
        })
      )
  )

  it.effect.skipIf(executablePath === undefined)(
    "gives new Sessions to a replacement once a browser has started its number of Sessions, and closes it once they end",
    () =>
      withLog((logged) =>
        Effect.gen(function*() {
          const { pool, origin } = yield* makePool({ sessionsPerBrowser: 2 })
          const scope = yield* Scope.Scope
          const [firstScope, secondScope] = [yield* Scope.fork(scope), yield* Scope.fork(scope)]
          const first = yield* pool.fresh({ os: machine }).pipe(Scope.provide(firstScope))
          const second = yield* pool.fresh({ os: machine }).pipe(Scope.provide(secondScope))
          const { connection } = first.browserContext
          assert.strictEqual(second.browserContext.connection, connection)
          assert.isTrue(logged.some((entry) => entry.message === replacing))
          const directory = yield* browserDirectory(connection)
          assert.isNotEmpty(yield* sessionsLeft(connection, directory))

          const third = yield* pool.fresh({ os: machine })
          assert.notStrictEqual(third.browserContext.connection, connection)
          // The retired browser's open Sessions go on, one after the other has ended.
          assert.isTrue(yield* loads(first, origin))
          assert.isTrue(yield* loads(second, origin))
          yield* Scope.close(firstScope, Exit.void)
          assert.isTrue(yield* loads(second, origin))
          assert.isTrue(yield* (yield* FileSystem.FileSystem).exists(directory))
          // Its last Session ends: it closes, its user data directory going
          // with whatever its Sessions left there.
          yield* Scope.close(secondScope, Exit.void)
          yield* removed(directory)
          yield* connection.closed.pipe(Effect.timeout("10 seconds"))
          assert.isTrue(yield* loads(third, origin))
        })
      )
  )

  it.effect.skipIf(executablePath === undefined)(
    "gives new Sessions to a replacement once a browser has grown past its memory limit, and closes it once they end",
    () =>
      withLog((logged) =>
        Effect.gen(function*() {
          // Every browser takes more, so each is retired at its first check.
          const { pool, origin } = yield* makePool({ checkIntervalMs: 500, maxMemoryMiB: 1 })
          const scope = yield* Scope.fork(yield* Scope.Scope)
          const open = yield* pool.fresh({ os: machine }).pipe(Scope.provide(scope))
          const { connection } = open.browserContext
          const directory = yield* browserDirectory(connection)
          yield* Effect.sync(() => logged.some((entry) => entry.message === replacing)).pipe(
            Effect.filterOrFail((retired) => retired, () => "not retired"),
            Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 })
          )
          const next = yield* pool.fresh({ os: machine })
          assert.notStrictEqual(next.browserContext.connection, connection)
          assert.isTrue(yield* loads(open, origin))
          yield* Scope.close(scope, Exit.void)
          yield* removed(directory)
          assert.isTrue(yield* loads(next, origin))
        })
      )
  )

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "lets a Session that waits for a replacement's launch give up without waiting for the launch to stop",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* folderForWrapper(executablePath ?? "")
        const wrapper = path.join(directory, "browser")
        const slow = path.join(directory, "slow")
        const launched = path.join(directory, "launched")
        // Without `slow`, the wrapper is the browser. While `slow` exists, it
        // is a launch that never starts the browser: it writes its process id
        // to `launched` and sleeps, ignoring the signal to stop, so that
        // within the test only the pool's SIGKILL ends it. A launch's process
        // that outlives that signal does the same, such as a browser slow to
        // shut down, or a process left a zombie under a PID 1 that reaps no
        // orphans. It starts no other process, and however the test ends, the
        // wrapper is gone within a minute, as when a cancelled run stops the
        // tests before the pool could kill it.
        yield* fileSystem.writeFileString(
          wrapper,
          [
            "#!/bin/sh",
            `if [ -e ${quote(slow)} ]; then`,
            "  trap '' TERM",
            `  echo $$ > ${quote(launched)}`,
            "  exec sleep 60",
            "fi",
            `exec ${quote(executablePath ?? "")} "$@"`,
            ""
          ].join("\n")
        )
        yield* fileSystem.chmod(wrapper, 0o755)
        const { pool, origin } = yield* makePool({ sessionsPerBrowser: 1 }, wrapper)
        // It retires its browser, which closes as it ends.
        yield* Effect.scoped(pool.fresh({ os: machine }))
        yield* fileSystem.writeFileString(slow, "")
        const waiting = yield* Effect.scoped(pool.fresh({ os: machine })).pipe(Effect.forkChild)
        const wrapperProcessId = yield* fileSystem.readFileString(launched).pipe(
          Effect.map((written) => Number(written.trim())),
          Effect.filterOrFail((processId) => processId > 0, () => "not launched yet"),
          Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 600 })
        )
        // The Session gives up, as when its Fetch runs out of time.
        yield* Fiber.interrupt(waiting)
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(waiting)))
        // While the launch it gave up on still runs, which it did not wait for.
        assert.isTrue(yield* running(wrapperProcessId))
        // The pool still stops it.
        yield* running(wrapperProcessId).pipe(
          Effect.filterOrFail((alive) => !alive, () => "the launch still runs"),
          Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 150 })
        )
        yield* fileSystem.remove(slow)
        assert.isTrue(yield* loads(yield* pool.fresh({ os: machine }), origin))
      })
  )
})

const request = Schema.decodeUnknownEffect(FetchRequest)

/**
 * An Engine on the browser under test, with `browserLimits`, whose Guard
 * opens loopback, where `origin` stands in for the echo endpoint and for
 * sites, and whose requests in `auto` load in headless.
 */
const engineOn = (origin: string, browserLimits: BrowserLimitsSettings) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    return Engine.layer({
      browser: {
        executablePath: executablePath ?? "",
        screen: { width: 1920, height: 1080 },
        environment: Browser.environmentFrom(process.env)
      },
      locationDatabase: yield* temporaryFile(maxMindDb([["93.184.216.0/24", berlin]])),
      stateDirectory: yield* fileSystem.makeTempDirectoryScoped(),
      echoEndpoint: `${origin}/trace`,
      allow: ["127.0.0.1", "localhost"],
      siteLimits: { maxInFlight: 1_000, intervalMs: 0, backoffMs: 0, maxBackoffMs: 0 },
      // No request in auto probes http, so that each loads in headless, as these tests read it.
      playbooks: { probeShare: 0 },
      browserLimits
    })
  })

/**
 * Stops the network service of the browser `pool` gives Sessions to now
 * (SIGSTOP), which then answers nothing while the browser answers.
 */
const stopNetworkService = (pool: SessionPool.SessionPool["Service"]) =>
  Effect.gen(function*() {
    const { connection } = (yield* pool.fresh({ os: machine })).browserContext
    const browser = yield* browserProcess(connection)
    const network = networkServiceOf(browser.id)
    assert.isDefined(network, "the browser runs its network service in a process of its own")
    assert.isTrue(
      signalDescendant(network?.id ?? 0, { ancestor: browser.id, started: network?.started }, "SIGSTOP"),
      "the network service is the browser's child of that start"
    )
  })

/** The error of a request the Engine could not serve for its browser's stopped network service. */
const stalled =
  /^The Engine's browser stopped loading pages, whatever their site: The browser's network service did not answer in the \d+ ms its check waited\. It is replaced/

/** How many attempts `host`'s Playbook has in headless, a moment after the last request, which its recording follows. */
const headlessAttempts = (host: string) =>
  Effect.gen(function*() {
    yield* Effect.sleep("500 millis")
    const playbooks = yield* Playbook.Playbooks
    const hostSite = Site.ofHost(host)
    assert.isDefined(hostSite)
    return hostSite === undefined ? 0 : (yield* playbooks.show(hostSite)).modes.headless?.attempts ?? 0
  })

/** Ten results on example.com, as a results page shows them. */
const tenResults = Array.from({ length: 10 }, (_, index) => ({
  title: `River ${index + 1}`,
  url: `https://example.com/rivers/${index + 1}`,
  snippet: `About rivers, ${index + 1}.`
}))

/** A Fetch of `url` within `timeoutMs`, by the Engine's Fetcher. */
const fetchWithin = (url: string, timeoutMs: number) =>
  Effect.gen(function*() {
    const fetcher = yield* Fetcher.Fetcher
    return yield* fetcher.fetch(yield* request({ url, timeoutMs }))
  })

layer(NodeServices.layer, { excludeTestServices: true })("The Engine's browser limits", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "fails no Fetch when every Session's browser is replaced once it has started one",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const replaced: Array<string> = []
        const logger = Logger.make((options) => {
          if (String(options.message) === replacing) replaced.push(String(options.message))
        })
        const engine = yield* engineOn(origin, { sessionsPerBrowser: 1 })
        const results = yield* Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const fetch = Effect.flatMap(request({ url: `${origin}/article` }), (decoded) => fetcher.fetch(decoded))
          return yield* Effect.all(Array.from({ length: 6 }, () => fetch), { concurrency: 3 })
        }).pipe(Effect.provide(Layer.mergeAll(engine, Logger.layer([logger]))))
        for (const result of results) assert.include(result.data.markdown ?? "", "Rivers of Europe")
        assert.strictEqual(replaced.length, 6)
      })
  )

  // A network service that stops serving gives every Session's page the
  // silence of a site that does not answer, which only its own answer tells
  // apart. The periodic check is far off, so that the Fetch alone finds it.
  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "fails overlapping Fetches of two Sites whose network service stopped with the Engine's own error, within their time and the recheck, counts neither in a Playbook, and serves the next on a new browser",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const elsewhere = origin.replace("127.0.0.1", "localhost")
        const engine = yield* engineOn(origin, { checkIntervalMs: 600_000 })
        yield* Effect.gen(function*() {
          const pool = yield* SessionPool.SessionPool
          assert.include((yield* fetchWithin(`${origin}/article`, 10_000)).data.markdown ?? "", "Rivers of Europe")
          assert.strictEqual(yield* headlessAttempts("127.0.0.1"), 1)
          yield* stopNetworkService(pool)
          const timeoutMs = 5_000
          const startedAt = yield* Clock.currentTimeMillis
          // Both reach their pages' end together, so both ask the network service while one ask is under way.
          const failures = yield* Effect.all(
            [`${origin}/article`, `${elsewhere}/article`].map((url) => Effect.flip(fetchWithin(url, timeoutMs))),
            { concurrency: "unbounded" }
          )
          const tookMs = (yield* Clock.currentTimeMillis) - startedAt
          for (const failed of failures) {
            assert.strictEqual(failed._tag, "Internal")
            assert.match(failed._tag === "Internal" ? failed.message : "", stalled)
          }
          // Their own time and the recheck's, with a second's leeway for a loaded machine.
          assert.isBelow(tookMs, timeoutMs + Duration.toMillis(networkServiceRecheck) + 1_000)
          assert.strictEqual((yield* pool.lastBrowserCheck)?.result, "networkServiceUnanswered")
          // The stall was the Engine's: neither Site's Playbook counts it.
          assert.strictEqual(yield* headlessAttempts("127.0.0.1"), 1)
          assert.strictEqual(yield* headlessAttempts("localhost"), 0)
          assert.include((yield* fetchWithin(`${origin}/article`, 10_000)).data.markdown ?? "", "Rivers of Europe")
        }).pipe(Effect.provide(engine))
      })
  )

  // A Search's results page whose Fetch asks the network service only once its
  // own time has run out: a page that starts late in the Search is given the
  // least time a Fetch takes, which the Search's deadline cuts short before
  // the Fetch asks, so the Search asks itself, of the headless browsers its
  // pages run in, and of no headed one.
  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "fails a Search whose browser's network service stopped before a late page with the Engine's own error, within its time and the recheck, and finds no stall in the headed browsers",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const engine = yield* engineOn(origin, { checkIntervalMs: 600_000 })
        yield* Effect.gen(function*() {
          const pool = yield* SessionPool.SessionPool
          const fetcher = yield* Fetcher.Fetcher
          const timeoutMs = 5_000
          let asked = 0
          // The first results page answers 4.5 seconds in, with a page of 10
          // results and a next one; every later one is fetched from the local
          // site, whose pages the stopped service loads none of.
          const searcher = yield* Searcher.make(
            (fetched, options) => {
              asked++
              if (asked > 1) {
                return fetcher.fetch(
                  Schema.decodeSync(FetchRequest)({
                    ...Schema.encodeSync(FetchRequest)(fetched),
                    url: `${origin}/article`
                  }),
                  options
                )
              }
              return Effect.as(Effect.sleep("4500 millis"), {
                data: { url: fetched.url, rawHtml: bingPage({ results: tenResults, next: true }) },
                meta: {
                  requestId: "first page",
                  status: 200,
                  verdict: "ok" as const,
                  mode: fetched.mode === "http" ? "http" as const : "headless" as const,
                  session: { id: "first page's Session", os: machine },
                  cached: false,
                  attempts: 1,
                  timingsMs: { total: 4_500 },
                  cost: { bytes: 1_000, browserMs: 10, price: 0 }
                }
              })
            },
            {},
            pool.checkNetworkServiceOf
          )
          yield* stopNetworkService(pool)
          const since = yield* Monotonic.now
          const startedAt = yield* Clock.currentTimeMillis
          const failed = yield* Effect.flip(
            searcher.search(new SearchRequest({ query: "rivers", backend: "bing", limit: 20, timeoutMs }))
          )
          const tookMs = (yield* Clock.currentTimeMillis) - startedAt
          assert.isAbove(asked, 1, "a page came after the first")
          assert.strictEqual(failed._tag, "Internal")
          assert.match(failed._tag === "Internal" ? failed.message : "", stalled)
          assert.isBelow(tookMs, timeoutMs + Duration.toMillis(networkServiceRecheck) + 1_000)
          // The stall was the headless browser's: the headed ones had none.
          assert.isUndefined(yield* pool.checkNetworkServiceOf({ headed: true, since }))
          assert.match(
            (yield* pool.checkNetworkServiceOf({ headed: false, since })) ?? "",
            /network service did not answer/
          )
          assert.include((yield* fetchWithin(`${origin}/article`, 10_000)).data.markdown ?? "", "Rivers of Europe")
        }).pipe(Effect.provide(engine))
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "keeps a page no site answers the site's timeout while the browser's network service answers",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        // Takes each connection and answers nothing on it.
        const silent = yield* listen(createServer(() => {}), new Set())
        const engine = yield* engineOn(origin, { checkIntervalMs: 600_000 })
        yield* Effect.gen(function*() {
          const pool = yield* SessionPool.SessionPool
          const failed = yield* Effect.flip(fetchWithin(`http://127.0.0.1:${silent}/`, 5_000))
          assert.strictEqual(failed._tag, "Timeout")
          assert.match(failed._tag === "Timeout" ? failed.message : "", /did not answer in time$/)
          assert.strictEqual((yield* pool.lastBrowserCheck)?.result, "answered")
          // The site's silence counts in its Playbook, as ever.
          assert.strictEqual(yield* headlessAttempts("127.0.0.1"), 1)
        }).pipe(Effect.provide(engine))
      })
  )
})
