// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for `FileReaderWorker.ts`, which `WindowsFileReads.throughWorker`
// starts in its place in WindowsFileReads.test.ts: it reads no file, and
// answers each request by what its path asks, on any system.
// - `hold:<ms>`: holds this thread in one synchronous wait of that long, as a
//   call through `node:ffi` to a file system that stalls would, then answers
//   that nothing is there;
// - `fail`: answers that the read failed;
// - `exit`: ends the worker with status 3, answering nothing;
// - `throw`: throws, uncaught, which ends the worker with an error and then
//   an exit;
// - any other: answers a file whose bytes are the path's text, with an empty
//   access list.
import { parentPort } from "node:worker_threads"
import type { Answer, Request } from "../src/WindowsFileReads.ts"

// oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
const answer = (given: Answer) => parentPort?.postMessage(given)

parentPort?.on("message", ({ id, path }: Request) => {
  if (path.startsWith("hold:")) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(path.slice("hold:".length)))
    answer({ id, found: undefined })
  } else if (path === "fail") {
    answer({ id, failure: { path, reason: "a stand-in's failure" } })
  } else if (path === "exit") {
    process.exit(3)
  } else if (path === "throw") {
    throw new Error("a stand-in's uncaught error")
  } else {
    answer({
      id,
      found: {
        kind: "File",
        reparsePoint: false,
        links: 1,
        owner: "S-1-5-18",
        list: { entries: [], protected: true },
        contents: Buffer.from(path)
      }
    })
  }
})
