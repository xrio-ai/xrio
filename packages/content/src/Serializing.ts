// SPDX-License-Identifier: AGPL-3.0-only
import { jsonWidth } from "./JsonLength.ts"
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

/** The end tag of an element still to write, by the element's name. */
interface EndTag {
  readonly endOf: string
}

// What the serializer writes for each character it escapes, so that markup
// in text stays text: in text, and in an attribute, where `"` is escaped
// too. A carriage return is written as a character reference, beyond the
// standard, since a parser reads a written one as a line feed.
const textReferences: Readonly<Record<string, string>> = {
  "\r": "&#13;",
  "&": "&amp;",
  "\u00a0": "&nbsp;",
  "<": "&lt;",
  ">": "&gt;"
}
const attributeReferences: Readonly<Record<string, string>> = { ...textReferences, "\"": "&quot;" }

/** The characters `references` names, as one class to match each of them. */
const classOf = (references: Readonly<Record<string, string>>) =>
  new RegExp(`[${Object.keys(references).join("")}]`, "g")

/**
 * How many characters `references` writes for each code unit it escapes,
 * by code, and 0 for one it does not; none of them is a character JSON
 * escapes.
 */
const lengthsOf = (references: Readonly<Record<string, string>>): Uint8Array => {
  const lengths = new Uint8Array(0x10000)
  for (const [character, written] of Object.entries(references)) lengths[character.charCodeAt(0)] = written.length
  return lengths
}

// The most characters any escape writes for one, `&nbsp;`'s six.
const mostWritten = Math.max(...Object.values(attributeReferences).map((written) => written.length))

const textClass = classOf(textReferences)
const attributeClass = classOf(attributeReferences)
const textLengths = lengthsOf(textReferences)
const attributeLengths = lengthsOf(attributeReferences)
const asWritten = lengthsOf({})

const escapeText = (text: string): string =>
  text.replace(textClass, (character) => textReferences[character] ?? character)

const escapeAttribute = (value: string): string =>
  value.replace(attributeClass, (character) => attributeReferences[character] ?? character)

const startTagOf = (element: Element): string =>
  `<${element.localName}${
    [...element.attributes].map((attribute) => ` ${attribute.name}="${escapeAttribute(attribute.value)}"`).join("")
  }>`

/**
 * How `serializeWithin` counts what it writes: in characters, or as JSON
 * writes them, without the quotes JSON puts around the whole, so that HTML
 * a Format holds is held to what is left of the bound on Formats.
 */
export type Measure = "characters" | "json"

/**
 * How long `text` is written, with each code unit `lengths` names escaped as
 * long as it says and every other as it is, as `measure` counts it, without
 * writing it: as JSON, as `jsonWidth` counts, a reference what it is written
 * as, since it holds no character JSON escapes.
 */
const lengthOf = (text: string, lengths: Uint8Array, measure: Measure): number => {
  if (measure === "json") return jsonWidth(text, lengths)
  if (lengths === asWritten) return text.length
  let length = text.length
  for (let index = 0; index < text.length; index++) length += Math.max(0, (lengths[text.charCodeAt(index)] ?? 0) - 1)
  return length
}

/**
 * How long `startTagOf` writes `element`'s start tag, as `measure` counts
 * it, without writing it; or, `unescaped`, its length in characters with no
 * character escaped, which reads no value through.
 */
const startTagLengthOf = (element: Element, measure: Measure | "unescaped"): number => {
  // An attribute's two quotes, each two as JSON.
  const quotes = measure === "json" ? 4 : 2
  const counted = measure === "unescaped" ? "characters" : measure
  return [...element.attributes].reduce(
    (length, attribute) =>
      length + 2 + quotes + lengthOf(attribute.name, asWritten, counted) +
      (measure === "unescaped" ? attribute.value.length : lengthOf(attribute.value, attributeLengths, counted)),
    2 + lengthOf(element.localName, asWritten, counted)
  )
}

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
export const serialize = (node: Document | Element, options: SerializeOptions): string =>
  // Without a bound, every node is written.
  serializeWithin(node, options, Number.POSITIVE_INFINITY) ?? ""

/** How `serialize` writes a document or an element. */
export interface SerializeOptions {
  readonly scripting: boolean
  readonly keepQuirksMode?: boolean
}

/**
 * What `serialize` writes, or undefined once it would be longer than
 * `maxLength`, as `measure` counts it: in characters, or as JSON writes them
 * (see `Measure`). No part, a text, a start or end tag, a comment, the
 * document type, is written unless it is known to fit what is left: each is
 * counted without writing it, or, in characters, a text or a start tag that
 * fits even with every character escaped, six at most, is written and its
 * exact length counted after. So what it has written is never longer than
 * `maxLength`, and a page whose HTML grows far past what it was, as when its
 * URLs are made absolute or its text is escaped, never has more than that
 * written. The memory it takes besides is the stack of nodes and end tags
 * still to write, one small entry each, naming what the tree already holds,
 * and, at the end, the string the parts are joined into. A surrogate pair split between two text nodes is
 * counted as two lone surrogates, which only ever counts more.
 */
export const serializeWithin = (
  node: Document | Element,
  options: SerializeOptions,
  maxLength: number,
  measure: Measure = "characters"
): string | undefined => {
  const parts: Array<string> = []
  let length = 0
  const add = (part: string, counted: number) => {
    parts.push(part)
    length += counted
  }
  const fits = (counted: number) => length + counted <= maxLength
  // A part written as it is, `counted` long, made by `make` only once it
  // fits: an end tag, the document type or a line feed.
  const addAsIs = (counted: number, make: () => string): boolean => {
    if (!fits(counted)) return false
    add(make(), counted)
    return true
  }
  // An end tag, written without a function to make it, since a page has as
  // many as it has elements.
  const addEnd = (name: string): boolean => {
    const counted = 3 + lengthOf(name, asWritten, measure)
    if (!fits(counted)) return false
    add(`</${name}>`, counted)
    return true
  }
  // Nodes still to write, and the end tags between them, by their element's
  // name, last first.
  const pending: Array<Pending | EndTag> = childrenOf(node).toReversed().map((child) => ({
    node: child,
    place: "html",
    inRawText: false
  }))
  // Every part is added only once it fits, so the length never passes the
  // bound while parts are written.
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    if ("endOf" in entry) {
      if (!addEnd(entry.endOf)) return undefined
      continue
    }
    const next = entry.node
    if (isText(next)) {
      const text = next.data
      // HTML and JSON escapes can only increase the length.
      if (!fits(text.length)) return undefined
      if (measure === "characters" && fits(mostWritten * text.length)) {
        // It fits however its escapes write it, so it is written, then counted.
        const part = entry.inRawText ? text : escapeText(text)
        add(part, part.length)
        continue
      }
      const counted = lengthOf(text, entry.inRawText ? asWritten : textLengths, measure)
      if (!fits(counted)) return undefined
      add(entry.inRawText ? text : escapeText(text), counted)
    } else if (isComment(next)) {
      const counted = "<!---->".length + lengthOf(next.data, asWritten, measure)
      if (!fits(counted)) return undefined
      add(`<!--${next.data}-->`, counted)
    } else if (isDocumentType(next)) {
      const quirks = options.keepQuirksMode === true && next.ownerDocument !== null && isQuirksMode(next.ownerDocument)
      const counted = quirks
        ? lengthOf(quirksDocumentType, asWritten, measure)
        : "<!DOCTYPE >".length + lengthOf(next.name, asWritten, measure)
      if (!addAsIs(counted, () => quirks ? quirksDocumentType : `<!DOCTYPE ${next.name}>`)) return undefined
    } else if (isElement(next)) {
      const html = isHtmlIn(next, entry.place)
      const unescaped = measure === "characters" ? startTagLengthOf(next, "unescaped") : undefined
      if (unescaped !== undefined && !fits(unescaped)) return undefined
      if (unescaped !== undefined && fits(mostWritten * unescaped)) {
        // It fits however its escapes write it, so it is written, then counted.
        const tag = startTagOf(next)
        add(tag, tag.length)
      } else {
        const counted = startTagLengthOf(next, measure)
        if (!fits(counted)) return undefined
        add(startTagOf(next), counted)
      }
      if (html && next.localName === "plaintext") {
        const text = next.textContent ?? ""
        const plain = lengthOf(text, asWritten, measure)
        if (!fits(plain)) return undefined
        add(text, plain)
        if (!options.scripting || !inNoscript(next)) break
        // Skip what is left in the `<noscript>`, its end tags included, up
        // to its own.
        let skipped = pending.pop()
        while (skipped !== undefined && !("endOf" in skipped && skipped.endOf === "noscript")) skipped = pending.pop()
        if (skipped === undefined) break
        if (!addEnd("noscript")) return undefined
        continue
      }
      if (html && voidElements.has(next.localName)) continue
      const children = childrenOf(next)
      const first = children[0]
      // Only an element whose leading line feed a parser drops reads its first text here.
      const dropsLineFeed = html && lineFeedDroppingElements.has(next.localName)
      if (dropsLineFeed && first !== undefined && isText(first) && first.data.startsWith("\n")) {
        if (!addAsIs(lengthOf("\n", asWritten, measure), () => "\n")) return undefined
      }
      // One at a time: spread into one call, a long list of children
      // overflows the stack.
      pending.push({ endOf: next.localName })
      const place = placeWithin(next, html)
      const inRawText = html && rawTextElements.has(next.localName)
      for (const child of children.toReversed()) pending.push({ node: child, place, inRawText })
    }
  }
  return length > maxLength ? undefined : parts.join("")
}
