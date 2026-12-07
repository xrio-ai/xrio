// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for the Engine's `EntryCallsWorker.ts`, which
// StalledReads.test.ts gives `WindowsEntryCalls.throughWorker` in its place:
// each read it makes as that worker does, through `AccessList`, and each
// request to make a folder it holds in one synchronous wait of 30 seconds,
// as a call through `node:ffi` to a file system that stalls at an open
// would, longer than any case waits, then answers that it made nothing, so
// that the worker it holds ends.
import type { WindowsEntryCalls } from "@xrio-dev/engine"
import * as AccessList from "@xrio-dev/engine/AccessList"
import { Effect } from "effect"
import { parentPort } from "node:worker_threads"

// oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
const answer = (given: WindowsEntryCalls.Answer) => parentPort?.postMessage(given)

parentPort?.on("message", (request: WindowsEntryCalls.Request) => {
  const { id, path } = request
  if (request.kind === "Make") {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)
    answer({ id, kind: "Make", made: false })
    return
  }
  const read = request.limit === undefined
    ? Effect.map(
      AccessList.readEntry(path),
      (entry) => (entry === undefined ? undefined : { ...entry, contents: undefined })
    )
    : AccessList.readFile(path, request.limit)
  void Effect.runPromise(
    read.pipe(
      Effect.match({
        onFailure: (error) => answer({ id, failure: { path: error.path, reason: error.reason } }),
        onSuccess: (found) => answer({ id, kind: "Read", found })
      })
    )
  )
})
