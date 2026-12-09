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
 * An ending a word of a text may have past a query's word it starts with,
 * or lack of it, and still be that word, as a plural's: one or two letters,
 * never a digit, so that `rfc12` is not `rfc` nor `202400` `2024`.
 */
const shortEnding = /^\p{L}{1,2}$/u

/** The fewest results a first page adds, or as many as the Search wants when that is fewer. */
const leastFirstPageResults = 5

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

/**
 * Whether `word`, of a text, is `queryWord`, or the one starts with the
 * other and the longer has a short ending more, as a plural does, so that
 * `train` reads as `trains` but `cat` not as `catalogue`.
 */
const isWord = (queryWord: string, word: string) => {
  const [shorter, longer] = queryWord.length <= word.length ? [queryWord, word] : [word, queryWord]
  return longer === shorter ||
    (longer.startsWith(shorter) && shorter.length >= leastLetters && shortEnding.test(longer.slice(shorter.length)))
}

/**
 * Those of `words` that `texts`, a result's title, snippet, displayed URL
 * and destination, hold: as a word of theirs, segmented as the query is,
 * or, for a word of a script that joins its words, anywhere in them.
 */
export const wordsHeld = (words: ReadonlySet<string>, texts: ReadonlyArray<string | undefined>) => {
  const text = normalized(texts.filter((part) => part !== undefined).join(" "))
  const textWords = wordsOf(text)
  return new Set(
    [...words].filter((word) =>
      denseScript.test(word) ? text.includes(word) : textWords.some((textWord) => isWord(word, textWord))
    )
  )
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

/** A URL's scheme and the `//` after it, as a URL or a displayed URL starts with it. */
const scheme = /^[a-z][a-z\d+.-]*:\/\//iu

/**
 * A URL as a result's text is judged by, its destination's or the one the
 * page displays: without its scheme, which every result's URL shares, and
 * with its percent-encoding decoded, so that a word of the query in another
 * script than Latin reads as written.
 */
const urlText = (url: string | undefined) => url === undefined ? undefined : decodedRuns(url.replace(scheme, ""))

/** The texts `result` is judged by. */
const textsOf = (
  result: JudgedResult
) => [result.title, result.snippet, urlText(result.displayedUrl), urlText(result.url)]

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
 * still answers it.
 */
export const sameQuery = (query: string, echoed: string) => plainQuery(query) === plainQuery(echoed)

const plainQuery = (text: string) => normalized(text).replace(/\s+/gu, " ").trim()

/**
 * Why the results a results page of `query` adds to a Search are degraded,
 * if they are: `returned`, those the Search would return of them, at most
 * the `wanted` it wants; and `usable`, every one it could return. The
 * query has no word to judge them by; a first page adds fewer than five,
 * or than the Search wants when that is fewer; more than half of the
 * returned results' titles are mostly in another script than the query and
 * its language (`scriptsOf`); under half of the returned results hold a
 * word of the query in their title, snippet, displayed URL or destination;
 * or half of the query's words or fewer are held by any usable result.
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
 */
export const degradationOf = (
  { language, page, query }: PageQuery,
  returned: ReadonlyArray<JudgedResult>,
  usable: ReadonlyArray<JudgedResult>,
  wanted: number
): ResultsDegradation | undefined => {
  const words = queryWords(query)
  if (words.size === 0) return "nothingToJudge"
  if (page === 0 && returned.length < Math.min(leastFirstPageResults, wanted)) return "thin"
  const allowed = scriptsOf(query, language)
  if (
    allowed !== undefined &&
    returned.filter((result) => inOtherScripts(allowed, result.title)).length * 2 > returned.length
  ) return "decoys"
  const onTopic = returned.filter((result) => wordsHeld(words, textsOf(result)).size > 0).length
  if (onTopic * 2 < returned.length) return "offTopic"
  const held = new Set(usable.flatMap((result) => [...wordsHeld(words, textsOf(result))]))
  return held.size * 2 <= words.size ? "offTopic" : undefined
}
