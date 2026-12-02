// SPDX-License-Identifier: AGPL-3.0-only
import { Schema } from "effect"

// The destinations the backends' property tests wrap in each engine's
// redirect link, drawn alike for every backend.

// A character of text a page may hold, as a code point: printable ASCII
// but the space, one of the Basic Multilingual Plane past ASCII but the
// surrogates, or one past that plane. The fuzzer takes each of the three
// in about a third of its draws, so about two characters in three are
// outside ASCII, and a text of two or more holds one nearly every time.
const CodePoint = Schema.Union([
  Schema.Int.check(Schema.isBetween({ minimum: 0x21, maximum: 0x7e })),
  Schema.Int.check(Schema.isBetween({ minimum: 0xa0, maximum: 0xd7ff })),
  Schema.Int.check(Schema.isBetween({ minimum: 0x10000, maximum: 0x10ffff }))
])
const Text = Schema.Array(CodePoint).check(Schema.isMaxLength(12))

/**
 * A destination as a page can write it, its characters outside ASCII
 * written as they are, not escaped: the scheme, a port, a query and a
 * fragment each come in about half of the draws.
 */
export const Destination = Schema.Struct({
  https: Schema.Boolean,
  host: Schema.Literals(["example.com", "www.example.org", "sub.example.net", "xn--bcher-kva.example", "127.0.0.1"]),
  port: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))),
  path: Text,
  query: Schema.UndefinedOr(Text),
  fragment: Schema.UndefinedOr(Text)
})

/** The text `codePoints` make. */
const textOfCodePoints = (codePoints: ReadonlyArray<number>) => String.fromCodePoint(...codePoints)

/** `parts` as a page writes the destination. */
export const writtenDestination = (parts: typeof Destination.Type) =>
  `${parts.https ? "https" : "http"}://${parts.host}${parts.port === undefined ? "" : `:${parts.port}`}/${
    textOfCodePoints(parts.path)
  }${parts.query === undefined ? "" : `?${textOfCodePoints(parts.query)}`}${
    parts.fragment === undefined ? "" : `#${textOfCodePoints(parts.fragment)}`
  }`
