// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import * as Content from "../src/Content.ts"

const pageUrl = "https://example.com/board"

const subjects = ["The northern harbor", "A quiet inlet", "The old lighthouse", "Every fishing crew", "The tide gauge"]
const verbs = ["records", "watches", "follows", "measures", "outlasts", "greets", "counts"]
const objects = [
  "the spring tides of the bay",
  "storms rolling in from the west",
  "the boats returning before dusk",
  "seabirds circling the breakwater",
  "long shadows falling on the pier",
  "salt drying on the folded nets"
]

/**
 * Made-up prose, `count` sentences of about 90 characters each, no two
 * alike, numbered from `from` so that two runs of it can differ.
 */
const sentences = (count: number, from = 0): Array<string> =>
  Array.from({ length: count }, (_, index) => {
    const n = from + index
    return `${subjects[n % subjects.length]} ${verbs[n % verbs.length]} ${objects[n % objects.length]}, ` +
      `as entry ${n + 1} of the keepers' log tells it.`
  })

/** `count` sentences, from `from`, as paragraphs of three. */
const paragraphs = (count: number, from = 0): string => {
  const all = sentences(count, from)
  const grouped: Array<string> = []
  for (let index = 0; index < all.length; index += 3) grouped.push(`<p>${all.slice(index, index + 3).join(" ")}</p>`)
  return grouped.join("\n")
}

/** A page titled `title`, with `body` inside its `<body>`, between a small menu and a footer. */
const pageOf = (title: string, body: string): string =>
  `<!DOCTYPE html><html><head><title>${title}</title></head><body>
<header><nav><a href="/">Home</a> <a href="/about">About</a></nav></header>
${body}
<footer><a href="/terms">Terms</a></footer>
</body></html>`

/** An article of `count` sentences under the heading `title`. */
const article = (title: string, count: number, from = 0): string =>
  `<main><article><h1>${title}</h1>\n${paragraphs(count, from)}</article></main>`

/** A feed of `posts` posts of five sentences each, as `<article>`s in a `<section>`, with `after` after the last. */
const feed = (posts: number, { before = "", after = "" }: { readonly before?: string; readonly after?: string } = {}) =>
  `<main><h1>Harbor board</h1><section class="feed">${before}${
    Array.from({ length: posts }, (_, index) => `<article class="post">${paragraphs(5, index * 5)}</article>`).join("")
  }${after}</section></main>`

/** The page read as `http` Mode reads it, in Markdown, text and metadata, and its completeness. */
const read = (html: string, url = pageUrl) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    const rendered = yield* content.render(
      { html, url },
      { formats: ["markdown", "text", "metadata"], fullPage: false, mode: "http" }
    )
    const { markdown, metadata } = rendered
    assert.isDefined(markdown)
    assert.isDefined(metadata)
    const completeness = yield* Content.completenessOf({ html, url }, { ...rendered, markdown, metadata })
    return { rendered, completeness }
  }).pipe(Effect.provide(Content.layer))

/** Why the page's read is incomplete, or `complete`. */
const verdictOf = (html: string, url = pageUrl) =>
  Effect.map(read(html, url), ({ completeness }) => completeness._tag === "Complete" ? "complete" : completeness.reason)

const leftOutHeading = "The page's other text"

describe("Content.completenessOf", () => {
  it.effect("finds an article of its title's words, long enough and whole, complete", () =>
    Effect.gen(function*() {
      const html = pageOf("Harbor tides and the keepers", article("Harbor tides and the keepers", 30))
      const { completeness, rendered } = yield* read(html)
      assert.strictEqual(completeness._tag, "Complete")
      if (completeness._tag !== "Complete") return
      // Nothing of the page's prose was left out, so the read is returned as it was rendered.
      assert.deepStrictEqual(completeness.rendered, rendered)
    }))

  it.effect("finds a page that shows too few of its title's words incomplete", () =>
    Effect.gen(function*() {
      const html = pageOf("Quarterly lighthouse keepers gathering minutes", article("Notes", 30))
      assert.strictEqual(yield* verdictOf(html), "titleMissing")
    }))

  it.effect("passes a title with no word of three letters or more", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* verdictOf(pageOf("A to Z", article("Notes", 30))), "complete")
    }))

  it.effect("finds a page under the bar too short, the title put on top not counted", () =>
    Effect.gen(function*() {
      const short = pageOf("Harbor tides", article("Harbor tides", 12))
      const { rendered } = yield* read(short)
      assert.isTrue((rendered.markdown ?? "").startsWith("# Harbor tides"))
      assert.strictEqual(yield* verdictOf(short), "tooShort")
    }))

  it.effect("counts the drawn text the main content left out toward the bar, and returns it after the read", () =>
    Effect.gen(function*() {
      const story = article("Harbor tides", 16)
      const aside = `<aside class="related">${paragraphs(9, 100)}</aside>`
      assert.strictEqual(yield* verdictOf(pageOf("Harbor tides", story)), "tooShort")
      const html = pageOf("Harbor tides", `${story}${aside}`)
      const { completeness, rendered } = yield* read(html)
      assert.strictEqual(completeness._tag, "Complete")
      if (completeness._tag !== "Complete") return
      const leftOut = sentences(9, 100)
      const markdown = rendered.markdown ?? ""
      for (const sentence of leftOut) assert.notInclude(markdown, sentence)
      assert.isTrue(completeness.rendered.markdown?.startsWith(`${markdown}\n\n## ${leftOutHeading}\n\n- `))
      assert.isTrue(completeness.rendered.text?.startsWith(`${rendered.text}\n\n${leftOutHeading}\n\n`))
      // Each text node of the aside is one paragraph of three sentences, on a line of its own.
      assert.include(completeness.rendered.markdown, `\n- ${leftOut.slice(0, 3).join(" ")}\n`)
      assert.include(completeness.rendered.text, `\n${leftOut.slice(0, 3).join(" ")}\n`)
      // The menu's and footer's single words are not prose.
      assert.notInclude(completeness.rendered.text?.slice((rendered.text ?? "").length), "Terms")
    }))

  it.effect("finds a page whose Markdown holds text left for its scripts to fill incomplete", () =>
    Effect.gen(function*() {
      for (const marker of ["{{ visitor.name }}", "${visitor}", "&lt;% greeting %&gt;"]) {
        const html = pageOf("Harbor tides", article("Harbor tides", 30).replace("<p>", `<p>Welcome back ${marker}. `))
        assert.strictEqual(yield* verdictOf(html), "unfilledTemplate", marker)
      }
    }))

  it.effect("finds a main content that is a sliver of what the page draws incomplete", () =>
    Effect.gen(function*() {
      // A short notice shown, and the page's content kept hidden until a script shows it.
      const html = pageOf("Harbor tides", `${article("Harbor tides", 8)}<div hidden>${paragraphs(30, 200)}</div>`)
      assert.strictEqual(yield* verdictOf(html), "mainContentSliver")
    }))

  it.effect("finds a listing that names its next page to load after its last item incomplete", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* verdictOf(pageOf("Harbor board", feed(5))), "complete")
      for (
        const after of [
          `<feed-more slot="load-after" src="/board/more?after=5"></feed-more>`,
          `<div class="more"><feed-more data-url="/board/more?after=5"></feed-more></div>`,
          `<div hx-get="/board/page/2" hx-trigger="revealed"></div>`,
          `<feed-more src="https://api.example.com/board/more"></feed-more>`
        ]
      ) {
        assert.strictEqual(yield* verdictOf(pageOf("Harbor board", feed(5, { after }))), "continuationDeclared", after)
      }
    }))

  it.effect("finds a listing that ends in empty placeholder items incomplete", () =>
    Effect.gen(function*() {
      const after = `<article class="post"><div class="skeleton-line"></div></article>`.repeat(2) +
        `<article class="post is-placeholder"></article>`
      assert.strictEqual(yield* verdictOf(pageOf("Harbor board", feed(5, { after }))), "placeholderItems")
      const one = `<article class="post skeleton"></article>`
      assert.strictEqual(yield* verdictOf(pageOf("Harbor board", feed(5, { after: one }))), "complete")
    }))

  it.effect("reads nothing of the same elements before a listing or outside one", () =>
    Effect.gen(function*() {
      const menu = `<nav><site-menu src="/menu/main">Menu</site-menu></nav>`
      const before = `<feed-more src="/board/newer"></feed-more>` +
        `<article class="post skeleton"></article>`.repeat(3)
      const dialog = `<login-dialog src="/account/login"></login-dialog>`
      const html = pageOf("Harbor board", `${menu}${feed(5, { before })}${dialog}`)
      assert.strictEqual(yield* verdictOf(html), "complete")
    }))

  it.effect("reads nothing of a URL that is the page's own, a static file or another site's", () =>
    Effect.gen(function*() {
      for (
        const after of [
          `<variant-picker data-url="/board"></variant-picker>`,
          `<variant-picker data-url="/board/?variant=2"></variant-picker>`,
          `<variant-picker data-url="#reviews"></variant-picker>`,
          `<lazy-media data-src="/media/next.webp"></lazy-media>`,
          `<feed-more src="https://other-example.net/board/more"></feed-more>`,
          `<feed-more src="javascript:void(0)"></feed-more>`,
          // Not a custom element, nor one with `hx-get`: an image's own source.
          `<img src="/board/more">`
        ]
      ) {
        assert.strictEqual(yield* verdictOf(pageOf("Harbor board", feed(5, { after }))), "complete", after)
      }
    }))

  it.effect("leaves the read it is given as it was, and adds nothing to a render", () =>
    Effect.gen(function*() {
      const html = pageOf("Harbor tides", `${article("Harbor tides", 16)}<aside>${paragraphs(9, 100)}</aside>`)
      const content = yield* Content.Content
      const rendered = yield* content.render(
        { html, url: pageUrl },
        { formats: ["markdown", "text", "metadata", "links"], fullPage: false, mode: "http" }
      )
      assert.notInclude(rendered.markdown, leftOutHeading)
      assert.notInclude(rendered.text, leftOutHeading)
      const given = { ...rendered, markdown: rendered.markdown ?? "", metadata: rendered.metadata ?? {} }
      const before = structuredClone(given)
      const completeness = yield* Content.completenessOf({ html, url: pageUrl }, given)
      assert.deepStrictEqual(given, before)
      assert.strictEqual(completeness._tag, "Complete")
      if (completeness._tag !== "Complete") return
      // Only Markdown and text take the left-out text.
      const { markdown: _markdown, text: _text, ...others } = completeness.rendered
      const { markdown: _givenMarkdown, text: _givenText, ...givenOthers } = given
      assert.deepStrictEqual(others, givenOthers)
    }).pipe(Effect.provide(Content.layer)))

  it.effect("fails for a URL that is not an absolute http or https URL", () =>
    Effect.gen(function*() {
      const exit = yield* Effect.exit(
        Content.completenessOf({ html: "<p>x</p>", url: "file:///board" }, { markdown: "x", metadata: {} })
      )
      assert.isTrue(Exit.isFailure(exit))
    }))
})

/** Markup that stresses a parser: unclosed and misplaced tags, custom elements, placeholders and text. */
const Soup = Schema.Array(
  Schema.Literals([
    "<p>",
    "</p>",
    "<div>",
    "</div>",
    "<ul>",
    "<li>",
    "</ul>",
    "<table>",
    "<tr>",
    "<td>",
    "</table>",
    "<template>",
    "</template>",
    "<noscript>",
    "</noscript>",
    "<svg>",
    "</svg>",
    "<feed-more src=\"/more\">",
    "<feed-more src=\"/board\">",
    "</feed-more>",
    "<li class=\"skeleton\">",
    "<div hx-get=\"/next\">",
    "<title>",
    "</title>",
    "Harbor tides follow the moon over the bay.",
    "word",
    "{{ name }}",
    "\n",
    "&amp;",
    "<",
    "\u0000"
  ])
)

describe("Content.completenessOf, for any markup", () => {
  it.effect.prop(
    "decides every page it can parse, and returns a complete read's Formats with text added after them alone",
    [Schema.Array(Soup).check(Schema.isMaxLength(6))],
    ([parts]) =>
      Effect.gen(function*() {
        const html = parts.map((part) => part.join("")).join("<article>")
        const exit = yield* Effect.exit(read(html))
        if (Exit.isFailure(exit)) {
          // Only a page past Content's bounds, which its render meets first, fails.
          return
        }
        const { completeness, rendered } = exit.value
        if (completeness._tag === "Incomplete") return
        assert.isTrue(completeness.rendered.markdown?.startsWith(rendered.markdown ?? ""), JSON.stringify(html))
        assert.isTrue(completeness.rendered.text?.startsWith(rendered.text ?? ""), JSON.stringify(html))
        assert.deepStrictEqual(completeness.rendered.metadata, rendered.metadata)
      })
  )

  it.effect.prop(
    "finds a continuation declared only after a listing's last item",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 8 })),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 }))
    ],
    ([posts, at]) =>
      Effect.gen(function*() {
        const place = Math.min(at, posts)
        const items = Array.from(
          { length: posts },
          (_, index) => `<article class="post">${paragraphs(5, index * 5)}</article>`
        )
        items.splice(place, 0, `<feed-more src="/board/more"></feed-more>`)
        const html = pageOf("Harbor board", `<main><section>${items.join("")}</section></main>`)
        assert.strictEqual(yield* verdictOf(html), place === posts ? "continuationDeclared" : "complete", `${place}`)
      })
  )
})
