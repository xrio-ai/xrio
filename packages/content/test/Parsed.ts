// SPDX-License-Identifier: AGPL-3.0-only
import { Result } from "effect"
import { parseDocument } from "../src/Parsing.ts"

/** A page parsed as `parseDocument` parses it, for a test whose page nests within what it parses. */
export const parsed = (html: string, options: { readonly scripting: boolean }): Document =>
  Result.getOrThrow(parseDocument(html, options))
