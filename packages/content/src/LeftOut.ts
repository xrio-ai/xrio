// SPDX-License-Identifier: AGPL-3.0-only
import { textBesideFrameOf } from "./MainContent.ts"
import { comparableWordsIn } from "./Words.ts"

/**
 * The least text, in characters, that the part of a page under its own
 * heading must show for a main content to be read against it: a heading's
 * region of a few lines, as a title, a date and a share button around a
 * short article, is no part a reader misses.
 */
const leastRegionCharacters = 200

/**
 * The share of a text's words under which a main content holds too little
 * of it: under half. Measured on 3,982 pages read by a browser, a main
 * content held under half of the words under the page's heading on 116, and
 * on every one of them under half of the words the page shows outside its
 * frame too, so that the first is read only where the second holds
 * (`mayLeaveOut`).
 */
const leastShareGiven = 0.5

/**
 * The share of `text`'s words, as `comparableWordsIn` reads them, that the
 * words of the content given, `given`, hold, each word counted as often as
 * it stands in `text`, and taken from `given` no more often than it stands
 * there; all for a text with no word.
 */
const shareGivenOf = (text: string, given: ReadonlyArray<string>): number => {
  const words = comparableWordsIn(text)
  if (words.length === 0) return 1
  const left = new Map<string, number>()
  for (const word of given) left.set(word, (left.get(word) ?? 0) + 1)
  let held = 0
  for (const word of words) {
    const count = left.get(word) ?? 0
    if (count === 0) continue
    held++
    left.set(word, count - 1)
  }
  return held / words.length
}

/**
 * Whether a main content whose words are `given` may leave out most of
 * what stands under the page's own heading, so that the part under it is
 * worth finding (`leavesOut`): it holds under half of the words the page
 * whose body is `body` shows outside its frame (`textBesideFrameOf`). A main
 * content that holds most of those holds most of any part of them.
 */
export const mayLeaveOut = (given: ReadonlyArray<string>, body: Element): boolean =>
  shareGivenOf(textBesideFrameOf(body), given) < leastShareGiven

/**
 * Whether a main content whose words are `given` leaves out most of
 * `regionText`, the text the part of the page under its own heading shows:
 * that text is `leastRegionCharacters` or longer, and the content holds
 * under half of its words.
 */
export const leavesOut = (given: ReadonlyArray<string>, regionText: string): boolean => {
  let length = 0
  for (const _ of regionText) length++
  return length >= leastRegionCharacters && shareGivenOf(regionText, given) < leastShareGiven
}
