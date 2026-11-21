// SPDX-License-Identifier: AGPL-3.0-only
import { Schema } from "effect"

/** A page could not be read at all, or its URL is not an absolute http or https URL. */
export class UnreadableContent extends Schema.TaggedError<UnreadableContent>()("UnreadableContent", {
  reason: Schema.String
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
 * Why Content could not read a page: it could not be read at all, or it
 * nests deeper, or makes more elements, than Content parses.
 */
export const ReadFailure = Schema.Union([UnreadableContent, PageTooDeep, PageTooManyElements])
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
