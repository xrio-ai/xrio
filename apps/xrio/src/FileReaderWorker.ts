// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The worker thread that reads files of the Engine's own on Windows
 * (`WindowsFileReads.throughWorker`): for each request, `AccessList.readFile`,
 * whose calls through `node:ffi` hold this thread, and not the one that
 * asked, for as long as the file system takes; then its answer, what it read
 * or why it could not, by the request's number: a read of a name with
 * nothing there ends after Node's own `lstat`, so a later request's answer
 * may come first. It imports `AccessList` alone, so that a worker started
 * from the workspace loads no more of the Engine than the read needs.
 */
import * as AccessList from "@xrio-dev/engine/AccessList"
import { Effect } from "effect"
import { parentPort } from "node:worker_threads"
import type { Answer, Request } from "./WindowsFileReads.ts"

parentPort?.on("message", (request: Request) => {
  const answer = AccessList.readFile(request.path, request.limit).pipe(
    Effect.match({
      onFailure: (error): Answer => ({ id: request.id, failure: { path: error.path, reason: error.reason } }),
      onSuccess: (found): Answer => ({ id: request.id, found })
    })
  )
  // Asynchronous where nothing is at the name: whether anything is there is then read by Node's own `lstat`.
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
  void Effect.runPromise(answer).then((answered) => parentPort?.postMessage(answered))
})
