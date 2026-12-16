// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { type Duration, Effect, FileSystem, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { createHash, createPublicKey } from "node:crypto"
import { createSocket as createUdpSocket } from "node:dgram"
import {
  Agent,
  type ClientRequest,
  createServer as createHttpServer,
  type IncomingMessage,
  request,
  type ServerResponse
} from "node:http"
import {
  createSecureServer,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
  type ServerHttp2Stream
} from "node:http2"
import { createServer as createHttpsServer } from "node:https"
import { connect, createServer, isIP, type Server, type Socket } from "node:net"
import { performance } from "node:perf_hooks"
import { createServer as createTlsServer, TLSSocket } from "node:tls"
import * as ConnectUdp from "../src/ConnectUdp.ts"
import { addressBytes, answer as dnsAnswer, questionOf } from "./DnsAnswers.ts"

/**
 * A TCP port on `host` free at the moment, found by listening on port 0 and
 * closing, for a client or a server to bind. Any listener that asks for a free
 * port may take it before it is bound.
 */
export const freePort = (host: string) =>
  Effect.callback<number>((resume) => {
    const server = createServer()
    server.listen(0, host, () => {
      const address = server.address()
      const port = address === null || typeof address === "string" ? 0 : address.port
      server.close(() => resume(Effect.succeed(port)))
    })
  })

/** Listens on a free port of `host`, a loopback address, until the scope closes. */
export const listen = (server: Server, connections: Set<Socket>, host = "127.0.0.1") =>
  Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.on("connection", (socket: Socket) => {
        connections.add(socket)
        socket.on("close", () => connections.delete(socket))
      })
      server.listen(0, host, () => {
        const address = server.address()
        resume(
          address === null || typeof address === "string" ? Effect.die("no port") : Effect.succeed(address.port)
        )
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        for (const socket of connections) socket.destroy()
        server.close(() => resume(Effect.void))
      })
  )

/** One request a fake server received: its request line and its headers, in order. */
export interface Received {
  readonly line: string
  readonly headers: ReadonlyArray<string>
  /** The connection it came on, numbered from 1 as the site accepted them, where the site tells. */
  readonly connection?: number
  /** When it came, in milliseconds on this process's monotonic clock, where the site tells. */
  readonly at?: number
}

/** A request as a site received it: its request line, and its headers in order. */
const receivedOf = (req: Pick<IncomingMessage, "method" | "url" | "httpVersion" | "rawHeaders">): Received => {
  const headers: Array<string> = []
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    headers.push(`${req.rawHeaders[index]}: ${req.rawHeaders[index + 1]}`)
  }
  return { line: `${req.method} ${req.url} HTTP/${req.httpVersion}`, headers }
}

const parseHead = (head: string): Received => {
  const [line = "", ...headers] = head.split("\r\n")
  return { line, headers }
}

/**
 * How an exit of a fake proxy fails. A `broken` exit opens each tunnel and
 * then answers whatever comes through it as a CDN's plain-HTTP port answers
 * a TLS handshake, as some exits of a residential pool were seen to do for
 * every site. A `breaking` one does so for every target but the first it
 * tunnels to, as others did right after a Session's Exit IP check. A
 * `stalling` one opens a tunnel to every target but the first and never
 * carries anything through it, as an exit that has stopped answering does.
 */
export type FailingExit = "broken" | "breaking" | "stalling"

/**
 * How a fake proxy answers: opens tunnels (echoing what is sent through
 * them) and serves plain HTTP, answers every request with a status, never
 * answers, or resets the connection; with `raw`, answers with that text and
 * closes the connection; or with `tunnels`, connects each CONNECT target it
 * names, as `host:port`, to that loopback port, and refuses any other with
 * 502, or with `refusal`. With `failingExits` as well, the first exits,
 * told apart by their credentials, fail as it lists them; and with
 * `exitTunnels`, the first exits connect the targets each names to its own
 * ports instead, as exits in different places reach different servers.
 */
export type ProxyAnswer =
  | "tunnel"
  | "silent"
  | "reset"
  | number
  | { readonly raw: string }
  | {
    readonly tunnels: Readonly<Record<string, number>>
    readonly refusal?: number
    readonly failingExits?: ReadonlyArray<FailingExit>
    readonly exitTunnels?: ReadonlyArray<Readonly<Record<string, number>>>
  }

/** What a CDN's plain-HTTP port answered a TLS handshake with, through such an exit. */
const plainHttpRefusal = "HTTP/1.1 400 Bad Request\r\nServer: cloudflare\r\nContent-Type: text/html\r\n"
  + "Content-Length: 31\r\nConnection: close\r\n\r\n<html>400 Bad Request</html>\r\n"

/**
 * A stand-in for a residential proxy. It records every request's head and
 * answers as `answer` says. Absolute-form HTTP requests get a short response
 * when it opens tunnels. `exits` lists the credentials it was asked with, an
 * exit's own, in the order it first saw them. `carried` gives the bytes it
 * has received and sent on each connection, closed ones included, or on
 * those of the exit with these credentials alone; `exchanged` adds them up.
 * `tunnelPorts` gives the local port of each connection it opened to a
 * tunnel's target, so that a site can tell what came through it. `heldMs`
 * gives how long the exit with these credentials had a connection open, from
 * its first connection's start to its last one's end, once all have closed,
 * on the monotonic clock. Its sockets send without Nagle's algorithm, as a
 * proxy's would, so that what a test times of a tunnel is the Relay's.
 */
export const makeFakeProxy = (answer: ProxyAnswer = "tunnel") =>
  Effect.gen(function*() {
    const received: Array<Received> = []
    const connections = new Set<Socket>()
    // Each connection, with the exit it asked for once its head is read, and when it opened and closed.
    const sockets: Array<
      { readonly socket: Socket; exit: string | undefined; readonly openedAt: number; closedAt: number | undefined }
    > = []
    const exits: Array<string> = []
    // The target each exit first tunneled to, by its credentials.
    const firstTargets = new Map<string, string>()
    const tunnelPorts: Array<number> = []
    let accepted = 0
    const server = createServer({ noDelay: true }, (socket) => {
      accepted += 1
      const connection: (typeof sockets)[number] = {
        socket,
        exit: undefined,
        openedAt: performance.now(),
        closedAt: undefined
      }
      socket.on("close", () => {
        connection.closedAt = performance.now()
      })
      sockets.push(connection)
      let buffered = Buffer.alloc(0)
      const onData = (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk])
        const end = buffered.indexOf("\r\n\r\n")
        if (end === -1) return
        socket.off("data", onData)
        const head = parseHead(buffered.subarray(0, end).toString("latin1"))
        received.push(head)
        const rest = buffered.subarray(end + 4)
        const credentials = head.headers.find((header) => header.toLowerCase().startsWith("proxy-authorization:"))
        if (credentials !== undefined && !exits.includes(credentials)) exits.push(credentials)
        connection.exit = credentials
        if (answer === "silent") return
        if (answer === "reset") {
          socket.resetAndDestroy()
        } else if (typeof answer === "object" && "raw" in answer) {
          socket.end(answer.raw)
        } else if (typeof answer === "number") {
          socket.end(`HTTP/1.1 ${answer} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
        } else if (typeof answer === "object") {
          const authority = /^CONNECT (\S+) /.exec(head.line)?.[1] ?? ""
          const exitIndex = credentials === undefined ? -1 : exits.indexOf(credentials)
          const port = answer.exitTunnels?.[exitIndex]?.[authority] ?? answer.tunnels[authority]
          if (port === undefined) {
            socket.end(`HTTP/1.1 ${answer.refusal ?? 502} Refused\r\nContent-Length: 0\r\n\r\n`)
            return
          }
          const failing = answer.failingExits?.[exitIndex]
          if (credentials !== undefined && !firstTargets.has(credentials)) firstTargets.set(credentials, authority)
          if (failing === "broken" || (failing === "breaking" && firstTargets.get(credentials ?? "") !== authority)) {
            socket.write("HTTP/1.1 200 Connection established\r\n\r\n")
            socket.once("data", () => socket.end(plainHttpRefusal))
            return
          }
          if (failing === "stalling" && firstTargets.get(credentials ?? "") !== authority) {
            socket.write("HTTP/1.1 200 Connection established\r\n\r\n")
            return
          }
          const target = connect({ port, host: "127.0.0.1", noDelay: true }, () => {
            if (target.localPort !== undefined) tunnelPorts.push(target.localPort)
            socket.write("HTTP/1.1 200 Connection established\r\n\r\n")
            target.write(rest)
            socket.pipe(target).pipe(socket)
          })
          // Either side's end closes the tunnel, as a proxy closes it.
          target.on("error", () => socket.destroy())
          target.on("close", () => socket.destroy())
          socket.on("close", () => target.destroy())
        } else if (head.line.startsWith("CONNECT ")) {
          socket.write("HTTP/1.1 200 Connection established\r\n\r\n")
          if (rest.length > 0) socket.write(rest)
          socket.pipe(socket)
        } else {
          socket.end("HTTP/1.1 200 OK\r\nContent-Length: 13\r\nConnection: close\r\n\r\nfrom upstream")
        }
      }
      socket.on("data", onData)
      socket.on("error", () => socket.destroy())
    })
    const port = yield* listen(server, connections)
    const carried = (exit?: string) =>
      sockets.filter(({ exit: its }) => exit === undefined || its === exit).map(({ socket }) => ({
        received: socket.bytesRead,
        sent: socket.bytesWritten
      }))
    return {
      port,
      received,
      accepted: () => accepted,
      open: () => connections.size,
      exits: () => [...exits],
      tunnelPorts: () => [...tunnelPorts],
      carried,
      exchanged: (exit?: string) =>
        carried(exit).reduce((total, connection) => total + connection.received + connection.sent, 0),
      heldMs: (exit: string) => {
        const its = sockets.filter((connection) => connection.exit === exit)
        const closes = its.map((connection) => connection.closedAt ?? Number.NaN)
        return Math.max(...closes) - Math.min(...its.map((connection) => connection.openedAt))
      }
    }
  })

/** A test server could not be set up. */
class ServerSetupError extends Schema.TaggedError<ServerSetupError>()("ServerSetupError", {
  message: Schema.String
}) {}

/**
 * A certificate for `host`, a name or an address, made for this run alone
 * with `openssl` and valid for a day, with its key.
 */
export const makeCertificate = Effect.fn("Servers.makeCertificate")(
  function*(host: string) {
    const fileSystem = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-relay-tls-" })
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
        "/CN=resolver",
        "-addext",
        `subjectAltName=${isIP(host) === 0 ? "DNS" : "IP"}:${host}`
      ], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
    ).pipe(Effect.flatMap((handle) => handle.exitCode))
    if (exitCode !== 0) {
      return yield* new ServerSetupError({
        message: `openssl could not make a certificate: it exited with ${exitCode}`
      })
    }
    const cert = yield* fileSystem.readFileString(`${directory}/cert.pem`)
    const spki = createPublicKey(cert).export({ type: "spki", format: "der" })
    return {
      key: yield* fileSystem.readFileString(`${directory}/key.pem`),
      cert,
      // The base64 SHA-256 of its SubjectPublicKeyInfo, by which a browser
      // trusts it through `--ignore-certificate-errors-spki-list`.
      pin: createHash("sha256").update(spki).digest("base64")
    }
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer)
)

/**
 * How a stand-in name resolver answers one query: with these addresses, an
 * HTTP status, never, or with a valid answer padded past any answer's length.
 */
type ResolverAnswer = ReadonlyArray<string> | { readonly status: number } | "silent" | "huge"

/** A stand-in name resolver's answers, by name and record type; a name it does not know does not exist. */
export type ResolverAnswers = Readonly<Record<string, { readonly A?: ResolverAnswer; readonly AAAA?: ResolverAnswer }>>

/** An HTTP/1.1 response head and body, keeping the connection open. */
const httpResponse = (status: number, body: Uint8Array = new Uint8Array()) =>
  Buffer.concat([
    Buffer.from(
      `HTTP/1.1 ${status} ${status === 200 ? "OK" : "Failed"}\r\nContent-Type: application/dns-message\r\n`
        + `Content-Length: ${body.length}\r\n\r\n`,
      "latin1"
    ),
    body
  ])

/**
 * A DNS-over-HTTPS server (RFC 8484) for `host`, a name or an address, with a
 * certificate made for this run, which answers GET queries from `answers`.
 * It never closes a connection itself, whatever the client asks, so that only
 * the client can end one. It records each query's name and type.
 */
export const makeNameResolver = (host: string, answers: ResolverAnswers) =>
  Effect.gen(function*() {
    const certificate = yield* makeCertificate(host)
    const queries: Array<{ readonly name: string; readonly type: number }> = []
    const connections = new Set<Socket>()
    const answerFor = (head: string): Buffer | undefined => {
      const target = /^GET (\S+) HTTP\/1\.1/.exec(head)?.[1] ?? "/"
      const asked = Buffer.from(new URL(target, "https://resolver").searchParams.get("dns") ?? "", "base64url")
      const question = questionOf(asked)
      if (question === undefined) return httpResponse(400)
      queries.push(question)
      const known = answers[question.name]
      const reply = known?.[question.type === 1 ? "A" : "AAAA"] ?? []
      if (reply === "silent") return undefined
      if (reply === "huge") {
        // An answer read alone, without the limit, gives this address.
        const address = question.type === 1 ? "93.184.215.14" : "2606:2800:21f:cb07::6801"
        const answer = dnsAnswer(asked, [{ type: question.type, data: addressBytes(address) }])
        return httpResponse(200, Buffer.concat([answer, Buffer.alloc(70 * 1024)]))
      }
      if ("status" in reply) return httpResponse(reply.status)
      const records = reply.map((address) => ({ type: question.type, data: addressBytes(address) }))
      return httpResponse(200, dnsAnswer(asked, records, known === undefined ? 0x8183 : 0x8180))
    }
    const server = createTlsServer(certificate, (socket) => {
      let buffered = ""
      socket.on("data", (chunk: Buffer) => {
        buffered += chunk.toString("latin1")
        const end = buffered.indexOf("\r\n\r\n")
        if (end === -1) return
        const response = answerFor(buffered.slice(0, end))
        buffered = buffered.slice(end + 4)
        if (response !== undefined) socket.write(response)
      })
      socket.on("error", () => socket.destroy())
    })
    const port = yield* listen(server, connections)
    return { port, certificates: certificate.cert, queries }
  })

/** A request a fake SOCKS5 proxy received: the methods offered, the credentials, the command and its target. */
export interface Socks5Received {
  readonly methods: ReadonlyArray<number>
  readonly credentials: { readonly user: string; readonly password: string } | undefined
  readonly command: number
  /** The target's address type (1 IPv4, 3 a name, 4 IPv6), host and port. */
  readonly target: { readonly type: number; readonly host: string; readonly port: number }
}

/**
 * How a fake SOCKS5 proxy answers a request: with a tunnel that echoes, or
 * with `tunnels`, connects each target it names, as `host:port`, to that
 * loopback port and refuses any other with code 4; with a reply code that
 * refuses it; or by refusing the credentials, offering no acceptable
 * method, never answering, or resetting the connection.
 */
export type Socks5Answer =
  | "tunnel"
  | { readonly tunnels: Readonly<Record<string, number>> }
  | { readonly reply: number }
  | "refuse credentials"
  | "no method"
  | "silent"
  | "reset"

/** Reads a SOCKS5 request's target from `bytes`, which start at its address type, or undefined while incomplete. */
const socksTarget = (
  bytes: Buffer
): { readonly target: Socks5Received["target"]; readonly length: number } | undefined => {
  const type = bytes[0]
  const lengths: Record<number, number> = { 1: 4, 4: 16 }
  const addressLength = type === 3 ? (bytes[1] ?? 0) + 1 : lengths[type ?? 0]
  if (addressLength === undefined || bytes.length < 1 + addressLength + 2) return undefined
  const address = bytes.subarray(1, 1 + addressLength)
  const host = type === 1
    ? Array.from(address).join(".")
    : type === 3
    ? address.subarray(1).toString("utf8")
    : Array.from({ length: 8 }, (_, index) => address.readUInt16BE(2 * index).toString(16)).join(":")
  return {
    target: { type: type ?? 0, host, port: bytes.readUInt16BE(1 + addressLength) },
    length: 1 + addressLength + 2
  }
}

/**
 * Where a fake SOCKS5 proxy listens, on the loopback address of `host`, and
 * how it names the UDP relay it binds where an association's connection
 * arrived: by the wildcard address, as many proxies do, for the client to use
 * the proxy's own; by `name`; or by its address with `port` in place of the
 * relay's.
 */
export interface Socks5Setup {
  readonly host?: "127.0.0.1" | "::1"
  readonly relayNamed?: "wildcard" | { readonly name: string } | { readonly port: number }
}

/**
 * A stand-in for a SOCKS5 proxy (RFC 1928, with RFC 1929's credentials): it
 * takes a user name and password when offered them, takes any, records each
 * request, and answers as `answer` says.
 * Its sockets send without Nagle's algorithm, as a proxy's would, so that
 * what a test times of a tunnel is the Relay's.
 */
export const makeFakeSocks5Proxy = (answer: Socks5Answer = "tunnel", setup: Socks5Setup = {}) =>
  Effect.gen(function*() {
    const received: Array<Socks5Received> = []
    const connections = new Set<Socket>()
    let accepted = 0
    // What its UDP relays carried, each datagram by its peer.
    const relayed: Array<{ readonly peer: string; readonly payload: string }> = []
    // A UDP relay for an association, where `control` arrived, for as long
    // as it stays open, named as `setup` says. The client is the first
    // address that sends to it.
    const relayUdp = (control: Socket) => {
      const local = control.localAddress ?? "127.0.0.1"
      const relay = createUdpSocket(isIP(local) === 6 ? "udp6" : "udp4")
      relay.on("error", () => relay.close())
      let client: { readonly address: string; readonly port: number } | undefined
      relay.on("message", (bytes, from) => {
        if (client === undefined) client = { address: from.address, port: from.port }
        if (from.address === client.address && from.port === client.port) {
          const peer = socksTarget(bytes.subarray(3))
          if (bytes[2] !== 0 || peer === undefined) return
          const payload = bytes.subarray(3 + peer.length)
          relayed.push({ peer: `${peer.target.host}:${peer.target.port}`, payload: payload.toString() })
          relay.send(payload, peer.target.port, peer.target.host)
        } else {
          const header = Buffer.from([
            0,
            0,
            0,
            isIP(from.address) === 6 ? 4 : 1,
            ...addressBytes(from.address),
            from.port >> 8,
            from.port & 0xff
          ])
          relay.send(Buffer.concat([header, bytes]), client.port, client.address)
        }
      })
      relay.bind(0, local, () => {
        const named = setup.relayNamed ?? "wildcard"
        const port = typeof named === "object" && "port" in named ? named.port : relay.address().port
        const address = named === "wildcard"
          ? [1, 0, 0, 0, 0]
          : "name" in named
          ? [3, named.name.length, ...Buffer.from(named.name)]
          : isIP(local) === 6
          ? [4, ...Array<number>(15).fill(0), 1]
          : [1, 127, 0, 0, 1]
        control.write(Buffer.from([5, 0, 0, ...address, port >> 8, port & 0xff]))
      })
      control.on("close", () => relay.close())
    }
    const server = createServer({ noDelay: true }, (socket) => {
      accepted += 1
      let buffered = Buffer.alloc(0)
      let methods: ReadonlyArray<number> | undefined
      let credentials: Socks5Received["credentials"]
      let authenticated = false
      const step = () => {
        if (methods === undefined) {
          if (buffered.length < 2 || buffered.length < 2 + (buffered[1] ?? 0)) return
          methods = Array.from(buffered.subarray(2, 2 + (buffered[1] ?? 0)))
          buffered = buffered.subarray(2 + methods.length)
          if (answer === "no method") {
            socket.end(Buffer.from([5, 0xff]))
            return
          }
          const chosen = methods.includes(2) ? 2 : 0
          authenticated = chosen === 0
          socket.write(Buffer.from([5, chosen]))
        }
        if (!authenticated) {
          const userLength = buffered[1]
          if (userLength === undefined) return
          const passwordLength = buffered[2 + userLength]
          if (passwordLength === undefined || buffered.length < 3 + userLength + passwordLength) return
          credentials = {
            user: buffered.subarray(2, 2 + userLength).toString("utf8"),
            password: buffered.subarray(3 + userLength, 3 + userLength + passwordLength).toString("utf8")
          }
          buffered = buffered.subarray(3 + userLength + passwordLength)
          if (answer === "refuse credentials") {
            socket.end(Buffer.from([1, 1]))
            return
          }
          authenticated = true
          socket.write(Buffer.from([1, 0]))
        }
        if (buffered.length < 4) return
        const parsed = socksTarget(buffered.subarray(3))
        if (parsed === undefined) return
        const command = buffered[1] ?? 0
        const rest = buffered.subarray(3 + parsed.length)
        socket.off("data", onData)
        received.push({ methods, credentials, command, target: parsed.target })
        const bound = Buffer.from([1, 127, 0, 0, 1, 0, 0])
        const replyWith = (code: number) => Buffer.concat([Buffer.from([5, code, 0]), bound])
        if (answer === "silent") return
        if (answer === "reset") {
          socket.resetAndDestroy()
        } else if (typeof answer === "object" && "reply" in answer) {
          socket.end(replyWith(answer.reply))
        } else if (command === 3) {
          relayUdp(socket)
        } else if (typeof answer === "object") {
          const authority = parsed.target.type === 4
            ? `[${parsed.target.host}]:${parsed.target.port}`
            : `${parsed.target.host}:${parsed.target.port}`
          const port = answer.tunnels[authority]
          if (port === undefined) {
            socket.end(replyWith(4))
            return
          }
          const target = connect({ port, host: "127.0.0.1", noDelay: true }, () => {
            socket.write(replyWith(0))
            target.write(rest)
            socket.pipe(target).pipe(socket)
          })
          target.on("error", () => socket.destroy())
          target.on("close", () => socket.destroy())
          socket.on("close", () => target.destroy())
        } else {
          socket.write(replyWith(0))
          if (rest.length > 0) socket.write(rest)
          socket.pipe(socket)
        }
      }
      const onData = (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk])
        step()
      }
      socket.on("data", onData)
      socket.on("error", () => socket.destroy())
    })
    const port = yield* listen(server, connections, setup.host)
    return { port, received, relayed, accepted: () => accepted, open: () => connections.size }
  })

/**
 * A stand-in for a UDP peer on `host`, a loopback address: it records each
 * datagram, with the address it came from, and answers it with `echo:` and
 * its payload.
 */
export const makeUdpEcho = (host: "127.0.0.1" | "::1" = "127.0.0.1") =>
  Effect.gen(function*() {
    const received: Array<{ readonly from: string; readonly payload: string }> = []
    const socket = createUdpSocket(host === "::1" ? "udp6" : "udp4")
    socket.on("message", (payload, from) => {
      received.push({ from: `${from.address}:${from.port}`, payload: payload.toString() })
      socket.send(Buffer.concat([Buffer.from("echo:"), payload]), from.port, from.address)
    })
    const port = yield* Effect.acquireRelease(
      Effect.callback<number>((resume) => {
        socket.bind(0, host, () => resume(Effect.succeed(socket.address().port)))
      }),
      () => Effect.sync(() => socket.close())
    )
    return { port, received }
  })

/**
 * A stand-in for an HTTP proxy that offers UDP proxying (RFC 9298): each
 * request for a target on `127.0.0.1` gets a UDP socket connected to it, and
 * the tunnel carries its datagrams in context 0. It records each request's
 * head; any other request gets 400.
 */
export const makeFakeConnectUdpProxy = Effect.gen(function*() {
  const received: Array<Received> = []
  const connections = new Set<Socket>()
  const server = createServer((socket) => {
    let buffered = Buffer.alloc(0)
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      const end = buffered.indexOf("\r\n\r\n")
      if (end === -1) return
      socket.off("data", onData)
      const head = parseHead(buffered.subarray(0, end).toString("latin1"))
      received.push(head)
      const target = /^GET \/\.well-known\/masque\/udp\/([^/]+)\/(\d+)\/ HTTP\/1\.1$/.exec(head.line)
      const upgrade = head.headers.some((line) => /^upgrade:\s*connect-udp$/i.test(line))
      if (target === null || !upgrade) {
        socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
        return
      }
      const udp = createUdpSocket("udp4")
      udp.on("error", () => socket.destroy())
      // Bound to the loopback before it connects, which would bind the wildcard address.
      udp.bind(0, "127.0.0.1", () =>
        udp.connect(Number(target[2]), decodeURIComponent(target[1] ?? ""), () => {
          socket.write(
            "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: connect-udp\r\nCapsule-Protocol: ?1\r\n\r\n"
          )
          let capsules = buffered.subarray(end + 4)
          const drain = () => {
            for (;;) {
              // A DATAGRAM capsule of context 0, each length below 64 here: type, length, context, payload.
              const length = capsules[1]
              if (length === undefined || capsules.length < 2 + length) return
              if (capsules[0] === 0 && capsules[2] === 0) udp.send(capsules.subarray(3, 2 + length))
              capsules = capsules.subarray(2 + length)
            }
          }
          drain()
          socket.on("data", (more: Buffer) => {
            capsules = Buffer.concat([capsules, more])
            drain()
          })
          udp.on(
            "message",
            (payload) => socket.write(Buffer.concat([Buffer.from([0, payload.length + 1, 0]), payload]))
          )
        }))
      socket.on("close", () => udp.close())
    }
    socket.on("data", onData)
    socket.on("error", () => socket.destroy())
  })
  const port = yield* listen(server, connections)
  return { port, received, open: () => connections.size }
})

/** A stand-in for a site behind a tunnel: echoes whatever it receives. */
export const makeEchoServer = Effect.gen(function*() {
  const connections = new Set<Socket>()
  const server = createServer((socket) => {
    socket.pipe(socket)
    socket.on("error", () => socket.destroy())
  })
  const port = yield* listen(server, connections)
  return { port }
})

/**
 * A plain-HTTP site that records each request's line and headers, and answers
 * with `headers` among its own. It accepts request heads of any size a test
 * sends, so that only the Relay's limits are tested.
 */
export const makeHttpSite = (headers: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function*() {
    const received: Array<Received> = []
    const connections = new Set<Socket>()
    const server = createHttpServer({ maxHeaderSize: 1024 * 1024 }, (req, res) => {
      received.push(receivedOf(req))
      res.writeHead(200, { "content-type": "text/plain", ...headers })
      res.end("from the site")
    })
    const port = yield* listen(server, connections)
    return { port, received }
  })

/** An answer for one path: plain text unless `type` says otherwise, with any other `headers`. */
export interface TextAnswer {
  readonly status: number
  readonly body: string | Uint8Array
  /** The `Content-Type`, `text/plain` by default; `null` sends none. */
  readonly type?: string | null
  /** Each header's value, or its values, sent each on a line of its own. */
  readonly headers?: Readonly<Record<string, string | Array<string>>>
  /** How long after the request the answer is sent: at once by default. */
  readonly delayMs?: number
}

/**
 * How a site answers a path: with one text each time, or with each of a
 * list in turn, the last for every request after.
 */
export type PathAnswer = TextAnswer | readonly [TextAnswer, ...Array<TextAnswer>]

/** A request a site answers, over HTTP/1.1 or HTTP/2. */
type Asked = Pick<IncomingMessage, "method" | "url" | "httpVersion" | "rawHeaders">

/** A request over HTTP/2, whose stream names the session, and so the connection, it came on. */
type AskedOverHttp2 = Asked & { readonly stream: { readonly session: object | undefined } }

/** What a site answers a request with, over HTTP/1.1 or HTTP/2. */
interface Answering {
  readonly writeHead: (status: number, headers: Record<string, string | Array<string>>) => unknown
  readonly end: (body: string | Uint8Array) => unknown
}

/**
 * Answers each path as `answers` gives it, and 404 for any other, recording
 * each request in `received`.
 */
const textAnswers = <R extends Asked>(
  answers: Readonly<Record<string, PathAnswer>>,
  received: Array<Received>,
  connectionOf: (req: R) => number | undefined = () => undefined
) =>
(req: R, res: Answering) => {
  const connection = connectionOf(req)
  const asking = { ...receivedOf(req), ...(connection === undefined ? {} : { connection }), at: performance.now() }
  const asked = received.filter((earlier) => earlier.line === asking.line).length
  received.push(asking)
  const given = answers[req.url ?? ""] ?? { status: 404, body: "not found" }
  const answer = "status" in given ? given : given[Math.min(asked, given.length - 1)] ?? given[0]
  const send = () => {
    res.writeHead(answer.status, {
      ...(answer.type === null ? {} : { "content-type": answer.type ?? "text/plain" }),
      ...answer.headers
    })
    res.end(answer.body)
  }
  if (answer.delayMs === undefined) send()
  else setTimeout(send, answer.delayMs)
}

/**
 * A site answering each path as `answers` gives it, and 404 for any other,
 * which records each request it receives, on `host`, 127.0.0.1 by default.
 */
export const makeTextSite = (answers: Readonly<Record<string, PathAnswer>>, host = "127.0.0.1") =>
  Effect.gen(function*() {
    const received: Array<Received> = []
    const connections = new Set<Socket>()
    const port = yield* listen(createHttpServer(textAnswers(answers, received)), connections, host)
    return { origin: `http://${host.includes(":") ? `[${host}]` : host}:${port}`, received }
  })

/**
 * The same over HTTPS, at 127.0.0.1, with a certificate made for this run,
 * which a browser trusts by its `pin`, over HTTP/1.1, or HTTP/2 when
 * `http2` is set, as a browser then asks for it; each request received
 * names the connection it came on. A browser may open a connection it
 * never sends on, beside the one it uses, so the connections a request came
 * on, not those accepted, tell whether one was used again.
 */
export const makeTlsTextSite = (answers: Readonly<Record<string, PathAnswer>>, options: { http2?: boolean } = {}) =>
  Effect.gen(function*() {
    const { key, cert, pin } = yield* makeCertificate("127.0.0.1")
    const received: Array<Received> = []
    const connections = new Set<Socket>()
    // Each connection's number, by its socket over HTTP/1.1 and by its session over HTTP/2.
    const numbers = new WeakMap<object, number>()
    let accepted = 0
    const numbered = (connection: object) => {
      numbers.set(connection, ++accepted)
    }
    const server = options.http2 === true
      ? createSecureServer(
        { key, cert },
        textAnswers<AskedOverHttp2>(
          answers,
          received,
          (req) => req.stream.session === undefined ? undefined : numbers.get(req.stream.session)
        )
      ).on("session", numbered)
      : createHttpsServer(
        { key, cert },
        textAnswers<IncomingMessage>(answers, received, (req) => numbers.get(req.socket))
      ).on("secureConnection", numbered)
    const port = yield* listen(server, connections)
    return { origin: `https://127.0.0.1:${port}`, port, pin, received }
  })

/** The client hint the critical-hint sites ask for. */
const criticalHint = "Sec-CH-UA-Full-Version-List"

/** The headers that ask for the client hint `criticalHint` as critical. */
const askingForTheHint = { "accept-ch": criticalHint, "critical-ch": criticalHint }

/**
 * A site over HTTPS, at 127.0.0.1, with a certificate made for this run, which
 * a browser trusts by its `pin`, that answers each request with `answer`,
 * given whether it sent the client hint `Sec-CH-UA-Full-Version-List`.
 * `received` holds each request's path, and whether it sent the hint.
 */
const makeHintSite = (answer: (req: IncomingMessage, res: ServerResponse, hinted: boolean) => void) =>
  Effect.gen(function*() {
    const { key, cert, pin } = yield* makeCertificate("127.0.0.1")
    const received: Array<{ readonly path: string; readonly hinted: boolean }> = []
    const connections = new Set<Socket>()
    const server = createHttpsServer({ key, cert }, (req, res) => {
      const hinted = req.headers[criticalHint.toLowerCase()] !== undefined
      received.push({ path: req.url ?? "", hinted })
      answer(req, res, hinted)
    })
    const port = yield* listen(server, connections)
    return { origin: `https://127.0.0.1:${port}`, port, pin, received }
  })

/**
 * A site over HTTPS, as `makeHintSite` makes, that asks for a critical client
 * hint on a later redirect. `/start` redirects to `/middle`, which redirects
 * to `/final` with `Accept-CH` and `Critical-CH` for
 * `Sec-CH-UA-Full-Version-List`; `/final` answers with a page.
 */
export const makeCriticalHintSite = makeHintSite((req, res) => {
  if (req.url === "/start") {
    res.writeHead(302, { location: "/middle" })
    res.end()
  } else if (req.url === "/middle") {
    res.writeHead(302, { location: "/final", ...askingForTheHint })
    res.end()
  } else if (req.url === "/final") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    res.end("<!DOCTYPE html><html><head><title>Final</title></head><body><p>Rivers</p></body></html>")
  } else {
    res.writeHead(404, { "content-type": "text/plain" })
    res.end("not found")
  }
})

/**
 * A site over HTTPS, as `makeHintSite` makes, that answers a request without
 * the client hint `Sec-CH-UA-Full-Version-List` with a short text answer of
 * `firstStatus`, with no `Retry-After`, that asks for the hint as critical
 * (`Accept-CH` and `Critical-CH`), so that the browser sends the request again
 * with it; and a request with it with a 429 whose `Retry-After` is 600
 * seconds: short text, or, when `asFile`, a short PDF sent as an attachment,
 * which a Fetch holds as a file Chrome would save, so that its page never
 * gets it.
 */
export const makeCriticalHintLimitSite = (firstStatus: number, options: { readonly asFile?: boolean } = {}) =>
  makeHintSite((_req, res, hinted) => {
    if (!hinted) {
      res.writeHead(firstStatus, { "content-type": "text/plain", ...askingForTheHint })
      res.end("Not yet")
    } else if (options.asFile === true) {
      res.writeHead(429, {
        "content-type": "application/pdf",
        "content-disposition": "attachment; filename=\"limited.pdf\"",
        "retry-after": "600"
      })
      res.end("%PDF-1.7\n%%EOF\n")
    } else {
      res.writeHead(429, { "content-type": "text/plain", "retry-after": "600" })
      res.end("Too many requests")
    }
  })

/**
 * A site over HTTPS, at 127.0.0.1, with a certificate made for this run, which
 * a browser trusts by its `pin`, that asks for Network Error Logging on a
 * redirect. `/start` redirects to `/slow` with `Report-To` naming
 * `/report` and `NEL` asking for every report, success ones included;
 * `/slow` answers with a page `delayMs` later, so that a report on the
 * redirect is due before the final response; `/report` takes a report.
 * `received` holds each request's method, path and the remote port of its
 * connection, and `events`, in order, `<method> <path>` for each request and
 * `200 /slow` as the final response's headers are sent.
 */
export const makeNelSite = (delayMs: number) =>
  Effect.gen(function*() {
    const { key, cert, pin } = yield* makeCertificate("127.0.0.1")
    const received: Array<{ readonly method: string; readonly path: string; readonly remotePort: number }> = []
    const events: Array<string> = []
    const connections = new Set<Socket>()
    let origin = ""
    const server = createHttpsServer({ key, cert }, (req, res) => {
      received.push({ method: req.method ?? "", path: req.url ?? "", remotePort: req.socket.remotePort ?? 0 })
      events.push(`${req.method ?? ""} ${req.url ?? ""}`)
      if (req.url === "/start") {
        res.writeHead(302, {
          location: "/slow",
          "report-to": JSON.stringify({ group: "nel", max_age: 86_400, endpoints: [{ url: `${origin}/report` }] }),
          nel: JSON.stringify({ report_to: "nel", max_age: 86_400, success_fraction: 1, failure_fraction: 1 })
        })
        res.end()
      } else if (req.url === "/slow") {
        setTimeout(() => {
          events.push("200 /slow")
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
          res.end("<!DOCTYPE html><html><head><title>Slow</title></head><body><p>Rivers</p></body></html>")
        }, delayMs)
      } else if (req.url === "/report") {
        req.resume()
        req.on("end", () => {
          res.writeHead(204)
          res.end()
        })
      } else {
        res.writeHead(404, { "content-type": "text/plain" })
        res.end("not found")
      }
    })
    const port = yield* listen(server, connections)
    origin = `https://127.0.0.1:${port}`
    return { origin, port, pin, received, events }
  })

/**
 * A site over HTTPS, at 127.0.0.1, with a certificate made for this run, which
 * a browser trusts by its `pin`, over HTTP/2 alone, where Chrome acts on Early
 * Hints. It answers `/hinted-<name>` with a 103 (Early Hints) whose Link
 * headers name `/<name>-<n>.css` to preload, `/<name>-<n>.js` to preload as a
 * module, `<n>` counting that path's requests from 1, and an origin of its own
 * to preconnect to: the k-th hinted request, counted from 0 across names,
 * names `preconnects[k]`, one of `hinted` TCP listeners at 127.0.0.1, each
 * counting the connections it accepts and closing them. Then, `delayMs`
 * later, it answers with a page that names none of them, whose script writes
 * its text when `<name>` starts with "written", so that http Mode reads it as
 * empty. When `<name>` starts with "twice", a second 103 follows the first,
 * naming `/<name>-<n>-again.css` to preload. It answers `/unhinted` with a
 * page and no 103, and any other path with a 404. `events` holds, in order,
 * `GET <path>` for each request and `200 <path>` as a hinted page's final
 * headers are sent.
 */
export const makeEarlyHintsSite = (hinted: number, delayMs = 1_000) =>
  Effect.gen(function*() {
    const { key, cert, pin } = yield* makeCertificate("127.0.0.1")
    const events: Array<string> = []
    const counts = new Map<string, number>()
    const preconnects: Array<{ readonly origin: string; connections: number }> = []
    for (let k = 0; k < hinted; k++) {
      const preconnect = { origin: "", connections: 0 }
      const listener = createServer((socket) => {
        preconnect.connections++
        socket.destroy()
      })
      preconnect.origin = `https://127.0.0.1:${yield* listen(listener, new Set())}`
      preconnects.push(preconnect)
    }
    const connections = new Set<Socket>()
    let hintedSoFar = 0
    const server = createSecureServer({ key, cert }, (req, res) => {
      const path = req.url ?? ""
      events.push(`GET ${path}`)
      const hint = /^\/hinted-([a-z-]+)$/.exec(path)
      if (hint !== null) {
        const name = hint[1] ?? ""
        const n = (counts.get(name) ?? 0) + 1
        counts.set(name, n)
        const preconnect = preconnects[hintedSoFar++]
        res.writeEarlyHints({
          link: [
            `</${name}-${n}.css>; rel=preload; as=style`,
            `</${name}-${n}.js>; rel=modulepreload`,
            ...(preconnect === undefined ? [] : [`<${preconnect.origin}>; rel=preconnect`])
          ]
        })
        if (name.startsWith("twice")) {
          res.writeEarlyHints({ link: [`</${name}-${n}-again.css>; rel=preload; as=style`] })
        }
        setTimeout(() => {
          events.push(`200 ${path}`)
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
          const body = name.startsWith("written")
            ? `<script>document.body.innerHTML = "<article><h1>Rivers of Europe</h1>${
              "<p>The rivers of Europe carry water and trade from the mountains to the sea, past old towns and bridges.</p>"
                .repeat(8)
            }</article>"</script>`
            : "<p>Rivers</p>"
          res.end(`<!DOCTYPE html><html><head><title>Hinted</title></head><body>${body}</body></html>`)
        }, delayMs)
        return
      }
      if (path === "/unhinted") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        res.end("<!DOCTYPE html><html><head><title>Unhinted</title></head><body><p>Rivers</p></body></html>")
        return
      }
      res.writeHead(404, { "content-type": "text/plain" })
      res.end("not found")
    })
    const port = yield* listen(server, connections)
    return { origin: `https://127.0.0.1:${port}`, pin, events, preconnects }
  })

/**
 * A site over HTTPS, at 127.0.0.1, with a certificate made for this run, which
 * a browser trusts by its `pin`. It completes each TLS handshake, reads the
 * request, and then breaks the connection with a fatal `decode_error` alert
 * in the clear, as a server may that refuses a request it has read.
 * `requests` counts the requests it read.
 */
export const makeTlsRefusingSite = Effect.gen(function*() {
  const { key, cert, pin } = yield* makeCertificate("127.0.0.1")
  const connections = new Set<Socket>()
  let requests = 0
  const server = createServer((socket) => {
    const secure = new TLSSocket(socket, { isServer: true, key, cert })
    let buffered = ""
    secure.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("latin1")
      if (!buffered.includes("\r\n\r\n")) return
      requests += 1
      socket.end(Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x32]))
    })
    secure.on("error", () => socket.destroy())
    socket.on("error", () => socket.destroy())
  })
  const port = yield* listen(server, connections)
  return { origin: `https://127.0.0.1:${port}`, port, pin, requests: () => requests }
})

/**
 * A site that sends the start of a plain-text answer, `start`, with
 * `status` and `headers`, 200 and none unless given, and then nothing more,
 * with the number of requests it has received.
 */
export const makeStalledSite = (
  start: string,
  answer: { readonly status?: number; readonly headers?: Readonly<Record<string, string>> } = {}
) =>
  Effect.gen(function*() {
    const connections = new Set<Socket>()
    let requests = 0
    const server = createHttpServer((_req, res) => {
      requests++
      res.writeHead(answer.status ?? 200, { "content-type": "text/plain", ...answer.headers })
      res.write(start)
    })
    const port = yield* listen(server, connections)
    return { origin: `http://127.0.0.1:${port}/`, requests: () => requests }
  })

/**
 * A plain-HTTP site that sends its answer's head at once and its body, `body`,
 * only when `release` is called, as a site does whose page is slow to make.
 */
export const makeSlowBodySite = (body: string) =>
  Effect.gen(function*() {
    const connections = new Set<Socket>()
    const waiting: Array<ServerResponse> = []
    const server = createHttpServer((_req, res) => {
      // HTML, which Chrome does not sniff, so that it needs none of the body
      // to take the answer.
      res.writeHead(200, { "content-type": "text/html", "content-length": Buffer.byteLength(body) })
      res.flushHeaders()
      waiting.push(res)
    })
    const port = yield* listen(server, connections)
    return {
      port,
      release: () => {
        for (const res of waiting.splice(0)) res.end(body)
      }
    }
  })

/** A plain-HTTP site whose answer starts and never ends, with its open connections. */
export const makeStreamingSite = Effect.gen(function*() {
  const connections = new Set<Socket>()
  const server = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" })
    res.write("the start")
  })
  const port = yield* listen(server, connections)
  return { port, open: () => connections.size }
})

/**
 * A plain-HTTP site that answers the first request on each connection and
 * keeps the connection, then closes it when a second request arrives, as a
 * site does when it drops an idle connection just as it is reused.
 */
export const makeForgetfulSite = Effect.gen(function*() {
  const connections = new Set<Socket>()
  const server = createServer((socket) => {
    let buffered = ""
    let answered = false
    socket.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("latin1")
      if (!buffered.includes("\r\n\r\n")) return
      if (answered) {
        socket.destroy()
        return
      }
      answered = true
      buffered = ""
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nfresh")
    })
    socket.on("error", () => socket.destroy())
  })
  const port = yield* listen(server, connections)
  return { port }
})

/** What a client saw after asking a proxy to open a tunnel. */
/** A UDP association opened on a Relay port, as the browser opens one. */
export interface Association {
  /** The status of the Relay's answer. */
  readonly status: number
  /** Sends a datagram to `peer` in the association's uncompressed context. */
  readonly send: (peer: { readonly host: string; readonly port: number }, payload: string) => void
  /** Sends bytes as they are, such as capsules the bound form forbids. */
  readonly write: (bytes: Uint8Array) => void
  /** The datagrams received so far, with their peers. */
  readonly received: ReadonlyArray<{ readonly peer: string; readonly payload: string }>
  /** The capsules received so far, by type. */
  readonly capsules: ReadonlyArray<number>
  /** Whether the Relay has closed the connection. */
  readonly closed: () => boolean
  readonly close: () => void
}

/**
 * Asks the Relay at `port` for a UDP association, with `head` as the
 * request's head, the bound form's by default, and once the Relay accepts,
 * assigns context 2 as uncompressed. Returns as soon as the Relay answers.
 */
export const openAssociation = (port: number, head = ConnectUdp.requestHead("any", `127.0.0.1:${port}`)) =>
  Effect.callback<Association>((resume) => {
    const received: Array<{ readonly peer: string; readonly payload: string }> = []
    const capsules: Array<number> = []
    let closed = false
    let buffered = Buffer.alloc(0)
    let status: number | undefined
    const socket = connect(port, "127.0.0.1", () => socket.write(head))
    const association = (code: number): Association => ({
      status: code,
      send: (peer, payload) => {
        const capsule = ConnectUdp.uncompressedDatagram(2, { peer, payload: Buffer.from(payload) })
        if (capsule !== undefined) socket.write(capsule)
      },
      write: (bytes) => socket.write(bytes),
      received,
      capsules,
      closed: () => closed,
      close: () => socket.destroy()
    })
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      if (status === undefined) {
        const end = buffered.indexOf("\r\n\r\n")
        if (end === -1) return
        status = statusOf(buffered.subarray(0, end).toString("latin1"))
        buffered = buffered.subarray(end + 4)
        if (status === 101) socket.write(ConnectUdp.assignUncompressed(2))
        resume(Effect.succeed(association(status)))
      }
      for (;;) {
        const parsed = ConnectUdp.readCapsule(buffered, 70_000)
        if (parsed._tag !== "Read") return
        capsules.push(parsed.value.type)
        const datagram = ConnectUdp.readHttpDatagram(parsed.value.value)
        const read = parsed.value.type === 0 && datagram !== undefined
          ? ConnectUdp.readUncompressed(datagram.rest)
          : undefined
        if (read !== undefined) {
          received.push({ peer: `${read.peer.host}:${read.peer.port}`, payload: Buffer.from(read.payload).toString() })
        }
        buffered = buffered.subarray(parsed.length)
      }
    })
    socket.on("close", () => {
      closed = true
      resume(Effect.succeed(association(status ?? 0)))
    })
    socket.on("error", () => socket.destroy())
    return Effect.sync(() => socket.destroy())
  })

export interface TunnelResult {
  readonly status: number
  /** What came back through the tunnel after sending `payload`, when it opened. */
  readonly echoed?: string
}

/**
 * Asks the proxy at `port` for a tunnel to `authority` and, if it opens,
 * sends `payload` through it. The proxy is reached at `host`, 127.0.0.1 by
 * default; `::ffff:127.0.0.1` reaches it from an IPv6 socket.
 */
export const openTunnel = (port: number, authority: string, payload = "ping", host = "127.0.0.1") =>
  Effect.callback<TunnelResult, Error>((resume) => {
    const req = request({ host, port, method: "CONNECT", path: authority, agent: false })
    req.on("connect", (res, socket) => {
      const status = res.statusCode ?? 0
      if (status !== 200) {
        socket.destroy()
        resume(Effect.succeed({ status }))
        return
      }
      socket.once("data", (data: Buffer) => {
        socket.destroy()
        resume(Effect.succeed({ status, echoed: data.toString() }))
      })
      socket.write(payload)
    })
    req.on("error", (error) => resume(Effect.fail(error)))
    req.end()
    return Effect.sync(() => req.destroy())
  })

/** What a client saw after sending a plain-HTTP request through a proxy. */
export type HttpResult =
  | { readonly _tag: "Response"; readonly status: number; readonly body: string }
  | { readonly _tag: "Closed" }

/** Decodes a complete chunked body, or returns undefined while it is incomplete. */
const decodeChunked = (body: string): string | undefined => {
  let decoded = ""
  let rest = body
  for (;;) {
    const lineEnd = rest.indexOf("\r\n")
    if (lineEnd === -1) return undefined
    const size = Number.parseInt(rest.slice(0, lineEnd), 16)
    if (size === 0) return decoded
    if (rest.length < lineEnd + 2 + size + 2) return undefined
    decoded += rest.slice(lineEnd + 2, lineEnd + 2 + size)
    rest = rest.slice(lineEnd + 2 + size + 2)
  }
}

/** An absolute-form GET with the given headers in order and nothing else, as Chrome sends one to a proxy. */
const getRequest = (url: string, headers: ReadonlyArray<string>): string => {
  const lines = [`GET ${url} HTTP/1.1`]
  for (let index = 0; index + 1 < headers.length; index += 2) lines.push(`${headers[index]}: ${headers[index + 1]}`)
  return `${lines.join("\r\n")}\r\n\r\n`
}

const statusOf = (head: string): number => Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 0)

/** Sends a GET through the proxy at `port`, byte for byte as `getRequest` writes it. */
export const getThrough = (port: number, url: string, headers: ReadonlyArray<string>) =>
  Effect.callback<HttpResult>((resume) => {
    const socket = connect(port, "127.0.0.1")
    let buffered = Buffer.alloc(0)
    let done = false
    const finish = (result: HttpResult) => {
      if (done) return
      done = true
      socket.destroy()
      resume(Effect.succeed(result))
    }
    socket.on("connect", () => socket.write(getRequest(url, headers)))
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      let end = buffered.indexOf("\r\n\r\n")
      // Interim answers, such as 100 Continue, come before the one that counts.
      while (end !== -1 && Math.floor(statusOf(buffered.subarray(0, end).toString("latin1")) / 100) === 1) {
        buffered = buffered.subarray(end + 4)
        end = buffered.indexOf("\r\n\r\n")
      }
      if (end === -1) return
      const head = buffered.subarray(0, end).toString("latin1")
      const status = statusOf(head)
      const body = buffered.subarray(end + 4).toString("latin1")
      if (/\r\ntransfer-encoding: *chunked/i.test(head)) {
        const decoded = decodeChunked(body)
        if (decoded !== undefined) finish({ _tag: "Response", status, body: decoded })
        return
      }
      const length = Number(/\r\ncontent-length: *(\d+)/i.exec(head)?.[1] ?? 0)
      if (body.length >= length) finish({ _tag: "Response", status, body: body.slice(0, length) })
    })
    socket.on("close", () => finish({ _tag: "Closed" }))
    socket.on("error", () => finish({ _tag: "Closed" }))
    return Effect.sync(() => socket.destroy())
  })

/**
 * Sends a GET for `url` through the proxy at `port` with `headers`, using
 * Node's client, and returns as soon as the answer's head has arrived, with
 * its status and its body to wait for. The connection closes with the scope.
 */
export const getHeadThrough = (port: number, url: string, headers: Readonly<Record<string, string>>) =>
  Effect.gen(function*() {
    const outbound = yield* Effect.acquireRelease(
      Effect.sync(() => request({ host: "127.0.0.1", port, path: url, headers, agent: false })),
      (opened) => Effect.sync(() => opened.destroy())
    )
    const response = yield* Effect.callback<IncomingMessage>((resume) => {
      outbound.once("response", (answer) => resume(Effect.succeed(answer)))
      outbound.once("error", (error) => resume(Effect.die(error)))
      outbound.end()
    })
    const body = Effect.callback<string>((resume) => {
      const chunks: Array<Buffer> = []
      response.on("data", (chunk: Buffer) => chunks.push(chunk))
      response.once("end", () => resume(Effect.succeed(Buffer.concat(chunks).toString("latin1"))))
      response.once("error", (error) => resume(Effect.die(error)))
    })
    return { status: response.statusCode, body }
  })

/** One answer `bodyTimesThrough` timed. */
export interface BodyTime {
  readonly status: number | undefined
  /** Whether the request went on a connection an earlier one had used. */
  readonly reused: boolean
  /** The milliseconds from the answer's head's arrival to its body's end. */
  readonly ms: number
}

/**
 * Sends `count` GETs for `url`, one after another, through the proxy at `port`
 * on one connection kept alive, as a browser keeps its connection to the
 * Relay, and times each answer. An answer cut short fails it at once.
 */
export const bodyTimesThrough = (port: number, url: string, headers: Readonly<Record<string, string>>, count: number) =>
  Effect.gen(function*() {
    const agent = yield* Effect.acquireRelease(
      Effect.sync(() => new Agent({ keepAlive: true, maxSockets: 1 })),
      (kept) => Effect.sync(() => kept.destroy())
    )
    const times: Array<BodyTime> = []
    for (let index = 0; index < count; index++) {
      times.push(
        yield* Effect.callback<BodyTime>((resume) => {
          const outbound = request({ host: "127.0.0.1", port, path: url, headers, agent }, (response) => {
            const headAt = performance.now()
            response.resume()
            response.once("close", () =>
              resume(
                response.complete
                  ? Effect.succeed({
                    status: response.statusCode,
                    reused: outbound.reusedSocket,
                    ms: performance.now() - headAt
                  })
                  : Effect.die("the answer was cut short")
              ))
          })
          outbound.once("error", (error) => resume(Effect.die(error)))
          outbound.end()
          return Effect.sync(() => outbound.destroy())
        })
      )
    }
    return times
  })

/** A fixture of the tunnel tests could not carry on, as when its connection closed before what it waited for. */
export class TunnelFixtureError extends Schema.TaggedError<TunnelFixtureError>()("TunnelFixtureError", {
  reason: Schema.String
}) {}

/**
 * A count of what has arrived on a connection, with a wait for it to reach a
 * value, which fails once the connection has closed short of it, and a wait
 * that fails when the connection closes.
 */
const makeProgress = (what: string) => {
  let count = 0
  let closed = false
  const waiting = new Set<() => void>()
  const changed = () => {
    for (const check of waiting) check()
  }
  return {
    add: (more: number) => {
      count += more
      changed()
    },
    close: () => {
      closed = true
      changed()
    },
    reached: Effect.fn("Servers.progressReached")(function*(wanted: number) {
      return yield* Effect.callback<void, TunnelFixtureError>((resume) => {
        const check = () => {
          if (count >= wanted) resume(Effect.void)
          else if (closed) {
            resume(Effect.fail(new TunnelFixtureError({ reason: `${what} closed at ${count} of ${wanted}` })))
          } else return
          waiting.delete(check)
        }
        waiting.add(check)
        check()
        return Effect.sync(() => waiting.delete(check))
      })
    }),
    closed: Effect.fn("Servers.progressClosed")(function*() {
      return yield* Effect.callback<never, TunnelFixtureError>((resume) => {
        const check = () => {
          if (!closed) return
          waiting.delete(check)
          resume(Effect.fail(new TunnelFixtureError({ reason: `${what} closed` })))
        }
        waiting.add(check)
        check()
        return Effect.sync(() => waiting.delete(check))
      })
    })
  }
}

/**
 * A site behind a tunnel that answers `ok` to every `pair` bytes it reads,
 * as a site answers each request, with a wait until it has read some number
 * of bytes in all, which fails if its connection closes first. On Linux, a
 * receiver that only receives was seen acknowledging each segment at once,
 * and one that answers delaying its acknowledgements to send them with its
 * answers, so a site that answers is what a test of a delayed
 * acknowledgement needs.
 */
export const makeAnsweringSite = Effect.fn("Servers.makeAnsweringSite")(function*(pair: number) {
  const progress = makeProgress("the site's connection")
  let read = 0
  const server = createServer({ noDelay: true }, (socket) => {
    socket.on("data", (chunk: Buffer) => {
      const before = Math.floor(read / pair)
      read += chunk.length
      for (let answered = before; answered < Math.floor(read / pair); answered++) socket.write("ok")
      progress.add(chunk.length)
    })
    socket.on("close", progress.close)
    socket.on("error", () => socket.destroy())
  })
  const port = yield* listen(server, new Set())
  return { port, reached: progress.reached }
})

/** The chunk `secondWriteTimes` writes, twice for each answer. */
export const smallWrite = "x".repeat(100)

/**
 * On `socket`, `count` times: writes `smallWrite`, waits until `site` has
 * read it, writes it again and times how long `site` takes to read that one,
 * in milliseconds, then reads the site's answer, as an exchange of requests
 * and answers does. Fails if either end closes first. The socket should send
 * without Nagle's algorithm, as Chrome's do, so that only what lies between
 * it and the site can hold a write back.
 */
export const secondWriteTimes = Effect.fn("Servers.secondWriteTimes")(function*(
  socket: Socket,
  site: { readonly reached: (bytes: number) => Effect.Effect<void, TunnelFixtureError> },
  count: number
) {
  const answers = makeProgress("the tunnel")
  socket.on("data", (chunk: Buffer) => answers.add(chunk.length))
  socket.on("close", answers.close)
  // A tunnel already closed emits no more `close`.
  if (socket.destroyed) answers.close()
  // A wait for the site fails as soon as the tunnel closes, too.
  const siteReached = (bytes: number) => Effect.raceFirst(site.reached(bytes), answers.closed())
  const times: Array<number> = []
  let sent = 0
  for (let index = 0; index < count; index++) {
    socket.write(smallWrite)
    sent += smallWrite.length
    yield* siteReached(sent)
    const at = performance.now()
    socket.write(smallWrite)
    sent += smallWrite.length
    yield* siteReached(sent)
    times.push(performance.now() - at)
    // Each answer is `ok`, two bytes.
    yield* answers.reached(2 * (index + 1))
  }
  return times
})

/**
 * Opens a tunnel to `authority` through the proxy at `port`, sending without
 * Nagle's algorithm, as Chrome does, until the scope closes.
 */
export const tunnelThrough = Effect.fn("Servers.tunnelThrough")(function*(port: number, authority: string) {
  // The request, with what has come of it so far. Its listeners are attached
  // as it is made, so that no failure of its connection goes unheard, and one
  // finalizer closes the request and whatever socket it handed over, so that
  // no answer can arrive between two of them.
  const made = yield* Effect.acquireRelease(
    Effect.try({
      // Node throws at once for a request it cannot make, such as one whose
      // authority holds a line break.
      catch: (error) => new TunnelFixtureError({ reason: error instanceof Error ? error.message : String(error) }),
      try: () => {
        const state: {
          readonly outbound: ClientRequest
          tunnel?: Socket
          status?: number | undefined
          failure?: Error
          released: boolean
          settle: () => void
        } = {
          outbound: request({ host: "127.0.0.1", port, method: "CONNECT", path: authority, agent: false }),
          released: false,
          settle: () => {}
        }
        state.outbound.on("error", (error) => {
          state.failure = error
          state.settle()
        })
        state.outbound.once("connect", (response, opened) => {
          // Node stops listening for the socket's errors once it hands it over.
          opened.on("error", () => opened.destroy())
          state.status = response.statusCode
          // A tunnel the scope no longer wants, or the proxy refused, is
          // closed as Node hands it over.
          if (state.released || response.statusCode !== 200) opened.destroy()
          if (state.released) return
          state.tunnel = opened
          state.settle()
        })
        state.outbound.end()
        return state
      }
    }),
    (state) =>
      Effect.sync(() => {
        state.released = true
        state.tunnel?.destroy()
        state.outbound.destroy()
      })
  )
  return yield* Effect.callback<Socket, TunnelFixtureError>((resume) => {
    made.settle = () => {
      if (made.failure !== undefined) {
        resume(Effect.fail(new TunnelFixtureError({ reason: made.failure.message })))
      } else if (made.tunnel !== undefined && made.status !== 200) {
        resume(Effect.fail(new TunnelFixtureError({ reason: `the proxy answered ${made.status}` })))
      } else if (made.tunnel !== undefined) {
        made.tunnel.setNoDelay(true)
        resume(Effect.succeed(made.tunnel))
      }
    }
    made.settle()
  })
})

/**
 * Sends a GET like `getThrough` and closes the connection as soon as the
 * answer starts, as a page does when it navigates away. Returns the status.
 */
export const leaveMidAnswer = (port: number, url: string, headers: ReadonlyArray<string>) =>
  Effect.callback<number>((resume) => {
    const socket = connect(port, "127.0.0.1")
    let buffered = ""
    socket.on("connect", () => socket.write(getRequest(url, headers)))
    socket.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("latin1")
      if (!buffered.includes("\r\n\r\n")) return
      socket.destroy()
      resume(Effect.succeed(statusOf(buffered)))
    })
    socket.on("error", () => socket.destroy())
    socket.on("close", () => resume(Effect.succeed(0)))
    return Effect.sync(() => socket.destroy())
  })

/**
 * Asks the proxy at `port` for a tunnel and leaves the request waiting until
 * `abandon` resets the connection, as a browser that gives up does.
 */
export const askForTunnel = (port: number, authority: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const socket = connect(port, "127.0.0.1")
      socket.on("error", () => socket.destroy())
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
      return { abandon: () => socket.resetAndDestroy() }
    }),
    ({ abandon }) => Effect.sync(abandon)
  )

/** Waits until `condition` holds, checking every 10 milliseconds, and fails after `limit`. */
export const eventually = (condition: () => boolean, limit: Duration.Input = "2 seconds") =>
  Effect.gen(function*() {
    while (!condition()) yield* Effect.sleep("10 millis")
  }).pipe(Effect.timeout(limit))

/** Whether anything accepts connections on a loopback port. */
export const isListening = (port: number) =>
  Effect.callback<boolean>((resume) => {
    const socket = connect(port, "127.0.0.1")
    socket.once("connect", () => {
      socket.destroy()
      resume(Effect.succeed(true))
    })
    socket.once("error", () => resume(Effect.succeed(false)))
    return Effect.sync(() => socket.destroy())
  })

/**
 * A loopback port that nothing listens on. A port that was free a moment ago
 * can be given to the next listener that asks for any free port, a test's own
 * site among them, and then leads somewhere. The system gives listeners and
 * connections that ask for any port one from a range above 1023 by default,
 * and no test listens on this one, so it leads nowhere. Chrome allows it.
 */
export const unusedPort = 2

/** A request an HTTP/2 site received: its path, its headers, the connection it came on, from 1, and when it came. */
export interface Http2Asked {
  readonly path: string
  readonly headers: IncomingHttpHeaders
  readonly connection: number
  /** On this process's monotonic clock, in milliseconds. */
  readonly at: number
}

/**
 * A site over HTTP/2 that listens on 127.0.0.1, with a certificate made for
 * the run for `name`, an address or a name that resolves there, and answers
 * each request as `answer` does; with each request it received and each
 * session, in the order they came.
 */
export const makeHttp2Site = (answer: (stream: ServerHttp2Stream, asked: Http2Asked) => void, name = "127.0.0.1") =>
  Effect.gen(function*() {
    const { key, cert } = yield* makeCertificate(name)
    const asked: Array<Http2Asked> = []
    const sessions: Array<ServerHttp2Session> = []
    const server = createSecureServer({ key, cert })
    server.on("session", (session) => sessions.push(session))
    server.on("stream", (stream, headers) => {
      const received = {
        path: String(headers[":path"]),
        headers,
        connection: sessions.findIndex((session) => session === stream.session) + 1,
        at: performance.now()
      }
      asked.push(received)
      // A client cancels a stream once it has read what it reads, which ends the stream here with an error.
      stream.on("error", () => undefined)
      answer(stream, received)
    })
    const port = yield* listen(server, new Set<Socket>())
    return { origin: `https://${name}:${port}`, certificates: cert, asked, sessions }
  })
