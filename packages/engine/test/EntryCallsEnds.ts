// SPDX-License-Identifier: AGPL-3.0-only
// Run by WindowsEntryCalls.test.ts as a Node process of its own: one read
// through the stand-in worker answered, and one given up on after 100 ms
// while the worker holds it for a minute, then nothing more, so that the
// process ends only if a worker with no read waiting lets its event loop end.
// The stand-in holds the second read in `Atomics.wait`, which Node cuts short
// as the process ends. A worker held in a call through `node:ffi` that has
// not returned holds the process until the call returns. A case of a call
// that never returns would hold the test's own process, and one of a bounded
// call would show only that Node waits for it, which nothing here changes,
// so neither is a case here. Prints what the first read gave and how the
// second ended.
import { Effect } from "effect"
import * as WindowsEntryCalls from "../src/WindowsEntryCalls.ts"

const read = WindowsEntryCalls.throughWorker(new URL("./EntryCallsStandIn.ts", import.meta.url)).read
const found = await Effect.runPromise(read("answered", 1_024))
process.stdout.write(`${found?.contents?.toString("utf8")}\n`)
const ended = await Effect.runPromise(
  read("hold:60000", 1_024).pipe(
    Effect.timeoutOrElse({ duration: "100 millis", orElse: () => Effect.succeed("gave up") })
  )
)
process.stdout.write(`${typeof ended === "string" ? ended : "read"}\n`)
