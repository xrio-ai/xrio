// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The macOS capture holds every packet sent right before it is stopped:
 * the kernel holds each packet the capture's filter takes until tcpdump
 * reads it, and a capture that stopped tcpdump before it had read them all
 * would lack the last ones, or, stopped before its first read, write not
 * even its file's header. Run where `Machine.ts`'s macOS witnesses run.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { createSocket, type Socket } from "node:dgram"
import { startCapture } from "./Capture.ts"
import { LeakSetupError } from "./Fixtures.ts"
import { machineRunsHere } from "./Machine.ts"

/** How many datagrams the case sends, each from a socket of its own and a packet the capture must hold. */
const datagrams = 5

/** A UDP socket on 127.0.0.1, at a port the system picks, until the scope closes, and that port. */
const loopbackSocket = Effect.fn("Capture.loopbackSocket")(function*() {
  const socket = yield* Effect.acquireRelease(
    Effect.callback<Socket, LeakSetupError>((resume) => {
      const opened = createSocket("udp4")
      opened.once(
        "error",
        (error) => resume(Effect.fail(new LeakSetupError({ message: `A socket: ${error.message}` })))
      )
      opened.bind(0, "127.0.0.1", () => resume(Effect.succeed(opened)))
    }),
    (opened) =>
      Effect.callback<void>((resume) => {
        opened.close(() => resume(Effect.void))
      })
  )
  return { socket, port: socket.address().port }
})

/** Sends `bytes` from `socket` to `port` on 127.0.0.1, once the system has taken it. */
const send = Effect.fn("Capture.send")(function*(socket: Socket, port: number, bytes: Buffer) {
  yield* Effect.callback<void, LeakSetupError>((resume) => {
    socket.send(
      bytes,
      port,
      "127.0.0.1",
      (error) =>
        resume(error === null ? Effect.void : Effect.fail(new LeakSetupError({ message: `A send: ${error.message}` })))
    )
  })
})

layer(NodeServices.layer, { excludeTestServices: true })("Capture", (it) => {
  it.effect.skipIf(process.platform !== "darwin" || !machineRunsHere)(
    "holds every packet sent right before it is stopped",
    () =>
      Effect.gen(function*() {
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "xrio-capture-" })
        const receiver = yield* loopbackSocket()
        // A socket for each datagram, so that each is found by its own
        // ports, and no other packet can stand in for one the capture lacks.
        const senders = yield* Effect.forEach(Array.from({ length: datagrams }), () => loopbackSocket())
        const capture = yield* startCapture(directory)
        for (const [index, sender] of senders.entries()) {
          yield* send(sender.socket, receiver.port, Buffer.from(`datagram ${index}`))
        }
        const packets = yield* capture.stop
        const missing = senders.filter((sender) =>
          !packets.some((packet) =>
            packet.protocol === "udp" && packet.source?.port === sender.port &&
            packet.destination?.port === receiver.port
          )
        )
        assert.deepStrictEqual(
          missing.map((sender) => sender.port),
          [],
          `The capture lacked ${missing.length} of the ${datagrams} datagrams sent right before it was stopped`
        )
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )
})
