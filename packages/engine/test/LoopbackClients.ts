// SPDX-License-Identifier: AGPL-3.0-only
import { Deferred, Effect, Exit, Schema } from "effect"
import { spawn, spawnSync } from "node:child_process"
import { connect, createServer, type Socket } from "node:net"

/** A server on 127.0.0.1 that holds the connections it accepts. */
export interface HoldingServer {
  readonly port: number
  /** The connection accepted from `port` on 127.0.0.1, once it is. */
  readonly acceptedFrom: (port: number) => Effect.Effect<Socket>
  readonly close: () => void
}

/**
 * A server on 127.0.0.1 that holds every connection it accepts unread, as
 * the Relay holds one while it checks whose it is, until the scope closes.
 */
export const holdingServer = Effect.acquireRelease(
  Effect.callback<HoldingServer>(
    (resume) => {
      const accepted: Array<Socket> = []
      // Open at its own end when the client closes its own, so that the
      // server's end stays until the scope closes.
      const server = createServer({ pauseOnConnect: true, allowHalfOpen: true }, (socket) => {
        accepted.push(socket)
        socket.on("error", () => socket.destroy())
      })
      const acceptedFrom = (port: number) =>
        Effect.callback<Socket>((found) => {
          const listener = (socket: Socket) => {
            if (socket.remotePort === port) found(Effect.succeed(socket))
          }
          const known = accepted.find((socket) => socket.remotePort === port)
          if (known === undefined) server.on("connection", listener)
          else found(Effect.succeed(known))
          return Effect.sync(() => server.off("connection", listener))
        })
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        resume(Effect.succeed({
          port: address !== null && typeof address === "object" ? address.port : 0,
          acceptedFrom,
          close: () => {
            for (const socket of accepted) socket.destroy()
            server.close()
          }
        }))
      })
    }
  ),
  (server) => Effect.sync(server.close)
)

/** A connection to `port` on 127.0.0.1 from this process, closed with the scope; its own end. */
export const connectFromHere = (port: number) =>
  Effect.acquireRelease(
    Effect.callback<Socket>((resume) => {
      const socket = connect(port, "127.0.0.1", () => resume(Effect.succeed(socket)))
      socket.on("error", () => socket.destroy())
    }),
    (socket) => Effect.sync(() => socket.destroy())
  )

// Connects to the port its first argument names, prints its own end's port,
// sends its second argument, if any, and stays until the connection closes,
// or for at most 30 seconds; then prints how many bytes it received. It
// leaves without process.exit, which on macOS can drop what a pipe has not
// yet taken.
const clientScript = [
  "const [port, request = ''] = process.argv.slice(1)",
  "let received = 0",
  "const socket = require('node:net').connect(Number(port), '127.0.0.1', () => {",
  "  process.stdout.write(`${socket.localPort}\\n`)",
  "  socket.write(request)",
  "})",
  "socket.on('data', (data) => { received += data.length })",
  "socket.on('close', () => process.stdout.write(`${received}\\n`))",
  "socket.on('error', () => socket.destroy())",
  "setTimeout(() => socket.destroy(), 30_000).unref()"
].join("\n")

/** A child process could not connect, or ended before its connection closed. */
export class ChildFailed extends Schema.TaggedError<ChildFailed>()("ChildFailed", { reason: Schema.String }) {}

/** A connection from a child process. */
export interface ChildConnection {
  /** The port of the child's end. */
  readonly port: number
  /** How many bytes the child received before the connection closed, once it has. */
  readonly closed: Effect.Effect<number, ChildFailed>
}

/**
 * A connection to `port` on 127.0.0.1 from a child process, run as `user`
 * through `sudo -n` when one is named, which sends `request` once connected.
 * The child ends when the connection closes, and is stopped with the scope
 * otherwise.
 */
export const connectFromChild = (port: number, options: { readonly user?: string; readonly request?: string } = {}) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly connection: ChildConnection; readonly stop: () => void }, ChildFailed>((resume) => {
      const command = [process.execPath, "--eval", clientScript, String(port), options.request ?? ""]
      const [file = "", ...args] = options.user === undefined
        ? command
        : ["sudo", "-n", "-u", options.user, ...command]
      const child = spawn(file, args, { cwd: "/", stdio: ["ignore", "pipe", "inherit"] })
      const closed = Deferred.makeUnsafe<number, ChildFailed>()
      let printed = ""
      child.stdout.setEncoding("utf8").on("data", (data: string) => {
        printed += data
        const [connected, received] = printed.split("\n")
        if (received === undefined) return
        resume(Effect.succeed({
          connection: { port: Number(connected), closed: Deferred.await(closed) },
          stop: () => child.kill()
        }))
        if (printed.endsWith("\n") && received !== "") Deferred.doneUnsafe(closed, Exit.succeed(Number(received)))
      })
      child.on("error", (error) => resume(Effect.fail(new ChildFailed({ reason: error.message }))))
      // Once its output has all been read, unlike "exit".
      child.on("close", (code) => {
        const error = new ChildFailed({ reason: `the client exited with ${code} before its connection closed` })
        resume(Effect.fail(error))
        Deferred.doneUnsafe(closed, Exit.fail(error))
      })
    }),
    ({ stop }) => Effect.sync(stop)
  ).pipe(Effect.map(({ connection }) => connection))

/** Whether this process can run a program as `user` through `sudo -n`, without a password. */
export const canRunAs = (user: string) =>
  spawnSync("sudo", ["-n", "-u", user, process.execPath, "--eval", ""], { cwd: "/", stdio: "ignore" }).status === 0

/** Whether `user` can read the file at `path`, as a check of whether a program there can run as that user. */
export const canReadAs = (user: string, path: string) =>
  spawnSync("sudo", ["-n", "-u", user, "test", "-r", path], { stdio: "ignore" }).status === 0
