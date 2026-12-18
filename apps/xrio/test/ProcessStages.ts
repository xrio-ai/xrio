// SPDX-License-Identifier: AGPL-3.0-only
// Loaded with `--import` into a process a test runs, with `variable` naming a file: appends to that file, a line
// each, the time the process began, the time Node had started and loaded this, before the script, and the time each
// worker thread the process makes has been made, as `xrio mcp` makes its standard streams on Windows, once its
// modules have loaded and before it reads its command line. The test reads them beside what it sees itself, the
// process's exit and its pipes' close, to tell which stage a slow run spent its time in. Each line is written at once,
// since a process can end by TerminateProcess, which runs no handler of its own.
import { appendFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { performance } from "node:perf_hooks"

/** The variable that names the file the times go to; none is written without it. */
export const variable = "XRIO_TEST_STAGES"

/** This file, as `--import` takes it on every system. */
export const url = import.meta.url

/** The time now, in milliseconds since the epoch, on the clock both the test and the process read. */
export const now = () => performance.timeOrigin + performance.now()

// Only where the variable is given, so that a test importing the names above changes nothing of its own process.
const file = process.env[variable]
if (file !== undefined) {
  // Not passed on to a process this one starts, whose stages would mix with its own.
  delete process.env[variable]
  const mark = (stage: string, at: number) => appendFileSync(file, `${stage} ${at}\n`)
  mark("began", performance.timeOrigin)
  mark("loaded", now())
  // As each worker's constructor returns, on the thread that made it: Node's own `worker` event on the process comes
  // a tick later, after whatever that thread does next. `Worker` is given its place in `node:worker_threads` before
  // any module of the process imports it, and Node's live bindings of that module are brought up to date with it.
  const threads = process.getBuiltinModule("node:worker_threads")
  const Made = threads.Worker
  threads.Worker = class extends Made {
    constructor(...args: ConstructorParameters<typeof Made>) {
      super(...args)
      mark("worker", now())
    }
  }
  syncBuiltinESMExports()
}
