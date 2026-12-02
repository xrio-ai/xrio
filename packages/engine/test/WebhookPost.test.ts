// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { HttpUrl, webhookHeaders } from "@xrio/contract"
import { Clock, Effect, Schema } from "effect"
import * as diagnostics from "node:diagnostics_channel"
import {
  ClientRequest,
  createServer as createHttpServer,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse
} from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { createServer as createTcpServer, type Socket } from "node:net"
import * as WebhookPost from "../src/WebhookPost.ts"
import { listen, makeCertificate } from "./Servers.ts"

const url = Schema.decodeSync(HttpUrl)

/** A request a stand-in receiver was sent, whole. */
interface Delivered {
  readonly method: string
  readonly target: string
  readonly headers: IncomingMessage["headers"]
  readonly body: string
}

type Answer = (req: IncomingMessage, res: ServerResponse) => void

const ok: Answer = (_req, res) => res.writeHead(200).end()

/** Records each request whole, then answers it with `answer`. */
const recording = (delivered: Array<Delivered>, answer: Answer): RequestListener => (req, res) => {
  const chunks: Array<Buffer> = []
  req.on("data", (chunk: Buffer) => chunks.push(chunk))
  req.on("end", () => {
    delivered.push({
      method: req.method ?? "",
      target: req.url ?? "",
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8")
    })
    answer(req, res)
  })
}

/** A stand-in receiver on 127.0.0.1 over plain http, until the scope closes. */
const makeReceiver = (answer: Answer = ok) =>
  Effect.gen(function*() {
    const delivered: Array<Delivered> = []
    const port = yield* listen(createHttpServer(recording(delivered, answer)), new Set<Socket>())
    return { port, delivered }
  })

const body = new TextEncoder().encode(JSON.stringify({ kind: "crawl", id: "a", event: { type: "jobEnded" } }))

const attempt = (target: string): WebhookPost.WebhookAttempt => ({
  url: url(target),
  id: "job_1",
  signed: { timestamp: "1700000000", signature: "v1,c2lnbmF0dXJl" },
  body,
  endsBy: Date.now() + 5_000
})

/**
 * A stand-in receiver on 127.0.0.1 that answers the first bytes of a request
 * with `raw`, as written, then closes the connection.
 */
const makeRawReceiver = (raw: string) =>
  Effect.gen(function*() {
    const server = createTcpServer((socket) => {
      socket.once("data", () => socket.end(raw))
      socket.on("error", () => socket.destroy())
    })
    return { port: yield* listen(server, new Set<Socket>()) }
  })

/** Resolves every name to `addresses`, as a name an attacker controls may. */
const resolvingTo = (addresses: ReadonlyArray<string>) => () => Effect.succeed(addresses)

/**
 * A clock whose readings a test steps ahead, before any timer of a try is
 * seen to run out: only its readings step, and its timers stay `base`'s,
 * which on the test clock do not move.
 */
const steppingClock = (base: Clock.Clock) => {
  let offset = 0
  const wall = () => base.currentTimeMillisUnsafe() + offset
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: wall,
    currentTimeMillis: Effect.sync(wall),
    currentTimeNanosUnsafe: () => BigInt(wall()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(wall()) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: base.monotonicTimeNanos,
    sleep: (duration) => base.sleep(duration)
  }
  return {
    clock,
    step: (millis: number) => {
      offset += millis
    }
  }
}

describe("WebhookPost.check", () => {
  it.effect("refuses a private, loopback, link-local or cloud-metadata host with forbidden_target", () =>
    Effect.gen(function*() {
      const webhooks = yield* WebhookPost.make({ allow: [] })
      for (
        const target of [
          "https://127.0.0.1/hook",
          "https://127.1/hook",
          "https://[::1]/hook",
          "https://169.254.169.254/latest",
          "https://10.0.0.1/hook",
          "https://localhost/hook",
          "https://printer.local/hook",
          "https://receiver/hook"
        ]
      ) {
        const error = yield* Effect.flip(webhooks.check(url(target)))
        assert.strictEqual(error._tag, "ForbiddenTarget", target)
      }
    }))

  it.effect("names the URL's origin alone, since a webhook's path and query often hold its own secret", () =>
    Effect.gen(function*() {
      const webhooks = yield* WebhookPost.make({ allow: [] })
      const error = yield* Effect.flip(
        webhooks.check(url("https://127.0.0.1:8443/services/T0/B0/pathsecret?token=querysecret"))
      )
      assert.strictEqual(error.url, "https://127.0.0.1:8443")
      assert.include(error.message, "https://127.0.0.1:8443")
      assert.include(error.message, "loopback")
      assert.notInclude(error.message, "secret")
    }))

  it.effect("takes plain http only to a destination the allow-list opens", () =>
    Effect.gen(function*() {
      const webhooks = yield* WebhookPost.make({ allow: ["127.0.0.1", "receiver.example", "10.1.0.0/16"] })
      const refused = yield* Effect.flip(webhooks.check(url("http://example.com/hook")))
      assert.include(refused.message, "plain http")
      yield* webhooks.check(url("https://example.com/hook"))
      for (const target of ["http://127.0.0.1:8080/hook", "http://receiver.example/hook", "http://10.1.2.3/hook"]) {
        yield* webhooks.check(url(target))
      }
    }))

  it.effect("opens only what the webhooks' own list names", () =>
    Effect.gen(function*() {
      const webhooks = yield* WebhookPost.make({ allow: ["10.1.0.0/16"] })
      yield* webhooks.check(url("https://10.1.2.3/hook"))
      const error = yield* Effect.flip(webhooks.check(url("https://10.2.0.1/hook")))
      assert.strictEqual(error._tag, "ForbiddenTarget")
    }))

  it.effect("refuses an allow-list entry that is not a host, an address or a range", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(WebhookPost.make({ allow: ["10.0.0.0/8", "10.0.0.0/33"] }))
      // The webhooks' own error, which tells it from an entry of the pages' list, naming the entry.
      assert.deepStrictEqual([error._tag, error.entry], ["InvalidWebhookAllowEntry", "10.0.0.0/33"])
    }))
})

describe("WebhookPost.post", () => {
  it.live("refuses a loopback literal the list does not open, sending nothing", () =>
    Effect.scoped(Effect.gen(function*() {
      const receiver = yield* makeReceiver()
      const webhooks = yield* WebhookPost.make({ allow: [] })
      const error = yield* Effect.flip(webhooks.post(attempt(`http://127.0.0.1:${receiver.port}/hook`)))
      assert.strictEqual(error._tag, "WebhookRefused")
      assert.deepStrictEqual(receiver.delivered, [])
    })))

  it.live("refuses a public name that resolves to loopback as it connects, which a check at submit cannot see", () =>
    Effect.scoped(Effect.gen(function*() {
      const receiver = yield* makeReceiver()
      const webhooks = yield* WebhookPost.make({ allow: [], resolve: resolvingTo(["127.0.0.1"]) })
      const target = `https://receiver.example:${receiver.port}/hook`
      yield* webhooks.check(url(target))
      const error = yield* Effect.flip(webhooks.post(attempt(target)))
      assert.strictEqual(error._tag, "WebhookRefused")
      assert.include(error.reason, "127.0.0.1")
      // One address refused refuses the name, though the one it would connect to first is opened.
      const mixed = yield* WebhookPost.make({ allow: ["127.0.0.1"], resolve: resolvingTo(["127.0.0.1", "::1"]) })
      const second = yield* Effect.flip(mixed.post(attempt(target)))
      assert.strictEqual(second._tag, "WebhookRefused")
      assert.deepStrictEqual(receiver.delivered, [])
    })))

  it.live("checks the URL again at each try, so a list that no longer opens it stops the delivery", () =>
    Effect.scoped(Effect.gen(function*() {
      const receiver = yield* makeReceiver()
      // A name only a private network resolves, on the list at submit and off
      // it at the try, whose address the list still opens: only the check of
      // the URL at the try refuses it.
      const target = `https://receiver:${receiver.port}/hook`
      const before = yield* WebhookPost.make({ allow: ["receiver"] })
      yield* before.check(url(target))
      const after = yield* WebhookPost.make({ allow: ["127.0.0.1"], resolve: resolvingTo(["127.0.0.1"]) })
      const error = yield* Effect.flip(after.post(attempt(target)))
      assert.strictEqual(error._tag, "WebhookRefused")
      assert.include(error.reason, "without a dot")
      // Plain http to a name the list does not name is refused at each try
      // too, though the address it resolves to is one the list opens: the
      // name is what the delivery is sent to.
      const opened = yield* WebhookPost.make({ allow: ["127.0.0.1"], resolve: resolvingTo(["127.0.0.1"]) })
      const plain = yield* Effect.flip(opened.post(attempt(`http://receiver.example:${receiver.port}/hook`)))
      assert.include(plain.reason, "plain http")
      assert.deepStrictEqual(receiver.delivered, [])
    })))

  it.live("follows no redirect: the redirect's status is the answer, and its target is sent nothing", () =>
    Effect.scoped(Effect.gen(function*() {
      const elsewhere = yield* makeReceiver()
      const receiver = yield* makeReceiver((_req, res) =>
        res.writeHead(307, { location: `http://127.0.0.1:${elsewhere.port}/taken` }).end()
      )
      const webhooks = yield* WebhookPost.make({ allow: ["127.0.0.1"] })
      const status = yield* webhooks.post(attempt(`http://127.0.0.1:${receiver.port}/hook`))
      assert.strictEqual(status, 307)
      assert.strictEqual(receiver.delivered.length, 1)
      assert.deepStrictEqual(elsewhere.delivered, [])
    })))

  it.live("posts the signed delivery to an allowed address, with its query and without its fragment", () =>
    Effect.scoped(Effect.gen(function*() {
      const receiver = yield* makeReceiver((_req, res) => res.writeHead(204).end())
      const webhooks = yield* WebhookPost.make({ allow: ["127.0.0.1"] })
      const status = yield* webhooks.post(attempt(`http://127.0.0.1:${receiver.port}/hook?team=a#part`))
      assert.strictEqual(status, 204)
      assert.strictEqual(receiver.delivered.length, 1)
      const [delivered] = receiver.delivered
      assert.strictEqual(delivered?.method, "POST")
      assert.strictEqual(delivered?.target, "/hook?team=a")
      assert.strictEqual(delivered?.body, new TextDecoder().decode(body))
      assert.strictEqual(delivered?.headers["content-type"], "application/json")
      assert.strictEqual(delivered?.headers["content-length"], String(body.length))
      assert.strictEqual(delivered?.headers[webhookHeaders.id], "job_1")
      assert.strictEqual(delivered?.headers[webhookHeaders.timestamp], "1700000000")
      assert.strictEqual(delivered?.headers[webhookHeaders.signature], "v1,c2lnbmF0dXJl")
      assert.strictEqual(delivered?.headers.host, `127.0.0.1:${receiver.port}`)
    })))

  it.live("connects to the addresses it checked over TLS, checking the certificate against the name", () =>
    Effect.scoped(Effect.gen(function*() {
      const { key, cert } = yield* makeCertificate("receiver.example")
      const delivered: Array<Delivered> = []
      const port = yield* listen(createHttpsServer({ key, cert }, recording(delivered, ok)), new Set<Socket>())
      const webhooks = yield* WebhookPost.make({
        allow: ["receiver.example"],
        resolve: resolvingTo(["127.0.0.1"]),
        certificates: cert
      })
      assert.strictEqual(yield* webhooks.post(attempt(`https://receiver.example:${port}/hook`)), 200)
      assert.strictEqual(delivered.length, 1)
      // A certificate for another name is refused, as a receiver's own name is what the connection checks.
      const other = yield* WebhookPost.make({
        allow: ["other.example"],
        resolve: resolvingTo(["127.0.0.1"]),
        certificates: cert
      })
      const error = yield* Effect.flip(other.post(attempt(`https://other.example:${port}/hook`)))
      assert.strictEqual(error._tag, "WebhookUnanswered")
      assert.strictEqual(delivered.length, 1)
    })))

  it.live("gives up on a receiver that does not answer within the try's time", () =>
    Effect.scoped(Effect.gen(function*() {
      // Takes the request and never answers it.
      const receiver = yield* makeReceiver(() => undefined)
      const webhooks = yield* WebhookPost.make({ allow: ["127.0.0.1"] })
      const error = yield* Effect.flip(
        webhooks.post({ ...attempt(`http://127.0.0.1:${receiver.port}/hook`), endsBy: Date.now() + 200 })
      )
      assert.strictEqual(error._tag, "WebhookUnanswered")
      assert.include(error.reason, "in time")
    })))

  it.live("says a name that does not resolve gets no answer", () =>
    Effect.gen(function*() {
      const webhooks = yield* WebhookPost.make({ allow: [], resolve: resolvingTo([]) })
      const error = yield* Effect.flip(webhooks.post(attempt("https://receiver.example/hook")))
      assert.strictEqual(error._tag, "WebhookUnanswered")
      assert.include(error.reason, "does not resolve")
    }))

  it.live("refuses port 0, which Node would send to the scheme's own port", () =>
    Effect.gen(function*() {
      const webhooks = yield* WebhookPost.make({ allow: ["127.0.0.1"] })
      for (const target of ["http://127.0.0.1:0/hook", "https://127.0.0.1:0/hook"]) {
        const refused = yield* Effect.flip(webhooks.check(url(target)))
        assert.include(refused.message, "port 0", target)
        const error = yield* Effect.flip(webhooks.post(attempt(target)))
        assert.strictEqual(error._tag, "WebhookRefused", target)
      }
    }))

  it.live("keeps an empty query's ? in the target the receiver sees", () =>
    Effect.scoped(Effect.gen(function*() {
      const receiver = yield* makeReceiver()
      const webhooks = yield* WebhookPost.make({ allow: ["127.0.0.1"] })
      assert.strictEqual(yield* webhooks.post(attempt(`http://127.0.0.1:${receiver.port}/hook?#part`)), 200)
      assert.strictEqual(receiver.delivered[0]?.target, "/hook?")
    })))

  it.live("takes a 101 as the answer at once, not at the try's time", () =>
    Effect.scoped(Effect.gen(function*() {
      const receiver = yield* makeRawReceiver(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n"
      )
      const webhooks = yield* WebhookPost.make({ allow: ["127.0.0.1"] })
      const status = yield* webhooks.post({
        ...attempt(`http://127.0.0.1:${receiver.port}/hook`),
        endsBy: Date.now() + 30_000
      }).pipe(Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(-1) }))
      assert.strictEqual(status, 101)
    })))

  it.live("takes an answer that comes before the body is read only once the whole body has gone out", () =>
    Effect.scoped(Effect.gen(function*() {
      // A body larger than a connection's buffers hold, and a receiver that
      // answers at once, then reads the body after a pause, so that the
      // answer comes while most of the body is still to be sent.
      const large = new Uint8Array(16 * 2 ** 20).fill(120)
      const read: Array<{ readonly bytes: number; readonly whole: boolean }> = []
      const port = yield* listen(
        createHttpServer((req, res) => {
          res.writeHead(200)
          res.flushHeaders()
          req.pause()
          let bytes = 0
          req.on("data", (chunk: Buffer) => bytes += chunk.length)
          req.on("end", () => {
            read.push({ bytes, whole: true })
            res.end()
          })
          req.on("aborted", () => read.push({ bytes, whole: false }))
          setTimeout(() => req.resume(), 200)
        }),
        new Set<Socket>()
      )
      const webhooks = yield* WebhookPost.make({ allow: ["127.0.0.1"] })
      const status = yield* webhooks.post({
        ...attempt(`http://127.0.0.1:${port}/hook`),
        body: large,
        endsBy: Date.now() + 30_000
      })
      assert.strictEqual(status, 200)
      while (read.length === 0) yield* Effect.sleep("10 millis")
      assert.deepStrictEqual(read, [{ bytes: large.length, whole: true }])
    })))

  it.effect("makes no request once the try's time has ended, however long the name took to resolve", () =>
    Effect.scoped(Effect.gen(function*() {
      let connected = 0
      const port = yield* listen(createTcpServer(() => connected += 1), new Set<Socket>())
      // The clock's readings step past the try's end as the name resolves.
      const base = yield* Clock.Clock
      const stepping = steppingClock(base)
      const webhooks = yield* WebhookPost.make({
        allow: ["receiver.test"],
        resolve: () =>
          Effect.sync(() => {
            stepping.step(600)
            return ["127.0.0.1"]
          })
      })
      const endsBy = base.currentTimeMillisUnsafe() + 500
      const error = yield* Effect.flip(
        webhooks.post({ ...attempt(`http://receiver.test:${port}/hook`), endsBy }).pipe(
          Effect.provideService(Clock.Clock, stepping.clock)
        )
      )
      assert.strictEqual(error._tag, "WebhookUnanswered")
      assert.include(error.reason, "ended before its request")
      // Given a moment to arrive, had one been made.
      yield* Effect.promise(() => new Promise((done) => setTimeout(done, 100)))
      assert.strictEqual(connected, 0)
    })))

  it.effect("makes no request once the try's time has ended while the request's options were built", () =>
    Effect.scoped(Effect.gen(function*() {
      let connected = 0
      const port = yield* listen(createTcpServer(() => connected += 1), new Set<Socket>())
      // The clock's readings step past the try's end as the request's options
      // are built, after every check of the try's own: the certificates are
      // read then, and reading them here takes the try's time, as a slow
      // step of the process's may. Node takes no certificates for plain http.
      const base = yield* Clock.Clock
      const stepping = steppingClock(base)
      const webhooks = yield* WebhookPost.make({
        allow: ["127.0.0.1"],
        get certificates() {
          stepping.step(600)
          return ""
        }
      })
      const endsBy = base.currentTimeMillisUnsafe() + 500
      const error = yield* Effect.flip(
        webhooks.post({ ...attempt(`http://127.0.0.1:${port}/hook`), endsBy }).pipe(
          Effect.provideService(Clock.Clock, stepping.clock)
        )
      )
      assert.strictEqual(error._tag, "WebhookUnanswered")
      assert.include(error.reason, "ended before its request")
      // Given a moment to arrive, had one been made.
      yield* Effect.promise(() => new Promise((done) => setTimeout(done, 100)))
      assert.strictEqual(connected, 0)
    })))

  it.live("takes a 101 that comes before the body has gone out at once, and closes its connection", () =>
    Effect.scoped(Effect.gen(function*() {
      const seen = { closed: false }
      const accepted: Array<Socket> = []
      const port = yield* listen(
        createTcpServer((socket) => {
          accepted.push(socket)
          // Answered at the request's first bytes, the body not read, so that
          // it cannot all go out: a 101 waited for it would come at the try's
          // end.
          socket.once("data", () => {
            socket.pause()
            socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n")
          })
          socket.on("close", () => seen.closed = true)
          socket.on("error", () => socket.destroy())
        }),
        new Set<Socket>()
      )
      const webhooks = yield* WebhookPost.make({ allow: ["127.0.0.1"] })
      const status = yield* webhooks.post({
        ...attempt(`http://127.0.0.1:${port}/hook`),
        body: new Uint8Array(16 * 2 ** 20).fill(120),
        endsBy: Date.now() + 30_000
      }).pipe(Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(-1) }))
      assert.strictEqual(status, 101)
      // Read now, and dropped, so that the client's close of the connection is seen.
      for (const socket of accepted) {
        socket.on("data", () => undefined)
        socket.resume()
      }
      for (let waited = 0; !seen.closed && waited < 200; waited++) yield* Effect.sleep("10 millis")
      assert.isTrue(seen.closed)
    })))

  it.live("takes an answer that is not a 2xx at once, though the receiver closes before the body has gone out", () =>
    Effect.scoped(Effect.gen(function*() {
      const port = yield* listen(
        createTcpServer((socket) => {
          // Answered at the request's first bytes, the body not read, and
          // closed as a receiver closes after an answer, so that no error
          // reaches the client.
          socket.once("data", () => {
            socket.pause()
            socket.end("HTTP/1.1 413 Content Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
          })
          socket.on("error", () => socket.destroy())
        }),
        new Set<Socket>()
      )
      const webhooks = yield* WebhookPost.make({ allow: ["127.0.0.1"] })
      const status = yield* webhooks.post({
        ...attempt(`http://127.0.0.1:${port}/hook`),
        body: new Uint8Array(16 * 2 ** 20).fill(120),
        endsBy: Date.now() + 30_000
      }).pipe(Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(-1) }))
      // At once, not at the try's end, which the body that cannot go out would otherwise wait for.
      assert.strictEqual(status, 413)
    })))

  it.live("ends a try at once when the connection closes without an answer", () =>
    Effect.scoped(Effect.gen(function*() {
      const receiver = yield* makeRawReceiver("")
      const webhooks = yield* WebhookPost.make({ allow: ["127.0.0.1"] })
      const error = yield* Effect.flip(
        webhooks.post({ ...attempt(`http://127.0.0.1:${receiver.port}/hook`), endsBy: Date.now() + 30_000 }).pipe(
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => Effect.fail(new WebhookPost.WebhookUnanswered({ reason: "the test's own time ended" }))
          })
        )
      )
      assert.strictEqual(error._tag, "WebhookUnanswered")
      assert.notInclude(error.reason, "time")
    })))

  it.live("destroys the request before it gives an answer that is not a 2xx, so that no upload goes on after the try", () =>
    Effect.scoped(Effect.gen(function*() {
      const port = yield* listen(
        createTcpServer((socket) => {
          // Answered at the request's first bytes, the body not read.
          socket.once("data", () => {
            socket.pause()
            socket.write("HTTP/1.1 413 Content Too Large\r\nContent-Length: 0\r\n\r\n")
          })
          socket.on("error", () => socket.destroy())
        }),
        new Set<Socket>()
      )
      // The request, as Node starts it.
      const started: Array<ClientRequest> = []
      const onStart = (message: unknown) => {
        if (typeof message === "object" && message !== null && "request" in message) {
          if (message.request instanceof ClientRequest) started.push(message.request)
        }
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => diagnostics.subscribe("http.client.request.start", onStart)),
        () => Effect.sync(() => diagnostics.unsubscribe("http.client.request.start", onStart))
      )
      const webhooks = yield* WebhookPost.make({ allow: ["127.0.0.1"] })
      const status = yield* webhooks.post({
        ...attempt(`http://127.0.0.1:${port}/hook`),
        body: new Uint8Array(16 * 2 ** 20).fill(120),
        endsBy: Date.now() + 30_000
      })
      // Read in the same step that `post` returned in, before anything else of the caller's runs.
      const destroyed = started.map((request) => request.destroyed)
      assert.strictEqual(status, 413)
      assert.deepStrictEqual(destroyed, [true])
    })))
})
