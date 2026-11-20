// SPDX-License-Identifier: AGPL-3.0-only
import {
  childrenOf,
  inNoscript,
  isComment,
  isDocumentType,
  isElement,
  isHtmlIn,
  isQuirksMode,
  isText,
  type Place,
  placeWithin
} from "./Parsing.ts"

// A document type that asks a parser for quirks mode: HTML 4.01
// Transitional's public identifier, with no system identifier.
const quirksDocumentType = `<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">`

// Elements that hold nothing and have no end tag.
const voidElements = new Set([
  "area",
  "base",
  "basefont",
  "bgsound",
  "br",
  "col",
  "embed",
  "frame",
  "hr",
  "img",
  "input",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr"
])

// Elements whose text a parser reads as written, without character
// references, so it is written as it is. `<noscript>` is not one of them,
// though a parser running scripts reads it so too: the tree holds what it
// holds as elements and text, read as a browser with scripting off reads
// them, and it is written as such.
const rawTextElements = new Set(["iframe", "noembed", "noframes", "plaintext", "script", "style", "xmp"])

// Elements after whose start tag a parser drops a line feed.
const lineFeedDroppingElements = new Set(["listing", "pre", "textarea"])

/** A node still to write: where it sits, and whether its parent is an HTML raw text element. */
interface Pending {
  readonly node: Node
  readonly place: Place
  readonly inRawText: boolean
}

// A carriage return is written as a character reference, beyond the
// standard, since a parser reads a written one as a line feed.
const references: Readonly<Record<string, string>> = {
  "\r": "&#13;",
  "&": "&amp;",
  "\u00a0": "&nbsp;",
  "\"": "&quot;",
  "<": "&lt;",
  ">": "&gt;"
}

const escapeText = (text: string): string => text.replace(/[\r&\u00a0<>]/g, (character) => references[character] ?? "")

const escapeAttribute = (value: string): string =>
  value.replace(/[\r&\u00a0"<>]/g, (character) => references[character] ?? "")

const startTagOf = (element: Element): string =>
  `<${element.localName}${
    [...element.attributes].map((attribute) => ` ${attribute.name}="${escapeAttribute(attribute.value)}"`).join("")
  }>`

/**
 * What a document or an element holds, as HTML that a parser reads back as
 * the same nodes, whether or not it runs scripts, as `scripting` says: a
 * document whole, and an element without its own tags, as `innerHTML`
 * writes it. It is written as the HTML standard serializes nodes: text
 * escaped wherever a parser would read it as markup, as in a `<title>` or a
 * `<textarea>`, and written as it is where a parser reads it so.
 *
 * Three parts go beyond the standard, so that the nodes read back the same:
 * a carriage return is written as a character reference; a line feed that
 * starts a `<pre>`, `<textarea>` or `<listing>` is written twice, since a
 * parser drops one after the start tag; and a `<plaintext>`'s text ends what
 * is written of it, since a parser reads everything after its start tag as
 * its text. For a parser running scripts, which reads a `<noscript>` as its
 * text up to `</noscript>`, one in a `<noscript>` ends there, and the HTML
 * goes on after the `<noscript>`; anywhere else, the HTML ends with its
 * text. What follows a `<plaintext>` before that end is left out, as no HTML
 * can express it: in a parsed page, the table a parser moved the
 * `<plaintext>` out of, with the cells written before it, or content that
 * flattened shadow roots put there.
 *
 * Elements are told apart by where they sit, as `Place` says, so that a
 * MathML element named as an HTML one, such as a `<style>` in `<math>`, is
 * written as MathML's: its text escaped, its content and end tag written.
 * The children of the document or element given sit among HTML's elements.
 *
 * As the HTML standard says, a parsed tree need not read back the same once
 * written, and some pages do not, among them:
 * - A page read in quirks mode, as an old document type asks, unless
 *   `keepQuirksMode` says to keep it there. Every document type is written
 *   as `<!DOCTYPE html>`, as `parseDocument` keeps it, so it reads back in
 *   no-quirks mode, where a `<table>` closes an open `<p>`. With
 *   `keepQuirksMode`, a document read in quirks mode has its document type
 *   written as one that asks for quirks mode instead.
 * - For a parser running scripts, a `<noscript>` inside another one, when an
 *   element closed it inside the outer one's text: its end tag ends the
 *   outer one when read back, and what followed it there becomes page
 *   content.
 * - A form that a misplaced end tag left inside another, which the parser
 *   ignores when read back.
 *
 * The nodes are walked without recursion, so that no depth can overflow the
 * stack.
 */
export const serialize = (
  node: Document | Element,
  options: { readonly scripting: boolean; readonly keepQuirksMode?: boolean }
): string => {
  const parts: Array<string> = []
  // Nodes still to write, and the end tags between them, last first.
  const pending: Array<Pending | string> = childrenOf(node).toReversed().map((child) => ({
    node: child,
    place: "html",
    inRawText: false
  }))
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    if (typeof entry === "string") {
      parts.push(entry)
      continue
    }
    const next = entry.node
    if (isText(next)) {
      parts.push(entry.inRawText ? next.data : escapeText(next.data))
    } else if (isComment(next)) {
      parts.push(`<!--${next.data}-->`)
    } else if (isDocumentType(next)) {
      const quirks = options.keepQuirksMode === true && next.ownerDocument !== null && isQuirksMode(next.ownerDocument)
      parts.push(quirks ? quirksDocumentType : `<!DOCTYPE ${next.name}>`)
    } else if (isElement(next)) {
      const html = isHtmlIn(next, entry.place)
      parts.push(startTagOf(next))
      if (html && next.localName === "plaintext") {
        parts.push(next.textContent ?? "")
        if (!options.scripting || !inNoscript(next)) break
        // Skip what is left in the `<noscript>`, its end tags included, up
        // to its own.
        let skipped = pending.pop()
        while (skipped !== undefined && skipped !== "</noscript>") skipped = pending.pop()
        if (skipped === undefined) break
        parts.push(skipped)
        continue
      }
      if (html && voidElements.has(next.localName)) continue
      const children = childrenOf(next)
      const first = children[0]
      const startsWithLineFeed = first !== undefined && isText(first) && first.data.startsWith("\n")
      if (startsWithLineFeed && html && lineFeedDroppingElements.has(next.localName)) parts.push("\n")
      // One at a time: spread into one call, a long list of children
      // overflows the stack.
      pending.push(`</${next.localName}>`)
      const place = placeWithin(next, html)
      const inRawText = html && rawTextElements.has(next.localName)
      for (const child of children.toReversed()) pending.push({ node: child, place, inRawText })
    }
  }
  return parts.join("")
}
