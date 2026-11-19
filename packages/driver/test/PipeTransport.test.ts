// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Schedule, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import * as PipeTransport from "../src/PipeTransport.ts"

/** Runs a shell script with the browser's pipes attached. */
const spawnWithPipes = Effect.fnUntraced(function*(script: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* spawner.spawn(ChildProcess.make("/bin/sh", ["-c", script], {
    additionalFds: {
      [`fd${PipeTransport.commandFd}`]: { type: "input" },
      [`fd${PipeTransport.eventFd}`]: { type: "output" }
    }
  }))
})

layer(NodeServices.layer, { excludeTestServices: true })("PipeTransport", (it) => {
  it.effect("carries messages both ways", () =>
    Effect.gen(function*() {
      // Echoes each command back as an answer.
      const handle = yield* spawnWithPipes(`cat <&${PipeTransport.commandFd} >&${PipeTransport.eventFd}`)
      const transport = yield* PipeTransport.make(handle)
      yield* transport.send("{\"id\":1}")
      yield* transport.send("{\"id\":2}")
      const received = yield* transport.incoming.pipe(Stream.take(2), Stream.runCollect)
      assert.deepStrictEqual(received, ["{\"id\":1}", "{\"id\":2}"])
    }))

  it.effect("fails to send once its scope has closed", () =>
    Effect.gen(function*() {
      const handle = yield* spawnWithPipes(`cat <&${PipeTransport.commandFd} >&${PipeTransport.eventFd}`)
      const transport = yield* Effect.scoped(PipeTransport.make(handle))
      const error = yield* Effect.flip(transport.send("{}"))
      assert.strictEqual(error._tag, "CdpConnectionClosed")
    }))

  // @effect/platform-node-shared 4.0.0 never settled a write to a pipe the
  // child had closed, so the writer never failed and sending went on
  // accepting messages.
  it.effect("fails to send once the browser has closed its command pipe", () =>
    Effect.gen(function*() {
      const handle = yield* spawnWithPipes(
        `exec ${PipeTransport.commandFd}<&-; printf 'closed\\0' >&${PipeTransport.eventFd}; exec sleep 30`
      )
      const transport = yield* PipeTransport.make(handle)
      // Sends only once the browser has closed its end.
      yield* transport.incoming.pipe(Stream.take(1), Stream.runDrain)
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
      const handle = yield* spawnWithPipes("exec sleep 30")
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
