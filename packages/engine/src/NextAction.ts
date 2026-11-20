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
  /**
   * Whether the attempt has a next Mode to escalate to: in `auto`, from any
   * Mode but its costliest, and never when the request names its Mode, has
   * a wait condition, or is a diagnosis, whose attempts all run in one Mode.
   */
  readonly modeCanEscalate: boolean
  /**
   * The actions that began the attempts before this one in the same Mode,
   * which a rule passes over on its way to an `escalate` that can run.
   */
  readonly takenInMode: ReadonlySet<RetryAction>
}

/**
 * Whether `action` can run in `situation`. `switch-source` never can yet: the
 * Engine takes one Proxy Source.
 */
const canRun = (action: RetryAction, situation: Situation): boolean => {
  if (action === "wait") return situation.pageCanWait
  if (action === "escalate") return situation.modeCanEscalate && situation.attemptsLeft > 0
  if (action === "new-session") return situation.attemptsLeft > 0
  if (action === "new-exit") return !situation.direct && situation.attemptsLeft > 0
  return false
}

/**
 * The action the Retry Rules take next for a page whose Verdict is
 * `verdict`: the first of its rule that the page has not `taken` yet and that
 * can run, or none, when the Fetch ends with the page as it is. An `ok` page
 * ends it.
 *
 * Each new attempt starts its page's rule from the beginning, so an action
 * such as `new-session` can begin attempt after attempt. In a Mode that can
 * still escalate, though, an action before `escalate` in the rule is passed
 * over once an earlier attempt in that Mode took it, so that the rule
 * reaches `escalate`: a refusal in `http` takes one new Session there, as
 * the default `blocked` rule orders, and then moves to `headless`, rather
 * than spending every attempt on new Sessions in a Mode that cannot run the
 * page's check. Where `escalate` cannot run, nothing is passed over.
 */
export const next = (
  rules: RetryRules,
  verdict: Verdict,
  taken: ReadonlySet<RetryAction>,
  situation: Situation
): RetryAction | undefined => {
  if (verdict === "ok") return undefined
  const rule = rules[verdict]
  const escalation = canRun("escalate", situation) ? rule.indexOf("escalate") : -1
  return rule.find((action, index) =>
    !taken.has(action) && canRun(action, situation) && !(index < escalation && situation.takenInMode.has(action))
  )
}
