// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import { readFileSync } from "node:fs"
import { asVersion, parseReferences, versions, versionsFor } from "./ReferenceVersion.ts"

/** The blanks a line may have around and between its versions, and how it ends. */
const Blanks = Schema.Literals(["", " ", "\t", "  \t "])
const Layout = Schema.Struct({ before: Blanks, between: Schema.Literals([" ", "\t", " \t  "]), after: Blanks })
const Patch = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 400 }))
/** A line of a record: the patch numbers of its two versions, laid out, ending in a carriage return or not. */
const Entry = Schema.Struct({ chromium: Patch, chromeForTesting: Patch, layout: Layout, crlf: Schema.Boolean })
const at = (patch: number) => `159.0.8154.${patch}`

/**
 * A record of `entries`, each kept only where it names two versions and its
 * Chromium version has no line before it, with a comment and a blank line
 * before each, and the lines it gives.
 */
const recordOf = (entries: ReadonlyArray<typeof Entry.Type>) => {
  const kept = new Map<string, string>()
  const lines: Array<string> = []
  for (const { chromium, chromeForTesting, layout, crlf } of entries) {
    if (chromium === chromeForTesting || kept.has(at(chromium))) continue
    kept.set(at(chromium), at(chromeForTesting))
    const end = crlf ? "\r" : ""
    lines.push(
      `${layout.before}# Evidence for ${at(chromium)}${end}`,
      end,
      `${layout.before}${at(chromium)}${layout.between}${at(chromeForTesting)}${layout.after}${end}`
    )
  }
  return { text: `${lines.join("\n")}\n`, lines, kept }
}

/** Lines no record may hold, each with blanks and a carriage return as a line may have them. */
const Malformed = Schema.Literals([
  "159.0.8154.113",
  "159.0.8154.113 159.0.8154.112 159.0.8154.111",
  "159.0.8154.113 latest",
  "159.0.8154.113 159.0.8154.112 # a comment",
  "159.0.8154.113 159.0.08154.112",
  "v159.0.8154.113 159.0.8154.112",
  "159.0.8154 159.0.8154.112",
  "159.0.8154.113,159.0.8154.112"
])

describe("parseReferences", () => {
  it.prop(
    "reads each line's two versions, whatever its blanks and line ending, leaving out comments and blank lines",
    [Schema.Array(Entry)],
    ([entries]) => {
      const { text, kept } = recordOf(entries)
      assert.deepStrictEqual(Effect.runSync(parseReferences(text)), kept)
    }
  )

  it.prop(
    "fails a record with a malformed line wherever it stands, naming the line",
    [Schema.Array(Entry), Malformed, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })), Layout],
    ([entries, malformed, place, layout]) => {
      const { lines } = recordOf(entries)
      const index = place % (lines.length + 1)
      const text = [...lines.slice(0, index), `${layout.before}${malformed}${layout.after}\r`, ...lines.slice(index)]
        .join("\n")
      const exit = Effect.runSyncExit(Effect.flip(parseReferences(text)))
      assert.isTrue(Exit.isSuccess(exit), text)
      if (Exit.isSuccess(exit)) {
        assert.include(
          exit.value.message,
          `line ${index + 1}: write a Chromium version and a Chrome for Testing version`
        )
      }
    }
  )

  it.effect("fails a line for a version itself and a second line for one version", () =>
    Effect.gen(function*() {
      for (
        const [text, why] of [
          ["1.2.3.5 1.2.3.5\n", "line 1: a version needs no line for itself"],
          ["1.2.3.5 1.2.3.4\n1.2.3.5 1.2.3.3\n", "line 2: a second line for 1.2.3.5"]
        ] as const
      ) {
        const error = yield* Effect.flip(parseReferences(text))
        assert.include(error.message, why, text)
      }
    }))
})

describe("versionsFor", () => {
  it("takes the record's reference for the pinned version, or the pinned version itself", () => {
    const known = new Map([["1.2.3.5", "1.2.3.4"]])
    assert.deepStrictEqual(versionsFor(known, "1.2.3.5"), { xrio: "1.2.3.5", reference: "1.2.3.4" })
    assert.deepStrictEqual(versionsFor(known, "1.2.3.6"), { xrio: "1.2.3.6", reference: "1.2.3.6" })
    assert.deepStrictEqual(versionsFor(new Map(), "1.2.3.5"), { xrio: "1.2.3.5", reference: "1.2.3.5" })
  })
})

layer(NodeServices.layer)("the repository's pin and record", (it) => {
  it.effect("give Xrio Browser the pinned version", () =>
    Effect.gen(function*() {
      const pinned = readFileSync(new URL("../../browser/chromium_version.txt", import.meta.url), "utf8").trim()
      assert.strictEqual((yield* versions()).xrio, pinned)
    }))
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
