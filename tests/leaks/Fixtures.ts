// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { createHash, createPublicKey } from "node:crypto"
import { createSocket } from "node:dgram"
import { createServer, type Server } from "node:https"
import { networkInterfaces } from "node:os"

/** A fixture the leak tests stand up could not start. */
export class LeakSetupError extends Schema.TaggedError<LeakSetupError>()("LeakSetupError", {
  message: Schema.String
}) {}

/** The addresses `network.sh` gives the namespace, by role. */
export const addresses = {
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
 */
export const machineAddresses = (): ReadonlySet<string> => {
  const found = new Set<string>()
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (notTheMachine.has(name)) continue
    for (const entry of entries ?? []) found.add(entry.address.toLowerCase())
  }
  return found
}

/**
 * The lines of an SDP that can carry the machine's addresses: its candidates
 * and connection lines. Not its origin line, where WebRTC writes a fixed
 * 127.0.0.1 in every offer.
 */
export const addressLines = (sdp: string) =>
  sdp.split(/\r?\n/).filter((line) => line.startsWith("a=candidate:") || line.startsWith("c="))

/** Every IPv4 and IPv6 address written in `text`, such as a candidate or an SDP line. */
export const addressesIn = (text: string): ReadonlyArray<string> => [
  ...Array.from(text.matchAll(/(?<![\w.:])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/g), (match) => match[0]),
  ...Array.from(
    text.matchAll(/(?<![\w:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/gi),
    (match) => match[0].toLowerCase()
  ).filter((candidate) => candidate.includes("::") || candidate.split(":").length === 8)
]

/** A request the echo server answered: the Session that asked, how it addressed the server, and from where. */
export interface EchoRequest {
  readonly session: string | null
  readonly path: string
  /** `name`, `v4` or `v6`, for the echo requests. */
  readonly via: string | null
  /** The request's `Sec-Purpose`, such as `prefetch`. */
  readonly purpose: string | null
  readonly peer: string
}

/**
 * A certificate made for this run alone with `openssl`, for every name under
 * `leak.test` and `other.test` and the echo server's two addresses, and the base64 SHA-256 of
 * its SubjectPublicKeyInfo, which the browsers trust it by through
 * `--ignore-certificate-errors-spki-list`: no trust store changes.
 */
const makeCertificate = Effect.fn("Fixtures.makeCertificate")(function*() {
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
      `subjectAltName=DNS:*.leak.test,DNS:*.other.test,IP:${addresses.echo.v4},IP:${addresses.echo.v6}`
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

/** The leak page for a Session, served on the echo server's `port`, by name or by address alone. */
export type LeakPage = (port: number, session: string, names: boolean) => string

/**
 * Serves the echo server on port `port` of `address`, or a free one: it
 * records each request's peer address and its `session` and `via` query
 * parameters, and answers `/page` with the leak page and anything else with
 * the peer.
 */
const serveOn = (
  address: string,
  port: number,
  requests: Array<EchoRequest>,
  page: LeakPage,
  certificate: { readonly key: Buffer; readonly cert: Buffer }
) =>
  Effect.acquireRelease(
    Effect.callback<Server, LeakSetupError>((resume) => {
      const server = createServer(certificate, (request, response) => {
        const url = new URL(request.url ?? "/", "http://echo")
        const session = url.searchParams.get("session")
        const peer = (request.socket.remoteAddress ?? "").replace(/^::ffff:/, "")
        const purpose = request.headers["sec-purpose"]?.toString() ?? null
        requests.push({ session, path: url.pathname, via: url.searchParams.get("via"), purpose, peer })
        if (url.pathname === "/page" && session !== null) {
          response.setHeader("content-type", "text/html")
          response.end(page(request.socket.localPort ?? 0, session, url.searchParams.get("names") !== "0"))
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
 * while the scope is open, with the pin its certificate is trusted by.
 */
export const serveEcho = Effect.fn("Fixtures.serveEcho")(function*(page: LeakPage) {
  const requests: Array<EchoRequest> = []
  const certificate = yield* makeCertificate()
  const v4 = yield* serveOn(addresses.echo.v4, 0, requests, page, certificate)
  const address = v4.address()
  if (address === null || typeof address === "string") {
    return yield* new LeakSetupError({ message: "The echo server has no port" })
  }
  yield* serveOn(addresses.echo.v6, address.port, requests, page, certificate)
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
