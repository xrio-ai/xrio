// SPDX-License-Identifier: MIT

/**
 * `text` cut to its first `maxLength` characters, as JavaScript counts a
 * string's length, one fewer where the cut would split a character in two,
 * with how many characters were left out: none when it fits.
 */
export const cutAt = (text: string, maxLength: number): { readonly kept: string; readonly left: number } => {
  if (text.length <= maxLength) return { kept: text, left: 0 }
  const last = text.charCodeAt(maxLength - 1)
  const next = text.charCodeAt(maxLength)
  // A high surrogate followed by a low one is a character the cut would split; an unpaired one is kept.
  const splits = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
  const end = splits ? maxLength - 1 : maxLength
  return { kept: text.slice(0, end), left: text.length - end }
}

/**
 * What a text ends with, or is sent as, where what may hold a URL's secrets,
 * its query, fragment or user info, was left out of it, so that a reader
 * knows it is not whole.
 */
export const urlSecretsLeftOut = "[cut: what may hold a URL's secrets left out]"

/** What a cut text's reader is told of the `left` characters left out of it. */
export const leftOut = (left: number): string =>
  `[cut: ${left.toLocaleString("en-US")} more ${left === 1 ? "character" : "characters"} left out]`
