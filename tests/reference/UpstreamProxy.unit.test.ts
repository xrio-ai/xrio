// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schedule, Schema } from "effect"
import { createServer as createHttpServer } from "node:http"
import { connect, createServer, type Server, type Socket } from "node:net"
import { type Ends, endsOf, key } from "./Connection.ts"
import { authority, serveProxy } from "./UpstreamProxy.ts"

// A DNS label: a letter, then letters and digits, each a digit of base 36.
const Label = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 35 }))).check(
  Schema.isBetweenLength(0, 15)
)
const label = (digits: ReadonlyArray<number>) => `x${digits.map((digit) => digit.toString(36)).join("")}`
const Labels = Schema.Array(Label).check(Schema.isBetweenLength(1, 4))
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))
const Groups = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff }))).check(
  Schema.isBetweenLength(8, 8)
)

/** Listens on a free port of 127.0.0.1 until the scope closes. */
const listening = (server: Server) =>
  Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        resume(Effect.succeed(typeof address === "object" && address !== null ? address.port : 0))
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void))
      })
  )

/** Waits until `ready` holds. */
const until = (ready: () => boolean) =>
  Effect.sync(ready).pipe(Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("10 millis") }))

describe("authority", () => {
  it.prop(
    "reads a CONNECT's host, a hostname or a bracketed IPv6 address, and its port",
    [Labels, Groups, Schema.Boolean, Port],
    ([labels, groups, ipv6, port]) => {
      const host = ipv6 ? groups.map((group) => group.toString(16)).join(":") : labels.map(label).join(".")
      assert.deepStrictEqual(authority(ipv6 ? `[${host}]:${port}` : `${host}:${port}`), { host, port })
    }
  )
})

describe("serveProxy", () => {
  it.live("knows its tunnel onward by its ends, and not another connection to the same server", () =>
    Effect.gen(function*() {
      const proxy = yield* serveProxy(() => {})
      const seen: Array<Ends> = []
      const sockets: Array<Socket> = []
      const server = createServer((socket) => {
        seen.push(endsOf(socket, "server"))
        sockets.push(socket)
        socket.resume()
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => sockets.forEach((socket) => socket.destroy())))
      const port = yield* listening(server)
      // Through the proxy, once it has answered the CONNECT.
      const tunnel = yield* Effect.callback<Socket>((resume) => {
        const socket = connect(proxy.port, "127.0.0.1", () => {
          socket.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`)
        })
        socket.once("data", () => resume(Effect.succeed(socket)))
      })
      // Straight to the server.
      const direct = yield* Effect.callback<Socket>((resume) => {
        const socket = connect(port, "127.0.0.1", () => resume(Effect.succeed(socket)))
      })
      yield* until(() => seen.length === 2)
      const directEnds = key(endsOf(direct, "client"))
      const tunnelled = seen.map(key).find((ends) => ends !== directEnds)
      assert.strictEqual(seen.map(key).filter((ends) => ends === directEnds).length, 1)
      assert.isTrue(proxy.outbound.has(tunnelled ?? ""))
      assert.isFalse(proxy.outbound.has(directEnds))
      direct.destroy()
      // And forgets it once it closes.
      tunnel.destroy()
      yield* until(() => proxy.outbound.size === 0)
    }))

  it.live("knows a plain HTTP request's connection onward as its own by the time the request arrives", () =>
    Effect.gen(function*() {
      const proxy = yield* serveProxy(() => {})
      const known: Array<boolean> = []
      const server = createHttpServer((request, response) => {
        known.push(proxy.outbound.has(key(endsOf(request.socket, "server"))))
        response.end()
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()))
      const port = yield* listening(server)
      // Two requests, which the proxy may send over one connection kept alive.
      for (const path of ["/first", "/second"]) {
        yield* Effect.callback<void>((resume) => {
          const socket = connect(proxy.port, "127.0.0.1", () => {
            socket.write(`GET http://127.0.0.1:${port}${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`)
          })
          socket.once("data", () => {
            socket.destroy()
            resume(Effect.void)
          })
        })
      }
      assert.deepStrictEqual(known, [true, true])
    }))
})
