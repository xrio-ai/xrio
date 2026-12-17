// SPDX-License-Identifier: AGPL-3.0-only
import { Readability } from "@mozilla/readability"
import { absolutizeUrls, unwrapNoscript } from "./Cleaning.ts"
import {
  appendAll,
  childrenOf,
  collapseWhiteSpace,
  descendantsOf,
  isElement,
  isHtmlElement,
  isText,
  titlesOf
} from "./Parsing.ts"

/** A page's main content, and the title Readability found for it. */
export interface MainContent {
  readonly element: Element
  readonly title: string | undefined
  /**
   * Whether most of its text is a dialog's, shown over the page, such as the
   * page's cookie settings, which Readability can take for the page's
   * content when they are its longest paragraphs.
   */
  readonly fromDialog: boolean
  /**
   * Whether, when it is not mostly a dialog's, most of its text is the
   * page's own header's or footer's, the parts a site shows around every
   * page, or a dialog's, such as a cookie notice a site puts in its header
   * without marking it as a dialog, or its footer's legal notices, which
   * Readability can take for the page's content when the page's own is in
   * short items, as a store's offers are.
   */
  readonly fromHeaderOrFooter: boolean
}

// Marks the page's own `<h1>`s, which Readability turns into `<h2>`s. It
// carries attributes over when it changes a tag (`_setNodeTag` in
// Readability.js), so the mark finds them again exactly.
const topHeadingMark = "data-xrio-top-heading"

// A comment in CSS, which a browser reads as nothing.
const cssComment = /\/\*[\s\S]*?\*\//g

/**
 * The value an element's inline style gives `property`, in lower case, as a
 * browser takes it: its comments read as nothing, and of its declarations
 * of `property` that give a value, the last, unless an earlier one is
 * `!important` and that one is not. A declaration with no value is one a
 * browser drops. Undefined when the style gives none.
 */
const inlineValueOf = (element: Element, property: string): string | undefined => {
  let value: string | undefined
  let important = false
  for (const declaration of (element.getAttribute("style") ?? "").replace(cssComment, " ").split(";")) {
    const colon = declaration.indexOf(":")
    if (colon === -1 || declaration.slice(0, colon).trim().toLowerCase() !== property) continue
    const written = declaration.slice(colon + 1).trim().toLowerCase()
    const isImportant = /!\s*important$/.test(written)
    const given = written.replace(/!\s*important$/, "").trim()
    if (given === "" || (important && !isImportant)) continue
    value = given
    important = isImportant
  }
  return value
}

/**
 * Whether a node is an element a reader does not see, and with it everything
 * inside it: one Readability leaves out of the main content as unseen
 * (`_isProbablyVisible` in Readability.js), as it has the `hidden` attribute,
 * `aria-hidden="true"`, or an inline style whose `display` is `none` or whose
 * `visibility` is `hidden`, each read as the style finally gives it; or a
 * `<dialog>` left closed, without `open`, as a browser keeps one until a
 * script shows it.
 */
const isUnseen = (node: Node): boolean =>
  isElement(node) && (
    node.hasAttribute("hidden") ||
    node.getAttribute("aria-hidden")?.trim().toLowerCase() === "true" ||
    isHiddenByStyle(node) ||
    (node.localName === "dialog" && !node.hasAttribute("open"))
  )

/**
 * Whether a node is what a closed `<details>` keeps folded: any of its
 * children but its `<summary>`, which a browser shows alone until the
 * details are opened.
 */
const isFolded = (node: Node): boolean => {
  const parent = node.parentElement
  return parent !== null && parent.localName === "details" && !parent.hasAttribute("open") &&
    !(isElement(node) && node.localName === "summary")
}

/** Whether a reader does not see a node: an element that is unseen (`isUnseen`), or what a closed `<details>` folds. */
const isHidden = (node: Node): boolean => isUnseen(node) || isFolded(node)

/**
 * How long the text under `root` that a reader sees is: each text node's,
 * its white space collapsed, outside what a reader does not see
 * (`isHidden`), such as a menu a page keeps hidden or folded until it is
 * opened.
 */
export const shownTextLengthOf = (root: Node): number =>
  descendantsOf(root, isHidden).reduce(
    (sum, node) => isText(node) ? sum + collapseWhiteSpace(node.data).length : sum,
    0
  )

/** An element's roles: `role` is a list of words, in any case. */
const rolesOf = (element: Element): ReadonlyArray<string> =>
  (element.getAttribute("role") ?? "").toLowerCase().split(/\s+/).filter((role) => role !== "")

// The roles a browser knows: WAI-ARIA 1.2's concrete roles, and those its
// digital publishing (DPUB-ARIA 1.1) and graphics (Graphics-ARIA 1.0)
// modules define, so that a role none defines is passed over, as a browser
// does.
const knownRoles: ReadonlySet<string> = new Set([
  "alert",
  "alertdialog",
  "application",
  "article",
  "banner",
  "blockquote",
  "button",
  "caption",
  "cell",
  "checkbox",
  "code",
  "columnheader",
  "combobox",
  "complementary",
  "contentinfo",
  "definition",
  "deletion",
  "dialog",
  "directory",
  "document",
  "emphasis",
  "feed",
  "figure",
  "form",
  "generic",
  "grid",
  "gridcell",
  "group",
  "heading",
  "img",
  "insertion",
  "link",
  "list",
  "listbox",
  "listitem",
  "log",
  "main",
  "marquee",
  "math",
  "menu",
  "menubar",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "meter",
  "navigation",
  "none",
  "note",
  "option",
  "paragraph",
  "presentation",
  "progressbar",
  "radio",
  "radiogroup",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "scrollbar",
  "search",
  "searchbox",
  "separator",
  "slider",
  "spinbutton",
  "status",
  "strong",
  "subscript",
  "superscript",
  "switch",
  "tab",
  "table",
  "tablist",
  "tabpanel",
  "term",
  "textbox",
  "time",
  "timer",
  "toolbar",
  "tooltip",
  "tree",
  "treegrid",
  "treeitem",
  "doc-abstract",
  "doc-acknowledgments",
  "doc-afterword",
  "doc-appendix",
  "doc-backlink",
  "doc-biblioentry",
  "doc-bibliography",
  "doc-biblioref",
  "doc-chapter",
  "doc-colophon",
  "doc-conclusion",
  "doc-cover",
  "doc-credit",
  "doc-credits",
  "doc-dedication",
  "doc-endnote",
  "doc-endnotes",
  "doc-epigraph",
  "doc-epilogue",
  "doc-errata",
  "doc-example",
  "doc-footnote",
  "doc-foreword",
  "doc-glossary",
  "doc-glossref",
  "doc-index",
  "doc-introduction",
  "doc-noteref",
  "doc-notice",
  "doc-pagebreak",
  "doc-pagefooter",
  "doc-pageheader",
  "doc-pagelist",
  "doc-part",
  "doc-preface",
  "doc-prologue",
  "doc-pullquote",
  "doc-qna",
  "doc-subtitle",
  "doc-tip",
  "doc-toc",
  "graphics-document",
  "graphics-object",
  "graphics-symbol"
])

// WAI-ARIA 1.2's global states and properties: an element with any of them
// keeps its tag's role though it is given `none` or `presentation`.
const globalAriaAttributes: ReadonlyArray<string> = [
  "aria-atomic",
  "aria-busy",
  "aria-controls",
  "aria-current",
  "aria-describedby",
  "aria-details",
  "aria-disabled",
  "aria-dropeffect",
  "aria-errormessage",
  "aria-flowto",
  "aria-grabbed",
  "aria-haspopup",
  "aria-hidden",
  "aria-invalid",
  "aria-keyshortcuts",
  "aria-label",
  "aria-labelledby",
  "aria-live",
  "aria-owns",
  "aria-relevant",
  "aria-roledescription"
]

// The elements a reader can focus by themselves, which also keep their tag's
// role though they are given `none` or `presentation`.
const focusableElements = "a[href], area[href], button, input, select, textarea, iframe, summary"

/**
 * Whether WAI-ARIA has a browser pass over `none` or `presentation` on an
 * element: one a reader can focus, by its tag, `tabindex` or
 * `contenteditable`, or with a global ARIA state or property.
 */
const keepsItsRoleOverPresentation = (element: Element): boolean =>
  element.matches(focusableElements) ||
  element.hasAttribute("tabindex") ||
  element.hasAttribute("contenteditable") ||
  globalAriaAttributes.some((name) => element.hasAttribute(name))

/**
 * The role a browser gives an element by its `role`: the first of its roles
 * that a browser knows (`knownRoles`), or undefined when none is, as for no
 * `role` at all, so that the element keeps its tag's own. So it is, too,
 * when that role is `none` or `presentation` and the element keeps its role
 * over them (`keepsItsRoleOverPresentation`).
 */
const givenRoleOf = (element: Element): string | undefined => {
  const role = rolesOf(element).find((each) => knownRoles.has(each))
  const presentational = role === "none" || role === "presentation"
  return presentational && keepsItsRoleOverPresentation(element) ? undefined : role
}

const dialogRoles: ReadonlySet<string> = new Set(["dialog", "alertdialog"])

/**
 * Whether an element is a dialog, as a page marks one: a `<dialog>`, an
 * element whose roles name a dialog's, or one that says it is modal.
 */
const isDialog = (element: Element): boolean =>
  element.localName === "dialog" ||
  rolesOf(element).some((role) => dialogRoles.has(role)) ||
  element.getAttribute("aria-modal")?.trim().toLowerCase() === "true"

// The elements, and the roles, that make a `<header>` or `<footer>` inside
// them theirs rather than the page's, as a browser tells the page's own
// header and footer (the `banner` and `contentinfo` roles) from an
// article's: such an element scopes it whatever role it is given, and so
// does any element given one of those roles.
const sectioningElements: ReadonlySet<string> = new Set(["article", "aside", "main", "nav", "section"])
const sectioningRoles: ReadonlySet<string> = new Set(["article", "complementary", "main", "navigation", "region"])
const headerAndFooterRoles: ReadonlySet<string> = new Set(["banner", "contentinfo"])
const headerAndFooterElements: ReadonlySet<string> = new Set(["header", "footer"])

/** Whether an element keeps a `<header>` or `<footer>` inside it its own, as `sectioningElements` says. */
const isSectioning = (element: Element): boolean =>
  sectioningElements.has(element.localName) || sectioningRoles.has(givenRoleOf(element) ?? "")

/**
 * Whether an element is the page's own header or footer, as a browser tells
 * one. An element given a role it knows (`givenRoleOf`) is one when that
 * role is `banner` or `contentinfo`, and not otherwise, as a
 * `<header role="presentation">` is not. One given none is one when it is a
 * `<header>` or `<footer>` inside nothing that keeps it its own
 * (`isSectioning`).
 */
const isPageHeaderOrFooter = (element: Element): boolean => {
  const role = givenRoleOf(element)
  if (role !== undefined) return headerAndFooterRoles.has(role)
  if (!headerAndFooterElements.has(element.localName)) return false
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    if (isSectioning(node)) return false
  }
  return true
}

/**
 * Whether a reader sees `element`: neither it nor an element around it is
 * one a reader does not see (`isHidden`), a closed `<dialog>` and what a
 * closed `<details>` folds included. A page can keep closed dialogs that
 * repeat its own text, as a store's "more" box repeats a product's
 * description, and those are no dialog over the page.
 */
const isShown = (element: Element): boolean => {
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    if (isHidden(node)) return false
  }
  return true
}

// Wraps each piece of a shown dialog's text in a `<span>` with this mark, so
// that the main content shows which of its text came from a dialog, and none
// that only repeats it. Readability moves text into new paragraphs, puts a
// paragraph in place of a block that holds only it, and may read the page
// again from what linkedom writes, so neither an element of the dialog's nor
// a text node itself need reach the content; a `<span>` is moved with its
// text, and its attribute is written and read again with it.
const dialogTextMark = "data-xrio-dialog-text"

/**
 * Whether an inline style hides an element, read as the style finally gives
 * it (`inlineValueOf`): its `display` is `none` or its `visibility` is
 * `hidden`.
 */
const isHiddenByStyle = (element: Element): boolean =>
  inlineValueOf(element, "display") === "none" || inlineValueOf(element, "visibility") === "hidden"

/**
 * Removes from the copy Readability reads what a browser shows none of but
 * Readability can still take for the page's content: a `<dialog>` left
 * closed, without `open`, whose state Readability reads not at all, as a
 * store's shipping help kept for later; and an element an inline style
 * hides as the style finally gives it, which Readability can misread, as a
 * cookie dialog hidden with `display: none !important` once answered. So the
 * pick and the measure of what the page shows (`shownTextLengthOf`) agree on
 * what is seen. An element hidden by its `hidden` or `aria-hidden`
 * attribute is left to Readability, which reads those itself.
 */
const removeUnseenToReadability = (document: Document): void => {
  for (const element of document.querySelectorAll("*")) {
    if ((element.localName === "dialog" && !element.hasAttribute("open")) || isHiddenByStyle(element)) {
      element.remove()
    }
  }
}

/** Whether a text node is in a `<span>` marked as a dialog's text. */
const isDialogText = (text: Text): boolean => text.parentElement?.hasAttribute(dialogTextMark) === true

/** The text nodes of `roots` and under them, but those under what `skip` says, that hold more than white space. */
const textsUnder = (roots: ReadonlyArray<Node>, skip: (node: Node) => boolean): Array<Text> =>
  roots
    .flatMap((root) => [root, ...descendantsOf(root, skip)])
    .filter((node): node is Text => isText(node) && node.data.trim() !== "")

/** Wraps every text node of every dialog a reader sees in `document` in a `<span>` marked as a dialog's. */
const markDialogText = (document: Document): void => {
  const dialogs = [...document.querySelectorAll("*")].filter((element) => isDialog(element) && isShown(element))
  for (const text of new Set(textsUnder(dialogs, isHidden))) {
    if (isDialogText(text) || !isHtmlElement(text.parentElement)) continue
    const span = document.createElement("span")
    span.setAttribute(dialogTextMark, "")
    text.replaceWith(span)
    span.append(text)
  }
}

/** Some of a page's text nodes, and how many of them hold each text, white space collapsed. */
interface TextsOf {
  readonly nodes: ReadonlySet<Text>
  readonly counts: Map<string, number>
}

const textsOf = (nodes: ReadonlyArray<Text>): TextsOf => {
  const counts = new Map<string, number>()
  for (const node of nodes) {
    const text = collapseWhiteSpace(node.data)
    counts.set(text, (counts.get(text) ?? 0) + 1)
  }
  return { nodes: new Set(nodes), counts }
}

/**
 * The text nodes of a page, read before Readability reads it, with those
 * that frame its content without being part of it: what a closed `<details>`
 * folds, which a reader does not see, and the page's own header and footer,
 * as a reader sees them, but for what a dialog's mark holds. Readability
 * moves the nodes it keeps without copying them, so each is found again in
 * the pick as itself, and the copy Readability reads is left unchanged. When
 * Readability reads the page again from what linkedom writes, the pick holds
 * new nodes, which are found by their text instead.
 */
const framingTextsOf = (document: Document) => {
  const elements = [...document.querySelectorAll("*")]
  const folded = textsUnder(elements.flatMap((element) => childrenOf(element).filter(isFolded)), isUnseen)
  const headersAndFooters = textsUnder(
    elements.filter((element) => isPageHeaderOrFooter(element) && isShown(element)),
    isHidden
  ).filter((text) => !isDialogText(text))
  return {
    original: new Set(descendantsOf(document).filter(isText)),
    folded: textsOf(folded),
    headersAndFooters: textsOf(headersAndFooters)
  }
}

/** Whether `node` is one of `texts`, as itself when it is a node of the page as it was, and else by its text, each text taken once. */
const isOneOf = (node: Text, text: string, original: boolean, texts: TextsOf): boolean => {
  if (original) return texts.nodes.has(node)
  const left = texts.counts.get(text) ?? 0
  if (left === 0) return false
  texts.counts.set(text, left - 1)
  return true
}

/**
 * Whether more than half of the text of `content` that a reader sees came
 * from dialogs, by the spans `markDialogText` wrapped it in, and else whether
 * more than half came from dialogs and the page's own header and footer
 * together, as `framingTextsOf` found them, each text node counted once by
 * its own length; then puts each dialog's span's text back in its place.
 * What a reader does not see counts in neither part: what `isHidden` skips
 * in the pick, and what a closed `<details>` folded in the page, which
 * Readability may have turned into a `<div>` that folds nothing.
 */
const framingOf = (content: Element, framing: ReturnType<typeof framingTextsOf>) => {
  let total = 0
  let fromDialogs = 0
  let fromHeadersAndFooters = 0
  for (const node of descendantsOf(content, isHidden)) {
    if (!isText(node)) continue
    const text = collapseWhiteSpace(node.data)
    const original = framing.original.has(node)
    if (isOneOf(node, text, original, framing.folded)) continue
    total += text.length
    if (isDialogText(node)) fromDialogs += text.length
    else if (isOneOf(node, text, original, framing.headersAndFooters)) fromHeadersAndFooters += text.length
  }
  for (const span of content.querySelectorAll(`[${dialogTextMark}]`)) span.replaceWith(...childrenOf(span))
  const fromDialog = fromDialogs * 2 > total
  return { fromDialog, fromHeaderOrFooter: !fromDialog && (fromDialogs + fromHeadersAndFooters) * 2 > total }
}

/** Gives an element another tag, keeping its attributes, except the mark, and its children. */
const retag = (element: Element, tag: string): void => {
  const replacement = element.ownerDocument.createElement(tag)
  for (const attribute of element.attributes) {
    if (attribute.name !== topHeadingMark) replacement.setAttribute(attribute.name, attribute.value)
  }
  // A `<tbody>` can hold more children than one call takes as arguments.
  appendAll(replacement, childrenOf(element))
  element.replaceWith(replacement)
}

// The parent each part of a table that holds rows or cells needs, as a
// parser places it: a parser puts every row in a row group. A `<caption>`
// outside a table holds no row or cell, and the Markdown converter reads it as
// any block; a `<colgroup>` holds only `<col>`s, which it writes nothing for.
const tablePartParents: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["thead", new Set(["table"])],
  ["tbody", new Set(["table"])],
  ["tfoot", new Set(["table"])],
  ["tr", new Set(["thead", "tbody", "tfoot"])],
  ["td", new Set(["tr"])],
  ["th", new Set(["tr"])]
])

/**
 * Turns every part of a table that is not where a table holds it into a
 * `<div>`. Readability turns the element it builds the main content around,
 * and each sibling of it that it keeps, into a `<div>` unless it is a
 * `<div>`, `<article>`, `<section>`, `<p>`, `<ol>` or `<ul>` (`_grabArticle`
 * in Readability.js), so that its later cleaning keeps them. A `<table>` or a
 * row group so turned leaves its rows outside any table, which no parser
 * builds and the Markdown converter fails on, as it does on a header cell
 * outside one. A row so turned leaves its cells outside any row, and the
 * converter writes a table inside such a cell as HTML. Those parts then
 * read as the `<div>` Readability made of their table does, as blocks, each
 * on its own: a cell's text stays apart from the next cell's. They are taken
 * in document order, so that the rows of a row group turned here are turned
 * too, and a whole table inside a cell stays a table.
 */
const turnStrayTablePartsIntoDivs = (content: Element): void => {
  for (const part of content.querySelectorAll([...tablePartParents.keys()].join(", "))) {
    const parent = part.parentElement
    const fits = isHtmlElement(parent) && tablePartParents.get(part.localName)?.has(parent.localName) === true
    if (isHtmlElement(part) && !fits) retag(part, "div")
  }
}

/**
 * Whether an element is an image and nothing else, as Readability tells one
 * (`_isSingleImage` in Readability.js): an `<img>`, or an element without
 * text whose single child is such an element.
 */
const isSingleImage = (element: Element): boolean => {
  for (let node: Element | undefined = element; node !== undefined; node = node.children[0]) {
    if (node.localName === "img") return true
    if (node.children.length !== 1 || (node.textContent ?? "").trim() !== "") return false
  }
  return false
}

/**
 * Puts the page's title alone in the `<head>`, where Readability finds it.
 * When the page's metadata gives no title, Readability takes it from
 * `document.title`, and linkedom reads `document.title` only from the head:
 * so the page's title, as `titlesOf` finds it, moves into the head, wherever
 * an early end of the head left it. The page's other titles go, as a browser
 * shows none in the page, and linkedom writes a title's text as it is, which
 * Readability cannot take, as `removeTextareas` says. Every other `<title>`
 * in the body but an SVG one, such as one inside another element, which
 * `titlesOf` does not take, becomes a `<span>`, which keeps its text and
 * which linkedom writes escaped.
 */
const putTitleAloneInHead = (document: Document): void => {
  const [pageTitle, ...others] = titlesOf(document)
  const head = document.querySelector("head")
  if (pageTitle !== undefined && head !== null) head.prepend(pageTitle)
  for (const title of others) title.remove()
  for (const title of document.querySelectorAll("body title")) {
    if (isHtmlElement(title)) retag(title, "span")
  }
}

/**
 * Removes every `<textarea>`, which Readability leaves out of the main
 * content anyway. When its first try finds too little, Readability reads the
 * body again from what linkedom's `innerHTML` writes, and linkedom writes a
 * textarea's text as it is, so that text which ends the element would come
 * back as elements. A textarea's text then no longer counts toward the score
 * of what holds it, as text a reader types over is not the page's own.
 */
const removeTextareas = (document: Document): void => {
  for (const textarea of document.querySelectorAll("textarea")) textarea.remove()
}

/**
 * Finds a page's main content with Readability, or returns undefined when it
 * finds none. Readability rearranges the document it reads, so `document`
 * must be a copy of the cleaned page, taken while it still has `<noscript>`,
 * from which Readability recovers lazily loaded images.
 *
 * Readability removes every `<noscript>`, after putting the image of one that
 * holds a single image in place of the image just before it, meant as a
 * lazily loaded image's placeholder (`_unwrapNoscriptImages` in
 * Readability.js). That suits a page whose scripts ran, which shows no
 * `<noscript>`. In a page whose scripts did not run, `<noscript>` shows its
 * content, so every one but those holding a single image is unwrapped first.
 * A lone image in `<noscript>`, often a counting pixel, then stays out of the
 * main content unless an image comes just before it.
 *
 * First, the page's title goes alone into the `<head>`, and its textareas
 * go, as `putTitleAloneInHead` and `removeTextareas` say. Its closed
 * dialogs and what an inline style hides go, as `removeUnseenToReadability`
 * says, and the text of its shown dialogs is marked, as `markDialogText`
 * says. The text that frames its content, folded or in its own header and
 * footer, is noted, as `framingTextsOf` says, without changing the copy.
 * So the result says whether its text is mostly a dialog's (`fromDialog`),
 * or else the page header's or footer's (`fromHeaderOrFooter`); the marks
 * are gone from the content returned.
 *
 * Readability turns every `<h1>` into an `<h2>`, expecting its title to be
 * shown apart from the content. The content here is all a reader gets, so the
 * page's own `<h1>`s become `<h1>` again. The parts of a table that
 * Readability left outside any table become `<div>`s, as
 * `turnStrayTablePartsIntoDivs` says. Readability also writes the URLs of
 * lazily loaded images as the page wrote them, so they are made absolute.
 */
export const mainContentOf = (
  document: Document,
  base: URL,
  options: { readonly scriptsRan: boolean }
): MainContent | undefined => {
  if (!options.scriptsRan) unwrapNoscript(document, isSingleImage)
  putTitleAloneInHead(document)
  removeTextareas(document)
  for (const heading of document.querySelectorAll("h1")) heading.setAttribute(topHeadingMark, "")
  removeUnseenToReadability(document)
  markDialogText(document)
  const framing = framingTextsOf(document)
  const article = new Readability<Node>(document, { serializer: (node) => node }).parse()
  const content = article?.content
  if (content === null || content === undefined || !isElement(content)) return undefined
  const { fromDialog, fromHeaderOrFooter } = framingOf(content, framing)
  for (const heading of content.querySelectorAll(`[${topHeadingMark}]`)) retag(heading, "h1")
  turnStrayTablePartsIntoDivs(content)
  absolutizeUrls(content, base)
  const title = collapseWhiteSpace(article?.title ?? "")
  return { element: content, title: title === "" ? undefined : title, fromDialog, fromHeaderOrFooter }
}

const tokensOf = (text: string): Array<string> => text.toLowerCase().split(/\W+/).filter((token) => token !== "")

/**
 * How much of `heading` the title already says: the share of the heading's
 * text, by length, made of words the title also has. Readability's own
 * measure (`_textSimilarity` in Readability.js).
 */
const coverage = (title: string, heading: string): number => {
  const titleTokens = new Set(tokensOf(title))
  const headingTokens = tokensOf(heading)
  if (titleTokens.size === 0 || headingTokens.length === 0) return 0
  const unmatched = headingTokens.filter((token) => !titleTokens.has(token))
  return 1 - unmatched.join(" ").length / headingTokens.join(" ").length
}

/**
 * The heading Readability takes out of the content for repeating its title:
 * the first `<h1>` or `<h2>` of which the title says more than three quarters
 * (`_headerDuplicatesTitle` in Readability.js). `document` is the page before
 * Readability changed it. Undefined when the page has no such heading.
 */
export const removedHeadingOf = (document: Document, title: string): string | undefined => {
  for (const heading of document.querySelectorAll("h1, h2")) {
    const text = collapseWhiteSpace(heading.textContent ?? "")
    if (text !== "" && coverage(title, text) > 0.75) return text
  }
  return undefined
}
