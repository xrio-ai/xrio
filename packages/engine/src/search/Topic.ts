// SPDX-License-Identifier: AGPL-3.0-only
import { Option } from "effect"
import type { SearchLanguage } from "xrio-contract"
import type { PageQuery } from "./SearchBackend.ts"

/**
 * Whether the results a Search would return from a results page are about
 * the query asked: the query's words, whether a result holds one, and
 * whether a title is written in another script than the query and the
 * language asked for. The Searcher judges with them a page the search
 * engine may have served degraded, as one with results for another query
 * or decoys in their place.
 */

/**
 * Why the results a page adds to a Search are degraded: the query has no
 * word to judge them by (`nothingToJudge`); a first page adds fewer than it
 * should, and lacks what the search engine's full page shows beside its
 * results (`thin`); most of their titles are in another script than the
 * query and the language asked for (`decoys`); or under half of them hold a
 * word of the query, or together they hold half of the query's words or
 * fewer (`offTopic`). Neither `nothingToJudge` nor `offTopic` is ever given
 * for a query that uses the search engine's syntax (`usesSyntax`).
 */
export type ResultsDegradation = "nothingToJudge" | "thin" | "decoys" | "offTopic"

/** A result as the Searcher would return it, in the parts it is judged by. */
export interface JudgedResult {
  readonly title: string
  readonly url: string
  readonly displayedUrl?: string | undefined
  readonly snippet?: string | undefined
}

/**
 * What a results page shows beside its results that tells the search
 * engine's full page from a smaller one: whether it links to a next page,
 * and the searches it shows as related to the query; and what the signs do
 * not tell: whether the engine reached it by redirecting its first load, and
 * whether its notice says it shows results for a query other than the one
 * asked or a spelling of it (`rewritten`, a `QuerySaid` of `Another`).
 */
export interface PageSigns {
  readonly hasNextPage: boolean
  readonly relatedSearches: ReadonlyArray<string>
  readonly redirected: boolean
  readonly rewritten: boolean
}

/**
 * Whether a page that shows `signs` is the search engine's full page: it
 * links to a next page and shows related searches, no redirect reached it,
 * and it says it answers the query asked or a spelling of it.
 */
const isFullPage = ({ hasNextPage, redirected, relatedSearches, rewritten }: PageSigns) =>
  hasNextPage && relatedSearches.length > 0 && !redirected && !rewritten

/** Words that say nothing of what a query is about, left out of its words. */
const stopWords: ReadonlySet<string> = new Set([
  "the",
  "and",
  "for",
  "with",
  "how",
  "what",
  "who",
  "are",
  "was",
  "does",
  "from",
  "that",
  "this",
  "best",
  "near"
])

/** The fewest letters or digits a word of a script that spaces its words has, to count as a query's word. */
const leastLetters = 3

/**
 * An ending a word of a text may have past a query's word it starts with,
 * or lack of it, and still be that word, as a plural's: one or two letters,
 * never a digit, so that `rfc12` is not `rfc` nor `202400` `2024`.
 */
const shortEnding = /^\p{L}{1,2}$/u

/**
 * A word made only of digits, a year's or a model's, which is only that
 * word: `2024a` is another model than `2024`.
 */
const digitsOnly = /^\p{Nd}+$/u

/**
 * The fewest results a first page that is not the search engine's full page
 * adds, or as many as the Search wants when that is fewer.
 */
const leastFirstPageResults = 5

/** Whether a first page adds fewer results than a first page should, of the `wanted` a Search wants. */
const isShort = (page: number, count: number, wanted: number) =>
  page === 0 && count < Math.min(leastFirstPageResults, wanted)

/**
 * Whether a page of the `count` results a Search would return, of the
 * `wanted` it wants, is a first page that adds fewer than a first page should
 * and is judged by every other rule only because it is the search engine's
 * full page (`isFullPage`): what a browser builds of the same query can hold
 * more, so the Searcher asks for that page before it answers with this one.
 */
export const isShortFullPage = (page: number, count: number, wanted: number, signs: PageSigns) =>
  isShort(page, count, wanted) && isFullPage(signs)

const letterOrDigit = /[\p{L}\p{N}]/gu

/**
 * Scripts that write a word in one or two characters, or join a word to
 * what follows it, whose words a text holds inside its own: a query's word
 * of them is found anywhere in a text, and counts however short.
 */
const denseScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

const segmenter = new Intl.Segmenter("und", { granularity: "word" })

/**
 * `text` as words are compared in: NFKC-normalized, so that a full-width or
 * compatibility form reads as its plain one, and lowercased.
 */
export const normalized = (text: string) => text.normalize("NFKC").toLowerCase()

/** The word-like segments of `text`, as Unicode word segmentation gives them. */
const wordsOf = (text: string) =>
  [...segmenter.segment(text)].flatMap(({ isWordLike, segment }) => isWordLike === true ? [segment] : [])

/**
 * The words of `query` that say what it is about: its word-like segments by
 * Unicode word segmentation, normalized, each once, leaving out the stop
 * words, and words of fewer than three letters or digits in a script that
 * spaces its words, such as `uk` or `tv`, which too many texts hold by
 * chance. Numbers count. Empty for a query with nothing to judge a result
 * by.
 */
export const queryWords = (query: string): ReadonlySet<string> =>
  new Set(
    wordsOf(normalized(query)).filter((word) =>
      !stopWords.has(word) &&
      ((word.match(letterOrDigit)?.length ?? 0) >= leastLetters || denseScript.test(word))
    )
  )

/** A quote, straight or typographic, a parenthesis, `|` or `&`, wherever it is in a query. */
const syntaxMark = /["\u201c\u201d\u201e()|&]/u

/** `OR`, `AND` or `NOT`, in capitals, as a word of a query, as white space parts them. */
const connector = /(?:^|\s)(?:OR|AND|NOT)(?=\s|$)/u

/**
 * A word of a query, as white space parts them, led by `+` or `-`: a sign
 * alone, as in `covid - 19`, leads none, while one before another sign, as
 * in `--`, does.
 */
const signedWord = /(?:^|\s)[+-](?=\S)/u

/**
 * A word that uses an operator, as search engines write one: letters, with
 * no letter or digit before them, a colon, and something after it, as
 * `site:amtrak.com` or `intitle:night`. Digits before a colon, as in
 * `10:30`, are no operator's name.
 */
const operatorWord = /(?<![\p{L}\p{N}])\p{L}+:\S/u

/**
 * Whether `query` uses a search engine's syntax: it holds a quote, a
 * parenthesis, `|` or `&`; `OR`, `AND` or `NOT` as a word; a word led by
 * `+` or `-`; or a word that uses an operator, letters and a colon before
 * something else, in any case. Read in NFKC, so that a full-width form
 * counts as its plain one. The operators are read by their form, not from
 * a list of a search engine's, so that every backend's, and any one a
 * search engine adds later, counts.
 *
 * It reads too much as syntax on purpose: a plain query read as syntax is
 * only left unjudged on its words and its echo, while syntax read as a
 * plain query could have a clean Search end `Blocked`. So a word of an
 * operator's form that is no operator, as the title `re:zero`, and signs
 * with no word after them, as `--`, are read as syntax.
 *
 * Neither the results of such a query nor the query its page shows are
 * judged against it. What it asks for is the search engine's to read: a
 * phrase, an excluded word, a group, alternatives or a filter each change
 * which words a result holds, and the engine may write the query back in
 * its own form, as a connector in another case. A reading of them here
 * would be a parser of the engine's syntax that the judgment does not
 * need, since a query rarely uses it, and whose every mistake would end a
 * clean Search `Blocked`. Such a query keeps every other sign of a
 * degraded page.
 */
export const usesSyntax = (query: string) => {
  const text = query.normalize("NFKC")
  return syntaxMark.test(text) || connector.test(text) || signedWord.test(text) || operatorWord.test(text)
}

/**
 * Whether `word`, of a text, is `queryWord`, or the one starts with the
 * other and the longer has a short ending more, as a plural does, so that
 * `train` reads as `trains` but `cat` not as `catalogue`. A word made only
 * of digits is only itself.
 */
const isWord = (queryWord: string, word: string) => {
  const [shorter, longer] = queryWord.length <= word.length ? [queryWord, word] : [word, queryWord]
  return longer === shorter ||
    (!digitsOnly.test(shorter) && longer.startsWith(shorter) && shorter.length >= leastLetters &&
      shortEnding.test(longer.slice(shorter.length)))
}

/** A result's texts as they are judged: the one text they make, normalized, and its words, in order. */
interface ReadTexts {
  readonly text: string
  readonly words: ReadonlyArray<string>
}

/** `texts`, read as a result's are judged, segmented once. */
const readTexts = (texts: ReadonlyArray<string | undefined>): ReadTexts => {
  const text = normalized(texts.filter((part) => part !== undefined).join(" "))
  return { text, words: wordsOf(text) }
}

/** Those of `words` that `read` holds, as `wordsHeld` finds them. */
const heldIn = (words: ReadonlySet<string>, read: ReadTexts) =>
  new Set(
    [...words].filter((word) =>
      denseScript.test(word) ? read.text.includes(word) : read.words.some((textWord) => isWord(word, textWord))
    )
  )

/**
 * Those of `words` that `texts`, a result's title, snippet, displayed URL
 * and destination, hold: as a word of theirs, segmented as the query is,
 * or, for a word of a script that joins its words, anywhere in them.
 */
export const wordsHeld = (words: ReadonlySet<string>, texts: ReadonlyArray<string | undefined>) =>
  heldIn(words, readTexts(texts))

const utf8 = new TextDecoder()

/**
 * `text` with each run of percent-encoded bytes decoded as UTF-8 on its own,
 * a byte that is no UTF-8 read as U+FFFD, so that one malformed escape
 * leaves the rest of the text readable.
 */
const decodedRuns = (text: string) =>
  text.replace(
    /(?:%[0-9a-f]{2})+/giu,
    (run) => utf8.decode(Uint8Array.from(run.slice(1).split("%"), (byte) => Number.parseInt(byte, 16)))
  )

/** A URL's scheme and the `//` after it, as a displayed URL starts with it. */
const scheme = /^[a-z][a-z\d+.-]*:\/\//iu

/** A URL's fragment, from its first `#` on. */
const fragment = /#.*$/su

/**
 * The URL a page displays for a result as it is judged: without its scheme,
 * which every result's URL shares, nor its fragment, as a destination is
 * judged, and with its percent-encoding decoded, so that a word of the
 * query in another script than Latin reads as written.
 */
const displayedText = (url: string | undefined) =>
  url === undefined ? undefined : decodedRuns(url.replace(scheme, "").replace(fragment, ""))

/**
 * A result's destination as it is judged: its host, path and query, decoded
 * as a displayed URL is. Never its scheme, which every result's URL shares,
 * nor its fragment, which a page may fill with any text, as a text fragment
 * does, and which names a place in the destination rather than what it is.
 * Nothing for a URL no URL parser reads, which no result the Searcher
 * returns has.
 */
const destinationText = (url: string) => {
  const parsed = URL.parse(url)
  return parsed === null ? undefined : decodedRuns(`${parsed.host}${parsed.pathname}${parsed.search}`)
}

/** The texts `result` is judged by. */
const textsOf = (
  result: JudgedResult
) => [result.title, result.snippet, displayedText(result.displayedUrl), destinationText(result.url)]

/**
 * The scripts letters are told apart by, by their ISO 15924 codes, with the
 * scripts of Chinese and Japanese as one, `Hani`, since a Japanese text
 * mixes them.
 */
const scripts: ReadonlyArray<{ readonly code: string; readonly pattern: RegExp }> = [
  { code: "Latn", pattern: /\p{Script=Latin}/u },
  { code: "Cyrl", pattern: /\p{Script=Cyrillic}/u },
  { code: "Grek", pattern: /\p{Script=Greek}/u },
  { code: "Armn", pattern: /\p{Script=Armenian}/u },
  { code: "Geor", pattern: /\p{Script=Georgian}/u },
  { code: "Hebr", pattern: /\p{Script=Hebrew}/u },
  { code: "Arab", pattern: /\p{Script=Arabic}/u },
  { code: "Deva", pattern: /\p{Script=Devanagari}/u },
  { code: "Beng", pattern: /\p{Script=Bengali}/u },
  { code: "Guru", pattern: /\p{Script=Gurmukhi}/u },
  { code: "Gujr", pattern: /\p{Script=Gujarati}/u },
  { code: "Taml", pattern: /\p{Script=Tamil}/u },
  { code: "Telu", pattern: /\p{Script=Telugu}/u },
  { code: "Knda", pattern: /\p{Script=Kannada}/u },
  { code: "Mlym", pattern: /\p{Script=Malayalam}/u },
  { code: "Thai", pattern: /\p{Script=Thai}/u },
  { code: "Hang", pattern: /\p{Script=Hangul}/u },
  {
    code: "Hani",
    pattern: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u
  }
]

/** The codes of `scripts`, each with the codes a language's script stands for among them. */
const languageScripts: ReadonlyMap<string, ReadonlyArray<string>> = new Map<string, ReadonlyArray<string>>([
  ...scripts.map(({ code }): [string, ReadonlyArray<string>] => [code, [code]]),
  ["Jpan", ["Hani"]],
  ["Hans", ["Hani"]],
  ["Hant", ["Hani"]],
  ["Kore", ["Hang", "Hani"]]
])

/**
 * A letter in no script of its own, which no script judgment counts: one
 * several scripts share, as the Japanese prolonged sound mark that hiragana
 * and katakana both write.
 */
const sharedLetter = /[\p{Script=Common}\p{Script=Inherited}]/u

const lettersOf = (text: string): ReadonlyArray<string> => text.match(/\p{L}/gu) ?? []

/**
 * The code of `letter`'s script among `scripts`; `undefined` for a letter
 * of none of them, and `"shared"` for one no script has of its own.
 */
const scriptOf = (letter: string) =>
  scripts.find(({ pattern }) => pattern.test(letter))?.code ?? (sharedLetter.test(letter) ? "shared" : undefined)

const likelyScript = Option.liftThrowable((language: string) => new Intl.Locale(language).maximize().script)

/**
 * The scripts results of `query` may be written in: those its letters are
 * written in, and those `language`, when asked for, is written in.
 * `undefined` when there is none, or when the query has a letter of a
 * script not told apart, or the language a script that is not, so that no
 * title can be judged to be in another script than they are.
 */
export const scriptsOf = (query: string, language?: SearchLanguage): ReadonlySet<string> | undefined => {
  const found = new Set<string>()
  for (const letter of lettersOf(query)) {
    const script = scriptOf(letter)
    if (script === undefined) return undefined
    if (script !== "shared") found.add(script)
  }
  if (language !== undefined) {
    const codes = Option.flatMapNullishOr(
      likelyScript(language),
      (code) => code === undefined ? undefined : languageScripts.get(code)
    )
    if (Option.isNone(codes)) return undefined
    for (const code of codes.value) found.add(code)
  }
  return found.size === 0 ? undefined : found
}

/**
 * Whether more than half of `text`'s letters, of those a script has of its
 * own, are in none of `allowed`, a letter of a script not told apart among
 * them; never for a text with no such letter.
 */
export const inOtherScripts = (allowed: ReadonlySet<string>, text: string) => {
  const own = lettersOf(text).flatMap((letter) => {
    const script = scriptOf(letter)
    return script === "shared" ? [] : [script]
  })
  return own.filter((script) => script === undefined || !allowed.has(script)).length * 2 > own.length
}

/**
 * Whether `echoed`, the query a results page shows it answered, is `query`:
 * normalized, with their runs of white space made one and their ends
 * trimmed, so that a page that writes the query's case or spacing otherwise
 * still answers it. Never asked of a query that uses search syntax
 * (`usesSyntax`), which the engine may write back in its own form.
 */
export const sameQuery = (query: string, echoed: string) => plainQuery(query) === plainQuery(echoed)

const plainQuery = (text: string) => normalized(text).replace(/\s+/gu, " ").trim()

/** The most edits, of one letter each or a swap of two side by side, a word of a corrected spelling may be apart. */
const mostSpellingEdits = 2

/**
 * How many edits `from` is from `to`: a letter added, left out or changed,
 * or two side by side swapped, counted by their code points (the optimal
 * string alignment distance).
 */
const editsApart = (from: string, to: string) => {
  const a = Array.from(from)
  const b = Array.from(to)
  let beforeLast: Array<number> = []
  let last = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      let edits = Math.min(last[j]! + 1, row[j - 1]! + 1, last[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        edits = Math.min(edits, beforeLast[j - 2]! + 1)
      }
      row.push(edits)
    }
    beforeLast = last
    last = row
  }
  return last[b.length]!
}

/** A digit, which a word of a corrected spelling keeps as the query asked wrote it. */
const digit = /\p{Nd}/u

/**
 * Whether `asked` and `corrected`, two words, normalized, are one a slip of
 * the other: no digit in either, since a changed digit names another thing,
 * as `1041` does beside `1040`; at most two edits apart; and those edits at
 * most a third of the longer word's letters, as `nueral` is from `neural`,
 * but `plain` is not from `plane`.
 */
const isSlipOf = (asked: string, corrected: string) => {
  if (digit.test(asked) || digit.test(corrected)) return false
  const edits = editsApart(asked, corrected)
  return edits <= mostSpellingEdits && edits * 3 <= Math.max(Array.from(asked).length, Array.from(corrected).length)
}

/**
 * An apostrophe, which a corrected spelling may add or leave out, as
 * `mcdonald's` does of `mcdonalds`: unlike a digit or a sign, it never
 * names another thing.
 */
const apostrophes = /['\u2019]/gu

/**
 * What a query holds besides its letters: every character that is no letter,
 * mark, white space or apostrophe, normalized, in order, as the digits of
 * `9/11`, the `++` of `C++` or the hyphen of `10W-40`, which name what a
 * query is about as much as its words do.
 */
const besidesLetters = (text: string) => normalized(text).replace(/[\p{L}\p{M}\s'\u2019]/gu, "")

/** `word`, normalized, with any apostrophe written as `'`, so that a typed one and a curly one are the same. */
const apostropheOf = (word: string) => normalized(word).replace(apostrophes, "'")

/** A word of a query: as compared, normalized, with no apostrophe; where it starts in the query; and as the query writes it. */
interface PlacedWord {
  readonly word: string
  readonly at: number
  readonly written: string
}

/** The word-like segments of `text`, by Unicode word segmentation, each placed. */
const placedWordsOf = (text: string): ReadonlyArray<PlacedWord> =>
  [...segmenter.segment(text)].flatMap(({ index, isWordLike, segment }) =>
    isWordLike === true ? [{ word: normalized(segment).replace(apostrophes, ""), at: index, written: segment }] : []
  )

/**
 * How two queries' words match from a place on: the pairs, by their places
 * in the correction and in the query asked, of the words the correction kept
 * as they were, whether any pair differed, and whether a word of one is two
 * of the other.
 */
interface Matched {
  readonly kept: ReadonlyArray<readonly [number, number]>
  readonly changed: boolean
  readonly split: boolean
}

/**
 * How the words of `corrected` match those of `asked`, as `spellingOf` reads
 * them, with each query's words placed and its text normalized; `undefined`
 * when they cannot be matched so, or when either uses search syntax or holds
 * other characters besides its letters than the other.
 */
const matchOf = (asked: string, corrected: string) => {
  if (usesSyntax(asked) || usesSyntax(corrected) || besidesLetters(asked) !== besidesLetters(corrected)) {
    return undefined
  }
  const askedText = asked.normalize("NFKC")
  const correctedText = corrected.normalize("NFKC")
  const from = placedWordsOf(askedText)
  const to = placedWordsOf(correctedText)
  if (from.length === 0 || to.length === 0) return undefined
  const known = new Map<number, Matched | undefined>()
  // How `from` from `i` on and `to` from `j` on match, each place worked out once.
  const match = (i: number, j: number): Matched | undefined => {
    const word = from[i]?.word
    const other = to[j]?.word
    if (word === undefined || other === undefined) {
      return word === undefined && other === undefined ? { kept: [], changed: false, split: false } : undefined
    }
    const place = i * (to.length + 1) + j
    if (known.has(place)) return known.get(place)
    const ways: Array<Matched> = []
    const then = (
      nextFrom: number,
      nextTo: number,
      kept: ReadonlyArray<readonly [number, number]>,
      changed: boolean,
      split = false
    ) => {
      const rest = match(nextFrom, nextTo)
      if (rest !== undefined) {
        ways.push({ kept: [...kept, ...rest.kept], changed: changed || rest.changed, split: split || rest.split })
      }
    }
    const nextWord = from[i + 1]?.word
    const nextOther = to[j + 1]?.word
    // A word the same but for an apostrophe added or left out is a change, as
    // `don't` is of `dont`: the judgment tells the two apart.
    if (word === other) then(i + 1, j + 1, [[j, i]], apostropheOf(from[i]!.written) !== apostropheOf(to[j]!.written))
    else if (isSlipOf(word, other)) then(i + 1, j + 1, [], true)
    // A word holding a digit stays one word, as typed: split, `iPhone15` would leave `15` a word of its own,
    // which the judgment of a page reached by a redirect may find missing, and so take `iPhone 14`'s results.
    if (nextOther !== undefined && word === other + nextOther && !digit.test(word)) then(i + 1, j + 2, [], true, true)
    if (nextWord !== undefined && word + nextWord === other && !digit.test(other)) then(i + 2, j + 1, [], true, true)
    // A way with no change is the same query, which no other way can make a correction of.
    const found = ways.find((way) => !way.changed) ?? ways[0]
    known.set(place, found)
    return found
  }
  const matched = match(0, 0)
  return matched === undefined ? undefined : { matched, askedText, correctedText, from, to }
}

/**
 * Whether the words of `corrected` match those of `asked` as a spelling's do
 * (`matchOf`), each a word of its own: none of `asked` is two of
 * `corrected`, nor two one.
 */
const keepsWordsApart = (asked: string, corrected: string) => matchOf(asked, corrected)?.matched.split === false

/**
 * The query whose results a page that names `corrected` shows, when that is
 * a spelling of `asked`; `undefined` when it is no spelling of it.
 *
 * It is one when all of these hold:
 * - neither uses search syntax (`usesSyntax`);
 * - both hold the same characters besides their letters and apostrophes
 *   (`besidesLetters`), so that a correction of `C++` to `C`, of `9/11` to
 *   `911` or of `10W40` to `10W-40` is none, while one of `mcdoanlds` to
 *   `mcdonald's` can be;
 * - their words, by Unicode word segmentation, normalized, can be matched in
 *   order, each pair the same, a slip of the other (`isSlipOf`), or a word of
 *   one written as two of the other with nothing else changed, as
 *   `nighttrains` is `night trains`, when that word holds no digit, so that
 *   `iPhone15` is never `iPhone 15`;
 * - at least one pair is not the same, a word that only gains or loses an
 *   apostrophe among them, as `dont` and `don't`.
 *
 * So a correction of a typing slip is one, while a query shortened,
 * lengthened or rewritten into another, as a search engine answers for a
 * degraded page, is not.
 *
 * The query given is `corrected` as written, its punctuation kept, but for
 * the words it kept as they were, which take the form `asked` gave them, so
 * that one in capitals stays an abbreviation for the judgment of a page
 * reached by a redirect (`holdsQueryWords`), as `IT` in `certfication IT`.
 * From a query with no lowercase letter, whose capitals say nothing, it is
 * `corrected` in lowercase, so that no capital of a notice's makes a word an
 * abbreviation. A query given so that would use search syntax is none either.
 */
const spellingOf = (asked: string, corrected: string): string | undefined => {
  const words = matchOf(asked, corrected)
  if (words?.matched.changed !== true) return undefined
  const { askedText, correctedText, from, matched, to } = words
  // Lowercase takes no search syntax away from a query that used none, nor gives it any.
  if (!/\p{Ll}/u.test(askedText)) return correctedText.toLowerCase()
  let answered = correctedText
  // From the last word back, so that each word's place in the text still holds.
  for (const [shown, written] of matched.kept.toReversed()) {
    const kept = to[shown]
    const form = from[written]?.written
    // A word kept but for an apostrophe keeps the correction's, as `don't` for `dont`.
    if (kept === undefined || form === undefined || normalized(form) !== normalized(kept.written)) continue
    answered = answered.slice(0, kept.at) + form + answered.slice(kept.at + kept.written.length)
  }
  return usesSyntax(answered) ? undefined : answered
}

/**
 * Whether `corrected`, a query a results page says it shows results for, is
 * a spelling of `asked`, the query asked (`spellingOf`).
 *
 * As measured on the daily search check's results pages, every correction a
 * notice named was the query a misspelled one meant, each word at most one
 * edit apart, and no page of a query spelled right named one.
 */
export const isSpellingOf = (asked: string, corrected: string) => spellingOf(asked, corrected) !== undefined

/**
 * Which query a results page says its results are for, of a Search of
 * `asked`, from the query its notice names (`named`), if any: the query
 * asked, where it names none or that one; a spelling of it, with the words
 * it did not change as `asked` wrote them (`spellingOf`); or another query,
 * as a shortened one, as it names it. The one reading of it every place a
 * page can answer a Search takes (the Searcher's `readAnswered`), so that a
 * page that says it answers another query is told so wherever it comes.
 */
export type QuerySaid =
  | { readonly _tag: "Asked"; readonly query: string }
  | { readonly _tag: "Spelling"; readonly query: string }
  | { readonly _tag: "Another"; readonly query: string }

/** Which query a results page whose notice names `named` says it answers, of a Search of `asked` (`QuerySaid`). */
export const querySaid = (asked: string, named: string | undefined): QuerySaid => {
  if (named === undefined || sameQuery(asked, named)) return { _tag: "Asked", query: asked }
  const spelling = spellingOf(asked, named)
  return spelling === undefined ? { _tag: "Another", query: named } : { _tag: "Spelling", query: spelling }
}

/**
 * The query a results page's results are judged against: the one it says
 * they are for (`corrected`), when that is a spelling of `asked`, as a
 * search engine shows a misspelled query's results for its corrected
 * spelling, the way a person typing it sees them (`querySaid`); `asked`
 * otherwise, so that a page that names another query is judged as if it
 * named none, but for what `PageSigns.rewritten` says.
 */
export const queryAnswered = (asked: string, corrected: string | undefined) => {
  const said = querySaid(asked, corrected)
  return said._tag === "Spelling" ? said.query : asked
}

/**
 * Why `returned`, the results a results page of `query` adds that a Search
 * would return, at most the `wanted` it wants, are degraded, if they are,
 * on a page that shows `signs` beside them. The query has no word to judge
 * them by; a first page adds fewer than five, or than the Search wants when
 * that is fewer, and is not the search engine's full page (`isFullPage`);
 * more than half of their titles are mostly in another
 * script than the query and its language (`scriptsOf`); under half of them
 * hold a word of the query in their title, snippet, displayed URL or
 * destination; or together they hold half of the query's words or fewer.
 * A query that uses search syntax (`usesSyntax`) is judged on how
 * many results the page adds and their scripts alone, never on its words.
 * A result the Search does not return never counts, so that one past what
 * it wants never stands for one it returns.
 *
 * Whether a result is about the query's number, as `iphone 15` is and
 * `iphone 14` is not for `iphone 15 cases`, is not judged, but for a word
 * made only of digits matching only itself: that is a result's relevance,
 * which a page a browser built has as much as one read as the server sent
 * it, and not a sign of a page served degraded. No rule on numbers told
 * them apart on the pages measured without flagging clean ones: requiring
 * every number of the query flagged 9 of the 259 below, all for a query
 * whose answers do not restate its number (`2000 meters`).
 *
 * Results about something else that share most of the query's words, as
 * nightclubs in a city are for night trains to it, pass. No rule on words
 * told them apart without flagging clean pages: requiring every word of the
 * query to be held by some result flagged 44 of the 259 below, for words
 * their answers need not restate, as `page`, `when` or `price`. No page of
 * another query's results that shared the query's words was seen among the
 * pages measured.
 *
 * As measured on results pages read as the server sent them: on every
 * page of another query's results, no result held a word of the query. The
 * pages where half of the query's words or fewer were held by any result
 * had results unlike a browser's for the same query (a median overlap of
 * none, where the pages that held more overlapped a browser's as much as
 * two of a browser's own did); they were 3 of 60 pages asked for with no
 * referer, and none of 259 that a browser built, that another backend
 * served, or that another client read. A page of decoys titled them in
 * another script.
 *
 * A first page with few results that links to a next page and shows related
 * searches is the search engine's full page, with its own answers, as a
 * block of videos or a top answer, in the place of some results and the
 * rest on the next page, as a person sees it: so it is judged by every
 * other rule, and not thin. As measured on first pages read as the server
 * sent them and as a browser built them, each of 63 with fewer than five
 * results linked to a next page and showed related searches; where a
 * browser built the same query's first page minutes later and the engine
 * served it with no redirect, it held as few in 14 of 17. The smaller page
 * the engine sends a client it doubts shows no related searches. A page the
 * engine reached by a redirect is thin all the same: every page measured so
 * came by no redirect, and the results of one that does may be about
 * another query, as about another place, which the words rule, letting one
 * word of the query go missing from such a page, would not refuse. So is a
 * page whose notice says it shows results for another query, as a shortened
 * one: its few results are that query's, which hold most of the asked
 * query's words.
 */
export const degradationOf = (
  { language, page, query }: PageQuery,
  returned: ReadonlyArray<JudgedResult>,
  wanted: number,
  signs: PageSigns
): ResultsDegradation | undefined => {
  const judgesWords = !usesSyntax(query)
  const words = queryWords(query)
  if (judgesWords && words.size === 0) return "nothingToJudge"
  if (isShort(page, returned.length, wanted) && !isFullPage(signs)) return "thin"
  const allowed = scriptsOf(query, language)
  if (
    allowed !== undefined &&
    returned.filter((result) => inOtherScripts(allowed, result.title)).length * 2 > returned.length
  ) return "decoys"
  if (!judgesWords) return undefined
  const read = returned.map((result) => readTexts(textsOf(result)))
  const heldByEach = read.map((each) => heldIn(words, each))
  if (heldByEach.filter((held) => held.size > 0).length * 2 < returned.length) return "offTopic"
  const held = new Set(heldByEach.flatMap((each) => Array.from(each)))
  return held.size * 2 <= words.size ? "offTopic" : undefined
}

/**
 * Short words that say nothing of what a query is about, left out of the
 * words a page reached by a redirect must show (`plainWords`) beside the
 * stop words: articles, prepositions, pronouns and the like.
 */
const functionWords: ReadonlySet<string> = new Set([
  "a",
  "an",
  "as",
  "at",
  "be",
  "by",
  "do",
  "i",
  "if",
  "in",
  "is",
  "it",
  "me",
  "my",
  "of",
  "on",
  "or",
  "so",
  "to",
  "we"
])

/** The words a query's results must show plainly, as `plainWords` gives them. */
interface PlainWords {
  /** Words found in any case, normalized. */
  readonly words: ReadonlySet<string>
  /** Abbreviations, found only as written, in capitals, NFKC-normalized. */
  readonly abbreviations: ReadonlySet<string>
}

/**
 * The words of `query` its results must show plainly (`holdsQueryWords`):
 * its word-like segments, normalized, each once, leaving out the stop words
 * and the short words that say nothing of what it is about
 * (`functionWords`). One of those the query writes in capitals, as an
 * abbreviation is, as `IT` in `IT certification` or `ME` in `Portland, ME`,
 * is kept as an abbreviation, which a text holds only where it writes it in
 * capitals too, since the pronoun `it` would hold it otherwise. A query with
 * no lowercase letter has none, since its capitals say nothing. Unlike
 * `queryWords`, a short word counts, as `uk` in `visas uk`: it is looked for
 * only as a whole word of a title or snippet, where a text holds it by
 * chance far less than anywhere in a result.
 *
 * A limit: in a query written in lowercase, a two-letter code that is also
 * a pronoun or preposition, as `me` in `portland, me`, cannot be told from
 * it and is left out, since requiring it would refuse the results of
 * queries that end in "near me". Such a page must still show the query in
 * its search box, and its results pass the topic check.
 */
const plainWords = (query: string): PlainWords => {
  const segments = wordsOf(query.normalize("NFKC"))
  const hasLowercase = segments.some((word) => word !== word.toUpperCase())
  const words = new Set<string>()
  const abbreviations = new Set<string>()
  for (const word of segments) {
    const plain = normalized(word)
    if (!stopWords.has(plain) && !functionWords.has(plain)) words.add(plain)
    else if (hasLowercase && plain !== word && word === word.toUpperCase()) abbreviations.add(word)
  }
  return { words, abbreviations }
}

/**
 * Whether `returned`, the results a first page of `query` adds that a Search
 * would return, hold the query plainly enough to answer it from a page the
 * search engine reached by redirecting its first load: the first of them,
 * and at least half of them, hold each of the query's plain words
 * (`plainWords`) in their title or snippet, or all but one of them for a
 * query of three or more. False for a query with no such word, and for no
 * results. When `query` is the corrected spelling of `asked`, the query the
 * user asked (`queryAnswered`), one word may be missing only when the
 * correction neither splits a word nor joins two (`keepsWordsApart`), so that
 * a correction that splits `javascript` into `java script` never lets one of
 * its parts go missing, however many words the query has or repeats, nor
 * one that joins two lets the word that stands for both.
 *
 * Such a page needs more than `degradationOf`, which takes results that
 * hold a word of the query anywhere, their destination included. As
 * measured on the pages one search engine reached so: from an address where
 * most of them answered a shortened query, `degradationOf` took pages of
 * results for the query's first word alone, whose destinations held the
 * other word and whose titles and snippets did not, and this rule took none
 * of them; from that address and from addresses where most such pages
 * answered the query asked, every page this rule took was on the query, read
 * by hand.
 */
export const holdsQueryWords = (query: string, returned: ReadonlyArray<JudgedResult>, asked = query) => {
  const { abbreviations, words } = plainWords(query)
  const wanted = words.size + abbreviations.size
  if (wanted === 0 || returned.length === 0) return false
  const allowedMissing = wanted >= 3 && (query === asked || keepsWordsApart(asked, query)) ? 1 : 0
  const holding = returned.map((result) => {
    const texts = [result.title, result.snippet]
    const written = wordsOf(texts.filter((part) => part !== undefined).join(" ").normalize("NFKC"))
    const abbreviationsHeld = [...abbreviations].filter((abbreviation) =>
      written.some((word) => isWord(abbreviation, word))
    )
    return heldIn(words, readTexts(texts)).size + abbreviationsHeld.length >= wanted - allowedMissing
  })
  return holding[0] === true && holding.filter(Boolean).length * 2 >= holding.length
}
