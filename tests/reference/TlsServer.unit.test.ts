// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Deferred, Duration, Effect, Schedule } from "effect"
import { connect as connectHttp2 } from "node:http2"
import { connect } from "node:net"
import { connect as connectTls } from "node:tls"
import { clientFailed, type ReferenceSetupError } from "./Setup.ts"
import { serveTls } from "./TlsServer.ts"

const preface = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", "latin1")
const settings = Buffer.from([0, 0, 0, 4, 0, 0, 0, 0, 0])
/** GET https / for localhost, from HPACK's static table and one literal. */
const headerBlock = [0x82, 0x87, 0x84, 0x41, 9, ...Buffer.from("localhost", "latin1")]
/** A HEADERS frame on stream 1 that carries that block and ends the stream. */
const headersFrame = Buffer.from([0, 0, headerBlock.length, 1, 0x05, 0, 0, 0, 1, ...headerBlock])
/** RST_STREAM for stream 1 with PROTOCOL_ERROR. */
const reset = Buffer.from([0, 0, 4, 3, 0, 0, 0, 0, 1, 0, 0, 0, 1])

/** Whether what the fixture recorded of a connection's start is its first frames, not an error. */
const isFirstFrames = (start: unknown) => typeof start === "object" && start !== null && "frames" in start

/** Options to connect to the fixture's TLS site on `port`, offering HTTP/2. */
const tlsSiteOptions = (port: number) => ({
  port,
  host: "127.0.0.1",
  servername: "localhost",
  ALPNProtocols: ["h2"],
  rejectUnauthorized: false
})

/**
 * The time for a case that waits out the fixture's answer. In the 507 runs of
 * CI's `check` job from October 14, when the 300 ms case was added, to November
 * 6, 2026, it took at most 386 ms. It took 361 and 339 ms in the two runs where
 * the TLS case in Fixture.unit.test.ts hit its limit of 5 seconds then. The case
 * whose client leaves after 50 ms never reached 300 ms, from where Vitest prints
 * a case's time. This is more than ten times the slowest.
 */
const answerWaitTimeout = 5_000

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
      yield* Effect.callback<void, ReferenceSetupError>((resume) => {
        const socket = connect(server.port, "127.0.0.1", () => socket.end(Buffer.from([22, 3, 1, 0, 200, 1, 0, 0])))
        socket.on("error", (error) => resume(clientFailed(error.message)))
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
      yield* Effect.callback<void, ReferenceSetupError>((resume) => {
        const good = connectTls(tlsSiteOptions(server.port), () => good.destroy())
        good.on("error", (error) => resume(clientFailed(error.message)))
        good.on("close", () => resume(Effect.void))
      })
      yield* settled
      // Another that sends the same ClientHello, then a record no handshake accepts.
      yield* Effect.callback<void, ReferenceSetupError>((resume) => {
        const garbage = Buffer.from([22, 3, 3, 0, 4, 99, 0, 0, 0])
        const failing = connect(
          server.port,
          "127.0.0.1",
          () => failing.end(Buffer.concat([Buffer.from(records[0] ?? "", "hex"), garbage]))
        )
        // Reads and drops the server's reply, without which the socket never sees the end and closes.
        failing.resume()
        failing.on("error", (error) => resume(clientFailed(error.message)))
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
      yield* Effect.callback<void, ReferenceSetupError>((resume) => {
        const client = connectHttp2(`https://127.0.0.1:${server.port}`, {
          servername: "localhost",
          rejectUnauthorized: false
        })
        const request = client.request({ ":path": "/tls" })
        request.resume()
        request.on("close", () => client.close())
        request.on("error", (error) => resume(clientFailed(error.message)))
        client.on("error", (error) => resume(clientFailed(error.message)))
        client.on("close", () => resume(Effect.void))
      })
      yield* settled
      // A connection whose first HEADERS frame holds a header block no decoder can read.
      yield* Effect.callback<void>((resume) => {
        const undecodable = Buffer.from([0, 0, 5, 1, 0x05, 0, 0, 0, 1, 0xff, 0xff, 0xff, 0xff, 0x0f])
        const bad = connectTls(
          tlsSiteOptions(server.port),
          () => bad.write(Buffer.concat([preface, settings, undecodable]))
        )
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
        const client = connectTls(
          tlsSiteOptions(server.port),
          () => client.end(Buffer.concat([preface, settings, headersFrame, reset]))
        )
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

  it.effect(
    "records each ClientHello at once and answers it only after the time it is given",
    () =>
      Effect.gen(function*() {
        const answerAfter = Duration.millis(300)
        const hellos: Array<number> = []
        const server = yield* serveTls({
          hello: () => hellos.push(performance.now()),
          http2Start: () => {},
          abandoned: () => {},
          request: () => {}
        }, answerAfter)
        const secured = yield* Effect.callback<number, ReferenceSetupError>((resume) => {
          const client = connectTls(tlsSiteOptions(server.port), () => {
            resume(Effect.succeed(performance.now()))
            client.destroy()
          })
          client.on("error", (error) => resume(clientFailed(error.message)))
          client.on("close", () => resume(clientFailed("it closed before its handshake was done")))
        })
        const [hello] = hellos
        assert.isDefined(hello)
        // A timer may fire up to a millisecond early, as Node rounds it.
        assert.isAtLeast(secured - hello, Duration.toMillis(answerAfter) - 1)
      }),
    answerWaitTimeout
  )

  it.effect(
    "records a connection the client closes while its answer waits as abandoned during its handshake",
    () =>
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
          const client = connectTls(tlsSiteOptions(server.port))
          client.on("error", () => client.destroy())
          client.on("close", () => resume(Effect.void))
          setTimeout(() => client.destroy(), 50)
        })
        yield* Effect.sync(server.open).pipe(
          Effect.repeat({ until: (open) => open === 0, schedule: Schedule.spaced("20 millis") })
        )
        assert.lengthOf(hellos, 1)
        // Once, though both the close and the answer could record it.
        assert.deepStrictEqual(abandoned, ["during its TLS handshake"])
        assert.deepStrictEqual(starts, [])
      }),
    answerWaitTimeout
  )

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
      // As Chrome ends a preconnected connection it does not need.
      yield* Effect.callback<void>((resume) => {
        const client = connectTls(tlsSiteOptions(server.port), () => client.end())
        client.resume()
        client.on("error", () => client.destroy())
        client.on("close", () => resume(Effect.void))
      })
      yield* Effect.sync(server.open).pipe(
        Effect.repeat({ until: (open) => open === 0, schedule: Schedule.spaced("20 millis") })
      )
      assert.deepStrictEqual(abandoned, ["after its TLS handshake, before HTTP/2"])
      assert.deepStrictEqual(starts, [])
    }))

  // Over a stream with no native handle, HTTP/2 wraps it in a JSStreamSocket,
  // whose writes during its shutdown fail an internal assertion, which Vitest
  // reports as an unhandled error. A client's end starts that shutdown as HTTP/2
  // answers it, and the race is lost on a few connections in a hundred, hence
  // this many, with the end at different moments around the response.
  it.effect("serves clients that end right after their frames, and closes with no error", () =>
    Effect.gen(function*() {
      const clients = [
        {
          name: "preface and SETTINGS",
          frames: Buffer.concat([preface, settings]),
          requested: false,
          expectedError: undefined
        },
        {
          name: "a request",
          frames: Buffer.concat([preface, settings, headersFrame]),
          requested: true,
          expectedError: undefined
        },
        {
          name: "a request and its reset",
          frames: Buffer.concat([preface, settings, headersFrame, reset]),
          requested: true,
          expectedError: "An HTTP/2 stream failed"
        }
      ]
      const connectionsOfEach = 60
      const endAfterMillis = [undefined, 0, 1, 2]
      for (const { expectedError, frames, name, requested } of clients) {
        const starts: Array<unknown> = []
        const requests: Array<unknown> = []
        yield* Effect.scoped(Effect.gen(function*() {
          const server = yield* serveTls({
            hello: () => {},
            http2Start: (start) => starts.push(start),
            abandoned: () => {},
            request: (request) => requests.push(request)
          })
          for (let connection = 0; connection < connectionsOfEach; connection += 1) {
            const after = endAfterMillis[connection % endAfterMillis.length]
            yield* Effect.callback<void, ReferenceSetupError>((resume) => {
              const client = connectTls(tlsSiteOptions(server.port), () => {
                if (after === undefined) client.end(frames)
                else client.write(frames, () => setTimeout(() => client.end(), after))
              })
              client.resume()
              client.on("error", (error) => resume(clientFailed(error.message)))
              client.on("close", () => resume(Effect.void))
            })
            yield* Effect.sync(server.open).pipe(
              Effect.repeat({ until: (open) => open === 0, schedule: Schedule.spaced("1 millis") })
            )
          }
        }))
        assert.lengthOf(requests, requested ? connectionsOfEach : 0, name)
        const recorded = JSON.stringify(starts)
        const first = starts.filter(isFirstFrames)
        assert.lengthOf(first, connectionsOfEach, `${name}: ${recorded}`)
        assert.isTrue(
          first.every((start) => "requested" in start && start.requested === requested),
          `${name}: ${recorded}`
        )
        // Anything else recorded would make a parity run read its capture as failed.
        assert.isTrue(
          starts.filter((start) => !isFirstFrames(start)).every((start) =>
            expectedError !== undefined && typeof start === "object" && start !== null && "error" in start &&
            String(start.error).startsWith(expectedError)
          ),
          `${name}: ${recorded}`
        )
      }
    }), {
    // It takes about a second. A busy runner has stalled the TLS case in
    // Fixture.unit.test.ts, which takes 0.6 seconds, past Vitest's default of 5.
    timeout: 30_000
  })

  it.effect("closes when its scope does, even with a connection stuck partway through its ClientHello", () =>
    Effect.gen(function*() {
      const closed = yield* Deferred.make<void, ReferenceSetupError>()
      yield* Effect.scoped(Effect.gen(function*() {
        const server = yield* serveTls({
          hello: () => {},
          http2Start: () => {},
          abandoned: () => {},
          request: () => {}
        })
        const socket = connect(server.port, "127.0.0.1", () => socket.write(Buffer.from([22, 3, 1, 0, 200, 1])))
        // The server destroying the connection as its scope closes resets it if
        // its bytes are still unread, which closes it as well.
        socket.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "ECONNRESET") Deferred.doneUnsafe(closed, clientFailed(error.message))
        })
        socket.on("close", () => Deferred.doneUnsafe(closed, Effect.void))
        yield* Effect.sync(server.open).pipe(
          Effect.repeat({ until: (open) => open === 1, schedule: Schedule.spaced("20 millis") }),
          // Closing before the server holds it would leave nothing stuck for the scope to close.
          Effect.raceFirst(
            Deferred.await(closed).pipe(Effect.andThen(clientFailed("it closed before the server held it")))
          )
        )
      }))
      // The server destroyed the stuck connection as it closed.
      yield* Deferred.await(closed)
    }))
})
