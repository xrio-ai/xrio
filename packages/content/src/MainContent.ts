// SPDX-License-Identifier: AGPL-3.0-only
import { Readability } from "@mozilla/readability"
import { absolutizeUrls, unwrapNoscript } from "./Cleaning.ts"
import {
  copiesOf,
  type Listing,
  type ListingCopy,
  listingPickedFrom,
  listingsOf,
  markItems,
  pruneToItems,
  unmarkItems,
  unwrapCardLinks
} from "./Listings.ts"
import {
  appendAll,
  childrenOf,
  collapseWhiteSpace,
  descendantsOf,
  isDocument,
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
   * content when they are its longest paragraphs; or whether, with modal
   * dialogs taken out of the page before the search and no page found
   * behind them, it is mostly links, the page's menus rather than its
   * content, as is all a sign-in prompt over nothing but a menu leaves, so
   * that the prompt is not lost.
   */
  readonly fromDialog: boolean
  /**
   * Whether most of its text is the page's footer's (`isPageFooter`), such
   * as the legal notices a home page of cards and links ends with, which
   * Readability can take for the page's content when they are its only
   * paragraphs.
   */
  readonly fromFooter: boolean
  /**
   * Whether most of its text is the page's frame's (`framePartsOf`): its
   * header, menus and side panels, with its footer, as on a store's front
   * page that has drawn little more than its top, where Readability can take
   * the header for the page's content when nothing below it holds a
   * paragraph; while the page shows more text outside its frame than it
   * holds there, a heading that Markdown and text put back above it
   * (`restoredHeadingLengthOf`) among what it holds. A page that shows
   * nothing outside its menu, as one that marks the rest
   * `aria-hidden="true"`, has its menu for content, and the whole page would
   * add only what it hides; the frame's own text is not compared, since
   * Readability leaves the labels of a menu's buttons out of every pick.
   */
  readonly fromFrame: boolean
  /**
   * Whether the page marks its main content (`mainRegionsOf`) and most of
   * this text is outside it, as a cookie notice with no dialog's role is,
   * which Readability can take for the content of a page whose own main
   * content is mostly images and links.
   */
  readonly outsideMain: boolean
  /**
   * How much text the page showed in the stories it holds beside the one
   * its title names, which were left out of the search
   * (`removeOtherStories`): none on a page of one story. A short story is
   * measured against the page without them.
   */
  readonly otherStoriesLength: number
  /**
   * The top heading of the story the page's titles name, when the stories
   * beside it went (`removeOtherStories`), which Markdown and text put above
   * the content when it shows no heading of its text, rather than one that
   * repeats `title`: Readability reads its title from the page's metadata
   * first, as a sharing title, which can name another story or add a
   * subtitle.
   */
  readonly storyHeading: string | undefined
}

/**
 * Why `main` is not the page's content, as Markdown and text read it, which
 * then give the whole page: its text is mostly a dialog's, the page's
 * footer's, outside the main region the page marks, or the page's frame's.
 * None when it is.
 */
export const notContentBecause = (main: MainContent): "dialog" | "footer" | "outsideMain" | "frame" | undefined =>
  main.fromDialog
    ? "dialog"
    : main.fromFooter
    ? "footer"
    : main.outsideMain
    ? "outsideMain"
    : main.fromFrame
    ? "frame"
    : undefined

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

/** Whether an element has `aria-hidden="true"`. */
const isAriaHidden = (element: Element): boolean => element.getAttribute("aria-hidden")?.trim().toLowerCase() === "true"

const noElements: ReadonlySet<Element> = new Set()

/**
 * Whether a node is an element a reader does not see, and with it everything
 * inside it: one Readability leaves out of the main content as unseen
 * (`_isProbablyVisible` in Readability.js), as it has the `hidden` attribute,
 * `aria-hidden="true"`, or an inline style whose `display` is `none` or whose
 * `visibility` is `hidden`, each read as the style finally gives it; or a
 * `<dialog>` left closed, without `open`, as a browser keeps one until a
 * script shows it. An element of `behindModal`, which a page marks
 * `aria-hidden="true"` behind a modal dialog (`behindModalOf`), is seen
 * unless something else hides it.
 */
const isUnseen = (node: Node, behindModal: ReadonlySet<Element> = noElements): boolean =>
  isElement(node) && (
    node.hasAttribute("hidden") ||
    (isAriaHidden(node) && !behindModal.has(node)) ||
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

/**
 * Removes what each closed `<details>` in `document` folds (`isFolded`),
 * leaving its `<summary>`, for a search of the main content that must find
 * only what a reader sees. Readability can rewrite the details and what they
 * fold, turning them into a `<div>` or building the content around a block
 * inside them, and the folded text is then no longer under a closed
 * `<details>`.
 */
export const removeFolded = (document: Document): void => {
  for (const details of document.querySelectorAll("details:not([open])")) {
    for (const child of childrenOf(details)) {
      if (isFolded(child)) details.removeChild(child)
    }
  }
}

/**
 * Whether a reader does not see a node: an element that is unseen
 * (`isUnseen`, given `behindModal`), or what a closed `<details>` folds.
 */
export const isHidden = (node: Node, behindModal: ReadonlySet<Element> = noElements): boolean =>
  isUnseen(node, behindModal) || isFolded(node)

/**
 * How long the text under `root` that a reader sees is: each text node's,
 * its white space collapsed, outside what a reader does not see
 * (`isHidden`), such as a menu a page keeps hidden or folded until it is
 * opened. What a page marks `aria-hidden="true"` behind a modal dialog,
 * `behindModal` (`behindModalOf`), counts as seen.
 */
export const shownTextLengthOf = (root: Node, behindModal: ReadonlySet<Element> = noElements): number =>
  descendantsOf(root, (node) => isHidden(node, behindModal)).reduce(
    (sum, node) => isText(node) ? sum + collapseWhiteSpace(node.data).length : sum,
    0
  )

/**
 * The text nodes under `root` that a reader sees, in document order, outside
 * what a reader does not see (`isHidden`), as `shownTextLengthOf` counts them.
 */
export const shownTextsUnder = (root: Node): Array<Text> => descendantsOf(root, (node) => isHidden(node)).filter(isText)

/** Whether a node is a `<noscript>`. */
const isNoscript = (node: Node): boolean => isElement(node) && node.localName === "noscript"

/**
 * How long the text under `root` that a reader sees is, as
 * `shownTextLengthOf` reads it, given `behindModal`, leaving out what a
 * `<noscript>` holds: in a page whose scripts ran, a browser shows none of
 * it, though Readability's copy keeps it for the images it recovers; in one
 * whose scripts did not run, every `<noscript>` but those holding a single
 * image has been unwrapped by then (`mainContentOf`).
 */
const partLengthOf = (root: Node, behindModal: ReadonlySet<Element> = noElements): number =>
  descendantsOf(root, (node) => isHidden(node, behindModal) || isNoscript(node)).reduce(
    (sum, node) => isText(node) ? sum + collapseWhiteSpace(node.data).length : sum,
    0
  )

const dialogRoles: ReadonlySet<string> = new Set(["dialog", "alertdialog"])

/**
 * Whether an element is a dialog, as a page marks one: a `<dialog>`, an
 * element whose roles, a list of words, name a dialog's, or one that says it
 * is modal.
 */
const isDialog = (element: Element): boolean => isDialogByRole(element) || isAriaModal(element)

/** Whether an element is a `<dialog>`, or one whose roles, a list of words, name a dialog's. */
const isDialogByRole = (element: Element): boolean =>
  element.localName === "dialog" ||
  (element.getAttribute("role") ?? "").toLowerCase().split(/\s+/).some((role) => dialogRoles.has(role))

/** Whether an element says it is modal, with `aria-modal="true"`. */
const isAriaModal = (element: Element): boolean => element.getAttribute("aria-modal")?.trim().toLowerCase() === "true"

/**
 * Whether a reader sees `element`'s dialog: neither it nor an element around
 * it is one a reader does not see (`isHidden`), a closed `<dialog>` and
 * what a closed `<details>` folds included. A page can keep closed dialogs
 * that repeat its own text, as a store's "more" box repeats a product's
 * description, and those are no dialog over the page.
 */
const isShownDialog = (element: Element): boolean => {
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    if (isHidden(node)) return false
  }
  return true
}

/** Whether an element around `element` is one `test` holds for. */
const hasAncestor = (element: Element, test: (ancestor: Element) => boolean): boolean => {
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    if (test(node)) return true
  }
  return false
}

/** Whether an element is a shown modal dialog: one with a dialog's role, or a `<dialog>`, with `aria-modal="true"`, that a reader sees. */
const isShownModal = (element: Element): boolean =>
  isDialogByRole(element) && isAriaModal(element) && isShownDialog(element)

/** Whether an element's roles, a list of words, hold one of `roles`. */
const hasRoleIn = (element: Element, roles: ReadonlySet<string>): boolean =>
  (element.getAttribute("role") ?? "").toLowerCase().split(/\s+/).some((role) => roles.has(role))

// An `<article>`, whose own content it is: an element inside it that is
// marked `aria-hidden="true"` is one the article keeps from being read, as
// an inactive slide or an icon's label, not the page behind a dialog.
const articleRoles: ReadonlySet<string> = new Set(["article"])

/** Whether an element is an `<article>`, or one with its role. */
const isArticle = (element: Element): boolean => element.localName === "article" || hasRoleIn(element, articleRoles)

// The page's own frame around its content, its menus, banner, footer and
// side panels, which a site shows on every page.
const frameTags: ReadonlySet<string> = new Set(["nav", "header", "footer", "aside"])
const frameRoles: ReadonlySet<string> = new Set(["navigation", "banner", "contentinfo", "complementary"])

/** Whether an element is part of the page's frame: a `<nav>`, `<header>`, `<footer>` or `<aside>`, or one with such a role. */
export const isFrame = (element: Element): boolean => frameTags.has(element.localName) || hasRoleIn(element, frameRoles)

/** Whether a reader sees an element: neither it nor an element around it is hidden (`isHidden`). */
const isShownElement = (element: Element): boolean => {
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    if (isHidden(node)) return false
  }
  return true
}

/**
 * What a page marks `aria-hidden="true"` behind a modal dialog, as the page
 * a reader still sees there. While a reader sees a modal dialog
 * (`isShownModal`), its candidates are the elements outside every such
 * dialog that have `aria-hidden="true"` and are inside no other that has it,
 * that nothing else hides, they and the elements around them (`isHidden`),
 * and that are inside no `<article>` (`isArticle`) that does not also hold
 * the dialog. They are the page behind the dialog when, together, they show
 * more text than the page's content shows outside them: its text less the
 * dialogs' and its frame's (`isFrame`), the menus and footer it shows on
 * every page. A page hides what lies behind a modal dialog from screen
 * readers so, whole or in parts, as a sign-up prompt over a profile does,
 * while a reader still sees it behind the dialog. Text is measured as
 * `partLengthOf` measures it, so that a `<noscript>`, which a browser that
 * ran the page's scripts does not show, as a notice to turn on JavaScript,
 * does not count as content the page shows beside the dialog. A page that
 * shows its content beside the dialog hid nothing of it so, and what it
 * marks `aria-hidden="true"` there, as an icon's label or a slide out of
 * view in an article, stays unseen, as do such elements inside the page
 * found.
 * Empty when there is no such page.
 */
export const behindModalOf = (document: Document): ReadonlySet<Element> => {
  const elements = [...document.querySelectorAll("*")]
  const modals = elements.filter((element) => isShownModal(element) && !hasAncestor(element, isShownModal))
  if (modals.length === 0) return noElements
  const candidates = elements.filter((element) => {
    if (!isAriaHidden(element) || hasAncestor(element, isAriaHidden)) return false
    if (modals.some((modal) => modal.contains(element))) return false
    if (hasAncestor(element, (around) => isArticle(around) && !modals.some((modal) => around.contains(modal)))) {
      return false
    }
    const self: ReadonlySet<Element> = new Set([element])
    for (let node: Element | null = element; node !== null; node = node.parentElement) {
      if (isHidden(node, self)) return false
    }
    return true
  })
  const behind: ReadonlySet<Element> = new Set(candidates)
  const body = document.querySelector("body") ?? document.documentElement
  const hiddenLength = partLengthOf(body, behind) - partLengthOf(body)
  const frames = elements.filter((element) =>
    isFrame(element) && !hasAncestor(element, isFrame) && isShownElement(element) &&
    !modals.some((modal) => modal.contains(element))
  )
  const rest = [...modals, ...frames].reduce(
    (length, part) => length - partLengthOf(part),
    partLengthOf(body)
  )
  return hiddenLength > rest ? behind : noElements
}

// Wraps each piece of a shown dialog's text, or of the page's footer's, in a
// `<span>` with these marks, so that the main content shows which of its text
// came from a dialog or the footer, and none that only repeats it.
// Readability moves text into new paragraphs, puts a paragraph in place of a
// block that holds only it, and may read the page again from what linkedom
// writes, so neither an element of the dialog's nor a text node itself need
// reach the content; a `<span>` is moved with its text, and its attributes
// are written and read again with it. A text both in a dialog and in the
// footer is wrapped once, with both marks.
const dialogTextMark = "data-xrio-dialog-text"
const footerTextMark = "data-xrio-footer-text"

// Marks each element outside the page's main regions, and around none of
// them, so that the main content shows which of its text came from outside
// them. A mark on each element, rather than a `<span>` around each text as a
// dialog's or a footer's text gets, leaves the tree Readability scores as it
// was on the many pages with a main region. Readability carries an element's
// attributes when it changes its tag, but puts the text a `<div>` holds
// itself in a new paragraph, and can then drop the `<div>`: so each such
// text outside the main regions, as a cookie notice's written straight in
// its `<div>`, is wrapped in a `<span>` with `outsideMainTextMark`, which is
// moved with it.
const outsideMainMark = "data-xrio-outside-main"
const outsideMainTextMark = "data-xrio-outside-main-text"

// Marks each element of the page's frame, and the text each `<div>` of it
// holds itself, as `outsideMainMark` and `outsideMainTextMark` do, for the
// same reason: wrapping the frame's every text in a `<span>`, as a footer's
// gets, changes the tree Readability scores, and moved its pick on real
// pages, while a mark on each element moved none.
const frameMark = "data-xrio-frame"
const frameTextMark = "data-xrio-frame-text"
const textMarks = [dialogTextMark, footerTextMark, outsideMainTextMark, frameTextMark]

/** Whether an element is a `<span>` that `markTexts` wrapped a text in. */
const isTextMark = (element: Element | null): element is Element =>
  element !== null && textMarks.some((mark) => element.hasAttribute(mark))

/**
 * Whether `element` shows less than half of the text the page shows,
 * `pageLength` (`partLengthOf`): a part of the page, such as its footer, and
 * no wrapper around the whole page, which a page can name after the footer
 * it keeps in view.
 */
const isSmallPart = (element: Element, pageLength: number): boolean => partLengthOf(element) * 2 < pageLength

const mainRoles: ReadonlySet<string> = new Set(["main"])

/** Whether an element is a `<main>`, or one with its role: where a page says its main content is. */
const isMainRegion = (element: Element): boolean => element.localName === "main" || hasRoleIn(element, mainRoles)

/**
 * The page's main regions (`isMainRegion`) that a reader sees and that show
 * text (`partLengthOf`), each inside no other. One in a `<noscript>`, which a
 * browser that ran the page's scripts does not show, and which is no element
 * at all to one that did not, is none. What the page marks
 * `aria-hidden="true"` is unseen here as everywhere, unless it is the page
 * behind a modal dialog, which `showBehindModal` has shown by then. A page
 * that marks a main region holds its main content there, so text outside it
 * is its frame or what is shown over it, such as a cookie notice; a `<main>`
 * a page leaves empty while its scripts fill another part says nothing, and
 * is passed over.
 */
const mainRegionsOf = (elements: ReadonlyArray<Element>): ReadonlyArray<Element> =>
  elements.filter((element) =>
    isMainRegion(element) && !hasAncestor(element, isMainRegion) && isShownElement(element) &&
    !hasAncestor(element, isNoscript) && partLengthOf(element) > 0
  )

// The sections, by tag or role, whose own header or footer a `<footer>`
// inside them is, as a browser maps them: only a footer outside all of them
// is the page's content info.
const sectionTags: ReadonlySet<string> = new Set(["article", "aside", "main", "nav", "section"])
const sectionRoles: ReadonlySet<string> = new Set(["article", "complementary", "main", "navigation", "region"])

/** Whether an element is a section whose own footer a `<footer>` inside it is. */
const isSection = (element: Element): boolean => sectionTags.has(element.localName) || hasRoleIn(element, sectionRoles)

// The role a browser gives the page's footer.
const contentInfoRoles: ReadonlySet<string> = new Set(["contentinfo"])

// Words that, before "footer" in one class or id, name a layout that has a
// footer rather than the footer itself, as "has-sticky-footer", "with-footer"
// or "showFooter" do.
const footerLayoutWords: ReadonlySet<string> = new Set(["has", "with", "show"])

/**
 * Whether a class attribute or an id names a footer, as Readability reads one
 * among the blocks unlikely to be content (`unlikelyCandidates` in
 * Readability.js), such as "site-footer" or "SiteFooter": one of its names,
 * split into words at every character that is not an ASCII letter or digit
 * and where a lowercase letter or digit meets a capital, has a word holding
 * "footer" with no "has", "with" or "show" before it, as a word of its own or
 * the start of that word, as "hasfooter".
 */
const namesAFooter = (value: string): boolean =>
  value.split(/\s+/).some((name) => {
    const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/)
    const at = words.findIndex((word) => word.includes("footer"))
    return at >= 0 && !words.slice(0, at + 1).some((word, index) =>
      footerLayoutWords.has(word) || (index === at && [...footerLayoutWords].some((layout) => word.startsWith(layout)))
    )
  })

/**
 * Whether an element is or holds a page's content rather than its footer: an
 * `<article>` or a main region (`isArticle`, `isMainRegion`), or one that
 * holds such an element or an `<h1>`, the page's main heading. A footer's
 * columns often have headings of lower levels, while a wrapper of the page
 * whose class or id names a footer, as "page footer-pinned" may, often holds
 * the page's masthead or its main region.
 */
const holdsContent = (element: Element): boolean =>
  [element, ...element.querySelectorAll("*")].some((part) =>
    part.localName === "h1" || isArticle(part) || isMainRegion(part)
  )

/**
 * Whether an element is the page's footer, or part of it: one with the
 * `contentinfo` role, a `<footer>`, or an element whose class or id names a
 * footer; holding no `<h1>`, article or main region (`holdsContent`), inside
 * no section (`isSection`), whose own footer it would be, and showing less
 * than half of the page's text, `pageLength` (`isSmallPart`). Readability
 * leaves a block named so out, but not one whose class also names the
 * content, such as "SiteFooter main-content", and never a `<footer>` for its
 * tag.
 */
const isPageFooter = (element: Element, pageLength: number): boolean =>
  (hasRoleIn(element, contentInfoRoles) || element.localName === "footer" ||
    namesAFooter(element.getAttribute("class") ?? "") || namesAFooter(element.id)) &&
  !holdsContent(element) &&
  !hasAncestor(element, isSection) &&
  isSmallPart(element, pageLength)

/** Whether an element is a `<footer>`, or one with the `contentinfo` role. */
const isFooterElement = (element: Element): boolean =>
  element.localName === "footer" || hasRoleIn(element, contentInfoRoles)

/**
 * The parts of the page's frame (`isFrame`) among `elements` but its footer:
 * each one that is inside no other, holds no `<h1>`, article or main region
 * (`holdsContent`), and is inside no section (`isSection`), as
 * `isPageFooter` reads a footer, but however much of the page's text it
 * shows. A page that draws little more than its top shows little but its
 * header, so that a part of the frame showing most of the page is the very
 * case to read, while a layout that wraps the page's content in a `<nav>` or
 * a `<header>` holds its main heading or main region there, and is no frame.
 * The footer, and all inside it, counts only as `isPageFooter` reads it,
 * showing less than half of the page: a footer that shows most of it, as a
 * page that keeps its returns policy there does, holds the page's content.
 */
const framePartsOf = (elements: ReadonlyArray<Element>): ReadonlyArray<Element> =>
  elements.filter((element) =>
    isFrame(element) && !isFooterElement(element) && !hasAncestor(element, isFrame) && !holdsContent(element) &&
    !hasAncestor(element, isSection)
  )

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
 * attribute is left to Readability, which reads those itself, but for what
 * a page marks `aria-hidden="true"` behind a modal dialog, which
 * `showBehindModal` shows.
 */
const removeUnseenToReadability = (document: Document): void => {
  for (const element of document.querySelectorAll("*")) {
    if ((element.localName === "dialog" && !element.hasAttribute("open")) || isHiddenByStyle(element)) {
      element.remove()
    }
  }
}

/**
 * Removes from the copy Readability reads every modal dialog a reader sees
 * (`isShownModal`), as Readability itself leaves out an element with the
 * `dialog` role and `aria-modal="true"`, but not a `<dialog>` nor one with
 * the `alertdialog` role: a modal dialog is shown over the page's content,
 * not as part of it. Returns how much text the dialogs removed showed.
 */
const removeModals = (document: Document): number => {
  const length = modalTextLengthOf(document)
  for (const modal of [...document.querySelectorAll("*")].filter(isShownModal)) modal.remove()
  return length
}

/**
 * How much text the modal dialogs a reader sees in `document` show
 * (`isShownModal`), each counted once, a dialog inside another with it.
 */
export const modalTextLengthOf = (document: Document): number =>
  [...document.querySelectorAll("*")]
    .filter((modal) => isShownModal(modal) && !hasAncestor(modal, isShownModal))
    .reduce((sum, modal) => sum + shownTextLengthOf(modal), 0)

/**
 * Takes `aria-hidden="true"` off what the page marks so behind a modal
 * dialog (`behindModalOf`), so that Readability, which leaves out what has
 * it as unseen, reads what a reader sees behind the dialog. The dialog
 * itself then goes (`removeModals`). Returns whether any was shown.
 */
const showBehindModal = (document: Document): boolean => {
  const behind = behindModalOf(document)
  for (const element of behind) element.removeAttribute("aria-hidden")
  return behind.size > 0
}

// A main region, by its tag or its role, as `isMainRegion` reads it.
const mainRegions = `main, [role~="main" i]`

/**
 * The story a top heading, an `<h1>` or `<h2>` a reader sees
 * (`isShownElement`), heads: the nearest element around it that is a main
 * region or holds one, of `holders` (`holdersOfMainRegions`), as a story's
 * header block sits beside the main region that holds its text. None for a
 * heading in a dialog, or one whose nearest such element is the whole page.
 * A page marks one main region for its content, so a page that holds a
 * story of its own for each of several main regions holds several pages'
 * content; the parts of one page, as its sections, sit inside its one main
 * region, and a site's name in the page's header heads the element that
 * holds that region, so every story.
 */
const storyOf = (heading: Element, holders: ReadonlySet<Element>): Element | undefined => {
  if (!isShownElement(heading) || hasAncestor(heading, isDialog)) return undefined
  for (let element = heading.parentElement; element !== null; element = element.parentElement) {
    if (element.localName === "body" || element.localName === "html") return undefined
    if (holders.has(element)) return element
  }
  return undefined
}

/**
 * The main regions of `regions` and every element around them, found once
 * for a page, so that each heading's story is found by walking up from it
 * rather than by searching below each element around it.
 */
const holdersOfMainRegions = (regions: Iterable<Element>): ReadonlySet<Element> => {
  const holders = new Set<Element>()
  for (const region of regions) {
    for (
      let element: Element | null = region;
      element !== null && !holders.has(element);
      element = element.parentElement
    ) {
      holders.add(element)
    }
  }
  return holders
}

// What separates a title's parts, as a headline from the site's name, as Readability reads them, and a pipe
// with no spaces around it, which no word holds; a hyphen or a slash without spaces joins the words of one part.
const titleSeparator = / [|\-–—\\/>»] | ?\| ?/

/**
 * The page's titles: its `<title>`, the one `putTitleAloneInHead` put in
 * the head, and the titles it gives for sharing, `og:title` and
 * `twitter:title`, whichever it has. Not `document.title`, which in linkedom
 * fails on a page whose root element a style hid and
 * `removeUnseenToReadability` removed.
 */
const titlesOfPage = (document: Document): ReadonlyArray<string> =>
  [
    document.querySelector("head > title")?.textContent,
    document.querySelector(`meta[property="og:title" i]`)?.getAttribute("content"),
    document.querySelector(`meta[name="twitter:title" i]`)?.getAttribute("content")
  ].map((title) => collapseWhiteSpace(title ?? "")).filter((title) => title !== "")

/**
 * Whether a heading of `text` and `title` say the same: the title repeats
 * the heading (`repeatsTitle`), and the heading repeats the title, or one of
 * its parts (`titleSeparator`), as a headline repeats the title it heads
 * without the site's name after it. Both ways, since a short heading all of
 * whose words the title holds, as a story headed with the first words of the
 * title, names it no more than the title names the heading.
 */
const saysTitle = (title: string, text: string): boolean =>
  repeatsTitle(title, text) && [title, ...title.split(titleSeparator)].some((part) => repeatsTitle(text, part))

/**
 * The text of a heading as a reader reads it: a line break inside it
 * separates its words, as `textContent` would not.
 */
const headingTextOf = (heading: Element): string =>
  collapseWhiteSpace(
    descendantsOf(heading)
      .map((node) => isText(node) ? node.data : isElement(node) && node.localName === "br" ? " " : "")
      .join("")
  )

/** The stories a page holds beside the one its titles name, as `otherStoriesOf` finds them. */
interface OtherStories {
  /** The story the page's titles name. */
  readonly named: Element
  /** Its first top heading that says a title. */
  readonly heading: string
  /** The stories beside it, each inside no other. */
  readonly others: ReadonlyArray<Element>
}

/**
 * The stories a page holds beside the one its titles name, when it is sure
 * which story that is. A story (`storyOf`) is named by a title when its top
 * heading says what the title says (`saysTitle`). Every title of the page
 * (`titlesOfPage`) that names a story must name one and the same, and the
 * others are the stories with a top heading of their own that neither hold
 * it nor lie inside it. None when no story or several are named, or when a
 * title also repeats another story's heading (`repeatsTitle`) though that
 * heading does not repeat the title: a story headed with the first words of
 * a long title may be the one asked for, as much as a story headed with the
 * whole title and one word changed.
 */
const otherStoriesOf = (document: Document): OtherStories | undefined => {
  // Another story holds a main region of its own beside the named story's.
  const regions = mainRegionsOf([...document.querySelectorAll(mainRegions)])
  if (regions.length < 2) return undefined
  const titles = titlesOfPage(document)
  if (titles.length === 0) return undefined
  const holders = holdersOfMainRegions(regions)
  const stories = [...document.querySelectorAll("h1, h2")].flatMap((heading) => {
    const story = storyOf(heading, holders)
    if (story === undefined) return []
    const text = headingTextOf(heading)
    return [{
      story,
      text,
      named: titles.some((title) => saysTitle(title, text)),
      repeated: titles.some((title) => repeatsTitle(title, text))
    }]
  })
  const named = stories.find((story) => story.named)
  if (named === undefined || stories.some((story) => story.named && story.story !== named.story)) return undefined
  const others = stories.filter(({ story }) => !story.contains(named.story) && !named.story.contains(story))
  if (others.length === 0 || others.some((other) => other.repeated)) return undefined
  // Each once, and a story inside another goes with it.
  const distinct = new Set(others.map(({ story }) => story))
  const outermost = [...distinct].filter((story) =>
    ![...distinct].some((other) => other !== story && other.contains(story))
  )
  return { named: named.story, heading: named.text, others: outermost }
}

// Marks, in the copy `picksFromStory` reads, each element of the story the
// page's titles name, and the text each `<div>` of it holds itself, as
// `outsideMainMark` and `outsideMainTextMark` do and for the same reason.
const storyMark = "data-xrio-story"
const storyTextMark = "data-xrio-story-text"

/**
 * Whether Readability's own pick from `document`, read from a copy, holds
 * at least half of the text `story` shows (`shownTextLengthOf`), as a pick
 * of that story, or of a page whose parts it is among, does. `document` is
 * left as it was.
 */
const picksFromStory = (document: Document, story: Element): boolean => {
  story.setAttribute(storyMark, "")
  const copy = document.cloneNode(true)
  story.removeAttribute(storyMark)
  const copied = isDocument(copy) ? copy.querySelector(`[${storyMark}]`) : null
  if (!isDocument(copy) || copied === null) return true
  const length = shownTextLengthOf(copied)
  markElements(copy, [copied, ...copied.querySelectorAll("*")], storyMark, storyTextMark)
  const picked = new Readability<Node>(copy, { serializer: (node) => node }).parse()?.content
  if (picked === null || picked === undefined || !isElement(picked)) return true
  const held = descendantsOf(picked).reduce(
    (sum, node) =>
      isText(node) && isMarked(node, storyMark, storyTextMark) ? sum + collapseWhiteSpace(node.data).length : sum,
    0
  )
  return held * 2 >= length
}

// What `removeOtherStories` gives back when it removes nothing.
const noOtherStories = { length: 0, heading: undefined }

/**
 * Removes from the copy Readability reads the stories a page holds beside
 * the one its titles name (`otherStoriesOf`), when Readability's own pick
 * lies outside that story (`picksFromStory`), and returns how much text
 * they showed (`shownTextLengthOf`) and the named story's heading, to be put
 * back above the content (`storyHeading`). A news page can load its next
 * story into the same document as its reader scrolls, each with its own
 * heading beside its own main region, and keep its address and title.
 * Readability scores the longer story higher, and the heading that repeats
 * the title is put back above whatever it picked, so the reader would get
 * one story's headline over another's text. The rule corrects only such a
 * pick, one shown to be another story's: a page Readability already reads
 * the named story of, or a page whose parts it reads together, is left as
 * it is.
 *
 * The rule acts only where it is sure, and leaves a page as it was
 * otherwise. Main regions inside another, as a page's components can mark,
 * are parts of that one's story, as `mainRegionsOf` reads them. Two stories
 * under one main region, as two `<article>`s inside one `<main>`, are not
 * told apart, since a page's sections sit inside its main region the same
 * way. A story that links another under a heading repeating the title, as a
 * card for a related story, makes two stories named. A story headed below
 * `<h2>` is no story here: it stays, and Readability can still pick it over
 * the named story, as it can on a page the rule leaves alone.
 */
const removeOtherStories = (document: Document): { readonly length: number; readonly heading: string | undefined } => {
  const stories = otherStoriesOf(document)
  if (stories === undefined || picksFromStory(document, stories.named)) return noOtherStories
  const length = stories.others.reduce((sum, story) => sum + shownTextLengthOf(story), 0)
  for (const story of stories.others) story.remove()
  return { length, heading: stories.heading }
}

/**
 * Wraps each of `nodes` that is a text that is not blank, in an HTML element,
 * in a `<span>` with `mark`, or gives the mark to the `<span>` it is in
 * already.
 */
const markTexts = (document: Document, nodes: ReadonlyArray<Node>, mark: string): void => {
  const texts = nodes.filter((node): node is Text =>
    isText(node) && node.data.trim() !== "" && isHtmlElement(node.parentElement)
  )
  for (const text of new Set(texts)) {
    if (isTextMark(text.parentElement)) {
      text.parentElement.setAttribute(mark, "")
      continue
    }
    const span = document.createElement("span")
    span.setAttribute(mark, "")
    text.replaceWith(span)
    span.append(text)
  }
}

/** Marks every text a reader sees in each of `parts`, as `markTexts` does. */
const markText = (document: Document, parts: ReadonlyArray<Element>, mark: string): void =>
  markTexts(document, parts.flatMap((part) => descendantsOf(part, isHidden)), mark)

/**
 * Gives each of `elements` the attribute `mark`, and wraps the text each
 * `<div>` among them holds itself, or the `<span>` a dialog's or the
 * footer's text is in already, in a `<span>` with `textMark`
 * (`markTexts`), which Readability moves with the text when it puts it in a
 * new paragraph.
 */
const markElements = (
  document: Document,
  elements: ReadonlyArray<Element>,
  mark: string,
  textMark: string
): void => {
  for (const element of elements) element.setAttribute(mark, "")
  const ownTexts = elements
    .filter((element) => element.localName === "div")
    .flatMap((div) =>
      childrenOf(div).flatMap((child) => isElement(child) && isTextMark(child) ? childrenOf(child) : [child])
    )
  markTexts(document, ownTexts, textMark)
}

/** What `markParts` read of a page as it marked it. */
interface Parts {
  /** Whether the page has a main region (`mainRegionsOf`). */
  readonly hasMain: boolean
  /** How much text the page's frame shows (`partLengthOf`): its parts (`framePartsOf`) and its footer. */
  readonly frameLength: number
}

/**
 * Marks the text of every dialog a reader sees in `document` with
 * `dialogTextMark`, the text of the page's footer (`isPageFooter`) with
 * `footerTextMark`, every element of its frame (`framePartsOf`) with
 * `frameMark`, every element outside its main regions (`mainRegionsOf`) and
 * around none of them with `outsideMainMark`, and the text each such `<div>`
 * holds itself with `frameTextMark` or `outsideMainTextMark`
 * (`markElements`), each read as the page is now, which shows `pageLength`
 * characters of text (`partLengthOf`).
 */
const markParts = (document: Document, pageLength: number): Parts => {
  const elements = [...document.querySelectorAll("*")]
  const mains = mainRegionsOf(elements)
  markText(document, elements.filter((element) => isDialog(element) && isShownDialog(element)), dialogTextMark)
  const footers = elements.filter((element) => isPageFooter(element, pageLength) && isShownElement(element))
  markText(document, footers, footerTextMark)
  const parts = framePartsOf(elements)
  markElements(document, parts.flatMap((part) => [part, ...part.querySelectorAll("*")]), frameMark, frameTextMark)
  // Each part counted once: a footer inside another, or inside a part of the frame, is in that one's text.
  const frameLength = [...parts.filter(isShownElement), ...footers]
    .filter((part, _, all) => !all.some((other) => other !== part && other.contains(part)))
    .reduce((sum, part) => sum + partLengthOf(part), 0)
  if (mains.length === 0) return { hasMain: false, frameLength }
  const outside = elements.filter((element) => !mains.some((main) => main.contains(element) || element.contains(main)))
  markElements(document, outside, outsideMainMark, outsideMainTextMark)
  return { hasMain: true, frameLength }
}

/** Where most of a main content's text came from, by the marks `markParts` gave the page. */
interface Shares {
  readonly mostlyDialog: boolean
  readonly mostlyFooter: boolean
  readonly mostlyFrame: boolean
  readonly mostlyOutsideMain: boolean
  /** How much of its text is outside the page's frame and footer. */
  readonly outsideFrameLength: number
}

/**
 * Whether a text is marked `textMark`, or is inside an element marked
 * `mark`, as `markElements` marks them.
 */
const isMarked = (text: Text, mark: string, textMark: string): boolean =>
  text.parentElement?.hasAttribute(textMark) === true || text.parentElement?.closest(`[${mark}]`) != null

/**
 * Whether more than half of the text of `content` came from dialogs, whether
 * more than half came from the page's footer, whether more than half came
 * from its frame, the footer's text with it, whether more than half came
 * from outside its main regions, and how much came from outside the frame,
 * by the spans `markTexts` wrapped it in and the elements `markParts`
 * marked, each text node counted once by its own length; then puts each such
 * span's text back in its place, and takes the marks off.
 */
const sharesOf = (content: Element): Shares => {
  let total = 0
  let fromDialogs = 0
  let fromFooter = 0
  let fromFrame = 0
  let fromOutsideMain = 0
  for (const node of descendantsOf(content)) {
    if (!isText(node)) continue
    const length = collapseWhiteSpace(node.data).length
    total += length
    if (node.parentElement?.hasAttribute(dialogTextMark) === true) fromDialogs += length
    const footer = node.parentElement?.hasAttribute(footerTextMark) === true
    if (footer) fromFooter += length
    if (footer || isMarked(node, frameMark, frameTextMark)) fromFrame += length
    if (isMarked(node, outsideMainMark, outsideMainTextMark)) fromOutsideMain += length
  }
  for (const mark of [frameMark, outsideMainMark]) {
    for (const element of [content, ...content.querySelectorAll(`[${mark}]`)]) element.removeAttribute(mark)
  }
  for (const span of content.querySelectorAll(textMarks.map((mark) => `[${mark}]`).join(", "))) {
    span.replaceWith(...childrenOf(span))
  }
  return {
    mostlyDialog: fromDialogs * 2 > total,
    mostlyFooter: fromFooter * 2 > total,
    mostlyFrame: fromFrame * 2 > total,
    mostlyOutsideMain: fromOutsideMain * 2 > total,
    outsideFrameLength: total - fromFrame
  }
}

/**
 * Whether more than half of the text `content` shows is the text of its
 * links, as a menu's or a footer's is and an article's or a profile's is
 * not.
 */
const isMostlyLinks = (content: Element): boolean => {
  const links = [...content.querySelectorAll("a")].filter((link) =>
    !hasAncestor(link, (around) => around.localName === "a")
  )
  return links.reduce((sum, link) => sum + shownTextLengthOf(link), 0) * 2 > shownTextLengthOf(content)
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

// Readability's pick is taken for a page's main content only when it holds a
// fair part of what the page shows. On a page that is no article, such as a
// store's front page, a profile or a listing, it can pick a sliver: a
// promotion, the links that skip to the content, one video's caption, from a
// page of hundreds of products or posts. A pick shorter than this, in
// characters of the text it shows, that is also less than this share of the
// text the whole page shows (`shownTextLengthOf`, so that a menu the page
// keeps hidden does not count, while what it hides from screen readers
// behind a modal dialog, `behindModalOf`, does, and the modal dialogs shown
// over it, `modalTextLengthOf`, do not, since the pick leaves them out as
// well) gives the whole page instead, as a reader who asked for the page
// would rather have all of it than a sliver. Measured on real pages of
// every kind, articles, documentation, forums, products and
// listings: no article, documentation page or forum thread measured had a
// pick so small, while the listings and store pages that did had most of
// their own content outside it. An article shorter than this on a page that
// shows more than four times as much, such as a news brief under long link
// lists, is read whole too.
/** The fewest characters a pick shows to be taken for the main content, unless it is a fair share of the page. */
export const leastMainContentCharacters = 1_000
/** The share of the page's text a pick shorter than `leastMainContentCharacters` shows to be taken all the same. */
export const leastMainContentShare = 0.25

/**
 * How much text each element under `root` that a reader sees shows, as
 * `partLengthOf` counts it, read in one walk: what a reader does not see
 * (`isHidden`) and what a `<noscript>` holds count for nothing, and an
 * element inside them has no length.
 */
const shownLengthsOf = (root: Element): ReadonlyMap<Element, number> => {
  const lengths = new Map<Element, number>()
  const shown = descendantsOf(root, (node) => isHidden(node) || isNoscript(node)).filter(isElement)
  // Children come after their parent in document order, so each is counted before it.
  for (const element of [root, ...shown].toReversed()) {
    let length = 0
    for (const child of childrenOf(element)) {
      if (isHidden(child)) continue
      if (isText(child)) length += collapseWhiteSpace(child.data).length
      else if (isElement(child)) length += lengths.get(child) ?? 0
    }
    lengths.set(element, length)
  }
  return lengths
}

/**
 * Whether an element holds the page's own content rather than an item of a
 * listing: an `<h1>`, the page's main heading, or a main region. A layout
 * that puts the article beside its other parts in alike blocks holds the
 * article's heading in its block.
 */
const holdsPageHeading = (element: Element): boolean =>
  [element, ...element.querySelectorAll("*")].some((part) => part.localName === "h1" || isMainRegion(part))

/** The listings of a page, how much text each of its elements shows, and how much the page shows. */
interface PageListings {
  readonly listings: ReadonlyArray<Listing>
  readonly lengthOf: (element: Element) => number
  readonly pageLength: number
}

/**
 * The listings of the page (`listingsOf`), as it shows them, but those in
 * its frame, footer, dialogs or outside the main regions it marks, as
 * `markParts` marked them: a menu is a list of links too, and no listing a
 * reader came to the page for. The page's body can be one, as a feed whose
 * posts are its children. An item that holds the page's own content
 * (`holdsPageHeading`) is none of a listing's items. A listing none of whose
 * items shows half the text a pick needs to be taken for the main content,
 * of a page that shows `pageLength` characters (`leastMainContentCharacters`,
 * `leastMainContentShare`), is left out too: a pick mostly from one of its
 * items gives the whole page, which holds the listing, and marking and
 * copying the many such lists a page holds, as an article whose every
 * paragraph holds a link, costs memory for nothing.
 */
const listingsIn = (document: Document, pageLength: number): PageListings => {
  const body = document.querySelector("body") ?? document.documentElement
  const lengths = shownLengthsOf(body)
  const lengthOf = (element: Element): number => lengths.get(element) ?? 0
  // A pick mostly from one item shows at most twice its text, and one shorter
  // than these bounds gives the whole page, which holds the listing.
  const leastItemLength = Math.min(leastMainContentCharacters, leastMainContentShare * pageLength) / 2
  const elements = [body, ...body.querySelectorAll("*")].filter((element) =>
    lengthOf(element) > 0 &&
    element.closest(`[${frameMark}], [${outsideMainMark}], footer, [role~="contentinfo" i]`) === null &&
    !hasAncestor(element, isDialog)
  )
  const listings = listingsOf(elements, lengthOf).flatMap((listing) => {
    const items = listing.items.filter((item) => !holdsPageHeading(item))
    return items.some((item) => lengthOf(item) >= leastItemLength) ? [{ ...listing, items }] : []
  })
  return { listings, lengthOf, pageLength }
}

/**
 * `element` inside a `<div>`, as Readability returns its pick, since
 * Markdown is written from what the main content holds, not the element
 * itself; a row group, as a board's rows of threads are held in, goes in a
 * `<table>` there first, where a parser puts every row group.
 */
const wrapped = (element: Element): Element => {
  const document = element.ownerDocument
  const wrapper = document.createElement("div")
  if (tablePartParents.get(element.localName)?.has("table") === true) {
    const table = document.createElement("table")
    table.append(element)
    wrapper.append(table)
  } else {
    wrapper.append(element)
  }
  return wrapper
}

/**
 * Puts the image of each `<noscript>` under `root` that holds a single image
 * (`isSingleImage`) in place of the image just before it, as Readability
 * does for its pick: a page that loads its images lazily shows a placeholder
 * there, and its real image, with its description, for browsers without
 * scripts. The placeholder's address is kept on the image as
 * `data-placeholder-src`.
 */
const recoverNoscriptImages = (root: Element): void => {
  for (const noscript of root.querySelectorAll("noscript")) {
    const before = noscript.previousElementSibling
    const image = noscript.querySelector("img")
    if (before === null || image === null || !isSingleImage(noscript) || !isSingleImage(before)) continue
    const placeholder = before.localName === "img" ? before : before.querySelector("img")
    const source = placeholder?.getAttribute("src")
    if (source !== undefined && source !== null && source !== "" && source !== image.getAttribute("src")) {
      image.setAttribute("data-placeholder-src", source)
    }
    before.replaceWith(image)
  }
}

// An attribute's value that is a list of images' addresses with their widths
// or densities, or one image's address, as Readability reads a lazy image's.
const lazySourceSet = /\.(jpg|jpeg|png|webp)\s+\d/
const lazySource = /^\s*\S+\.(jpg|jpeg|png|webp)\S*\s*$/

/**
 * Gives each image under `root` that a page loads lazily its real address,
 * as Readability does for its pick: an image with no address of its own, or
 * whose class names it lazy, takes the address in any other attribute that
 * holds one, as `data-src` or `data-original`, as its `src`, or its
 * `srcset` for a list of them, since the page shows a placeholder until a
 * script swaps it; a `<figure>` that holds no image and has such an address
 * gets an image of it. A placeholder's address is kept as
 * `data-placeholder-src`.
 */
const loadLazyImages = (root: Element): void => {
  for (const image of root.querySelectorAll("img, picture, figure")) {
    const placeholder = image.getAttribute("src") ?? ""
    const ownSet = image.getAttribute("srcset") ?? ""
    const lazy = (image.getAttribute("class") ?? "").toLowerCase().includes("lazy")
    if ((placeholder !== "" || (ownSet !== "" && ownSet !== "null")) && !lazy) continue
    // A fresh list of names, as the loop adds an attribute.
    for (const name of image.getAttributeNames()) {
      const value = image.getAttribute(name) ?? ""
      if (name === "src" || name === "srcset" || name === "alt") continue
      const copyTo = lazySourceSet.test(value) ? "srcset" : lazySource.test(value) ? "src" : undefined
      if (copyTo === undefined) continue
      if (image.localName === "figure") {
        if (image.querySelector("img, picture") !== null) continue
        const made = image.ownerDocument.createElement("img")
        made.setAttribute(copyTo, value)
        image.append(made)
        continue
      }
      if (copyTo === "src" && placeholder !== "" && placeholder !== value) {
        image.setAttribute("data-placeholder-src", placeholder)
      }
      image.setAttribute(copyTo, value)
    }
  }
}

/** Whether shares say a main content is not the page's: mostly a dialog's, its footer's, its frame's or outside its main regions. */
const isMostlyAside = (shares: Shares): boolean =>
  shares.mostlyDialog || shares.mostlyFooter || shares.mostlyFrame || shares.mostlyOutsideMain

/**
 * The main content to take, given Readability's pick, `picked`, from a page
 * whose listings were marked (`markItems`) and copied (`copiesOf`), and
 * where its text came from (`sharesOf`): the listing, when the pick is one of
 * its items (`listingPickedFrom`), as a feed's longest post is, when the pick
 * is long enough to be taken for the main content (`leastMainContentCharacters`,
 * `leastMainContentShare`), and when the listing is not mostly what the page
 * shows around its content (`isMostlyAside`); otherwise the pick. A pick too
 * short to be taken gives the whole page, which holds the listing and every
 * other part of a page such as a store's front, with several. A reader who asks for a listing's
 * page wants its items, not the one Readability scored highest.
 *
 * The listing is its copy, made ready as Readability makes its pick: only
 * its items and the headings around them (`pruneToItems`); with the images
 * a `<noscript>` holds recovered (`recoverNoscriptImages`), and every
 * `<noscript>` left removed, as a tracking pixel's, which hold only a single
 * image once a page that ran no scripts has had the others unwrapped;
 * without what a reader does not see (`isUnseen`) or what a closed
 * `<details>` folds (`isFolded`), its text included; with the images a page
 * loads lazily given their real address (`loadLazyImages`); and with each
 * link that wraps a whole card made a title link above the card's text
 * (`unwrapCardLinks`).
 */
const listedOrPicked = (
  picked: Element,
  page: PageListings,
  copies: ReadonlyMap<Listing, ListingCopy>
): { readonly content: Element; readonly shares: Shares } => {
  const pickedLength = partLengthOf(picked)
  const found = listingPickedFrom(picked, page.listings, page.lengthOf)
  unmarkItems(picked)
  const pickedShares = sharesOf(picked)
  // A pick too short to be taken gives the whole page, which holds the listing and all beside it.
  const taken = pickedLength >= leastMainContentCharacters || pickedLength >= leastMainContentShare * page.pageLength
  const copy = found === undefined || !taken ? undefined : copies.get(found)
  if (copy === undefined) return { content: picked, shares: pickedShares }
  pruneToItems(copy)
  const listed = wrapped(copy.container)
  unmarkItems(listed)
  recoverNoscriptImages(listed)
  for (const noscript of listed.querySelectorAll("noscript")) noscript.remove()
  for (const part of listed.querySelectorAll("*")) {
    if (isUnseen(part)) part.remove()
  }
  for (const node of descendantsOf(listed)) {
    if (isFolded(node)) node.parentNode?.removeChild(node)
  }
  loadLazyImages(listed)
  unwrapCardLinks(listed)
  const listedShares = sharesOf(listed)
  return isMostlyAside(listedShares)
    ? { content: picked, shares: pickedShares }
    : { content: listed, shares: listedShares }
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
 * go, as `putTitleAloneInHead` and `removeTextareas` say. What it marks
 * `aria-hidden="true"` behind a modal dialog is shown, as `showBehindModal`
 * says; its modal dialogs go, as `removeModals` says; its closed dialogs and
 * what an inline style hides go, as `removeUnseenToReadability` says; the
 * stories it holds beside the one its title names go, as
 * `removeOtherStories` says; and the text of its shown dialogs, of its footer, of its frame and of its main
 * regions is marked, as `markParts` says, so that the result says whether
 * its text is mostly a dialog's (`fromDialog`), the footer's (`fromFooter`),
 * the frame's (`fromFrame`), or outside the main regions the page marks
 * (`outsideMain`); the marks are gone from the content returned.
 *
 * Readability turns every `<h1>` into an `<h2>`, expecting its title to be
 * shown apart from the content. The content here is all a reader gets, so the
 * page's own `<h1>`s become `<h1>` again. The parts of a table that
 * Readability left outside any table become `<div>`s, as
 * `turnStrayTablePartsIntoDivs` says. Readability also writes the URLs of
 * lazily loaded images as the page wrote them, so they are made absolute.
 *
 * With `listings`, the page's listings are found before the search
 * (`listingsIn`) and their items marked, so that a pick that is one item of
 * a listing gives the listing instead (`listedOrPicked`); without, the pick
 * is Readability's.
 */
export const mainContentOf = (
  document: Document,
  base: URL,
  options: { readonly scriptsRan: boolean; readonly listings: boolean }
): MainContent | undefined => {
  if (!options.scriptsRan) unwrapNoscript(document, isSingleImage)
  putTitleAloneInHead(document)
  removeTextareas(document)
  for (const heading of document.querySelectorAll("h1")) heading.setAttribute(topHeadingMark, "")
  const shownBehind = showBehindModal(document)
  const modalLength = removeModals(document)
  removeUnseenToReadability(document)
  const { length: otherStoriesLength, heading: storyHeading } = removeOtherStories(document)
  const pageLength = partLengthOf(document.querySelector("body") ?? document.documentElement)
  const { hasMain, frameLength } = markParts(document, pageLength)
  const headings = headingsOf(document)
  const listings = options.listings ? listingsIn(document, pageLength) : { listings: [], lengthOf: () => 0, pageLength }
  markItems(listings.listings)
  const listingCopies = copiesOf(listings.listings)
  const article = new Readability<Node>(document, { serializer: (node) => node }).parse()
  const picked = article?.content
  if (picked === null || picked === undefined || !isElement(picked)) return undefined
  const { content, shares } = listedOrPicked(picked, listings, listingCopies)
  const { mostlyDialog, mostlyFooter, mostlyFrame, mostlyOutsideMain, outsideFrameLength } = shares
  const fromDialog = mostlyDialog || (!shownBehind && modalLength > 0 && isMostlyLinks(content))
  for (const heading of content.querySelectorAll(`[${topHeadingMark}]`)) retag(heading, "h1")
  turnStrayTablePartsIntoDivs(content)
  absolutizeUrls(content, base)
  const titleText = collapseWhiteSpace(article?.title ?? "")
  const title = titleText === "" ? undefined : titleText
  return {
    element: content,
    title,
    fromDialog,
    fromFooter: mostlyFooter,
    fromFrame: mostlyFrame &&
      outsideFrameLength + restoredHeadingLengthOf(headings, title, storyHeading, content) < pageLength - frameLength,
    outsideMain: hasMain && mostlyOutsideMain,
    otherStoriesLength,
    storyHeading
  }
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
    if (repeatsTitle(title, text)) return text
  }
  return undefined
}

/** Whether Readability takes a heading of `text` out of its pick for repeating `title`, as `removedHeadingOf` reads it. */
const repeatsTitle = (title: string, text: string): boolean => text !== "" && coverage(title, text) > 0.75

/** An `<h1>` or `<h2>` of a page, and how much text it shows outside the page's frame. */
interface PageHeading {
  /** Its text as Readability reads it, its `textContent`. */
  readonly text: string
  /** Its text as a reader reads it (`headingTextOf`). */
  readonly readerText: string
  readonly outsideFrameLength: number
}

/**
 * The `<h1>`s and `<h2>`s of `document`, in its order, each with the text it
 * shows (`partLengthOf`) outside the page's frame and footer, as `markParts`
 * marked them: none for one inside them or one a reader does not see.
 */
const headingsOf = (document: Document): ReadonlyArray<PageHeading> =>
  [...document.querySelectorAll("h1, h2")].map((heading) => ({
    text: collapseWhiteSpace(heading.textContent ?? ""),
    readerText: headingTextOf(heading),
    outsideFrameLength: isShownElement(heading) && heading.closest(`[${frameMark}]`) === null &&
        heading.querySelector(`[${footerTextMark}]`) === null && heading.closest(`[${footerTextMark}]`) === null
      ? partLengthOf(heading)
      : 0
  }))

/**
 * Whether `content` shows a heading, of any level, of `text`, read as a
 * reader reads it (`headingTextOf`) or as Readability does, by its
 * `textContent`, which joins the words a line break separates.
 */
export const showsHeading = (content: Element, text: string): boolean =>
  [...content.querySelectorAll("h1, h2, h3, h4, h5, h6")].some((heading) =>
    headingTextOf(heading) === text || collapseWhiteSpace(heading.textContent ?? "") === text
  )

/**
 * The text outside the page's frame that a heading of `headings` shows, when
 * Markdown and text put it back above `content`, since `content` shows no
 * heading of its text (`headingFor` in Reading.ts): the heading of the story
 * the page's titles name, when the stories beside it went (`storyHeading`),
 * and otherwise the one Readability took out for repeating `title`
 * (`removedHeadingOf`); none otherwise.
 */
const restoredHeadingLengthOf = (
  headings: ReadonlyArray<PageHeading>,
  title: string | undefined,
  storyHeading: string | undefined,
  content: Element
): number => {
  const restored = storyHeading !== undefined
    ? headings.find((heading) => heading.readerText === storyHeading)
    : title === undefined
    ? undefined
    : headings.find((heading) => repeatsTitle(title, heading.text))
  return restored === undefined || showsHeading(content, restored.text) ? 0 : restored.outsideFrameLength
}
