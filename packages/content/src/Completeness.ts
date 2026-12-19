// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { getDomain } from "tldts"
import { maxFormatsLength } from "xrio-contract"
import { notContentNames } from "./Cleaning.ts"
import { FormatsTooLong, UnreadableContent } from "./Errors.ts"
import { jsonArrayLength, jsonLength, jsonObjectLength } from "./JsonLength.ts"
import { leastMainContentCharacters, leastMainContentShare } from "./MainContent.ts"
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
import { escapeMarkdown, type Rendered, type Source } from "./Reading.ts"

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
 * - `unfilledTemplate`: its Markdown holds text left for the page's scripts
 *   to fill, such as `{{ name }}`;
 * - `mainContentSliver`: its main content is a sliver of what the page
 *   draws, as `isSliver` says;
 * - `continuationDeclared`: after a listing's last item, the document names
 *   a page of its own site to load into it;
 * - `placeholderItems`: after a listing's last item, empty items stand in
 *   for more, as a skeleton does.
 */
export type Incompleteness =
  | "titleMissing"
  | "tooShort"
  | "unfilledTemplate"
  | "mainContentSliver"
  | "continuationDeclared"
  | "placeholderItems"

/**
 * Whether a read of a page's served document is complete: when it is, its
 * Formats with the drawn text its main content left out under a heading of
 * their own, at the end of its Markdown and of its text; otherwise the first
 * reason it is not.
 */
export type Completeness =
  | { readonly _tag: "Complete"; readonly rendered: Rendered }
  | { readonly _tag: "Incomplete"; readonly reason: Incompleteness }

const incomplete = (reason: Incompleteness): Completeness => ({ _tag: "Incomplete", reason })

// The heading the drawn text the main content left out goes under.
const leftOutHeading = "The page's other text"

// A Markdown link or image, whose text alone is read.
const markdownLink = /!?\[([^\]]*)\]\((?:[^()]|\([^)]*\))*\)/g

// A character Markdown shows as written when a backslash comes before it.
const markdownEscape = /\\([\\`*_{}[\]()#+\-.!<>|~])/g

// Text a page leaves for its scripts to fill, which a browser would show
// filled: `{{ name }}`, a tag escaped as text (`\<div\>`), `<% name %>` or
// `${name}`.
const unfilledTemplate = /\{\{[^{}\n]{1,80}\}\}|\\<\/?[a-z][a-z0-9]*\\?>|<%[^%]{1,40}%>|\$\{[a-zA-Z_.]{1,40}\}/u

// A word of a title: a run of three or more letters. Shorter ones are as
// often a title's articles and its site's initials as its subject.
const titleWord = /\p{L}{3,}/gu

/** The number of code points in `text`. */
const codePointsOf = (text: string): number => {
  let count = 0
  for (const _ of text) count++
  return count
}

/**
 * Markdown as text to measure and search: without its first line when that
 * is a `# ` title, which Content puts on top of a main content from the
 * page's title, and with each link and image reduced to its text.
 */
const bodyOf = (markdown: string): string => {
  const end = markdown.indexOf("\n")
  const body = !markdown.startsWith("# ") ? markdown : end === -1 ? "" : markdown.slice(end + 1)
  return body.replace(markdownLink, "$1")
}

/** The characters of Markdown's body (`bodyOf`), each run of white space one. */
const bodyLengthOf = (markdown: string): number => codePointsOf(collapseWhiteSpace(bodyOf(markdown)))

/** Text as compared, for whether one text holds another: lower case, one apostrophe, white space collapsed. */
const normalized = (text: string): string => collapseWhiteSpace(text.replaceAll("\u2019", "'").toLowerCase())

/** The words of `text`, lower case (`titleWord`). */
const wordsOf = (text: string): Set<string> =>
  new Set(Array.from(text.matchAll(titleWord), ([word]) => word.toLowerCase()))

/** Whether at least half of the title's words are in `markdown`'s body; a title with none passes. */
const showsTitle = (title: string, markdown: string): boolean => {
  const words = wordsOf(title)
  if (words.size === 0) return true
  const shown = wordsOf(bodyOf(markdown))
  let found = 0
  for (const word of words) if (shown.has(word)) found++
  return found >= words.size / 2
}

/**
 * Whether a main content of `markdownLength` characters is a sliver of a
 * page that draws `drawnLength` of its own, the two as a complete read
 * counts them: shorter than a main content is taken at, and shorter than its
 * share of the page, as Content's search for it reads both
 * (`leastMainContentCharacters`, `leastMainContentShare`). That search counts
 * the text a reader is shown; this one also what the page hides, which a
 * page that keeps most of itself hidden until a script shows it, behind a
 * short notice, holds.
 */
const isSliver = (markdownLength: number, drawnLength: number): boolean =>
  markdownLength < leastMainContentCharacters && markdownLength < leastMainContentShare * drawnLength

// Elements whose text a browser running scripts never draws in the page.
const notDrawnNames: ReadonlySet<string> = new Set([...notContentNames, "noscript", "svg", "title", "head"])

const isNotDrawn = (node: Node): boolean => isElement(node) && notDrawnNames.has(node.localName)

/** The text nodes a browser running scripts draws in `document`, in document order. */
const drawnTextsOf = (document: Document): Array<Text> =>
  descendantsOf(document.querySelector("body") ?? document.documentElement, isNotDrawn).filter(isText)

// Scripts whose words are not set apart by spaces, so that one run of
// letters can be a whole sentence.
const unspacedScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u
const letter = /\p{L}/u
const encoded = /[A-Za-z0-9+/_=-]{32,}/g
const styleDeclaration = /(?:^|[;{\s])-?[a-z][a-z-]+\s*:\s*[^;{}]+;/g
const codeToken = /=>|function\s*\(|\breturn\b|\bvar\s|\bconst\s|\blet\s|&&|\|\||===|!==|\)\s*\{|\};|\w\(\)/g
const templateHole = /%\{\w+\}|\{\{[^}]*\}\}|\$\{[^}]*\}|\{\d+\}|%[sd]\b|\{[a-z_][\w.]*\}/iu
const wordCore = /^\p{L}+(?:['\u2019\-&.]\p{L}+)*$/u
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

/**
 * The drawn text of `document` that `markdown` leaves out, as prose
 * (`isProse`), in document order: each text node's, once, but for one that
 * the Markdown, or a longer one kept, already holds.
 */
const leftOutOf = (document: Document, markdown: string): Array<string> => {
  const inMarkdown = normalized(
    markdown.replace(markdownLink, "$1").replace(markdownEscape, "$1").replace(/[*_`|#>]/g, " ")
  )
  const seen = new Set<string>()
  const kept: Array<{ readonly text: string; readonly key: string }> = []
  for (const node of drawnTextsOf(document)) {
    const text = collapseWhiteSpace(node.data)
    if (text === "" || !isProse(text)) continue
    const key = normalized(text)
    if (seen.has(key)) continue
    seen.add(key)
    if (!inMarkdown.includes(key)) kept.push({ text, key })
  }
  // A text another kept one holds whole, as a label repeated in a longer
  // caption, is counted once, in the longer.
  const longestFirst = kept.toSorted((a, b) => b.key.length - a.key.length)
  const held = new Set<string>()
  const longer: Array<string> = []
  for (const { key } of longestFirst) {
    if (longer.some((other) => other.includes(key))) held.add(key)
    else longer.push(key)
  }
  return kept.filter(({ key }) => !held.has(key)).map(({ text }) => text)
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

/** A path without the slashes it ends with, so that `/a/` and `/a` are one page. */
const pathOf = (url: URL): string => url.pathname.replace(/\/+$/, "")

/**
 * Whether `element` names a page of `page`'s own site to load, in one of
 * `loadAttributes`, resolved against `base`: an http or https URL whose path
 * is not a static file, and is not the page's own, as a picker of a
 * product's variants names, which shows the page itself, not more of it.
 */
const namesAPageToLoad = (element: Element, page: URL, base: URL): boolean =>
  loadAttributes.some((name) => {
    const value = element.getAttribute(name)?.trim()
    const url = value === undefined || value === "" ? null : URL.parse(value, base)
    return url !== null && isWebUrl(url) && !staticFile.test(url.pathname) &&
      siteOf(url.hostname) === siteOf(page.hostname) && pathOf(url) !== pathOf(page)
  })

/**
 * The drawn text's length under each element of `document`, from the
 * lengths of its text nodes, each with its white space collapsed, counted
 * once for the whole document.
 */
const drawnLengthsOf = (document: Document): ReadonlyMap<Element, number> => {
  const lengths = new Map<Element, number>()
  // Reversed, a node comes after everything under it.
  for (const node of descendantsOf(document, isNotDrawn).toReversed()) {
    const parent = node.parentElement
    if (parent === null) continue
    const own = isText(node) ? collapseWhiteSpace(node.data).length : isElement(node) ? lengths.get(node) ?? 0 : 0
    if (own > 0) lengths.set(parent, (lengths.get(parent) ?? 0) + own)
  }
  return lengths
}

/**
 * Whether a listing of `document`, after its last item, declares that it has
 * more to load: an element that names a page of the page's own site to load
 * into it (`namesAPageToLoad`), being a custom element, whose name holds a
 * hyphen, or one with `hx-get`; or `leastPlaceholders` empty items of the
 * listing's tag that name a placeholder's class. A listing is a parent's
 * children of one tag, at least `leastListingItems` of them holding text.
 *
 * Only what follows the last item counts: a page's menus and dialogs, made
 * of the same elements, sit before its listings or outside them, and a
 * listing that ends in placeholders, or in an element that loads the rest,
 * shows only its first items until a script fills it.
 */
const declaredMoreOf = (
  document: Document,
  page: URL
): "continuationDeclared" | "placeholderItems" | undefined => {
  const lengths = drawnLengthsOf(document)
  const lengthOf = (element: Element) => lengths.get(element) ?? 0
  const base = baseUrlOf(baseOf(document, { scripting: true }), page)
  for (const parent of descendantsOf(document, isNotDrawn).filter(isElement)) {
    const children = childrenOf(parent).filter(isElement).filter((child) => !notItemNames.has(child.localName))
    if (children.length <= leastListingItems) continue
    const tags = new Set(children.map((child) => child.localName))
    for (const tag of tags) {
      const items = children.filter((child) => child.localName === tag && lengthOf(child) >= leastItemCharacters)
      const last = items.at(-1)
      if (items.length < leastListingItems || last === undefined) continue
      const after = children.slice(children.indexOf(last) + 1)
      const continues = after.some((child) =>
        [child, ...descendantsOf(child, isNotDrawn).filter(isElement)].some((element) =>
          element.localName !== tag && (element.localName.includes("-") || element.hasAttribute("hx-get")) &&
          namesAPageToLoad(element, page, base)
        )
      )
      if (continues) return "continuationDeclared"
      const placeholders = after.filter((child) =>
        child.localName === tag && lengthOf(child) <= mostPlaceholderCharacters &&
        [child, ...child.querySelectorAll("[class]")].some((element) =>
          placeholderClass.test(element.getAttribute("class") ?? "")
        )
      )
      if (placeholders.length >= leastPlaceholders) return "placeholderItems"
    }
  }
  return undefined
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
 * Whether a read of a page's served document is complete, as a browser's
 * read of the page would be, with the page's scripts run: `source`, the
 * document as `http` Mode reads it, and `rendered`, its Formats, rendered in
 * `http` Mode, among them its Markdown and its metadata, whose title it
 * reads. A read is complete when each of these holds, and otherwise
 * incomplete for the first that does not, as `Incompleteness` names them:
 * - at least half of the title's words, runs of three or more letters in
 *   any case, are in its Markdown, the drawn text left out included (a
 *   title with no such words passes);
 * - its Markdown's body, without the title Content puts on top, its links
 *   read as their text and its white space collapsed, together with the
 *   drawn text the main content left out, holds at least
 *   `leastCompleteCharacters` characters;
 * - its Markdown holds no text left for scripts to fill;
 * - its main content is no sliver of what the page draws (`isSliver`);
 * - no listing declares, after its last item, that it has more to load
 *   (`declaredMoreOf`).
 *
 * The drawn text the main content left out is what a browser running
 * scripts draws of the page's body, outside scripts, styles, templates,
 * `<noscript>` and SVG, that reads as prose and that the Markdown does not
 * hold. A complete read's Formats are `rendered` with that text after its
 * Markdown and its text, when it has any, under a heading of their own,
 * each text on a line of its own; its other Formats are as given.
 *
 * Only the document's own markup is read: what its elements, attributes and
 * classes say, never a site's name. It parses the page again, on the
 * calling thread, with the bounds every parse of Content's has, and fails
 * as one does for a page past them (`PageTooDeep`, `PageTooManyElements`),
 * and with `FormatsTooLong` when the left-out text would make the Formats
 * longer than one result holds (`maxFormatsLength`).
 */
export const completenessOf = Effect.fn("Content.completenessOf")(function*(
  source: Source,
  rendered: Rendered & Required<Pick<Rendered, "markdown" | "metadata">>
) {
  const page = URL.parse(source.url)
  if (page === null || !isWebUrl(page)) {
    return yield* new UnreadableContent({ reason: "the page's URL is not an absolute http or https URL" })
  }
  const document = yield* Effect.fromResult(parseDocument(source.html, { scripting: true }))
  const decided = yield* Effect.try({
    try: (): Completeness => {
      const kept = leftOutOf(document, rendered.markdown)
      const markdown = withLeftOut(
        rendered.markdown,
        `## ${leftOutHeading}`,
        kept,
        (text) => `- ${escapeMarkdown(text)}`
      )
      if (!showsTitle(rendered.metadata.title ?? "", markdown)) return incomplete("titleMissing")
      const markdownLength = bodyLengthOf(rendered.markdown)
      const drawnLength = markdownLength + kept.reduce((sum, text) => sum + codePointsOf(text), 0)
      if (drawnLength < leastCompleteCharacters) return incomplete("tooShort")
      if (unfilledTemplate.test(rendered.markdown)) return incomplete("unfilledTemplate")
      if (isSliver(markdownLength, drawnLength)) return incomplete("mainContentSliver")
      const declared = declaredMoreOf(document, page)
      if (declared !== undefined) return incomplete(declared)
      const text = rendered.text === undefined
        ? {}
        : { text: withLeftOut(rendered.text, leftOutHeading, kept, (line) => line) }
      return { _tag: "Complete", rendered: { ...rendered, markdown, ...text } }
    },
    catch: (error) => new UnreadableContent({ reason: error instanceof Error ? error.message : String(error) })
  })
  // The left-out text goes into two Formats, which can take a page's
  // Formats past what one result holds, as a render counts them.
  if (decided._tag === "Complete" && formatsLengthOf(decided.rendered) > maxFormatsLength) {
    const passed = rendered.text === undefined ||
        formatsLengthOf({ ...decided.rendered, text: rendered.text }) > maxFormatsLength
      ? "markdown"
      : "text"
    return yield* new FormatsTooLong({ passed, maxLength: maxFormatsLength })
  }
  return decided
})
