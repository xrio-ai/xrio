// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for the Engine's `EntryCallsWorker.ts`, which
// StalledReads.test.ts gives `WindowsEntryCalls.throughWorker` in its place:
// for each request it holds this thread in one synchronous wait of 30
// seconds, as a call through `node:ffi` to a file system that stalls at an
// open would, longer than any case waits, then answers that nothing is there,
// or that it made nothing, so that the worker it holds ends.
import type { WindowsEntryCalls } from "@xrio-dev/engine"
import { parentPort } from "node:worker_threads"

parentPort?.on("message", ({ id, kind }: WindowsEntryCalls.Request) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)
  const answer: WindowsEntryCalls.Answer = kind === "Make"
    ? { id, kind, made: false }
    : { id, kind, found: undefined }
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
  parentPort?.postMessage(answer)
})
