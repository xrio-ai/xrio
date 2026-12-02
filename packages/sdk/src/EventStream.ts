// SPDX-License-Identifier: MIT
/**
 * The content type of a job's events as a follow reads it: whether a
 * `Content-Type` value is server-sent events', by HTTP's grammar of a media
 * type, so that an answer of another type is refused before its body is
 * read as events.
 *
 * @module
 */

/** The content type of a job's events, server-sent events, as the Engine writes it. */
const eventStream = "text/event-stream"

/** The characters of HTTP's token, which a parameter's name, and a value not quoted, are written with. */
const tokenCharacters = new Set(
  Array.from(
    "!#$%&'*+-.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
    (character) => character.charCodeAt(0)
  )
)

const isToken = (code: number) => tokenCharacters.has(code)

const semicolon = 0x3b
const equals = 0x3d
const quote = 0x22
const backslash = 0x5c

/** Whether `code` is HTTP's white space: a space or a tab. */
const isSpace = (code: number) => code === 0x20 || code === 0x09

/**
 * Whether a quoted string holds `code`, as its own or after a backslash: a
 * tab, a space, ASCII's visible characters, and each from 0x80 to 0xFF,
 * which HTTP takes as `obs-text`. A runtime's `fetch` gives a header's value
 * one character for each of its bytes, so no character above 0xFF is one.
 */
const isQuotable = (code: number) => code === 0x09 || (code >= 0x20 && code <= 0x7e) || (code >= 0x80 && code <= 0xff)

/** Where the run of `field`'s characters that `taken` holds, starting at `from`, ends: `from` itself when there is none. */
const skipped = (field: string, from: number, taken: (code: number) => boolean) => {
  let at = from
  while (at < field.length && taken(field.charCodeAt(at))) at += 1
  return at
}

/** Where the token that starts at `from` ends, or nothing when none does, as a value not quoted is one. */
const tokenEnd = (field: string, from: number): number | undefined => {
  const end = skipped(field, from, isToken)
  return end === from ? undefined : end
}

/** Where the quoted string that starts at `from`, its opening quote, ends, or nothing when it does not. */
const quotedEnd = (field: string, from: number): number | undefined => {
  let at = from + 1
  while (at < field.length) {
    let code = field.charCodeAt(at)
    if (code === quote) return at + 1
    if (code === backslash) {
      at += 1
      if (at === field.length) return undefined
      code = field.charCodeAt(at)
    }
    if (!isQuotable(code)) return undefined
    at += 1
  }
  return undefined
}

/**
 * Whether a `Content-Type` value is server-sent events', read whole by
 * HTTP's grammar of a media type, as the Python SDK reads a field.
 *
 * The type `text/event-stream`, its letters in any case by ASCII's rules,
 * then parameters or none: each a `;`, then nothing or a token, `=` and a
 * token or a quoted string, with spaces and tabs around the `;`, as RFC 9110
 * writes a media type. So a type that only begins so is refused, and so is
 * one value that holds two types, as a runtime's `fetch` joins several
 * fields, `text/event-stream; charset=utf-8, text/html`, since a comma
 * outside a quoted value is no part of a parameter. No letter outside ASCII
 * is taken for one of the type's, and no white space but HTTP's is skipped.
 * The value is read as a runtime's `fetch` gives it, one character for each
 * of its bytes, so a character above 0xFF, which is no byte, is refused.
 *
 * One pass: each step reads the character at `at` and moves it forward, and
 * none moves it back, so the time is the value's length.
 */
export const isEventStream = (field: string): boolean => {
  if (field.length < eventStream.length) return false
  for (let at = 0; at < eventStream.length; at += 1) {
    const code = field.charCodeAt(at)
    // ASCII's capital letters read as small ones, and no other character as any.
    const small = code >= 0x41 && code <= 0x5a ? code + 0x20 : code
    if (small !== eventStream.charCodeAt(at)) return false
  }
  let at = skipped(field, eventStream.length, isSpace)
  while (at < field.length) {
    if (field.charCodeAt(at) !== semicolon) return false
    at = skipped(field, at + 1, isSpace)
    const nameEnd = skipped(field, at, isToken)
    // An empty parameter: a `;` or the end comes next, which the loop reads.
    if (nameEnd === at) continue
    if (nameEnd === field.length || field.charCodeAt(nameEnd) !== equals) return false
    at = nameEnd + 1
    const valueEnd = at < field.length && field.charCodeAt(at) === quote ? quotedEnd(field, at) : tokenEnd(field, at)
    if (valueEnd === undefined) return false
    at = skipped(field, valueEnd, isSpace)
  }
  return true
}
