// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { countryCased } from "../src/RequestFlags.ts"

describe("the flags every command that sends a request reads alike", () => {
  it("puts a country code's ASCII letters in upper case, and leaves a value of any other length as it is, unread", () => {
    assert.strictEqual(countryCased("us"), "US")
    assert.strictEqual(countryCased("ß"), "ß")
    assert.strictEqual(countryCased("sß"), "Sß")
    // Far longer than a code: the decoder refuses it whatever its case, so it is not read through first.
    const long = "a".repeat(131_000)
    assert.strictEqual(countryCased(long), long)
    assert.strictEqual(countryCased("usa"), "usa")
  })
})
