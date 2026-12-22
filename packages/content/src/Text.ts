// SPDX-License-Identifier: AGPL-3.0-only
import { childrenOf, descendantsOf, isElement, isText } from "./Parsing.ts"

// Elements set apart from what surrounds them by a blank line, and those that
// only start a new line, as a reader sees them on the page.
const paragraphs = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "details",
  "dl",
  "fieldset",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul"
])
const lines = new Set(["caption", "dd", "div", "dt", "figcaption", "legend", "li", "option", "summary", "tr"])
const cells = new Set(["td", "th"])

/**
 * Whether an element sets the words inside it apart from those around it,
 * as `textOf` writes it: a paragraph, a line of its own, a table cell or a
 * line break. Text around any other element runs on, so that a word split
 * by inline markup, as `<b>l</b>antern`, stays one word.
 */
export const setsWordsApart = (element: Element): boolean =>
  paragraphs.has(element.localName) || lines.has(element.localName) || cells.has(element.localName) ||
  element.localName === "br"

/** Builds text from pieces, keeping at most one blank line between blocks and no space at a line's ends. */
class TextBuilder {
  // The text so far, as pieces that are never empty, joined once at the end:
  // trimming the whole text at each block's end, as one string, would copy it
  // each time, in time that grows with the square of its length.
  private readonly pieces: Array<string> = []
  // The line breaks owed before the next text: 1 for a new line, 2 for a blank line.
  private owed = 0

  /** Adds running text, in which every run of white space is one space. */
  addInline(raw: string): void {
    const collapsed = raw.replace(/\s+/g, " ")
    // A space is not needed where a line starts or a space already is.
    const atBoundary = this.owed > 0 || this.pieces.length === 0 || this.pieces.at(-1)?.endsWith(" ") === true
    this.addVerbatim(atBoundary ? collapsed.trimStart() : collapsed)
  }

  /** Adds text exactly as written, as in `<pre>`. */
  addVerbatim(text: string): void {
    if (text === "") return
    if (this.owed > 0 && this.pieces.length > 0) {
      this.trimEnd()
      this.pieces.push("\n".repeat(this.owed))
    }
    this.owed = 0
    this.pieces.push(text)
  }

  /** Removes the white space at the end of the text so far, from its last pieces alone. */
  private trimEnd(): void {
    for (let last = this.pieces.pop(); last !== undefined; last = this.pieces.pop()) {
      const trimmed = last.trimEnd()
      if (trimmed !== "") {
        this.pieces.push(trimmed)
        return
      }
    }
  }

  /** Ends the current block: with a blank line after a paragraph, or else with a new line. */
  endBlock(paragraph: boolean): void {
    this.owed = Math.max(this.owed, paragraph ? 2 : 1)
  }

  /** A line break, `<br>`: two in a row leave a blank line. */
  breakLine(): void {
    this.owed = Math.min(this.owed + 1, 2)
  }

  toString(): string {
    return this.pieces.join("").replace(/[ \t]+\n/g, "\n").trim()
  }
}

/** The text of a `<pre>`: its text exactly as written, with a new line for each `<br>`. */
const preformattedTextOf = (pre: Element): string =>
  descendantsOf(pre)
    .map((node) => isText(node) ? node.data : isElement(node) && node.localName === "br" ? "\n" : "")
    .join("")

/**
 * The text of an element as a reader sees it: paragraphs and headings apart
 * by a blank line, list items and table rows on lines of their own, table
 * cells apart by a space, and `<pre>` exactly as written.
 */
export const textOf = (root: Element): string => {
  const builder = new TextBuilder()
  // Each entry is a node to enter, or an element whose end is reached.
  const pending: Array<{ readonly node: Node; readonly leaving: boolean }> = childrenOf(root)
    .toReversed()
    .map((node) => ({ node, leaving: false }))
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { leaving, node } = entry
    if (isText(node)) {
      builder.addInline(node.data)
      continue
    }
    if (!isElement(node)) continue
    const name = node.localName
    const block = paragraphs.has(name) || lines.has(name)
    if (leaving) {
      if (block) builder.endBlock(paragraphs.has(name))
      continue
    }
    if (name === "br") {
      builder.breakLine()
      continue
    }
    if (block) builder.endBlock(paragraphs.has(name))
    if (cells.has(name)) builder.addInline(" ")
    if (name === "pre") {
      builder.addVerbatim(preformattedTextOf(node))
      builder.endBlock(true)
      continue
    }
    pending.push({ node, leaving: true })
    for (const child of childrenOf(node).toReversed()) pending.push({ node: child, leaving: false })
  }
  return builder.toString()
}
