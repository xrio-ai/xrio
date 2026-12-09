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
 * should (`thin`); most of their titles are in another script than the
 * query and the language asked for (`decoys`); or under half of them hold a
 * word of the query (`offTopic`).
 */
export type ResultsDegradation = "nothingToJudge" | "thin" | "decoys" | "offTopic"

/** A result as the Searcher would return it, in the parts it is judged by. */
export interface JudgedResult {
  readonly title: string
  readonly url: string
  readonly displayedUrl?: string | undefined
  readonly snippet?: string | undefined
}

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
 * The most letters a word of a text may have past a query's word it starts
 * with, or lack of it, and still be that word, as a plural is.
 */
const endingLetters = 2

/** The fewest results a first page adds, or as many as the Search wants when that is fewer. */
const leastFirstPageResults = 5

const letterOrDigit = /[\p{L}\p{N}]/gu

/**
 * Scripts that write a word in one or two characters, or join a word to
 * what follows it, whose words a text holds inside its own: a query's word
 * of them is found anywhere in a text, and counts however short.
 */
const denseScript =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}]/u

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

/**
 * Whether `word`, of a text, is `queryWord`, or the one starts with the
 * other and the longer has at most two letters more, as a plural does, so
 * that `train` reads as `trains` but `cat` not as `catalogue`.
 */
const isWord = (queryWord: string, word: string) => {
  const [shorter, longer] = queryWord.length <= word.length ? [queryWord, word] : [word, queryWord]
  return longer.startsWith(shorter) && longer.length - shorter.length <= endingLetters &&
    shorter.length >= leastLetters
}

/**
 * Whether `texts`, a result's title, snippet, displayed URL and destination,
 * hold one of `words`: as a word of theirs, segmented as the query is, or,
 * for a word of a script that joins its words, anywhere in them.
 */
export const holdsAWord = (words: ReadonlySet<string>, texts: ReadonlyArray<string | undefined>) => {
  const text = normalized(texts.filter((part) => part !== undefined).join(" "))
  const textWords = wordsOf(text)
  for (const word of words) {
    if (denseScript.test(word) ? text.includes(word) : textWords.some((textWord) => isWord(word, textWord))) {
      return true
    }
  }
  return false
}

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

/**
 * A destination's text, judged as a result's: its host, path and query,
 * decoded, so that a word of the query in another script than Latin reads
 * as written, without its scheme, which every result's URL shares.
 */
const destinationText = (url: string) => {
  const parsed = URL.parse(url)
  return parsed === null ? url : decodedRuns(`${parsed.host}${parsed.pathname}${parsed.search}`)
}

/**
 * The scripts letters are told apart by, by their ISO 15924 codes, with the
 * scripts of Chinese and Japanese as one, `Hani`, since a Japanese text
 * mixes them. A letter is in a script when that script uses it, as the
 * Japanese prolonged sound mark is in kana.
 */
const scripts: ReadonlyArray<{ readonly code: string; readonly pattern: RegExp }> = [
  { code: "Latn", pattern: /\p{Script_Extensions=Latin}/u },
  { code: "Cyrl", pattern: /\p{Script_Extensions=Cyrillic}/u },
  { code: "Grek", pattern: /\p{Script_Extensions=Greek}/u },
  { code: "Armn", pattern: /\p{Script_Extensions=Armenian}/u },
  { code: "Geor", pattern: /\p{Script_Extensions=Georgian}/u },
  { code: "Hebr", pattern: /\p{Script_Extensions=Hebrew}/u },
  { code: "Arab", pattern: /\p{Script_Extensions=Arabic}/u },
  { code: "Deva", pattern: /\p{Script_Extensions=Devanagari}/u },
  { code: "Beng", pattern: /\p{Script_Extensions=Bengali}/u },
  { code: "Guru", pattern: /\p{Script_Extensions=Gurmukhi}/u },
  { code: "Gujr", pattern: /\p{Script_Extensions=Gujarati}/u },
  { code: "Taml", pattern: /\p{Script_Extensions=Tamil}/u },
  { code: "Telu", pattern: /\p{Script_Extensions=Telugu}/u },
  { code: "Knda", pattern: /\p{Script_Extensions=Kannada}/u },
  { code: "Mlym", pattern: /\p{Script_Extensions=Malayalam}/u },
  { code: "Thai", pattern: /\p{Script_Extensions=Thai}/u },
  { code: "Hang", pattern: /\p{Script_Extensions=Hangul}/u },
  {
    code: "Hani",
    pattern: /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]/u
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

/** A letter in no script of its own, as a modifier letter all scripts share, which no script judgment counts. */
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
 * still answers it.
 */
export const sameQuery = (query: string, echoed: string) => plainQuery(query) === plainQuery(echoed)

const plainQuery = (text: string) => normalized(text).replace(/\s+/gu, " ").trim()

/**
 * Why `results`, those a results page of `query` adds to a Search that
 * wants `wanted` more, every one a result the Search would return, are
 * degraded, if they are: the query has no word to judge them by; a first
 * page adds fewer than five, or than the Search wants when that is fewer;
 * more than half of their titles are mostly in another script than the
 * query and its language (`scriptsOf`); or under half of them hold a word
 * of the query in their title, snippet, displayed URL or destination.
 *
 * As measured on results pages served degraded, every result of a page of
 * another query's results held no word of the query, while every page of
 * the query's own had most of its results hold one; and a page of decoys
 * titled them in another script.
 */
export const degradationOf = (
  { language, page, query }: PageQuery,
  results: ReadonlyArray<JudgedResult>,
  wanted: number
): ResultsDegradation | undefined => {
  const words = queryWords(query)
  if (words.size === 0) return "nothingToJudge"
  if (page === 0 && results.length < Math.min(leastFirstPageResults, wanted)) return "thin"
  const allowed = scriptsOf(query, language)
  if (
    allowed !== undefined &&
    results.filter((result) => inOtherScripts(allowed, result.title)).length * 2 > results.length
  ) return "decoys"
  const onTopic =
    results.filter((result) =>
      holdsAWord(words, [result.title, result.snippet, result.displayedUrl, destinationText(result.url)])
    ).length
  return onTopic * 2 < results.length ? "offTopic" : undefined
}
