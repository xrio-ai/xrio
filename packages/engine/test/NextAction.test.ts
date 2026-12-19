// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { type ResolvedMode, type RetryAction, RetryRules, type Verdict } from "xrio-contract"
import * as NextAction from "../src/NextAction.ts"

const defaults = new RetryRules({})

const throughProxy = (
  attemptsLeft: number,
  pageCanWait = true,
  modeCanEscalate = false,
  takenInMode: ReadonlySet<RetryAction> = new Set(),
  mode: ResolvedMode = "http"
): NextAction.Situation => ({ pageCanWait, direct: false, attemptsLeft, modeCanEscalate, takenInMode, mode })

/** An attempt in headless that has ended, after attempts in that Mode that began with `taken`. */
const endedInHeadless = (taken: ReadonlyArray<RetryAction>) => throughProxy(3, false, false, new Set(taken), "headless")

/**
 * The Mode of each attempt of a page every attempt of which ends as
 * `verdict`, under the default rules and attempt limit, through `ladder`, the
 * Modes `auto` escalates through: as the Fetcher keeps them, `escalate` moves
 * to the next Mode and starts its record of the actions taken there anew, and
 * each other action that begins an attempt is added to that record.
 */
const modesUnderDefaults = (verdict: Exclude<Verdict, "ok">, ladder: ReadonlyArray<ResolvedMode>) => {
  const modes: Array<ResolvedMode> = []
  const takenInMode = new Set<RetryAction>()
  let rung = 0
  for (let attempts = 1;; attempts++) {
    const mode = ladder[rung]!
    modes.push(mode)
    // Read once the attempt has ended, any wait on its page behind it.
    const action = NextAction.next(defaults, verdict, new Set(), {
      pageCanWait: false,
      direct: false,
      attemptsLeft: defaults.maxAttempts - attempts,
      modeCanEscalate: rung < ladder.length - 1,
      mode,
      takenInMode
    })
    if (action === undefined) return modes
    if (action === "escalate") {
      rung++
      takenInMode.clear()
    } else {
      takenInMode.add(action)
    }
  }
}

describe("NextAction.next", () => {
  it("takes each Verdict's actions in order, passing over those taken and those that cannot run", () => {
    const situation = throughProxy(3)
    assert.strictEqual(NextAction.next(defaults, "challenge", new Set(), situation), "wait")
    // `escalate` comes next, but the attempt has no Mode to escalate to.
    assert.strictEqual(NextAction.next(defaults, "challenge", new Set(["wait"]), situation), "new-session")
    assert.strictEqual(NextAction.next(defaults, "blocked", new Set(["wait"]), situation), "new-session")
    assert.strictEqual(NextAction.next(defaults, "captcha", new Set(["wait"]), situation), "new-session")
    assert.strictEqual(NextAction.next(defaults, "error", new Set(), situation), "new-exit")
    assert.strictEqual(NextAction.next(defaults, "timeout", new Set(), situation), "new-exit")
  })

  it("ends with an ok page", () => {
    assert.isUndefined(NextAction.next(defaults, "ok", new Set(), throughProxy(3, false, true)))
  })

  it("escalates to the next Mode while the attempt has one, as each Verdict's rule orders it", () => {
    const escalating = throughProxy(3, false, true)
    assert.strictEqual(NextAction.next(defaults, "empty", new Set(), escalating), "escalate")
    // A page in http Mode cannot be waited on, so `challenge` escalates at once.
    assert.strictEqual(NextAction.next(defaults, "challenge", new Set(), escalating), "escalate")
    assert.strictEqual(NextAction.next(defaults, "blocked", new Set(), escalating), "new-session")
    assert.strictEqual(NextAction.next(defaults, "captcha", new Set(), escalating), "new-session")
    assert.strictEqual(NextAction.next(defaults, "error", new Set(), escalating), "new-exit")
  })

  it("escalates an empty page only from http, where a browser can render what http could not", () => {
    const fromHeadless = throughProxy(3, false, true, new Set(), "headless")
    // The rule goes on past `escalate` to its next action instead.
    assert.strictEqual(NextAction.next(defaults, "empty", new Set(["wait"]), fromHeadless), "new-session")
    const escalateAlone = new RetryRules({ empty: ["escalate"] })
    assert.isUndefined(NextAction.next(escalateAlone, "empty", new Set(), fromHeadless))
    // A block in headless still escalates to headed.
    assert.strictEqual(NextAction.next(defaults, "challenge", new Set(), fromHeadless), "escalate")
  })

  it("waits on an empty page in a browser Mode, then takes one new Session in that Mode", () => {
    for (const mode of ["headless", "headed"] as const) {
      const judging = throughProxy(3, true, mode === "headless", new Set(), mode)
      assert.strictEqual(NextAction.next(defaults, "empty", new Set(), judging), "wait", mode)
      const ended = throughProxy(3, false, mode === "headless", new Set(), mode)
      assert.strictEqual(NextAction.next(defaults, "empty", new Set(["wait"]), ended), "new-session", mode)
      // The new Session's page is waited on in turn, and then given up: it stayed blank in two Sessions.
      const afterNewSession = new Set<RetryAction>(["new-session"])
      const judgingAgain = throughProxy(2, true, mode === "headless", afterNewSession, mode)
      assert.strictEqual(NextAction.next(defaults, "empty", new Set(), judgingAgain), "wait", mode)
      const endedAgain = throughProxy(2, false, mode === "headless", afterNewSession, mode)
      assert.isUndefined(NextAction.next(defaults, "empty", new Set(["wait"]), endedAgain), mode)
    }
  })

  it("takes escalate alone in http under the default empty rule, by policy, left out or given", () => {
    // A request that names http cannot escalate, so it ends.
    assert.isUndefined(NextAction.next(defaults, "empty", new Set(), throughProxy(3)))
    const given = new RetryRules({ empty: ["escalate", "wait", "new-session"] })
    assert.isUndefined(NextAction.next(given, "empty", new Set(), throughProxy(3)))
    assert.strictEqual(NextAction.next(given, "empty", new Set(), throughProxy(3, false, true)), "escalate")
  })

  it("follows a request's own empty rule in http, attempt after attempt, but for a wait, which needs a browser", () => {
    const own = new RetryRules({ empty: ["wait", "new-exit"] })
    assert.strictEqual(NextAction.next(own, "empty", new Set(), throughProxy(3)), "new-exit")
    const newSession = new RetryRules({ empty: ["new-session"] })
    const tookNewSession = throughProxy(2, false, false, new Set(["new-session"]))
    assert.strictEqual(NextAction.next(newSession, "empty", new Set(), tookNewSession), "new-session")
  })

  it("takes each action that begins a new attempt once in a Mode after an empty page, a request's own rules too", () => {
    const rules = new RetryRules({ empty: ["new-exit", "new-session"] })
    assert.strictEqual(NextAction.next(rules, "empty", new Set(), endedInHeadless([])), "new-exit")
    assert.strictEqual(NextAction.next(rules, "empty", new Set(), endedInHeadless(["new-exit"])), "new-session")
    assert.isUndefined(NextAction.next(rules, "empty", new Set(), endedInHeadless(["new-exit", "new-session"])))
    // A block's actions still begin attempt after attempt.
    const blocked = new RetryRules({ blocked: ["new-exit", "new-session"] })
    assert.strictEqual(
      NextAction.next(blocked, "blocked", new Set(), endedInHeadless(["new-exit", "new-session"])),
      "new-exit"
    )
  })

  it("passes over an action an earlier attempt in the Mode took on the way to an escalate that can run", () => {
    const afterNewSession = throughProxy(2, false, true, new Set(["new-session"]))
    assert.strictEqual(NextAction.next(defaults, "blocked", new Set(), afterNewSession), "escalate")
    assert.strictEqual(NextAction.next(defaults, "captcha", new Set(), afterNewSession), "escalate")
    // An action after `escalate` in its rule is never passed over.
    const rules = new RetryRules({ blocked: ["escalate", "new-session"] })
    assert.strictEqual(
      NextAction.next(rules, "blocked", new Set(), throughProxy(2, false, false, new Set(["new-session"]))),
      "new-session"
    )
    // A wait on a new attempt's page is its own, whatever the attempts before took.
    assert.strictEqual(
      NextAction.next(defaults, "blocked", new Set(), throughProxy(2, true, true, new Set(["new-session"]))),
      "wait"
    )
  })

  it("starts each new attempt's rule from its beginning where it cannot escalate, as a new Session can follow another", () => {
    const tookNewSession = new Set<RetryAction>(["new-session"])
    assert.strictEqual(
      NextAction.next(defaults, "blocked", new Set(["wait"]), throughProxy(2, false, false, tookNewSession)),
      "new-session"
    )
    assert.strictEqual(
      NextAction.next(defaults, "captcha", new Set(["wait"]), throughProxy(2, false, false, tookNewSession)),
      "new-session"
    )
    assert.strictEqual(
      NextAction.next(defaults, "error", new Set(), throughProxy(2, false, true, new Set(["new-exit"]), "headless")),
      "new-exit"
    )
  })

  it("escalates an error page from http after one new exit under the default rule, and at once where Sessions go Direct", () => {
    // The first attempt in http takes a new exit, as the rule orders.
    assert.strictEqual(NextAction.next(defaults, "error", new Set(), throughProxy(3, false, true)), "new-exit")
    // Its page failed again on the new exit: the rule passes over `new-exit` to `escalate`.
    const afterNewExit = throughProxy(2, false, true, new Set(["new-exit"]))
    assert.strictEqual(NextAction.next(defaults, "error", new Set(), afterNewExit), "escalate")
    // Sessions that go Direct have no other exit, so the page escalates at once.
    const direct = { ...throughProxy(3, false, true), direct: true }
    assert.strictEqual(NextAction.next(defaults, "error", new Set(), direct), "escalate")
    // A request that names http cannot escalate, so it takes new exits there as long as it has attempts.
    assert.strictEqual(
      NextAction.next(defaults, "error", new Set(), throughProxy(2, false, false, new Set(["new-exit"]))),
      "new-exit"
    )
  })

  it("takes new exits alone after an error page in a browser Mode when the request gives no error rule", () => {
    const afterNewExit = throughProxy(2, false, true, new Set(["new-exit"]), "headless")
    assert.strictEqual(NextAction.next(defaults, "error", new Set(), afterNewExit), "new-exit")
    const direct = { ...throughProxy(3, false, true, new Set(), "headless"), direct: true }
    assert.isUndefined(NextAction.next(defaults, "error", new Set(), direct))
  })

  it("follows an error rule a request gives in every Mode as it orders, the default's actions included", () => {
    const given = new RetryRules({ error: ["new-exit", "escalate"] })
    // From headless to headed once a new exit was taken in the Mode, and at once where Sessions go Direct.
    const afterNewExit = throughProxy(2, false, true, new Set(["new-exit"]), "headless")
    assert.strictEqual(NextAction.next(given, "error", new Set(), afterNewExit), "escalate")
    const direct = { ...throughProxy(3, false, true, new Set(), "headless"), direct: true }
    assert.strictEqual(NextAction.next(given, "error", new Set(), direct), "escalate")
    // A rule without `escalate` never escalates, from http either.
    const newExitAlone = new RetryRules({ error: ["new-exit"] })
    assert.strictEqual(
      NextAction.next(newExitAlone, "error", new Set(), throughProxy(2, false, true, new Set(["new-exit"]))),
      "new-exit"
    )
  })

  it("does not escalate past the attempt limit", () => {
    assert.isUndefined(NextAction.next(defaults, "empty", new Set(), throughProxy(0, false, true)))
  })

  it("takes no wait once the attempt's page can no longer be waited on", () => {
    assert.strictEqual(NextAction.next(defaults, "challenge", new Set(), throughProxy(3, false)), "new-session")
  })

  it("begins no attempt past the attempt limit", () => {
    assert.strictEqual(NextAction.next(defaults, "blocked", new Set(), throughProxy(0)), "wait")
    assert.isUndefined(NextAction.next(defaults, "blocked", new Set(["wait"]), throughProxy(0)))
    assert.isUndefined(NextAction.next(defaults, "error", new Set(), throughProxy(0)))
  })

  it("takes no new exit when Sessions go Direct, from the machine's one address, but a new Session", () => {
    const direct: NextAction.Situation = {
      pageCanWait: false,
      direct: true,
      attemptsLeft: 3,
      modeCanEscalate: false,
      takenInMode: new Set(),
      mode: "headless"
    }
    assert.isUndefined(NextAction.next(defaults, "error", new Set(), direct))
    assert.isUndefined(NextAction.next(defaults, "timeout", new Set(), direct))
    assert.strictEqual(NextAction.next(defaults, "blocked", new Set(), direct), "new-session")
  })

  it("follows a request's own rules", () => {
    const rules = new RetryRules({ blocked: ["new-exit", "new-session"], error: [] })
    assert.strictEqual(NextAction.next(rules, "blocked", new Set(), throughProxy(1)), "new-exit")
    assert.strictEqual(
      NextAction.next(rules, "blocked", new Set(), { ...throughProxy(1), direct: true }),
      "new-session"
    )
    assert.isUndefined(NextAction.next(rules, "error", new Set(), throughProxy(1)))
  })

  it("gives a page refused on every attempt six attempts by default, reaching headed from http at the fifth", () => {
    const withHeaded = ["http", "headless", "headed"] as const
    const twoInEach = ["http", "http", "headless", "headless", "headed", "headed"]
    assert.deepStrictEqual(modesUnderDefaults("blocked", withHeaded), twoInEach)
    assert.deepStrictEqual(modesUnderDefaults("captcha", withHeaded), twoInEach)
    assert.deepStrictEqual(
      modesUnderDefaults("challenge", withHeaded),
      ["http", "headless", "headed", "headed", "headed", "headed"]
    )
    // Unless its Site is pinned to another Mode or its Playbook starts it in http, a page in auto starts in headless.
    const fromHeadless = ["headless", "headless", "headed", "headed", "headed", "headed"]
    assert.deepStrictEqual(modesUnderDefaults("blocked", ["headless", "headed"]), fromHeadless)
    assert.deepStrictEqual(modesUnderDefaults("captcha", ["headless", "headed"]), fromHeadless)
    assert.deepStrictEqual(
      modesUnderDefaults("challenge", ["headless", "headed"]),
      ["headless", "headed", "headed", "headed", "headed", "headed"]
    )
    // Where auto escalates no further than headless, a new Session follows another there.
    assert.deepStrictEqual(
      modesUnderDefaults("blocked", ["http", "headless"]),
      ["http", "http", "headless", "headless", "headless", "headless"]
    )
  })

  it("takes new exits after an error page or a timeout up to the default limit, and ends an empty page well short of it", () => {
    assert.deepStrictEqual(
      modesUnderDefaults("error", ["http", "headless", "headed"]),
      ["http", "http", "headless", "headless", "headless", "headless"]
    )
    assert.deepStrictEqual(modesUnderDefaults("timeout", ["headless", "headed"]), Array(6).fill("headless"))
    assert.deepStrictEqual(modesUnderDefaults("empty", ["http", "headless", "headed"]), [
      "http",
      "headless",
      "headless"
    ])
  })
})
