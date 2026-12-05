// SPDX-License-Identifier: AGPL-3.0-only
import { Deferred, Effect, Exit, Schema } from "effect"
import { type ChildProcessByStdio, spawn, spawnSync } from "node:child_process"
import { connect, createServer, type Socket } from "node:net"
import type { Readable, Writable } from "node:stream"
import { fileURLToPath } from "node:url"

/** A server on 127.0.0.1 that holds the connections it accepts. */
export interface HoldingServer {
  readonly port: number
  /** The connection accepted from `port` on 127.0.0.1, once it is. */
  readonly acceptedFrom: (port: number) => Effect.Effect<Socket>
  readonly close: () => void
}

/**
 * A server on `host`, 127.0.0.1 by default, that holds every connection it
 * accepts unread, as the Relay holds one while it checks whose it is, until
 * the scope closes.
 */
export const holdingServerOn = (host: string) =>
  Effect.acquireRelease(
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
        server.listen(0, host, () => {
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

/** A server on 127.0.0.1 that holds the connections it accepts, as {@link holdingServerOn} makes. */
export const holdingServer = holdingServerOn("127.0.0.1")

/** A connection to `port` on `host`, 127.0.0.1 by default, from this process, closed with the scope; its own end. */
export const connectFromHere = (port: number, host = "127.0.0.1") =>
  Effect.acquireRelease(
    Effect.callback<Socket>((resume) => {
      const socket = connect(port, host, () => resume(Effect.succeed(socket)))
      socket.on("error", () => socket.destroy())
    }),
    (socket) => Effect.sync(() => socket.destroy())
  )

// Connects to the port its first argument names, prints its own end's port,
// sends its second argument, if any, and stays until the connection closes,
// its input ends, or 30 seconds have passed; then prints how many bytes it
// received. It leaves without process.exit, which on macOS can drop what a
// pipe has not yet taken.
const clientScript = [
  "const [port, request = ''] = process.argv.slice(1)",
  "let received = 0",
  "const socket = require('node:net').connect(Number(port), '127.0.0.1', () => {",
  "  process.stdout.write(`${socket.localPort}\\n`)",
  "  socket.write(request)",
  "})",
  "socket.on('data', (data) => { received += data.length })",
  "socket.on('close', () => {",
  "  process.stdout.write(`${received}\\n`)",
  "  process.stdin.destroy()",
  "})",
  "process.stdin.on('end', () => socket.destroy()).resume()",
  "socket.on('error', () => socket.destroy())",
  "setTimeout(() => socket.destroy(), 30_000).unref()"
].join("\n")

// The tests start their processes as another account through the same script
// the Windows job uses to run its tests as the standard account, so that one
// place handles an account's password.
const runAsAccount = fileURLToPath(new URL("../../../infra/ci-runner/run-as-account.ps1", import.meta.url))

/**
 * The program, arguments, environment and folder that run `command` as
 * `user`: through `sudo -n` on Linux and macOS, from `/`; and on Windows as
 * the account a test job made, which `user` names as `<machine>\<name>`,
 * through run-as-account.ps1, with the password in
 * XRIO_TEST_OTHER_ACCOUNT_PASSWORD, from the system's folder, which any
 * account may enter. On Windows the command gets the program's input and
 * none of its environment but the system's own variables, so that no
 * password reaches another account; it ends once its input does, since the
 * script cannot stop another account's process.
 */
const commandAs = (user: string, command: ReadonlyArray<string>) =>
  process.platform === "win32"
    ? {
      file: "pwsh",
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-File",
        runAsAccount,
        "XRIO_TEST_OTHER_ACCOUNT",
        "-PassInput",
        ...command
      ],
      env: { ...process.env, XRIO_TEST_OTHER_ACCOUNT: user },
      cwd: process.env["SystemRoot"]
    }
    : { file: "sudo", args: ["-n", "-u", user, ...command], env: process.env, cwd: "/" }

/**
 * On Windows, the local account a test job made to stand in for another
 * user, as `<machine>\<name>`, when it named one.
 */
export const otherWindowsAccount = process.platform === "win32"
  ? process.env["XRIO_TEST_OTHER_ACCOUNT"]
  : undefined

/** A child process whose input and output this process reads and writes through pipes. */
export type PipedChild = ChildProcessByStdio<Writable, Readable, null>

/**
 * Starts `command`, a program and its arguments, in a child process: as
 * `user` as {@link commandAs} runs it when one is named, and otherwise as
 * this process's account, from `/`. The child's input and output are piped
 * to this process, and what it writes as errors goes to this process's.
 * Stop it with {@link stopChild}, naming the same `user`.
 */
export const spawnAs = (user: string | undefined, command: readonly [string, ...Array<string>]): PipedChild => {
  const [program, ...rest] = command
  const { file, args, env, cwd } = user === undefined
    ? { file: program, args: rest, env: process.env, cwd: "/" }
    : commandAs(user, command)
  return spawn(file, args, { cwd, env, stdio: ["pipe", "pipe", "inherit"] })
}

/**
 * Stops a child {@link spawnAs} started as `user`, or as this process's
 * account when none is named: it closes the child's input, on which the
 * child ends. On Windows, where stopping the PowerShell that runs another
 * account's command would leave that command running, it stops the
 * PowerShell itself only if it has not ended five seconds later.
 */
export const stopChild = (child: PipedChild, user: string | undefined) => {
  child.stdin.end()
  if (process.platform === "win32" && user !== undefined) setTimeout(() => child.kill(), 5_000).unref()
  else child.kill()
}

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
 * as {@link commandAs} runs it when one is named, which sends `request` once
 * connected. The child ends when the connection closes, and is stopped with
 * the scope otherwise.
 */
export const connectFromChild = (port: number, options: { readonly user?: string; readonly request?: string } = {}) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly connection: ChildConnection; readonly stop: () => void }, ChildFailed>((resume) => {
      const child = spawnAs(
        options.user,
        [process.execPath, "--eval", clientScript, String(port), options.request ?? ""]
      )
      const closed = Deferred.makeUnsafe<number, ChildFailed>()
      let printed = ""
      child.stdout.setEncoding("utf8").on("data", (data: string) => {
        printed += data
        const [connected, received] = printed.split("\n")
        if (received === undefined) return
        resume(Effect.succeed({
          connection: { port: Number(connected), closed: Deferred.await(closed) },
          stop: () => stopChild(child, options.user)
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

/** Whether this process can run a program as `user`, as {@link commandAs} runs it, without being asked a password. */
export const canRunAs = (user: string) => {
  const { file, args, env, cwd } = commandAs(user, [process.execPath, "--eval", ""])
  return spawnSync(file, args, { cwd, env, stdio: "ignore" }).status === 0
}

/** Whether `user` can read the file at `path`, as a check of whether a program there can run as that user. */
export const canReadAs = (user: string, path: string) =>
  spawnSync("sudo", ["-n", "-u", user, "test", "-r", path], { stdio: "ignore" }).status === 0
