// SPDX-License-Identifier: AGPL-3.0-only
import { type Effect, Schema } from "effect"
import { childrenOf, isElement, isHtmlElement, isText } from "./Parsing.ts"

/** A run of text right inside an element, trimmed, and whether the browser drew it (`DrawnPage.undrawnText`). */
export const Run = Schema.Struct({ text: Schema.String, drawn: Schema.Boolean })
export type Run = typeof Run.Type

/**
 * What a browser drew of a page, from its layout, as positions among the
 * page's elements in the order `drawnOrderOf` walks them: the elements it
 * drew nothing of, neither of themselves nor of anything inside them, as
 * those that `display: none` or `visibility: hidden` hides, on the element or
 * an element around it, each with the hash of the text it holds, element by
 * element in order (`walkedTextsOf`, `textsHashOf`); and the elements it drew something inside
 * of but not all of their own text, as an element hidden by `visibility:
 * hidden` around one shown, or a shadow root's host whose slot a class hides
 * beside text it shows, each with every run of text right inside it, in the
 * order the browser walks them, trimmed, and whether it drew it
 * (`undrawnRunsIn`). Each is given only where the element around it is not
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
  undrawnText: Schema.Array(Schema.Struct({ at: Schema.Int, runs: Schema.Array(Run) }))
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
 * and `msLeft`, how many milliseconds are left before that ask and the
 * render again with its answer must end, as the time a read keeps for them
 * runs out, past which the render without the region is given in their
 * place.
 */
export type Drawing =
  | { readonly _tag: "NoBrowser" }
  | {
    readonly _tag: "Browser"
    readonly drawn: Effect.Effect<DrawnPage | undefined>
    readonly msLeft: Effect.Effect<number>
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

/**
 * What the render takes from an element itself, for `textsHashOf`: the runs
 * of text right inside it, trimmed, in their order, and the values of the
 * attributes it gives as text or as a link (`renderedAttributesOf`).
 */
export interface WalkedText {
  readonly runs: ReadonlyArray<string>
  readonly attributes: ReadonlyArray<string>
}

/**
 * The attributes whose values the render gives of an element named `name`,
 * lowercased: a link's target and an image's alternative text.
 */
export const renderedAttributesOf = (name: string): ReadonlyArray<string> =>
  name === "a" ? ["href"] : name === "img" ? ["alt"] : []

/**
 * A hash of what the render takes from elements, in the order a browser
 * walks them (`drawnOrderOf`), each as `WalkedText` gives it: each run's
 * words in order, the boundaries between them kept but not what white space
 * parts them, so that a run split or joined otherwise at a space hashes the
 * same, as Content's parse, once it has put shadow roots in place, joins two
 * runs that stand side by side; then each attribute's value whole; and the
 * elements in their order, each closed by a step of its own. So two elements
 * that hash alike give the render the same, and a swap of two that do not,
 * as "Group A 12 seats" and "Group A1 2 seats", or two links of the same
 * words to different pages, hashes apart, as does a walk the browser makes
 * in another order than Content's.
 */
export const textsHashOf = (elements: Iterable<WalkedText>): number => {
  let hash = fnvOffset
  const take = (code: number) => {
    hash = Math.imul(hash ^ code, fnvPrime) >>> 0
  }
  const takeAll = (text: string) => {
    for (let at = 0; at < text.length; at++) take(text.charCodeAt(at))
  }
  for (const { attributes, runs } of elements) {
    for (const run of runs) {
      for (const word of run.split(whiteSpaces)) {
        if (word === "") continue
        takeAll(word)
        take(wordStep)
      }
    }
    for (const value of attributes) {
      take(attributeStep)
      takeAll(value)
    }
    take(elementStep)
  }
  return hash
}

// What `textsHashOf` takes after a word, before an attribute's value and after an element: none a character of text.
const wordStep = 0x1_0000
const attributeStep = 0x1_0001
const elementStep = 0x1_0002

/** The words of `texts`, in order, what white space parts. */
const wordsOf = (texts: ReadonlyArray<string>): Array<string> =>
  texts.flatMap((text) => text.split(whiteSpaces)).filter((word) => word !== "")

/** White space as `String.prototype.trim` reads it: one character, a stretch, and every stretch of a text. */
const whiteSpace = /\s/u
const whiteSpaces = /\s+/u
const whiteSpacesEverywhere = /\s+/gu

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
 * The runs of text that show something right inside `element`, trimmed, as
 * `DrawnPage.undrawn` hashes them: none of a `<template>`'s or a
 * `<noscript>`'s, whose content a browser running scripts holds as one run
 * of text and Content's parse can hold as elements (`holdsNothingWalked`).
 */
const ownTextsOf = (element: Element): Array<string> =>
  holdsNothingWalked(element) ? [] : ownTextOf(element).map((text) => (text.textContent ?? "").trim())

/**
 * What the render takes from `element` and from each element in it a
 * browser walks, element by element in the order it walks them
 * (`drawnOrderOf`), as `textsHashOf` hashes it.
 */
export const walkedTextsOf = (element: Element): Array<WalkedText> =>
  drawnOrderOf(element).map((each) => ({
    runs: ownTextsOf(each),
    attributes: renderedAttributesOf(each.localName.toLowerCase()).flatMap((name) => each.getAttribute(name) ?? [])
  }))

/**
 * The elements of a page that a browser drew nothing of, and those it drew
 * some of the text right inside of but not all, with every run of that text
 * as it walked them (`DrawnPage`); and `standIns`, the text cleaning puts in
 * place of an element of `undrawn`, as an image's `alt` in place of an image
 * with no address (`absolutizeUrls`), which cleaning adds to as it makes it.
 */
export interface DrawnParts {
  readonly undrawn: ReadonlySet<Element>
  readonly undrawnText: ReadonlyMap<Element, ReadonlyArray<Run>>
  readonly standIns: Set<Text>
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
  const undrawnText = new Map<Element, ReadonlyArray<Run>>()
  for (const { at, runs } of drawn.undrawnText) {
    const element = order[at]
    if (element === undefined || undrawnRunsIn(element, runs) === undefined) return undefined
    undrawnText.set(element, runs)
  }
  return { undrawn, undrawnText, standIns: new Set() }
}

/** A part of a run of text that a browser did not draw, `length` characters from `at` (`undrawnRunsIn`). */
export interface UndrawnRun {
  readonly text: Text
  readonly at: number
  readonly length: number
}

/**
 * Where the runs of `runs` that a browser did not draw stand in the text
 * right inside `element`, `runs` being every run of that text as the browser
 * walked them (`DrawnPage.undrawnText`): read character by character, white
 * space set aside, the browser's runs in order spell what `element`'s own
 * text spells, in the same words, so that each run is placed where it stands, whatever repeats
 * it and however Content's parse has split or joined the runs, as it joins
 * a shadow root's text with its slot's beside it. Undefined where the two do
 * not spell the same, as where the page changed between the browser's read
 * of its HTML and its read of what it drew, or the browser walked the runs
 * in another order than Content's parse holds them.
 */
export const undrawnRunsIn = (element: Element, runs: ReadonlyArray<Run>): Array<UndrawnRun> | undefined => {
  // Each character of the element's own text that is not white space, where it stands.
  const places: Array<{ readonly text: Text; readonly at: number }> = []
  let spelled = ""
  for (const text of ownTextOf(element)) {
    const { data } = text
    for (let at = 0; at < data.length; at++) {
      const character = data.charAt(at)
      if (whiteSpace.test(character)) continue
      places.push({ text, at })
      spelled += character
    }
  }
  if (runs.map((run) => run.text.replace(whiteSpacesEverywhere, "")).join("") !== spelled) return undefined
  // And the same words: "Group A 12" is not "Group A1 2".
  const ownWords = wordsOf(ownTextOf(element).map((text) => text.data))
  const runWords = wordsOf(runs.map((run) => run.text))
  if (ownWords.length !== runWords.length || ownWords.some((word, at) => word !== runWords[at])) return undefined
  const found: Array<UndrawnRun> = []
  let next = 0
  for (const run of runs) {
    const length = run.text.replace(whiteSpacesEverywhere, "").length
    const from = next
    next += length
    if (run.drawn) continue
    // The run's characters, in stretches of one text each.
    for (let at = from; at < next;) {
      const first = places[at]
      if (first === undefined) return undefined
      let last = first
      while (at + 1 < next && places[at + 1]?.text === first.text) last = places[++at] ?? last
      found.push({ text: first.text, at: first.at, length: last.at + 1 - first.at })
      at++
    }
  }
  return found
}

/** Whether a browser drew nothing of `element`, as `parts` say: of it, or of an element around it. */
export const isUndrawnIn = (parts: DrawnParts, element: Element): boolean => {
  for (let at: Element | null = element; at !== null; at = at.parentElement) if (parts.undrawn.has(at)) return true
  return false
}

/** The text right inside `element` that shows something, of which `DrawnParts.undrawnText` names what was not drawn. */
export const ownTextOf = (element: Element): Array<Text> =>
  childrenOf(element).filter((node): node is Text => isText(node) && (node.textContent ?? "").trim() !== "")
