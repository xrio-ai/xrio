// SPDX-License-Identifier: AGPL-3.0-only
import {
  appendAll,
  childrenOf,
  collapseWhiteSpace,
  descendantsOf,
  isElement,
  isText,
  replaceWithAll,
  routeFragment
} from "./Parsing.ts"
import { textOf } from "./Text.ts"

/**
 * A part of a page that lists items of one kind, as a feed lists posts, a
 * board its threads, a front page its stories, a search its results and a
 * store its products: an element, its `container`, whose children are its
 * `items`, each a link to the item with the short text shown beside it.
 */
export interface Listing {
  readonly container: Element
  readonly items: ReadonlyArray<Element>
}

// A listing has at least this many items. Fewer alike blocks, each with a
// title's link, are as often a page's own parts, as an article's sections, as
// a list.
const leastListingItems = 4

/** The classes an element names, as a list of words. */
const classesOf = (element: Element): ReadonlyArray<string> =>
  (element.getAttribute("class") ?? "").split(/\s+/).filter((name) => name !== "")

/**
 * What makes the elements of a listing alike, as a template a page repeats
 * makes them: their tag, and the class most of them name, when any does.
 */
interface Kind {
  readonly tag: string
  readonly className: string | undefined
}

/** The kind of the elements of `group`, all of one tag (`Kind`). */
const kindOf = (group: ReadonlyArray<Element>, tag: string): Kind => {
  const counts = new Map<string, number>()
  for (const element of group) {
    for (const name of new Set(classesOf(element))) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  let className: string | undefined
  for (const [name, count] of counts) {
    if (className === undefined || count > (counts.get(className) ?? 0)) className = name
  }
  return { tag, className }
}

/**
 * Whether an element is of `kind`: of its tag, and naming its class when it
 * has one. Plain list items and table rows, which name no class, are alike
 * by their tag; a page's own blocks, put side by side, each name a class of
 * their own.
 */
const isOfKind = (element: Element, kind: Kind): boolean =>
  element.localName === kind.tag && (kind.className === undefined || classesOf(element).includes(kind.className))

/**
 * Whether an element is a link outside any paragraph: a listed item's title
 * links to the item, while a link in a paragraph's text is the prose's own,
 * as an article's is.
 */
const isLinkOutsideProse = (link: Element): boolean =>
  link.localName === "a" && link.hasAttribute("href") && link.closest("p") === null

/** Whether a link is named by a non-empty `aria-label`. */
const isLabeled = (link: Element): boolean => (link.getAttribute("aria-label") ?? "").trim() !== ""

/** A link's `aria-label`, white space collapsed. */
const labelOf = (link: Element): string => collapseWhiteSpace(link.getAttribute("aria-label") ?? "").trim()

/** An element's text, white space collapsed. */
const wholeTextOf = (element: Element): string => collapseWhiteSpace(element.textContent ?? "").trim()

/**
 * Whether text inside `element` that reads `label` can be a title: outside
 * any link and code, and in no paragraph that holds more than `label`, since
 * a word in a paragraph's prose or in code is the prose's own, while a card
 * may write its title as a paragraph of its own.
 */
const isTitleContext = (element: Element, label: string): boolean => {
  if (element.closest("a, code, pre") !== null) return false
  const paragraph = element.closest("p")
  return paragraph === null || wholeTextOf(paragraph) === label
}

/**
 * Where `item` shows `label` as a title written beside its link is, among
 * the elements `counts` keeps (`isTitleContext`): the element whose whole
 * text is `label`, holding no link and no code, the innermost when several
 * nested are so; else a text of its own that reads `label`, as a heading's
 * beside a badge in it, `Title<span>New</span>`. Undefined when none is so.
 */
const labelShownIn = (
  item: Element,
  label: string,
  counts: (element: Element) => boolean = () => true
): Element | Text | undefined => {
  const shown = [...item.querySelectorAll("*")].filter((element) =>
    wholeTextOf(element) === label && element.querySelector("a, code, pre") === null &&
    isTitleContext(element, label) && counts(element)
  )
  const innermost = shown.find((element) => !shown.some((other) => other !== element && element.contains(other)))
  if (innermost !== undefined) return innermost
  return descendantsOf(item).find((node): node is Text => {
    const parent = node.parentElement
    return isText(node) && parent !== null && collapseWhiteSpace(node.data).trim() === label &&
      isTitleContext(parent, label) && counts(parent)
  })
}

/**
 * How a page shows its elements: how much text each shows, 0 for what a
 * reader does not see, and whether a reader sees it at all, which a link
 * that shows no text, as a picture's, needs beside its length.
 */
export interface Shown {
  readonly lengthOf: (element: Element) => number
  readonly isShown: (element: Element) => boolean
  /**
   * How much text each element shows of what the browser drew, where that is
   * known: a span a stylesheet hides shows none.
   */
  readonly drawnLengthOf?: (element: Element) => number
  /**
   * Whether the browser drew anything of an element, where that is known: an
   * icon's link a stylesheet hides is drawn nothing of.
   */
  readonly isDrawn?: (element: Element) => boolean
}

/**
 * The links of an item that may be its title, outside any paragraph
 * (`isLinkOutsideProse`): its first link that shows text, alone; or, when
 * none does, every link a reader sees that is named by its `aria-label`, as
 * a card's picture is when the card writes its title beside it as plain
 * text, or a link drawn over the whole card; or, when none is so, in an
 * item that holds a heading and every link of which a reader sees, of those
 * the browser drew where that is known, is a button's (`isButtonLink`), its
 * first such link that shows text, alone, as
 * a card of a heading and a "Learn about" link has no other, which
 * Readability leaves out whole, its link being too much of its text. A link
 * that shows no text
 * beside one that does is a button's, as an icon to edit a post, not the
 * title's; a hidden one is no reader's.
 */
const titleLinksOf = (item: Element, shown: Shown): ReadonlyArray<Element> => {
  const links = [item, ...item.querySelectorAll("a[href]")].filter(isLinkOutsideProse)
  const showsText = links.find((link) => shown.lengthOf(link) > 0)
  if (showsText !== undefined) return [showsText]
  const labeled = links.filter((link) => isLabeled(link) && shown.isShown(link))
  if (labeled.length > 0) return labeled
  if (item.querySelector("h1, h2, h3, h4, h5, h6") === null) return []
  const seen = [item, ...item.querySelectorAll("a[href]")].filter((link) =>
    link.localName === "a" && shown.isShown(link) && shown.isDrawn?.(link) !== false
  )
  if (!seen.every((link) => isButtonLink(link, shown))) return []
  const button = seen.find((link) => shown.lengthOf(link) > 0)
  return button === undefined ? [] : [button]
}

/**
 * Whether a link is a button's: all a reader sees of its paragraph, by
 * `shown`, of what the browser drew where that is known, as a card that shows a heading and a "Learn about" link writes
 * it, or an icon's link alone in its paragraph, so no prose's.
 */
const isButtonLink = (link: Element, shown: Shown): boolean => {
  const paragraph = link.closest("p")
  const lengthOf = shown.drawnLengthOf ?? shown.lengthOf
  return paragraph !== null && lengthOf(paragraph) === lengthOf(link)
}

/**
 * An item's title link, one of `titleLinksOf`: among links named only by
 * their `aria-label`, the one whose label the item shows as text
 * (`labelShownIn`), as a card's heading, else the first, so that an icon
 * before it, as one to save the item, is not the title. Undefined when the
 * item holds none.
 */
export const titleLinkOf = (item: Element, shown: Shown): Element | undefined => {
  const links = titleLinksOf(item, shown)
  if (links.length < 2) return links[0]
  const showsText = (element: Element) => shown.lengthOf(element) > 0
  return links.find((link) => labelShownIn(item, labelOf(link), showsText) !== undefined) ?? links[0]
}

/**
 * The title a title link gives: its text, as `readText` reads it (its whole
 * text unless given), or its `aria-label` where it shows none.
 */
export const linkTitleOf = (link: Element, readText: (element: Element) => string = wholeTextOf): string => {
  const text = readText(link)
  return text !== "" ? text : labelOf(link)
}

/** Whether an element is, or holds, a title's link (`titleLinksOf`). */
const holdsTitleLink = (element: Element, shown: Shown): boolean => titleLinksOf(element, shown).length > 0

/** Whether an element's title link (`titleLinksOf`) shows no text, named only by its `aria-label`. */
const isLabelTitled = (element: Element, shown: Shown): boolean => {
  const [link] = titleLinksOf(element, shown)
  return link !== undefined && shown.lengthOf(link) === 0
}

/**
 * Where an item's title link (`titleLinkOf`) sits in it: the tag and classes
 * of each element from the link up to the item, the item left out. Items of
 * one template, as a feed's posts, hold their titles in the same place.
 * Undefined when the item holds no title link.
 */
export const titlePlaceOf = (item: Element, shown: Shown): string | undefined => {
  const link = titleLinkOf(item, shown)
  if (link === undefined) return undefined
  const steps: Array<string> = []
  for (let node: Element | null = link; node !== null && node !== item; node = node.parentElement) {
    steps.push([node.localName, ...classesOf(node).toSorted()].join("."))
  }
  return steps.join(" < ")
}

/** A group of alike items found among an element's children, with their kind. */
interface Found extends Listing {
  readonly kind: Kind
}

// A group of alike children found in one element has at least this many
// items: a feed can draw its first posts in one element and the rest in
// another, a few in each, and widening (`widenedTo`) joins them.
const leastGroupItems = 2

/**
 * The group of alike items among the children of `container` that show text,
 * by `lengthOf`: of the tag most of them share, at least `leastGroupItems` of
 * one kind (`kindOf`) and holding a title's link (`holdsTitleLink`), and at
 * least half of that tag's children so. Those children are its items; the
 * rest, such as the rules a feed draws between its posts, or an
 * advertisement among them, are not.
 */
const foundIn = (container: Element, shown: Shown): Found | undefined => {
  const { lengthOf } = shown
  const groups = new Map<string, Array<Element>>()
  for (const child of container.children) {
    if (lengthOf(child) === 0) continue
    const group = groups.get(child.localName)
    if (group === undefined) groups.set(child.localName, [child])
    else group.push(child)
  }
  let largest: ReadonlyArray<Element> = []
  for (const group of groups.values()) if (group.length > largest.length) largest = group
  const tag = largest[0]?.localName
  if (tag === undefined || largest.length < leastGroupItems) return undefined
  const kind = kindOf(largest, tag)
  const items = largest.filter((item) => isOfKind(item, kind) && holdsTitleLink(item, shown))
  return items.length >= leastGroupItems && items.length * 2 >= largest.length
    ? { container, items, kind }
    : undefined
}

/** The element that holds all of `elements`, the innermost one; undefined for none. */
const holderOf = (elements: ReadonlyArray<Element>): Element | undefined => {
  let holder: Element | null | undefined = elements[0]?.parentElement
  for (const element of elements) {
    while (holder !== null && holder !== undefined && !holder.contains(element)) holder = holder.parentElement
  }
  return holder ?? undefined
}

// The elements that make a part of the page a section of its own, as a
// "Recommended" box beside a feed is: widening stays inside one. A page can
// mark any element so by the landmark role of one of these.
const sectioningNames: ReadonlySet<string> = new Set(["aside", "main", "nav", "section"])
const sectioningRoles: ReadonlySet<string> = new Set(["complementary", "main", "navigation", "region"])

/** The roles an element names, in lower case. */
const rolesOf = (element: Element): ReadonlyArray<string> =>
  (element.getAttribute("role") ?? "").toLowerCase().split(/\s+/).filter((role) => role !== "")

/** Whether an element is a section of the page's own: a sectioning element, or one whose role is a landmark's of them. */
const isSection = (element: Element): boolean =>
  sectioningNames.has(element.localName) || rolesOf(element).some((role) => sectioningRoles.has(role))

/**
 * Whether an element is a part of the page beside its content, by its tag or
 * its role: an `<aside>`, as a box of recommendations, or a `<nav>`.
 */
export const isBesideContent = (element: Element): boolean =>
  element.localName === "aside" || element.localName === "nav" ||
  rolesOf(element).some((role) => role === "complementary" || role === "navigation")

/** The innermost section (`isSection`) that holds `element`, or the page's root. */
export const sectionAround = (element: Element): Element => {
  let node: Element = element
  for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
    node = parent
    if (isSection(parent)) return parent
  }
  return node
}

/** The section a group found in `container` lists in: `container` itself when it is one, or the one around it. */
const sectionOfGroup = (container: Element): Element => isSection(container) ? container : sectionAround(container)

/**
 * The listing of every item of `kind` among `elements` (`isOfKind`) in the
 * section `section` (`sectionAround`), those inside another left out, with
 * the element that holds them all as its container, when that element shows
 * mostly their text, by `lengthOf`: a feed that draws its first posts in one
 * element and loads the rest into another beside them lists them all, while
 * items of the same template in a box of their own beside it are not its.
 * Undefined otherwise, as when items of the kind are also a menu's elsewhere
 * in the section.
 *
 * A title link named only by its `aria-label` (`isLabelTitled`) says less of
 * a template than one that shows text, so where it is one side's, an
 * element joins the items only when its title is given as the found group's
 * items give theirs, by a label or by text, in the same place
 * (`titlePlaceOf`): one of `titles`, those at least half of the found
 * group's items give, or each its items give where none is so, read by
 * `titleOf`. With `labeled`, the
 * found group's items titled so, an element whose title is given otherwise
 * is left out, as a menu's entries are beside cards that each link through
 * a picture or a link drawn over them. An element titled so whose title is
 * given otherwise is none of the items, though its text counts towards the
 * container's, as an element holding no title link does: so are category
 * tiles drawn with a feed's tag and class. Those rules choose only what
 * widening adds: the found group's own items stay (`keepingFound`). With
 * the listing, `inSection`, every element of `kind` in the section, in the
 * page's order.
 */
const widenedTo = (
  ofKind: ReadonlyArray<Element>,
  section: Element,
  titles: ReadonlySet<string>,
  labeled: boolean,
  titleOf: (element: Element) => { readonly key: string; readonly labeled: boolean } | undefined,
  lengthOf: (element: Element) => number
): Widened | undefined => {
  const titledAlike = (element: Element): boolean => titles.has(titleOf(element)?.key ?? "")
  const inSection = ofKind.filter((element) => sectionAround(element) === section)
  const joined = inSection.filter((element) => !labeled || titleOf(element) === undefined || titledAlike(element))
  const holder = holderOf(joined)
  if (holder === undefined) return undefined
  const shown = joined.reduce((sum, element) => sum + lengthOf(element), 0)
  if (shown * 2 <= lengthOf(holder)) return undefined
  const items = joined.filter((item) => {
    const title = titleOf(item)
    return title !== undefined && (!title.labeled || titledAlike(item))
  })
  return { container: holder, items, inSection }
}

/** A widened listing (`widenedTo`), with every element of its kind in its section, in the page's order. */
interface Widened extends Listing {
  readonly inSection: ReadonlyArray<Element>
}

/**
 * `wide` with the found group's `items` among its items, in the page's
 * order: a story the found group holds stays though its title is given as
 * few of the others give theirs, as by a picture among stories titled by
 * text, since the main content may have been picked from it.
 */
const keepingFound = (wide: Widened, items: ReadonlyArray<Element>): Listing => {
  const kept = new Set([...wide.items, ...items])
  return { container: wide.container, items: wide.inSection.filter((element) => kept.has(element)) }
}

/** The elements of `kind` among `elements` (`isOfKind`), but those inside another of them. */
const outermostOfKind = (elements: ReadonlyArray<Element>, kind: Kind): ReadonlyArray<Element> => {
  const ofKind = elements.filter((element) => isOfKind(element, kind))
  const kindSet: ReadonlySet<Element> = new Set(ofKind)
  return ofKind.filter((element) => {
    for (let node = element.parentElement; node !== null; node = node.parentElement) {
      if (kindSet.has(node)) return false
    }
    return true
  })
}

/**
 * The listings among `elements`: each group of alike items found in an
 * element (`foundIn`), widened to the other items of its kind in its section
 * (`widenedTo`) when there are more of those, with at least
 * `leastListingItems` items, each container once. `shown` says how much text
 * an element shows, 0 for what a reader does not see, and whether a reader
 * sees it. The items of a kind are read once, how each element gives its
 * title once, and each section's widened
 * listing once for each kind of found group (`widenedTo`), which many groups
 * of a page can share, as a directory's do.
 */
export const listingsOf = (elements: ReadonlyArray<Element>, shown: Shown): ReadonlyArray<Listing> => {
  const { lengthOf } = shown
  const listings = new Map<Element, Listing>()
  const byKind = new Map<string, ReadonlyArray<Element>>()
  const widened = new Map<string, Map<Element, Widened | undefined>>()
  // How each element gives its title: by a label or by text, and where (`titlePlaceOf`), read once.
  const titles = new Map<Element, { readonly key: string; readonly labeled: boolean } | undefined>()
  const titleOf = (element: Element) => {
    if (!titles.has(element)) {
      const place = titlePlaceOf(element, shown)
      const labeled = isLabelTitled(element, shown)
      titles.set(element, place === undefined ? undefined : { key: `${labeled ? "label" : "text"} ${place}`, labeled })
    }
    return titles.get(element)
  }
  for (const container of elements) {
    const found = foundIn(container, shown)
    if (found === undefined) continue
    const key = `${found.kind.tag} ${found.kind.className ?? ""}`
    let ofKind = byKind.get(key)
    if (ofKind === undefined) {
      ofKind = outermostOfKind(elements, found.kind)
      byKind.set(key, ofKind)
    }
    // Where at least half of the items give their titles one way, as a feed's stories do, a way only the others
    // have is not the listing's, so its neighbors given so are not; where none is so, as among a front page's
    // sections, each way is.
    const counted = new Map<string, number>()
    for (const item of found.items) {
      const title = titleOf(item)?.key
      if (title !== undefined) counted.set(title, (counted.get(title) ?? 0) + 1)
    }
    const held = [...counted].filter(([, count]) => count * 2 >= found.items.length)
    const foundTitles: ReadonlySet<string> = new Set((held.length > 0 ? held : [...counted]).map(([title]) => title))
    const labeled = found.items.filter((item) => titleOf(item)?.labeled === true).length * 2 > found.items.length
    const widenedKey = `${key}\n${labeled}\n${[...foundTitles].toSorted().join("\n")}`
    let bySection = widened.get(widenedKey)
    if (bySection === undefined) {
      bySection = new Map()
      widened.set(widenedKey, bySection)
    }
    const section = sectionOfGroup(container)
    if (!bySection.has(section)) {
      bySection.set(section, widenedTo(ofKind, section, foundTitles, labeled, titleOf, lengthOf))
    }
    const wide = bySection.get(section)
    const kept = wide !== undefined && wide.container.contains(container) ? keepingFound(wide, found.items) : undefined
    const listing = kept !== undefined && kept.items.length > found.items.length
      ? kept
      : { container: found.container, items: found.items }
    if (listing.items.length >= leastListingItems && !listings.has(listing.container)) {
      listings.set(listing.container, listing)
    }
  }
  return [...listings.values()]
}

/**
 * A finder of the other cards of a listing's template among `elements`, as
 * `shown` shows the page, each listing's in the page's order: each outermost
 * element, of whatever tag, that names a class at least half of the
 * listing's items name and that neither the listing's container nor any
 * element around it names, since a class every element of a part of the
 * page names tells nothing of a template; whose title link shows text and
 * sits where one of the items holds theirs (`titlePlaceOf`); and that is
 * none of the items, inside none and holds none. A page can draw the cards
 * of one template in several modules, as a front page's lead stories, its
 * sections' pairs and its feed, each module a listing of its own or none, or
 * wrap a few of a grid's cards in an element of another kind, as sponsored
 * products, which are then none of the grid's items (`listingsOf`). A title
 * named only by a label says less of a template than one a reader sees, and
 * gives no card. The finder reads the page once for each template, however
 * many listings share it, as a front page's sections of one template each
 * are, and each element's title place once.
 */
export const templateCardsFinder = (
  elements: ReadonlyArray<Element>,
  shown: Shown
): (listing: Listing) => ReadonlyArray<Element> => {
  const titlePlaces = new Map<Element, string | undefined>()
  // Where an element's title link sits, for one whose title link shows text; undefined for any other.
  const shownTitlePlaceOf = (element: Element): string | undefined => {
    if (!titlePlaces.has(element)) {
      const link = titleLinkOf(element, shown)
      titlePlaces.set(
        element,
        link !== undefined && shown.lengthOf(link) > 0 ? titlePlaceOf(element, shown) : undefined
      )
    }
    return titlePlaces.get(element)
  }
  const scans = new Map<string, ReadonlyArray<Element>>()
  return (listing) => {
    const counts = new Map<string, number>()
    for (const item of listing.items) {
      for (const name of new Set(classesOf(item))) counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    const around = new Set<string>()
    for (let node: Element | null = listing.container; node !== null; node = node.parentElement) {
      for (const name of classesOf(node)) around.add(name)
    }
    const own = new Set(
      [...counts].filter(([name, count]) => count * 2 >= listing.items.length && !around.has(name)).map(([name]) =>
        name
      )
    )
    const places = new Set(listing.items.flatMap((item) => titlePlaceOf(item, shown) ?? []))
    if (own.size === 0 || places.size === 0) return []
    const template = JSON.stringify([[...own].toSorted(), [...places].toSorted()])
    const scanned = scans.get(template) ??
      elements.filter((element) =>
        classesOf(element).some((name) => own.has(name)) && places.has(shownTitlePlaceOf(element) ?? "")
      )
    scans.set(template, scanned)
    const { besideItems } = standingTo(listing)
    return outermostCardsOf(scanned.filter(besideItems))
  }
}

/**
 * How an element stands to a listing's items: `besideItems`, whether it is
 * none of them, inside none and holding none, as a card beside them is.
 */
const standingTo = (listing: Listing): { readonly besideItems: (element: Element) => boolean } => {
  const items: ReadonlySet<Element> = new Set(listing.items)
  const holdingItems = new Set<Element>()
  for (const item of listing.items) {
    for (let node = item.parentElement; node !== null && !holdingItems.has(node); node = node.parentElement) {
      holdingItems.add(node)
    }
  }
  const inItem = (element: Element): boolean => {
    for (let node: Element | null = element; node !== null; node = node.parentElement) {
      if (items.has(node)) return true
    }
    return false
  }
  return { besideItems: (element) => !inItem(element) && !holdingItems.has(element) }
}

/** Of `cards`, in their order, those inside none of the others. */
const outermostCardsOf = (cards: ReadonlyArray<Element>): ReadonlyArray<Element> => {
  const found: ReadonlySet<Element> = new Set(cards)
  return cards.filter((card) => {
    for (let node = card.parentElement; node !== null; node = node.parentElement) if (found.has(node)) return false
    return true
  })
}

// A listing's items lead to pages of one kind (`pageKindOf`) where the title
// links of at least `leastListingItems` of them lead to a page, and at least
// this share of those lead to pages of that kind: a measured choice, as for a
// board's address shape.
const leastKindShare = 0.75

// A card's title shows at least this many characters: shorter ones, as an
// edit link's word, name nothing.
const leastCardTitleLength = 3

// A card's title that is a count, as `120`, `1.2K reviews` or `(120+ reviews)`,
// names nothing but the count. English words only.
const countTitle = /^\(?\d[\d,.\s]*[km]?\+?\s*(reviews?|ratings?|comments?|votes?|photos?|replies|answers)?\)?$/i

// A key of an address's query that says where a link was followed from, not
// which page it leads to: a campaign's tag or an ad click's id. A key a site
// may also name its pages by, as `ref` or `source`, is read as part of the
// address.
const trackingKey = /^(utm_\w+|fbclid|gclid|msclkid)$/i

/**
 * The kind of page an address, `href`, leads to: its host, its number of
 * path segments and its first segment up to the first digit, as
 * `/products/` for `/products/41`, or `Item_Review-g` for
 * `/Item_Review-g10-d41-Pine_Hollow.html`, since a site can name each
 * item's page by one segment that opens with its kind and goes on with its
 * numbers and name. Undefined for an address that is not a web page's, has
 * no path, or names a part of a page by its fragment, as a heading's
 * permalink does, which names no card.
 */
const pageKindOf = (href: string | null): string | undefined => {
  const url = href === null ? null : URL.parse(href.trim())
  if (url === null || (url.protocol !== "https:" && url.protocol !== "http:") || url.hash !== "") return undefined
  const segments = url.pathname.split("/").filter((segment) => segment !== "")
  const [first] = segments
  return first === undefined ? undefined : `${url.host}/${segments.length}/${first.replace(/\d.*$/, "")}`
}

/**
 * The page an address leads to: the address without its fragment and
 * without the keys of its query that say only where the link was followed
 * from (`trackingKey`), its query's keys in one order, so that
 * `?utm_source=mail` and `?utm_source=list` lead to the page the plain
 * address does, and `?a=1&b=2` to the page `?b=2&a=1` does, while `?id=41`
 * and `?id=42` lead to two, and neither is the page without an id.
 */
const pageOf = (href: string): string => {
  const address = href.trim().split("#")[0] ?? ""
  const url = URL.parse(address)
  if (url === null) return address
  // Read whole before any is deleted, since deleting a key changes what is left to read.
  const tracking = [...url.searchParams.keys()].filter((key) => trackingKey.test(key))
  for (const key of tracking) url.searchParams.delete(key)
  // Its keys sorted and written again whether a key was deleted or not, so that one query reads the same on every
  // link, its keys in another order on one, or a space written `%20` on one and `+` once a key is deleted from another.
  url.searchParams.sort()
  return url.href
}

/**
 * A finder of the cards of other designs that stand among a listing's items,
 * as a box of reservation cards between a ranked list's entries, or beside
 * them, as such a box right before the list, each listing's in the page's
 * order: inside the listing's container or a sibling before it, among
 * `elements`, as `shown` shows the page, of what the browser drew where that
 * is known, none of its items, inside none and holding none, each outermost
 * element whose title link (`titleLinkOf`, as the browser drew the page)
 * shows at least `leastCardTitleLength` characters, is no count
 * (`countTitle`), and leads to the kind of page most of the items lead to
 * (`pageKindOf`, `leastKindShare`), whose links of that kind a reader sees
 * all lead to that one page (`pageOf`), which shows text beside its links,
 * as a menu's entry, a table of contents' entry or a caption's link does
 * not, and whose headings, where it holds any, hold that title link, as a
 * section with an edit link beside its heading does not. Where a browser
 * drew the page and what it drew is still to be read (`drawingToCome`), a
 * link before the title may be one it drew nothing of, and so may a link
 * to another page: there the title is the first link that shows text and
 * leads to the items' kind of page, and a card is not refused for leading
 * to more than one page, so that the search that reads what it drew judges
 * both. Such cards are
 * too few, or show too little, to be a listing of their own, and Readability
 * leaves them out as mostly links; the cards of the listing's own template
 * are `templateCardsFinder`'s.
 */
export const kinCardsFinder = (
  elements: ReadonlyArray<Element>,
  shown: Shown,
  drawingToCome: boolean
): (listing: Listing) => ReadonlyArray<Element> => {
  const among: ReadonlySet<Element> = new Set(elements)
  const lengthOf = shown.drawnLengthOf ?? shown.lengthOf
  const seen = (element: Element) => shown.isShown(element) && shown.isDrawn?.(element) !== false
  // The page as a reader sees it, of what the browser drew where that is known.
  const read: Shown = { ...shown, lengthOf, isShown: seen }
  return (listing) => {
    const counts = new Map<string, number>()
    let linked = 0
    for (const item of listing.items) {
      const kind = pageKindOf(titleLinkOf(item, shown)?.getAttribute("href") ?? null)
      if (kind === undefined) continue
      linked++
      counts.set(kind, (counts.get(kind) ?? 0) + 1)
    }
    const [kind, count] = [...counts].reduce<readonly [string, number]>(
      (most, each) => each[1] > most[1] ? each : most,
      ["", 0]
    )
    if (linked < leastListingItems || count < linked * leastKindShare) return []
    const { besideItems } = standingTo(listing)
    const titleOf = (element: Element): Element | undefined =>
      drawingToCome
        ? [element, ...element.querySelectorAll("a[href]")].find((each) =>
          each.matches("a[href]") && each.closest("p") === null && lengthOf(each) > 0 &&
          pageKindOf(each.getAttribute("href")) === kind
        )
        : titleLinkOf(element, read)
    const isCard = (element: Element): boolean => {
      if (!among.has(element) || !besideItems(element)) return false
      const link = titleOf(element)
      if (link === undefined || pageKindOf(link.getAttribute("href")) !== kind) return false
      const title = collapseWhiteSpace(link.textContent ?? "").trim()
      if (title.length < leastCardTitleLength || countTitle.test(title)) return false
      const links = [element, ...element.querySelectorAll("a[href]")]
        .filter((each) => each.matches("a[href]") && each.parentElement?.closest("a[href]") === null && seen(each))
      const pages = new Set(links.flatMap((each) => {
        const page = pageOf(each.getAttribute("href") ?? "")
        return pageKindOf(page) === kind ? [page] : []
      }))
      if (pages.size !== 1 && !drawingToCome) return false
      if (links.reduce((sum, each) => sum + lengthOf(each), 0) >= lengthOf(element)) return false
      const headings = [...element.querySelectorAll("h1, h2, h3, h4, h5, h6")]
        .filter((heading) => lengthOf(heading) > 0)
      return headings.length === 0 || headings.some((heading) => heading.contains(link))
    }
    // A box beside the listing stands before it, as one that opens a list of results; after it stand a page's
    // footnotes and its related rows.
    const before: Array<Element> = []
    for (let each = listing.container.previousElementSibling; each !== null; each = each.previousElementSibling) {
      before.unshift(each)
    }
    const cards = [...before, listing.container].flatMap((root) => [
      ...(root === listing.container ? [] : [root]),
      ...root.querySelectorAll("*")
    ]).filter(isCard)
    return outermostCardsOf(cards)
  }
}

// Marks each element of each listed item with the item's key, `<listing>.<item>`,
// a key for each listing it is in, so that the main content Readability
// returns shows which of its text came from which item. Readability scores
// an element by its tag, class and id, and carries an element's attributes
// when it changes its tag, so a mark leaves its pick as it was.
const itemsMark = "data-xrio-items"

const keyOf = (listing: number, item: number): string => `${listing}.${item}`

// Marks each listed item's title link (`titleLinkOf`) with the keys of the
// items it titles, as `itemsMark` writes them, so that a pick that kept an
// item's text and left out its title shows it (`listingPickedFrom`).
const titleMark = "data-xrio-title"

// Marks the heading of each listing that has one (`headingBefore`) with the
// listing's index, a key for each listing it heads, so that the main content
// Readability returns shows which listings' headings it kept.
const headingMark = "data-xrio-heading"

/**
 * The heading right before a listing's first item in its section
 * (`sectionAround`), with no text a reader sees between them, by
 * `lengthOf`: the element before the item, or before an element around it,
 * that shows text, where that text is all its last heading's that shows
 * text, as a section's
 * heading inside the listing's container above its first card, or in a
 * wrapper of its own above the grid of its cards. An element `passes` says
 * to pass is read past, as the cards of one box before a card. Undefined
 * where text of another kind comes first, or none does inside the section.
 */
export const headingBefore = (
  listing: Listing,
  lengthOf: (element: Element) => number,
  passes: (element: Element) => boolean = () => false
): Element | undefined => {
  for (let node: Element | null = listing.items[0] ?? null; node !== null; node = node.parentElement) {
    for (let before = node.previousSibling; before !== null; before = before.previousSibling) {
      if (isText(before)) {
        if (before.data.trim() === "") continue
        return undefined
      }
      if (!isElement(before) || lengthOf(before) === 0 || passes(before)) continue
      // The last heading that shows text, not one kept hidden beside it for other screens.
      const heading = headingNames.has(before.localName)
        ? before
        : [...before.querySelectorAll("h1, h2, h3, h4, h5, h6")].findLast((each) => lengthOf(each) > 0)
      return heading !== undefined && lengthOf(heading) === lengthOf(before) ? heading : undefined
    }
    if (isSection(node.parentElement ?? node)) return undefined
  }
  return undefined
}

/** Marks the heading of each of `listings` that `headingOf` gives with the listing's index (`headingMark`). */
export const markHeadings = (
  listings: ReadonlyArray<Listing>,
  headingOf: (listing: Listing) => Element | undefined
): void => {
  listings.forEach((listing, index) => {
    const heading = headingOf(listing)
    if (heading !== undefined) addKey(heading, headingMark, String(index))
  })
}

/** The headings `root` holds of listings, marked by `markHeadings`, by each listing's index, the first of each. */
export const headingsIn = (root: Element): ReadonlyMap<number, Element> => {
  const found = new Map<number, Element>()
  for (const heading of root.querySelectorAll(`[${headingMark}]`)) {
    for (const key of (heading.getAttribute(headingMark) ?? "").split(" ")) {
      if (key !== "" && !found.has(Number(key))) found.set(Number(key), heading)
    }
  }
  return found
}

/**
 * Whether `root` holds any part of an item of the listing at `index` among
 * those `markItems` marked: a text that is not white space, a link or a
 * picture inside one, as `titlesLeftOut` counts parts; an item Readability
 * emptied, its element left, holds none.
 */
export const holdsPartOf = (root: Element, index: number): boolean => itemsHeldBy(root, index).size > 0

/**
 * The keys (`itemsMark`) of each part of a listed item `root` holds, as
 * `holdsPartOf` reads a part: a text that is not white space, a link or a
 * picture inside one, each by the keys of the innermost item element around
 * it, which holds the keys of every listing it is in.
 */
const partKeysIn = (root: Element): ReadonlyArray<ReadonlyArray<string>> =>
  [
    ...descendantsOf(root).flatMap((node) =>
      isText(node) && node.data.trim() !== "" ? [itemKeysOf(node.parentElement)] : []
    ),
    ...[...root.querySelectorAll("a[href], img")].map(itemKeysOf)
  ].filter((keys) => keys.length > 0)

/** The keys (`itemsMark`) of the innermost item element around `element`, or `element` itself. */
const itemKeysOf = (element: Element | null): ReadonlyArray<string> =>
  (element?.closest(`[${itemsMark}]`)?.getAttribute(itemsMark) ?? "").split(" ").filter((key) => key !== "")

/** The items of the listing at `index` among those `markItems` marked that `root` holds any part of (`holdsPartOf`), by their index among its items. */
const itemsHeldBy = (root: Element, index: number): ReadonlySet<number> => {
  const prefix = `${index}.`
  return new Set(
    partKeysIn(root).flatMap((keys) =>
      keys.filter((key) => key.startsWith(prefix)).map((key) => Number(key.slice(prefix.length)))
    )
  )
}

/**
 * What `root` holds of the items of the listing at `index`, as `markItems`
 * marked them and read which stand inside which (`marks`), by
 * `holdsPartOf`'s parts: `items`, by their
 * index, those it holds a part of their own, outside the items of every
 * other listing inside them; and `inner`, by their keys (`itemsMark`), the
 * items of listings inside the others it holds parts of, as a section's
 * stories given back whole without the section's own heading, which stands
 * outside them. Each part counts for the innermost items it stands in, each
 * one no other of its items stands inside, as a card that two listings share
 * is the item of both, so that an item between the two, as a team inside an
 * office around a board's cards, is neither.
 */
export const itemsHeldOf = (
  root: Element,
  index: number,
  marks: ItemMarks
): { readonly items: ReadonlySet<number>; readonly inner: ReadonlySet<string> } => {
  const prefix = `${index}.`
  const own = new Set<number>()
  const inner = new Map<string, number>()
  for (const keys of partKeysIn(root)) {
    // A part is each innermost item's it stands in: each no other of its items stands inside, as a card that two
    // listings share is the item of both.
    const innermost = keys.filter((key) => !keys.some((other) => marks.inside.get(other)?.has(key) === true))
    for (const key of keys.filter((each) => each.startsWith(prefix))) {
      const item = Number(key.slice(prefix.length))
      if (innermost.includes(key)) own.add(item)
      for (const each of innermost) if (marks.inside.get(each)?.has(key) === true) inner.set(each, item)
    }
  }
  return { items: own, inner: new Set([...inner].filter(([, item]) => !own.has(item)).map(([key]) => key)) }
}

/** The outermost element in `root` of each item one of `keys` names (`itemsMark`), in the page's order. */
export const itemElementsIn = (root: Element, keys: ReadonlySet<string>): ReadonlyArray<Element> =>
  [...root.querySelectorAll(`[${itemsMark}]`)].filter((element) => {
    const own = (element.getAttribute(itemsMark) ?? "").split(" ")
    const above = element.parentElement?.getAttribute(itemsMark)?.split(" ") ?? []
    return own.some((key) => keys.has(key) && !above.includes(key))
  })

/** Takes out of `root`, a copy of a part of the page, each element of an item one of `keys` names (`itemsMark`). */
export const removeItems = (root: Element, keys: ReadonlySet<string>): void => {
  const named = (element: Element): boolean =>
    (element.getAttribute(itemsMark) ?? "").split(" ").some((key) => keys.has(key))
  for (const element of root.querySelectorAll(`[${itemsMark}]`)) {
    if (named(element)) element.remove()
  }
}

/**
 * The place of each text of a listing's container outside its items, as a
 * notice above a calendar's events or between them: the listing's index and
 * how many of its items come before the text in the page,
 * `<listing>.<items before>`, a key for each listing it is in, so that an
 * item given back to a pick that Readability built around the listing goes
 * where the page shows it (`restoreItems`). Readability moves a page's text
 * nodes without replacing them, while it puts text written straight in a
 * container, or in a `<div>` of its own, in a paragraph it makes, which no
 * mark on the page's elements would reach.
 */
export type BesideTexts = ReadonlyMap<Text, ReadonlyArray<string>>

/** The elements that hold one of `items`, from each item's parent up to `container`, which holds them all. */
const holdersOf = (items: Iterable<Element>, container: Element): ReadonlySet<Element> => {
  const holding = new Set<Element>()
  for (const item of items) {
    for (let node = item.parentElement; node !== null && !holding.has(node); node = node.parentElement) {
      holding.add(node)
      if (node === container) break
    }
  }
  return holding
}

/** Adds `key` to the keys `element`'s attribute `mark` holds. */
const addKey = (element: Element, mark: string, key: string): void => {
  const keys = element.getAttribute(mark)
  element.setAttribute(mark, keys === null ? key : `${keys} ${key}`)
}

/** `text` without its white space, so that texts split across elements compare alike. */
const withoutSpaces = (text: string): string => text.replaceAll(/\s+/g, "")

/**
 * The name an item's title link gives a reader, without white space,
 * whether the link shows it as text, and where the link leads.
 */
interface TitleName {
  readonly name: string
  readonly shownAsText: boolean
  readonly href: string
}

/** What `markItems` gives back of the items it marked. */
export interface ItemMarks {
  /** The place among the items of each text of a listing's container outside them (`BesideTexts`). */
  readonly besideTexts: BesideTexts
  /** The name each item's title link gives, by the item's key (`TitleName`). */
  readonly titles: ReadonlyMap<string, TitleName>
  /**
   * The keys of the items of other listings each item stands inside, by its
   * key, as the page held them before Readability moved any: a section's
   * stories inside the section.
   */
  readonly inside: ReadonlyMap<string, ReadonlySet<string>>
}

/**
 * The name `link` gives a reader, as `shown` shows the page: the text it
 * shows, what it hides left out, as a product code a page keeps for its
 * scripts; or, where it shows none, its `aria-label`.
 */
const titleNameOf = (link: Element, shown: Shown): TitleName => {
  const text = descendantsOf(link).filter((node): node is Text => {
    const parent = node.parentElement
    return isText(node) && parent !== null && shown.isShown(parent)
  }).map((node) => node.data).join("")
  const name = withoutSpaces(text)
  const href = link.getAttribute("href") ?? ""
  return name === ""
    ? { name: withoutSpaces(labelOf(link)), shownAsText: false, href }
    : { name, shownAsText: true, href }
}

/**
 * The link that names `item` itself (`titleLinkOf`), or, where that link
 * leads where no other link of the item does, as a maker's or a brand's
 * before the product's own, the first link that shows text and leads where
 * another of the item's links does, as a card's picture and its name lead
 * to the product's page.
 */
const ownTitleLinkOf = (item: Element, shown: Shown): Element | undefined => {
  const title = titleLinkOf(item, shown)
  if (title === undefined || shown.lengthOf(title) === 0) return title
  const links = [item, ...item.querySelectorAll("a[href]")].filter(isLinkOutsideProse)
  const leadingTo = new Map<string, number>()
  for (const link of links) {
    const href = link.getAttribute("href") ?? ""
    leadingTo.set(href, (leadingTo.get(href) ?? 0) + 1)
  }
  const sharesItsAddress = (link: Element): boolean => (leadingTo.get(link.getAttribute("href") ?? "") ?? 0) > 1
  if (sharesItsAddress(title)) return title
  return links.find((link) => shown.lengthOf(link) > 0 && sharesItsAddress(link)) ?? title
}

/**
 * Gives every element of every item of `listings` its key (`itemsMark`),
 * and each item's own title link (`ownTitleLinkOf`), as `shown` shows the
 * page, the item's key too (`titleMark`), and returns the place among the
 * items of each text of a listing's container outside them, the name each
 * item's title link gives, and which items stand inside which (`ItemMarks`).
 */
export const markItems = (listings: ReadonlyArray<Listing>, shown: Shown): ItemMarks => {
  const besideTexts = new Map<Text, Array<string>>()
  const titles = new Map<string, TitleName>()
  // Each item's element with the keys it is the item of, one element being an item of several listings.
  const itemKeys = new Map<Element, Array<string>>()
  listings.forEach((listing, listingIndex) => {
    const indexes = new Map(listing.items.map((item, index) => [item, index]))
    for (const [item, itemIndex] of indexes) {
      const key = keyOf(listingIndex, itemIndex)
      itemKeys.set(item, [...(itemKeys.get(item) ?? []), key])
      for (const element of [item, ...item.querySelectorAll("*")]) addKey(element, itemsMark, key)
      const title = ownTitleLinkOf(item, shown)
      if (title === undefined) continue
      addKey(title, titleMark, key)
      titles.set(key, titleNameOf(title, shown))
    }
    const holding = holdersOf(listing.items, listing.container)
    let before = 0
    const place = (text: Text): void => {
      if (text.data.trim() === "") return
      besideTexts.set(text, [...(besideTexts.get(text) ?? []), keyOf(listingIndex, before)])
    }
    const pending = childrenOf(listing.container).toReversed()
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      if (isText(node)) {
        place(node)
      } else if (isElement(node)) {
        const index = indexes.get(node)
        if (index !== undefined) before = index + 1
        else if (holding.has(node)) pending.push(...childrenOf(node).toReversed())
        else for (const text of descendantsOf(node)) if (isText(text)) place(text)
      }
    }
  })
  const inside = new Map<string, Set<string>>()
  for (const [item, keys] of itemKeys) {
    for (let around = item.parentElement; around !== null; around = around.parentElement) {
      for (const outer of itemKeys.get(around) ?? []) {
        for (const key of keys) inside.set(key, (inside.get(key) ?? new Set()).add(outer))
      }
    }
  }
  return { besideTexts, titles, inside }
}

/** Whether `element` is part of an item `markItems` marked, or inside one. */
export const isInListedItem = (element: Element): boolean => element.closest(`[${itemsMark}]`) !== null

/** Whether `root`, or an element inside it, is part of an item `markItems` marked. */
export const holdsListedPart = (root: Element): boolean =>
  root.hasAttribute(itemsMark) || root.querySelector(`[${itemsMark}]`) !== null

/** Takes the marks `markItems` gave off `root` and every element inside it. */
export const unmarkItems = (root: Element): void => {
  for (const mark of [itemsMark, titleMark, headingMark]) {
    for (const element of [root, ...root.querySelectorAll(`[${mark}]`)]) element.removeAttribute(mark)
  }
}

/**
 * The outermost element of `content` around each text of `besideTexts` that
 * a key of the listing `prefix` names, below every element that holds a part
 * of an item (`holding`), or the text itself when its parent holds one, by
 * how many of the listing's items come before it in the page, each once, in
 * `content`'s order.
 */
const besideAnchorsOf = (
  content: Element,
  besideTexts: BesideTexts,
  prefix: string,
  holding: ReadonlySet<Element>
): ReadonlyMap<number, ReadonlyArray<ChildNode>> => {
  const anchors = new Map<number, Array<ChildNode>>()
  const seen = new Set<ChildNode>()
  for (const node of descendantsOf(content)) {
    if (!isText(node)) continue
    const key = besideTexts.get(node)?.find((each) => each.startsWith(prefix))
    if (key === undefined) continue
    let anchor: ChildNode = node
    for (let parent = node.parentElement; parent !== null && parent !== content && !holding.has(parent);) {
      anchor = parent
      parent = parent.parentElement
    }
    if (seen.has(anchor)) continue
    seen.add(anchor)
    const before = Number(key.slice(prefix.length))
    anchors.set(before, [...(anchors.get(before) ?? []), anchor])
  }
  return anchors
}

/**
 * The outermost elements under `root` whose attribute `mark` holds a key of
 * the listing `prefix` names, by the number each key holds after it: an
 * element inside one with the same key adds nothing to it.
 */
const outermostMarked = (root: Element, mark: string, prefix: string): ReadonlyMap<number, ReadonlyArray<Element>> => {
  const found = new Map<number, Array<Element>>()
  for (const element of root.querySelectorAll(`[${mark}]`)) {
    const above = element.parentElement?.getAttribute(mark)?.split(" ") ?? []
    for (const key of (element.getAttribute(mark) ?? "").split(" ")) {
      if (!key.startsWith(prefix) || above.includes(key)) continue
      const number = Number(key.slice(prefix.length))
      found.set(number, [...(found.get(number) ?? []), element])
    }
  }
  return found
}

/**
 * The listing `content`, Readability's pick from a page whose items
 * `markItems` marked, was taken from, by where more than half of its text,
 * each text node counted by its own length, white space collapsed, comes
 * from, as the marks show. The first of `listings` whose single item is so,
 * when that item shows less than half of the text its listing's items show,
 * by `lengthOf`: Readability can take one item of a listing for a page's
 * main content, as the post of a feed that has the most paragraphs, when the
 * page's content is the listing; an item that shows most of what its
 * listing does, as an article laid out beside a few short lists of links,
 * or a guide's long step among its short ones, is the content itself.
 * Otherwise the first of `listings` several of whose items together are so,
 * when they are fewer than half of its items, or what the pick holds of them
 * is less than half of the text its items show: Readability can also build
 * its pick around a listing and then leave out most of its items, or most of
 * each item's text, as it leaves out blocks whose text is mostly links, when
 * the page's content is that listing. Undefined when no listing is so.
 */
export const listingPickedFrom = (
  content: Element,
  listings: ReadonlyArray<Listing>,
  lengthOf: (element: Element) => number
): Listing | undefined => {
  let total = 0
  const lengths = new Map<string, number>()
  const byListing = new Map<number, number>()
  const itemsOf = new Map<number, Set<string>>()
  for (const node of descendantsOf(content)) {
    if (!isText(node)) continue
    const length = collapseWhiteSpace(node.data).length
    total += length
    const marked = node.parentElement?.closest(`[${itemsMark}]`)
    // A text in items of several listings, one inside another, counts once for each listing.
    const counted = new Set<number>()
    for (const key of (marked?.getAttribute(itemsMark) ?? "").split(" ")) {
      if (key === "") continue
      lengths.set(key, (lengths.get(key) ?? 0) + length)
      const listing = Number(key.split(".")[0])
      if (!counted.has(listing)) byListing.set(listing, (byListing.get(listing) ?? 0) + length)
      counted.add(listing)
      const items = itemsOf.get(listing) ?? new Set()
      items.add(key)
      itemsOf.set(listing, items)
    }
  }
  const listedOf = (listing: Listing): number => listing.items.reduce((sum, each) => sum + lengthOf(each), 0)
  for (const [key, length] of lengths) {
    if (length * 2 <= total) continue
    const [listingIndex, itemIndex] = key.split(".").map(Number)
    const listing = listings[listingIndex ?? -1]
    const item = listing?.items[itemIndex ?? -1]
    if (listing === undefined || item === undefined) continue
    if (lengthOf(item) * 2 < listedOf(listing)) return listing
  }
  for (const [listingIndex, length] of byListing) {
    const listing = listings[listingIndex]
    const picked = itemsOf.get(listingIndex)?.size ?? 0
    if (listing === undefined || length * 2 <= total || picked < 2) continue
    if (length * 2 < listedOf(listing) || picked * 2 < listing.items.length) return listing
  }
  return undefined
}

/**
 * Whether `text` holds `name`, given without white space, as a whole name,
 * the two compared without their white space, as a name a page splits
 * across elements reads: where a digit ends it, neither a letter nor a
 * digit follows it straight, and where a letter ends it, no lower-case
 * letter does, nor a digit precedes one a digit starts, so that the model
 * `No. 1` is not found in `No. 10` or `No. 1B`, nor `Tool` in `Tools`;
 * white space parts any two, and a capital may follow a letter straight,
 * as where a page writes a title and a date in one line, `TidesMarch 3`.
 */
const holdsName = (text: string, name: string): boolean => {
  if (name === "") return false
  let bare = ""
  // Whether white space stood before each UTF-16 unit of `bare`, and after its last, by the units `indexOf` counts,
  // so that a character outside the basic plane, as an emoji, keeps the two in step.
  const spaced: Array<boolean> = []
  let space = true
  for (let at = 0; at < text.length; at++) {
    const unit = text.charAt(at)
    if (/\s/u.test(unit)) {
      space = true
      continue
    }
    bare += unit
    spaced.push(space)
    space = false
  }
  spaced.push(true)
  const first = name.charAt(0)
  const last = name.at(-1) ?? ""
  for (let at = bare.indexOf(name); at !== -1; at = bare.indexOf(name, at + 1)) {
    const end = at + name.length
    const before = spaced[at] === true ? "" : bare.charAt(at - 1)
    const after = spaced[end] === true ? "" : bare.charAt(end)
    if (/\p{Nd}/u.test(first) && /\p{Nd}/u.test(before)) continue
    if (/\p{Nd}/u.test(last) && /[\p{L}\p{Nd}]/u.test(after)) continue
    if (/\p{L}/u.test(last) && /\p{Ll}/u.test(after)) continue
    return true
  }
  return false
}

/** What makes the titles of items of one listing the same: the same name, by a link to the same place. */
const sharedOf = (key: string, title: TitleName): string => `${key.split(".")[0]} ${title.href} ${title.name}`

/** What a pick holds of an item: its text, and its links and pictures as `partKeyOf` tells them, each by how often. */
export interface PickedPart {
  readonly text: string
  readonly links: ReadonlyMap<string, number>
  readonly pictures: ReadonlyMap<string, number>
}

/** An address as written, read as a URL where it is one, so that one Readability writes again compares with a copy's. */
const addressIn = (written: string): string => URL.parse(written)?.href ?? written

/**
 * A link or a picture as compared with another's: where a link leads, or a
 * picture's source with its alternative text, so that one file shown twice
 * in an item, described in one place only, is told apart.
 */
export const partKeyOf = (element: Element): string =>
  element.localName === "img"
    ? `${addressIn(element.getAttribute("src") ?? "")} ${element.getAttribute("alt") ?? ""}`
    : addressIn(element.getAttribute("href") ?? "")

/** Counts one more of `key` in `counts`. */
export const countKey = (counts: Map<string, number>, key: string): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

/** A listing whose items a pick holds parts of without most of their titles, and what the pick holds of each, by its index. */
export interface TitlesLeftOut {
  readonly listing: Listing
  readonly picked: ReadonlyMap<number, PickedPart>
}

/**
 * Each of `listings`, in turn, several of whose items `content`,
 * Readability's pick from a page whose items `markItems` marked, holds
 * parts of, more than half of its text, or at least half of the listing's
 * items, as a store's grid below a long buying guide, when fewer than half
 * of those items keep their title, with what it holds of
 * each: Readability leaves out a block that is all link, as a card's title
 * often is, and keeps the card's description and price, so that the
 * listing is given with no item named. An item keeps its title where what
 * the pick holds of it holds the name its title link gives (`titles`,
 * `holdsName`), or, for a link that shows no text and is named by its
 * label, where the pick holds the link, which Markdown names. A name other
 * items of the listing give by a link to the same place, as each card's
 * "By our workshop", names none of them; items with one name and links of
 * their own, as a product's variants, are each named.
 */
export const titlesLeftOut = (
  content: Element,
  listings: ReadonlyArray<Listing>,
  marks: ItemMarks
): ReadonlyArray<TitlesLeftOut> => {
  const texts = new Map<string, Array<string>>()
  // The keys of the items the pick holds parts of, by their listing's index, in the page's order.
  const keysOf = new Map<number, Array<string>>()
  // How much of the pick's text, white space collapsed, is the items' of each listing, and how much it holds in all.
  const listedLengths = new Map<number, number>()
  let total = 0
  for (const node of descendantsOf(content)) {
    if (!isText(node)) continue
    const length = collapseWhiteSpace(node.data).length
    total += length
    const marked = node.parentElement?.closest(`[${itemsMark}]`)
    const counted = new Set<number>()
    for (const key of (marked?.getAttribute(itemsMark) ?? "").split(" ")) {
      if (key === "") continue
      const listingOfKey = Number(key.split(".")[0])
      if (!counted.has(listingOfKey)) listedLengths.set(listingOfKey, (listedLengths.get(listingOfKey) ?? 0) + length)
      counted.add(listingOfKey)
      const held = texts.get(key)
      if (held !== undefined) {
        held.push(node.data)
        continue
      }
      texts.set(key, [node.data])
      const listing = Number(key.split(".")[0])
      const keys = keysOf.get(listing)
      if (keys === undefined) keysOf.set(listing, [key])
      else keys.push(key)
    }
  }
  // The links and pictures the pick holds of each item (`partKeyOf`), each by how often.
  const links = new Map<string, Map<string, number>>()
  const pictures = new Map<string, Map<string, number>>()
  for (const element of content.querySelectorAll("a[href], img")) {
    const byKey = element.localName === "img" ? pictures : links
    for (const key of (element.closest(`[${itemsMark}]`)?.getAttribute(itemsMark) ?? "").split(" ")) {
      if (key === "") continue
      const counts = byKey.get(key) ?? new Map<string, number>()
      byKey.set(key, counts)
      countKey(counts, partKeyOf(element))
    }
  }
  const linked = new Set<string>()
  for (const link of content.querySelectorAll(`[${titleMark}]`)) {
    for (const key of (link.getAttribute(titleMark) ?? "").split(" ")) linked.add(key)
  }
  const named = new Map<string, number>()
  for (const [key, title] of marks.titles) named.set(sharedOf(key, title), (named.get(sharedOf(key, title)) ?? 0) + 1)
  const keepsTitle = (key: string): boolean => {
    const title = marks.titles.get(key)
    if (title === undefined || (named.get(sharedOf(key, title)) ?? 0) > 1) return false
    return holdsName((texts.get(key) ?? []).join(" "), title.name) || (!title.shownAsText && linked.has(key))
  }
  return [...keysOf].toSorted(([one], [other]) => one - other).flatMap(([listingIndex, keys]) => {
    const listing = listings[listingIndex]
    if (listing === undefined || keys.length < 2) return []
    if ((listedLengths.get(listingIndex) ?? 0) * 2 <= total && keys.length * 2 < listing.items.length) return []
    if (keys.filter(keepsTitle).length * 2 >= keys.length) return []
    // Every item the pick holds any part of, text, link or picture, as giving the items back replaces each.
    const held = new Set(
      [...keys, ...links.keys(), ...pictures.keys()].filter((key) => key.startsWith(`${listingIndex}.`))
    )
    const picked = new Map([...held].map((key) => [Number(key.split(".")[1]), {
      text: (texts.get(key) ?? []).join(" "),
      links: links.get(key) ?? new Map(),
      pictures: pictures.get(key) ?? new Map()
    }]))
    return [{ listing, picked }]
  })
}

/**
 * Gives `content`, Readability's pick from a page whose items `markItems`
 * marked, every item of `listing`, one of `listings`, when the pick holds
 * parts of several of its items: what each of `items`, by the item's index,
 * holds, as its copy made ready to be read, in place of what the pick holds
 * of the item, and for an item the pick holds nothing of, after what the
 * pick holds that comes before it in the page, an item or a text beside the
 * items (`besideTexts`), or before the first, so that the items and what
 * the pick kept beside them keep the page's order. Such a pick was built
 * around the listing, and left out most of its items, or most of each, while
 * what it kept beside them, as a notice above a calendar's events or between
 * them, is the page's content too, where the page shows it. False, changing
 * nothing, when the pick holds parts of fewer than two of its items, and is
 * then one item, whose listing is the content in its place.
 */
export const restoreItems = (
  content: Element,
  listings: ReadonlyArray<Listing>,
  listing: Listing,
  items: ReadonlyArray<Element | undefined>,
  besideTexts: BesideTexts
): boolean => {
  const prefix = `${listings.indexOf(listing)}.`
  const parts = outermostMarked(content, itemsMark, prefix)
  if (parts.size < 2) return false
  const beside = besideAnchorsOf(content, besideTexts, prefix, holdersOf([...parts.values()].flat(), content))
  placeItems(items, parts, beside)
  return true
}

/**
 * Gives `content`, Readability's pick from a page whose items `markItems`
 * marked, every item of `listing`, one of `listings`, when the pick holds
 * none of its items but holds text that stands in the listing's container
 * beside them (`besideTexts`), as an introduction the page puts above the
 * items inside the element that holds them: what each of `items`, by the
 * item's index, holds, as its copy made ready to be read, after what the
 * pick holds that comes before it in the page, or before what comes after
 * it, so that the items and that text keep the page's order, and the text
 * is given once. Each such text is placed by the outermost element around
 * it in the pick that holds no such text of another place
 * (`besideAnchorsApartOf`), since Readability can put the introduction and
 * a note between two batches of items in one element of its own. False,
 * changing nothing, when the pick holds no such text, or any part of an
 * item.
 */
export const placeItemsBeside = (
  content: Element,
  listings: ReadonlyArray<Listing>,
  listing: Listing,
  items: ReadonlyArray<Element | undefined>,
  besideTexts: BesideTexts
): boolean => {
  const prefix = `${listings.indexOf(listing)}.`
  if (outermostMarked(content, itemsMark, prefix).size > 0) return false
  const beside = besideAnchorsApartOf(content, besideTexts, prefix)
  if (beside.size === 0) return false
  placeItems(items, new Map(), beside)
  return true
}

/**
 * The outermost element of `content` around each text of `besideTexts` that
 * a key of the listing `prefix` names, of those that hold no such text of
 * another place among the items, or the text itself, by how many of the
 * listing's items come before it in the page, each once, in `content`'s
 * order.
 */
const besideAnchorsApartOf = (
  content: Element,
  besideTexts: BesideTexts,
  prefix: string
): ReadonlyMap<number, ReadonlyArray<ChildNode>> => {
  const placed: Array<readonly [Text, number]> = []
  const placesIn = new Map<Element, Set<number>>()
  for (const node of descendantsOf(content)) {
    if (!isText(node)) continue
    const key = besideTexts.get(node)?.find((each) => each.startsWith(prefix))
    if (key === undefined) continue
    const before = Number(key.slice(prefix.length))
    placed.push([node, before])
    for (let parent = node.parentElement; parent !== null && parent !== content; parent = parent.parentElement) {
      const places = placesIn.get(parent) ?? new Set()
      places.add(before)
      placesIn.set(parent, places)
    }
  }
  const anchors = new Map<number, Array<ChildNode>>()
  const seen = new Set<ChildNode>()
  for (const [node, before] of placed) {
    let anchor: ChildNode = node
    for (
      let parent = node.parentElement;
      parent !== null && parent !== content && placesIn.get(parent)?.size === 1;
      parent = parent.parentElement
    ) {
      anchor = parent
    }
    if (seen.has(anchor)) continue
    seen.add(anchor)
    anchors.set(before, [...(anchors.get(before) ?? []), anchor])
  }
  return anchors
}

/**
 * Puts what each of `items`, by its index, holds in place of the parts of
 * it a pick holds (`parts`), and an item the pick holds nothing of after
 * what comes before it in the page, an item or a text beside the items
 * (`beside`, by how many items come before it), or before the first that
 * comes after it, so that the items and what the pick kept beside them keep
 * the page's order.
 */
const placeItems = (
  items: ReadonlyArray<Element | undefined>,
  parts: ReadonlyMap<number, ReadonlyArray<Element>>,
  beside: ReadonlyMap<number, ReadonlyArray<ChildNode>>
): void => {
  let before: Array<ChildNode> = []
  let last: ChildNode | undefined
  const passBeside = (count: number): void => {
    for (const part of beside.get(count) ?? []) {
      part.before(...before)
      before = []
      last = part
    }
  }
  items.forEach((item, index) => {
    passBeside(index)
    // An item the copy no longer holds, as one a reader does not see, is given as the pick gives it.
    const nodes = [...item?.childNodes ?? []]
    const end = nodes.at(-1)
    if (end === undefined) return
    const [first, ...rest] = parts.get(index) ?? []
    if (first === undefined && last === undefined) {
      // Queued, still in the copy, so no anchor for the next item.
      before.push(...nodes)
      return
    }
    if (first === undefined) {
      last?.after(...nodes)
    } else {
      first.replaceWith(...before, ...nodes)
      for (const part of rest) part.remove()
      before = []
    }
    last = end
  })
  passBeside(items.length)
}

/**
 * The index of each element among its parent's element children, read once
 * for each parent as it is asked for: a flat directory's thousands of items
 * share one parent, whose children are listed once rather than for each.
 */
const childIndexes = () => {
  const indexes = new Map<Element, ReadonlyMap<Element, number>>()
  return (parent: Element, child: Element): number => {
    let ofParent = indexes.get(parent)
    if (ofParent === undefined) {
      ofParent = new Map([...parent.children].map((each, index) => [each, index]))
      indexes.set(parent, ofParent)
    }
    return ofParent.get(child) ?? -1
  }
}

/**
 * The path from `ancestor` down to `element`, inside it, as the index of
 * each element among its parent's element children (`indexOf`).
 */
const pathTo = (
  ancestor: Element,
  element: Element,
  indexOf: (parent: Element, child: Element) => number
): ReadonlyArray<number> => {
  const path: Array<number> = []
  for (let node = element; node !== ancestor; node = node.parentElement ?? ancestor) {
    const parent = node.parentElement
    if (parent === null) break
    path.push(indexOf(parent, node))
  }
  return path.toReversed()
}

/**
 * Each element's element children, listed once for each element as it is
 * asked for: linkedom lists them anew on every read, which a walk to each of
 * a flat directory's thousands of items would repeat for each.
 */
const childLists = () => {
  const lists = new Map<Element, ReadonlyArray<Element>>()
  return (parent: Element): ReadonlyArray<Element> => {
    let children = lists.get(parent)
    if (children === undefined) {
      children = [...parent.children]
      lists.set(parent, children)
    }
    return children
  }
}

/** The element at `path` (`pathTo`) under `root`, each element's children read by `elementsOf`, or undefined when there is none. */
const elementAt = (
  root: Element,
  path: ReadonlyArray<number>,
  elementsOf: (parent: Element) => ReadonlyArray<Element>
): Element | undefined => {
  let node: Element | undefined = root
  for (const index of path) node = node === undefined ? undefined : elementsOf(node)[index]
  return node !== undefined && isElement(node) ? node : undefined
}

/** A copy of a listing's container, as the page showed it, and the copies of its items. */
export interface ListingCopy {
  readonly container: Element
  readonly items: ReadonlySet<Element>
  /** The copy of each of the listing's items, by its index among them; undefined for one not found in the copy. */
  readonly byIndex: ReadonlyArray<Element | undefined>
}

/**
 * A copy of each listing's container and items, as the page shows them
 * before Readability rearranges it: the outermost containers are copied,
 * each once, and a listing inside one, and each item, is found in that copy
 * by its path, so that no part of the page is copied twice.
 */
export const copiesOf = (listings: ReadonlyArray<Listing>): ReadonlyMap<Listing, ListingCopy> => {
  const containers: ReadonlySet<Element> = new Set(listings.map((listing) => listing.container))
  const outermostOf = (container: Element): Element => {
    let outermost = container
    for (let node = container.parentElement; node !== null; node = node.parentElement) {
      if (containers.has(node)) outermost = node
    }
    return outermost
  }
  const indexOf = childIndexes()
  const copiedChildren = childLists()
  const copies = new Map<Element, Element>()
  const result = new Map<Listing, ListingCopy>()
  for (const listing of listings) {
    const outermost = outermostOf(listing.container)
    let copy = copies.get(outermost)
    if (copy === undefined) {
      const cloned = outermost.cloneNode(true)
      if (!isElement(cloned)) continue
      copy = cloned
      copies.set(outermost, copy)
    }
    const container = elementAt(copy, pathTo(outermost, listing.container, indexOf), copiedChildren)
    const byIndex = listing.items.map((item) => elementAt(copy, pathTo(outermost, item, indexOf), copiedChildren))
    const items = byIndex.flatMap((item) => item ?? [])
    if (container !== undefined) result.set(listing, { container, items: new Set(items), byIndex })
  }
  return result
}

/**
 * A copy of `copy` of its own, its container copied again and each item
 * found in it by its path, so that making it ready changes no other
 * listing's copy that shares the page's copy with it (`copiesOf`).
 */
export const ownCopyOf = (copy: ListingCopy): ListingCopy | undefined => {
  const cloned = copy.container.cloneNode(true)
  if (!isElement(cloned)) return undefined
  const indexOf = childIndexes()
  const copiedChildren = childLists()
  const byIndex = copy.byIndex.map((item) =>
    item === undefined ? undefined : elementAt(cloned, pathTo(copy.container, item, indexOf), copiedChildren)
  )
  return { container: cloned, items: new Set(byIndex.flatMap((item) => item ?? [])), byIndex }
}

const headingNames: ReadonlySet<string> = new Set(["h1", "h2", "h3", "h4", "h5", "h6"])

// What a part of a listing outside its items holds when it is content: a
// heading, as a section's, or prose, code or a table, as the text a long
// document keeps between its sections. A sort menu or an advertisement holds
// links and short labels, none of these.
const contentNames: ReadonlySet<string> = new Set([...headingNames, "blockquote", "p", "pre", "table"])

/** How long an element's text is, white space collapsed. */
const textLengthOf = (element: Element): number => collapseWhiteSpace(element.textContent ?? "").length

/**
 * Whether an element is, or holds, content (`contentNames`) whose text is not
 * mostly its links', the element itself counted when it is one: a
 * description or the prose between a document's sections, and not a
 * promoted post among a feed's, whose card is one link.
 */
const holdsContentBlock = (element: Element): boolean => {
  if (!contentNames.has(element.localName) && element.querySelector([...contentNames].join(", ")) === null) return false
  const linked = [element, ...element.querySelectorAll("a")]
    .filter((link) => link.localName === "a" && link.parentElement?.closest("a") === null)
    .reduce((sum, link) => sum + textLengthOf(link), 0)
  return linked * 2 <= textLengthOf(element)
}

/**
 * Leaves in `copy`'s container its items, what holds them, and what outside
 * them is content (`holdsContentBlock`), as a section's heading, a
 * listing's description or the paragraphs and code a long document keeps
 * between its sections: what else the container holds, as an advertisement
 * among a feed's posts or a sort menu above them, is no item of the listing,
 * and neither is a part beside the page's content (`isBesideContent`), as a
 * box of recommended posts between them, whatever it holds.
 */
export const pruneToItems = (copy: ListingCopy): void => {
  const holding = holdersOf(copy.items, copy.container)
  const pending: Array<Element> = [copy.container]
  for (let element = pending.pop(); element !== undefined; element = pending.pop()) {
    for (const child of childrenOf(element)) {
      if (isElement(child)) {
        if (copy.items.has(child)) continue
        if (holding.has(child)) pending.push(child)
        else if (isBesideContent(child) || !holdsContentBlock(child)) child.remove()
      } else if (!isText(child) || child.data.trim() !== "") {
        element.removeChild(child)
      }
    }
  }
}

// What a link that wraps a whole card holds besides its text: blocks, which a
// title link does not.
const blockNames: ReadonlySet<string> = new Set([
  "address",
  "article",
  "blockquote",
  "div",
  "dl",
  "figure",
  ...headingNames,
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul"
])
const blockSelector = [...blockNames].join(", ")

/** Whether an element is a block that holds prose, as a paragraph or a list: any of `blockNames` but a `<div>`. */
const isProseBlock = (element: Element): boolean => element.localName !== "div" && blockNames.has(element.localName)

// A class that names the part of a card it is on as the card's title.
const titleClass = /title|headline/i

/**
 * The part of a card's link that is its title: its first heading; or else,
 * among its parts that show text, hold no block and sit in no block of
 * prose, a `<div>` aside, as a title a page styles in a `<span>` or a
 * `<div>`, the first whose class names a title (`titleClass`), and the
 * first of them all when none does. A badge, a byline or a preview in such
 * a part, before the title or longer than it, is no title. Text written in
 * the link itself, as a title can be, is a part of its own in a `<span>`.
 * Undefined when it has none.
 */
const titleOf = (link: Element): Element | undefined => {
  for (const node of childrenOf(link)) {
    if (!isText(node) || node.data.trim() === "") continue
    const part = link.ownerDocument.createElement("span")
    node.replaceWith(part)
    part.append(node)
  }
  const parts = [...link.querySelectorAll("*")]
  const heading = parts.find((part) => headingNames.has(part.localName))
  if (heading !== undefined) return heading
  const textParts = parts.filter((part) => {
    if (textLengthOf(part) === 0 || isProseBlock(part) || part.querySelector(blockSelector) !== null) return false
    for (let node = part.parentElement; node !== null && node !== link; node = node.parentElement) {
      if (isProseBlock(node)) return false
    }
    return true
  })
  return textParts.find((part) => titleClass.test(part.getAttribute("class") ?? "")) ?? textParts[0]
}

/**
 * Turns each link under `root` that holds blocks and shows text, as one that wraps a whole
 * card, its title, byline and preview, into what it holds, with the link
 * kept on the text of its title (`titleOf`): a reader gets the item's title
 * as its link and its preview as text, rather than the whole card as one
 * link's text.
 */
export const unwrapCardLinks = (root: Element): void => {
  for (const link of root.querySelectorAll("a[href]")) {
    // A link that shows no text, as one around a picture's figure, is the picture's, not a card's.
    if (link.querySelector(blockSelector) === null || textLengthOf(link) === 0) continue
    const title = titleOf(link)
    if (title !== undefined) {
      const titleLink = link.ownerDocument.createElement("a")
      for (const attribute of link.attributes) titleLink.setAttribute(attribute.name, attribute.value)
      appendAll(titleLink, childrenOf(title))
      title.append(titleLink)
    }
    replaceWithAll(link, childrenOf(link))
  }
}

/**
 * Whether a link shows no text and holds no picture, and is named by its
 * `aria-label` (`isLabeled`): one that holds nothing, or only an element it
 * is styled by, as a shade drawn over a card.
 */
const isEmptyLabeled = (link: Element): boolean =>
  textLengthOf(link) === 0 && link.querySelector("img, picture, svg") === null && isLabeled(link)

/**
 * Makes each link of `item`, a listed item's copy, that shows no text, holds
 * no picture and is named by its `aria-label` (`isEmptyLabeled`), as a link
 * drawn over a whole card is, the link of the item's text outside its
 * prose and code that shows that label (`labelShownIn`), as the card's
 * heading: Markdown writes such a link's
 * label as its text, so the card's title was written twice, once as the link
 * and once as the heading beside it, and the heading's text did not link to
 * the item. A link whose label the item shows nowhere stays, written with
 * its label, as an icon to save the item is.
 */
export const linkLabelsShown = (item: Element): void => {
  for (const link of item.querySelectorAll("a[href][aria-label]")) {
    if (!isEmptyLabeled(link)) continue
    const shown = labelShownIn(item, labelOf(link))
    if (shown === undefined) continue
    const titleLink = link.ownerDocument.createElement("a")
    for (const attribute of link.attributes) {
      if (attribute.name !== "aria-label") titleLink.setAttribute(attribute.name, attribute.value)
    }
    if (isText(shown)) {
      replaceWithAll(shown, [titleLink])
      titleLink.append(shown)
    } else {
      appendAll(titleLink, childrenOf(shown))
      shown.append(titleLink)
    }
    link.remove()
  }
}

/** The words of a text, letters and digits, in lower case. */
const wordsOf = (text: string): ReadonlyArray<string> =>
  text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word !== "")

/** Whether `words` holds `run` as words in a row. */
const holdsRun = (words: ReadonlyArray<string>, run: ReadonlyArray<string>): boolean =>
  words.some((_, start) => run.every((word, index) => words[start + index] === word))

/** Whether `text` holds all of `name`, its words in a row, as "Oak desk, top view" holds "Oak desk". */
const holdsAll = (text: string, name: string): boolean => {
  const words = wordsOf(name)
  return words.length > 0 && holdsRun(wordsOf(text), words)
}

/**
 * Whether `shown`, a text an item shows, gives the name `label` gives: the
 * label holds it, words in a row, and it has at least half the label's
 * words, as "Oak desk" of "View Oak desk" or "AI agents" of "Card image: AI
 * agents", since a label wraps a name in what its link does; or it holds
 * the label, and the label has more than half its words, as "Oak desk XL"
 * holds "Oak desk", while "Save 20%" does not give "Save", nor a
 * description that mentions the name.
 */
const givesName = (shown: string, label: string): boolean => {
  const shownWords = wordsOf(shown)
  const labelWords = wordsOf(label)
  if (shownWords.length === 0 || labelWords.length === 0) return false
  return shownWords.length * 2 >= labelWords.length && holdsRun(labelWords, shownWords) ||
    labelWords.length * 2 > shownWords.length && holdsRun(shownWords, labelWords)
}

/**
 * Whether `text`, of `element` or of a text right inside it, is a part of a
 * paragraph's prose: inside a `<p>` that shows more words than it, as a word
 * emphasized in a description is. A link inside a paragraph is the prose's
 * own (`isLinkOutsideProse`), and so are its words.
 */
const inProse = (element: Element, text: string): boolean => {
  const paragraph = element.closest("p")
  return paragraph !== null && wordsOf(paragraph.textContent ?? "").length > wordsOf(text).length
}

/**
 * Whether `item` shows the name `label` gives (`givesName`): the text a
 * reader sees of one of its elements, outside code, or one of its texts,
 * as a heading, a link, a styled line or a title written straight after a
 * picture, but for a part of a paragraph's prose (`inProse`).
 */
const showsName = (item: Element, label: string): boolean => {
  // Text with more than twice the label's words cannot give its name, and a reader's text has at least the words its
  // nodes run together, so a long post's elements are not each written out.
  const most = wordsOf(label).length * 2
  const gives = (element: Element, text: string): boolean => !inProse(element, text) && givesName(text, label)
  return [item, ...item.querySelectorAll("*")].some((element) =>
    element.closest("code, pre") === null &&
    (wordsOf(element.textContent ?? "").length <= most && gives(element, textOf(element)) ||
      childrenOf(element).some((node) => isText(node) && gives(element, node.data)))
  )
}

/** Whether a label holds an address, a word that starts with `/` and goes on, or holds `://`, as "Go to /2026/12/story/" does: an address names nothing. */
const holdsAddress = (label: string): boolean =>
  label.split(" ").some((word) => word.length > 1 && word.startsWith("/") || word.includes("://"))

// The path of a picture's file, by its extension.
const pictureFile = /\.(?:avif|bmp|gif|jpe?g|png|svg|tiff?|webp)$/i

/**
 * Whether a link leads to a picture's file, as a gallery's link to a photo
 * at full size does, or to the page itself, `page` its own address, and to
 * no other view of it (`routeFragment`), as one that opens a photo over the
 * page can: such a link is the picture's own, not its item's. A link of the
 * page is absolute by then, resolved against its base as cleaning resolves
 * it, so a page whose base is elsewhere is still told apart.
 */
const isPicturesOwn = (link: Element, page: URL): boolean => {
  const to = URL.parse(link.getAttribute("href") ?? "", page)
  return to !== null &&
    (pictureFile.test(to.pathname) ||
      to.origin === page.origin && to.pathname === page.pathname && to.search === page.search &&
        !routeFragment.test(to.hash))
}

/** The labels (`labelOf`) of an item's links outside its prose that hold a picture, in lower case. */
const pictureLabelsOf = (item: Element): ReadonlyArray<string> =>
  [item, ...item.querySelectorAll("a[href]")]
    .filter((link) => isLinkOutsideProse(link) && isLabeled(link) && link.querySelector("img") !== null)
    .map((link) => labelOf(link).toLowerCase())

/**
 * The links of listed items that only a picture link's `aria-label` names,
 * each with that label, to be written in it (`nameItems`).
 */
export type ItemNames = ReadonlyMap<Element, string>

/**
 * The title link of `item`, a listed item, with its `aria-label`, where that
 * label is the only place the item's name appears: no link of the item
 * outside its prose shows text, which would be its title link, as listings
 * are found by (`titleLinksOf`), no label of a link of the item that no
 * other item of its listing shares and that is not a picture's own
 * (`isPicturesOwn`) gives a name the item shows (`showsName`), no link of it
 * that shows nothing and holds no picture (`isEmptyLabeled`), which Markdown
 * writes by its label, as a link drawn over the card, has a label that gives
 * the same name (`givesName`), and the first link named by an `aria-label` that holds a
 * picture, as a store's product card can link its picture alone, and does
 * not lead to a picture's file or the page itself (`isPicturesOwn`), as a
 * gallery's link to a photo can, has a label that no other item of its
 * listing shares (`shared`), as a gallery's "Enlarge photo" is, that holds
 * no address (`holdsAddress`), and all of which no alternative text of its
 * pictures holds (`holdsAll`): alternative text that gives part of it, as
 * "Oak desk" of "Oak desk XL", leaves out what tells the item from others,
 * and the label is written beside it. Markdown writes such a link as its pictures
 * alone, and text writes nothing of it, so the item was listed with no
 * name. `page` is the page's own address.
 */
const labelNameOf = (
  item: Element,
  shared: ReadonlySet<string>,
  page: URL
): readonly [Element, string] | undefined => {
  const outsideProse = [item, ...item.querySelectorAll("a[href]")].filter(isLinkOutsideProse)
  if (outsideProse.some((link) => textLengthOf(link) > 0)) return undefined
  const links = outsideProse.filter(isLabeled)
  const isShared = (link: Element): boolean => shared.has(labelOf(link).toLowerCase())
  const link = links.find((each) =>
    each.querySelector("img") !== null && !isPicturesOwn(each, page) && !isShared(each) &&
    !holdsAddress(labelOf(each))
  )
  if (link === undefined) return undefined
  const label = labelOf(link)
  if ([...link.querySelectorAll("img")].some((picture) => holdsAll(picture.getAttribute("alt") ?? "", label))) {
    return undefined
  }
  if (links.some((each) => isEmptyLabeled(each) && givesName(labelOf(each), label))) return undefined
  if (links.some((each) => !isShared(each) && !isPicturesOwn(each, page) && showsName(item, labelOf(each)))) {
    return undefined
  }
  return [link, label]
}

/**
 * The names of `items`, the listed items given of one listing, as
 * `labelNameOf` finds them, a label that more than one of them hold on a
 * picture's link left out as no item's name; `page` is the page's own
 * address.
 */
export const itemNamesOf = (items: ReadonlyArray<Element>, page: URL): ItemNames => {
  const holding = new Map<string, number>()
  for (const item of items) {
    for (const label of new Set(pictureLabelsOf(item))) holding.set(label, (holding.get(label) ?? 0) + 1)
  }
  const shared = new Set([...holding].filter(([, count]) => count > 1).map(([label]) => label))
  const names = new Map<Element, string>()
  for (const item of items) {
    const found = labelNameOf(item, shared, page)
    if (found !== undefined) names.set(...found)
  }
  return names
}

/**
 * The names, as `itemNamesOf` finds them for each listing, of the listed
 * items that a main content Readability picked holds, marked by
 * `markItems`: the outermost element of each item's key there, as when
 * Readability keeps a store's whole grid, or two; `page` is the page's own
 * address.
 */
export const itemNamesIn = (content: Element, page: URL): ItemNames => {
  const byListing = new Map<string, Array<Element>>()
  for (const element of [content, ...content.querySelectorAll(`[${itemsMark}]`)]) {
    const above = element === content ? [] : element.parentElement?.getAttribute(itemsMark)?.split(" ") ?? []
    const keys = (element.getAttribute(itemsMark)?.split(" ") ?? []).filter((key) => !above.includes(key))
    for (const listing of new Set(keys.map((key) => key.split(".")[0] ?? ""))) {
      const items = byListing.get(listing)
      if (items === undefined) byListing.set(listing, [element])
      else items.push(element)
    }
  }
  const names = new Map<Element, string>()
  for (const items of byListing.values()) {
    for (const [link, name] of itemNamesOf(items, page)) names.set(link, name)
  }
  return names
}

/**
 * Writes each name of `names` in its link, after the picture, and sets the
 * link apart from what follows it.
 */
export const nameItems = (names: ItemNames): void => {
  for (const [link, label] of names) {
    link.append(` ${label}`)
    link.after(" ")
  }
}
