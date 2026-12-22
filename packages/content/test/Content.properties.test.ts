// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Arbitrary, Effect, Exit, Schema } from "effect"
import { ResolvedMode } from "xrio-contract"
import * as Content from "../src/Content.ts"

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
