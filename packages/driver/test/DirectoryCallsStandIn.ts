// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for `WindowsDirectoryWorker.ts`, which
// `WindowsDirectoryCalls.throughWorker` starts in its place in
// WindowsDirectoryCalls.test.ts: it calls nothing of Windows', and answers a
// request to open an entry by what its path asks, on any system.
// - `throw`: throws, uncaught, which ends the worker with an error and then
//   an exit;
// - `hold:<ms>`: holds this thread in one synchronous wait of that long, then
//   answers as for any other;
// - any other: answers a directory opened as handle 1.
import { parentPort } from "node:worker_threads"
import type { Answer, Request } from "../src/WindowsDirectoryCalls.ts"

// oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
const answer = (given: Answer) => parentPort?.postMessage(given)

parentPort?.on("message", (request: Request) => {
  if (request.kind !== "open") return answer({ id: request.id, failure: `the stand-in answers no ${request.kind}` })
  if (request.path === "throw") throw new Error("a stand-in's uncaught error")
  if (request.path.startsWith("hold:")) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(request.path.slice("hold:".length)))
  }
  answer({ id: request.id, kind: "open", value: { handle: 1n, kind: "directory" } })
})
