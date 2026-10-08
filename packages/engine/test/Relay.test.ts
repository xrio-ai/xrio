// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Scope } from "effect"
import * as Guard from "../src/Guard.ts"
import * as Relay from "../src/Relay.ts"
import {
  askForTunnel,
  eventually,
  getThrough,
  isListening,
  leaveMidAnswer,
  makeEchoServer,
  makeFakeProxy,
  makeForgetfulSite,
  makeHttpSite,
  makeStreamingSite,
  openTunnel
} from "./Servers.ts"

const username = "user-country-us-session-1"
// The characters a URL must encode in a password.
const password = "p@ss:50%"
const proxySource = (port: number): Relay.Route => ({
  _tag: "ProxySource",
  url: `http://${username}:${encodeURIComponent(password)}@127.0.0.1:${port}`
})
const credentials = `Proxy-Authorization: Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
const direct: Relay.Route = { _tag: "Direct" }

/** A Relay with the given allow-list, which resolves names only from `names`. */
const makeRelay = (
  allow: ReadonlyArray<string> = [],
  names: Readonly<Record<string, ReadonlyArray<string>>> = {},
  options: Relay.RelayOptions = {}
) =>
  Relay.make({ resolve: (host) => Effect.succeed(names[host] ?? []), ...options }).pipe(
    Effect.provide(Guard.layer({ allow }))
  )

describe("Relay through a Proxy Source", () => {
  it.live("opens tunnels through the proxy with the source's credentials", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy()
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(proxySource(proxy.port))
      const result = yield* openTunnel(port, "example.com:443", "hello")
      assert.deepStrictEqual(result, { status: 200, echoed: "hello" })
      assert.strictEqual(proxy.received[0]?.line, "CONNECT example.com:443 HTTP/1.1")
      assert.include(proxy.received[0]?.headers ?? [], credentials)
    }))

  it.live("refuses private destinations without contacting the proxy", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy()
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(proxySource(proxy.port))
      for (
        const authority of ["127.0.0.1:22", "[::1]:443", "localhost:80", "printer.local:631", "169.254.169.254:80"]
      ) {
        assert.strictEqual((yield* openTunnel(port, authority)).status, 403, authority)
      }
      assert.strictEqual(proxy.accepted(), 0)
    }))

  it.live("reports a proxy's refusal as a failed tunnel", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy(407)
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(proxySource(proxy.port))
      assert.strictEqual((yield* openTunnel(port, "example.com:443")).status, 502)
    }))

  it.live("reports a proxy that resets the connection as a failure", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy("reset")
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(proxySource(proxy.port))
      assert.strictEqual((yield* openTunnel(port, "example.com:443")).status, 502)
      assert.deepStrictEqual(yield* getThrough(port, "http://example.com/", ["Host", "example.com"]), {
        _tag: "Closed"
      })
    }))

  it.live("gives up on a tunnel that does not open in time", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy("silent")
      const relay = yield* makeRelay([], {}, { setupTimeout: "200 millis" })
      const { port } = yield* relay.open(proxySource(proxy.port))
      assert.strictEqual((yield* openTunnel(port, "example.com:443")).status, 502)
      yield* eventually(() => proxy.open() === 0)
    }))

  it.live("stops opening a tunnel the browser has given up on", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy("silent")
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(proxySource(proxy.port))
      const asked = yield* askForTunnel(port, "example.com:443")
      yield* eventually(() => proxy.received.length === 1)
      asked.abandon()
      yield* eventually(() => proxy.open() === 0)
    }))

  it.live("counts the bytes a Session sends and receives, through a tunnel and as plain HTTP", () =>
    Effect.gen(function*() {
      const site = yield* makeEchoServer
      const proxy = yield* makeFakeProxy()
      const relay = yield* makeRelay(["127.0.0.1"])
      const tunnelled = yield* relay.open(direct)
      yield* openTunnel(tunnelled.port, `127.0.0.1:${site.port}`, "hello")
      // Five bytes to the site and five back, still counted once the socket
      // closes; not the browser's own request to the Relay.
      yield* eventually(() => Effect.runSync(tunnelled.transferred) === 10)
      const proxied = yield* relay.open(proxySource(proxy.port))
      yield* getThrough(proxied.port, "http://example.com/", ["Host", "example.com"])
      // The request to the proxy, credentials included, and its whole answer.
      assert.isAbove(yield* proxied.transferred, credentials.length + "from upstream".length)
      assert.strictEqual(yield* tunnelled.transferred, 10)
    }))

  it.live("never goes direct when the proxy cannot be reached", () =>
    Effect.gen(function*() {
      const site = yield* makeEchoServer
      // The site is allowed and reachable, so a direct fallback would succeed.
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port } = yield* relay.open(proxySource(1))
      assert.strictEqual((yield* openTunnel(port, `127.0.0.1:${site.port}`)).status, 502)
    }))

  it.live("forwards plain HTTP with its headers in order and the source's credentials", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy()
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(proxySource(proxy.port))
      const headers = ["Host", "example.com", "Proxy-Connection", "keep-alive", "User-Agent", "Test", "Accept", "*/*"]
      const result = yield* getThrough(port, "http://example.com/page?x=1", headers)
      assert.deepStrictEqual(result, { _tag: "Response", status: 200, body: "from upstream" })
      const received = proxy.received[0]
      assert.strictEqual(received?.line, "GET http://example.com/page?x=1 HTTP/1.1")
      // Nothing else: Node's HTTP client would add `Connection: keep-alive`,
      // which a browser talking to a proxy does not send.
      assert.deepStrictEqual(received?.headers, [
        "Host: example.com",
        "Proxy-Connection: keep-alive",
        "User-Agent: Test",
        "Accept: */*",
        credentials
      ])
    }))

  it.live("keeps a header a request repeats as separate lines, which Node would join", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy()
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(proxySource(proxy.port))
      const headers = ["Host", "example.com", "Proxy-Connection", "keep-alive", "X-Repeat", "1", "X-Repeat", "2"]
      yield* getThrough(port, "http://example.com/", headers)
      const received = proxy.received[0]?.headers ?? []
      assert.deepStrictEqual(received.filter((line) => line.startsWith("X-Repeat")), ["X-Repeat: 1", "X-Repeat: 2"])
    }))

  it.live("keeps headers named __proto__ or with digits alone, in their place", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy()
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(proxySource(proxy.port))
      yield* getThrough(port, "http://example.com/a", ["Host", "example.com", "__proto__", "kept"])
      yield* getThrough(port, "http://example.com/b", ["Host", "example.com", "10", "ten", "2", "two"])
      const [first, second] = proxy.received.map((received) => received.headers)
      assert.deepStrictEqual(first?.slice(0, 2), ["Host: example.com", "__proto__: kept"])
      assert.deepStrictEqual(second?.slice(0, 3), ["Host: example.com", "10: ten", "2: two"])
    }))

  it.live("forwards a request that expects 100-continue", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy()
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(proxySource(proxy.port))
      const headers = ["Host", "example.com", "Proxy-Connection", "keep-alive", "Expect", "100-continue"]
      const result = yield* getThrough(port, "http://example.com/", headers)
      assert.deepStrictEqual(result, { _tag: "Response", status: 200, body: "from upstream" })
      assert.include(proxy.received[0]?.headers ?? [], "Expect: 100-continue")
    }))

  it.live("closes a plain-HTTP request whose credentials the proxy refuses, without answering", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy(407)
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(proxySource(proxy.port))
      assert.deepStrictEqual(yield* getThrough(port, "http://example.com/", ["Host", "example.com"]), {
        _tag: "Closed"
      })
    }))

  it.live("closes plain-HTTP requests to private destinations without answering", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy()
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(proxySource(proxy.port))
      const result = yield* getThrough(port, "http://10.0.0.1/", ["Host", "10.0.0.1"])
      assert.deepStrictEqual(result, { _tag: "Closed" })
      assert.strictEqual(proxy.accepted(), 0)
    }))
})

describe("Relay on a Direct route", () => {
  it.live("tunnels to the address it checked", () =>
    Effect.gen(function*() {
      const site = yield* makeEchoServer
      const relay = yield* makeRelay(["127.0.0.1"], { "service.example": ["127.0.0.1"] })
      const { port } = yield* relay.open(direct)
      assert.deepStrictEqual(yield* openTunnel(port, `service.example:${site.port}`, "hi"), {
        status: 200,
        echoed: "hi"
      })
    }))

  it.live("tries each address of a name in turn", () =>
    Effect.gen(function*() {
      const site = yield* makeEchoServer
      // Nothing listens on 127.0.0.2, so only the second address answers.
      const relay = yield* makeRelay(["127.0.0.0/8"], { "two.example": ["127.0.0.2", "127.0.0.1"] })
      const { port } = yield* relay.open(direct)
      assert.deepStrictEqual(yield* openTunnel(port, `two.example:${site.port}`, "hi"), { status: 200, echoed: "hi" })
    }))

  it.live("opens a name on the allow-list whatever it resolves to", () =>
    Effect.gen(function*() {
      const site = yield* makeEchoServer
      const relay = yield* makeRelay(["intranet.example"], { "intranet.example": ["127.0.0.1"] })
      const { port } = yield* relay.open(direct)
      assert.deepStrictEqual(yield* openTunnel(port, `intranet.example:${site.port}`, "hi"), {
        status: 200,
        echoed: "hi"
      })
    }))

  it.live("refuses a name when any of its addresses is forbidden", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay([], {
        "mixed.example": ["93.184.216.34", "10.0.0.1"],
        "private.example": ["192.168.1.1"],
        "rebound.example": ["127.0.0.1"]
      })
      const { port } = yield* relay.open(direct)
      for (const authority of ["mixed.example:443", "private.example:443", "rebound.example:443", "127.0.0.1:443"]) {
        assert.strictEqual((yield* openTunnel(port, authority)).status, 403, authority)
      }
    }))

  it.live("fails a name that does not resolve", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(direct)
      assert.strictEqual((yield* openTunnel(port, "nowhere.example:443")).status, 502)
    }))

  it.live("sends plain HTTP to the site as a browser without a proxy would", () =>
    Effect.gen(function*() {
      const site = yield* makeHttpSite()
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port } = yield* relay.open(direct)
      const host = `127.0.0.1:${site.port}`
      const headers = ["Host", host, "Proxy-Connection", "keep-alive", "User-Agent", "Test", "Accept", "*/*"]
      const result = yield* getThrough(port, `http://${host}/page?x=1`, headers)
      assert.deepStrictEqual(result, { _tag: "Response", status: 200, body: "from the site" })
      assert.deepStrictEqual(site.received[0], {
        line: "GET /page?x=1 HTTP/1.1",
        headers: [`Host: ${host}`, "Connection: keep-alive", "User-Agent: Test", "Accept: */*"]
      })
    }))
})

describe("Relay with plain HTTP", () => {
  it.live("sends the path and query exactly as the browser wrote them", () =>
    Effect.gen(function*() {
      const site = yield* makeHttpSite()
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port } = yield* relay.open(direct)
      const host = `127.0.0.1:${site.port}`
      yield* getThrough(port, `http://${host}/a^b{c}|d?e=f|g{h}`, ["Host", host])
      assert.strictEqual(site.received[0]?.line, "GET /a^b{c}|d?e=f|g{h} HTTP/1.1")
    }))

  it.live("passes on heads as large as a browser accepts", () =>
    Effect.gen(function*() {
      const large = "x".repeat(40_000)
      const site = yield* makeHttpSite({ "X-Large": large })
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port } = yield* relay.open(direct)
      const host = `127.0.0.1:${site.port}`
      const result = yield* getThrough(port, `http://${host}/`, ["Host", host, "Cookie", large])
      assert.deepStrictEqual(result, { _tag: "Response", status: 200, body: "from the site" })
      assert.include(site.received[0]?.headers ?? [], `Cookie: ${large}`)
    }))

  it.live("keeps one connection to a site for many requests", () =>
    Effect.gen(function*() {
      const warnings: Array<string> = []
      const onWarning = (warning: Error) => warnings.push(warning.name)
      yield* Effect.acquireRelease(
        Effect.sync(() => process.on("warning", onWarning)),
        () => Effect.sync(() => process.off("warning", onWarning))
      )
      const site = yield* makeHttpSite()
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port } = yield* relay.open(direct)
      const host = `127.0.0.1:${site.port}`
      for (let count = 0; count < 15; count += 1) {
        const result = yield* getThrough(port, `http://${host}/`, ["Host", host, "Proxy-Connection", "keep-alive"])
        assert.deepStrictEqual(result, { _tag: "Response", status: 200, body: "from the site" })
      }
      assert.deepStrictEqual(warnings, [])
    }))

  it.live("sends a request again when its kept-alive connection turns out to be closed", () =>
    Effect.gen(function*() {
      const site = yield* makeForgetfulSite
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port } = yield* relay.open(direct)
      const host = `127.0.0.1:${site.port}`
      for (const attempt of ["first", "second"]) {
        const result = yield* getThrough(port, `http://${host}/`, ["Host", host, "Proxy-Connection", "keep-alive"])
        assert.deepStrictEqual(result, { _tag: "Response", status: 200, body: "fresh" }, attempt)
      }
    }))

  it.live("abandons an answer the browser stops reading", () =>
    Effect.gen(function*() {
      const site = yield* makeStreamingSite
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port } = yield* relay.open(direct)
      const host = `127.0.0.1:${site.port}`
      assert.strictEqual(yield* leaveMidAnswer(port, `http://${host}/`, ["Host", host]), 200)
      yield* eventually(() => site.open() === 0)
    }))
})

describe("Relay ports", () => {
  it.live("closes a Session's port with its scope", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay()
      const scope = yield* Scope.make()
      const { port, proxyServer } = yield* relay.open(direct).pipe(Scope.provide(scope))
      assert.strictEqual(proxyServer, `http://127.0.0.1:${port}`)
      assert.isTrue(yield* isListening(port))
      yield* Scope.close(scope, Exit.void)
      assert.isFalse(yield* isListening(port))
    }))

  it.live("gives each Session its own port and route", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy()
      const site = yield* makeEchoServer
      const relay = yield* makeRelay(["127.0.0.1"])
      const proxied = yield* relay.open(proxySource(proxy.port))
      const directly = yield* relay.open(direct)
      assert.notStrictEqual(proxied.port, directly.port)
      assert.strictEqual((yield* openTunnel(directly.port, `127.0.0.1:${site.port}`)).status, 200)
      assert.strictEqual(proxy.accepted(), 0)
      assert.strictEqual((yield* openTunnel(proxied.port, "example.com:443")).status, 200)
      assert.strictEqual(proxy.accepted(), 1)
    }))

  it.effect("refuses a Proxy Source address it cannot use, without revealing its password", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay()
      for (
        const url of [
          "socks5://user:secret@proxy.example:1080",
          "not a url",
          "http://user:secret%zz@proxy.example:8080"
        ]
      ) {
        const error = yield* Effect.flip(relay.open({ _tag: "ProxySource", url }))
        assert.strictEqual(error._tag, "InvalidProxySource", url)
        assert.notInclude(JSON.stringify(error), "secret")
      }
    }))

  it.effect("accepts a Proxy Source address without a port or with the default one", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay()
      for (const url of ["http://user:pass@proxy.example", "http://user:pass@proxy.example:80"]) {
        assert.isTrue(Exit.isSuccess(yield* Effect.exit(relay.open({ _tag: "ProxySource", url }))), url)
      }
    }))
})
