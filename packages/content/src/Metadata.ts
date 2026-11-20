// SPDX-License-Identifier: AGPL-3.0-only
import type { PageMetadata } from "@xrio/contract"
import { collapseWhiteSpace, isWebUrl, titlesOf } from "./Parsing.ts"

const nonEmpty = (text: string | null | undefined): string | undefined => {
  const collapsed = collapseWhiteSpace(text ?? "")
  return collapsed === "" ? undefined : collapsed
}

/** The content of the first `<meta>` named `key`, by `name` or, as OpenGraph writes it, by `property`. */
const metaContent = (document: Document, key: string): string | undefined => {
  for (const meta of document.querySelectorAll("meta[content]")) {
    const names = [meta.getAttribute("name"), meta.getAttribute("property"), meta.getAttribute("http-equiv")]
    if (!names.some((name) => name?.trim().toLowerCase() === key)) continue
    const content = nonEmpty(meta.getAttribute("content"))
    if (content !== undefined) return content
  }
  return undefined
}

const canonicalUrlOf = (document: Document, base: URL): string | undefined => {
  for (const link of document.querySelectorAll("link[rel][href]")) {
    const relations = (link.getAttribute("rel") ?? "").toLowerCase().split(/\s+/)
    if (!relations.includes("canonical")) continue
    const url = URL.parse((link.getAttribute("href") ?? "").trim(), base)
    if (url !== null && isWebUrl(url)) return url.href
  }
  return undefined
}

/**
 * Facts about a page taken from its markup: its title (from `<title>`, else
 * OpenGraph), description, language and canonical URL. A fact the markup does
 * not state is left out. The title is the first `titlesOf` finds; the other
 * values are read wherever the page puts them, in its `<head>` or its body.
 */
export const metadataOf = (document: Document, base: URL): PageMetadata => {
  const title = nonEmpty(titlesOf(document)[0]?.textContent) ?? metaContent(document, "og:title")
  const description = metaContent(document, "description") ?? metaContent(document, "og:description")
  const language = nonEmpty(document.documentElement.getAttribute("lang")) ??
    metaContent(document, "content-language")
  const canonicalUrl = canonicalUrlOf(document, base)
  return {
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(language === undefined ? {} : { language }),
    ...(canonicalUrl === undefined ? {} : { canonicalUrl })
  }
}
