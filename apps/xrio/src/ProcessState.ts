// SPDX-License-Identifier: AGPL-3.0-only
import { SystemErrors } from "@xrio-dev/engine"
import { Effect } from "effect"
import { readFileSync, readlinkSync } from "node:fs"

/** Whether no process has the id `pid`, as `kill` with no signal tells it: one this user may not signal is there. */
const noneHas = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return false
  } catch (cause) {
    return SystemErrors.hasCode(cause, "ESRCH")
  }
}

/** The fields of `/proc/<pid>/stat` after the process's name, the first its state, or none when it cannot be read. */
const statFields = (pid: number | "self"): ReadonlyArray<string> | undefined => {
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
 * When this process started, on Linux, as `startOf` gives a process's, read
 * from `/proc/self/stat`: this process's own entry whatever namespace `/proc`
 * numbers its entries in, where `/proc/<its id>` may be another's, as behind a
 * `/proc` mounted for an ancestor's namespace. The start counts from the boot
 * either way. None elsewhere, or when it cannot be read.
 */
const ownStart = Effect.fn("ProcessState.ownStart")(function*() {
  return yield* Effect.sync(() => statFields("self")?.[19])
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

/**
 * The process-id namespace this process runs in, on Linux, as the link
 * `/proc/self/ns/pid` names it, as `pid:[4026531836]`: a process id names the
 * same process to two processes only when they share one, as two containers
 * may not even where they share a network and a folder. None elsewhere, where
 * a process id is the machine's, or when it cannot be read.
 */
export const currentPidNamespace = Effect.fn("ProcessState.currentPidNamespace")(function*() {
  return yield* Effect.sync(() => {
    try {
      const link = readlinkSync("/proc/self/ns/pid")
      return link === "" ? undefined : link
    } catch {
      return undefined
    }
  })
})

/** What `currentTimeNamespace` gives, and a record holds, on a kernel with no time namespaces. */
export const noTimeNamespaces = "none"

/**
 * The time namespace this process runs in, on Linux 5.6 and later, as the link
 * `/proc/self/ns/time` names it: the kernel gives a process's start in
 * `/proc/<pid>/stat` with the boottime offset of the reader's time namespace,
 * so two starts compare only when both were read in one. It is
 * `noTimeNamespaces` where the link is missing (`ENOENT`): on a kernel with no
 * time namespaces, and for a process that finds no `/proc/self`, as where no
 * `/proc` is mounted, which then reads no process-id namespace either, so
 * that `sameProcess` answers `unknown` before it compares any start. It is
 * undefined where the link cannot be read otherwise, and elsewhere than
 * Linux, so that an unread link never matches.
 */
export const currentTimeNamespace = Effect.fn("ProcessState.currentTimeNamespace")(function*() {
  return yield* Effect.sync(() => {
    if (process.platform !== "linux") return undefined
    try {
      const link = readlinkSync("/proc/self/ns/time")
      return link === "" ? undefined : link
    } catch (cause) {
      return SystemErrors.hasCode(cause, "ENOENT") ? noTimeNamespaces : undefined
    }
  })
})

/** What tells a process apart from another given its id, as a record gives it (`ownIdentity`). */
export interface ProcessIdentity {
  /** When the process started, as `startOf` gives it, counted from the boot in its time namespace. */
  readonly started?: string | undefined
  /** Which boot of the system it started in (`currentBoot`). */
  readonly boot?: string | undefined
  /** The process-id namespace it runs in (`currentPidNamespace`). */
  readonly pidNamespace?: string | undefined
  /** The time namespace it runs in, `noTimeNamespaces` on a kernel with none (`currentTimeNamespace`). */
  readonly timeNamespace?: string | undefined
}

/**
 * The fields of `record` that tell its process apart (`ProcessIdentity`), and
 * nothing else, so that a reader of a record carries them all.
 */
export const identityOf = (record: ProcessIdentity): ProcessIdentity => {
  // Every field of `ProcessIdentity`, each required here, so that one left out is a type error.
  const identity: { readonly [Key in keyof Required<ProcessIdentity>]: ProcessIdentity[Key] } = {
    started: record.started,
    boot: record.boot,
    pidNamespace: record.pidNamespace,
    timeNamespace: record.timeNamespace
  }
  return identity
}

/**
 * What a record says of the process writing it, on Linux: its start, read
 * from its own entry (`ownStart`), the boot it started in (`currentBoot`), and
 * the process-id and time namespaces it runs in (`currentPidNamespace`,
 * `currentTimeNamespace`), each only when it can be read. `xrio serve` writes
 * these in its record, so that a command can tell its process from another
 * given its id (`sameProcess`). None of them elsewhere.
 */
export const ownIdentity = Effect.fn("ProcessState.ownIdentity")(function*() {
  const started = yield* ownStart()
  const boot = yield* currentBoot()
  const pidNamespace = yield* currentPidNamespace()
  const timeNamespace = yield* currentTimeNamespace()
  const identity: ProcessIdentity = {
    ...(started === undefined ? {} : { started }),
    ...(boot === undefined ? {} : { boot }),
    ...(pidNamespace === undefined ? {} : { pidNamespace }),
    ...(timeNamespace === undefined ? {} : { timeNamespace })
  }
  return identity
})

/**
 * Whether `/proc` gives process ids as this process's namespace does, on
 * Linux. A `/proc` mounted for another namespace, as an ancestor's within a
 * container that shares the Engine's, numbers its entries in that one, so
 * that `/proc/<pid>` there is another process than `kill` reaches by the same
 * id. The `NStgid` line of `/proc/self/status` gives this process's id in each
 * namespace from the mount's down to its own (proc(5), Linux 4.1 and later),
 * so it holds one id, this process's own, only for a `/proc` of its own
 * namespace, even where its id in an ancestor's happens to be the same. On a
 * kernel that gives no such line, `/proc/self` naming this process's own id
 * stands for it, which such a coincidence of ids can pass, a stated limit.
 * False when `/proc/self/status` cannot be read, or gives no such line and
 * `/proc/self` cannot be read.
 */
const procShowsOwnIds = Effect.fn("ProcessState.procShowsOwnIds")(function*() {
  return yield* Effect.sync(() => {
    try {
      const line = /^NStgid:\s*(.*)$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1]
      if (line !== undefined) {
        const ids = line.trim().split(/\s+/)
        return ids.length === 1 && ids[0] === String(process.pid)
      }
      return readlinkSync("/proc/self") === String(process.pid)
    } catch {
      return false
    }
  })
})

/**
 * Where this process watches process ids from, on Linux: its process-id
 * namespace (`currentPidNamespace`), whether `/proc` numbers its entries as
 * that namespace does (`procShowsOwnIds`), and its time namespace
 * (`currentTimeNamespace`). None of them changes while it runs, so a caller
 * that checks one process many times, as a wait does, reads them once.
 */
export interface WatchedFrom {
  /** This process's process-id namespace, none where it cannot be read (`currentPidNamespace`). */
  readonly pidNamespace: string | undefined
  /** Whether `/proc` numbers its entries as that namespace does (`procShowsOwnIds`). */
  readonly procShowsOwnIds: boolean
  /** This process's time namespace, `noTimeNamespaces` on a kernel with none, none unread (`currentTimeNamespace`). */
  readonly timeNamespace: string | undefined
}

/** Where this process watches process ids from (`WatchedFrom`), read now. */
export const watchedFrom = Effect.fn("ProcessState.watchedFrom")(function*() {
  const view: WatchedFrom = {
    pidNamespace: yield* currentPidNamespace(),
    procShowsOwnIds: yield* procShowsOwnIds(),
    timeNamespace: yield* currentTimeNamespace()
  }
  return view
})

/**
 * What the process `pid` is to a record of it that gives when it started and
 * in which boot, `record`, as an Engine's record does on Linux: `ended` when
 * no process has that id, or the one that has it has exited (`hasEnded`);
 * `other` when, on Linux, this system reads a start or a boot the record gives
 * and finds it differs, as for a process the system gave the id of one that
 * ended, in this boot or after a restart, whatever else it can or cannot read;
 * `same` when the record gives both, and both are read and match; and
 * `unknown` otherwise: elsewhere than Linux, which reads neither, for a record
 * that gives neither, and when what the record gives cannot be read or matches
 * but the record or the reading lacks the other, as an entry of `/proc` its
 * user may not read. So one mismatch read is enough for another process, and a
 * match needs both. `from` is where this process watches from, read now unless
 * given (`watchedFrom`). On Linux, all of this holds only when the record
 * names the process-id namespace it was written in and this process runs in
 * that one (`currentPidNamespace`), and `/proc` numbers its entries as that
 * namespace does (`procShowsOwnIds`): with another namespace, or either not
 * known, as for a record written before records named it, or a `/proc` of
 * another, the id is taken to name no process this one can watch, and the
 * answer is `unknown`, never `ended` or `other`. So a process is said to have
 * ended, or to be another's, only from the kernel's own `/proc` mounted for
 * this process's own namespace; a `/proc` or a namespace link made to answer
 * otherwise than the kernel's own, as by a bind over one of its entries or
 * another program's file system in its place, is outside what this can tell, a
 * stated limit. The record's start is compared only when the record names the
 * time namespace this process runs in, or both found the kernel has none
 * (`noTimeNamespaces`), never when either could not read its own, since the
 * kernel gives a start with the reader's boottime offset: a start from another
 * time namespace than this one's is not read, so that it gives no `other`, and
 * no `same`.
 */
export const sameProcess = Effect.fn("ProcessState.sameProcess")(function*(
  pid: number,
  record: ProcessIdentity,
  from?: WatchedFrom
) {
  const view = process.platform === "linux" ? from ?? (yield* watchedFrom()) : undefined
  if (view !== undefined) {
    if (view.pidNamespace === undefined || view.pidNamespace !== record.pidNamespace) return "unknown" as const
    if (!view.procShowsOwnIds) return "unknown" as const
  }
  if (yield* hasEnded(pid)) return "ended" as const
  if (view === undefined) return "unknown" as const
  const boot = record.boot === undefined ? undefined : yield* currentBoot()
  // A start read in another time namespace than the record's is not the same count: it is not compared.
  const comparable = record.started !== undefined && view.timeNamespace !== undefined
    && view.timeNamespace === record.timeNamespace
  const started = comparable ? yield* startOf(pid) : undefined
  if ((boot !== undefined && boot !== record.boot) || (started !== undefined && started !== record.started)) {
    return "other" as const
  }
  return boot !== undefined && started !== undefined ? "same" as const : "unknown" as const
})
