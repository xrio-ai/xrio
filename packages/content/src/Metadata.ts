// SPDX-License-Identifier: AGPL-3.0-only
import { Option, Schema } from "effect"
import type { PageMetadata } from "xrio-contract"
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

// The schema.org types of a page whose content is one work of its own, an
// article, a question with its answers, a forum's post or a person's profile,
// as its linked data names them.
const ownContentTypes: ReadonlySet<string> = new Set([
  "AnalysisNewsArticle",
  "Article",
  "BlogPosting",
  "DiscussionForumPosting",
  "LiveBlogPosting",
  "NewsArticle",
  "OpinionNewsArticle",
  "ProfilePage",
  "QAPage",
  "Report",
  "ReportageNewsArticle",
  "ScholarlyArticle",
  "TechArticle"
])

const parseJson = Option.liftThrowable((text: string): unknown => JSON.parse(text))

/** What a node of a page's linked data says of its kind, and the nodes it holds that may say what the page is. */
const LinkedNode = Schema.Struct({
  "@type": Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.Unknown)])),
  "@graph": Schema.optionalKey(Schema.Unknown),
  mainEntity: Schema.optionalKey(Schema.Unknown)
})

const linkedNodeOf = Schema.decodeUnknownOption(LinkedNode)

/**
 * The schema.org types a linked-data value names: its `@type`, a name or a
 * list of them, and those of the values its `@graph` and `mainEntity` hold,
 * where a page puts its own beside its site's and its breadcrumbs'.
 */
const linkedTypesOf = (value: unknown): ReadonlyArray<string> => {
  if (Array.isArray(value)) return value.flatMap(linkedTypesOf)
  return Option.match(linkedNodeOf(value), {
    onNone: () => [],
    onSome: ({ "@type": type, "@graph": graph, mainEntity }) => [
      ...(typeof type === "string" ? [type] : (type ?? []).filter((each) => typeof each === "string")),
      ...linkedTypesOf(graph),
      ...linkedTypesOf(mainEntity)
    ]
  })
}

/**
 * Whether a page's markup says its content is one work of its own, not a
 * list of others: OpenGraph's `og:type` of `article`, or a schema.org type of
 * `ownContentTypes` in its linked data (`application/ld+json`). Read before
 * cleaning, which takes out the scripts that hold the linked data; a script
 * that holds no JSON says nothing.
 */
export const declaresOwnContent = (document: Document): boolean =>
  metaContent(document, "og:type")?.toLowerCase() === "article" ||
  [...document.querySelectorAll("script")].some((script) =>
    (script.getAttribute("type") ?? "").trim().toLowerCase() === "application/ld+json" &&
    Option.match(parseJson(script.textContent ?? ""), {
      onNone: () => false,
      onSome: (data) => linkedTypesOf(data).some((type) => ownContentTypes.has(type))
    })
  )
