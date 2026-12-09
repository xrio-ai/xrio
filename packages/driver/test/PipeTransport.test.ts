// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Clock, Effect, Schedule, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { vi } from "vitest"
import * as PipeTransport from "../src/PipeTransport.ts"
import { steppableWallClock } from "./SteppableClock.ts"

/**
 * Runs `source` in Node, on every system, with the browser's pipes attached,
 * and `net` loaded. The pipes stay unread until `source` takes them as
 * sockets (`takePipes`).
 */
const spawnWithPipes = Effect.fn("spawnWithPipes")(function*(source: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* spawner.spawn(
    ChildProcess.make(process.execPath, ["-e", `const net = require("node:net")\n${source}`], {
      additionalFds: {
        [`fd${PipeTransport.commandFd}`]: { type: "input" },
        [`fd${PipeTransport.eventFd}`]: { type: "output" }
      }
    })
  )
})

/**
 * Takes the browser's pipes as the sockets `commands` and `replies`, as the
 * stand-in browser does, which never block a thread on the pipes. A socket
 * starts reading its pipe as soon as it is made, so a program that must
 * leave the commands unread does not take them.
 */
const takePipes = [
  `const commands = new net.Socket({ fd: ${PipeTransport.commandFd}, readable: true, writable: false })`,
  `const replies = new net.Socket({ fd: ${PipeTransport.eventFd}, readable: false, writable: true })`,
  "replies.on(\"error\", () => {})"
].join("\n")

/** Echoes each command back as an answer. */
const echo = `${takePipes}\ncommands.pipe(replies)`

layer(NodeServices.layer, { excludeTestServices: true })("PipeTransport", (it) => {
  it.effect("carries messages both ways", () =>
    Effect.gen(function*() {
      const handle = yield* spawnWithPipes(echo)
      const transport = yield* PipeTransport.make(handle)
      yield* transport.send("{\"id\":1}")
      yield* transport.send("{\"id\":2}")
      const received = yield* transport.incoming(() => Number.POSITIVE_INFINITY).pipe(Stream.take(2), Stream.runCollect)
      assert.deepStrictEqual(received, ["{\"id\":1}", "{\"id\":2}"])
    }))

  it.effect("drops a message whose deadline passes while the writer is held, and writes the others in order", () =>
    Effect.gen(function*() {
      // Reads nothing for half a second, then echoes each command back as an answer.
      const handle = yield* spawnWithPipes(`setTimeout(() => {\n${echo}\n}, 500)`)
      const transport = yield* PipeTransport.make(handle)
      // More than a pipe holds, so that the writer waits on it until the reader starts.
      const large = JSON.stringify({ id: 1, padding: "x".repeat(1_000_000) })
      yield* transport.send(large)
      const now = yield* Clock.currentTimeMillis
      yield* transport.send("{\"id\":2}", now + 50)
      yield* transport.send("{\"id\":3}")
      const received = yield* transport.incoming(() => Number.POSITIVE_INFINITY).pipe(Stream.take(2), Stream.runCollect)
      assert.deepStrictEqual(
        received.map((message) => typeof message === "string" && message.length < 100 ? message : "large"),
        [
          "large",
          "{\"id\":3}"
        ]
      )
    }))

  it.effect("drops a message whose deadline passes while it is encoded", () =>
    Effect.gen(function*() {
      const handle = yield* spawnWithPipes(echo)
      // The writer reads this clock, whose wall time encoding the second message moves past its deadline: however
      // late the writer comes to the message, the deadline passes during its encoding, not before.
      const { clock, step } = yield* steppableWallClock
      const transport = yield* PipeTransport.make(handle).pipe(Effect.provideService(Clock.Clock, clock))
      // The encoder as it was, bound to an encoder of its own, before the spy replaces it.
      const encode = TextEncoder.prototype.encode.bind(new TextEncoder())
      const slow = vi.spyOn(TextEncoder.prototype, "encode").mockImplementation((input?: string) => {
        if (input?.includes("\"id\":2") === true) step(60_000)
        return encode(input)
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => slow.mockRestore()))
      yield* transport.send("{\"id\":2}", clock.currentTimeMillisUnsafe() + 30_000)
      yield* transport.send("{\"id\":3}")
      const received = yield* transport.incoming(() => Number.POSITIVE_INFINITY).pipe(Stream.take(1), Stream.runCollect)
      assert.deepStrictEqual(received, ["{\"id\":3}"])
    }))

  it.effect("fails to send once its scope has closed", () =>
    Effect.gen(function*() {
      const handle = yield* spawnWithPipes(echo)
      const transport = yield* Effect.scoped(PipeTransport.make(handle))
      const error = yield* Effect.flip(transport.send("{}"))
      assert.strictEqual(error._tag, "CdpConnectionClosed")
    }))

  // @effect/platform-node-shared 4.0.0 never settled a write to a pipe the
  // child had closed, so the writer never failed and sending went on
  // accepting messages.
  it.effect("fails to send once the browser has closed its command pipe", () =>
    Effect.gen(function*() {
      const handle = yield* spawnWithPipes([
        takePipes,
        "commands.destroy()",
        "commands.on(\"close\", () => replies.write(\"closed\\0\"))",
        "setTimeout(() => {}, 30000)"
      ].join("\n"))
      const transport = yield* PipeTransport.make(handle)
      // Sends only once the browser has closed its end.
      yield* transport.incoming(() => Number.POSITIVE_INFINITY).pipe(Stream.take(1), Stream.runDrain)
      const error = yield* transport.send("{}").pipe(
        Effect.repeat(Schedule.spaced("10 millis")),
        Effect.flip,
        // Well under the test's own limit, so a hang fails here.
        Effect.timeout("2 seconds")
      )
      assert.strictEqual(error._tag, "CdpConnectionClosed")
    }))

  // @effect/platform-node-shared 4.0.0 left a child's input pipe without an
  // error listener between writes, so this crashed the test run on Linux with
  // an unhandled ECONNRESET.
  it.effect("survives a browser that exits with unread commands after the transport closed", () =>
    Effect.gen(function*() {
      // It takes no pipe, so that the command stays in its pipe, unread, when it is ended.
      const handle = yield* spawnWithPipes("setTimeout(() => {}, 30000)")
      yield* Effect.scoped(Effect.gen(function*() {
        const transport = yield* PipeTransport.make(handle)
        yield* transport.send("{\"id\":1}")
        yield* Effect.sleep("50 millis")
      }))
      yield* handle.kill()
      // Gives the pipe's error, if any, time to surface.
      yield* Effect.sleep("100 millis")
    }))
})
