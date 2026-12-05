// SPDX-License-Identifier: AGPL-3.0-only
// The owner check of macOS or of Windows, run in a process of its own as the
// account that starts it, so that a test can run it as another account than
// its own. It listens on a port of 127.0.0.1, prints the port and the
// account it runs as, then, for each connection it accepts, holds it unread
// and prints whose the check finds it is, or why it cannot say, as a line of
// JSON, until its input ends.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { Cause, Effect, Queue, Result, Schema } from "effect"
import { spawn } from "node:child_process"
import { createServer, type Socket } from "node:net"
import { fileURLToPath } from "node:url"
import * as ProcessSockets from "../src/ProcessSockets.ts"
import * as SocketCalls from "../src/SocketCalls.ts"
import * as TcpTable from "../src/TcpTable.ts"
import { commandAs } from "./LoopbackClients.ts"

/** A user, by its number on macOS, and by its account's security identifier on Windows. */
const User = Schema.Union([Schema.Number, Schema.String])

/** What the check found of one connection. */
const Checked = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Found"), user: User }),
  Schema.Struct({ _tag: Schema.Literal("OwnerUnknown"), reason: Schema.String }),
  Schema.Struct({ _tag: Schema.Literal("ConnectionClosed") })
])

const Started = Schema.Struct({ port: Schema.Number, user: User })

/** The check could not be started as the account asked for, or ended early. */
class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", { reason: Schema.String }) {}

/**
 * The check, run as `user` in a process of its own, as `commandAs` runs it,
 * until the scope closes: its port, the user it runs as, and the result for
 * each connection to the port, one after another.
 */
export const checkAs = (user: string) =>
  Effect.gen(function*() {
    const lines = yield* Queue.unbounded<string, CheckFailed>()
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const { file, args, env, cwd } = commandAs(user, [process.execPath, fileURLToPath(import.meta.url)])
        const started = spawn(file, args, { cwd, env, stdio: ["pipe", "pipe", "inherit"] })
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
      // The check ends once its input does. On Windows that ends the check
      // that PowerShell runs as the other account, which stopping PowerShell
      // would leave running.
      (started) =>
        Effect.sync(() => {
          started.stdin.end()
          if (process.platform === "win32") setTimeout(() => started.kill(), 5_000).unref()
          else started.kill()
        })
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
  // Ends with its input, as when the test that started it ends.
  process.stdin.on("end", () => process.exit(0)).resume()
  const program = Effect.gen(function*() {
    const { user, owners } = process.platform === "win32"
      ? yield* Effect.map(
        TcpTable.makeOwners(undefined, SocketCalls.windows()),
        (check) => ({ user: check.account ?? "", owners: check.owners })
      )
      : {
        user: process.getuid?.() ?? -1,
        owners: yield* ProcessSockets.makeOwners(process.getuid?.() ?? -1, SocketCalls.libproc())
      }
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
