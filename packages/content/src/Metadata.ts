// SPDX-License-Identifier: AGPL-3.0-only
import { Option, Schema } from "effect"
import type { PageMetadata } from "xrio-contract"
import { collapseWhiteSpace, isWebUrl, routeFragment, titlesOf } from "./Parsing.ts"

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

// The schema.org types of a web page itself, `WebPage` and its kinds: a node
// of one speaks of the page it is on, whatever the fragment of its `@id`.
const pageTypes: ReadonlySet<string> = new Set([
  "AboutPage",
  "CheckoutPage",
  "CollectionPage",
  "ContactPage",
  "FAQPage",
  "ImageGallery",
  "ItemPage",
  "MediaGallery",
  "MedicalWebPage",
  "ProfilePage",
  "QAPage",
  "RealEstateListing",
  "SearchResultsPage",
  "VideoGallery",
  "WebPage"
])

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

/**
 * A page's address as compared with another's: without its query, nor a
 * slash that ends its path, nor a fragment but one that names another view
 * of the page (`routeFragment`), as a story's at `#/featured-story`.
 */
const pageAddressOf = (url: URL): string =>
  `${url.origin}${url.pathname.replace(/\/$/, "")}${routeFragment.test(url.hash) ? url.hash : ""}`

/**
 * Whether `url` names the page at `page` (`pageAddressOf`): with no query,
 * whatever the page's, as a canonical address beside a campaign's
 * parameters; with one, only the page's own, as a catalog's
 * `?category=garden` is not its story's `?story=10`.
 */
const namesPage = (url: URL | undefined, page: URL): boolean =>
  url !== undefined && pageAddressOf(url) === pageAddressOf(page) && (url.search === "" || url.search === page.search)

/**
 * The web address `value` names, resolved against `base`, the address the
 * page's own links are read against: a string, or a node's `@id` or `url`;
 * undefined for none.
 */
const addressIn = (value: unknown, base: URL): URL | undefined => {
  const named = typeof value === "string"
    ? value
    : Option.match(linkedNodeOf(value), {
      onNone: () => undefined,
      onSome: (node) => [node["@id"], node.url].find((each) => typeof each === "string")
    })
  const url = typeof named === "string" ? URL.parse(named, base) : null
  return url !== null && isWebUrl(url) ? url : undefined
}

/** Every node of a linked-data value: the value, each value of a list, and the nodes each one's `@graph` holds. */
const linkedNodesOf = (value: unknown): ReadonlyArray<LinkedNode> =>
  Array.isArray(value) ? value.flatMap(linkedNodesOf) : Option.match(linkedNodeOf(value), {
    onNone: () => [],
    onSome: (node) => [node, ...linkedNodesOf(node["@graph"])]
  })

/** The `@type` a node names, as a list, its values in the form written. */
const writtenTypesOf = (node: LinkedNode): ReadonlyArray<unknown> => {
  const type = node["@type"]
  return type === undefined ? [] : typeof type === "string" ? [type] : type
}

/** The schema.org types a node names, in short (`schemaTypeOf`). */
const typesOf = (node: LinkedNode): ReadonlyArray<string> =>
  writtenTypesOf(node).filter((each) => typeof each === "string").map(schemaTypeOf)

/** One node of what `one` and `other` say of one thing: the types of both, and what else `one` says before `other`. */
const joined = (one: LinkedNode, other: LinkedNode): LinkedNode => ({
  ...other,
  ...one,
  "@type": [...writtenTypesOf(one), ...writtenTypesOf(other)]
})

/**
 * A page's linked-data `nodes` with the nodes of one `@id`, resolved against
 * `base`, read together as one (`joined`), as a graph can give a thing's
 * address in one node and its type in another, and each such node by that
 * `@id`.
 */
const identifiedNodesOf = (nodes: ReadonlyArray<LinkedNode>, base: URL) => {
  const byId = new Map<string, LinkedNode>()
  const unidentified: Array<LinkedNode> = []
  for (const node of nodes) {
    const id = typeof node["@id"] === "string" ? addressIn(node["@id"], base)?.href : undefined
    if (id === undefined) {
      unidentified.push(node)
      continue
    }
    const held = byId.get(id)
    byId.set(id, held === undefined ? node : joined(held, node))
  }
  return { nodes: [...unidentified, ...byId.values()], byId }
}

/**
 * Whether a node of a page's linked data speaks of the page at `page`
 * itself, its addresses read against `base`: its `mainEntityOfPage` is the
 * page (`namesPage`); or its `url` is; or, naming none, its `@id` is
 * the page's with no fragment, or with any for a node of a web page's type
 * (`pageTypes`); or it names no address at all. Another `@id` with a
 * fragment names a thing of its own on the page, as a featured story, which
 * says nothing of the page but as the page's main entity.
 */
const isPageNode = (node: LinkedNode, page: URL, base: URL): boolean => {
  const isPage = (url: URL | undefined): boolean => namesPage(url, page)
  if (isPage(addressIn(node.mainEntityOfPage, base))) return true
  if (node.url !== undefined) return isPage(addressIn(node.url, base))
  if (node["@id"] === undefined) return true
  const id = addressIn(node["@id"], base)
  return isPage(id) && (id?.hash === "" || typesOf(node).some((type) => pageTypes.has(type)))
}

/**
 * The schema.org types a page's linked data, its `nodes`, gives the page at
 * `page` (`isPageNode`) and its main entity, written in the page's node or
 * named there by its `@id` (`mainEntity`), the nodes of one `@id` read
 * together (`identifiedNodesOf`) and addresses against `base`. A node that
 * speaks of another page, as a story a section's front lists, says nothing
 * of this one.
 */
const pageTypesOf = (written: ReadonlyArray<LinkedNode>, page: URL, base: URL): ReadonlyArray<string> => {
  const { nodes, byId } = identifiedNodesOf(written, base)
  const mainEntitiesOf = (value: unknown): ReadonlyArray<LinkedNode> =>
    Array.isArray(value) ? value.flatMap(mainEntitiesOf) : Option.match(linkedNodeOf(value), {
      onNone: () => [],
      onSome: (node) => {
        const named = byId.get(addressIn(node["@id"], base)?.href ?? "")
        return [named === undefined ? node : joined(node, named)]
      }
    })
  return nodes.flatMap((node) =>
    isPageNode(node, page, base) ? typesOf(node).concat(mainEntitiesOf(node.mainEntity).flatMap(typesOf)) : []
  )
}

/** The schema.org types an item of a page's microdata names in its `itemtype`, in short (`schemaTypeOf`). */
const itemTypesOf = (item: Element): ReadonlyArray<string> =>
  (item.getAttribute("itemtype") ?? "").split(/\s+/).filter((type) => type !== "").map(schemaTypeOf)

// The parts of a page beside its content, by their elements and roles: a
// related box, a menu, a footer.
const besideContent = "aside, nav, footer, [role=complementary], [role=navigation], [role=contentinfo]"

/** The item of a page's microdata that holds `item`, or undefined for an outermost one, `<html>` included. */
const itemAbove = (item: Element): Element | undefined => item.parentElement?.closest("[itemscope]") ?? undefined

/**
 * The items of a page's microdata that may say what the page is, outside
 * the parts beside its content (`besideContent`), as a related thread's
 * teaser, a sidebar's product or a story a footer recommends: where its
 * outermost items name main entities, each an item inside one whose
 * `itemprop` is `mainEntity`, those items and the main entities they name,
 * which say it together (`named`), as a question's page and its question;
 * otherwise its outermost items. An item inside another is otherwise a part
 * of it, as a comment of a post; one with no item above it is outermost,
 * the page's root `<html>` included.
 */
const pageItemsOf = (document: Document): { readonly items: ReadonlyArray<Element>; readonly named: boolean } => {
  const items = [...document.querySelectorAll("[itemscope]")].filter((item) => item.closest(besideContent) === null)
  const outermost = new Set(items.filter((item) => itemAbove(item) === undefined))
  const mainEntities = items.filter((item) =>
    (item.getAttribute("itemprop") ?? "").split(/\s+/).includes("mainEntity") && outermost.has(itemAbove(item) ?? item)
  )
  if (mainEntities.length === 0) return { items: [...outermost], named: false }
  const naming = mainEntities.flatMap((item) => itemAbove(item) ?? [])
  return { items: [...new Set([...naming, ...mainEntities])], named: true }
}

/**
 * What a page's markup declares its content to be (`declaredContentOf`): one
 * work of its own, as an article, a question with its answers, a forum's
 * post or a person's profile (`ownWork`); a list of others' works, as a
 * section's front or a search's results (`listing`); both, as an article
 * that also calls itself a collection; or neither.
 */
export interface DeclaredContent {
  readonly ownWork: boolean
  readonly listing: boolean
}

/** A page whose markup declares nothing of its content (`DeclaredContent`). */
export const nothingDeclared: DeclaredContent = { ownWork: false, listing: false }

/**
 * What a page's markup declares its content to be (`DeclaredContent`): a
 * list of others' works where a type its linked data
 * (`application/ld+json`) gives the page at `page` or its main entity
 * (`pageTypesOf`), its addresses read against `base`, or one of its
 * microdata's items that may say what the page is (`pageItemsOf`), says so
 * (`listingTypes`); one work of its own (`ownContentTypes`) where OpenGraph's
 * `og:type`, such a type of its linked data, or its microdata says so: the
 * type of one of those items where they name main entities, or else of the
 * one of them of such a type; each whatever the other says. Read before
 * cleaning, which takes out the scripts that hold the linked data; a script
 * that holds no JSON says nothing.
 */
export const declaredContentOf = (document: Document, page: URL, base: URL): DeclaredContent => {
  const nodes = [...document.querySelectorAll("script")]
    .filter((script) => (script.getAttribute("type") ?? "").trim().toLowerCase() === "application/ld+json")
    .flatMap((script) =>
      Option.match(parseJson(script.textContent ?? ""), {
        onNone: () => [],
        onSome: linkedNodesOf
      })
    )
  const linked = pageTypesOf(nodes, page, base)
  const { items, named } = pageItemsOf(document)
  const itemTypes = items.map(itemTypesOf)
  const listing = [...linked, ...itemTypes.flat()].some((type) => listingTypes.has(type))
  const owned = itemTypes.filter((types) => types.some((type) => ownContentTypes.has(type))).length
  const ownWork = ownContentOpenGraphTypes.has(metaContent(document, "og:type")?.toLowerCase() ?? "") ||
    linked.some((type) => ownContentTypes.has(type)) || (named ? owned > 0 : owned === 1)
  return { ownWork, listing }
}
