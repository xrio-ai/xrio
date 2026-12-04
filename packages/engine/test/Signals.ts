// SPDX-License-Identifier: AGPL-3.0-only
import { stillStarted } from "@xrio-dev/driver/test/Processes"
import { spawnSync } from "node:child_process"

/**
 * The parent of process `processId`, as `ps` gives it, or none when no
 * process has that ID. The `ps` run here can itself be given the ID once its
 * process has gone, and would then give its own parent: it is not taken for
 * that process.
 */
const parentOf = (processId: number): number | undefined => {
  const listed = spawnSync("ps", ["-o", "ppid=", "-p", String(processId)], { encoding: "utf8" })
  return listed.status === 0 && listed.pid !== processId ? Number(listed.stdout.trim()) : undefined
}

/** How a test names the process `signalDescendant` may signal, beside its ID. */
export interface Descendant {
  /** Its parent, or an ancestor of its at most `generations` steps up. */
  readonly ancestor: number
  /** How many steps up `ancestor` may be: 1, its parent, unless given. */
  readonly generations?: number
  /**
   * Its start, as `startOf` read it when the test learned its ID, for a test
   * that awaits anything between the two: on Linux it is signalled only while
   * it still has that start (`stillStarted`).
   */
  readonly started?: string | undefined
}

/**
 * Sends `signal` to `processId` only while `ancestor` is its parent, or, up
 * to `generations` steps up, an ancestor of its, as `ps` gives each parent
 * right before the signal, and, given `started`, while it still has that
 * start, and says whether it did. So an ID the system has given a process
 * outside `ancestor`'s since the one meant ended is not signalled, nor, given
 * its start, one inside it. With this process as its parent and one
 * generation, the process keeps its ID until the signal, since Node collects
 * a child only between synchronous steps such as this one; with another
 * parent, that parent could collect it, and the system give its ID again,
 * between the read and the signal, the window any signal sent by a process's
 * number leaves. An ID or an ancestor that is not positive, which `kill`
 * would take for a process group, is never signalled. Signal 0 sends
 * nothing, for a case that shows only which processes the check passes.
 */
export const signalDescendant = (processId: number, descendant: Descendant, signal: NodeJS.Signals | 0): boolean => {
  const { ancestor, generations = 1 } = descendant
  if (processId <= 0 || ancestor <= 0) return false
  let parent = parentOf(processId)
  for (let step = 1; step < generations && parent !== undefined && parent > 1 && parent !== ancestor; step++) {
    parent = parentOf(parent)
  }
  if (parent !== ancestor) return false
  // A start given, even one that could not be read, is checked: on Linux an unread one never matches.
  if ("started" in descendant && !stillStarted(processId, descendant.started)) return false
  process.kill(processId, signal)
  return true
}
