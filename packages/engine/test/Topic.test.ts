// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { holdsAWord, inOtherScripts, normalized, queryWords, sameQuery, scriptsOf } from "../src/search/Topic.ts"

describe("A query's topic", () => {
  it("takes a query's words by word segmentation, normalized, without stop words and short words", () => {
    assert.deepStrictEqual([...queryWords("How to book NIGHT trains from Paris, 2026?")], [
      "book",
      "night",
      "trains",
      "paris",
      "2026"
    ])
    // A full-width form reads as its plain one.
    assert.deepStrictEqual([...queryWords("ＮＩＧＨＴ")], ["night"])
    // Words of one or two characters count in scripts that write words so.
    assert.includeMembers([...queryWords("東京 天気")], ["東京", "天気"])
    assert.deepStrictEqual([...queryWords("서울 날씨")], ["서울", "날씨"])
    assert.deepStrictEqual([...queryWords("москва погода")], ["москва", "погода"])
    // Nothing to judge by.
    assert.strictEqual(queryWords("the who").size, 0)
    assert.strictEqual(queryWords("uk tv").size, 0)
    assert.strictEqual(queryWords("").size, 0)
  })

  it.prop(
    "takes as words only stretches of the normalized query that are no stop words",
    [Schema.String],
    ([query]) => {
      for (const word of queryWords(query)) {
        assert.include(normalized(query), word)
        assert.notInclude(["the", "and", "with", "near"], word)
        assert.isFalse(/\s/u.test(word))
      }
    }
  )

  it.prop("finds each of a query's words in a text that holds the query", [Schema.String], ([query]) => {
    const words = queryWords(query)
    if (words.size > 0) assert.isTrue(holdsAWord(words, [`before ${query} after`]))
  })

  it("finds a word inside a longer one, in any of a result's texts, and none in a text that holds none", () => {
    const words = queryWords("night trains")
    assert.isTrue(holdsAWord(words, [undefined, "https://example.org/sleeper-trains"]))
    assert.isTrue(holdsAWord(words, ["Overnight", undefined]))
    assert.isFalse(holdsAWord(words, ["Garden furniture", undefined, "https://example.net/garden"]))
    assert.isFalse(holdsAWord(new Set(), ["night trains"]))
  })

  it("tells a text mostly in another script than the query's", () => {
    const latin = scriptsOf("night trains 2026")
    assert.isDefined(latin)
    if (latin === undefined) return
    assert.isTrue(inOtherScripts(latin, "Ночные поезда"))
    assert.isFalse(inOtherScripts(latin, "Night trains: Ночные"))
    assert.isFalse(inOtherScripts(latin, "2026"))
    // Chinese and Japanese scripts are one, since a Japanese text mixes them.
    const japanese = scriptsOf("東京")
    assert.isDefined(japanese)
    if (japanese === undefined) return
    assert.isFalse(inOtherScripts(japanese, "とうきょうの天気"))
    assert.isTrue(inOtherScripts(japanese, "Tokyo weather"))
    // A query of no letter, or of a script not told apart, judges no text.
    assert.isUndefined(scriptsOf("2026"))
    assert.isUndefined(scriptsOf("ᐃᓄᒃᑎᑐᑦ"))
  })

  it("reads a query the page writes in another case or spacing as the same query", () => {
    assert.isTrue(sameQuery("night trains", "  Night   TRAINS "))
    assert.isTrue(sameQuery("ｎｉｇｈｔ", "night"))
    assert.isFalse(sameQuery("night trains", "night"))
  })
})
