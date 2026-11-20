// SPDX-License-Identifier: AGPL-3.0-only
import { Schema } from "effect"

/** A page could not be read at all, or its URL is not an absolute http or https URL. */
export class UnreadableContent extends Schema.TaggedError<UnreadableContent>()("UnreadableContent", {
  reason: Schema.String
}) {}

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
