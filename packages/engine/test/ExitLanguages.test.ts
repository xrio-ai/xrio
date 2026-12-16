// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect } from "effect"
import { TestClock } from "effect/testing"
import * as ExitLanguages from "../src/ExitLanguages.ts"

const german = ["de-DE", "de", "en-US", "en"]
const french = ["fr-FR", "fr", "en-US", "en"]

/**
 * A check of the exit that learns what each of `answers` gives in turn, the
 * last for every check after, each once the test lets it end; with how many
 * checks began.
 */
const gatedChecks = Effect.fn("gatedChecks")(function*(answers: ReadonlyArray<ExitLanguages.Learned>) {
  const gates: Array<Deferred.Deferred<void>> = []
  let began = 0
  const learn = Effect.gen(function*() {
    const gate = yield* Deferred.make<void>()
    gates.push(gate)
    const answer = answers[Math.min(began, answers.length - 1)] ?? { _tag: "Unlearned" as const }
    began++
    yield* Deferred.await(gate)
    return answer
  })
  // Lets the check begun `index`th end, then lets its fiber run to its end.
  const end = (index: number) =>
    Effect.flatMap(
      Effect.sync(() => gates[index]),
      (gate) =>
        gate === undefined
          ? Effect.die("no such check")
          : Effect.andThen(Deferred.succeed(gate, undefined), Effect.yieldNow)
    )
  return { learn, end, began: () => began }
})

describe("ExitLanguages", () => {
  it.effect("gives no languages before the first check has learned them, and starts it without waiting for it", () =>
    Effect.scoped(Effect.gen(function*() {
      const checks = yield* gatedChecks([{ _tag: "Learned", languages: german }])
      const languages = yield* ExitLanguages.make(checks.learn)
      assert.isUndefined(yield* languages.current)
      assert.isUndefined(yield* languages.current)
      // One check at a time, though two Searches asked.
      assert.strictEqual(checks.began(), 1)
      yield* checks.end(0)
      assert.deepStrictEqual(yield* languages.current, german)
      assert.strictEqual(checks.began(), 1)
    })))

  it.effect("checks again once what it learned is old, giving that meanwhile", () =>
    Effect.scoped(Effect.gen(function*() {
      const checks = yield* gatedChecks([{ _tag: "Learned", languages: german }, {
        _tag: "Learned",
        languages: french
      }])
      const languages = yield* ExitLanguages.make(checks.learn)
      yield* languages.current
      yield* checks.end(0)
      yield* TestClock.adjust(ExitLanguages.maxAgeMs - 1)
      assert.deepStrictEqual(yield* languages.current, german)
      assert.strictEqual(checks.began(), 1)
      yield* TestClock.adjust(1)
      assert.deepStrictEqual(yield* languages.current, german)
      assert.strictEqual(checks.began(), 2)
      yield* checks.end(1)
      assert.deepStrictEqual(yield* languages.current, french)
    })))

  it.effect("checks again when asked, as after a network error, and keeps what it learned when a check learns nothing", () =>
    Effect.scoped(Effect.gen(function*() {
      const checks = yield* gatedChecks([{ _tag: "Learned", languages: german }, { _tag: "Unlearned" }])
      const languages = yield* ExitLanguages.make(checks.learn)
      yield* languages.current
      yield* checks.end(0)
      yield* languages.recheck
      assert.strictEqual(checks.began(), 2)
      yield* checks.end(1)
      assert.deepStrictEqual(yield* languages.current, german)
      assert.strictEqual(checks.began(), 2)
    })))

  it.effect("checks again at the next Search after a first check that learned nothing", () =>
    Effect.scoped(Effect.gen(function*() {
      const checks = yield* gatedChecks([{ _tag: "Unlearned" }, { _tag: "Learned", languages: german }])
      const languages = yield* ExitLanguages.make(checks.learn)
      yield* languages.current
      yield* checks.end(0)
      assert.isUndefined(yield* languages.current)
      assert.strictEqual(checks.began(), 2)
      yield* checks.end(1)
      assert.deepStrictEqual(yield* languages.current, german)
    })))
})
