// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { hasCode } from "./PrivateFile.ts"

/** Whether no process has the id `pid`, as `kill` with no signal tells it: one this user may not signal is there. */
const noneHas = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return false
  } catch (cause) {
    return hasCode(cause, "ESRCH")
  }
}

/** The fields of `/proc/<pid>/stat` after the process's name, the first its state, or none when it cannot be read. */
const statFields = (pid: number): ReadonlyArray<string> | undefined => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")
  } catch {
    return undefined
  }
}

/**
 * Whether the process `pid` has ended: none has that id, or, on Linux, the
 * one that has it has exited, `Z` in `/proc`, waiting for its parent to read
 * its status, which a process whose parent ended waits for until the
 * system's first process reads it, or `X`, its parent reading its status
 * now. One whose `/proc` entry cannot be read, as when its parent has read
 * its status in that moment and the system has let its id go, whatever
 * error the read gives, is looked for again. A process given that id once
 * the one that had it ended is taken for it; a caller with the start the
 * record gives checks that too (`Finder.holderRuns`).
 */
export const hasEnded = Effect.fn("ProcessState.hasEnded")(function*(pid: number) {
  return yield* Effect.sync(() => {
    if (noneHas(pid)) return true
    const fields = statFields(pid)
    if (fields === undefined) return noneHas(pid)
    return fields[0] === "Z" || fields[0] === "X"
  })
})

/**
 * When the process `pid` started, on Linux: the clock ticks from the
 * system's start that `/proc/<pid>/stat` gives, as text, which no other
 * process the system gives that id later within one boot of the system has.
 * None elsewhere, or when that entry cannot be read.
 */
export const startOf = Effect.fn("ProcessState.startOf")(function*(pid: number) {
  return yield* Effect.sync(() => statFields(pid)?.[19])
})

/**
 * Which boot of the system this is, on Linux: the id
 * `/proc/sys/kernel/random/boot_id` gives, new at each boot, so that a
 * process's start (`startOf`), which counts from the boot, is told apart from
 * the same count in another boot. None elsewhere, or when it cannot be read.
 */
export const currentBoot = Effect.fn("ProcessState.currentBoot")(function*() {
  return yield* Effect.sync(() => {
    try {
      const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
      return id === "" ? undefined : id
    } catch {
      return undefined
    }
  })
})
