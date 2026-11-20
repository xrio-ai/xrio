// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { RetryRules } from "@xrio/contract"
import * as NextAction from "../src/NextAction.ts"

const defaults = new RetryRules({})

const throughProxy = (attemptsLeft: number, pageCanWait = true): NextAction.Situation => ({
  pageCanWait,
  direct: false,
  attemptsLeft
})

describe("NextAction.next", () => {
  it("takes each Verdict's actions in order, passing over those taken and those that cannot run", () => {
    const situation = throughProxy(3)
    assert.strictEqual(NextAction.next(defaults, "challenge", new Set(), situation), "wait")
    // `escalate` comes next, but there is no Mode to escalate to yet.
    assert.strictEqual(NextAction.next(defaults, "challenge", new Set(["wait"]), situation), "new-session")
    assert.strictEqual(NextAction.next(defaults, "blocked", new Set(["wait"]), situation), "new-session")
    assert.strictEqual(NextAction.next(defaults, "captcha", new Set(["wait"]), situation), "new-session")
    assert.strictEqual(NextAction.next(defaults, "error", new Set(), situation), "new-exit")
    assert.strictEqual(NextAction.next(defaults, "timeout", new Set(), situation), "new-exit")
  })

  it("ends with an ok page, and with an empty one while no Mode can be escalated to", () => {
    assert.isUndefined(NextAction.next(defaults, "ok", new Set(), throughProxy(3)))
    assert.isUndefined(NextAction.next(defaults, "empty", new Set(), throughProxy(3)))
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
    const direct: NextAction.Situation = { pageCanWait: false, direct: true, attemptsLeft: 3 }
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
})
