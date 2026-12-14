// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { Browser, type Connection, type Page } from "@xrio-ai/driver"
import { Duration, Effect, FileSystem, Option, type PlatformError, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { createHash, createPublicKey } from "node:crypto"
import { createSocket } from "node:dgram"
import { promises as dns } from "node:dns"
import { readFileSync } from "node:fs"
import { createServer, type Server } from "node:https"
import type { Server as NetServer, Socket } from "node:net"
import { sendExecutable } from "../Executable.ts"
import { imageOnlyPdf } from "../ImageOnlyPdf.ts"
import { removeProfile } from "../parity/Launch.ts"
import { start } from "../reference/Browsers.ts"
import { endsOf, key as connectionKey } from "../reference/Connection.ts"
import { canonicalAddress, interfaceAddressList } from "./Addresses.ts"

/** A fixture the leak tests stand up could not start. */
export class LeakSetupError extends Schema.TaggedError<LeakSetupError>()("LeakSetupError", {
  message: Schema.String
}) {}

/**
 * The addresses of the test's servers, by role: on Linux, those `network.sh`
 * gives the namespace; elsewhere, the loopback's own, each server on a port
 * of its own, since giving the loopback more addresses would change the
 * machine's network settings.
 */
export const addresses = process.platform !== "linux"
  ? {
    /**
     * The exit's source addresses, the loopback's, which every local client
     * connects from too: no check can tell the exit by its address there.
     */
    exit: { v4: "127.0.0.1", v6: "::1" },
    echo: { v4: "127.0.0.1", v6: "::1" },
    stun: { v4: "127.0.0.1", v6: "::1" }
  } as const
  : {
    /** The exit's own source addresses, which only the upstream proxy connects from. */
    exit: { v4: "127.0.0.3", v6: "2001:db8:e::1" },
    echo: { v4: "127.0.0.4", v6: "2001:db8:f::4" },
    stun: { v4: "127.0.0.5", v6: "2001:db8:f::5" }
  } as const

/** The interfaces whose addresses are not the machine's: the exit's and the targets'. */
const notTheMachine = new Set(["exit0", "far0"])

/**
 * Every address the machine has in the namespace, but the exit's and the
 * targets': loopback, `leak0`'s and the resolvers', which no page may learn.
 * Each as `canonicalAddress` writes it, as `addressesIn` gives what a page
 * read.
 */
export const machineAddresses = (): ReadonlySet<string> =>
  new Set(
    interfaceAddressList().filter(({ name }) => !notTheMachine.has(name)).map(({ address }) =>
      canonicalAddress(address)
    )
  )

/**
 * The lines of an SDP that can carry the machine's addresses: its candidates
 * and connection lines. Not its origin line, where WebRTC writes a fixed
 * 127.0.0.1 in every offer.
 */
export const addressLines = (sdp: string) =>
  sdp.split(/\r?\n/).filter((line) => line.startsWith("a=candidate:") || line.startsWith("c="))

/**
 * The name a leak test looks up itself, so that the machine's witnesses are
 * seen to read a lookup: on Linux the namespace's resolvers must record it,
 * and on macOS the system log must name the test's own lookup of it.
 */
export const controlName = "control.leak.test"

/**
 * What the tests type into a page's spell-checked field. The space at the
 * end finishes the last word, which is what makes Chromium check spelling.
 */
export const typed = "hello wrold "

/** How a test's browser is started, where it differs from the Engine's launch. */
export interface Launch {
  /** The echo server's certificate's pin, by which the browser trusts that certificate and no other. */
  readonly pin: string
  /** The Engine's, `disable_non_proxied_udp`, by default. */
  readonly webRtcPolicy?: Browser.WebRtcPolicy
  /** The driver's by default. */
  readonly settings?: Browser.RequestSettings
  /** Switches to add, such as `--log-net-log`. */
  readonly switches?: ReadonlyArray<string>
  /** Switches of the driver's to leave out, each of which it must give. */
  readonly droppedSwitches?: ReadonlyArray<string>
}

/** A browser `startAsTheEngine` started, as `start` gives it, with its user data directory. */
export interface Started {
  readonly connection: Connection.Connection
  /** As `Browser.getVersion` names its product, without the name. */
  readonly version: string
  readonly pid: number
  readonly exitCode: Effect.Effect<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>
  /** The temporary user data directory it was started with, which goes with the scope. */
  readonly userDataDir: string
}

/**
 * Starts the build of Xrio Browser that `XRIO_BROWSER_PATH` names as the
 * Engine starts it, but for what `launch` changes: headless, with the
 * driver's switches and request settings, the files it writes into a new
 * user data directory, and the Engine's WebRTC policy, in a temporary
 * profile that goes with the scope. Returns what `start` does, with that
 * directory. `spawned` runs with the browser's process ID as `start` runs
 * it, as soon as the process exists.
 */
export const startAsTheEngine = Effect.fn("Fixtures.startAsTheEngine")(function*<E = never, R = never>(
  launch: Launch,
  spawned?: (pid: number) => Effect.Effect<void, E, R>
) {
  const executablePath = process.env["XRIO_BROWSER_PATH"]
  assert.isDefined(executablePath, "XRIO_BROWSER_PATH names the build of Xrio Browser to test")
  const options: Browser.LaunchOptions = {
    executablePath,
    headless: true,
    screen: { width: 1920, height: 1080 },
    webRtcPolicy: launch.webRtcPolicy ?? "disable_non_proxied_udp",
    environment: Browser.environmentFrom(process.env)
  }
  // Removed once the browser has exited, as the parity launcher removes a
  // profile: the close only asks the browser to close, and on Windows its
  // files stay held until it exits, which took a browser 32 s on a hosted
  // runner, and a file it wrote as it closed can still be held a moment after.
  let exited: Effect.Effect<unknown, unknown> = Effect.void
  const userDataDir = yield* Effect.acquireRelease(
    (yield* FileSystem.FileSystem).makeTempDirectory({ prefix: "xrio-leaks-" }),
    (directory) =>
      Effect.ignore(Effect.timeout(Effect.suspend(() => exited), exitBound)).pipe(
        Effect.andThen(Effect.orDie(removeProfile(directory)))
      )
  )
  yield* Browser.prepareUserDataDir(userDataDir)
  const driverSwitches = Browser.switches(options, userDataDir)
  const dropped = launch.droppedSwitches ?? []
  // A switch to leave out that the driver does not give would leave the
  // browser as the Engine starts it, and its control would test nothing.
  const unknown = dropped.filter((argument) => !driverSwitches.includes(argument))
  if (unknown.length > 0) {
    return yield* new LeakSetupError({ message: `The driver gives none of these switches: ${unknown.join(" ")}` })
  }
  const started: Started = {
    ...(yield* start(
      executablePath,
      [
        ...(launch.switches ?? []),
        `--ignore-certificate-errors-spki-list=${launch.pin}`,
        ...Browser.requestSwitches(launch.settings ?? Browser.requestSettings),
        ...driverSwitches.filter((argument) => !dropped.includes(argument))
      ],
      options.environment,
      spawned
    )),
    userDataDir
  }
  exited = started.exitCode
  return started
})

/**
 * Listens with `server` on `address`, at a port the system picks, until the
 * scope closes, then ends its connections and closes it. `name` names it in
 * a failure. Any server of `node:net`, `node:tls` or `node:https` will do.
 */
export const listenOn = Effect.fn("Fixtures.listenOn")(function*(server: NetServer, address: string, name: string) {
  const sockets = new Set<Socket>()
  const track = (socket: Socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  }
  return yield* Effect.acquireRelease(
    Effect.callback<number, LeakSetupError>((resume) => {
      server.on("connection", track)
      server.once("error", (error) => resume(Effect.fail(new LeakSetupError({ message: `${name}: ${error.message}` }))))
      server.listen(0, address, () => {
        const bound = server.address()
        resume(
          bound === null || typeof bound === "string"
            ? Effect.fail(new LeakSetupError({ message: `${name} has no port` }))
            : Effect.succeed(bound.port)
        )
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resume(Effect.void))
      })
  )
})

/** Runs `expression` in `page`, awaiting it, and gives its value, failing with the page's exception if it threw. */
export const evaluate = Effect.fn("Fixtures.evaluate")(
  function*(page: Page.Page, expression: string, userGesture: boolean = false) {
    const evaluation = yield* page.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture
    })
    assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
    return evaluation.result.value
  }
)

/** How long `readUntil` and `until` wait for what they read to hold. */
const untilBound = Duration.seconds(10)

/**
 * How long a browser gets to exit once it is asked to close. On a hosted
 * Windows runner's two processors, with the phone-home case's three browsers
 * and the machine's witnesses running, one took 32 seconds.
 */
export const exitBound = Duration.seconds(60)

/**
 * Reads `ready` every 100 milliseconds until it gives true, for at most
 * `bound`, `untilBound` unless given, and says whether it did. It does not
 * fail on its own, so that the checks after it say what was missing.
 */
export const readUntil = Effect.fn("Fixtures.readUntil")(
  function*<E, R>(ready: Effect.Effect<boolean, E, R>, bound: Duration.Input = untilBound) {
    return yield* Effect.sleep("100 millis").pipe(
      Effect.andThen(ready),
      Effect.repeat({ until: (done) => done }),
      Effect.timeoutOption(bound),
      Effect.map(Option.isSome)
    )
  }
)

/**
 * Waits until `ready` gives true, for at most `bound`, `untilBound` unless
 * given, and fails naming `what` should it not. The parity tests give their
 * own bound for an event that should come.
 */
export const until = Effect.fn("Fixtures.until")(
  function*<E = never, R = never>(
    ready: (() => boolean) | Effect.Effect<boolean, E, R>,
    what: string,
    bound: Duration.Input = untilBound
  ) {
    const read = typeof ready === "function" ? Effect.sync(ready) : ready
    if (!(yield* readUntil(read, bound))) {
      assert.fail(`Not within ${Duration.format(Duration.fromInputUnsafe(bound))}: ${what}`)
    }
  }
)

const Query = Schema.Struct({ name: Schema.NullOr(Schema.String) })

/** Every query the namespace's resolvers recorded, from the log `network.sh` names. */
export const resolverQueries = () => {
  const log = process.env["XRIO_LEAK_DNS_LOG"]
  assert.isDefined(log, "The leak tests run in tests/leaks/network.sh, which names the DNS log")
  return readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("{"))
    .map((line) => Schema.decodeUnknownSync(Query)(JSON.parse(line)))
}

/**
 * Resolves `name` as the machine does and fails unless the namespace's
 * resolvers recorded it: they must be listening, or no query could ever show.
 */
export const resolversListen = Effect.fn("Fixtures.resolversListen")(function*(name: string) {
  yield* Effect.promise(() => new dns.Resolver().resolve4(name).catch(() => undefined))
  assert.isTrue(resolverQueries().some((query) => query.name === name), "The resolvers did not see the control query")
})

/**
 * The search domains a resolver configuration names, in the text of
 * `/etc/resolv.conf`: those of its `search` and `domain` lines, which the
 * machine's resolver appends to a name it cannot resolve as it is.
 */
export const searchDomainsIn = (configuration: string): ReadonlyArray<string> =>
  configuration.split("\n").flatMap((line) => {
    const [keyword, ...domains] = line.trim().split(/\s+/)
    return keyword === "search" || keyword === "domain" ? domains : []
  })

/**
 * The machine's search domains, from its `/etc/resolv.conf`; none on
 * Windows, which has no such file, and whose witnesses take a name with any
 * search domain appended as the name.
 */
export const searchDomains = () =>
  process.platform === "win32" ? [] : searchDomainsIn(readFileSync("/etc/resolv.conf", "utf8"))

/**
 * The resolvers a resolver configuration names, in the text of
 * `/etc/resolv.conf`: the address of each `nameserver` line, each of which
 * `network.sh` gives the namespace and listens on.
 */
export const nameserversIn = (configuration: string): ReadonlyArray<string> =>
  configuration.split("\n").flatMap((line) => {
    const [keyword, address] = line.trim().split(/\s+/)
    return keyword === "nameserver" && address !== undefined ? [address] : []
  })

/**
 * The machine's resolvers, from its `/etc/resolv.conf`, or on Windows, which
 * has no such file, those Node reads from its network adapters, which
 * Chromium reads too.
 */
export const nameservers = () =>
  process.platform === "win32" ? dns.getServers() : nameserversIn(readFileSync("/etc/resolv.conf", "utf8"))

/**
 * `name` with any of `domains` at its end written as `<search domain>`, the
 * longest that matches, for a failure's message: the machine's search
 * domains name its network, which a public log should not.
 */
export const withoutSearchDomains = (name: string, domains: ReadonlyArray<string>) => {
  const suffix = domains.map((domain) => `.${domain.toLowerCase().replace(/\.$/, "")}`)
    .filter((candidate) => name.toLowerCase().endsWith(candidate))
    .reduce((longest, candidate) => candidate.length > longest.length ? candidate : longest, "")
  return suffix === "" ? name : `${name.slice(0, -suffix.length)}.<search domain>`
}

/** Each name's number of queries, for a failure's message, with the machine's search domains as `withoutSearchDomains` writes them. */
export const counts = (
  queries: ReadonlyArray<{ readonly name: string | null }>,
  domains: ReadonlyArray<string> = searchDomains()
) => {
  const byName = new Map<string, number>()
  for (const { name } of queries) {
    const shown = name === null ? "?" : withoutSearchDomains(name, domains)
    byName.set(shown, (byName.get(shown) ?? 0) + 1)
  }
  return JSON.stringify([...byName])
}

/** A request the echo server answered: the Session that asked, how it addressed the server, and from where. */
export interface EchoRequest {
  readonly session: string | null
  readonly path: string
  /** `name`, `v4` or `v6`, for the echo requests. */
  readonly via: string | null
  /** The request's `Sec-Purpose`, such as `prefetch`. */
  readonly purpose: string | null
  readonly peer: string
  /**
   * Whether its connection was one of the exit's own onward connections,
   * among those `serveEcho`'s `exit` lists while they are open; false
   * without an exit. Where every local client connects from the exit's
   * address, as on macOS, its address cannot tell.
   */
  readonly throughExit: boolean
}

/** An exit whose onward connections the echo server tells apart: those open now, each as `Connection.key` writes its ends. */
export interface ExitConnections {
  readonly outbound: ReadonlySet<string>
}

/**
 * A certificate made for this run alone with `openssl`, for every name under
 * `leak.test`, `other.test` and `example.com` and the echo server's two
 * addresses, and the base64 SHA-256 of its SubjectPublicKeyInfo, which the
 * browsers trust it by through `--ignore-certificate-errors-spki-list`: no
 * trust store changes.
 */
export const makeCertificate = Effect.fn("Fixtures.makeCertificate")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-leaks-tls-" })
  const exitCode = yield* spawner.spawn(
    ChildProcess.make("openssl", [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      `${directory}/key.pem`,
      "-out",
      `${directory}/cert.pem`,
      "-days",
      "1",
      "-subj",
      "/CN=leak.test",
      "-addext",
      `subjectAltName=DNS:*.leak.test,DNS:*.other.test,DNS:*.example.com,IP:${addresses.echo.v4},IP:${addresses.echo.v6}`
    ], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  ).pipe(Effect.flatMap((handle) => handle.exitCode), Effect.scoped)
  if (exitCode !== 0) {
    return yield* new LeakSetupError({ message: `openssl could not make a certificate: it exited with ${exitCode}` })
  }
  const key = Buffer.from(yield* fileSystem.readFile(`${directory}/key.pem`))
  const cert = Buffer.from(yield* fileSystem.readFile(`${directory}/cert.pem`))
  const spki = createPublicKey(cert).export({ type: "spki", format: "der" })
  return { key, cert, pin: createHash("sha256").update(spki).digest("base64") }
}, Effect.scoped)

/**
 * Sixteen seconds of silence as a WAV file, 8 kHz, 8-bit and mono: longer
 * than the 15 seconds below which Chromium asks for no Remote Playback
 * availability.
 */
const silence = (() => {
  const data = Buffer.alloc(8000 * 16, 0x80)
  const header = Buffer.alloc(44)
  header.write("RIFF", 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write("WAVEfmt ", 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(8000, 24)
  header.writeUInt32LE(8000, 28)
  header.writeUInt16LE(1, 32)
  header.writeUInt16LE(8, 34)
  header.write("data", 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
})()

/** The leak page for a Session, served on the echo server's `port`, by name or by address alone. */
export type LeakPage = (port: number, session: string, names: boolean) => string

/**
 * Serves the echo server on port `port` of `address`, or a free one: it
 * records each request's peer address, whether its connection is one of
 * `exit`'s, and its `session` and `via` query parameters, and answers
 * `/page` with the leak page, `/silence.wav` with sixteen seconds of
 * silence, `/setup.exe` with an executable as a file to save, `/image.pdf`
 * with a PDF whose page holds only an image, and anything else with the
 * peer.
 */
const serveOn = (
  address: string,
  port: number,
  requests: Array<EchoRequest>,
  page: LeakPage,
  certificate: { readonly key: Buffer; readonly cert: Buffer },
  exit: ExitConnections | undefined
) =>
  Effect.acquireRelease(
    Effect.callback<Server, LeakSetupError>((resume) => {
      const server = createServer(certificate, (request, response) => {
        const url = new URL(request.url ?? "/", "http://echo")
        const session = url.searchParams.get("session")
        const peer = (request.socket.remoteAddress ?? "").replace(/^::ffff:/, "")
        const purpose = request.headers["sec-purpose"]?.toString() ?? null
        // Read while the connection is open, when its ends name it alone.
        const throughExit = exit?.outbound.has(connectionKey(endsOf(request.socket, "server"))) ?? false
        requests.push({ session, path: url.pathname, via: url.searchParams.get("via"), purpose, peer, throughExit })
        if (url.pathname === "/page" && session !== null) {
          response.setHeader("content-type", "text/html")
          response.end(page(request.socket.localPort ?? 0, session, url.searchParams.get("names") !== "0"))
          return
        }
        if (url.pathname === "/silence.wav") {
          response.setHeader("content-type", "audio/wav")
          response.end(silence)
          return
        }
        if (url.pathname === "/setup.exe") {
          sendExecutable(response)
          return
        }
        if (url.pathname === "/image.pdf") {
          response.setHeader("content-type", "application/pdf")
          response.end(imageOnlyPdf())
          return
        }
        response.setHeader("access-control-allow-origin", "*")
        response.end(peer)
      })
      server.once("error", (error) =>
        resume(Effect.fail(new LeakSetupError({ message: `The echo server: ${error.message}` }))))
      server.listen(port, address, () =>
        resume(Effect.succeed(server)))
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections()
        server.close(() => resume(Effect.void))
      })
  )

/**
 * The echo server over HTTPS on both of its addresses, on one port number,
 * while the scope is open, with the pin its certificate is trusted by. With
 * `exit`, each request records whether it came through that exit.
 */
export const serveEcho = Effect.fn("Fixtures.serveEcho")(function*(page: LeakPage, exit?: ExitConnections) {
  const requests: Array<EchoRequest> = []
  const certificate = yield* makeCertificate()
  const v4 = yield* serveOn(addresses.echo.v4, 0, requests, page, certificate, exit)
  const address = v4.address()
  if (address === null || typeof address === "string") {
    return yield* new LeakSetupError({ message: "The echo server has no port" })
  }
  yield* serveOn(addresses.echo.v6, address.port, requests, page, certificate, exit)
  return { port: address.port, requests, pin: certificate.pin }
})

/** The STUN server on UDP port 3478 of both of its addresses, counting packets per address. */
export const serveStun = Effect.fn("Fixtures.serveStun")(function*() {
  const packets = { v4: 0, v6: 0 }
  for (const family of ["v4", "v6"] as const) {
    yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createSocket>, LeakSetupError>((resume) => {
        const socket = createSocket(family === "v4" ? "udp4" : "udp6")
        socket.on("message", () => packets[family]++)
        socket.once(
          "error",
          (error) => resume(Effect.fail(new LeakSetupError({ message: `The STUN server: ${error.message}` })))
        )
        socket.bind(3478, addresses.stun[family], () => resume(Effect.succeed(socket)))
      }),
      (socket) =>
        Effect.callback<void>((resume) => {
          socket.close(() => resume(Effect.void))
        })
    )
  }
  return packets
})
