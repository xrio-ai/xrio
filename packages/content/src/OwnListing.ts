// SPDX-License-Identifier: AGPL-3.0-only
import { type Listing, sectionAround } from "./Listings.ts"
import { collapseWhiteSpace, routeFragment } from "./Parsing.ts"

/**
 * What `ownListingSign` reads of the page around a listing: its own address,
 * the address its links are read against, each item's title link, by the
 * item's index, undefined for an item with none, and the title it gives
 * (`titleOf`), whether the page declares itself a search's results or a
 * collection in its markup, and what a reader sees: which elements
 * (`isShown`), how much text each shows (`lengthOf`) and the text itself
 * (`textOf`), each but for what the browser drew nothing of, where that is
 * known.
 */
interface OwnListingPage {
  readonly pageUrl: URL
  readonly base: URL
  readonly titleLinks: ReadonlyArray<Element | undefined>
  readonly titleOf: (link: Element) => string
  readonly declaresListing: boolean
  readonly isShown: (element: Element) => boolean
  readonly lengthOf: (element: Element) => number
  readonly textOf: (element: Element) => string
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
 * (`linksToOneShape`), by the title links a reader sees, and no sign that
 * the listing is something else beside the page's content: one title, a
 * button's, held by half its items or more, or a heading that names it
 * related or recommended (`relatedHeading`, `headingAbove`). The page's
 * signs are its markup declaring a search's results or a collection, its
 * address (`addressNamesCollection`), and page links or a count of results
 * beside the listing (`pageLinksBeside`, `resultCountBeside`). Every row of
 * link cards shares an address shape, a product's row of features and an
 * article's related stories among them, so the shape alone is no sign; with
 * a sign of the page, or the item opened, it marks a board.
 */
export const ownListingSign = (listing: Listing, page: OwnListingPage): "page" | "openedItem" | undefined => {
  const titleLinks = page.titleLinks.map((link) => link !== undefined && page.isShown(link) ? link : undefined)
  if (!linksToOneShape(titleLinks, page.pageUrl, page.base)) return undefined
  const titles = titleLinks.flatMap((link) => link === undefined ? [] : [openedTitleOf(page.titleOf(link))])
  if (mostSharedCount(titles) * 2 >= listing.items.length) return undefined
  if (relatedHeading.test(headingAbove(listing, page))) return undefined
  if (page.declaresListing || addressNamesCollection(page.pageUrl)) return "page"
  const besides = besideParts(listing, page)
  return pageLinksBeside(besides, page) || resultCountBeside(besides, page) ? "page" : "openedItem"
}

/**
 * The titles of a listing's items, as compared with a heading
 * (`openedTitleOf`), but those too short to name one (`leastTitleLength`):
 * a heading of the main content that is one of them is the item the page
 * opens beside its listing.
 */
export type OpenedItemTitles = ReadonlySet<string>

/** The titles of a listing's items that a heading of the item opened would give (`OpenedItemTitles`). */
export const openedItemTitlesOf = (titles: ReadonlyArray<string>): OpenedItemTitles =>
  new Set(titles.map(openedTitleOf).filter((title) => title.length >= leastTitleLength))

/** Whether `text`, a heading's or a title's, is one of `titles` (`OpenedItemTitles`). */
export const namesOpenedItem = (text: string, titles: OpenedItemTitles): boolean => titles.has(openedTitleOf(text))

/** A title as compared with a heading (`OpenedItemTitles`): its runs of white space one space, letters lower case. */
export const openedTitleOf = (title: string): string => collapseWhiteSpace(title).trim().toLowerCase()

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

// A part of a page that stands as a whole of its own, its heading its own.
const sectionSelector = "article, aside, nav, section, [role~=article i], [role~=complementary i], [role~=region i]"

/**
 * The text of a listing's own heading as a reader sees it: walking back from
 * its first item, and up through the elements that hold it as far as the
 * part beside it (`besideOf`), the first heading met, or the last heading
 * of a short part (`longestPartBeside`), past short parts with no heading,
 * as a line that introduces a related box's cards; empty where a longer
 * part or a section (`sectionSelector`) stands first, as a pane of the item
 * a board opens or a box of reading before the board, since a heading
 * inside it is that part's, not the listing's.
 */
const headingAbove = (listing: Listing, page: OwnListingPage): string => {
  const limit = besideOf(listing.container)
  for (let node = listing.items[0]; node !== undefined && node !== limit; node = node.parentElement ?? undefined) {
    for (let before = node.previousElementSibling; before !== null; before = before.previousElementSibling) {
      if (!page.isShown(before) || page.lengthOf(before) === 0) continue
      if (before.matches(headingSelector)) return page.textOf(before)
      if (page.lengthOf(before) > longestPartBeside || before.matches(sectionSelector)) return ""
      const heading = [...before.querySelectorAll(headingSelector)].findLast((each) => page.isShown(each))
      if (heading !== undefined) return page.textOf(heading)
    }
  }
  return ""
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
 * What an address names, read as its path and query: its hash route's,
 * `#/search?q=harbor`, where it has one (`routeFragment`), else its own.
 */
const routeOf = (url: URL): URL =>
  routeFragment.test(url.hash) ? new URL(url.hash.replace(routeFragment, "/"), url.origin) : url

/**
 * Whether a listing's items, by their title links, `titleLinks`, link to
 * pages of their own of one address shape: at least `leastLinkedItems` of
 * them lead to a web page, and of those at least `leastShapeShare` lead to
 * distinct pages (`addressOf`), and as many to pages off this one
 * (`pageUrl`, links read against `base`) of one host, first path segment and
 * number of segments, as `/jobs/2041` and `/jobs/2042` are, or of one route,
 * as `#/jobs/2041`, read the same way (`routeOf`). Links that stay on the
 * page, as a table of contents' do, are of no shape.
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
    const segments = routeOf(url).pathname.split("/").filter((segment) => segment !== "")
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
 * Whether a page's address, or its hash route (`routeOf`), names a search
 * or a collection: a search's terms in its query (`searchKeys`), or a path
 * segment such as `search`, `jobs` or `category` (`searchPathWords`).
 */
const addressNamesCollection = (pageUrl: URL): boolean =>
  [pageUrl, routeOf(pageUrl)].some((url) =>
    [...url.searchParams].some(([key, value]) => searchKeys.has(key.toLowerCase()) && value.trim() !== "") ||
    url.pathname.split("/").some((segment) => searchPathWords.test(segment))
  )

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
 * The elements a reader sees beside a listing (`besideOf`), in its short
 * parts: inside its container, each outermost element that neither holds
 * nor is one of its items; above it, the siblings of the container and of
 * each element around it up to that part; each that shows no more than
 * `longestPartBeside` characters, as a summary line above a board's cards,
 * inside the element that holds them or outside it, or its page links below
 * them, with every element inside it; nothing of a longer part, as a block
 * of prose.
 */
const besideParts = (listing: Listing, page: OwnListingPage): ReadonlyArray<Element> => {
  const items = new Set(listing.items)
  const inside = (element: Element): ReadonlyArray<Element> =>
    [...element.children].flatMap((child) =>
      items.has(child) ? [] : listing.items.some((item) => child.contains(item)) ? inside(child) : [child]
    )
  const parts = [...inside(listing.container)]
  const limit = besideOf(listing.container)
  for (let node = listing.container; node !== limit && node.parentElement !== null; node = node.parentElement) {
    parts.push(...[...node.parentElement.children].filter((sibling) => sibling !== node))
  }
  return parts.filter((part) => page.lengthOf(part) <= longestPartBeside).flatMap((part) =>
    [part, ...part.querySelectorAll("*")].filter(page.isShown)
  )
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

/**
 * Whether page links stand among `besides`, the elements a reader sees
 * beside a listing (`besideParts`): a part named a pagination, or a run of
 * three or more numbered elements, 2 and 3 among them, that holds a link a
 * reader sees to another page of this one (`isAnotherPageOf`), so that an
 * empty placeholder is none; a lone link to the next page, which an
 * article's link to the next article is too, is none either.
 */
const pageLinksBeside = (besides: ReadonlyArray<Element>, page: OwnListingPage): boolean =>
  besides.some((element) => {
    const numbers = [...element.children].filter(page.isShown).map(page.textOf).filter((text) => /^\d+$/.test(text))
    const numbered = numbers.length >= 3 && numbers.includes("2") && numbers.includes("3")
    return (numbered || element.matches(paginationSelector)) &&
      [element, ...element.querySelectorAll("a[href]")].some((link) => {
        const url = link.matches("a[href]") && page.isShown(link)
          ? URL.parse(link.getAttribute("href")?.trim() ?? "", page.base)
          : null
        return url !== null && isAnotherPageOf(url, page.pageUrl)
      })
  })

// A count of results, as "1,204 jobs" or "36 Ergebnisse". English and a few
// European languages' words only.
const resultCount =
  /(^|[^\p{L}\p{N}])\d[\d,.\u00a0 ]*\s+(results?|jobs?|items?|products?|listings?|homes?|properties|hotels?|stays|restaurants?|matches|ergebnisse|treffer|stellenangebote|résultats|offres|resultados|risultati|annunci)(?![\p{L}\p{N}])/iu

/**
 * Whether a count of results stands among `besides`, the elements a reader
 * sees beside a listing (`besideParts`), read in the whole text a reader
 * sees of an element, so that a number in an element of its own beside its
 * noun counts.
 */
const resultCountBeside = (besides: ReadonlyArray<Element>, page: OwnListingPage): boolean =>
  besides.some((element) => resultCount.test(page.textOf(element)))
