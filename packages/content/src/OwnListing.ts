// SPDX-License-Identifier: AGPL-3.0-only
import { type Listing, sectionAround } from "./Listings.ts"
import { collapseWhiteSpace } from "./Parsing.ts"

/**
 * What `isOwnListing` reads of the page around a listing: its own address,
 * the address its links are read against, the title of every item of the
 * listing (`titles`, by the item's index, undefined for an item with none),
 * the listing's heading (`headingBefore`), the headings a reader sees
 * outside the page's frame that are not its `<h1>` nor name the page, and
 * which elements a reader sees.
 */
interface OwnListingPage {
  readonly pageUrl: URL
  readonly base: URL
  readonly titles: ReadonlyArray<string | undefined>
  readonly heading: Element | undefined
  /** Read only where every other sign is read first, since it walks the whole page's headings. */
  readonly itemHeadings: () => ReadonlyArray<Element>
  readonly isShown: (element: Element) => boolean
}

/**
 * Whether a listing is the page's own, as a board's jobs, a search's
 * results or a collection's products are, though its items show little text
 * beside a block of prose, as the one job a board opens beside its cards:
 * its items link to pages of their own of one address shape
 * (`linksToOneShape`), the page shows a sign of being a board, a search or
 * a collection (`addressNamesCollection`, `pageLinksBeside`,
 * `resultCountBeside`, or a heading beside the listing that is one of its
 * items' titles), and no sign says the listing is something else beside the
 * page's content: a heading that names it related or recommended
 * (`relatedHeading`), or one text, a button's, as most items' titles. Links
 * that stay on the page, as a table of contents', fail the address shape.
 * Every row of link cards shares an address shape, a product's row of
 * features and an article's related stories among them, so the shape alone
 * is no sign; with a sign of the page, it marks a board.
 */
export const isOwnListing = (listing: Listing, page: OwnListingPage): boolean => {
  const titles = page.titles.flatMap((title) => title === undefined ? [] : [normalTitleOf(title)])
  if (new Set(titles).size * 2 < listing.items.length) return false
  if (page.heading !== undefined && relatedHeading.test(textOf(page.heading))) return false
  if (!linksToOneShape(listing, page.pageUrl, page.base)) return false
  const wanted = new Set(titles.filter((title) => title.length >= leastTitleLength))
  return addressNamesCollection(page.pageUrl) ||
    pageLinksBeside(listing.container, page.isShown) ||
    resultCountBeside(listing.container, page.isShown) ||
    page.itemHeadings().some((heading) =>
      !listing.container.contains(heading) && wanted.has(normalTitleOf(textOf(heading)))
    )
}

/** An element's text, its runs of white space one space. */
const textOf = (element: Element): string => collapseWhiteSpace(element.textContent ?? "").trim()

/** A title as compared with a heading: its runs of white space one space, letters lower case. */
const normalTitleOf = (title: string): string => collapseWhiteSpace(title).trim().toLowerCase()

// A heading's text that names an item's title has at least this many
// characters: shorter ones, as "New" or a number, are no title.
const leastTitleLength = 3

// A listing's heading that says its items are beside the page's content, not
// of it: related, recommended or trending items, or what others bought.
// English words only.
const relatedHeading =
  /\b(related|you may|also (like|bought|viewed)|more (from|like)|recommended|similar|sponsored|people also|others also|trending)\b/i

// Of the items that link anywhere, this share or more link to pages of one
// address shape, and to as many distinct pages: a measured choice, on pages
// whose listings were labelled by hand.
const leastShapeShare = 0.75

// At least this many of a listing's items link to a web page, as many as a
// listing holds.
const leastLinkedItems = 4

/**
 * Whether a listing's items link to pages of their own of one address
 * shape: at least `leastLinkedItems` of its items do, and of its items whose first link, its picture's or its title's, leads
 * to a web page, at least `leastShapeShare` lead to distinct pages, and as
 * many to pages off this one (`pageUrl`, links read against `base`) of one
 * host, first path segment and number of segments, as `/jobs/2041` and
 * `/jobs/2042` are.
 */
const linksToOneShape = (listing: Listing, pageUrl: URL, base: URL): boolean => {
  const targets = listing.items.flatMap((item) => {
    const link = item.matches("a[href]") ? item : item.querySelector("a[href]")
    const url = URL.parse(link?.getAttribute("href")?.trim() ?? "", base)
    return url !== null && (url.protocol === "https:" || url.protocol === "http:") ? [url] : []
  })
  if (targets.length < leastLinkedItems) return false
  const least = Math.max(1, Math.ceil(targets.length * leastShapeShare))
  if (new Set(targets.map((url) => `${url.origin}${url.pathname}${url.search}`)).size < least) return false
  const shapes = new Map<string, number>()
  for (const url of targets) {
    if (url.host === pageUrl.host && url.pathname === pageUrl.pathname && url.search === pageUrl.search) continue
    const segments = url.pathname.split("/").filter((segment) => segment !== "")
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

/** The elements a reader sees beside a listing's container (`besideOf`), outside it. */
const shownBeside = (container: Element, isShown: (element: Element) => boolean): ReadonlyArray<Element> =>
  [...besideOf(container).querySelectorAll("*")].filter((element) => !container.contains(element) && isShown(element))

// Names of a part of a page that holds its page links, in a class, an id or
// a label.
const paginationSelector = "a[rel~=next i], [class*=paginat i], [id*=paginat i], [aria-label*=paginat i]"

/**
 * Whether a reader sees page links beside a listing's container
 * (`besideOf`): a link to the next page, a part named a pagination, or a run
 * of numbered links, three or more elements whose text is a number, 2 and 3
 * among them, beside a link.
 */
const pageLinksBeside = (container: Element, isShown: (element: Element) => boolean): boolean =>
  shownBeside(container, isShown).some((element) => {
    if (element.matches(paginationSelector)) return true
    const numbers = [...element.children].map(textOf).filter((text) => /^\d+$/.test(text))
    return numbers.length >= 3 && numbers.includes("2") && numbers.includes("3") &&
      element.querySelector("a[href]") !== null
  })

// A count of results, as "1,204 jobs" or "36 Ergebnisse". English and a few
// European languages' words only.
const resultCount =
  /\b\d[\d,.\u00a0 ]*\s+(results?|jobs?|items?|products?|listings?|homes?|properties|hotels?|stays|restaurants?|matches|ergebnisse|treffer|stellenangebote|résultats|offres|resultados|risultati|annunci)\b/i

/** Whether a reader sees a count of results beside a listing's container (`besideOf`), in an element's own text. */
const resultCountBeside = (container: Element, isShown: (element: Element) => boolean): boolean =>
  shownBeside(container, isShown).some((element) =>
    [...element.childNodes].some((node) => node.nodeType === 3 && resultCount.test(node.textContent ?? ""))
  )
