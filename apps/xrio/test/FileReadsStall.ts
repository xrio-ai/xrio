// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for the Engine's `EntryCallsWorker.ts`, which
// ServingReads.test.ts gives `WindowsEntryCalls.throughWorker` in its place:
// each read of a file's bytes it holds in one synchronous wait of 30 seconds,
// as a call through `node:ffi` to a file system that stalls at an open
// would, longer than any case waits, once it has written a file beside the
// one it holds, its name and `.held`, which tells the case it holds it; then
// it answers that nothing is there, so that the worker it holds ends; each other request it makes as that worker
// does, through `AccessList`, so that the folders a caller finds before it
// reads a file are read as they are.
import type { WindowsEntryCalls } from "@xrio-dev/engine"
import * as AccessList from "@xrio-dev/engine/AccessList"
import { Effect } from "effect"
import { writeFileSync } from "node:fs"
import { parentPort } from "node:worker_threads"

// oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
const answer = (given: WindowsEntryCalls.Answer) => parentPort?.postMessage(given)

parentPort?.on("message", (request: WindowsEntryCalls.Request) => {
  const { id, path } = request
  if (request.kind === "Read" && request.limit !== undefined) {
    writeFileSync(`${path}.held`, "")
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)
    answer({ id, kind: "Read", found: undefined })
    return
  }
  const made = request.kind === "Make"
    ? Effect.map(AccessList.makePrivateFolder(path), (folder): WindowsEntryCalls.Answer => ({
      id,
      kind: "Make",
      made: folder
    }))
    : Effect.map(AccessList.readEntry(path), (entry): WindowsEntryCalls.Answer => ({
      id,
      kind: "Read",
      found: entry === undefined ? undefined : { ...entry, contents: undefined }
    }))
  void Effect.runPromise(
    made.pipe(
      Effect.catch((error) =>
        Effect.succeed<WindowsEntryCalls.Answer>({
          id,
          failure: { path: error.path, reason: error.reason }
        })
      )
    )
  ).then(answer)
})
