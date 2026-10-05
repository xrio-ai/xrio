// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import type { Page } from "@xrio/driver"
import { Effect } from "effect"

/** Runs an owned test fixture's expression; production does not evaluate page scripts. */
export const evaluate = Effect.fn("Stealth.evaluate")(function*(page: Page.Page, expression: string) {
  const evaluation = yield* page.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  const value: unknown = evaluation.result.value
  return value
})
