// SPDX-License-Identifier: AGPL-3.0-only
import { Duration, Effect, FileSystem } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { createHash, createPublicKey } from "node:crypto"
import { createServer as createHttp2Server } from "node:http2"
import { createServer as createTcpServer, type Socket } from "node:net"
import { Duplex } from "node:stream"
import { createSecureContext, TLSSocket } from "node:tls"
import { type Ends, endsOf } from "./Connection.ts"
import { ReferenceSetupError } from "./Setup.ts"
import {
  type ClientHello,
  clientHelloRecordsLength,
  type Http2Start,
  parseClientHello,
  parseHttp2Start
} from "./Tls.ts"

/** An HTTP/2 request as received: its pseudo-headers and headers in order, and its connection's ends. */
interface Http2Request {
  readonly rawHeaders: ReadonlyArray<string>
  readonly peer: Ends
}

/** What a ClientHello looked like on the wire, for a reader of the report, never compared. */
export interface Evidence {
  readonly records: string
  readonly extensionOrder: ReadonlyArray<number | "GREASE">
}

/**
 * What the TLS server tells its user, as connections and requests arrive,
 * each with its connection's ends: the same object for every event of one
 * connection.
 */
export interface TlsEvents {
  /**
   * A connection's ClientHello, or why it could not be read, and, as
   * evidence outside any comparison, its raw records in hexadecimal and its
   * extensions' wire order.
   */
  readonly hello: (
    hello: ClientHello | { readonly error: string },
    peer: Ends,
    evidence: Evidence
  ) => void
  /** An HTTP/2 connection's first frames, up to its first HEADERS frame. */
  readonly http2Start: (start: Http2Start | { readonly error: string }, peer: Ends) => void
  /**
   * A connection the browser closed cleanly before it sent anything over
   * TLS, with when: Chrome races connections and drops the losers. Evidence,
   * not a failure.
   */
  readonly abandoned: (when: string, peer: Ends) => void
  /** An HTTP/2 request, which the server answers with an empty page. */
  readonly request: (request: Http2Request) => void
}

/**
 * A certificate made for this run alone with `openssl`, for localhost, and the
 * base64 SHA-256 of its SubjectPublicKeyInfo, which the browsers trust it by
 * through `--ignore-certificate-errors-spki-list`: no trust store changes.
 */
const makeCertificate = Effect.fn("TlsServer.makeCertificate")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-reference-tls-" })
  const keyPath = `${directory}/key.pem`
  const certPath = `${directory}/cert.pem`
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
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost"
    ], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  ).pipe(Effect.flatMap((handle) => handle.exitCode), Effect.scoped)
  if (exitCode !== 0) {
    return yield* new ReferenceSetupError({
      message: `openssl could not make a certificate: it exited with ${exitCode}`
    })
  }
  const key = Buffer.from(yield* fileSystem.readFile(keyPath))
  const cert = Buffer.from(yield* fileSystem.readFile(certPath))
  const spki = createPublicKey(cert).export({ type: "spki", format: "der" })
  return { key, cert, pin: createHash("sha256").update(spki).digest("base64") }
}, Effect.scoped)

/**
 * Hands TLS a stream that first replays `head`, the bytes already read off
 * `socket` to find the ClientHello, then the rest of the socket's. TLSSocket
 * reads a net.Socket's native handle directly, which would lose `head`.
 */
const replaying = (socket: Socket, head: Buffer) => {
  const stream = new Duplex({
    read() {
      socket.resume()
    },
    write(chunk: Buffer, _encoding, done) {
      socket.write(chunk, done)
    },
    final(done) {
      socket.end(done)
    },
    destroy(error, done) {
      socket.destroy()
      done(error)
    }
  })
  stream.push(head)
  socket.on("data", (chunk: Buffer) => {
    if (!stream.push(chunk)) socket.pause()
  })
  socket.on("end", () => stream.push(null))
  socket.on("error", (error) => stream.destroy(error))
  return stream
}

/**
 * Passes a TLS connection's decrypted bytes on to HTTP/2, copying what the
 * client sent to `seen` on the way.
 */
const tapped = (inner: TLSSocket, seen: (chunk: Buffer) => void) => {
  const stream = new Duplex({
    read() {
      inner.resume()
    },
    write(chunk: Buffer, _encoding, done) {
      inner.write(chunk, done)
    },
    final(done) {
      inner.end(done)
    },
    destroy(error, done) {
      inner.destroy()
      done(error)
    }
  })
  inner.on("data", (chunk: Buffer) => {
    seen(chunk)
    if (!stream.push(chunk)) inner.pause()
  })
  inner.on("end", () => stream.push(null))
  inner.on("error", (error) => stream.destroy(error))
  return stream
}

/**
 * Serves HTTPS on a free port of 127.0.0.1 while the scope is open, with a
 * certificate for localhost, HTTP/2 only. It reads each connection's
 * ClientHello before TLS starts, and each HTTP/2 connection's first frames
 * after, and answers every request with an empty page. It answers each
 * ClientHello `answerAfter` after reading it, as a distant server would
 * answer; a connection the client closes meanwhile is abandoned during its
 * handshake.
 */
export const serveTls = Effect.fn("TlsServer.serveTls")(function*(
  events: TlsEvents,
  answerAfter: Duration.Duration = Duration.zero
) {
  const { cert, key, pin } = yield* makeCertificate()
  const secureContext = createSecureContext({ key, cert })
  const sessions = new WeakMap<object, Ends>()
  // The ends of the connection whose HTTP/2 session starts next.
  let peerOfNext: Ends = { client: { address: "", port: 0 }, server: { address: "", port: 0 } }
  const http2 = createHttp2Server()
  http2.on("session", (session) => {
    sessions.set(session, peerOfNext)
    // A failure after the first HEADERS frame, such as a header block HTTP/2
    // cannot decode, is recorded too: its first frames read as a good
    // connection's, and a run whose other connections made the request
    // would otherwise hide it.
    const failed = (what: string) =>
      events.http2Start({ error: `The HTTP/2 session ${what}` }, sessions.get(session) ?? peerOfNext)
    session.on("error", (error) => failed(`failed: ${error.message}`))
    session.on("frameError", (type, code) => failed(`could not send a frame of type ${type}: ${code}`))
    session.on("goaway", (code) => {
      if (code !== 0) failed(`was ended with error code ${code}`)
    })
  })
  http2.on("stream", (stream, _headers, _flags, rawHeaders) => {
    const session = stream.session
    const peer = (session === undefined ? undefined : sessions.get(session)) ?? peerOfNext
    events.request({ rawHeaders, peer })
    // Node raises no error for a stream the browser cancels, only for one it
    // resets as an error, which is recorded.
    stream.on("error", (error) => events.http2Start({ error: `An HTTP/2 stream failed: ${error.message}` }, peer))
    // A stream reset right after its HEADERS frame arrives already destroyed.
    if (stream.destroyed || stream.closed) return
    stream.respond({ ":status": 200, "content-type": "text/html", "cache-control": "no-store" })
    stream.end("<!DOCTYPE html><title>TLS</title>")
  })

  // Connections not yet finished: their socket, and their TLS if it started, not closed.
  let open = 0
  const sockets = new Set<Socket>()
  const connect = (socket: Socket) => {
    const peer = endsOf(socket, "server")
    open += 1
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    let closing = 1
    const finished = () => {
      closing -= 1
      if (closing === 0) open -= 1
    }
    socket.once("close", finished)
    let head = Buffer.alloc(0)
    let helloRead = false
    // A connection that closes partway through its ClientHello is recorded
    // too, rather than left out; one that sent nothing showed nothing.
    socket.once("close", () => {
      if (!helloRead && head.length > 0) {
        events.hello({ error: "The connection closed before its ClientHello was complete" }, peer, {
          records: head.toString("hex"),
          extensionOrder: []
        })
      }
    })
    const read = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk])
      const length = clientHelloRecordsLength(head)
      if (length === undefined) return
      helloRead = true
      socket.off("data", read)
      socket.pause()
      const records = head.subarray(0, length)
      const parsed = Effect.runSync(
        parseClientHello(records).pipe(Effect.catch((error) => Effect.succeed({ error: error.message })))
      )
      const evidence = (extensionOrder: Evidence["extensionOrder"]) => ({
        records: records.toString("hex"),
        extensionOrder
      })
      if ("error" in parsed) events.hello(parsed, peer, evidence([]))
      else events.hello(parsed.hello, peer, evidence(parsed.extensionOrder))
      let answered = false
      const answer = () => {
        answered = true
        const tls = new TLSSocket(replaying(socket, head), { isServer: true, secureContext, ALPNProtocols: ["h2"] })
        closing += 1
        tls.once("close", finished)
        // What TLS failed with, if it did: a connection the browser simply
        // abandons, as Chrome does with one that lost a race, fails nothing.
        let failure: string | undefined
        tls.on("error", (error) => {
          failure = error.message
          tls.destroy()
        })
        // TLS reads the socket through a stream of its own, which does not close it when the socket does.
        socket.once("close", () => tls.destroy())
        // A handshake that fails after the ClientHello is recorded too, or a
        // failed connection with the same ClientHello as a good one would vanish.
        let secured = false
        tls.once("close", () => {
          if (secured) return
          if (failure === undefined) events.abandoned("during its TLS handshake", peer)
          else events.http2Start({ error: `The TLS handshake failed: ${failure}` }, peer)
        })
        tls.once("secure", () => {
          secured = true
          let sent = Buffer.alloc(0)
          let started = false
          const startOf = (closed: boolean) =>
            Effect.runSync(
              parseHttp2Start(sent, closed).pipe(Effect.catch((error) => Effect.succeed({ error: error.message })))
            )
          // HTTP/2 starts on the client's first bytes. A session started at
          // once would send its SETTINGS to a client that may close without a
          // word, as Chrome closes a preconnected connection it does not need,
          // and Node's HTTP/2 over a stream can then write while that stream is
          // shutting down, which fails one of Node's internal assertions.
          let session = false
          const stream = tapped(tls, (data) => {
            if (!session) {
              session = true
              peerOfNext = peer
              http2.emit("connection", stream)
            }
            if (started) return
            sent = Buffer.concat([sent, data])
            const start = startOf(false)
            if (start === undefined) return
            started = true
            events.http2Start(start, peer)
          })
          // A connection that closes before its first request still sent its
          // first frames, or failed to, unless it sent nothing at all.
          tls.once("close", () => {
            if (started) return
            started = true
            if (sent.length === 0 && failure === undefined) {
              events.abandoned("after its TLS handshake, before HTTP/2", peer)
              return
            }
            events.http2Start(startOf(true) ?? { error: "The connection closed before its first frames" }, peer)
          })
        })
      }
      if (Duration.isZero(answerAfter)) answer()
      else {
        const answering = setTimeout(answer, Duration.toMillis(answerAfter))
        socket.once("close", () => {
          if (answered) return
          clearTimeout(answering)
          events.abandoned("during its TLS handshake", peer)
        })
      }
    }
    socket.on("data", read)
    socket.on("error", () => socket.destroy())
  }

  const server = yield* Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createTcpServer>, ReferenceSetupError>((resume) => {
      const started = createTcpServer(connect)
      started.once(
        "error",
        (error) => resume(Effect.fail(new ReferenceSetupError({ message: `The TLS fixture: ${error.message}` })))
      )
      started.listen(0, "127.0.0.1", () => resume(Effect.succeed(started)))
    }),
    (started) =>
      Effect.callback<void>((resume) => {
        // Closing waits for open connections, which a stuck one would hold forever.
        for (const socket of sockets) socket.destroy()
        started.close(() => resume(Effect.void))
        http2.close()
      })
  )
  const address = server.address()
  if (address === null || typeof address === "string") {
    return yield* new ReferenceSetupError({ message: "The TLS fixture has no port" })
  }
  return {
    port: address.port,
    pin,
    /** How many connections are still open, their captures perhaps unfinished. */
    open: () => open
  }
})
