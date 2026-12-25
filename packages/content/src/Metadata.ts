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
// article, a question with its answers, a forum's post or a person's profile.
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

// The schema.org types of a page that lists others' works, as a section's
// front or a search's results.
const listingTypes: ReadonlySet<string> = new Set(["CollectionPage", "SearchResultsPage"])

// OpenGraph's types of a page whose content is one work of its own.
const ownContentOpenGraphTypes: ReadonlySet<string> = new Set(["article", "profile"])

/** A schema.org type as named in short, `Article` for `https://schema.org/Article` as for `Article`. */
const schemaTypeOf = (type: string): string => type.trim().replace(/^https?:\/\/schema\.org\//i, "")

const parseJson = Option.liftThrowable((text: string): unknown => JSON.parse(text))

/** What a node of a page's linked data says of its kind and address, and the nodes it holds that may say what the page is. */
const LinkedNode = Schema.Struct({
  "@type": Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.Unknown)])),
  "@id": Schema.optionalKey(Schema.Unknown),
  url: Schema.optionalKey(Schema.Unknown),
  "@graph": Schema.optionalKey(Schema.Unknown),
  mainEntity: Schema.optionalKey(Schema.Unknown)
})

const linkedNodeOf = Schema.decodeUnknownOption(LinkedNode)

/** A page's address as compared with another's: without its query and fragment, nor a slash that ends its path. */
const pageAddressOf = (url: URL): string => `${url.origin}${url.pathname.replace(/\/$/, "")}`

/**
 * The schema.org types the nodes of a linked-data value that speak of the
 * page at `page` name: a node with no address of its own, or whose `url` or
 * `@id` is the page's (`pageAddressOf`), the values its `@graph` holds, and
 * the page's main entity, its `mainEntity`, wherever it says it is. A node
 * that names another address, as a story a section's front lists, says
 * nothing of the page.
 */
const pageTypesOf = (value: unknown, page: URL, mainEntity = false): ReadonlyArray<string> => {
  if (Array.isArray(value)) return value.flatMap((each) => pageTypesOf(each, page, mainEntity))
  return Option.match(linkedNodeOf(value), {
    onNone: () => [],
    onSome: (node) => {
      const addresses = [node["@id"], node.url].filter((address) => typeof address === "string")
      const elsewhere = addresses.some((address) => {
        const url = URL.parse(address, page)
        return url !== null && isWebUrl(url) && pageAddressOf(url) !== pageAddressOf(page)
      })
      const type = node["@type"]
      const types = typeof type === "string" ? [type] : (type ?? []).filter((each) => typeof each === "string")
      return [
        ...(mainEntity || !elsewhere ? types.map(schemaTypeOf) : []),
        ...pageTypesOf(node["@graph"], page),
        ...(mainEntity || !elsewhere ? pageTypesOf(node.mainEntity, page, true) : [])
      ]
    }
  })
}

/**
 * The schema.org types of the outermost items of a page's microdata, each
 * item's `itemtype` a list of them: an item inside another is a part of it,
 * as a comment of a post.
 */
const microdataTypesOf = (document: Document): ReadonlyArray<ReadonlyArray<string>> =>
  [...document.querySelectorAll("[itemscope]")]
    .filter((item) => item.parentElement?.closest("[itemscope]") === null)
    .map((item) => (item.getAttribute("itemtype") ?? "").split(/\s+/).filter((type) => type !== "").map(schemaTypeOf))

/**
 * Whether a page's markup says its content is one work of its own, not a
 * list of others: an article, a question with its answers, a forum's post
 * or a person's profile (`ownContentTypes`), by OpenGraph's `og:type`, by a
 * type its linked data (`application/ld+json`) gives the page at `page` or
 * its main entity (`pageTypesOf`), or by the type of its microdata's one
 * outermost item, where it has one; and no type its linked data or
 * microdata gives the page says it lists others' works (`listingTypes`).
 * Read before cleaning, which takes out the scripts that hold the linked
 * data; a script that holds no JSON says nothing.
 */
export const declaresOwnContent = (document: Document, page: URL): boolean => {
  const linked = [...document.querySelectorAll("script")]
    .filter((script) => (script.getAttribute("type") ?? "").trim().toLowerCase() === "application/ld+json")
    .flatMap((script) =>
      Option.match(parseJson(script.textContent ?? ""), {
        onNone: () => [],
        onSome: (data) => pageTypesOf(data, page)
      })
    )
  const microdata = microdataTypesOf(document)
  const types = [...linked, ...microdata.flat()]
  if (types.some((type) => listingTypes.has(type))) return false
  const [onlyItem, ...others] = microdata
  return ownContentOpenGraphTypes.has(metaContent(document, "og:type")?.toLowerCase() ?? "") ||
    linked.some((type) => ownContentTypes.has(type)) ||
    (others.length === 0 && (onlyItem ?? []).some((type) => ownContentTypes.has(type)))
}
