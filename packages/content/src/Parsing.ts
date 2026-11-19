// SPDX-License-Identifier: AGPL-3.0-only
import { parseHTML } from "linkedom"
import { type DefaultTreeAdapterTypes as Parse5, html as HtmlStandard, parse, parseFragment } from "parse5"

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
 * What `<noscript>` holds, from a parse with scripting on, which keeps it as
 * text where the page wrote it: read again as elements, so that Readability
 * can recover the images kept there. Text from such a parse is raw, its
 * character references not yet decoded, so it reads as the page wrote it.
 * Given no context, parse5 parses it as a template's content, which takes any
 * element: with the `<noscript>` itself as the context, it reads it as text
 * again.
 */
const noscriptContentOf = (noscript: Parse5.Element): Parse5.DocumentFragment =>
  parseFragment(noscript.childNodes.map((child) => "value" in child ? child.value : "").join(""), {
    scriptingEnabled: false
  })

/**
 * Parses HTML into the document a browser would build from it, running
 * scripts or not as `scripting` says. parse5 implements the HTML standard's
 * parsing algorithm: implied `<html>`, `<head>` and `<body>`, closed
 * elements, misplaced table content. Its tree is copied node by node into
 * linkedom, which provides the DOM Readability works on: linkedom's own
 * parser keeps a fragment's shape (a lone `<p>` becomes the root) and fails
 * on text without markup. The copy is a loop, so no nesting depth can
 * overflow the stack. Any document type is written as `<!DOCTYPE html>`.
 *
 * The two differ only in how `<noscript>` is read. Without scripting, what
 * it holds is read as elements, which a browser shows, by the rules of where
 * it is. In `<head>`, it holds only `<link>`, `<meta>` and `<style>`:
 * anything else ends it, and goes outside it with all that follows. An
 * element a head takes, such as a `<title>`, stays in the head; text or an
 * element a head does not take, such as an image, ends the head too, and
 * goes into the body with the rest of the head. In the body, the body's
 * rules can move content across its edges too. For example, a `<div>` in a
 * `<noscript>` in a `<p>` ends both and stays in the body, and a `<div>`,
 * `<p>` or other block left open in it keeps `</noscript>` from ending it,
 * so that it takes in what follows, up to the end of an element around it.
 *
 * With scripting, what `<noscript>` holds is its text up to `</noscript>`,
 * inside it, as a browser running scripts reads it. That text is read again
 * as elements, still inside it, so that Readability can still recover the
 * images kept there. Only HTML's `<noscript>` is read again: one in SVG or
 * MathML is an element of theirs, whose text is already text.
 */
export const parseDocument = (html: string, options: { readonly scripting: boolean }): Document => {
  const source = parse(html, { scriptingEnabled: options.scripting })
  const hasDoctype = source.childNodes.some((node) => node.nodeName === "#documentType")
  const { document } = parseHTML(hasDoctype ? "<!DOCTYPE html><html></html>" : "<html></html>")
  document.documentElement.remove()
  // Each entry: a parse5 node whose children are still to copy, the copy
  // they go into, and whether it was parsed with scripting on, so that only
  // a `<noscript>` from that parse is read again. A template's children live
  // in its content.
  const pending: Array<{ readonly from: Parse5.ParentNode; readonly into: Node; readonly scripting: boolean }> = [
    { from: source, into: document, scripting: options.scripting }
  ]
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
        pending.push(
          entry.scripting && child.tagName === "noscript" && child.namespaceURI === HtmlStandard.NS.HTML
            ? { from: noscriptContentOf(child), into: copy, scripting: false }
            : { from: child, into: copy, scripting: entry.scripting }
        )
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
