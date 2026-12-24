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
 * of it: under half.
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
 * The share of the page's words under which a main content is a small share
 * of the page (`holdsSmallShare`): under 30%. Measured on 49 pages with the
 * main content a person picked, any share from 26% to 41% flags the same six,
 * five whose main content held under a third of the words the person picked
 * and one short article on a page of long surroundings; of 2,629 main
 * contents found on pages a browser read, 20% flags 3.2%, 30% 7.0% and 40%
 * 13.3%. Of those three, 30% is the lowest inside that range, so it flags
 * those six with the fewest flags elsewhere.
 */
const leastShareOfPage = 0.3

/**
 * The share of the words the page whose body is `body` shows outside its
 * frame (`textBesideFrameOf`) that a main content whose words are `given`
 * holds, what a reader sees read as `unseenByReader` (`unseenByReaderIn`)
 * says, and a side panel counted only where it holds the heading that names
 * the page by `title`, as the part under the heading is read.
 */
export const shareOfPageGiven = (
  given: ReadonlyArray<string>,
  body: Element,
  unseenByReader: (node: Node) => boolean,
  title: string | undefined
): number => shareGivenOf(textBesideFrameOf(body, unseenByReader, title), given)

/**
 * Whether a main content that holds `share` of the page's words
 * (`shareOfPageGiven`) may leave out most of what stands under the page's
 * own heading, so that the part under it is worth finding (`leavesOut`):
 * under half. A heuristic, which saves the search on most pages: of 3,982
 * pages a browser read, a main content held under half of the words under
 * the page's heading on 116, and on each of them under half of the words the
 * page shows outside its frame too. A main content can hold most of the
 * page's words and still leave out most of the part under its heading, as a
 * long list does beside one of its items opened in a dialog: such a page is
 * not read.
 */
export const mayLeaveOut = (share: number): boolean => share < leastShareGiven

/**
 * Whether a main content that holds `share` of the page's words
 * (`shareOfPageGiven`) is a small share of the page, whatever its heading
 * (`Warning`'s `smallShareOfPage`): under `leastShareOfPage`. A listing's
 * page whose main content was found in a block of prose beside its items
 * holds so, as does one whose heading names it otherwise than its title, or
 * whose items stand outside the part around its heading, which
 * `leavesOut` cannot read.
 */
export const holdsSmallShare = (share: number): boolean => share < leastShareOfPage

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
