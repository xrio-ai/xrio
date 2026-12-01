// SPDX-License-Identifier: MIT
import { Schema } from "effect"

/**
 * A check that a string holds at most `max` characters, each Unicode code
 * point counted once, as JSON Schema's `maxLength` counts them, so that the
 * document and the decoder take the same strings; the document gives the
 * bound as `maxLength`. A code point takes one or two of JavaScript's UTF-16
 * code units, so a string of more than twice the bound is refused by its
 * `length` alone, before its code points are counted, and the check reads no
 * more than that many code units of it. Refused, it gives `message`, which
 * quotes nothing of the string. The check aborts the string's checks when it
 * refuses it, so that no check after it reads the string, whether a request
 * is decoded, which stops at its first problem anyway, or constructed in
 * code, which runs every check.
 */
export const isAtMostCodePoints = (max: number, message: string) =>
  Schema.makeFilter(
    (text: string) => {
      if (text.length > 2 * max) return message
      let codePoints = 0
      // A code point past U+FFFF takes two code units; a lone half of one, one.
      for (let at = 0; at < text.length; at += (text.codePointAt(at) ?? 0) > 0xffff ? 2 : 1) codePoints += 1
      return codePoints > max ? message : undefined
    },
    { toJsonSchema: () => ({ maxLength: max }) },
    true
  )
