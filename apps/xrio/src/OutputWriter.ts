// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The worker thread that writes standard output or standard error for
 * `WorkerOutput.workerOutput`, the descriptor given as its `workerData`:
 * each message is a chunk of bytes, written whole by Node's synchronous
 * write, which may wait here as long as the reader does, and never on the
 * thread that asked; then a message back, `null` once written, or the
 * failure's code and message. Where the descriptor does not wait but says
 * `EAGAIN`, as a pipe Node made non-blocking does, the write is tried again
 * 5 ms later.
 */
import { writeSync } from "node:fs"
import { parentPort, workerData } from "node:worker_threads"

/** A failure of a write, as the thread that asked rebuilds it: its code where it had one, and its message. */
export interface WriteFailure {
  readonly code?: string
  readonly message: string
}

/** Where a write waits between tries after `EAGAIN`. */
const pause = new Int32Array(new SharedArrayBuffer(4))

/** The system's code of `cause`, a failed write's, where it gave one. */
const codeOf = (cause: unknown) => {
  const code: unknown = cause instanceof Error ? Reflect.get(cause, "code") : undefined
  return typeof code === "string" ? code : undefined
}

/** Writes `bytes` whole to `fd`: `null` once written, or why not. */
const written = (fd: number, bytes: Uint8Array): WriteFailure | null => {
  for (let at = 0; at < bytes.byteLength;) {
    try {
      at += writeSync(fd, bytes, at)
    } catch (cause) {
      const code = codeOf(cause)
      if (code !== "EAGAIN") {
        const message = cause instanceof Error ? cause.message : String(cause)
        return code === undefined ? { message } : { code, message }
      }
      Atomics.wait(pause, 0, 0, 5)
    }
  }
  return null
}

const fd: unknown = workerData
parentPort?.on("message", (bytes: Uint8Array) => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which has no origin.
  parentPort?.postMessage(typeof fd === "number" ? written(fd, bytes) : { message: "no descriptor was given" })
})
