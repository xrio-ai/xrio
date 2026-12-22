// SPDX-License-Identifier: AGPL-3.0-only
import { type Effect, Schema } from "effect"
import { childrenOf, isElement, isHtmlElement, isText } from "./Parsing.ts"

/**
 * What a browser drew of a page, from its layout, as positions among the
 * page's elements in the order `drawnOrderOf` walks them: the elements it
 * drew nothing of, neither of themselves nor of anything inside them, as
 * those that `display: none` or `visibility: hidden` hides, on the element or
 * an element around it; and the elements it drew something inside of but not
 * their own text, as an element hidden by `visibility: hidden` around one
 * shown. Each is given only where the element around it is not given as drawn
 * nothing already. `elements` and `names` hold the two walks, the browser's
 * of the page it drew and Content's of the HTML it was given, together: how
 * many elements the browser walked, and their names as `namesHashOf` hashes
 * them.
 */
export const DrawnPage = Schema.Struct({
  elements: Schema.Int,
  names: Schema.Int,
  undrawn: Schema.Array(Schema.Int),
  undrawnText: Schema.Array(Schema.Int)
})
export type DrawnPage = typeof DrawnPage.Type

/**
 * What a render is told of what the browser drew of its page: the page as it
 * drew it (`DrawnPage`); or `unknown`, where a browser drew the page but what
 * it drew is not known, as before it is asked, or when the browser could not
 * say. Not given, no browser drew the HTML, as a page saved and given to
 * Content directly.
 */
export const Drawn = Schema.Union([DrawnPage, Schema.Literal("unknown")])
export type Drawn = typeof Drawn.Type

/**
 * Whether a browser drew the page an inspection read, so that its render
 * can ask what it drew: `NoBrowser` for HTML no browser drew, as a page
 * saved and given to Content, whose region around its heading is given as
 * the HTML alone shows it; `Browser` for a page a browser drew, with `drawn`,
 * which asks the browser what it drew of the page as the inspection read it,
 * or gives undefined when it cannot say, and the region is then not given.
 */
export type Drawing =
  | { readonly _tag: "NoBrowser" }
  | { readonly _tag: "Browser"; readonly drawn: Effect.Effect<DrawnPage | undefined> }

/** A 32-bit FNV-1a hash's start and its multiplier. */
const fnvOffset = 0x811c9dc5
const fnvPrime = 0x01000193

/**
 * A hash of elements' names, in order, each lowercased, as a browser's walk
 * of a page and Content's of its HTML both name them: an HTML element's name
 * the browser gives in capitals, and SVG's in their own case.
 */
export const namesHashOf = (names: Iterable<string>): number => {
  let hash = fnvOffset
  for (const name of names) {
    const lowered = name.toLowerCase()
    for (let at = 0; at < lowered.length; at++) {
      hash = Math.imul(hash ^ lowered.charCodeAt(at), fnvPrime) >>> 0
    }
    // A separator, so that two names do not hash as the one they spell together.
    hash = Math.imul(hash, fnvPrime) >>> 0
  }
  return hash
}

/**
 * A page's elements in the order a browser walks the page it drew: each
 * element before what it holds, with its shadow roots already put where a
 * browser shows them (as `parsePage` puts them). Not what an HTML
 * `<template>` holds, which the browser keeps apart from the page, nor what
 * an HTML `<noscript>` holds, which a browser running scripts holds as text,
 * though Content reads it again as elements. Walked without recursion, so
 * that no depth overflows the stack.
 */
export const drawnOrderOf = (document: Document): Array<Element> => {
  const order: Array<Element> = []
  const pending: Array<Node> = [document]
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (isElement(node)) {
      order.push(node)
      if (isHtmlElement(node) && (node.localName === "template" || node.localName === "noscript")) continue
    }
    const children = childrenOf(node)
    for (let at = children.length - 1; at >= 0; at--) {
      const child = children[at]
      if (child !== undefined && isElement(child)) pending.push(child)
    }
  }
  return order
}

/** The elements of a page that a browser drew nothing of, and those it drew none of the text of (`DrawnPage`). */
export interface DrawnParts {
  readonly undrawn: ReadonlySet<Element>
  readonly undrawnText: ReadonlySet<Element>
}

/**
 * The elements of `document`, a page as parsed from the HTML a browser gave,
 * that `drawn` says the browser drew nothing of, or none of the text of;
 * undefined when the two walks do not agree, by how many elements they meet
 * or by their names: the page changed between the browser's read of its
 * HTML and its read of what it drew, or its HTML does not parse into the
 * page the browser had, as a `<div>` a script put inside a `<p>`.
 */
export const drawnPartsOf = (document: Document, drawn: DrawnPage): DrawnParts | undefined => {
  const order = drawnOrderOf(document)
  if (order.length !== drawn.elements || namesHashOf(order.map((element) => element.localName)) !== drawn.names) {
    return undefined
  }
  const at = (positions: ReadonlyArray<number>) => new Set(positions.flatMap((position) => order[position] ?? []))
  return { undrawn: at(drawn.undrawn), undrawnText: at(drawn.undrawnText) }
}

/** The text right inside `element` that shows something, as `DrawnParts.undrawnText` leaves it out. */
export const ownTextOf = (element: Element): Array<Text> =>
  childrenOf(element).filter((node): node is Text => isText(node) && (node.textContent ?? "").trim() !== "")
