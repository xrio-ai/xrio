// SPDX-License-Identifier: AGPL-3.0-only
// A process that opens the functions a launch on Windows calls as a launch
// opens them, so that a test can read what Node wrote to its standard error.
// Given `main`, it opens them on its main thread
// (`WindowsDirectory.openFunctions`), the first load of `node:ffi` there;
// given `worker`, it loads `node:ffi` on its main thread first, as the
// command and the Engine do before any launch, then opens them on the
// driver's worker thread (`WindowsDirectoryCalls.throughWorker`), a thread of
// its own to Node's warnings. Elsewhere than on Windows the opening fails,
// once `node:ffi` has loaded.
import { Effect } from "effect"
import * as NodeFfi from "../src/NodeFfi.ts"
import { directoryCallsWorkerScript } from "../src/Scripts.ts"
import { openFunctions } from "../src/WindowsDirectory.ts"
import { throughWorker } from "../src/WindowsDirectoryCalls.ts"

if (process.argv[2] === "main") await Effect.runPromise(Effect.ignore(openFunctions()))
if (process.argv[2] === "worker") {
  NodeFfi.load()
  // The worker opens the functions for its first call, whatever it asks.
  await Effect.runPromise(Effect.ignore(throughWorker(directoryCallsWorkerScript).marked("C:\\nowhere", "marker")))
}
