// SPDX-License-Identifier: AGPL-3.0-only
import { Result } from "effect"
import { parseHTML } from "linkedom"
import {
  defaultTreeAdapter,
  type DefaultTreeAdapterMap,
  type DefaultTreeAdapterTypes as Parse5,
  html as HtmlStandard,
  Parser,
  type Token
} from "parse5"
import { getDomain } from "tldts"
import { maxPageDepth, maxPageElements } from "xrio-contract"
import { PageTooDeep, PageTooManyElements } from "./Errors.ts"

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
 * A fragment that names another view of the page, as hash routing writes
 * one, `#/items/7` or `#!/items/7`, rather than a place on it.
 */
export const routeFragment = /^#!?\//

/** The registrable domain of a host, such as `example.co.uk`, or the host itself, as for an IP address: its Site. */
export const siteOf = (hostname: string): string => getDomain(hostname, { allowPrivateDomains: true }) ?? hostname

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

// The parsers that held more open than their bound allows, or made more
// elements, which build nothing more.
const pastTheBound = new WeakSet<Parser<DefaultTreeAdapterMap>>()

/**
 * How many more elements a page's parses may make, which `parseWithin`
 * counts down as each is made: those of the page's document and of what each
 * of its `<noscript>`s holds, read again as elements.
 */
export type ElementBudget = { left: number }

// Each parser's budget, which `BoundedParser` reads before it opens again the
// formatting elements its list holds.
const budgets = new WeakMap<Parser<DefaultTreeAdapterMap>, ElementBudget>()

/**
 * parse5's parser of documents and fragments, which builds nothing more once
 * it is in `pastTheBound`: every token it is handed after that is dropped.
 * The tokenizer can hand it more than one token in a step, as pending text
 * and then the tag after it, so pausing the tokenizer alone would still build
 * the second. parse5 exports `Parser` but marks it internal, and its own
 * `parse` and `parseFragment` run it the same way. The eight handlers are
 * parse5's `TokenHandler`, the only way its tokenizer reaches the parser:
 * `override` catches one a new version removes, and only the tests of the
 * bound one it adds, so a new version of parse5 is checked against them.
 */
class BoundedParser extends Parser<DefaultTreeAdapterMap> {
  override onCharacter(token: Token.CharacterToken): void {
    if (!pastTheBound.has(this)) super.onCharacter(token)
  }
  override onNullCharacter(token: Token.CharacterToken): void {
    if (!pastTheBound.has(this)) super.onNullCharacter(token)
  }
  override onWhitespaceCharacter(token: Token.CharacterToken): void {
    if (!pastTheBound.has(this)) super.onWhitespaceCharacter(token)
  }
  override onComment(token: Token.CommentToken): void {
    if (!pastTheBound.has(this)) super.onComment(token)
  }
  override onDoctype(token: Token.DoctypeToken): void {
    if (!pastTheBound.has(this)) super.onDoctype(token)
  }
  override onStartTag(token: Token.TagToken): void {
    if (!pastTheBound.has(this)) super.onStartTag(token)
  }
  override onEndTag(token: Token.TagToken): void {
    if (!pastTheBound.has(this)) super.onEndTag(token)
  }
  override onEof(token: Token.EOFToken): void {
    if (!pastTheBound.has(this)) super.onEof(token)
  }
  /**
   * Opens again, as the HTML standard's algorithm does, each formatting
   * element in the list that is no longer open, the newest first, up to a
   * marker or to one still open: one call can open as many as the list
   * holds. So the budget is checked first, and a call that would pass it
   * opens none and stops the parse, which so never makes those elements.
   * The name is parse5's, which its parser calls wherever the standard says
   * to reconstruct them.
   */
  // oxlint-disable-next-line eslint/no-underscore-dangle
  override _reconstructActiveFormattingElements(): void {
    if (pastTheBound.has(this)) return
    const budget = budgets.get(this)
    if (budget !== undefined) {
      let reopened = 0
      for (const entry of this.activeFormattingElements.entries) {
        if (!("element" in entry) || this.openElements.contains(entry.element)) break
        reopened++
      }
      if (reopened > budget.left) {
        budget.left = -1
        pastTheBound.add(this)
        this.tokenizer.pause()
        return
      }
    }
    // oxlint-disable-next-line eslint/no-underscore-dangle
    super._reconstructActiveFormattingElements()
  }
  /**
   * Inserts text, but nothing once the parse is past a bound: text a table
   * held back is inserted in a loop within the one call that ends it, which
   * goes on after the bound was passed, as the tokenizer's pause does not
   * reach it.
   */
  // oxlint-disable-next-line eslint/no-underscore-dangle
  override _insertCharacters(token: Token.CharacterToken): void {
    // oxlint-disable-next-line eslint/no-underscore-dangle
    if (!pastTheBound.has(this)) super._insertCharacters(token)
  }
}

/**
 * Parses `html` as a document, or as a fragment with no context, scripting on
 * or off as `options` says, with the default tree adapter, as told of each
 * element the parse makes (`made`), and returns the parser once it
 * has read all of `html`, or undefined when it held more than `room`
 * elements open at once, or made more than `options.elements` had left: the
 * parse stops there. Each element the parse makes is counted as the tree
 * adapter makes it, the parser's own copies included, such as the formatting
 * elements it opens again, so that count is exact too. The parser's stack of open
 * elements tells its tree adapter of every element it pushes or pops, so the
 * count is exact. Past the bound, a `BoundedParser` drops every token handed
 * to it after the call in which the bound was passed, and the tokenizer
 * pauses, so that nothing after it is read.
 *
 * That call still finishes: the element its token opens, the elements the
 * HTML standard has it open first, such as a `<tbody>` for a `<tr>`, and the
 * formatting elements, such as `<b>`, it opens again where the standard says
 * to reconstruct them. Text inside a table is handled in the call for the
 * token after it, which then opens that token's element too. Stopping at the
 * very element would take throwing out of the tree adapter. A formatting element joins the list of
 * those to reconstruct only through a start tag that first opens again every
 * one the list holds, so the list holds no more than were open at once,
 * within the bound, and the token opens at most that many again, once each.
 *
 * The parse is bounded because the parser looks through the elements open
 * around each element it opens, as the HTML standard's algorithm does, so
 * that each level deeper costs every element after it more: a page of
 * unclosed `<div>`s 65,536 deep took 12 seconds to parse, against
 * milliseconds at 4,096.
 */
export const parseWithin = (
  html: string,
  room: number,
  options: { readonly scripting: boolean; readonly fragment: boolean; readonly elements?: ElementBudget },
  made: (element: Parse5.Element) => void = () => undefined,
  inserted: () => void = () => undefined
): Parser<DefaultTreeAdapterMap> | undefined => {
  // A fragment's parser opens its own `<html>` as it is made, before it can
  // be stopped, so a bound that holds not even that is passed at once.
  if (room < 1) return undefined
  let open = 0
  let parser: Parser<DefaultTreeAdapterMap> | undefined
  const { elements } = options
  const stop = () => {
    if (parser === undefined || pastTheBound.has(parser)) return
    pastTheBound.add(parser)
    parser.tokenizer.pause()
  }
  const treeAdapter: typeof defaultTreeAdapter = {
    ...defaultTreeAdapter,
    createElement: (tagName, namespaceURI, attrs) => {
      const element = defaultTreeAdapter.createElement(tagName, namespaceURI, attrs)
      made(element)
      if (elements !== undefined && --elements.left < 0) stop()
      return element
    },
    insertText: (parent, text) => {
      inserted()
      defaultTreeAdapter.insertText(parent, text)
    },
    insertTextBefore: (parent, text, before) => {
      inserted()
      defaultTreeAdapter.insertTextBefore(parent, text, before)
    },
    onItemPush: () => {
      if (++open > room) stop()
    },
    onItemPop: () => void open--
  }
  const parserOptions = { scriptingEnabled: options.scripting, treeAdapter }
  // parse5 makes the fragment's parser as `new this`, so called on
  // `BoundedParser` it makes one, though its type names the class it extends.
  parser = options.fragment
    ? BoundedParser.getFragmentParser(null, parserOptions)
    : new BoundedParser(parserOptions)
  // A fragment's own `<html>`, made with its parser, can be the element past the budget.
  if (elements !== undefined && elements.left < 0) return undefined
  if (elements !== undefined) budgets.set(parser, elements)
  parser.tokenizer.write(html, true)
  return pastTheBound.has(parser) ? undefined : parser
}

/**
 * What `<noscript>` holds, from a parse with scripting on, which keeps it as
 * text where the page wrote it: read again as elements, so that Readability
 * can recover the images kept there, with as many levels as are left below
 * `maxPageDepth` where it sits, `depth` deep, or undefined when it nests
 * deeper. Text from such a parse is raw, its character references not yet
 * decoded, so it reads as the page wrote it. Given no context, parse5 parses
 * it as a template's content, which takes any element: with the `<noscript>`
 * itself as the context, it reads it as text again. A fragment's parser
 * holds an `<html>` of its own open beneath what it reads, which takes no
 * level in the page.
 *
 * It makes at most what the page's budget, `elements`, has left, which the
 * page's document's parse shares, or undefined when it makes more.
 */
const noscriptContentOf = (
  noscript: Parse5.Element,
  depth: number,
  elements: ElementBudget
): Parse5.DocumentFragment | undefined =>
  parseWithin(
    noscript.childNodes.map((child) => "value" in child ? child.value : "").join(""),
    maxPageDepth - depth + 1,
    { scripting: false, fragment: true, elements }
  )?.getFragment()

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
 *
 * A page whose parse holds more than `maxPageDepth` elements open inside one
 * another, counting those a `<noscript>` read again holds from where it
 * sits, is not parsed: its parse stops there, as `parseWithin` says, and it
 * fails with `PageTooDeep`. So is one whose parse makes more elements than
 * `maxPageElements` gives for its length: it fails with
 * `PageTooManyElements`, counting with scripting what each `<noscript>`
 * holds, read again, in whatever Mode the page was read.
 */
export const parseDocument = (
  html: string,
  options: { readonly scripting: boolean }
): Result.Result<Document, PageTooDeep | PageTooManyElements> => {
  let noscript = false
  const elements: ElementBudget = { left: maxPageElements(html.length) }
  // Which bound the parse stopped at: the elements, when they ran out.
  const refused = () =>
    elements.left < 0
      ? Result.fail(new PageTooManyElements({ characters: html.length, maxElements: maxPageElements(html.length) }))
      : Result.fail(new PageTooDeep({ maxDepth: maxPageDepth }))
  // Told of each element the parse makes, which the copy below cannot see
  // once a `<frameset>` has taken it out.
  const parsed = parseWithin(
    html.toWellFormed(),
    maxPageDepth,
    { scripting: options.scripting, fragment: false, elements },
    (element) => {
      if (element.tagName === "noscript" && element.namespaceURI === HtmlStandard.NS.HTML) noscript = true
    }
  )
  if (parsed === undefined) return refused()
  const source = parsed.document
  const hasDoctype = source.childNodes.some((node) => node.nodeName === "#documentType")
  const { document } = parseHTML(hasDoctype ? "<!DOCTYPE html><html></html>" : "<html></html>")
  document.documentElement.remove()
  if (source.mode === HtmlStandard.DOCUMENT_MODE.QUIRKS) quirksModeDocuments.add(document)
  if (noscript) noscriptDocuments.add(document)
  // Each entry: a parse5 node whose children are still to copy, the copy
  // they go into, how deep it is, the document being 0, and whether it was
  // parsed with scripting on, so that only a `<noscript>` from that parse is
  // read again. A template's children live in its content.
  const pending: Array<{
    readonly from: Parse5.ParentNode
    readonly into: Node
    readonly depth: number
    readonly scripting: boolean
  }> = [{ from: source, into: document, depth: 0, scripting: options.scripting }]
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
        const depth = entry.depth + 1
        if (!entry.scripting || child.tagName !== "noscript" || child.namespaceURI !== HtmlStandard.NS.HTML) {
          pending.push({ from: child, into: copy, depth, scripting: entry.scripting })
          continue
        }
        const content = noscriptContentOf(child, depth, elements)
        if (content === undefined) return refused()
        pending.push({ from: content, into: copy, depth, scripting: false })
      }
    }
  }
  return Result.succeed(document)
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

/** Whether `title`, an HTML `<title>`, is one of the page's own, as `titlesOf` reads them: right inside `<head>` or `<body>`. */
export const isAPageTitle = (title: Element): boolean => {
  const parent = title.parentElement
  return parent !== null && (parent.localName === "head" || parent.localName === "body")
}

/** Text with each run of white space made one space, and none at either end. */
export const collapseWhiteSpace = (text: string): string => text.replace(/\s+/g, " ").trim()
