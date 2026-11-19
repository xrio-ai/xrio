// SPDX-License-Identifier: AGPL-3.0-only
import { parseHTML } from "linkedom"
import { type DefaultTreeAdapterTypes as Parse5, html as HtmlStandard, parse } from "parse5"

// DOM node types, from the DOM standard: Node has no DOM globals to name them.
const elementNode = 1
const textNode = 3
const commentNode = 8
const documentNode = 9

export const isElement = (node: Node): node is Element => node.nodeType === elementNode
export const isText = (node: Node): node is Text => node.nodeType === textNode
export const isComment = (node: Node): node is Comment => node.nodeType === commentNode
export const isDocument = (node: Node): node is Document => node.nodeType === documentNode

/** Whether a URL is one a page can be loaded from: http or https. */
export const isWebUrl = (url: URL): boolean => url.protocol === "http:" || url.protocol === "https:"

/**
 * A node's children, copied once. linkedom builds `childNodes` anew on every
 * access, so indexing it in a loop costs time that grows with the square of
 * the number of children: seconds for a table of 10,000 rows. (Its sibling
 * links would do, but a document's doctype has no link to `<html>`.)
 */
export const childrenOf = (node: Node): Array<Node> => [...node.childNodes]

/** Every node under `root`, in document order, walked without recursion so that no depth can overflow the stack. */
export const descendantsOf = (root: Node): Array<Node> => {
  const nodes: Array<Node> = []
  const pending = childrenOf(root).toReversed()
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    nodes.push(node)
    pending.push(...childrenOf(node).toReversed())
  }
  return nodes
}

/** A copy, in `document`, of one of parse5's elements, without its children. */
const elementOf = (document: Document, source: Parse5.Element): Element => {
  const element = source.namespaceURI === HtmlStandard.NS.HTML
    ? document.createElement(source.tagName)
    : document.createElementNS(source.namespaceURI, source.tagName)
  for (const attribute of source.attrs) {
    element.setAttribute(
      attribute.prefix === undefined ? attribute.name : `${attribute.prefix}:${attribute.name}`,
      attribute.value
    )
  }
  return element
}

/**
 * Parses HTML into the document a browser would build from it. parse5
 * implements the HTML standard's parsing algorithm: implied `<html>`,
 * `<head>` and `<body>`, closed elements, misplaced table content. Its tree
 * is copied node by node into linkedom, which provides the DOM Readability
 * works on: linkedom's own parser keeps a fragment's shape (a lone `<p>`
 * becomes the root) and fails on text without markup. The copy is a loop, so
 * no nesting depth can overflow the stack. Any document type is written as
 * `<!DOCTYPE html>`.
 */
export const parseDocument = (html: string): Document => {
  // With scripting off, parse5 reads <noscript> as elements, not text, so
  // that Readability can recover the images kept there, and a page read
  // without running its scripts shows what they hold.
  const source = parse(html, { scriptingEnabled: false })
  const hasDoctype = source.childNodes.some((node) => node.nodeName === "#documentType")
  const { document } = parseHTML(hasDoctype ? "<!DOCTYPE html><html></html>" : "<html></html>")
  document.documentElement.remove()
  // Each entry: a parse5 node whose children are still to copy, and the copy
  // they go into. A template's children live in its content.
  const pending: Array<{ readonly from: Parse5.ParentNode; readonly into: Node }> = [{ from: source, into: document }]
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const children = "content" in entry.from ? entry.from.content.childNodes : entry.from.childNodes
    for (const child of children) {
      if ("value" in child) {
        entry.into.appendChild(document.createTextNode(child.value))
      } else if ("data" in child) {
        entry.into.appendChild(document.createComment(child.data))
      } else if ("tagName" in child) {
        const copy = elementOf(document, child)
        entry.into.appendChild(copy)
        pending.push({ from: child, into: copy })
      }
    }
  }
  return document
}

/** A document as HTML, from the DOM standard's own properties. */
export const serialize = (document: Document): string =>
  `${document.doctype === null ? "" : `<!DOCTYPE ${document.doctype.name}>`}${document.documentElement.outerHTML}`

/** What relative URLs in a page resolve against: its `<base href>`, or else its own URL. */
export const baseUrlOf = (document: Document, pageUrl: URL): URL => {
  const href = document.querySelector("base[href]")?.getAttribute("href")
  const base = href === null || href === undefined ? null : URL.parse(href.trim(), pageUrl)
  return base !== null && isWebUrl(base) ? base : pageUrl
}

/** Text with each run of white space made one space, and none at either end. */
export const collapseWhiteSpace = (text: string): string => text.replace(/\s+/g, " ").trim()
