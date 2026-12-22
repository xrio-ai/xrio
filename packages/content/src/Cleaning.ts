// SPDX-License-Identifier: AGPL-3.0-only
import { childrenOf, descendantsOf, isComment, replaceWithAll, titlesOf } from "./Parsing.ts"

/** The names of the elements whose content a page never shows: code, styles and templates. */
export const notContentNames: ReadonlySet<string> = new Set(["script", "style", "template"])

// The same elements, as a selector.
const notContent = [...notContentNames].join(", ")

// The URL attributes that Markdown and links read. Others, such as `srcset`,
// stay as written and resolve against the page's base.
const urlAttributes = ["href", "src", "poster"] as const

// Where pages keep an image's real URL until a script loads it.
const lazySources = ["data-src", "data-lazy-src", "data-original"] as const

// URLs that are no use away from the page: script run on click, and whole
// files written into the URL, which can outweigh the page's text.
const droppedSchemes = new Set(["javascript:", "data:"])

/** `value` as an absolute URL against `base`, or undefined when it is empty or no use away from the page. */
const absoluteUrl = (value: string, base: URL): string | undefined => {
  if (value.trim() === "") return undefined
  const url = URL.parse(value.trim(), base)
  return url === null || droppedSchemes.has(url.protocol) ? undefined : url.href
}

/**
 * Makes the URLs under `root` absolute, so that they keep working away from
 * the page, and drops those that are no use away from it. A link with an
 * empty `href` points at the page itself and stays; an empty `src` loads
 * nothing and goes. An image left without a source takes the one a script
 * would have loaded, or else becomes its alternative text, as a browser
 * shows an image it cannot load, which `replaced` is told of, with the text
 * put in its place.
 *
 * Gives false, and stops partway, once the URLs it has written are longer,
 * together, than those they replaced by more than `maxGrowth` characters: a
 * page that names a long base once can have each of many short URLs written
 * at that length, and so grow far past its own length.
 */
export const absolutizeUrls = (
  root: Document | Element,
  base: URL,
  maxGrowth: number = Number.POSITIVE_INFINITY,
  replaced?: (image: Element, text: Text) => void
): boolean => {
  let growth = 0
  for (const element of root.querySelectorAll(urlAttributes.map((name) => `[${name}]`).join(", "))) {
    // The base itself was resolved against the page's URL, not against itself.
    if (element.localName === "base") continue
    for (const name of urlAttributes) {
      const value = element.getAttribute(name)
      if (value === null) continue
      const url = name === "href" && value.trim() === "" ? base.href : absoluteUrl(value, base)
      if (url === undefined) {
        element.removeAttribute(name)
        continue
      }
      element.setAttribute(name, url)
      growth += Math.max(0, url.length - value.length)
      if (growth > maxGrowth) return false
    }
  }
  for (const image of root.querySelectorAll("img:not([src])")) {
    const lazy = lazySources
      .map((name) => absoluteUrl(image.getAttribute(name) ?? "", base))
      .find((url) => url !== undefined)
    if (lazy === undefined) {
      const text = image.ownerDocument.createTextNode(image.getAttribute("alt") ?? "")
      image.replaceWith(text)
      replaced?.(image, text)
      continue
    }
    image.setAttribute("src", lazy)
    growth += lazy.length
    if (growth > maxGrowth) return false
  }
  return true
}

/** Removes the elements whose content a page never shows: scripts, styles and templates. */
const removeUnshown = (document: Document): void => {
  for (const element of document.querySelectorAll(notContent)) element.remove()
}

/**
 * Removes from a parsed page what it never shows (scripts, styles, templates,
 * comments) and makes its URLs absolute against `base`. `baseElement`, the
 * `<base href>` that set it, keeps its `href`, written as `base`; every
 * other `<base>` loses its own. `<noscript>` stays for now, because
 * Readability recovers lazily loaded images from it; `removeNoscript` or
 * `unwrapNoscript` takes it out afterwards. Hidden elements stay: in the
 * whole page, what a page hides can be content a reader opens, such as a
 * collapsed answer, while the main content follows Readability, which leaves
 * hidden elements out. Gives false, and stops partway, once its URLs made
 * absolute have lengthened the page by more than `maxGrowth` characters, as
 * `absolutizeUrls` says, the base's own `href`, written as `base`, counted
 * first; `replaced` is told of each image it gives its text in place of.
 */
export const clean = (
  document: Document,
  base: URL,
  baseElement: Element | undefined,
  maxGrowth: number = Number.POSITIVE_INFINITY,
  replaced?: (image: Element, text: Text) => void
): boolean => {
  removeUnshown(document)
  for (const node of descendantsOf(document)) {
    if (isComment(node)) node.remove()
  }
  // The base that counts is written as the absolute URL it means, which can
  // be several times as long, as a URL percent-encodes what it holds: its
  // growth counts when it is written, and not for a base the cleaning above
  // removed with what held it, such as a `<style>`.
  const bases = [...document.querySelectorAll("base[href]")]
  const baseGrowth = baseElement !== undefined && bases.includes(baseElement)
    ? Math.max(0, base.href.length - (baseElement.getAttribute("href") ?? "").length)
    : 0
  if (baseGrowth > maxGrowth) return false
  for (const element of bases) {
    if (element === baseElement) element.setAttribute("href", base.href)
    else element.removeAttribute("href")
  }
  return absolutizeUrls(document, base, maxGrowth - baseGrowth, replaced)
}

/** An element taken out of a page, with where it stood, so that a copy of the page can be made with it (`copyWith`). */
export interface TakenOut {
  readonly element: Element
  readonly parent: ParentNode
  readonly next: ChildNode | null
}

/** Takes `elements` out of their page, in order, each with where it stood as it was taken. */
const takeOut = (elements: Iterable<Element>): ReadonlyArray<TakenOut> =>
  Array.from(elements).flatMap((element) => {
    const { parentNode: parent, nextSibling: next } = element
    if (parent === null) return []
    element.remove()
    return [{ element, parent, next }]
  })

/**
 * A copy of `node`, a page or a part of it, as it was before the page lost
 * `taken`, taken out of it in that order (`takeOut`) with nothing else
 * changed since where they stood: each is put back there, the last first,
 * so that one taken out beside another goes back beside it, and taken out
 * again once the copy is made.
 */
export const copyWith = (node: Node, taken: ReadonlyArray<TakenOut>): Node => {
  for (const { element, parent, next } of taken.toReversed()) parent.insertBefore(element, next)
  const copy = node.cloneNode(true)
  for (const { element } of taken) element.remove()
  return copy
}

/**
 * Removes the page's own `<title>`s, as `titlesOf` finds them, which a
 * browser never shows in the page, even one an early end of the `<head>`
 * leaves in the body, and says where each stood.
 */
export const removeTitles = (document: Document): ReadonlyArray<TakenOut> => takeOut(titlesOf(document))

/**
 * Removes the fallback for browsers without JavaScript, which a browser that
 * runs scripts never shows, and says where each stood.
 */
export const removeNoscript = (document: Document): ReadonlyArray<TakenOut> =>
  takeOut(document.querySelectorAll("noscript"))

/**
 * Puts what each `<noscript>` holds in its place, as a browser that runs no
 * script shows it, except where `kept` says to leave one as it is, and gives
 * the nodes it put there. Unwrapped, the content stays content for any
 * reader of the HTML, even one that parses `<noscript>` as text, as a
 * browser running scripts does.
 */
export const unwrapNoscript = (document: Document, kept?: (noscript: Element) => boolean): Array<Node> => {
  const unwrapped: Array<Node> = []
  for (const element of document.querySelectorAll("noscript")) {
    if (kept?.(element) === true) continue
    const children = childrenOf(element)
    // One at a time: spread into one call, a long list of children overflows the stack.
    for (const child of children) unwrapped.push(child)
    replaceWithAll(element, children)
  }
  return unwrapped
}
