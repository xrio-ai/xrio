// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a parser of a wire format read from the start of some bytes: a value
 * and how many bytes it took, or that there are too few bytes yet, or that
 * they hold what the format never sends.
 */
export type Parsed<A> =
  | { readonly _tag: "Read"; readonly value: A; readonly length: number }
  | { readonly _tag: "Incomplete" }
  | { readonly _tag: "Malformed"; readonly reason: string }

/** `value`, read from `length` bytes. */
export const read = <A>(value: A, length: number): Parsed<A> => ({ _tag: "Read", value, length })

/** Too few bytes yet. */
export const incomplete: Parsed<never> = { _tag: "Incomplete" }

/** Bytes the format never sends, for `reason`. */
export const malformed = (reason: string): Parsed<never> => ({ _tag: "Malformed", reason })
