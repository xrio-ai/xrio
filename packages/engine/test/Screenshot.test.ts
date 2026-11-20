// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { screenshotTimeMs } from "@xrio/contract"
import * as Screenshot from "../src/Screenshot.ts"

describe("Screenshot.timeKept", () => {
  it("keeps the contract's time for the area asked for, at most half of the request's", () => {
    const cases = [
      [undefined, 60_000, 0],
      ["viewport", 60_000, screenshotTimeMs.viewport],
      ["page", 60_000, screenshotTimeMs.page],
      ["page", 24_000, screenshotTimeMs.page],
      ["page", 6_000, 3_000],
      ["viewport", 1_000, 500]
    ] as const
    for (const [area, timeoutMs, kept] of cases) {
      const request = area === undefined ? { timeoutMs } : { timeoutMs, screenshot: { area, whenBlocked: false } }
      assert.strictEqual(Screenshot.timeKept(request), kept, `${area} within ${timeoutMs} ms`)
    }
  })
})
