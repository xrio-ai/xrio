// SPDX-License-Identifier: AGPL-3.0-only
import { Readability } from "@mozilla/readability"
import { Option } from "effect"
import { absolutizeUrls, unwrapNoscript } from "./Cleaning.ts"
import { type DrawnParts, isUndrawnIn, type Run, type UndrawnRun, undrawnRunsIn } from "./Drawn.ts"
import { styleValueOf } from "./InlineStyle.ts"
import {
  copiesOf,
  countKey,
  headingBefore,
  headingsIn,
  holdsListedPart,
  holdsPartOf,
  isBesideContent,
  isInListedItem,
  itemElementsIn,
  type ItemMarks,
  type ItemNames,
  itemNamesIn,
  itemNamesOf,
  itemsHeldOf,
  kinCardsFinder,
  linkLabelsShown,
  linkTitleOf,
  type Listing,
  type ListingCopy,
  listingPickedFrom,
  listingsOf,
  markHeadings,
  markItems,
  nameItems,
  ownCopyOf,
  partKeyOf,
  type PickedPart,
  placeItemsBeside,
  pruneToItems,
  removeItems,
  restoreItems,
  sectionAround,
  type Shown,
  templateCardsFinder,
  titleLinkOf,
  titlePlaceOf,
  titlesLeftOut,
  unmarkItems,
  unwrapCardLinks
} from "./Listings.ts"
import type { DeclaredContent } from "./Metadata.ts"
import {
  type BesideSign,
  namesOpenedItem,
  namesRelated,
  type OpenedItemTitles,
  openedItemTitlesOf,
  openedTitleOf,
  ownListingSign,
  titleNamesOpenedItem
} from "./OwnListing.ts"
import {
  appendAll,
  childrenOf,
  collapseWhiteSpace,
  descendantsOf,
  isAPageTitle,
  isElement,
  isHtmlElement,
  isText,
  routeFragment,
  siteOf,
  titlesOf
} from "./Parsing.ts"
import { setsWordsApart } from "./Text.ts"

/** A page's main content, and the title Readability found for it. */
export interface MainContent {
  readonly element: Element
  /**
   * The part of `element` whose headings tell whether the content shows a
   * heading of its own: `element` itself, as the pick, or a listing given in
   * its place or around it; or, where the page's largest listing was added
   * to the pick (`listingAfterPick`), the pick as Readability gave it, with
   * the listing's heading that names the page where the listing follows it
   * and holds one, which a listing tells nothing else of.
   */
  readonly pick: Element
  /**
   * Readability's pick as it gave it, where the page's largest listing was
   * added to it, after it or into it (`listingAfterPick`): what tells
   * whether the region of the page's heading may stand for the content
   * (`headingCaseOf`); undefined where no listing was added, and `pick`
   * tells it.
   */
  readonly picked?: Element
  /**
   * Whether the listing added after the pick (`picked`) is one read under
   * the page's own heading outside its main regions
   * (`PageListings.underHeading`), whose items no main region vouches
   * for: where a browser drew the page and what it drew is not known, a
   * render asks it, so that items a stylesheet hides are left out
   * (`listingAfterPick` reads what it drew).
   */
  readonly underHeading?: true
  /**
   * Whether cards of a listing's template would be added to the content
   * (`TemplateCards`) but were left out, as asked where a browser drew the
   * page and this search does not read what it drew: Readability vouches for
   * none of them, and a stylesheet may hide one, so they are added only by a
   * search that reads what the browser drew, and none where that cannot be
   * had, as without them.
   */
  readonly cardsLeftOut?: true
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
   * The links of its listed items that only a picture link's `aria-label`
   * names, each with that label (`itemNamesOf`), not yet written in them:
   * what decides whether the pick is taken, and the region of the page's
   * heading given with it (`headingRegionOf`), reads the pick as the page
   * shows it, and Markdown and text write the names (`nameItems`) in what is
   * then given.
   */
  readonly itemNames: ItemNames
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

/** The value an element's inline style gives `property`, as a browser takes it (`styleValueOf`). */
const inlineValueOf = (element: Element, property: string): string | undefined =>
  styleValueOf(element.getAttribute("style") ?? "", property)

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
const isShownElement = (element: Element): boolean => isSeenBy(element, isHidden)

/** Whether a reader sees an element, as `unseen` reads what is hidden: neither it nor an element around it is. */
const isSeenBy = (element: Element, unseen: (node: Node) => boolean): boolean => {
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    if (unseen(node)) return false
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
  elements.filter((element) => isFramePart(element) && !isFooterElement(element))

/**
 * Whether an element is a part of the page's frame (`isFrame`), its footer
 * among them: one inside no other, holding no `<h1>`, article or main region
 * as `holds` reads it (`holdsContent` unless given), and inside no section
 * (`isSection`).
 */
const isFramePart = (element: Element, holds: (element: Element) => boolean = holdsContent): boolean =>
  isFrame(element) && !hasAncestor(element, isFrame) && !holds(element) && !hasAncestor(element, isSection)

/**
 * Whether `element` holds the page's content as `holdsContent` reads it, in
 * a part a reader sees: an `<h1>`, article or main region, or what
 * `isContent` names where given, that `unseen` does not name, nor anything
 * around it up to `element`, so that a heading
 * a reader is not shown, as a closed dialog's or a `<noscript>`'s, leaves a
 * header part of the frame.
 */
const holdsShownContent = (
  element: Element,
  unseen: (node: Node) => boolean,
  isContent: (part: Element) => boolean = (part) => part.localName === "h1" || isArticle(part) || isMainRegion(part)
): boolean =>
  [element, ...element.querySelectorAll("*")].some((part) => {
    if (!isContent(part)) return false
    for (let around: Element | null = part; around !== null; around = around.parentElement) {
      if (unseen(around)) return false
      if (around === element) return true
    }
    return true
  })

/**
 * What a reader of `page` does not see, with all under it, read one way by
 * each check that weighs what the page shows its reader against what its
 * Formats give (`showsOnlyItsFrame`, `textBesideFrameOf`, `regionTextOf`,
 * `ownHeadingRegionOf`): a node `isHidden` hides, but what the page marks
 * hidden behind a modal dialog (`behindModalOf`), which the main content
 * reads as shown; and a node `unseen` names, the caller's reading of what a
 * browser never draws. Read for the page as it stands: whether a modal
 * dialog is open over it looks at every element once.
 */
export const unseenByReaderIn = (page: Document, unseen: (node: Node) => boolean): (node: Node) => boolean => {
  const behindModal = behindModalOf(page)
  return (node) => isHidden(node, behindModal) || unseen(node)
}

/**
 * The most characters a page may show outside its frame's parts
 * (`isFramePart`) and still show only its frame (`showsOnlyItsFrame`).
 */
const mostTextBesideFrame = 200

/**
 * The most characters a page may show in all and still show only its frame
 * (`showsOnlyItsFrame`).
 */
const mostTextOfFrameOnly = 1_500

/**
 * The text a browser shows for `node` where it is an `<option>` with a
 * `label` that is not empty: that label, in place of the option's own text,
 * in a collapsed `<select>`'s box as in a list box; none for any other node.
 */
const shownLabelOf = (node: Node): string | undefined => {
  if (!isHtmlElement(node) || node.localName !== "option") return undefined
  const label = node.getAttribute("label")
  return label === null || label === "" ? undefined : label
}

/**
 * Whether the page whose body is `body` shows little but its frame, as an
 * app that has drawn its header and menus and not yet its content does, or
 * an empty search, an error or a sign-in page: at most
 * `mostTextBesideFrame` characters of the text a reader sees outside the
 * frame's parts (`isFramePart`), and at most `mostTextOfFrameOnly` in all,
 * as Unicode code points, each text node's white space collapsed, and an
 * option with a label counted as its label (`shownLabelOf`). What a
 * reader sees is read one way for both, the text and the content a part of
 * the frame holds (`holdsShownContent`), as `unseenByReaderIn` reads it,
 * given `unseen`. The body and each element around it are read first, so a
 * page hidden whole by one of them, as an app's until it starts, shows
 * nothing.
 *
 * The walk first reads whether a modal dialog is open over the page, which
 * looks at every element once. It then keeps a stack of its own and ends
 * once the page has shown more than either bound, so it reads the text up
 * to the node that passes one, with what is hidden or unseen before it;
 * whether an element of the frame holds the page's content is read once for
 * each outermost one that text stands in, over all it holds.
 */
export const showsOnlyItsFrame = (body: Element, unseen: (node: Node) => boolean): boolean => {
  const unseenByReader = unseenByReaderIn(body.ownerDocument, unseen)
  const holds = (element: Element) => holdsShownContent(element, unseenByReader)
  // Whether each outermost element of the frame that text stands in is one of its parts, read once each.
  const parts = new Map<Element, boolean>()
  const inFramePart = (node: Node): boolean => {
    let outermost: Element | undefined
    for (let element = node.parentElement; element !== null && element !== body; element = element.parentElement) {
      if (isFrame(element)) outermost = element
    }
    if (outermost === undefined) return false
    const known = parts.get(outermost)
    if (known !== undefined) return known
    const part = isFramePart(outermost, holds)
    parts.set(outermost, part)
    return part
  }
  let shown = 0
  let beside = 0
  for (let around: Element | null = body; around !== null; around = around.parentElement) {
    if (unseenByReader(around)) return true
  }
  // Whether the text `node` shows passes either bound, counted.
  const passes = (text: string, node: Node): boolean => {
    let length = 0
    for (const _ of collapseWhiteSpace(text)) length += 1
    if (length === 0) return false
    shown += length
    if (shown > mostTextOfFrameOnly) return true
    if (!inFramePart(node)) beside += length
    return beside > mostTextBesideFrame
  }
  const pending = childrenOf(body).toReversed()
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (unseenByReader(node)) continue
    const label = shownLabelOf(node)
    if (label !== undefined) {
      if (passes(label, node)) return false
    } else if (isText(node)) {
      if (passes(node.data, node)) return false
    } else {
      // One at a time: spread into one call, a long list of children overflows the stack.
      for (const child of childrenOf(node).toReversed()) pending.push(child)
    }
  }
  return true
}

/**
 * The text a reader sees under `root`, the page's body or a part of it,
 * outside the page's frame, as `unseenByReader` (`unseenByReaderIn`) reads
 * what a reader sees: none where `root` or an element around it is unseen;
 * otherwise each text's, but what is unseen and what an element of the
 * page's own frame holds (`isPageFrame`), a header, menu, side panel or
 * footer wherever it stands, unless it holds the page's content a reader
 * sees (`holdsShownContent`), as a header that holds the page's heading
 * does; a side panel (`isSidePanel`) only where it holds the page's own
 * heading, a shown `<h1>` that names the page by `title` (`namesThePage`),
 * never without a title, so that a rail of related stories, each an
 * `<article>` or under an `<h1>` of its own, stays frame.
 * Text runs on across inline markup and is set apart where an element
 * sets words apart (`setsWordsApart`), as a reader reads it, an option with a
 * label read as its label (`shownLabelOf`), its white space collapsed, so that a word split by markup, as `<b>l</b>antern`, stays one.
 * Measured on 3,982 pages a browser read, reading the frame's parts as
 * `showsOnlyItsFrame` does, with those inside a section counted, made the
 * warning that reads this fire on 22 more, mostly for related stories, side
 * menus and footers kept inside an article or the main region. Walked
 * without recursion, as `descendantsOf` walks.
 */
const textOutsideFrame = (
  root: Element,
  unseenByReader: (node: Node) => boolean,
  title: string | undefined
): string => {
  if (!isSeenBy(root, unseenByReader)) return ""
  const isPageHeading = (part: Element) =>
    title !== undefined && part.localName === "h1" && namesThePage(title, shownTextOf(part, unseenByReader))
  const isFrameOfPage = (node: Node): boolean =>
    isElement(node) && isPageFrame(node) &&
    !(isSidePanel(node)
      ? holdsShownContent(node, unseenByReader, isPageHeading)
      : holdsShownContent(node, unseenByReader))
  const pieces: Array<string> = []
  // Nodes still to read, and the space owed where an element that sets words apart ends.
  const pending: Array<Node | " "> = childrenOf(root).toReversed()
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (next === " ") {
      pieces.push(next)
      continue
    }
    if (unseenByReader(next) || isFrameOfPage(next)) continue
    const label = shownLabelOf(next)
    if (label !== undefined) pieces.push(" ", label, " ")
    else if (isText(next)) pieces.push(next.data)
    else if (isElement(next)) {
      if (setsWordsApart(next)) {
        pieces.push(" ")
        pending.push(" ")
      }
      // One at a time: spread into one call, a long list of children overflows the stack.
      for (const child of childrenOf(next).toReversed()) pending.push(child)
    }
  }
  return collapseWhiteSpace(pieces.join(""))
}

/** The text a reader sees under `body` outside the page's frame, read as `textOutsideFrame` reads it. */
export const textBesideFrameOf = (
  body: Element,
  unseenByReader: (node: Node) => boolean,
  title: string | undefined
): string => textOutsideFrame(body, unseenByReader, title)

/**
 * Whether an inline style hides an element, read as the style finally gives
 * it (`inlineValueOf`): its `display` is `none` or its `visibility` is
 * `hidden`.
 */
export const isHiddenByStyle = (element: Element): boolean =>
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
  /** What stands under the page's own heading outside its main regions (`underHeadingOf`). */
  readonly underHeading: UnderHeading
}

/** What stands under the page's own heading outside its main regions (`underHeadingOf`). */
interface UnderHeading {
  /**
   * Whether an element outside the main regions stands under the heading:
   * before the end of the main region, or, where a main region holds the
   * heading (`afterMain`), after the end of the main regions.
   */
  readonly holds: (element: Element) => boolean
  /**
   * The items of a listing that stands so that are the heading's own, in
   * the page's order: read batch by batch, a batch being the items of one
   * parent, up to the first batch that another heading a reader sees stands
   * before, between the previous batch's last item, or the heading for the
   * first, and its own first item, inside no item, as one over a box of
   * recommendations or a section of its own would, however far from them
   * and however its cards are wrapped or joined to the heading's. A heading
   * among the items of one batch, as a block of topics between the cards of
   * one stack, ends nothing. After the main regions (`afterMain`), only a
   * heading that names the items related or recommended counts, and only
   * one of the listing's part of the page, in no part apart from it, as a
   * side panel, nor, unless it names them so, in an element apart from it
   * that holds a form's fields or buttons, as a sort form or a toolbar: the
   * last before the first item keeps the listing out, and one between two
   * items ends it there, so that results under a heading of their own, or in
   * groups each under one, are read whole.
   */
  readonly ownItems: (items: ReadonlyArray<Element>) => ReadonlyArray<Element>
  /**
   * Whether what it holds stands after the end of the main regions, one of
   * which holds the heading and the content under it: a listing there is
   * the page's own only by a sign beside it, page links or a count of
   * results that stands there too (`OwnListingPage.signsBeside`), since the
   * page's address and its markup speak of the content the main region
   * holds, and no card of a listing's template is read there (`listingsIn`).
   */
  readonly afterMain?: true
}

/** Nothing stands under a heading the page does not show (`underHeadingOf`). */
const underNoHeading: UnderHeading = { holds: () => false, ownItems: () => [] }

/**
 * Whether an element outside the page's main regions, `mains`, stands under
 * its own heading, where its listings are read too: after that heading and
 * before the end of the last main region the browser drew after it
 * (`drawing`, where that is known), in no dialog, in the page's order. The
 * heading is the page's own as `pageHeadingOf` reads it, by the page's
 * title (`titlesOf`), of what a reader sees and the browser drew, its text
 * included, where it stands outside every main region, the page's frame
 * (`frameParts`), its navigation (`isNavigation`), its footer, by its tag
 * or its role, and its dialogs. A page that shows its heading above a panel
 * of cards and keeps only a guide below them in its `<main>` marks a part of
 * its content, and the cards under its heading are as much the page's own as
 * the guide, while a column beside the main region, after it, as a rail of
 * markets, is not. No element is so where no such heading stands. A
 * listing's items that stand so are the heading's own only up to where
 * another heading a reader sees, by the same reading, stands before a batch
 * of them (`UnderHeading.ownItems`).
 *
 * A page whose main region holds that heading holds its content there, but
 * can give its products, results or jobs after that region, as a store's
 * heading and introduction in a `<main>` above a grid outside it: what
 * stands after the end of the last main region the browser drew is read
 * too, every item of a listing there the heading's own, and such a listing
 * the page's own only by a sign beside it (`UnderHeading.afterMain`).
 */
const underHeadingOf = (
  document: Document,
  mains: ReadonlyArray<Element>,
  frameParts: ReadonlyArray<Element>,
  drawing: CopyDrawing | undefined
): UnderHeading => {
  const title = collapseWhiteSpace(titlesOf(document)[0]?.textContent ?? "")
  if (title === "") return underNoHeading
  const undrawn = (node: Node) => isHidden(node) || (isElement(node) && drawing?.undrawn(node) === true)
  const dataOf = drawing === undefined ? undefined : drawnTextOf(drawing)
  const heading = pageHeadingOf(document, title, undrawn, dataOf)
  if (
    heading === undefined || frameParts.some((part) => part.contains(heading)) ||
    heading.closest(`footer, [role~="contentinfo" i]`) !== null || hasAncestor(heading, isNavigation)
  ) {
    return underNoHeading
  }
  // Read in one snapshot of the page as it now stands: an element marking makes later, as a span around a dialog's
  // text, is in none of it, and stands where its parent does.
  const order = new Map([...document.querySelectorAll("*")].map((element, index) => [element, index]))
  // Each other heading a reader sees, where it stands, between `from` and `to`; one inside the page's is its own.
  const headingsBetween = (from: number, to: number) =>
    [...document.querySelectorAll("h1, h2, h3, h4, h5, h6, [role~=heading i]")].flatMap((other) => {
      const at = order.get(other)
      const seen = at !== undefined && at > from && at < to && !heading.contains(other) && isSeenBy(other, undrawn) &&
        !hasAncestor(other, isDialog) && shownTextOf(other, undrawn, dataOf) !== ""
      return seen ? [{ other, at }] : []
    })
  if (mains.some((main) => main.contains(heading))) {
    const end = endOfMainRegions(mains, order, drawing, -1)
    if (end < 0) return underNoHeading
    const others = headingsBetween(end, Number.POSITIVE_INFINITY)
    const namesThemRelated = (each: { readonly other: Element }) =>
      namesRelated(shownTextOf(each.other, undrawn, dataOf))
    return {
      holds: (element) => {
        const at = order.get(element)
        return at !== undefined && at > end
      },
      ownItems: (items) => {
        // Only the headings of the listing's part of the page speak of it: not one in a part apart from it, as a
        // side panel's or a bar of sort links', nor one in an element apart from it that holds a form's fields or
        // buttons, as a sort form's or a toolbar's, unless it names the items related or recommended, as one beside a
        // `See all` button does.
        const holder = innermostHolderOf(items)
        const ofListing = holder === undefined ?
          [] :
          others.filter((each) =>
            !hasAncestor(
              each.other,
              (around) =>
                !around.contains(holder) && (isSection(around) || (holdsControl(around) && !namesThemRelated(each)))
            )
          )
        const placed = items
          .flatMap((item) => {
            const at = order.get(item)
            return at === undefined ? [] : [{ item, at }]
          })
          .toSorted((one, another) => one.at - another.at)
        const inItem = (other: Element) => placed.some(({ item }) => item.contains(other))
        // The last such heading before the first item, whatever stands between them, keeps the listing out where it
        // names it related or recommended; between two items, one that does ends it there, as a recommended row of
        // the same design after the results.
        const [first] = placed
        const above = first === undefined ? undefined : ofListing.findLast((each) => each.at < first.at)
        if (above !== undefined && namesThemRelated(above)) return []
        const own: Array<Element> = []
        for (const [index, { item, at }] of placed.entries()) {
          const previous = placed[index - 1]
          const ends = previous !== undefined &&
            ofListing.some((each) =>
              each.at > previous.at && each.at < at && !inItem(each.other) && namesThemRelated(each)
            )
          if (ends) break
          own.push(item)
        }
        return own
      },
      afterMain: true
    }
  }
  const from = order.get(heading) ?? Number.POSITIVE_INFINITY
  const end = endOfMainRegions(mains, order, drawing, from)
  const others = headingsBetween(from, end)
  return {
    holds: (element) => {
      const at = order.get(element)
      return at !== undefined && at > from && at < end
    },
    ownItems: (items) => ownBatchesOf(items, order, others, from)
  }
}

/**
 * Of `items`, in the page's `order`, those up to the first batch, a batch
 * being the items of one parent, that one of `others`, the headings a reader
 * sees, stands before, inside no item, between the previous batch's last
 * item, or `from` for the first, and its own first item (`UnderHeading.ownItems`).
 */
const ownBatchesOf = (
  items: ReadonlyArray<Element>,
  order: ReadonlyMap<Element, number>,
  others: ReadonlyArray<{ readonly other: Element; readonly at: number }>,
  from: number
): ReadonlyArray<Element> => {
  const placed = items
    .flatMap((item) => {
      const at = order.get(item)
      return at === undefined ? [] : [{ item, at }]
    })
    .toSorted((one, another) => one.at - another.at)
  const inItem = (other: Element) => placed.some(({ item }) => item.contains(other))
  const own: Array<Element> = []
  for (const [index, { item, at }] of placed.entries()) {
    const previous = placed[index - 1]
    const after = previous?.at ?? from
    const opensBatch = previous === undefined || previous.item.parentElement !== item.parentElement
    if (opensBatch && others.some((each) => each.at > after && each.at < at && !inItem(each.other))) break
    own.push(item)
  }
  return own
}

/**
 * Where the last of `mains` the browser drew (`drawing`, where that is
 * known), in no dialog, that starts after `from` in the page's `order`,
 * ends: the place of its last element; -1 where none is so.
 */
const endOfMainRegions = (
  mains: ReadonlyArray<Element>,
  order: ReadonlyMap<Element, number>,
  drawing: CopyDrawing | undefined,
  from: number
): number => {
  let end = -1
  for (const main of mains) {
    if (drawing?.undrawn(main) === true || hasAncestor(main, isDialog) || (order.get(main) ?? -1) <= from) continue
    // One at a time: spread into one call, a long list of elements overflows the stack.
    for (const element of [main, ...main.querySelectorAll("*")]) end = Math.max(end, order.get(element) ?? -1)
  }
  return end
}

/**
 * Marks the text of every dialog a reader sees in `document` with
 * `dialogTextMark`, the text of the page's footer (`isPageFooter`) with
 * `footerTextMark`, every element of its frame (`framePartsOf`) with
 * `frameMark`, every element outside its main regions (`mainRegionsOf`) and
 * around none of them with `outsideMainMark`, and the text each such `<div>`
 * holds itself with `frameTextMark` or `outsideMainTextMark`
 * (`markElements`), each read as the page is now, which shows `pageLength`
 * characters of text (`partLengthOf`). The main regions alone judge the
 * pick; the page's listings are read beside them too under its own heading,
 * as what the browser drew shows it where that is known (`drawing`): where
 * it stands outside them, and, where one holds it, after them
 * (`underHeadingOf`), unless `readsUnderHeading` is false.
 */
const markParts = (
  document: Document,
  pageLength: number,
  drawing: CopyDrawing | undefined,
  readsUnderHeading: boolean
): Parts => {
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
  if (mains.length === 0) return { hasMain: false, frameLength, underHeading: underNoHeading }
  const underHeading = readsUnderHeading ? underHeadingOf(document, mains, parts, drawing) : underNoHeading
  const outside = elements.filter((element) => !mains.some((main) => main.contains(element) || element.contains(main)))
  markElements(document, outside, outsideMainMark, outsideMainTextMark)
  return { hasMain: true, frameLength, underHeading }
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
 * marked, each text node counted once by its own length (`sharesIn`); then
 * puts each such span's text back in its place, and takes the marks off.
 */
const sharesOf = (content: Element): Shares => {
  const shares = sharesIn(content)
  for (const mark of [frameMark, outsideMainMark]) {
    for (const element of [content, ...content.querySelectorAll(`[${mark}]`)]) element.removeAttribute(mark)
  }
  for (const span of content.querySelectorAll(textMarks.map((mark) => `[${mark}]`).join(", "))) {
    span.replaceWith(...childrenOf(span))
  }
  return shares
}

/** Where the text of `content` came from, as `sharesOf` reads it, its marks left in place. */
const sharesIn = (content: Element): Shares => {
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
 * Whether a main content that shows `length` characters, of a page that
 * shows `pageLength`, is long enough to be taken: at least
 * `leastMainContentCharacters`, or `leastMainContentShare` of the page.
 */
const isLongEnough = (length: number, pageLength: number): boolean =>
  length >= leastMainContentCharacters || length >= leastMainContentShare * pageLength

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
 * Whether an item of `items`, a listing's, holds the page's own content
 * rather than being one of them: whether it holds a main region, or an
 * `<h1>` that shows text, by `lengthOf`, when its first title link does not
 * sit where those of at least half the other items do (`titlePlaceOf`, read
 * once for each item into `places`). A post of a feed opens as the other
 * posts do, with its title's link, so the `<h1>`s its author wrote below it
 * name no page, while a layout that puts the article beside its other parts
 * in alike blocks opens the article's block otherwise than the others, with
 * its heading, a link to its section or its permalink.
 */
const holdsPageHeading = (
  item: Element,
  items: ReadonlyArray<Element>,
  places: ReadonlyMap<Element, string | undefined>,
  lengthOf: (element: Element) => number
): boolean => {
  if ([item, ...item.querySelectorAll("*")].some(isMainRegion)) return true
  if (![item, ...item.querySelectorAll("h1")].some((part) => part.localName === "h1" && lengthOf(part) > 0)) {
    return false
  }
  const place = places.get(item)
  if (place === undefined) return true
  const others = items.filter((other) => other !== item)
  return others.filter((other) => places.get(other) === place).length * 2 < others.length
}

/** The listings of a page, how it shows each of its elements (`Shown`), and how much text the page shows. */
interface PageListings {
  readonly listings: ReadonlyArray<Listing>
  readonly shown: Shown
  readonly pageLength: number
  /** The largest listing that is not the site's navigation, if any (`LargestListing`). */
  readonly largest?: LargestListing
  /**
   * The page's own listings (`OwnLargestListing`), from the largest down
   * (`ownListingsOf`): those a sign of the page makes its own, and those that
   * may be the board of an item the page opens; the first of them that is so
   * beside the pick, and of which the pick holds no part, follows it
   * (`isOwnBeside`).
   */
  readonly owns?: ReadonlyArray<OwnLargestListing>
  /**
   * The page's own listings (`owns`) among `listings` that show too little
   * text to be among them otherwise (`leastPickLength`): a part of one in the
   * pick is no listed part to the rules that read only the others.
   */
  readonly shortOwns?: ReadonlySet<Listing>
  /** What the browser drew of the page, where it is known (`CopyDrawing`). */
  readonly drawing?: CopyDrawing
  /** The heading of each listing that is not the site's navigation and has one (`headingBefore`). */
  readonly headings?: ReadonlyMap<Listing, Element>
  /** The page's own listings read under its heading outside its main regions (`underHeadingOf`). */
  readonly underHeading?: ReadonlySet<Listing>
  /** The other cards of the listings' templates that the page shows as its content (`cardsOf`). */
  readonly cards?: TemplateCards
}

/**
 * A card of a listing's template that is none of its items (`cardsOf`): the
 * card; its slot, the outermost element around it that holds no other card
 * nor a listed item, nor a heading of its own (`slotOf`), as a list item that
 * holds a sponsored product's card and its label, which the page shows with
 * the card; its place in the
 * page's order; and the heading it stands under, where one is
 * (`headingBefore`), with its place.
 */
interface TemplateCard {
  readonly card: Element
  readonly slot: Element
  readonly at: PagePlace
  readonly heading?: { readonly element: Element; readonly at: PagePlace }
  /**
   * The label of the box a card of another design stands in, as `Book a
   * pitch` above a box of reservation cards between a ranked list's entries
   * (`boxLabelOf`), given as a heading above the first of the box's cards
   * placed, where it is a label to give and the main content does not keep
   * the part it stands in (`cardsToAdd`).
   */
  readonly label?: BoxLabel
}

/**
 * The label of a box of cards of another design (`boxLabelOf`): its text, its
 * rank as a heading, the box, the part of the box it stands in, marked with
 * `key` (`boxLabelMark`), whether it is given as a heading, which a line
 * beside more than one action, or beside actions whose text is longer than
 * its own, or a paragraph's, is not, and whether the box's first line names
 * its cards related or recommended (`related`), which keeps them out
 * whether or not the line is a label to give.
 */
interface BoxLabel {
  readonly text: string
  readonly rank: number
  readonly box: Element
  readonly part: Element
  readonly key: string
  readonly given: boolean
  readonly related: boolean
}

/**
 * Where a part of the page stands in its order, among the elements a reader
 * sees: where it starts, and where the last element inside it stands.
 */
interface PagePlace {
  readonly start: number
  readonly end: number
}

/**
 * The cards of the page's listings' templates (`cardsOf`): each card once,
 * in the page's order; by each listing that has some, the indexes of its
 * cards among them and the places of its items in the page's order; and the
 * place in the page's order of each element a reader sees (`PagePlace`),
 * so that a card is given after what the main content holds that the page
 * shows before it; the title links of those cards and of the items of the
 * page's listings that are not its navigation (`titleLinkOf`); the names
 * those links give, without white space, by the story each leads to, the
 * stories a card's copy can hold that another card or the main content gives
 * too; and the story a link leads to (`storyOf`): where it leads
 * (`destinationOf`), by the address its story is known by (`storiesOf`).
 */
interface TemplateCards {
  readonly cards: ReadonlyArray<TemplateCard>
  readonly places: ReadonlyMap<Element, PagePlace>
  readonly titleLinks: ReadonlyArray<Element>
  readonly names: ReadonlyMap<string, ReadonlySet<string>>
  readonly storyOf: (href: string | null | undefined) => string | undefined
  readonly ofListing: ReadonlyMap<
    Listing,
    { readonly cards: ReadonlyArray<number>; readonly items: ReadonlyArray<PagePlace> }
  >
}

/**
 * Of a page's listings that are not mostly the site's navigation
 * (`isNavigationListing`), the one whose items show the most text, and how
 * much its items that the browser drew show, read before Readability
 * rearranges the page.
 */
interface LargestListing {
  readonly listing: Listing
  readonly length: number
  /**
   * What each `<h1>` a reader sees outside the listing's container says,
   * one of which is the page's own heading where one names the page
   * (`namesThePage`), read before Readability takes any out.
   */
  readonly headingsOutside: ReadonlyArray<string>
}

/**
 * The largest of a page's listings that is its own (`ownListingSign`), as a
 * board's cards beside the one job it opens, short ones among them, with
 * why, and the titles of its items that a heading of the item opened would
 * give (`OpenedItemTitles`): it follows the pick whatever either's length
 * (`listingAfterPick`), where the page shows a sign of a board, or where
 * the pick holds such a heading (`isOwnBeside`).
 */
interface OwnLargestListing extends LargestListing {
  readonly by: "page" | "openedItem"
  readonly titles: OpenedItemTitles
}

// Roles of a site's menus beside those of its frame (`frameRoles`): a menu
// bar, a documentation site's tree of pages, a row of tabs.
const menuRoles: ReadonlySet<string> = new Set(["menu", "menubar", "tree", "tablist"])

/** Whether an element is part of the page's frame (`isFrame`) or a menu (`menuRoles`). */
const isFrameOrMenu = (element: Element): boolean => isFrame(element) || hasRoleIn(element, menuRoles)

// The roles of a site's navigation, a `<nav>`'s among them, and of its menus.
const navigationRoles: ReadonlySet<string> = new Set(["navigation", ...menuRoles])

/**
 * Whether an element is a `<nav>` or has a navigation's or a menu's role
 * (`navigationRoles`): unlike a `<header>`, a `<footer>` or an `<aside>`,
 * which a listed card can hold as its own, or be, navigation inside an item
 * is the site's.
 */
const isNavigation = (element: Element): boolean => element.localName === "nav" || hasRoleIn(element, navigationRoles)

/** The navigation parts (`isNavigation`) that an element is, stands inside or holds. */
const navigationsInOrAround = (element: Element): ReadonlyArray<Element> => {
  const around: Array<Element> = []
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    if (isNavigation(node)) around.push(node)
  }
  return [...around, ...[...element.querySelectorAll("nav, [role]")].filter(isNavigation)]
}

/**
 * Whether each link of `navigation` leads to the page's own path, at
 * `page.pageUrl`, read against `page.base`: its sort, filter or page links,
 * other queries of the same address, as against a menu of departments or a
 * cart, whose links lead to other paths.
 */
const leadsToOwnPath = (navigation: Element, page: { readonly pageUrl: URL; readonly base: URL }): boolean =>
  [...navigation.querySelectorAll("a[href]")].every((link) => {
    const url = URL.parse(link.getAttribute("href")?.trim() ?? "", page.base)
    return url !== null && url.origin === page.pageUrl.origin && url.pathname === page.pageUrl.pathname
  })

/** The text the outermost navigation parts inside `item` show (`isNavigation`), by `lengthOf`. */
const navigationLengthIn = (item: Element, lengthOf: (element: Element) => number): number =>
  [...item.querySelectorAll("nav, [role]")].filter((element) =>
    isNavigation(element) && !hasAncestorWithin(element, item)
  )
    .reduce((sum, element) => sum + lengthOf(element), 0)

/** Whether an element between `element` and `root`, `root` left out, is navigation (`isNavigation`). */
const hasAncestorWithin = (element: Element, root: Element): boolean => {
  for (let node = element.parentElement; node !== null && node !== root; node = node.parentElement) {
    if (isNavigation(node)) return true
  }
  return false
}

// A menu's entry, or a place's name in a list of places, mostly its link's
// text, shows at most this many characters: a heuristic, which a product's or
// a story's card shows more than as a rule, with its price, its description
// or its date; a card of a short name and a price falls under it, and is told
// apart by its picture beside text of its own (`isShortEntry`).
const longestShortEntry = 40

/**
 * Whether `item`, of `length` characters by `lengthOf`, is a short entry, as
 * a menu's, a table of contents' or a list of towns' are: no longer than
 * `longestShortEntry` and mostly the text of its links, but for an item
 * that holds a picture and shows text outside its links, as a compact
 * product's card, a photo, a short name's link and a price, does; a menu's
 * entry shows its links alone, an icon or an image of its name among them.
 */
const isShortEntry = (item: Element, length: number, lengthOf: (element: Element) => number): boolean => {
  if (length > longestShortEntry) return false
  const linkLength = linkLengthOf(item, lengthOf)
  return linkLength * 2 > length && (linkLength >= length || item.querySelector("img, picture") === null)
}

/** The text the outermost links of `element` show, `element` among them when it is one, by `lengthOf`. */
const linkLengthOf = (element: Element, lengthOf: (element: Element) => number): number =>
  [element, ...element.querySelectorAll("a[href]")]
    .filter((link) => link.matches("a[href]") && link.parentElement?.closest("a[href]") === null)
    .reduce((sum, link) => sum + lengthOf(link), 0)

/**
 * Whether a listing is mostly a site's navigation rather than content, by
 * `lengthOf`: more than half of the text its items show stands in the
 * page's frame or a menu at any depth (`isFrameOrMenu`), where `listingsIn`
 * leaves out only the listings of the frame's outermost parts, so that a
 * menu inside a section is found, or inside navigation an item holds
 * (`navigationLengthIn`), as a list of entries each wrapped in a `<nav>`; or
 * more than half of its items are short entries (`isShortEntry`).
 */
const isNavigationListing = (listing: Listing, lengthOf: (element: Element) => number): boolean => {
  let length = 0
  let framed = 0
  let shortEntries = 0
  for (const item of listing.items) {
    const itemLength = lengthOf(item)
    length += itemLength
    framed += isFrameOrMenu(item) || hasAncestor(item, isFrameOrMenu)
      ? itemLength
      : navigationLengthIn(item, lengthOf)
    if (isShortEntry(item, itemLength, lengthOf)) shortEntries += 1
  }
  return framed * 2 > length || shortEntries * 2 > listing.items.length
}

/**
 * Of `listings`, those that are not the site's navigation, from the one
 * whose items show the most text, by `lengthOf`, down, the first of equals
 * first: not mostly navigation
 * themselves (`isNavigationListing`), nor showing more than half of their
 * items' text inside items of a listing of `found`, every listing the page
 * holds, short ones among them, that is: a table of contents' sections, each
 * holding its short list of pages, are part of it, while a list of stories,
 * each with a small menu of its topics, is not. So a larger menu beside a
 * listing is passed over for that listing, and nothing of a menu is given
 * (`LargestListing`). Where what the browser drew is
 * known (`drawing`), every length is of what it drew (`drawnLengthsOf`), so
 * that a copy for narrow screens that a stylesheet hides is passed over, a
 * listing of which it hides a part, whole items or text inside them, counts
 * for what it shows, and an entry that shows only its links is short though
 * hidden text stands beside them.
 */
const rankedOf = (
  listings: ReadonlyArray<Listing>,
  found: ReadonlyArray<Listing>,
  shownLengthOf: (element: Element) => number,
  drawing: CopyDrawing | undefined
): ReadonlyArray<Omit<LargestListing, "headingsOutside">> => {
  const lengthOf = drawing === undefined ? shownLengthOf : drawnLengthsOf(shownLengthOf, drawing)
  const navigation = new Set(found.filter((listing) => isNavigationListing(listing, lengthOf)))
  const navigationItems = new Set([...navigation].flatMap((listing) => listing.items))
  const inNavigation = (element: Element): boolean =>
    navigationItems.has(element) || hasAncestor(element, (around) => navigationItems.has(around))
  // The text of the site's navigation each element holds, by the outermost items of its listings, read in one walk
  // up from each.
  const held = new Map<Element, number>()
  for (const item of navigationItems) {
    if (hasAncestor(item, (around) => navigationItems.has(around))) continue
    const length = lengthOf(item)
    for (let node = item.parentElement; node !== null; node = node.parentElement) {
      held.set(node, (held.get(node) ?? 0) + length)
    }
  }
  const navigationLengthOf = (item: Element): number => inNavigation(item) ? lengthOf(item) : held.get(item) ?? 0
  return listings
    .filter((listing) => !navigation.has(listing))
    .map((listing) => ({
      listing,
      length: listing.items.reduce((sum, item) => sum + lengthOf(item), 0),
      navigationLength: listing.items.reduce((sum, item) => sum + navigationLengthOf(item), 0)
    }))
    .filter(({ length, navigationLength }) => length > 0 && navigationLength * 2 <= length)
    .toSorted((one, other) => other.length - one.length)
    .map(({ listing, length }) => ({ listing, length }))
}

/**
 * What a browser drew of a copy of the page that `markPlaces` marked, read
 * by the place of each of its elements in the page (`drawingByPlaces`).
 */
export interface CopyDrawing {
  /** Whether it drew nothing of an element, or of one around it (`isUndrawnIn`). */
  readonly undrawn: (element: Element) => boolean
  /**
   * The runs of the text right inside an element, as the browser walked
   * them, where it left some of that text undrawn (`DrawnParts.undrawnText`),
   * as a `visibility: hidden` element's own text beside a visible child.
   */
  readonly runsOf: (element: Element) => ReadonlyArray<Run> | undefined
}

/**
 * The text each element shows, by `lengthOf`, but for what the browser drew
 * nothing of, as `drawing` says: the elements it drew nothing of, the
 * element itself or any inside it, as a description a stylesheet hides
 * inside a card it draws, and the runs of text it left undrawn inside an
 * element it drew. What it left out of an element is read once, from what
 * it left out of each element inside it, so that the lengths of a listing,
 * its items and the elements around them take one walk of each, not one
 * for each element asked about: on a search page of 15,000 elements, that
 * walk again and again took about a tenth of the search. The page must not
 * change while it is read, as for `lengthOf`.
 */
const drawnLengthsOf = (
  lengthOf: (element: Element) => number,
  drawing: CopyDrawing
): (element: Element) => number => {
  const hidden = new Map<Element, number>()
  const hiddenIn = (root: Element): number => {
    const known = hidden.get(root)
    if (known !== undefined) return known
    const length =
      (drawing.runsOf(root) ?? []).reduce((sum, run) => run.drawn ? sum : sum + run.text.trim().length, 0) +
      [...root.children].reduce((sum, child) => sum + (drawing.undrawn(child) ? lengthOf(child) : hiddenIn(child)), 0)
    hidden.set(root, length)
    return length
  }
  return (element) => drawing.undrawn(element) ? 0 : Math.max(0, lengthOf(element) - hiddenIn(element))
}

/**
 * Takes out of `root` what the browser drew nothing of inside it, as
 * `drawing` says: the outermost elements it drew nothing of, and the runs
 * of text it left undrawn right inside an element it drew, each where it
 * stands (`undrawnRunsIn`); runs that no longer spell that element's text,
 * as where reading it ready changed it, are left.
 */
const leaveOutUndrawn = (root: Element, drawing: CopyDrawing): void => {
  for (const part of undrawnIn(root, drawing.undrawn)) part.remove()
  for (const element of [root, ...root.querySelectorAll("*")]) {
    const runs = drawing.runsOf(element)
    const placed = runs === undefined ? undefined : undrawnRunsIn(element, runs)
    if (placed !== undefined) cutRuns(placed)
  }
}

/** Cuts each of `placed` out of its text, and a text left with nothing that shows (`undrawnRunsIn`). */
const cutRuns = (placed: ReadonlyArray<UndrawnRun>): void => {
  // Each text's runs cut from its end first, so that where the others stand does not move.
  const found = placed.toSorted((one, other) => other.at - one.at)
  for (const { text, at, length } of found) text.data = text.data.slice(0, at) + text.data.slice(at + length)
  for (const { text } of found) if (text.parentNode !== null && text.data.trim() === "") text.remove()
}

/** The outermost elements inside `root` that the browser drew nothing of (`undrawn`), in the page's order. */
const undrawnIn = (root: Element, undrawn: (element: Element) => boolean): ReadonlyArray<Element> =>
  [...root.children].flatMap((child) => undrawn(child) ? [child] : undrawnIn(child, undrawn))

/**
 * Whether a listing stands outside the page's main regions, as `markParts`
 * marked them, by its items, not its container: two lists of cards outside
 * them widen into a container that can hold a main region too.
 */
const isOutsideMain = (listing: Listing): boolean =>
  listing.items.every((item) => item.closest(`[${outsideMainMark}]`) !== null)

/**
 * Takes the marks of text outside the main regions off `root`, the copy
 * made ready of a listing read under the page's own heading outside them
 * (`PageListings.underHeading`), that follows the pick
 * (`listingAfterPick`): its items are the page's content, so the main
 * content they follow the pick in is not mostly outside its main regions
 * (`isMostlyAside`) for them. A pick drawn from such a listing, or mostly
 * outside the main regions, keeps them, and gives the whole page as before.
 */
const unmarkOutsideMain = (root: Element): void => {
  for (const element of [root, ...root.querySelectorAll(`[${outsideMainMark}], [${outsideMainTextMark}]`)]) {
    element.removeAttribute(outsideMainMark)
    element.removeAttribute(outsideMainTextMark)
  }
}

/**
 * The listings of the page (`listingsOf`), as it shows them, but those in
 * its frame, footer, dialogs or outside the main regions it marks, as
 * `markParts` marked them, unless they stand under the page's own heading
 * before the end of its main region, each item so, and are its own, with no
 * other heading a reader sees before their batch, or, where a main region
 * holds that heading, after the end of the main regions (`page.underHeading`,
 * `underHeadingOf`):
 * a menu is a list of links too, and no listing a reader came to the page
 * for. A listing read so is kept only as one of the page's own
 * (`ownListingsOf`), after the main regions only by a sign beside it
 * (`UnderHeading.afterMain`), and after its own listings inside the main
 * regions, so that it never takes the place of one the page gives already,
 * and is known
 * (`PageListings.underHeading`). The page's body can be one, as a feed whose
 * posts are its children. An item that holds the page's own content
 * (`holdsPageHeading`) is none of a listing's items. A listing whose items
 * together show no more than the text a pick needs to be taken for the main
 * content, of a page that shows `pageLength` characters
 * (`leastMainContentCharacters`, `leastMainContentShare`), is left out too:
 * a pick mostly from some of its items that show less than half of them
 * shows less than that, and gives the whole page, which holds the listing,
 * and marking and copying the many such lists a page holds, as an article
 * whose every paragraph holds a link, costs memory for nothing. With them,
 * the largest that is not the site's navigation, nor what the browser drew
 * nothing of (`drawing`, `rankedOf`), and what the page's headings outside
 * it say (`LargestListing.headingsOutside`).
 *
 * With them too, the page's own listings among every listing found, short
 * ones among them (`ownListingsOf`), as a board's cards beside the one job
 * it opens, each a listing however little text its items show; never on a
 * page whose markup declares its content one work of its own (`declared`),
 * whatever else it declares. `pageUrl` is the page's own address, and
 * `base` the one its links are read against.
 */
const listingsIn = (
  document: Document,
  pageLength: number,
  drawing: CopyDrawing | undefined,
  page: {
    readonly pageUrl: URL
    readonly base: URL
    readonly declared: DeclaredContent
    readonly underHeading: UnderHeading
    // Whether cards are left out of this search, as where a browser drew the page and what it drew is still to be
    // read (`mainContentOf`'s `addsCards`).
    readonly addsCards?: boolean
  }
): PageListings => {
  const body = document.querySelector("body") ?? document.documentElement
  const lengths = shownLengthsOf(body)
  const lengthOf = (element: Element): number => lengths.get(element) ?? 0
  const leastPickLength = Math.min(leastMainContentCharacters, leastMainContentShare * pageLength)
  const elements = [body, ...body.querySelectorAll("*")].filter((element) =>
    lengthOf(element) > 0 &&
    element.closest(`[${frameMark}], footer, [role~="contentinfo" i]`) === null &&
    (element.closest(`[${outsideMainMark}]`) === null || page.underHeading.holds(element)) &&
    !hasAncestor(element, isDialog)
  )
  const shown = {
    lengthOf,
    isShown: (element: Element) => lengths.has(element),
    ...(drawing === undefined ? {} : {
      drawnLengthOf: drawnLengthsOf(lengthOf, drawing),
      isDrawn: (element: Element) => !drawing.undrawn(element)
    })
  }
  const found = listingsOf(elements, shown).flatMap(({ container, items }): ReadonlyArray<Listing> => {
    const places = new Map(items.map((item) => [item, titlePlaceOf(item, shown)]))
    // An item outside the main regions is one only under the page's heading, as each element is: a container that
    // holds a main region takes its children for items whatever stands where.
    const listing = {
      container,
      items: items.filter((item) =>
        !holdsPageHeading(item, items, places, lengthOf) &&
        (item.closest(`[${outsideMainMark}]`) === null || page.underHeading.holds(item))
      )
    }
    if (!isOutsideMain(listing)) return [listing]
    const own = page.underHeading.ownItems(listing.items)
    return own.length === 0 ? [] : [{ container, items: own }]
  })
  // A listing read under the page's heading outside its main regions is the page's only as one of its own, and comes
  // after the page's own listings inside them; it is none of the others.
  const outside = new Set(found.filter(isOutsideMain))
  // Where a sign beside a listing after the main regions may stand: after them too, neither in nor around the page's
  // footer, by its tag, its role, or its class or id where it is a footer's size (`footerTextMark`), its banner, nor
  // a dialog; page links though in navigation, as a board's are, but a count in or around navigation only where each
  // link of that navigation leads to the page's own path, as its sort links do, and not where it leads elsewhere, as
  // a menu of departments or a cart does, whose count is of another part of the site's things.
  const apart = `footer, [role~="contentinfo" i], [${footerTextMark}], [role~="banner" i], dialog, ` +
    `[role~="dialog" i], [role~="alertdialog" i]`
  const isAfterMain = (element: Element, sign: BesideSign) =>
    element.closest(`[${outsideMainMark}]`) !== null && page.underHeading.holds(element) &&
    element.closest(apart) === null && element.querySelector(apart) === null && !hasAncestor(element, isDialog) &&
    (sign === "pageLinks" || navigationsInOrAround(element).every((navigation) => leadsToOwnPath(navigation, page)))
  const longEnough = found.filter((listing) =>
    !outside.has(listing) && listing.items.reduce((sum, item) => sum + lengthOf(item), 0) > leastPickLength
  )
  const rankedAll = rankedOf(found, found, lengthOf, drawing)
  const ranked = rankedAll.filter(({ listing }) => !outside.has(listing))
  const owns = page.declared.ownWork
    ? []
    : ownListingsOf(
      document,
      [...ranked, ...rankedAll.filter(({ listing }) => outside.has(listing))],
      shown,
      drawing,
      page,
      (listing) => page.underHeading.afterMain === true && outside.has(listing) ? isAfterMain : undefined
    )
  const underHeading = new Set(owns.map((own) => own.listing).filter((listing) => outside.has(listing)))
  const shortOwns = new Set(
    owns.map((own) => own.listing).filter((listing) => !longEnough.includes(listing) && !underHeading.has(listing))
  )
  const listings = [...longEnough, ...shortOwns, ...underHeading]
  const drawn = drawing === undefined ? {} : { drawing }
  // No card of a listing's template is read after the main regions, where only a listing of the page's own is.
  const cardElements = page.underHeading.afterMain === true
    ? elements.filter((element) => element.closest(`[${outsideMainMark}]`) === null)
    : elements
  const cards = cardsOf(listings, body, cardElements, shown, drawing, page.base, page.pageUrl, page.addsCards === false)
  const headings = new Map(listings.flatMap((listing) => {
    const heading = isNavigationListing(listing, lengthOf)
      ? undefined
      : headingBefore(listing, shown.drawnLengthOf ?? lengthOf)
    return heading === undefined ? [] : [[listing, heading] as const]
  }))
  // The largest of the listings kept is the first of them the ranking of every listing found holds.
  const largest = ranked.find((each) => longEnough.includes(each.listing))
  // What each `<h1>` a reader sees outside a listing's container says (`LargestListing.headingsOutside`).
  const headingsOutside = (listing: Listing) =>
    [...body.querySelectorAll("h1")]
      .filter((heading) =>
        lengths.has(heading) && drawing?.undrawn(heading) !== true && !listing.container.contains(heading) &&
        !hasAncestor(heading, isDialog)
      )
      .map((heading) => shownTextOf(heading))
  return {
    listings,
    shown,
    pageLength,
    headings,
    ...(largest === undefined ? {} : { largest: { ...largest, headingsOutside: headingsOutside(largest.listing) } }),
    owns: owns.map((own) => ({ ...own, headingsOutside: headingsOutside(own.listing) })),
    shortOwns,
    underHeading,
    ...(cards === undefined ? {} : { cards }),
    ...drawn
  }
}

/**
 * The other cards of the templates of `listings` (`templateCardsFinder`),
 * and the cards of other designs among or beside their items
 * (`kinCardsFinder`, which refuses a card for its links to more than one
 * page only where what a browser drew is not still to be read,
 * `drawingToCome`), among
 * `elements`, those `listingsIn` reads listings in, that the page shows
 * as its content beside the listings' items (`TemplateCards`): none of a
 * listing that is mostly the site's navigation (`isNavigationListing`), and
 * none that is a short entry (`isShortEntry`), stands in the page's frame, a
 * menu or navigation, or that the browser drew nothing of where that is known
 * (`drawing`), nor one under a heading that names its box's items related or
 * recommended, the last heading before it in its section, of a section the
 * card stands in or that the section names its heading (`aria-labelledby`),
 * read past a section that holds no heading but the cards' and items', as
 * each card, or all of them, in a `<section>` under the box's heading, nor
 * cards that are together mostly navigation; each leading, by its title link
 * read against `base`, to the Site most of its listing's items lead to, so
 * that a partner site's promotion drawn as a story is none, but not to the
 * page itself, at `pageUrl`, as a section's banner, other than to a part of
 * its `body` that a fragment names, percent-decoded, and that shows the
 * link's title, or whose element around it does where it shows no text, as
 * a story's own section or an empty anchor before its headline
 * (`pageLinkedBy`); none that holds a field a reader types
 * into, as a newsletter's sign-up box, where none of the listing's items
 * holds one (`holdsEntryField`); and only where the items and the cards
 * together show more than half of the text of the element that holds them
 * all, as a listing's widening asks (`widenedTo`), so that cards scattered
 * through a page of other content are none. A card's heading, and the
 * heading its box stands under, are read past the cards and items before it
 * that hold no heading of their own, as the cards of a box in one list, each
 * in a wrapper of its own, or under two headings one after the other in one
 * section. Undefined where no listing has a card.
 */
const cardsOf = (
  listings: ReadonlyArray<Listing>,
  body: Element,
  elements: ReadonlyArray<Element>,
  shown: Shown,
  drawing: CopyDrawing | undefined,
  base: URL,
  pageUrl: URL,
  drawingToCome: boolean
): TemplateCards | undefined => {
  const { lengthOf } = shown
  const templateCardsOf = templateCardsFinder(elements, shown)
  const kinCardsOf = kinCardsFinder(elements, shown, drawingToCome)
  // The cards of other designs found among the listings' items (`kinCardsFinder`), which may open a box with a label.
  const kin = new Set<Element>()
  // The parts of the page's `body` fragments name, as `#story-5` its element of that id, by each name as the page
  // gives it: of every element, as an empty anchor that shows nothing.
  const namedParts = new Map<string, Element>()
  for (const element of [body, ...body.querySelectorAll("[id], a[name]")]) {
    for (const name of [element.id, element.localName === "a" ? element.getAttribute("name") ?? "" : ""]) {
      if (name !== "" && !namedParts.has(name)) namedParts.set(name, element)
    }
  }
  const thisPage = pageLinkedBy(pageUrl.href, base, () => false)
  // Whether a card's title link leads to another place than the page itself: to another page, or to a part of the page
  // that shows the link's title, as a story's own section repeats its headline; not to a part that does not, as a box
  // to sign up in that a "Newsletter" link leads to.
  const leadsElsewhere = (card: Element): boolean => {
    const link = titleLinkOf(card, shown)
    const title = link === undefined ? "" : withoutSpaces(linkTitleOf(link))
    const showsTitle = (fragment: string) => {
      const named = namedParts.get(nameOfFragment(fragment))
      // An element that shows no text, as an empty anchor just before a story's headline, names the part around it.
      const part = named !== undefined && withoutSpaces(named.textContent ?? "") === "" ? named.parentElement : named
      return part !== undefined && part !== null && title !== "" &&
        withoutSpaces(part.textContent ?? "").includes(title)
    }
    return pageLinkedBy(link?.getAttribute("href"), base, showsTitle) !== thisPage
  }
  const sites = new Map<Element, string | undefined>()
  const siteOfTitle = (element: Element): string | undefined => {
    if (!sites.has(element)) {
      const href = titleLinkOf(element, shown)?.getAttribute("href")?.trim()
      const url = href === undefined || href === "" ? null : URL.parse(href, base)
      sites.set(element, url === null ? undefined : siteOf(url.hostname))
    }
    return sites.get(element)
  }
  const kept = new Map<Element, boolean>()
  const isKept = (card: Element): boolean => {
    const known = kept.get(card)
    if (known !== undefined) return known
    const keeps = !isShortEntry(card, lengthOf(card), lengthOf) && !isFrameOrMenu(card) &&
      !hasAncestor(card, isFrameOrMenu) && !hasAncestor(card, isNavigation) && drawing?.undrawn(card) !== true &&
      leadsElsewhere(card)
    kept.set(card, keeps)
    return keeps
  }
  // Whether each card holds a field a reader types into, read once however many listings it is a card of.
  const fields = new Map<Element, boolean>()
  const holdsField = (element: Element): boolean => {
    const known = fields.get(element)
    if (known !== undefined) return known
    const holds = holdsEntryField(element)
    fields.set(element, holds)
    return holds
  }
  const found = new Map<Listing, ReadonlyArray<Element>>()
  for (const listing of listings) {
    if (isNavigationListing(listing, lengthOf)) continue
    const counts = new Map<string, number>()
    for (const item of listing.items) {
      const site = siteOfTitle(item)
      if (site !== undefined) countKey(counts, site)
    }
    const site = [...counts].reduce<readonly [string, number] | undefined>(
      (most, each) => most === undefined || each[1] > most[1] ? each : most,
      undefined
    )?.[0]
    const itemsHoldFields = listing.items.some(holdsEntryField)
    const ofTemplate = templateCardsOf(listing)
    const ofOtherDesigns = kinCardsOf(listing).filter((card) =>
      !ofTemplate.some((other) => other.contains(card) || card.contains(other))
    )
    for (const card of ofOtherDesigns) kin.add(card)
    const cards = [...ofTemplate, ...ofOtherDesigns].filter((card) =>
      isKept(card) && siteOfTitle(card) === site && (itemsHoldFields || !holdsField(card))
    )
    if (cards.length > 0) found.set(listing, cards)
  }
  if (found.size === 0) return undefined
  // Each card and item, and each element that holds one, is read past for a card's heading where it holds no heading
  // of its own.
  const parts = new Set([...found].flatMap(([listing, cards]) => [...listing.items, ...cards]))
  // The cards and items, and each element that holds one.
  const holdsParts = new Set<Element>()
  for (const part of parts) {
    for (let node: Element | null = part; node !== null && !holdsParts.has(node); node = node.parentElement) {
      holdsParts.add(node)
    }
  }
  const inPart = (element: Element): boolean => {
    for (let node: Element | null = element; node !== null; node = node.parentElement) if (parts.has(node)) return true
    return false
  }
  const passes = (element: Element): boolean =>
    holdsParts.has(element) &&
    [...element.querySelectorAll("h1, h2, h3, h4, h5, h6")].every((heading) =>
      lengthOf(heading) === 0 || inPart(heading)
    )
  const reader = {
    isShown: (element: Element) => shown.isShown(element) && drawing?.undrawn(element) !== true,
    lengthOf: shown.drawnLengthOf ?? lengthOf,
    textOf: readerTextOf(drawing),
    dataOf: drawing === undefined ? (text: Text) => text.data : drawnTextOf(drawing)
  }
  const places = placesOf(elements)
  const placeOf = (element: Element): PagePlace => places.get(element) ?? { start: -1, end: -1 }
  // The headings a reader sees, in the page's order, for the rank of a box's label (`boxLabelOf`).
  const headingsShown = elements.filter((element) =>
    headingNames.split(", ").includes(element.localName) && reader.isShown(element) && reader.lengthOf(element) > 0
  )
  // The listings' items, and each element that holds one.
  const holdsItems = new Set<Element>()
  for (const item of [...found.keys()].flatMap((listing) => listing.items)) {
    for (let node: Element | null = item; node !== null && !holdsItems.has(node); node = node.parentElement) {
      holdsItems.add(node)
    }
  }
  // The headings a reader sees in each section, outside the cards and items, in the page's order, read once: those
  // inside it, and those it names its heading (`aria-labelledby`), as a section of a box's cards whose heading stands
  // beside it, each marked so.
  const sectionHeadings = new Map<
    Element,
    ReadonlyArray<{ readonly heading: Element; readonly start: number; readonly names: boolean }>
  >()
  // The page's elements by their ids, the first of each, as `aria-labelledby` names them.
  const byId = new Map<string, Element>()
  for (const element of elements) if (element.id !== "" && !byId.has(element.id)) byId.set(element.id, element)
  // Whether a reader sees a heading outside the cards and items.
  const seen = (heading: Element) =>
    placeOf(heading).start >= 0 && reader.isShown(heading) && reader.lengthOf(heading) > 0 && !inPart(heading)
  const sectionHeadingsOf = (section: Element) => {
    const known = sectionHeadings.get(section)
    if (known !== undefined) return known
    const inside = [...section.querySelectorAll(headingNames)].filter(seen)
    const named = (section.getAttribute("aria-labelledby") ?? "").split(/\s+/).flatMap((id) => {
      const heading = byId.get(id)
      return heading !== undefined && heading.matches(headingNames) && !inside.includes(heading) && seen(heading)
        ? [heading]
        : []
    })
    const headings = [
      ...inside.map((heading) => ({ heading, start: placeOf(heading).start, names: false })),
      ...named.map((heading) => ({ heading, start: placeOf(heading).start, names: true }))
    ].toSorted((one, other) => one.start - other.start)
    sectionHeadings.set(section, headings)
    return headings
  }
  // Whether a card stands under a heading that names its box's items related or recommended, or in a box whose label
  // does (`boxLabelOf`): the last heading before
  // it in its section, outside the cards and items, of a rank above each heading the card holds, whatever stands
  // between, as an introduction or a card of another shape; of the headings inside that section, only one of a section
  // the card is inside, not one of a section beside it, as a box's of its own before a topic's cards. A section that
  // holds no such heading, as a `<section>` around each card of a box, or around all of them, is read past to the one
  // around it.
  // The label of the box each card of another design stands in (`boxLabelOf`), read once.
  const labels = new Map<Element, BoxLabel | undefined>()
  // Each box's key, the order its label was first read in, for its mark (`boxLabelMark`).
  const boxKeys = new Map<Element, string>()
  const labelOfBox = (card: Element): BoxLabel | undefined => {
    if (!kin.has(card)) return undefined
    if (!labels.has(card)) {
      const keyOf = (box: Element) => {
        const known = boxKeys.get(box)
        if (known !== undefined) return known
        const key = String(boxKeys.size)
        boxKeys.set(box, key)
        return key
      }
      labels.set(card, boxLabelOf(card, holdsParts, holdsItems, reader, headingsShown, placeOf, keyOf))
    }
    return labels.get(card)
  }
  const related = new Map<Element, boolean>()
  const isRelated = (card: Element): boolean => {
    const known = related.get(card)
    if (known !== undefined) return known
    // A box's label that names its cards related or recommended is as such a heading above them.
    const label = labelOfBox(card)
    if (label?.related === true) {
      related.set(card, true)
      return true
    }
    const rank = Math.min(7, ...[...card.querySelectorAll(headingNames)].map(rankOf))
    const { start } = placeOf(card)
    let section = sectionAround(card)
    while (section.parentElement !== null && sectionHeadingsOf(section).length === 0) section = sectionAround(section)
    let above: Element | undefined
    for (const each of sectionHeadingsOf(section)) {
      if (each.start >= start) break
      if (rankOf(each.heading) < rank && (each.names || sectionAround(each.heading).contains(card))) {
        above = each.heading
      }
    }
    const is = above !== undefined && namesRelated(reader.textOf(above))
    related.set(card, is)
    return is
  }
  // What `isNavigationListing` reads of each card, read once however many listings it is a card of.
  const navigation = new Map<Element, { readonly length: number; readonly framed: number; readonly short: boolean }>()
  const navigationOf = (card: Element) => {
    const known = navigation.get(card)
    if (known !== undefined) return known
    const length = lengthOf(card)
    const read = {
      length,
      framed: isFrameOrMenu(card) || hasAncestor(card, isFrameOrMenu) ? length : navigationLengthIn(card, lengthOf),
      short: isShortEntry(card, length, lengthOf)
    }
    navigation.set(card, read)
    return read
  }
  const order = new Map(elements.map((element, index) => [element, index]))
  const ofListing = new Map<Listing, ReadonlyArray<Element>>()
  for (const [listing, all] of found) {
    const cards = all.filter((card) => !isRelated(card))
    if (cards.length === 0) continue
    const read = cards.map(navigationOf)
    const length = read.reduce((sum, each) => sum + each.length, 0)
    const framed = read.reduce((sum, each) => sum + each.framed, 0)
    if (framed * 2 > length || read.filter((each) => each.short).length * 2 > cards.length) continue
    const holder = innermostHolderOf([...listing.items, ...cards])
    const shownLength = listing.items.reduce((sum, item) => sum + lengthOf(item), length)
    if (holder === undefined || shownLength * 2 <= lengthOf(holder)) continue
    ofListing.set(listing, cards)
  }
  if (ofListing.size === 0) return undefined
  const cards = [...new Set([...ofListing.values()].flat())].toSorted((one, other) =>
    (order.get(one) ?? -1) - (order.get(other) ?? -1)
  )
  // How many of the cards and items each element holds, so that a card's slot holds none but it.
  const held = new Map<Element, number>()
  for (const part of new Set([...cards, ...[...ofListing.keys()].flatMap((listing) => listing.items)])) {
    for (let node: Element | null = part; node !== null; node = node.parentElement) {
      held.set(node, (held.get(node) ?? 0) + 1)
    }
  }
  const index = new Map(cards.map((card, at) => [card, at]))
  const titleLinks = [
    ...cards,
    ...listings.filter((listing) => !isNavigationListing(listing, lengthOf)).flatMap((listing) => listing.items)
  ].flatMap((part) => titleLinkOf(part, shown) ?? [])
  const namesAt = new Map<string, Set<string>>()
  for (const link of titleLinks) {
    const destination = destinationOf(link.getAttribute("href"), base)
    const name = withoutSpaces(linkTitleOf(link))
    if (destination !== undefined && name !== "") {
      namesAt.set(destination, (namesAt.get(destination) ?? new Set()).add(name))
    }
  }
  const stories = storiesOf(namesAt)
  const storyOf = (href: string | null | undefined): string | undefined => {
    const destination = destinationOf(href, base)
    return destination === undefined ? undefined : stories.get(destination) ?? destination
  }
  const names = new Map<string, Set<string>>()
  for (const [destination, ofDestination] of namesAt) {
    const story = stories.get(destination) ?? destination
    names.set(story, new Set([...names.get(story) ?? [], ...ofDestination]))
  }
  return {
    places,
    titleLinks,
    names,
    storyOf,
    cards: cards.map((card): TemplateCard => {
      const heading = headingBefore({ container: card.parentElement ?? card, items: [card] }, reader.lengthOf, passes)
      const slot = slotOf(card, (element) => held.get(element) ?? 0)
      // A card whose slot holds its box's label, as a box's one card, gives the label with its own copy.
      const boxLabel = labelOfBox(card)
      const label = boxLabel !== undefined && slot.contains(boxLabel.part) ? { ...boxLabel, given: false } : boxLabel
      return {
        card,
        slot,
        at: placeOf(card),
        ...(heading === undefined ? {} : { heading: { element: heading, at: placeOf(heading) } }),
        ...(label === undefined ? {} : { label })
      }
    }),
    ofListing: new Map(
      [...ofListing].map(([listing, ofCards]) => [listing, {
        cards: ofCards.map((card) => index.get(card) ?? -1),
        items: listing.items.map(placeOf)
      }])
    )
  }
}

// The elements of a box's first part that act rather than label it: its links, buttons and form controls.
const boxActions = `a[href], button, select, textarea, input, [role~="button" i]`

// A box's label shows at least this many, and at most this many, characters
// outside its links: a longer first part is a box's text, as an
// introduction, not its label.
const leastBoxLabel = 3
const longestBoxLabel = 60

/**
 * The label of the box that `card`, a card of another design, stands in,
 * and the box: going up from the card, through the elements that hold none
 * of the listings' items (`holdsItems`, each item and each element that
 * holds one), past each before which only cards and items stand, or
 * elements that hold one (`holdsParts`), as the card list of a box, the
 * first that a part holding none of them stands before, where that part is
 * the box's first
 * a reader sees and opens with text outside its actions (`boxActions`: its
 * links, buttons and form controls): that part's text a reader sees outside
 * its actions, as the browser drew it where that is known, read as a reader
 * reads it (`shownTextOf`), a space between two elements kept and a line
 * break the browser drew read as a space, of `leastBoxLabel` to
 * `longestBoxLabel` characters, as `Book a pitch` beside its `See all` link,
 * with the rank of a heading one below
 * the last heading a reader sees before it (`headingsShown`, in the page's
 * order by `placeOf`), the second where there is none, and at most the
 * sixth, the box, the part, and the box's key (`keyOf`). It is given as a
 * heading (`BoxLabel.given`) only where the part holds at most one action,
 * its text is no longer than the line, and the line is no paragraph's.
 * Apart from these rules, the part's first line, its text a reader sees up
 * to the first block or line break, its actions' text included, or the
 * label where there is one, says whether the box's cards are related or
 * recommended (`BoxLabel.related`),
 * as `Recommended for you` does as a link or above a subtitle: such a part
 * that is no label gives a label that is not given. Every card of the box gets the same label,
 * which the first placed gives (`cardsToAdd`). Undefined for a box whose
 * first part is no label and whose first line names nothing related, as an
 * introduction of several lines, and for a
 * card that opens no box of its own, standing among the items; such cards
 * are given without a label.
 */
const boxLabelOf = (
  card: Element,
  holdsParts: ReadonlySet<Element>,
  holdsItems: ReadonlySet<Element>,
  reader: {
    readonly isShown: (element: Element) => boolean
    readonly lengthOf: (element: Element) => number
    readonly textOf: (element: Element) => string
    readonly dataOf: (text: Text) => string
  },
  headingsShown: ReadonlyArray<Element>,
  placeOf: (element: Element) => PagePlace,
  keyOf: (box: Element) => string
): BoxLabel | undefined => {
  const holdsPart = (element: Element) => holdsParts.has(element)
  for (let node = card, box = card.parentElement; box !== null; node = box, box = box.parentElement) {
    // Past an element that holds a listing's item, the card stands among the items, not in a box of its own.
    if (holdsItems.has(box)) return undefined
    const before = [...box.children].slice(0, [...box.children].indexOf(node))
      .filter((sibling) => reader.isShown(sibling) && reader.lengthOf(sibling) > 0)
    if (before.every(holdsPart)) continue
    const [label] = before
    if (label === undefined || holdsPart(label)) return undefined
    // The part's actions: its links, buttons and other controls, whose text is no label's.
    const actions = [...label.querySelectorAll(boxActions)].filter((action) => reader.isShown(action))
    const inAction = (each: Node) => actions.some((action) => action.contains(each))
    const seenText = (each: Node): each is Text =>
      isText(each) && each.parentElement !== null && reader.isShown(each.parentElement)
    // The part's first line as a reader sees it, its actions' text included: its text up to the first block or line
    // break after some, read for whether it names the box's cards related or recommended apart from the label's rules.
    let line = ""
    for (const each of descendantsOf(label)) {
      if (isElement(each) && line.trim() !== "" && (partsWords.has(each.localName) || each.matches(headingNames))) break
      if (seenText(each)) line += reader.dataOf(each)
    }
    line = collapseWhiteSpace(line).trim()
    const at = placeOf(label).start
    const above = headingsShown.findLast((heading) => placeOf(heading).start < at)
    const labelOf = (text: string, given: boolean, related: boolean): BoxLabel => ({
      text,
      rank: Math.min(6, above === undefined ? 2 : rankOf(above) + 1),
      box,
      part: label,
      key: keyOf(box),
      given,
      related
    })
    // A part whose first line names its cards so, though it is no label, still says so, and is given as no heading.
    const relatedOnly = () => namesRelated(line) ? labelOf(line, false, true) : undefined
    // The text a reader sees of each text of the part, as the browser drew it, where it shows any.
    const first = descendantsOf(label).find((each) => seenText(each) && reader.dataOf(each).trim() !== "")
    if (first === undefined || inAction(first)) return relatedOnly()
    const unseen = (each: Node) => isElement(each) && (actions.includes(each) || !reader.isShown(each))
    const text = shownTextOf(label, unseen, reader.dataOf).trim()
    if (text.length < leastBoxLabel || text.length > longestBoxLabel) return relatedOnly()
    const actionText = actions.reduce((sum, action) => sum + reader.textOf(action).length, 0)
    return labelOf(
      text,
      actions.length <= 1 && actionText <= text.length && first.parentElement?.closest("p") === null,
      namesRelated(line) || namesRelated(text)
    )
  }
  return undefined
}

/**
 * The address each story is known by, by each other address of it, of the
 * addresses title links lead to with the names they show (`names`): two
 * whose addresses differ only in their query, where no parameter both carry
 * has another value in each, and that show one name lead to one story, as a
 * lead box's link tagged with where it was clicked beside the feed's plain
 * link, known by the first of them. Two told apart by their query whose
 * names differ, as two parts of one story page, stay two, and so do two of
 * one name told apart by a parameter both carry, as an author's page of each
 * kind of work.
 */
const storiesOf = (names: ReadonlyMap<string, ReadonlySet<string>>): ReadonlyMap<string, string> => {
  const byPage = new Map<string, Array<string>>()
  for (const destination of names.keys()) {
    const url = URL.parse(destination)
    if (url === null) continue
    url.search = ""
    byPage.set(url.href, [...byPage.get(url.href) ?? [], destination])
  }
  const stories = new Map<string, string>()
  for (const destinations of byPage.values()) {
    destinations.forEach((destination, at) => {
      const shown = names.get(destination) ?? new Set<string>()
      const same = destinations.slice(0, at).find((other) =>
        [...names.get(other) ?? []].some((name) => shown.has(name)) && agreeInQuery(destination, other)
      )
      if (same !== undefined) stories.set(destination, stories.get(same) ?? same)
    })
  }
  return stories
}

/**
 * Where each of `elements`, in the page's order, stands in it (`PagePlace`):
 * its index, and the index of the last of them inside it, which follow it
 * together, as the page's order holds an element's parts right after it.
 */
const placesOf = (elements: ReadonlyArray<Element>): ReadonlyMap<Element, PagePlace> => {
  const places = new Map<Element, PagePlace>()
  const open: Array<{ readonly element: Element; readonly start: number }> = []
  const close = (until: (element: Element) => boolean, end: number) => {
    for (let top = open.at(-1); top !== undefined && !until(top.element); top = open.at(-1)) {
      places.set(top.element, { start: top.start, end })
      open.pop()
    }
  }
  elements.forEach((element, index) => {
    close((above) => above.contains(element), index - 1)
    open.push({ element, start: index })
  })
  close(() => false, elements.length - 1)
  return places
}

// A field a reader types into, as a sign-up box's email or a search box's words.
const entryFieldSelector = [
  "textarea",
  ...["text", "email", "search", "tel", "url", "password"].map((type) => `input[type="${type}" i]`),
  "input:not([type])"
].join(", ")

/** Whether `element` holds a field a reader types into (`entryFieldSelector`). */
const holdsEntryField = (element: Element): boolean => element.querySelector(entryFieldSelector) !== null

// A form's field or a button a reader sets or presses, as a sort form's select of the order or a toolbar's buttons.
const controlSelector = "input:not([type=hidden i]), select, textarea, button, [role~=button i]"

/** Whether `element` holds a form's field or a button (`controlSelector`). */
const holdsControl = (element: Element): boolean => element.querySelector(controlSelector) !== null

/**
 * The slot of `card` (`TemplateCard.slot`): the outermost element around it
 * that holds no other card or listed item, by `held`, which gives how many
 * an element holds, and no heading outside the card, so that a label beside
 * the card in its wrapper, as "Sponsored", a link to the site's page on ads
 * or not, comes with it, whatever that wrapper is, a section or a landmark
 * among them, and no box of the page's with a heading of its own does.
 */
const slotOf = (card: Element, held: (element: Element) => number): Element => {
  let slot = card
  for (let parent = card.parentElement; parent !== null; parent = parent.parentElement) {
    if (held(parent) > 1) break
    const inside = slot
    if ([...parent.querySelectorAll(headingNames)].some((heading) => !inside.contains(heading))) break
    slot = parent
  }
  return slot
}

// The listings a sign of the page makes its own that are read, from the largest down: the pick may hold part of the
// largest, as of a directory of firms beside a search's jobs, and the next is then read; a few, as each costs a reading
// of its parts.
const mostPageListings = 3

/**
 * The page's own listings (`ownListingSign`) among its listings, `ranked`
 * from the largest down (`rankedOf`), short ones among them, with why
 * (`OwnLargestListing`): the first `mostPageListings` that a sign of the
 * page makes its own, and before the last of them each that may be the
 * board of an item the page opens, where a heading a reader sees outside
 * it, its frame, its footer and its dialogs is one of its items' titles,
 * which the pick must then hold (`isOwnBeside`). Each read as the browser drew the page where
 * that is known (`drawing`), so that what a stylesheet hides says nothing,
 * neither an element nor a run of text it left undrawn inside one it drew
 * (`drawnTextOf`), and each item's title link the first a reader sees
 * (`titleLinkOf`). A listing `signsBesideFor` gives a place for is the
 * page's own only by a sign beside it that stands there
 * (`OwnListingPage.signsBeside`).
 */
const ownListingsOf = (
  document: Document,
  ranked: ReadonlyArray<Omit<LargestListing, "headingsOutside">>,
  shown: Shown,
  drawing: CopyDrawing | undefined,
  page: { readonly pageUrl: URL; readonly base: URL; readonly declared: DeclaredContent },
  signsBesideFor: (listing: Listing) => ((element: Element, sign: BesideSign) => boolean) | undefined
): ReadonlyArray<Omit<OwnLargestListing, "headingsOutside">> => {
  const isShown = (element: Element) => shown.isShown(element) && drawing?.undrawn(element) !== true
  const lengthOf = shown.drawnLengthOf ?? shown.lengthOf
  const textOf = readerTextOf(drawing)
  const titleOf = (link: Element) => linkTitleOf(link, textOf)
  const reading = {
    pageUrl: page.pageUrl,
    base: page.base,
    titleOf,
    declaresListing: page.declared.listing,
    listings: ranked.map(({ listing }) => listing),
    isShown,
    lengthOf,
    textOf
  }
  const seen = { ...shown, isShown, lengthOf }
  const body = document.querySelector("body") ?? document.documentElement
  let headings: ReadonlyArray<readonly [Element, string]> | undefined
  // Read once, and only for a listing no sign of the page makes its own, each heading with its text as a title.
  const headingsShown = () =>
    headings ??= [...body.querySelectorAll("h1, h2, h3, h4, h5, h6, [role~=heading i]")]
      .filter((heading) =>
        isShown(heading) && heading.closest(`[${frameMark}], footer`) === null && !hasAncestor(heading, isDialog)
      )
      .map((heading) => [heading, openedTitleOf(textOf(heading))] as const)
  const owns: Array<Omit<OwnLargestListing, "headingsOutside">> = []
  for (const largest of ranked) {
    if (owns.filter((own) => own.by === "page").length === mostPageListings) break
    const titleLinks = largest.listing.items.map((item) => titleLinkOf(item, seen))
    const signsBeside = signsBesideFor(largest.listing)
    const by = ownListingSign(largest.listing, {
      ...reading,
      titleLinks,
      ...(signsBeside === undefined ? {} : { signsBeside })
    })
    if (by === undefined) continue
    const titles = openedItemTitlesOf(titleLinks.flatMap((link) => link === undefined ? [] : [titleOf(link)]))
    const opened = by === "page" ||
      headingsShown().some(([heading, text]) => titles.has(text) && !largest.listing.container.contains(heading))
    if (opened) owns.push({ ...largest, by, titles })
  }
  return owns
}

/**
 * The text a reader sees of an element (`shownTextOf`), as the browser drew
 * it where that is known (`drawing`): nothing of an element it drew nothing
 * of, and no run of text it left undrawn inside one it drew
 * (`drawnTextOf`); its white space collapsed and trimmed.
 */
const readerTextOf = (drawing: CopyDrawing | undefined): (element: Element) => string => {
  const unseen = (node: Node) => isHidden(node) || (isElement(node) && drawing?.undrawn(node) === true)
  const dataOf = drawing === undefined ? undefined : drawnTextOf(drawing)
  return (element) => collapseWhiteSpace(shownTextOf(element, unseen, dataOf)).trim()
}

/**
 * The text of each text node as the browser drew it (`CopyDrawing.runsOf`),
 * the runs it left undrawn cut out, as the number of a count whose own
 * text a stylesheet hides beside a child it shows; a text whose runs no
 * longer spell it, as `leaveOutUndrawn` leaves them, whole. Each element's
 * runs placed once.
 */
const drawnTextOf = (drawing: CopyDrawing): (text: Text) => string => {
  const placed = new Map<Element, ReadonlyArray<UndrawnRun>>()
  return (text) => {
    const parent = text.parentElement
    const runs = parent === null ? undefined : drawing.runsOf(parent)
    if (parent === null || runs === undefined) return text.data
    let cuts = placed.get(parent)
    if (cuts === undefined) {
      cuts = undrawnRunsIn(parent, runs) ?? []
      placed.set(parent, cuts)
    }
    return cuts.filter((cut) => cut.text === text).toSorted((one, other) => other.at - one.at)
      .reduce((data, { at, length }) => data.slice(0, at) + data.slice(at + length), text.data)
  }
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
 * whose listings were marked (`markItems`, which gave back `marks`) and
 * copied (`copiesOf`), and
 * where its text came from (`sharesOf`): the listing, when the pick is mostly
 * one of its items, as a feed's longest post is, or a few of its items, or
 * little of each, as when Readability keeps a calendar's few described
 * events (`listingPickedFrom`), when the pick is long enough to be taken for
 * the main content (`leastMainContentCharacters`, `leastMainContentShare`),
 * and when the listing is not mostly what the page shows around its content
 * (`isMostlyAside`); otherwise the pick. A pick built around the listing,
 * holding parts of several of its items, gets every item whole in its place
 * (`restoreItems`), so that what it holds beside them stays where the page
 * shows it, as a notice above a calendar's events or between them; a pick
 * that is one item gives the listing in its place. A pick too short to be
 * taken gives the whole page, which holds the listing and every other part
 * of a page such as a store's front, with several. A reader who asks for a
 * listing's page wants its items, not the ones Readability kept. `pageUrl`
 * is the page's own address, which the names of its items read
 * (`itemNamesOf`).
 *
 * Where no listing is the pick so, a pick that holds parts of several items
 * of a listing, or of each of several, and leaves out most of their titles
 * gets them whole in its place too (`titlesGivenBack`); and a pick that
 * holds no part of any listed item, a block beside the page's largest
 * listing, gets that listing after it where the pick is a small share of
 * the page (`listingAfterPick`). Neither is done on a page that declares its
 * content one work of its own (`ownContent`): such a pick is the page's
 * content around those items or beside them, and is never replaced or
 * added to.
 *
 * The listing is its copy made ready (`readyItemsOf`).
 */
const listedOrPicked = (
  picked: Element,
  page: PageListings,
  copies: ReadonlyMap<Listing, ListingCopy>,
  marks: ItemMarks,
  pageUrl: URL,
  ownContent: boolean,
  title: string | undefined
): Taken => {
  const pickedLength = partLengthOf(picked)
  const found = listingPickedFrom(picked, page.listings, page.shown.lengthOf)
  // A pick too short to be taken gives the whole page, which holds the listing and all beside it.
  const taken = isLongEnough(pickedLength, page.pageLength)
  if (found === undefined) {
    if (!taken || ownContent) return unmarkedPick(picked, pageUrl)
    // The page's own listing, of which the pick holds nothing, follows it whatever else of a listing the pick holds,
    // as a box of related stories beside the item a board opens; one of which the pick holds some items keeps them, as
    // before, and the next is read. The page's largest listing, beside a pick that holds no part of a listing but a
    // short one of the page's own, goes first, as before.
    const ownIndexOf = (each: OwnLargestListing) => page.listings.indexOf(each.listing)
    const headingTextOf = readerTextOf(page.drawing)
    const ownAfter = page.owns?.find((each) =>
      isOwnBeside(picked, each, title, headingTextOf) && !holdsPartOf(picked, ownIndexOf(each))
    )
    const ownIndex = ownAfter === undefined ? -1 : ownIndexOf(ownAfter)
    const holdsListed = holdsListedPart(picked)
    if (holdsListed) titlesGivenBack(picked, page, copies, marks)
    const shortOwns = page.shortOwns ?? new Set()
    const holdsLongListed = holdsListed &&
      (shortOwns.size === 0 ||
        page.listings.some((listing, index) => !shortOwns.has(listing) && holdsPartOf(picked, index)))
    const largest = holdsLongListed ? undefined : largestBeside(pickedLength, page)
    const afterLargest = largest === undefined
      ? undefined
      : listingAfterPick(picked, largest, page, copies, marks, pageUrl, title)
    if (afterLargest !== undefined) return afterLargest
    const given = itemsUnderHeadings(picked, page, copies, marks)
    const afterOwn = ownAfter === undefined || given.has(ownIndex)
      ? undefined
      : listingAfterPick(picked, ownAfter, page, copies, marks, pageUrl, title)
    return afterOwn ?? unmarkedPick(picked, pageUrl)
  }
  const copy = taken ? copies.get(found) : undefined
  if (copy === undefined) return unmarkedPick(picked, pageUrl)
  const ready = readyItemsOf(copy)
  const { listed } = ready
  const items = drawnItemsOf(ready, copy, page.drawing)
  const given = ready.given.filter((item) => items.includes(item))
  const listedShares = sharesOf(listed)
  if (isMostlyAside(listedShares)) return unmarkedPick(picked, pageUrl)
  if (restoreItems(picked, page.listings, found, items, marks.besideTexts)) return unmarkedPick(picked, pageUrl)
  const itemNames = itemNamesOf(given, pageUrl)
  for (const item of items) item?.replaceWith(...item.childNodes)
  unmarkItems(picked)
  unmarkItems(listed)
  return { content: listed, shares: listedShares, itemNames, pick: listed }
}

/**
 * The main content taken (`listedOrPicked`), where its text came from, and
 * the names of its listed items.
 */
interface Taken {
  readonly content: Element
  readonly shares: Shares
  readonly itemNames: ItemNames
  /** Readability's pick as `content` holds it (`MainContent.pick`). */
  readonly pick: Element
  /**
   * Readability's pick as it gave it, where the page's largest listing was
   * added to it (`MainContent.picked`), which also tells whether the content
   * is a dialog's menu (`isMostlyLinks`), since a listing's links tell
   * nothing of a dialog.
   */
  readonly picked?: Element
  /** Whether the listing added to the pick is read under the page's heading (`MainContent.underHeading`). */
  readonly underHeading?: true
}

// A pick that holds no part of a listed item and shows less than this share
// of the page's text, beside a listing whose items show more, is taken for a
// block beside the page's content, as a store's introduction above its
// products. A measured choice, not a bound: on saved pages of many sites,
// most such picks beside a listing were a listing page's introduction, a
// cookie notice or a carousel, while some were an article's own text beside
// a larger list of related stories, which then gets that list after it.
const mostPickShareBesideListing = 0.4

/**
 * The pick and, after it, `largest`, a listing that is not the site's
 * navigation (`LargestListing`) beside which Readability picked a block
 * that holds none of its items: the page's largest, beside a pick of no
 * listed item (`largestBeside`), as a store's introduction above a grid of
 * products; or else the page's own listing (`OwnLargestListing`) where it
 * is so beside the pick (`isOwnBeside`), whatever either's length and
 * whatever else of a listing the pick holds, as a board's short cards
 * beside the long description of the one job it opens. The pick
 * stays whole and first, and the listing follows it, its copy made ready
 * (`readyItemsOf`), rather than the whole page, which would add every other
 * part of the page too, and without what the browser drew nothing of
 * (`PageListings.drawing`) or the site's navigation or a side panel that
 * stands beside its items (`isNavigation`, `isSidePanel`); a heading of the listing's that names the page
 * (`namesThePage`, by `title`), where neither the pick nor the page outside
 * the listing shows one (`LargestListing.headingsOutside`), goes above the
 * pick, where the page's own heading stands, and is not given again; where
 * the page outside the listing shows one, it is left out. A pick
 * that stands in the listing's container beside its items, as an
 * introduction inside the element that holds them, gets the items where the
 * page shows them instead (`placeItemsBeside`), since the listing's copy
 * holds that text too. What the pick already holds of an item
 * (`itemsHeldOf`) is not given again: an item it holds a part of its own,
 * as one given back in it whole for its title (`titlesGivenBack`), is left
 * out of the listing, and the items of a listing inside an item, given back
 * so without the item's own parts, are left out of the item, which stays
 * with its heading; what else the listing's copy holds, as a notice among
 * its items, stays. Undefined, for the pick alone, where the pick is mostly
 * what stands aside of the page's content (`isMostlyAside`), which gives
 * the whole page as it is, or where the listing's copy made ready is so.
 */
const listingAfterPick = (
  picked: Element,
  largest: LargestListing,
  page: PageListings,
  copies: ReadonlyMap<Listing, ListingCopy>,
  marks: ItemMarks,
  pageUrl: URL,
  title: string | undefined
): Taken | undefined => {
  if (isMostlyAside(sharesIn(picked))) return undefined
  const copy = copies.get(largest.listing)
  if (copy === undefined) return undefined
  const ready = readyItemsOf(copy)
  const { listed } = ready
  const underHeading = page.underHeading?.has(largest.listing) === true
  if (underHeading) unmarkOutsideMain(listed)
  if (isMostlyAside(sharesIn(listed))) return undefined
  // Nothing the browser drew nothing of, nor what the pick holds already, as an item whose element Readability emptied
  // and the titles' restore gave back whole, or the items of a listing inside an item, given back so, the item's own
  // heading staying; nor the site's navigation or a side panel that stands beside the items, as a menu in an entry of
  // its own among them; a card that is an `<aside>`, or holds one, stays.
  const listingIndex = page.listings.indexOf(largest.listing)
  const held = itemsHeldOf(picked, listingIndex, marks)
  removeItems(listed, held.inner)
  const items = drawnItemsOf(ready, copy, page.drawing).map((item, index) => {
    if (item === undefined || !held.items.has(index)) return item
    item.remove()
    return undefined
  })
  const given = ready.given.filter((item) => items.includes(item))
  for (const part of listed.querySelectorAll("nav, aside, [role]")) {
    const holdsOrInItem = items.some((item) => item !== undefined && (item.contains(part) || part.contains(item)))
    if ((isNavigation(part) || isSidePanel(part)) && !holdsOrInItem) part.remove()
  }
  // The pick as Readability gave it, read for its headings and its links once the items are in it.
  const asPicked = picked.cloneNode(true)
  if (isElement(asPicked) && placeItemsBeside(picked, page.listings, largest.listing, items, marks.besideTexts)) {
    unmarkItems(asPicked)
    return {
      ...unmarkedPick(picked, pageUrl),
      pick: asPicked,
      picked: asPicked,
      ...(underHeading ? { underHeading } : {})
    }
  }
  // A heading of the listing's own that names the page, outside its items, as a product's title inside its card is
  // not: it goes above the pick where neither the pick nor the page outside the listing shows one; where the page
  // does, which Markdown and text give or name the content by, it is left out, so that the page's heading is given
  // once.
  const named = title === undefined
    ? undefined
    : [...listed.querySelectorAll("h1, h2")].find((each) =>
      !items.some((item) => item?.contains(each) === true) && namesThePage(title, shownTextOf(each))
    )
  const outside = title !== undefined && largest.headingsOutside.some((text) => namesThePage(title, text))
  if (outside) named?.remove()
  const heading = title === undefined || outside || holdsHeadingOf(picked, title) ? undefined : named
  // The items the pick gives in the listing's place, as cards given back whole, are named with the listing's, as its
  // copy's would be (`itemNamesOf`); and those it gives in the place of an item's inner items, each listing's apart,
  // as `itemNamesIn` names a pick's.
  const heldKeys = new Set([...held.items].map((item) => `${listingIndex}.${item}`))
  const innerKeys = new Map<string, Set<string>>()
  for (const key of held.inner) {
    const listing = key.split(".")[0] ?? ""
    innerKeys.set(listing, (innerKeys.get(listing) ?? new Set()).add(key))
  }
  const itemNames = new Map([
    ...itemNamesOf([...given, ...itemElementsIn(picked, heldKeys)], pageUrl),
    ...[...innerKeys.values()].flatMap((keys) => [...itemNamesOf(itemElementsIn(picked, keys), pageUrl)])
  ])
  for (const item of items) item?.replaceWith(...item.childNodes)
  unmarkItems(listed)
  const document = picked.ownerDocument
  const pick = document.createElement("div")
  pick.append(...(heading === undefined ? [] : [heading]), picked)
  const content = document.createElement("div")
  content.append(pick, listed)
  return { content, shares: sharesOf(content), itemNames, pick, picked, ...(underHeading ? { underHeading } : {}) }
}

/**
 * The page's largest listing (`PageListings.largest`) where Readability
 * picked a block beside it, a pick of `pickedLength` characters: one that
 * shows less than `mostPickShareBesideListing` of the page's text, beside a
 * listing whose items show more than it, as a store's introduction above a
 * grid of products whose cards hold no paragraph Readability would score.
 */
const largestBeside = (pickedLength: number, page: PageListings): LargestListing | undefined =>
  page.largest !== undefined && page.largest.length > pickedLength &&
    pickedLength < mostPickShareBesideListing * page.pageLength
    ? page.largest
    : undefined

/**
 * Whether a listing is the page's own beside `picked` (`OwnLargestListing`):
 * where the page shows a sign of a board, a search or a collection; or
 * where the pick holds a heading, outside every listed item, that is one of
 * the listing's items' titles, by its text as `textOf` reads it, a reader's,
 * the item the page opens beside its board, of
 * whatever level, the page's `<h1>` among them, or the title Readability
 * gives the pick, `title`, names one (`titleNamesOpenedItem`), as where it
 * took out an `<h1>` that repeats the page's `<title>`.
 */
const isOwnBeside = (
  picked: Element,
  own: OwnLargestListing,
  title: string | undefined,
  textOf: (element: Element) => string
): boolean =>
  own.by === "page" || (title !== undefined && titleNamesOpenedItem(title, own.titles)) ||
  [...picked.querySelectorAll("h1, h2, h3, h4, h5, h6, [role~=heading i]")].some((heading) =>
    !isInListedItem(heading) && namesOpenedItem(textOf(heading), own.titles)
  )

/**
 * A listing's copy with only its items and the headings around them
 * (`pruneToItems`), made ready as Readability makes its pick
 * (`readyForReading`): the copy's container in an element of its own
 * (`listed`), each item in an element of its own by its index (`items`),
 * which can replace the item itself, as it unwraps a card that is one
 * link, and those the copy still holds (`given`), their link labels shown.
 */
const readyItemsOf = (copy: ListingCopy) => {
  pruneToItems(copy)
  const items = copy.byIndex.map((item) => item === undefined ? undefined : wrappedInPlace(item))
  const listed = wrapped(copy.container)
  readyForReading(listed)
  const given = items.filter((item) => item !== undefined)
  for (const item of given) linkLabelsShown(item)
  return { items, listed, given }
}

/**
 * The items of a listing's copy made ready (`readyItemsOf`), by their index,
 * but those the browser drew nothing of, as one of a batch a stylesheet
 * hides, which are taken out of the copy, and with what it drew nothing of
 * inside the items it drew taken out too, as a price for narrow screens
 * (`leaveOutUndrawn`), where what it drew is known (`drawing`).
 */
const drawnItemsOf = (
  ready: ReturnType<typeof readyItemsOf>,
  copy: ListingCopy,
  drawing: CopyDrawing | undefined
): ReadonlyArray<Element | undefined> => {
  if (drawing === undefined) return ready.items
  const items = ready.items.map((item, index) => {
    const own = copy.byIndex[index]
    if (item === undefined || own === undefined || !drawing.undrawn(own)) return item
    item.remove()
    return undefined
  })
  leaveOutUndrawn(ready.listed, drawing)
  return items
}

/**
 * Gives `picked` back whole, in its place, each item of each listing whose
 * items it holds parts of without most of their titles (`titlesLeftOut`),
 * each listing once, but for a listing whose copy is mostly what stands
 * beside a page's content (`isMostlyAside`) or whose items' copies made
 * ready would lose part of what the pick holds of them (`losesParts`): the
 * pick stays the page's content around them. A listing inside one given
 * back, or around it, is not given back too. Each is made ready on a copy
 * of its own (`ownCopyOf`), since listings inside one another share one
 * copy of the page (`copiesOf`), which tells which are so.
 */
const titlesGivenBack = (
  picked: Element,
  page: PageListings,
  copies: ReadonlyMap<Listing, ListingCopy>,
  marks: ItemMarks
): void => {
  const { listings } = page
  const givenBack: Array<Element> = []
  for (const { listing, picked: parts } of titlesLeftOut(picked, listings, marks)) {
    const shared = copies.get(listing)
    if (shared === undefined) continue
    if (givenBack.some((other) => other.contains(shared.container) || shared.container.contains(other))) continue
    const copy = ownCopyOf(shared)
    if (copy === undefined) continue
    const ready = readyItemsOf(copy)
    // Items given back for their titles alone lose nothing the pick gave of them, as what a closed `<details>` folds.
    if (isMostlyAside(sharesOf(ready.listed)) || losesParts(parts, ready.items)) continue
    const items = drawnItemsOf(ready, copy, page.drawing)
    if (restoreItems(picked, listings, listing, items, marks.besideTexts)) givenBack.push(shared.container)
  }
}

/**
 * Gives `picked` the items of each listing whose heading it holds
 * (`headingsIn`) and no part of whose items it holds (`holdsPartOf`), its
 * copy made ready (`readyItemsOf`), after that heading, or after the element
 * around it that shows nothing else; or, where the pick holds the elements
 * of several of its items, emptied, each item in its place (`restoreItems`),
 * so that what the pick kept beside them, as a note after the cards, which
 * the container's copy holds too, is given once:
 * Readability can keep a section's
 * heading and leave out every card under it, as cards that show a heading
 * and a button, whose link is too much of their text. A listing whose copy
 * made ready is mostly what stands beside a page's content
 * (`isMostlyAside`) is left out, as is what the browser drew nothing of
 * where that is known (`PageListings.drawing`), an item whole or a part of
 * one, and the heading's own copy where the listing's container holds it;
 * navigation has no heading marked
 * (`PageListings.headings`). A listing inside one given so, or around it, is
 * not given too. Each is made ready on a copy of its own (`ownCopyOf`).
 * The indexes of the listings given, in `page.listings`.
 */
const itemsUnderHeadings = (
  picked: Element,
  page: PageListings,
  copies: ReadonlyMap<Listing, ListingCopy>,
  marks: ItemMarks
): ReadonlySet<number> => {
  const given: Array<Element> = []
  const indexes = new Set<number>()
  for (const [index, heading] of headingsIn(picked)) {
    const listing = page.listings[index]
    const shared = listing === undefined ? undefined : copies.get(listing)
    if (listing === undefined || shared === undefined || holdsPartOf(picked, index)) continue
    if (given.some((other) => other.contains(shared.container) || shared.container.contains(other))) continue
    const copy = ownCopyOf(shared)
    if (copy === undefined) continue
    const ready = readyItemsOf(copy)
    const { listed } = ready
    const items = drawnItemsOf(ready, copy, page.drawing)
    // The heading stands in the pick already, where the listing's container held it too.
    headingsIn(listed).get(index)?.remove()
    if (items.every((item) => item === undefined) || isMostlyAside(sharesOf(listed))) continue
    given.push(shared.container)
    indexes.add(index)
    // Where Readability kept the items' elements and emptied them, each item goes back in its place, so that what the
    // pick kept beside them, as a note after the cards, stays where the page shows it and is given once.
    if (restoreItems(picked, page.listings, listing, items, marks.besideTexts)) continue
    let anchor: Element = heading
    const text = shownTextOf(heading)
    for (let around = anchor.parentElement; around !== null && around !== picked; around = around.parentElement) {
      if (shownTextOf(around) !== text) break
      anchor = around
    }
    leaveOutKeptBeside(picked, anchor, besideItemsIn(listed, items))
    anchor.after(listed)
  }
  return indexes
}

/**
 * The outermost elements of `listed`, a listing's copy made ready, that
 * show text and neither hold nor sit inside any of `items`: what the
 * listing's container holds beside its items, as a note after its cards.
 */
const besideItemsIn = (listed: Element, items: ReadonlyArray<Element | undefined>): ReadonlyArray<Element> => {
  const given = items.filter((item) => item !== undefined)
  const found: Array<Element> = []
  const pending = [listed]
  for (let element = pending.pop(); element !== undefined; element = pending.pop()) {
    for (const child of element.children) {
      if (given.includes(child)) continue
      if (given.some((item) => child.contains(item))) pending.push(child)
      else if (textKeyOf(child) !== "") found.push(child)
    }
  }
  return found
}

/** The text `element` shows, its runs of white space one space, as two copies of one block are compared. */
const textKeyOf = (element: Element): string => shownTextOf(element).replaceAll(/\s+/g, " ").trim()

/**
 * Takes out of `picked` each outermost element after `anchor` that shows the
 * same text as one of `beside`, each once: what Readability kept of a
 * listing's container beside its items, as a note after cards it removed
 * whole, where the listing's copy, which holds it too, goes after `anchor`,
 * so that it is given once, where the page shows it. Readability can parse
 * the page again before it picks, so the two are told apart by their text,
 * not as one node.
 */
const leaveOutKeptBeside = (picked: Element, anchor: Element, beside: ReadonlyArray<Element>): void => {
  const wanted = new Map<string, number>()
  for (const block of beside) countKey(wanted, textKeyOf(block))
  for (let node: Element | null = anchor; node !== null && node !== picked; node = node.parentElement) {
    const following: Array<Element> = []
    for (let next = node.nextElementSibling; next !== null; next = next.nextElementSibling) following.push(next)
    for (const next of following) {
      for (const element of [next, ...next.querySelectorAll("*")]) {
        if (wanted.size === 0) return
        if (!picked.contains(element)) continue
        const key = textKeyOf(element)
        const left = wanted.get(key)
        if (left === undefined) continue
        if (left > 1) wanted.set(key, left - 1)
        else wanted.delete(key)
        element.remove()
      }
    }
  }
}

/** The words of `text`, each with how often it holds it. */
const wordCountsOf = (text: string): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>()
  for (const word of text.match(/[\p{L}\p{N}]+/gu) ?? []) counts.set(word, (counts.get(word) ?? 0) + 1)
  return counts
}

/** `root`'s links or pictures, as `selector` picks them, each as `partKeyOf` tells it, by how often. */
const partsIn = (root: Element, selector: "a[href]" | "img"): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>()
  for (const element of root.querySelectorAll(selector)) countKey(counts, partKeyOf(element))
  return counts
}

/** Whether `given` holds each of `held`'s keys at least as often. */
const holdsAsOften = (given: ReadonlyMap<string, number>, held: ReadonlyMap<string, number>): boolean =>
  [...held].every(([key, count]) => (given.get(key) ?? 0) >= count)

/**
 * Whether giving back `items`, the copies made ready of a listing's items
 * by their index, in place of what a pick holds of them, `picked`, would
 * lose any of that: a word, by how often each item holds each, or a link's
 * destination or a picture's source and description, each by how often
 * (`partKeyOf`): a copy made ready
 * leaves out what a closed `<details>` folds and the boxes of links beside
 * its content, which Readability can keep, with their icons' links and
 * their diagrams, though the copy adds the item's title link and picture.
 */
const losesParts = (picked: ReadonlyMap<number, PickedPart>, items: ReadonlyArray<Element | undefined>): boolean =>
  [...picked].some(([index, part]) => {
    const item = items[index]
    if (item === undefined) return true
    if (
      !holdsAsOften(partsIn(item, "a[href]"), part.links) || !holdsAsOften(partsIn(item, "img"), part.pictures)
    ) {
      return true
    }
    // Text by text, as the pick's is read, since a copy's text runs into the next element's where no space parts them.
    const given = wordCountsOf(descendantsOf(item).filter(isText).map((node) => node.data).join(" "))
    return !holdsAsOften(given, wordCountsOf(part.text))
  })

/** Puts `element` inside a new `<div>` where it stands, and returns the `<div>`. */
const wrappedInPlace = (element: Element): Element => {
  const wrapper = element.ownerDocument.createElement("div")
  element.replaceWith(wrapper)
  wrapper.append(element)
  return wrapper
}

/**
 * The pick, its items' marks taken off, where its text came from, and the
 * names of the listed items it holds (`itemNamesIn`) on the page at
 * `pageUrl`.
 */
const unmarkedPick = (picked: Element, pageUrl: URL): Taken => {
  const itemNames = itemNamesIn(picked, pageUrl)
  unmarkItems(picked)
  return { content: picked, shares: sharesOf(picked), itemNames, pick: picked }
}

// Marks each element of each item of a listing that has other cards of its template (`TemplateCards.ofListing`) with
// the item's key, `<listing>.<item>`, a key for each such listing it is in, as `markItems` marks them; it stays on
// whatever way the main content is taken, which takes those marks off, so that the cards are put beside the items it
// holds (`cardsToAdd`), which then takes it off.
const cardItemsMark = "data-xrio-card-items"

// Marks each element of each such card's slot (`TemplateCard.slot`) with the card's index among `TemplateCards.cards`,
// so that what the main content holds of a card, as its date where Readability left out its headline's link, is found
// and the card given in its place.
const cardMark = "data-xrio-card"

// Marks the heading each such card stands under (`TemplateCard.heading`) with the card's index, so that a card goes
// after it where the main content holds it, as a section's heading whose cards Readability left out.
const cardHeadingMark = "data-xrio-card-heading"

// Marks the title link of each card and of each item of the page's listings (`TemplateCards.titleLinks`), so that a
// story the main content gives by its title link is told from one a line of a summary links to (`givenIn`).
const titleLinkMark = "data-xrio-title-link"

// Marks each element of the part of a box of cards of another design its label stands in (`BoxLabel.part`) with the
// box's key, so that
// a label the main content keeps there is not given again (`cardsToAdd`).
const boxLabelMark = "data-xrio-box-label"

/** Gives `element` `key` among the keys its attribute `mark` holds. */
const addKeyTo = (element: Element, mark: string, key: string): void => {
  const keys = element.getAttribute(mark)
  element.setAttribute(mark, keys === null ? key : `${keys} ${key}`)
}

/**
 * Gives each element of each item of each listing that has cards its key
 * (`cardItemsMark`), each element of each card's slot the card's index
 * (`cardMark`), the heading each card stands under the card's index
 * (`cardHeadingMark`), each title link of a card or a listed item its
 * mark (`titleLinkMark`), and each element of the part each box's label
 * stands in the box's key (`boxLabelMark`).
 */
const markCards = (page: PageListings, cards: TemplateCards): void => {
  page.listings.forEach((listing, listingIndex) => {
    if (!cards.ofListing.has(listing)) return
    listing.items.forEach((item, itemIndex) => {
      for (const element of [item, ...item.querySelectorAll("*")]) {
        addKeyTo(element, cardItemsMark, `${listingIndex}.${itemIndex}`)
      }
    })
  })
  cards.cards.forEach(({ slot, heading, label }, index) => {
    for (const element of [slot, ...slot.querySelectorAll("*")]) addKeyTo(element, cardMark, String(index))
    if (heading !== undefined) addKeyTo(heading.element, cardHeadingMark, String(index))
    if (label !== undefined && !(label.part.getAttribute(boxLabelMark) ?? "").split(" ").includes(label.key)) {
      // Each element of the part, since Readability can write a part of inline content again as a paragraph of its own.
      for (const element of [label.part, ...label.part.querySelectorAll("*")]) {
        addKeyTo(element, boxLabelMark, label.key)
      }
    }
  })
  for (const link of cards.titleLinks) link.setAttribute(titleLinkMark, "")
}

/** Takes the marks `markCards` gave off `root` and every element inside it. */
const unmarkCards = (root: Element): void => {
  for (const mark of [cardItemsMark, cardMark, cardHeadingMark, titleLinkMark, boxLabelMark]) {
    for (const element of [root, ...root.querySelectorAll(`[${mark}]`)]) element.removeAttribute(mark)
  }
}

/** The outermost elements under `root` whose attribute `mark` holds each key, by the key, in `root`'s order. */
const outermostByKey = (root: Element, mark: string): ReadonlyMap<string, ReadonlyArray<Element>> => {
  const found = new Map<string, Array<Element>>()
  for (const element of root.querySelectorAll(`[${mark}]`)) {
    const above = element.parentElement?.closest(`[${mark}]`)?.getAttribute(mark)?.split(" ") ?? []
    for (const key of (element.getAttribute(mark) ?? "").split(" ")) {
      if (!above.includes(key)) found.set(key, [...(found.get(key) ?? []), element])
    }
  }
  return found
}

/**
 * A copy of a card's slot (`TemplateCard.slot`), made ready as a listing's
 * items are (`readyForReading`, `linkLabelsShown`), without what the browser
 * drew nothing of inside it; its title, the outermost element of the copy
 * that shows the text of the copy of the card's own title link alone, where
 * the copy holds it, not another link to the story beside the card; where
 * that link leads (`destinationOf`); the name it gives, without white space;
 * and the stories the copy holds, its own among them, as a box of several
 * draws in one card (`storiesIn`), not a byline's or a line of a summary's.
 */
interface CardCopy {
  readonly copy: Element
  readonly title: Element | undefined
  readonly href: string
  readonly name: string
  readonly stories: ReadonlyArray<TitleLink>
}

/**
 * Where `href` leads, read against `base`, its fragment kept, as the stories
 * of one long page that links to each by its part (`#story-5`) are told
 * apart, but for an empty one; undefined for none.
 */
const destinationOf = (href: string | null | undefined, base: URL): string | undefined => {
  const url = href === null || href === undefined ? null : URL.parse(href.trim(), base)
  if (url === null) return undefined
  if (url.hash === "") url.hash = ""
  return url.href
}

/**
 * The page `href` leads to, read against `base`, without its fragment, as a
 * link to a part of a page leads to that page, but for a fragment that
 * routes a page of its own (`routeFragment`), as `#/stories/5`, and one
 * `keeps` says to keep, as one that names a story's own part of a page of
 * stories one after another (`#story-5`); undefined for none.
 */
const pageLinkedBy = (
  href: string | null | undefined,
  base: URL,
  keeps: (fragment: string) => boolean
): string | undefined => {
  const url = href === null || href === undefined ? null : URL.parse(href.trim(), base)
  if (url === null) return undefined
  if (!routeFragment.test(url.hash) && !keeps(url.hash)) url.hash = ""
  return url.href
}

/** Whether no parameter of the query both of the addresses `one` and `other` carry has another value in each. */
const agreeInQuery = (one: string, other: string): boolean => {
  const ones = URL.parse(one)?.searchParams
  const others = URL.parse(other)?.searchParams
  if (ones === undefined || others === undefined) return false
  return [...new Set(ones.keys())].every((key) =>
    !others.has(key) || ones.getAll(key).join("&") === others.getAll(key).join("&")
  )
}

/**
 * The name of the part of a page `fragment`, a URL's (`#story%3A5`), names,
 * as a browser finds that part: percent-decoded (`story:5`), or as written
 * where it does not decode.
 */
const nameOfFragment = (fragment: string): string => {
  const written = fragment.slice(1)
  return Option.getOrElse(decodePercent(written), () => written)
}

const decodePercent = Option.liftThrowable(decodeURIComponent)

/** `text` without its white space, so that texts written apart or together compare alike. */
const withoutSpaces = (text: string): string => text.replaceAll(/\s+/g, "")

/**
 * The copies of the cards of the page's listings (`TemplateCards.cards`),
 * by each card's index, undefined for one whose title link leads nowhere
 * (`TemplateCards.storyOf`), made before Readability rearranges the page:
 * each card once, however many listings it is a card of.
 */
const cardCopiesOf = (page: PageListings, cards: TemplateCards): ReadonlyArray<CardCopy | undefined> =>
  cards.cards.map(({ card, slot }) => {
    const link = titleLinkOf(card, page.shown)
    const href = cards.storyOf(link?.getAttribute("href"))
    if (link === undefined || href === undefined) return undefined
    // The card's own title link is marked while the slot is copied, so that its copy is found, not another link to
    // the story in the slot, as a "Listen" link beside the card.
    link.setAttribute(ownTitleMark, "")
    const copy = slot.cloneNode(true)
    link.removeAttribute(ownTitleMark)
    if (!isElement(copy)) return undefined
    unmarkItems(copy)
    const wrapper = wrapped(copy)
    readyForReading(wrapper)
    linkLabelsShown(wrapper)
    if (page.drawing !== undefined) leaveOutUndrawn(wrapper, page.drawing)
    const titleLink = wrapper.querySelector(`[${ownTitleMark}]`)
    titleLink?.removeAttribute(ownTitleMark)
    return {
      copy: wrapper,
      title: titleLink === null || withoutSpaces(titleLink.textContent ?? "") === ""
        ? undefined
        : titleOf(titleLink, wrapper),
      href,
      name: withoutSpaces(linkTitleOf(link)),
      stories: storiesIn(wrapper, cards)
    }
  })

// Marks a card's own title link while its slot is copied (`cardCopiesOf`).
const ownTitleMark = "data-xrio-own-title"

/**
 * The stories `root`, a card's copy, holds (`CardCopy.stories`): each title
 * link of it (`titleLinksIn`) that shows a name a card or a listed item gives
 * where it leads (`names`), and each link that shows no text, as a picture's,
 * beside such a name, in the outermost element around it inside `root` that
 * holds no link to another story, as `leaveOutGiven` reads a story's part:
 * a teaser that gives a story's headline beside its picture's link, or
 * beside a figure that holds the link and a credit or a caption.
 */
const storiesIn = (root: Element, cards: TemplateCards): ReadonlyArray<TitleLink> => {
  const { names, storyOf } = cards
  const named = titleLinksIn(root, storyOf).filter((story) =>
    names.get(story.destination)?.has(withoutSpaces(story.link.textContent ?? "")) === true
  )
  const storyLinks = [...root.querySelectorAll("a[href]")].flatMap((link) => {
    const destination = storyOf(link.getAttribute("href"))
    return destination === undefined || !names.has(destination) ? [] : [{ link, destination }]
  })
  const pictured = storyLinks.filter(({ link, destination }) => {
    if (withoutSpaces(link.textContent ?? "") !== "") return false
    let around = link
    for (
      let parent = link.parentElement;
      parent !== null && parent !== root &&
      storyLinks.every((other) => other.destination === destination || !parent?.contains(other.link));
      parent = parent.parentElement
    ) {
      around = parent
    }
    const text = withoutSpaces(around.textContent ?? "")
    return [...names.get(destination) ?? []].some((name) => text.includes(name))
  })
  return [...named, ...pictured]
}

/** The outermost element inside `root` around `link`, `link` among them, that shows its text and nothing more. */
const titleOf = (link: Element, root: Element): Element => {
  const text = withoutSpaces(link.textContent ?? "")
  let title = link
  for (
    let parent = link.parentElement;
    parent !== null && parent !== root && withoutSpaces(parent.textContent ?? "") === text;
    parent = parent.parentElement
  ) {
    title = parent
  }
  return title
}

/** The words, links and pictures of `parts`, by how often each holds each, as `losesParts` compares them. */
const partCountsOf = (parts: ReadonlyArray<Element>, base: URL) => {
  const links = new Map<string, number>()
  const pictures = new Map<string, number>()
  for (const part of parts) {
    for (const link of [part, ...part.querySelectorAll("a[href]")].filter((each) => each.matches("a[href]"))) {
      countKey(links, URL.parse(link.getAttribute("href") ?? "", base)?.href ?? "")
    }
    for (const picture of [part, ...part.querySelectorAll("img")].filter((each) => each.localName === "img")) {
      countKey(
        pictures,
        `${URL.parse(picture.getAttribute("src") ?? "", base)?.href ?? ""} ${picture.getAttribute("alt") ?? ""}`
      )
    }
  }
  // Text by text, since a part's text runs into the next element's where no space parts them.
  const words = wordCountsOf(
    parts.flatMap((part) => descendantsOf(part).filter(isText).map((node) => node.data)).join(" ")
  )
  return { links, pictures, words }
}

/** Whether `copy` holds each word, link and picture of `parts` at least as often (`partCountsOf`). */
const holdsAllOf = (copy: Element, parts: ReadonlyArray<Element>, base: URL): boolean => {
  const given = partCountsOf([copy], base)
  const held = partCountsOf(parts, base)
  return holdsAsOften(given.links, held.links) && holdsAsOften(given.pictures, held.pictures) &&
    holdsAsOften(given.words, held.words)
}

/** The index of the first of `sorted`, numbers in order, that `key` gives at least `at`. */
const firstAtLeast = <A>(sorted: ReadonlyArray<A>, key: (each: A) => number, at: number): number => {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const middle = (low + high) >> 1
    const each = sorted[middle]
    if (each !== undefined && key(each) < at) low = middle + 1
    else high = middle
  }
  return low
}

/** Of `anchors`, sorted by where they end, the last that ends before `at`, where one does. */
const lastEndingBefore = <A extends { readonly at: PagePlace }>(
  anchors: ReadonlyArray<A>,
  at: number
): ReadonlyArray<A> => [anchors[firstAtLeast(anchors, (each) => each.at.end, at) - 1]].flatMap((anchor) => anchor ?? [])

/** Of `anchors`, sorted by where they start, the first that starts after `at`, where one does. */
const firstStartingAfter = <A extends { readonly at: PagePlace }>(
  anchors: ReadonlyArray<A>,
  at: number
): ReadonlyArray<A> =>
  [anchors[firstAtLeast(anchors, (each) => each.at.start, at + 1)]].flatMap((anchor) => anchor ?? [])

// Block elements a link's line of text ends at (`lineTextOf`).
const lineBlocks: ReadonlySet<string> = new Set([
  "address",
  "article",
  "blockquote",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "li",
  "main",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "td",
  "th",
  "ul"
])

const lineBlockSelector = [...lineBlocks].join(", ")

/**
 * The text of the line `link` stands in: the text of the innermost block
 * around it (`lineBlocks`) outside the blocks inside that block, as a
 * summary's paragraph below a card's headline.
 */
const lineTextOf = (link: Element): string => {
  let block: Element = link
  while (block.parentElement !== null && !lineBlocks.has(block.localName)) block = block.parentElement
  return lineTextsOf(block).map((text) => text.data).join("")
}

/** The texts of `block` outside the blocks inside it (`lineBlocks`), in its order. */
const lineTextsOf = (block: Element): ReadonlyArray<Text> =>
  descendantsOf(block).filter((node): node is Text => {
    if (!isText(node)) return false
    for (let at = node.parentElement; at !== null && at !== block; at = at.parentElement) {
      if (lineBlocks.has(at.localName)) return false
    }
    return true
  })

/** The innermost block (`lineBlocks`) around `node`, where one is. */
const blockAround = (node: Node): Element | undefined => {
  let at = node.parentElement
  while (at !== null && !lineBlocks.has(at.localName)) at = at.parentElement
  return at ?? undefined
}

/**
 * The block of the page each text that shows something stands in (`blockAround`), where that block has a place
 * among the cards' (`TemplateCards.places`) outside the items and cards `markCards` marks: read before Readability
 * runs, which can put a block of its own in place of one of the page's, as a paragraph that holds the text of a plain
 * `<div>`, its texts moved into it, so that the new block takes the place of the one it replaced
 * (`placeOfReplaced`).
 */
const blocksOfTexts = (root: Element, cards: TemplateCards): ReadonlyMap<Text, Element> => {
  const blocks = new Map<Text, Element>()
  for (const node of descendantsOf(root)) {
    if (!isText(node) || node.data.trim() === "") continue
    const block = blockAround(node)
    if (block !== undefined && cards.places.has(block) && !block.matches(`[${cardItemsMark}], [${cardMark}]`)) {
      blocks.set(node, block)
    }
  }
  return blocks
}

/**
 * The place in the page's order of the block of the page that `block`, a
 * block of `content` that has none, replaced, where Readability put it in
 * that one's place: the block of the page the first of its texts stood in
 * (`blocksOfTexts`), where `content` no longer holds that one. Undefined
 * for a block whose texts stood in one `content` still holds, as a
 * paragraph Readability made of a part of a block that stays.
 */
const placeOfReplaced = (
  block: Element,
  content: Element,
  cards: TemplateCards,
  blocks: ReadonlyMap<Text, Element>
): PagePlace | undefined => {
  const replaced = lineTextsOf(block).flatMap((text) => blocks.get(text) ?? [])[0]
  return replaced === undefined || content.contains(replaced) ? undefined : cards.places.get(replaced)
}

/** A title link (`titleLinksIn`) and the story it leads to (`TemplateCards.storyOf`). */
interface TitleLink {
  readonly link: Element
  readonly destination: string
}

/**
 * The title links under `root`: each link that shows text that is at least
 * half of its line's (`lineTextOf`), as a card's headline, not a link in a
 * summary's prose or a picture's, with the story it leads to (`storyOf`).
 */
const titleLinksIn = (
  root: Element,
  storyOf: TemplateCards["storyOf"]
): ReadonlyArray<TitleLink> =>
  [...root.querySelectorAll("a[href]")].flatMap((link) => {
    const destination = storyOf(link.getAttribute("href"))
    if (destination === undefined) return []
    const text = withoutSpaces(link.textContent ?? "")
    return text !== "" && text.length * 2 >= withoutSpaces(lineTextOf(link)).length ? [{ link, destination }] : []
  })

/**
 * The stories `content`, the main content taken, gives already, by the
 * story each of its links leads to (`TemplateCards.storyOf`): the title link
 * of a card or a listed item (`titleLinkMark`), as a story both in a lead box
 * and in the feed, under any headline; a link that shows a name a card or a listed item
 * gives that story (`names`), as a summary that names a story by its
 * headline's link, inside a heading or not; and a heading of such a name with
 * no link, where it stands with a link there (`headedLinksOf`), as a card
 * whose headline the main content keeps as a heading beside its picture's
 * link: by a link that shows the heading's name, by one that shows other text
 * where every link that stands with it leads to one place, and by one that
 * shows no text, as a picture's, where every such link leads to one place. A
 * link that fills a line of a summary, as "Read earlier coverage", gives no
 * story, nor does one inside a heading that shows other words, as "Further
 * reading", nor a heading that only shares a story's name, as a section's.
 */
const givenIn = (content: Element, cards: TemplateCards): Set<string> => {
  const { names, storyOf } = cards
  const given = new Set<string>()
  for (const link of content.querySelectorAll("a[href]")) {
    const destination = storyOf(link.getAttribute("href"))
    if (destination === undefined) continue
    const text = withoutSpaces(link.textContent ?? "")
    if (link.hasAttribute(titleLinkMark) || names.get(destination)?.has(text) === true) given.add(destination)
  }
  for (const heading of content.querySelectorAll(headingNames)) {
    if (heading.querySelector("a[href]") !== null) continue
    const name = withoutSpaces(heading.textContent ?? "")
    const links = headedLinksOf(heading, content).flatMap((link) => {
      const destination = storyOf(link.getAttribute("href"))
      return destination === undefined ? [] : [{ link, destination }]
    })
    // Where they lead to several places, as a card's picture link beside a link to a second report of the same name,
    // a link that shows other text names its own story, and links that show no text, as a picture's beside a second
    // report's picture, name the heading's only where they all lead to one place.
    const textOf = (link: Element) => withoutSpaces(link.textContent ?? "")
    const several = new Set(links.map(({ destination }) => destination)).size > 1
    const pictured = new Set(links.flatMap(({ link, destination }) => textOf(link) === "" ? [destination] : []))
    for (const { link, destination } of links) {
      const text = textOf(link)
      const namesStory = text === name || (text === "" ? pictured.size === 1 : !several)
      if (namesStory && names.get(destination)?.has(name) === true) given.add(destination)
    }
  }
  return given
}

// The headings a story's name, or a box's, can stand in.
const headingNames = "h1, h2, h3, h4, h5, h6"

/** The rank of a heading of `headingNames`, 1 for an `<h1>`, the highest. */
const rankOf = (heading: Element): number => Number(heading.localName.slice(1))

/**
 * The links that stand with `heading`, a heading with no link, inside
 * `content`: those of the innermost element around it that holds a link,
 * where that element holds no other heading that shows text, as a card's
 * headline beside its picture's link; none for a section's heading, whose
 * element holds its cards' headings too, or none of their links.
 */
const headedLinksOf = (heading: Element, content: Element): ReadonlyArray<Element> => {
  let holder = heading.parentElement
  while (holder !== null && holder.querySelector("a[href]") === null) {
    if (holder === content) return []
    holder = holder.parentElement
  }
  if (holder === null || !content.contains(holder)) return []
  const others = [...holder.querySelectorAll(headingNames)].filter((other) =>
    other !== heading && withoutSpaces(other.textContent ?? "") !== ""
  )
  return others.length > 0 ? [] : [...holder.querySelectorAll("a[href]")]
}

/**
 * Takes out of `copy`, a card's copy, each story it holds (`CardCopy.stories`)
 * but its own that `leavesOut` says to, as one the main content or another
 * card gives: the outermost element of the copy around the story's title link
 * that holds no title link that leads elsewhere, as one entry of a box of
 * several, so that no story is given twice.
 */
const leaveOutGiven = (copy: CardCopy, leavesOut: (destination: string) => boolean): void => {
  for (const { link, destination } of copy.stories) {
    if (destination === copy.href || !leavesOut(destination)) continue
    let part = link
    for (
      let parent = link.parentElement;
      parent !== null && parent !== copy.copy &&
      copy.stories.every((story) => story.destination === destination || !parent?.contains(story.link));
      parent = parent.parentElement
    ) {
      part = parent
    }
    part.remove()
  }
}

/**
 * The steps that add to `content`, the main content taken, the cards
 * (`cards`, their copies `copies`, by the card's index) of each listing at
 * least half of whose items it holds a part of (`cardItemsMark`), each where
 * the page shows it, in the page's order (`TemplateCard.at`): in place of
 * what it holds of the card (`cardMark`), as a lead story's date where
 * Readability left out its headline's link, where the card's copy holds all
 * of that (`holdsAllOf`); else, where the copy would leave some of it out,
 * as a menu of the story's formats or a note a closed `<details>` folds,
 * the card's title before it, the rest kept as it is; else after the last
 * of what `content` holds that the page shows before the card, among the
 * heading it stands under, the listing's items, the cards placed or kept,
 * its listing's or another's, and the blocks that keep their place from the
 * page, as a box of the page's own words, or that Readability put in the
 * place of one, read by the blocks of the page's texts (`textBlocks`,
 * `placeOfReplaced`); or before the first it holds that the page shows
 * after it. A card whose story `content` gives, read against `base`
 * (`givenIn`), as a story both in a lead box and in the feed, is given
 * already, and is
 * not added. A card's copy leaves out each story `content` or a card added
 * before it gives, and each a card added outside it gives in its own place
 * (`leaveOutGiven`), not one whose own card it holds, as a box of three
 * stories, each a card of another template; the stories left in it are
 * given once the copy is added, not where only its title is. A listing
 * given in part is a pick's, not the listing a reader came for, and gets
 * none. The steps run in their order; none where no card is added.
 */
const cardsToAdd = (
  content: Element,
  page: PageListings,
  cards: TemplateCards,
  copies: ReadonlyArray<CardCopy | undefined>,
  textBlocks: ReadonlyMap<Text, Element>,
  base: URL
): ReadonlyArray<() => void> => {
  const given = givenIn(content, cards)
  const itemsHeld = outermostByKey(content, cardItemsMark)
  const cardsHeld = outermostByKey(content, cardMark)
  const headingsHeld = outermostByKey(content, cardHeadingMark)
  // The listings whose cards are added, each with where the content holds its items: those at least half of whose
  // items it holds a part of.
  const listingsTaken = page.listings.flatMap((listing, listingIndex) => {
    const ofListing = cards.ofListing.get(listing)
    if (ofListing === undefined) return []
    const items = ofListing.items.flatMap((at, item) => {
      const parts = itemsHeld.get(`${listingIndex}.${item}`) ?? []
      const [first] = parts
      const last = parts.at(-1)
      return first === undefined || last === undefined ? [] : [{ at, first, last }]
    })
    return items.length === 0 || items.length * 2 < ofListing.items.length ? [] : [{ ofListing, items }]
  })
  // The slots of the cards added with their titles, by where each leads, so that another card's copy leaves out a story
  // a card outside it gives itself, in its own place, as a story a digest card before it also names; not one whose own
  // card it holds, as a box of three stories, each a card of another template.
  const ownStories = new Map<string, Array<Element>>()
  for (const { ofListing } of listingsTaken) {
    for (const index of ofListing.cards) {
      const copy = copies[index]
      const slot = cards.cards[index]?.slot
      if (copy === undefined || slot === undefined || copy.title === undefined || copy.name === "") continue
      if (!given.has(copy.href)) ownStories.set(copy.href, [...(ownStories.get(copy.href) ?? []), slot])
    }
  }
  // Where each card stands in `content`, by its index, once placed or as `content` holds it: its first and last node.
  const placed = new Map<number, { readonly first: Node; readonly last: Node }>()
  for (const [key, parts] of cardsHeld) {
    const [first] = parts
    const last = parts.at(-1)
    if (first !== undefined && last !== undefined) placed.set(Number(key), { first, last })
  }
  // The blocks of `content` that keep their place in the page's order, outside the items and cards marked, each a place
  // a card can follow or go before, as a box of the page's own words between the items and the cards, and those
  // Readability put in the place of one, as a paragraph it made of a plain `<div>` (`placeOfReplaced`).
  const blocks = [...content.querySelectorAll(lineBlockSelector)].flatMap((block) => {
    const at = cards.places.get(block) ?? placeOfReplaced(block, content, cards, textBlocks)
    return at === undefined || block.closest(`[${cardItemsMark}], [${cardMark}]`) !== null
      ? []
      : [{ at, first: block, last: block }]
  })
  // Those a card can follow, by where they end, and those it can go before, by where they start.
  const blocksBefore = blocks.toSorted((one, other) => one.at.end - other.at.end)
  const blocksAfter = blocks.toSorted((one, other) => one.at.start - other.at.start)
  const steps: Array<() => void> = []
  // The boxes whose label is given (`TemplateCard.label`).
  const labelled = new Set<Element>()
  // The label of the box a card of another design stands in, given as a heading above the first of its cards placed,
  // `node` once the steps before have placed it, unless the content keeps the part of the box it stands in, as
  // Readability can keep a box's head, or the card's own copy holds it.
  const labelBefore = (card: TemplateCard, node: Node | undefined): void => {
    const { label } = card
    if (label === undefined || !label.given || node === undefined || labelled.has(label.box)) return
    labelled.add(label.box)
    steps.push(() => {
      if (content.querySelector(`[${boxLabelMark}~="${label.key}"]`) !== null) return
      const heading = content.ownerDocument.createElement(`h${label.rank}`)
      heading.textContent = label.text
      node.parentNode?.insertBefore(heading, node)
    })
  }
  for (const { ofListing, items } of listingsTaken) {
    for (const index of ofListing.cards) {
      const card = cards.cards[index]
      const copy = copies[index]
      if (card === undefined || copy === undefined || given.has(copy.href) || copy.name === "") continue
      leaveOutGiven(
        copy,
        (destination) =>
          given.has(destination) ||
          ownStories.get(destination)?.some((slot) => !card.slot.contains(slot)) === true
      )
      given.add(copy.href)
      // The stories left in the copy are given only where the copy is.
      const claim = () => {
        for (const { link, destination } of copy.stories) if (copy.copy.contains(link)) given.add(destination)
      }
      const shell = cardsHeld.get(String(index)) ?? []
      const [first] = shell
      if (first !== undefined) {
        if (holdsAllOf(copy.copy, shell, base)) {
          claim()
          const nodes = childrenOf(copy.copy)
          steps.push(() => {
            for (const part of shell.slice(1)) part.remove()
            first.replaceWith(...nodes)
          })
          const [firstNode] = nodes
          const lastNode = nodes.at(-1)
          if (firstNode !== undefined && lastNode !== undefined) placed.set(index, { first: firstNode, last: lastNode })
          labelBefore(card, firstNode)
        } else if (copy.title !== undefined) {
          const title = copy.title.cloneNode(true)
          steps.push(() => first.before(title))
          placed.set(index, { first: title, last: shell.at(-1) ?? first })
          labelBefore(card, title)
        }
        continue
      }
      const heading = headingsHeld.get(String(index))?.[0]
      const anchors: ReadonlyArray<{ readonly at: PagePlace; readonly first: Node; readonly last: Node }> = [
        ...items,
        ...lastEndingBefore(blocksBefore, card.at.start),
        ...firstStartingAfter(blocksAfter, card.at.start),
        ...[...placed].flatMap(([other, where]) => {
          const at = cards.cards[other]?.at
          return other === index || at === undefined ? [] : [{ at, ...where }]
        }),
        ...(heading === undefined || card.heading === undefined
          ? []
          : [{ at: card.heading.at, first: heading, last: heading }])
      ]
      // The last that ends before the card, and else the first that starts after it.
      const before = anchors.filter((anchor) => anchor.at.end < card.at.start)
        .toSorted((one, other) => other.at.end - one.at.end)[0]
      const after = anchors.filter((anchor) => anchor.at.start > card.at.start)
        .toSorted((one, other) => one.at.start - other.at.start)[0]
      const element = copy.copy
      if (before !== undefined) steps.push(() => before.last.parentNode?.insertBefore(element, before.last.nextSibling))
      else if (after !== undefined) steps.push(() => after.first.parentNode?.insertBefore(element, after.first))
      else continue
      labelBefore(card, element)
      claim()
      placed.set(index, { first: element, last: element })
    }
  }
  return steps
}

/**
 * Copies of `taken`'s pick and of the pick as Readability gave it, where the
 * content holds them, made before cards are added to the content
 * (`cardsToAdd`); the pick as Readability gave it is found in the pick's copy
 * by its place, where the pick holds it.
 */
const withoutCards = (taken: Taken): { readonly pick: Element; readonly picked?: Element } => {
  const { content, pick, picked } = taken
  const pickCopy = pick.cloneNode(true)
  if (!content.contains(pick) || !isElement(pickCopy)) return picked === undefined ? { pick } : { pick, picked }
  if (picked === undefined) return { pick: pickCopy }
  const path: Array<number> = []
  for (let node: Element = picked; node !== pick;) {
    const parent = node.parentElement
    if (parent === null) return { pick: pickCopy, picked: copyOf(picked) }
    path.unshift(childrenOf(parent).indexOf(node))
    node = parent
  }
  const pickedCopy = path.reduce<Node | undefined>(
    (node, at) => node === undefined ? undefined : childrenOf(node)[at],
    pickCopy
  )
  return { pick: pickCopy, picked: pickedCopy !== undefined && isElement(pickedCopy) ? pickedCopy : copyOf(picked) }
}

/** A copy of `element`, inside nothing. */
const copyOf = (element: Element): Element => {
  const copy = element.cloneNode(true)
  return isElement(copy) ? copy : element
}

// A box of links holds at least this many, as a box of related posts does.
const leastBoxLinks = 3

/** Whether an element is a box of links: mostly links (`isMostlyLinks`), and at least `leastBoxLinks` of them. */
const isBoxOfLinks = (element: Element): boolean =>
  isMostlyLinks(element) && element.querySelectorAll("a[href]").length >= leastBoxLinks

/**
 * Makes a copy of a part of the page ready to be read as Readability makes
 * its pick: with the images a `<noscript>` holds recovered
 * (`recoverNoscriptImages`), and every `<noscript>` left removed, as a
 * tracking pixel's, which hold only a single image once a page that ran no
 * scripts has had the others unwrapped; without what a reader does not see
 * (`isUnseen`) or what a closed `<details>` folds (`isFolded`), its text
 * included; without the parts beside its content that are boxes of links,
 * as related links inside a listed item (`isBesideContent`, `isBoxOfLinks`),
 * while one that tells of the item, as how to reach its venue beside a link
 * to book, is the item's own; with the images a page loads
 * lazily given their real address (`loadLazyImages`); with each link
 * that wraps a whole card made a title link above the card's text
 * (`unwrapCardLinks`).
 */
const readyForReading = (root: Element): void => {
  recoverNoscriptImages(root)
  for (const noscript of root.querySelectorAll("noscript")) noscript.remove()
  for (const part of root.querySelectorAll("*")) {
    if (isUnseen(part) || (isBesideContent(part) && isBoxOfLinks(part))) part.remove()
  }
  for (const node of descendantsOf(root)) {
    if (isFolded(node)) node.parentNode?.removeChild(node)
  }
  loadLazyImages(root)
  unwrapCardLinks(root)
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
 * what an inline style hides go, as `removeUnseenToReadability` says; and
 * the text of its shown dialogs, of its footer, of its frame and of its main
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
 * a listing gives the listing instead, and one built around several of its
 * items gets them all, whole (`listedOrPicked`), its items named where
 * only a picture link's label names them (`MainContent.itemNames`), as read
 * on the page at `options.pageUrl`, a pick that left out most of its
 * items' titles gets them whole, and a pick beside the page's largest
 * listing gets that listing after it, unless `options.declared` says the
 * page declares its content one work of its own (`declaredContentOf`);
 * where it declares a search's results or a collection, its own listing is
 * read so (`ownListingOf`); without, the pick is Readability's. A listing
 * under the page's own heading outside its main regions is read too
 * (`underHeadingOf`) unless `options.underHeading` is false, as where what
 * the browser drew of it cannot be checked. The other cards of the listings'
 * templates the page shows are added where it shows them (`cardsToAdd`),
 * unless `options.addsCards` is false, as where a browser drew the page and
 * what it drew is not read in this search: then none is, and
 * `MainContent.cardsLeftOut` says whether some would be.
 */
export const mainContentOf = (
  document: Document,
  base: URL,
  options: {
    readonly scriptsRan: boolean
    readonly listings: boolean
    readonly pageUrl: URL
    readonly declared: DeclaredContent
    readonly drawing?: CopyDrawing
    readonly underHeading?: boolean
    readonly addsCards?: boolean
  }
): MainContent | undefined => {
  if (!options.scriptsRan) unwrapNoscript(document, isSingleImage)
  putTitleAloneInHead(document)
  removeTextareas(document)
  for (const heading of document.querySelectorAll("h1")) heading.setAttribute(topHeadingMark, "")
  const shownBehind = showBehindModal(document)
  const modalLength = removeModals(document)
  removeUnseenToReadability(document)
  const pageLength = partLengthOf(document.querySelector("body") ?? document.documentElement)
  const { hasMain, frameLength, underHeading } = markParts(
    document,
    pageLength,
    options.drawing,
    options.underHeading !== false
  )
  const headings = headingsOf(document)
  const listings = options.listings
    ? listingsIn(document, pageLength, options.drawing, { ...options, base, underHeading })
    : { listings: [], shown: { lengthOf: () => 0, isShown: () => false }, pageLength }
  const marks = markItems(listings.listings, listings.shown)
  markHeadings(listings.listings, (listing) => listings.headings?.get(listing))
  const cards = listings.cards
  const cardCopies = cards === undefined ? [] : cardCopiesOf(listings, cards)
  if (cards !== undefined) markCards(listings, cards)
  const listingCopies = copiesOf(listings.listings)
  const textBlocks = cards === undefined ? new Map<Text, Element>() : blocksOfTexts(document.documentElement, cards)
  const article = new Readability<Node>(document, { serializer: (node) => node }).parse()
  const picked = article?.content
  if (picked === null || picked === undefined || !isElement(picked)) return undefined
  const titleText = collapseWhiteSpace(article?.title ?? "")
  const title = titleText === "" ? undefined : titleText
  const taken = listedOrPicked(
    picked,
    listings,
    listingCopies,
    marks,
    options.pageUrl,
    // A page that also declares itself a list of others' works is read as one, as its listings are.
    options.declared.ownWork && !options.declared.listing,
    title
  )
  const { content, shares, itemNames, underHeading: listedUnderHeading } = taken
  // A main content too short to be taken gives the whole page, as before, which holds the cards.
  const found = cards === undefined || !isLongEnough(partLengthOf(content), pageLength)
    ? []
    : cardsToAdd(content, listings, cards, cardCopies, textBlocks, base)
  const cardsLeftOut = options.addsCards === false && found.length > 0
  const steps = cardsLeftOut ? [] : found
  // The pick, and the pick as Readability gave it, stay as they were without the cards, which tell nothing of the page's
  // heading or of a dialog: copies of them where the content holds them.
  const { pick, picked: asPicked } = steps.length === 0 ? taken : withoutCards(taken)
  for (const step of steps) step()
  if (cards !== undefined) {
    for (const root of [content, pick, ...(asPicked === undefined ? [] : [asPicked])]) unmarkCards(root)
  }
  const { mostlyDialog, mostlyFooter, mostlyFrame, mostlyOutsideMain, outsideFrameLength } = shares
  const fromDialog = mostlyDialog || (!shownBehind && modalLength > 0 && isMostlyLinks(asPicked ?? pick))
  // A copy of the pick takes what the content's parts take, as the pick it stands for does inside the content.
  for (const root of pick === taken.pick ? [content] : [content, pick]) {
    for (const heading of root.querySelectorAll(`[${topHeadingMark}]`)) retag(heading, "h1")
    turnStrayTablePartsIntoDivs(root)
    absolutizeUrls(root, base)
  }
  return {
    element: content,
    pick,
    ...(asPicked === undefined ? {} : { picked: asPicked }),
    ...(listedUnderHeading === undefined ? {} : { underHeading: listedUnderHeading }),
    ...(cardsLeftOut ? { cardsLeftOut } : {}),
    title,
    fromDialog,
    fromFooter: mostlyFooter,
    fromFrame: mostlyFrame &&
      outsideFrameLength + restoredHeadingLengthOf(headings, title, pick) < pageLength - frameLength,
    outsideMain: hasMain && mostlyOutsideMain,
    itemNames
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
  readonly text: string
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
    outsideFrameLength: isShownElement(heading) && heading.closest(`[${frameMark}]`) === null &&
        heading.querySelector(`[${footerTextMark}]`) === null && heading.closest(`[${footerTextMark}]`) === null
      ? partLengthOf(heading)
      : 0
  }))

/**
 * The text outside the page's frame that a heading of `headings` shows, when
 * Readability took it out of its pick for repeating `title`
 * (`removedHeadingOf`) and Markdown and text put it back above it, since the
 * pick as the content holds it, `pick` (`MainContent.pick`), shows no
 * heading of its text (`headingFor` in Reading.ts); none otherwise.
 */
const restoredHeadingLengthOf = (
  headings: ReadonlyArray<PageHeading>,
  title: string | undefined,
  pick: Element
): number => {
  if (title === undefined) return 0
  const removed = headings.find((heading) => repeatsTitle(title, heading.text))
  if (removed === undefined) return 0
  const shown = [...pick.querySelectorAll("h1, h2, h3, h4, h5, h6")]
    .some((heading) => collapseWhiteSpace(heading.textContent ?? "") === removed.text)
  return shown ? 0 : removed.outsideFrameLength
}

// Marks each element of the copy Readability reads with the index, in
// `markPlaces`'s list, of the element in its place in the page the copy was
// taken from, so that the pick shows where in the page its parts were. An
// attribute, as `itemsMark` is, since Readability carries an element's
// attributes when it changes its tag, and reads a short pick's page again
// from what linkedom writes, which keeps no element of the first read; it
// scores an element by its tag, class and id, so the mark leaves its pick as
// it was.
const placeMark = "data-xrio-place"

/** The elements of a page, each at the index `placeMark` gives the element in its place in a copy of it. */
export type Places = ReadonlyArray<Element>

/**
 * Marks each element of `copy`, a copy of `page` taken before `page` lost
 * its `<noscript>`s and its own `<title>`s (`removeNoscript`, `titlesOf`),
 * with its place in `page` (`placeMark`), and returns the places. A page
 * whose tree does not match its copy's so, as one whose `<noscript>`s were
 * unwrapped, gets no places, and its copy no marks.
 */
export const markPlaces = (copy: Document, page: Document): Places => {
  const places: Array<Element> = []
  const titles: ReadonlySet<Element> = new Set(titlesOf(copy))
  const pending: Array<readonly [Element, Element]> = [[copy.documentElement, page.documentElement]]
  for (let pair = pending.pop(); pair !== undefined; pair = pending.pop()) {
    const [fromCopy, fromPage] = pair
    const copyChildren = [...fromCopy.children].filter((child) => !titles.has(child) && child.localName !== "noscript")
    const pageChildren = [...fromPage.children]
    if (
      copyChildren.length !== pageChildren.length ||
      copyChildren.some((child, index) => child.localName !== pageChildren[index]?.localName)
    ) {
      unmarkPlaces(copy.documentElement)
      return []
    }
    fromCopy.setAttribute(placeMark, String(places.length))
    places.push(fromPage)
    copyChildren.forEach((child, index) => {
      const other = pageChildren[index]
      if (other !== undefined) pending.push([child, other])
    })
  }
  return places
}

/**
 * What the browser drew of a copy of the page that `markPlaces` marked, by
 * each element in its place in the page (`places`) and what the browser
 * said it drew of it (`drawn`): nothing undrawn of an element with no
 * place.
 */
export const drawingByPlaces = (places: Places, drawn: DrawnParts): CopyDrawing => {
  const placeOf = (element: Element): Element | undefined => {
    const mark = element.getAttribute(placeMark)
    return mark === null ? undefined : places[Number(mark)]
  }
  return {
    undrawn: (element) => {
      const place = placeOf(element)
      return place !== undefined && isUndrawnIn(drawn, place)
    },
    runsOf: (element) => {
      const place = placeOf(element)
      return place === undefined ? undefined : drawn.undrawnText.get(place)
    }
  }
}

/** Takes the marks `markPlaces` gave off `root` and every element inside it. */
export const unmarkPlaces = (root: Element): void => {
  for (const element of [root, ...root.querySelectorAll(`[${placeMark}]`)]) element.removeAttribute(placeMark)
}

/** The innermost element that holds all of `elements`; undefined for none. */
const innermostHolderOf = (elements: ReadonlyArray<Element>): Element | undefined => {
  let holder: Element | null | undefined = elements[0]
  for (const element of elements) {
    while (holder !== null && holder !== undefined && !holder.contains(element)) holder = holder.parentElement
  }
  return holder ?? undefined
}

// Marks the page's heading and the pick's parts in the copy of their region,
// so that a part of the frame that holds any of them stays.
const regionKeptMark = "data-xrio-region-kept"

// Marks the pick's parts in the copy of their region, beside `regionKeptMark`,
// so that what the browser did not draw inside them stays, as the pick gives
// it.
const pickPartMark = "data-xrio-pick-part"

// Mark, in the copy of the heading's region, what the browser drew nothing
// of, and the elements whose own text it did not all draw (`DrawnParts`),
// this one by the place of their runs in a list of them.
const undrawnMark = "data-xrio-undrawn"
const undrawnTextMark = "data-xrio-undrawn-text"
// Marks an element of the copy with the places, among the texts right inside it, of the text cleaning put in place of
// what the browser drew nothing of (`DrawnParts.standIns`).
const standInsMark = "data-xrio-stand-ins"
// Marks the links of the page's listed items in the copy of their region with the names of the pick's copies of them
// (`MainContent.itemNames`), so that the region's copy of each is named as the pick's is.
const itemNameMark = "data-xrio-item-name"
const regionMarks = [regionKeptMark, pickPartMark, undrawnMark, undrawnTextMark, standInsMark, itemNameMark]

/**
 * A copy of `region`, a part of the page around its own heading, made by
 * `copy`, as `headingRegionOf` gives it: ready to be read as Readability
 * makes its pick, with the images a `<noscript>` holds recovered
 * (`recoverNoscriptImages`) and those a page loads lazily given their real
 * address (`loadLazyImages`); without what a reader does not see
 * (`isUnseen`, `isFolded`), `<noscript>`, dialogs, the page's own
 * `<title>`s, put back with its `<noscript>`s, and the parts of the page's
 * own frame (`isPageFrame`), but the side panels that are no box of links
 * (`isSidePanel`, `isBoxOfLinks`), as a note beside the content, which
 * Readability leaves out of its pick and the page shows as its own. Nothing
 * that is or holds `heading` or one of `parts`, the pick's, or shows only
 * text that `pickText`, the pick's, holds, is taken out, whatever it is, so
 * that what the pick gives stays in its place in the region where it can.
 *
 * Where `drawn` gives what the browser drew of the page, the copy is also
 * without what it drew nothing of, and without the runs of text right
 * inside an element, the region's own and the heading included, that it did
 * not draw (`DrawnParts`), whatever text they show, but for what Readability
 * kept: `parts`, every element of the page whose copy is in the pick, and
 * the text right inside each, and the heading whole where `headingIsPicks`
 * says it is the title the pick is given under, stay as the pick gives
 * them, so that a block
 * of the pick stands in the region as it is in the pick, while what
 * Readability left out of a part, as a notice a class hides inside a
 * section it kept, goes as anywhere else in the region. Of an element it
 * drew nothing of, only the parts of the pick in it stay, with what holds
 * them. Undefined, so that the pick is given alone, where a run of text the
 * browser did not draw cannot be placed in the copy, as where cleaning the
 * page turned an image's `alt` beside it into text. The marks this needs
 * are the copy's own: an element of the page that carries one of their
 * names gives the copy none of it.
 *
 * Given with the copy are the names of the copies of `names`' links, the
 * page's links of the listed items the pick names (`MainContent.itemNames`),
 * not yet written in them, so that the copy is measured as the page shows
 * it.
 */
const regionCopyOf = (
  region: Element,
  heading: Element,
  parts: ReadonlyArray<Element>,
  headingIsPicks: boolean,
  copy: (element: Element) => Node,
  pickText: string,
  drawn: DrawnParts | undefined,
  names: ItemNames
): { readonly copied: Element; readonly names: ItemNames } | undefined => {
  const undrawnTexts: Array<ReadonlyArray<Run>> = []
  // The heading, where it is the pick's title, stands whole as a part of the pick, every element in it.
  const picks = headingIsPicks ? [heading, ...heading.querySelectorAll("*"), ...parts] : parts
  const marked: Array<readonly [Element, string, string]> = [
    [heading, regionKeptMark, ""],
    ...parts.map((element) => [element, regionKeptMark, ""] as const),
    ...picks.map((element) => [element, pickPartMark, ""] as const),
    ...[...drawn?.undrawn ?? []].filter((element) => region.contains(element)).map((element) =>
      [element, undrawnMark, ""] as const
    ),
    ...[...drawn?.undrawnText ?? []].filter(([element]) => region.contains(element)).map(([element, runs]) =>
      [element, undrawnTextMark, String(undrawnTexts.push(runs) - 1)] as const
    ),
    ...standInsIn(region, drawn?.standIns ?? noTexts),
    ...[...names].filter(([link]) => region.contains(link)).map(([link, name]) => [link, itemNameMark, name] as const)
  ]
  // The page's own attributes of the marks' names, set aside while the region is copied.
  const pagesOwn = [region, ...region.querySelectorAll("*")].flatMap((element) =>
    regionMarks.flatMap((mark) => {
      const value = element.getAttribute(mark)
      return value === null ? [] : [[element, mark, value] as const]
    })
  )
  for (const [element, mark] of pagesOwn) element.removeAttribute(mark)
  for (const [element, mark, value] of marked) element.setAttribute(mark, value)
  const copied = copy(region)
  for (const [element, mark] of marked) element.removeAttribute(mark)
  for (const [element, mark, value] of pagesOwn) element.setAttribute(mark, value)
  if (!isElement(copied)) return undefined
  recoverNoscriptImages(copied)
  // What holds the heading or a part of the pick, by its marks, or shows only text the pick shows, as text
  // Readability moved into an element of its own, which carries no mark.
  const holdsKept = (node: Node): boolean => {
    if (isElement(node) && holdsMark(node, regionKeptMark)) return true
    const shown = isElement(node) ? shownTextOf(node) : collapseWhiteSpace(node.textContent ?? "")
    return shown !== "" && pickText.includes(shown)
  }
  for (const part of copied.querySelectorAll("*")) {
    if (!copied.contains(part)) continue
    if (part.hasAttribute(undrawnMark)) {
      if (holdsMark(part, pickPartMark)) keepOnlyPickParts(part)
      else part.remove()
      continue
    }
    const frame = isPageFrame(part) && (!isSidePanel(part) || isBoxOfLinks(part))
    const title = part.localName === "title" && isHtmlElement(part) && isAPageTitle(part)
    if ((isUnseen(part) || isNoscript(part) || isDialog(part) || title || frame) && !holdsKept(part)) part.remove()
  }
  // The text cleaning put in place of what the browser drew nothing of, before the runs are placed, as the browser's
  // runs do not hold it; but for the pick's own text.
  for (const part of [copied, ...copied.querySelectorAll(`[${standInsMark}]`)]) {
    const places = part.getAttribute(standInsMark)
    if (places === null || part.hasAttribute(pickPartMark)) continue
    const texts = childrenOf(part).filter(isText)
    for (const at of places.split(",")) texts[Number(at)]?.remove()
  }
  for (const part of [copied, ...copied.querySelectorAll(`[${undrawnTextMark}]`)]) {
    const runs = undrawnTexts[Number(part.getAttribute(undrawnTextMark) ?? Number.NaN)]
    if (runs === undefined || part.hasAttribute(pickPartMark)) continue
    const placed = undrawnRunsIn(part, runs)
    if (placed === undefined) return undefined
    cutRuns(placed)
  }
  for (const node of descendantsOf(copied)) {
    if (isFolded(node) && !holdsKept(node)) node.parentNode?.removeChild(node)
  }
  const copiedNames = new Map(
    [copied, ...copied.querySelectorAll(`[${itemNameMark}]`)].flatMap((link) => {
      const name = link.getAttribute(itemNameMark)
      return name === null ? [] : [[link, name] as const]
    })
  )
  for (const mark of regionMarks) {
    for (const element of copied.querySelectorAll(`[${mark}]`)) element.removeAttribute(mark)
    copied.removeAttribute(mark)
  }
  loadLazyImages(copied)
  return { copied, names: copiedNames }
}

const noTexts: ReadonlySet<Text> = new Set()

/**
 * The marks of `standIns` inside `region` (`standInsMark`): on the element
 * each stands right inside, the places of those it holds among the texts
 * right inside it, which a copy keeps.
 */
const standInsIn = (region: Element, standIns: ReadonlySet<Text>): Array<readonly [Element, string, string]> => {
  const places = new Map<Element, Array<number>>()
  for (const text of standIns) {
    const parent = text.parentElement
    if (parent === null || !region.contains(parent)) continue
    places.set(parent, [...places.get(parent) ?? [], childrenOf(parent).filter(isText).indexOf(text)])
  }
  return [...places].map(([element, at]) => [element, standInsMark, at.join(",")] as const)
}

/** Whether `element` is or holds an element that carries `mark` in the region's copy. */
const holdsMark = (element: Element, mark: string): boolean =>
  element.hasAttribute(mark) || element.querySelector(`[${mark}]`) !== null

/**
 * Takes out of `element`, which a browser drew nothing of and which is or
 * holds parts of the pick, all but those parts, the text right inside each,
 * and what holds them, by their marks.
 */
const keepOnlyPickParts = (element: Element): void => {
  const pending: Array<Element> = [element]
  for (let holder = pending.pop(); holder !== undefined; holder = pending.pop()) {
    const picks = holder.hasAttribute(pickPartMark)
    for (const child of childrenOf(holder)) {
      if (isElement(child)) {
        if (holdsMark(child, pickPartMark)) pending.push(child)
        else child.remove()
      } else if (isText(child) && !picks) {
        child.remove()
      }
    }
  }
}

// The role of a side panel beside the page's content.
const sidePanelRoles: ReadonlySet<string> = new Set(["complementary"])

/** Whether an element is a side panel of the page's frame: an `<aside>`, or one with its role. */
const isSidePanel = (element: Element): boolean => element.localName === "aside" || hasRoleIn(element, sidePanelRoles)

/** Whether a region shows at least twice the text a pick of `pickLength` shows, as `headingRegionOf` asks. */
const showsTwice = (region: Element, pickLength: number): boolean => shownTextLengthOf(region) >= 2 * pickLength

// The elements that part a heading's words where they stand: a line break,
// and the blocks a heading may hold, as a `role="heading"` element's `<div>`s.
const partsWords: ReadonlySet<string> = new Set(["br", "div", "p", "li", "section", "header", "footer", "table", "tr"])

/**
 * The text a reader sees of `node`, outside what a reader does not see, as
 * `unseen` reads it (`isHidden` unless given), each text's as `dataOf` reads
 * it (its own unless given), as a reader reads it: inline text joined as it is, so that a
 * word in two elements, as `<strong>Harbor</strong>Fest`, or with a place to
 * break it, as `Har<wbr>bor`, stays one word, and a space where a line break
 * or a block stands, so that the words on either side stay two; its white
 * space collapsed. Walked without recursion, as `descendantsOf` walks.
 */
const shownTextOf = (
  element: Element,
  unseen: (node: Node) => boolean = isHidden,
  dataOf: (text: Text) => string = (text) => text.data
): string => {
  const pieces: Array<string> = []
  // Nodes still to read, and the space owed where a block that parts words ends.
  const pending: Array<Node | " "> = [element]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (next === " ") pieces.push(next)
    else if (unseen(next)) continue
    else if (isText(next)) pieces.push(dataOf(next))
    else if (isElement(next)) {
      if (partsWords.has(next.localName)) {
        pieces.push(" ")
        pending.push(" ")
      }
      // One at a time: spread into one call, a long list of children overflows the stack.
      for (const child of childrenOf(next).toReversed()) pending.push(child)
    }
  }
  return collapseWhiteSpace(pieces.join(""))
}

const wordSegmenter = new Intl.Segmenter("und", { granularity: "word" })

// The marks a page writes for an apostrophe, which a title and a heading can spell apart, as `D'Angelo` and `D’Angelo`.
const apostrophes = /[\u2018\u2019\u02bc\u2032\uff07]/g

/** The words of `text`, lowercased, in any script, as `Intl.Segmenter` finds them, with one mark for an apostrophe. */
const wordsOf = (text: string): Array<string> =>
  [...wordSegmenter.segment(text.toLowerCase().replace(apostrophes, "'"))].filter((part) => part.isWordLike).map((
    part
  ) => part.segment)

/**
 * How much of `text` the words of `source` say: the share of its words, by
 * length, that `source` has too, as `coverage` measures it, with words read
 * in any script, where Readability's own measure reads ASCII words alone and
 * finds none in a Cyrillic or Chinese title.
 */
const sharedWords = (source: string, text: string): number => {
  const known = new Set(wordsOf(source))
  const words = wordsOf(text)
  if (known.size === 0 || words.length === 0) return 0
  const unmatched = words.filter((word) => !known.has(word))
  return 1 - unmatched.join(" ").length / words.join(" ").length
}

/** Whether a heading's text repeats `title`, at the share Readability takes one to (`repeatsTitle`), in any script. */
const headingRepeats = (title: string, text: string): boolean => text !== "" && sharedWords(title, text) > 0.75

// What parts a title into the page's own name and its site's, as in
// `Coffee Rally | Fernvale News`: a mark with a space on either side.
const titleSeparator = /\s[|\-–—·•»>/\\]\s/g

/**
 * The page's own name in `title`: the part before its last separator
 * (`titleSeparator`), as most titles end with the site's name, or the whole
 * title where none parts it.
 */
const ownNameOf = (title: string): string => {
  const last = [...title.matchAll(titleSeparator)].at(-1)
  return last === undefined ? title : title.slice(0, last.index)
}

/**
 * How much of the page's own name in `title` (`ownNameOf`) a heading whose
 * shown text is `text` says, as `sharedWords` measures it, in any order: one
 * less the length of the name's words it does not say, the spaces between
 * them counted, over the name's whole length; none for a heading that
 * does not repeat the title (`headingRepeats`), and none for one whose words
 * stand only after the title's last separator, as a site's name often does.
 */
const saysOfOwnName = (title: string, text: string): number =>
  headingRepeats(title, text) ? sharedWords(text, ownNameOf(title)) : 0

/** Whether a heading whose shown text is `text` names the page: it says most of its own name in `title` (`saysOfOwnName`). */
const namesThePage = (title: string, text: string): boolean => saysOfOwnName(title, text) > 0.5

/**
 * The page's own heading, given its title: of its `<h1>`s that a reader
 * sees, in no dialog, that name the page (`namesThePage`), the one that says
 * the most of its own name, the first where the page shows it twice, as
 * one for wide screens and one for narrow; none where another that says as
 * much says it otherwise, since the rule cannot tell which of them is the
 * page's. A heading that says only the part of the title after its last
 * separator, as a site's name often is, is never it; a masthead whose name's
 * words also stand in the part before it, enough of it as `saysOfOwnName`
 * measures, wherever they stand there, can be. What a reader sees is read
 * as `unseen` says (`isHidden` unless given), and each text as `dataOf`
 * gives it where given, as the browser drew it (`drawnTextOf`).
 */
const pageHeadingOf = (
  page: Document,
  title: string,
  unseen: (node: Node) => boolean = isHidden,
  dataOf?: (text: Text) => string
): Element | undefined => {
  let best: { readonly heading: Element; readonly text: string; readonly says: number } | undefined
  let tied = false
  for (const heading of page.querySelectorAll("h1")) {
    if (!isSeenBy(heading, unseen) || hasAncestor(heading, isDialog)) continue
    const text = shownTextOf(heading, unseen, dataOf)
    if (!namesThePage(title, text)) continue
    const says = saysOfOwnName(title, text)
    if (best === undefined || says > best.says) {
      best = { heading, text, says }
      tied = false
    } else if (says === best.says && text !== best.text) {
      tied = true
    }
  }
  return tied ? undefined : best?.heading
}

/** Whether `content` holds an `<h1>` or `<h2>` that names the page (`namesThePage`), the page's own heading where it shows it. */
const holdsHeadingOf = (content: Element, title: string): boolean =>
  [...content.querySelectorAll("h1, h2")].some((heading) => namesThePage(title, shownTextOf(heading)))

/**
 * Whether an element is part of the page's own frame (`isFrame`): a
 * `<header>` or `<footer>` inside an `<article>` is the article's own, as its
 * heading and byline, unless its role says it is the page's.
 */
const isPageFrame = (element: Element): boolean =>
  isFrame(element) &&
  !((element.localName === "header" || element.localName === "footer") && !hasRoleIn(element, frameRoles) &&
    hasAncestor(element, isArticle))

/** Whether an element is part of the page's own frame or inside it (`isPageFrame`), which is not its content. */

const inFrame = (element: Element): boolean => isPageFrame(element) || hasAncestor(element, isPageFrame)

/**
 * What `headingRegionOf` reads of a pick and its page before the places of
 * the pick's parts: the page's own heading; the main regions the page marks;
 * the text the pick shows; and, for a heading outside all of them, the
 * region around it, which the pick's places do not change.
 */
type HeadingCase =
  & { readonly heading: Element; readonly mains: ReadonlyArray<Element>; readonly pickLength: number }
  & ({ readonly _tag: "ShortPick" } | { readonly _tag: "HeadingOutsideMain"; readonly region: Element })

/**
 * What `headingRegionOf` reads of `main` before the places of its parts
 * (`HeadingCase`), the page's own heading as `pageHeadingOf` finds it.
 * Undefined for a pick no region of its heading can replace: on a page with
 * no such heading (`pageHeadingOf`), or whose pick holds an `<h1>` or
 * `<h2>` that names the page (`holdsHeadingOf`), the page's own heading
 * where it shows it, as an article under a masthead that names the site; of `leastMainContentCharacters` or more while the
 * heading is inside a main region, or the page marks none; or, for a heading
 * outside them, where that heading is in the page's own frame (`inFrame`), as a banner with
 * its introduction beside the main region however it is wrapped, or its
 * region is the page's body, or shows less than twice the pick's text.
 */
const headingCaseOf = (main: MainContent, page: Document): HeadingCase | undefined => {
  const title = main.title
  if (title === undefined || holdsHeadingOf(main.picked ?? main.pick, title)) return undefined
  const heading = pageHeadingOf(page, title)
  if (heading === undefined) return undefined
  // Only these can be main regions (`isMainRegion`).
  const mains = mainRegionsOf([...page.querySelectorAll("main, [role]")])
  const pickLength = shownTextLengthOf(main.picked ?? main.pick)
  if (mains.length === 0 || mains.some((region) => region.contains(heading))) {
    return pickLength < leastMainContentCharacters ? { _tag: "ShortPick", heading, mains, pickLength } : undefined
  }
  let region: Element = heading
  for (
    let parent = heading.parentElement;
    parent !== null && !mains.some((each) => parent?.contains(each));
    parent = parent.parentElement
  ) {
    region = parent
  }
  return region.localName === "body" || region.localName === "html" || inFrame(heading) ||
      !showsTwice(region, pickLength)
    ? undefined
    : { _tag: "HeadingOutsideMain", heading, mains, pickLength, region }
}

/**
 * Whether `headingRegionOf` may give `main`, a pick of `page`, the region of
 * the page's own heading, read without the places of the pick's parts, which
 * cost memory to mark on every element of a copy of the page. A pick it says
 * no of has no such region.
 */
export const mayTakeHeadingRegion = (main: MainContent, page: Document): boolean =>
  headingCaseOf(main, page) !== undefined

/**
 * The part of `page` around the page's own heading (`pageHeadingOf`) that
 * `main`, its pick, should have been, when the pick holds none of it;
 * undefined when there is none to take, as for a pick `headingCaseOf` reads
 * no case of. Where the pick's parts were in `page` is read from `places`
 * (`markPlaces`). The region is:
 *
 * - for a pick shorter than `leastMainContentCharacters`, the innermost
 *   element that holds both the pick and the heading, as on an event's page
 *   whose header, with its date and place, stands beside the block
 *   Readability took, when that element is inside a main region the page
 *   marks, or the page marks none, the page's body among them: a heading
 *   outside the main region, as a site's name in its header, is no heading
 *   of the content there;
 * - for a pick of any length mostly inside the main regions the page marks,
 *   while the heading is outside all of them, the outermost element around
 *   the heading that holds no main region, as a detail view a page shows
 *   beside the list it marks its main region, which Readability can take
 *   for the content.
 *
 * A region that is part of the page's own frame, or inside it (`inFrame`),
 * as a banner with the page's heading and an introduction beside the main
 * region, is not taken. Its copy is made by `copy`, which gives a copy of a
 * part of the page with its `<noscript>`s, ready to be read as Readability
 * makes its pick, its URLs made absolute against `base` as the pick's are,
 * without the frame's parts and what a reader does not see, nor, where
 * `drawn` gives what the browser drew of the page, what it did not draw, but
 * what holds the heading or a part of the pick (`regionCopyOf`); and is
 * taken only when
 * it shows at least twice the text the pick shows (`shownTextLengthOf`): a
 * pick that is most of the region is the content, the heading Markdown and
 * text put back above it (`removedHeadingOf`), and the rest the region's own
 * controls, as a thread's counts and buttons around its posts.
 *
 * The region is given together with the pick, never in its place: the
 * pick's parts outside it (`pickPartsOutside`) stand beside it in the page's
 * order, and `takenOutHeading`, a heading Readability took out of the pick,
 * which Markdown and text put back above it, with them where the region does
 * not show it. That places the pick's parts; that every block of the pick is
 * in what Markdown and text give is held where they are made
 * (`withBlocksOf`). The region and the pick's parts beside it name the
 * listed items the pick names (`MainContent.itemNames`), each copy of an
 * item's link as the pick's, once the region is taken (`nameItems`), so
 * that the pick and the region given in its place give each item alike.
 */
export const headingRegionOf = (
  main: MainContent,
  page: Document,
  places: Places,
  copy: (element: Element) => Node,
  base: URL,
  takenOutHeading: string | undefined,
  drawn: DrawnParts | undefined
): Element | undefined => {
  const found = places.length === 0 ? undefined : headingCaseOf(main, page)
  if (found === undefined) return undefined
  const { heading, mains, pickLength } = found
  // A heading the browser drew nothing of, as a copy for narrow screens a stylesheet hides, is no heading a reader
  // sees, and the region is not given; the heading is still the one the HTML alone gives, so that no page the rule
  // did not widen is widened.
  if (drawn !== undefined && isUndrawnIn(drawn, heading)) return undefined
  const placed = [...(main.picked ?? main.pick).querySelectorAll(`[${placeMark}]`)].flatMap((element) =>
    places[Number(element.getAttribute(placeMark))] ?? []
  )
  const pick = innermostHolderOf(placed)
  if (pick === undefined || pick.contains(heading)) return undefined
  const inMain = (element: Element): boolean => mains.some((region) => region.contains(element))
  const region = found._tag === "HeadingOutsideMain"
    ? placed.filter(inMain).length * 2 > placed.length ? found.region : undefined
    : regionBesideShortPick(innermostHolderOf([pick, heading]), mains.length === 0 ? undefined : inMain)
  if (region === undefined || inFrame(region)) return undefined
  // A heading Readability took out of the pick as its title is the pick's own text, given with it as it is, hidden
  // parts and all, so the region gives it whole too, as a part of the pick, and not twice.
  const headingIsPicks = takenOutHeading !== undefined &&
    collapseWhiteSpace(heading.textContent ?? "") === takenOutHeading
  // The page's link of each listed item the pick names, by its place.
  const pageNames = new Map([...main.itemNames].flatMap(([link, name]) => {
    const mark = link.getAttribute(placeMark)
    const place = mark === null ? undefined : places[Number(mark)]
    return place === undefined ? [] : [[place, name] as const]
  }))
  const regionCopy = regionCopyOf(
    region,
    heading,
    placed,
    headingIsPicks,
    copy,
    shownTextOf(main.picked ?? main.pick),
    drawn,
    pageNames
  )
  if (regionCopy === undefined || !showsTwice(regionCopy.copied, pickLength)) return undefined
  const content = wrapped(regionCopy.copied)
  turnStrayTablePartsIntoDivs(content)
  absolutizeUrls(content, base)
  const names = new Map(regionCopy.names)
  const beside = pickPartsOutside(main.element, region, places)
  const before = beside.before.map((part) => copyOfPickPart(part, main.itemNames, names))
  const after = beside.after.map((part) => copyOfPickPart(part, main.itemNames, names))
  // A heading Readability took out of the pick, which Markdown and text put back above it, given with the pick's
  // parts where the region does not show it.
  if (takenOutHeading !== undefined && !shownTextOf(content).includes(takenOutHeading)) {
    const top = content.ownerDocument.createElement("h1")
    top.textContent = takenOutHeading
    if (before.length > 0 || after.length === 0) before.unshift(top)
    else after.unshift(top)
  }
  content.prepend(...before)
  content.append(...after)
  nameItems(names)
  return content
}

/**
 * A copy of a part of the pick, without the marks of its places
 * (`markPlaces`), the copy of each link of `pickNames`, the pick's
 * (`MainContent.itemNames`), it holds put in `names` with its name.
 */
const copyOfPickPart = (part: Node, pickNames: ItemNames, names: Map<Element, string>): Node => {
  const copied = part.cloneNode(true)
  if (isElement(part) && isElement(copied)) {
    const originals = [part, ...part.querySelectorAll("*")]
    const copies = [copied, ...copied.querySelectorAll("*")]
    originals.forEach((element, index) => {
      const name = pickNames.get(element)
      const copy = copies[index]
      if (name !== undefined && copy !== undefined) names.set(copy, name)
    })
    unmarkPlaces(copied)
  }
  return copied
}

/** `node` and its ancestors, the root first. */
const ancestryOf = (node: Node): Array<Node> => {
  const chain: Array<Node> = []
  for (let at: Node | null = node; at !== null; at = at.parentNode) chain.unshift(at)
  return chain
}

/**
 * Whether `node` comes before `other` in their document, as an ancestor
 * comes before what it holds: read from their ancestors, since linkedom's
 * `compareDocumentPosition` gives the opposite of the standard's order.
 */
const comesBefore = (node: Node, other: Node): boolean => {
  const first = ancestryOf(node)
  const second = ancestryOf(other)
  let depth = 0
  while (depth < first.length && depth < second.length && first[depth] === second[depth]) depth++
  if (depth === first.length || depth === second.length) return depth === first.length
  const parent = first[depth - 1]
  const own = first[depth]
  const others = second[depth]
  if (parent === undefined || own === undefined || others === undefined) return false
  const siblings = childrenOf(parent)
  return siblings.indexOf(own) < siblings.indexOf(others)
}

/**
 * The parts of `pick`, Readability's pick, whose places in the page
 * (`places`, `markPlaces`) are outside `region`, the part of the page around
 * its own heading, as the pick gives them, so that the region is given
 * together with them and nothing the pick gives is lost: those before the
 * region in the page, and those after it, each in the pick's order. A part
 * whose places are all outside the region is taken whole; one with places
 * on both sides, or around the region, is read into; one with none, as text
 * Readability gave no element of the page, goes beside the region on the
 * side of the part before it, or after the region when none is.
 */
const pickPartsOutside = (
  pick: Element,
  region: Element,
  places: Places
): { readonly before: ReadonlyArray<Node>; readonly after: ReadonlyArray<Node> } => {
  const before: Array<Node> = []
  const after: Array<Node> = []
  const placeOf = (element: Element): Element | undefined => {
    const mark = element.getAttribute(placeMark)
    return mark === null ? undefined : places[Number(mark)]
  }
  const placesIn = (node: Node): ReadonlyArray<Element> =>
    isElement(node)
      ? [node, ...node.querySelectorAll(`[${placeMark}]`)].flatMap((element) => placeOf(element) ?? [])
      : []
  const outside = (place: Element) => !region.contains(place) && !place.contains(region)
  const precedes = (place: Element) => comesBefore(place, region)
  let side: Array<Node> = after
  const visit = (parent: Node): void => {
    for (const child of childrenOf(parent)) {
      const inside = placesIn(child)
      if (inside.length === 0) {
        if ((child.textContent ?? "").trim() !== "") side.push(child)
      } else if (inside.every(outside)) {
        side = inside.every(precedes) ? before : after
        side.push(child)
      } else if (!inside.every((place) => region.contains(place))) {
        visit(child)
      } else {
        side = after
      }
    }
  }
  visit(pick)
  return { before, after }
}

/**
 * The region `holder`, the innermost element that holds a short pick and
 * the page's heading, is for `headingRegionOf`: itself when it is inside a
 * main region the page marks, as `inMain` says, or the page marks none, as
 * `inMain` undefined says, its body included; never the root.
 */
const regionBesideShortPick = (
  holder: Element | undefined,
  inMain: ((element: Element) => boolean) | undefined
): Element | undefined =>
  holder === undefined || holder.localName === "html" || (inMain !== undefined && !inMain(holder))
    ? undefined
    : holder

/**
 * The `<h1>` in a dialog a reader sees that names the page (`namesThePage`)
 * and says the most of its own name in `title` (`saysOfOwnName`), the first
 * where two say as much; none where there is none. The page's own heading
 * (`pageHeadingOf`) is never in a dialog, but a page can show its title only
 * in one, as an item opened over a list. What a reader sees is read as
 * `unseen` says.
 */
const dialogHeadingOf = (page: Document, title: string, unseen: (node: Node) => boolean): Element | undefined => {
  let best: { readonly heading: Element; readonly says: number } | undefined
  for (const heading of page.querySelectorAll("h1")) {
    if (!isSeenBy(heading, unseen) || !hasAncestor(heading, isDialog)) continue
    const text = shownTextOf(heading, unseen)
    if (!namesThePage(title, text)) continue
    const says = saysOfOwnName(title, text)
    if (best === undefined || says > best.says) best = { heading, says }
  }
  return best?.heading
}

/**
 * The part of `page` under its own heading that its main content, `main`,
 * Readability's pick, is read against for what it leaves out: the innermost
 * element that holds the page's own heading (`pageHeadingOf`) and the pick's
 * parts, placed in `page` by `places` (`markPlaces`); or, on a page with no
 * such heading, whose `<h1>` that names it is in a dialog a reader sees
 * (`dialogHeadingOf`), that dialog. None for a pick with no title, nor
 * where the pick's parts have no places, or that element is the page's
 * root, which holds all it shows. Both headings are those a reader sees as
 * `unseenByReader` (`unseenByReaderIn`) reads it, as the region's text is
 * read (`regionTextOf`).
 */
export const ownHeadingRegionOf = (
  main: MainContent,
  page: Document,
  places: Places,
  unseenByReader: (node: Node) => boolean
): Element | undefined => {
  if (main.title === undefined) return undefined
  const heading = pageHeadingOf(page, main.title, unseenByReader)
  if (heading === undefined) {
    const inDialog = dialogHeadingOf(page, main.title, unseenByReader)
    if (inDialog === undefined) return undefined
    for (let around = inDialog.parentElement; around !== null; around = around.parentElement) {
      if (isDialog(around)) return around
    }
    return undefined
  }
  const placed = [...main.element.querySelectorAll(`[${placeMark}]`)].flatMap((element) =>
    places[Number(element.getAttribute(placeMark))] ?? []
  )
  const pick = innermostHolderOf(placed)
  const region = pick === undefined ? undefined : innermostHolderOf([pick, heading])
  return region === undefined || region.localName === "html" ? undefined : region
}

/**
 * The text a reader sees in `region`, a part of the page, outside the page's
 * frame, read as `textOutsideFrame` reads it, so that a part of the page is
 * read as the page is (`textBesideFrameOf`).
 */
export const regionTextOf = (
  region: Element,
  unseenByReader: (node: Node) => boolean,
  title: string | undefined
): string => textOutsideFrame(region, unseenByReader, title)
