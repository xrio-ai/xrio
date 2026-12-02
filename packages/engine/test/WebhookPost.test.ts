// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { HttpUrl, webhookHeaders } from "@xrio/contract"
import { Effect, Schema } from "effect"
import {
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
  maxWait: "5 seconds"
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
      const error = yield* Effect.flip(WebhookPost.make({ allow: ["10.0.0.0/33"] }))
      assert.strictEqual(error._tag, "InvalidAllowEntry")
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
        webhooks.post({ ...attempt(`http://127.0.0.1:${receiver.port}/hook`), maxWait: "200 millis" })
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
        maxWait: "30 seconds"
      }).pipe(Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(-1) }))
      assert.strictEqual(status, 101)
    })))

  it.live("ends a try at once when the connection closes without an answer", () =>
    Effect.scoped(Effect.gen(function*() {
      const receiver = yield* makeRawReceiver("")
      const webhooks = yield* WebhookPost.make({ allow: ["127.0.0.1"] })
      const error = yield* Effect.flip(
        webhooks.post({ ...attempt(`http://127.0.0.1:${receiver.port}/hook`), maxWait: "30 seconds" }).pipe(
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => Effect.fail(new WebhookPost.WebhookUnanswered({ reason: "the test's own time ended" }))
          })
        )
      )
      assert.strictEqual(error._tag, "WebhookUnanswered")
      assert.notInclude(error.reason, "time")
    })))
})
