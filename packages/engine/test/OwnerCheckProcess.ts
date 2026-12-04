// SPDX-License-Identifier: AGPL-3.0-only
// The macOS owner check, run in a process of its own as the account that
// starts it, so that a test can run it as another account than its own. It
// listens on a port of 127.0.0.1, prints the port and the account it runs
// as, then, for each connection it accepts, holds it unread and prints whose
// the check finds it is, or why it cannot say, as a line of JSON.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { Cause, Effect, Queue, Result, Schema } from "effect"
import { spawn } from "node:child_process"
import { createServer, type Socket } from "node:net"
import { fileURLToPath } from "node:url"
import * as ProcessSockets from "../src/ProcessSockets.ts"
import * as SocketCalls from "../src/SocketCalls.ts"

/** What the check found of one connection. */
const Checked = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Found"), user: Schema.Number }),
  Schema.Struct({ _tag: Schema.Literal("OwnerUnknown"), reason: Schema.String }),
  Schema.Struct({ _tag: Schema.Literal("ConnectionClosed") })
])

const Started = Schema.Struct({ port: Schema.Number, user: Schema.Number })

/** The check could not be started as the account asked for, or ended early. */
class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", { reason: Schema.String }) {}

/**
 * The check, run as `user` through `sudo -n` in a process of its own, until
 * the scope closes: its port, the account it runs as by number, and the
 * result for each connection to the port, one after another.
 */
export const checkAs = (user: string) =>
  Effect.gen(function*() {
    const lines = yield* Queue.unbounded<string, CheckFailed>()
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const started = spawn(
          "sudo",
          ["-n", "-u", user, process.execPath, "--disable-warning=ExperimentalWarning", fileURLToPath(import.meta.url)],
          { cwd: "/", stdio: ["ignore", "pipe", "inherit"] }
        )
        let pending = ""
        started.stdout.setEncoding("utf8").on("data", (data: string) => {
          pending += data
          const complete = pending.split("\n")
          pending = complete.pop() ?? ""
          for (const line of complete) Queue.offerUnsafe(lines, line)
        })
        started.on("close", (code) => {
          Queue.failCauseUnsafe(lines, Cause.fail(new CheckFailed({ reason: `the check ended with ${code}` })))
        })
        return started
      }),
      (started) => Effect.sync(() => started.kill())
    )
    const nextLine = Queue.take(lines)
    const { port, user: runsAs } = yield* Effect.flatMap(
      nextLine,
      Schema.decodeUnknownEffect(Schema.fromJsonString(Started))
    )
    return {
      port,
      user: runsAs,
      next: Effect.flatMap(nextLine, Schema.decodeUnknownEffect(Schema.fromJsonString(Checked)))
    }
  })

/** Prints `value` as a line of JSON, as `checkAs` reads it. */
const write = (value: unknown) => Effect.sync(() => process.stdout.write(`${JSON.stringify(value)}\n`))

if (import.meta.main) {
  const program = Effect.gen(function*() {
    const user = process.getuid?.() ?? -1
    const owners = yield* ProcessSockets.makeOwners(user, SocketCalls.libproc())
    const accepted = yield* Queue.unbounded<Socket>()
    const server = createServer({ pauseOnConnect: true, allowHalfOpen: true }, (socket) => {
      socket.on("error", () => socket.destroy())
      Queue.offerUnsafe(accepted, socket)
    })
    yield* Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void))
    })
    const address = server.address()
    yield* write({ port: address !== null && typeof address === "object" ? address.port : 0, user })
    for (;;) {
      const socket = yield* Queue.take(accepted)
      const result = yield* Effect.result(owners.ownerOf(
        { host: socket.remoteAddress ?? "", port: socket.remotePort ?? 0 },
        { host: socket.localAddress ?? "", port: socket.localPort ?? 0 }
      ))
      yield* write(
        Result.isSuccess(result)
          ? { _tag: "Found", user: result.success }
          : result.failure._tag === "OwnerUnknown"
          ? { _tag: "OwnerUnknown", reason: result.failure.reason }
          : { _tag: "ConnectionClosed" }
      )
      socket.destroy()
    }
  })
  NodeRuntime.runMain(program)
}
