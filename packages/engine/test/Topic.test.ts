// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { SearchLanguage } from "xrio-contract"
import { bing } from "../src/search/Bing.ts"
import {
  degradationOf,
  inOtherScripts,
  type JudgedResult,
  normalized,
  queryWords,
  sameQuery,
  scriptsOf,
  topicOf,
  wordsHeld
} from "../src/search/Topic.ts"

/** The words of `query`'s topic as Bing's operators leave it, sorted. */
const topicWords = (query: string) => [...queryWords(topicOf(query, bing.operators))].toSorted()

/** Whether `texts` hold a word of `words`. */
const holdsAWord = (words: ReadonlySet<string>, texts: ReadonlyArray<string | undefined>) =>
  wordsHeld(words, texts).size > 0

/** `count` results about night trains. */
const onTopic = (count: number): Array<JudgedResult> =>
  Array.from({ length: count }, (_, index) => ({
    title: `Night trains of line ${index + 1}`,
    url: `https://example.com/lines/${index + 1}`
  }))

/** `count` results about garden furniture, which holds no word of the queries below. */
const elsewhere = (count: number): Array<JudgedResult> =>
  Array.from({ length: count }, (_, index) => ({
    title: `Garden furniture ${index + 1}`,
    url: `https://example.net/garden/${index + 1}`,
    snippet: "Chairs and tables."
  }))

/** `count` results about night trains, each titled in another script than the query's. */
const decoys = (count: number): Array<JudgedResult> =>
  Array.from({ length: count }, (_, index) => ({
    title: `Ночные поезда ${index}`,
    url: `https://example.org/night-trains/${index}`
  }))

/** `count` results whose titles hold no word of the query, each with `part` in place of its own. */
const holding = (count: number, part: Partial<JudgedResult>): Array<JudgedResult> =>
  Array.from({ length: count }, (_, index) => ({
    title: `Timetables ${index + 1}`,
    url: `https://example.org/${index + 1}`,
    ...part
  }))

const language = Schema.decodeSync(SearchLanguage)

/**
 * Why `results` of the first page of `query`, for a Search that wants ten,
 * are degraded, each one returned, or the first as many as it wants.
 */
const judged = (results: ReadonlyArray<JudgedResult>, query = "night trains", options: {
  readonly page?: number
  readonly wanted?: number
  readonly language?: string
} = {}) => {
  const wanted = options.wanted ?? 10
  return degradationOf(
    {
      query,
      page: options.page ?? 0,
      ...(options.language === undefined ? {} : { language: language(options.language) })
    },
    results.slice(0, wanted),
    wanted
  )
}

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

  it.prop("finds a word of a query in a text that holds the query between spaces", [Schema.String], ([query]) => {
    const words = queryWords(query)
    if (words.size > 0) assert.isTrue(holdsAWord(words, [`before ${query} after`]))
  })

  it("finds a query's word as a word of a text, or with a short ending, and not inside another word", () => {
    const words = queryWords("night trains")
    assert.isTrue(holdsAWord(words, [undefined, "Sleeper train timetables"]))
    assert.isTrue(holdsAWord(words, ["example.org/sleeper-trains"]))
    assert.isFalse(holdsAWord(words, ["Overnight", undefined]))
    assert.isFalse(holdsAWord(queryWords("cat adoption"), ["Electrical catalogue", "All categories"]))
    assert.isTrue(holdsAWord(queryWords("cat adoption"), ["Cats near you"]))
    // An ending of digits is no ending.
    assert.isFalse(holdsAWord(queryWords("RFC 9110"), ["RFC12 summary"]))
    assert.isFalse(holdsAWord(queryWords("2024"), ["Model 202400"]))
    assert.isTrue(holdsAWord(queryWords("2024"), ["The 2024 season"]))
    assert.isFalse(holdsAWord(new Set(), ["night trains"]))
    // A word of a script that joins its words is found inside a text's own.
    assert.isTrue(holdsAWord(queryWords("東京"), ["東京都の天気"]))
  })

  it("tells a text mostly in another script than the query's and its language's", () => {
    const latin = scriptsOf("night trains 2026")
    assert.isDefined(latin)
    if (latin === undefined) return
    assert.isTrue(inOtherScripts(latin, "Ночные поезда"))
    assert.isFalse(inOtherScripts(latin, "Night trains: Ночные"))
    assert.isFalse(inOtherScripts(latin, "2026"))
    // Chinese and Japanese scripts are one, since a Japanese text mixes them,
    // and the prolonged sound mark is kana's.
    const japanese = scriptsOf("コーヒー")
    assert.isDefined(japanese)
    if (japanese === undefined) return
    assert.isFalse(inOtherScripts(japanese, "東京のコーヒー"))
    assert.isTrue(inOtherScripts(japanese, "Мебель для сада"))
    // A language asked for adds its scripts.
    const asked = scriptsOf("sakura", language("ja"))
    assert.isDefined(asked)
    if (asked === undefined) return
    assert.isFalse(inOtherScripts(asked, "桜の名所"))
    // A query of no letter, or of a script not told apart, judges no text.
    assert.isUndefined(scriptsOf("2026"))
    assert.isUndefined(scriptsOf("ᐃᓄᒃᑎᑐᑦ"))
  })

  it("reads a query's topic without the operators its backend reads", () => {
    // A filter says which pages answer, not what they are about.
    assert.deepStrictEqual(topicWords("site:amtrak.com schedules"), ["schedules"])
    assert.deepStrictEqual(topicWords("Site:Amtrak.com FILETYPE:pdf rail map"), ["map", "rail"])
    // A word the query excludes is none of its topic.
    assert.deepStrictEqual(topicWords("night trains -cheap"), ["night", "trains"])
    // An operator that names text counts as its value.
    assert.deepStrictEqual(topicWords("intitle:night trains"), ["night", "trains"])
    assert.deepStrictEqual(topicWords("inbody:sleeper inanchor:berths"), ["berths", "sleeper"])
    // Any other `name:value` is a word as written, a time or a title.
    assert.strictEqual(topicOf("10:30 train", bing.operators), "10:30 train")
    assert.deepStrictEqual(topicWords("10:30 train"), [...queryWords("10:30 train")].toSorted())
    assert.deepStrictEqual(topicWords("re:zero anime"), ["anime", "re:zero"])
    // A backend that reads no operators judges every word.
    assert.strictEqual(topicOf("site:amtrak.com schedules", undefined), "site:amtrak.com schedules")
  })

  it("reads a query the page writes in another case or spacing as the same query", () => {
    assert.isTrue(sameQuery("night trains", "  Night   TRAINS "))
    assert.isTrue(sameQuery("ｎｉｇｈｔ", "night"))
    assert.isFalse(sameQuery("night trains", "night"))
  })
})

describe("Judging the results a page adds", () => {
  it("finds results about the query not degraded", () => {
    assert.isUndefined(judged(onTopic(10)))
  })

  it("finds a query with no word to judge its results by degraded", () => {
    for (const query of ["who is it", "the who", "uk tv", "!!"]) {
      assert.strictEqual(judged(onTopic(10), query), "nothingToJudge")
    }
  })

  it("finds a first page that adds fewer than five results, or than the Search wants, thin", () => {
    assert.strictEqual(judged(onTopic(4)), "thin")
    assert.isUndefined(judged(onTopic(5)))
    assert.isUndefined(judged(onTopic(3), "night trains", { wanted: 3 }))
    assert.isUndefined(judged(onTopic(4), "night trains", { page: 1 }))
  })

  it("finds results whose titles are mostly in another script than the query and its language decoys", () => {
    assert.strictEqual(judged([...decoys(6), ...onTopic(4)]), "decoys")
    // Half is not most.
    assert.isUndefined(judged([...decoys(5), ...onTopic(5)]))
    // A query in that script reads them as its own.
    assert.isUndefined(judged(decoys(10), "ночные поезда"))
    // A Japanese query's prolonged sound mark keeps the check.
    const furniture = Array.from({ length: 5 }, (_, index) => ({
      title: `Мебель для сада ${index}`,
      url: `https://example.net/${index}`,
      snippet: "コーヒー"
    }))
    assert.strictEqual(judged(furniture, "コーヒー"), "decoys")
    // Titles in the language asked for are no decoys.
    const blossoms = Array.from({ length: 5 }, (_, index) => ({
      title: `桜の名所 ${index}`,
      url: `https://example.jp/sakura/${index}`
    }))
    assert.isUndefined(judged(blossoms, "sakura", { language: "ja" }))
  })

  it("finds results under half of which hold a word of the query off topic", () => {
    assert.strictEqual(judged([...onTopic(4), ...elsewhere(6)]), "offTopic")
    // Half is enough.
    assert.isUndefined(judged([...onTopic(5), ...elsewhere(5)]))
    // The one result a Search that wants one would return.
    assert.strictEqual(judged([...elsewhere(1), ...onTopic(9)], "night trains", { wanted: 1 }), "offTopic")
  })

  it("finds results among which half of the query's words or fewer appear off topic", () => {
    const skincare = Array.from({ length: 10 }, (_, index) => ({
      title: `Night cream ${index + 1}`,
      url: `https://example.net/skincare/${index + 1}`
    }))
    assert.strictEqual(judged(skincare), "offTopic")
    // Every result need not hold every word: together they hold more than half.
    const mixed = Array.from({ length: 10 }, (_, index) => ({
      title: index % 2 === 0 ? `Night departures ${index}` : `Sleeper trains ${index}`,
      url: `https://example.org/${index}`
    }))
    assert.isUndefined(judged(mixed))
    // Only the results the Search returns count: one past what it wants stands for none of them.
    assert.strictEqual(judged([...skincare.slice(0, 3), ...onTopic(1)], "night trains", { wanted: 3 }), "offTopic")
  })

  it("never counts the scheme every URL shares, nor a word inside another or with digits after it", () => {
    assert.strictEqual(judged(elsewhere(5), "HTTPS certificate renewal"), "offTopic")
    const displayed = elsewhere(5).map((result) => ({ ...result, displayedUrl: `https://example.net › garden` }))
    assert.strictEqual(judged(displayed, "HTTPS certificate renewal"), "offTopic")
    // A query of one word, which every displayed URL's scheme would hold.
    assert.strictEqual(judged(displayed, "HTTPS"), "offTopic")
    const numbered = Array.from({ length: 5 }, (_, index) => ({
      title: `RFC${index + 12} summary`,
      url: `https://example.net/${index}`
    }))
    assert.strictEqual(judged(numbered, "RFC 9110"), "offTopic")
    const catalogues = Array.from({ length: 5 }, (_, index) => ({
      title: `Electrical catalogue ${index}`,
      url: `https://example.net/categories/${index}`
    }))
    assert.strictEqual(judged(catalogues, "cat adoption"), "offTopic")
    // A word made only of digits is that word alone, whichever side holds it.
    const models = ["A", "B", "C", "D", "E"].map((letter, index) => ({
      title: `Garden chair 2024${letter}`,
      url: `https://example.net/${index}`
    }))
    assert.strictEqual(judged(models, "2024"), "offTopic")
    const years = Array.from({ length: 5 }, (_, index) => ({
      title: `Garden chairs of 2024, ${index}`,
      url: `https://example.net/${index}`
    }))
    assert.strictEqual(judged(years, "2024A"), "offTopic")
    assert.isUndefined(judged(years, "2024"))
  })

  it("judges a destination by its host, path and query, and a displayed URL, never their fragments", () => {
    // A fragment the page links to, such as a text fragment, says nothing of what the destination is.
    const fragments = holding(5, {}).map((result) => ({ ...result, url: `${result.url}#:~:text=night%20trains` }))
    assert.strictEqual(judged(fragments), "offTopic")
    // Nor where the page displays it.
    const displayed = fragments.map((result) => ({ ...result, displayedUrl: result.url }))
    assert.strictEqual(judged(displayed), "offTopic")
    const searched = holding(5, {}).map((result) => ({ ...result, url: `${result.url}?q=night+trains#top` }))
    assert.isUndefined(judged(searched))
    const pathed = holding(5, { url: "https://example.org/night-trains/#garden" })
    assert.isUndefined(judged(pathed))
  })

  it("finds a word of the query in a result's snippet, its displayed URL or its destination, decoded", () => {
    for (
      const part of [
        { snippet: "Every night train of the week." },
        { displayedUrl: "https://example.org › night-trains" },
        { url: "https://example.org/night/sleeper-trains" }
      ]
    ) {
      assert.isUndefined(judged(holding(5, part)))
    }
    const encoded = "https://example.org/%E5%A4%9C%E8%A1%8C%E5%88%97%E8%BB%8A"
    for (const url of [encoded, `${encoded}?label=%E9`, `${encoded}/100%`]) {
      assert.isUndefined(judged(holding(5, { title: "時刻表", url }), "夜行列車"))
    }
  })

  it("judges a query in a script that writes words in one or two characters by those words", () => {
    const tokyo = Array.from({ length: 5 }, (_, index) => ({
      title: `東京の天気 ${index}`,
      url: `https://example.jp/${index}`
    }))
    assert.isUndefined(judged(tokyo, "東京 天気"))
    assert.strictEqual(judged(tokyo, "大阪 地図"), "offTopic")
  })
})
