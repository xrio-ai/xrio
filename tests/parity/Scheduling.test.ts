// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { concurrentTestsForVariant } from "./Scheduling.ts"

describe("Parity scheduling", () => {
  it("keeps ASan tests sequential inside each file", () => {
    assert.isFalse(concurrentTestsForVariant("asan"))
  })

  it("keeps the other browser variants concurrent", () => {
    assert.isTrue(concurrentTestsForVariant("release"))
    assert.isTrue(concurrentTestsForVariant("dcheck"))
    assert.isTrue(concurrentTestsForVariant(undefined))
  })
})
