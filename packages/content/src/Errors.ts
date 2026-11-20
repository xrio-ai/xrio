// SPDX-License-Identifier: AGPL-3.0-only
import { Schema } from "effect"

/** A page could not be read at all, or its URL is not an absolute http or https URL. */
export class UnreadableContent extends Schema.TaggedError<UnreadableContent>()("UnreadableContent", {
  reason: Schema.String
}) {}
