// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { type ChildProcess, spawn } from "node:child_process"
import * as ProcessMemory from "../src/ProcessMemory.ts"
import * as FfiProcess from "./FfiProcess.ts"
import { holding } from "./HeldMemory.ts"

// Sizes up to the largest a number holds exactly, which a process's memory
// never nears.
const Bytes = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))

const MiB = 1024 * 1024

/**
 * libproc's functions as a stand-in gives them: `proc_pid_rusage` writes
 * `usage`, every byte `fill` but the physical footprint, at 72, or fails
 * when `usage` is undefined; `proc_pidinfo` writes a `proc_bsdinfo` with the
 * process's status at 4, or fails when `status` is undefined.
 */
const libproc = (usage: { readonly footprint: number; readonly fill: number } | undefined, status?: number) => ({
  proc_pid_rusage: (_pid: number, flavor: number, buffer: Buffer) => {
    assert.strictEqual(flavor, 0)
    if (usage === undefined) return -1
    buffer.fill(usage.fill)
    buffer.writeBigUInt64LE(BigInt(usage.footprint), 72)
    return 0
  },
  proc_pidinfo: (_pid: number, flavor: number, _argument: bigint, buffer: Buffer, size: number) => {
    assert.strictEqual(flavor, 3)
    if (status === undefined) return 0
    buffer.fill(0)
    buffer.writeUInt32LE(status, 4)
    return size
  }
})

describe("libprocReader", () => {
  it.effect.prop(
    "reads the physical footprint wherever the other counts are",
    [Bytes, Byte],
    ([footprint, fill]) =>
      Effect.gen(function*() {
        const reader = ProcessMemory.libprocReader(libproc({ footprint, fill }))
        assert.strictEqual(yield* reader.bytesOf(7), footprint)
      })
  )

  it.effect("takes a process the system does not answer for to have ended once it is gone or exited", () =>
    Effect.gen(function*() {
      // Gone: the system lists no such process, and no such process is left to signal.
      assert.isUndefined(yield* ProcessMemory.libprocReader(libproc(undefined), () => true).bytesOf(7))
      // Exited and not yet reaped (SZOMB).
      assert.isUndefined(yield* ProcessMemory.libprocReader(libproc(undefined, 5), () => false).bytesOf(7))
      // Running (SRUN), as another user's process is: its memory is unread, not none.
      const running = yield* Effect.flip(ProcessMemory.libprocReader(libproc(undefined, 2), () => true).bytesOf(7))
      assert.deepStrictEqual([running._tag, running.id], ["MemoryUnread", 7])
      // Listed by neither call, yet still there to signal: unread, not none.
      const unlisted = yield* Effect.flip(ProcessMemory.libprocReader(libproc(undefined), () => false).bytesOf(7))
      assert.deepStrictEqual([unlisted._tag, unlisted.id], ["MemoryUnread", 7])
    }))
})

/**
 * kernel32's functions as a stand-in gives them, recording which handles are
 * open: `OpenProcess` gives handle 9, or none when `opens` is false;
 * `GetExitCodeProcess` writes `exitCode`; `K32GetProcessMemoryInfo` writes
 * `counters`, every byte `fill` but the size, which it checks, and the
 * private bytes at 72.
 */
const kernel = (
  options: {
    readonly opens: boolean
    readonly exitCode?: number
    /** The exit code once its memory has been asked for, as of a process that ended in between: `exitCode` if not given. */
    readonly exitCodeAfter?: number
    readonly counters?: { readonly privateBytes: number; readonly fill: number }
  }
) => {
  const open = new Set<bigint>()
  let asked = false
  return {
    open,
    functions: {
      OpenProcess: (access: number, inherit: number, _pid: number) => {
        // Only what any process of its user may read, so that the browser's sandboxed processes are read too.
        assert.deepStrictEqual([access, inherit], [0x1000, 0])
        if (!options.opens) return 0n
        open.add(9n)
        return 9n
      },
      CloseHandle: (handle: bigint) => Number(open.delete(handle)),
      GetExitCodeProcess: (_process: bigint, code: Buffer) => {
        code.writeUInt32LE((asked ? options.exitCodeAfter : undefined) ?? options.exitCode ?? 259, 0)
        return 1
      },
      K32GetProcessMemoryInfo: (_process: bigint, buffer: Buffer, size: number) => {
        assert.deepStrictEqual([buffer.readUInt32LE(0), size], [80, 80])
        asked = true
        if (options.counters === undefined) return 0
        buffer.fill(options.counters.fill, 4)
        buffer.writeBigUInt64LE(BigInt(options.counters.privateBytes), 72)
        return 1
      }
    }
  }
}

describe("windowsReader", () => {
  it.effect.prop("reads the private bytes wherever the other counts are, and closes the process", [Bytes, Byte], (
    [privateBytes, fill]
  ) =>
    Effect.gen(function*() {
      const { functions, open } = kernel({ opens: true, counters: { privateBytes, fill } })
      assert.strictEqual(yield* ProcessMemory.windowsReader(functions).bytesOf(7), privateBytes)
      assert.strictEqual(open.size, 0)
    }))

  it.effect("takes a process to have ended when it no longer runs, or will not open and is gone", () =>
    Effect.gen(function*() {
      // Opened through a handle its parent still holds, it has exited.
      const exited = kernel({ opens: true, exitCode: 0, counters: { privateBytes: MiB, fill: 0 } })
      assert.isUndefined(yield* ProcessMemory.windowsReader(exited.functions).bytesOf(7))
      assert.strictEqual(exited.open.size, 0)
      const unopened = kernel({ opens: false })
      assert.isUndefined(yield* ProcessMemory.windowsReader(unopened.functions, () => true).bytesOf(7))
      // One that will not open and has not ended is unread, not none.
      const refused = yield* Effect.flip(ProcessMemory.windowsReader(unopened.functions, () => false).bytesOf(7))
      assert.deepStrictEqual([refused._tag, refused.id], ["MemoryUnread", 7])
      // One that ended between the check that it runs and the read of its memory has ended.
      const endedBetween = kernel({ opens: true, exitCodeAfter: 0 })
      assert.isUndefined(yield* ProcessMemory.windowsReader(endedBetween.functions).bytesOf(7))
      assert.strictEqual(endedBetween.open.size, 0)
      // One still running whose memory the system does not give is unread.
      const unanswered = kernel({ opens: true })
      const unread = yield* Effect.flip(ProcessMemory.windowsReader(unanswered.functions).bytesOf(7))
      assert.deepStrictEqual([unread._tag, unread.id], ["MemoryUnread", 7])
      assert.strictEqual(unanswered.open.size, 0)
    }))
})

/** A process that has ended: started, then waited for, so that Node has reaped it. */
const endedProcess = Effect.callback<number>((resume) => {
  const child: ChildProcess = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  child.once("exit", () => resume(Effect.succeed(child.pid ?? -1)))
})

// On each system the Engine runs on: Linux reads /proc, and macOS and
// Windows need node:ffi, which every Node the Engine runs on there has.
const readable = process.platform === "linux" || (
  (process.platform === "darwin" || process.platform === "win32") && FfiProcess.hasFfi
)

layer(NodeServices.layer, { excludeTestServices: true })("reader on this system", (it) => {
  it.effect.runIf(readable)(
    "reads what a process holds, and nothing of one that has ended",
    () =>
      Effect.gen(function*() {
        const reader = yield* ProcessMemory.reader()
        const own = yield* reader.bytesOf(process.pid)
        assert.isAbove(own ?? 0, 0)
        const empty = yield* reader.bytesOf(yield* holding(0))
        const full = yield* reader.bytesOf(yield* holding(256))
        // The 256 MiB written, less any of it Linux has swapped out, which its measure leaves out.
        assert.isAbove((full ?? 0) - (empty ?? 0), 200 * MiB, `${empty} and ${full}`)
        assert.isUndefined(yield* reader.bytesOf(yield* endedProcess))
      }).pipe(Effect.scoped),
    { timeout: 30_000 }
  )
})
