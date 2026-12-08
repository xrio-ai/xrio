// SPDX-License-Identifier: AGPL-3.0-only
import { NodeFfi } from "@xrio-dev/engine"
import { getDefaultHighWaterMark, Writable } from "node:stream"
import { Worker } from "node:worker_threads"
import { outputWriterScript } from "./OutputScripts.ts"
import type { WriteFailure } from "./OutputWriter.ts"

/**
 * The bytes a stream from `workerOutput` holds, written and not yet taken
 * by its reader, before its `write` says to wait: Node's own bound for a
 * stream that is not in object mode, 64 KiB on Node 26, which standard
 * output's own stream takes on Linux and macOS, so that it tells a writer to
 * wait at the same point there.
 */
export const outputQueueBytes = getDefaultHighWaterMark(false)

/** A failure the worker sent back, as Node gives a failed write: its message, with its code where it had one. */
const failureOf = (failure: WriteFailure) =>
  Object.assign(new Error(failure.message), failure.code === undefined ? {} : { code: failure.code })

/**
 * A stream that writes to `fd`, standard output or standard error, from a
 * worker thread of its own (`OutputWriter.ts`), so that a write that waits
 * on a reader that reads no more waits there and never on the main thread.
 * On Windows Node writes standard output and standard error synchronously
 * where they are pipes (`net.Socket`'s `setBlocking(true)` and
 * `makeSyncWrite` for fd 1 and 2), so a client that keeps the pipe open and
 * reads no more would hold the main thread in the write, and with it every
 * timer and signal handler.
 *
 * One chunk is with the worker at a time, so the bytes reach `fd` in the
 * order they were written; the rest wait in the stream, whose `write` says
 * to wait past `queueBytes`, {@link outputQueueBytes} unless a test gives
 * another, and a write's callback is called once its bytes are written, as
 * for standard output's own stream. The worker keeps the process alive only
 * while a chunk is with it, as a write still pending does on Linux and macOS,
 * and never once it is idle, written to or not. Node's `process.exit` waits
 * for a worker to end, and so for a write the worker is held in: a process
 * that must end while one is ends by `endProcess`.
 */
export const workerOutput = (fd: number, queueBytes: number = outputQueueBytes): Writable => {
  const worker = new Worker(outputWriterScript, { workerData: fd })
  let written: ((error?: Error | null) => void) | undefined
  const settle = (error: Error | null) => {
    worker.unref()
    const done = written
    written = undefined
    done?.(error)
  }
  worker.on("message", (failure: WriteFailure | null) => settle(failure === null ? null : failureOf(failure)))
  worker.on("error", (cause) => settle(cause))
  worker.on("exit", () => settle(new Error(`the writer of descriptor ${fd} ended`)))
  // After the listeners: a `message` listener refs the worker's port again, which would keep an idle worker, one
  // never written to among them, holding the process.
  worker.unref()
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

/** A callback of Node's `write`, which is given the write's failure, if it failed. */
type WriteCallback = (error?: Error | null) => void

/**
 * The most bytes standard error's worker stream holds, written and not yet
 * taken, before a further write is let go (`standardErrorWrite`): 16 times
 * {@link outputQueueBytes}, 1 MiB on Node 26, past where a writer that waits
 * for `drain`, as Effect's standard error does, stops, so that only a writer
 * that does not wait, as Node's console, which the log lines go through,
 * reaches it, and then only while the reader reads no more.
 */
export const standardErrorHeldBytes = 16 * outputQueueBytes

/**
 * The `write` that takes the place of Node's standard error's where it is
 * written through `errors`, a stream of `workerOutput`'s, with each form
 * Node's takes, `(chunk, callback)` and `(chunk, encoding, callback)`.
 *
 * A chunk goes to `errors`, and the answer is `errors`'s, so that a writer
 * that waits once it is told to waits as on Linux and macOS; and `drained`
 * is called on each `drain` of `errors`, which `xrio mcp` gives as a `drain`
 * of Node's standard error, the stream such a writer waits on. `xrio`'s own
 * lines do not come this way in `xrio mcp` (`diagnosticOutput`). A writer
 * that does not wait, as Node's console, which the log lines go through,
 * could hold ever more: a chunk that comes while `errors` already holds
 * `heldBytes`, {@link standardErrorHeldBytes} unless a test gives another,
 * or more is not written, its callback called as if it were, and the count
 * of those is said on standard error once `errors` has drained. The bound is
 * looked at before a chunk is taken, so the chunk that crosses it is taken
 * whole, and `errors` may then hold up to that chunk's bytes past it. A failure of `errors`,
 * as once the reader has closed standard error, is held, so that no `error`
 * event goes unheard and ends the process, and every later chunk is let go,
 * its callback given that failure.
 */
export const standardErrorWrite = (
  errors: Writable,
  drained: () => void,
  heldBytes: number = standardErrorHeldBytes
) => {
  let failed: Error | undefined
  let dropped = 0
  errors.on("error", (cause) => {
    failed ??= cause
  })
  errors.on("drain", () => {
    if (dropped > 0 && failed === undefined) {
      const note = `xrio: ${dropped} write${
        dropped === 1 ? "" : "s"
      } to standard error went unwritten while it was not read\n`
      dropped = 0
      errors.write(note)
    }
    drained()
  })
  return (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | WriteCallback,
    callback?: WriteCallback
  ): boolean => {
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback
    const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : "utf8"
    if (failed !== undefined || errors.writableLength >= heldBytes) {
      if (failed === undefined) dropped += 1
      const failure = failed
      if (done !== undefined) queueMicrotask(() => done(failure))
      return true
    }
    return errors.write(chunk, encoding, done)
  }
}

/** `xrio`'s own lines on standard error through a worker's stream (`diagnosticOutput`). */
export interface DiagnosticOutput {
  /** The stream the lines are written to. */
  readonly stream: Writable
  /** Writes the text of a line whose line break has not come, if any is held, as at the end. */
  readonly flush: () => void
  /** Whether a line failed to be written, once its wait had run out too. */
  readonly failed: () => boolean
}

/**
 * A stream for `xrio`'s own lines on standard error, written to `errors`, a
 * stream of `workerOutput`'s, beside the log lines `standardErrorWrite`
 * takes: none is ever let go, whatever `errors` holds.
 *
 * - **Whole lines.** A line's text is held until its line break comes, as
 *   `Output` writes them apart, and the line then goes to `errors` as one
 *   chunk, so that no log line comes between them.
 * - **One wait per line.** The write that gives the line waits for `errors`
 *   to have written it, so that a writer that waits, as Effect's standard
 *   error does, is told of a failure, as once the reader has closed standard
 *   error, and fails as on Linux and macOS. It waits no longer than
 *   `waitMs`, past which it goes on while `errors` still holds the line, so
 *   that a reader that reads no more cannot keep a line from ending, a
 *   refusal as `xrio mcp` starts among them, past that wait; the end's own
 *   wait then bounds the rest (`McpCommand.endOutput`).
 * - **Failures held.** A failure that comes once the wait has run out is held
 *   (`failed`). The stream has a listener of its own for the process's life,
 *   so that a failure once its writer has stopped listening, as when it is
 *   stopped, ends nothing.
 */
export const diagnosticOutput = (errors: Writable, waitMs: number): DiagnosticOutput => {
  let held = ""
  let failure: Error | undefined
  const fail = (cause: Error) => {
    failure ??= cause
  }
  const stream = new Writable({
    // One byte: every write says to wait, so that the writer waits for each line's end, its failure among them.
    highWaterMark: 1,
    decodeStrings: false,
    write: (chunk: string | Buffer, _encoding, callback) => {
      const text = held + (typeof chunk === "string" ? chunk : chunk.toString("utf8"))
      const at = text.lastIndexOf("\n")
      held = text.slice(at + 1)
      if (at === -1) return callback()
      let ended = false
      const end = (error?: Error | null) => {
        if (error !== null && error !== undefined) fail(error)
        if (ended) return
        ended = true
        clearTimeout(timer)
        callback(error)
      }
      const timer = setTimeout(() => end(), waitMs)
      errors.write(text.slice(0, at + 1), end)
    }
  })
  stream.on("error", fail)
  const flush = () => {
    if (held === "") return
    const rest = held
    held = ""
    errors.write(rest, (error) => {
      if (error !== null && error !== undefined) fail(error)
    })
  }
  return { stream, flush, failed: () => failure !== undefined }
}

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
 * synchronously. Node's `fstat` does not say so there, giving no FIFO for a
 * pipe. False elsewhere, and where the handle's type cannot be read.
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
