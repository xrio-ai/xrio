// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Arbitrary, Effect, Exit, Schema } from "effect"
import * as Content from "../src/Content.ts"

const allFormats = ["markdown", "html", "rawHtml", "text", "links", "metadata"] as const

const render = (html: string, fullPage: boolean) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    return yield* content.render({ html, url: "https://example.com/dir/page" }, { formats: allFormats, fullPage })
  }).pipe(Effect.provide(Content.layer))

const inspect = (html: string) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    return yield* content.inspect({ html, url: "https://example.com/dir/page" })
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
// and templates hold; the two never share a letter sequence.
const Word = Schema.Literals(["apple", "bridge", "candle", "dragon", "engine", "forest", "garden", "harbor"])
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
type Child = typeof Word.Type | typeof Hidden.Type | Element

const ElementSchema: Schema.Codec<Element> = Schema.TaggedStruct("Element", {
  tag: Tag,
  children: Schema.Array(Schema.suspend((): Schema.Codec<Child> => ChildSchema)).check(Schema.isMaxLength(4))
})
const ChildSchema: Schema.Codec<Child> = Schema.Union([Word, Hidden, ElementSchema])

const markupOf = (child: Child): string => {
  if (typeof child === "string") return ` ${child} `
  if (child._tag === "Hidden") return `<${child.container}>${child.secret}</${child.container}>`
  return `<${child.tag}>${child.children.map(markupOf).join("")}</${child.tag}>`
}

const wordsOf = (child: Child): Array<string> => {
  if (typeof child === "string") return [child]
  if (child._tag === "Hidden") return []
  return child.children.flatMap(wordsOf)
}

describe("Content.render, for any markup", () => {
  it.effect.prop(
    "never fails to render or inspect, whatever the markup",
    [TagSoup, Schema.String, Schema.Boolean],
    ([soup, text, fullPage]) =>
      Effect.gen(function*() {
        for (const html of [soup, text]) {
          assert.isTrue(Exit.isSuccess(yield* Effect.exit(render(html, fullPage))), JSON.stringify(html))
          assert.isTrue(Exit.isSuccess(yield* Effect.exit(inspect(html))), JSON.stringify(html))
        }
      })
  )

  it.effect.prop(
    "lists only absolute http and https links, without fragments, each once",
    [Schema.Array(Href)],
    ([hrefs]) =>
      Effect.gen(function*() {
        const html = hrefs.map((href) => `<a href="${escapeAttribute(href)}">link</a>`).join("")
        const { links = [] } = yield* render(html, true)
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
    "keeps every word a page shows, and none that scripts, styles or templates hold",
    [Schema.Array(ChildSchema).check(Schema.isMaxLength(6))],
    ([children]) =>
      Effect.gen(function*() {
        const html = `<!DOCTYPE html><html><body>${children.map(markupOf).join("")}</body></html>`
        const { markdown = "", text = "" } = yield* render(html, true)
        for (const output of [markdown, text]) {
          for (const word of children.flatMap(wordsOf)) assert.include(output, word, html)
          assert.notInclude(output, "qqsecret", html)
        }
      })
  )
})
