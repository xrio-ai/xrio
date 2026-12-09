// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Whether a results page's results are about the query asked: the query's
 * words, whether a result holds one, and whether a text is written in
 * another script than the query. A backend reads with them a page the
 * search engine may have served degraded, as one with results for another
 * query or decoys in their place.
 */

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

const letterOrDigit = /[\p{L}\p{N}]/gu

/**
 * Scripts that write a word in one or two characters, whose short words
 * still say what a query is about.
 */
const denseScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

const segmenter = new Intl.Segmenter("und", { granularity: "word" })

/**
 * `text` as words are compared in: NFKC-normalized, so that a full-width or
 * compatibility form reads as its plain one, and lowercased.
 */
export const normalized = (text: string) => text.normalize("NFKC").toLowerCase()

/**
 * The words of `query` that say what it is about: its word-like segments by
 * Unicode word segmentation, normalized, each once, leaving out the stop
 * words, and words of fewer than three characters in a script that spaces
 * its words, such as `uk` or `tv`, which too many texts hold by chance.
 * Numbers count. Empty for a query with nothing to judge a result by.
 */
export const queryWords = (query: string): ReadonlySet<string> =>
  new Set(
    [...segmenter.segment(normalized(query))].flatMap(({ isWordLike, segment }) =>
      isWordLike === true && !stopWords.has(segment) &&
        ((segment.match(letterOrDigit)?.length ?? 0) >= leastLetters || denseScript.test(segment))
        ? [segment]
        : []
    )
  )

/**
 * Whether `texts`, a result's title, snippet and destination, hold one of
 * `words` anywhere, so that a word of the query inside a longer one, as a
 * destination's path writes it, counts.
 */
export const holdsAWord = (words: ReadonlySet<string>, texts: ReadonlyArray<string | undefined>) => {
  const text = normalized(texts.filter((part) => part !== undefined).join(" "))
  for (const word of words) if (text.includes(word)) return true
  return false
}

/**
 * The scripts letters are told apart by, with the scripts of Chinese and
 * Japanese as one, since a Japanese text mixes them.
 */
const scripts: ReadonlyArray<RegExp> = [
  /\p{Script=Latin}/u,
  /\p{Script=Cyrillic}/u,
  /\p{Script=Greek}/u,
  /\p{Script=Armenian}/u,
  /\p{Script=Georgian}/u,
  /\p{Script=Hebrew}/u,
  /\p{Script=Arabic}/u,
  /\p{Script=Devanagari}/u,
  /\p{Script=Bengali}/u,
  /\p{Script=Gurmukhi}/u,
  /\p{Script=Gujarati}/u,
  /\p{Script=Tamil}/u,
  /\p{Script=Telugu}/u,
  /\p{Script=Kannada}/u,
  /\p{Script=Malayalam}/u,
  /\p{Script=Thai}/u,
  /\p{Script=Hangul}/u,
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u
]

/** The index in `scripts` of `character`'s script; `undefined` for a letter of none of them. */
const scriptOf = (character: string) => {
  const index = scripts.findIndex((script) => script.test(character))
  return index === -1 ? undefined : index
}

const lettersOf = (text: string): ReadonlyArray<string> => text.match(/\p{L}/gu) ?? []

/**
 * The scripts `query`'s letters are written in; `undefined` when it has no
 * letter, or one in a script not told apart, so that no text can be judged
 * to be in another script than it.
 */
export const scriptsOf = (query: string): ReadonlySet<number> | undefined => {
  const found = new Set<number>()
  for (const character of lettersOf(query)) {
    const script = scriptOf(character)
    if (script === undefined) return undefined
    found.add(script)
  }
  return found.size === 0 ? undefined : found
}

/**
 * Whether more than half of `text`'s letters are in none of `queryScripts`,
 * a letter in a script not told apart among them; never for a text with no
 * letter.
 */
export const inOtherScripts = (queryScripts: ReadonlySet<number>, text: string) => {
  const letters = lettersOf(text)
  const other = letters.filter((character) => {
    const script = scriptOf(character)
    return script === undefined || !queryScripts.has(script)
  })
  return other.length * 2 > letters.length
}

/**
 * Whether `echoed`, the query a results page shows it answered, is `query`:
 * normalized, with their runs of white space made one and their ends
 * trimmed, so that a page that writes the query's case or spacing otherwise
 * still answers it.
 */
export const sameQuery = (query: string, echoed: string) => plainQuery(query) === plainQuery(echoed)

const plainQuery = (text: string) => normalized(text).replace(/\s+/gu, " ").trim()
