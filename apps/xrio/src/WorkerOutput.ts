// SPDX-License-Identifier: AGPL-3.0-only
import { NodeFfi } from "@xrio-dev/engine"
import { getDefaultHighWaterMark, Writable } from "node:stream"
import { Worker } from "node:worker_threads"

/**
 * The bytes a stream from `workerOutput` holds, written and not yet taken
 * by its reader, before its `write` says to wait: Node's own bound for a
 * stream that is not in object mode, 64 KiB on Node 26, which standard
 * output's own stream takes on Linux and macOS, so that it tells a writer to
 * wait at the same point there.
 */
export const outputQueueBytes = getDefaultHighWaterMark(false)

/**
 * The worker's program, CommonJS as an evaluated worker's is: each message
 * is a chunk of bytes, written whole to the descriptor it was given, by
 * Node's synchronous write, which may wait there as long as the reader does;
 * then a message back, `null` once written, or the failure's code and
 * message. Where the descriptor does not wait but says `EAGAIN`, as a pipe
 * Node made non-blocking does, the write is tried again 5 ms later.
 */
const writerSource = `
const { parentPort, workerData } = require("node:worker_threads")
const { writeSync } = require("node:fs")
const pause = new Int32Array(new SharedArrayBuffer(4))
parentPort.on("message", (bytes) => {
  let failure = null
  for (let at = 0; at < bytes.byteLength && failure === null;) {
    try {
      at += writeSync(workerData.fd, bytes, at)
    } catch (cause) {
      if (cause?.code === "EAGAIN") Atomics.wait(pause, 0, 0, 5)
      else failure = { code: cause?.code, message: String(cause?.message ?? cause) }
    }
  }
  parentPort.postMessage(failure)
})
`

/** A failure the worker sent back, as Node gives a failed write: its message, with its code where it had one. */
const failureOf = (failure: { readonly code?: string; readonly message: string }) =>
  Object.assign(new Error(failure.message), failure.code === undefined ? {} : { code: failure.code })

/**
 * A stream that writes to `fd`, standard output or standard error, from a
 * worker thread of its own, so that a write that waits on a reader that
 * reads no more waits there and never on the main thread. On Windows Node
 * writes standard output and standard error synchronously where they are
 * pipes (`net.Socket`'s `setBlocking(true)` and `makeSyncWrite` for fd 1
 * and 2), so a client that keeps the pipe open and reads no more would hold
 * the main thread in the write, and with it every timer and signal handler.
 *
 * One chunk is with the worker at a time, so the bytes reach `fd` in the
 * order they were written; the rest wait in the stream, whose `write` says
 * to wait past {@link outputQueueBytes}, and a write's callback is called
 * once its bytes are written, as for standard output's own stream. The
 * worker keeps the process alive only while a chunk is with it, as a write
 * still pending does on Linux and macOS. Node's `process.exit` waits for a
 * worker to end, and so for a write the worker is held in: a process that
 * must end while one is, ends by `endProcess`.
 */
export const workerOutput = (fd: number, queueBytes: number = outputQueueBytes): Writable => {
  const worker = new Worker(writerSource, { eval: true, workerData: { fd } })
  worker.unref()
  let written: ((error?: Error | null) => void) | undefined
  const settle = (error: Error | null) => {
    worker.unref()
    const done = written
    written = undefined
    done?.(error)
  }
  worker.on(
    "message",
    (failure: { readonly code?: string; readonly message: string } | null) =>
      settle(failure === null ? null : failureOf(failure))
  )
  worker.on("error", (cause) => settle(cause))
  worker.on("exit", () => settle(new Error(`the writer of descriptor ${fd} ended`)))
  const output = new Writable({
    highWaterMark: queueBytes,
    write: (chunk: Buffer, _encoding, callback) => {
      written = callback
      worker.ref()
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's, which has no origin.
      worker.postMessage(chunk)
    }
  })
  workerOutputs.add(output)
  return output
}

/** The streams `workerOutput` made, which `endProcess` tells from Node's own. */
const workerOutputs = new WeakSet<Writable>()

// What `node:ffi` takes for the functions of `kernel32.dll` used here: a standard handle's, by its number as a
// `DWORD`; a handle's type; this process's own handle, and its end with a code.
const signatures = {
  GetStdHandle: { arguments: ["uint32"], return: "uint64" },
  GetFileType: { arguments: ["uint64"], return: "uint32" },
  GetCurrentProcess: { arguments: [], return: "uint64" },
  TerminateProcess: { arguments: ["uint64", "uint32"], return: "int32" }
} as const

/** The functions of `kernel32.dll` used here, as `node:ffi` opens them by the signatures above. */
interface Kernel {
  readonly GetStdHandle: (which: number) => bigint
  readonly GetFileType: (handle: bigint) => number
  readonly GetCurrentProcess: () => bigint
  readonly TerminateProcess: (process: bigint, code: number) => number
}

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: (path: string, given: typeof signatures) => { readonly functions: Kernel }
}

const hasFfi = (module: object | undefined): module is Ffi => NodeFfi.offers(module)

/** The functions above, opened once a process, or `undefined` where this Node has no `node:ffi` or they did not open. */
let kernel: Kernel | undefined | null = null
const opened = () => {
  if (kernel !== null) return kernel
  const module = NodeFfi.load()
  try {
    kernel = hasFfi(module) ? module.dlopen("kernel32.dll", signatures).functions : undefined
  } catch {
    kernel = undefined
  }
  return kernel
}

/** The numbers `GetStdHandle` takes for standard output and standard error, `DWORD`s of -11 and -12. */
const standardHandles = { 1: 0xFFFF_FFF5, 2: 0xFFFF_FFF4 } as const

/** What `GetFileType` gives for a pipe, named or anonymous. */
const fileTypePipe = 3

/**
 * Whether `fd`, standard output or standard error, is a pipe on Windows, by
 * Windows' own type of its handle (`GetFileType`): where Node writes to it
 * synchronously. False elsewhere, and where the handle's type cannot be read.
 */
export const isPipeOnWindows = (fd: 1 | 2) => {
  if (process.platform !== "win32") return false
  const functions = opened()
  return functions !== undefined && functions.GetFileType(functions.GetStdHandle(standardHandles[fd])) === fileTypePipe
}

/**
 * Ends the process with `code`: where `output` is a stream of `workerOutput`
 * whose worker still holds a write, on Windows, by `TerminateProcess` on the
 * process itself, since Node's `process.exit` would wait for that worker, and
 * so for its reader; otherwise, as anywhere else, by `process.exit`.
 */
export const endProcess = (code: number, output: Writable) => {
  const functions = process.platform === "win32" && workerOutputs.has(output) && output.writableLength > 0
    ? opened()
    : undefined
  if (functions !== undefined) functions.TerminateProcess(functions.GetCurrentProcess(), code)
  return process.exit(code)
}
