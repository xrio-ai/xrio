// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { hostShortfall } from "./Sessions.ts"

describe("the host the acceptance fixtures need", () => {
  it("is at least 10 processors and memory bucket 16, as the browser reports them", () => {
    assert.isUndefined(hostShortfall(10, 16))
    assert.isUndefined(hostShortfall(32, 32))
  })

  it.each<readonly [string, number, number, string]>([
    ["too few processors", 8, 32, "this one has 8 processors and memory bucket 32"],
    ["too small a memory bucket", 16, 8, "this one has 16 processors and memory bucket 8"],
    ["both", 4, 8, "this one has 4 processors and memory bucket 8"]
  ])("is not met with %s, and says what the host has", (_, processors, bucket, has) => {
    const shortfall = hostShortfall(processors, bucket)
    assert.include(shortfall, "at least 10 processors and memory bucket 16")
    assert.include(shortfall, has)
  })
})
