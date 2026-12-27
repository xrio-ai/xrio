// SPDX-License-Identifier: AGPL-3.0-only
import { type Listing, sectionAround } from "./Listings.ts"
import { collapseWhiteSpace, descendantsOf, isText, routeFragment } from "./Parsing.ts"

/**
 * What `ownListingSign` reads of the page around a listing: its own address,
 * the address its links are read against, each item's title link, by the
 * item's index, undefined for an item with none, and the title it gives
 * (`titleOf`), whether the page declares itself a search's results or a
 * collection in its markup, the page's other listings that are not its
 * navigation (`listings`), and what a reader sees: which elements
 * (`isShown`), how much text each shows (`lengthOf`) and the text itself
 * (`textOf`), each but for what the browser drew nothing of, where that is
 * known; and, where only a sign beside the listing makes it the page's own,
 * where such a sign may stand (`signsBeside`).
 */
interface OwnListingPage {
  readonly pageUrl: URL
  readonly base: URL
  readonly titleLinks: ReadonlyArray<Element | undefined>
  readonly titleOf: (link: Element) => string
  readonly declaresListing: boolean
  readonly listings: ReadonlyArray<Listing>
  readonly isShown: (element: Element) => boolean
  readonly lengthOf: (element: Element) => number
  readonly textOf: (element: Element) => string
  /**
   * Where given, only page links or a count of results beside the listing,
   * each that stands where this holds for its `sign`, make it the page's
   * own, and neither the page's markup nor its address, nor an item the page
   * opens, as for a listing after a main region that holds the page's
   * heading, of whose content the address and the markup speak, whose signs
   * stand after that region too, outside the page's frame, footer, banner
   * and dialogs, and its count outside navigation that leads to other paths
   * than the page's own.
   */
  readonly signsBeside?: (element: Element, sign: BesideSign) => boolean
}

/** A sign beside a listing that it is the page's own (`OwnListingPage.signsBeside`). */
export type BesideSign = "pageLinks" | "count"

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
 * beside the listing (`pageLinksBeside`, `resultCountBeside`), none of them
 * another listing's (`besideParts`). Every row of
 * link cards shares an address shape, a product's row of features and an
 * article's related stories among them, so the shape alone is no sign; with
 * a sign of the page, or the item opened, it marks a board. Where only a
 * sign beside the listing counts (`OwnListingPage.signsBeside`), a listing
 * with none where it may stand is not the page's own.
 */
export const ownListingSign = (listing: Listing, page: OwnListingPage): "page" | "openedItem" | undefined => {
  const titleLinks = page.titleLinks.map((link) => link !== undefined && page.isShown(link) ? link : undefined)
  if (!linksToOneShape(titleLinks, page.pageUrl, page.base)) return undefined
  const titles = titleLinks.flatMap((link) => link === undefined ? [] : [openedTitleOf(page.titleOf(link))])
  if (mostSharedCount(titles) * 2 >= listing.items.length) return undefined
  if (relatedHeading.test(headingAbove(listing, page))) return undefined
  const { signsBeside } = page
  if (signsBeside === undefined && (page.declaresListing || addressNamesCollection(page.pageUrl))) return "page"
  const besides = besideParts(listing, page)
  const standing = (sign: BesideSign) =>
    signsBeside === undefined ? besides : besides.filter((part) => signsBeside(part, sign))
  if (pageLinksBeside(standing("pageLinks"), page) || resultCountBeside(listing, standing("count"), page)) {
    return "page"
  }
  return signsBeside === undefined ? "openedItem" : undefined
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

/**
 * Whether a page's title, `title`, names one of `titles` (`namesOpenedItem`):
 * whole, or in one of its parts between the separators a title sets the
 * site's name apart by, as `Deckhand No. 1 | Quayside Work` names
 * `Deckhand No. 1`.
 */
export const titleNamesOpenedItem = (title: string, titles: OpenedItemTitles): boolean =>
  [title, ...title.split(titleSeparator)].some((part) => namesOpenedItem(part, titles))

// What sets a page's title apart from the site's name in it, as ` | `, ` - ` or `: `.
const titleSeparator = /\s+[|\-\u2013\u2014\u00b7\u00bb]\s+|:\s+/u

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

// A part of a page that stands as a whole of its own, its heading and its counts its own, but a `nav`, which holds a
// board's page links and often its count of results.
const ownPartSelector = "article, aside, section, [role~=article i], [role~=complementary i], [role~=region i]"

// A part of a page that stands as a whole of its own, its heading its own.
const sectionSelector = `nav, ${ownPartSelector}`

/**
 * The text of a listing's own heading as a reader sees it: walking back from
 * its first item, and up through the elements that hold it as far as the
 * part beside it (`besideOf`), the first heading met; the heading of a
 * heading's part, a `<header>` whatever the length of the introduction below
 * its heading, or a part of no more than `longestHeadingPart` characters
 * that opens with its one heading; or the last heading of a short part
 * (`longestPartBeside`), past short parts with no heading, as a line that
 * introduces a related box's cards, and past short sections with no heading
 * and no link, as a row of display buttons. Empty where another section
 * (`sectionSelector`) or a longer part stands first, as a pane of the item a
 * board opens, or a box of reading before the board, since a heading inside
 * it is that part's, not the listing's.
 */
const headingAbove = (listing: Listing, page: OwnListingPage): string => {
  const limit = besideOf(listing.container)
  for (let node = listing.items[0]; node !== undefined && node !== limit; node = node.parentElement ?? undefined) {
    for (let before = node.previousElementSibling; before !== null; before = before.previousElementSibling) {
      if (!page.isShown(before) || page.lengthOf(before) === 0) continue
      if (before.matches(headingSelector)) return page.textOf(before)
      const headings = [...before.querySelectorAll(headingSelector)].filter(page.isShown)
      const short = page.lengthOf(before) <= longestPartBeside
      if (before.matches(sectionSelector)) {
        if (short && headings.length === 0 && before.querySelector("a[href]") === null) continue
        return ""
      }
      const [first] = headings
      const headingPart = before.localName === "header" ||
        (headings.length === 1 && first !== undefined && page.lengthOf(before) <= longestHeadingPart &&
          opensWith(before, first, page))
      if (headingPart && first !== undefined) return page.textOf(first)
      if (!short) return ""
      const last = headings.at(-1)
      if (last !== undefined) return page.textOf(last)
    }
  }
  return ""
}

/**
 * Whether a heading's text names its box's items related or recommended
 * (`relatedHeading`), as a box of cards beside the page's content, not of
 * it. English words only, as for a listing of the page's own.
 */
export const namesRelated = (heading: string): boolean => relatedHeading.test(heading)

/** Whether the first text a reader sees in `part` is `heading`'s. */
const opensWith = (part: Element, heading: Element, page: OwnListingPage): boolean => {
  const first = descendantsOf(part).find((node) =>
    isText(node) && node.data.trim() !== "" && node.parentElement !== null && page.isShown(node.parentElement)
  )
  return first !== undefined && heading.contains(first)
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
 * `#/search?q=harbor`, read as a path on the address's origin, where it has
 * one (`routeFragment`) that reads so, else its own.
 */
const routeOf = (url: URL): URL =>
  (routeFragment.test(url.hash) ? URL.parse(`${url.origin}${url.hash.replace(routeFragment, "/")}`) : null) ?? url

/**
 * Whether a listing's items, by their title links, `titleLinks`, link to
 * pages of their own of one address shape: at least `leastLinkedItems` of
 * them lead to a web page off this one (`pageUrl`, links read against
 * `base`), and of all that lead to a web page at least `leastShapeShare`
 * lead to distinct pages (`addressOf`), and as many to pages off this one of
 * one host, first path segment and number of segments, as `/jobs/2041` and
 * `/jobs/2042` are, or of one route, as `#/jobs/2041`, read the same way
 * (`routeOf`). An item with no title link leads nowhere; links that stay on
 * the page, as a table of contents' do, and links to the base, which
 * cleaning writes for an empty address, are of no shape.
 */
const linksToOneShape = (titleLinks: ReadonlyArray<Element | undefined>, pageUrl: URL, base: URL): boolean => {
  const targets = titleLinks.flatMap((link) => {
    const href = link?.getAttribute("href")?.trim() ?? ""
    const url = href === "" ? null : URL.parse(href, base)
    return url !== null && (url.protocol === "https:" || url.protocol === "http:") ? [url] : []
  })
  const page = addressOf(pageUrl)
  const offPage = targets.filter((url) => addressOf(url) !== page && addressOf(url) !== addressOf(base))
  if (offPage.length < leastLinkedItems) return false
  const least = Math.ceil(targets.length * leastShapeShare)
  if (new Set(targets.map(addressOf)).size < least) return false
  const shapes = new Map<string, number>()
  for (const url of offPage) {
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

// A part that opens with its one heading, as a related box's heading above a
// paragraph that introduces its cards, shows at most this many characters:
// a longer one is a pane of its own, as of the item a board opens.
const longestHeadingPart = 2 * longestPartBeside

/**
 * The elements a reader sees beside a listing (`besideOf`), in its short
 * parts: inside its container, each outermost element that neither holds
 * nor is one of its items; above it, the siblings of the container and of
 * each element around it up to that part; each that shows no more than
 * `longestPartBeside` characters, as a summary line above a board's cards,
 * inside the element that holds them or outside it, or its page links below
 * them, with every element inside it; nothing of a longer part, as a block
 * of prose, nor of a part that holds another of the page's listings
 * (`OwnListingPage.listings`) or stands inside one, since a count or page
 * links there are that listing's.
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
  // The other listings, but those around this one, inside whose container every part of it stands.
  const others = page.listings.filter((other) => other !== listing && !other.container.contains(listing.container))
  const ofAnother = (part: Element) =>
    others.some((other) => part.contains(other.container) || other.container.contains(part))
  return parts.filter((part) => page.lengthOf(part) <= longestPartBeside && !ofAnother(part)).flatMap((part) =>
    [part, ...part.querySelectorAll("*")].filter(page.isShown)
  )
}

// Names of a part of a page that holds its page links, in a class, an id or
// a label.
const paginationSelector = "[class*=paginat i], [id*=paginat i], [aria-label*=paginat i]"

/**
 * Whether `url` is another page of the page at `pageUrl`: of its origin, of
 * its path once the segments that number a page are left out, a number or
 * the word `page` before one, as `/page/2` or `/2` are, and with the same
 * value for each key of the query both hold but those that number a page
 * (`pageKey`), so that a link to another article on the same page number is
 * none, while one that leaves out a key of the page's own, as `?start=5`
 * from `?context=main`, is another page; each read for the address and for
 * its hash route (`routeOf`); and not the page itself.
 */
const isAnotherPageOf = (url: URL, pageUrl: URL): boolean =>
  url.origin === pageUrl.origin && addressOf(url) !== addressOf(pageUrl) && sameButPage(url, pageUrl) &&
  sameButPage(routeOf(url), routeOf(pageUrl))

/**
 * Whether two addresses are the same but for what numbers a page
 * (`isAnotherPageOf`): their paths once numbered segments are left out, and
 * each key of the query both hold, but those that number a page, with the
 * same values.
 */
const sameButPage = (one: URL, other: URL): boolean =>
  unnumbered(one.pathname) === unnumbered(other.pathname) &&
  [...new Set(one.searchParams.keys())].every((key) =>
    pageKey.test(key) || !other.searchParams.has(key) ||
    one.searchParams.getAll(key).join("&") === other.searchParams.getAll(key).join("&")
  )

/** A path without the segments that number a page (`isAnotherPageOf`). */
const unnumbered = (path: string): string =>
  path.split("/").filter((segment) => segment !== "" && !/^\d+$/.test(segment) && !pageWord.test(segment))
    .join("/")

// A path segment that says the number after it is a page's, as `/page/2`.
const pageWord = /^(page|p)$/i

// A query's key whose number is a page's, or where a page starts, as `?page=2` or `?start=20`, also after a name of
// the list it pages, as `?8eb5252b_page=2`.
const pageKey = /^(\w*[_.-])?(p|pg|pn|page|paged|page_?num(ber)?|start|offset)$/i

/**
 * Whether a link reads as a page's number: it shows a number, as `2`, or its
 * address, `url`, or its hash route (`routeOf`), numbers a page, by a
 * query's key (`pageKey`) or a path's segment before a number (`pageWord`),
 * as a "Next" link to `?page=2`, `/page/2` or `#/jobs?page=2` does; a link
 * to the next article, as `/lanterns/29` or `?article=wicks`, does not.
 */
const readsAsPageNumber = (link: Element, url: URL, page: OwnListingPage): boolean =>
  /^\d+$/.test(page.textOf(link)) || [url, routeOf(url)].some((address) => {
    if ([...address.searchParams].some(([key, value]) => pageKey.test(key) && /^\d+$/.test(value.trim()))) return true
    const segments = address.pathname.split("/")
    return segments.some((segment, at) => pageWord.test(segment) && /^\d+$/.test(segments[at + 1] ?? ""))
  })

/**
 * Whether page links stand among `besides`, the elements a reader sees
 * beside a listing (`besideParts`): a part named a pagination, or a run of
 * three or more numbered elements, 2 and 3 among them, that holds a link a
 * reader sees to another page of this one (`isAnotherPageOf`) that reads as
 * a page's number (`readsAsPageNumber`), so that an empty placeholder is
 * none, and neither is a link to the next article in a part named an
 * article's pagination; a lone link to the next page, which an article's
 * link to the next article is too, is none either.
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
        return url !== null && isAnotherPageOf(url, page.pageUrl) && readsAsPageNumber(link, url, page)
      })
  })

// A count of results, as "1,204 jobs" or "36 Ergebnisse". English and a few
// European languages' words only.
const resultCount =
  /(^|[^\p{L}\p{N}])\d[\d,.\u00a0 ]*\s+(results?|jobs?|items?|products?|listings?|homes?|properties|hotels?|stays|restaurants?|matches|ergebnisse|treffer|stellenangebote|résultats|offres|resultados|risultati|annunci)(?![\p{L}\p{N}])/iu

/**
 * Whether a count of results stands among `besides`, the elements a reader
 * sees beside `listing` (`besideParts`), read in the whole text a reader
 * sees of an element, so that a number in an element of its own beside its
 * noun counts; but for one in a part of its own (`ownPartSelector`) that
 * does not hold the listing, which counts that part's things, read neither
 * in that part nor in an element around it, whose other elements are read
 * each.
 */
const resultCountBeside = (listing: Listing, besides: ReadonlyArray<Element>, page: OwnListingPage): boolean => {
  const isOther = (part: Element) => !part.contains(listing.container)
  return besides.some((element) => {
    const section = element.closest(ownPartSelector)
    if (section !== null && isOther(section)) return false
    if ([...element.querySelectorAll(ownPartSelector)].some(isOther)) return false
    return resultCount.test(page.textOf(element))
  })
}
