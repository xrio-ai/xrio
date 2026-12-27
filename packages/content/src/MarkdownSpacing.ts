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
  if (!/^\s*(?:[-*+]|\d+[.)])?\s*[*_~]*$/.test(line)) return "break"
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
 *   indent.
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
 * line after it; the line this would put after a heading where the writer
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
  // After a heading that ended in a list item: where the parts written after it begin among the writer's, the indent
  // of its line, and how many list items were open. What is written next in its item goes on a line of its own.
  let afterHeading: { readonly at: number; readonly indent: string; readonly items: number } | undefined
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
  // An empty heading was taken out of a list item since anything was last written: its marker's space was all that
  // stood between what is before it and what follows, so what follows is owed a space after the last part that shows,
  // past the parts the writer emptied, as of white space at a block's end.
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
  return {
    beforeNodeProcess: (event, state) => {
      const { buffer } = state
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
      if (entered !== undefined) {
        // What the element wrote on opening: a whole picture, or what opens it, as `**`.
        entered.opensEmphasis = isEmphasisOpening(buffer.slice(entered.at).join(""))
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
      const trimBefore = (to: number, from: number): void => {
        let index = to - 1
        for (; index >= from && (buffer[index] ?? "").trim() === ""; index--) buffer[index] = ""
        const before = buffer[index]
        if (before !== undefined) buffer[index] = before.replace(/[ \t]+$/, "")
      }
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
        if (node.name === "td" || node.name === "th") cells += entering ? 1 : -1
        if (node.name === "blockquote" && entering) quotesAt.push(buffer.length)
        else if (node.name === "blockquote") {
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
          // What follows a heading is owed a line break only inside its own item.
          if (afterHeading !== undefined && items < afterHeading.items) afterHeading = undefined
          if (removed !== undefined && items < removed.items) removed = undefined
          if (!entering) broke = undefined
        }
        const item = itemsAt.at(-1)
        if (
          entering && heading === undefined && headingNames.has(node.name) && item !== undefined && links === 0 &&
          cells === 0 && captions === 0 && preDepth === 0 && !open.some((each) => each.opensEmphasis) &&
          // A quotation open in the item, whose lines the writer indents once it ends, is read then.
          !readItem(
            buffer,
            item,
            quotesAt.find((at) => at >= item.at) ?? buffer.length,
            (state.listIndent ?? "").length
          )
        ) {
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
            afterHeading = {
              at: buffer.length,
              indent: shorter(state.listIndent ?? "", indentOf(buffer, marker < 0 ? at : marker)),
              items
            }
          } else {
            // A heading that wrote its marker alone, or with line breaks, shows nothing: all it wrote goes, its marker,
            // the writer's space before it and the line breaks among them.
            removed = { at, written: buffer.slice(at).join(""), items }
            buffer.length = at
            state.lastContentCache = buffer.at(-1) ?? ""
            removedSpace = true
          }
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
            // Nothing inside it is written: neither it nor a block inside it parts what is around it.
            apart = left.apart
            afterText = left.afterText
            closeInline()
            return
          }
        }
        const box = boxes.at(-1)
        if (isDrawnApart(node)) {
          // Inside a box drawn inline, a block parts only what the box wrote before it, not what came before the box.
          if (box !== undefined && !showAnything(buffer, box.at)) return
          apart = true
          // A rule is written on lines of its own, which the writer adds after it.
          if (node.name === "hr") afterText = false
          return
        }
        if (!entering) {
          // A box's blocks part nothing after it either.
          if (closedBox !== undefined && showAnything(buffer, closedBox.at)) apart = false
          closeInline()
          return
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
          opensEmphasis: false
        }
        if (spaced) apart = false
        open.push(opened)
        entered = opened
        if (isInlineBox(node)) boxes.push({ element: node, at: buffer.length })
        return
      }
      if (!isText(node) || !entering || node.excludedFromMarkdown === true || node.value.trim() === "") return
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
    },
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
