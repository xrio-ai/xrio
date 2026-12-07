// SPDX-License-Identifier: AGPL-3.0-only
// Run by WindowsEntryCalls.test.ts as a Node process of its own: four reads,
// each held by its stand-in worker for a second and given up on after 100 ms,
// so that four workers are alive and none takes a read; then a fifth read with
// no deadline, which waits for one of them to end. Nothing else keeps the
// event loop running meanwhile, so the process prints the fifth read's answer
// only if a read that waits for a worker keeps it running.
import { Effect } from "effect"
import * as WindowsEntryCalls from "../src/WindowsEntryCalls.ts"

const read = WindowsEntryCalls.throughWorker(new URL("./EntryCallsStandIn.ts", import.meta.url)).read
// One after another, so that each starts the worker the one before it left held.
await Effect.runPromise(Effect.forEach(
  [1, 2, 3, 4],
  () => read("hold:1000", 1_024).pipe(Effect.timeoutOrElse({ duration: "100 millis", orElse: () => Effect.void })),
  { discard: true }
))
const found = await Effect.runPromise(read("waited", 1_024))
process.stdout.write(`${found?.contents?.toString("utf8")}\n`)
