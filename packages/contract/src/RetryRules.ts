// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"
import { described } from "./Field.ts"

/**
 * What a Fetch can do after an attempt whose Verdict is not `ok`:
 *
 * - `wait`: wait for the page to replace itself, as a check in the browser
 *   does once it passes, and judge each document it brings. After a block
 *   (`challenge`, `blocked` or `captcha`), and after an `empty` page in a
 *   browser Mode, where it waits for the page's scripts to fill it, judging
 *   the page again until it has words. A Fetch waits on no other page, and
 *   never on a page in `http` Mode, which runs no script.
 * - `escalate`: try again in the next Mode, from `http` to `headless`, or
 *   from `headless` to `headed`; an `empty` page it moves from `http` to
 *   `headless` alone (see `RetryRules.empty`), and so does the rule an
 *   `error` page takes when a request gives none (see `RetryRules.error`).
 *   From `http`, the page goes on in the same Session, whose cookies it
 *   keeps, unless the page was a block, when the attempt takes a new
 *   Session, as `new-session` does. A headed browser is one of its own, so
 *   `headed` always takes a new Session. Only a request in `auto`
 *   escalates, and to `headed` only where a headed browser's windows open
 *   on a display of Xrio's own, out of sight, as on Linux with Xvfb:
 *   elsewhere a page in `headless` skips it, as does a request that names
 *   its Mode or a page already in `headed`.
 *   While it can run, an action before it in a rule runs once in each Mode,
 *   so that the rule reaches it (see `RetryRules`).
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

/** The actions open after a page that failed or got no answer in time, which a Fetch never waits on. */
const ActionWithoutWait = RetryAction.pick(["escalate", "new-session", "new-exit", "switch-source"])

const eachOnce = Schema.isUnique({ message: "Expected each action once" })

/** A Retry Rule: the actions to take, in order, after an attempt that ended with its Verdict. */
const rule = <S extends typeof RetryAction | typeof ActionWithoutWait>(
  action: S,
  defaults: ReadonlyArray<S["Type"]>,
  verdict: string
) => {
  const value = Effect.succeed(defaults)
  return described(
    Schema.Array(action).check(eachOnce),
    `The actions to take, in order, each once, after an attempt whose Verdict is ${verdict}`,
    { default: defaults }
  ).pipe(
    Schema.withDecodingDefault(value),
    Schema.withConstructorDefault(value)
  )
}

// The request's time bounds every attempt, so a higher limit gives a Fetch more
// attempts only while its time lasts, for whichever action the rules take next
// after any Verdict but `ok`, and after an attempt the browser failed. On a
// site that refuses most Sessions, refused Fetches were seen to run out of 4
// attempts with time left, while later Sessions there still got the page. An
// attempt that another can follow keeps the shorter budgets the Fetcher gives
// such an attempt, as a wait on a block that begins no new read of the page
// after `waitMs`, or `drawnCaptchaWaitMs` on a drawn CAPTCHA, and the half of
// the time left for the page's first answer while a `timeout` can be followed;
// so a 4th attempt now keeps them, and the last attempt, which has the rest of
// the time, is the 6th when the Fetch reaches it.
const maxAttemptsByDefault = 6
// Checks in the browser that pass were seen to replace themselves within
// about 2 to 15 seconds of the check, in Chrome as in a Session, so a check
// that has not passed by then is better left for a new Session.
const waitMsByDefault = 15_000
/**
 * The wait on a CAPTCHA drawn over the page when a request's Retry Rules give
 * no `drawnCaptchaWaitMs`, which the Engine applies. Of 181 waits on one,
 * measured on real sites, 166 ran out the whole 15 seconds without clearing;
 * of the 15 that cleared, 13 were logged as ending within 6 seconds, the
 * final read of the page included, and 2 later, at 8.8 and 15.2 seconds. So
 * a drawn CAPTCHA not gone by 8 seconds is better left for a new Session,
 * which then has more of the request's time.
 *
 * The decoder gives the field no default, so that a request that leaves it
 * out is sent without it, and an Engine of a release before it, which
 * refuses a field it does not know, still takes the request.
 */
export const drawnCaptchaWaitMsByDefault = 8_000

/**
 * The rule for an `error` page when a request's Retry Rules give none, which
 * the Engine applies: `new-exit`, then `escalate`, which it takes from `http`
 * alone, so that in a browser Mode the rule is `new-exit` alone (see
 * `RetryRules.error`).
 */
export const errorRuleByDefault: ReadonlyArray<RetryAction> = ["new-exit", "escalate"]

/**
 * The Retry Rules: what a Fetch does when an attempt ends with a Verdict
 * other than `ok`. Each Verdict has its Retry Rule, the actions to take in
 * order, and a request may replace any of them, or the limits, leaving the
 * others at their defaults.
 *
 * An attempt is one page, loaded in one Session, in one Mode. When it ends
 * with a Verdict, the Fetch takes the first action of that Verdict's rule
 * that it has not yet taken for the page and that can run: a skipped action
 * is passed over. `wait` goes on with the same page, so that its Verdict may
 * change; the other actions that can run begin a new attempt, whose page
 * starts each rule from its beginning, so that `new-session`, say, can
 * begin one attempt after another. One exception lets a rule reach
 * `escalate`: while `escalate` can run, an action before it in the rule is
 * passed over once an earlier attempt in the same Mode took it. So in
 * `auto`, a page refused in `http` under the default `blocked` rule takes
 * one new Session in `http`, then escalates to `headless`. A page that
 * stays `blocked` there takes one new Session again before it escalates to
 * `headed`, where `auto` escalates to it, at its fifth attempt, and the
 * default `maxAttempts` of 6 leaves it one more there, in a new Session, each
 * while the request has time left. A page that starts in `headless`, as
 * one in `auto` does unless its Site is pinned to another Mode or its
 * Playbook starts it in `http`, and stays `blocked`, reaches `headed` on the
 * same terms at its third attempt, and one whose rule escalates sooner, as
 * `challenge`'s does, at its second, or at its third from `http`. Where `escalate` cannot run, as in `headed`, or
 * in `headless` where `auto` stops there, each new attempt starts each rule
 * from its beginning. When nothing is left to take, the Fetch ends with the
 * last attempt's outcome: a block is the error `Blocked`, which counts the
 * attempts made; an `empty` page, and a
 * page that loaded and says only that it failed, are a result, whose Verdict
 * is `empty` or `error`; and a page that could not be loaded is the error
 * `NavigationFailed`.
 *
 * A new attempt starts only within `maxAttempts`, while the request has
 * time left for its page and a turn among its Site's requests, and once its
 * Session is prepared in that time; otherwise, as when its browser fails to
 * launch, the Fetch ends with the attempt before it. An attempt the site
 * sent no response to before the request's time ran out learns nothing of
 * the page: when the Fetch would end with one, and the last attempt the site
 * sent a response to was a block, the Fetch ends `Blocked` as that attempt
 * read it, its attempts counted to the last that began.
 *
 * An attempt the browser failed, its renderer crashed, its page went away
 * or the browser's connection closed, has no Verdict: whatever the rules
 * say, the Fetch loads the page again in a new Session, within the same
 * limits, and only until the request's first input action, a click,
 * typing, a scroll or a script, has begun, since another attempt would send
 * its input again. With
 * `maxAttempts` at 1 it does not. A refused page a request asks for
 * (`blockedPage`), whose drawing the browser fails once the attempt has
 * judged it, stays that refusal, with no Screenshot: the rule for its block
 * acts on it, as on any other.
 */
export class RetryRules extends Schema.Class<RetryRules>("RetryRules")({
  /**
   * The most attempts a Fetch makes, the first included. At most 10, since
   * almost every attempt is another request to the Site, and the request's
   * time bounds them all. An attempt the browser fails before its page is
   * asked for, as when its connection closes while the page opens, spends one
   * without a request, and a result's `meta.attempts` counts it. A failed
   * Fetch's `meta` gives the number of its last attempt that began, which
   * counts it only when a later attempt began.
   */
  maxAttempts: described(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
    "The most attempts the Fetch of a page makes, the first included; each page's own in a Fetch of several URLs or a Batch",
    { default: maxAttemptsByDefault }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(maxAttemptsByDefault)),
    Schema.withConstructorDefault(Effect.succeed(maxAttemptsByDefault))
  ),
  /**
   * How long a `wait` lasts when an action after it in its rule can still
   * run, so that the rest of the request's time is left for that action, and
   * how long a wait on an `empty` page lasts at most whatever follows it.
   * No wait waits past the time the request gives the page, so one may last
   * less, and a `waitMs` as long as that time leaves no time for anything
   * after the wait. A wait on an `empty` page ends by then, a read of the
   * page it has begun included; any other wait begins no new read of the
   * page after then, though a read under way, of a page whose renderer is
   * slow to answer, can take until the request's own time runs out. Any
   * other `wait` that nothing could follow lasts until the time the request
   * gives the page runs out. A wait on a CAPTCHA drawn over the page lasts
   * `drawnCaptchaWaitMs` instead, or is not taken once such a wait has
   * expired in the Fetch.
   */
  waitMs: described(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 300_000 })),
    "How long a wait lasts, in milliseconds, when an action after it in its rule can still run, and a wait on an empty page at most whatever follows it; a wait on a CAPTCHA drawn over the page lasts drawnCaptchaWaitMs instead, or is not taken once such a wait has expired in the Fetch. No wait waits past the time the request gives the page, but a read of the page a wait other than on an empty page has begun by then can take until the request's own time runs out",
    { default: waitMsByDefault }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(waitMsByDefault)),
    Schema.withConstructorDefault(Effect.succeed(waitMsByDefault))
  ),
  /**
   * How long a `wait` lasts on a page that draws a CAPTCHA over itself, as
   * large as one a person must answer, when an action after it in its rule
   * can still run: by default 8 seconds, shorter than `waitMs`, since Xrio
   * never solves a CAPTCHA, and most of those that pass by themselves, as a
   * check in the browser does, were logged as passing within about 6 seconds
   * (see `drawnCaptchaWaitMsByDefault`), so that the rest of the request's
   * time is left for a new Session. A CAPTCHA named in the page but not
   * drawn so, and every other wait, lasts `waitMs`. Like `waitMs`, it never
   * waits past the time the request gives the page, and a wait on a block
   * that no action of the rules could follow, such as a refusal with
   * `maxAttempts: 1`, waits until that time runs out for the page to go on
   * to another, and ends earlier only when the Engine sees the block clear,
   * whichever of the two settings applies. Left
   * out, it is `drawnCaptchaWaitMsByDefault`, which the Engine applies, so
   * that a request that leaves it out is sent without it. 15,000 gives the
   * wait of `waitMs`' default; a request that sets `waitMs` sets this to the
   * same value to keep that wait on a drawn CAPTCHA too.
   *
   * The wait applies to the first drawn CAPTCHA of a Fetch, and to each after
   * one whose wait cleared, ending on a page that is no longer a block: one
   * whose CAPTCHA goes and leaves a refusal has expired. Once a wait on a
   * drawn CAPTCHA has expired, the page still a block, a later Session of
   * the same Fetch that draws one is judged `captcha` at once, with no wait,
   * and the rules go on to their next action, or the Fetch ends with it when
   * none can follow. Of 944 Fetches measured on real sites, through a residential
   * proxy and from a datacenter address, 74 waits on a drawn CAPTCHA came
   * after an earlier one in the same Fetch had expired, and none of them
   * cleared, while all 23 that cleared were their Fetch's first: a site that
   * keeps drawing its CAPTCHA did not clear it in a later Session, and each
   * of those later waits left the last Session less of the request's time
   * to load its page. This is not a setting: a larger `drawnCaptchaWaitMs`
   * lengthens only the waits taken until one expires, and does not bring
   * back a wait after that.
   */
  drawnCaptchaWaitMs: Schema.optionalKey(described(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 300_000 })),
    `How long a wait on a page that draws a CAPTCHA over itself lasts, in milliseconds, when an action after it in its rule can still run: ${
      drawnCaptchaWaitMsByDefault.toLocaleString("en-US")
    } when left out; every other such wait lasts waitMs. A wait on a block that no action of the rules can follow, such as a refusal with maxAttempts 1, waits until the time the request gives the page runs out for the page to go on to another, and ends earlier only when the Engine sees the block clear, whichever of the two settings applies. It applies to the first drawn CAPTCHA of a Fetch, and to each after one whose wait cleared, ending on a page no longer judged a block: once a wait on a drawn CAPTCHA has expired, a later Session that draws one is judged captcha at once, with no wait, and the Retry Rules go on to their next action, or the Fetch ends as captcha when none can run. No setting changes this: a larger value lengthens only the waits taken until one expires, and does not bring back a wait after that. No wait waits past the time the request gives the page`
  )),
  /** A check page still running: by default `wait`, `escalate`, `new-session`. */
  challenge: rule(RetryAction, ["wait", "escalate", "new-session"], "challenge, a check page still running"),
  /**
   * A refusal: by default `wait`, `new-session`, `escalate`, `switch-source`.
   * It waits first because a check in the browser that loads the page again
   * by script, rather than by a refresh, reads as `blocked` until it passes.
   */
  blocked: rule(RetryAction, ["wait", "new-session", "escalate", "switch-source"], "blocked, a refusal"),
  /**
   * A CAPTCHA, which Xrio never solves: by default `wait`, `new-session`,
   * `escalate`. It waits first because a check in the browser that runs in a
   * frame whose address names a CAPTCHA reads as `captcha` until it passes;
   * on a CAPTCHA drawn over the page, for `drawnCaptchaWaitMs`, and not at
   * all once such a wait has expired in the Fetch.
   */
  captcha: rule(RetryAction, ["wait", "new-session", "escalate"], "captcha, which Xrio never solves"),
  /**
   * A page with no content: by default `escalate`, `wait`, `new-session`.
   * It escalates first, since a page that its scripts fill shows nothing in
   * `http` Mode, which runs none. `escalate` runs after an `empty` page only
   * from `http` to `headless`, never from `headless` to `headed`: a page
   * blank in a browser, or a response that is no page, shows the same in the
   * other, so another attempt would be one more request to its Site that
   * cannot change the result. In a browser Mode it then waits, since a page
   * can be read before its scripts have filled it, for at most `waitMs`,
   * ending as soon as the page has words; a request with actions or a wait
   * condition goes on to them instead, with their time left whole. It then
   * takes a new Session, since a site can serve one Session a blank page.
   * In `http`, which runs no script, this default takes `escalate` alone, as
   * the Engine's policy, whether a request leaves it out or gives it; a
   * request's own rule, any other, is followed there as it orders, `wait`
   * apart, which runs only in a browser Mode. In a browser Mode, each of
   * `new-session` and `new-exit` runs after an `empty` page only when no
   * attempt before it in the same Mode took it. So under this default rule,
   * a page that stays blank costs at most two waits, as the request's time
   * and attempts allow, each of at most `waitMs` and within what is left of
   * the page's time; a request's own rule can take more, one for each
   * action that begins a new attempt. An empty
   * document a browser shows that is no HTML page, such as an image, takes
   * no action, as a PDF with no text does. A response in
   * `http` Mode that is no page, such as an image, counts as `empty`, or as
   * a block when the site refused it; a Fetch that ends in `http` with one
   * that was not refused fails with `InvalidRequest`, which names its type.
   * A PDF with no text, such as a scan, takes no action of this rule, a
   * request's own included: every Mode reads a PDF the same way, from its
   * bytes, and the Engine takes it that a site serves a file alike to every
   * Session, so loading it again would be one more request to its Site that
   * cannot change the result.
   */
  empty: rule(RetryAction, ["escalate", "wait", "new-session"], "empty, a page with no content"),
  /**
   * A page that could not be loaded, or one served as a success that says
   * only that it failed. Left out, the Engine takes `errorRuleByDefault`,
   * `new-exit` then `escalate`, with `escalate` from `http` alone. It takes
   * a new exit first, since another exit may reach a site that failed for
   * this one, at the cost of one more request in the same Mode. It then
   * escalates from `http`, which runs no script, where a page may say it
   * failed that a browser shows: in `auto`, while the request has attempts
   * left, a page in `http` that fails again on its new exit, or at once
   * where Sessions go Direct and have no other exit, moves to `headless`;
   * a request that names `http` takes new exits there until its attempts
   * run out. In a browser Mode, where the page has run its
   * scripts as it would in the other, it takes `new-exit` alone. A rule a
   * request gives is followed in every Mode as it orders, an escalation
   * from `headless` to `headed` included.
   *
   * The decoder gives the field no default, so that a request that leaves
   * it out is sent without it and the Engine can tell it from a rule given,
   * which the Engine reads the same in every Mode.
   *
   * A page the browser failed, as when its renderer crashed, is no `error`
   * of the page's: it is loaded again in a new Session whatever the rules
   * say, but for a refused page asked for whose drawing it failed, which
   * stays refused (see `RetryRules`).
   */
  error: Schema.optionalKey(described(
    Schema.Array(ActionWithoutWait).check(eachOnce),
    "The actions to take, in order, each once, after an attempt whose Verdict is error, a page that could not be loaded or one served as a success that says only that it failed. Left out, new-exit then escalate, where escalate runs from http alone, so that a page in auto that fails in http on a new exit, or at once where Sessions go Direct, moves to headless, and a page in a browser Mode takes new exits alone. A rule given is followed in every Mode as it orders"
  )),
  /** A page that did not answer in time: by default `new-exit`. */
  timeout: rule(ActionWithoutWait, ["new-exit"], "timeout, a page that did not answer in time")
}) {}
