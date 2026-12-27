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

/** Whether `part`, one the writer wrote, is an emphasis marker, or none, as `**`, which a text after it takes no space from. */
const isEmphasisMarker = (part: string | undefined): boolean => part === undefined || /^[*_~]*$/.test(part)

/**
 * Whether a part the writer wrote ends with an HTML tag it gives as written,
 * as `<br>` inside a table's cell, and not with a tag's text it escaped, as
 * `\<name>`.
 */
const endsWithTag = (part: string): boolean => /(?<!\\)<\/?[A-Za-z][\w-]*(?:\s[^<>]*)?\/?>$/.test(part)

const headingNames: ReadonlySet<string> = new Set(["h1", "h2", "h3", "h4", "h5", "h6"])

/**
 * Whether the line the writer is on holds more than its indent, a list
 * item's marker and what opens emphasis, as `**`, so that a block written
 * next would run on after what it holds.
 */
const lineHoldsText = (parts: ReadonlyArray<string | undefined>): boolean => {
  let line = ""
  for (let index = parts.length - 1; index >= 0; index--) {
    const part = parts[index] ?? ""
    const start = part.lastIndexOf("\n")
    line = part.slice(start + 1) + line
    if (start >= 0) break
  }
  return !/^\s*(?:[-*+]|\d+[.)])?\s*[*_~]*$/.test(line)
}

/** An inline element the writer has opened, as the hook reads it. */
interface Opened {
  readonly element: ElementNode
  /** Where the parts the element writes begin among the writer's. */
  readonly at: number
  /** A line break was written as a part of its own just before them, after a heading in its list item (`afterHeading`). */
  readonly broken: boolean
  /** A space was written as a part of its own just before them; taken back when what comes first takes none. */
  spaced: boolean
  /** A text has been written inside it. */
  texted: boolean
  /** Whether the last part written ended with text when it opened. */
  readonly afterTextBefore: boolean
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
 * it is inside a link or a table's cell, and not inside a figure's caption,
 * which it writes as one emphasized line, gets more than a space: its marker
 * reads as a heading's only at the start of a line, and the heading runs on
 * to its line's end, so that a card's label before its headline, or the
 * byline after it, would make it read as no heading, or as a heading that
 * holds the byline. Before its marker, where the line it starts on holds
 * more than the item's marker and what opens emphasis (`lineHoldsText`),
 * and before what is written next in the item unless the writer starts a
 * line of its own for it, as for a paragraph or a nested list, a blank line
 * and the item's indent stand, as the writer puts before a paragraph inside
 * a list item, in place of the space the writer put there; a text after the
 * heading starts with no space. Both wait for the heading to write a text
 * or a picture, so that one that writes nothing but its marker, as an empty
 * one, is left as the writer gives it; and where nothing the item writes
 * after the heading stands, as an empty icon's marker the writer takes
 * back, nothing is added after it.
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
  // The list items, links, table cells and figures' captions open: the writer writes a heading in Markdown inside an
  // item, as an HTML tag inside a link or a cell, and on a caption's one emphasized line inside a caption.
  let items = 0
  let links = 0
  let cells = 0
  let captions = 0
  // Where the parts written after a heading that ended in a list item begin among the writer's: what is written next in
  // the item goes on a line of its own, unless the writer has started one.
  let afterHeading: number | undefined
  // The heading open in a list item: where its parts begin among the writer's, whether its line holds what is before it
  // in the item, and whether it has written a text or a picture yet.
  let heading:
    | { readonly element: ElementNode; readonly at: number; readonly broken: boolean; wrote: boolean }
    | undefined
  return {
    beforeNodeProcess: (event, state) => {
      const { buffer } = state
      if (entered !== undefined) {
        // What the element wrote on opening: a whole picture, or what opens it, as `**`.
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
          if (ended.broken) afterHeading = buffer.length
          if (ended.spaced) apart = true
          afterText = ended.afterTextBefore
        }
        ended = undefined
      }
      const owes = (): boolean => {
        const last = buffer.at(-1)
        return apart && afterText && preDepth === 0 && last !== undefined && last !== "" && !/\s$/.test(last) &&
          !endsWithTag(last)
      }
      const space = (): void => {
        buffer.push(" ")
        state.lastContentCache = " "
      }
      // A blank line, then the item's indent, as the writer puts before a paragraph inside a list item, with the line
      // before it ending in no space, as the writer ends a line before its own line breaks.
      const lineBreak = (): void => {
        const last = buffer.length - 1
        const before = buffer[last]
        if (before !== undefined) buffer[last] = before.replace(/[ \t]+$/, "")
        const indented = `\n\n${state.listIndent ?? ""}`
        buffer.push(indented)
        state.lastContentCache = indented
        apart = false
      }
      // The first text or picture of a heading in its list item, about to be written: where the line its marker is on
      // holds what is before it in the item, the marker goes on a line of its own, without the space the writer put
      // before it. A heading that writes nothing but its marker, as an empty one, is left as the writer gives it.
      const startsHeading = (): void => {
        if (heading === undefined || heading.wrote) return
        heading.wrote = true
        if (!heading.broken) return
        const marker = buffer.findIndex((part, index) => index >= heading!.at && /^#{1,6} $/.test(part ?? ""))
        // Only the writer's space may stand between: what else it wrote there, as what opens emphasis, stays with it.
        if (marker < 0 || buffer.slice(heading.at, marker).some((part) => (part ?? "").trim() !== "")) return
        for (let index = heading.at; index < marker; index++) buffer[index] = ""
        const before = buffer[heading.at - 1]
        if (before !== undefined) buffer[heading.at - 1] = before.replace(/[ \t]+$/, "")
        buffer[marker] = `\n\n${state.listIndent ?? ""}${buffer[marker]}`
        if (marker === buffer.length - 1) state.lastContentCache = buffer[marker]
      }
      // What follows a heading in its list item, about to be written, goes on a line of its own, unless the writer
      // started one since the heading.
      const breaksAfterHeading = (): boolean => {
        const from = afterHeading
        afterHeading = undefined
        if (from === undefined || buffer.slice(from).some((part) => part?.includes("\n"))) return false
        lineBreak()
        return true
      }
      const { node } = event
      const entering = event.type === NodeEventEnter
      if (isElement(node)) {
        if (node.name === "pre") preDepth += entering ? 1 : -1
        if (node.name === "a") links += entering ? 1 : -1
        if (node.name === "td" || node.name === "th") cells += entering ? 1 : -1
        if (node.name === "figcaption") captions += entering ? 1 : -1
        if (node.name === "li") {
          items += entering ? 1 : -1
          afterHeading = undefined
        }
        if (
          entering && heading === undefined && headingNames.has(node.name) && items > 0 && links === 0 && cells === 0 &&
          captions === 0 &&
          preDepth === 0
        ) {
          // A heading's marker reads as one only at the start of a line, and the heading ends only with its line.
          afterHeading = undefined
          heading = { element: node, at: buffer.length, broken: lineHoldsText(buffer), wrote: false }
        } else if (!entering && heading?.element === node) {
          if (heading.wrote) afterHeading = buffer.length
          heading = undefined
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
        const broken = breaksAfterHeading()
        const spaced = owes()
        if (spaced) space()
        const opened = { element: node, at: buffer.length, broken, spaced, texted: false, afterTextBefore: afterText }
        if (spaced) apart = false
        open.push(opened)
        entered = opened
        if (isInlineBox(node)) boxes.push({ element: node, at: buffer.length })
        return
      }
      if (!isText(node) || !entering || node.excludedFromMarkdown === true || node.value.trim() === "") return
      // A text that starts a line starts with no space, which would indent it beyond its item's indent.
      startsHeading()
      if (breaksAfterHeading()) node.value = node.value.trimStart()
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
      // Where the writer's own rule adds no space, as after an inline element or before a `*`, this does.
      if (
        !takesNoSpace(value) && !writerSpaces(value, buffer.at(-1), state.lastNode?.tagHandler?.isInline === true) &&
        owes()
      ) space()
      apart = false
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
