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
 * The `display` written on an element itself, the last of its style's
 * declarations of it, in lower case; undefined where it writes none.
 */
const displayOf = (element: ElementNode): string | undefined =>
  [...(element.attributes["style"] ?? "").matchAll(/(?:^|;)\s*display\s*:\s*([a-z-]+)/gi)].at(-1)?.[1]?.toLowerCase()

/**
 * Whether `element` is drawn apart from the text around it (`apartNames`):
 * one a page hides, with `hidden`, as a closed `<dialog>`, or by a `display:
 * none` written on it, draws nothing, and parts nothing; nor does one whose
 * own `display` draws no box of its own, `contents`, or a box inline with the
 * text around it, as `inline-block`.
 */
const isDrawnApart = (element: ElementNode): boolean => {
  if (!apartNames.has(element.name) || element.excludedFromMarkdown === true) return false
  if (element.attributes["hidden"] !== undefined) return false
  if (element.name === "dialog" && element.attributes["open"] === undefined) return false
  const display = displayOf(element)
  return display === undefined || !(display === "none" || display === "contents" || display.startsWith("inline"))
}

// Inline elements that hold nothing, so that what the writer gives for one,
// as a picture's Markdown, is whole, and opens nothing a text goes into.
const voidNames: ReadonlySet<string> = new Set(["img", "input", "wbr"])

const isElement = (node: MarkdownNode): node is ElementNode => node.type === ELEMENT_NODE

const isText = (node: MarkdownNode): node is TextNode => node.type === TEXT_NODE

/**
 * Whether `parts`, some of what the writer has written, show anything. The
 * writer can leave a part undefined, as around a rule inside a `<pre>`.
 */
const showAnything = (parts: ReadonlyArray<string | undefined>): boolean =>
  parts.some((part) => part !== undefined && part.trim() !== "")

/**
 * Whether `text` starts with white space, or with what follows a word with no
 * space before it, as a comma or a closing bracket: the writer adds no space
 * in front of such a text after a block, and neither does this.
 */
const takesNoSpace = (text: string): boolean => /^[\s.,!?:;)\]]/.test(text)

/**
 * Whether a part the writer wrote ends with an HTML tag it gives as written,
 * as `<br>` inside a table's cell, and not with a tag's text it escaped, as
 * `\<name>`.
 */
const endsWithTag = (part: string): boolean => /(?<!\\)<\/?[A-Za-z][\w-]*(?:\s[^<>]*)?\/?>$/.test(part)

/** Whether a part the writer wrote opens a link, which it spaces after a word whatever the link's text. */
const opensLink = (part: string): boolean => part.endsWith("[")

/** An inline element the writer has opened, as the hook reads it. */
interface Opened {
  readonly element: ElementNode
  /** Where the parts the element writes begin among the writer's. */
  readonly at: number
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
 * before a link, and so does a text that the writer would not space itself,
 * one it reads straight after an inline element, or after a `>` it wrote. The space stands only once
 * something the element writes stands: where the writer takes back all it
 * wrote for the element, as the marker of an empty `<i>`, the space goes too,
 * and the next piece is spaced in its place. Being a part of its own, it
 * changes none of the parts the writer compares or rewrites, as a link's
 * `[`, a code span's backtick or a code fence.
 *
 * Left as the writer gives it: a text read straight after anything but an
 * inline element, which the writer spaces itself, but after a `>`; a text,
 * or the first text in an element spaced for it but a link, that starts with
 * what follows a word (`takesNoSpace`); what follows a rule, which the writer
 * puts on lines of its own; what follows an inline element's opening, as a link's
 * text inside a block of its own; what follows an HTML tag the writer gives
 * as written (`endsWithTag`); what is inside a `<pre>`; and text the writer
 * leaves out, as a `<noscript>`'s. Pieces of one word split across inline
 * elements, as a model number and its suffix letter, meet no element drawn
 * apart between them and stay joined.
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
  return {
    beforeNodeProcess: (event, state) => {
      const { buffer } = state
      if (entered !== undefined) {
        // What the element wrote on opening: a whole picture, or what opens it, as `**`.
        if (showAnything(buffer.slice(entered.at))) {
          const whole = voidNames.has(entered.element.name)
          if (whole) apart = false
          afterText = whole
        }
        entered = undefined
      }
      if (ended !== undefined) {
        if (buffer.length <= ended.at) {
          // Nothing the element wrote stands: its space is taken back, and still owed to the next piece, as is any
          // boundary inside it, as a block it held.
          if (ended.spaced && buffer.length === ended.at && buffer.at(-1) === " ") {
            buffer.length = ended.at - 1
            state.lastContentCache = buffer.at(-1) ?? ""
          }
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
      const { node } = event
      const entering = event.type === NodeEventEnter
      if (isElement(node)) {
        if (node.name === "pre") preDepth += entering ? 1 : -1
        if (isDrawnApart(node)) {
          apart = true
          // A rule is written on lines of its own, which the writer adds after it.
          if (node.name === "hr") afterText = false
          return
        }
        if (!entering) {
          const index = open.findLastIndex((each) => each.element === node)
          if (index >= 0) ended = open.splice(index).at(0)
          return
        }
        const spaced = owes()
        if (spaced) space()
        const opened = { element: node, at: buffer.length, spaced, texted: false, afterTextBefore: afterText }
        if (spaced) apart = false
        open.push(opened)
        entered = opened
        return
      }
      if (!isText(node) || !entering || node.excludedFromMarkdown === true || node.value.trim() === "") return
      const { value } = node
      const spacedFor = open.findLast((each) => each.spaced)
      const opening = spacedFor === undefined ? undefined : buffer[spacedFor.at]
      if (
        spacedFor?.texted === false && takesNoSpace(value) && buffer[spacedFor.at - 1] === " " &&
        (opening === undefined || !opensLink(opening))
      ) {
        // The first text written in an element spaced for it starts with what follows a word: the space goes, taken
        // out where it was written last, and emptied where the element wrote what opens it after it, as `**`, so that
        // every part after it keeps its place among the writer's. Before a link it stays, as the writer's would.
        if (buffer.length === spacedFor.at) {
          buffer.length = spacedFor.at - 1
          state.lastContentCache = buffer.at(-1) ?? ""
        } else {
          buffer[spacedFor.at - 1] = ""
        }
        spacedFor.spaced = false
      }
      for (const each of open) each.texted = true
      // The writer spaces a text itself unless what it read last is an inline element, or what it wrote last ends in
      // `>`, as text that ends in one, after which it adds no space.
      const last = buffer.at(-1)
      const writerSpaces = state.lastNode?.tagHandler?.isInline !== true && last?.endsWith(">") !== true
      if (!writerSpaces && !takesNoSpace(value) && owes()) space()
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
