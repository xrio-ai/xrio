// SPDX-License-Identifier: AGPL-3.0-only
import type { RetryAction, RetryRules, Verdict } from "@xrio/contract"

/** What decides which actions of the Retry Rules can run after an attempt. */
export interface Situation {
  /**
   * Whether the attempt's page is still open and can be waited on now: true
   * while it is judged, before it is given up, and false once the attempt
   * has ended, when only a new attempt can follow.
   */
  readonly pageCanWait: boolean
  /** Whether Sessions go Direct, all from the machine's own address, so that none has another exit. */
  readonly direct: boolean
  /** How many attempts the Fetch may still begin. */
  readonly attemptsLeft: number
}

/**
 * Whether `action` can run in `situation`. `escalate` and `switch-source`
 * never can yet: the Fetcher has no Mode to escalate to on its own, and the
 * Engine takes one Proxy Source.
 */
const canRun = (action: RetryAction, situation: Situation): boolean => {
  if (action === "wait") return situation.pageCanWait
  if (action === "new-session") return situation.attemptsLeft > 0
  if (action === "new-exit") return !situation.direct && situation.attemptsLeft > 0
  return false
}

/**
 * The action the Retry Rules take next for a page whose Verdict is
 * `verdict`: the first of its rule that the page has not `taken` yet and that
 * can run, or none, when the Fetch ends with the page as it is. An `ok` page
 * ends it.
 */
export const next = (
  rules: RetryRules,
  verdict: Verdict,
  taken: ReadonlySet<RetryAction>,
  situation: Situation
): RetryAction | undefined =>
  verdict === "ok"
    ? undefined
    : rules[verdict].find((action) => !taken.has(action) && canRun(action, situation))
