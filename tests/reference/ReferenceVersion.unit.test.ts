// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect } from "effect"
import { asVersion, comparable, parseReferences, references } from "./ReferenceVersion.ts"

describe("parseReferences", () => {
  it.effect("reads each line's two versions, leaving out comments and blank lines", () =>
    Effect.gen(function*() {
      const known = yield* parseReferences("# Evidence\n\n1.2.3.5 1.2.3.4\n  # More\n2.0.0.1\t2.0.0.0\n")
      assert.deepStrictEqual([...known], [["1.2.3.5", "1.2.3.4"], ["2.0.0.1", "2.0.0.0"]])
    }))

  it.effect("fails a malformed line, a line for a version itself and a second line for one version", () =>
    Effect.gen(function*() {
      for (
        const [text, why] of [
          ["1.2.3.6 1.2.3.3\n1.2.3.5\n", "line 2: write a Chromium version and a Chrome for Testing version"],
          ["1.2.3.5 1.2.3.4 1.2.3.3\n", "line 1: write a Chromium version and a Chrome for Testing version"],
          ["1.2.3.5 latest\n", "line 1: write a Chromium version and a Chrome for Testing version"],
          ["1.2.3.5 1.2.3.4 # a comment\n", "line 1: write a Chromium version and a Chrome for Testing version"],
          ["1.2.3.5 1.2.3.5\n", "line 1: a version needs no line for itself"],
          ["1.2.3.5 1.2.3.4\n1.2.3.5 1.2.3.3\n", "line 2: a second line for 1.2.3.5"]
        ] as const
      ) {
        const error = yield* Effect.flip(parseReferences(text))
        assert.include(error.message, why, text)
      }
    }))
})

layer(NodeServices.layer)("the repository's record", (it) => {
  it.effect("reads", () => Effect.asVoid(references()))
})

describe("comparable", () => {
  it("takes the same version, or the one the record gives for Xrio Browser's, and no other", () => {
    const known = new Map([["1.2.3.5", "1.2.3.4"]])
    assert.isTrue(comparable(new Map(), "1.2.3.5", "1.2.3.5"))
    assert.isTrue(comparable(known, "1.2.3.5", "1.2.3.5"))
    assert.isTrue(comparable(known, "1.2.3.5", "1.2.3.4"))
    assert.isFalse(comparable(new Map(), "1.2.3.5", "1.2.3.4"))
    assert.isFalse(comparable(known, "1.2.3.6", "1.2.3.4"))
    assert.isFalse(comparable(known, "1.2.3.5", "1.2.3.3"))
    // The record gives a reference for Xrio Browser's version, not the other way round.
    assert.isFalse(comparable(known, "1.2.3.4", "1.2.3.5"))
  })
})

describe("asVersion", () => {
  it("puts the version for the reference's wherever a string holds it whole, at any depth", () => {
    assert.deepStrictEqual(
      asVersion(
        { full: "1.2.3.4", header: [`"Chromium";v="1.2.3.4", "Not.A/Brand";v="8.0.0.0"`], at: 3, none: null },
        "1.2.3.4",
        "1.2.3.5"
      ),
      { full: "1.2.3.5", header: [`"Chromium";v="1.2.3.5", "Not.A/Brand";v="8.0.0.0"`], at: 3, none: null }
    )
  })

  it("leaves a longer number that holds it, and every value when the versions are the same", () => {
    assert.deepStrictEqual(
      asVersion(["11.2.3.4", "1.2.3.45", "1.2.3.4.5", "0.1.2.3.4", "1.2.3.4."], "1.2.3.4", "1.2.3.5"),
      ["11.2.3.4", "1.2.3.45", "1.2.3.4.5", "0.1.2.3.4", "1.2.3.5."]
    )
    const value = { full: "1.2.3.4" }
    assert.strictEqual(asVersion(value, "1.2.3.4", "1.2.3.4"), value)
  })
})
