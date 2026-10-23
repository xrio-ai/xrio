// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { type Duration, Effect, FileSystem, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { createServer as createHttpServer, type IncomingMessage, request } from "node:http"
import { connect, createServer, isIP, type Server, type Socket } from "node:net"
import { createServer as createTlsServer } from "node:tls"
import { addressBytes, answer as dnsAnswer, questionOf } from "./DnsAnswers.ts"

/** Listens on a free loopback port until the scope closes. */
export const listen = (server: Server, connections: Set<Socket>) =>
  Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.on("connection", (socket: Socket) => {
        connections.add(socket)
        socket.on("close", () => connections.delete(socket))
      })
      server.listen(0, "127.0.0.1", () => {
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
}

/** A request as a site received it: its request line, and its headers in order. */
const receivedOf = (req: IncomingMessage): Received => {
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
 * How a fake proxy answers: opens tunnels (echoing what is sent through them)
 * and serves plain HTTP, answers every request with a status, never answers,
 * or resets the connection; or with `tunnels`, connects each CONNECT target
 * it names, as `host:port`, to that loopback port, and refuses any other
 * with 502.
 */
export type ProxyAnswer =
  | "tunnel"
  | "silent"
  | "reset"
  | number
  | { readonly tunnels: Readonly<Record<string, number>> }

/**
 * A stand-in for a residential proxy. It records every request's head and
 * answers as `answer` says. Absolute-form HTTP requests get a short response
 * when it opens tunnels.
 */
export const makeFakeProxy = (answer: ProxyAnswer = "tunnel") =>
  Effect.gen(function*() {
    const received: Array<Received> = []
    const connections = new Set<Socket>()
    let accepted = 0
    const server = createServer((socket) => {
      accepted += 1
      let buffered = Buffer.alloc(0)
      const onData = (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk])
        const end = buffered.indexOf("\r\n\r\n")
        if (end === -1) return
        socket.off("data", onData)
        const head = parseHead(buffered.subarray(0, end).toString("latin1"))
        received.push(head)
        const rest = buffered.subarray(end + 4)
        if (answer === "silent") return
        if (answer === "reset") {
          socket.resetAndDestroy()
        } else if (typeof answer === "number") {
          socket.end(`HTTP/1.1 ${answer} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
        } else if (typeof answer === "object") {
          const port = answer.tunnels[/^CONNECT (\S+) /.exec(head.line)?.[1] ?? ""]
          if (port === undefined) {
            socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
            return
          }
          const target = connect(port, "127.0.0.1", () => {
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
    return { port, received, accepted: () => accepted, open: () => connections.size }
  })

/** A test server could not be set up. */
class ServerSetupError extends Schema.TaggedError<ServerSetupError>()("ServerSetupError", {
  message: Schema.String
}) {}

/**
 * A certificate for `host`, a name or an address, made for this run alone
 * with `openssl` and valid for a day, with its key.
 */
const makeCertificate = Effect.fn("Servers.makeCertificate")(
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
    return {
      key: yield* fileSystem.readFileString(`${directory}/key.pem`),
      cert: yield* fileSystem.readFileString(`${directory}/cert.pem`)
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
 * A stand-in for a SOCKS5 proxy (RFC 1928, with RFC 1929's credentials): it
 * takes a user name and password when offered them, takes any, records each
 * request, and answers as `answer` says.
 */
export const makeFakeSocks5Proxy = (answer: Socks5Answer = "tunnel") =>
  Effect.gen(function*() {
    const received: Array<Socks5Received> = []
    const connections = new Set<Socket>()
    let accepted = 0
    const server = createServer((socket) => {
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
        } else if (typeof answer === "object") {
          const authority = parsed.target.type === 4
            ? `[${parsed.target.host}]:${parsed.target.port}`
            : `${parsed.target.host}:${parsed.target.port}`
          const port = answer.tunnels[authority]
          if (port === undefined) {
            socket.end(replyWith(4))
            return
          }
          const target = connect(port, "127.0.0.1", () => {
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
    const port = yield* listen(server, connections)
    return { port, received, accepted: () => accepted, open: () => connections.size }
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
  readonly body: string
  readonly type?: string
  readonly headers?: Readonly<Record<string, string>>
}

/** A site answering each path with its text, and 404 for any other, which records each request it receives. */
export const makeTextSite = (answers: Readonly<Record<string, TextAnswer>>) =>
  Effect.gen(function*() {
    const received: Array<Received> = []
    const connections = new Set<Socket>()
    const server = createHttpServer((req, res) => {
      received.push(receivedOf(req))
      const answer = answers[req.url ?? ""] ?? { status: 404, body: "not found" }
      res.writeHead(answer.status, { "content-type": answer.type ?? "text/plain", ...answer.headers })
      res.end(answer.body)
    })
    const port = yield* listen(server, connections)
    return { origin: `http://127.0.0.1:${port}`, received }
  })

/** A site that sends the start of a plain-text answer, `start`, and then nothing more. */
export const makeStalledSite = (start: string) =>
  Effect.gen(function*() {
    const connections = new Set<Socket>()
    const server = createHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" })
      res.write(start)
    })
    const port = yield* listen(server, connections)
    return { origin: `http://127.0.0.1:${port}/` }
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
export interface TunnelResult {
  readonly status: number
  /** What came back through the tunnel after sending `payload`, when it opened. */
  readonly echoed?: string
}

/** Asks the proxy at `port` for a tunnel to `authority` and, if it opens, sends `payload` through it. */
export const openTunnel = (port: number, authority: string, payload = "ping") =>
  Effect.callback<TunnelResult, Error>((resume) => {
    const req = request({ host: "127.0.0.1", port, method: "CONNECT", path: authority, agent: false })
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

/** A loopback port that nothing listens on: free a moment ago. */
export const unusedPort = Effect.callback<number>((resume) => {
  const server = createServer()
  server.listen(0, "127.0.0.1", () => {
    const address = server.address()
    server.close(() => resume(Effect.succeed(address !== null && typeof address === "object" ? address.port : 0)))
  })
})
