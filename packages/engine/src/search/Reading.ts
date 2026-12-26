// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio-ai/content"
import { Result } from "effect"
import type { FetchedPage, PageQuery, PageReading, SearchBackend } from "./SearchBackend.ts"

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
  /** The notice's links that offer the query asked alone, as the engine writes it, among them. */
  readonly offers: string
}

/** The query a link to a results page names: its `q`, its runs of white space made one and its ends trimmed. */
const linkedQuery = (element: Element, pageUrl: URL): string | undefined => {
  const link = linkOf(element)
  const query = (link === undefined ? null : URL.parse(link, pageUrl))?.searchParams.get("q")?.replace(/\s+/g, " ")
    .trim()
  return query === undefined || query === "" ? undefined : query
}

/**
 * A query as an offer to search it alone compares: without the marks a
 * search engine writes to keep a word as it is, `+` and quotes, normalized,
 * with its runs of white space made one.
 */
const unmarked = (query: string) =>
  query.normalize("NFKC").toLowerCase().replaceAll(/[+"\u201c\u201d]/gu, " ").replace(/\s+/g, " ").trim()

/**
 * The query a results page's correction notice (`notice`) says its results
 * are for, read from the notice's link to it, not the notice's words, so
 * that a page in any language is read alike: only when the notice also
 * offers the query asked alone, `query`, by a link of its own that names it,
 * as the engine writes it with its marks for a word kept as it is. That
 * offer is what tells a notice of results shown for another spelling from a
 * suggestion to try one, and ties it to the query asked: a notice beside
 * another query's results offers that query, not this one. As measured on
 * the daily search check's results pages, every notice that named a
 * correction offered the query asked so. `undefined` otherwise.
 */
export const correctedQueryOf = (
  document: Document,
  notice: CorrectionNotice,
  pageUrl: URL,
  query: string
): string | undefined => {
  const link = document.querySelector(notice.corrected)
  if (link === null) return undefined
  const offered = [...document.querySelectorAll(notice.offers)].some((offer) => {
    const named = offer === link ? undefined : linkedQuery(offer, pageUrl)
    return named !== undefined && unmarked(named) === unmarked(query)
  })
  return offered ? linkedQuery(link, pageUrl) : undefined
}
