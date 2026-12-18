// SPDX-License-Identifier: AGPL-3.0-only
import { collapseWhiteSpace, descendantsOf, isElement, isText } from "./Parsing.ts"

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
 * The elements of `group` that are alike, as a template a page repeats makes
 * them: those that name the class most of them name, or all of them when none
 * names a class, as plain list items and table rows do. A page's own blocks,
 * put side by side, each name a class of their own.
 */
const alikeIn = (group: ReadonlyArray<Element>): ReadonlyArray<Element> => {
  const counts = new Map<string, number>()
  for (const element of group) {
    for (const name of new Set(classesOf(element))) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  let common: string | undefined
  for (const [name, count] of counts) {
    if (common === undefined || count > (counts.get(common) ?? 0)) common = name
  }
  return common === undefined ? group : group.filter((element) => classesOf(element).includes(common))
}

/** Whether an element is, or holds, a link that shows text (`lengthOf`), as a listed item's title is. */
const holdsShownLink = (element: Element, lengthOf: (element: Element) => number): boolean =>
  [element, ...element.querySelectorAll("a[href]")].some((link) =>
    link.localName === "a" && link.hasAttribute("href") && lengthOf(link) > 0
  )

/**
 * The listings among `elements`: each element whose children that show text,
 * by `lengthOf`, which is 0 for what a reader does not see, are mostly of one
 * tag, at least `leastListingItems` of them alike (`alikeIn`) and holding a
 * link that shows text, and at least half of that tag's children so. Those
 * alike children with their link are its items; the rest, such as the rules
 * a feed draws between its posts, or an advertisement among them, are not.
 */
export const listingsOf = (
  elements: ReadonlyArray<Element>,
  lengthOf: (element: Element) => number
): ReadonlyArray<Listing> =>
  elements.flatMap((container) => {
    const groups = new Map<string, Array<Element>>()
    for (const child of container.children) {
      if (lengthOf(child) === 0) continue
      const group = groups.get(child.localName)
      if (group === undefined) groups.set(child.localName, [child])
      else group.push(child)
    }
    let largest: ReadonlyArray<Element> = []
    for (const group of groups.values()) if (group.length > largest.length) largest = group
    if (largest.length < leastListingItems) return []
    const items = alikeIn(largest).filter((item) => holdsShownLink(item, lengthOf))
    return items.length >= leastListingItems && items.length * 2 >= largest.length ? [{ container, items }] : []
  })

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
 * length, white space collapsed, comes from, as the marks show. The text a
 * reader does not see is left out of the pick by then. Readability can take
 * one item of a listing for a page's main content, as the post of a feed
 * that has the most paragraphs, when the page's content is the listing.
 * Undefined when no listing is so.
 */
export const listingPickedFrom = (
  content: Element,
  listings: ReadonlyArray<Listing>
): { readonly listing: Listing; readonly item: Element } | undefined => {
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
    if (listing !== undefined && item !== undefined) return { listing, item }
  }
  return undefined
}

/**
 * The path from `ancestor` down to `element`, inside it, as the index of
 * each element among its parent's element children.
 */
export const pathTo = (ancestor: Element, element: Element): ReadonlyArray<number> => {
  const path: Array<number> = []
  for (let node = element; node !== ancestor; node = node.parentElement ?? ancestor) {
    const parent = node.parentElement
    if (parent === null) break
    path.unshift([...parent.children].indexOf(node))
  }
  return path
}

/** The element at `path` (`pathTo`) under `root`, or undefined when there is none. */
export const elementAt = (root: Element, path: ReadonlyArray<number>): Element | undefined => {
  let node: Element | undefined = root
  for (const index of path) node = node?.children[index]
  return node !== undefined && isElement(node) ? node : undefined
}
