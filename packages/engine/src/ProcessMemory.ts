// SPDX-License-Identifier: AGPL-3.0-only
import { BrowserMemory } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import * as NodeFfi from "./NodeFfi.ts"

// How the Engine reads the memory of a browser's processes, for the Session
// Pool's memory limit, on each system it runs on: on Linux from `/proc`, as
// the driver reads it; on macOS and Windows, where no file tells it, through
// one call into the system for each process, made through Node's own
// `node:ffi`, so that no program is started for each check. The calls are
// synchronous: each holds the event loop while it runs, a few microseconds.

/**
 * The memory of the browser's processes cannot be read on this system, or
 * with this Node, so the Session Pool's memory limit cannot apply.
 */
export class MemoryUnreadable extends Schema.TaggedError<MemoryUnreadable>()("MemoryUnreadable", {
  reason: Schema.String
}) {}

// What `node:ffi` takes for the macOS functions below, in their C order.
const libprocSignatures = {
  proc_pid_rusage: { arguments: ["int32", "int32", "buffer"], return: "int32" },
  proc_pidinfo: { arguments: ["int32", "int32", "uint64", "buffer", "int32"], return: "int32" }
} as const

/** The libproc functions, as `node:ffi` calls them by {@link libprocSignatures}. */
export interface LibprocFunctions {
  readonly proc_pid_rusage: (pid: number, flavor: number, buffer: Buffer) => number
  readonly proc_pidinfo: (pid: number, flavor: number, argument: bigint, buffer: Buffer, size: number) => number
}

// What `node:ffi` takes for the Windows functions below, in their C order. A
// handle is a pointer, which it gives and takes as a bigint.
const kernelSignatures = {
  OpenProcess: { arguments: ["uint32", "int32", "uint32"], return: "pointer" },
  CloseHandle: { arguments: ["pointer"], return: "int32" },
  GetExitCodeProcess: { arguments: ["pointer", "buffer"], return: "int32" },
  K32GetProcessMemoryInfo: { arguments: ["pointer", "buffer", "uint32"], return: "int32" }
} as const

/** The functions of `kernel32.dll` that open a process, tell whether it has ended, and read its memory. */
export interface KernelFunctions {
  readonly OpenProcess: (access: number, inherit: number, pid: number) => bigint
  readonly CloseHandle: (handle: bigint) => number
  readonly GetExitCodeProcess: (process: bigint, code: Buffer) => number
  readonly K32GetProcessMemoryInfo: (process: bigint, counters: Buffer, size: number) => number
}

/**
 * The part of `node:ffi` used here. Node 24, the oldest Node the packages
 * take, has no such module, so its types, which the packages compile
 * against, declare none.
 */
interface Ffi {
  readonly dlopen: {
    (path: string, signatures: typeof libprocSignatures): { readonly functions: LibprocFunctions }
    (path: string, signatures: typeof kernelSignatures): { readonly functions: KernelFunctions }
  }
}

const isFfi = (module: object | undefined): module is Ffi => NodeFfi.offers(module)

/** The functions `node:ffi` opens from the library at `path` by `signatures`. */
const opened = <A>(path: string, open: (ffi: Ffi) => { readonly functions: A }) =>
  Effect.suspend(() => {
    const module = NodeFfi.load()
    return isFfi(module)
      ? Effect.try({
        try: () => open(module).functions,
        catch: (cause) => new MemoryUnreadable({ reason: `${path} could not be opened: ${String(cause)}` })
      })
      : Effect.fail(
        new MemoryUnreadable({
          reason: NodeFfi.needed("The Engine", process.version, "it reads its browsers' memory through node:ffi")
        })
      )
  })

/** A call into the system, whose throw fails with `MemoryUnread` for the process `id`. */
const attempt = <A>(id: number, call: () => A) =>
  Effect.try({
    try: call,
    catch: (cause) => new BrowserMemory.MemoryUnread({ id, reason: String(cause) })
  })

// From xnu's `bsd/sys/resource.h` and `bsd/sys/proc_info.h`. A
// `rusage_info_v0` holds, after a UUID of 16 bytes, ten counts of eight bytes
// each, the physical footprint the eighth of them, at 72. A `proc_bsdinfo`
// holds the process's status at 4, which is SZOMB once it has exited and its
// parent has not yet reaped it.
const RUSAGE_INFO_V0 = 0
const RUSAGE_INFO_V0_SIZE = 96
const PHYSICAL_FOOTPRINT = 72
const PROC_PIDTBSDINFO = 3
const BSDINFO_SIZE = 136
const PROCESS_STATUS = 4
const SZOMB = 5

/**
 * On macOS, the reader of a process's physical footprint, the memory it
 * holds alone, resident, compressed or swapped, as Activity Monitor's Memory
 * column and Chromium's own footprint give it, through `proc_pid_rusage` of
 * `functions`. The system answers only for the caller's own user's
 * processes, unless the caller is the superuser; the browser's run as the
 * Engine's. A process it does not answer for is taken to have ended when
 * the system no longer lists it, or lists it as exited and not yet reaped.
 */
export const libprocReader = (functions: LibprocFunctions): BrowserMemory.Reader => {
  // Reused by every call: the calls are synchronous, so no two use one at once.
  const usage = Buffer.alloc(RUSAGE_INFO_V0_SIZE)
  const bsdinfo = Buffer.alloc(BSDINFO_SIZE)
  return {
    bytesOf: (id) =>
      attempt(id, () => {
        if (functions.proc_pid_rusage(id, RUSAGE_INFO_V0, usage) === 0) {
          return { _tag: "Read" as const, bytes: Number(usage.readBigUInt64LE(PHYSICAL_FOOTPRINT)) }
        }
        const read = functions.proc_pidinfo(id, PROC_PIDTBSDINFO, 0n, bsdinfo, BSDINFO_SIZE)
        return read < BSDINFO_SIZE || bsdinfo.readUInt32LE(PROCESS_STATUS) === SZOMB
          ? { _tag: "Ended" as const }
          : { _tag: "Refused" as const }
      }).pipe(
        Effect.flatMap((result) =>
          result._tag === "Read"
            ? Effect.succeed(result.bytes)
            : result._tag === "Ended"
            ? Effect.undefined
            : Effect.fail(
              new BrowserMemory.MemoryUnread({ id, reason: "the system does not give the process's memory" })
            )
        )
      )
  }
}

// From the Windows SDK's `winnt.h`, `minwinbase.h` and `psapi.h`. A
// PROCESS_MEMORY_COUNTERS_EX, on a 64-bit system, holds its own size at 0,
// then nine sizes of eight bytes each from 8, its private bytes the last of
// them, at 72.
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const STILL_ACTIVE = 259
const COUNTERS_SIZE = 80
const PRIVATE_BYTES = 72

/**
 * Whether the process `id` has ended, as Node's `process.kill` with no signal
 * tells it: the system refuses it as no process, ESRCH, rather than as one it
 * may not reach, EPERM.
 */
const hasEnded = (id: number) => {
  try {
    process.kill(id, 0)
    return false
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH"
  }
}

/**
 * On Windows, the reader of a process's private bytes, the memory it has
 * committed for itself alone, resident or paged out, as Chromium's own
 * footprint gives it, through `K32GetProcessMemoryInfo` of `functions`. A
 * process is opened only to read what any process of its user may, so a
 * browser's sandboxed processes are read as its others are. One the system
 * will not open is taken to have ended when `ended` says so, as Node's
 * `process.kill` with no signal does by default; and one opened that is no
 * longer running, which a handle its parent holds keeps open, has ended.
 */
export const windowsReader = (
  functions: KernelFunctions,
  ended: (id: number) => boolean = hasEnded
): BrowserMemory.Reader => {
  // Reused by every call: the calls are synchronous, so no two use one at once.
  const counters = Buffer.alloc(COUNTERS_SIZE)
  const code = Buffer.alloc(4)
  return {
    bytesOf: (id) =>
      attempt(id, () => {
        const handle = functions.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, id)
        if (handle === 0n) return ended(id) ? { _tag: "Ended" as const } : { _tag: "Refused" as const }
        try {
          if (functions.GetExitCodeProcess(handle, code) === 0) return { _tag: "Refused" as const }
          if (code.readUInt32LE(0) !== STILL_ACTIVE) return { _tag: "Ended" as const }
          counters.fill(0)
          counters.writeUInt32LE(COUNTERS_SIZE, 0)
          if (functions.K32GetProcessMemoryInfo(handle, counters, COUNTERS_SIZE) === 0) {
            return { _tag: "Refused" as const }
          }
          return { _tag: "Read" as const, bytes: Number(counters.readBigUInt64LE(PRIVATE_BYTES)) }
        } finally {
          functions.CloseHandle(handle)
        }
      }).pipe(
        Effect.flatMap((result) =>
          result._tag === "Read"
            ? Effect.succeed(result.bytes)
            : result._tag === "Ended"
            ? Effect.undefined
            : Effect.fail(
              new BrowserMemory.MemoryUnread({ id, reason: "the system does not give the process's memory" })
            )
        )
      )
  }
}

/**
 * The reader of a process's memory on this system: on Linux from `/proc`;
 * on macOS through libproc at `libprocPath`, `/usr/lib/libproc.dylib` by
 * default; on Windows through `kernel32.dll`. Fails with
 * {@link MemoryUnreadable} on any other system, and where the system's
 * library cannot be opened or this Node has no `node:ffi`.
 */
export const reader = Effect.fn("ProcessMemory.reader")(function*(libprocPath: string = "/usr/lib/libproc.dylib") {
  switch (process.platform) {
    case "linux":
      return yield* BrowserMemory.procReader
    case "darwin":
      return libprocReader(yield* opened(libprocPath, (ffi) => ffi.dlopen(libprocPath, libprocSignatures)))
    case "win32":
      return windowsReader(yield* opened("kernel32.dll", (ffi) => ffi.dlopen("kernel32.dll", kernelSignatures)))
    default:
      return yield* new MemoryUnreadable({
        reason: `no way to read a process's memory is known on ${process.platform}`
      })
  }
})
