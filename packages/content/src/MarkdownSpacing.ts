// SPDX-License-Identifier: AGPL-3.0-only
import { ELEMENT_NODE, type ElementNode, htmlToMarkdown, NodeEventEnter, TEXT_NODE, type TransformPlugin } from "@mdream/js"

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

const startsWithSpace = (text: string): boolean => /^\s/.test(text)

/**
 * A hook for the Markdown writer that keeps apart the pieces of text a page
 * shows apart. Inside a list item, a table's cell or a heading, the writer
 * gives the blocks it holds no line of their own, and puts a space between
 * two of them only where the second's text comes straight after the
 * boundary: one wrapped in an inline element, as a `<span>` or a `<b>`, runs
 * into the text before it, so that a card's town and its seller's badge,
 * each in a block of its own, read as one word. So the first text, picture
 * or inline element after an element drawn apart (`apartNames`) gets a space
 * before it, where what was written last is text that ends in none. Pieces
 * of one word split across inline elements, as a model number and its
 * suffix letter, meet no such element between them and stay joined; so does
 * what follows an inline element's opening, as a link's text inside a block
 * of its own. Inside a `<pre>`, text is left as written.
 */
const piecesApart = (): TransformPlugin => {
  // An element drawn apart has opened or ended since the last piece written.
  let apart = false
  // What was written last ends with text, not with what opens an inline element, as a link's `[`.
  let afterText = false
  // A space is owed before the next text, written before the element that holds it, or in front of it.
  let spaced: "none" | "written" | "owed" = "none"
  let preDepth = 0
  return {
    beforeNodeProcess: (event, state) => {
      const { node } = event
      const entering = event.type === NodeEventEnter
      let piece = false
      if (node.type === ELEMENT_NODE) {
        const { name } = node as ElementNode
        if (name === "pre") preDepth += entering ? 1 : -1
        if (apartNames.has(name)) {
          apart = true
          return
        }
        if (!entering) return
        piece = true
      } else if (node.type === TEXT_NODE && entering) {
        const { value } = node as { readonly value: string }
        if (value.trim() === "") return
        piece = !startsWithSpace(value)
        if (!piece) apart = false
      }
      if (!piece) return
      if (apart && afterText && preDepth === 0) {
        const last = state.buffer.at(-1)?.at(-1)
        if (last !== undefined && !startsWithSpace(last)) {
          if (node.type === TEXT_NODE) {
            // In front of the text, as the writer puts the space it adds itself.
            spaced = "owed"
          } else {
            // Before what the element opens, as the writer puts the space it adds before a link.
            state.buffer.push(" ")
            state.lastContentCache = " "
            spaced = "written"
          }
        }
      }
      apart = false
      afterText = node.type === TEXT_NODE || voidNames.has((node as ElementNode).name)
    },
    processTextNode: (node) => {
      if (node.value.trim() === "") return undefined
      const owed = spaced
      spaced = "none"
      afterText = true
      if (owed === "owed") return { content: ` ${node.value}`, skip: false }
      // A space written before the element that holds the text stands for the text's own.
      if (owed === "written" && startsWithSpace(node.value)) return { content: node.value.trimStart(), skip: false }
      return undefined
    }
  }
}

/**
 * The Markdown of `html`, written with the pieces of text it shows apart
 * kept apart (`piecesApart`).
 */
export const markdownFromHtml = (html: string): string => htmlToMarkdown(html, { hooks: [piecesApart()] })
