// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import {
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Logger,
  type LogLevel,
  Option,
  References,
  Schedule,
  Schema,
  Scope,
  Tracer
} from "effect"
import { TestClock } from "effect/testing"
import * as diagnosticsChannel from "node:diagnostics_channel"
import { connect, Server, Socket } from "node:net"
import { endianness } from "node:os"
import * as ConnectUdp from "../src/ConnectUdp.ts"
import * as Guard from "../src/Guard.ts"
import * as Relay from "../src/Relay.ts"
import * as SocketCalls from "../src/SocketCalls.ts"
import * as Telemetry from "../src/Telemetry.ts"
import * as UrlNaming from "../src/UrlNaming.ts"
import { isolated } from "./Collector.ts"
import * as FfiProcess from "./FfiProcess.ts"
import { canRunAs, connectFromChild, otherWindowsAccount } from "./LoopbackClients.ts"
import { listenerInodes, stillListening } from "./ProcessListeners.ts"
import {
  askForTunnel,
  bodyTimesThrough,
  eventually,
  freePort,
  getHeadThrough,
  getThrough,
  isListening,
  leaveMidAnswer,
  makeAnsweringSite,
  makeEchoServer,
  makeFakeConnectUdpProxy,
  makeFakeProxy,
  makeFakeSocks5Proxy,
  makeForgetfulSite,
  makeHttpSite,
  makeNameResolver,
  makeSlowBodySite,
  makeStreamingSite,
  makeUdpEcho,
  openAssociation,
  openTunnel,
  secondWriteTimes,
  smallWrite,
  type Socks5Answer,
  tunnelThrough
} from "./Servers.ts"
import { tableOf } from "./SocketTables.ts"
import { stepWallClockBack } from "./WallClock.ts"

const username = "user-country-us-session-1"
// The characters a URL must encode in a password.
const password = "p@ss:50%"
const proxySource = (port: number): Relay.Route => ({
  _tag: "ProxySource",
  url: `http://${username}:${encodeURIComponent(password)}@127.0.0.1:${port}`
})
const credentials = `Proxy-Authorization: Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
const socks5Source = (port: number): Relay.Route => ({
  _tag: "ProxySource",
  url: `socks5://${username}:${encodeURIComponent(password)}@127.0.0.1:${port}`
})
const direct: Relay.Route = { _tag: "Direct" }

/** The Relay's own UDP sockets bind these in tests, so that nothing listens on the machine's network. */
const loopback = { v4: "127.0.0.1", v6: "::1" }

/**
 * A Relay with the given allow-list, which resolves names only from `names`, but a Proxy Source's own name
 * with the machine's resolver, and UDP sockets on the loopback.
 */
const makeRelay = (
  allow: ReadonlyArray<string> = [],
  names: Readonly<Record<string, ReadonlyArray<string>>> = {},
  options: Relay.RelayOptions = {}
) =>
  Relay.make({ resolve: (host) => Effect.succeed(names[host] ?? []), udpAddresses: loopback, ...options }).pipe(
    Effect.provide([Guard.layer({ allow }), NodeServices.layer])
  )

/**
 * Sends the Relay at `port` the request `head`, as the browser does, and
 * returns a way to leave without its answer, done once the Relay has closed
 * the connection too.
 */
const sendAndLeave = (port: number, head: string) =>
  Effect.callback<{ readonly leave: Effect.Effect<void> }>((resume) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(head)
      const leave = Effect.callback<void>((left) => {
        socket.once("close", () => left(Effect.void))
        socket.end()
      })
      resume(Effect.succeed({ leave }))
    })
    socket.on("error", () => socket.destroy())
    return Effect.sync(() => socket.destroy())
  })

describe("Relay.checkRoute", () => {
  // A word a URL parser reads as a scheme, or a path, when the scheme is left out.
  const Word = Schema.String.check(Schema.isPattern(/^[a-z0-9-]{0,20}$/u))

  it.effect.prop(
    "refuses a proxy written without its scheme without naming any part of it",
    [Word, Word],
    ([userWord, passwordWord]) =>
      Effect.gen(function*() {
        // Marked so that no word of the reason's own can be taken for them.
        const user = `qx${userWord}`
        const secret = `qz${passwordWord}`
        const error = yield* Effect.flip(
          Relay.checkRoute({ _tag: "ProxySource", url: `${user}:${secret}@proxy.example:8000` })
        )
        for (const part of [user, secret, "proxy.example"]) assert.notInclude(error.reason, part)
      })
  )
})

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

  it.live("counts nothing for a request whose connection to the proxy never opened", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay()
      const { port, transferred } = yield* relay.open(proxySource(1))
      // The request is written to the connection while it is still opening,
      // and never sent, since nothing listens on the proxy's port.
      assert.deepStrictEqual(yield* getThrough(port, "http://example.com/", ["Host", "example.com"]), {
        _tag: "Closed"
      })
      assert.strictEqual(yield* transferred, 0)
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

describe("Relay through a SOCKS5 Proxy Source", () => {
  it.live("opens tunnels through the proxy with the source's credentials, leaving names to it", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeSocks5Proxy()
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(socks5Source(proxy.port))
      for (const authority of ["example.com:443", "93.184.215.14:443", "[2606:2800:21f:cb07::6801]:8443"]) {
        assert.deepStrictEqual(yield* openTunnel(port, authority, "hello"), { status: 200, echoed: "hello" }, authority)
      }
      assert.deepStrictEqual(proxy.received.map((received) => received.target), [
        { type: 3, host: "example.com", port: 443 },
        { type: 1, host: "93.184.215.14", port: 443 },
        { type: 4, host: "2606:2800:21f:cb07:0:0:0:6801", port: 8443 }
      ])
      for (const received of proxy.received) {
        // Only the user name and password, which carries the session, then CONNECT.
        assert.deepStrictEqual(received.methods, [2])
        assert.deepStrictEqual(received.credentials, { user: username, password })
        assert.strictEqual(received.command, 1)
      }
    }))

  it.live("offers no authentication for a source without credentials", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeSocks5Proxy()
      const relay = yield* makeRelay()
      const { port } = yield* relay.open({ _tag: "ProxySource", url: `socks5://127.0.0.1:${proxy.port}` })
      assert.deepStrictEqual(yield* openTunnel(port, "example.com:443", "hello"), { status: 200, echoed: "hello" })
      assert.deepStrictEqual(proxy.received[0]?.methods, [0])
      assert.isUndefined(proxy.received[0]?.credentials)
    }))

  it.live("refuses private destinations without contacting the proxy", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeSocks5Proxy()
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(socks5Source(proxy.port))
      for (
        const authority of ["127.0.0.1:22", "[::1]:443", "localhost:80", "printer.local:631", "169.254.169.254:80"]
      ) {
        assert.strictEqual((yield* openTunnel(port, authority)).status, 403, authority)
      }
      assert.deepStrictEqual(yield* getThrough(port, "http://10.0.0.1/", ["Host", "10.0.0.1"]), { _tag: "Closed" })
      assert.strictEqual(proxy.accepted(), 0)
    }))

  it.live("reports each way the proxy refuses or fails as a failed tunnel", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay()
      for (const answer of [{ reply: 5 }, { reply: 2 }, "refuse credentials", "no method", "reset"] as const) {
        const proxy = yield* makeFakeSocks5Proxy(answer)
        const { port } = yield* relay.open(socks5Source(proxy.port))
        assert.strictEqual((yield* openTunnel(port, "example.com:443")).status, 502, JSON.stringify(answer))
        assert.deepStrictEqual(
          yield* getThrough(port, "http://example.com/", ["Host", "example.com"]),
          { _tag: "Closed" },
          JSON.stringify(answer)
        )
      }
    }))

  it.live("gives up on a tunnel or a plain-HTTP request whose tunnel does not open in time", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeSocks5Proxy("silent")
      const relay = yield* makeRelay([], {}, { setupTimeout: "200 millis" })
      const { port } = yield* relay.open(socks5Source(proxy.port))
      assert.strictEqual((yield* openTunnel(port, "example.com:443")).status, 502)
      assert.deepStrictEqual(yield* getThrough(port, "http://example.com/", ["Host", "example.com"]), {
        _tag: "Closed"
      })
      yield* eventually(() => proxy.open() === 0)
    }))

  it.live("stops opening a plain-HTTP request's tunnel once the browser has given up on it", () =>
    Effect.gen(function*() {
      // It takes the credentials, then never answers CONNECT.
      const proxy = yield* makeFakeSocks5Proxy("silent")
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(socks5Source(proxy.port))
      const asked = yield* sendAndLeave(port, "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n")
      yield* eventually(() => proxy.received.length === 1)
      yield* asked.leave
      // Well within the 30 seconds a tunnel may take to open.
      yield* eventually(() => proxy.open() === 0)
    }))

  it.live("never goes direct when the proxy cannot be reached", () =>
    Effect.gen(function*() {
      const site = yield* makeEchoServer
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port } = yield* relay.open({ _tag: "ProxySource", url: "socks5://user-session-1:pass@127.0.0.1:1" })
      assert.strictEqual((yield* openTunnel(port, `127.0.0.1:${site.port}`)).status, 502)
    }))

  it.live("sends plain HTTP to the site as a browser without a proxy would, over one tunnel kept alive", () =>
    Effect.gen(function*() {
      const site = yield* makeHttpSite()
      const proxy = yield* makeFakeSocks5Proxy({ tunnels: { [`site.example:${site.port}`]: site.port } })
      const relay = yield* makeRelay()
      const { port, transferred } = yield* relay.open(socks5Source(proxy.port))
      const host = `site.example:${site.port}`
      const headers = ["Host", host, "Proxy-Connection", "keep-alive", "User-Agent", "Test", "Accept", "*/*"]
      for (const path of ["/page?x=1", "/again"]) {
        const result = yield* getThrough(port, `http://${host}${path}`, headers)
        assert.deepStrictEqual(result, { _tag: "Response", status: 200, body: "from the site" }, path)
      }
      assert.deepStrictEqual(site.received, [
        {
          line: "GET /page?x=1 HTTP/1.1",
          headers: [`Host: ${host}`, "Connection: keep-alive", "User-Agent: Test", "Accept: */*"]
        },
        {
          line: "GET /again HTTP/1.1",
          headers: [`Host: ${host}`, "Connection: keep-alive", "User-Agent: Test", "Accept: */*"]
        }
      ])
      assert.strictEqual(proxy.received.length, 1, "The second request opened a tunnel of its own")
      assert.isAbove(yield* transferred, "from the site".length * 2)
    }))
})

/** The Proxy Source's failures the Engine's metrics have counted, by reason. */
const proxyErrors = Effect.gen(function*() {
  const counted: Partial<Record<Telemetry.ProxyErrorReason, number>> = {}
  for (const reason of Telemetry.ProxyErrorReason.literals) {
    const count = yield* Telemetry.proxyErrorsCounted(reason)
    if (count !== 0) counted[reason] = count
  }
  return counted
})

/** Waits, for up to two seconds, until the counted failures are `expected`, then checks them. */
const proxyErrorsBecome = (expected: Partial<Record<Telemetry.ProxyErrorReason, number>>) =>
  proxyErrors.pipe(
    Effect.repeat({
      until: (counted) => JSON.stringify(counted) === JSON.stringify(expected),
      schedule: Schedule.spaced("20 millis")
    }),
    Effect.timeoutOption("2 seconds"),
    Effect.andThen(proxyErrors),
    Effect.map((counted) => assert.deepStrictEqual(counted, expected))
  )

describe("Relay's count of the Proxy Source's failures", () => {
  it.live("counts an HTTP source that cannot be reached, refuses the credentials or refuses on its own", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay()
      const plain = ["Host", "example.com"]
      // A source whose port is closed, one whose name does not resolve, and
      // one whose name has two addresses, ::1 and 127.0.0.1 where localhost
      // has both, as on macOS, each tried in turn. The Relay looks up a Proxy
      // Source's name with the machine's resolver. A label longer than DNS's
      // 63 octets makes the lookup fail before any name server is asked, so
      // the case waits on nothing off the machine.
      const unreachableSources: ReadonlyArray<Relay.Route> = [
        proxySource(1),
        { _tag: "ProxySource", url: `http://user-session-1:pass@${"a".repeat(64)}.invalid:8080` },
        { _tag: "ProxySource", url: "http://user-session-1:pass@localhost:1" }
      ]
      for (const source of unreachableSources) {
        const unreachable = yield* relay.open(source)
        yield* openTunnel(unreachable.port, "example.com:443")
        yield* getThrough(unreachable.port, "http://example.com/", plain)
      }
      const refusingCredentials = yield* relay.open(proxySource((yield* makeFakeProxy(407)).port))
      yield* openTunnel(refusingCredentials.port, "example.com:443")
      yield* getThrough(refusingCredentials.port, "http://example.com/", plain)
      yield* openTunnel((yield* relay.open(proxySource((yield* makeFakeProxy(403)).port))).port, "example.com:443")
      yield* openTunnel((yield* relay.open(proxySource((yield* makeFakeProxy("reset")).port))).port, "example.com:443")
      // Answers that are not HTTP, or whose status line is not whole or not one of HTTP's.
      for (const raw of ["garbage\r\n\r\n", "HTTP/1.1 000 Broken\r\n\r\n", "HTTP/1.1 503garbage\r\n\r\n"]) {
        yield* openTunnel(
          (yield* relay.open(proxySource((yield* makeFakeProxy({ raw })).port))).port,
          "example.com:443"
        )
      }
      assert.deepStrictEqual(yield* proxyErrors, { unreachable: 6, credentials: 2, refused: 5 })
    }).pipe(isolated))

  it.live("counts a SOCKS5 source's own failures, those of its credentials apart", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay()
      const failing: ReadonlyArray<Socks5Answer> = ["refuse credentials", "no method", { reply: 2 }, "reset"]
      for (const answer of failing) {
        const { port } = yield* relay.open(socks5Source((yield* makeFakeSocks5Proxy(answer)).port))
        yield* openTunnel(port, "example.com:443")
        yield* getThrough(port, "http://example.com/", ["Host", "example.com"])
      }
      const unreachable = yield* relay.open({ _tag: "ProxySource", url: "socks5://user-session-1:pass@127.0.0.1:1" })
      yield* openTunnel(unreachable.port, "example.com:443")
      assert.deepStrictEqual(yield* proxyErrors, { unreachable: 1, credentials: 4, refused: 4 })
    }).pipe(isolated))

  it.live("counts no failure that can be the site's, through a source or Direct, nor a setup that takes too long", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay(["127.0.0.1"], {}, { setupTimeout: "200 millis" })
      const { port } = yield* relay.open(direct)
      assert.strictEqual((yield* openTunnel(port, "127.0.0.1:1")).status, 502)
      // How each kind of source reports a site it cannot reach.
      for (const status of [404, 500, 502, 503, 504]) {
        const http = yield* relay.open(proxySource((yield* makeFakeProxy(status)).port))
        assert.strictEqual((yield* openTunnel(http.port, "example.com:443")).status, 502)
      }
      for (const reply of [1, 3, 4, 5, 6]) {
        const socks = yield* relay.open(socks5Source((yield* makeFakeSocks5Proxy({ reply })).port))
        assert.strictEqual((yield* openTunnel(socks.port, "example.com:443")).status, 502)
      }
      // A target SOCKS5 cannot name, a name over 255 bytes, which the source is never asked for.
      const naming = yield* relay.open(socks5Source((yield* makeFakeSocks5Proxy()).port))
      assert.strictEqual((yield* openTunnel(naming.port, `${"label.".repeat(45)}example:443`)).status, 502)
      // A source still connecting to a site, or one that hangs: either can take too long.
      const silent = yield* relay.open(proxySource((yield* makeFakeProxy("silent")).port))
      assert.strictEqual((yield* openTunnel(silent.port, "example.com:443")).status, 502)
      assert.deepStrictEqual(yield* proxyErrors, {})
    }).pipe(isolated))

  it.live("counts a source's refusal of a UDP association the browser asks for, not of the question whether it carries UDP", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay(["127.0.0.1"])
      const refusingUdp = yield* relay.open(socks5Source((yield* makeFakeSocks5Proxy({ reply: 7 })).port))
      assert.isFalse(yield* refusingUdp.carriesUdp({ host: "127.0.0.1", port: 443 }))
      assert.deepStrictEqual(yield* proxyErrors, {})
      assert.strictEqual((yield* openAssociation(refusingUdp.port)).status, 502)
      assert.deepStrictEqual(yield* proxyErrors, { refused: 1 })
      // An HTTP source opens a CONNECT-UDP tunnel for each peer the association names.
      const peer = yield* makeUdpEcho()
      const refusingCredentials = yield* relay.open(proxySource((yield* makeFakeProxy(407)).port))
      const association = yield* openAssociation(refusingCredentials.port)
      assert.strictEqual(association.status, 101)
      association.send({ host: "127.0.0.1", port: peer.port }, "ping")
      yield* proxyErrorsBecome({ credentials: 1, refused: 1 })
      association.close()
      // A source that switches protocols, but not to CONNECT-UDP.
      const switching = yield* relay.open(proxySource((yield* makeFakeProxy(101)).port))
      const switched = yield* openAssociation(switching.port)
      switched.send({ host: "127.0.0.1", port: peer.port }, "ping")
      yield* proxyErrorsBecome({ credentials: 1, refused: 2 })
      switched.close()
    }).pipe(isolated))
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

/** A site that answers each pair of the tunnel test's writes. */
const answeringSite = makeAnsweringSite(2 * smallWrite.length)

describe("Relay's tunnels", () => {
  it.live("pass a second small write on within 20 ms at the median, on every Route, though the far end answers", () =>
    Effect.gen(function*() {
      const answers = 21
      const routes = [
        Effect.gen(function*() {
          const answering = yield* answeringSite
          const relay = yield* makeRelay(["127.0.0.1"])
          return {
            name: "Direct",
            site: answering,
            relay: yield* relay.open(direct),
            authority: `127.0.0.1:${answering.port}`
          }
        }),
        Effect.gen(function*() {
          const answering = yield* answeringSite
          const authority = `xrio.test:${answering.port}`
          const proxy = yield* makeFakeProxy({ tunnels: { [authority]: answering.port } })
          const relay = yield* makeRelay()
          return {
            name: "an HTTP source",
            site: answering,
            relay: yield* relay.open(proxySource(proxy.port)),
            authority
          }
        }),
        Effect.gen(function*() {
          const answering = yield* answeringSite
          const authority = `xrio.test:${answering.port}`
          const proxy = yield* makeFakeSocks5Proxy({ tunnels: { [authority]: answering.port } })
          const relay = yield* makeRelay()
          return {
            name: "a SOCKS5 source",
            site: answering,
            relay: yield* relay.open(socks5Source(proxy.port)),
            authority
          }
        })
      ]
      // Each Route is measured before any is checked, so that one Route's
      // failure does not hide another's.
      const failures: Array<string> = []
      for (const made of routes) {
        const { name, site: answering, relay, authority } = yield* made
        const times = yield* secondWriteTimes(yield* tunnelThrough(relay.port, authority), answering, answers)
        const middle = times.toSorted((a, b) => a - b)[Math.floor(answers / 2)] ?? Infinity
        if (middle >= 20) failures.push(`${name}: ${times.map((time) => time.toFixed(1)).join(", ")}`)
      }
      // What is timed is the second write's arrival at the site. The site
      // answers each pair, and on Linux an end that answers delays its
      // acknowledgement of the first write, by 40 ms or more, to send it
      // with its answer; the next hop's end does the same, the site's own or
      // a source's. With Nagle's algorithm on the Relay's way out, the second
      // write would wait for that acknowledgement; without it, it followed
      // within a millisecond on loopback. The middle time is held to 20 ms:
      // scheduling pauses would fail it too if they held at least 11 of the
      // 21 writes for 20 ms or more.
      assert.isEmpty(failures, failures.join("\n"))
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

  it.live("passes on an answer's head as it arrives, before its body", () =>
    Effect.gen(function*() {
      const site = yield* makeSlowBodySite("at last")
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port } = yield* relay.open(direct)
      const host = `127.0.0.1:${site.port}`
      // The site sends its body only once the head has reached the browser,
      // so a Relay that held the head until the body came would never pass
      // on either.
      const answer = yield* getHeadThrough(port, `http://${host}/`, { Host: host })
      assert.strictEqual(answer.status, 200)
      site.release()
      assert.strictEqual(yield* answer.body, "at last")
    }))

  it.live("sends an answer's body right after its head, on a connection the browser keeps", () =>
    Effect.gen(function*() {
      // The site writes each answer whole, head and body at once.
      const site = yield* makeHttpSite()
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port } = yield* relay.open(direct)
      const host = `127.0.0.1:${site.port}`
      const answers = 21
      const times = yield* bodyTimesThrough(
        port,
        `http://${host}/`,
        { Host: host, "Proxy-Connection": "keep-alive" },
        answers
      )
      assert.deepStrictEqual(times.map(({ status }) => status), Array.from({ length: answers }, () => 200))
      assert.deepStrictEqual(
        times.map(({ reused }) => reused),
        Array.from({ length: answers }, (_, index) => index > 0)
      )
      // The Relay writes the head on its own and the body after it. With
      // Nagle's algorithm on the browser's connection, the body waits for
      // the head's acknowledgement, which Linux delays by 40 ms or more on
      // every answer after the first; without it, the body follows within a
      // millisecond on loopback. The middle answer is held to 20 ms, about
      // half the shortest such delay. Scheduling pauses would fail it too if
      // they held at least 11 of the 21 answers for 20 ms or more. On
      // macOS the stall did not show: there the test passed with Nagle's
      // algorithm on as well.
      const middle = times.map(({ ms }) => ms).toSorted((a, b) => a - b)[Math.floor(answers / 2)] ?? Infinity
      assert.isBelow(middle, 20, times.map(({ ms }) => ms.toFixed(1)).join(", "))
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

  it.live("sends nothing for a browser that left while the site's name was resolving", () =>
    Effect.gen(function*() {
      const site = yield* makeHttpSite()
      const resolving = yield* Deferred.make<void>()
      const resolved = yield* Deferred.make<void>()
      const relay = yield* makeRelay(["slow.example"], {}, {
        resolve: () =>
          Deferred.succeed(resolving, undefined).pipe(
            Effect.andThen(Deferred.await(resolved)),
            Effect.as(["127.0.0.1"])
          )
      })
      const { port } = yield* relay.open(direct)
      const host = `slow.example:${site.port}`
      const browser = yield* sendAndLeave(port, `GET http://${host}/left HTTP/1.1\r\nHost: ${host}\r\n\r\n`)
      yield* Deferred.await(resolving)
      // The Relay has closed the connection before the name resolves.
      yield* browser.leave
      yield* Deferred.succeed(resolved, undefined)
      // A later request still gets through, and is the only one the site receives.
      const result = yield* getThrough(port, `http://${host}/later`, ["Host", host])
      assert.deepStrictEqual(result, { _tag: "Response", status: 200, body: "from the site" })
      assert.deepStrictEqual(site.received.map(({ line }) => line), ["GET /later HTTP/1.1"])
    }))
})

/** Asks the Relay at `port` for `name`'s addresses, as the browser does, and returns its status and answer. */
const askForName = (port: number, name: string) =>
  getThrough(port, `http://${Relay.nameRequestHost}/?name=${encodeURIComponent(name)}`, [
    "Host",
    Relay.nameRequestHost,
    "Proxy-Name-Request",
    "1"
  ]).pipe(
    Effect.map((result) =>
      result._tag === "Response" ? { status: result.status, body: JSON.parse(result.body) as unknown } : result
    )
  )

/** Sends the Relay at `port` a name request for `name`, as the browser does, and returns a way to leave without its answer. */
const askForNameAndLeave = (port: number, name: string) =>
  sendAndLeave(
    port,
    `GET http://${Relay.nameRequestHost}/?name=${encodeURIComponent(name)} HTTP/1.1\r\n`
      + `Host: ${Relay.nameRequestHost}\r\nProxy-Name-Request: 1\r\n\r\n`
  )

/** A name resolver's address, as the Relay's options take it. */
const resolverAt = (url: string) => Schema.decodeUnknownSync(Relay.NameResolverUrl)(url)

/** A Relay with `options` that records every name it asks the machine's resolver for, answering none. */
const makeRecordingRelay = (options: Relay.RelayOptions = {}) =>
  Effect.gen(function*() {
    const asked: Array<string> = []
    const relay = yield* Relay.make({
      resolve: (host) => Effect.sync(() => asked.push(host)).pipe(Effect.as([])),
      ...options
    }).pipe(Effect.provide([Guard.layer({ allow: [] }), NodeServices.layer]))
    return { relay, asked }
  })

describe("Relay name requests", () => {
  it.live("resolves a Direct Session's name with the machine's resolver, as the Guard allows", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay([], {
        "peer.example": ["93.184.215.14", "2606:2800:21f:cb07::6801"],
        "inside.example": ["93.184.215.14", "10.0.0.7"]
      })
      const { port } = yield* relay.open(direct)
      assert.deepStrictEqual(yield* askForName(port, "peer.example"), {
        status: 200,
        body: { addresses: ["93.184.215.14", "2606:2800:21f:cb07::6801"] }
      })
      // Read as a browser reads a host, as the Guard reads it.
      assert.deepStrictEqual(yield* askForName(port, "Peer.Example."), {
        status: 200,
        body: { addresses: ["93.184.215.14", "2606:2800:21f:cb07::6801"] }
      })
      // An address is its own answer, once the Guard allows it.
      assert.deepStrictEqual(yield* askForName(port, "93.184.215.14"), {
        status: 200,
        body: { addresses: ["93.184.215.14"] }
      })
      assert.deepStrictEqual(yield* askForName(port, "10.0.0.7"), { status: 403, body: {} })
      // A private address among a name's, as for a connection.
      assert.deepStrictEqual(yield* askForName(port, "inside.example"), { status: 403, body: {} })
      // Names that a system resolver sends to multicast DNS (RFC 6762, section 4).
      for (const name of ["peer.local", "peer.254.169.in-addr.arpa", "x.8.e.f.ip6.arpa"]) {
        assert.deepStrictEqual(yield* askForName(port, name), { status: 403, body: {} }, name)
      }
      assert.deepStrictEqual(yield* askForName(port, "none.example"), { status: 502, body: {} })
    }))

  it.live("resolves a name through the Proxy Source with the name resolver, never on the machine", () =>
    Effect.gen(function*() {
      const resolver = yield* makeNameResolver("resolver.test", {
        "peer.example": { A: ["93.184.215.14"], AAAA: ["2606:2800:21f:cb07::6801"] },
        "inside.example": { A: ["10.0.0.7"] },
        "one.example": { A: ["93.184.215.14"], AAAA: { status: 500 } }
      })
      const proxy = yield* makeFakeProxy({ tunnels: { "resolver.test:443": resolver.port } })
      const { relay, asked } = yield* makeRecordingRelay({
        nameResolver: resolverAt("https://resolver.test/dns-query"),
        nameResolverCertificates: resolver.certificates
      })
      const { port, transferred } = yield* relay.open(proxySource(proxy.port))
      assert.deepStrictEqual(yield* askForName(port, "peer.example"), {
        status: 200,
        body: { addresses: ["93.184.215.14", "2606:2800:21f:cb07::6801"] }
      })
      assert.sameDeepMembers(resolver.queries, [{ name: "peer.example", type: 1 }, { name: "peer.example", type: 28 }])
      // One tunnel per query, with the source's credentials, counted as the Session's, and closed after.
      assert.deepStrictEqual(proxy.received.map((received) => received.line), [
        "CONNECT resolver.test:443 HTTP/1.1",
        "CONNECT resolver.test:443 HTTP/1.1"
      ])
      for (const received of proxy.received) assert.include(received.headers, credentials)
      assert.isAbove(yield* transferred, 0)
      yield* eventually(() => proxy.open() === 0)
      // The addresses of the query that answered, when the other fails.
      assert.deepStrictEqual(yield* askForName(port, "one.example"), {
        status: 200,
        body: { addresses: ["93.184.215.14"] }
      })
      // A private address among the resolver's answers, a name it says does
      // not exist, a name only the machine's network answers, and an address.
      assert.deepStrictEqual(yield* askForName(port, "inside.example"), { status: 403, body: {} })
      assert.deepStrictEqual(yield* askForName(port, "none.example"), { status: 502, body: {} })
      assert.deepStrictEqual(yield* askForName(port, "peer.local"), { status: 403, body: {} })
      const queried = resolver.queries.length
      assert.deepStrictEqual(yield* askForName(port, "93.184.215.14"), {
        status: 200,
        body: { addresses: ["93.184.215.14"] }
      })
      assert.strictEqual(resolver.queries.length, queried, "The resolver was asked for an address")
      assert.deepStrictEqual(asked, [], "The machine's resolver was asked")
    }))

  it.live("resolves a name through a SOCKS5 source with the name resolver, never on the machine", () =>
    Effect.gen(function*() {
      const resolver = yield* makeNameResolver("resolver.test", {
        "peer.example": { A: ["93.184.215.14"], AAAA: ["2606:2800:21f:cb07::6801"] }
      })
      const proxy = yield* makeFakeSocks5Proxy({ tunnels: { "resolver.test:443": resolver.port } })
      const { relay, asked } = yield* makeRecordingRelay({
        nameResolver: resolverAt("https://resolver.test/dns-query"),
        nameResolverCertificates: resolver.certificates
      })
      const { port } = yield* relay.open(socks5Source(proxy.port))
      assert.deepStrictEqual(yield* askForName(port, "peer.example"), {
        status: 200,
        body: { addresses: ["93.184.215.14", "2606:2800:21f:cb07::6801"] }
      })
      // One tunnel per query, to the resolver by its name, with the source's credentials.
      assert.deepStrictEqual(proxy.received.map((received) => received.target), [
        { type: 3, host: "resolver.test", port: 443 },
        { type: 3, host: "resolver.test", port: 443 }
      ])
      for (const received of proxy.received) assert.deepStrictEqual(received.credentials, { user: username, password })
      assert.deepStrictEqual(asked, [], "The machine's resolver was asked")
    }))

  it.live("asks a name resolver given by its address, checking its certificate for that address", () =>
    Effect.gen(function*() {
      for (const [host, authority] of [["127.0.0.1", "127.0.0.1:443"], ["::1", "[::1]:443"]] as const) {
        const resolver = yield* makeNameResolver(host, { "peer.example": { A: ["93.184.215.14"] } })
        const proxy = yield* makeFakeProxy({ tunnels: { [authority]: resolver.port } })
        const { relay } = yield* makeRecordingRelay({
          nameResolver: resolverAt(`https://${authority.replace(":443", "")}/dns-query`),
          nameResolverCertificates: resolver.certificates
        })
        const { port } = yield* relay.open(proxySource(proxy.port))
        assert.deepStrictEqual(yield* askForName(port, "peer.example"), {
          status: 200,
          body: { addresses: ["93.184.215.14"] }
        }, host)
        assert.strictEqual(proxy.received[0]?.line, `CONNECT ${authority} HTTP/1.1`)
      }
    }))

  it.live("answers no address through a Proxy Source without a name resolver, and sends the name nowhere", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy()
      const { relay, asked } = yield* makeRecordingRelay()
      const { port } = yield* relay.open(proxySource(proxy.port))
      assert.deepStrictEqual(yield* askForName(port, "peer.example"), { status: 502, body: {} })
      assert.strictEqual(proxy.accepted(), 0)
      assert.deepStrictEqual(asked, [])
    }))

  it.live("answers no address when the name resolver or the Proxy Source fails, and asks the machine nothing", () =>
    Effect.gen(function*() {
      const failing = yield* makeNameResolver("resolver.test", {
        "peer.example": { A: { status: 500 }, AAAA: { status: 500 } },
        "huge.example": { A: "huge", AAAA: "huge" }
      })
      const { relay, asked } = yield* makeRecordingRelay({
        nameResolver: resolverAt("https://resolver.test/dns-query"),
        nameResolverCertificates: failing.certificates
      })
      const tunnels = yield* makeFakeProxy({ tunnels: { "resolver.test:443": failing.port } })
      const throughFailing = yield* relay.open(proxySource(tunnels.port))
      assert.deepStrictEqual(yield* askForName(throughFailing.port, "peer.example"), { status: 502, body: {} })
      // An answer longer than any answer to the query.
      assert.deepStrictEqual(yield* askForName(throughFailing.port, "huge.example"), { status: 502, body: {} })
      const refusing = yield* relay.open(proxySource((yield* makeFakeProxy(407)).port))
      assert.deepStrictEqual(yield* askForName(refusing.port, "peer.example"), { status: 502, body: {} })
      // A resolver whose certificate the Relay does not trust: one made for this run.
      const selfSigned = yield* makeNameResolver("resolver.test", { "peer.example": { A: ["93.184.215.14"] } })
      const untrusting = yield* makeRecordingRelay({ nameResolver: resolverAt("https://resolver.test/dns-query") })
      const unverified = yield* untrusting.relay.open(
        proxySource((yield* makeFakeProxy({ tunnels: { "resolver.test:443": selfSigned.port } })).port)
      )
      assert.deepStrictEqual(yield* askForName(unverified.port, "peer.example"), { status: 502, body: {} })
      assert.deepStrictEqual([...asked, ...untrusting.asked], [], "The machine's resolver was asked")
      // The resolver's failures are not the Proxy Source's.
      assert.deepStrictEqual(yield* proxyErrors, { credentials: 1 })
      yield* eventually(() => tunnels.open() === 0)
    }).pipe(isolated))

  it.live("gives up on a name that takes too long, or that the browser stops waiting for, closing its tunnels", () =>
    Effect.gen(function*() {
      const silent = yield* makeNameResolver("resolver.test", { "peer.example": { A: "silent", AAAA: "silent" } })
      const proxy = yield* makeFakeProxy({ tunnels: { "resolver.test:443": silent.port } })
      const { relay } = yield* makeRecordingRelay({
        nameResolver: resolverAt("https://resolver.test/dns-query"),
        nameResolverCertificates: silent.certificates,
        setupTimeout: "500 millis"
      })
      const { port } = yield* relay.open(proxySource(proxy.port))
      assert.deepStrictEqual(yield* askForName(port, "peer.example"), { status: 502, body: {} })
      yield* eventually(() => proxy.open() === 0)
      // A Proxy Source that never answers the tunnel's request.
      const silentProxy = yield* makeFakeProxy("silent")
      const throughSilent = yield* relay.open(proxySource(silentProxy.port))
      assert.deepStrictEqual(yield* askForName(throughSilent.port, "peer.example"), { status: 502, body: {} })
      yield* eventually(() => silentProxy.open() === 0)
      const patient = yield* makeRecordingRelay({
        nameResolver: resolverAt("https://resolver.test/dns-query"),
        nameResolverCertificates: silent.certificates
      })
      const opened = yield* patient.relay.open(proxySource(proxy.port))
      const queried = silent.queries.length
      const asked = yield* askForNameAndLeave(opened.port, "peer.example")
      // Its A and AAAA queries.
      yield* eventually(() => silent.queries.length === queried + 2)
      yield* asked.leave
      yield* eventually(() => proxy.open() === 0)
    }))

  it.live("treats a request without the browser's header as any request to an .invalid name, as a page sees it", () =>
    Effect.gen(function*() {
      const { relay, asked } = yield* makeRecordingRelay()
      const { port } = yield* relay.open(direct)
      const url = `http://${Relay.nameRequestHost}/?name=peer.example`
      assert.deepStrictEqual(yield* getThrough(port, url, ["Host", Relay.nameRequestHost]), { _tag: "Closed" })
      assert.deepStrictEqual(yield* getThrough(port, "http://other.invalid/", ["Host", "other.invalid"]), {
        _tag: "Closed"
      })
      // Resolved as any name a Direct Session asks for, never as a name request's name.
      assert.deepStrictEqual(asked, [Relay.nameRequestHost, "other.invalid"])
    }))
})

describe("Relay.NameResolverUrl", () => {
  it("is an absolute https URL without credentials", () => {
    const decode = Schema.decodeUnknownExit(Relay.NameResolverUrl)
    assert.isTrue(Exit.isSuccess(decode("https://resolver.test/dns-query?ct=application/dns-message")))
    for (
      const url of [
        "not a url",
        "http://resolver.test/dns-query",
        "https://user:secret@resolver.test/q",
        " https://resolver.test/"
      ]
    ) {
      assert.isTrue(Exit.isFailure(decode(url)), url)
    }
  })
})

/** Where a Session's IP echo endpoint is, the host its Route is asked to carry UDP to. */
const probe = { host: "echo.example", port: 443 }

describe("Relay UDP associations", () => {
  it.live("carries a Direct Session's datagrams from the machine, and their answers back", () =>
    Effect.gen(function*() {
      const peer = yield* makeUdpEcho()
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port, carriesUdp, transferred } = yield* relay.open(direct)
      assert.isTrue(yield* carriesUdp(probe))
      const association = yield* openAssociation(port)
      assert.strictEqual(association.status, 101)
      association.send({ host: "127.0.0.1", port: peer.port }, "ping")
      yield* eventually(() => association.received.length === 1)
      assert.deepStrictEqual(association.received, [{ peer: `127.0.0.1:${peer.port}`, payload: "echo:ping" }])
      // The context the browser assigned was acknowledged.
      assert.strictEqual(association.capsules[0], ConnectUdp.capsuleTypes.compressionAck)
      // From a socket of the Relay's own, not the browser's connection.
      assert.strictEqual(peer.received.length, 1)
      assert.isAbove(yield* transferred, "ping".length)
      association.close()
    }))

  it.live("sends nothing to a peer the Guard forbids", () =>
    Effect.gen(function*() {
      const peer = yield* makeUdpEcho()
      const relay = yield* makeRelay()
      const { port } = yield* relay.open(direct)
      const association = yield* openAssociation(port)
      association.send({ host: "127.0.0.1", port: peer.port }, "ping")
      association.send({ host: "169.254.169.254", port: 53 }, "ping")
      yield* Effect.sleep("200 millis")
      assert.deepStrictEqual(peer.received, [])
      assert.isFalse(association.closed())
      association.close()
    }))

  it.live("carries datagrams through a SOCKS5 source's UDP relay, which lasts as long as the association", () =>
    Effect.gen(function*() {
      const peer = yield* makeUdpEcho()
      const proxy = yield* makeFakeSocks5Proxy()
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port, carriesUdp } = yield* relay.open(socks5Source(proxy.port))
      assert.isTrue(yield* carriesUdp(probe))
      const association = yield* openAssociation(port)
      assert.strictEqual(association.status, 101)
      association.send({ host: "127.0.0.1", port: peer.port }, "ping")
      yield* eventually(() => association.received.length === 1)
      assert.deepStrictEqual(association.received, [{ peer: `127.0.0.1:${peer.port}`, payload: "echo:ping" }])
      assert.deepStrictEqual(proxy.relayed, [{ peer: `127.0.0.1:${peer.port}`, payload: "ping" }])
      // The probe's association and this one, each with the credentials; the probe's closed at once.
      assert.deepStrictEqual(proxy.received.map((received) => received.command), [3, 3])
      for (const received of proxy.received) assert.deepStrictEqual(received.credentials, { user: username, password })
      assert.strictEqual(proxy.open(), 1)
      association.close()
      yield* eventually(() => proxy.open() === 0)
    }))

  it.live("sends to a SOCKS5 relay named by the wildcard at the address the association reached, over IPv6", () =>
    Effect.gen(function*() {
      const peer = yield* makeUdpEcho("::1")
      const proxy = yield* makeFakeSocks5Proxy("tunnel", { host: "::1" })
      const relay = yield* makeRelay(["::1"])
      const { port } = yield* relay.open({
        _tag: "ProxySource",
        url: `socks5://${username}:${encodeURIComponent(password)}@[::1]:${proxy.port}`
      })
      const association = yield* openAssociation(port)
      association.send({ host: "::1", port: peer.port }, "ping")
      yield* eventually(() => association.received.length === 1)
      assert.deepStrictEqual(association.received, [{ peer: `::1:${peer.port}`, payload: "echo:ping" }])
      association.close()
    }))

  it.live("resolves a SOCKS5 relay given by a name before choosing its socket", () =>
    Effect.gen(function*() {
      const peer = yield* makeUdpEcho("::1")
      const proxy = yield* makeFakeSocks5Proxy("tunnel", { host: "::1", relayNamed: { name: "relay.test" } })
      const relay = yield* makeRelay(["::1"], { "relay.test": ["::1"] })
      const { port } = yield* relay.open({
        _tag: "ProxySource",
        url: `socks5://${username}:${encodeURIComponent(password)}@[::1]:${proxy.port}`
      })
      const association = yield* openAssociation(port)
      association.send({ host: "::1", port: peer.port }, "ping")
      yield* eventually(() => association.received.length === 1)
      assert.deepStrictEqual(association.received, [{ peer: `::1:${peer.port}`, payload: "echo:ping" }])
      association.close()
    }))

  it.live("says a SOCKS5 source whose relay has no port carries no UDP, and refuses its associations", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeSocks5Proxy("tunnel", { relayNamed: { port: 0 } })
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port, carriesUdp } = yield* relay.open(socks5Source(proxy.port))
      assert.isFalse(yield* carriesUdp(probe))
      assert.strictEqual((yield* openAssociation(port)).status, 502)
    }))

  it.live("drops a datagram for port 0 and carries the next", () =>
    Effect.gen(function*() {
      const peer = yield* makeUdpEcho()
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port } = yield* relay.open(direct)
      const association = yield* openAssociation(port)
      association.send({ host: "127.0.0.1", port: 0 }, "nowhere")
      association.send({ host: "127.0.0.1", port: peer.port }, "ping")
      yield* eventually(() => association.received.length === 1)
      assert.deepStrictEqual(peer.received.map((received) => received.payload), ["ping"])
      association.close()
    }))

  it.live("says a SOCKS5 source that refuses UDP carries none, and refuses its associations", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeSocks5Proxy({ reply: 7 })
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port, carriesUdp } = yield* relay.open(socks5Source(proxy.port))
      assert.isFalse(yield* carriesUdp(probe))
      assert.strictEqual((yield* openAssociation(port)).status, 502)
    }))

  it.live("carries datagrams through an HTTP source's CONNECT-UDP tunnels, one for each peer", () =>
    Effect.gen(function*() {
      const first = yield* makeUdpEcho()
      const second = yield* makeUdpEcho()
      const proxy = yield* makeFakeConnectUdpProxy
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port } = yield* relay.open(proxySource(proxy.port))
      const association = yield* openAssociation(port)
      assert.strictEqual(association.status, 101)
      association.send({ host: "127.0.0.1", port: first.port }, "one")
      association.send({ host: "127.0.0.1", port: first.port }, "two")
      association.send({ host: "127.0.0.1", port: second.port }, "three")
      yield* eventually(() => association.received.length === 3)
      assert.sameDeepMembers([...association.received], [
        { peer: `127.0.0.1:${first.port}`, payload: "echo:one" },
        { peer: `127.0.0.1:${first.port}`, payload: "echo:two" },
        { peer: `127.0.0.1:${second.port}`, payload: "echo:three" }
      ])
      assert.deepStrictEqual(proxy.received.map((received) => received.line), [
        `GET /.well-known/masque/udp/127.0.0.1/${first.port}/ HTTP/1.1`,
        `GET /.well-known/masque/udp/127.0.0.1/${second.port}/ HTTP/1.1`
      ])
      for (const received of proxy.received) {
        assert.include(received.headers, credentials)
        assert.include(received.headers, "Capsule-Protocol: ?1")
      }
      association.close()
      yield* eventually(() => proxy.open() === 0)
    }))

  it.live("says whether an HTTP source opens a CONNECT-UDP tunnel to the probe's host", () =>
    Effect.gen(function*() {
      const masque = yield* makeFakeConnectUdpProxy
      const plain = yield* makeFakeProxy()
      const relay = yield* makeRelay(["127.0.0.1"])
      const carrying = yield* relay.open(proxySource(masque.port))
      assert.isTrue(yield* carrying.carriesUdp({ host: "127.0.0.1", port: 443 }))
      assert.strictEqual(masque.received[0]?.line, "GET /.well-known/masque/udp/127.0.0.1/443/ HTTP/1.1")
      yield* eventually(() => masque.open() === 0)
      const notCarrying = yield* relay.open(proxySource(plain.port))
      assert.isFalse(yield* notCarrying.carriesUdp(probe))
      // A probe's host the Guard forbids is not asked about.
      assert.isFalse(yield* notCarrying.carriesUdp({ host: "10.0.0.1", port: 443 }))
      assert.strictEqual(plain.received.length, 1)
    }))

  it.live("closes an association that breaks the bound form's rules, and refuses other upgrade requests", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port } = yield* relay.open(direct)
      // Context 0, which has no meaning when bound to any peer.
      const zero = yield* openAssociation(port)
      zero.write(ConnectUdp.contextDatagram(0, Buffer.from("ping")))
      yield* eventually(() => zero.closed())
      // A second uncompressed context.
      const twice = yield* openAssociation(port)
      twice.write(ConnectUdp.assignUncompressed(4))
      yield* eventually(() => twice.closed())
      // An odd context, which only the Relay could assign.
      const odd = yield* openAssociation(port)
      odd.write(ConnectUdp.assignUncompressed(3))
      yield* eventually(() => odd.closed())
      // Without asking for the bound form, or to one target.
      const unbound = ConnectUdp.requestHead("any", `127.0.0.1:${port}`).replace("Connect-UDP-Bind: ?1\r\n", "")
      assert.strictEqual((yield* openAssociation(port, unbound)).status, 0)
      const connected = ConnectUdp.requestHead({ host: "127.0.0.1", port: 9 }, `127.0.0.1:${port}`)
      assert.strictEqual((yield* openAssociation(port, connected)).status, 0)
    }))

  it.live("closes its associations with the Session's port", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay(["127.0.0.1"])
      const scope = yield* Scope.make()
      const { port } = yield* relay.open(direct).pipe(Scope.provide(scope))
      const association = yield* openAssociation(port)
      assert.strictEqual(association.status, 101)
      yield* Scope.close(scope, Exit.void)
      yield* eventually(() => association.closed())
    }))
})

/**
 * What `ask` logs through a Session's port opened by a Fetch whose texts
 * follow `naming`, on a Relay that resolves names only from `names`.
 */
const loggedFor = (
  naming: UrlNaming.UrlNaming,
  ask: (port: number) => Effect.Effect<unknown, unknown>,
  names: Readonly<Record<string, ReadonlyArray<string>>> = {}
) =>
  withLogs(
    Effect.gen(function*() {
      const relay = yield* makeRelay([], names)
      const { port } = yield* relay.open(direct)
      yield* ask(port)
    }).pipe(Effect.provideService(UrlNaming.Current, naming)),
    ["Info"]
  ).pipe(Effect.map(({ logged }) => logged.map(({ annotations, message }) => [message, annotations])))

/**
 * The spans `ask` makes through a Session's port opened by a Fetch whose texts
 * follow `naming`, on a Relay that resolves names only from `names`, each as
 * the JSON of its name, its attributes and how it ended, with the fields of
 * any error it ended with, as a tracer receives them.
 */
const tracedFor = (
  naming: UrlNaming.UrlNaming,
  ask: (port: number) => Effect.Effect<unknown, unknown>,
  names: Readonly<Record<string, ReadonlyArray<string>>> = {}
) =>
  Effect.gen(function*() {
    const spans: Array<Tracer.Span> = []
    const tracer = Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options)
        spans.push(span)
        return span
      }
    })
    yield* Effect.gen(function*() {
      const relay = yield* makeRelay([], names)
      const { port } = yield* relay.open(direct)
      yield* ask(port)
    }).pipe(Effect.provideService(UrlNaming.Current, naming), Effect.provideService(Tracer.Tracer, tracer))
    // A span's exit may hold bigints, as the times in the rows of Windows' TCP
    // table that its read ends with, which JSON writes only as strings.
    return spans.map((span) =>
      JSON.stringify(
        [span.name, [...span.attributes], span.status._tag === "Ended" ? span.status.exit : "open"],
        (_, value: unknown) => typeof value === "bigint" ? value.toString() : value
      )
    )
  })

const callerText = UrlNaming.callerText("https://search.example.com")

/** A name a page could give, in another case and with the root's dot, which the Relay reads apart from that form. */
const pageName = "Night-Trains.Example."

/** A name that resolves to an address a page's own name server could make of what the page was given. */
const resolvingPrivately = { "night-trains.example": ["10.23.45.67"] }

describe("Relay's lines about a connection", () => {
  it.live("name neither the name nor the reason it does not resolve, in a Fetch whose URL is its caller's text", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* loggedFor(callerText, (port) => askForName(port, pageName)), [
        ["A name could not be resolved", {}]
      ])
    }))

  it.live("name a name that does not resolve, and why, for any other Fetch", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* loggedFor(UrlNaming.byDefault, (port) => askForName(port, pageName)), [
        ["A name could not be resolved", { name: pageName, reason: "night-trains.example does not resolve" }]
      ])
    }))

  it.live("name neither a tunnel's destination nor the address the Guard refuses, in a Fetch whose URL is its caller's text", () =>
    Effect.gen(function*() {
      const logged = yield* loggedFor(
        callerText,
        (port) => openTunnel(port, "night-trains.example:443"),
        resolvingPrivately
      )
      assert.deepStrictEqual(logged, [["The Guard refused a destination", {}]])
    }))

  it.live("trace nothing of the connections, in a Fetch whose URL is its caller's text", () =>
    Effect.gen(function*() {
      const traced = yield* tracedFor(
        callerText,
        (port) => openTunnel(port, "night-trains.example:443"),
        resolvingPrivately
      )
      for (const span of traced) {
        assert.notInclude(span, "night-trains")
        assert.notInclude(span, "10.23.45.67")
      }
    }))

  it.live("trace the connections for any other Fetch, the Guard's refusal with its destination", () =>
    Effect.gen(function*() {
      const traced = yield* tracedFor(
        UrlNaming.byDefault,
        (port) => openTunnel(port, "night-trains.example:443"),
        resolvingPrivately
      )
      assert.isTrue(traced.some((span) => span.includes("night-trains.example") && span.includes("10.23.45.67")))
    }))

  it.live("name a tunnel's destination the Guard refuses, and why, for any other Fetch", () =>
    Effect.gen(function*() {
      const logged = yield* loggedFor(
        UrlNaming.byDefault,
        (port) => openTunnel(port, "night-trains.example:443"),
        resolvingPrivately
      )
      assert.deepStrictEqual(logged, [[
        "The Guard refused a destination",
        { destination: "night-trains.example", reason: "it resolves to 10.23.45.67, a private network (RFC 1918)" }
      ]])
    }))
})

/** What `effect` gives, with what it logged at `levels`, warnings by default, and their annotations. */
const withLogs = <A, E, R>(effect: Effect.Effect<A, E, R>, levels: ReadonlyArray<LogLevel.Severity> = ["Warn"]) =>
  Effect.gen(function*() {
    const logged: Array<{
      readonly level: string
      readonly message: string
      readonly annotations: Readonly<Record<string, unknown>>
    }> = []
    const logger = Logger.make((entry) => {
      if (!levels.some((level) => level === entry.logLevel)) return
      const annotations = entry.fiber.getRef(References.CurrentLogAnnotations)
      logged.push({ level: entry.logLevel, message: String(entry.message), annotations })
    })
    const value = yield* effect.pipe(Effect.provide(Logger.layer([logger])))
    return { value, logged }
  })

/**
 * The sockets every server of this process accepts while the scope lasts,
 * as Node publishes them, by the port they were accepted on: what a test
 * reads to see how many bytes the Relay read of a connection. Node publishes
 * a socket after the server's handler has run. A socket the handler closed
 * has no port of its own left, but its server is still the one that accepted
 * it, while one the handler kept may have been handed to another server.
 */
const acceptedSockets = Effect.acquireRelease(
  Effect.sync(() => {
    const accepted: Array<{ readonly port: number | undefined; readonly socket: Socket }> = []
    const onAccept = (message: unknown) => {
      if (typeof message !== "object" || message === null || !("socket" in message)) return
      const socket = message.socket
      if (!(socket instanceof Socket)) return
      const server = "server" in socket && socket.server instanceof Server ? socket.server.address() : null
      const serverPort = server !== null && typeof server === "object" ? server.port : undefined
      accepted.push({ port: socket.localPort ?? serverPort, socket })
    }
    diagnosticsChannel.subscribe("net.server.socket", onAccept)
    return { accepted, onAccept }
  }),
  ({ onAccept }) => Effect.sync(() => diagnosticsChannel.unsubscribe("net.server.socket", onAccept))
).pipe(
  Effect.map(({ accepted }) => (port: number) =>
    accepted.filter((entry) => entry.port === port).map((entry) => entry.socket)
  )
)

/**
 * That a Relay built with `options` refuses every connection to a Session's
 * port: a tunnel, a plain-HTTP request and a UDP association each end with
 * the connection closed without an answer, and nothing reaches the Proxy
 * Source. So does a request without a Host header, which Node's HTTP server
 * would answer with a 400 once it read it. The Relay reads no byte of any of
 * them. Returns the warnings logged: one, for the first, since the Relay
 * warns of refusals at most once a minute.
 */
const assertRefused = (options: Relay.RelayOptions) =>
  Effect.gen(function*() {
    const proxy = yield* makeFakeProxy()
    const relay = yield* makeRelay([], {}, options)
    const acceptedOn = yield* acceptedSockets
    let relayPort = 0
    const { logged } = yield* withLogs(Effect.gen(function*() {
      const { port } = yield* relay.open(proxySource(proxy.port))
      relayPort = port
      assert.isTrue(Exit.isFailure(yield* Effect.exit(openTunnel(port, "example.com:443"))))
      assert.deepStrictEqual(yield* getThrough(port, "http://example.com/", ["Host", "example.com"]), {
        _tag: "Closed"
      })
      assert.deepStrictEqual(yield* getThrough(port, "http://example.com/", []), { _tag: "Closed" })
      const association = yield* openAssociation(port)
      assert.strictEqual(association.status, 0)
      assert.isTrue(association.closed())
    }))
    assert.strictEqual(proxy.accepted(), 0)
    // Not a byte of any of its four connections was read.
    assert.deepStrictEqual(acceptedOn(relayPort).map((socket) => socket.bytesRead), [0, 0, 0, 0])
    assert.strictEqual(logged.length, 1)
    assert.strictEqual(logged[0]?.annotations["refused"], 1)
    return logged
  })

/** A temporary directory, removed with the scope: one without Linux's tables, until a test writes some. */
const temporaryDirectory = Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.makeTempDirectoryScoped())
  .pipe(Effect.provide(NodeServices.layer))

/** Writes `tcp` and `tcp6` into `directory`. */
const writeTables = (directory: string, tcp: string, tcp6 = "") =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
    Effect.all([
      fileSystem.writeFileString(`${directory}/tcp`, tcp),
      fileSystem.writeFileString(`${directory}/tcp6`, tcp6)
    ])).pipe(Effect.provide(NodeServices.layer))

/** A plain-HTTP request to the port, which the Relay refuses: its connection closes without an answer. */
const refusedRequest = (port: number) =>
  Effect.gen(function*() {
    const result = yield* getThrough(port, "http://example.com/", ["Host", "example.com"])
    assert.deepStrictEqual(result, { _tag: "Closed" })
  })

/**
 * Connects to `port` from `localPort`, sends a plain-HTTP request, which a
 * Relay that admitted the connection would forward, and waits until the
 * Relay closes the connection. Whether `localPort` was free to connect
 * from: another socket may have taken it first.
 */
const closedFrom = (port: number, localPort: number) =>
  Effect.callback<boolean>((resume) => {
    let taken = false
    const socket = connect({ port, host: "127.0.0.1", localPort, localAddress: "127.0.0.1" }, () => {
      socket.write("GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n")
    })
    socket.on("error", (error: NodeJS.ErrnoException) => {
      taken = error.code === "EADDRINUSE"
      socket.destroy()
    })
    socket.on("close", () => resume(Effect.succeed(!taken)))
    // Reads any answer, so that the connection can end.
    socket.resume()
    return Effect.sync(() => socket.destroy())
  })

// Options naming another user than the Engine's as the browser's: on Windows
// the local system account, which runs no test, and elsewhere the next user
// by number.
const anotherBrowserUser: Relay.RelayOptions = process.platform === "win32"
  ? { browserAccount: "S-1-5-18" }
  : { browserUser: (process.getuid?.() ?? 0) + 1 }

// Linux, macOS and Windows tell the Relay which user a connection is from.
describe.runIf(["linux", "darwin", "win32"].includes(process.platform))("Relay users", () => {
  it.live("reads no byte of a connection it refuses, and reads a served one's", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy()
      const acceptedOn = yield* acceptedSockets
      const refused = yield* makeRelay([], {}, anotherBrowserUser)
      const { port: refusedPort } = yield* refused.open(proxySource(proxy.port))
      yield* refusedRequest(refusedPort)
      assert.isNotEmpty(acceptedOn(refusedPort))
      assert.deepStrictEqual(acceptedOn(refusedPort).map((socket) => socket.bytesRead), [0])
      // The control: a connection the Relay serves is read.
      const served = yield* makeRelay()
      const { port: servedPort } = yield* served.open(proxySource(proxy.port))
      yield* getThrough(servedPort, "http://example.com/", ["Host", "example.com"])
      assert.isAbove(acceptedOn(servedPort)[0]?.bytesRead ?? 0, 0)
    }))

  it.live("serves the browser's own user, from an IPv4 or an IPv6 socket", () =>
    Effect.gen(function*() {
      const site = yield* makeEchoServer
      const relay = yield* makeRelay(["127.0.0.1"])
      const { port } = yield* relay.open(direct)
      for (const host of ["127.0.0.1", "::ffff:127.0.0.1"]) {
        assert.deepStrictEqual(yield* openTunnel(port, `127.0.0.1:${site.port}`, "hi", host), {
          status: 200,
          echoed: "hi"
        }, host)
      }
    }))

  it.effect("warns of another user's refused connections at most once a minute, counting them", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy()
      const relay = yield* makeRelay([], {}, anotherBrowserUser)
      const { logged } = yield* withLogs(Effect.gen(function*() {
        const { port } = yield* relay.open(proxySource(proxy.port))
        for (let connection = 0; connection < 3; connection++) yield* refusedRequest(port)
        yield* TestClock.adjust("59 seconds")
        yield* refusedRequest(port)
        yield* TestClock.adjust("1 second")
        yield* refusedRequest(port)
      }))
      assert.deepStrictEqual(logged.map((entry) => entry.annotations["refused"]), [1, 4])
    }))

  it.effect("warns of refused connections again a minute later though the wall clock stepped back meanwhile", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy()
      const relay = yield* makeRelay([], {}, anotherBrowserUser)
      const { logged } = yield* withLogs(Effect.gen(function*() {
        const { port } = yield* relay.open(proxySource(proxy.port))
        yield* refusedRequest(port)
        yield* stepWallClockBack
        yield* TestClock.adjust("1 minute")
        yield* refusedRequest(port)
      }))
      assert.deepStrictEqual(logged.map((entry) => entry.annotations["refused"]), [1, 1])
    }))
})

// Linux's tables name the user of any connection's socket.
describe.runIf(process.platform === "linux")("Relay users on Linux", () => {
  it.live("closes another user's connections unread, with no answer, and logs whose they were", () =>
    Effect.gen(function*() {
      const user = process.getuid?.() ?? 0
      for (const entry of yield* assertRefused({ browserUser: user + 1 })) {
        assert.strictEqual(entry.message, "The Relay refused connections from another user")
        assert.strictEqual(entry.annotations["user"], user)
      }
    }))

  it.live("closes a connection unread, with no answer, when its user cannot be read, and logs why", () =>
    Effect.gen(function*() {
      // A directory without Linux's tables.
      const empty = yield* temporaryDirectory
      for (const entry of yield* assertRefused({ socketTables: empty })) {
        assert.strictEqual(entry.message, "The Relay refused connections whose user could not be read")
        assert.include(String(entry.annotations["reason"]), `${empty}/tcp could not be read`)
      }
    }))

  it.live("warns separately of each reason a connection's user cannot be read", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy()
      const directory = yield* temporaryDirectory
      const relay = yield* makeRelay([], {}, { socketTables: directory })
      const { logged } = yield* withLogs(Effect.gen(function*() {
        const { port } = yield* relay.open(proxySource(proxy.port))
        // First the tables cannot be read, then they list no such connection.
        yield* refusedRequest(port)
        yield* writeTables(directory, "")
        yield* refusedRequest(port)
      }))
      assert.strictEqual(logged.length, 2)
      assert.include(String(logged[0]?.annotations["reason"]), `${directory}/tcp could not be read`)
      assert.strictEqual(logged[1]?.annotations["reason"], `${directory} lists no such connection`)
      assert.deepStrictEqual(logged.map((entry) => entry.annotations["refused"]), [1, 1])
    }))

  it.live("notes a connection closed before its check at info level, not as a warning", () =>
    Effect.gen(function*() {
      const proxy = yield* makeFakeProxy()
      const directory = yield* temporaryDirectory
      const relay = yield* makeRelay([], {}, { socketTables: directory })
      const { logged } = yield* withLogs(
        Effect.gen(function*() {
          const { port } = yield* relay.open(proxySource(proxy.port))
          // The table lists the client's end with no process holding it, as
          // Linux does once the browser has closed a connection. A port taken
          // before the client binds it is never connected from: try another.
          let free = false
          while (!free) {
            const localPort = yield* freePort("127.0.0.1")
            const address = [127, 0, 0, 1]
            yield* writeTables(
              directory,
              tableOf([{ local: [address, localPort], remote: [address, port], user: 0, inode: 0 }], endianness())
            )
            free = yield* closedFrom(port, localPort)
          }
        }),
        ["Info", "Warn"]
      )
      assert.deepStrictEqual(logged.map((entry) => [entry.level, entry.message]), [
        ["Info", "The Relay refused connections closed before their check"]
      ])
      assert.strictEqual(proxy.accepted(), 0)
    }))
})

// macOS names only the sockets that the browser's user's processes hold.
describe.runIf(process.platform === "darwin")("Relay users on macOS", () => {
  it.live("closes a connection no process of the browser's user holds unread, with no answer, and logs why", () =>
    Effect.gen(function*() {
      const user = (process.getuid?.() ?? 0) + 1
      for (const entry of yield* assertRefused({ browserUser: user })) {
        assert.strictEqual(entry.message, "The Relay refused connections whose user could not be read")
        assert.strictEqual(entry.annotations["reason"], `no process of user ${user} holds it`)
      }
    }))

  it.live.runIf(process.platform === "darwin" && canRunAs("nobody"))(
    "closes another user's connection unread, with no answer",
    () =>
      Effect.gen(function*() {
        const proxy = yield* makeFakeProxy()
        const relay = yield* makeRelay()
        const { logged } = yield* withLogs(Effect.gen(function*() {
          const { port } = yield* relay.open(proxySource(proxy.port))
          const other = yield* connectFromChild(port, {
            user: "nobody",
            request: "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n"
          })
          assert.strictEqual(yield* other.closed, 0)
        }))
        assert.strictEqual(proxy.accepted(), 0)
        assert.deepStrictEqual(logged.map((entry) => [entry.message, entry.annotations["reason"]]), [
          [
            "The Relay refused connections whose user could not be read",
            `no process of user ${process.getuid?.()} holds it`
          ]
        ])
      })
  )

  it.live.runIf(FfiProcess.hasFfi)(
    "closes a connection unread, with no answer, when the system's process records cannot be read",
    () =>
      Effect.gen(function*() {
        for (const entry of yield* assertRefused({ libproc: "/nonexistent/libproc.dylib" })) {
          assert.strictEqual(entry.message, "The Relay refused connections whose user could not be read")
          assert.include(String(entry.annotations["reason"]), "/nonexistent/libproc.dylib could not be opened")
        }
      })
  )

  it.live.runIf(!FfiProcess.hasFfi)(
    "does not start on a Node without node:ffi, and names the Node it needs",
    () =>
      Effect.gen(function*() {
        const error = yield* Effect.flip(Effect.scoped(makeRelay()))
        assert.strictEqual(error._tag, "NodeWithoutFfi")
        assert.include(error.message, "On macOS, the Engine needs Node 26.12.1 or later")
      })
  )
})

// Windows' TCP table names the process that made any connection's socket,
// whose account the Engine can read for most accounts' processes.
describe.runIf(process.platform === "win32")("Relay users on Windows", () => {
  it.live("closes another account's connections unread, with no answer, and logs whose they were", () =>
    Effect.gen(function*() {
      const { ownAccount } = yield* SocketCalls.windows()
      for (const entry of yield* assertRefused({ browserAccount: "S-1-5-18" })) {
        assert.strictEqual(entry.message, "The Relay refused connections from another user")
        assert.strictEqual(entry.annotations["user"], ownAccount)
      }
    }))

  // The account a Windows test job makes to stand in for another user. Once
  // one is named, the case fails rather than is skipped when it cannot run as
  // it, so that a job whose account is broken does not pass on fewer cases.
  const other = otherWindowsAccount
  it.live.runIf(other !== undefined)(
    "closes a connection of another account's process unread, with no answer",
    () =>
      Effect.gen(function*() {
        const { ownAccount } = yield* SocketCalls.windows()
        const proxy = yield* makeFakeProxy()
        const relay = yield* makeRelay()
        const { logged } = yield* withLogs(Effect.gen(function*() {
          const { port } = yield* relay.open(proxySource(proxy.port))
          const connection = yield* connectFromChild(port, {
            user: other ?? "",
            request: "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n"
          })
          assert.strictEqual(yield* connection.closed, 0)
        }))
        assert.strictEqual(proxy.accepted(), 0)
        assert.deepStrictEqual(logged.map((entry) => entry.message), [
          "The Relay refused connections from another user"
        ])
        assert.match(String(logged[0]?.annotations["user"]), /^S-1-5-21-/)
        assert.notStrictEqual(logged[0]?.annotations["user"], ownAccount)
      })
  )

  it.live.runIf(FfiProcess.hasFfi)(
    "closes a connection unread, with no answer, when the TCP table cannot be read",
    () =>
      Effect.gen(function*() {
        for (const entry of yield* assertRefused({ ipHelper: "C:\\nonexistent\\iphlpapi.dll" })) {
          assert.strictEqual(entry.message, "The Relay refused connections whose user could not be read")
          assert.include(String(entry.annotations["reason"]), "C:\\nonexistent\\iphlpapi.dll could not be opened")
        }
      })
  )

  it.live.runIf(!FfiProcess.hasFfi)(
    "does not start on a Node without node:ffi, and names the Node it needs",
    () =>
      Effect.gen(function*() {
        const error = yield* Effect.flip(Effect.scoped(makeRelay()))
        assert.strictEqual(error._tag, "NodeWithoutFfi")
        assert.include(error.message, "On Windows, the Engine needs Node 26.12.1 or later")
      })
  )
})

describe("Relay on a Node without node:ffi", () => {
  // Node 24 has no node:ffi, and no option to turn it off; on a newer Node,
  // a process of its own is started with it off.
  it.effect.runIf(FfiProcess.hasFfi)(
    "does not start where the check of a connection's user needs it, and names the Node it needs",
    () =>
      Effect.gen(function*() {
        const { printed, exitCode } = yield* FfiProcess.run("relay", ["--no-experimental-ffi"])
        assert.strictEqual(exitCode, 0)
        const ended = Option.getOrUndefined(printed)
        if (process.platform === "darwin" || process.platform === "win32") {
          assert.strictEqual(ended?._tag, "NodeWithoutFfi")
          assert.include(
            ended?.message ?? "",
            `On ${process.platform === "darwin" ? "macOS" : "Windows"}, the Engine needs Node 26.12.1 or later`
          )
        } else {
          // Linux reads a connection's user from files, and other systems check none.
          assert.deepStrictEqual(ended, { _tag: "Done" })
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )
})

describe("Relay on Node's node:ffi", () => {
  // Built as an Engine builds it, in a process of its own started with no
  // option; its standard error is read while the Relay is built, which on
  // macOS and Windows loads node:ffi, and on Linux does not. That the
  // system's libraries then answer is what each check's own tests show.
  it.effect.runIf(FfiProcess.hasFfi)(
    "starts, and writes no warning that node:ffi is experimental",
    () =>
      Effect.gen(function*() {
        const { printed, exitCode, stderr } = yield* FfiProcess.run("relay")
        assert.strictEqual(exitCode, 0)
        assert.deepStrictEqual(Option.getOrUndefined(printed), { _tag: "Done" })
        assert.notInclude(stderr, "ExperimentalWarning")
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )
})

describe("Relay ports", () => {
  it.live("closes a Session's port with its scope", () =>
    Effect.gen(function*() {
      const relay = yield* makeRelay()
      const scope = yield* Scope.make()
      const { port, proxyServer } = yield* relay.open(direct).pipe(Scope.provide(scope))
      assert.strictEqual(proxyServer, `http://127.0.0.1:${port}`)
      assert.isTrue(yield* isListening(port))
      // On Linux, whose /proc it reads, the port's listener is read by the socket's own number, so that another
      // listener given the port once it is closed, whatever it answers, is not taken for the Relay's. Elsewhere, as
      // before, nothing accepts a connection there, which another listener given the port could.
      const linux = process.platform === "linux"
      const held = linux ? listenerInodes(process.pid, port) : new Set<string>()
      if (linux) assert.isNotEmpty(held, "the Relay's listener")
      yield* Scope.close(scope, Exit.void)
      if (linux) assert.isFalse(stillListening(held), "the Relay's listener once its scope is closed")
      else assert.isFalse(yield* isListening(port))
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
          "https://user:secret@proxy.example:8443",
          "not a url",
          "http://user:secret%zz@proxy.example:8080",
          "socks5:user:secret",
          `socks5://user:${"s".repeat(256)}secret@proxy.example:1080`,
          "socks5://user@proxy.example:1080",
          "socks5://:secret@proxy.example:1080"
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
      for (
        const url of [
          "http://user:pass@proxy.example",
          "http://user:pass@proxy.example:80",
          "socks5://user:pass@proxy.example",
          "socks5://user:pass@[2001:db8::1]:1080",
          "socks5://proxy.example:1080"
        ]
      ) {
        assert.isTrue(Exit.isSuccess(yield* Effect.exit(relay.open({ _tag: "ProxySource", url }))), url)
      }
    }))
})
