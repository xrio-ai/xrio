// SPDX-License-Identifier: AGPL-3.0-only

// Markdown's images and links, each read as its text alone, as two regular
// expressions read them, an image's, then a link's:
//
//   !\[((?:\\[\s\S]|[^\\\]])*)\]\((?:<[^<>\n]*>|(?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)
//    \[((?:\\[\s\S]|[^\\\]])*)\]\((?:<[^<>\n]*>|(?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)
//
// each replaced by its label everywhere it matches. A label holds what the
// renderer escaped, such as `\[PDF\]`, and an address is one the renderer
// wrote in angle brackets, as it does one with parentheses, or one with
// parentheses up to two deep. The lengths a read's checks count were set by
// those expressions, so each read here is theirs, character for character;
// but a search by them reads the rest of the text again from each `[` that
// starts no link, as a code listing's brackets can, which takes time in the
// square of the text's length. The reads below find the same matches in time
// linear in it.

const backslash = 0x5c
const closingBracket = 0x5d
const openingParenthesis = 0x28
const closingParenthesis = 0x29
const lessThan = 0x3c
const greaterThan = 0x3e
const lineFeed = 0x0a

/**
 * Where the label that starts at `from` ends, at its `]`, or -1 if none
 * does: a `\` and the code unit after it are the label's, whatever that is,
 * and so is any other code unit but `]`.
 *
 * Every `[` inside a label ends its own label at the same `]`: the code unit
 * after it is where the label read from the first `[` goes on, since a `[` is
 * never a `\` that takes the code unit after it.
 */
const labelEndOf = (text: string, from: number): number => {
  for (let at = from; at < text.length; at++) {
    const code = text.charCodeAt(at)
    if (code === closingBracket) return at
    if (code === backslash) at++
  }
  return -1
}

/**
 * Where the address that starts at `from`, after a label's `](`, ends, past
 * its `)`, or -1 if it is none: in angle brackets, with no `<`, `>` or line
 * feed (`\n`) between them, a carriage return allowed, and the `)` right
 * after the `>`; otherwise anything up to its first `)` outside parentheses
 * nested at most two deep, line breaks included.
 *
 * Each of these reads takes one way through the text, and a regular
 * expression's backtracking finds no other. A read in angle brackets stops
 * at the next one's `<`. A read of the other form that passes a later
 * address's `(` goes on one level deeper than the later one's read, so at
 * most three reads of that form, at depths 0, 1 and 2, pass any place in
 * the text, beside at most one read in angle brackets.
 */
const addressEndOf = (text: string, from: number): number => {
  if (text.charCodeAt(from) === lessThan) {
    let at = from + 1
    for (; at < text.length; at++) {
      const code = text.charCodeAt(at)
      if (code === lessThan || code === greaterThan || code === lineFeed) break
    }
    if (text.charCodeAt(at) === greaterThan && text.charCodeAt(at + 1) === closingParenthesis) return at + 2
  }
  let depth = 0
  for (let at = from; at < text.length; at++) {
    const code = text.charCodeAt(at)
    if (code === openingParenthesis) {
      if (depth === 2) return -1
      depth++
    } else if (code === closingParenthesis) {
      if (depth === 0) return at + 1
      depth--
    }
  }
  return -1
}

/**
 * `text` with each link that starts with `start`, `![` or `[`, read as its
 * label, from the left, a link found taking the text up to its end, as a
 * global search finds them.
 */
const labelsOf = (text: string, start: "![" | "["): string => {
  const read: Array<string> = []
  let copied = 0
  for (let at = text.indexOf(start); at !== -1;) {
    const label = at + start.length
    const close = labelEndOf(text, label)
    // No `]` ends this label, so none ends a label that starts after it.
    if (close === -1) break
    const end = text.charCodeAt(close + 1) === openingParenthesis ? addressEndOf(text, close + 2) : -1
    if (end === -1) {
      // A link starting inside this label ends its label at the same `]`,
      // and fails as this one does.
      at = text.indexOf(start, close + 1)
      continue
    }
    read.push(text.slice(copied, at), text.slice(label, close))
    copied = end
    at = text.indexOf(start, end)
  }
  read.push(text.slice(copied))
  return read.join("")
}

/**
 * Markdown with each image and link read as its text: images first, so that
 * a link around an image is read once the image is.
 */
export const linksAsText = (markdown: string): string => labelsOf(labelsOf(markdown, "!["), "[")
