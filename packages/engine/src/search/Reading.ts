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

/**
 * The query a results page's correction notice names, from the first link
 * `selector` selects, to the corrected query's own results page: that
 * link's `q`, its runs of white space made one and its ends trimmed, read
 * from the link, not the notice's words, so that a page in any language is
 * read alike. `undefined` when the page has no such link, or it carries no
 * query.
 */
export const correctedQueryOf = (document: Document, selector: string, pageUrl: URL): string | undefined => {
  const link = linkOf(document.querySelector(selector))
  const target = link === undefined ? null : URL.parse(link, pageUrl)
  const query = target?.searchParams.get("q")?.replace(/\s+/g, " ").trim()
  return query === undefined || query === "" ? undefined : query
}
