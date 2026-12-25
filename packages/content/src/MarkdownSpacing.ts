// SPDX-License-Identifier: AGPL-3.0-only
import {
  ELEMENT_NODE,
  type ElementNode,
  htmlToMarkdown,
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

/**
 * Whether `text` starts with white space, or with what follows a word with no
 * space before it, as a comma or a closing bracket: the writer adds no space
 * in front of such a text after a block, and neither does this.
 */
const takesNoSpace = (text: string): boolean => /^[\s.,!?:;)\]]/.test(text)

/** Whether `parts`, some of what the writer has written, show anything. */
const showAnything = (parts: ReadonlyArray<string>): boolean => parts.some((part) => part.trim() !== "")

/**
 * A hook for the Markdown writer that keeps apart the pieces of text a page
 * shows apart. Inside a list item, a table's cell or a heading, the writer
 * gives the blocks it holds no line of their own, and puts a space between
 * two of them only where the second's text comes straight after the
 * boundary: one wrapped in an inline element, as a `<span>` or a `<b>`, runs
 * into the text before it, so that a card's town and its seller's badge,
 * each in a block of its own, read as one word. So what is written first
 * after an element drawn apart (`apartNames`), when it is a text inside an
 * inline element, or what an inline element writes, as a bold price's `**`
 * or a picture, gets a space in front of it, where what was written last is
 * text that ends in none: as the writer puts the spaces it adds itself, in
 * front of the text, or as a part of its own before the element's, which is
 * taken back where the element writes nothing. A text straight after the
 * boundary is left to the writer, which adds its own, and so is one that
 * starts with what follows a word with no space before it (`takesNoSpace`). Pieces of one word
 * split across inline elements, as a model number and its suffix letter,
 * meet no such element between them and stay joined; so does what follows an
 * inline element's opening, as a link's text inside a block of its own, and
 * what follows HTML the writer gives as written, which ends in `>`. Inside
 * a `<pre>`, text is left as written.
 */
const piecesApart = (): TransformPlugin => {
  // An element drawn apart has opened or ended since the last piece written.
  let apart = false
  // What was written last ends with text or a picture, not with what opens an inline element, as a link's `[`.
  let afterText = false
  // The inline element opened last, until the next event: where its parts begin among the writer's, whether a space
  // was written before them, and whether it holds nothing, as a picture, so that what it writes is whole.
  let opened: { readonly at: number; readonly spaced: boolean; readonly whole: boolean } | undefined
  // The event before this one opened an inline element, so that the writer adds no space in front of a text.
  let afterOpening = false
  // The text being written is owed a space in front of it.
  let textOwed = false
  let preDepth = 0
  return {
    beforeNodeProcess: (event, state) => {
      const { buffer } = state
      if (opened !== undefined) {
        const written = buffer.slice(opened.at)
        if (showAnything(written)) {
          // A part that brings its own space empties this one, rather than taking it out, so that every part after
          // it keeps its place among the writer's.
          if (opened.spaced && /^\s/.test(written.join(""))) buffer[opened.at - 1] = ""
          apart = false
          afterText = opened.whole
        } else if (opened.spaced && buffer.length === opened.at && buffer.at(-1) === " ") {
          // The element wrote nothing: its space is taken back, and still owed to what is written next.
          buffer.length = opened.at - 1
          state.lastContentCache = buffer.at(-1) ?? ""
        }
        opened = undefined
      }
      const textBefore = afterOpening
      afterOpening = false
      const owes = (): boolean => {
        const last = buffer.at(-1)?.at(-1)
        return apart && afterText && preDepth === 0 && last !== undefined && !/[\s>]/.test(last)
      }
      const { node } = event
      const entering = event.type === NodeEventEnter
      if (node.type === ELEMENT_NODE) {
        const { name } = node as ElementNode
        if (name === "pre") preDepth += entering ? 1 : -1
        if (apartNames.has(name)) {
          apart = true
          return
        }
        if (!entering) return
        const spaced = owes()
        if (spaced) {
          // Before what the element writes, as the writer puts the space it adds before a link.
          buffer.push(" ")
          state.lastContentCache = " "
        }
        opened = { at: buffer.length, spaced, whole: voidNames.has(name) }
        afterOpening = true
        return
      }
      if (node.type !== TEXT_NODE || !entering) return
      const { value } = node as TextNode
      if (value.trim() === "") return
      textOwed = textBefore && !takesNoSpace(value) && owes()
      apart = false
    },
    processTextNode: (node) => {
      if (node.value.trim() === "") return undefined
      const owed = textOwed
      textOwed = false
      afterText = true
      // In front of the text, as the writer puts the space it adds itself.
      return owed ? { content: ` ${node.value}`, skip: false } : undefined
    }
  }
}

/**
 * The Markdown of `html`, written with the pieces of text it shows apart
 * kept apart (`piecesApart`).
 */
export const markdownFromHtml = (html: string): string => htmlToMarkdown(html, { hooks: [piecesApart()] })
