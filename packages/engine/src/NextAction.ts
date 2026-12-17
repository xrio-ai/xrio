// SPDX-License-Identifier: AGPL-3.0-only
import { type ResolvedMode, type RetryAction, RetryRules, type Verdict } from "xrio-contract"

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
   * Mode but the costliest it escalates to, `headed` where a headed
   * Session's windows stay out of sight and `headless` elsewhere; and never
   * when the request names its Mode or is a diagnosis, whose attempts all
   * run in one Mode.
   */
  readonly modeCanEscalate: boolean
  /** The Mode the attempt ran in. */
  readonly mode: ResolvedMode
  /**
   * The actions that began the attempts before this one in the same Mode,
   * which a rule passes over on its way to an `escalate` that can run.
   */
  readonly takenInMode: ReadonlySet<RetryAction>
}

/** The default `empty` rule, as the contract gives it. */
const defaultEmptyRule = new RetryRules({}).empty

/** The rule the default `empty` rule is in `http` (see `next`). */
const escalateAlone: ReadonlyArray<RetryAction> = ["escalate"]

/** Whether `rule` is the default `empty` rule, the same actions in the same order. */
const isDefaultEmptyRule = (rule: ReadonlyArray<RetryAction>) =>
  rule.length === defaultEmptyRule.length && rule.every((action, index) => action === defaultEmptyRule[index])

/**
 * Whether `action` can run after a page whose Verdict is `verdict`, in
 * `situation`. `switch-source` never can yet: the Engine takes one Proxy
 * Source. `escalate` after an `empty` page runs only from `http`, so that a
 * request in `auto` gets what `headless` gives where `http` gives nothing to
 * read. The Engine takes it that a page blank in one browser Mode, or a
 * response that is no page, such as an image, shows the same in another, so
 * escalating it further would be one more request to its Site that cannot
 * change the result.
 *
 * A `wait` after an `empty` page runs only in a browser Mode, where the
 * page's scripts may not yet have filled it: `http` runs none. In a browser
 * Mode, a `new-session` or `new-exit` after an `empty` page runs only when
 * no attempt before it in the same Mode took it, so that a page that stays
 * blank in a second Session is taken to be blank, rather than waited on in
 * Session after Session until the request's time runs out. In `http`, where
 * nothing is waited on, they run as a request's own rule orders them, each
 * attempt within `maxAttempts`.
 */
const canRun = (action: RetryAction, verdict: Verdict, situation: Situation): boolean => {
  const once = verdict !== "empty" || situation.mode === "http" || !situation.takenInMode.has(action)
  if (action === "wait") return situation.pageCanWait && (verdict !== "empty" || situation.mode !== "http")
  if (action === "escalate") {
    return situation.modeCanEscalate && situation.attemptsLeft > 0 && (verdict !== "empty" || situation.mode === "http")
  }
  if (action === "new-session") return situation.attemptsLeft > 0 && once
  if (action === "new-exit") return !situation.direct && situation.attemptsLeft > 0 && once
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
 *
 * In `http`, the default `empty` rule, whether a request leaves it out or
 * gives it, takes `escalate` alone: its `wait` and `new-session` are for a
 * browser Mode, where a page's scripts may not yet have filled it, and the
 * Engine's policy is to give such a page to a browser rather than ask its
 * Site again for it in `http`. A request's own `empty` rule, any other, is
 * followed in `http` as it orders.
 */
export const next = (
  rules: RetryRules,
  verdict: Verdict,
  taken: ReadonlySet<RetryAction>,
  situation: Situation
): RetryAction | undefined => {
  if (verdict === "ok") return undefined
  const rule = verdict === "empty" && situation.mode === "http" && isDefaultEmptyRule(rules.empty)
    ? escalateAlone
    : rules[verdict]
  const escalation = canRun("escalate", verdict, situation) ? rule.indexOf("escalate") : -1
  return rule.find((action, index) =>
    !taken.has(action) && canRun(action, verdict, situation)
    && !(index < escalation && situation.takenInMode.has(action))
  )
}
