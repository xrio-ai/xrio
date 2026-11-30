// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { Effect } from "effect"
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import * as UserDataDir from "../src/UserDataDir.ts"

/**
 * When process `processId` started, on Linux, as `/proc/<id>/stat` gives it
 * (`UserDataDir.parseStat`): the clock ticks from the system's start, which
 * no process the system gives that ID later within the same boot has. Read
 * from the file, with no process started for it, so that no process of the
 * reading's own can take the ID. None elsewhere, or once the process has
 * gone. It reads `/proc` as the system mounts it, taken to number
 * processes as this one's process-ID namespace does, as in the containers the
 * tests run in: a `/proc` of another namespace is outside what it can tell, a
 * stated limit.
 */
export const startOf = (processId: number): string | undefined => {
  if (process.platform !== "linux") return undefined
  try {
    // `parseStat` gives "" for a field it cannot find, which is no start read.
    return UserDataDir.parseStat(readFileSync(`/proc/${processId}/stat`, "utf8")).started || undefined
  } catch {
    return undefined
  }
}

/**
 * Whether process `processId` still has the start `started`, read when a
 * test found it: on Linux, only when both that start and the one read now
 * are there and match, so that a start that could not be read never passes;
 * elsewhere, where no start is read, always, a stated limit of the tests
 * that use it.
 */
export const stillStarted = (processId: number, started: string | undefined): boolean => {
  if (process.platform !== "linux") return true
  return started !== undefined && startOf(processId) === started
}

/**
 * Sends SIGKILL to `processId`, and gives whether it did, only while it is
 * still a running child of this process whose command line holds
 * `commandLine`, checked in the same synchronous step as the signal: Node
 * collects a child only between steps, so within one its number cannot pass
 * to another process. A child that has ended, not yet collected, has an empty
 * command line and is not signaled.
 */
export const killChild = (processId: number, commandLine: string) =>
  Effect.try(() => {
    const stat = readFileSync(`/proc/${processId}/stat`, "utf8")
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
    if (parent !== process.pid || !readFileSync(`/proc/${processId}/cmdline`, "utf8").includes(commandLine)) {
      return false
    }
    process.kill(processId, "SIGKILL")
    return true
  })

/**
 * The process IDs of `parent`'s children, as `pgrep` lists them now, or,
 * given `commandPattern`, of those whose command lines match it, which lists
 * none that has ended, whose command line is gone. `pgrep` runs with no
 * shell, and never lists itself. A `pgrep` that fails otherwise than by
 * finding none fails the case, with what it said.
 */
export const childrenOf = (parent: number, commandPattern?: string): ReadonlyArray<number> => {
  const listed = spawnSync(
    "pgrep",
    ["-P", String(parent), ...(commandPattern === undefined ? [] : ["-f", commandPattern])],
    { encoding: "utf8" }
  )
  // 1: none matched.
  assert.include([0, 1], listed.status, `pgrep failed: ${listed.error?.message ?? listed.stderr}`)
  return listed.stdout.trim().split("\n").filter((line) => line !== "").map(Number)
}

/**
 * A process of the test's own that runs until it is ended, with `args` after
 * its script on its command line, for the cases that show a test's signals
 * pass it by; `detached`, in a process group of its own, as a browser the
 * driver starts is. It is killed when the scope closes.
 */
export const idleProcess = (args: ReadonlyArray<string> = [], { detached = false } = {}) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", ...args], { stdio: "ignore", detached })
    ),
    (child) => Effect.sync(() => child.kill("SIGKILL"))
  )

/** Whether `child` ends within `millis` milliseconds. */
export const endsWithin = (child: ChildProcess, millis: number) =>
  Effect.callback<boolean>((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) return resume(Effect.succeed(true))
    const timer = setTimeout(() => resume(Effect.succeed(false)), millis)
    child.once("exit", () => {
      clearTimeout(timer)
      resume(Effect.succeed(true))
    })
  })

/** A call of `process.kill`, as `recordedKills` keeps it. */
export interface KillCall {
  readonly processId: number
  readonly signal: string | number | undefined
}

/**
 * Each call of `process.kill` this process makes while the scope is open, Effect's spawner's among them, recorded and
 * then passed on as made, so that a case can see which group the spawner signals, and when. `process.kill` is put back
 * when the scope closes.
 */
export const recordedKills = Effect.acquireRelease(
  Effect.sync(() => {
    const original = Object.getOwnPropertyDescriptor(process, "kill")
    const kill = process.kill.bind(process)
    const calls: Array<KillCall> = []
    process.kill = (processId: number, signal?: string | number) => {
      calls.push({ processId, signal })
      return kill(processId, signal)
    }
    return { original, calls }
  }),
  ({ original }) =>
    Effect.sync(() => {
      if (original === undefined) Reflect.deleteProperty(process, "kill")
      else Object.defineProperty(process, "kill", original)
    })
).pipe(Effect.map(({ calls }): ReadonlyArray<KillCall> => calls))
