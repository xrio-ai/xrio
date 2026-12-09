// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The worker thread that reads files of the Engine's own, and the folders
 * Storage judges, on Windows, and makes the folders Storage makes private
 * there (`WindowsEntryCalls.throughWorker`): for each request,
 * `AccessList.readFile`, `AccessList.readEntry` where it asks for no bytes,
 * or `AccessList.makePrivateFolder`, whose calls through `node:ffi` hold
 * this thread, and not the one that asked, for as long as the file system
 * takes; then its answer, what it read or made or why it could not, by the
 * request's number. A worker is asked one request at a time, so its answers
 * come in the order it was asked; the answers of several workers come in
 * whatever order their calls end. It imports `AccessList` alone, so that a
 * worker loads no more of the Engine than the calls need.
 */
import { Effect } from "effect"
import { parentPort } from "node:worker_threads"
import * as AccessList from "./AccessList.ts"
import type { Answer, Request } from "./WindowsEntryCalls.ts"

/** What `request` asks of Windows, made here, as its answer. */
const answerTo = (request: Request): Effect.Effect<Answer, AccessList.AccessListUnavailable> => {
  const { id, path } = request
  if (request.kind === "Make") {
    return Effect.map(AccessList.makePrivateFolder(path), (made) => ({ id, kind: "Make", made }))
  }
  const found = request.limit === undefined
    ? AccessList.readEntry(path).pipe(
      Effect.map((entry) => (entry === undefined ? undefined : { ...entry, contents: undefined }))
    )
    : AccessList.readFile(path, request.limit)
  return Effect.map(found, (read) => ({ id, kind: "Read", found: read }))
}

parentPort?.on("message", (request: Request) => {
  const answer = answerTo(request).pipe(
    Effect.catch((error) =>
      Effect.succeed<Answer>({ id: request.id, failure: { path: error.path, reason: error.reason } })
    )
  )
  // Asynchronous where nothing is at the name: whether anything is there is then read by Node's own `lstat`.
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
  void Effect.runPromise(answer).then((answered) => parentPort?.postMessage(answered))
})
