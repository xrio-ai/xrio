// SPDX-License-Identifier: AGPL-3.0-only
import { Format } from "@xrio/contract"
import { Schema } from "effect"

/** A page could not be read at all, or its URL is not an absolute http or https URL. */
export class UnreadableContent extends Schema.TaggedError<UnreadableContent>()("UnreadableContent", {
  reason: Schema.String
}) {}

/**
 * A page took more memory to read than a Content worker has: its worker ran
 * out of heap reading it while holding no other page's parse, and so on the
 * page alone.
 */
export class PageTooLarge extends Schema.TaggedError<PageTooLarge>()("PageTooLarge", {}) {}

/**
 * A page's Formats would be longer than one result holds, `maxFormatsLength`
 * characters of JSON, or its text cannot be read for its Verdict, so none
 * of them is returned. What `passed` its bound:
 * a Format, as it was made; the page's HTML, which is not parsed when it is
 * longer than the bound (`page`); the page's URLs, once made absolute,
 * which every Format but `rawHtml` is made from (`absoluteUrls`); or the
 * text its Verdict is read from, which the signals normalize as one string,
 * past not the Formats' bound but the longest string JavaScript holds
 * (`verdictText`), so that the page cannot be judged at all.
 */
export class FormatsTooLong extends Schema.TaggedError<FormatsTooLong>()("FormatsTooLong", {
  passed: Schema.Union([Format, Schema.Literals(["page", "absoluteUrls", "verdictText"])]),
  maxLength: Schema.Number
}) {}

/**
 * A page holds more elements open inside one another than Content parses,
 * `maxDepth`: its parse stopped there, since each element it opens deeper
 * takes longer to parse.
 */
export class PageTooDeep extends Schema.TaggedError<PageTooDeep>()("PageTooDeep", {
  maxDepth: Schema.Int
}) {}

/**
 * A page makes more elements than Content parses for its length,
 * `maxElements` for `characters` characters (`maxPageElements`): its parse
 * stopped there, since only the parser's own copies of elements can make
 * that many, and they can make them with the square of the page's size.
 */
export class PageTooManyElements extends Schema.TaggedError<PageTooManyElements>()("PageTooManyElements", {
  characters: Schema.Int,
  maxElements: Schema.Int
}) {}

/** A page Content's parse stops at: one that nests too deep, or makes too many elements for its length. */
export type PageRefused = PageTooDeep | PageTooManyElements

/**
 * What a page Content's parse stopped at does, which `refusalMessage` puts
 * after its name: "holds more than 4,096 elements open inside one another",
 * or "makes more than 517 elements from its 1,022 characters, one for each
 * two characters and 6".
 */
export const refusalOf = (error: PageRefused): string =>
  error._tag === "PageTooDeep"
    ? `holds more than ${error.maxDepth.toLocaleString("en-US")} elements open inside one another`
    : `makes more than ${error.maxElements.toLocaleString("en-US")} elements from its ${
      error.characters.toLocaleString("en-US")
    } characters, one for each two characters and 6`

/**
 * The sentence saying that `page`, which names a page, is one Content's parse
 * stops at: "<page> holds more than 4,096 elements open inside one another,
 * more than Xrio parses", or "<page> makes more than 517 elements from its
 * 1,022 characters, one for each two characters and 6, more than Xrio parses".
 */
export const refusalMessage = (page: string, error: PageRefused): string =>
  `${page} ${refusalOf(error)}, more than Xrio parses`

/**
 * Why Content could not read a page: it could not be read at all, it nests
 * deeper, or makes more elements, than Content parses, its Formats or its
 * HTML are longer than one result holds, or it takes more memory to read
 * than a Content worker has.
 */
export const ReadFailure = Schema.Union([
  UnreadableContent,
  PageTooDeep,
  PageTooManyElements,
  FormatsTooLong,
  PageTooLarge
])
export type ReadFailure = typeof ReadFailure.Type

/**
 * A PDF whose text cannot be read: one that needs a password to open, one
 * too damaged for the reader to recover, or one too large to read within
 * the memory its reader is given.
 */
export class UnreadablePdf extends Schema.TaggedError<UnreadablePdf>()("UnreadablePdf", {
  reason: Schema.Literals(["needsPassword", "damaged", "tooLarge"]),
  /** What the reader reported, for a damaged PDF. */
  detail: Schema.String
}) {}
