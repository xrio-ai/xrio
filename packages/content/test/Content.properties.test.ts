// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Arbitrary, Effect, Exit, Schema } from "effect"
import { parseHTML } from "linkedom"
import { ResolvedMode } from "xrio-contract"
import * as Content from "../src/Content.ts"
import { declaredContentOf } from "../src/Metadata.ts"

// Pages no browser drew, which these tests give Content directly.
const noBrowser = { _tag: "NoBrowser" } as const

const allFormats = ["markdown", "html", "rawHtml", "text", "links", "metadata"] as const

const render = (html: string, fullPage: boolean, mode: ResolvedMode) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    return yield* content.render({ html, url: "https://example.com/dir/page" }, {
      formats: allFormats,
      fullPage,
      mode
    })
  }).pipe(Effect.provide(Content.layer))

const inspect = (html: string) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    return (yield* Effect.scoped(content.inspect({ html, url: "https://example.com/dir/page" }, { mode: "headless" })))
      .signals
  }).pipe(Effect.provide(Content.layer))

/** The page inspected as read in `mode`, then rendered from that inspection, in every Format. */
const inspectThenRender = (html: string, fullPage: boolean, mode: ResolvedMode) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    return yield* Effect.scoped(Effect.gen(function*() {
      const page = yield* content.inspect({ html, url: "https://example.com/dir/page" }, { mode })
      return (yield* page.render({ formats: allFormats, fullPage }, noBrowser)).rendered
    }))
  }).pipe(Effect.provide(Content.layer))

/** Markup that stresses a parser: unclosed and misplaced tags, shadow roots, comments, odd characters. */
const TagSoup = Schema.Array(
  Schema.Literals([
    "<p>",
    "</p>",
    "<div>",
    "</div>",
    "<table>",
    "<tr>",
    "<td>",
    "</table>",
    "<template shadowrootmode=\"open\">",
    "<template shadowrootmode=\"closed\">",
    "</template>",
    "<slot>",
    "<slot name=\"a\">",
    "</slot>",
    "<span slot=\"a\">",
    "<a href=\"x\">",
    "</a>",
    "<script>",
    "</script>",
    "<noscript>",
    "</noscript>",
    "<frameset>",
    "</frameset>",
    "<frame src=\"f.html\">",
    "<img src=\"i.png\">",
    "<pre>",
    "</pre>",
    "<br>",
    "<base href=\"//other.example/\">",
    "<h1>",
    "</h1>",
    "text",
    " ",
    "\n",
    "&amp;",
    "&lt;",
    "<!--",
    "-->",
    "<",
    ">",
    "\"",
    "\u0000"
  ])
).pipe(Arbitrary.schema, Arbitrary.map((parts) => parts.join("")))

const escapeAttribute = (value: string) => value.replaceAll("&", "&amp;").replaceAll("\"", "&quot;")

/** Link targets of every kind a page writes: relative, protocol-relative, fragments, other schemes, padded. */
const Href = Schema.Union([
  Schema.String,
  Schema.Literals([
    "/a",
    "b/c",
    "../up",
    "#x",
    "?q=1",
    "//cdn.example/y",
    "javascript:alert(1)",
    "mailto:team@example.com",
    "https://example.org/z#part",
    "HTTPS://EXAMPLE.ORG/z",
    "data:text/plain,hi",
    "  /padded  ",
    "https://example.org:443/default-port"
  ])
])

// Words a page shows, and words only scripts, styles, the no-script fallback
// and templates hold; the two never share a letter sequence. The no-script
// fallback shows its words only where no script ran, in `http` Mode.
const Word = Schema.Literals(["apple", "bridge", "candle", "dragon", "engine", "forest", "garden", "harbor"])
// Text long enough for Readability to score what holds it, so that it finds
// main content in a page and builds it of the page's own elements.
const Sentence = Schema.Literal("Islands, inlets and jetties line the quiet northern coast.")
const Secret = Schema.Literals(["qqsecretone", "qqsecrettwo"])
const Hidden = Schema.TaggedStruct("Hidden", {
  container: Schema.Literals(["script", "style", "noscript", "template"]),
  secret: Secret
})
const Tag = Schema.Literals([
  "div",
  "p",
  "span",
  "em",
  "strong",
  "a",
  "ul",
  "li",
  "h2",
  "section",
  "blockquote",
  "pre",
  "table",
  "tr",
  "td"
])

interface Element {
  readonly _tag: "Element"
  readonly tag: typeof Tag.Type
  readonly children: ReadonlyArray<Child>
}
/**
 * A table laid out as a page's content, as older sites lay out a forum thread
 * or a whole page: rows of data or header cells, in a row group or with the
 * parser's own `<tbody>`. The elements above make one only rarely, and
 * Readability can take one whole as the main content.
 */
interface Table {
  readonly _tag: "Table"
  readonly rowGroup: typeof RowGroup.Type
  readonly rows: ReadonlyArray<ReadonlyArray<Cell>>
}
interface Cell {
  readonly tag: typeof CellTag.Type
  readonly children: ReadonlyArray<Child>
}
const RowGroup = Schema.Literals(["none", "thead", "tbody", "tfoot"])
const CellTag = Schema.Literals(["td", "th"])
type Child = typeof Word.Type | typeof Sentence.Type | typeof Hidden.Type | Element | Table

const Children = Schema.Array(Schema.suspend((): Schema.Codec<Child> => ChildSchema)).check(Schema.isMaxLength(4))
const ElementSchema: Schema.Codec<Element> = Schema.TaggedStruct("Element", { tag: Tag, children: Children })
const oneToThree = [Schema.isMinLength(1), Schema.isMaxLength(3)] as const
const CellSchema: Schema.Codec<Cell> = Schema.Struct({ tag: CellTag, children: Children })
const TableSchema: Schema.Codec<Table> = Schema.TaggedStruct("Table", {
  rowGroup: RowGroup,
  rows: Schema.Array(Schema.Array(CellSchema).check(...oneToThree)).check(...oneToThree)
})
const ChildSchema: Schema.Codec<Child> = Schema.Union([Word, Sentence, Hidden, ElementSchema, TableSchema])

const markupOf = (child: Child): string => {
  if (typeof child === "string") return ` ${child} `
  if (child._tag === "Hidden") return `<${child.container}>${child.secret}</${child.container}>`
  if (child._tag === "Table") {
    const cellOf = (cell: Cell) => `<${cell.tag}>${cell.children.map(markupOf).join("")}</${cell.tag}>`
    const rows = child.rows.map((cells) => `<tr>${cells.map(cellOf).join("")}</tr>`).join("")
    const group = child.rowGroup
    return group === "none" ? `<table>${rows}</table>` : `<table><${group}>${rows}</${group}></table>`
  }
  return `<${child.tag}>${child.children.map(markupOf).join("")}</${child.tag}>`
}

/** What a child holds: an element's children, or a table's cells' children. */
const childrenOf = (child: Element | Table): ReadonlyArray<Child> =>
  child._tag === "Table" ? child.rows.flat().flatMap((cell) => cell.children) : child.children

const shownIn = (mode: ResolvedMode, hidden: typeof Hidden.Type): boolean =>
  hidden.container === "noscript" && mode === "http"

/** The words `child` shows when read in `mode`, or with `shown` false, those it holds but does not show. */
const wordsOf = (child: Child, mode: ResolvedMode, shown: boolean): Array<string> => {
  if (typeof child === "string") return shown ? [child] : []
  if (child._tag === "Hidden") return shownIn(mode, child) === shown ? [child.secret] : []
  return childrenOf(child).flatMap((grandchild) => wordsOf(grandchild, mode, shown))
}

describe("Content.render, for any markup", () => {
  it.effect.prop(
    "never fails to render or inspect, whatever the markup",
    [TagSoup, Schema.String, Schema.Array(ChildSchema).check(Schema.isMaxLength(6)), ResolvedMode],
    ([soup, text, page, mode]) =>
      Effect.gen(function*() {
        // Two lone low surrogates in a row, which a parser can take for one
        // code point past the last, are in every run, not left to chance.
        // Tag soup rarely holds text Readability scores, so a page built of
        // elements, with such text, is where it finds main content to read.
        for (const html of [soup, text, `${soup}\udc00\udc00${text}`, page.map(markupOf).join("")]) {
          for (const fullPage of [false, true]) {
            assert.isTrue(Exit.isSuccess(yield* Effect.exit(render(html, fullPage, mode))), JSON.stringify(html))
          }
          assert.isTrue(Exit.isSuccess(yield* Effect.exit(inspect(html))), JSON.stringify(html))
        }
      })
  )

  it.effect.prop(
    "renders an inspected page as it renders the page on its own, whatever the markup, in every Mode",
    [TagSoup, Schema.Boolean, ResolvedMode],
    ([soup, fullPage, mode]) =>
      Effect.gen(function*() {
        assert.deepStrictEqual(
          yield* inspectThenRender(soup, fullPage, mode),
          yield* render(soup, fullPage, mode),
          JSON.stringify(soup)
        )
      })
  )

  it.effect.prop(
    "lists only absolute http and https links, without fragments, each once",
    [Schema.Array(Href)],
    ([hrefs]) =>
      Effect.gen(function*() {
        const html = hrefs.map((href) => `<a href="${escapeAttribute(href)}">link</a>`).join("")
        const { links = [] } = yield* render(html, true, "headless")
        assert.strictEqual(new Set(links).size, links.length, JSON.stringify(links))
        for (const link of links) {
          const url = URL.parse(link)
          assert.isNotNull(url, link)
          assert.include(["http:", "https:"], url?.protocol, link)
          assert.strictEqual(url?.hash, "", link)
          assert.strictEqual(url?.href, link)
        }
      })
  )

  it.effect.prop(
    "keeps every word a page shows in its Mode, and none it holds without showing, in its head or body",
    [
      Schema.Array(ChildSchema).check(Schema.isMaxLength(3)),
      Schema.Array(ChildSchema).check(Schema.isMaxLength(6)),
      ResolvedMode
    ],
    ([head, body, mode]) =>
      Effect.gen(function*() {
        // What the head cannot hold ends it and goes into the body, as a browser shows it.
        const html = `<!DOCTYPE html><html><head>${head.map(markupOf).join("")}</head><body>${
          body.map(markupOf).join("")
        }</body></html>`
        const { markdown = "", text = "", html: cleaned = "" } = yield* render(html, true, mode)
        const children = [...head, ...body]
        const shown = new Set(children.flatMap((child) => wordsOf(child, mode, true)))
        const unshown = children.flatMap((child) => wordsOf(child, mode, false)).filter((word) => !shown.has(word))
        for (const output of [markdown, text, cleaned]) {
          for (const word of shown) assert.include(output, word, `${mode}: ${html}`)
          for (const word of unshown) assert.notInclude(output, word, `${mode}: ${html}`)
        }
      })
  )
})

// Types a page's linked data gives nodes that say nothing of whether the page is one work of its own.
const OtherType = Schema.Literals(["WebSite", "Organization", "BreadcrumbList", "ImageObject", "Person", "ItemList"])

// Types that say a page is one work of its own.
const OwnType = Schema.Literals([
  "Article",
  "NewsArticle",
  "BlogPosting",
  "DiscussionForumPosting",
  "QAPage",
  "ProfilePage"
])

// The types of a web page itself among `OwnType`: a node of one speaks of the page whatever its `@id`'s fragment.
const ownPageTypes: ReadonlySet<string> = new Set(["QAPage", "ProfilePage"])

/**
 * Where a page's linked data puts the node of its own type: alone, in a list, in a `@graph`, as its page's
 * `mainEntity`, in the `@graph` and named by its `@id` as its page's `mainEntity`, or so named with its address in
 * a node of the same `@id` before the one that gives its type, as a graph can give a thing in parts.
 */
const Placement = Schema.Literals(["alone", "list", "graph", "mainEntity", "mainEntityNamed", "mainEntitySplit"])

/**
 * The address the node of its own type names: none; the page's `url`; a fragment of the page as its `@id`, a
 * thing of its own on the page; the page's `url` with a query of its own, another page's where a query names
 * pages; another page's `url`; a fragment as its `@id`
 * with the page as its `mainEntityOfPage`; the page's `url` with a fragment that names another view of it, as
 * hash routing writes one; or the page's address relative to its base.
 */
const Address = Schema.Literals(["none", "page", "fragment", "query", "elsewhere", "ofPage", "route", "relative"])

const declaredUrl = "https://example.com/dir/page"

/** A page whose linked data is `data`, one script for each, read as a document. */
const linkedDataPage = (data: ReadonlyArray<unknown>) =>
  parseHTML(
    `<!doctype html><html><head>${
      data.map((each) => `<script type="application/ld+json">${JSON.stringify(each)}</script>`).join("")
    }</head><body><p>Text</p></body></html>`
  ).document

describe("Content's reading of what a page declares itself", () => {
  it.effect.prop(
    "takes a page for one work of its own where its linked data gives it, or its main entity, such a type, and no collection's",
    [
      Schema.Array(OtherType).check(Schema.isMaxLength(4)),
      OwnType,
      Schema.Boolean,
      Placement,
      Address,
      Schema.Boolean,
      Schema.Boolean,
      Schema.Boolean,
      Schema.Boolean
    ],
    ([others, own, fullName, placement, address, collection, atRoot, pageByFragment, tracked]) =>
      Effect.sync(() => {
        // The page's own address, with a query a link to it added, as a campaign's, or none.
        const pageUrl = tracked ? `${declaredUrl}?utm_source=feed` : declaredUrl
        // The page's base: its own address, or its site's root, as a `<base href="/">` makes it.
        const base = atRoot ? "https://example.com/" : declaredUrl
        const at = address === "page"
          ? { url: declaredUrl }
          : address === "fragment"
          ? { "@id": `${declaredUrl}#main` }
          : address === "query"
          ? { url: `${declaredUrl}?from=feed` }
          : address === "elsewhere"
          ? { url: "https://example.com/dir/other" }
          : address === "ofPage"
          ? { "@id": `${declaredUrl}#main`, mainEntityOfPage: { "@id": declaredUrl } }
          : address === "route"
          ? { url: `${declaredUrl}#/story` }
          : address === "relative"
          ? { url: atRoot ? "dir/page" : "page" }
          : {}
        const named = placement === "mainEntityNamed" || placement === "mainEntitySplit"
          ? { "@id": "https://example.com/dir/thread#post" }
          : {}
        const ownType = fullName ? `https://schema.org/${own}` : own
        const node = { "@type": ownType, ...at, ...named }
        const otherNodes = others.map((type) => ({ "@type": type }))
        const nodes = collection ? [{ "@type": "CollectionPage" }, ...otherNodes] : otherNodes
        // The page's own node, by its address, or by its `@id` with a fragment, which a web page's type allows.
        const pageNode = pageByFragment ? { "@type": "WebPage", "@id": `${declaredUrl}#webpage` } : {
          "@type": "WebPage",
          url: declaredUrl
        }
        const data = placement === "alone"
          ? [node, ...nodes]
          : placement === "list"
          ? [[...nodes, node]]
          : placement === "graph"
          ? [{ "@context": "https://schema.org", "@graph": [...nodes, node] }]
          : placement === "mainEntity"
          ? [{ "@graph": [...nodes, { ...pageNode, mainEntity: node }] }]
          : placement === "mainEntityNamed"
          ? [{ "@graph": [...nodes, { ...pageNode, mainEntity: { "@id": named["@id"] } }, node] }]
          : [{
            "@graph": [
              ...nodes,
              { ...pageNode, mainEntity: { "@id": named["@id"] } },
              { ...at, ...named },
              { "@type": ownType, ...named }
            ]
          }]
        const ownPage = placement === "mainEntity" || placement === "mainEntityNamed" ||
          placement === "mainEntitySplit" || address === "none" || address === "page" || address === "ofPage" ||
          address === "relative" || address === "fragment" && ownPageTypes.has(own)
        assert.deepStrictEqual(
          declaredContentOf(linkedDataPage(data), new URL(pageUrl), new URL(base)),
          { ownWork: ownPage, listing: collection },
          JSON.stringify(data)
        )
      })
  )

  it.effect.prop(
    "never fails on what a script of linked data holds, JSON or not",
    [Schema.String],
    ([text]) =>
      Effect.sync(() => {
        const { document } = parseHTML(
          `<!doctype html><html><head><script type="application/ld+json">${text}</script></head><body></body></html>`
        )
        const { ownWork, listing } = declaredContentOf(document, new URL(declaredUrl), new URL(declaredUrl))
        assert.isBoolean(ownWork)
        assert.isBoolean(listing)
      })
  )
})
