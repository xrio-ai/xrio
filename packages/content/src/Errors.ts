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
 * The sentence saying that `page`, which names a page, nests deeper than
 * Content parses: "<page> holds more than 4,096 elements open inside one
 * another, more than Xrio parses".
 */
export const pageTooDeepMessage = (page: string, error: PageTooDeep): string =>
  `${page} holds more than ${
    error.maxDepth.toLocaleString("en-US")
  } elements open inside one another, more than Xrio parses`

/**
 * Why Content could not read a page: it could not be read at all, or it
 * nests deeper than Content parses.
 */
export const ReadFailure = Schema.Union([UnreadableContent, PageTooDeep])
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
