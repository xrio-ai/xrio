// SPDX-License-Identifier: AGPL-3.0-only
import { Deferred, Effect, Exit, Schema } from "effect"
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { connect, createServer, type Socket } from "node:net"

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

// Runs the command in XRIO_RUN_AS_COMMAND, a JSON array of a program and its
// arguments, as the local account XRIO_TEST_OTHER_ACCOUNT names, as
// `<machine>\<name>`, with the password XRIO_TEST_OTHER_ACCOUNT_PASSWORD
// gives: the account a Windows test job makes to stand in for another user.
// It passes its own input on to the command, and the command's output back,
// and gives the command only the system's own variables, so that none of the
// test's environment, the password among it, reaches another account.
// The tests' commands end once their input does, as when the test that
// started them ends: stopping this script would leave the command running,
// and the script cannot stop another account's process.
const runAsScript = [
  "$ErrorActionPreference = 'Stop'",
  "$command = @($env:XRIO_RUN_AS_COMMAND | ConvertFrom-Json)",
  "$account = $env:XRIO_TEST_OTHER_ACCOUNT.Split([char]'\\', 2)",
  "$start = [System.Diagnostics.ProcessStartInfo]::new($command[0])",
  "foreach ($argument in ($command | Select-Object -Skip 1)) { $start.ArgumentList.Add($argument) }",
  "$start.Domain = $account[0]",
  "$start.UserName = $account[1]",
  "$start.Password = ConvertTo-SecureString $env:XRIO_TEST_OTHER_ACCOUNT_PASSWORD -AsPlainText -Force",
  "$start.UseShellExecute = $false",
  "$start.CreateNoWindow = $true",
  "$start.RedirectStandardInput = $true",
  "$start.RedirectStandardOutput = $true",
  "$start.WorkingDirectory = $env:SystemRoot",
  "$start.Environment.Clear()",
  "foreach ($name in 'SystemRoot', 'SystemDrive', 'windir', 'PATH', 'PATHEXT') {",
  "  $start.Environment[$name] = [Environment]::GetEnvironmentVariable($name)",
  "}",
  "$child = [System.Diagnostics.Process]::Start($start)",
  "$copied = $child.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())",
  "[Console]::OpenStandardInput().CopyTo($child.StandardInput.BaseStream)",
  "$child.StandardInput.Close()",
  "$child.WaitForExit()",
  "$copied.Wait()",
  "exit $child.ExitCode"
].join("\n")

/**
 * The program and arguments that run `command` as `user`: through `sudo -n`
 * on Linux and macOS, and on Windows as the account a test job made, which
 * `user` names as `<machine>\<name>`, through PowerShell, with the
 * environment that program needs. On Windows the command gets the
 * program's input.
 */
export const commandAs = (user: string, command: ReadonlyArray<string>) =>
  process.platform === "win32"
    ? {
      file: "pwsh",
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", runAsScript],
      env: {
        ...process.env,
        XRIO_TEST_OTHER_ACCOUNT: user,
        XRIO_RUN_AS_COMMAND: JSON.stringify(command)
      }
    }
    : { file: "sudo", args: ["-n", "-u", user, ...command], env: process.env }

/**
 * On Windows, the local account a test job made to stand in for another
 * user, as `<machine>\<name>`, when it named one.
 */
export const otherWindowsAccount = process.platform === "win32"
  ? process.env["XRIO_TEST_OTHER_ACCOUNT"]
  : undefined

/**
 * Stops a child started as {@link commandAs} runs `user`'s command, or as
 * this process's account when none is named: it closes the child's input,
 * on which the child ends. On Windows, where stopping the PowerShell that
 * runs another account's command would leave that command running, it stops
 * the PowerShell itself only if it has not ended five seconds later.
 */
const stopChild = (child: ChildProcess, user: string | undefined) => {
  child.stdin?.end()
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
      const command = [process.execPath, "--eval", clientScript, String(port), options.request ?? ""]
      const { file, args, env } = options.user === undefined
        ? { file: process.execPath, args: command.slice(1), env: process.env }
        : commandAs(options.user, command)
      const child = spawn(file, args, { cwd: "/", env, stdio: ["pipe", "pipe", "inherit"] })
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
  const { file, args, env } = commandAs(user, [process.execPath, "--eval", ""])
  return spawnSync(file, args, { cwd: "/", env, stdio: "ignore" }).status === 0
}

/** Whether `user` can read the file at `path`, as a check of whether a program there can run as that user. */
export const canReadAs = (user: string, path: string) =>
  spawnSync("sudo", ["-n", "-u", user, "test", "-r", path], { stdio: "ignore" }).status === 0
