// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for the Engine's `EntryCallsWorker.ts`, which
// ServingReads.test.ts gives `WindowsEntryCalls.throughWorker` in its place.
// It holds one read a case names: a read of a file's bytes where the case
// put a file beside it, that file's name and `.stall`. It moves that file to
// the name and `.held`, which tells the case it holds the read and every
// worker after it that the read is held already, and holds this thread in
// one synchronous wait of 30 seconds, as a call through `node:ffi` to a file
// system that stalls at an open would, longer than any case waits; then it
// answers that nothing is there, so that the worker it holds ends. Every
// other request it makes as that worker does, through `AccessList`.
import type { WindowsEntryCalls } from "@xrio-dev/engine"
import * as AccessList from "@xrio-dev/engine/AccessList"
import { Effect } from "effect"
import { renameSync } from "node:fs"
import { parentPort } from "node:worker_threads"

// oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
const answer = (given: WindowsEntryCalls.Answer) => parentPort?.postMessage(given)

/** What `request` asks of Windows, made as `EntryCallsWorker.ts` makes it. */
const made = (request: WindowsEntryCalls.Request): Effect.Effect<WindowsEntryCalls.Answer> => {
  const { id, path } = request
  const answered = request.kind === "Make"
    ? Effect.map(AccessList.makePrivateFolder(path), (folder): WindowsEntryCalls.Answer => ({
      id,
      kind: "Make",
      made: folder
    }))
    : request.limit === undefined
    ? Effect.map(AccessList.readEntry(path), (entry): WindowsEntryCalls.Answer => ({
      id,
      kind: "Read",
      found: entry === undefined ? undefined : { ...entry, contents: undefined }
    }))
    : Effect.map(AccessList.readFile(path, request.limit), (found): WindowsEntryCalls.Answer => ({
      id,
      kind: "Read",
      found
    }))
  return answered.pipe(
    Effect.catch((error) =>
      Effect.succeed<WindowsEntryCalls.Answer>({ id, failure: { path: error.path, reason: error.reason } })
    )
  )
}

/** Whether the read of `path` is the one the case named, taking that name so that no other worker holds it too. */
const named = (path: string) => {
  try {
    renameSync(`${path}.stall`, `${path}.held`)
    return true
  } catch {
    return false
  }
}

parentPort?.on("message", (request: WindowsEntryCalls.Request) => {
  if (request.kind === "Read" && request.limit !== undefined && named(request.path)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)
    answer({ id: request.id, kind: "Read", found: undefined })
    return
  }
  void Effect.runPromise(made(request)).then(answer)
})
