// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The worker thread that makes Windows' calls about a launch's directory
 * (`WindowsDirectoryCalls.throughWorker`): for each request, the operation it
 * names, made in this thread (`WindowsDirectoryCalls.inThisThread`), whose
 * calls through `node:ffi` hold this thread, and not the one that asked, for
 * as long as Windows takes; then its answer, by the request's number. A
 * move's answer comes after Node's own looks where the move fails, so a
 * later request's answer may come first.
 */
import { Effect } from "effect"
import { parentPort } from "node:worker_threads"
import { answerTo, inThisThread, type Request } from "./WindowsDirectoryCalls.ts"

const operations = inThisThread((calls) => calls)

parentPort?.on("message", (request: Request) => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
  void Effect.runPromise(answerTo(operations, request)).then((answer) => parentPort?.postMessage(answer))
})
