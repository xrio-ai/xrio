// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { listenerInodes, listeningOf, stillListening } from "@xrio-dev/engine/test/ProcessListeners"
import { listen } from "@xrio-dev/engine/test/Servers"
import { Duration, Effect, Exit, Schema, Scope } from "effect"
import { spawn } from "node:child_process"
import { createServer, type Server } from "node:http"
import type { Socket } from "node:net"
import { inContainer } from "./Isolation.ts"

/** The child listener did not start, or wrote no port: why. */
class ListenerFailed extends Schema.TaggedError<ListenerFailed>()("ListenerFailed", { reason: Schema.String }) {}

/**
 * A child process that listens on a port of 127.0.0.1 the system gives,
 * ended when the scope closes: its process id and that port. A child that
 * fails to start, or ends before it writes its port, fails the effect; so
 * does one that writes none within 10 s.
 */
const otherListener = Effect.acquireRelease(
  Effect.callback<{ readonly pid: number; readonly port: number; readonly end: () => void }, ListenerFailed>(
    (resume) => {
      const child = spawn(process.execPath, [
        "-e",
        "require('node:net').createServer().listen(0, '127.0.0.1', function () { console.log(this.address().port) })"
      ], { stdio: ["ignore", "pipe", "ignore"] })
      child.once("error", (error) => resume(Effect.fail(new ListenerFailed({ reason: error.message }))))
      child.once(
        "exit",
        (code) => resume(Effect.fail(new ListenerFailed({ reason: `exited with ${code} before its port` })))
      )
      child.stdout.once(
        "data",
        (data: Buffer) =>
          resume(Effect.succeed({
            pid: child.pid ?? 0,
            port: Number(data.toString().trim()),
            end: () => child.kill()
          }))
      )
      // Ended too should the wait be cut short.
      return Effect.sync(() => child.kill())
    }
  ).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(10),
      orElse: () => Effect.fail(new ListenerFailed({ reason: "wrote no port within 10 s" }))
    })
  ),
  (other) => Effect.sync(() => other.end())
)

/**
 * `server` listening on `port` of 127.0.0.1, or on one the system gives for
 * 0, sharing it with this user's other listeners that share theirs
 * (`reusePort`), until the scope closes: its port.
 */
const listenSharing = (server: Server, port: number) =>
  Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.once("error", (error) => resume(Effect.die(error)))
      server.listen({ port, host: "127.0.0.1", reusePort: true }, () => {
        const address = server.address()
        resume(typeof address === "object" && address !== null ? Effect.succeed(address.port) : Effect.die("no port"))
      })
    }),
    () => Effect.callback<void>((resume) => void server.close(() => resume(Effect.void)))
  )

describe("listeningOf", () => {
  it.live.skipIf(process.platform !== "linux")(
    "finds the sockets a process itself listens on, by address and port, and none another process holds",
    () =>
      Effect.gen(function*() {
        const v4 = yield* listen(createServer(), new Set<Socket>(), "127.0.0.1")
        const other = yield* otherListener
        const own = listeningOf(process.pid)
        assert.deepInclude(own, { address: "127.0.0.1", port: v4 })
        // Another process's listener is that process's alone, though both are in one network namespace.
        assert.notDeepInclude(own, { address: "127.0.0.1", port: other.port }, "another process's listener taken")
        assert.deepInclude(listeningOf(other.pid), { address: "127.0.0.1", port: other.port })
      }).pipe(Effect.scoped)
  )

  it.live.skipIf(process.platform !== "linux")(
    "tells a listener by its socket's number, still listening while it is open and not once it is closed",
    () =>
      Effect.gen(function*() {
        const other = yield* otherListener
        const first = yield* Scope.make()
        // Closed too should the case fail before it closes it.
        yield* Effect.addFinalizer(() => Scope.close(first, Exit.void))
        const port = yield* listenSharing(createServer(), 0).pipe(Scope.provide(first))
        const held = listenerInodes(process.pid, port)
        assert.strictEqual(held.size, 1)
        assert.isTrue(stillListening(held))
        // A second listener on the same port while the first still holds it, which the two share, so that the port is
        // never free for another process to be given: it has a number of its own, and once the first is closed, the
        // first's is not found though its port is listened on.
        yield* listenSharing(createServer(), port)
        assert.strictEqual(listenerInodes(process.pid, port).size, 2, "both listeners on the port")
        yield* Scope.close(first, Exit.void)
        assert.isFalse(stillListening(held), "the closed listener, its port listened on by another")
        const second = listenerInodes(process.pid, port)
        assert.strictEqual(second.size, 1, "the listener left on the closed one's port")
        assert.isTrue(stillListening(second))
        // Another process's listener is found by its own number, in the namespace both share.
        assert.isTrue(stillListening(listenerInodes(other.pid, other.port)))
        assert.strictEqual(listenerInodes(process.pid, other.port).size, 0, "another process's listener taken")
      }).pipe(Effect.scoped)
  )

  // On IPv6 only inside a container, on Docker's bridge network, as the cases off loopback are: a test on the host
  // listens on 127.0.0.1 alone.
  it.live.skipIf(process.platform !== "linux" || !inContainer)(
    "writes an IPv6 address as net writes one, an IPv4 address in IPv6 form among them",
    () =>
      Effect.gen(function*() {
        const v6 = yield* listen(createServer(), new Set<Socket>(), "::1")
        const mapped = yield* listen(createServer(), new Set<Socket>(), "::ffff:127.0.0.1")
        const own = listeningOf(process.pid)
        assert.deepInclude(own, { address: "::1", port: v6 })
        assert.deepInclude(own, { address: "::ffff:127.0.0.1", port: mapped })
      }).pipe(Effect.scoped)
  )
})
