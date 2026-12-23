// SPDX-License-Identifier: AGPL-3.0-only
// A process that loads `node:ffi` by `NodeFfi.load` on its main thread and
// then in a worker thread, each a thread of its own to Node's warnings, and
// emits another experimental warning in each after the load, so that a test
// can read what Node wrote to its standard error. The main thread prints
// whether the module loaded and whether `process.emitWarning` is as it was
// before, once the worker has ended.
import { isDeepStrictEqual } from "node:util"
import { isMainThread, Worker } from "node:worker_threads"
import * as NodeFfi from "../src/NodeFfi.ts"

const before = Object.getOwnPropertyDescriptor(process, "emitWarning")
const loaded = NodeFfi.load() !== undefined
const restored = isDeepStrictEqual(Object.getOwnPropertyDescriptor(process, "emitWarning"), before)
process.emitWarning(`another warning, from the ${isMainThread ? "main" : "worker"} thread`, "ExperimentalWarning")
if (isMainThread) {
  new Worker(new URL(import.meta.url)).once("exit", (code) => {
    process.stdout.write(JSON.stringify({ loaded, restored, workerExit: code }))
  })
}
