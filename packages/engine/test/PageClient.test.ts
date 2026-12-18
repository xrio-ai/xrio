// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Layer, Schema, Scope } from "effect"
import { constants } from "node:http2"
import { createServer, type Socket } from "node:net"
import { createGzip, gzipSync } from "node:zlib"
import { HttpUrl } from "xrio-contract"
import * as Guard from "../src/Guard.ts"
import * as Monotonic from "../src/Monotonic.ts"
import * as PageClient from "../src/PageClient.ts"
import * as Politeness from "../src/Politeness.ts"
import * as Relay from "../src/Relay.ts"
import * as Site from "../src/Site.ts"
import { listen, makeFakeProxy, makeHttp2Site } from "./Servers.ts"

// The Engine's own HTTP/2 client, against a site over HTTP/2 at 127.0.0.1
// with a certificate made for the run.

/**
 * The client, trusting `certificates`, with a Guard that opens `allow`, the
 * names it resolves by `resolve`, and the Site limits `limits` give, or
 * `politeness`, shared with another client.
 */
const clientOf = (
  certificates: string,
  { allow = ["127.0.0.1"], limits = {}, politeness: given, resolve }: {
    readonly allow?: ReadonlyArray<string>
    readonly limits?: Politeness.SiteLimitsSettings
    readonly politeness?: Politeness.Politeness["Service"]
    readonly resolve?: (host: string) => Effect.Effect<ReadonlyArray<string>>
  } = {}
) =>
  Effect.gen(function*() {
    const politeness = given ?? (yield* Politeness.make(limits))
    const client = yield* PageClient.make({
      browserVersion: "159.0.8154.59",
      certificates,
      ...(resolve === undefined ? {} : { resolve })
    }).pipe(
      Effect.provide(Layer.mergeAll(
        Guard.layer({ allow }),
        relayLayer.pipe(Layer.provide(Guard.layer({ allow }))),
        Layer.succeed(Politeness.Politeness, politeness)
      ))
    )
    return { client, politeness }
  })

/** The Relay, whose own UDP sockets bind the loopback, so that nothing listens on the machine's network. */
const relayLayer = Relay.layer({ udpAddresses: { v4: "127.0.0.1", v6: "::1" } }).pipe(Layer.provide(NodeServices.layer))

/** A resolver that gives `localhost` 127.0.0.1, after `waitMs`, and every other name nothing. */
const localhostAfter = (waitMs: number) => (host: string) =>
  Effect.as(Effect.sleep(`${waitMs} millis`), host === "localhost" ? ["127.0.0.1"] : [])

/** A page whose results list ends with `</ol>`, then holds `rest`. */
const listed = (results: string, rest = "") => `<html><body><ol id="b_results">${results}</ol>${rest}</body></html>`

/** Where a page of `listed`'s may stop being read: just past its first `</ol>`. */
const pastList = (html: string) => {
  const at = html.indexOf("</ol>")
  return at === -1 ? undefined : at + "</ol>".length
}

const urlAt = (origin: string, path = "/search?q=night+trains") => Schema.decodeSync(HttpUrl)(`${origin}${path}`)

const askWithin = (ms: number) =>
  Effect.map(Monotonic.now, (now) => ({ readEnd: pastList, until: Monotonic.after(now, ms), route: direct }))

const direct: Relay.Route = { _tag: "Direct" }

describe("PageClient", () => {
  it.live(
    "asks for a page with one plain set of headers, a browser's user agent and no cookie, and reads it decoded until the parts it reads have come",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* makeHttp2Site((stream) => {
          stream.respond({ ":status": 200, "content-encoding": "gzip", "set-cookie": "session=1; Path=/" })
          // The results list, then the rest of the page, which never comes.
          const gzip = createGzip()
          gzip.pipe(stream)
          gzip.write(listed("<li>Night trains</li>").slice(0, -"</body></html>".length))
          gzip.flush()
        })
        const { client } = yield* clientOf(site.certificates)
        const started = performance.now()
        const page = yield* client.read(urlAt(site.origin), yield* askWithin(5_000))
        assert.isBelow(performance.now() - started, 4_000)
        assert.strictEqual(page.html, "<html><body><ol id=\"b_results\"><li>Night trains</li></ol>")
        assert.strictEqual(page.status, 200)
        assert.isAbove(page.bytes, 0)
        yield* client.read(urlAt(site.origin), yield* askWithin(5_000))
        const [first, second] = site.asked
        assert.strictEqual(first?.path, "/search?q=night+trains")
        assert.deepStrictEqual(
          Object.keys(first?.headers ?? {}).filter((name) => !name.startsWith(":")).toSorted(),
          ["accept", "accept-encoding", "accept-language", "user-agent"]
        )
        // A desktop Chrome's of the browser's major version, in the reduced form Chrome sends.
        assert.strictEqual(
          first?.headers["user-agent"],
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36"
        )
        assert.strictEqual(first?.headers.accept, "*/*")
        assert.strictEqual(first?.headers["accept-encoding"], "gzip")
        assert.strictEqual(first?.headers["accept-language"], "en-US,en;q=0.9")
        // The cookie the site set is not sent back.
        assert.isUndefined(second?.headers.cookie)
        assert.strictEqual(second?.headers["accept-language"], "en-US,en;q=0.9")
      }))
  )

  it.live("reads a page sent without encoding to its end when the parts it reads do not end in it", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* makeHttp2Site((stream) => {
        stream.respond({ ":status": 200 })
        stream.end("<html><body><p>Verify you are human</p></body></html>")
      })
      const { client } = yield* clientOf(site.certificates)
      const page = yield* client.read(urlAt(site.origin), yield* askWithin(5_000))
      assert.strictEqual(page.html, "<html><body><p>Verify you are human</p></body></html>")
    })))

  it.live(
    "keeps one connection across pages, each keeping the Site's interval after the one before, and makes another once it has closed",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* makeHttp2Site((stream) => {
          stream.respond({ ":status": 200, "content-encoding": "gzip" })
          stream.end(gzipSync(listed("<li>Night trains</li>")))
        })
        const intervalMs = 1_500
        const { client } = yield* clientOf(site.certificates, { limits: { intervalMs } })
        yield* client.read(urlAt(site.origin), yield* askWithin(10_000))
        yield* client.read(urlAt(site.origin), yield* askWithin(10_000))
        // The site closes the connection; the client's next page opens another, and waits for the interval there too.
        yield* Effect.callback<void>((resume) => {
          site.sessions[0]?.close(() => resume(Effect.void))
        })
        yield* Effect.sleep("100 millis")
        yield* client.read(urlAt(site.origin), yield* askWithin(10_000))
        const [first, second, third] = site.asked
        assert.deepStrictEqual(site.asked.map(({ connection }) => connection), [1, 1, 2])
        assert.isAtLeast((second?.at ?? 0) - (first?.at ?? 0), intervalMs - 50)
        assert.isAtLeast((third?.at ?? 0) - (second?.at ?? 0), intervalMs - 50)
      }))
  )

  it.live(
    "keeps the Site's interval for a page that waited for its place in flight behind another, on the kept connection too",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* makeHttp2Site((stream) => {
          setTimeout(() => {
            stream.respond({ ":status": 200 })
            stream.end(listed("<li>Night trains</li>"))
          }, 300)
        })
        const intervalMs = 1_000
        const { client } = yield* clientOf(site.certificates, { limits: { intervalMs, maxInFlight: 1 } })
        // A page before opens the connection to keep, and the interval since it passes, so that the first of the two pages below starts at once.
        yield* client.read(urlAt(site.origin), yield* askWithin(10_000))
        yield* Effect.sleep(`${intervalMs + 100} millis`)
        // Two Searches at once: the second waits for the first's place, and then for the interval since it started.
        const first = yield* Effect.forkChild(client.read(urlAt(site.origin), yield* askWithin(10_000)))
        yield* Effect.sleep("20 millis")
        const second = yield* Effect.forkChild(client.read(urlAt(site.origin), yield* askWithin(10_000)))
        yield* Fiber.join(first)
        yield* Fiber.join(second)
        const [, overlapping, queued] = site.asked
        assert.deepStrictEqual(site.asked.map(({ connection }) => connection), [1, 1, 1])
        assert.isAtLeast((queued?.at ?? 0) - (overlapping?.at ?? 0), intervalMs - 50)
      }))
  )

  it.live("closes, as it closes, every connection it opened, though two pages at once opened one each", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* makeHttp2Site((stream) => {
        stream.respond({ ":status": 200 })
        stream.end(listed("<li>Night trains</li>"))
      })
      const scope = yield* Scope.make()
      const { client } = yield* clientOf(site.certificates, { limits: { intervalMs: 0 } }).pipe(Scope.provide(scope))
      const ask = yield* askWithin(5_000)
      yield* Effect.all([client.read(urlAt(site.origin), ask), client.read(urlAt(site.origin), ask)], {
        concurrency: 2
      })
      assert.strictEqual(site.sessions.length, 2)
      yield* Scope.close(scope, Exit.void)
      yield* Effect.sleep("300 millis")
      assert.deepStrictEqual(site.sessions.map((session) => session.closed || session.destroyed), [true, true])
    })))

  it.live("fails a page the site answers with another status than 200, and holds the Site by that answer", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* makeHttp2Site((stream) => {
        stream.respond({ ":status": 503, "retry-after": "30" })
        stream.end("busy")
      })
      const { client, politeness } = yield* clientOf(site.certificates, { limits: { honorRetryAfter: true } })
      const error = yield* Effect.flip(client.read(urlAt(site.origin), yield* askWithin(5_000)))
      assert.strictEqual(error._tag, "PageClientFailed")
      assert.strictEqual(error.reason, "the site answered 503")
      assert.strictEqual(error.status, 503)
      assert.isFalse(error.unanswered)
      const held = yield* Effect.flip(
        politeness.checkHold(Site.of(urlAt(site.origin)), Monotonic.after(yield* Monotonic.now, 10_000))
      )
      assert.isTrue(held.bySiteLimits)
    })))

  it.live("tells a page the site never answered on the network apart, as one whose stream it reset", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* makeHttp2Site((stream) => {
        stream.close(constants.NGHTTP2_INTERNAL_ERROR)
      })
      const { client } = yield* clientOf(site.certificates)
      const error = yield* Effect.flip(client.read(urlAt(site.origin), yield* askWithin(5_000)))
      assert.match(error.reason, /^it got no answer: /)
      assert.isTrue(error.unanswered)
    })))

  it.live("asks nothing of a host the Guard refuses", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* makeHttp2Site((stream) => {
        stream.respond({ ":status": 200 })
        stream.end(listed(""))
      })
      const { client } = yield* clientOf(site.certificates, { allow: [] })
      const error = yield* Effect.flip(client.read(urlAt(site.origin), yield* askWithin(5_000)))
      assert.match(error.reason, /^the Guard refuses it: /)
      assert.strictEqual(site.asked.length, 0)
    })))

  it.live("fails a page whose site sent no headers by its time as unanswered, naming no part of its URL", () =>
    Effect.scoped(Effect.gen(function*() {
      // Takes the request and never answers it.
      const site = yield* makeHttp2Site(() => undefined)
      const { client, politeness } = yield* clientOf(site.certificates, { limits: { backoffMs: 5_000 } })
      const started = performance.now()
      const error = yield* Effect.flip(client.read(urlAt(site.origin), yield* askWithin(300)))
      assert.isBelow(performance.now() - started, 3_000)
      assert.strictEqual(error.reason, "it got no answer in time")
      assert.isTrue(error.unanswered)
      assert.strictEqual(site.asked.length, 1)
      // An answer none came of holds the Site, as any request its site did not answer does.
      const held = yield* Effect.flip(
        politeness.checkHold(Site.of(urlAt(site.origin)), Monotonic.after(yield* Monotonic.now, 100))
      )
      assert.isTrue(held.bySiteLimits)
    })))

  it.live("fails a page its Site's limits gave no turn by its time, sending nothing, as one the site did answer", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* makeHttp2Site((stream) => {
        stream.respond({ ":status": 503, "retry-after": "30" })
        stream.end("busy")
      })
      const { client } = yield* clientOf(site.certificates, { limits: { honorRetryAfter: true } })
      yield* Effect.flip(client.read(urlAt(site.origin), yield* askWithin(5_000)))
      const error = yield* Effect.flip(client.read(urlAt(site.origin), yield* askWithin(5_000)))
      assert.match(error.reason, /^its Site's limits gave it no turn: /)
      assert.isFalse(error.unanswered)
      assert.strictEqual(site.asked.length, 1)
    })))

  it.live("fails a page whose stream the site closed before its headers, at once, as unanswered", () =>
    Effect.scoped(Effect.gen(function*() {
      // Closed without an error code, as by a cancel, which gives the client neither an error nor a response.
      const site = yield* makeHttp2Site((stream) => {
        stream.close(constants.NGHTTP2_NO_ERROR)
      })
      const { client } = yield* clientOf(site.certificates)
      const started = performance.now()
      const error = yield* Effect.flip(client.read(urlAt(site.origin), yield* askWithin(5_000)))
      assert.isBelow(performance.now() - started, 2_000)
      assert.strictEqual(error.reason, "its stream closed before its headers came")
      assert.isTrue(error.unanswered)
    })))

  it.live("starts a page's turn once its connection is made, so that a slow lookup takes nothing of the interval", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* makeHttp2Site((stream) => {
        stream.respond({ ":status": 200 })
        stream.end(listed("<li>Night trains</li>"))
      }, "localhost")
      const intervalMs = 1_000
      const politeness = yield* Politeness.make({ intervalMs })
      const slow = yield* clientOf(site.certificates, {
        allow: ["localhost"],
        politeness,
        resolve: localhostAfter(600)
      })
      const ready = yield* clientOf(site.certificates, {
        allow: ["localhost"],
        politeness,
        resolve: localhostAfter(0)
      })
      // The ready client keeps a connection, its page long enough ago that the interval has passed.
      yield* ready.client.read(urlAt(site.origin), yield* askWithin(5_000))
      yield* Effect.sleep(`${intervalMs + 100} millis`)
      // A page that needs a new connection, its name slow to resolve, then one on the kept connection.
      const first = yield* Effect.forkChild(slow.client.read(urlAt(site.origin), yield* askWithin(5_000)))
      yield* Effect.sleep("50 millis")
      yield* ready.client.read(urlAt(site.origin), yield* askWithin(5_000))
      yield* Fiber.join(first)
      const [, one, other] = site.asked.toSorted((a, b) => a.at - b.at)
      assert.isAtLeast(Math.abs((other?.at ?? 0) - (one?.at ?? 0)), intervalMs - 50)
    })))

  it.live("sends nothing on a kept connection that closed while its page waited for its start, nor holds or spaces the Site", () =>
    Effect.scoped(Effect.gen(function*() {
      const site = yield* makeHttp2Site((stream) => {
        stream.respond({ ":status": 200 })
        stream.end(listed("<li>Night trains</li>"))
      })
      const intervalMs = 800
      const { client, politeness } = yield* clientOf(site.certificates, { limits: { intervalMs } })
      yield* client.read(urlAt(site.origin), yield* askWithin(5_000))
      // Another request of the Site in flight, so that the next page's start waits for the interval.
      const other = yield* politeness.turn(Site.of(urlAt(site.origin)), Monotonic.after(yield* Monotonic.now, 5_000))
      yield* other.start
      const page = yield* Effect.forkChild(Effect.flip(client.read(urlAt(site.origin), yield* askWithin(5_000))))
      yield* Effect.sleep("200 millis")
      yield* Effect.callback<void>((resume) => {
        site.sessions[0]?.close(() => resume(Effect.void))
      })
      const error = yield* Fiber.join(page)
      assert.strictEqual(error.reason, "its connection closed before the page was asked for")
      assert.strictEqual(site.asked.length, 1)
      yield* politeness.checkHold(Site.of(urlAt(site.origin)), Monotonic.after(yield* Monotonic.now, 100))
      // It took no start, so the Site's next request waits only for the interval after the request before it.
      const next = yield* politeness.turn(Site.of(urlAt(site.origin)), Monotonic.after(yield* Monotonic.now, 5_000))
      const asked = performance.now()
      yield* next.start
      assert.isBelow(performance.now() - asked, intervalMs / 2)
    })))
})

/** The Route of a Session whose sticky session is `standin`, through a stand-in Proxy Source at `port`. */
const routeThrough = (port: number): Relay.Route => ({
  _tag: "ProxySource",
  url: `http://user-session-standin:secret@127.0.0.1:${port}`
})

describe("PageClient through a Proxy Source", () => {
  // A made-up name, which a stand-in Proxy Source at 127.0.0.1 tunnels to the test's site.
  const host = "results.example.com"

  it.live("reads each page by the Route through a Relay port and a connection of its own, resolving no name on the machine", () =>
    Effect.scoped(Effect.gen(function*() {
      const body = gzipSync(listed("<li>Night trains</li>"))
      const site = yield* makeHttp2Site((stream) => {
        stream.respond({ ":status": 200, "content-encoding": "gzip" })
        stream.end(body)
      }, host)
      const proxy = yield* makeFakeProxy({ tunnels: { [`${host}:443`]: Number(new URL(site.origin).port) } })
      const resolved: Array<string> = []
      const { client } = yield* clientOf(site.certificates, {
        resolve: (name) => Effect.sync(() => resolved.push(name)).pipe(Effect.as([]))
      })
      const route = routeThrough(proxy.port)
      const first = yield* client.read(urlAt(`https://${host}`), { ...(yield* askWithin(5_000)), route })
      const second = yield* client.read(urlAt(`https://${host}`), { ...(yield* askWithin(5_000)), route })
      assert.strictEqual(first.html, "<html><body><ol id=\"b_results\"><li>Night trains</li></ol>")
      assert.deepStrictEqual(resolved, [])
      assert.deepStrictEqual(proxy.received.map((received) => received.line), [
        `CONNECT ${host}:443 HTTP/1.1`,
        `CONNECT ${host}:443 HTTP/1.1`
      ])
      assert.notStrictEqual(first.connection, second.connection)
      assert.deepStrictEqual(site.asked.map((asked) => asked.connection), [1, 2])
      // What the source carried, the TLS handshake and the headers beside the body.
      assert.isAbove(first.bytes, body.length)
    })))

  it.live("fails a page the Proxy Source gives no tunnel as unanswered, sending nothing, and naming no part of its Route", () =>
    Effect.scoped(Effect.gen(function*() {
      const proxy = yield* makeFakeProxy(502)
      const { client } = yield* clientOf("")
      const route = routeThrough(proxy.port)
      const error = yield* Effect.flip(client.read(urlAt(`https://${host}`), { ...(yield* askWithin(5_000)), route }))
      assert.isTrue(error.unanswered)
      assert.isFalse(error.dispatched)
      assert.strictEqual(proxy.accepted(), 1)
      for (const part of ["standin", "secret", String(proxy.port)]) assert.notInclude(error.reason, part)
    })))

  it.live("gives up on a page by its own time when the Proxy Source never answers its tunnel, and closes what it opened", () =>
    Effect.scoped(Effect.gen(function*() {
      const proxy = yield* makeFakeProxy("silent")
      const { client } = yield* clientOf("")
      const started = performance.now()
      const error = yield* Effect.flip(
        client.read(urlAt(`https://${host}`), { ...(yield* askWithin(500)), route: routeThrough(proxy.port) })
      )
      // Its own half second, not the Relay's half minute to open a tunnel; the exit's, as one that never answered.
      assert.isBelow(performance.now() - started, 2_000)
      assert.strictEqual(error.reason, "its Route set up no connection in time")
      assert.isTrue(error.unanswered)
      assert.isFalse(error.dispatched)
      yield* closedWithin(() => proxy.open(), 1_000)
    })))

  it.live("gives up on a page by its own time when its tunnel never carries the site's half of the handshake, and closes what it opened", () =>
    Effect.scoped(Effect.gen(function*() {
      // A site that takes the connection and reads it, so that it sees it close, but never says a word.
      const silent = new Set<Socket>()
      const port = yield* listen(createServer((socket) => socket.resume()), silent)
      const proxy = yield* makeFakeProxy({ tunnels: { [`${host}:443`]: port } })
      const { client } = yield* clientOf("")
      const started = performance.now()
      const error = yield* Effect.flip(
        client.read(urlAt(`https://${host}`), { ...(yield* askWithin(500)), route: routeThrough(proxy.port) })
      )
      assert.isBelow(performance.now() - started, 2_000)
      assert.strictEqual(error.reason, "its Route set up no connection in time")
      assert.isTrue(error.unanswered)
      assert.strictEqual(proxy.accepted(), 1)
      yield* closedWithin(() => proxy.open() + silent.size, 1_000)
    })))
})

/** Waits up to `ms` for `open` to count no connection, failing the test if it still counts one then. */
const closedWithin = (open: () => number, ms: number) =>
  Effect.gen(function*() {
    const until = performance.now() + ms
    while (open() > 0 && performance.now() < until) yield* Effect.sleep("20 millis")
    assert.strictEqual(open(), 0)
  })
