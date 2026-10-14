// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Duration, Effect, Schedule } from "effect"
import { connect as connectHttp2 } from "node:http2"
import { connect } from "node:net"
import { connect as connectTls } from "node:tls"
import { serveTls } from "./TlsServer.ts"

layer(NodeServices.layer, { excludeTestServices: true })("serveTls", (it) => {
  it.effect("records a connection that closes partway through its ClientHello, by the time it counts as closed", () =>
    Effect.gen(function*() {
      const hellos: Array<unknown> = []
      const server = yield* serveTls({
        hello: (hello) => hellos.push(hello),
        http2Start: () => {},
        abandoned: () => {},
        request: () => {}
      })
      // A TLS record header and the start of a ClientHello that says it is longer.
      yield* Effect.callback<void>((resume) => {
        const socket = connect(server.port, "127.0.0.1", () => socket.end(Buffer.from([22, 3, 1, 0, 200, 1, 0, 0])))
        socket.on("close", () => resume(Effect.void))
      })
      yield* Effect.sync(server.open).pipe(
        Effect.repeat({ until: (open) => open === 0, schedule: Schedule.spaced("20 millis") })
      )
      assert.deepStrictEqual(hellos, [{ error: "The connection closed before its ClientHello was complete" }])
    }))

  it.effect("records a handshake that fails after a ClientHello as good as another connection's, not one abandoned", () =>
    Effect.gen(function*() {
      const hellos: Array<unknown> = []
      const records: Array<string> = []
      const starts: Array<unknown> = []
      const abandoned: Array<string> = []
      const server = yield* serveTls({
        hello: (hello, _peer, evidence) => {
          hellos.push(hello)
          records.push(evidence.records)
        },
        http2Start: (start) => starts.push(start),
        abandoned: (when) => abandoned.push(when),
        request: () => {}
      })
      const settled = Effect.sync(server.open).pipe(
        Effect.repeat({ until: (open) => open === 0, schedule: Schedule.spaced("20 millis") })
      )
      // A connection that completes its handshake, then closes.
      yield* Effect.callback<void>((resume) => {
        const good = connectTls({
          port: server.port,
          host: "127.0.0.1",
          servername: "localhost",
          ALPNProtocols: ["h2"],
          rejectUnauthorized: false
        }, () => good.destroy())
        good.on("close", () => resume(Effect.void))
      })
      yield* settled
      // Another that sends the same ClientHello, then a record no handshake accepts.
      yield* Effect.callback<void>((resume) => {
        const garbage = Buffer.from([22, 3, 3, 0, 4, 99, 0, 0, 0])
        const failing = connect(
          server.port,
          "127.0.0.1",
          () => failing.end(Buffer.concat([Buffer.from(records[0] ?? "", "hex"), garbage]))
        )
        // Reads and drops the server's reply, without which the socket never sees the end and closes.
        failing.resume()
        failing.on("close", () => resume(Effect.void))
      })
      yield* settled
      // The first closed cleanly once its handshake was done, as Chrome drops a connection that lost a race.
      assert.lengthOf(abandoned, 1)
      assert.lengthOf(hellos, 2)
      assert.deepStrictEqual(hellos[1], hellos[0])
      assert.isTrue(
        starts.some((start) =>
          typeof start === "object" && start !== null && "error" in start &&
          String(start.error).startsWith("The TLS handshake failed")
        ),
        JSON.stringify(starts)
      )
    }))

  it.effect("records an HTTP/2 connection that fails after its first HEADERS frame, beside a good one", () =>
    Effect.gen(function*() {
      const starts: Array<unknown> = []
      const requests: Array<unknown> = []
      const server = yield* serveTls({
        hello: () => {},
        http2Start: (start) => starts.push(start),
        abandoned: () => {},
        request: (request) => requests.push(request)
      })
      const settled = Effect.sync(server.open).pipe(
        Effect.repeat({ until: (open) => open === 0, schedule: Schedule.spaced("20 millis") })
      )
      // A good connection, which makes its request.
      yield* Effect.callback<void>((resume) => {
        const client = connectHttp2(`https://127.0.0.1:${server.port}`, {
          servername: "localhost",
          rejectUnauthorized: false
        })
        const request = client.request({ ":path": "/tls" })
        request.resume()
        request.on("end", () => client.close())
        client.on("close", () => resume(Effect.void))
      })
      yield* settled
      // A connection whose first HEADERS frame holds a header block no decoder can read.
      yield* Effect.callback<void>((resume) => {
        const preface = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", "latin1")
        const settings = Buffer.from([0, 0, 0, 4, 0, 0, 0, 0, 0])
        const headers = Buffer.from([0, 0, 5, 1, 0x05, 0, 0, 0, 1, 0xff, 0xff, 0xff, 0xff, 0x0f])
        const bad = connectTls({
          port: server.port,
          host: "127.0.0.1",
          servername: "localhost",
          ALPNProtocols: ["h2"],
          rejectUnauthorized: false
        }, () => bad.write(Buffer.concat([preface, settings, headers])))
        bad.resume()
        bad.on("error", () => bad.destroy())
        bad.on("close", () => resume(Effect.void))
      })
      yield* settled
      assert.lengthOf(requests, 1)
      assert.isTrue(
        starts.some((start) =>
          typeof start === "object" && start !== null && "error" in start && String(start.error).includes("HTTP/2")
        ),
        JSON.stringify(starts)
      )
    }))

  it.effect("records a stream reset as an error right after its request, without failing itself", () =>
    Effect.gen(function*() {
      const starts: Array<unknown> = []
      const requests: Array<unknown> = []
      const server = yield* serveTls({
        hello: () => {},
        http2Start: (start) => starts.push(start),
        abandoned: () => {},
        request: (request) => requests.push(request)
      })
      yield* Effect.callback<void>((resume) => {
        const preface = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", "latin1")
        const settings = Buffer.from([0, 0, 0, 4, 0, 0, 0, 0, 0])
        // GET https / for localhost, from HPACK's static table and one literal.
        const block = [0x82, 0x87, 0x84, 0x41, 9, ...Buffer.from("localhost", "latin1")]
        const headers = Buffer.from([0, 0, block.length, 1, 0x05, 0, 0, 0, 1, ...block])
        // RST_STREAM for stream 1 with PROTOCOL_ERROR.
        const reset = Buffer.from([0, 0, 4, 3, 0, 0, 0, 0, 1, 0, 0, 0, 1])
        const client = connectTls({
          port: server.port,
          host: "127.0.0.1",
          servername: "localhost",
          ALPNProtocols: ["h2"],
          rejectUnauthorized: false
        }, () => client.end(Buffer.concat([preface, settings, headers, reset])))
        client.resume()
        client.on("error", () => client.destroy())
        client.on("close", () => resume(Effect.void))
      })
      yield* Effect.sync(server.open).pipe(
        Effect.repeat({ until: (open) => open === 0, schedule: Schedule.spaced("20 millis") })
      )
      assert.lengthOf(requests, 1)
      assert.isTrue(
        starts.some((start) =>
          typeof start === "object" && start !== null && "error" in start && String(start.error).includes("stream")
        ),
        JSON.stringify(starts)
      )
    }))

  it.effect("records each ClientHello at once and answers it only after the time it is given", () =>
    Effect.gen(function*() {
      const answerAfter = Duration.millis(300)
      const hellos: Array<number> = []
      const server = yield* serveTls({
        hello: () => hellos.push(performance.now()),
        http2Start: () => {},
        abandoned: () => {},
        request: () => {}
      }, answerAfter)
      const secured = yield* Effect.callback<number>((resume) => {
        const client = connectTls({
          port: server.port,
          host: "127.0.0.1",
          servername: "localhost",
          ALPNProtocols: ["h2"],
          rejectUnauthorized: false
        }, () => {
          resume(Effect.succeed(performance.now()))
          client.destroy()
        })
      })
      const [hello] = hellos
      assert.isDefined(hello)
      // A timer may fire up to a millisecond early, as Node rounds it.
      assert.isAtLeast(secured - hello, Duration.toMillis(answerAfter) - 1)
    }))

  it.effect("records a connection the client closes while its answer waits as abandoned during its handshake", () =>
    Effect.gen(function*() {
      const hellos: Array<unknown> = []
      const starts: Array<unknown> = []
      const abandoned: Array<string> = []
      const server = yield* serveTls({
        hello: (hello) => hellos.push(hello),
        http2Start: (start) => starts.push(start),
        abandoned: (when) => abandoned.push(when),
        request: () => {}
      }, Duration.millis(300))
      yield* Effect.callback<void>((resume) => {
        const client = connectTls({
          port: server.port,
          host: "127.0.0.1",
          servername: "localhost",
          ALPNProtocols: ["h2"],
          rejectUnauthorized: false
        })
        client.on("error", () => client.destroy())
        client.on("close", () => resume(Effect.void))
        setTimeout(() => client.destroy(), 50)
      })
      yield* Effect.sync(server.open).pipe(
        Effect.repeat({ until: (open) => open === 0, schedule: Schedule.spaced("20 millis") }),
        Effect.timeout("5 seconds")
      )
      assert.lengthOf(hellos, 1)
      // Once, though both the close and the answer could record it.
      assert.deepStrictEqual(abandoned, ["during its TLS handshake"])
      assert.deepStrictEqual(starts, [])
    }))

  it.effect("starts no HTTP/2 session for a connection the client ends right after its handshake", () =>
    Effect.gen(function*() {
      const starts: Array<unknown> = []
      const abandoned: Array<string> = []
      const server = yield* serveTls({
        hello: () => {},
        http2Start: (start) => starts.push(start),
        abandoned: (when) => abandoned.push(when),
        request: () => {}
      })
      // As Chrome ends a preconnected connection it does not need. A session
      // started at once failed one of Node's internal assertions here, which
      // Vitest reports as an unhandled error.
      yield* Effect.callback<void>((resume) => {
        const client = connectTls({
          port: server.port,
          host: "127.0.0.1",
          servername: "localhost",
          ALPNProtocols: ["h2"],
          rejectUnauthorized: false
        }, () => client.end())
        client.resume()
        client.on("error", () => client.destroy())
        client.on("close", () => resume(Effect.void))
      })
      yield* Effect.sync(server.open).pipe(
        Effect.repeat({ until: (open) => open === 0, schedule: Schedule.spaced("20 millis") }),
        Effect.timeout("5 seconds")
      )
      assert.deepStrictEqual(abandoned, ["after its TLS handshake, before HTTP/2"])
      assert.deepStrictEqual(starts, [])
    }))

  it.effect("closes when its scope does, even with a connection stuck partway through its ClientHello", () =>
    Effect.gen(function*() {
      const socketClosed = yield* Effect.scoped(Effect.gen(function*() {
        const server = yield* serveTls({
          hello: () => {},
          http2Start: () => {},
          abandoned: () => {},
          request: () => {}
        })
        const socket = connect(server.port, "127.0.0.1", () => socket.write(Buffer.from([22, 3, 1, 0, 200, 1])))
        const closed = Effect.callback<void>((resume) => {
          socket.on("close", () => resume(Effect.void))
        })
        yield* Effect.sync(server.open).pipe(
          Effect.repeat({ until: (open) => open === 1, schedule: Schedule.spaced("20 millis") })
        )
        return closed
      })).pipe(Effect.timeout("5 seconds"))
      // The server destroyed the stuck connection as it closed.
      yield* socketClosed.pipe(Effect.timeout("5 seconds"))
    }))
})
