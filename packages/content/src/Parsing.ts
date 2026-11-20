// SPDX-License-Identifier: AGPL-3.0-only
import { parseHTML } from "linkedom"
import {
  defaultTreeAdapter,
  type DefaultTreeAdapterTypes as Parse5,
  html as HtmlStandard,
  parse,
  parseFragment
} from "parse5"

// DOM node types, from the DOM standard: Node has no DOM globals to name them.
const elementNode = 1
const textNode = 3
const commentNode = 8
const documentNode = 9
const documentTypeNode = 10

export const isElement = (node: Node): node is Element => node.nodeType === elementNode
export const isText = (node: Node): node is Text => node.nodeType === textNode
export const isComment = (node: Node): node is Comment => node.nodeType === commentNode
export const isDocument = (node: Node): node is Document => node.nodeType === documentNode
export const isDocumentType = (node: Node): node is DocumentType => node.nodeType === documentTypeNode

/**
 * Whether a node is an HTML element, not an SVG one, which can share its
 * name. linkedom gives every element outside SVG the HTML namespace, so a
 * MathML element counts as HTML here.
 */
export const isHtmlElement = (node: Node | null): node is Element =>
  node !== null && isElement(node) && node.namespaceURI === HtmlStandard.NS.HTML

// MathML's text integration points, whose child elements a parser makes
// HTML's, but for these two.
const mathMlTextIntegrationPoints = new Set(["mi", "mn", "mo", "ms", "mtext"])
const mathMlInTextIntegrationPoints = new Set(["malignmark", "mglyph"])

// The `encoding`s that make a MathML `<annotation-xml>` an HTML integration
// point, whose child elements a parser makes HTML's.
const htmlEncodings = new Set(["application/xhtml+xml", "text/html"])

/**
 * Where a node sits, as a parser places it: among HTML's elements, inside
 * `<math>`, or right inside one of MathML's text integration points.
 * linkedom gives every element outside SVG the HTML namespace, so where it
 * sits tells a MathML element from an HTML one of the same name, such as a
 * `<style>` in `<math>`, which a parser reads as MathML's.
 */
export type Place = "html" | "mathMl" | "mathMlText"

/** Whether a parser made `element`, sitting in `place`, an HTML element. */
export const isHtmlIn = (element: Element, place: Place): boolean => {
  if (!isHtmlElement(element) || place === "mathMl") return false
  if (place === "mathMlText" && mathMlInTextIntegrationPoints.has(element.localName)) return false
  return element.localName !== "math"
}

/** Where the children of `element`, an HTML element or not as `html` says, sit. */
export const placeWithin = (element: Element, html: boolean): Place => {
  // An SVG element's children that linkedom calls HTML are HTML's: only an
  // HTML integration point, such as `<foreignObject>`, holds any, since
  // `flattenShadowRoots` fills only HTML's `<slot>`.
  if (html || !isHtmlElement(element)) return "html"
  if (mathMlTextIntegrationPoints.has(element.localName)) return "mathMlText"
  const encoding = element.getAttribute("encoding")?.toLowerCase() ?? ""
  return element.localName === "annotation-xml" && htmlEncodings.has(encoding) ? "html" : "mathMl"
}

/**
 * Whether a parser made `element` an HTML element, as `Place` tells from
 * where it sits: an SVG or MathML element can share an HTML element's name,
 * such as a `<template>` or a `<slot>`. Its ancestors are walked once, so it
 * suits the few elements asked about, not every node of a page.
 */
export const isHtmlInTree = (element: Element): boolean => {
  const ancestors: Array<Element> = []
  for (let ancestor = element.parentElement; ancestor !== null; ancestor = ancestor.parentElement) {
    ancestors.push(ancestor)
  }
  let place: Place = "html"
  for (const ancestor of ancestors.toReversed()) place = placeWithin(ancestor, isHtmlIn(ancestor, place))
  return isHtmlIn(element, place)
}

/** Whether a URL is one a page can be loaded from: http or https. */
export const isWebUrl = (url: URL): boolean => url.protocol === "http:" || url.protocol === "https:"

/**
 * A node's children, copied once. linkedom builds `childNodes` anew on every
 * access, so indexing it in a loop costs time that grows with the square of
 * the number of children: seconds for a table of 10,000 rows. (Its sibling
 * links would do, but a document's doctype has no link to `<html>`.)
 */
export const childrenOf = (node: Node): Array<Node> => [...node.childNodes]

/**
 * Every node under `root`, in document order, walked without recursion so
 * that no depth can overflow the stack, but for each node `skip` names, with
 * all under it. Children are pushed one at a time: spread into one call as
 * arguments, a long list of them overflows it too.
 */
export const descendantsOf = (root: Node, skip?: (node: Node) => boolean): Array<Node> => {
  const nodes: Array<Node> = []
  const pending = childrenOf(root).toReversed()
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (skip?.(node) === true) continue
    nodes.push(node)
    for (const child of childrenOf(node).toReversed()) pending.push(child)
  }
  return nodes
}

/**
 * Appends `nodes` to `parent`, one at a time: spread into one call as
 * arguments, as `append` takes them, a long list of nodes overflows the stack.
 * They are copied into an array first: the DOM standard's `childNodes` is a
 * live list, which moving its nodes changes, though linkedom's is built anew
 * on each read.
 */
export const appendAll = (parent: Node, nodes: Iterable<Node>): void => {
  for (const node of Array.from(nodes)) parent.appendChild(node)
}

/** Puts `nodes` in the place of `node`, one at a time, for the reason `appendAll` gives. */
export const replaceWithAll = (node: ChildNode, nodes: Iterable<Node>): void => {
  for (const replacement of Array.from(nodes)) node.parentNode?.insertBefore(replacement, node)
  node.remove()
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

// The documents `parseDocument` read in quirks mode, as an old or missing
// document type asks; a linkedom document keeps no mode of its own.
const quirksModeDocuments = new WeakSet<Document>()

/**
 * Whether `parseDocument` read `document` in quirks mode, where some
 * elements leave others open: a `<table>` leaves an open `<p>` open.
 */
export const isQuirksMode = (document: Document): boolean => quirksModeDocuments.has(document)

// The documents whose parse made an HTML `<noscript>` element, whether or not
// it is still in the document.
const noscriptDocuments = new WeakSet<Document>()

/**
 * Whether parsing `document` made an HTML `<noscript>` element, kept or not:
 * a `<frameset>` can take away the body that held one. Text that only spells
 * the tag, in a comment or a script, makes none.
 */
export const madeNoscript = (document: Document): boolean => noscriptDocuments.has(document)

/**
 * Parses HTML into the document a browser would build from it, running
 * scripts or not as `scripting` says. parse5 implements the HTML standard's
 * parsing algorithm: implied `<html>`, `<head>` and `<body>`, closed
 * elements, misplaced table content. Its tree is copied node by node into
 * linkedom, which provides the DOM Readability works on: linkedom's own
 * parser keeps a fragment's shape (a lone `<p>` becomes the root) and fails
 * on text without markup. The copy is a loop, so no nesting depth can
 * overflow the stack. Any document type is written as `<!DOCTYPE html>`.
 * A lone surrogate, which a page's script can put in the DOM that a browser
 * Mode reads the page from, is read as U+FFFD, as a browser writes it when
 * it encodes the page: parse5 fails on some.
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
  let noscript = false
  // The default tree, told of each element it makes, which the copy below
  // cannot see once a `<frameset>` has taken it out.
  const treeAdapter: typeof defaultTreeAdapter = {
    ...defaultTreeAdapter,
    createElement: (tagName, namespaceURI, attrs) => {
      if (tagName === "noscript" && namespaceURI === HtmlStandard.NS.HTML) noscript = true
      return defaultTreeAdapter.createElement(tagName, namespaceURI, attrs)
    }
  }
  const source = parse(html.toWellFormed(), { scriptingEnabled: options.scripting, treeAdapter })
  const hasDoctype = source.childNodes.some((node) => node.nodeName === "#documentType")
  const { document } = parseHTML(hasDoctype ? "<!DOCTYPE html><html></html>" : "<html></html>")
  document.documentElement.remove()
  if (source.mode === HtmlStandard.DOCUMENT_MODE.QUIRKS) quirksModeDocuments.add(document)
  if (noscript) noscriptDocuments.add(document)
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

/** Whether an element is inside an HTML `<noscript>`. */
export const inNoscript = (element: Element): boolean => {
  for (let ancestor = element.parentElement; ancestor !== null; ancestor = ancestor.parentElement) {
    if (isHtmlElement(ancestor) && ancestor.localName === "noscript") return true
  }
  return false
}

/**
 * The `<base href>` that sets a page's base URL: the page's first, or
 * undefined when it has none. In a document parsed with scripting, one in a
 * `<noscript>` does not count: a browser running scripts holds what
 * `<noscript>` holds as text, which `parseDocument` reads again as elements.
 * Without scripting, it counts as any other does, as in a browser with
 * scripting off, where it is an element.
 */
export const baseOf = (document: Document, options: { readonly scripting: boolean }): Element | undefined =>
  [...document.querySelectorAll("base[href]")].find((base) =>
    isHtmlInTree(base) && !(options.scripting && inNoscript(base))
  )

/**
 * What relative URLs in a page resolve against: the `href` of `base`, the
 * element `baseOf` finds, resolved against the page's URL, or else the
 * page's own URL.
 */
export const baseUrlOf = (base: Element | undefined, pageUrl: URL): URL => {
  const href = base?.getAttribute("href")
  const url = href === null || href === undefined ? null : URL.parse(href.trim(), pageUrl)
  return url !== null && isWebUrl(url) ? url : pageUrl
}

/**
 * A page's own HTML `<title>`s, in document order: those right inside its
 * `<head>` or `<body>`, the first of which is the page's title. Not only in
 * the head: an element the head cannot hold, such as a `<noscript>` image in
 * a page read without scripts, ends it, and the rest of the head, title
 * included, goes into the body. A `<title>` inside another element is not
 * one: in an XML page read as HTML, such as a feed, each entry's `<title>`
 * is the entry's own, which a browser shows. An SVG's `<title>` names its
 * drawing, not the page. An HTML page that puts a `<title>` inside another
 * element in its body, which a browser would take and not show, is left
 * without it, and its text stays in the page's text.
 */
export const titlesOf = (document: Document): Array<Element> =>
  [...document.querySelectorAll("head > title, body > title")].filter(isHtmlElement)

/** Text with each run of white space made one space, and none at either end. */
export const collapseWhiteSpace = (text: string): string => text.replace(/\s+/g, " ").trim()
