// SPDX-License-Identifier: AGPL-3.0-only
import { type Effect, Schema } from "effect"
import { childrenOf, isElement, isHtmlElement, isText } from "./Parsing.ts"

/**
 * What a browser drew of a page, from its layout, as positions among the
 * page's elements in the order `drawnOrderOf` walks them: the elements it
 * drew nothing of, neither of themselves nor of anything inside them, as
 * those that `display: none` or `visibility: hidden` hides, on the element or
 * an element around it, each with the hash of the text it holds
 * (`walkedTextsOf`, `textsHashOf`); and the elements it drew something inside
 * of but not all of their own text, as an element hidden by `visibility:
 * hidden` around one shown, or a shadow root's host whose slot a class hides
 * beside text it shows, each with the text right inside it it did not draw,
 * every run trimmed. Each is given only where the element around it is not
 * given as drawn nothing already. `elements` and `names` hold the two walks,
 * the browser's of the page it drew and Content's of the HTML it was given,
 * together: how many elements the browser walked, and their names as
 * `namesHashOf` hashes them; the texts hold each position to the element the
 * browser walked there, where a page moved its elements around between the
 * two.
 */
export const DrawnPage = Schema.Struct({
  elements: Schema.Int,
  names: Schema.Int,
  undrawn: Schema.Array(Schema.Struct({ at: Schema.Int, text: Schema.Int })),
  undrawnText: Schema.Array(Schema.Struct({ at: Schema.Int, texts: Schema.Array(Schema.String) }))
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
 * or gives undefined when it cannot say, and the region is then not given;
 * and `endsBy`, which completes when that ask and the render again with its
 * answer must end, as the time a read keeps for them runs out, and the
 * render without the region is given in their place.
 */
export type Drawing =
  | { readonly _tag: "NoBrowser" }
  | {
    readonly _tag: "Browser"
    readonly drawn: Effect.Effect<DrawnPage | undefined>
    readonly endsBy: Effect.Effect<void>
  }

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

/** A hash of one run of text as a page shows it, trimmed, in its own case (`textsHashOf`). */
export const textHashOf = (text: string): number => {
  let hash = fnvOffset
  const trimmed = text.trim()
  for (let at = 0; at < trimmed.length; at++) hash = Math.imul(hash ^ trimmed.charCodeAt(at), fnvPrime) >>> 0
  return hash
}

/**
 * A hash of runs of text in any order, the sum of each one's `textHashOf`:
 * a browser's walk and Content's of the same element meet its runs in
 * orders that can differ, as where a shadow root's text stands beside what
 * its host's slots hold.
 */
export const textsHashOf = (texts: Iterable<string>): number => {
  let sum = 0
  for (const text of texts) sum = (sum + textHashOf(text)) >>> 0
  return sum
}

/**
 * A page's elements, or an element's and those inside it, in the order a
 * browser walks the page it drew: each element before what it holds, with
 * its shadow roots already put where a browser shows them (as `parsePage`
 * puts them). Not what an HTML `<template>` holds, which the browser keeps
 * apart from the page, nor what an HTML `<noscript>` holds, which a browser
 * running scripts holds as text, though Content reads it again as elements.
 * Walked without recursion, so that no depth overflows the stack.
 */
export const drawnOrderOf = (root: Document | Element): Array<Element> => {
  const order: Array<Element> = []
  const pending: Array<Node> = [root]
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (isElement(node)) {
      order.push(node)
      if (holdsNothingWalked(node)) continue
    }
    const children = childrenOf(node)
    for (let at = children.length - 1; at >= 0; at--) {
      const child = children[at]
      if (child !== undefined && isElement(child)) pending.push(child)
    }
  }
  return order
}

/** Whether nothing an element holds is walked as the page (`drawnOrderOf`): an HTML `<template>` or `<noscript>`. */
const holdsNothingWalked = (element: Element): boolean =>
  isHtmlElement(element) && (element.localName === "template" || element.localName === "noscript")

/**
 * The runs of text that show something right inside `element`, trimmed:
 * those `DrawnPage.undrawnText` names, and none of a `<template>`'s.
 */
const ownTextsOf = (element: Element): Array<string> =>
  element.localName === "template" && isHtmlElement(element)
    ? []
    : ownTextOf(element).map((text) => (text.textContent ?? "").trim())

/** The runs of text right inside `element` and inside each element in it a browser walks (`drawnOrderOf`), trimmed. */
export const walkedTextsOf = (element: Element): Array<string> => drawnOrderOf(element).flatMap(ownTextsOf)

/**
 * The elements of a page that a browser drew nothing of, and those it drew
 * some of the text right inside of but not all, with the runs it did not
 * draw, trimmed (`DrawnPage`).
 */
export interface DrawnParts {
  readonly undrawn: ReadonlySet<Element>
  readonly undrawnText: ReadonlyMap<Element, ReadonlyArray<string>>
}

/**
 * The elements of `document`, a page as parsed from the HTML a browser gave,
 * that `drawn` says the browser drew nothing of, or not all of the text of;
 * undefined when the two walks do not agree: by how many elements they meet
 * or by their names, as where its HTML does not parse into the page the
 * browser had, as a `<div>` a script put inside a `<p>`; or by the text of
 * an element `drawn` names, as where the page changed between the browser's
 * read of its HTML and its read of what it drew, though its elements stayed
 * of the same names in the same order, as two items of a list a script
 * swapped.
 */
export const drawnPartsOf = (document: Document, drawn: DrawnPage): DrawnParts | undefined => {
  const order = drawnOrderOf(document)
  if (order.length !== drawn.elements || namesHashOf(order.map((element) => element.localName)) !== drawn.names) {
    return undefined
  }
  const undrawn = new Set<Element>()
  for (const { at, text } of drawn.undrawn) {
    const element = order[at]
    if (element === undefined || textsHashOf(walkedTextsOf(element)) !== text) return undefined
    undrawn.add(element)
  }
  const undrawnText = new Map<Element, ReadonlyArray<string>>()
  for (const { at, texts } of drawn.undrawnText) {
    const element = order[at]
    if (element === undefined || !holdsEach(ownTextsOf(element), texts)) return undefined
    undrawnText.set(element, texts)
  }
  return { undrawn, undrawnText }
}

/** Whether `runs` hold each of `wanted`, as many times as it stands there. */
const holdsEach = (runs: ReadonlyArray<string>, wanted: ReadonlyArray<string>): boolean => {
  const left = new Map<string, number>()
  for (const run of runs) left.set(run, (left.get(run) ?? 0) + 1)
  for (const run of wanted) {
    const count = left.get(run) ?? 0
    if (count === 0) return false
    left.set(run, count - 1)
  }
  return true
}

/** Whether a browser drew nothing of `element`, as `parts` say: of it, or of an element around it. */
export const isUndrawnIn = (parts: DrawnParts, element: Element): boolean => {
  for (let at: Element | null = element; at !== null; at = at.parentElement) if (parts.undrawn.has(at)) return true
  return false
}

/** The text right inside `element` that shows something, of which `DrawnParts.undrawnText` names what was not drawn. */
export const ownTextOf = (element: Element): Array<Text> =>
  childrenOf(element).filter((node): node is Text => isText(node) && (node.textContent ?? "").trim() !== "")
