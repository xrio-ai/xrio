// SPDX-License-Identifier: AGPL-3.0-only
// What a worker process given a memory budget and the thread that watches it
// (`MemoryWatch.ts`) agree on, and the pool that reads how it ended
// (`Workers.ts`).
import { Schema } from "effect"

/** What the watching thread is given: the budget, in bytes. */
export const MemoryWatchData = Schema.Struct({ budgetBytes: Schema.Number })

/** What the watching thread says once it has read the process's memory the first time. */
export const watching = "watching"

/**
 * The line the watch writes on its process's standard error as it ends the
 * process, which the pool reads (`Workers.ts`): the sign that the worker
 * passed its budget, which no other end of a worker leaves.
 */
export const budgetPassed = "Xrio: the worker's memory passed its budget"
