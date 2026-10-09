// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Exit, Schema, Scope } from "effect"
import { connect, type Socket } from "node:net"
import { connect as connectTls } from "node:tls"
import { proxyTarget, serve } from "./Fixture.ts"

// A DNS label: a letter, then letters and digits, each a digit of base 36.
const Label = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 35 }))).check(
  Schema.isBetweenLength(0, 15)
)
const label = (digits: ReadonlyArray<number>) => `x${digits.map((digit) => digit.toString(36)).join("")}`
const Labels = Schema.Array(Label).check(Schema.isBetweenLength(1, 4))
const Octets = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))).check(
  Schema.isBetweenLength(4, 4)
)
// Groups without a zero, which a URL would shorten.
const Groups = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 0xffff }))).check(
  Schema.isBetweenLength(8, 8)
)
const Kind = Schema.Literals(["hostname", "IPv4", "IPv6"])
// The free ports a fixture listens on, none of them a scheme's default, which a URL would drop.
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65_535 }))

/** A host of the kind `kind`, IPv6 bracketed, as a URL or a CONNECT names it. */
const hostOf = (
  kind: typeof Kind.Type,
  labels: ReadonlyArray<ReadonlyArray<number>>,
  octets: ReadonlyArray<number>,
  groups: ReadonlyArray<number>
) =>
  kind === "hostname"
    ? labels.map(label).join(".")
    : kind === "IPv4"
    ? octets.join(".")
    : `[${groups.map((group) => group.toString(16)).join(":")}]`

describe("proxyTarget", () => {
  it("reads a CONNECT's authority as its host, which a URL parser would take for a scheme", () => {
    assert.deepStrictEqual(proxyTarget("CONNECT", "localhost:8443"), {
      host: "localhost:8443",
      path: undefined,
      run: undefined
    })
    assert.strictEqual(URL.parse("localhost:8443")?.host, "")
  })

  it.prop(
    "reads a CONNECT's authority whole as its host, with no path or run",
    [Kind, Labels, Octets, Groups, Port],
    ([kind, labels, octets, groups, port]) => {
      const target = `${hostOf(kind, labels, octets, groups)}:${port}`
      assert.deepStrictEqual(proxyTarget("CONNECT", target), { host: target, path: undefined, run: undefined })
    }
  )

  it.prop(
    "reads plain HTTP's absolute URL: its host and port, its path, and its run, if it names one",
    [
      Kind,
      Labels,
      Octets,
      Groups,
      Port,
      Schema.Array(Label).check(Schema.isBetweenLength(0, 4)),
      Schema.UndefinedOr(Label)
    ],
    ([kind, labels, octets, groups, port, segments, run]) => {
      const host = `${hostOf(kind, labels, octets, groups)}:${port}`
      const path = `/${segments.map(label).join("/")}`
      const query = run === undefined ? "" : `?run=${label(run)}`
      assert.deepStrictEqual(proxyTarget("GET", `http://${host}${path}${query}`), {
        host,
        path,
        run: run === undefined ? undefined : label(run)
      })
    }
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("serve", (it) => {
  // Telling this process's connections from a browser's reads Linux's /proc.
  it.effect.skipIf(process.platform !== "linux")(
    "tells a TLS connection through the upstream proxy from one straight from this process, as the Relay's",
    () =>
      Effect.gen(function*() {
        const fixture = yield* serve()
        fixture.begin("route")
        const tlsPort = Number(new URL(fixture.tlsUrl("route")).port)
        const proxyPort = Number(new URL(fixture.proxyUrl).port)
        const options = { servername: "localhost", ALPNProtocols: ["h2"], rejectUnauthorized: false }
        yield* Effect.callback<void>((resume) => {
          const socket = connect(proxyPort, "127.0.0.1", () => {
            socket.write(`CONNECT localhost:${tlsPort} HTTP/1.1\r\nHost: localhost:${tlsPort}\r\n\r\n`)
          })
          socket.once("data", () => {
            const secure = connectTls({ ...options, socket }, () => secure.destroy())
            secure.on("close", () => resume(Effect.void))
          })
        })
        yield* Effect.callback<void>((resume) => {
          const secure = connectTls({ ...options, host: "127.0.0.1", port: tlsPort }, () => secure.destroy())
          secure.on("close", () => resume(Effect.void))
        })
        yield* fixture.awaitClosed
        assert.deepStrictEqual(fixture.network("route").hellos.map(({ from }) => from), ["proxy", "harness"])
      })
  )

  // 127.0.0.2, where the fixture also listens, is configured on Linux's loopback alone.
  it.effect.skipIf(process.platform !== "linux")(
    "closes while a client still holds the probe page's WebSocket open",
    () =>
      Effect.gen(function*() {
        const scope = yield* Scope.make()
        const fixture = yield* serve().pipe(Scope.provide(scope))
        const site = new URL(fixture.url("socket"))
        // Half open, as a stuck client leaves it: the fixture ends its side after
        // the handshake, and this client never ends its own.
        const client = yield* Effect.callback<Socket>((resume) => {
          const socket = connect({ host: site.hostname, port: Number(site.port), allowHalfOpen: true }, () =>
            socket.write(
              `GET /socket?run=socket HTTP/1.1\r\nHost: ${site.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
                + "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
            ))
          socket.once("data", () =>
            resume(Effect.succeed(socket)))
        })
        yield* Scope.close(scope, Exit.void)
        assert.isFalse(client.destroyed)
        client.destroy()
      }),
    // Closing the server waited for that connection forever.
    15_000
  )
})
