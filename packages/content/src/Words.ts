// SPDX-License-Identifier: AGPL-3.0-only
import { linksAsText } from "./MarkdownLinks.ts"

// A letter of a script that sets no spaces between words, so that one run of
// letters can be a whole sentence.
const unspacedLetter = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}])/gu

/**
 * Text as compared, for whether one text holds another, as words apart by
 * one space: lower case, every run of what is not a letter, a mark or a
 * digit a space, so that Markdown's escapes and formatting, and a page's
 * own punctuation, compare alike, and each letter of a script that sets no
 * spaces between words a word of its own.
 */
export const comparable = (text: string): string =>
  text.toLowerCase().replace(unspacedLetter, " $1 ").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim()

/** The words of `text` as `comparable` reads them, in order; none for text with no letter, mark or digit. */
export const comparableWordsIn = (text: string): Array<string> => {
  const words = comparable(text)
  return words === "" ? [] : words.split(" ")
}

/**
 * The words of Markdown as the completeness check compares texts: its images
 * and links read as their text, then `comparable`'s words, in order; none
 * for Markdown with no letter, mark or digit. The score that decides whether
 * `auto` may return a read early counts runs of them.
 */
export const comparableWordsOf = (markdown: string): Array<string> => comparableWordsIn(linksAsText(markdown))
