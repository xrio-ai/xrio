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

// Inline elements that hold nothing, so that what the writer gives for one,
// as a picture's Markdown, is whole, and opens nothing a text goes into.
const voidNames: ReadonlySet<string> = new Set(["img", "input", "wbr"])

const isElement = (node: MarkdownNode): node is ElementNode => node.type === ELEMENT_NODE

const isText = (node: MarkdownNode): node is TextNode => node.type === TEXT_NODE

/** Whether `parts`, some of what the writer has written, show anything. */
const showAnything = (parts: ReadonlyArray<string>): boolean => parts.some((part) => part.trim() !== "")

/**
 * Whether `text` starts with what follows a word with no space before it, as
 * a comma or a closing bracket: the writer adds no space in front of such a
 * text after a block, and neither does this.
 */
const followsAWord = (text: string): boolean => /^[.,!?:;)\]]/.test(text)

/** Whether a part the writer wrote opens a link, whose space the writer adds itself, and reads back as written. */
const opensLink = (part: string): boolean => part.endsWith("[")

/**
 * A hook for the Markdown writer that keeps apart the pieces of text a page
 * shows apart. Inside a list item, a table's cell or a heading, the writer
 * gives the blocks it holds no line of their own, and puts a space between
 * two of them only where the second's text comes straight after the
 * boundary: one wrapped in an inline element, as a `<span>` or a `<b>`, runs
 * into the text before it, so that a card's town and its seller's badge,
 * each in a block of its own, read as one word. So the first inline element
 * opened after an element drawn apart (`apartNames`), where what was written
 * last is text that ends in no space, owes a space, paid once a text or a
 * picture is written inside it: in front of the first part it wrote, as a
 * bold price's `**`, or, where it wrote none, as a part of its own before
 * the text, as the writer puts the space it adds before a link. An element
 * that writes nothing of its own, as an empty `<i>` whose marker the writer
 * takes back, leaves no space behind. A text straight after the boundary is
 * left to the writer, which adds its own, and so is a link, which the writer
 * spaces itself, and a text that starts with what follows a word
 * (`followsAWord`). Pieces of one word split across inline elements, as a
 * model number and its suffix letter, meet no such element between them and
 * stay joined; so does what follows an inline element's opening, as a link's
 * text inside a block of its own, and what follows HTML the writer gives as
 * written, which ends in `>`. Inside a `<pre>`, and for text the writer
 * leaves out, as a `<noscript>`'s, nothing is changed.
 */
const piecesApart = (): TransformPlugin => {
  // An element drawn apart has opened or ended since the last piece written.
  let apart = false
  // What was written last ends with text or a picture, not with what opens an inline element, as a link's `[`.
  let afterText = false
  // The inline element opened last, until the next event: where its parts begin, and whether it holds nothing, as a
  // picture, so that what it writes is whole.
  let opened: { readonly at: number; readonly whole: boolean } | undefined
  // The inline element that owes a space, and where its parts begin among the writer's.
  let owing: { readonly element: ElementNode; readonly at: number } | undefined
  let preDepth = 0
  return {
    beforeNodeProcess: (event, state) => {
      const { buffer } = state
      // Pays the space owed: in front of the first part the owing element wrote, but a link's, or as a part of its own.
      const pay = (): void => {
        if (owing === undefined) return
        const { at } = owing
        owing = undefined
        apart = false
        const before = buffer[at - 1]?.at(-1)
        if (before === undefined || /[\s>]/.test(before)) return
        const first = buffer[at]
        if (first === undefined) {
          buffer.push(" ")
          state.lastContentCache = " "
        } else if (!opensLink(first) && !/^\s/.test(first)) {
          buffer[at] = ` ${first}`
          if (at === buffer.length - 1) state.lastContentCache = buffer[at]
        }
      }
      if (opened !== undefined) {
        if (showAnything(buffer.slice(opened.at))) {
          if (opened.whole) pay()
          // What is written after the boundary has begun, so a picture beside it is not apart from it.
          apart = false
          afterText = opened.whole
        }
        opened = undefined
      }
      const { node } = event
      const entering = event.type === NodeEventEnter
      if (isElement(node)) {
        const element = node
        if (element.name === "pre") preDepth += entering ? 1 : -1
        if (apartNames.has(element.name)) {
          apart = true
          return
        }
        if (!entering) {
          // An element that wrote no text or picture of its own owes nothing more.
          if (owing?.element === element) owing = undefined
          return
        }
        if (owing === undefined && apart && afterText && preDepth === 0) owing = { element, at: buffer.length }
        opened = { at: buffer.length, whole: voidNames.has(element.name) }
        return
      }
      if (!isText(node) || !entering || node.excludedFromMarkdown === true) return
      const { value } = node
      if (value.trim() === "") return
      if (followsAWord(value) || /^\s/.test(value)) owing = undefined
      pay()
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
 * kept apart (`piecesApart`).
 */
export const markdownFromHtml = (html: string): string => htmlToMarkdown(html, { hooks: [piecesApart()] })
