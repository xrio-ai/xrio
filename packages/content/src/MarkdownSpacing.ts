// SPDX-License-Identifier: AGPL-3.0-only
import {
  ELEMENT_NODE,
  type ElementNode,
  htmlToMarkdown,
  type Node as MarkdownNode,
  NodeEventEnter,
  TEXT_NODE,
  type TextNode,
  type TransformPlugin
} from "@mdream/js"
import { styleValueOf } from "./InlineStyle.ts"

// Elements a browser draws apart from the text around them, as HTML's
// rendering rules style each by default: a block, a list item, a table's
// parts, each cell a box of its own, and a line break. Text on either side of
// one is shown apart, however the markup runs it together.
const apartNames: ReadonlySet<string> = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "caption",
  "center",
  "dd",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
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
  "hgroup",
  "hr",
  "legend",
  "li",
  "listing",
  "main",
  "menu",
  "nav",
  "ol",
  "p",
  "pre",
  "search",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul"
])

/**
 * The keywords of the `display` written on an element itself, as a browser
 * reads its style (`styleValueOf`); none where it writes none.
 */
const displayOf = (element: ElementNode): ReadonlyArray<string> =>
  styleValueOf(element.attributes["style"] ?? "", "display")?.split(/\s+/) ?? []

// The inner displays that, after `inline`, draw a box of their own inline with the text around it, as
// `inline flow-root` does `inline-block`'s.
const innerBoxNames: ReadonlySet<string> = new Set(["flow-root", "flex", "grid", "table"])

/**
 * Whether a page hides `element`, with `hidden`, as a closed `<dialog>`, or
 * by a `display: none` written on it: it draws nothing, nor does anything
 * inside it, though the writer still writes the text it holds, as a menu's
 * or a closed tab's that a script shows.
 */
const isHidden = (element: ElementNode): boolean =>
  element.attributes["hidden"] !== undefined ||
  (element.name === "dialog" && element.attributes["open"] === undefined) ||
  displayOf(element).includes("none")

/**
 * Whether `element`'s own `display` draws it as a box inline with the text
 * around it, as `inline-block`, `inline-flex` or `inline flow-root`: a block
 * inside it is drawn apart from the box's other blocks, not from the text
 * around the box.
 */
const isInlineBox = (element: ElementNode): boolean => {
  const display = displayOf(element)
  return display.some((keyword) => keyword.startsWith("inline-")) ||
    (display.includes("inline") && display.some((keyword) => innerBoxNames.has(keyword)))
}

/**
 * Whether `element` is drawn apart from the text around it (`apartNames`),
 * unless its own `display` draws no box of its own, `contents`, or a box
 * inline with that text, as `inline` or `inline-block`.
 */
const isDrawnApart = (element: ElementNode): boolean =>
  apartNames.has(element.name) && element.excludedFromMarkdown !== true &&
  !displayOf(element).some((keyword) => keyword === "contents" || keyword.startsWith("inline"))

// Inline elements that hold nothing, so that what the writer gives for one,
// as a picture's Markdown, is whole, and opens nothing a text goes into.
const voidNames: ReadonlySet<string> = new Set(["img", "input", "wbr"])

const isElement = (node: MarkdownNode): node is ElementNode => node.type === ELEMENT_NODE

const isText = (node: MarkdownNode): node is TextNode => node.type === TEXT_NODE

/**
 * Whether the parts the writer has written from `from` on show anything. The
 * writer can leave a part undefined, as around a rule inside a `<pre>`.
 */
const showAnything = (parts: ReadonlyArray<string | undefined>, from: number): boolean => {
  for (let index = from; index < parts.length; index++) {
    const part = parts[index]
    if (part !== undefined && part.trim() !== "") return true
  }
  return false
}

/**
 * Whether `text` starts with white space, or with what follows a word with no
 * space before it, as a comma or a closing bracket: the writer adds no space
 * in front of such a text after a block, and neither does this.
 */
const takesNoSpace = (text: string): boolean => /^[\s.,!?:;)\]]/.test(text)

/**
 * Whether the writer, reading `text` after what it wrote last, `last`, adds a
 * space before it itself, as its own rule has it: not after an inline
 * element (`afterInline`), not after a `[` or a `>`, and not before a text
 * that starts with what `takesNoSpace` names or with a `*`, a `_` or a
 * backtick.
 */
const writerSpaces = (text: string, last: string | undefined, afterInline: boolean): boolean =>
  !afterInline && !/[[>]$/.test(last ?? "") && !takesNoSpace(text) && !/^[*_`]/.test(text)

/**
 * Whether the parts the writer has written from `from` on show more than
 * emphasis markers, as an empty icon's `*`, which the writer takes back once
 * the element ends with nothing in it.
 */
const showMoreThanMarkers = (parts: ReadonlyArray<string | undefined>, from: number): boolean =>
  parts.slice(from).some((part) => part !== undefined && part.replace(/[\s*_~]/g, "") !== "")

/** Whether `part`, one the writer wrote, is an emphasis marker, or none, as `**`, which a text after it takes no space from. */
const isEmphasisMarker = (part: string | undefined): boolean => part === undefined || /^[*_~]*$/.test(part)

/**
 * Whether `part`, what the writer wrote on opening an inline element, opens
 * emphasis or a strikethrough, as `**` or `~~`, which the same marker closes
 * only within one paragraph.
 */
const isEmphasisOpening = (part: string | undefined): boolean => part !== undefined && /^[*_~]+$/.test(part)

/**
 * Whether a part the writer wrote ends with an HTML tag it gives as written,
 * as `<br>` inside a table's cell, and not with a tag's text it escaped, as
 * `\<name>`.
 */
const endsWithTag = (part: string): boolean => /(?<!\\)<\/?[A-Za-z][\w-]*(?:\s[^<>]*)?\/?>$/.test(part)

const headingNames: ReadonlySet<string> = new Set(["h1", "h2", "h3", "h4", "h5", "h6"])

/**
 * The words of `text` the way a reader reads them, white space as one space.
 * Of a text the writer wrote (`written`), the markers it writes for emphasis,
 * a strikethrough and code, `*`, `~` and the backtick, are left out, and its
 * backslash escapes read as the characters they escape. An `_` is the page's
 * own: the writer writes none as emphasis.
 */
const wordsOf = (text: string, written: boolean): string =>
  (written ? text.replace(/\\([!-/:-@[-`{-~])|[*~`]/g, (_marker, escaped?: string) => escaped ?? "") : text)
    .replace(/\s+/g, " ").trim()

// Elements the writer writes as HTML, with whatever they hold, a link among it as an HTML link.
const htmlBlockNames: ReadonlySet<string> = new Set(["address", "dd", "details", "dl", "dt", "summary"])

/**
 * How a heading about to be written inside a list item, after the writer's
 * parts before `end`, is set apart from what stands before it: on a line of
 * its own after a blank line (`"break"`), where the line holds more than its
 * indent, a list item's marker and what opens emphasis, as `**`; by making
 * the line break the writer ended the line before with a blank line
 * (`"widen"`), where that line holds text, as before a `<br>`'s break; and
 * not at all (`"none"`), first in its item or after a blank line.
 */
const separationBefore = (parts: ReadonlyArray<string | undefined>, end: number): "break" | "widen" | "none" => {
  let tail = ""
  for (let index = end - 1; index >= 0 && (tail.match(/\n/g) ?? []).length < 2; index--) {
    tail = (parts[index] ?? "") + tail
  }
  const lines = tail.split("\n")
  const line = lines.at(-1) ?? ""
  // A rule the writer starts a line with in a list item, `***`, is not what opens emphasis.
  if (!/^\s*(?:[-*+]|\d+[.)])?\s*[*_~]*$/.test(line) || /^\s*(?:(?:[-*+]|\d+[.)])\s+)?\*{3}$/.test(line)) return "break"
  return lines.length < 2 || /^\s*(?:[-*+]|\d+[.)])/.test(line) || (lines.at(-2) ?? "").trim() === "" ? "none" : "widen"
}

/**
 * Whether the list item whose parts begin at the writer's part `at` reads
 * as text and not as an item: an ordered marker other than 1 right after a
 * paragraph's line inside what holds the marker, which a list's first item
 * cannot interrupt, as where the writer wrote the item before it out of its
 * list, or wrote a nested list's first item right after its parent item's
 * text. Anything indented under such an item reads as code.
 */
const itemReadsAsText = (parts: ReadonlyArray<string | undefined>, at: number): boolean => {
  // The writer can write the line break before the marker as a part of its own.
  let marked = at
  while (marked < parts.length - 1 && (parts[marked] ?? "").trim() === "") marked++
  let tail = parts.slice(at, marked + 1).join("")
  for (let index = at - 1; index >= 0 && (tail.match(/\n/g) ?? []).length < 2; index--) {
    tail = (parts[index] ?? "") + tail
  }
  const lines = tail.replace(/\s+$/, "").split("\n")
  const marker = /^(\s*)(\d+)[.)]/.exec(lines.at(-1) ?? "")
  // The line before, as its indent and an item's marker, and its text: a paragraph's, unless it is a heading's or a
  // code fence's. The marker is inside what holds that paragraph where it is indented as far as the text.
  const [, opening = "", text = ""] = /^(\s*(?:(?:[-*+]|\d+[.)])\s+)?)(.*)$/.exec(lines.at(-2) ?? "") ?? []
  return marker !== null && marker[2] !== "1" && text.trim() !== "" && !/^(?:#|```|~~~)/.test(text) &&
    (marker[1] ?? "").length >= opening.length
}

/**
 * Makes the line break before the marker of the list item whose parts begin
 * at the writer's part `at` a blank line, after which the marker starts an
 * item again (`itemReadsAsText`).
 */
const separateItem = (parts: Array<string | undefined>, at: number): void => {
  let marked = at
  while (marked < parts.length - 1 && (parts[marked] ?? "").trim() === "") marked++
  for (let index = marked; index >= 0; index--) {
    const part = parts[index] ?? ""
    const before = index === marked ? part.slice(0, part.length - part.trimStart().length) : part
    const lineBreak = before.lastIndexOf("\n")
    if (lineBreak >= 0) {
      widenBreak(parts, index, lineBreak)
      return
    }
  }
}

/**
 * Makes the line break at `at` in the writer's part `index` a blank line,
 * with the line before it ending in no space, as a `<br>`'s does. Given an
 * `indent`, the line after the break, where the part indents it further, is
 * indented by it instead, as inside a quotation, whose lines the writer
 * writes without the item's indent and indents once it ends.
 */
const widenBreak = (parts: Array<string | undefined>, index: number, at: number, indent?: string): void => {
  const part = parts[index] ?? ""
  const after = part.slice(at).replace(
    /^\n[ \t]*/,
    (lineStart) => indent !== undefined && lineStart.length - 1 > indent.length ? `\n${indent}` : lineStart
  )
  parts[index] = `${part.slice(0, at).replace(/[ \t]+$/, "")}\n${after}`
}

/**
 * The indent of the line the writer's parts before `end`, and the start of
 * the part `end`, are on, as the columns before its text: its own indent and
 * a list item's marker, given as spaces. A heading's marker part is read up
 * to its `#`.
 */
const indentOf = (parts: ReadonlyArray<string | undefined>, end: number): string => {
  const part = parts[end] ?? ""
  const marker = part.indexOf("#")
  return indentAt(parts, end, marker < 0 ? part.length : marker)
}

/** The indent of the line the writer's part `index` is on at `at`, as `indentOf` reads it. */
const indentAt = (parts: ReadonlyArray<string | undefined>, index: number, at: number): string => {
  let line = (parts[index] ?? "").slice(0, at)
  for (let each = index - 1; each >= 0 && !line.includes("\n"); each--) line = (parts[each] ?? "") + line
  const prefix = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?/.exec(line.slice(line.lastIndexOf("\n") + 1))?.[0] ?? ""
  return " ".repeat(prefix.length)
}

/**
 * Empties the writer's parts from `from` up to `to` that show nothing, and
 * ends the one before them in no space, as the writer ends a line before its
 * own line breaks.
 */
const trimPartsBefore = (parts: Array<string | undefined>, to: number, from: number): void => {
  let index = to - 1
  for (; index >= from && (parts[index] ?? "").trim() === ""; index--) parts[index] = ""
  const before = parts[index]
  if (before !== undefined) parts[index] = before.replace(/[ \t]+$/, "")
}

/** What the writer holds as it writes, as a hook reads it. */
type WriterState = Parameters<NonNullable<TransformPlugin["beforeNodeProcess"]>>[1]

/** The shorter of two indents. */
const shorter = (one: string, other: string): string => one.length <= other.length ? one : other

/** A list item open outside a table's cell, as the hook reads it. */
interface Item {
  /** Where its parts begin among the writer's, its marker the first. */
  readonly at: number
  /** Where its parts have been read up to for a line written out of its list, and the line read last, unfinished. */
  read: number
  line: string
  /** No line but its marker's has been read, the line read last perhaps unfinished. */
  first: boolean
  /** It holds a line the writer wrote out of its list (`readItem`). */
  outOfList: boolean
}

/**
 * Whether the list item `item` holds, among the writer's parts up to `to`, a
 * line after its marker's indented less than `indent`, its own lines'
 * indent: a line the writer wrote out of its list, as it writes a
 * disclosure, after which the lines it indents read as the paragraph's text
 * only while nothing puts a blank line before them, and as code after one.
 * Each part is read once.
 */
const readItem = (parts: ReadonlyArray<string | undefined>, item: Item, to: number, indent: number): boolean => {
  if (item.outOfList || to <= item.read) return item.outOfList
  const lines = (item.line + parts.slice(item.read, to).join("")).split("\n")
  item.read = to
  item.line = lines.pop() ?? ""
  for (const [index, line] of [...lines, item.line].entries()) {
    if (line.trim() === "") continue
    // The marker's line, which the writer can start with a line break of its own.
    if (item.first) {
      item.first = index === lines.length
      continue
    }
    if (line.length - line.trimStart().length < indent) item.outOfList = true
  }
  return item.outOfList
}

/** An inline element the writer has opened, as the hook reads it. */
interface Opened {
  readonly element: ElementNode
  /** Where the parts the element writes begin among the writer's. */
  readonly at: number
  /**
   * A line break was written as a part of its own just before them, after a
   * heading in its list item (`afterHeading`): the indent it gave the line.
   */
  readonly broken: string | undefined
  /** A space was written as a part of its own just before them; taken back when what comes first takes none. */
  spaced: boolean
  /** A text has been written inside it. */
  texted: boolean
  /** Whether the last part written ended with text when it opened. */
  readonly afterTextBefore: boolean
  /** What it wrote on opening opens emphasis or a strikethrough (`isEmphasisOpening`), as `<b>`'s `**`. */
  opensEmphasis: boolean
  /** That marker, which also closes it; empty where it opens none. */
  marker: string
}

/**
 * What a heading that ended in a list item owes what is written next in its
 * item, a line of its own: where the parts written after it begin among the
 * writer's, the indent of its line, and how many list items were open. Once
 * the heading's item ends, what the item holding it writes next, as a text
 * after a nested list, which the writer writes on the heading's line, is owed
 * a line of its own at that item's indent (`outer`), and another item is not.
 * After a heading written out of its link, or a link that holds a quotation
 * after one, an element the writer writes as HTML is owed that line as well
 * (`html`), with a blank line after it, as nothing of the link's own stands
 * on the line to keep the writer's form.
 */
interface AfterHeading {
  readonly at: number
  readonly indent: string
  readonly items: number
  readonly outer?: true
  readonly html?: true
}

/** A link a heading inside it may be written out of, as the hook reads it. */
interface LinkOut {
  readonly element: ElementNode
  /** Where the parts it writes begin among the writer's: emphasis opened after it is inside it. */
  readonly at: number
  /** The list items open, and the quotations, where it opened: a heading is written out of it only among the same. */
  readonly items: number
  readonly quotes: number
  /**
   * Where the part of the link written last opens among the writer's parts,
   * with its `[`; undefined after a heading, until something the link holds
   * after it shows.
   */
  opening: number | undefined
  /** The heading inside it being written out of it. */
  heading: ElementNode | undefined
  /**
   * The link as it stood before that heading: where the parts written for
   * it begin, from the part of the link open before it, or from what the
   * heading before it left, those parts, and where the link stood. An empty
   * heading goes, and the link reads on as it did before it.
   */
  before:
    | {
      readonly from: number
      readonly parts: ReadonlyArray<string>
      readonly opening: number | undefined
      readonly after: LinkOut["after"]
    }
    | undefined
  /**
   * Where the writer wrote the tag it gives for that heading's end, which
   * goes at the next event, and, for a heading that did not go, whether it
   * stood outside a list item, and what it owes what follows it in one
   * (`afterHeading`): the blank line that ends a heading takes the tag's
   * place, inside a list item with the indent of the heading's line.
   */
  endTag:
    | {
      readonly at: number
      readonly ended: { readonly block: boolean; readonly owed: AfterHeading | undefined } | undefined
    }
    | undefined
  /**
   * After a heading: where the parts written after it begin, past the blank
   * line that sets it apart, and where what was written after it goes back
   * to where nothing the link holds after it shows: outside a list item past
   * that blank line, inside one before it, owing the blank line again to
   * what the item writes next (`owed`).
   */
  after:
    | { readonly at: number; readonly from: number; readonly owed: AfterHeading | undefined }
    | undefined
  /** A code block opened inside it before any heading was written out of it: none is, the link left as written. */
  heldCode: boolean
  /** The words of the last heading written out of it (`wordsOf`). */
  headingText: string | undefined
  /** It holds a quotation after a heading written out of it. */
  quoted: boolean
  /**
   * A code block or a rule inside it after a heading written out of it,
   * written apart from its parts, as a link's text can hold neither a fence
   * nor a rule: whether it stood outside a list item, where the writer gives
   * it no lines of its own and what follows it is set apart from it by a
   * blank line, and whether it has ended, read at the next event.
   */
  apart: { readonly outsideItem: boolean; ended: boolean } | undefined
}

/**
 * A hook for the Markdown writer that keeps apart the pieces of text a page
 * shows apart. Inside a list item, a table's cell, a heading, a figure's
 * caption or a link, the writer gives the blocks it holds no line of their own, and
 * puts a space between two of them only where the second's text comes
 * straight after the boundary, or where it opens a link after a word: a
 * text wrapped in an inline element, as a `<span>`, a bold price, a
 * picture, inline code, or a link after bold text runs into what was
 * written before it, so that a card's town and its seller's badge, each in a
 * block of its own, read as one word.
 *
 * So after an element drawn apart (`isDrawnApart`), where what was written
 * last is text that ends in no space, the first inline element opened gets a
 * space before it, as a part of its own, as the writer puts the space it adds
 * before a link, and so does a text that the writer would not space itself
 * (`writerSpaces`), as one it reads straight after an inline element, after a
 * `[` or a `>` it wrote, or one that starts with a `*`. The space stands only
 * once something the element writes stands: where the writer takes back all
 * it wrote for the element, as the marker of an empty `<i>`, the space goes
 * too, and the next piece is spaced in its place. Being a part of its own, it
 * changes none of the parts the writer compares or rewrites, as a link's
 * `[`, a code span's backtick or a code fence.
 *
 * A heading inside a list item, which the writer writes in Markdown unless
 * it is inside a link or a table's cell, gets more than a space: its marker
 * reads as a heading's only at the start of a line, and the heading runs on
 * to its line's end, so that a card's label before its headline, or the
 * byline after it, would make it read as no heading, or as a heading that
 * holds the byline. So a blank line stands on each side of it, unless it is
 * first or last in its item, as the writer puts one before a paragraph
 * inside a list item:
 *
 * - Before its marker, in place of the space the writer put there, where
 *   its line holds what is before it in the item, the blank line and an
 *   indent; where the writer ended the line before with a single line
 *   break, as a `<br>`'s, that break is made a blank line
 *   (`separationBefore`). The indent, of the marker's line and of the line
 *   after a widened break, is the item's, or the line before's where that
 *   is shorter, as inside a quotation, whose lines the writer writes without
 *   the item's indent and indents once it ends.
 * - After it, before what is written next in the item: the blank line and
 *   the indent of the heading's line, and a text there starts with no space;
 *   or, where the writer started a line of its own for it, as for a nested
 *   list or a `<br>`, that line break made a blank line, with the same
 *   indent. Once the heading's item ends, what the item holding it writes
 *   next, as a text after a nested list, which the writer writes on the
 *   heading's line, gets the blank line and that item's indent.
 * - An ordered item that reads as text (`itemReadsAsText`) is made an item
 *   again by a blank line before its marker, where a heading in it is
 *   written apart.
 * - In a quotation inside the item, whose lines the writer prefixes once it
 *   ends, the heading is set apart from the quotation's other blocks, first
 *   in it with nothing before it, and what follows the quotation in the item
 *   is set apart from a heading that ends it.
 *
 * The break before the marker waits for the heading to write a text or a
 * picture: a heading that writes nothing but its marker and line breaks,
 * as an empty one or one that holds a `<br>` alone, shows nothing, so all
 * it wrote goes, and a break owed to what follows the heading before it is
 * still owed. Where its marker's space was all that stood between the words
 * on either side of it, as after white space the writer empties at a block's
 * end, what follows is spaced, so that the two stay two words. Where nothing the item writes after the heading stands, as an
 * empty icon's marker the writer takes back, nothing is added after it.
 *
 * Left as the writer gives it, since a line that starts with an HTML tag the
 * writer gives as written, as an `<address>` byline's or a description
 * list's, reads as HTML up to a blank line, and the Markdown in it or after
 * it, as a link or a picture, as text: what the writer puts on the heading's
 * line after it; the line this would put after a heading in no link where the writer
 * gives such a tag next, in whose place stands the space the writer puts
 * before an inline element after a heading, where the tag is that element's
 * own, as a link it writes as HTML; and an empty heading where such a tag follows it.
 * Left as well: a heading in a figure's caption, which the writer writes as
 * emphasis that a blank line would end; one inside emphasis or a
 * strikethrough, whose markers a blank line would leave unpaired; and one in
 * a list item that holds a line the writer wrote out of its list
 * (`readItem`), as after a disclosure, where a blank line would make the
 * lines the writer indents after it read as code.
 *
 * A heading inside a link, which the writer writes as an HTML tag in the
 * link's text, is written as a heading that holds the link instead, as
 * Markdown has no heading inside a link. The link is ended before the
 * heading, as the writer ends a link (its own `exit`), and opened again after
 * it, under the same address and title, once something it holds after the
 * heading shows: a card's label, picture or byline beside its headline is a
 * link of its own, and nothing is written twice. A part that shows nothing
 * but what opens and closes emphasis, as an empty icon's, makes no link, and
 * an empty heading goes, the link reading on as before it. Emphasis opened
 * in the link around the heading closes before it and opens again after it,
 * as its markers cannot span the blank lines; the heading is written without
 * it. Outside a list
 * item, a blank line stands on each side of the heading, as the writer
 * writes a heading there; inside one, the heading is set apart as any
 * heading in a list item is. A code span after it is linked as any text is;
 * a code block or a rule the link holds after it, which a link's text cannot
 * hold, stands apart from the link's parts, on lines of its own, as a heading
 * does. An element the writer writes as HTML right after such a heading, or
 * after a code block or a rule that ends the link, reads as HTML up to a blank
 * line, so it gets one after it, as does each such element right after it, so
 * that what follows reads as Markdown. In a list item, where the writer puts
 * it on the heading's line, it starts a line of its own after a blank line, at
 * the indent of the item it is in, as where the heading ends an inner list's
 * item and the element is the outer item's. After a link that holds a quotation after its heading, whose
 * last line what follows the link would continue, what follows starts after a
 * blank line, such an element as well. The part of the link after the heading
 * keeps its title, as the writer gives it the whole link. The label the writer
 * gives a link with no text of its own outside its blocks, its title or
 * `aria-label`, goes where its words are the heading's (`wordsOf`), which
 * would stand twice. Left as the writer gives it, with the tag in the link's text: a
 * heading in a table's cell, a figure's caption or a `<pre>`; in a link that
 * holds a code block before it; inside an element the writer writes as HTML,
 * as a description list, whose links it writes as HTML too
 * (`htmlBlockNames`); inside emphasis opened outside the link, or inside
 * another heading; in a link inside another; inside a list item or a
 * quotation the link holds; and in a list item that holds a line the writer
 * wrote out of its list.
 *
 * An element the page hides (`isHidden`), and a block inside it, part
 * nothing where nothing inside it is written; where the writer writes the
 * text it holds, as a closed tab's, that text is kept apart as if shown.
 * Inside a box drawn inline (`isInlineBox`), a block is drawn apart from what
 * the box wrote before it, not from what came before the box or after it.
 *
 * Left as the writer gives it: a text the writer spaces itself; a text, or
 * the first text in an element spaced for it with nothing but emphasis
 * markers before it, that starts with what follows a word (`takesNoSpace`);
 * what follows a rule, which the writer puts on lines of its own; what
 * follows an inline element's opening, as a link's text inside a block of
 * its own; what follows an HTML tag the writer gives as written
 * (`endsWithTag`); what is inside a `<pre>`; and text the writer leaves out,
 * as a `<noscript>`'s. Pieces of one word split across inline elements, as a
 * model number and its suffix letter, meet no element drawn apart between
 * them and stay joined.
 */
const piecesApart = (): TransformPlugin => {
  // An element drawn apart has opened or ended since the last piece written.
  let apart = false
  // What was written last ends with text or a picture, not with what opens an inline element, as a link's `[`.
  let afterText = false
  // The inline element the event before this one opened, or ended, read at this one.
  let entered: Opened | undefined
  let ended: Opened | undefined
  const open: Array<Opened> = []
  let preDepth = 0
  // The elements open that the page hides, each with where the parts written inside it begin among the writer's, and
  // `apart` and `afterText` as they stood when it opened, to which they go back where nothing inside it is written.
  const hiddens: Array<{
    readonly element: ElementNode
    readonly at: number
    readonly apart: boolean
    readonly afterText: boolean
  }> = []
  // The boxes drawn inline open (`isInlineBox`), each with where the parts it writes begin among the writer's.
  const boxes: Array<{ readonly element: ElementNode; readonly at: number }> = []
  // The list items, links and table cells open: the writer writes a heading in Markdown inside an item, and as an HTML
  // tag inside a link or a cell.
  let items = 0
  let links = 0
  let cells = 0
  // The figures' captions open: the writer writes a caption as emphasis, which a blank line would end.
  let captions = 0
  // Where each quotation open begins among the writer's parts: the writer rewrites them as one once it ends, prefixing
  // each line, after it takes off the list item's indent.
  const quotesAt: Array<number> = []
  // Each list item open outside a table's cell.
  const itemsAt: Array<Item> = []
  // For each list open outside a table's cell, where its first item begins among the writer's parts, once it has one.
  const firstItemsAt: Array<number | undefined> = []
  // After a heading that ended in a list item, what it owes what is written next in its item.
  let afterHeading: AfterHeading | undefined
  // An empty heading taken out of a list item: where it began among the writer's parts, what it wrote, and how many
  // list items were open. Where the writer gives an HTML tag next in its place, it is written back.
  let removed: { readonly at: number; readonly written: string; readonly items: number } | undefined
  // A blank line put after a heading in its list item before an inline element: where it stands among the writer's
  // parts, the parts it replaced from the one before them, as they were, and the name of the element it was put before.
  // Where the writer gives an HTML tag next, as an `<address>` inside a byline's element, they are written back, and
  // where the tag is that element's own, as a link the writer writes as HTML, the space the writer puts before an
  // inline element after a heading stands in the blank line's place.
  let broke:
    | {
      readonly at: number
      readonly from: number
      readonly parts: ReadonlyArray<string>
      readonly name: string | undefined
    }
    | undefined
  // An empty heading was taken out of a list item since anything was last written, its marker's space all that stood
  // between what is before it and what follows, or a link ended with a heading written out of it, for which the writer
  // writes no end of its own: what follows is owed a space after the last part that shows, past the parts the writer
  // emptied, as of white space at a block's end.
  let removedSpace = false
  // A quotation that ended with a heading in a list item, which the writer has rewritten as one part since, and how
  // many list items were open: what is written after it in its item is set apart from it, as after any heading.
  let quoteEnded: { readonly items: number } | undefined
  // The heading open in a list item: where its parts begin among the writer's, how `separationBefore` sets the heading
  // apart from what stands before, and, once the heading has written a text or a picture, its marker's part.
  let heading:
    | {
      readonly element: ElementNode
      readonly at: number
      readonly separation: "break" | "widen" | "none"
      marker: number | undefined
    }
    | undefined
  // The headings open, whatever holds them, and the elements the writer writes as HTML (`htmlBlockNames`).
  let headings = 0
  let htmlBlocks = 0
  // The link open with no other around it, which a heading inside it may be written out of.
  let link: LinkOut | undefined
  // Where the parts after the last heading written out of a link outside a list item, or after a block written apart
  // from a link's parts, begin, past the blank line after it, while nothing shows there, and the indent of the list
  // item holding it; or the same after an element the writer writes as HTML that started its line there.
  let afterLinkHeading: { readonly at: number; readonly indent: string } | undefined
  // A block whose last line what follows it would read on from, once it has ended, read at the next event: an element
  // the writer writes as HTML that starts the line there, which reads as HTML up to a blank line, the Markdown after it
  // on its line as text; or a link holding a quotation after a heading written out of it, whose last line a text after
  // the link continues. What follows it starts after a blank line, at the indent of the list item holding it.
  let blockAfterHeading: { readonly element: ElementNode; readonly indent: string; ended: boolean } | undefined
  // Whether `each`, an inline element open, opened inside that link: emphasis there closes and opens again around a
  // heading written out of the link.
  const insideLink = (each: Opened): boolean => link !== undefined && each.at > link.at
  // The part of `element`, a link, written last ends as the writer ends a link: its text read as what was written last,
  // with no white space at its end. Emphasis opened in the link and still open closes with the part, inner first;
  // where it shows nothing yet, its marker goes, and it opens again with the next part.
  const endLinkPart = (
    state: WriterState,
    element: ElementNode,
    opening: number,
    emphasis: ReadonlyArray<Opened> = []
  ): void => {
    const { buffer } = state
    const closing = emphasis.filter((each) =>
      each.at < opening || (each.marker !== "" && showMoreThanMarkers(buffer, each.at + 1))
    )
    for (const each of emphasis) if (each.at > opening && !closing.includes(each)) buffer[each.at] = ""
    trimPartsBefore(buffer, buffer.length, opening + 1)
    for (const each of closing.toReversed()) buffer.push(each.marker)
    // The writer leaves out a title that is the text it wrote last, as a link's whole text: each part keeps the title
    // the page gave the whole link.
    delete state.lastContentCache
    const end = element.tagHandler?.exit?.({ node: element, state })
    if (typeof end === "string" && end !== "") {
      buffer.push(end)
      state.lastContentCache = end
    }
    afterText = true
  }
  // The link's parts before a block written apart from them, as a heading written out of the link: the part open ends,
  // or, showing nothing but what opens and closes emphasis, as an empty icon's, goes; what a block before it in the link
  // left after it that shows nothing goes too.
  const endLinkBefore = (state: WriterState, out: LinkOut): void => {
    const { buffer } = state
    const { opening, after } = out
    if (opening !== undefined) {
      const part = buffer[opening] ?? ""
      const bracket = part.indexOf("[")
      if (part.slice(bracket + 1).replace(/[\s*_~]/g, "") !== "" || showMoreThanMarkers(buffer, opening + 1)) {
        endLinkPart(state, out.element, opening, open.filter((each) => each.opensEmphasis && insideLink(each)))
        return
      }
      // What stands before its `[` in its part, as the line breaks after a block, stays.
      buffer.length = opening
      if (bracket > 0) buffer.push(part.slice(0, bracket))
    } else if (after !== undefined && buffer.length > after.at) {
      buffer.length = after.at
    } else {
      return
    }
    state.lastContentCache = buffer.at(-1) ?? ""
  }
  // A block starts after what was written, apart from it by a blank line, as the writer starts a heading outside a list
  // item; first in a quotation, or in what is written, it starts there.
  const startBlock = (state: WriterState): void => {
    const { buffer } = state
    const from = quotesAt.at(-1) ?? 0
    let index = buffer.length - 1
    let trailing = ""
    for (; index >= from && (buffer[index] ?? "").trim() === ""; index--) trailing = (buffer[index] ?? "") + trailing
    if (index < from) return
    trailing = (/\s*$/.exec(buffer[index] ?? "")?.[0] ?? "") + trailing
    // A blank line ends what was written already, as after a heading.
    if ((trailing.match(/\n/g) ?? []).length >= 2) return
    for (let each = index + 1; each < buffer.length; each++) buffer[each] = ""
    buffer[index] = (buffer[index] ?? "").replace(/\s+$/, "")
    buffer.push("\n\n")
    state.lastContentCache = "\n\n"
    // What was written last is the blank line, not a text: the writer takes back the white space a text it wrote last
    // ends with, where a block opens next.
    delete state.lastTextNode
    apart = false
  }
  return {
    beforeNodeProcess: (event, state) => {
      const { buffer } = state
      if (link?.endTag !== undefined) {
        // The tag the writer gave for the end of a heading written out of its link, written last: the blank line that
        // ends a heading stands in its place, as the writer ends one outside a list item, and as a heading in one is set
        // apart, with its line's indent, there in place of what the heading owes what the item writes next. Where the
        // heading is in no such list item, as one holding a line written out of its list, the tag goes.
        const { at, ended: headingEnded } = link.endTag
        const owed = headingEnded?.owed
        if (/^<\/h[1-6]>$/.test(buffer[at] ?? "")) {
          if (headingEnded?.block === true) buffer[at] = "\n\n"
          else if (owed !== undefined) buffer[at] = `\n\n${owed.indent}`
          else buffer.splice(at, 1)
          state.lastContentCache = buffer.at(-1) ?? ""
        }
        link.endTag = undefined
        if (headingEnded !== undefined) {
          if (owed !== undefined && afterHeading === owed) afterHeading = undefined
          link.after = { at: buffer.length, from: headingEnded.block ? buffer.length : at, owed }
          if (headingEnded.block) afterLinkHeading = { at: buffer.length, indent: "" }
        }
      }
      if (
        afterLinkHeading !== undefined &&
        (buffer.length < afterLinkHeading.at || showAnything(buffer, afterLinkHeading.at))
      ) {
        afterLinkHeading = undefined
      }
      if (blockAfterHeading?.ended === true) {
        // What follows it starts after a blank line, as after a heading in a list item (`breaksAfterHeading`). After an
        // element the writer writes as HTML, another one right after it goes on its line, which reads as HTML still;
        // after a link holding a quotation, one starts after the blank line too.
        const { element, indent } = blockAfterHeading
        const quoted = element.name === "a"
        afterHeading = quoted ? { at: buffer.length, indent, items, html: true } : { at: buffer.length, indent, items }
        if (!quoted) afterLinkHeading = { at: buffer.length, indent }
        blockAfterHeading = undefined
      }
      if (link?.apart?.ended === true) {
        // After a block written apart from the link's parts, the link opens again once something shows, on a line of
        // its own: outside a list item, where the writer ends the block on its own line, after a blank line; in one,
        // where the writer puts the blank line, at the item's indent.
        const holding = itemsAt.at(-1)
        if (link.apart.outsideItem) startBlock(state)
        afterLinkHeading = {
          at: buffer.length,
          indent: link.apart.outsideItem || holding === undefined ? "" : indentOf(buffer, holding.at)
        }
        link.apart = undefined
        link.after = { at: buffer.length, from: buffer.length, owed: undefined }
      }
      // A line that starts with a block's tag reads as HTML up to a blank line, and the Markdown in it, as a link, as
      // text: where the writer starts one in place of the line this put after a heading, or of the heading this took
      // out, the line stays as the writer gave it.
      if (quoteEnded !== undefined) {
        // The writer rewrote the quotation's parts as one, the last that shows anything; only line breaks follow it. A
        // heading inside it was written without the item's indent, which the writer puts before the quotation's lines.
        let quote = buffer.length - 1
        while (quote > 0 && (buffer[quote] ?? "").trim() === "") quote--
        afterHeading = { at: quote + 1, indent: state.listIndent ?? "", items: quoteEnded.items }
        quoteEnded = undefined
      }
      if (broke !== undefined && buffer.length <= broke.at) broke = undefined
      if (broke !== undefined && showMoreThanMarkers(buffer, broke.at + 1)) {
        if (/^\s*<[A-Za-z]/.test(buffer.slice(broke.at + 1).join(""))) {
          const { at, from, parts, name } = broke
          parts.forEach((part, index) => {
            buffer[from + index] = part
          })
          const tag = buffer[at + 1] ?? ""
          const own = name !== undefined && tag.startsWith(`<${name}`) && /^[\s/>]/.test(tag.slice(name.length + 1))
          buffer[at] = own && /\S$/.test(buffer.slice(0, at).findLast((part) => (part ?? "") !== "") ?? "") ? " " : ""
        }
        broke = undefined
      }
      if (removed !== undefined && showMoreThanMarkers(buffer, removed.at)) {
        if (/^\s*<[A-Za-z]/.test(buffer.slice(removed.at).join(""))) {
          const written = `${removed.written}${buffer[removed.at] ?? ""}`
          buffer[removed.at] = written
          if (removed.at === buffer.length - 1) state.lastContentCache = written
        }
        removed = undefined
      }
      if (link !== undefined && link.after !== undefined && link.opening === undefined) {
        // After a heading written out of the link, no part of the link open yet.
        const { at } = link.after
        // What emphasis opened in the link wrote since the heading goes where it closed showing nothing, as the end of
        // emphasis closed before the heading, or an empty icon's marks, so that nothing stands on the heading's line;
        // it stays where it is still open. What is written next starts its line, as a space before it would indent
        // it: only a line's own indent stays.
        const since = new Set(open.filter((each) => each.at >= at).map((each) => each.at))
        let first = at
        for (; first < buffer.length; first++) {
          const part = buffer[first] ?? ""
          if (since.has(first) || part.replace(/[\s*_~]/g, "") !== "") break
          if (part !== "" && !part.includes("\n")) {
            buffer[first] = ""
            if (first === buffer.length - 1) state.lastContentCache = ""
          }
        }
        if (first < buffer.length && showMoreThanMarkers(buffer, at)) {
          // Something the link holds after the heading shows: a part of the link opens before it, with the emphasis
          // opened in the link before the heading and still open.
          const linkAt = link.at
          const again = open.filter((each) => each.opensEmphasis && each.at > linkAt && each.at < at)
          const part = buffer[first] ?? ""
          const text = part.trimStart()
          const space = part.slice(0, part.length - text.length)
          const opening = `${space.includes("\n") ? space : ""}[${again.map((each) => each.marker).join("")}`
          if (open.some((each) => each.at === first && each.element.name === "code") && first > 0) {
            // A code span's first part, which the writer writes again once the span ends, with its delimiter: the part
            // opens at the end of the one before it, past the heading, emptied of all but line breaks.
            buffer[first - 1] = `${buffer[first - 1] ?? ""}${opening}`
            link.opening = first - 1
          } else {
            const written = `${opening}${text}`
            buffer[first] = written
            if (first === buffer.length - 1) state.lastContentCache = written
            link.opening = first
          }
        }
      }
      if (entered !== undefined) {
        // A link opened alone: a heading inside it may be written out of it once it wrote its `[`, after any space the
        // writer put before it.
        if (link?.element === entered.element) {
          let opening = entered.at
          while (opening < buffer.length - 1 && (buffer[opening] ?? "").trim() === "") opening++
          if (buffer[opening] === "[") link.opening = opening
          else link = undefined
        }
        // What the element wrote on opening: a whole picture, or what opens it, as `**`.
        const opened = buffer.slice(entered.at).join("")
        entered.opensEmphasis = isEmphasisOpening(opened)
        entered.marker = entered.opensEmphasis ? opened : ""
        if (showAnything(buffer, entered.at)) {
          const whole = voidNames.has(entered.element.name)
          if (whole) apart = false
          afterText = whole
        }
        entered = undefined
      }
      if (ended !== undefined) {
        if (buffer.length <= ended.at) {
          // Nothing the element wrote stands: its space or line break is taken back, and still owed to the next piece,
          // as is any boundary inside it, as a block it held.
          if ((ended.spaced || ended.broken) && buffer.length === ended.at && /^\s+$/.test(buffer.at(-1) ?? "")) {
            buffer.length = ended.at - 1
            state.lastContentCache = buffer.at(-1) ?? ""
          }
          if (ended.broken !== undefined) afterHeading = { at: buffer.length, indent: ended.broken, items }
          if (ended.spaced) apart = true
          afterText = ended.afterTextBefore
        }
        ended = undefined
      }
      const owes = (): boolean => {
        const last = removedSpace ? buffer.findLast((part) => (part ?? "") !== "") : buffer.at(-1)
        return apart && afterText && preDepth === 0 && last !== undefined && last !== "" && !/\s$/.test(last) &&
          !endsWithTag(last)
      }
      const space = (): void => {
        buffer.push(" ")
        state.lastContentCache = " "
      }
      // The parts from `from` up to `to` that show nothing, emptied, and the one before them ending in no space, as the
      // writer ends a line before its own line breaks.
      const trimBefore = (to: number, from: number): void => trimPartsBefore(buffer, to, from)
      // Where the heading's marker is among the writer's parts: the first marker from where its parts begin.
      const markerOf = (from: number): number => {
        for (let index = from; index < buffer.length; index++) if (/^#{1,6} $/.test(buffer[index] ?? "")) return index
        return -1
      }
      // The first text or picture of a heading in its list item, about to be written: the heading is set apart from
      // what is before it, as `separationBefore` read it when it opened.
      const startsHeading = (): void => {
        if (heading === undefined || heading.marker !== undefined) return
        const marker = markerOf(heading.at)
        heading.marker = marker
        // What follows a heading before this one is set apart by this one's break, or, where this one starts a line of
        // its own, as a nested list's first item, as anything after that heading is.
        const current = heading
        heading = undefined
        if (current.separation === "none") breaksAfterHeading()
        heading = current
        afterHeading = undefined
        if (marker < 0 || heading.separation === "none") return
        // Only the writer's space may stand between: what else it wrote there, as what opens emphasis, stays with it.
        if (buffer.slice(heading.at, marker).some((part) => (part ?? "").trim() !== "")) return
        if (heading.separation === "widen") {
          for (let index = heading.at - 1; index >= 0; index--) {
            const at = (buffer[index] ?? "").lastIndexOf("\n")
            if (at >= 0) {
              // The line after the break at the item's indent, or the line before's where it is shorter.
              widenBreak(buffer, index, at, shorter(state.listIndent ?? "", indentAt(buffer, index, at)))
              break
            }
          }
          return
        }
        // The item's indent, or the line before's where it is shorter, as inside a quotation, whose lines the writer
        // indents once it ends.
        const indent = shorter(state.listIndent ?? "", indentOf(buffer, heading.at))
        trimBefore(marker, heading.at)
        buffer[marker] = `\n\n${indent}${buffer[marker]}`
        if (marker === buffer.length - 1) state.lastContentCache = buffer[marker]
      }
      // What follows a heading in its list item, about to be written, is set apart from it by a blank line. Where it
      // is written after a line break of its own, the indent the break gave the line.
      const breaksAfterHeading = (name?: string): string | undefined => {
        // Inside a heading, it waits for the heading's first text or picture (`startsHeading`).
        const owed = heading === undefined ? afterHeading : undefined
        if (owed === undefined) return undefined
        afterHeading = undefined
        const since = buffer.slice(owed.at)
        const first = since.findIndex((part) => (part ?? "").trim() !== "" || part?.includes("\n"))
        const part = since[first] ?? ""
        const lineEnd = part.indexOf("\n")
        if (first < 0) {
          const from = Math.max(owed.at - 1, 0)
          const parts = buffer.slice(from)
          trimBefore(buffer.length, owed.at)
          const indented = `\n\n${owed.indent}`
          buffer.push(indented)
          state.lastContentCache = indented
          broke = { at: buffer.length - 1, from, parts, name }
          apart = false
          return owed.indent
        }
        if (lineEnd < 0 || part.slice(0, lineEnd).trim() !== "") {
          // The writer put something on the heading's line after it, as an HTML tag it gives as written: a line that
          // starts with a block's tag reads as HTML up to a blank line, and the Markdown in it, as a link or a
          // picture, as text, so the line stays as the writer gives it.
          return undefined
        }
        if (!/^\n[ \t]*\n/.test(since.slice(first).join("").slice(lineEnd))) {
          widenBreak(buffer, owed.at + first, lineEnd, owed.indent)
        }
        return undefined
      }
      const { node } = event
      const entering = event.type === NodeEventEnter
      if (isElement(node)) {
        if (node.name === "pre") preDepth += entering ? 1 : -1
        if ((node.name === "ol" || node.name === "ul") && cells === 0) {
          if (entering) firstItemsAt.push(undefined)
          else firstItemsAt.pop()
        }
        if (node.name === "a") links += entering ? 1 : -1
        if (htmlBlockNames.has(node.name)) {
          htmlBlocks += entering ? 1 : -1
          if (
            entering && htmlBlocks === 1 && links === 0 && heading === undefined && afterHeading?.html === true &&
            !showAnything(buffer, afterHeading.at)
          ) {
            // Owed a line of its own after a heading written out of its link, or a link holding a quotation: it starts
            // after a blank line, at the indent of the list item holding it, and what follows it after another.
            const { at, indent } = afterHeading
            afterHeading = undefined
            trimBefore(buffer.length, at)
            buffer.push(`\n\n${indent}`)
            state.lastContentCache = `\n\n${indent}`
            apart = false
            blockAfterHeading = { element: node, indent, ended: false }
          } else if (entering && htmlBlocks === 1 && links === 0 && afterLinkHeading !== undefined) {
            blockAfterHeading = { element: node, indent: afterLinkHeading.indent, ended: false }
          } else if (!entering && blockAfterHeading?.element === node) blockAfterHeading.ended = true
        }
        if (node.name === "td" || node.name === "th") cells += entering ? 1 : -1
        if (node.name === "blockquote" && entering) quotesAt.push(buffer.length)
        else if (node.name === "blockquote") {
          if (link !== undefined && links === 1 && link.after !== undefined) link.quoted = true
          // What follows a heading inside it, once the writer has rewritten its parts, is no longer where it was.
          const quoteAt = quotesAt.pop() ?? 0
          if (afterHeading !== undefined && afterHeading.at >= quoteAt) {
            quoteEnded = { items: afterHeading.items }
            afterHeading = undefined
          }
          if (removed !== undefined && removed.at >= quoteAt) removed = undefined
          if (broke !== undefined && broke.at >= quoteAt) broke = undefined
        }
        if (node.name === "figcaption") captions += entering ? 1 : -1
        if (node.name === "li") {
          items += entering ? 1 : -1
          if (cells === 0 && entering) {
            itemsAt.push({ at: buffer.length, read: buffer.length, line: "", first: true, outOfList: false })
          } else if (cells === 0) itemsAt.pop()
          if (cells === 0 && entering && firstItemsAt.at(-1) === undefined && firstItemsAt.length > 0) {
            firstItemsAt[firstItemsAt.length - 1] = buffer.length
          }
          // What follows a heading is owed a line break only inside its own item, and, once that item ends, inside the
          // item holding it.
          if (afterHeading !== undefined && (items < afterHeading.items || (entering && afterHeading.outer === true))) {
            const holding = itemsAt.at(-1)
            // What an element the writer writes as HTML is owed (`html`) goes with it.
            afterHeading = !entering && holding !== undefined
              ? { ...afterHeading, at: buffer.length, indent: indentOf(buffer, holding.at), items, outer: true }
              : undefined
          }
          if (removed !== undefined && items < removed.items) removed = undefined
          if (!entering) broke = undefined
        }
        const item = itemsAt.at(-1)
        // A heading in a list item that is set apart there, on lines of its own, unless it is inside a link.
        const apartInItem = entering && heading === undefined && headingNames.has(node.name) && item !== undefined &&
          cells === 0 && captions === 0 && preDepth === 0 &&
          !open.some((each) => each.opensEmphasis && !(links === 1 && insideLink(each))) &&
          // A quotation open in the item, whose lines the writer indents once it ends, is read then.
          !readItem(
            buffer,
            item,
            quotesAt.find((at) => at >= item.at) ?? buffer.length,
            (state.listIndent ?? "").length
          )
        // A heading written out of the link it is in, outside a list item or where it is set apart in one: the part of
        // the link before it ends, or, showing nothing but what opens and closes emphasis, as an empty icon's, goes;
        // what a heading before it in the link left after it that shows nothing goes too.
        const outOfLink = entering && headingNames.has(node.name) && link !== undefined && links === 1 &&
          headings === 0 && htmlBlocks === 0 && cells === 0 && captions === 0 && preDepth === 0 &&
          items === link.items &&
          quotesAt.length === link.quotes && !open.some((each) => each.opensEmphasis && !insideLink(each)) &&
          !link.heldCode && (item === undefined || apartInItem)
        if (headingNames.has(node.name)) headings += entering ? 1 : -1
        if (outOfLink && link !== undefined) {
          const { opening, after } = link
          const from = opening ?? after?.at ?? buffer.length
          link.before = { from, parts: buffer.slice(from), opening, after }
          endLinkBefore(state, link)
        }
        // A code block or a rule in the link, which a link's text cannot hold. Before any heading is written out of
        // the link, a code block keeps any from being written out after it: the link stays as the writer gives it.
        // After one, either is written apart from the link's parts, as a heading is, on lines of its own.
        const pre = node.name === "pre" && preDepth === (entering ? 1 : 0)
        if ((pre || node.name === "hr") && link !== undefined && links === 1 && preDepth <= 1) {
          if (!entering) {
            if (link.apart !== undefined) link.apart.ended = true
          } else if (link.after === undefined && link.heading === undefined) {
            if (pre) link.heldCode = true
          } else if (link.heading === undefined) {
            endLinkBefore(state, link)
            if (item === undefined) startBlock(state)
            link.opening = undefined
            link.after = undefined
            link.apart = { outsideItem: item === undefined, ended: false }
          }
        }
        // A heading written out of its link ends its own part of the link.
        const outOfLinkEnds = !entering && link !== undefined && link.heading === node
        // One that shows nothing but white space, what opens and closes emphasis, or line breaks goes, with what it
        // ended of the link before it: the link reads on as it did.
        const emptied = outOfLinkEnds && link?.before !== undefined &&
          buffer.slice((link.opening ?? buffer.length) + 1).join("").replace(/<br\s*\/?>|[\s*_~]/gi, "") === ""
        if (emptied && link?.before !== undefined) {
          const { from, parts, opening, after } = link.before
          buffer.length = from
          buffer.push(...parts)
          state.lastContentCache = buffer.at(-1) ?? ""
          link.opening = opening
          link.after = after
          link.heading = undefined
          link.endTag = { at: buffer.length, ended: undefined }
          if (heading?.element === node) heading = undefined
        } else if (outOfLinkEnds && link !== undefined) {
          link.headingText = wordsOf(buffer.slice((link.opening ?? buffer.length) + 1).join(""), true)
          endLinkPart(state, link.element, link.opening ?? buffer.length - 1)
        }
        if (apartInItem && item !== undefined && (links === 0 || outOfLink)) {
          // An item the writer's line before it leaves reading as text is made an item again, where a heading in it is
          // written on lines of its own: the list's first item, as its others then read as text too, or this item
          // alone, after a line the writer wrote out of its list.
          const firstItem = firstItemsAt.at(-1)
          if (firstItem !== undefined && firstItem !== item.at && itemReadsAsText(buffer, firstItem)) {
            separateItem(buffer, firstItem)
          } else if (itemReadsAsText(buffer, item.at)) separateItem(buffer, item.at)
          // A heading's marker reads as one only at the start of a line, and the heading ends only with its line. First
          // in a quotation inside its item, it starts the quotation's first line.
          const quoteAt = quotesAt.at(-1)
          const firstInQuote = quoteAt !== undefined && quoteAt > item.at && !showAnything(buffer, quoteAt)
          heading = {
            element: node,
            at: buffer.length,
            separation: firstInQuote ? "none" : separationBefore(buffer, buffer.length),
            marker: undefined
          }
        } else if (!entering && heading?.element === node) {
          const empty = heading.marker === undefined &&
            /^\s*#{1,6}\s*(?:<br\s*\/?>\s*)*$/i.test(buffer.slice(heading.at).join(""))
          // One that wrote neither a text nor a picture but something else, as a link with no text, is set apart now.
          if (!empty) startsHeading()
          const { at, marker } = heading
          heading = undefined
          if (marker !== undefined) {
            const owed = {
              at: buffer.length,
              indent: shorter(state.listIndent ?? "", indentOf(buffer, marker < 0 ? at : marker)),
              items
            }
            afterHeading = link?.heading === node ? { ...owed, html: true } : owed
          } else {
            // A heading that wrote its marker alone, or with line breaks, shows nothing: all it wrote goes, its marker,
            // the writer's space before it and the line breaks among them.
            removed = { at, written: buffer.slice(at).join(""), items }
            buffer.length = at
            state.lastContentCache = buffer.at(-1) ?? ""
            removedSpace = true
          }
        }
        if (outOfLink && link !== undefined) {
          // The heading starts a block, or, in a list item, is written as the writer writes one there, after a space
          // that it puts on a line of its own, its own part of the link opening after its marker (`onNodeEnter`).
          if (item === undefined) startBlock(state)
          else if (/\S$/.test(buffer.findLast((part) => part !== "") ?? "")) {
            buffer.push(" ")
            state.lastContentCache = " "
          }
          const marker = `${"#".repeat(Number(node.name.slice(1)))} `
          buffer.push(marker)
          state.lastContentCache = marker
          // The blank line the writer owes what opens after a rule in a list item, which it would write after the
          // marker, is the heading's own break.
          delete state.listRulePending
          afterText = false
          link.heading = node
          link.opening = buffer.length
          link.after = undefined
        } else if (outOfLinkEnds && !emptied && link !== undefined) {
          // A blank line ends it, in place of the tag the writer gives for its end, at the next event: as the writer ends
          // a heading outside a list item, and inside one as what it owes what follows it there (`afterHeading`).
          link.heading = undefined
          link.opening = undefined
          link.endTag = { at: buffer.length, ended: { block: item === undefined, owed: afterHeading } }
        }
        const closeInline = (): void => {
          const index = open.findLastIndex((each) => each.element === node)
          if (index >= 0) ended = open.splice(index).at(0)
        }
        if (entering && isHidden(node)) hiddens.push({ element: node, at: buffer.length, apart, afterText })
        // A box drawn inline closes as it ends, whatever else its end does.
        const closedBox = !entering && boxes.at(-1)?.element === node ? boxes.pop() : undefined
        if (!entering && hiddens.at(-1)?.element === node) {
          const left = hiddens.pop()
          if (left !== undefined && !showAnything(buffer, left.at)) {
            if (link?.element === node) link = undefined
            // Nothing inside it is written: neither it nor a block inside it parts what is around it.
            apart = left.apart
            afterText = left.afterText
            closeInline()
            return undefined
          }
        }
        const box = boxes.at(-1)
        if (isDrawnApart(node)) {
          // Inside a box drawn inline, a block parts only what the box wrote before it, not what came before the box.
          if (box !== undefined && !showAnything(buffer, box.at)) return undefined
          apart = true
          // A rule is written on lines of its own, which the writer adds after it.
          if (node.name === "hr") afterText = false
          return undefined
        }
        if (!entering) {
          // A box's blocks part nothing after it either.
          if (closedBox !== undefined && showAnything(buffer, closedBox.at)) apart = false
          closeInline()
          if (link?.element !== node) return undefined
          const { after, opening, quoted, headingText } = link
          link = undefined
          // The part open after a heading written out of it, which the writer ends, keeps the title as the parts this
          // ends do (`endLinkPart`), where the writer would leave it out as the text it wrote last.
          if (
            headingText !== undefined && opening !== undefined && state.lastContentCache === node.attributes["title"]
          ) {
            delete state.lastContentCache
          }
          if (quoted) {
            const holding = itemsAt.at(-1)
            blockAfterHeading = {
              element: node,
              indent: holding === undefined ? "" : indentOf(buffer, holding.at),
              ended: true
            }
          }
          if (after === undefined || opening !== undefined) return undefined
          // Nothing it holds after a heading written out of it shows: what was written there goes, the heading's end is
          // its end, and the writer writes none. What follows is owed the space the writer's end of the link would have
          // stood before, past the parts it empties of white space at a block's end.
          if (buffer.length > after.from) buffer.length = after.from
          state.lastContentCache = buffer.at(-1) ?? ""
          if (after.owed !== undefined) afterHeading = after.owed
          removedSpace = true
          return { skip: true }
        }
        if (node.name === "img") startsHeading()
        const broken = breaksAfterHeading(node.name)
        const spaced = owes()
        if (spaced) space()
        removedSpace = false
        const opened = {
          element: node,
          at: buffer.length,
          broken,
          spaced,
          texted: false,
          afterTextBefore: afterText,
          opensEmphasis: false,
          marker: ""
        }
        if (spaced) apart = false
        open.push(opened)
        entered = opened
        if (node.name === "a" && links === 1) {
          link = {
            element: node,
            at: opened.at,
            items,
            quotes: quotesAt.length,
            opening: undefined,
            heading: undefined,
            before: undefined,
            endTag: undefined,
            after: undefined,
            heldCode: false,
            headingText: undefined,
            quoted: false,
            apart: undefined
          }
        }
        if (isInlineBox(node)) boxes.push({ element: node, at: buffer.length })
        return undefined
      }
      if (!isText(node) || !entering || node.excludedFromMarkdown === true || node.value.trim() === "") return undefined
      // The label the writer gives a link with no text of its own outside its blocks, its title or `aria-label`, as
      // the text first in it once it ends: after a heading written out of it with the same words, the words twice.
      if (
        link !== undefined && node.parent === link.element && node.index === 0 && link.headingText !== undefined &&
        wordsOf(node.value, false) === link.headingText
      ) return { skip: true }
      // A text that starts a line starts with no space, which would indent it beyond its item's indent.
      startsHeading()
      if (breaksAfterHeading() !== undefined) node.value = node.value.trimStart()
      const { value } = node
      const spacedFor = open.findLast((each) => each.spaced)
      if (
        spacedFor?.texted === false && takesNoSpace(value) && buffer[spacedFor.at - 1] === " " &&
        buffer.slice(spacedFor.at).every(isEmphasisMarker)
      ) {
        // The first text written in an element spaced for it starts with what follows a word, with nothing but
        // emphasis markers before it, as `**`: the space goes, taken out where it was written last, and emptied where a
        // marker follows it, so that every part after it keeps its place among the writer's. Before anything else
        // the element wrote, as a link's `[` or a code span's backtick, it stays, as the writer's would.
        if (buffer.length === spacedFor.at) {
          buffer.length = spacedFor.at - 1
          state.lastContentCache = buffer.at(-1) ?? ""
        } else {
          buffer[spacedFor.at - 1] = ""
        }
        spacedFor.spaced = false
      }
      for (const each of open) each.texted = true
      // Where the writer's own rule adds no space, as after an inline element, before a `*` or after a part it emptied,
      // this does.
      const last = buffer.at(-1)
      if (
        !takesNoSpace(value) &&
        !(last !== "" && writerSpaces(value, last, state.lastNode?.tagHandler?.isInline === true)) && owes()
      ) space()
      apart = false
      removedSpace = false
      return undefined
    },
    // A heading written out of its link opens its own part of the link after its marker, in place of the HTML tag the
    // writer gives a heading inside a link.
    onNodeEnter: (node) => node === link?.heading ? "[" : undefined,
    processTextNode: (node) => {
      if (node.excludedFromMarkdown !== true && node.value.trim() !== "") afterText = true
      return undefined
    }
  }
}

/**
 * The Markdown of `html`, written with the pieces of text it shows apart
 * kept apart (`piecesApart`), or, `asWritten`, as the writer gives them.
 */
export const markdownFromHtml = (html: string, pieces: "apart" | "asWritten" = "apart"): string =>
  htmlToMarkdown(html, pieces === "apart" ? { hooks: [piecesApart()] } : {})
