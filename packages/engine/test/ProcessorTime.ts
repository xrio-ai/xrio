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

/**
 * The processor time, in microseconds, runs read together take before one is
 * read: a quarter of a second, many of Windows' clock ticks of about 16 ms,
 * in which it counts a process's processor time.
 */
const span = 250_000

/**
 * The processor time, in microseconds, this whole process spends on one run
 * of `effect`, in any fiber: what runs of it, one after another, spend
 * together, until they have spent at least `span`, divided by their number.
 * A run of much of what the tests time is shorter than Windows' clock tick,
 * so that a run read alone can read as none there, or as a whole tick.
 */
export const processorTimePerRun = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const before = process.cpuUsage()
    let runs = 0
    let spent = 0
    do {
      yield* effect
      runs++
      spent = spentSince(before)
    } while (spent < span)
    return spent / runs
  })

/** The middle of `values`, which a few readings far from the rest do not move. */
export const middle = (values: ReadonlyArray<number>): number =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!
