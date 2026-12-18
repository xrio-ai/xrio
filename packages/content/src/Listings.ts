// SPDX-License-Identifier: AGPL-3.0-only
import {
  appendAll,
  childrenOf,
  collapseWhiteSpace,
  descendantsOf,
  isElement,
  isText,
  replaceWithAll
} from "./Parsing.ts"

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
// link, are as often a page's own parts, as an article's sections, as a list.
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

/** Whether an element is, or holds, a link that shows text (`lengthOf`), as a listed item's title is. */
const holdsShownLink = (element: Element, lengthOf: (element: Element) => number): boolean =>
  [element, ...element.querySelectorAll("a[href]")].some((link) =>
    link.localName === "a" && link.hasAttribute("href") && lengthOf(link) > 0
  )

/** A listing found among an element's children, with the kind of its items. */
interface Found extends Listing {
  readonly kind: Kind
}

/**
 * The listing among the children of `container` that show text, by
 * `lengthOf`: of the tag most of them share, at least `leastListingItems` of
 * one kind (`kindOf`) and holding a link that shows text, and at least half
 * of that tag's children so. Those children are its items; the rest, such as
 * the rules a feed draws between its posts, or an advertisement among them,
 * are not.
 */
const foundIn = (container: Element, lengthOf: (element: Element) => number): Found | undefined => {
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
  if (tag === undefined || largest.length < leastListingItems) return undefined
  const kind = kindOf(largest, tag)
  const items = largest.filter((item) => isOfKind(item, kind) && holdsShownLink(item, lengthOf))
  return items.length >= leastListingItems && items.length * 2 >= largest.length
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

/**
 * The listing of every item of `kind` among `elements` (`isOfKind`), those
 * inside another left out, with the element that holds them all as its
 * container, when that element shows mostly their text, by `lengthOf`: a
 * feed that draws its first posts in one element and loads the rest into
 * another beside them lists them all. Undefined otherwise, as when items of
 * the kind are also a menu's elsewhere on the page.
 */
const widenedTo = (
  kind: Kind,
  elements: ReadonlyArray<Element>,
  lengthOf: (element: Element) => number
): Listing | undefined => {
  const ofKind = elements.filter((element) => isOfKind(element, kind))
  const kindSet: ReadonlySet<Element> = new Set(ofKind)
  const outermost = ofKind.filter((element) => {
    for (let node = element.parentElement; node !== null; node = node.parentElement) {
      if (kindSet.has(node)) return false
    }
    return true
  })
  const holder = holderOf(outermost)
  if (holder === undefined) return undefined
  const shown = outermost.reduce((sum, element) => sum + lengthOf(element), 0)
  if (shown * 2 <= lengthOf(holder)) return undefined
  return { container: holder, items: outermost.filter((item) => holdsShownLink(item, lengthOf)) }
}

/**
 * The listings among `elements`, each an element whose children are a
 * listing's items (`foundIn`), widened to the other items of their kind that
 * the page shows beside them (`widenedTo`) when there are more of those, each
 * container once. `lengthOf` is how much text an element shows, 0 for what a
 * reader does not see. The widened listing is read once for each kind, which
 * many groups of a page can share, as a directory's sections do.
 */
export const listingsOf = (
  elements: ReadonlyArray<Element>,
  lengthOf: (element: Element) => number
): ReadonlyArray<Listing> => {
  const listings = new Map<Element, Listing>()
  const widenedByKind = new Map<string, Listing | undefined>()
  for (const container of elements) {
    const found = foundIn(container, lengthOf)
    if (found === undefined) continue
    const key = `${found.kind.tag} ${found.kind.className ?? ""}`
    if (!widenedByKind.has(key)) widenedByKind.set(key, widenedTo(found.kind, elements, lengthOf))
    const wide = widenedByKind.get(key)
    const listing = wide !== undefined && wide.items.length > found.items.length && wide.container.contains(container)
      ? wide
      : { container: found.container, items: found.items }
    if (!listings.has(listing.container)) listings.set(listing.container, listing)
  }
  return [...listings.values()]
}

// Marks each element of each listed item with the item's key, `<listing>.<item>`,
// a key for each listing it is in, so that the main content Readability
// returns shows which of its text came from which item. Readability scores
// an element by its tag, class and id, and carries an element's attributes
// when it changes its tag, so a mark leaves its pick as it was.
const itemsMark = "data-xrio-items"

const keyOf = (listing: number, item: number): string => `${listing}.${item}`

/** Gives every element of every item of `listings` its key (`itemsMark`). */
export const markItems = (listings: ReadonlyArray<Listing>): void => {
  listings.forEach((listing, listingIndex) =>
    listing.items.forEach((item, itemIndex) => {
      const key = keyOf(listingIndex, itemIndex)
      for (const element of [item, ...item.querySelectorAll("*")]) {
        const keys = element.getAttribute(itemsMark)
        element.setAttribute(itemsMark, keys === null ? key : `${keys} ${key}`)
      }
    })
  )
}

/** Takes the marks `markItems` gave off `root` and every element inside it. */
export const unmarkItems = (root: Element): void => {
  for (const element of [root, ...root.querySelectorAll(`[${itemsMark}]`)]) element.removeAttribute(itemsMark)
}

/**
 * The listing whose single item `content`, Readability's pick from a page
 * whose items `markItems` marked, is mostly: the first of `listings` one of
 * whose items more than half of its text, each text node counted by its own
 * length, white space collapsed, comes from, as the marks show, when that
 * item shows less than half of the text its listing's items show, by
 * `lengthOf`. Readability can take one item of a listing for a page's main
 * content, as the post of a feed that has the most paragraphs, when the
 * page's content is the listing; an item that shows most of what its
 * listing does, as an article laid out beside a few short lists of links,
 * or a guide's long step among its short ones, is the content itself.
 * Undefined when no listing is so.
 */
export const listingPickedFrom = (
  content: Element,
  listings: ReadonlyArray<Listing>,
  lengthOf: (element: Element) => number
): Listing | undefined => {
  let total = 0
  const lengths = new Map<string, number>()
  for (const node of descendantsOf(content)) {
    if (!isText(node)) continue
    const length = collapseWhiteSpace(node.data).length
    total += length
    const marked = node.parentElement?.closest(`[${itemsMark}]`)
    for (const key of (marked?.getAttribute(itemsMark) ?? "").split(" ")) {
      if (key !== "") lengths.set(key, (lengths.get(key) ?? 0) + length)
    }
  }
  for (const [key, length] of lengths) {
    if (length * 2 <= total) continue
    const [listingIndex, itemIndex] = key.split(".").map(Number)
    const listing = listings[listingIndex ?? -1]
    const item = listing?.items[itemIndex ?? -1]
    if (listing === undefined || item === undefined) continue
    const listed = listing.items.reduce((sum, each) => sum + lengthOf(each), 0)
    if (lengthOf(item) * 2 < listed) return listing
  }
  return undefined
}

/**
 * The path from `ancestor` down to `element`, inside it, as the index of
 * each element among its parent's element children.
 */
const pathTo = (ancestor: Element, element: Element): ReadonlyArray<number> => {
  const path: Array<number> = []
  for (let node = element; node !== ancestor; node = node.parentElement ?? ancestor) {
    const parent = node.parentElement
    if (parent === null) break
    path.unshift([...parent.children].indexOf(node))
  }
  return path
}

/** The element at `path` (`pathTo`) under `root`, or undefined when there is none. */
const elementAt = (root: Element, path: ReadonlyArray<number>): Element | undefined => {
  let node: Element | undefined = root
  for (const index of path) node = node?.children[index]
  return node !== undefined && isElement(node) ? node : undefined
}

/** A copy of a listing's container, as the page showed it, and the copies of its items. */
export interface ListingCopy {
  readonly container: Element
  readonly items: ReadonlySet<Element>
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
    const container = elementAt(copy, pathTo(outermost, listing.container))
    const items = listing.items.flatMap((item) => elementAt(copy, pathTo(outermost, item)) ?? [])
    if (container !== undefined) result.set(listing, { container, items: new Set(items) })
  }
  return result
}

const headingNames: ReadonlySet<string> = new Set(["h1", "h2", "h3", "h4", "h5", "h6"])

/**
 * Leaves in `copy`'s container only its items and what holds them, with the
 * headings outside them, as a section's: what else the container holds, as
 * an advertisement among a feed's posts, a sort menu above them or a note
 * below, is no item of the listing.
 */
export const pruneToItems = (copy: ListingCopy): void => {
  const holding = new Set<Element>()
  for (const item of copy.items) {
    for (let node = item.parentElement; node !== null && !holding.has(node); node = node.parentElement) {
      holding.add(node)
      if (node === copy.container) break
    }
  }
  const pending: Array<Element> = [copy.container]
  for (let element = pending.pop(); element !== undefined; element = pending.pop()) {
    for (const child of childrenOf(element)) {
      if (isElement(child)) {
        if (copy.items.has(child) || headingNames.has(child.localName)) continue
        if (holding.has(child)) pending.push(child)
        else child.remove()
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
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul"
])

/**
 * Turns each link under `root` that holds blocks, as one that wraps a whole
 * card, its title, byline and preview, into what it holds, with the link
 * kept on the text of the first heading inside it: a reader gets the item's
 * title as its link and its preview as text, rather than the whole card as
 * one link's text.
 */
export const unwrapCardLinks = (root: Element): void => {
  for (const link of root.querySelectorAll("a[href]")) {
    if (![...link.querySelectorAll("*")].some((part) => blockNames.has(part.localName))) continue
    const heading = [...link.querySelectorAll("*")].find((part) => headingNames.has(part.localName))
    if (heading !== undefined) {
      const title = link.ownerDocument.createElement("a")
      for (const attribute of link.attributes) title.setAttribute(attribute.name, attribute.value)
      appendAll(title, childrenOf(heading))
      heading.append(title)
    }
    replaceWithAll(link, childrenOf(link))
  }
}
