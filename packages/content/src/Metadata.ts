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

/** What a node of a page's linked data says of its kind, its address and the page, and the nodes it holds or names. */
const LinkedNode = Schema.Struct({
  "@type": Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.Unknown)])),
  "@id": Schema.optionalKey(Schema.Unknown),
  url: Schema.optionalKey(Schema.Unknown),
  "@graph": Schema.optionalKey(Schema.Unknown),
  mainEntity: Schema.optionalKey(Schema.Unknown),
  mainEntityOfPage: Schema.optionalKey(Schema.Unknown)
})

type LinkedNode = typeof LinkedNode.Type

const linkedNodeOf = Schema.decodeUnknownOption(LinkedNode)

/** A page's address as compared with another's: without its query and fragment, nor a slash that ends its path. */
const pageAddressOf = (url: URL): string => `${url.origin}${url.pathname.replace(/\/$/, "")}`

/** The web address `value` names, resolved against `page`: a string, or a node's `@id` or `url`; undefined for none. */
const addressIn = (value: unknown, page: URL): URL | undefined => {
  const named = typeof value === "string"
    ? value
    : Option.match(linkedNodeOf(value), {
      onNone: () => undefined,
      onSome: (node) => [node["@id"], node.url].find((each) => typeof each === "string")
    })
  const url = typeof named === "string" ? URL.parse(named, page) : null
  return url !== null && isWebUrl(url) ? url : undefined
}

/** Every node of a linked-data value: the value, each value of a list, and the nodes each one's `@graph` holds. */
const linkedNodesOf = (value: unknown): ReadonlyArray<LinkedNode> =>
  Array.isArray(value) ? value.flatMap(linkedNodesOf) : Option.match(linkedNodeOf(value), {
    onNone: () => [],
    onSome: (node) => [node, ...linkedNodesOf(node["@graph"])]
  })

/** The schema.org types a node names, in short (`schemaTypeOf`). */
const typesOf = (node: LinkedNode): ReadonlyArray<string> => {
  const type = node["@type"]
  return (typeof type === "string" ? [type] : (type ?? []).filter((each) => typeof each === "string"))
    .map(schemaTypeOf)
}

/**
 * Whether a node of a page's linked data speaks of the page at `page`
 * itself: its `mainEntityOfPage` is the page (`pageAddressOf`); or its `url`
 * is; or, naming none, its `@id` is the page's with no fragment; or it
 * names no address at all. An `@id` with a fragment names a thing of its
 * own on the page, as a featured story, which says nothing of the page but
 * as the page's main entity.
 */
const isPageNode = (node: LinkedNode, page: URL): boolean => {
  const isPage = (url: URL | undefined): boolean => url !== undefined && pageAddressOf(url) === pageAddressOf(page)
  if (isPage(addressIn(node.mainEntityOfPage, page))) return true
  if (node.url !== undefined) return isPage(addressIn(node.url, page))
  if (node["@id"] === undefined) return true
  const id = addressIn(node["@id"], page)
  return id !== undefined && id.hash === "" && isPage(id)
}

/**
 * The schema.org types a page's linked data, its `nodes`, gives the page at
 * `page` (`isPageNode`) and its main entity, written in the page's node or
 * named there by its `@id` (`mainEntity`). A node that speaks of another
 * page, as a story a section's front lists, says nothing of this one.
 */
const pageTypesOf = (nodes: ReadonlyArray<LinkedNode>, page: URL): ReadonlyArray<string> => {
  const byId = new Map<string, LinkedNode>()
  for (const node of nodes) {
    const id = addressIn(node["@id"], page)
    if (typeof node["@id"] === "string" && id !== undefined && !byId.has(id.href)) byId.set(id.href, node)
  }
  const mainEntitiesOf = (value: unknown): ReadonlyArray<LinkedNode> =>
    Array.isArray(value) ? value.flatMap(mainEntitiesOf) : Option.match(linkedNodeOf(value), {
      onNone: () => [],
      onSome: (node) => {
        const named = node["@type"] === undefined ? byId.get(addressIn(node["@id"], page)?.href ?? "") : undefined
        return [named ?? node]
      }
    })
  return nodes.filter((node) => isPageNode(node, page))
    .flatMap((node) => [...typesOf(node), ...mainEntitiesOf(node.mainEntity).flatMap(typesOf)])
}

/** The schema.org types an item of a page's microdata names in its `itemtype`, in short (`schemaTypeOf`). */
const itemTypesOf = (item: Element): ReadonlyArray<string> =>
  (item.getAttribute("itemtype") ?? "").split(/\s+/).filter((type) => type !== "").map(schemaTypeOf)

/**
 * The items of a page's microdata that may say what the page is: its
 * outermost items, and each one's main entity, an item inside it whose
 * `itemprop` is `mainEntity`; an item inside another is otherwise a part of
 * it, as a comment of a post.
 */
const pageItemsOf = (document: Document): ReadonlyArray<Element> => {
  const items = [...document.querySelectorAll("[itemscope]")]
  const outermost = new Set(items.filter((item) => item.parentElement?.closest("[itemscope]") === null))
  const mainEntities = items.filter((item) =>
    (item.getAttribute("itemprop") ?? "").split(/\s+/).includes("mainEntity") &&
    outermost.has(item.parentElement?.closest("[itemscope]") ?? item)
  )
  return [...outermost, ...mainEntities]
}

/**
 * Whether a page's markup says its content is one work of its own, not a
 * list of others: an article, a question with its answers, a forum's post
 * or a person's profile (`ownContentTypes`), by OpenGraph's `og:type`, by a
 * type its linked data (`application/ld+json`) gives the page at `page` or
 * its main entity (`pageTypesOf`), or by the type of the one item of its
 * microdata of such a type that may say what the page is (`pageItemsOf`),
 * as a thread's, whatever its footer's items say; and no type its linked
 * data or those items give the page says it lists others' works
 * (`listingTypes`). Read before cleaning, which takes out the scripts that
 * hold the linked data; a script that holds no JSON says nothing.
 */
export const declaresOwnContent = (document: Document, page: URL): boolean => {
  const nodes = [...document.querySelectorAll("script")]
    .filter((script) => (script.getAttribute("type") ?? "").trim().toLowerCase() === "application/ld+json")
    .flatMap((script) =>
      Option.match(parseJson(script.textContent ?? ""), {
        onNone: () => [],
        onSome: linkedNodesOf
      })
    )
  const linked = pageTypesOf(nodes, page)
  const items = pageItemsOf(document).map(itemTypesOf)
  if ([...linked, ...items.flat()].some((type) => listingTypes.has(type))) return false
  return ownContentOpenGraphTypes.has(metaContent(document, "og:type")?.toLowerCase() ?? "") ||
    linked.some((type) => ownContentTypes.has(type)) ||
    items.filter((types) => types.some((type) => ownContentTypes.has(type))).length === 1
}
