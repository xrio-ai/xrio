// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio-ai/content"
import { Result } from "effect"
import type { FetchedPage, PageQuery, PageReading, SearchBackend } from "./SearchBackend.ts"
import { sameQuery } from "./Topic.ts"

/**
 * A backend's `read`, which parses a results page's HTML and reads it with
 * `readDocument`, given the page and its query: parsed with scripting on for
 * a page a browser built, as that browser showed it, and off for one read as
 * the server sent it.
 */
export const readHtmlWith =
  (readDocument: (document: Document, page: FetchedPage, query: PageQuery) => PageReading): SearchBackend["read"] =>
  (page: FetchedPage, query: PageQuery) =>
    Result.map(
      Content.parseDocument(page.html, { scripting: page.scripting }),
      (document) => readDocument(document, page, query)
    )

/**
 * The text `element` shows, its runs of white space made one space and its
 * ends trimmed, leaving out the elements within it that `leaveOut` selects;
 * `undefined` when there is no element or no text, so that a part of a
 * result the page does not show is absent rather than empty.
 */
export const textOf = (element: Element | null | undefined, leaveOut?: string): string | undefined => {
  if (element === null || element === undefined) return undefined
  const text = (leaveOut === undefined ? element.textContent ?? "" : textWithout(element, leaveOut))
    .replace(/\s+/g, " ")
    .trim()
  return text === "" ? undefined : text
}

// The DOM's node types, which a parsed page's nodes carry as numbers.
const elementNode = 1
const textNode = 3

const isElement = (node: Node): node is Element => node.nodeType === elementNode

/**
 * The text of `node` and what it holds, but for the elements `leaveOut`
 * selects: read in place, so that the page stays whole for the parts read
 * after this one.
 */
const textWithout = (node: Node, leaveOut: string): string => {
  if (isElement(node) && node.matches(leaveOut)) return ""
  if (node.nodeType === textNode) return node.textContent ?? ""
  return [...node.childNodes].map((child) => textWithout(child, leaveOut)).join("")
}

/** The texts of the elements `selector` selects in `document`, each once, in the page's order. */
export const textsOf = (document: Document, selector: string) => [
  ...new Set([...document.querySelectorAll(selector)].flatMap((element) => textOf(element) ?? []))
]

/** The `href` of `element`, as the page wrote it, or `undefined` when it has none. */
export const linkOf = (element: Element | null | undefined): string | undefined => {
  const href = element?.getAttribute("href")
  return href === null || href === undefined || href.trim() === "" ? undefined : href.trim()
}

/** Where a backend's results page says it shows results for a corrected spelling of the query. */
export interface CorrectionNotice {
  /** The notice's link to the corrected query's results: the first the selector selects. */
  readonly corrected: string
  /** The notice: the closest element around that link that the selector selects. */
  readonly notice: string
  /** The links within the notice that offer the query asked alone, as the engine writes it, among them. */
  readonly offers: string
  /** The page's search box, whose `value` is the query it answered, where it has one. */
  readonly box?: string
}

/** The query a link to a results page names: its `q`, its runs of white space made one and its ends trimmed. */
const linkedQuery = (element: Element, pageUrl: URL): string | undefined => {
  const link = linkOf(element)
  const query = (link === undefined ? null : URL.parse(link, pageUrl))?.searchParams.get("q")?.replace(/\s+/g, " ")
    .trim()
  return query === undefined || query === "" ? undefined : query
}

/** The words of `query`, as white space parts them, normalized. */
const spaced = (query: string) => query.normalize("NFKC").toLowerCase().split(/\s+/u).filter((word) => word !== "")

/**
 * Whether `offered`, the query a notice offers to search alone, is `query`:
 * word for word, each word the same, or the same with a mark a search engine
 * writes to keep a word as it is, a `+` before it or quotes around it. A
 * mark is taken off a whole word alone, so that `Notepad++` is never
 * `Notepad`, nor `C++` `C`.
 */
const offers = (offered: string, query: string) => {
  const words = spaced(query)
  const marked = spaced(offered)
  return words.length > 0 && words.length === marked.length && marked.every((word, index) => {
    const own = words[index]
    return word === own || word === `+${own}` || /^["\u201c].*["\u201d]$/u.test(word) && word.slice(1, -1) === own
  })
}

/**
 * The query a results page's correction notice (`notice`) says its results
 * are for, read from the notice's link to it, not the notice's words, so
 * that a page in any language is read alike: only when the notice also
 * offers the query asked alone, `query`, by a link of its own within it that names it,
 * as the engine writes it with its marks for a word kept as it is
 * (`offers`), and the page's search box, where it has one, shows the query
 * asked. That offer is what tells a notice of results shown for another
 * spelling from a suggestion to try one, and ties it to the query asked: a
 * notice beside another query's results offers that query, not this one. As
 * measured on the daily search check's results pages, every notice that
 * named a correction offered the query asked so, and every such page with a
 * search box showed it there. `undefined` otherwise.
 */
export const correctedQueryOf = (
  document: Document,
  notice: CorrectionNotice,
  pageUrl: URL,
  query: string
): string | undefined => {
  const link = document.querySelector(notice.corrected)
  // The offer is read in the correction's own notice alone, so that a link of
  // another part of the page never stands for it.
  const own = link?.closest(notice.notice)
  if (link === null || own === null || own === undefined) return undefined
  const box = notice.box === undefined ? undefined : document.querySelector(notice.box)?.getAttribute("value")
  if (box !== undefined && box !== null && !sameQuery(query, box)) return undefined
  const offered = [...own.querySelectorAll(notice.offers)].some((offer) => {
    const named = offer === link ? undefined : linkedQuery(offer, pageUrl)
    return named !== undefined && offers(named, query)
  })
  return offered ? linkedQuery(link, pageUrl) : undefined
}
