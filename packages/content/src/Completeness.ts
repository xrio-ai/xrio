// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { getDomain } from "tldts"
import { maxFormatsLength, PageMetadata } from "xrio-contract"
import { notContentNames } from "./Cleaning.ts"
import { FormatsTooLong, UnreadableContent } from "./Errors.ts"
import { jsonArrayLength, jsonLength, jsonObjectLength } from "./JsonLength.ts"
import { isHidden, leastMainContentCharacters, leastMainContentShare } from "./MainContent.ts"
import { linksAsText } from "./MarkdownLinks.ts"
import {
  baseOf,
  baseUrlOf,
  childrenOf,
  collapseWhiteSpace,
  descendantsOf,
  isElement,
  isText,
  isWebUrl,
  parseDocument
} from "./Parsing.ts"
import { escapeMarkdown, Rendered, type Source } from "./Reading.ts"
import { flattenShadowRoots } from "./ShadowRoots.ts"

/**
 * The least a complete read holds, in characters (code points): its
 * Markdown's body, as `bodyLengthOf` counts it, and the drawn text its main
 * content left out, together. A page's server document that holds less is
 * most often a shell its scripts fill.
 */
export const leastCompleteCharacters = 2_000

/**
 * Why a read of a page's served document is not complete, the first of
 * these that holds, in this order:
 * - `titleMissing`: fewer than half of the title's words are in its text;
 * - `tooShort`: it holds fewer characters than `leastCompleteCharacters`;
 * - `unfilledTemplate`: its text holds text left for the page's scripts to
 *   fill, such as `{{ name }}`;
 * - `mainContentSliver`: its main content is a sliver of what the page
 *   draws, as `isSliver` says;
 * - `continuationDeclared`: after a listing's last item, the document names
 *   a page of its own site to load into it;
 * - `placeholderItems`: after a listing's last item, empty items stand in
 *   for more, as a skeleton does.
 */
export const Incompleteness = Schema.Literals([
  "titleMissing",
  "tooShort",
  "unfilledTemplate",
  "mainContentSliver",
  "continuationDeclared",
  "placeholderItems"
])
export type Incompleteness = typeof Incompleteness.Type

/**
 * Whether a read of a page's served document is complete: when it is, its
 * Formats with the drawn text its main content left out under a heading of
 * their own, at the end of its Markdown and of its text; otherwise the first
 * reason it is not.
 */
export const Completeness = Schema.Union([
  Schema.TaggedStruct("Complete", { rendered: Rendered }),
  Schema.TaggedStruct("Incomplete", { reason: Incompleteness })
])
export type Completeness = typeof Completeness.Type

/** A page's Formats as a check of their completeness reads them: with their Markdown, and their metadata for the title. */
export const CheckedFormats = Rendered.mapFields((fields) => ({
  ...fields,
  markdown: Schema.String,
  metadata: PageMetadata
}))
export type CheckedFormats = typeof CheckedFormats.Type

const incomplete = (reason: Incompleteness): Completeness => ({ _tag: "Incomplete", reason })

// The heading the drawn text the main content left out goes under.
const leftOutHeading = "The page's other text"

// Text a page leaves for its scripts to fill, which a browser would show
// filled: `{{ name }}`, a tag escaped as text (`\<div\>`, a custom
// element's `\<order-card status="new"\>`), `<% name %>`, or `${name}`,
// each also as Markdown escapes it.
const unfilledTemplate =
  /\{\{[^{}\n]{1,80}\}\}|\\<\/?[a-z][a-z0-9-]*(?:\s[^<>\n]{0,200})?\\?>|\\?<%[^%]{1,40}%\\?>|\$\{\\?[A-Za-z_](?:\\?[\w.]){0,39}\}/u

// A word of a title: a run of three or more letters, with the marks some
// scripts write their vowels with. Shorter ones are as often a title's
// articles and its site's initials as its subject.
const titleWord = /[\p{L}\p{M}]{3,}/gu

/** The number of code points in `text`. */
const codePointsOf = (text: string): number => {
  let count = 0
  for (const _ of text) count++
  return count
}

// Scripts whose words are not set apart by spaces, so that one run of
// letters can be a whole sentence.
const unspacedScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u
const unspacedLetter = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}])/gu

/**
 * Text as compared, for whether one text holds another, as words apart by
 * one space: lower case, every run of what is not a letter, a mark or a
 * digit a space, so that Markdown's escapes and formatting, and a page's
 * own punctuation, compare alike, and each letter of a script that sets no
 * spaces between words a word of its own.
 */
const comparable = (text: string): string =>
  text.toLowerCase().replace(unspacedLetter, " $1 ").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim()

/**
 * The words of Markdown as the check compares texts: its images and links
 * read as their text, then `comparable`'s words, in order; none for Markdown
 * with no letter, mark or digit. The score that decides whether `auto` may
 * return a read early counts runs of them.
 */
export const comparableWordsOf = (markdown: string): Array<string> => {
  const words = comparable(linksAsText(markdown))
  return words === "" ? [] : words.split(" ")
}

/** The number of code points in `texts` together. */
const totalCodePointsOf = (texts: ReadonlyArray<string>): number =>
  texts.reduce((sum, text) => sum + codePointsOf(text), 0)

/**
 * Markdown without its first line when that is a `# ` title, which Content
 * puts on top of a main content, from the page's title or its headline.
 */
const withoutTitleLine = (markdown: string): string => {
  if (!markdown.startsWith("# ")) return markdown
  const end = markdown.indexOf("\n")
  return end === -1 ? "" : markdown.slice(end + 1)
}

/**
 * The characters of Markdown's body: without its title line
 * (`withoutTitleLine`), its links read as their text, each run of white
 * space one.
 */
const bodyLengthOf = (markdown: string): number =>
  codePointsOf(collapseWhiteSpace(linksAsText(withoutTitleLine(markdown))))

/** The words of `text`, lower case (`titleWord`). */
const wordsOf = (text: string): Set<string> =>
  new Set(Array.from(text.matchAll(titleWord), ([word]) => word.toLowerCase()))

/**
 * The text the title's words are looked for in: the Markdown and the
 * left-out text, without the Markdown's title line unless the page draws a
 * heading of that text itself. Content puts the page's own title on top of
 * a main content without a heading, which says nothing of what the page
 * shows; a headline the page shows its reader does.
 */
const titleEvidenceOf = (document: Document, markdown: string, leftOut: ReadonlyArray<string>): string => {
  const body = withoutTitleLine(markdown)
  const line = markdown.slice(0, markdown.length - body.length).slice(2)
  const heading = comparable(line)
  const drawn = heading !== "" &&
    [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")].some((element) =>
      isShown(element) && comparable(shownTextOf(element)) === heading
    )
  return [drawn ? markdown : body, ...leftOut].map(linksAsText).join("\n")
}

/**
 * Whether at least half of the title's words are in `text` and in `shown`,
 * the text a reader is shown, so that a word only a hidden part or a
 * `<noscript>` holds is no evidence; a title with none passes.
 */
const showsTitle = (title: string, text: string, shown: string): boolean => {
  const words = wordsOf(title)
  if (words.size === 0) return true
  const inText = wordsOf(text)
  const inShown = wordsOf(shown)
  let found = 0
  for (const word of words) if (inText.has(word) && inShown.has(word)) found++
  return found >= words.size / 2
}

/**
 * Whether a main content of `markdownLength` characters is a sliver of a
 * page that draws `drawnLength` of its own, all the text a browser running
 * its scripts draws (`pageTextsOf`): shorter than a main content is taken at, and shorter than its
 * share of the page, as Content's search for it reads both
 * (`leastMainContentCharacters`, `leastMainContentShare`). That search
 * counts the text a reader is shown; this one also what the page hides,
 * which a page that keeps most of itself hidden until a script shows it,
 * behind a short notice, holds.
 */
const isSliver = (markdownLength: number, drawnLength: number): boolean =>
  markdownLength < leastMainContentCharacters && markdownLength < leastMainContentShare * drawnLength

// Elements whose text a browser never draws in the page, with or without
// scripts.
const neverDrawnNames: ReadonlySet<string> = new Set([...notContentNames, "svg", "title", "head"])

const isNeverDrawn = (node: Node): boolean => isElement(node) && neverDrawnNames.has(node.localName)

const isNoscript = (node: Node): boolean => isElement(node) && node.localName === "noscript"

/** Whether a browser running scripts never draws a node's text: it is `<noscript>`, or never drawn at all. */
const isNotDrawn = (node: Node): boolean => isNeverDrawn(node) || isNoscript(node)

/** Whether a reader of the page, its scripts run, is shown `element`: neither it nor any element around it is hidden or not drawn. */
const isShown = (element: Element): boolean => {
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    if (isNotDrawn(node) || isHidden(node)) return false
  }
  return true
}

/** The text of `element` a reader is shown, outside what it hides or never draws. */
const shownTextOf = (element: Element): string =>
  descendantsOf(element, (node) => isNotDrawn(node) || isHidden(node)).filter(isText).map(({ data }) => data).join("")

/**
 * A text node of the page's body: whether a browser running scripts draws
 * it, which it does not in `<noscript>`, and whether a reader is shown it,
 * drawn and not hidden (`isHidden`).
 */
interface PageText {
  readonly text: Text
  readonly drawn: boolean
  readonly shown: boolean
}

/** A text node a browser running scripts draws. */
type DrawnText = PageText & { readonly drawn: true }

const isDrawnText = (text: PageText): text is DrawnText => text.drawn

/**
 * The text nodes of the body of `document`, in document order, but for
 * those a browser never draws, in scripts, styles, templates, SVG and
 * titles. A body the page hides itself hides all it holds.
 */
const pageTextsOf = (document: Document): Array<PageText> => {
  const found: Array<PageText> = []
  const body = document.querySelector("body") ?? document.documentElement
  const shown = !isHidden(body) && !isHidden(document.documentElement)
  const pending = childrenOf(body).toReversed().map((node) => ({ node, drawn: true, shown }))
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { node } = entry
    if (isNeverDrawn(node)) continue
    const drawn = entry.drawn && !isNoscript(node)
    const nowShown = drawn && entry.shown && !isHidden(node)
    if (isText(node)) found.push({ text: node, drawn, shown: nowShown })
    for (const child of childrenOf(node).toReversed()) pending.push({ node: child, drawn, shown: nowShown })
  }
  return found
}

/**
 * The characters of drawn text, each run of white space in a text node one,
 * kept at its ends, where it stands between the words of two nodes, as
 * Markdown writes it.
 */
const drawnLengthOf = (texts: ReadonlyArray<PageText>): number =>
  texts.reduce((sum, { text }) => sum + codePointsOf(text.data.replace(/\s+/g, " ")), 0)

const letter = /[\p{L}\p{M}]/u
const encoded = /[A-Za-z0-9+/_=-]{32,}/g
const styleDeclaration = /(?:^|[;{\s])-?[a-z][a-z-]+\s*:\s*[^;{}]+;/g
const codeToken = /=>|function\s*\(|\breturn\b|\bvar\s|\bconst\s|\blet\s|&&|\|\||===|!==|\)\s*\{|\};|\w\(\)/g
const templateHole = /%\{\w+\}|\{\{[^}]*\}\}|\$\{[^}]*\}|\{\d+\}|%[sd]\b|\{[a-z_][\w.]*\}/iu
const wordCore = /^[\p{L}\p{M}]+(?:['\u2019\-&.][\p{L}\p{M}]+)*$/u
const edgePunctuation = /^[\p{P}|]+|[\p{P}|]+$/gu

const countOf = (pattern: RegExp, text: string): number => Array.from(text.matchAll(pattern)).length

const lettersOf = (text: string): number => {
  let count = 0
  for (const character of text) if (letter.test(character)) count++
  return count
}

/**
 * Whether drawn text, its white space collapsed, reads as prose or a label
 * of several words, which a reader of the page reads, rather than one word,
 * such as a menu's, an encoded value, styles or code a page shows as text,
 * a template's holes, or mostly symbols and numbers. One run of letters in a
 * script that sets no spaces between words counts when it is mostly letters.
 */
const isProse = (text: string): boolean => {
  const tokens = text.split(" ")
  const length = codePointsOf(text)
  if (tokens.length === 1) {
    const letters = lettersOf(text)
    return unspacedScript.test(text) && letters >= 4 && letters >= 0.7 * length
  }
  const encodedLength = Array.from(text.matchAll(encoded)).reduce((sum, [run]) => sum + run.length, 0)
  if (encodedLength > length / 2) return false
  const declarations = countOf(styleDeclaration, text)
  if (declarations >= 2 || (declarations >= 1 && text.includes("{"))) return false
  if (countOf(codeToken, text) >= 2 || templateHole.test(text)) return false
  const words = tokens.filter((token) => {
    const core = token.replace(edgePunctuation, "")
    return wordCore.test(core) && codePointsOf(core) >= 2
  }).length
  if (words < 2 || words < tokens.length / 2) return false
  return lettersOf(text) >= 0.5 * codePointsOf(text.replaceAll(" ", ""))
}

/** Drawn text the Markdown leaves out, and whether a reader is shown it. */
interface LeftOut {
  readonly text: string
  readonly shown: boolean
}

/**
 * Texts, each as `comparable` reads it, indexed by where each word stands,
 * for whether one of them holds a given text, word for word. A page lists
 * thousands of texts, and its Markdown can be megabytes long, so a text is
 * looked for only where its rarest word stands, not by a search of each.
 */
class WordIndex {
  // The words of every text added, each text followed by an empty word,
  // which no text's word is, so that no run of words spans two texts.
  private readonly words: Array<string> = []
  private readonly places = new Map<string, Array<number>>()

  add(text: string): void {
    for (const word of text.split(" ")) {
      const places = this.places.get(word)
      if (places === undefined) this.places.set(word, [this.words.length])
      else places.push(this.words.length)
      this.words.push(word)
    }
    this.words.push("")
  }

  /** Whether a text added holds `text`'s words, in order, one after another. */
  holds(text: string): boolean {
    const words = text.split(" ")
    let rarest = 0
    let fewest: ReadonlyArray<number> = []
    for (let index = 0; index < words.length; index++) {
      const places = this.places.get(words[index] ?? "")
      if (places === undefined) return false
      if (index === 0 || places.length < fewest.length) {
        rarest = index
        fewest = places
      }
    }
    return fewest.some((place) => words.every((word, index) => this.words[place - rarest + index] === word))
  }
}

// A line that opens or closes a fenced code block.
const fence = /^\s*(?:```|~~~)/

/**
 * Markdown indexed by its lines, apart from one another (`WordIndex`), as
 * `comparable` reads them, with its links read as their text: a text node's
 * text sits on one line, but in a fenced code block, which is indexed
 * whole, and a paragraph's or a list item's last words and the next line's
 * first are no one text.
 */
const markdownIndexOf = (markdown: string): WordIndex => {
  const index = new WordIndex()
  let code: Array<string> | undefined
  for (const line of linksAsText(markdown).split("\n")) {
    if (code !== undefined) {
      code.push(line)
      if (fence.test(line)) {
        index.add(comparable(code.join(" ")))
        code = undefined
      }
    } else if (fence.test(line)) code = [line]
    else index.add(comparable(line))
  }
  if (code !== undefined) index.add(comparable(code.join(" ")))
  return index
}

/**
 * The drawn text of `texts`, the page's, that the Markdown, `inMarkdown`,
 * leaves out, as prose (`isProse`), in document order: each text node's,
 * once, but for one that the Markdown, or a longer one kept, already holds
 * (`WordIndex`), as `comparable` reads them. A text the page draws both
 * hidden and shown, as a menu kept twice for two widths, is shown, in the
 * words of a shown copy, and only a text shown holds one shown.
 */
const leftOutOf = (texts: ReadonlyArray<DrawnText>, inMarkdown: WordIndex): Array<LeftOut> => {
  const kept = new Map<string, LeftOut>()
  const seen = new Set<string>()
  for (const { text: node, shown } of texts) {
    const text = collapseWhiteSpace(node.data)
    if (text === "" || !isProse(text)) continue
    const key = comparable(text)
    // Copies alike as compared can differ in a sign or a symbol, as `€25`
    // and `$25` do: a shown copy's text is the one a reader reads.
    if (shown && kept.get(key)?.shown === false) kept.set(key, { text, shown })
    if (key === "" || seen.has(key)) continue
    seen.add(key)
    if (!inMarkdown.holds(key)) kept.set(key, { text, shown })
  }
  // A text another kept one holds whole, as a label repeated in a longer
  // caption, is counted once, in the longer.
  const longerShown = new WordIndex()
  const longer = new WordIndex()
  const held = new Set<string>()
  for (const [key, { shown }] of [...kept].toSorted(([a], [b]) => b.length - a.length)) {
    if ((shown ? longerShown : longer).holds(key)) {
      held.add(key)
      continue
    }
    longer.add(key)
    if (shown) longerShown.add(key)
  }
  return [...kept].filter(([key]) => !held.has(key)).map(([, leftOut]) => leftOut)
}

/**
 * How much of the Markdown, `inMarkdown`, comes from text a reader running
 * the page's scripts is not shown, of `texts`, the page's: each such text,
 * as often as the page holds it, that the Markdown holds and that no text
 * shown holds too, as a fallback's links that repeat one label. In `http`
 * Mode the Markdown holds what the page hides and what its `<noscript>`
 * holds, which can be all a shell sends.
 */
const unshownLengthIn = (texts: ReadonlyArray<PageText>, inMarkdown: WordIndex): number => {
  const shown = new WordIndex()
  for (const { text, shown: isShownText } of texts) if (isShownText) shown.add(comparable(text.data))
  let length = 0
  for (const { text, shown: isShownText } of texts) {
    if (isShownText) continue
    const collapsed = collapseWhiteSpace(text.data)
    const key = comparable(collapsed)
    if (key === "" || !inMarkdown.holds(key) || shown.holds(key)) continue
    length += codePointsOf(collapsed)
  }
  return length
}

// A listing's items: at least this many children of a parent, of one tag,
// each holding at least `leastItemCharacters` of drawn text.
const leastListingItems = 3
const leastItemCharacters = 20

// Trailing placeholders: at least this many empty items of a listing's tag,
// each holding at most `mostPlaceholderCharacters` of drawn text.
const leastPlaceholders = 2
const mostPlaceholderCharacters = 2

// Children that are no listing's items, whatever their number.
const notItemNames: ReadonlySet<string> = new Set([...notContentNames, "br", "hr", "link", "meta"])

// The attributes in which a page names a URL for its scripts to load into an element.
const loadAttributes = [
  "src",
  "data-src",
  "data-url",
  "hx-get",
  "data-href",
  "data-endpoint",
  "data-load-url",
  "data-next",
  "data-next-url"
] as const

// A URL's path that names a static file, which is no page to load.
const staticFile = /\.(?:js|mjs|css|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|mp4|webm|mp3|pdf)$/i

// A class that names a stand-in for content still to come.
const placeholderClass = /(?:^|[-_\s])(?:skeleton|shimmer|placeholder)(?:$|[-_\s])/i

/** The registrable domain of a host, such as `example.co.uk`, or the host itself, as for an IP address. */
const siteOf = (hostname: string): string => getDomain(hostname, { allowPrivateDomains: true }) ?? hostname

/** A URL's path, without the slashes it ends with, so that `/a/` and `/a` are one page, and its query. */
const pageOf = (url: URL): string => `${url.pathname.replace(/\/+$/, "")}${url.search}`

/**
 * Whether `element` names a page of `page`'s own site to load, in one of
 * `loadAttributes`, resolved against `base`: an http or https URL whose path
 * is not a static file, and that is not the page itself, by its path and
 * query, as a picker of a product's variants names it, which shows the page
 * again, not more of it.
 */
const namesAPageToLoad = (element: Element, page: URL, base: URL): boolean =>
  loadAttributes.some((name) => {
    const value = element.getAttribute(name)?.trim()
    const url = value === undefined || value === "" ? null : URL.parse(value, base)
    return url !== null && isWebUrl(url) && !staticFile.test(url.pathname) &&
      siteOf(url.hostname) === siteOf(page.hostname) && pageOf(url) !== pageOf(page)
  })

/** Whether an element is a dialog, whose content is the dialog's own, whatever follows on the page. */
const isDialog = (element: Element): boolean =>
  element.localName === "dialog" || /(?:^|\s)(?:alert)?dialog(?:\s|$)/i.test(element.getAttribute("role") ?? "")

/**
 * What an element holds, as a listing's end is read: its drawn text's
 * length, outside dialogs, each text node's white space collapsed, and how
 * much of it is in elements that load more, as a "Load more" button's label
 * is: by `hx-get`, or as custom elements under it; whether it is a custom
 * element that loads more;
 * whether it or an element under it, outside a dialog,
 * loads more by `hx-get`, or is a custom element that does, and which
 * custom elements those are; and whether it or an element under it, outside
 * a dialog, names a placeholder's class.
 */
interface Held {
  length: number
  loaderLength: number
  customLoader: boolean
  loadsByHxGet: boolean
  loadingCustomElements: Set<string> | undefined
  placeholder: boolean
}

const nothingHeld: Held = {
  length: 0,
  loaderLength: 0,
  customLoader: false,
  loadsByHxGet: false,
  loadingCustomElements: undefined,
  placeholder: false
}

/** What each element of `document` holds (`Held`), counted once for the whole document. */
const heldOf = (document: Document, page: URL, base: URL): ReadonlyMap<Element, Held> => {
  const held = new Map<Element, Held>()
  const of = (element: Element): Held => {
    let entry = held.get(element)
    if (entry === undefined) {
      entry = { ...nothingHeld }
      held.set(element, entry)
    }
    return entry
  }
  // Reversed, a node comes after everything under it.
  for (const node of descendantsOf(document, isNotDrawn).toReversed()) {
    const parent = node.parentElement
    if (isText(node)) {
      if (parent !== null) of(parent).length += collapseWhiteSpace(node.data).length
      continue
    }
    if (!isElement(node)) continue
    const own = of(node)
    if (placeholderClass.test(node.getAttribute("class") ?? "")) own.placeholder = true
    const custom = node.localName.includes("-")
    if ((custom || node.hasAttribute("hx-get")) && namesAPageToLoad(node, page, base)) {
      if (node.hasAttribute("hx-get")) {
        own.loaderLength = own.length
        own.loadsByHxGet = true
      } else {
        own.customLoader = true
        own.loadingCustomElements = new Set([...own.loadingCustomElements ?? [], node.localName])
      }
    }
    if (parent === null || isDialog(node)) continue
    const into = of(parent)
    into.length += own.length
    // A custom element's own text is a loader's in what holds it, not in
    // itself: a listing of custom elements names each item's page.
    into.loaderLength += own.customLoader ? own.length : own.loaderLength
    into.placeholder ||= own.placeholder
    into.loadsByHxGet ||= own.loadsByHxGet
    if (own.loadingCustomElements !== undefined) {
      into.loadingCustomElements = new Set([...into.loadingCustomElements ?? [], ...own.loadingCustomElements])
    }
  }
  return held
}

/**
 * Whether a listing of `document`, after its last item, declares that it has
 * more to load: an element that names a page of the page's own site to load
 * into it (`namesAPageToLoad`), being an element with `hx-get`, or a custom
 * element, whose name holds a hyphen, of another tag than the listing's
 * items; or else `leastPlaceholders` empty items of the listing's tag that
 * name a placeholder's class. A listing is a parent's children of one tag,
 * at least `leastListingItems` of them holding text, outside any dialog
 * and but for dialogs; text in an element that loads more, as a "Load more"
 * button shows, is no item's.
 *
 * Only what follows the last item counts, outside dialogs: a page's menus
 * and dialogs, made of the same elements, sit before its listings, outside
 * them or in a dialog of their own, and a listing that ends in placeholders,
 * or in an element that loads the rest, shows only its first items until a
 * script fills it.
 */
const declaredMoreOf = (
  document: Document,
  page: URL
): "continuationDeclared" | "placeholderItems" | undefined => {
  const held = heldOf(document, page, baseUrlOf(baseOf(document, { scripting: true }), page))
  const heldBy = (element: Element) => held.get(element) ?? nothingHeld
  let placeholders = false
  const outsideDialogs = descendantsOf(document, (node) => isNotDrawn(node) || (isElement(node) && isDialog(node)))
  for (const parent of outsideDialogs.filter(isElement)) {
    const children = childrenOf(parent).filter(isElement).filter((child) =>
      !notItemNames.has(child.localName) && !isDialog(child)
    )
    if (children.length <= leastListingItems) continue
    for (const tag of new Set(children.map((child) => child.localName))) {
      const items = children.filter((child) => {
        const { length, loaderLength } = heldBy(child)
        return child.localName === tag && length - loaderLength >= leastItemCharacters
      })
      const last = items.at(-1)
      if (items.length < leastListingItems || last === undefined) continue
      const after = children.slice(children.indexOf(last) + 1).map(heldBy)
      const continues = after.some(({ loadsByHxGet, loadingCustomElements }) =>
        loadsByHxGet || [...loadingCustomElements ?? []].some((name) => name !== tag)
      )
      if (continues) return "continuationDeclared"
      const empty = children.slice(children.indexOf(last) + 1).filter((child) => {
        const { length, placeholder } = heldBy(child)
        return child.localName === tag && length <= mostPlaceholderCharacters && placeholder
      })
      placeholders ||= empty.length >= leastPlaceholders
    }
  }
  return placeholders ? "placeholderItems" : undefined
}

/**
 * `body` with `kept` after it, under `heading`, a blank line apart, each
 * kept text on a line of its own as `item` writes it; `body` alone when
 * nothing was kept.
 */
const withLeftOut = (
  body: string,
  heading: string,
  kept: ReadonlyArray<string>,
  item: (text: string) => string
): string =>
  kept.length === 0 ? body : [body, heading, kept.map(item).join("\n")].filter((part) => part !== "").join("\n\n")

/**
 * How many characters `rendered`'s Formats take as JSON, as a render counts
 * them against `maxFormatsLength`.
 */
const formatsLengthOf = (rendered: Rendered): number =>
  [rendered.rawHtml, rendered.html, rendered.markdown, rendered.text].reduce(
    (length, format) => length + (format === undefined ? 0 : jsonLength(format)),
    (rendered.links === undefined ? 0 : jsonArrayLength(rendered.links)) +
      (rendered.metadata === undefined ? 0 : jsonObjectLength(rendered.metadata))
  )

/**
 * The lengths a read's completeness is held to, in code points: its
 * Markdown's body (`bodyLength`), the part of that body a reader running the
 * page's scripts is not shown (`unshown`), what is left of the body without
 * it, at least 0 (`markdown`), the shown text its main content left out
 * (`kept`), and the last two together (`length`), which a complete read
 * holds at least `leastCompleteCharacters` of.
 */
export const ReadLength = Schema.Struct({
  bodyLength: Schema.Int,
  unshown: Schema.Int,
  markdown: Schema.Int,
  kept: Schema.Int,
  length: Schema.Int
})
export type ReadLength = typeof ReadLength.Type

/**
 * A read of a page's served document as `checkCompleteness` reads it, and
 * what it measured on the way, whatever it decided: whether the read is
 * complete; its Formats with the drawn text its main content left out after
 * its Markdown and its text, as a complete read gives them; whether those
 * Formats are longer than one result holds (`tooLong`); and its lengths.
 */
export const MeasuredRead = Schema.Struct({
  completeness: Completeness,
  rendered: Rendered,
  tooLong: Schema.Boolean,
  length: ReadLength
})
export type MeasuredRead = typeof MeasuredRead.Type

/**
 * What `completenessOf` and `measuredReadOf` read of a page's served
 * document, from one parse of it.
 */
const readOf = Effect.fn("Content.readOf")(function*(source: Source, rendered: CheckedFormats) {
  const page = URL.parse(source.url)
  if (page === null || !isWebUrl(page)) {
    return yield* new UnreadableContent({ reason: "the page's URL is not an absolute http or https URL" })
  }
  const document = yield* Effect.fromResult(parseDocument(source.html, { scripting: true }))
  return yield* Effect.try({
    try: () => {
      // A browser shows a declarative shadow root's content in its host.
      flattenShadowRoots(document)
      const pageTexts = pageTextsOf(document)
      const texts = pageTexts.filter(isDrawnText)
      const inMarkdown = markdownIndexOf(rendered.markdown)
      const leftOut = leftOutOf(texts, inMarkdown)
      const kept = leftOut.filter(({ shown }) => shown).map(({ text }) => text)
      const markdown = withLeftOut(
        rendered.markdown,
        `## ${leftOutHeading}`,
        kept,
        (text) => `- ${escapeMarkdown(text)}`
      )
      const leftOutText = rendered.text === undefined
        ? {}
        : { text: withLeftOut(rendered.text, leftOutHeading, kept, (line) => line) }
      const withTheLeftOut = { ...rendered, markdown, ...leftOutText }
      // The Markdown counts only what a reader running the page's scripts is shown.
      const bodyLength = bodyLengthOf(rendered.markdown)
      const unshown = unshownLengthIn(pageTexts, inMarkdown)
      const markdownLength = Math.max(0, bodyLength - unshown)
      const keptLength = totalCodePointsOf(kept)
      const length = {
        bodyLength,
        unshown,
        markdown: markdownLength,
        kept: keptLength,
        length: markdownLength + keptLength
      }
      const decide = (): Completeness => {
        const shownText = pageTexts.filter(({ shown }) => shown).map(({ text }) => text.data).join(" ")
        if (!showsTitle(rendered.metadata.title ?? "", titleEvidenceOf(document, rendered.markdown, kept), shownText)) {
          return incomplete("titleMissing")
        }
        if (length.length < leastCompleteCharacters) return incomplete("tooShort")
        if (unfilledTemplate.test(markdown)) return incomplete("unfilledTemplate")
        if (isSliver(markdownLength, drawnLengthOf(texts))) return incomplete("mainContentSliver")
        const declared = declaredMoreOf(document, page)
        if (declared !== undefined) return incomplete(declared)
        return { _tag: "Complete", rendered: withTheLeftOut }
      }
      // The left-out text goes into two Formats, which can take a page's
      // Formats past what one result holds, as a render counts them.
      const tooLong = formatsLengthOf(withTheLeftOut) > maxFormatsLength
      return { completeness: decide(), rendered: withTheLeftOut, tooLong, length }
    },
    catch: (error) => new UnreadableContent({ reason: error instanceof Error ? error.message : String(error) })
  })
})

/**
 * Whether a read of a page's served document is complete, as `Content`'s
 * `checkCompleteness` says, read in the calling process.
 */
export const completenessOf = Effect.fn("Content.completenessOf")(function*(
  source: Source,
  rendered: CheckedFormats
) {
  const { completeness, tooLong } = yield* readOf(source, rendered)
  if (completeness._tag === "Complete" && tooLong) {
    const passed = rendered.text === undefined ||
        formatsLengthOf({ ...completeness.rendered, text: rendered.text }) > maxFormatsLength
      ? "markdown"
      : "text"
    return yield* new FormatsTooLong({ passed, maxLength: maxFormatsLength })
  }
  return completeness
})

/**
 * A read of a page's served document as `Content`'s `measureRead` gives it,
 * read in the calling process.
 */
export const measuredReadOf = Effect.fn("Content.measuredReadOf")(function*(
  source: Source,
  rendered: CheckedFormats
) {
  const measured: MeasuredRead = yield* readOf(source, rendered)
  return measured
})
