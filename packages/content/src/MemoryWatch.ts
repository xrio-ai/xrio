// SPDX-License-Identifier: AGPL-3.0-only
// The thread a worker process given a memory budget starts (see `Worker.ts`):
// it ends the whole process once its resident memory passes the budget.
import { Duration, Effect, Schedule, Schema } from "effect"
import { writeSync } from "node:fs"
import { parentPort, workerData } from "node:worker_threads"
import { budgetPassed, MemoryWatchData, watching } from "./MemoryBudget.ts"

// How often the process's memory is read: often enough that a reader filling
// memory as fast as it can passes the budget by little before it is ended.
const interval = Duration.millis(10)

// A thread of its own, so that it runs while the process's main thread is
// held by one long call, as pdf.js holds it while it inflates a stream.
// Its line written at once, before `SIGKILL`, which nothing can catch or
// delay, ends every thread of the process, on every system Node runs on.
const check = (budgetBytes: number) =>
  Effect.sync(() => {
    if (process.memoryUsage.rss() <= budgetBytes) return
    writeSync(2, `${budgetPassed}\n`)
    process.kill(process.pid, "SIGKILL")
  })

Schema.decodeUnknownEffect(MemoryWatchData)(workerData).pipe(
  Effect.flatMap(({ budgetBytes }) =>
    check(budgetBytes).pipe(
      // A worker thread's port, which has no origin to name, unlike a window's.
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      Effect.andThen(Effect.sync(() => parentPort?.postMessage(watching))),
      Effect.andThen(check(budgetBytes).pipe(Effect.repeat(Schedule.spaced(interval))))
    )
  ),
  Effect.runFork
)
