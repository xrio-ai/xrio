// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"

/**
 * What a Fetch can do after an attempt whose Verdict is not `ok`:
 *
 * - `wait`: wait for the page to replace itself, as a check in the browser
 *   does once it passes, and judge each document it brings. Only after a
 *   block (`challenge`, `blocked` or `captcha`): a Fetch waits only on a
 *   page the Verdict reads as one.
 * - `escalate`: try again in the next Mode. Not available yet, so skipped.
 * - `new-session`: try again in a new Fresh Session, with a Persona of its
 *   own, and an exit of its own when Sessions leave through a Proxy Source.
 * - `new-exit`: try again in a new Session on another exit of the Proxy
 *   Source. Skipped when Sessions go Direct, since they all leave from the
 *   machine's own address.
 * - `switch-source`: try again through another Proxy Source. Not available
 *   yet, since the Engine takes one, so skipped.
 */
export const RetryAction = Schema.Literals(["wait", "escalate", "new-session", "new-exit", "switch-source"])
export type RetryAction = typeof RetryAction.Type

/** The actions open after a Verdict that is no block, which a Fetch never waits on. */
const ActionWithoutWait = RetryAction.pick(["escalate", "new-session", "new-exit", "switch-source"])

const eachOnce = Schema.makeFilter((actions: ReadonlyArray<string>) =>
  new Set(actions).size === actions.length ? undefined : "Expected each action once"
)

/** A Retry Rule: the actions to take, in order, after an attempt that ended with its Verdict. */
const rule = <S extends typeof RetryAction | typeof ActionWithoutWait>(
  action: S,
  defaults: ReadonlyArray<S["Type"]>
) => {
  const value = Effect.succeed(defaults)
  return Schema.Array(action).check(eachOnce).pipe(
    Schema.withDecodingDefault(value),
    Schema.withConstructorDefault(value)
  )
}

const defaultMaxAttempts = Effect.succeed(4)
// Checks in the browser that pass were seen to replace themselves within
// about 2 to 15 seconds of the check, in Chrome as in a Session, so a check
// that has not passed by then is better left for a new Session.
const defaultWaitMs = Effect.succeed(15_000)

/**
 * The Retry Rules: what a Fetch does when an attempt ends with a Verdict
 * other than `ok`. Each Verdict has its Retry Rule, the actions to take in
 * order, and a request may replace any of them, or the limits, leaving the
 * others at their defaults.
 *
 * An attempt is one page, loaded in one Session. When it ends with a Verdict,
 * the Fetch takes the first action of that Verdict's rule that it has not
 * yet taken for the page and that can run: a skipped action is passed over.
 * `wait` goes on with the same page, so that its Verdict may change; the
 * other actions that can run begin a new attempt, whose page starts each
 * rule from its beginning. When nothing is left to take, the Fetch ends with
 * the last attempt's outcome: a block is the error `Blocked`, which counts
 * the attempts made, and an `empty` page is a result.
 *
 * A new attempt starts only within `maxAttempts`, and while the request has
 * time left for its page and a turn among its Site's requests; otherwise the
 * Fetch ends with the attempt before it.
 */
export class RetryRules extends Schema.Class<RetryRules>("RetryRules")({
  /**
   * The most attempts a Fetch makes, the first included. At most 10, since
   * each attempt is another request to the Site, and the request's time
   * bounds them all.
   */
  maxAttempts: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })).pipe(
    Schema.withDecodingDefault(defaultMaxAttempts),
    Schema.withConstructorDefault(defaultMaxAttempts)
  ),
  /**
   * How long a `wait` lasts when an action after it in its rule can still
   * run, so that the rest of the request's time is left for that action. A
   * `wait` that nothing could follow lasts until the time the request gives
   * the page runs out.
   */
  waitMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 300_000 })).pipe(
    Schema.withDecodingDefault(defaultWaitMs),
    Schema.withConstructorDefault(defaultWaitMs)
  ),
  /** A check page still running: by default `wait`, `escalate`, `new-session`. */
  challenge: rule(RetryAction, ["wait", "escalate", "new-session"]),
  /**
   * A refusal: by default `wait`, `new-session`, `escalate`, `switch-source`.
   * It waits first because a check in the browser that loads the page again
   * by script, rather than by a refresh, reads as `blocked` until it passes.
   */
  blocked: rule(RetryAction, ["wait", "new-session", "escalate", "switch-source"]),
  /**
   * A CAPTCHA, which Xrio never solves: by default `wait`, `new-session`,
   * `escalate`. It waits first because a check in the browser that runs in a
   * frame whose address names a CAPTCHA reads as `captcha` until it passes.
   */
  captcha: rule(RetryAction, ["wait", "new-session", "escalate"]),
  /** A page with no content: by default `escalate`. */
  empty: rule(ActionWithoutWait, ["escalate"]),
  /** A page that could not be loaded, or whose renderer crashed: by default `new-exit`. */
  error: rule(ActionWithoutWait, ["new-exit"]),
  /** A page that did not answer in time: by default `new-exit`. */
  timeout: rule(ActionWithoutWait, ["new-exit"])
}) {}
