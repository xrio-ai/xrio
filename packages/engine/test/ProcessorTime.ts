// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"

/**
 * The processor time, in microseconds, this whole process has spent since
 * `before`, a reading of `process.cpuUsage()`. Time spent waiting for a
 * processor, as on a busy machine, does not add to it. The process's rather
 * than the thread's: Linux counts a thread's alone in ticks of 4 ms, longer
 * than much of what the tests time, and the process's in microseconds.
 */
export const spentSince = (before: NodeJS.CpuUsage): number => {
  const spent = process.cpuUsage(before)
  return spent.user + spent.system
}

/** The processor time, in microseconds, this whole process spends while `effect` runs, in any fiber. */
export const processorTime = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const before = process.cpuUsage()
    yield* effect
    return spentSince(before)
  })

/** The middle of `values`, which a few readings far from the rest do not move. */
export const middle = (values: ReadonlyArray<number>): number =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!
