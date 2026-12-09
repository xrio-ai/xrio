// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for the driver's `WindowsDirectoryWorker.ts`, which
// WindowsAbandoned.test.ts gives `WindowsDirectoryCalls.throughWorker` in its
// place: it makes each call as the worker does, but holds this thread in one
// synchronous wait of a second before each walk that empties a launch's
// directory, as a call through `node:ffi` that a real-time scanner holds
// would.
import { Effect } from "effect"
import { parentPort } from "node:worker_threads"
import { answerTo, inThisThread, type Request } from "../src/WindowsDirectoryCalls.ts"

const operations = inThisThread((calls) => calls)

parentPort?.on("message", (request: Request) => {
  if (request.kind === "empty") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000)
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
  void Effect.runPromise(answerTo(operations, request)).then((answer) => parentPort?.postMessage(answer))
})
