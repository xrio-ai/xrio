// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { CommandError, output } from "./Command.ts"
import type { OpenSocket } from "./MacSockets.ts"
import type { Endpoint, Membership } from "./Sockets.ts"

/** An end as `netstat -n` writes it: `<address>:<port>`, an IPv6 address in brackets, with its zone, which is dropped. */
const endOf = (written: string): Endpoint => {
  const colon = written.lastIndexOf(":")
  return {
    address: written.slice(0, colon).replace(/^\[(.*)\]$/, "$1").replace(/%.*$/, ""),
    port: Number(written.slice(colon + 1))
  }
}

/**
 * The TCP and UDP sockets in `netstat -a -n -o`'s output, in the form the
 * macOS witnesses read `lsof`'s, so that one reading serves both: a line
 * for each socket, its protocol, local end, remote end, a TCP socket's
 * state, and its process's ID last. A UDP socket's remote end is always
 * `*:*`, connected or not, and a listening TCP socket's is the any-address,
 * so neither is given one; `LISTENING` is given as `lsof` names it.
 */
export const netstatSockets = (text: string): ReadonlyArray<OpenSocket> =>
  text.split("\n").flatMap((line): Array<OpenSocket> => {
    const fields = line.trim().split(/\s+/)
    const [protocol, local, remote] = fields
    const pid = Number(fields.at(-1))
    if ((protocol !== "TCP" && protocol !== "UDP") || local === undefined || !Number.isInteger(pid)) return []
    if (protocol === "UDP") return [{ pid, process: "", protocol: "udp", local: endOf(local) }]
    const state = fields[3] ?? ""
    return [{
      pid,
      process: "",
      protocol: "tcp",
      local: endOf(local),
      ...(state === "LISTENING" || remote === undefined ? {} : { remote: endOf(remote) }),
      state: state === "LISTENING" ? "LISTEN" : state
    }]
  })

/** Every TCP and UDP socket on this machine, as `netstatSockets` reads them, with no process's name. */
export const windowsSockets = Effect.fn("WindowsSockets.windowsSockets")(function*() {
  return netstatSockets(yield* output("netstat", ["-a", "-n", "-o"]))
})

/**
 * The groups `netsh interface ipv4 show joins` or its `ipv6` form lists: a
 * heading for each interface, `Interface <n>: <name>`, then a line for each
 * group joined on it, the address last. Windows lists them by interface,
 * not by process, and once for a group however many processes joined it.
 */
export const listedJoins = (text: string): ReadonlyArray<Membership> => {
  const memberships: Array<Membership> = []
  let device: string | undefined
  for (const line of text.split("\n")) {
    const heading = /^Interface \d+: (.*?)\s*$/.exec(line)
    if (heading !== null) device = heading[1]
    const group = /^\s*\d+\s+\d+\s+\S+\s+(\S+)\s*$/.exec(line)?.[1]
    if (device !== undefined && group !== undefined) memberships.push({ device, group })
  }
  return memberships
}

/** The multicast groups joined on this machine, IPv4's and IPv6's, from `netsh`. */
export const windowsMemberships = Effect.fn("WindowsSockets.windowsMemberships")(function*() {
  return [
    ...listedJoins(yield* output("netsh", ["interface", "ipv4", "show", "joins"])),
    ...listedJoins(yield* output("netsh", ["interface", "ipv6", "show", "joins"]))
  ]
})

/** A process as Windows lists it: its ID, its parent's, its program's name and its command line, which it may withhold. */
export interface WindowsProcess {
  readonly pid: number
  readonly parent: number
  readonly name: string
  readonly commandLine: string
}

const Listed = Schema.Array(Schema.Struct({
  ProcessId: Schema.Int,
  ParentProcessId: Schema.Int,
  Name: Schema.String,
  CommandLine: Schema.NullOr(Schema.String)
}))

/**
 * The processes `ConvertTo-Json` wrote of `Win32_Process`'s instances, each
 * with its command line, or an empty one where Windows withholds it.
 */
export const listedWindowsProcesses = (json: string) =>
  Schema.decodeEffect(Schema.fromJsonString(Listed))(json).pipe(
    Effect.mapError((error) => new CommandError({ message: `PowerShell's list of processes: ${error.message}` })),
    Effect.map((listed): ReadonlyArray<WindowsProcess> =>
      listed.map(({ CommandLine, Name, ParentProcessId, ProcessId }) => ({
        pid: ProcessId,
        parent: ParentProcessId,
        name: Name,
        commandLine: CommandLine ?? ""
      }))
    )
  )

/**
 * Every process on this machine, from `Win32_Process` through PowerShell 7,
 * which reads it in about half a second on a hosted runner; neither
 * `tasklist` nor `netstat` gives a process's parent.
 */
export const windowsProcesses = Effect.fn("WindowsSockets.windowsProcesses")(function*() {
  return yield* listedWindowsProcesses(
    yield* output("pwsh", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      // A read that fails, as Windows cancels one on a busy runner, ends the
      // command with an error, not with an empty list of processes.
      "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -ErrorAction Stop | " +
      "Select-Object ProcessId, ParentProcessId, Name, CommandLine)"
    ])
  )
})
