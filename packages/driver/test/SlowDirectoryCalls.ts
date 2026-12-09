// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for the driver's `WindowsDirectoryWorker.ts`, which
// WindowsAbandoned.test.ts gives `WindowsDirectoryCalls.throughWorker` in its
// place. Each call is made as the worker makes it, but before each removal of
// a launch's directory this thread is held in one synchronous wait, as a call
// through `node:ffi` that a real-time scanner holds would be, until the case
// lets it go: as the wait starts, the shared memory that ends it once the
// case sets it (`letGo`) goes to the case on the channel
// `heldRemovalChannel`. A wait no case ends ends after a minute.
import { Effect } from "effect"
import { parentPort } from "node:worker_threads"
import { answerTo, inThisThread, type Request } from "../src/WindowsDirectoryCalls.ts"

/** The `BroadcastChannel` on which the stand-in tells a case that it holds a removal. */
export const heldRemovalChannel = "xrio-driver-held-removal"

/** Lets go a removal the stand-in holds, by the shared memory it sent. */
export const letGo = (gate: Int32Array) => {
  Atomics.store(gate, 0, 1)
  Atomics.notify(gate, 0)
}

const operations = inThisThread((calls) => calls)

parentPort?.on("message", (request: Request) => {
  if (request.kind === "remove") {
    const gate = new Int32Array(new SharedArrayBuffer(4))
    const channel = new BroadcastChannel(heldRemovalChannel)
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a channel between threads of this process, which takes no origin; the rule is for a window's.
    channel.postMessage(gate)
    channel.close()
    Atomics.wait(gate, 0, 0, 60_000)
  }
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
  void Effect.runPromise(answerTo(operations, request)).then((answer) => parentPort?.postMessage(answer))
})
