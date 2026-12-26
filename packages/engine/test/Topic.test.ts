// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { SearchLanguage } from "xrio-contract"
import {
  degradationOf,
  holdsQueryWords,
  inOtherScripts,
  isShortFullPage,
  isSpellingOf,
  type JudgedResult,
  normalized,
  type PageSigns,
  queryAnswered,
  querySaid,
  queryWords,
  sameQuery,
  scriptsOf,
  usesSyntax,
  wordsHeld
} from "../src/search/Topic.ts"

/** A letter of no stop word, each of which holds a vowel: a consonant or a digit. */
const PlainLetter = Schema.Literals("bcdfghjklmnpqrstvwxz0123456789".split(""))

/** A letter, in either case. */
const Letter = Schema.Literals("bcdfghjklmnpqrstvwxzBCDFGHJKLMNPQRSTVWXZ".split(""))

/** One to six words of such letters, each of one to eight, as their letters. */
const PlainWords = Schema.Array(Schema.Array(PlainLetter).check(Schema.isMinLength(1), Schema.isMaxLength(8))).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(6)
)

/** The words `letters` spell. */
const spelled = (letters: ReadonlyArray<ReadonlyArray<string>>) => letters.map((word) => word.join(""))

/** Where in a query a form of the syntax goes, taken modulo its length. */
const Place = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000 }))

/** `words` with `word` among them, at `place`. */
const withWord = (words: ReadonlyArray<string>, word: string, place: number) => {
  const at = place % (words.length + 1)
  return [...words.slice(0, at), word, ...words.slice(at)].join(" ")
}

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

/** What the search engine's full page shows beside its results. */
const fullPage: PageSigns = {
  hasNextPage: true,
  relatedSearches: ["sleeper trains"],
  redirected: false,
  rewritten: false
}

/**
 * Why `results` of the first page of `query`, for a Search that wants ten,
 * are degraded, each one returned, or the first as many as it wants, on a
 * page that shows `signs` beside them, by default neither a next page's
 * link nor related searches, and reached by no redirect.
 */
const judged = (results: ReadonlyArray<JudgedResult>, query = "night trains", options: {
  readonly page?: number
  readonly wanted?: number
  readonly language?: string
  readonly signs?: PageSigns
} = {}) => {
  const wanted = options.wanted ?? 10
  return degradationOf(
    {
      query,
      page: options.page ?? 0,
      ...(options.language === undefined ? {} : { language: language(options.language) })
    },
    results.slice(0, wanted),
    wanted,
    options.signs ?? { hasNextPage: false, relatedSearches: [], redirected: false, rewritten: false }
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

  it("reads a query that uses search syntax as such", () => {
    // A phrase, an excluded phrase, a group, alternatives and a filter.
    assert.isTrue(usesSyntax("\"curl --resolve\""))
    assert.isTrue(usesSyntax("schedules -\"garden chairs\""))
    assert.isTrue(usesSyntax("jaguar (site:example.com OR site:example.org)"))
    assert.isTrue(usesSyntax("rail schedules OR bus timetables"))
    assert.isTrue(usesSyntax("site:amtrak.com schedules"))
    // An operator by its form, whichever engine reads it and in any case,
    // and a word of that form that is no operator.
    assert.isTrue(usesSyntax("Site:Amtrak.com rail map"))
    assert.isTrue(usesSyntax("inurl:cats"))
    assert.isTrue(usesSyntax("re:zero anime"))
    // A full-width or typographic form, and a sign that leads a word.
    assert.isTrue(usesSyntax("night \uff2f\uff32 trains"))
    assert.isTrue(usesSyntax("\u201cnight trains\u201d"))
    assert.isTrue(usesSyntax("night trains +sleeper"))
    // Digits before a colon, a colon with nothing after it, a hyphen inside
    // a word, a sign that leads no word, and the connectors in lowercase
    // are plain.
    assert.isFalse(usesSyntax("10:30 train"))
    assert.isFalse(usesSyntax("note: trains"))
    assert.isFalse(usesSyntax("rail-map"))
    assert.isFalse(usesSyntax("covid - 19"))
    assert.isFalse(usesSyntax("night trains -"))
    assert.isFalse(usesSyntax("rock and roll or not"))
    assert.isFalse(usesSyntax("night trains"))
  })

  it.prop("reads a query made only of words as plain", [PlainWords], ([letters]) => {
    assert.isFalse(usesSyntax(spelled(letters).join(" ")))
  })

  it.prop(
    "takes as a plain query's words exactly its words of three or more characters",
    [PlainWords],
    ([letters]) => {
      const words = spelled(letters)
      assert.deepStrictEqual(
        [...queryWords(words.join(" "))].toSorted(),
        [...new Set(words.filter((word) => word.length >= 3))].toSorted()
      )
    }
  )

  it.prop(
    "reads a quote, a parenthesis, | or & anywhere in a query as syntax",
    [PlainWords, Schema.Literals(["\"", "\u201c", "\u201d", "\u201e", "(", ")", "|", "&"]), Place],
    ([letters, mark, place]) => {
      const query = spelled(letters).join(" ")
      const at = place % (query.length + 1)
      assert.isTrue(usesSyntax(`${query.slice(0, at)}${mark}${query.slice(at)}`))
    }
  )

  it.prop(
    "reads OR, AND or NOT as a word anywhere in a query as syntax",
    [PlainWords, Schema.Literals(["OR", "AND", "NOT"]), Place],
    ([letters, connector, place]) => {
      assert.isTrue(usesSyntax(withWord(spelled(letters), connector, place)))
    }
  )

  it.prop(
    "reads a word with a leading + or - anywhere in a query as syntax",
    [PlainWords, Schema.Literals(["+", "-"]), Place],
    ([letters, sign, place]) => {
      const words = spelled(letters)
      const at = place % words.length
      assert.isTrue(usesSyntax(words.map((word, index) => index === at ? `${sign}${word}` : word).join(" ")))
    }
  )

  it.prop(
    "reads a sign that leads no word, anywhere between a query's words, as plain",
    [PlainWords, Schema.Literals(["+", "-"]), Place],
    ([letters, sign, place]) => {
      assert.isFalse(usesSyntax(withWord(spelled(letters), sign, place)))
    }
  )

  it.prop(
    "reads a word of letters, a colon and anything after it, anywhere in a query, as syntax",
    [PlainWords, Schema.Array(Letter).check(Schema.isMinLength(1), Schema.isMaxLength(10)), Place],
    ([letters, name, place]) => {
      const words = spelled(letters)
      assert.isTrue(usesSyntax(withWord(words, `${name.join("")}:${words[0] ?? ""}`, place)))
    }
  )

  it("reads a query the page writes in another case or spacing as the same query", () => {
    assert.isTrue(sameQuery("night trains", "  Night   TRAINS "))
    assert.isTrue(sameQuery("ｎｉｇｈｔ", "night"))
    assert.isFalse(sameQuery("night trains", "night"))
  })
})

describe("A corrected spelling of a query", () => {
  it("takes a query whose words are each the asked one's or a slip away from it", () => {
    // Two letters swapped, one added, one left out, one changed, in any word.
    assert.isTrue(isSpellingOf("nigth trains", "night trains"))
    assert.isTrue(isSpellingOf("night trians to vienna", "night trains to vienna"))
    assert.isTrue(isSpellingOf("sleeper carriges", "sleeper carriages"))
    assert.isTrue(isSpellingOf("sleeperr cars", "sleeper cars"))
    assert.isTrue(isSpellingOf("sleaper cars", "sleeper cars"))
    // Two edits in a word of ten letters, and another case and spacing.
    assert.isTrue(isSpellingOf("Tinetebles", "timetables"))
    assert.isTrue(isSpellingOf("nigth  Trains", "night trains"))
  })

  it("refuses a query shortened, lengthened, rewritten or the same", () => {
    assert.isFalse(isSpellingOf("nigth trains", "night"))
    assert.isFalse(isSpellingOf("nigth trains", "night trains to vienna"))
    assert.isFalse(isSpellingOf("nigth trains", "garden furniture"))
    // Two edits in a word of five letters are more than a third of it.
    assert.isFalse(isSpellingOf("plain tickets", "plane tickets"))
    assert.isFalse(isSpellingOf("night trains", "Night  trains"))
    assert.isFalse(isSpellingOf("", ""))
  })

  it("takes a word the correction splits in two or joins, with nothing else changed", () => {
    assert.isTrue(isSpellingOf("nighttrains", "night trains"))
    assert.isTrue(isSpellingOf("night trains to vien na", "night trains to vienna"))
    assert.isFalse(isSpellingOf("nighttrians", "night trains"))
    // A word dropped, or one added beside the split, is no slip.
    assert.isFalse(isSpellingOf("nighttrains", "night"))
    assert.isFalse(isSpellingOf("nighttrains", "night trains vienna"))
  })

  it("splits or joins no word that holds a digit, which would make its number a word the judgment may miss", () => {
    assert.isFalse(isSpellingOf("10W40 oil", "10W 40 oil"))
    assert.isFalse(isSpellingOf("iPhone15 cases", "iPhone 15 cases"))
    assert.isFalse(isSpellingOf("iPhone 15 cases", "iPhone15 cases"))
    assert.isFalse(isSpellingOf("iPhone15 casse", "iPhone 15 cases"))
    assert.isTrue(isSpellingOf("iPhone15 casse", "iPhone15 cases"))
  })

  it("refuses a correction that changes a digit, as it names another thing", () => {
    assert.isFalse(isSpellingOf("form 1040 instrucitons", "form 1041 instructions"))
    assert.isFalse(isSpellingOf("rfc 9110", "rfc 9111"))
    assert.isTrue(isSpellingOf("form 1040 instrucitons", "form 1040 instructions"))
  })

  it("refuses a correction that changes what the query holds besides its letters", () => {
    assert.isFalse(isSpellingOf("C++ tutorilas", "C tutorials"))
    assert.isFalse(isSpellingOf("9/11 documetnary", "911 documentary"))
    assert.isFalse(isSpellingOf("10W40 oil", "10W-40 oil"))
    assert.isTrue(isSpellingOf("C++ tutorilas", "C++ tutorials"))
  })

  it("takes a correction that adds or leaves out an apostrophe, which names nothing else", () => {
    assert.strictEqual(queryAnswered("mcdoanlds menu", "mcdonald\u2019s menu"), "mcdonald\u2019s menu")
    assert.strictEqual(queryAnswered("dont stop beleiving", "don't stop believing"), "don't stop believing")
    // An apostrophe alone is a correction: the judgment tells the two apart.
    assert.strictEqual(queryAnswered("dont panic", "don't panic"), "don't panic")
    assert.strictEqual(queryAnswered("darcys menu", "darcy\u2019s menu"), "darcy\u2019s menu")
    // A typed apostrophe and a curly one are the same.
    assert.isFalse(isSpellingOf("don't panic", "don\u2019t panic"))
    assert.isTrue(isSpellingOf("bakers dozne", "baker's dozen"))
    assert.isFalse(isSpellingOf("C++ tutorilas", "C tutorials"))
    assert.isFalse(isSpellingOf("9/11 documetnary", "911 documentary"))
  })

  it("gives the corrected query as written, its punctuation kept, so a word stays what it was", () => {
    assert.strictEqual(
      queryAnswered("python OR-Tools tutroial", "python OR-Tools tutorial"),
      "python OR-Tools tutorial"
    )
    assert.strictEqual(queryAnswered("AND/OR gate schemtic", "and/or gate schematic"), "AND/OR gate schematic")
    // So results about something else stay off topic against it, as against either query written out.
    assert.strictEqual(
      judged(elsewhere(10), queryAnswered("python OR-Tools tutroial", "python OR-Tools tutorial")),
      "offTopic"
    )
    assert.strictEqual(
      judged(elsewhere(10), queryAnswered("AND/OR gate schemtic", "and/or gate schematic")),
      "offTopic"
    )
  })

  it("keeps no capitals of a query written all in capitals, which say nothing", () => {
    assert.strictEqual(queryAnswered("HOW TO CALIBRTAE", "how to calibrate"), "how to calibrate")
    const calibrating = Array.from({ length: 10 }, (_, index) => ({
      title: `How to calibrate a scale, way ${index + 1}`,
      url: `https://example.org/calibrate/${index + 1}`
    }))
    assert.isTrue(holds(calibrating, queryAnswered("HOW TO CALIBRTAE", "how to calibrate")))
    // Nor the capitals of a notice that kept some of the query's, which would read as abbreviations.
    assert.strictEqual(queryAnswered("HOW TO CALIBRTAE", "HOW TO calibrate"), "how to calibrate")
    assert.isTrue(holds(calibrating, queryAnswered("HOW TO CALIBRTAE", "HOW TO calibrate")))
  })

  it("keeps the words the correction did not change as the query asked wrote them", () => {
    assert.strictEqual(queryAnswered("certfication IT", "certification it"), "certification IT")
    // So the judgment of a page reached by a redirect still reads `IT` as an abbreviation only in capitals.
    const nursing = Array.from({ length: 10 }, (_, index) => ({
      title: `Nursing certification: is it worth it, part ${index + 1}`,
      url: `https://example.org/nursing/${index + 1}`
    }))
    assert.isFalse(holds(nursing, queryAnswered("certfication IT", "certification it")))
    assert.isTrue(
      holds(
        nursing.map((result) => ({ ...result, title: `IT certification, ${result.title}` })),
        queryAnswered("certfication IT", "certification it")
      )
    )
  })

  it("refuses a query that uses search syntax, on either side", () => {
    assert.isFalse(isSpellingOf("\"nigth trains\"", "\"night trains\""))
    assert.isFalse(isSpellingOf("nigth trains", "night trains site:example.com"))
    assert.isFalse(isSpellingOf("site:exmaple.com", "site:example.com"))
  })

  it.prop(
    "takes a query with two letters side by side swapped in a word of three or more, unless the word holds a digit",
    [PlainWords, Place],
    ([letters, place]) => {
      const words = spelled(letters)
      const at = place % words.length
      const word = letters[at]!
      const swap = word.findIndex((letter, index) => index > 0 && letter !== word[index - 1])
      if (word.length < 3 || swap === -1) return
      const slipped = [...word.slice(0, swap - 1), word[swap]!, word[swap - 1]!, ...word.slice(swap + 1)].join("")
      const asked = words.map((each, index) => index === at ? slipped : each).join(" ")
      assert.strictEqual(isSpellingOf(asked, words.join(" ")), !word.some((letter) => /\d/.test(letter)))
      assert.isFalse(isSpellingOf(words.join(" "), words.join(" ")))
    }
  )

  it("judges a page's results against the spelling it names, and against the query asked otherwise", () => {
    assert.strictEqual(queryAnswered("nigth trains", "night trains"), "night trains")
    assert.strictEqual(queryAnswered("nigth trains", "night"), "nigth trains")
    assert.strictEqual(queryAnswered("nigth trains", undefined), "nigth trains")
    // So results about night trains answer the misspelled query only with the page's correction.
    assert.strictEqual(judged(onTopic(10), "nigth trians"), "offTopic")
    assert.isUndefined(judged(onTopic(10), queryAnswered("nigth trians", "night trains")))
    assert.strictEqual(judged(elsewhere(10), queryAnswered("nigth trians", "night trains")), "offTopic")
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

  it("finds a first page with few results that links to a next page and shows related searches not thin", () => {
    assert.isUndefined(judged(onTopic(2), "night trains", { signs: fullPage }))
    // Either alone is not the full page.
    assert.strictEqual(judged(onTopic(2), "night trains", { signs: { ...fullPage, hasNextPage: false } }), "thin")
    assert.strictEqual(judged(onTopic(2), "night trains", { signs: { ...fullPage, relatedSearches: [] } }), "thin")
    // Nor is a page the engine reached by a redirect, or one that says it answers another query, whose few
    // results may be another query's.
    assert.strictEqual(judged(onTopic(2), "night trains", { signs: { ...fullPage, redirected: true } }), "thin")
    assert.strictEqual(judged(onTopic(2), "night trains", { signs: { ...fullPage, rewritten: true } }), "thin")
    // Every other rule still judges it.
    assert.strictEqual(judged(elsewhere(3), "night trains", { signs: fullPage }), "offTopic")
    assert.strictEqual(judged([...decoys(2), ...onTopic(1)], "night trains", { signs: fullPage }), "decoys")
    assert.strictEqual(judged(onTopic(2), "how to", { signs: fullPage }), "nothingToJudge")
  })

  it("reads which query a page says it answers: the one asked, a spelling of it, or another", () => {
    assert.deepStrictEqual(querySaid("night trains vienna", undefined), { _tag: "Asked", query: "night trains vienna" })
    assert.deepStrictEqual(querySaid("night trains vienna", "Night  Trains Vienna"), {
      _tag: "Asked",
      query: "night trains vienna"
    })
    assert.deepStrictEqual(querySaid("nigth trains vienna", "night trains vienna"), {
      _tag: "Spelling",
      query: "night trains vienna"
    })
    assert.deepStrictEqual(querySaid("night trains vienna", "night trains"), { _tag: "Another", query: "night trains" })
    assert.deepStrictEqual(querySaid("night trains vienna", "night trains berlin"), {
      _tag: "Another",
      query: "night trains berlin"
    })
  })

  it("tells a first page short of results that only its full page's signs keep from thin", () => {
    assert.isTrue(isShortFullPage(0, 2, 10, fullPage))
    assert.isFalse(isShortFullPage(0, 5, 10, fullPage))
    assert.isFalse(isShortFullPage(0, 3, 3, fullPage))
    assert.isFalse(isShortFullPage(1, 2, 10, fullPage))
    assert.isFalse(isShortFullPage(0, 2, 10, { ...fullPage, redirected: true }))
    assert.isFalse(isShortFullPage(0, 2, 10, { ...fullPage, relatedSearches: [] }))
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

  it("never judges the words of a query that uses the search engine's syntax, and keeps every other rule", () => {
    for (const query of ["\"night trains\"", "night trains -cheap", "night OR trains", "site:example.net trains"]) {
      assert.isUndefined(judged(elsewhere(10), query))
      assert.strictEqual(judged(elsewhere(4), query), "thin")
      assert.strictEqual(judged([...decoys(6), ...elsewhere(4)], query), "decoys")
    }
    // Nor whether it has a word to judge by.
    assert.isUndefined(judged(elsewhere(10), "\"uk tv\""))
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

/** Whether a Search that wants ten would take `results` of the first page of `query`, reached by a redirect. */
const holds = (results: ReadonlyArray<JudgedResult>, query = "night trains") =>
  holdsQueryWords(query, results.slice(0, 10))

describe("Judging the results of a page the search engine reached by redirecting its first load", () => {
  it("takes results whose first one, and at least half, hold every word of the query in a title or snippet", () => {
    assert.isTrue(holds(onTopic(10)))
    assert.isTrue(holds(holding(10, { snippet: "Night trains leave every evening." })))
    // A word with a short ending is that word.
    assert.isTrue(holds(holding(10, { title: "The night train to the coast" })))
    // Half is enough, with the first among them.
    assert.isTrue(holds([...onTopic(1), ...elsewhere(5), ...onTopic(4)]))
  })

  it("refuses results whose first one does not hold the query's words, or fewer than half of which do", () => {
    assert.isFalse(holds([...elsewhere(1), ...onTopic(9)]))
    assert.isFalse(holds([...onTopic(4), ...elsewhere(6)]))
    assert.isFalse(holds([]))
  })

  it("refuses results about a shortened query, which the topic check takes when their links hold the other words", () => {
    // Each result names night buses, and only its destination and displayed URL the trains.
    const shortened = holding(10, {
      title: "Night buses of the city",
      url: "https://example.org/trains/timetable",
      displayedUrl: "https://example.org › trains"
    })
    assert.isUndefined(judged(shortened))
    assert.isFalse(holds(shortened))
  })

  it("lets a result of a query of three words or more lack one of them, and no more", () => {
    assert.isTrue(holds(onTopic(10), "night trains vienna"))
    assert.isFalse(holds(onTopic(10), "night trains vienna munich"))
  })

  it("lets no word go missing for a corrected spelling that split or joined a word", () => {
    const aboutJava = holding(10, { title: "Java tutorials for beginners" })
    assert.isTrue(holdsQueryWords("java script tutorials", aboutJava))
    assert.isFalse(holdsQueryWords("java script tutorials", aboutJava, "javascript tutroials"))
    assert.isTrue(
      holdsQueryWords(
        "java script tutorials",
        holding(10, { title: "Java script tutorials for beginners" }),
        "javascript tutroials"
      )
    )
    // Nor for a query asked of three words or more: results about butter cookies answer no peanut butter.
    const butter = holding(10, { title: "Butter recipes for cookies" })
    assert.isFalse(holdsQueryWords("peanut butter recipes cookies", butter, "peanutbutter recipies cookies"))
    // A join lets the joined word go missing no more than the two it stands for.
    assert.isFalse(holdsQueryWords("peanutbutter recipes cookies", butter, "peanut butter recipies cookies"))
    // However many words the two count: one repeated, or a short word left out of the count.
    const repeated = holding(10, { title: "Recipes with butter" })
    assert.isFalse(holdsQueryWords("peanut butter recipes with butter", repeated, "peanutbutter recpies with butter"))
    const quality = holding(10, { title: "Quality statistics for manufacturing" })
    assert.isFalse(holdsQueryWords("quality of life statistics", quality, "quailty oflife statistics"))
    // A correction that keeps as many words still lets one go missing.
    assert.isTrue(holdsQueryWords("night trains vienna", onTopic(10), "nigth trains vienna"))
  })

  it.prop(
    "lets neither part of a word a correction split go missing, however many words the query has",
    [PlainWords, Schema.Array(PlainLetter).check(Schema.isMinLength(3), Schema.isMaxLength(8))],
    ([letters, first]) => {
      const [head = "", ...rest] = spelled(letters)
      const part = first.join("")
      // The split word's first part, which no other word holds, as itself or with a short ending.
      if (head.length < 3 || [head, ...rest].some((word) => word.startsWith(part) || part.startsWith(word))) return
      const asked = [part + head, ...rest].join(" ")
      const corrected = [part, head, ...rest].join(" ")
      // Results that hold every word of the correction but the split word's first part.
      const lacking = holding(10, { title: [head, ...rest].join(" ") })
      assert.isFalse(holdsQueryWords(corrected, lacking, asked))
    }
  )

  it("counts a short word of the query as a whole word, but not the short words that say nothing", () => {
    // Results about visas for any country, for a query that names one.
    const visas = holding(10, { title: "Visas and travel documents" })
    assert.isFalse(holds(visas, "visas uk"))
    assert.isTrue(holds(holding(10, { title: "UK visas and travel documents" }), "visas uk"))
    // A short word is no word inside another.
    assert.isFalse(holds(holding(10, { title: "Ukraine visas" }), "visas uk"))
    // Articles and prepositions need not be there, but for one the query writes in capitals, as an abbreviation.
    assert.isTrue(holds(holding(10, { title: "Night trains to Vienna" }), "night trains in vienna"))
    assert.isFalse(holds(holding(10, { title: "Food safety certification" }), "IT certification"))
    assert.isTrue(holds(holding(10, { title: "IT certification courses" }), "IT certification"))
    assert.isFalse(holds(holding(10, { title: "Portland, Oregon city guide" }), "Portland, ME"))
    assert.isTrue(holds(holding(10, { title: "Portland, ME city guide" }), "Portland, ME"))
  })

  it("counts a short word the query keeps for its capitals only where a title or snippet writes it in capitals too", () => {
    // The pronoun is not the abbreviation, at a sentence's start or inside it.
    assert.isFalse(
      holds(holding(10, { title: "Food safety certification: What it takes to pass" }), "IT certification")
    )
    assert.isFalse(
      holds(holding(10, { title: "First aid certification", snippet: "It takes a day." }), "IT certification")
    )
    assert.isFalse(holds(holding(10, { title: "Portland city guide", snippet: "Show me around." }), "Portland, ME"))
    assert.isTrue(holds(holding(10, { title: "Certification", snippet: "Courses for IT staff." }), "IT certification"))
    // A word the query keeps in any case counts in any case, as an acronym that some texts write as a name.
    assert.isTrue(holds(holding(10, { title: "Nasa moves the launch" }), "NASA launch"))
    assert.isFalse(holds(holding(10, { title: "The launch moves" }), "NASA launch"))
  })

  it("takes no word of a query written all in capitals as an abbreviation", () => {
    const reset = holding(10, { title: "Reset your iPhone", snippet: "Erase all content and settings." })
    assert.isTrue(holds(reset, "HOW TO RESET IPHONE"))
    assert.isTrue(holds(reset, "how to reset iphone"))
  })

  it("refuses the results of a query with no word to judge them by", () => {
    assert.isFalse(holds(onTopic(10), "who is it"))
  })
})
