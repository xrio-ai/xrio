// SPDX-License-Identifier: AGPL-3.0-only
import { type Listing, sectionAround } from "./Listings.ts"
import { collapseWhiteSpace, isText, routeFragment } from "./Parsing.ts"

/**
 * What `ownListingSign` reads of the page around a listing: its own address,
 * the address its links are read against, each item's title link, by the
 * item's index, undefined for an item with none, and the title it gives
 * (`titleOf`), whether the page declares itself a search's results or a
 * collection in its markup, which elements a reader sees, what the browser
 * drew nothing of not among them, and how much text each shows.
 */
interface OwnListingPage {
  readonly pageUrl: URL
  readonly base: URL
  readonly titleLinks: ReadonlyArray<Element | undefined>
  readonly titleOf: (link: Element) => string
  readonly declaresListing: boolean
  readonly isShown: (element: Element) => boolean
  readonly lengthOf: (element: Element) => number
}

/**
 * Why a listing is the page's own, as a board's jobs, a search's results or
 * a collection's products are, though its items show little text beside a
 * block of prose, as the one job a board opens beside its cards:
 * `"page"`, where the page shows a sign of being a board, a search or a
 * collection; `"openedItem"`, where no such sign stands but the listing may
 * still be the board of an item the page opens, which holds where the main
 * content picked holds a heading that is one of its items' titles
 * (`OpenedItemTitles`); undefined, where the listing is not the page's own.
 *
 * Either needs its items to link to pages of their own of one address shape
 * (`linksToOneShape`), and no sign that the listing is something else beside
 * the page's content: a heading before it that names it related or
 * recommended (`relatedHeading`), or one title, a button's, held by half its
 * items or more. The page's signs are its address (`addressNamesCollection`),
 * its markup declaring a search's results or a collection, and page links or
 * a count of results beside the listing (`pageLinksBeside`,
 * `resultCountBeside`). Every row of link cards shares an address shape, a
 * product's row of features and an article's related stories among them,
 * so the shape alone is no sign; with a sign of the page, or the item
 * opened, it marks a board.
 */
export const ownListingSign = (listing: Listing, page: OwnListingPage): "page" | "openedItem" | undefined => {
  const titles = page.titleLinks.flatMap((link) => link === undefined ? [] : [normalTitleOf(page.titleOf(link))])
  if (mostSharedCount(titles) * 2 >= listing.items.length) return undefined
  if (relatedHeading.test(headingAbove(listing))) return undefined
  if (!linksToOneShape(page.titleLinks, page.pageUrl, page.base)) return undefined
  const besides = besideParts(listing.container, page.isShown, page.lengthOf)
  return page.declaresListing || addressNamesCollection(page.pageUrl) ||
      pageLinksBeside(besides, page.pageUrl, page.base) || resultCountBeside(besides)
    ? "page"
    : "openedItem"
}

/**
 * The titles of a listing's items, as compared with a heading
 * (`normalTitleOf`), but those too short to name one (`leastTitleLength`):
 * a heading of the main content that is one of them is the item the page
 * opens beside its listing.
 */
export type OpenedItemTitles = ReadonlySet<string>

/** The titles of a listing's items that a heading of the item opened would give (`OpenedItemTitles`). */
export const openedItemTitlesOf = (titles: ReadonlyArray<string>): OpenedItemTitles =>
  new Set(titles.map(normalTitleOf).filter((title) => title.length >= leastTitleLength))

/** Whether `heading`'s text is one of `titles` (`OpenedItemTitles`). */
export const namesOpenedItem = (heading: Element, titles: OpenedItemTitles): boolean =>
  titles.has(normalTitleOf(textOf(heading)))

/** An element's text, its runs of white space one space. */
const textOf = (element: Element): string => collapseWhiteSpace(element.textContent ?? "").trim()

/** A title as compared with a heading: its runs of white space one space, letters lower case. */
const normalTitleOf = (title: string): string => collapseWhiteSpace(title).trim().toLowerCase()

// A heading's text that names an item's title has at least this many
// characters: shorter ones, as a number or an initial, are no title.
const leastTitleLength = 3

/** How many of `titles` the title most of them share holds. */
const mostSharedCount = (titles: ReadonlyArray<string>): number => {
  const counts = new Map<string, number>()
  for (const title of titles) counts.set(title, (counts.get(title) ?? 0) + 1)
  return Math.max(0, ...counts.values())
}

// A listing's heading that says its items are beside the page's content, not
// of it: related, recommended or trending items, or what others bought.
// English words only.
const relatedHeading =
  /\b(related|you may|also (like|bought|viewed)|more (from|like)|recommended|similar|sponsored|people also|others also|trending)\b/i

const headingSelector = "h1, h2, h3, h4, h5, h6, [role~=heading i]"

/**
 * The text of the last heading before a listing's first item, in the part
 * of the page beside it (`besideOf`) or its container, whatever stands
 * between them, as a related box's heading above a line that introduces its
 * cards; empty where none does.
 */
const headingAbove = (listing: Listing): string => {
  const first = listing.items[0]
  let last: Element | undefined
  for (const element of besideOf(listing.container).querySelectorAll("*")) {
    if (element === first) break
    if (element.matches(headingSelector) && first !== undefined && !element.contains(first)) last = element
  }
  return last === undefined ? "" : textOf(last)
}

// Of the items that link anywhere, this share or more link to pages of one
// address shape, and to as many distinct pages: a measured choice, on pages
// whose listings were labelled by hand.
const leastShapeShare = 0.75

// At least this many of a listing's items link to a web page, as many as a
// listing holds.
const leastLinkedItems = 4

/**
 * A page's address as told apart from another's: without its fragment, but
 * for one that names another view of the page, as hash routing writes it
 * (`routeFragment`), `#/jobs/2041`.
 */
const addressOf = (url: URL): string =>
  `${url.origin}${url.pathname}${url.search}${routeFragment.test(url.hash) ? url.hash : ""}`

/**
 * Whether a listing's items, by their title links, `titleLinks`, link to
 * pages of their own of one address shape: at least `leastLinkedItems` of
 * them lead to a web page, and of those at least `leastShapeShare` lead to
 * distinct pages (`addressOf`), and as many to pages off this one
 * (`pageUrl`, links read against `base`) of one host, first path segment and
 * number of segments, as `/jobs/2041` and `/jobs/2042` are, or of one route,
 * as `#/jobs/2041`, read the same way. Links that stay on the page, as a
 * table of contents' do, are of no shape.
 */
const linksToOneShape = (titleLinks: ReadonlyArray<Element | undefined>, pageUrl: URL, base: URL): boolean => {
  const targets = titleLinks.flatMap((link) => {
    const url = URL.parse(link?.getAttribute("href")?.trim() ?? "", base)
    return url !== null && (url.protocol === "https:" || url.protocol === "http:") ? [url] : []
  })
  if (targets.length < leastLinkedItems) return false
  const least = Math.ceil(targets.length * leastShapeShare)
  if (new Set(targets.map(addressOf)).size < least) return false
  const page = addressOf(pageUrl)
  const shapes = new Map<string, number>()
  for (const url of targets) {
    if (addressOf(url) === page) continue
    const route = routeFragment.test(url.hash) ? url.hash.replace(routeFragment, "/") : url.pathname
    const segments = route.split("/").filter((segment) => segment !== "")
    const shape = `${url.host}/${segments[0] ?? ""}/${segments.length}`
    shapes.set(shape, (shapes.get(shape) ?? 0) + 1)
  }
  return Math.max(0, ...shapes.values()) >= least
}

// The keys of an address's query that name a search's terms. English words
// only, as `searchPathWords` are.
const searchKeys: ReadonlySet<string> = new Set(["q", "query", "search", "searchterm", "keyword", "keywords", "term"])

// A path segment of an address that names a search or a collection.
const searchPathWords =
  /^(search|results|jobs?|categor(y|ies)|collections?|catalog(ue)?|browse|shop|sections?|topics?|tags?|hub|list)(\.\w+)?$/i

/**
 * Whether a page's address names a search or a collection: a search's
 * terms in its query (`searchKeys`), or a path segment such as `search`,
 * `jobs` or `category` (`searchPathWords`).
 */
const addressNamesCollection = (pageUrl: URL): boolean =>
  [...pageUrl.searchParams].some(([key, value]) => searchKeys.has(key.toLowerCase()) && value.trim() !== "") ||
  pageUrl.pathname.split("/").some((segment) => searchPathWords.test(segment))

// An element beside a listing is at most this many elements above the
// listing's container: the summary or the page links of a board stand in a
// wrapper or two around its cards.
const mostLevelsBeside = 3

/**
 * The part of the page beside a listing's container, `container`: the
 * element `mostLevelsBeside` levels above it, or the section around it
 * where that is nearer.
 */
const besideOf = (container: Element): Element => {
  const section = sectionAround(container)
  let around = container
  for (let level = 0; level < mostLevelsBeside && around !== section && around.parentElement !== null; level++) {
    around = around.parentElement
  }
  return around
}

// A part beside a listing, as a board's summary line or its page links,
// shows at most this many characters: a block of prose beside the listing
// is the page's other content, and a number in it counts nothing.
const longestPartBeside = 200

/**
 * The elements a reader sees beside a listing's container, `container`
 * (`besideOf`), in its short parts: each outermost element outside the
 * container, below those that hold it, that shows no more than
 * `longestPartBeside` characters, as a summary line above a board's cards
 * or its page links below them, and every element inside it; nothing of a
 * longer part, as a block of prose.
 */
const besideParts = (
  container: Element,
  isShown: (element: Element) => boolean,
  lengthOf: (element: Element) => number
): ReadonlyArray<Element> => {
  const partsUnder = (element: Element): ReadonlyArray<Element> => {
    if (element === container) return []
    if (!element.contains(container)) return lengthOf(element) <= longestPartBeside ? [element] : []
    return [...element.children].flatMap(partsUnder)
  }
  return partsUnder(besideOf(container)).flatMap((part) => [part, ...part.querySelectorAll("*")].filter(isShown))
}

// Names of a part of a page that holds its page links, in a class, an id or
// a label.
const paginationSelector = "[class*=paginat i], [id*=paginat i], [aria-label*=paginat i]"

/**
 * Whether `url` is another page of the page at `pageUrl`: of its origin, and
 * of its path once the segments that number a page are left out, a number
 * or the word `page` before one, as `?page=2`, `/page/2` or `/2` are, and
 * not the page itself.
 */
const isAnotherPageOf = (url: URL, pageUrl: URL): boolean =>
  url.origin === pageUrl.origin && unnumbered(url.pathname) === unnumbered(pageUrl.pathname) &&
  addressOf(url) !== addressOf(pageUrl)

/** A path without the segments that number a page (`isAnotherPageOf`). */
const unnumbered = (path: string): string =>
  path.split("/").filter((segment) => segment !== "" && !/^\d+$/.test(segment) && !/^(page|p)$/i.test(segment))
    .join("/")

/** The links `element` is or holds. */
const linksIn = (element: Element): ReadonlyArray<Element> =>
  [element, ...element.querySelectorAll("a[href]")].filter((link) => link.matches("a[href]"))

/**
 * Whether page links stand among `besides`, the elements beside a listing
 * (`besideParts`): a link to the next page, a part named a pagination that
 * holds a link, or a run of three or more numbered elements, 2 and 3 among
 * them, beside a link, each such link leading to another page of this one
 * (`isAnotherPageOf`), so that an empty placeholder or a link to the next
 * article is none.
 */
const pageLinksBeside = (besides: ReadonlyArray<Element>, pageUrl: URL, base: URL): boolean => {
  const leadsOn = (link: Element) => {
    const url = URL.parse(link.getAttribute("href")?.trim() ?? "", base)
    return url !== null && isAnotherPageOf(url, pageUrl)
  }
  return besides.some((element) => {
    if (element.matches("a[href][rel~=next i]")) return leadsOn(element)
    const numbers = [...element.children].map(textOf).filter((text) => /^\d+$/.test(text))
    const numbered = numbers.length >= 3 && numbers.includes("2") && numbers.includes("3")
    return (numbered || element.matches(paginationSelector)) && linksIn(element).some(leadsOn)
  })
}

// A count of results, as "1,204 jobs" or "36 Ergebnisse". English and a few
// European languages' words only.
const resultCount =
  /(^|[^\p{L}\p{N}])\d[\d,.\u00a0 ]*\s+(results?|jobs?|items?|products?|listings?|homes?|properties|hotels?|stays|restaurants?|matches|ergebnisse|treffer|stellenangebote|résultats|offres|resultados|risultati|annunci)(?![\p{L}\p{N}])/iu

/**
 * Whether a count of results stands among `besides`, the elements beside a
 * listing (`besideParts`), read in the whole text of an element that holds
 * text of its own, so that a number in bold beside its noun counts.
 */
const resultCountBeside = (besides: ReadonlyArray<Element>): boolean =>
  besides.some((element) =>
    [...element.childNodes].some((node) => isText(node) && node.data.trim() !== "") &&
    resultCount.test(textOf(element))
  )
