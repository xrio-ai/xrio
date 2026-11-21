// SPDX-License-Identifier: AGPL-3.0-only

/**
 * How many characters `JSON.stringify` writes for `text`, its quotes
 * included, counted without writing it: one for most characters; two for a
 * quote, a backslash, and the five control characters JSON has a short
 * escape for; six for every other character below U+0020 and for a
 * surrogate without its pair, which `JSON.stringify` writes as `\uXXXX`.
 */
export const jsonLength = (text: string): number => jsonWidth(text) + 2

/**
 * How many characters `JSON.stringify` writes for `text` without its quotes,
 * as `jsonLength` counts them, with each code unit `written` gives a width
 * counted as that many instead: as a writer that escapes it writes it, such
 * as HTML's `&amp;` for `&`, when what it writes holds no character JSON
 * escapes. A code unit `written` gives 0 is counted as JSON writes it.
 */
export const jsonWidth = (text: string, written?: Uint8Array): number => {
  if (written === undefined) return plainJsonWidth(text)
  let length = 0
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    const width = written?.[code] ?? 0
    if (width > 0) length += width
    else if (code >= 0x20 && code !== 0x22 && code !== 0x5c && (code < 0xd800 || code > 0xdfff)) length += 1
    else if (code === 0x22 || code === 0x5c || (code >= 0x08 && code <= 0x0d && code !== 0x0b)) length += 2
    else if (code < 0x20) length += 6
    else if (code <= 0xdbff && isLowSurrogate(text.charCodeAt(index + 1))) {
      length += 2
      index++
    } else length += 6
  }
  return length
}

// `jsonWidth` with no code unit written otherwise: its own loop, which
// looks nothing up, a quarter faster on a text of 32 Mi characters.
const plainJsonWidth = (text: string): number => {
  let length = text.length
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code >= 0x20 && code !== 0x22 && code !== 0x5c && (code < 0xd800 || code > 0xdfff)) continue
    if (code === 0x22 || code === 0x5c || (code >= 0x08 && code <= 0x0d && code !== 0x0b)) length += 1
    else if (code < 0x20) length += 5
    else if (code <= 0xdbff && isLowSurrogate(text.charCodeAt(index + 1))) index++
    else length += 5
  }
  return length
}

const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff

/**
 * How many characters `JSON.stringify` writes for `texts`, an array of
 * strings: its brackets, its commas and each string.
 */
export const jsonArrayLength = (texts: ReadonlyArray<string>): number =>
  texts.reduce((length, text) => length + jsonLength(text), 2 + Math.max(0, texts.length - 1))

/**
 * How many characters `JSON.stringify` writes for `record`, an object of
 * strings: its braces, and each key and value, with their colons and the
 * commas between them; a key whose value is undefined is left out, as
 * `JSON.stringify` leaves it out.
 */
export const jsonObjectLength = (record: { readonly [key: string]: string | undefined }): number => {
  const entries = Object.entries(record).filter((entry): entry is [string, string] => entry[1] !== undefined)
  return entries.reduce(
    (length, [key, value]) => length + jsonLength(key) + 1 + jsonLength(value),
    2 + Math.max(0, entries.length - 1)
  )
}
