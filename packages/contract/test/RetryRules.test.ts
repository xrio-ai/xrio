// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import { errorRuleByDefault, FetchRequest, HttpUrl, RetryRules } from "../src/index.ts"

const decode = Schema.decodeUnknownEffect(FetchRequest)

const defaults: Readonly<Record<string, unknown>> = {
  maxAttempts: 6,
  waitMs: 15_000,
  challenge: ["wait", "escalate", "new-session"],
  blocked: ["wait", "new-session", "escalate", "switch-source"],
  captcha: ["wait", "new-session", "escalate"],
  empty: ["escalate", "wait", "new-session"],
  timeout: ["new-exit"]
}

/** The rules' values, field by field. */
const valuesOf = (rules: RetryRules) =>
  Object.fromEntries(Object.keys(defaults).map((key) => [key, Reflect.get(rules, key)]))

describe("RetryRules", () => {
  it.effect("fills in every default when a request names none", () =>
    Effect.gen(function*() {
      const request = yield* decode({ url: "https://example.com/" })
      assert.deepStrictEqual(valuesOf(request.retryRules), defaults)
    }))

  it("fills in the same defaults when constructed in code", () => {
    const request = new FetchRequest({ url: Schema.decodeSync(HttpUrl)("https://example.com/") })
    assert.deepStrictEqual(valuesOf(request.retryRules), defaults)
    assert.deepStrictEqual(valuesOf(new RetryRules({})), defaults)
  })

  it.effect("replaces the rules and limits a request gives, and keeps the defaults of the others", () =>
    Effect.gen(function*() {
      const request = yield* decode({
        url: "https://example.com/",
        retryRules: { maxAttempts: 2, blocked: ["new-session"], empty: ["wait"], error: [] }
      })
      assert.deepStrictEqual(valuesOf(request.retryRules), {
        ...defaults,
        maxAttempts: 2,
        blocked: ["new-session"],
        empty: ["wait"]
      })
      assert.deepStrictEqual(request.retryRules.error, [])
    }))

  it.effect.each([0, 15_000, 300_000])(
    "keeps a wait on a drawn CAPTCHA of %d, and the other waits' default",
    (ms) =>
      Effect.gen(function*() {
        const request = yield* decode({ url: "https://example.com/", retryRules: { drawnCaptchaWaitMs: ms } })
        assert.deepStrictEqual(valuesOf(request.retryRules), defaults)
        assert.strictEqual(request.retryRules.drawnCaptchaWaitMs, ms)
        const sent = yield* Schema.encodeEffect(FetchRequest)(request)
        assert.strictEqual(sent.retryRules?.drawnCaptchaWaitMs, ms)
      })
  )

  // An Engine of a release before the setting refuses a field it does not know, so a request that leaves it out,
  // as the command line's own does, is sent without it, and the Engine applies its default.
  it.effect("leaves the wait on a drawn CAPTCHA out of a request that leaves it out, decoded and sent", () =>
    Effect.gen(function*() {
      const request = yield* decode({ url: "https://example.com/" })
      assert.notProperty(request.retryRules, "drawnCaptchaWaitMs")
      assert.notProperty(new RetryRules({}), "drawnCaptchaWaitMs")
      const sent = yield* Schema.encodeEffect(FetchRequest)(request)
      assert.sameMembers(Object.keys(sent.retryRules ?? {}), Object.keys(defaults))
    }))

  // The Engine reads the rule it applies to an `error` page a request gives no rule for by Mode, and follows a rule
  // given as it orders, so a request that leaves it out, as the command line's own does, is sent without it.
  it.effect("leaves the error rule out of a request that leaves it out, decoded and sent, and keeps one given", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(errorRuleByDefault, ["new-exit", "escalate"])
      const request = yield* decode({ url: "https://example.com/" })
      assert.notProperty(request.retryRules, "error")
      assert.notProperty(new RetryRules({}), "error")
      const sent = yield* Schema.encodeEffect(FetchRequest)(request)
      assert.notProperty(sent.retryRules ?? {}, "error")
      const given = yield* decode({ url: "https://example.com/", retryRules: { error: ["new-exit", "escalate"] } })
      assert.deepStrictEqual(given.retryRules.error, ["new-exit", "escalate"])
      const sentGiven = yield* Schema.encodeEffect(FetchRequest)(given)
      assert.deepStrictEqual(sentGiven.retryRules?.error, ["new-exit", "escalate"])
    }))

  it.effect.each([
    ["no attempt", { maxAttempts: 0 }],
    ["more than ten attempts", { maxAttempts: 11 }],
    ["a fractional attempt limit", { maxAttempts: 2.5 }],
    ["a negative wait", { waitMs: -1 }],
    ["a wait above five minutes", { waitMs: 300_001 }],
    ["a negative wait on a drawn CAPTCHA", { drawnCaptchaWaitMs: -1 }],
    ["a wait on a drawn CAPTCHA above five minutes", { drawnCaptchaWaitMs: 300_001 }],
    ["a fractional wait on a drawn CAPTCHA", { drawnCaptchaWaitMs: 7_999.5 }],
    ["an unknown action", { blocked: ["solve"] }],
    ["an action given twice", { challenge: ["wait", "wait"] }],
    ["a wait after a page that failed", { error: ["wait"] }],
    ["a wait after a page that did not answer", { timeout: ["wait", "new-exit"] }],
    ["a Verdict with no rule", { ok: ["new-session"] }]
  ])("rejects %s", ([, retryRules]) =>
    Effect.gen(function*() {
      const exit = yield* Effect.exit(
        Schema.decodeUnknownEffect(FetchRequest, { onExcessProperty: "error" })({
          url: "https://example.com/",
          retryRules
        })
      )
      assert.isTrue(Exit.isFailure(exit))
    }))
})
