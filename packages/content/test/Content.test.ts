// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Logger, References, Schema, Tracer } from "effect"
import { parseHTML } from "linkedom"
import { vi } from "vitest"
import { type Format, maxFormatsLength, maxPageDepth, maxPageElements, type ResolvedMode } from "xrio-contract"
import * as Content from "../src/Content.ts"
import type { DrawnPage } from "../src/Drawn.ts"
import { mainContentOf } from "../src/MainContent.ts"
import { renderPage } from "../src/Reading.ts"
import { drawnAs } from "./DrawnPages.ts"
import * as Pages from "./Pages.ts"
import { spansOf } from "./Spans.ts"

const pageUrl = "https://example.com/blog/tides"

/**
 * Renders a page with the Content service that runs in this process, as read
 * in `headless` Mode unless `mode` says otherwise.
 */
const render = (
  html: string,
  formats: ReadonlyArray<Format>,
  options: {
    readonly url?: string
    readonly fullPage?: boolean
    readonly mode?: ResolvedMode
    readonly drawn?: DrawnPage | "unknown"
  } = {}
) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    return yield* content.render(
      { html, url: options.url ?? pageUrl },
      {
        formats,
        fullPage: options.fullPage ?? false,
        mode: options.mode ?? "headless",
        ...(options.drawn === undefined ? {} : { drawn: options.drawn })
      }
    )
  }).pipe(Effect.provide(Content.layer))

/**
 * Inspects a page at `url` in `headless` Mode and renders its Markdown and
 * text, as `drawing` says a browser drew it.
 */
const inspectedAs = (html: string, drawing: Content.Drawing, url = pageUrl) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    const inspected = yield* content.inspect({ html, url }, { mode: "headless" })
    return (yield* inspected.render({ formats: ["markdown", "text"], fullPage: false }, drawing)).rendered
  }).pipe(Effect.scoped, Effect.provide(Content.layer))

/** A browser that says it drew `drawn` of the page. */
const browserGiving = (drawn: DrawnPage | undefined): Content.Drawing => ({
  _tag: "Browser",
  drawn: Effect.succeed(drawn),
  msLeft: Effect.succeed(60_000)
})

/**
 * `Pages.eventBesideItsHeader`, whose header also holds a notice its
 * stylesheet hides by a class, a reminder hidden by `aria-hidden` and an
 * offer hidden by an inline style, beside the promotion its `hidden`
 * attribute hides.
 */
const eventWithHeldNotice = Pages.eventBesideItsHeader(Pages.seatMapNote)
  .replace("</title></head>", "</title><style>.held-notice { display: none }</style></head>")
  .replace(
    "<span hidden>Promo code inside</span>",
    `<ul><li class="held-notice">Sold out</li></ul><span hidden>Promo code inside</span>` +
      `<span aria-hidden="true">Members save more</span><span style="display: none">Gift cards here</span>`
  )

/** `eventWithHeldNotice` made up to `elements` elements with empty ones beside its heading's region. */
const eventWithHeldNoticeOf = (elements: number) => {
  const own = parseHTML(eventWithHeldNotice).document.querySelectorAll("*").length
  return eventWithHeldNotice.replace("</body>", `<div>${"<i></i>".repeat(elements - own - 1)}</div></body>`)
}

/** Measures what a page shows, read in `mode`, with the Content service that runs in this process. */
const inspect = (html: string, mode: ResolvedMode = "headless") =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    return (yield* Effect.scoped(content.inspect({ html, url: pageUrl }, { mode }))).signals
  }).pipe(Effect.provide(Content.layer))

// Refused at the bound of `characters`: the page's own length, or,
// for a page with shadow roots, that of the page written out once
// they are in place, which is parsed again and passes the bound.
const refusedIn = (html: string, mode: ResolvedMode, characters = html.length) =>
  Effect.gen(function*() {
    const expected = new Content.PageTooManyElements({ characters, maxElements: maxPageElements(characters) })
    const inspected = yield* Effect.flip(inspect(html, mode))
    const rendered = yield* Effect.flip(render(html, ["text"], { mode, fullPage: true }))
    assert.deepStrictEqual(inspected, expected, `${mode} inspection`)
    assert.deepStrictEqual(rendered, expected, `${mode} render`)
  })

// What surrounds the article: navigation, a cookie banner, a sidebar, a
// footer, the no-script message, scripts and an editor's comment.
const furniture = [
  "Home",
  "Archive",
  "cookies",
  "Related",
  "Copyright",
  "JavaScript",
  "script text",
  "editor's note",
  "javascript:",
  "data:"
]

describe("Content.render, the main content", () => {
  it.effect("turns an article into Markdown under its own heading, without the site around it", () =>
    Effect.gen(function*() {
      const { markdown = "" } = yield* render(Pages.article, ["markdown"])
      assert.isTrue(markdown.startsWith("# How tides work\n\nThe Moon pulls on the oceans."), markdown.slice(0, 80))
      for (
        const expected of [
          "[the Moon's orbit](https://example.com/moon#orbit)",
          "- Spring tides come at new and full moon.\n- Neap tides come at the quarters.",
          "| Bay of Fundy | 16 m |",
          "```\nheight = mean + amplitude * cos(phase)\n  indented line\n```",
          "![A tide chart](https://example.com/images/tide.png)",
          "Local geography shapes every tide."
        ]
      ) {
        assert.include(markdown, expected)
      }
      for (const unwanted of furniture) assert.notInclude(markdown, unwanted)
    }))

  it.effect("keeps an article's own headline on top when it is not the page's title", () =>
    Effect.gen(function*() {
      const { markdown = "", text = "" } = yield* render(Pages.headlineUnlikeTitle, ["markdown", "text"])
      assert.isTrue(markdown.startsWith("# Notes from the shore\n\nThe tide came in slowly"), markdown.slice(0, 80))
      assert.isTrue(text.startsWith("Notes from the shore\n\nThe tide came in slowly"), text.slice(0, 80))
      assert.notInclude(markdown, "Field notes")
    }))

  it.effect("puts back the headline Readability took out, even when the article has another top heading", () =>
    Effect.gen(function*() {
      const page = Pages.articleWith("How tides work", "<h1>How tides work</h1><p>One.</p><h1>Second section</h1>")
      const { markdown = "" } = yield* render(page, ["markdown"])
      assert.isTrue(markdown.startsWith("# How tides work\n\n"), markdown.slice(0, 80))
      assert.include(markdown, "# Second section")
    }))

  it.effect("keeps a section heading that shares its text with a heading elsewhere on the page as it is", () =>
    Effect.gen(function*() {
      const page = Pages.articleWith("Field notes", "<h2>Overview</h2>").replace(
        "<nav>",
        "<aside><h1>Overview</h1></aside><nav>"
      )
      const { markdown = "" } = yield* render(page, ["markdown"])
      assert.include(markdown, "## Overview")
      assert.notMatch(markdown, /^# Overview$/m)
    }))

  it.effect("shows a title as written, not as Markdown formatting", () =>
    Effect.gen(function*() {
      const { markdown = "" } = yield* render(Pages.articleWith("[Breaking] *Tides* rise", ""), ["markdown"])
      assert.isTrue(markdown.startsWith("# \\[Breaking\\] \\*Tides\\* rise\n\n"), markdown.slice(0, 80))
    }))

  it.effect("gives lazily loaded images their real, absolute URL", () =>
    Effect.gen(function*() {
      const image = `<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="images/real.jpg" alt="Chart">`
      for (const fullPage of [false, true]) {
        const { markdown = "" } = yield* render(Pages.articleWith("Field notes", image), ["markdown"], { fullPage })
        assert.include(markdown, "![Chart](https://example.com/blog/images/real.jpg)", `fullPage: ${fullPage}`)
      }
    }))

  it.effect("recovers an image from its no-script copy in the main content", () =>
    Effect.gen(function*() {
      const image =
        `<img src="placeholder.gif" class="lazy"><noscript><img src="images/full.jpg" alt="Full"></noscript>`
      const { markdown = "" } = yield* render(Pages.articleWith("Field notes", image), ["markdown"])
      assert.include(markdown, "![Full](https://example.com/blog/images/full.jpg)")
    }))

  it.effect("keeps escaped markup in a <textarea> from becoming elements when Readability tries again", () =>
    Effect.gen(function*() {
      // Too short for Readability's first try, so it reads the page again.
      const textarea = `<textarea>&lt;/textarea&gt;&lt;b&gt;Leak&lt;/b&gt;&lt;title&gt;Second&lt;/title&gt;</textarea>`
      const shadowRoot = `<x-card><template shadowrootmode="open"><slot></slot></template></x-card>`
      for (const extra of ["", shadowRoot]) {
        const page = `<head><title>Notes</title></head><body>${extra}<article><p>The tide came in slowly.</p>` +
          `${textarea}</article><title>&lt;/title&gt;&lt;i&gt;Leak&lt;/i&gt;</title></body>`
        const { markdown = "", text = "" } = yield* render(page, ["markdown", "text"])
        // Readability leaves form fields out of the main content, and a browser shows no title in the page.
        assert.strictEqual(markdown, "# Notes\n\nThe tide came in slowly.", extra)
        assert.strictEqual(text, "Notes\n\nThe tide came in slowly.", extra)
      }
    }))

  it.effect("keeps escaped markup in a <title> inside another element from becoming elements when Readability tries again", () =>
    Effect.gen(function*() {
      // A `<title>` inside another element is not the page's, so it stays in
      // Readability's copy; linkedom would write its text as it is.
      const shadowRoot = `<x-card><template shadowrootmode="open"><slot></slot></template></x-card>`
      for (const extra of ["", shadowRoot]) {
        const page = `<head><title>Notes</title></head><body>${extra}` +
          `<article><p>The tide came in slowly.</p></article><aside><title>&lt;/title&gt;` +
          `&lt;p id="leaked"&gt;Leaked words from escaped title.&lt;/p&gt;</title></aside></body>`
        const { markdown = "", text = "" } = yield* render(page, ["markdown", "text"])
        assert.strictEqual(markdown, "# Notes\n\nThe tide came in slowly.", extra)
        assert.strictEqual(text, "Notes\n\nThe tide came in slowly.", extra)
      }
    }))

  it.effect("shows an image that loads nothing as its alternative text", () =>
    Effect.gen(function*() {
      const { markdown = "", html = "" } = yield* render(`<p>See <img src="" alt="the chart"></p>`, [
        "markdown",
        "html"
      ], {
        fullPage: true
      })
      assert.strictEqual(markdown, "See the chart")
      assert.notInclude(html, pageUrl)
    }))

  it.effect("reads a table that Readability turned into a block as blocks, each cell apart, in every Mode", () =>
    Effect.gen(function*() {
      // Readability turns the thread's table into a `<div>`, leaving its rows
      // outside any table, which the Markdown converter failed on.
      const posts = [
        "marina",
        "Posts: 12",
        "Where can I find this month's tide tables?",
        "harbormaster",
        "Posts: 340",
        "The port office prints them every month."
      ]
      for (const mode of ["http", "headless", "headed"] as const) {
        const { markdown = "", text = "" } = yield* render(Pages.threadInTable, ["markdown", "text"], { mode })
        for (const [output, heading] of [[markdown, "# Tide tables"], [text, "Tide tables"]] as const) {
          const blocks = output.split("\n\n").map((block) => block.split(" The water rises")[0])
          assert.deepStrictEqual(blocks, [heading, ...posts], `${mode}: ${output}`)
        }
      }
    }))

  it.effect("writes a heading inside a list item on a line of its own, in every Mode, and its text as before", () =>
    Effect.gen(function*() {
      // Story cards in the article: a desk's label, a picture, or nothing before each headline, and a byline after it.
      const cards = [
        `<li><div>Harbor</div><h3><a href="/stories/1">Ferries run late again</a></h3>` +
        `<div>By Dana Reed</div></li>`,
        `<li><img src="/pictures/2.jpg" alt="The quay at dawn"><h3><a href="/stories/2">Nets dry on the quay</a></h3>` +
        `<span>By Ola Brandt</span></li>`,
        `<li><h3><a href="/stories/3">A new lighthouse keeper</a></h3>By Kim Sato</li>`
      ]
      const page = Pages.articleWith("Field notes", `<ul>${cards.join("")}</ul>`)
      const markdownCards = [
        "- Harbor\n\n  ### [Ferries run late again](https://example.com/stories/1)\n\n" +
        "  By Dana Reed",
        "- ![The quay at dawn](https://example.com/pictures/2.jpg)\n\n" +
        "  ### [Nets dry on the quay](https://example.com/stories/2)\n\n  By Ola Brandt",
        "- ### [A new lighthouse keeper](https://example.com/stories/3)\n\n  By Kim Sato"
      ]
      const textCards = [
        "Harbor\n\nFerries run late again\n\nBy Dana Reed",
        "Nets dry on the quay\n\nBy Ola Brandt",
        "A new lighthouse keeper\n\nBy Kim Sato"
      ]
      for (const mode of ["http", "headless", "headed"] as const) {
        const { markdown = "", text = "" } = yield* render(page, ["markdown", "text"], { mode })
        assert.include(markdown, markdownCards.join("\n"), `${mode}: ${markdown}`)
        for (const card of textCards) assert.include(text, card, `${mode}: ${text}`)
      }
    }))

  it.effect("keeps a list item's heading, and the links and pictures around it, readable where the item holds more", () =>
    Effect.gen(function*() {
      const map = `<a href="/map"><img src="/pictures/map.jpg" alt="The trail map"></a>`
      const lists = [
        // A quotation with a label, a headline and a byline, and a paragraph after it in the item.
        `<ul><li>Harbor<blockquote><div>From the log</div><h3>Ferries run late again</h3><div>By Dana Reed</div>` +
        `</blockquote><p><a href="/stories/1">Read the log</a></p></li></ul>`,
        // A nested list numbered from 10, right after its parent item's text, with the headline in its first item, and in
        // its second.
        `<ul><li>Evening<ol start="10"><li>Coast<h3>Nets dry on the quay</h3>${map}</li></ol></li></ul>`,
        `<ul><li>Morning<ol start="10"><li>Harbor</li><li>Coast<h3>The tide tables</h3>${map}</li></ol></li></ul>`,
        // After a disclosure, which the writer writes out of the list, a headline with a nested list after it: as the
        // writer gives it, the lines it indents reading as the paragraph's text.
        `<ul><li>Outer<ul><li><details><summary>Weather</summary>Wind after dawn</details><div>Coast</div>` +
        `<h3>A new lighthouse keeper</h3><ul><li>${map}</li></ul></li></ul></li></ul>`,
        // A headline inside a strikethrough with text around it, an empty heading before an address, and a headline
        // after a bold number closed inside the element that holds both.
        `<ul><li><del>Harbor<h3>The old pier</h3>By Kim Sato</del></li>` +
        `<li><h3><br></h3><address>By Ola Brandt</address><a href="/stories/2">Reviews</a></li>` +
        `<li><h3><br></h3><i class="icon"></i><address>By Dana Reed</address><a href="/stories/3">Reviews</a></li>` +
        `<li><button><div><b>01/</b></div><h3>The ferry timetable</h3></button><div>By Ola Brandt</div></li></ul>`
      ]
      const page = Pages.articleWith("Field notes", lists.join("<p>Between the lists.</p>"))
      const expected = [
        "- Harbor\n  > From the log\n  >\n  > ### Ferries run late again\n  >\n  > By Dana Reed\n\n" +
        "  [Read the log](https://example.com/stories/1)",
        "- Evening\n\n  10. Coast\n\n      ### Nets dry on the quay\n\n" +
        "      [![The trail map](https://example.com/pictures/map.jpg)](https://example.com/map)",
        "- Morning\n\n  10. Harbor\n  11. Coast\n\n      ### The tide tables\n\n" +
        "      [![The trail map](https://example.com/pictures/map.jpg)](https://example.com/map)",
        "Coast ### A new lighthouse keeper\n" +
        "    - [![The trail map](https://example.com/pictures/map.jpg)](https://example.com/map)",
        "- ~~Harbor ### The old pier By Kim Sato~~\n" +
        "- ### <br><address>By Ola Brandt</address>[Reviews](https://example.com/stories/2)\n" +
        "- ### <br><address>By Dana Reed</address>[Reviews](https://example.com/stories/3)\n" +
        "- **01/**\n\n  ### The ferry timetable\n\n  By Ola Brandt"
      ]
      // The whole page, whose empty heading the main content's reading takes out.
      for (const mode of ["http", "headless", "headed"] as const) {
        const { markdown = "" } = yield* render(page, ["markdown"], { mode, fullPage: true })
        for (const list of expected) assert.include(markdown, list, `${mode}: ${markdown}`)
      }
    }))

  it.effect("keeps apart, in every Mode, the words beside an empty heading taken out and before HTML after a heading", () =>
    Effect.gen(function*() {
      // A menu's back button, an empty heading in a block of its own, and the next block's title; and a heading before
      // a link inside a description list, which the writer writes as HTML.
      const lists = `<ul><li><div> <span>Back</span> </div> <div> <h4></h4> </div> <div>Harbor guides</div></li></ul>` +
        `<dl><dd><ul><li><h5>Become a guide</h5> <a href="/guides">Learn more</a></li></ul></dd></dl>`
      const page = Pages.articleWith("Field notes", lists)
      for (const mode of ["http", "headless", "headed"] as const) {
        const { markdown = "" } = yield* render(page, ["markdown"], { mode, fullPage: true })
        assert.include(markdown, "- Back Harbor guides", `${mode}: ${markdown}`)
        assert.include(
          markdown,
          `##### Become a guide <a href="https://example.com/guides">Learn more</a>`,
          `${mode}: ${markdown}`
        )
      }
    }))

  it.effect("writes a heading inside a link as a heading holding the link, in every Mode, and its text as before", () =>
    Effect.gen(function*() {
      // Story cards whose whole block is one link: in a list, a picture, a desk's label, the headline and a byline; and
      // outside a list, the headline alone and with a byline.
      const cards =
        `<ul><li><a href="/stories/1"><img src="/pictures/1.jpg" alt="The quay at dawn"><span>Harbor</span>` +
        `<h3>Ferries run late again</h3><span>By Dana Reed</span></a></li>` +
        `<li><a href="/stories/2"><h3>Nets dry on the quay</h3></a></li></ul>` +
        `<a href="/stories/3"><h3>A new lighthouse keeper</h3></a>` +
        `<a href="/stories/4"><h3>The tide tables</h3><p>By Kim Sato</p></a>`
      const page = Pages.articleWith("Field notes", cards)
      const markdownCards =
        "- [![The quay at dawn](https://example.com/pictures/1.jpg)Harbor](https://example.com/stories/1)" +
        "\n\n  ### [Ferries run late again](https://example.com/stories/1)\n\n" +
        "  [By Dana Reed](https://example.com/stories/1)\n" +
        "- ### [Nets dry on the quay](https://example.com/stories/2)\n\n" +
        "### [A new lighthouse keeper](https://example.com/stories/3)\n\n" +
        "### [The tide tables](https://example.com/stories/4)\n\n[By Kim Sato](https://example.com/stories/4)"
      const textCards = [
        "Harbor\n\nFerries run late again\n\nBy Dana Reed",
        "Nets dry on the quay",
        "A new lighthouse keeper",
        "The tide tables\n\nBy Kim Sato"
      ]
      for (const mode of ["http", "headless", "headed"] as const) {
        const { markdown = "", text = "" } = yield* render(page, ["markdown", "text"], { mode })
        assert.include(markdown, markdownCards, `${mode}: ${markdown}`)
        assert.notMatch(markdown, /<h\d>/, `${mode}: ${markdown}`)
        for (const card of textCards) assert.include(text, card, `${mode}: ${text}`)
      }
    }))

  it.effect("writes what stands beside a heading's link apart, and keeps its label and title, in every Mode", () =>
    Effect.gen(function*() {
      // Cards whose whole block is one link: one holding a command beside the headline as code; one before an address
      // and a link, and one ending with an empty icon before them; an inner list's card before its outer item's text,
      // and one before its outer item's address and link; cards whose label repeats its headline or differs from it by
      // an underscore; and a card whose last text is its title.
      const cards = `<a href="/tools/1"><h3>Install the timetable</h3><code>tide add</code></a>` +
        `<a href="/stories/6"><h3>The night ferry</h3></a><address>By Dana Reed</address>` +
        `<a href="/stories/7">More stories</a>` +
        `<a href="/stories/18"><h3>Harbor lights</h3><i class="icon"></i></a><address>By Lea Park</address>` +
        `<a href="/stories/19">Older lights</a>` +
        `<ul><li>Coast<ul><li><a href="/stories/8"><h3>Gulls at noon</h3></a></li></ul>More from the coast</li></ul>` +
        `<a href="/stories/9" aria-label="Quay lights"><h3>Quay lights</h3><p>By Kim Sato</p></a>` +
        `<a href="/stories/12" aria-label="Tide_tables"><h3>Tidetables</h3></a>` +
        `<a href="/stories/15" title="Moorings"><h3>Moorings</h3><p>Read about <span>Moorings</span></p></a>` +
        `<ul><li>Bay<ul><li><a href="/stories/16"><h3>Seal count</h3></a></li></ul>` +
        `<address>By Ana Ruiz</address><a href="/stories/17">More counts</a></li></ul>`
      const page = Pages.articleWith("Field notes", cards)
      const markdownCards = [
        "### [Install the timetable](https://example.com/tools/1)\n\n[`tide add`](https://example.com/tools/1)",
        "### [The night ferry](https://example.com/stories/6)\n\n<address>By Dana Reed</address>\n\n" +
        "[More stories](https://example.com/stories/7)",
        "### [Harbor lights](https://example.com/stories/18)\n\n<address>By Lea Park</address>\n\n" +
        "[Older lights](https://example.com/stories/19)",
        "- Coast\n  - ### [Gulls at noon](https://example.com/stories/8)\n\n  More from the coast",
        "### [Quay lights](https://example.com/stories/9)\n\n[By Kim Sato](https://example.com/stories/9)\n\n",
        "### [Tidetables](https://example.com/stories/12)\n\n[Tide\\_tables](https://example.com/stories/12)",
        "### [Moorings](https://example.com/stories/15 \"Moorings\")\n\n" +
        "[Read about Moorings](https://example.com/stories/15 \"Moorings\")",
        "- Bay\n  - ### [Seal count](https://example.com/stories/16)\n\n  <address>By Ana Ruiz</address>\n\n" +
        "  [More counts](https://example.com/stories/17)"
      ]
      const textCards = [
        "Install the timetable",
        "tide add",
        "The night ferry",
        "By Dana Reed",
        "More stories",
        "Harbor lights",
        "By Lea Park",
        "Older lights",
        "Gulls at noon",
        "More from the coast",
        "Quay lights",
        "By Kim Sato",
        "Tidetables",
        "Read about Moorings",
        "Seal count",
        "By Ana Ruiz",
        "More counts"
      ]
      for (const mode of ["http", "headless", "headed"] as const) {
        const { markdown = "", text = "" } = yield* render(page, ["markdown", "text"], { mode })
        for (const card of markdownCards) assert.include(markdown, card, `${mode}: ${markdown}`)
        assert.notMatch(markdown, /<h\d>/, `${mode}: ${markdown}`)
        for (const card of textCards) assert.include(text, card, `${mode}: ${text}`)
      }
    }))

  it.effect("leaves a link that holds a block as the writer gives it, in every Mode", () =>
    Effect.gen(function*() {
      // Cards whose link holds a code block, a rule, a quotation, or, in a list item, paragraphs, which a link's text
      // cannot hold as Markdown: each written as before, with the heading's tag in the link's text.
      const cards = `<a href="/tools/2"><h3>Build from source</h3><pre>tide build</pre></a>` +
        `<a href="/stories/5"><h3>Harbor news</h3><hr><h4>Quay works</h4></a>` +
        `<a href="/stories/10"><h3>Tide notes</h3><blockquote>Calm seas</blockquote></a>` +
        `<ul><li><a href="/stories/20"><h3>Net mending</h3><p>By Ana Ruiz</p><p>Two days ago</p></a></li></ul>`
      const page = Pages.articleWith("Field notes", cards)
      const markdownCards = [
        "[<h3>Build from source</h3>```\ntide build\n```](https://example.com/tools/2) " +
        "[<h3>Harbor news</h3>---<h4>Quay works</h4>](https://example.com/stories/5) " +
        "[<h3>Tide notes</h3>> Calm seas](https://example.com/stories/10)",
        "- [<h3>Net mending</h3>\n\n  By Ana Ruiz\n\n  Two days ago](https://example.com/stories/20)"
      ]
      for (const mode of ["http", "headless", "headed"] as const) {
        const { markdown = "" } = yield* render(page, ["markdown"], { mode })
        for (const card of markdownCards) assert.include(markdown, card, `${mode}: ${markdown}`)
      }
    }))

  it.effect("reads a lone row of any row group, with a header cell, that Readability turned into a block", () =>
    Effect.gen(function*() {
      const sentence = "Islands, inlets and jetties line the quiet northern coast."
      for (const group of ["thead", "tbody", "tfoot"]) {
        const page = `<table><${group}><tr><th>marina</th><td>${sentence}</td></tr></${group}></table>`
        const { markdown = "", text = "" } = yield* render(page, ["markdown", "text"])
        assert.strictEqual(markdown, `marina\n\n${sentence}`, page)
        assert.strictEqual(text, `marina\n${sentence}`, page)
      }
    }))

  it.effect("keeps a table inside a cell that Readability left without its row as a Markdown table", () =>
    Effect.gen(function*() {
      // Readability keeps the layout's cell but not its row, and the
      // Markdown converter wrote the listing's table inside it as HTML.
      const { markdown = "" } = yield* render(Pages.listingInLayoutTable, ["markdown"])
      assert.include(
        markdown,
        "| 1. | [Tide tables for the coming month](https://example.com/item/1) (example.org) |\n| --- | --- |\n"
      )
      assert.notInclude(markdown, "<t")
    }))

  it.effect("leaves hidden content out of the main content, as Readability does, and keeps it in the whole page", () =>
    Effect.gen(function*() {
      const page = Pages.articleWith("Field notes", `<p>Question?</p><div style="display:none">Collapsed answer</div>`)
      assert.notInclude((yield* render(page, ["text"])).text ?? "", "Collapsed answer")
      assert.include((yield* render(page, ["text"], { fullPage: true })).text ?? "", "Collapsed answer")
    }))

  it.effect("gives the same content as text, with paragraphs and lines apart", () =>
    Effect.gen(function*() {
      const { text = "" } = yield* render(Pages.article, ["text"])
      assert.isTrue(text.startsWith("How tides work\n\nThe Moon pulls on the oceans."), text.slice(0, 80))
      assert.include(text, "\n\nRead more about the Moon's orbit and the Sun.\n\n")
      assert.include(text, "Spring tides come at new and full moon.\nNeap tides come at the quarters.")
      assert.include(text, "height = mean + amplitude * cos(phase)\n  indented line")
      assert.notInclude(text, "<")
      for (const unwanted of furniture) assert.notInclude(text, unwanted)
    }))

  it.effect("covers the whole page when asked, still without scripts or the no-script message", () =>
    Effect.gen(function*() {
      const { markdown = "", text = "" } = yield* render(Pages.article, ["markdown", "text"], { fullPage: true })
      for (const output of [markdown, text]) {
        for (
          const expected of ["Home", "We use cookies to improve your visit.", "Related", "Copyright Coastal Notes"]
        ) {
          assert.include(output, expected)
        }
        for (const unwanted of ["script text", "Please turn on JavaScript", "editor's note"]) {
          assert.notInclude(output, unwanted)
        }
      }
    }))

  it.effect("keeps hidden content, which a reader can open", () =>
    Effect.gen(function*() {
      const page = `<p hidden="until-found">Found answer</p><div style="display:none">Collapsed answer</div>`
      const { text = "" } = yield* render(page, ["text"], { fullPage: true })
      assert.strictEqual(text, "Found answer\n\nCollapsed answer")
    }))

  it.effect(
    "converts a very large page whole, without searching it for its main content",
    () =>
      Effect.gen(function*() {
        // Readability would take seconds on a page this size.
        const filler = `<aside>${"filler ".repeat(800_000)}</aside>`
        const page = Pages.article.replace("</footer>", `</footer>${filler}`)
        const { markdown = "" } = yield* render(page, ["markdown"])
        assert.include(markdown, "[Home](https://example.com/)")
        assert.include(markdown, "Copyright Coastal Notes.")
      }),
    { timeout: 30_000 }
  )
})

describe("Content.render, text", () => {
  it.effect("breaks lines where a page has <br>, two of them leaving a blank line, also in <pre>", () =>
    Effect.gen(function*() {
      const page = `<p>Para one<br><br>Para two<br>same paragraph</p><pre>line one<br>line two</pre>`
      assert.strictEqual(
        (yield* render(page, ["text"], { fullPage: true })).text,
        "Para one\n\nPara two\nsame paragraph\n\nline one\nline two"
      )
    }))

  it.effect("reads text in a textarea as written", () =>
    Effect.gen(function*() {
      const page = `<textarea>Tom &amp; Jerry, a &lt; b</textarea>`
      assert.strictEqual((yield* render(page, ["text"], { fullPage: true })).text, "Tom & Jerry, a < b")
    }))
})

describe("Content.render, the other Formats", () => {
  it.effect("computes exactly the requested Formats", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(Object.keys(yield* render(Pages.article, ["links", "metadata"])).toSorted(), [
        "links",
        "metadata"
      ])
      assert.deepStrictEqual(yield* render(Pages.article, ["rawHtml"]), { rawHtml: Pages.article })
    }))

  it.effect("returns the HTML cleaned of what is never content, with absolute URLs", () =>
    Effect.gen(function*() {
      const { html = "" } = yield* render(Pages.article, ["html"])
      for (const unwanted of ["<script", "<style", "<noscript", "<!--", "javascript:", "data:image"]) {
        assert.notInclude(html, unwanted)
      }
      assert.include(html, `<a href="https://example.com/archive">Archive</a>`)
      assert.include(html, `src="https://example.com/images/tide.png"`)
      assert.include(html, "We use cookies")
    }))

  it.effect("lists the page's links once each, absolute and without fragments", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual((yield* render(Pages.article, ["links"])).links, [
        "https://example.com/",
        "https://example.com/archive",
        "https://example.com/moon",
        "https://example.org/sun",
        "https://example.com/waves",
        "https://example.com/about"
      ])
    }))

  it.effect("resolves URLs against the page's base, fragments included, as a browser does", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual((yield* render(Pages.withBase, ["links"])).links, [
        "https://cdn.example/docs/guide",
        "https://cdn.example/root",
        "https://cdn.example/docs/",
        "https://other.example/x"
      ])
    }))

  it.effect("writes a relative base as the absolute URL it means, once", () =>
    Effect.gen(function*() {
      const page = `<head><base href="docs/"></head><body><a href="guide">Guide</a></body>`
      const { html = "", links } = yield* render(page, ["html", "links"], { url: "https://example.com/a/b" })
      assert.include(html, `<base href="https://example.com/a/docs/">`)
      assert.deepStrictEqual(links, ["https://example.com/a/docs/guide"])
    }))

  it.effect("reads no base from a <noscript> in a browser Mode, where scripts ran and it is text", () =>
    Effect.gen(function*() {
      const noscriptBase = `<noscript><base href="https://noscript.example/"></noscript>`
      for (const head of [`${noscriptBase}<base href="https://cdn.example/docs/">`, noscriptBase]) {
        const page = `<head>${head}</head><body><a href="guide">Guide</a></body>`
        const { html = "", links } = yield* render(page, ["html", "links"], { url: "https://example.com/a/b" })
        assert.notInclude(html, "noscript.example", head)
        if (head === noscriptBase) {
          assert.deepStrictEqual(links, ["https://example.com/a/guide"])
        } else {
          // The page's own base keeps its `href`.
          assert.include(html, `<base href="https://cdn.example/docs/">`)
          assert.deepStrictEqual(links, ["https://cdn.example/docs/guide"])
        }
      }
    }))

  it.effect("reads no base from an SVG <base>, which never sets the page's base URL", () =>
    Effect.gen(function*() {
      const page = `<body><svg><base href="https://svg.example/"></base></svg><a href="guide">Guide</a></body>`
      for (const mode of ["http", "headless"] as const) {
        const { links } = yield* render(page, ["links"], { url: "https://example.com/a/b", mode })
        assert.deepStrictEqual(links, ["https://example.com/a/guide"], mode)
      }
    }))

  it.effect("reads a base from a <noscript> in http Mode as a browser with scripting off does", () =>
    Effect.gen(function*() {
      // With scripting off, a `<base>` ends a `<noscript>` in the head and
      // stays in the head; in the body, it stays in the `<noscript>`. Either
      // way it is a base like any other, and the first in the page counts.
      for (
        const page of [
          `<head><noscript><base href="https://noscript.example/"></noscript><base href="https://cdn.example/"></head>` +
          `<body><a href="guide">Guide</a></body>`,
          `<body><noscript><base href="https://noscript.example/"></noscript><a href="guide">Guide</a>` +
          `<base href="https://cdn.example/"></body>`
        ]
      ) {
        const { html = "", links } = yield* render(page, ["html", "links"], { mode: "http" })
        assert.include(html, `<base href="https://noscript.example/">`, page)
        assert.include(html, "<base>", page)
        assert.deepStrictEqual(links, ["https://noscript.example/guide"], page)
      }
    }))

  it.effect("reads the page's metadata, leaving out what the markup does not state", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual((yield* render(Pages.article, ["metadata"])).metadata, {
        title: "How tides work | Coastal Notes",
        description: "Why the sea rises and falls.",
        language: "en",
        canonicalUrl: "https://example.com/tides"
      })
      assert.deepStrictEqual((yield* render(Pages.openGraphOnly, ["metadata"])).metadata, {
        title: "Shared title",
        description: "Shared description",
        language: "de"
      })
      assert.deepStrictEqual((yield* render(Pages.short, ["metadata"])).metadata, { title: "Status" })
    }))
})

describe("Content.render, <noscript>", () => {
  const sentences = ["The tide came in slowly over the flats.", "By evening the water had reached the dunes."]
  // A counting pixel in the `<head>`, as analytics snippets place it. Without
  // scripting, the image closes the head and goes into the body.
  const headPixel = `<!DOCTYPE html><html><head>
<noscript><img src="https://example.com/pixel.gif" alt="Counted"></noscript><title>Status</title></head>
<body><p>All systems normal.</p></body></html>`

  it.effect("leaves out a <noscript> image in the <head> in a browser Mode, where it stays in the head", () =>
    Effect.gen(function*() {
      const { markdown = "", text = "", html = "", metadata } = yield* render(headPixel, [
        "markdown",
        "text",
        "html",
        "metadata"
      ], { fullPage: true })
      // The title after the pixel stays in the head too.
      assert.strictEqual(metadata?.title, "Status")
      for (const output of [markdown, text, html]) assert.notInclude(output, "Counted", output)
      assert.notInclude(markdown, "pixel.gif")
      assert.notInclude(html, "pixel.gif")
      assert.strictEqual(markdown, "All systems normal.")
    }))

  it.effect("keeps the page after a <noscript> left with an element open in it, in a browser Mode", () =>
    Effect.gen(function*() {
      const page = `<body><noscript><div>Please turn on JavaScript.</noscript><p>Welcome to the shop.</p></body>`
      const { text = "" } = yield* render(page, ["text"], { fullPage: true })
      assert.strictEqual(text, "Welcome to the shop.")
    }))

  it.effect("shows a <noscript> image in the <head> in http Mode, in the body, as a browser with scripting off does", () =>
    Effect.gen(function*() {
      const { markdown = "" } = yield* render(headPixel, ["markdown"], { fullPage: true, mode: "http" })
      assert.include(markdown, "![Counted](https://example.com/pixel.gif)")
    }))

  it.effect("keeps the title a <noscript> image in the <head> moves into the body, in http Mode", () =>
    Effect.gen(function*() {
      assert.strictEqual((yield* render(headPixel, ["metadata"], { mode: "http" })).metadata?.title, "Status")
      // The first title is the first of HTML's: an SVG's title names a drawing.
      const page = `<head><noscript><img src="pixel.gif"></noscript></head>` +
        `<body><svg><title>Icon</title></svg><title>Status</title><title>Second</title></body>`
      for (const mode of ["http", "headless"] as const) {
        assert.strictEqual((yield* render(page, ["metadata"], { mode })).metadata?.title, "Status", mode)
      }
    }))

  it.effect("keeps the titles an XML page holds inside its elements, such as a feed's entries, as text", () =>
    Effect.gen(function*() {
      // Read as HTML, a feed's `<title>`s are HTML's inside its elements; in
      // the XML document a browser renders, they are the feed's own, shown.
      const feed = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Coastal Notes</title>
<entry><title>How tides work</title><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">` +
        `<p>The Moon pulls on the oceans.</p></div></content></entry></feed>`
      const { text = "", markdown = "", metadata } = yield* render(feed, ["text", "markdown", "metadata"], {
        fullPage: true,
        mode: "http"
      })
      for (const output of [text, markdown]) assert.include(output, "How tides work")
      // Like `document.title` in the XML document, the page has no title.
      assert.deepStrictEqual(metadata, {})
    }))

  it.effect("shows no title the <head> leaves in the body, as a browser shows none, in http Mode", () =>
    Effect.gen(function*() {
      const { markdown = "", text = "" } = yield* render(headPixel, ["markdown", "text"], {
        fullPage: true,
        mode: "http"
      })
      assert.strictEqual(markdown, "![Counted](https://example.com/pixel.gif)\n\nAll systems normal.")
      assert.strictEqual(text, "All systems normal.")
    }))

  it.effect("puts the title on top of the main content, wherever the <head> left it, but not one in a <noscript>", () =>
    Effect.gen(function*() {
      const page = Pages.articleWith("Field notes", "").replace(
        "<head><title>",
        `<head><noscript><img src="pixel.gif"></noscript><title>`
      )
      const { markdown = "" } = yield* render(page, ["markdown"], { mode: "http" })
      assert.match(markdown, /^# Field notes\n\nThe tide came in/, markdown)
      // An SVG's title before it names a drawing, not the page.
      const withIcon = page.replace("<noscript>", `<noscript><svg><title>Icon</title></svg>`)
      const { markdown: underIcon = "" } = yield* render(withIcon, ["markdown"], { mode: "http" })
      assert.match(underIcon, /^# Field notes\n\nThe tide came in/, underIcon)
      // Where scripts ran, a title in a `<noscript>` is text, which Readability does not read.
      const noscriptTitle = Pages.articleWith("Field notes", "").replace(
        "<head><title>",
        `<head><noscript><title>Turn on JavaScript</title></noscript><title>`
      )
      const { markdown: shown = "" } = yield* render(noscriptTitle, ["markdown"])
      assert.match(shown, /^# Field notes\n\nThe tide came in/, shown)
    }))

  it.effect("keeps what <noscript> holds for a page read in http Mode, where no script ran", () =>
    Effect.gen(function*() {
      for (const fullPage of [false, true]) {
        const { markdown = "", text = "", html = "", links = [] } = yield* render(Pages.articleInNoscript, [
          "markdown",
          "text",
          "html",
          "links"
        ], { mode: "http", fullPage })
        for (const [name, output] of Object.entries({ markdown, text, html })) {
          for (const sentence of sentences) assert.include(output, sentence, `${name}, fullPage: ${fullPage}`)
        }
        assert.include(markdown, "# Notes from the shore", `fullPage: ${fullPage}`)
        assert.include(markdown, "[the shore at night](https://example.com/shore/night)", `fullPage: ${fullPage}`)
        assert.include(links, "https://example.com/shore/night")
        // Unwrapped, the content stays content to a reader that parses `<noscript>` as text.
        assert.notInclude(html, "<noscript")
      }
    }))

  it.effect("leaves out what <noscript> holds for a page read in a browser Mode, where scripts ran", () =>
    Effect.gen(function*() {
      for (const mode of ["headless", "headed"] as const) {
        for (const fullPage of [false, true]) {
          const { markdown = "", text = "", html = "", links = [] } = yield* render(Pages.articleInNoscript, [
            "markdown",
            "text",
            "html",
            "links"
          ], { mode, fullPage })
          for (const output of [markdown, text, html]) assert.notInclude(output, "The tide", `${mode}, ${fullPage}`)
          assert.notInclude(links, "https://example.com/shore/night")
        }
      }
    }))

  it.effect("recovers an image from its no-script copy in http Mode too, without the placeholder", () =>
    Effect.gen(function*() {
      const image =
        `<img src="placeholder.gif" class="lazy"><noscript><img src="images/full.jpg" alt="Full"></noscript>`
      const { markdown = "" } = yield* render(Pages.articleWith("Field notes", image), ["markdown"], { mode: "http" })
      assert.include(markdown, "![Full](https://example.com/blog/images/full.jpg)")
      assert.notInclude(markdown, "placeholder.gif")
      assert.strictEqual(markdown.split("images/full.jpg").length, 2, markdown)
    }))
})

describe("Content.render, shadow roots", () => {
  it.effect("shows the content of shadow roots where a browser shows it", () =>
    Effect.gen(function*() {
      const { html = "", markdown = "" } = yield* render(Pages.webComponents, ["html", "markdown"], { fullPage: true })
      // Slots filled with the children assigned to them, or with their own
      // fallback; a child assigned to no slot is not shown.
      assert.strictEqual(markdown, "## Open title\n\nOpen body\n\nFallback footer\n\nClosed text\n\n*Nested text*")
      assert.include(
        html,
        `<x-card><h2><span slot="title">Open title</span></h2><div><p>Open body</p></div><footer>Fallback footer</footer></x-card>`
      )
      assert.notInclude(html, "<template")
      assert.notInclude(html, "Assigned to no slot")
    }))

  it.effect("reads shadow content that would form what no parser builds", () =>
    Effect.gen(function*() {
      // Found by the property test: the row lands outside any table once the
      // shadow root is in place, which the Markdown converter fails on.
      const page = `<slot name="a"><template shadowrootmode="closed"><tr><td>Cell</td></tr></template></slot>`
      const { markdown = "", text = "" } = yield* render(page, ["markdown", "text"], { fullPage: true })
      assert.strictEqual(text, "Cell")
      assert.strictEqual(markdown, "Cell")
    }))

  it.effect("reads a page with a shadow root in quirks mode again in quirks mode, keeping its document type", () =>
    Effect.gen(function*() {
      // In quirks mode, as this document type asks, a `<table>` leaves an
      // open `<p>` open.
      const page = `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">` +
        `<x-card><template shadowrootmode="open"><slot></slot></template>Card</x-card>` +
        `<p>Intro<table><tr><td>Cell</td></tr></table>After</p>`
      const { html = "" } = yield* render(page, ["html"], { fullPage: true })
      assert.include(html, "<p>Intro<table><tbody><tr><td>Cell</td></tr></tbody></table>After</p>")
      assert.isTrue(html.startsWith("<!DOCTYPE html><html>"), html)
    }))

  it.effect(
    "reads only HTML's <template> as a shadow root, as a browser attaches one to no SVG or MathML one",
    () =>
      Effect.gen(function*() {
        const svgTemplate = `<svg><template shadowrootmode="open"><text>Drawn</text></template></svg><p>After</p>`
        const { text: svg } = yield* render(svgTemplate, ["text"], { fullPage: true })
        assert.include(svg, "After")
        assert.isAtLeast((yield* inspect(svgTemplate)).words, 1)
        // Flattened, it would have taken the place of the host's other children.
        const mathMlTemplate = `<p><math><mi>x</mi><template shadowrootmode="open"><mi>y</mi></template></math></p>`
        const { text: mathMl } = yield* render(mathMlTemplate, ["text"], { fullPage: true })
        assert.include(mathMl, "x")
      })
  )

  it.effect("reads no base or title from a shadow root, which a browser takes only from the page's own tree", () =>
    Effect.gen(function*() {
      // On the body itself, flattened, they would be right inside it.
      const page = `<body><template shadowrootmode="open"><base href="https://shadow.example/">` +
        `<title>Shadow</title><slot></slot></template><a href="guide">Guide</a></body>`
      const { links, metadata, text } = yield* render(page, ["links", "metadata", "text"], {
        url: "https://example.com/a/b",
        fullPage: true
      })
      assert.deepStrictEqual(links, ["https://example.com/a/guide"])
      assert.deepStrictEqual(metadata, {})
      assert.strictEqual(text, "Guide")
      // A MathML `<base>`, which a shadow root keeps, sets no base URL either.
      const mathMlBase = `<body><template shadowrootmode="open"><math><base href="https://shadow.example/"></base>` +
        `</math><slot></slot></template><a href="guide">Guide</a></body>`
      const { links: underMathMlBase } = yield* render(mathMlBase, ["links"], { url: "https://example.com/a/b" })
      assert.deepStrictEqual(underMathMlBase, ["https://example.com/a/guide"])
      // A MathML `<title>`, which a browser lays out as it does an `<mrow>`, stays.
      const mathMl = `<x-a><template shadowrootmode="open"><p>Area <math><mi>r</mi><title>squared</title></math>` +
        `</p></template></x-a>`
      assert.include((yield* render(mathMl, ["text"], { fullPage: true })).text, "squared")
    }))

  it.effect("keeps the page after a <plaintext> in a <noscript> on a page with a shadow root, where scripts ran", () =>
    Effect.gen(function*() {
      // With scripting, a `<plaintext>` in a `<noscript>` ends where the
      // `<noscript>`'s text does, and the page goes on after it.
      const shadow = `<x-card><template shadowrootmode="open"><slot></slot></template>All systems normal.</x-card>`
      for (
        const page of [
          `<head><noscript><plaintext>Turn on JavaScript</noscript><title>Status</title></head><body>${shadow}</body>`,
          `<body><noscript><div><plaintext>Turn on JavaScript</noscript><p>Read on.</p>${shadow}</body>`
        ]
      ) {
        const { text = "", metadata } = yield* render(page, ["text", "metadata"], { fullPage: true })
        assert.include(text, "All systems normal.", page)
        assert.notInclude(text, "JavaScript", page)
        if (page.startsWith("<head>")) assert.strictEqual(metadata?.title, "Status")
        assert.isAtLeast((yield* inspect(page)).words, 3, page)
      }
    }))

  it.effect("fills only HTML's <slot>, as a browser assigns nothing to an SVG or MathML one", () =>
    Effect.gen(function*() {
      for (const foreign of ["svg", "math"]) {
        const page = `<x-a><template shadowrootmode="open"><${foreign}><slot></slot></${foreign}>` +
          `<p><slot name="shown"></slot></p></template><p>One<br>Two</p><b slot="shown">Shown</b></x-a>`
        const { text, html = "" } = yield* render(page, ["text", "html"], { fullPage: true })
        assert.strictEqual(text, "Shown", foreign)
        assert.include(html, `<${foreign}><slot></slot></${foreign}>`, foreign)
      }
    }))

  it.effect("keeps escaped markup in a <title> or <textarea> as text on a page with a shadow root", () =>
    Effect.gen(function*() {
      const page = `<head><title>&lt;/title&gt;&lt;p&gt;Leak</title></head><body>` +
        `<x-card><template shadowrootmode="open"><p>Shadow text</p></template></x-card>` +
        `<textarea>&lt;/textarea&gt;&lt;b&gt;Embed&lt;/b&gt;</textarea></body>`
      const { html = "", markdown = "", text = "", metadata } = yield* render(page, [
        "html",
        "markdown",
        "text",
        "metadata"
      ], { fullPage: true })
      assert.strictEqual(metadata?.title, "</title><p>Leak")
      assert.include(html, "<title>&lt;/title&gt;&lt;p&gt;Leak</title>")
      assert.include(html, "<textarea>&lt;/textarea&gt;&lt;b&gt;Embed&lt;/b&gt;</textarea>")
      assert.notInclude(html, "<p>Leak")
      assert.notInclude(html, "<b>")
      assert.notInclude(markdown, "**Embed**")
      assert.include(text, "</textarea><b>Embed</b>")
      assert.notInclude(text, "Leak")
    }))
})

describe("Content.render, large and deep pages", () => {
  it.effect(
    "finds the main content in a table whose <tbody> holds 150,000 children, which Readability turned into a block",
    () =>
      Effect.gen(function*() {
        // Too many children of its <tbody> to pass to one call as arguments,
        // which overflowed the stack, so that the whole page stood in for the
        // main content.
        const rows = "<tr><td>Islands, inlets and jetties line the coast.</td></tr>\n".repeat(75_000)
        const page = `<nav>Home</nav><table><tbody>${rows}</tbody></table><footer>Copyright</footer>`
        const { markdown = "", text = "" } = yield* render(page, ["markdown", "text"])
        for (const output of [markdown, text]) {
          assert.isTrue(output.startsWith("Islands, inlets and jetties line the coast.\n"), output.slice(0, 80))
          assert.notInclude(output, "Home")
          assert.notInclude(output, "Copyright")
        }
      }),
    { timeout: 60_000 }
  )

  it.effect(
    "renders a page of 150,000 sibling elements, in its body, a shadow root, its slot or a <noscript>",
    () =>
      Effect.gen(function*() {
        // Too many to pass to one call as arguments, which overflows the stack.
        const siblings = "<b>x</b>".repeat(150_000)
        const pages = {
          body: { page: siblings, mode: "headless" },
          slot: {
            page: `<x-a><template shadowrootmode="open"><slot></slot></template>${siblings}</x-a>`,
            mode: "headless"
          },
          shadowRoot: { page: `<x-a><template shadowrootmode="open">${siblings}</template></x-a>`, mode: "headless" },
          // In the body, with scripting off, a `<noscript>` holds them.
          noscript: { page: `<body><noscript>${siblings}</noscript></body>`, mode: "http" }
        } as const
        for (const [name, { page, mode }] of Object.entries(pages)) {
          const { text = "" } = yield* render(page, ["text", "html"], { fullPage: true, mode })
          assert.strictEqual(text.length, 150_000, name)
          assert.strictEqual((yield* inspect(page)).words, mode === "http" ? 0 : 150_000, name)
        }
      }),
    { timeout: 120_000 }
  )

  it.effect("renders a page nested as deep as Content parses", () =>
    Effect.gen(function*() {
      // `<html>` and `<body>` are open beneath the divs, and the link above them.
      const depth = maxPageDepth - 3
      const page = `${"<div>".repeat(depth)}Bottom <a href="/deep">link</a>${"</div>".repeat(depth)}`
      const { text, links } = yield* render(page, ["text", "links"], { fullPage: true })
      assert.strictEqual(text, "Bottom link")
      assert.deepStrictEqual(links, ["https://example.com/deep"])
    }), { timeout: 60_000 })

  it.effect(
    "fails a page nested deeper than Content parses with PageTooDeep, in its render and its inspection",
    () =>
      Effect.gen(function*() {
        const page = `${"<div>".repeat(maxPageDepth)}Bottom`
        for (const mode of ["http", "headless"] as const) {
          const error = yield* Effect.flip(render(page, ["text"], { mode, fullPage: true }))
          assert.deepStrictEqual(error, new Content.PageTooDeep({ maxDepth: maxPageDepth }), mode)
        }
        const inspected = yield* Effect.flip(inspect(page))
        assert.deepStrictEqual(inspected, new Content.PageTooDeep({ maxDepth: maxPageDepth }))
      }),
    { timeout: 60_000 }
  )

  it.effect(
    "fails a page that makes more elements than Content parses with PageTooManyElements, in its render and its inspection",
    () =>
      Effect.gen(function*() {
        // 38 `<b>`s, which the parser opens again in each `<p>x` after them.
        const page = `<!doctype html><body><p>${Array.from({ length: 38 }, (_, n) => `<b class=${n}>`).join("")}</p>${
          "<p>x".repeat(130)
        }`
        const expected = new Content.PageTooManyElements({
          characters: page.length,
          maxElements: maxPageElements(page.length)
        })
        for (const mode of ["http", "headless"] as const) {
          assert.deepStrictEqual(yield* Effect.flip(render(page, ["text"], { mode, fullPage: true })), expected, mode)
          const inspected = yield* Effect.flip(inspect(page, mode))
          assert.deepStrictEqual(inspected, expected, mode)
        }
      })
  )

  it.effect(
    "refuses in every Mode a page whose <noscript> or shadow roots make too many elements, in its inspection and its render",
    () =>
      Effect.gen(function*() {
        const modes = ["http", "headless", "headed"] as const
        // What a `<noscript>` holds is parsed as elements in every Mode, the
        // text of one with scripting on, and counts against the page's bound.
        const inside = `<p>${Array.from({ length: 38 }, (_, n) => `<b class=${n}>`).join("")}</p>${"<p>x".repeat(130)}`
        const page = `<!doctype html><body><p>Shown</p><noscript>${inside}</noscript>`
        // Without scripting, formatting a `<noscript>` leaves open goes on past
        // it.
        const across = `<!doctype html><body><noscript>${
          Array.from({ length: 30 }, (_, n) => `<b class=${n}>`).join("")
        }</noscript>${"<p>x".repeat(60)}`
        // A shadow root, put in place, can put the host's paragraphs in a
        // paragraph of open `<b>`s, which the parse of the page as it is
        // composed opens again in each.
        const slotted = `<!doctype html><body><div><template shadowrootmode="open"><p>${
          Array.from({ length: 30 }, (_, n) => `<b class=${n}>`).join("")
        }<slot></slot></p></template>${"<p>x</p>".repeat(40)}</div>`
        const padded = slotted.replace("</div>", `<p slot="nowhere">${"y".repeat(2000)}</p></div>`)
        const throughShadow = `<!doctype html><body><div><template shadowrootmode="open"><p>${
          Array.from({ length: 30 }, (_, n) => `<b class=${n}>`).join("")
        }<slot></slot></p></template><noscript>${"<p>x</p>".repeat(40)}</noscript></div>`
        for (const mode of modes) {
          yield* refusedIn(page, mode)
          // 765 characters as sent, 922 written out with the shadow root in place.
          yield* refusedIn(slotted, mode, 922)
          // A child assigned to no slot, which the composed page leaves out,
          // makes the page as sent long enough for its own bound to hold it:
          // the parse of the composed page is what refuses it.
          yield* refusedIn(padded, mode, 922)
        }
        yield* refusedIn(across, "http")
        // 786 characters as sent, 943 written out with the shadow root in
        // place and the `<noscript>` parsed with scripting off.
        yield* refusedIn(throughShadow, "http", 943)
        // Composed, a shadow root 2,050 deep with a slot at its bottom and the
        // host's child 2,050 deep in it nest past the bound on depth, which
        // the parse of the page as it is composed holds them to.
        const composedDeep = `<!doctype html><body><div><template shadowrootmode="open">${
          "<div>".repeat(2050)
        }<slot></slot>${"</div>".repeat(2050)}</template>${"<div>".repeat(2050)}Bottom${"</div>".repeat(2050)}</div>`
        for (const mode of modes) {
          const refused = yield* Effect.flip(render(composedDeep, ["text"], { mode, fullPage: true }))
          assert.deepStrictEqual(refused, new Content.PageTooDeep({ maxDepth: maxPageDepth }), mode)
        }
      })
  )
})

/** How each render of `effect` found what Markdown and text cover, as its span records it. */
const mainContentOutcomes = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(spansOf(effect), ({ spans, value }) => ({
    outcomes: spans.filter((span) => span.name === "Content.render").map((span) =>
      span.attributes.get("content.mainContent")
    ),
    value
  }))

// An article between a navigation and a footer, inside `levels` divs, so that
// its deepest elements, its paragraphs and the navigation's link, are
// `levels + 4` deep, `<html>` being 1.
const articleInside = (levels: number) =>
  `<!doctype html><html><head><title>Tides</title></head><body>${"<div>".repeat(levels)}<nav><a href="/">Home</a></nav>`
  + `<article><h1>How tides work</h1>${
    "<p>Tides rise and fall twice a day, pulled by the moon and the sun, and the coast changes with them.</p>"
      .repeat(8)
  }</article><footer>Copyright</footer>${"</div>".repeat(levels)}</body></html>`

describe("Content.render, how deep a page is searched for its main content", () => {
  it.effect("searches a page 128 elements deep, and gives the whole page of one deeper, as tooDeep", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const searched = yield* mainContentOutcomes(render(articleInside(124), ["markdown", "text"], { mode }))
        assert.deepStrictEqual(searched.outcomes, ["found"], mode)
        const deeper = yield* mainContentOutcomes(render(articleInside(125), ["markdown", "text"], { mode }))
        assert.deepStrictEqual(deeper.outcomes, ["tooDeep"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(searched.value[format], "How tides work", `${mode} ${format}`)
          assert.notInclude(searched.value[format], "Copyright", `${mode} ${format}`)
          assert.include(deeper.value[format], "How tides work", `${mode} ${format}`)
          assert.include(deeper.value[format], "Copyright", `${mode} ${format}`)
        }
      }
    }))
})

// The listing's items as Markdown and text give them: each title a link to its item, under the page's heading.
const assertListed = (
  rendered: { readonly markdown?: string; readonly text?: string },
  label: string,
  pageHeading: "h1" | "h2" | "none" = "h1"
) => {
  const { markdown = "", text = "" } = rendered
  // The page's own heading first, at the top level whatever its own, when it has one.
  const heading = pageHeading === "none" ? "" : "# r/tidepools\n"
  assert.isTrue(markdown.startsWith(heading), `${label}: ${markdown}`)
  Pages.listedTitles.forEach((title, index) => {
    assert.include(markdown, `[${title}](https://example.com/items/${index})`, label)
    assert.include(text, title, label)
  })
  // The listing's description, content of its own beside the items.
  for (
    const shown of [
      "A short note on selling a used sounding line.",
      "I logged the north jetty's gauge",
      Pages.listingDescription
    ]
  ) {
    assert.include(text, shown, label)
  }
  // The real pictures the first, second and fourth items load lazily, not their placeholders, and no tracking pixel.
  assert.include(markdown, "![The harbor at noon](https://example.com/images/harbor.jpg)", label)
  assert.include(markdown, "![Tides at dawn](https://example.com/images/tides.jpg)", label)
  assert.include(markdown, "![Kelp at low tide](https://example.com/images/kelp.jpg)", label)
  assert.notInclude(markdown, "blank.gif", label)
  assert.notInclude(markdown, "pixel.gif", label)
  // The picture a figure loads lazily from its own attribute, and the full-size picture a thumbnail links to.
  assert.include(markdown, "(https://example.com/images/sounding.jpg)", label)
  assert.include(markdown, "](https://example.com/images/full/moorings.jpg)", label)
  // Neither the page's frame, nor what the listing holds beside its items, nor what a closed <details> folds.
  for (const left of ["Copyright Tidepools", "Popular", "Sort by", "Buy a boat today", "Folded shipping notes"]) {
    assert.notInclude(text, left, label)
  }
}

// Every event of a calendar, each its title's link, and nothing of the page's frame.
const assertCalendar = (rendered: { readonly markdown?: string; readonly text?: string }, label: string) => {
  const { markdown = "", text = "" } = rendered
  Pages.calendarEvents.forEach((name, index) => {
    assert.include(markdown, `[${name}](https://example.com/events/${index})`, label)
  })
  assert.include(text, "the bar serves until the last boat is in", label)
  assert.notInclude(text, "Copyright Harbor Hall", label)
}

/** How many times `text` holds `name` as a whole name, with no letter or digit straight after it, as `No. 3` in `No. 33`. */
const wholeNames = (text: string, name: string) =>
  text.split(name).slice(1).filter((after) => !/^[\p{L}\p{Nd}]/u.test(after)).length

/** A page's linked data, `data`, in the script that holds it. */
const linkedData = (data: object) => `<script type="application/ld+json">${JSON.stringify(data)}</script>`

// A page's declaration that it is an article, one work of its own.
const declaredArticle = `<meta property="og:type" content="article">`

/** `page` with `declaration` in its `<head>`. */
const declaredAs = (page: string, declaration: string) => page.replace("<head>", `<head>${declaration}`)

// How many stories `Pages.articleAmongAlikeBlocks` lists beside its article.
const storiesShown = 20

/**
 * Asserts that `text` holds the article of `Pages.articleAmongAlikeBlocks`
 * whole and first, once, and `stories` of the stories beside it, after it: a
 * page that declares nothing of itself, whose stories show more text than
 * the article, gets them after it, a listing it did not need.
 */
const assertArticleKept = (text: string, stories: number, label: string) => {
  for (const sentence of ["The Moon pulls on the oceans.", "Storms add a surge on top."]) {
    assert.strictEqual(text.split(sentence).length - 1, 1, `${label}: ${sentence}`)
  }
  assert.strictEqual(text.split("A story about the coast").length - 1, stories, label)
  if (stories > 0) {
    assert.isBelow(text.indexOf("Storms add a surge on top."), text.indexOf("A story about the coast"), label)
  }
}

/** Where the made-up lamps pages are read: a collection's address, a sign that a listing of the page's is its own. */
const lampsUrl = "https://example.com/category/lamps"

/** `Pages.lampsAboveGuide` with a menu of 20,000 links its stylesheet hides, its panel of cards hidden too or not. */
const largeLamps = (resultsHidden: boolean) =>
  Pages.lampsAboveGuide("outside", { resultsHidden, hiddenMenuLinks: 20_000 })

/** Where `lampsAfterGuide` is read unless a case says otherwise: an address that names no collection or search. */
const guideUrl = "https://example.com/guides/choosing-a-lamp"

describe("Content.render, a listing's page", () => {
  it.effect("gives every item of a listing whose longest item Readability picks, each as its title's link", () =>
    Effect.gen(function*() {
      for (const shape of Pages.listingShapes) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${shape.name} in ${mode}`
          const rendered = yield* mainContentOutcomes(
            render(Pages.listingWithLongItem(shape), ["markdown", "text"], { mode })
          )
          assert.deepStrictEqual(rendered.outcomes, ["found"], label)
          assertListed(rendered.value, label)
        }
      }
    }))

  it.effect("gives every item of a listing whose links show no text and are named by their aria-label", () =>
    Effect.gen(function*() {
      for (const shape of Pages.listingShapes) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${shape.name} in ${mode}`
          const { markdown = "" } = yield* render(
            Pages.listingWithLongItem(shape, { titleIn: "label" }),
            ["markdown"],
            { mode }
          )
          for (const title of Pages.listedTitles) assert.include(markdown, title, label)
        }
      }
    }))

  it.effect("names each listed item whose title only its picture link's aria-label gives by that label, once", () =>
    Effect.gen(function*() {
      // Named: the label is the only place an item's name appears, beside a picture with no alternative text or with
      // one that holds part of it or another name, as the name without its size, or the name beside a label of
      // `Go to` and the name, with a slash in it; after an icon to save the item, named by half the words of a badge
      // the item shows; after a gallery's picture link every item holds, though the item shows that label as a
      // caption; after one whose label names each photo and that leads to the picture's file, with a caption that
      // shows that label or without, or to the page itself, by a fragment or by the page's path where the page's
      // links resolve against its site's root; where the item's link is a hash route to its view; and where
      // Readability keeps every item. As before: the item shows its name beside its picture, in capitals, with a
      // word emphasized and a badge, broken in two lines, written straight after the link, or within the label, as
      // `View` and the name; the picture's alternative text gives the whole label; the label is the item's address;
      // or a link of the item shows text, here a brand's, which is taken for its title link as listings are found
      // (`Pages.labelFormOf`).
      const cases: ReadonlyArray<{ readonly options: Pages.ListingOptions; readonly named: boolean }> = [
        { options: { titleIn: "labelOnly" }, named: true },
        { options: { titleIn: "labelOnlyDescribed" }, named: true },
        { options: { titleIn: "labelShortAlt" }, named: true },
        { options: { titleIn: "labelSlashed" }, named: true },
        { options: { titleIn: "labelOnly", saveIcon: true }, named: true },
        { options: { titleIn: "labelOnly", enlargeLink: "shared" }, named: true },
        { options: { titleIn: "labelOnly", evenItems: true }, named: true },
        { options: { titleIn: "labelHalfAlt" }, named: true },
        { options: { titleIn: "labelOnly", saveIcon: true, saveBadge: true }, named: true },
        { options: { titleIn: "labelOnly", enlargeLink: "captioned" }, named: true },
        { options: { titleIn: "labelOnly", enlargeLink: "numbered" }, named: true },
        { options: { titleIn: "labelOnly", enlargeLink: "named" }, named: true },
        { options: { titleIn: "labelVariant" }, named: true },
        { options: { titleIn: "labelBesideAlt" }, named: true },
        { options: { titleIn: "labelOnly", enlargeLink: "numberedCaptioned" }, named: true },
        { options: { titleIn: "labelOnly", enlargeLink: "pagePath", rootBase: true }, named: true },
        { options: { titleIn: "labelOnly", routed: true }, named: true },
        { options: { titleIn: "label" }, named: false },
        { options: { titleIn: "label", enlargeLink: "shared" }, named: false },
        { options: { titleIn: "labelShouted" }, named: false },
        { options: { titleIn: "labelEmphasized" }, named: false },
        { options: { titleIn: "labelBroken" }, named: false },
        { options: { titleIn: "labelBare" }, named: false },
        { options: { titleIn: "labelAction" }, named: false },
        { options: { titleIn: "labelAddress" }, named: false },
        { options: { titleIn: "labelOnly", brandLink: true }, named: false }
      ]
      for (const shape of Pages.listingShapes) {
        for (const mode of ["http", "headless"] as const) {
          for (const { named, options } of cases) {
            const label = `${shape.name} in ${mode}, ${JSON.stringify(options)}`
            const { titleIn } = options
            if (!Pages.isLabelForm(titleIn)) {
              assert.fail(label)
              continue
            }
            const { markdown = "", text = "" } = yield* render(
              Pages.listingWithLongItem(shape, options),
              ["markdown", "text"],
              { mode }
            )
            Pages.listedTitles.forEach((title, index) => {
              const form = Pages.labelFormOf(titleIn, title, index)
              const picture = `![${form.alt}](https://example.com/images/thumb-${index}.jpg)`
              const to = options.routed === true ? `${pageUrl}#/items/${index}` : `https://example.com/items/${index}`
              const link = named ? `[${picture} ${form.label}](${to})` : `[${picture}](${to})`
              assert.include(markdown, link, `${label}: ${markdown}`)
              if (named) {
                assert.strictEqual(markdown.split(form.label).length - 1, 1, `${label}: ${title}`)
                assert.include(text, `${form.label} by harbor_${index}`, `${label}: ${text}`)
              } else if (options.titleIn !== "labelBroken") {
                // The name once, where the item shows it, and nowhere else; a name broken in two lines is in none.
                const shown = options.titleIn === "labelShouted" ? title.toUpperCase() : title
                const times = form.after === "" ? 0 : 1
                assert.strictEqual(text.split(shown).length - 1, times, `${label}: ${title}`)
              }
            })
            // No other label is written, and a caption once an item.
            const count = Pages.listedTitles.length
            const shown = {
              "Enlarge photo": options.enlargeLink === "captioned" || options.enlargeLink === "numberedCaptioned"
                ? count
                : 0,
              "Go to": named && titleIn === "labelBesideAlt" ? count : 0
            }
            for (const [unnamed, times] of Object.entries(shown)) {
              assert.strictEqual(markdown.split(unnamed).length - 1, times, `${label}: ${unnamed}`)
            }
            assert.notInclude(markdown, "View ", label)
          }
        }
      }
    }))

  it.effect("names the item of each of two listings that share its picture link's label, in each", () =>
    Effect.gen(function*() {
      // `Willow Chair` comes first in both grids, in stock and made to order: a label more than one item of a listing
      // holds names none of them, as a gallery's does, but one item of each of two listings is each one's name.
      const chairs = [...Pages.chairGrids.inStock, ...Pages.chairGrids.madeToOrder]
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* render(Pages.chairsInTwoGrids, ["markdown", "text"], { mode })
        for (const format of ["markdown", "text"] as const) {
          const value = rendered[format] ?? ""
          const label = `${mode}, ${format}`
          chairs.forEach((chair, index) => {
            const times = chair === "Willow Chair" ? 2 : 1
            assert.strictEqual(occurrences(value, chair), times, `${label}: ${chair}: ${value}`)
            const link = `[![](https://example.com/images/${index}.jpg) ${chair}](https://example.com/items/${index})`
            if (format === "markdown") assert.include(value, link, label)
          })
        }
      }
    }))

  it.effect("gives each chair's name once where its card shows it, or an empty link of its card or its label wraps it", () =>
    Effect.gen(function*() {
      // With `cardImage`, `Card image: Willow Chair` beside a heading `Willow Chair`: the label holds the name the card
      // shows, half its words, so the card has its name. With `overlay`, an empty link over the card named `Willow
      // Chair`, which Markdown writes by its label, so the picture link is left as it is; text writes no empty link,
      // so it gives the name nowhere, as before. With `emphasizedWood`, the description's `willow`, emphasized, is the
      // prose's own and no name the card shows, so the picture link is named.
      for (const card of ["cardImage", "overlay", "emphasizedWood"] as const) {
        for (const mode of ["http", "headless"] as const) {
          const rendered = yield* render(Pages.chairsPage(card), ["markdown", "text"], { mode })
          for (const format of ["markdown", "text"] as const) {
            const value = rendered[format] ?? ""
            const label = `${card} in ${mode}, ${format}`
            assert.notInclude(value, "Card image", `${label}: ${value}`)
            Pages.chairGrids.inStock.forEach((chair, index) => {
              const times = card === "overlay" && format === "text" ? 0 : 1
              assert.strictEqual(occurrences(value, chair), times, `${label}: ${chair}: ${value}`)
              const link = `[![](https://example.com/images/${index}.jpg) ${chair}](https://example.com/items/${index})`
              if (card === "emphasizedWood" && format === "markdown") assert.include(value, link, label)
            })
          }
        }
      }
    }))

  it.effect("names each listed item of a pick the region of the page's heading is given with, once, the region whole", () =>
    Effect.gen(function*() {
      // The grid Readability takes stands beside the header with the page's heading and its notes, which the region
      // around the heading gives back: with four sentences a card and its price, the grid shows under half of the
      // region, named or not; with five and no price, under a thousand characters before its items are named, and
      // more after. The region is read against the pick as the page shows it, and its own copy of each card named as
      // the pick's is.
      for (const [sentences, priced] of [[4, true], [5, false]] as const) {
        const rendered = yield* render(Pages.catalogUnderNotes(sentences, priced), ["markdown", "text"])
        for (const format of ["markdown", "text"] as const) {
          const value = rendered[format] ?? ""
          const label = `${sentences} sentences, ${format}`
          for (const index of [0, 13]) assert.include(value, Pages.catalogNote(index), `${label}: ${value}`)
          Pages.catalogDesks.forEach((desk, index) => {
            assert.strictEqual(occurrences(value, desk), 1, `${label}: ${desk}: ${value}`)
            const picture = `https://example.com/images/${index}.jpg`
            if (format === "markdown") {
              assert.strictEqual(occurrences(value, picture), 1, `${label}: ${desk}: ${value}`)
              assert.include(value, `[![](${picture}) ${desk}](https://example.com/items/${index})`, label)
            }
          })
        }
      }
    }))

  it.effect("gives the cards beside a main region that leaves out the page's own heading, after the main content", () =>
    Effect.gen(function*() {
      // The page's heading over the cards names the page, outside the `<main>`: the `<main>` is a part of the content,
      // the guide, and the cards beside it, at a collection's address, are read as the page's own listing, which
      // follows the guide, in one list or in a carousel's wrappers; in two lists, whose items widen into a container
      // that holds the `<main>` too, the cards stand where the page shows them, above the guide.
      const shapes: ReadonlyArray<readonly [string, Pages.LampsPageOptions, "after" | "before"]> = [
        ["one list", {}, "after"],
        ["two lists", { splitCards: true }, "before"],
        ["a carousel", { carousel: true }, "after"]
      ]
      for (const [shape, options, cardsAre] of shapes) {
        for (const mode of ["headless", "http"] as const) {
          const label = `${shape}, ${mode}`
          const html = Pages.lampsAboveGuide("outside", options)
          const { markdown = "" } = yield* render(html, ["markdown"], { mode, url: lampsUrl })
          assert.include(markdown, Pages.lampGuideParagraph(3), `${label}: ${markdown}`)
          Pages.guideLamps.forEach((lamp, index) => {
            assert.include(markdown, `[${lamp}](https://example.com/lamps/${index + 1})`, `${label}: ${markdown}`)
            assert.strictEqual(occurrences(markdown, lamp), 1, `${label}: ${lamp}: ${markdown}`)
          })
          const cardsAt = markdown.indexOf(Pages.guideLamps[0] ?? "")
          assert.strictEqual(cardsAt > markdown.indexOf(Pages.lampGuideParagraph(0)), cardsAre === "after", label)
          assert.notInclude(markdown, "Copyright", label)
        }
      }
    }))

  it.effect("leaves the cards outside a main region where no heading of the page's own stands outside it before the region's end", () =>
    Effect.gen(function*() {
      // Each shape leaves the cards out, as before, though they are read at a collection's address: a `<main>` that
      // holds the page's heading bounds its content; a heading that does not name the page says nothing of where the
      // content is; a column after the `<main>` stands beside the content, not under its heading, whatever an open
      // dialog inside the `<main>` adds to the page or a dialog's own main region after it; a heading that names the
      // page less than the `<main>`'s own is not the page's; a heading in the page's footer, by its role, in its
      // navigation, or named by a drawing's title alone, is none; and cards under a heading that names them
      // recommended are no listing of the page's own, however far that heading stands from them, past a bar of
      // filters or a carousel's wrappers: another heading a reader sees stands between the page's and the cards.
      const recommended = {
        title: "Floor Lamp Buying Guide | Harbor Furniture",
        heading: "Floor Lamp Buying Guide",
        cardsHeading: "Recommended products"
      }
      const cases: ReadonlyArray<readonly [string, string]> = [
        ["heading in the main region", Pages.lampsAboveGuide("inMain")],
        ["heading naming something else", Pages.lampsAboveGuide("other")],
        ["cards after the main region", Pages.lampsAboveGuide("cardsAfter")],
        ["cards after a main region with a dialog", Pages.lampsAboveGuide("cardsAfter", { dialogInMain: true })],
        [
          "cards after the main region, before a dialog's main region",
          Pages.lampsAboveGuide("cardsAfter", { dialogMainAfter: true })
        ],
        [
          "the main region's heading names the page more",
          Pages.lampsAboveGuide("outside", { title: "Desk Lamps | Harbor Furniture", mainHeading: "Desk Lamps" })
        ],
        ["heading in the page's footer by its role", Pages.lampsAboveGuide("outside", { headingInContentInfo: true })],
        ["heading in the page's navigation", Pages.lampsAboveGuide("outside", { headingInNav: true })],
        ["a drawing's title and no page title", Pages.lampsAboveGuide("outside", { iconTitleOnly: true })],
        ["cards under a heading that names them recommended", Pages.lampsAboveGuide("outside", recommended)],
        [
          "recommended cards past a bar of filters",
          Pages.lampsAboveGuide("outside", { ...recommended, cardFilters: true })
        ],
        ["recommended cards in a carousel", Pages.lampsAboveGuide("outside", { ...recommended, carousel: true })]
      ]
      const givingCards: Array<string> = []
      for (const [label, html] of cases) {
        for (const mode of ["headless", "http"] as const) {
          const { markdown = "" } = yield* render(html, ["markdown"], { mode, url: lampsUrl })
          assert.include(markdown, Pages.lampGuideParagraph(1), `${label}, ${mode}: ${markdown}`)
          if (Pages.guideLamps.some((lamp) => markdown.includes(lamp))) givingCards.push(`${label}, ${mode}`)
        }
      }
      assert.deepStrictEqual(givingCards, [])
    }))

  it.effect("leaves the cards outside a main region under a heading, or before a main region, the browser drew nothing of", () =>
    Effect.gen(function*() {
      // What a stylesheet hides is no heading and no main region of the page's: where the browser says it drew
      // nothing of the page's only heading, nor of its name beside the store's name it drew, or of a second `<main>`
      // after the cards, the cards stay out.
      const branded = Pages.lampsAboveGuide("outside", { headingWithStore: true })
      const cases: ReadonlyArray<
        readonly [string, string, { readonly undrawn?: string; readonly undrawnText?: string }]
      > = [
        ["a hidden heading", Pages.lampsAboveGuide("outside", { headingHidden: true }), { undrawn: ".wide-only" }],
        ["a heading's hidden name beside the store's", branded, { undrawnText: ".branded" }],
        [
          "a hidden main region after the cards",
          Pages.lampsAboveGuide("cardsAfter", { narrowMainAfter: true }),
          { undrawn: ".narrow" }
        ]
      ]
      const givingCards: Array<string> = []
      for (const [label, html, undrawn] of cases) {
        const { markdown = "" } = yield* render(html, ["markdown"], { url: lampsUrl, drawn: drawnAs(html, undrawn) })
        assert.include(markdown, Pages.lampGuideParagraph(1), `${label}: ${markdown}`)
        if (Pages.guideLamps.some((lamp) => markdown.includes(lamp))) givingCards.push(label)
      }
      assert.deepStrictEqual(givingCards, [])
    }))

  it.effect(
    "asks the browser what it drew where a listing read under the page's heading follows the pick, and leaves out cards it drew nothing of",
    () =>
      Effect.gen(function*() {
        // A stylesheet hides the panel of cards: the browser is asked, says it drew nothing of them, and they stay out,
        // as before. Drawn, they are given after it is asked, on a page of 20,000 elements too, whose menu of links a
        // stylesheet hides; and a page with no such listing asks nothing.
        const cases: ReadonlyArray<readonly [string, string, string | undefined, number, boolean]> = [
          ["hidden cards", Pages.lampsAboveGuide("outside", { resultsHidden: true }), ".results", 1, false],
          ["hidden cards on a large page", largeLamps(true), ".results, .desktop-menu", 1, false],
          ["drawn cards", Pages.lampsAboveGuide("outside"), undefined, 1, true],
          ["drawn cards on a large page", largeLamps(false), ".desktop-menu", 1, true],
          ["no heading of the page's own", Pages.lampsAboveGuide("other"), undefined, 0, false]
        ]
        for (const [label, html, undrawn, asks, givesCards] of cases) {
          let asked = 0
          const drawing: Content.Drawing = {
            _tag: "Browser",
            drawn: Effect.sync(() => {
              asked++
              return drawnAs(html, undrawn === undefined ? {} : { undrawn })
            }),
            msLeft: Effect.succeed(600_000)
          }
          const { markdown = "" } = yield* inspectedAs(html, drawing, lampsUrl)
          assert.strictEqual(asked, asks, label)
          assert.include(markdown, Pages.lampGuideParagraph(1), `${label}: ${markdown}`)
          for (const lamp of Pages.guideLamps) {
            assert.strictEqual(markdown.includes(lamp), givesCards, `${label}: ${lamp}`)
          }
        }
      }),
    60_000
  )

  it.effect(
    "gives the pick without the listing read under the page's heading where the browser cannot say what it drew",
    () =>
      Effect.gen(function*() {
        // A stylesheet hides the panel of cards and the browser cannot say what it drew, on a page of 20,000 elements
        // too: the render given in place of the one with what it drew holds the guide, and none of the cards, which no
        // main region vouches for.
        for (
          const [label, html] of [["a page", Pages.lampsAboveGuide("outside", { resultsHidden: true })], [
            "a large page",
            largeLamps(true)
          ]] as const
        ) {
          let asked = 0
          const drawing: Content.Drawing = {
            _tag: "Browser",
            drawn: Effect.sync(() => {
              asked++
              return undefined
            }),
            msLeft: Effect.succeed(600_000)
          }
          const { markdown = "" } = yield* inspectedAs(html, drawing, lampsUrl)
          assert.strictEqual(asked, 1, label)
          assert.include(markdown, Pages.lampGuideParagraph(1), `${label}: ${markdown}`)
          for (const lamp of Pages.guideLamps) assert.notInclude(markdown, lamp, `${label}: ${lamp}`)
        }
      }),
    60_000
  )

  it.effect("gives only the cards the page's heading leads, before the main region's end", () =>
    Effect.gen(function*() {
      // A second panel under a heading of its own, as recommendations, is not the page heading's, though its cards
      // join the first panel's in one listing; nor are cards after the `<main>` in the same wrapper, though the wrapper
      // holds the cards before it too. The first eight cards are given, each once, and none of the last eight.
      const cases: ReadonlyArray<readonly [string, Pages.LampsPageOptions]> = [
        ["recommendations in a second panel", { splitCards: true, secondPanelHeading: "Recommended products" }],
        ["cards on both sides of the guide", { cardsAroundGuide: true }]
      ]
      for (const [shape, options] of cases) {
        for (const mode of ["headless", "http"] as const) {
          const label = `${shape}, ${mode}`
          const { markdown = "" } = yield* render(Pages.lampsAboveGuide("outside", options), ["markdown"], {
            mode,
            url: lampsUrl
          })
          assert.include(markdown, Pages.lampGuideParagraph(3), `${label}: ${markdown}`)
          Pages.guideLamps.forEach((lamp, index) => {
            assert.strictEqual(occurrences(markdown, lamp), index < 8 ? 1 : 0, `${label}: ${lamp}: ${markdown}`)
          })
        }
      }
      // Where the browser drew nothing of the first panel, the second panel's recommendations are not given either.
      const html = Pages.lampsAboveGuide("outside", { splitCards: true, secondPanelHeading: "Recommended products" })
      const { markdown = "" } = yield* render(html, ["markdown"], {
        url: lampsUrl,
        drawn: drawnAs(html, { undrawn: ".results:not(.second)" })
      })
      assert.include(markdown, Pages.lampGuideParagraph(3), markdown)
      for (const lamp of Pages.guideLamps) assert.notInclude(markdown, lamp, markdown)
    }))

  it.effect("gives the cards after a main region that holds the page's heading, where a count or page links stand beside them", () =>
    Effect.gen(function*() {
      // The `<main>` holds the page's heading and its guide, which Readability picks; the cards stand after it, with
      // a count of results above them, page links below them, or a count among their own sort links, in the sort
      // `<nav>` or beside it in one toolbar, and follow the guide, each once, in every Mode, read at an address that
      // names no collection: the sign beside the cards makes them the page's own.
      const shapes: ReadonlyArray<readonly [string, Pages.LampsAfterGuideOptions]> = [
        ["count", { beside: "count" }],
        ["page links", { beside: "pageLinks" }],
        ["a count in the sort links' nav", { beside: "none", countAmongSortLinks: "sortNav" }],
        ["a count beside the sort links' nav in one toolbar", { beside: "none", countAmongSortLinks: "toolbar" }]
      ]
      for (const [shape, options] of shapes) {
        for (const mode of ["http", "headless", "headed"] as const) {
          const label = `${shape}, ${mode}`
          const { markdown = "" } = yield* render(Pages.lampsAfterGuide(options), ["markdown"], {
            mode,
            url: guideUrl
          })
          assert.include(markdown, Pages.lampGuideParagraph(3), `${label}: ${markdown}`)
          Pages.guideLamps.forEach((lamp, index) => {
            assert.include(markdown, `[${lamp}](https://example.com/lamps/${index + 1})`, `${label}: ${markdown}`)
            assert.strictEqual(occurrences(markdown, lamp), 1, `${label}: ${lamp}: ${markdown}`)
          })
          const cardsAt = markdown.indexOf(Pages.guideLamps[0] ?? "")
          assert.isAbove(cardsAt, markdown.indexOf(Pages.lampGuideParagraph(3)), label)
          assert.notInclude(markdown, "Copyright", label)
        }
      }
    }))

  it.effect("leaves the cards after a main region that holds the page's heading out where nothing beside them makes them its own", () =>
    Effect.gen(function*() {
      // Each shape leaves the cards out, as before: with neither a count nor page links beside them, even at a
      // collection's address, which speaks of what the `<main>` holds, or with a count in the page's footer or page
      // links before the `<main>`, which are not beside them, or with only a count in navigation beside them, as a menu
      // of departments or a cart says; in a panel whose class names a footer; under a heading that names them
      // recommended, also beside a button, or past a bar of sort links, a sort form or a toolbar of sort buttons, each
      // under its own heading, or beside a button and past a bar of sort links or a toolbar; with only a cart's count in
      // a site banner after the `<main>`; in an open dialog.
      const cases: ReadonlyArray<readonly [string, Pages.LampsAfterGuideOptions, string]> = [
        ["nothing beside the cards", { beside: "none" }, lampsUrl],
        ["a count in the page's footer", { beside: "none", countInFooter: true }, guideUrl],
        ["page links before the main region", { beside: "none", pageLinksBeforeMain: true }, guideUrl],
        ["a panel named a footer", { inNamedFooter: true }, guideUrl],
        ["cards under a heading that names them recommended", { cardsHeading: "Recommended products" }, guideUrl],
        [
          "recommended cards past a bar of sort links",
          { cardsHeading: "Recommended products", sortLinks: true },
          guideUrl
        ],
        [
          "recommended cards past a bar of sort links under its own heading",
          { cardsHeading: "Recommended products", sortLinks: true, sortHeading: true },
          guideUrl
        ],
        [
          "recommended cards past a sort form under its own heading",
          { cardsHeading: "Recommended products", sortControls: "form" },
          guideUrl
        ],
        [
          "recommended cards past a toolbar of sort buttons under its own heading",
          { cardsHeading: "Recommended products", sortControls: "buttons" },
          guideUrl
        ],
        [
          "recommended cards under a heading beside a button",
          { cardsHeading: "Recommended products", headingBesideButton: true },
          guideUrl
        ],
        [
          "recommended cards under a heading beside a button, past a bar of sort links under its own heading",
          { cardsHeading: "Recommended products", headingBesideButton: true, sortLinks: true, sortHeading: true },
          guideUrl
        ],
        [
          "recommended cards under a heading beside a button, past a toolbar of sort buttons under its own heading",
          { cardsHeading: "Recommended products", headingBesideButton: true, sortControls: "buttons" },
          guideUrl
        ],
        ["a count in a cart button in a site banner after the main region", {
          beside: "none",
          cartBannerAfterMain: true
        }, guideUrl],
        ["a count in a menu of other departments", { beside: "none", countInNavigation: "departments" }, guideUrl],
        ["a count in a cart's navigation", { beside: "none", countInNavigation: "cart" }, guideUrl],
        ["a count in a footer in a wrapper beside the cards", { beside: "none", countInWrappedFooter: true }, guideUrl],
        ["a count in a panel named a footer beside the cards", { beside: "none", countInFooterPanel: true }, guideUrl],
        ["cards in an open dialog", { inDialog: true }, guideUrl]
      ]
      const givingCards: Array<string> = []
      for (const [label, options, url] of cases) {
        for (const mode of ["http", "headless", "headed"] as const) {
          const { markdown = "" } = yield* render(Pages.lampsAfterGuide(options), ["markdown"], { mode, url })
          assert.include(markdown, Pages.lampGuideParagraph(1), `${label}, ${mode}: ${markdown}`)
          if (Pages.guideLamps.some((lamp) => markdown.includes(lamp))) givingCards.push(`${label}, ${mode}`)
        }
      }
      assert.deepStrictEqual(givingCards, [])
    }))

  it.effect("gives none of a recommended row of the same design that follows the cards after a main region holding the page's heading", () =>
    Effect.gen(function*() {
      // Four lamps under `Recommended products` follow the counted cards in a panel of their own, their items joined
      // into one listing: the cards up to that heading are the listing's, each once, and none of the four.
      for (const options of [{ recommendedAfter: true }]) {
        for (const mode of ["http", "headless", "headed"] as const) {
          const label = `${JSON.stringify(options)}, ${mode}`
          const { markdown = "" } = yield* render(Pages.lampsAfterGuide(options), ["markdown"], { mode, url: guideUrl })
          for (const lamp of Pages.guideLamps) assert.strictEqual(occurrences(markdown, lamp), 1, `${label}: ${lamp}`)
          for (const lamp of Pages.recommendedLamps) assert.notInclude(markdown, lamp, `${label}: ${markdown}`)
        }
      }
    }))

  it.effect("gives the cards after a main region that holds the page's heading whole, past a heading of their own or a side panel's", () =>
    Effect.gen(function*() {
      // The last four of the counted cards follow an entry that holds `Also in stock`, a heading of the results' own;
      // or a side panel headed `Recommended reading` stands between the `<main>` and the cards, its heading its own:
      // each card is given once.
      for (const options of [{ groupHeading: true }, { asideBefore: true }]) {
        for (const mode of ["http", "headless", "headed"] as const) {
          const label = `${JSON.stringify(options)}, ${mode}`
          const { markdown = "" } = yield* render(Pages.lampsAfterGuide(options), ["markdown"], { mode, url: guideUrl })
          for (const lamp of Pages.guideLamps) assert.strictEqual(occurrences(markdown, lamp), 1, `${label}: ${lamp}`)
        }
      }
    }))

  it.effect("keeps each stated limit of the cards after a main region holding the page's heading as it stands", () =>
    Effect.gen(function*() {
      // Each shape is a stated limit of the rule, pinned as it stands so that a change to the rule shows here: a short
      // review's page links beside uncounted cards make them the page's own; a second main region a stylesheet hides,
      // a count outside the section that holds the cards, a range in place of a count, and a recommended heading in a
      // side panel drawn as a plain `<div>` keep them out; a panel named a footer that holds more than half the page,
      // all the cards, or its cards in `<article>`s is read as content; recommendations after a divider in the cards'
      // own list come with them; a counted list in the `<main>` comes in their place.
      const cases: ReadonlyArray<readonly [string, Pages.LampsAfterGuideOptions, boolean]> = [
        ["a short review's page links beside uncounted cards", { beside: "none", reviewPagesBeside: true }, true],
        ["a second main region a stylesheet hides after the cards", { hiddenMainAfter: true }, false],
        ["the count outside the section that holds the cards", { listInSection: true }, false],
        ["a range above the cards in place of a count", { rangeCount: true }, false],
        ["a recommended heading in a side panel drawn as a plain div", { asideBefore: true, asideAsDiv: true }, false],
        [
          "a panel named a footer beside a one-paragraph guide",
          { inNamedFooter: true, shortGuide: true, namedFooterCopyright: true },
          true
        ],
        [
          "a panel named a footer holding all the cards",
          { inNamedFooter: true, namedFooterCards: "allCards", namedFooterCopyright: true },
          true
        ],
        [
          "a panel named a footer whose cards are articles",
          { inNamedFooter: true, namedFooterCards: "articles", namedFooterCopyright: true },
          true
        ]
      ]
      const wrong: Array<string> = []
      for (const [label, options, givesCards] of cases) {
        const lamps = options.inNamedFooter === true && options.namedFooterCards !== "allCards"
          ? Pages.guideLamps.slice(0, 6)
          : Pages.guideLamps
        for (const mode of ["http", "headless", "headed"] as const) {
          const { markdown = "" } = yield* render(Pages.lampsAfterGuide(options), ["markdown"], { mode, url: guideUrl })
          const given = lamps.filter((lamp) => markdown.includes(lamp)).length
          if (given !== (givesCards ? lamps.length : 0)) wrong.push(`${label}, ${mode}: ${given} of ${lamps.length}`)
        }
      }
      for (const mode of ["http", "headless", "headed"] as const) {
        const { markdown = "" } = yield* render(Pages.lampsAfterGuide({ recommendedInList: true }), ["markdown"], {
          mode,
          url: guideUrl
        })
        const given = [...Pages.guideLamps, ...Pages.recommendedLamps].filter((lamp) => markdown.includes(lamp)).length
        if (given !== 20) wrong.push(`recommendations after a divider in the cards' list, ${mode}: ${given} of 20`)
        const { markdown: guides = "" } = yield* render(
          Pages.lampsAfterGuide({ guideCardsInMain: true }),
          ["markdown"],
          {
            mode,
            url: guideUrl
          }
        )
        const lamps = Pages.guideLamps.filter((lamp) => guides.includes(lamp)).length
        if (!guides.includes("Choosing a lamp, part 6") || lamps !== 0) {
          wrong.push(
            `a counted list in the main region, ${mode}: guides ${
              guides.includes("Choosing a lamp, part 6")
            }, ${lamps} lamps`
          )
        }
      }
      assert.deepStrictEqual(wrong, [])
    }))

  it.effect("gives none of a store's products after a main region holding its heading where only a declared list of them stands", () =>
    Effect.gen(function*() {
      // A stated limit, pinned as it stands: with no count or page links beside the products, a declaration of the
      // page as a collection whose list names each product and its address does not make them the page's own.
      const list = Array.from({ length: 60 }, (_, index) => ({
        "@type": "ListItem",
        position: index + 1,
        url: `https://example.com/products/${index + 1}`,
        name: Pages.storeProductName(index)
      }))
      const declaration = `<script type="application/ld+json">${
        JSON.stringify({
          "@context": "https://schema.org",
          "@type": "CollectionPage",
          mainEntity: { "@type": "ItemList", itemListElement: list }
        })
      }</script>`
      for (const mode of ["http", "headless", "headed"] as const) {
        const { markdown = "" } = yield* render(
          Pages.storeListing({ productsAfterMain: true, withoutSortBar: true, head: declaration }),
          ["markdown"],
          { mode, url: "https://example.com/category/garden-tools" }
        )
        assert.include(markdown, "tested by our own growers", mode)
        assert.notInclude(markdown, Pages.storeProductName(0), `${mode}: ${markdown}`)
      }
    }))

  it.effect("gives no card of a listing's template that stands after a main region holding the page's heading", () =>
    Effect.gen(function*() {
      // The `<main>` holds fifteen cards after its guide; the last card of their design stands alone after it, beside
      // a count: it is no listing of the page's own, and only such a listing is read there.
      for (const mode of ["http", "headless", "headed"] as const) {
        const { markdown = "" } = yield* render(Pages.lampsAfterGuide({ lastCardAfter: true }), ["markdown"], {
          mode,
          url: guideUrl
        })
        for (const lamp of Pages.guideLamps.slice(0, 15)) assert.include(markdown, lamp, `${mode}: ${markdown}`)
        assert.notInclude(markdown, Pages.guideLamps[15] ?? "", `${mode}: ${markdown}`)
      }
    }))

  it.effect(
    "asks the browser what it drew of cards after a main region holding the page's heading, and leaves out what it drew nothing of",
    () =>
      Effect.gen(function*() {
        // Where what the browser drew is known, cards a stylesheet hides stay out; where it is not, the browser is
        // asked, once, and gives the cards it drew, and none it drew nothing of.
        const hidden = Pages.lampsAfterGuide({ resultsHidden: true })
        const { markdown: known = "" } = yield* render(hidden, ["markdown"], {
          url: guideUrl,
          drawn: drawnAs(hidden, { undrawn: ".results" })
        })
        assert.include(known, Pages.lampGuideParagraph(1), known)
        for (const lamp of Pages.guideLamps) assert.notInclude(known, lamp, known)
        const cases: ReadonlyArray<readonly [string, string, string | undefined, boolean]> = [
          ["hidden cards", hidden, ".results", false],
          ["drawn cards", Pages.lampsAfterGuide(), undefined, true]
        ]
        for (const [label, html, undrawn, givesCards] of cases) {
          let asked = 0
          const drawing: Content.Drawing = {
            _tag: "Browser",
            drawn: Effect.sync(() => {
              asked++
              return drawnAs(html, undrawn === undefined ? {} : { undrawn })
            }),
            msLeft: Effect.succeed(600_000)
          }
          const { markdown = "" } = yield* inspectedAs(html, drawing, guideUrl)
          assert.strictEqual(asked, 1, label)
          assert.include(markdown, Pages.lampGuideParagraph(1), `${label}: ${markdown}`)
          for (const lamp of Pages.guideLamps) {
            assert.strictEqual(markdown.includes(lamp), givesCards, `${label}: ${lamp}`)
          }
        }
      }),
    60_000
  )

  it.effect("gives the whole page where Readability picks a card under the page's heading outside its main region", () =>
    Effect.gen(function*() {
      // The pick, a card of eight paragraphs, stands outside the main region, which the page then gives whole, as
      // before: the cards read under the heading do not take its place and leave out the guide.
      for (const mode of ["headless", "http"] as const) {
        const html = Pages.lampsAboveGuide("outside", { longFirstCard: true })
        const { markdown = "" } = yield* render(html, ["markdown"], { mode, url: lampsUrl })
        for (const index of [0, 1]) assert.include(markdown, Pages.lampGuideParagraph(index), `${mode}: ${markdown}`)
        assert.include(markdown, Pages.lampCardParagraph(7), `${mode}: ${markdown}`)
      }
    }))

  it.effect("gives the listing inside the main region, not one read under the page's heading outside it", () =>
    Effect.gen(function*() {
      // The comparisons inside the `<main>` follow the guide, as before, nine as the page's largest listing, four as a
      // listing of its own at its collection's address; the sixteen cards under the heading outside it do not take
      // their place, in one list or in two, whose items together widen into a wrapper that holds the `<main>` too.
      for (const splitCards of [false, true]) {
        for (const count of [9, 4]) {
          for (const mode of ["headless", "http"] as const) {
            const label = `${splitCards ? "two lists" : "one list"}, ${count}, ${mode}`
            const html = Pages.lampsAboveGuide("outside", { comparisonsInMain: count, splitCards })
            const { markdown = "" } = yield* render(html, ["markdown"], { mode, url: lampsUrl })
            assert.include(markdown, Pages.lampGuideParagraph(3), `${label}: ${markdown}`)
            for (let index = 0; index < count; index += 1) {
              assert.include(markdown, Pages.lampComparison(index), `${label}: ${index}: ${markdown}`)
            }
          }
        }
      }
    }))

  it.effect("gives every post of a feed whose longest post shows an icon link, or holds a hidden link, named by its aria-label before its title link", () =>
    Effect.gen(function*() {
      // The icon's link is the post's own button, and the hidden link no reader's, not its title: the post's title
      // link sits where the others' do, beside an icon whose label the post shows nowhere also where that title link
      // is itself named only by its label.
      for (const shape of Pages.listingShapes) {
        for (const mode of ["http", "headless"] as const) {
          const cases = [
            { editIcon: true },
            { editIcon: true, titleIn: "cover" },
            { hiddenLink: true, titleIn: "cover" }
          ] as const
          for (const options of cases) {
            const label = `${shape.name} in ${mode}, ${JSON.stringify(options)}`
            const rendered = yield* render(
              Pages.listingWithLongItem(shape, { authorHeadings: true, ...options }),
              ["markdown", "text"],
              { mode }
            )
            assertListed(rendered, label)
          }
        }
      }
    }))

  it.effect("writes once, as its link, the title of each item whose link is drawn over the card and named by its aria-label", () =>
    Effect.gen(function*() {
      for (const shape of Pages.listingShapes) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${shape.name} in ${mode}`
          // Beside an icon to save each item, a link that holds nothing too, whose label no text shows, or not; and
          // the link drawn over the card holding nothing, or only an empty element it is styled by, or the card's
          // title in a paragraph of its own, or in a heading beside a badge.
          for (const titleIn of ["cover", "spannedCover", "paragraphCover", "badgedCover"] as const) {
            for (const saveIcon of [false, true]) {
              const each = `${label}, ${titleIn}, save icon ${saveIcon}`
              const rendered = yield* render(
                Pages.listingWithLongItem(shape, { titleIn, saveIcon }),
                ["markdown", "text"],
                { mode }
              )
              assertListed(rendered, each)
              for (const title of Pages.listedTitles) {
                assert.strictEqual((rendered.markdown ?? "").split(title).length - 1, 1, `${each}: ${title}`)
              }
            }
          }
        }
      }
    }))

  it.effect("links a listed item's heading only to that item's own link named by its aria-label", () =>
    Effect.gen(function*() {
      // Items whose title links show text; the first also holds an empty link named `Details`, and the second item
      // has a plain heading, `Details`.
      for (const shape of Pages.listingShapes) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${shape.name} in ${mode}`
          const { markdown = "" } = yield* render(
            Pages.listingWithLongItem(shape, { strayLabel: true }),
            ["markdown"],
            { mode }
          )
          // The first item's link stays its own, before the second item, whose heading stays plain text.
          const second = markdown.indexOf(Pages.listedTitles[1] ?? "")
          const link = markdown.indexOf("[Details](https://example.com/items/0/details)")
          assert.isTrue(link >= 0 && link < second, `${label}: ${markdown}`)
          assert.include(markdown.slice(second), "Details", label)
          assert.notInclude(markdown.slice(second), "[Details]", label)
        }
      }
    }))

  it.effect("leaves a listed item's empty link named by its aria-label in place where only a paragraph's prose or code shows its label", () =>
    Effect.gen(function*() {
      for (const shape of Pages.listingShapes) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${shape.name} in ${mode}`
          const { markdown = "" } = yield* render(
            Pages.listingWithLongItem(shape, { labelInCode: true }),
            ["markdown"],
            { mode }
          )
          assert.include(markdown, "[Details](https://example.com/items/0/details)", `${label}: ${markdown}`)
          assert.include(markdown, "Open the `Details` panel to view availability.", `${label}: ${markdown}`)
          assert.include(markdown, "See **Details** for sizes.", `${label}: ${markdown}`)
        }
      }
    }))

  it.effect("keeps in a listing widened to a later batch an item it found whose title is given as few of the others give theirs", () =>
    Effect.gen(function*() {
      // The longest item, whose text the main content is picked from, titled by a picture link named by its
      // aria-label among items whose title links show text, in the first of two batches.
      for (const shape of Pages.listingShapes.filter((each) => each.item !== "tr")) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${shape.name} in ${mode}`
          const { markdown = "" } = yield* render(
            Pages.listingWithLongItem(shape, { split: true, firstLabeled: true }),
            ["markdown"],
            { mode }
          )
          for (const title of Pages.listedTitles) assert.include(markdown, title, `${label}: ${markdown}`)
        }
      }
    }))

  it.effect("leaves out of a listing tiles titled by a picture link beside items of which one titles itself so", () =>
    Effect.gen(function*() {
      // Category tiles drawn with the items' tag and class, each a picture link named by its aria-label in an
      // `<h3>`, beside items whose title links show text in an `<h3>`, but for the last item's, a picture link as the
      // tiles' are: a kind of title one item of six holds is not the listing's.
      for (const shape of Pages.listingShapes.filter((each) => each.item !== "tr")) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${shape.name} in ${mode}`
          const { markdown = "" } = yield* render(
            Pages.listingWithLongItem(shape, { ofKindBefore: "headedTiles", lastLabeled: true }),
            ["markdown"],
            { mode }
          )
          for (const title of Pages.listedTitles) assert.include(markdown, title, label)
          assert.notInclude(markdown, "Category 3", `${label}: ${markdown}`)
        }
      }
    }))

  it.effect("leaves out of a listing the elements of its items' kind beside it whose titles are given otherwise", () =>
    Effect.gen(function*() {
      // A menu of the site's sections beside items whose links are drawn over them and named by their aria-label,
      // or tiles of its categories, each a picture link named so, beside items whose title links show text: both
      // drawn with the items' own tag and class.
      // Their links placed as the items' are, too: the menu's beside cover links of no class, the tiles' in a heading.
      const cases = [
        ["menu", "cover"],
        ["menu", "plainCover"],
        ["tiles", "heading"],
        ["headedTiles", "heading"]
      ] as const
      for (const [ofKindBefore, titleIn] of cases) {
        for (const shape of Pages.listingShapes.filter((each) => each.item !== "tr")) {
          for (const mode of ["http", "headless"] as const) {
            const label = `${ofKindBefore}, ${shape.name} in ${mode}`
            const rendered = yield* render(
              Pages.listingWithLongItem(shape, { ofKindBefore, titleIn }),
              ["markdown", "text"],
              { mode }
            )
            assertListed(rendered, label)
            assert.notInclude(rendered.markdown ?? "", ofKindBefore === "menu" ? "Section 3" : "Category 3", label)
          }
        }
      }
    }))

  it.effect("gives a listing whose items are each one link around a whole card as title links above their text", () =>
    Effect.gen(function*() {
      for (const shape of Pages.listingShapes) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${shape.name} in ${mode}`
          for (
            const [cardLink, beforeTitle, summaries] of [
              ["heading", undefined, false],
              ["div", undefined, false],
              ["div", "badge", false],
              ["div", "byline", false],
              ["div", "longByline", false],
              ["div", undefined, true],
              ["text", undefined, false]
            ] as const
          ) {
            const about = `${label}, title in ${cardLink}${beforeTitle === undefined ? "" : ` after a ${beforeTitle}`}${
              summaries ? ", with summaries" : ""
            }`
            const rendered = yield* render(Pages.listingWithLongItem(shape, { cardLink, beforeTitle, summaries }), [
              "markdown",
              "text"
            ], { mode })
            assertListed(rendered, about)
            // No link's text runs on past its title into the card's byline and text, nor is a badge the link.
            assert.notMatch(rendered.markdown ?? "", /\[[^\]]{100,}\]\(/, about)
            assert.notInclude(rendered.markdown ?? "", "[Local News]", about)
          }
        }
      }
    }))

  it.effect("gives every post of a feed whose longest post holds headings of its author's own, which name no page", () =>
    Effect.gen(function*() {
      // Under its own title's link, in a heading or not, whatever words the page's title shares with them, and
      // whatever the page's own heading.
      for (const title of ["r/tidepools", "Tidepools: Community News and Updates"]) {
        for (
          const [pageHeading, titleIn] of (["h1", "h2", "none"] as const).flatMap((level) =>
            (["heading", "div"] as const).map((place) => [level, place] as const)
          )
        ) {
          for (const shape of Pages.listingShapes) {
            for (const mode of ["http", "headless"] as const) {
              const label =
                `${shape.name}, titled ${title}, page heading ${pageHeading}, title in ${titleIn}, in ${mode}`
              const options = { authorHeadings: true, title, pageHeading, titleIn }
              const rendered = yield* mainContentOutcomes(
                render(Pages.listingWithLongItem(shape, options), ["markdown", "text"], { mode })
              )
              assert.deepStrictEqual(rendered.outcomes, ["found"], label)
              assertListed(rendered.value, label, pageHeading)
            }
          }
        }
      }
    }))

  it.effect("gives every item of a listing that Readability builds its pick around and then leaves most of out", () =>
    Effect.gen(function*() {
      // With descriptions each long enough to be a pick, longer than the other cards together, or each short.
      for (const descriptions of ["long", "longer", "short"] as const) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${descriptions} descriptions in ${mode}`
          const rendered = yield* mainContentOutcomes(
            render(Pages.eventCalendar({ descriptions }), ["markdown", "text"], { mode })
          )
          assert.deepStrictEqual(rendered.outcomes, ["found"], label)
          assertCalendar(rendered.value, label)
        }
      }
    }))

  it.effect("keeps what such a pick holds beside the listing's items, once each, where the page shows it", () =>
    Effect.gen(function*() {
      // The event a notice comes after, or before, where it stands.
      const layouts = [
        { options: { notices: "around" }, after: "Tide pool walk 50" },
        { options: { notices: "around", flat: true }, after: "Tide pool walk 50" },
        { options: { notices: "between" }, after: "Tide pool walk 2", before: "Lantern regatta 3" },
        // Before an item the pick holds nothing of, after the described ones or among them.
        { options: { notices: "between", noticeBefore: 3 }, after: "Lantern regatta 3", before: "Net mending class 4" },
        // As text of its own, which Readability puts in a paragraph it makes.
        ...(["text", "div"] as const).map((noticeAs) => ({
          options: { notices: "between" as const, noticeBefore: 3, noticeAs },
          after: "Lantern regatta 3",
          before: "Net mending class 4"
        })),
        {
          options: { notices: "between", noticeBefore: 1, undescribed: 1 },
          after: "Shanty night 1",
          before: "Tide pool walk 2"
        },
        // Between two groups of items, the second of which the pick left out whole.
        { options: { notices: "split" }, after: "Net mending class 4", before: "Shanty night 5" }
      ] as const
      for (const { options, after, ...rest } of layouts) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${JSON.stringify(options)} in ${mode}`
          const rendered = yield* render(Pages.eventCalendar(options), ["markdown", "text"], { mode })
          assertCalendar(rendered, label)
          const { markdown = "" } = rendered
          const at = (text: string) => markdown.indexOf(text)
          const [above = "", other = ""] = Pages.calendarNotices
          for (const notice of [above, other]) assert.strictEqual(at(notice), markdown.lastIndexOf(notice), label)
          assert.isAbove(at(above), -1, label)
          assert.isBelow(at(above), at("[Shanty night 1]("), label)
          assert.isAbove(at(other), at(`[${after}](`), label)
          if ("before" in rest) assert.isBelow(at(other), at(`[${rest.before}](`), label)
        }
      }
    }))

  it.effect("gives every item of such a listing whose items are each one link around a card", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.eventCalendar({ cardLinks: true }), ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        assertCalendar(rendered.value, mode)
      }
    }))

  it.effect("gives every item of such a listing whose first items are ones the pick holds nothing of", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.eventCalendar({ undescribedFirst: true }), ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        assertCalendar(rendered.value, mode)
      }
    }))

  it.effect("keeps a part beside the content inside an item it restores that is not a box of links, as an access note", () =>
    Effect.gen(function*() {
      for (const accessNotes of ["sentence", "compact"] as const) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${accessNotes} in ${mode}`
          const rendered = yield* render(Pages.eventCalendar({ accessNotes }), ["markdown", "text"], { mode })
          assertCalendar(rendered, label)
          for (
            const [index, name] of [[1, Pages.calendarEvents[1] ?? ""], [7, Pages.calendarEvents[7] ?? ""]] as const
          ) {
            const note = accessNotes === "compact" ? Pages.compactAccessNote : Pages.accessNote(name)
            const { markdown = "" } = rendered
            assert.include(markdown, `${note} [${Pages.accessLink}](https://example.com/events/${index}/access)`, label)
          }
        }
      }
    }))

  it.effect("leaves out a box beside the content inside each item it restores, as related links", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* render(Pages.eventCalendar({ related: true }), ["markdown", "text"], { mode })
        assertCalendar(rendered, mode)
        assert.notInclude(rendered.text ?? "", Pages.relatedEvent, mode)
      }
    }))

  it.effect("gives a listing whose items are the page's body's own children", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const page = Pages.listingWithLongItem(Pages.listingShapes[0]!, { bare: true })
        const { markdown = "" } = yield* render(page, ["markdown"], { mode })
        Pages.listedTitles.forEach((title, index) =>
          assert.include(markdown, `[${title}](https://example.com/items/${index})`, mode)
        )
      }
    }))

  it.effect("gives a feed that draws its posts in two groups of three", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* render(Pages.listingWithLongItem(Pages.listingShapes[0]!, { split: true }), [
          "markdown",
          "text"
        ], { mode })
        assertListed(rendered, mode)
      }
    }))

  it.effect("leaves out items of the listing's template in a box of their own beside it", () =>
    Effect.gen(function*() {
      for (const box of ["aside", "section", "complementary", "between"] as const) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${box} in ${mode}`
          const options = box === "between" ? { recommendedBetween: true } : { recommended: box }
          const rendered = yield* render(Pages.listingWithLongItem(Pages.listingShapes[0]!, options), [
            "markdown",
            "text"
          ], { mode })
          assertListed(rendered, label)
          for (const title of Pages.recommendedTitles) assert.notInclude(rendered.text ?? "", title, label)
        }
      }
    }))

  it.effect("leaves out an advertisement among the items that is one link around its card, with no element around it", () =>
    Effect.gen(function*() {
      for (const shape of Pages.listingShapes.filter((each) => each.item !== "tr")) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${shape.name} in ${mode}`
          const rendered = yield* render(Pages.listingWithLongItem(shape, { bareAdvert: true }), ["markdown", "text"], {
            mode
          })
          assertListed(rendered, label)
          assert.notInclude(rendered.text ?? "", "Buy a boat today", label)
        }
      }
    }))

  it.effect("gives the whole page when the item Readability picks is too short to be taken, not the listing", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.listingWithLongItem(Pages.listingShapes[0]!, { shortPickBesideDirectory: true }), ["text"], {
            mode
          })
        )
        assert.deepStrictEqual(rendered.outcomes, ["tooLittle"], mode)
        const { text = "" } = rendered.value
        assert.include(text, "Selling a used sounding line", mode)
        assert.include(text, Pages.departmentLine.replace("7", "29"), mode)
      }
    }))

  it("gives Readability's pick, not the listing, to a search without listings, as the Verdict's is", () => {
    for (const listings of [false, true]) {
      const { document } = parseHTML(Pages.listingWithLongItem(Pages.listingShapes[0]!))
      const main = mainContentOf(document, new URL(pageUrl), {
        scriptsRan: true,
        listings,
        pageUrl: new URL(pageUrl),
        declared: { ownWork: false, listing: false }
      })
      const text = main?.element.textContent ?? ""
      assert.include(text, "I logged the north jetty's gauge", `listings: ${listings}`)
      if (listings) assert.include(text, "Selling a used sounding line", "listings: true")
      else assert.notInclude(text, "Selling a used sounding line", "listings: false")
    }
  })

  it.effect("keeps an article that holds lists of links, a long step among its steps and its further reading", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(render(Pages.howToWithLinkedSteps, ["text"], { mode }))
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        const { text = "" } = rendered.value
        for (
          const shown of [
            "A tide gauge is simple to read",
            "three times a minute apart",
            "Log the reading",
            "Keep the log dry"
          ]
        ) {
          assert.include(text, shown, mode)
        }
        assert.notInclude(text, "Copyright Coastal Notes", mode)
      }
    }))

  it.effect("keeps an article laid out in one of the alike blocks of a page, the others lists of stories", () =>
    Effect.gen(function*() {
      for (const [headingInBlock, previews] of [[true, false], [false, false], [false, true]] as const) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${headingInBlock ? "heading in its block" : "heading above"}${
            previews ? ", stories with previews," : ""
          } in ${mode}`
          const page = Pages.articleAmongAlikeBlocks(headingInBlock, previews)
          const rendered = yield* mainContentOutcomes(render(page, ["text"], { mode }))
          assert.deepStrictEqual(rendered.outcomes, ["found"], label)
          // Stories that show more text than the article follow it, on a page that declares nothing of itself.
          assertArticleKept(rendered.value.text ?? "", previews ? storiesShown : 0, label)
          const { text = "" } = yield* render(declaredAs(page, declaredArticle), ["text"], { mode })
          assertArticleKept(text, 0, `${label}, declared an article`)
        }
      }
    }))

  it.effect("keeps such an article whose block links its author, whatever its title or the links by its heading", () =>
    Effect.gen(function*() {
      for (
        const [heading, title] of [
          ["How tides work", "How tides work"],
          ["How tides work", "Guide to tides | Coastal Notes"],
          ["潮汐是如何形成的", "潮汐是如何形成的_海洋百科"],
          ["Как устроены приливы", "Как устроены приливы"],
          ["How tides work", ""]
        ] as const
      ) {
        for (const around of ["none", "section", "sectionHeading", "permalink"] as const) {
          for (const logo of [false, true]) {
            for (const mode of ["http", "headless"] as const) {
              const label = `${heading}, titled "${title}", ${around} around it, logo ${logo}, in ${mode}`
              const page = Pages.bylinedArticleAmongAlikeBlocks(heading, title, around, logo)
              const rendered = yield* mainContentOutcomes(render(page, ["text"], { mode }))
              assert.deepStrictEqual(rendered.outcomes, ["found"], label)
              // Its stories show previews, so they follow it where the page declares nothing of itself.
              assertArticleKept(rendered.value.text ?? "", storiesShown, label)
              const { text = "" } = yield* render(declaredAs(page, declaredArticle), ["text"], { mode })
              assertArticleKept(text, 0, `${label}, declared an article`)
            }
          }
        }
      }
    }))

  it.effect("gives every item whole where Readability keeps each item's text but leaves out most of their titles", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.describedStoreListing(), ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        for (const format of ["markdown", "text"] as const) {
          const given = rendered.value[format] ?? ""
          for (let index = 0; index < 60; index++) {
            assert.isAtLeast(
              wholeNames(given, Pages.storeProductName(index)),
              1,
              `${mode}, ${format}, product ${index}`
            )
            assert.include(given, Pages.storeProductPrice(index), `${mode}, ${format}, product ${index}`)
          }
          for (let index = 0; index < 6; index++) {
            const sentence = Pages.storeProductSentence(index)
            assert.strictEqual(given.split(sentence).length - 1, 10, `${mode}, ${format}, ${sentence}`)
          }
        }
      }
    }))

  it.effect("keeps the pick where its items show their titles as text, though it left out their title links", () =>
    Effect.gen(function*() {
      const cases: ReadonlyArray<Pages.DescribedStoreOptions> = [
        { description: "namedFirst" },
        { title: "hiddenCode", description: "namedFirst" },
        { names: "plain", description: "namedInSentence", count: 12 },
        { names: "plain", description: "sproutInSentence", count: 12 }
      ]
      for (const options of cases) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${JSON.stringify(options)}, ${mode}`
          const { markdown = "" } = yield* render(Pages.describedStoreListing(options), ["markdown"], { mode })
          assert.notInclude(markdown, "Add to cart", label)
          assert.notInclude(markdown, "FW-1", label)
          for (let index = 0; index < (options.count ?? 60); index++) {
            const name = Pages.describedProductName(index, options.names)
            assert.strictEqual(wholeNames(markdown, name), 1, `${label}, product ${index}`)
          }
        }
      }
    }))

  it.effect("leaves a listing whose items are named as the pick names them, and items that share one name with links of their own", () =>
    Effect.gen(function*() {
      // A picture link named by its label whose name the description shows, and a product's variants, each named
      // in its description: the pick keeps each name, so it is kept as it is, its buttons left out.
      const cases: ReadonlyArray<Pages.DescribedStoreOptions> = [
        { title: "labelOnly", description: "namedFirst" },
        { names: "same", description: "namedFirst" }
      ]
      for (const options of cases) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${JSON.stringify(options)}, ${mode}`
          const { markdown = "" } = yield* render(Pages.describedStoreListing(options), ["markdown"], { mode })
          assert.notInclude(markdown, "Add to cart", label)
          for (let index = 0; index < 60; index++) {
            const name = Pages.describedProductName(index, options.names)
            assert.isAtLeast(wholeNames(markdown, name), 1, `${label}, product ${index}`)
          }
        }
      }
    }))

  it.effect("gives back only titles left out as whole names, and the item's own title, whatever surrounds the grid and parts its texts", () =>
    Effect.gen(function*() {
      // A longer or suffixed model's name in each description; a maker's link before each name, one for every card
      // or one each; a price and rating that touch; one link around each picture and name; a long buying guide; a
      // second grid, styled apart, under a heading of its own.
      const cases: ReadonlyArray<Pages.DescribedStoreOptions> = [
        { description: "longerModel" },
        { description: "suffixedModel" },
        { makerLink: "shared" },
        { makerLink: "distinct", count: 12 },
        { touching: true },
        { title: "aroundPicture" },
        { guide: true, count: 12 },
        { secondGrid: true, count: 12 }
      ]
      for (const options of cases) {
        for (const mode of ["http", "headless"] as const) {
          const label = `${JSON.stringify(options)}, ${mode}`
          const { markdown = "" } = yield* render(Pages.describedStoreListing(options), ["markdown"], { mode })
          for (let index = 0; index < (options.count ?? 60) * (options.secondGrid === true ? 2 : 1); index++) {
            assert.isAtLeast(wholeNames(markdown, Pages.storeProductName(index)), 1, `${label}, product ${index}`)
          }
          if (options.guide === true) assert.include(markdown, "Step 12 of choosing a tool", label)
        }
      }
    }))

  it.effect("gives back once a listing whose items hold listings of their own, and nothing from beside it", () =>
    Effect.gen(function*() {
      // Shelves, each a section with a heading, a sentence and a grid: the shelves are a listing, and so is each
      // grid inside them, every one of them without its titles in the pick.
      for (const mode of ["http", "headless"] as const) {
        const { markdown = "", text = "" } = yield* render(
          Pages.describedStoreListing({ shelves: 4, count: 48 }),
          ["markdown", "text"],
          { mode }
        )
        for (const [format, given] of [["markdown", markdown], ["text", text]] as const) {
          const label = `${mode}, ${format}`
          for (let index = 0; index < 48; index++) {
            assert.strictEqual(wholeNames(given, Pages.storeProductName(index)), 1, `${label}, product ${index}`)
            assert.strictEqual(given.split(Pages.storeProductPrice(index)).length - 1, 1, `${label}, product ${index}`)
          }
          for (let shelf = 0; shelf < 4; shelf++) {
            assert.strictEqual(given.split(Pages.storeShelfSentence(shelf)).length - 1, 1, `${label}, shelf ${shelf}`)
          }
          assert.notInclude(given, "a made-up store", label)
        }
      }
    }))

  it.effect("keeps the pick where giving its items back for their titles would lose what it holds of them", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const folded = yield* render(Pages.describedStoreListing({ extra: "foldedCare" }), ["markdown", "text"], {
          mode
        })
        const guides = yield* render(Pages.describedStoreListing({ extra: "guides" }), ["markdown", "text"], { mode })
        for (const format of ["markdown", "text"] as const) {
          for (let index = 0; index < 60; index++) {
            assert.include(folded[format], Pages.storeCareNote(index), `${mode}, ${format}, product ${index}`)
          }
          for (const guide of Pages.storeGuides) {
            assert.strictEqual(guides[format]?.split(guide).length, 61, `${mode}, ${format}, ${guide}`)
          }
        }
        // Icons' links and folded diagrams, which hold no word of their own, the second ones beside a title link or
        // a product's picture that giving the items back would add.
        const icons = yield* render(Pages.describedStoreListing({ extra: "iconGuides", count: 12 }), ["markdown"], {
          mode
        })
        const diagrams = yield* render(Pages.describedStoreListing({ extra: "foldedDiagram" }), ["markdown"], { mode })
        const manuals = yield* render(Pages.describedStoreListing({ extra: "foldedManual", count: 12 }), ["markdown"], {
          mode
        })
        const pictured = yield* render(
          Pages.describedStoreListing({ title: "pictureInTitle", extra: "foldedDiagram", count: 12 }),
          ["markdown"],
          { mode }
        )
        // The card's own picture folded with a description, the card showing it with none.
        const described = yield* render(
          Pages.describedStoreListing({ title: "pictureInTitle", extra: "foldedPictureNote", count: 12 }),
          ["markdown"],
          { mode }
        )
        for (let index = 0; index < 12; index++) {
          for (let guide = 0; guide < 3; guide++) {
            assert.include(icons.markdown, `/products/${index + 1}/guide-${guide}`, `${mode}, product ${index}`)
          }
          assert.include(manuals.markdown, `/products/${index + 1}/manual"`, `${mode}, product ${index}`)
          assert.include(pictured.markdown, `Frost warning ${index + 1}]`, `${mode}, product ${index}`)
          assert.include(described.markdown, `Frost warning ${index + 1}]`, `${mode}, product ${index}`)
        }
        // One card of which the pick holds its picture and its folded diagram, and no text.
        const bare = yield* render(
          Pages.describedStoreListing({ bareFirst: true, extra: "foldedDiagram", extraOnly: 0, count: 12 }),
          ["markdown"],
          { mode }
        )
        assert.include(bare.markdown, "Frost warning 1]", mode)
        // A folded manual on one card of four shelves: that shelf's grid keeps its pick, and the others' titles
        // come back, though the shelves' own listing keeps its pick.
        const shelved = yield* render(
          Pages.describedStoreListing({ shelves: 4, count: 48, extra: "foldedManual", extraOnly: 0 }),
          ["markdown"],
          { mode }
        )
        assert.include(shelved.markdown, `/products/1/manual"`, mode)
        for (let index = 12; index < 48; index++) {
          assert.isAtLeast(
            wholeNames(shelved.markdown ?? "", Pages.storeProductName(index)),
            1,
            `${mode}, product ${index}`
          )
        }
        for (let index = 0; index < 60; index++) {
          assert.include(diagrams.markdown, `Frost warning ${index + 1}]`, `${mode}, product ${index}`)
        }
      }
    }))

  it.effect("gives a listing's titles back on a page whose linked data lists stories, names an article elsewhere, or features one", () =>
    Effect.gen(function*() {
      const graphs = [
        [{ "@type": "CollectionPage", url: pageUrl }, { "@type": "ItemList" }, { "@type": "NewsArticle" }],
        [{ "@type": "WebPage", url: pageUrl }, { "@type": "NewsArticle", url: "https://example.com/news/1" }],
        [{ "@type": "WebPage", url: pageUrl }, { "@type": "NewsArticle", "@id": "#featured-story" }],
        // A story at another view of the page, as hash routing names one.
        [{ "@type": "WebPage", url: pageUrl }, { "@type": "NewsArticle", url: `${pageUrl}#/featured-story` }],
        [{ "@type": "WebPage", url: pageUrl }, { "@type": "NewsArticle", url: `${pageUrl}#!/featured-story` }]
      ]
      // A catalog whose address names its category by its query, beside a story another query names.
      const catalogUrl = "https://example.com/browse?category=garden"
      const pages = [
        ...graphs.map((graph) => [graph, pageUrl] as const),
        [
          [{ "@type": "WebPage", url: catalogUrl }, {
            "@type": "NewsArticle",
            url: "https://example.com/browse?story=10"
          }],
          catalogUrl
        ] as const
      ]
      for (const [graph, url] of pages) {
        const head = linkedData({ "@context": "https://schema.org", "@graph": graph })
        for (const mode of ["http", "headless"] as const) {
          const { markdown = "" } = yield* render(Pages.describedStoreListing({ head }), ["markdown"], { mode, url })
          for (let index = 0; index < 60; index++) {
            assert.include(
              markdown,
              Pages.storeProductName(index),
              `${JSON.stringify(graph)}, ${mode}, product ${index}`
            )
          }
        }
      }
    }))

  it.effect("keeps the pick of a page that declares itself one work of its own, though its posts lost their posters' links", () =>
    Effect.gen(function*() {
      const threadUrl = "https://example.com/forum/rock-pools"
      const declarations: ReadonlyArray<readonly [string, string]> = [
        [`<meta property="og:type" content="article">`, pageUrl],
        [
          linkedData({ "@context": "https://schema.org", "@type": "DiscussionForumPosting", headline: "Rock pools" }),
          pageUrl
        ],
        [
          linkedData({ "@context": "https://schema.org", "@graph": [{ "@type": "WebSite" }, { "@type": "QAPage" }] }),
          pageUrl
        ],
        [linkedData({ "@type": "WebPage", mainEntity: { "@type": ["ProfilePage"] } }), pageUrl],
        [linkedData([{ "@type": "BreadcrumbList" }, { "@type": "NewsArticle" }]), pageUrl],
        [linkedData({ "@type": "https://schema.org/DiscussionForumPosting" }), pageUrl],
        [`<meta property="og:type" content="profile">`, pageUrl],
        // Its own address, whatever its `@id` says.
        [
          linkedData({ "@type": "DiscussionForumPosting", url: pageUrl, "@id": "https://example.com/threads/7" }),
          pageUrl
        ],
        // The thread's second page, whose main entity is the thread, named by its `@id`.
        [
          linkedData({
            "@graph": [
              { "@type": "WebPage", url: `${threadUrl}/page/2`, mainEntity: { "@id": `${threadUrl}#thread` } },
              {
                "@type": "DiscussionForumPosting",
                "@id": `${threadUrl}#thread`
              }
            ]
          }),
          `${threadUrl}/page/2`
        ],
        // The thread named by its `@id` as the page's main entity, its type and address given by nodes apart: a node
        // that only names it, or gives only its address, before the one that gives its type; the page itself named
        // only by a fragment.
        [
          linkedData({
            "@graph": [
              { "@type": "WebPage", url: pageUrl, mainEntity: { "@id": "#thread" } },
              { "@id": "#thread" },
              { "@type": "DiscussionForumPosting", "@id": "#thread" }
            ]
          }),
          pageUrl
        ],
        [
          linkedData({
            "@graph": [
              { "@type": "WebPage", url: pageUrl, mainEntity: { "@id": "#thread" } },
              { "@id": "#thread", url: pageUrl },
              { "@id": "#thread", "@type": "DiscussionForumPosting" }
            ]
          }),
          pageUrl
        ],
        [
          linkedData({
            "@graph": [
              { "@type": "WebPage", "@id": "#webpage", mainEntity: { "@id": "#thread" } },
              { "@type": "DiscussionForumPosting", "@id": "#thread" }
            ]
          }),
          pageUrl
        ],
        // A relative address, resolved against the page's base.
        [`<base href="/">${linkedData({ "@type": "DiscussionForumPosting", url: "blog/tides" })}`, pageUrl]
      ]
      const posts = `<div class="posts" itemscope itemtype="https://schema.org/DiscussionForumPosting">`
      // A thread whose microdata says so in its body: as its one outermost item, beside its footer's item, or as
      // its page's main entity; and so beside a related thread's teaser in an `<aside>`, or as its one outermost
      // item beside a story its footer recommends.
      const asMainEntity = Pages.forumThread("").replace(
        "<main>",
        `<main itemscope itemtype="https://schema.org/WebPage">`
      )
        .replace(`<div class="posts">`, posts.replace("itemscope", `itemprop="mainEntity" itemscope`))
      const microdata = [
        Pages.forumThread("").replace(`<div class="posts">`, posts),
        Pages.forumThread("").replace(`<div class="posts">`, posts).replace(
          "<footer>",
          `<footer itemscope itemtype="https://schema.org/Organization">`
        ),
        asMainEntity,
        asMainEntity.replace(
          "</main>",
          `</main>\n<aside itemscope itemtype="https://schema.org/DiscussionForumPosting"><a href="/forum/tide-tables">Related: tide tables for spring</a></aside>`
        ),
        Pages.forumThread("").replace(`<div class="posts">`, posts).replace(
          "<footer>",
          `<footer><div itemscope itemtype="https://schema.org/NewsArticle"><a href="/news/jetty">Recommended: the jetty's repair</a></div>`
        ),
        // Beside a footer's scope that names a story as its main entity, or a sidebar's that names a product.
        asMainEntity.replace(
          "<footer>",
          `<footer itemscope itemtype="https://schema.org/WebPage"><div itemprop="mainEntity" itemscope itemtype="https://schema.org/NewsArticle"><a href="/news/jetty">Recommended: the jetty's repair</a></div>`
        ),
        Pages.forumThread("").replace(`<div class="posts">`, posts).replace(
          "</main>",
          `</main>\n<aside itemscope itemtype="https://schema.org/ItemPage"><div itemprop="mainEntity" itemscope itemtype="https://schema.org/Product"><a href="/shop/net">A rock pool net</a></div></aside>`
        ),
        // A question's page whose main entity is the question; and the thread declared on the page's root.
        Pages.forumThread("").replace("<main>", `<main itemscope itemtype="https://schema.org/QAPage">`).replace(
          `<div class="posts">`,
          `<div class="posts" itemprop="mainEntity" itemscope itemtype="https://schema.org/Question">`
        ),
        Pages.forumThread("").replace(
          `<html lang="en">`,
          `<html lang="en" itemscope itemtype="https://schema.org/DiscussionForumPosting">`
        )
      ]
      const pages = [
        ...declarations.map(([head, url]) => [Pages.forumThread(head), url] as const),
        ...microdata.map((page) => [page, pageUrl] as const)
      ]
      for (const mode of ["http", "headless"] as const) {
        // A page that says nothing of what it is is read as a listing whose items lost their titles.
        const plain = yield* render(Pages.forumThread(""), ["markdown"], { mode })
        for (const poster of Pages.forumPosters) assert.include(plain.markdown, poster, mode)
        for (const [index, [page, url]] of pages.entries()) {
          const { markdown = "", text = "" } = yield* render(page, ["markdown", "text"], { mode, url })
          assert.include(markdown, "We counted the rock pools", `${mode}, declaration ${index}`)
          for (const poster of Pages.forumPosters) {
            assert.notInclude(markdown, poster, `${mode}, declaration ${index}`)
            assert.notInclude(text, poster, `${mode}, declaration ${index}`)
          }
        }
      }
    }))

  it.effect("gives back cards of a heading and a button that Readability leaves out, under their section's heading", () =>
    Effect.gen(function*() {
      // Each card of the second section is a heading and a paragraph that is one link, a button's: the link is too much
      // of the card's text for Readability, which keeps the section's heading alone. The first section's cards, which
      // each add a sentence, it keeps.
      // So too where each section is a `<section>` or a region, where the page hides a span inside each button's
      // paragraph, where a hidden link or an icon's link stands in a paragraph of its own before each button, and where
      // each section holds its heading and its cards right inside it, and where a hidden second heading follows the
      // section's heading in its wrapper; the heading once in each.
      const layouts: ReadonlyArray<Pages.GuidesHubOptions> = [
        {},
        { section: "section" },
        { section: "region" },
        { hiddenInButton: true },
        { beforeButton: "hiddenLink" },
        { beforeButton: "iconLink" },
        { section: "direct" },
        { section: "section", hiddenHeading: true }
      ]
      const modes: ReadonlyArray<ResolvedMode> = ["http", "headless"]
      for (const [mode, layout] of modes.flatMap((each) => layouts.map((one) => [each, one] as const))) {
        const rendered = yield* render(Pages.guidesHub(layout), ["markdown", "text"], { mode })
        for (const format of ["markdown", "text"] as const) {
          const value = rendered[format] ?? ""
          const label = `${mode}, ${JSON.stringify(layout)}, ${format}`
          assert.include(value, "Guides for every season", label)
          for (const [, title, text] of Pages.guideTopics) {
            assert.strictEqual(occurrences(value, title), 1, `${label}: ${title}: ${value}`)
            assert.strictEqual(occurrences(value, text), 1, `${label}: ${text}`)
          }
          assert.strictEqual(occurrences(value, "Start with the gardening basics"), 1, `${label}: ${value}`)
          const heading = value.indexOf("Start with the gardening basics")
          assert.isAbove(heading, value.indexOf("Wildlife Garden Lab"), `${label}: ${value}`)
          for (const [guide, title, button] of Pages.guideBasics) {
            assert.strictEqual(occurrences(value, title), 1, `${label}: ${title}: ${value}`)
            assert.strictEqual(occurrences(value, button), 1, `${label}: ${button}`)
            assert.isAbove(value.indexOf(title), heading, `${label}: ${title}`)
            if (format === "markdown") assert.include(value, `[${button}](https://example.com/guides/${guide})`, label)
          }
        }
      }
    }))

  it.effect("reads the cards of a heading and a button by what the browser drew, where it is known", () =>
    Effect.gen(function*() {
      // A hint a stylesheet hides inside each button's paragraph leaves the button all a reader sees of it, so the
      // cards are given; a second grid the browser drew nothing of, as a copy for other screens, is not given under its
      // heading.
      for (const section of [undefined, "section"] as const) {
        const layout = section === undefined ? { hintInButton: true } : { hintInButton: true, section }
        const hinted = Pages.guidesHub(layout)
        const shown = yield* render(hinted, ["markdown", "text"], {
          mode: "headless",
          drawn: drawnAs(hinted, { undrawn: ".hint" })
        })
        const plain = section === undefined ? Pages.guidesHub() : Pages.guidesHub({ section })
        const hidden = yield* render(plain, ["markdown", "text"], {
          mode: "headless",
          drawn: drawnAs(plain, { undrawn: ".basics" })
        })
        for (const format of ["markdown", "text"] as const) {
          const label = `${section ?? "div"}, ${format}`
          for (const [, title] of Pages.guideBasics) {
            assert.strictEqual(occurrences(shown[format] ?? "", title), 1, `${label}, hint: ${title}`)
            assert.notInclude(hidden[format] ?? "", title, `${label}, hidden grid`)
          }
          assert.include(hidden[format] ?? "", "Wildlife Garden Lab", `${label}, hidden grid`)
        }
      }
    }))

  it.effect("gives the cards of a heading and a button where the page shows them beside a note the pick kept, once", () =>
    Effect.gen(function*() {
      // A visitor's note in the section's container, between its first two cards or after its last, which Readability
      // keeps beside the section's heading: the cards go where the page shows them around it, and the note is given
      // once, not again inside a copy of the container, also where the cards are `<div>`s, which Readability removes
      // whole.
      const layouts: ReadonlyArray<Pages.GuidesHubOptions> = [
        { section: "direct", note: "after" },
        { section: "direct", note: "between" },
        { section: "direct", note: "after", divCards: true },
        { section: "direct", note: "between", divCards: true },
        { section: "section", note: "after" }
      ]
      const modes: ReadonlyArray<ResolvedMode> = ["http", "headless"]
      for (const [mode, layout] of modes.flatMap((each) => layouts.map((one) => [each, one] as const))) {
        const rendered = yield* render(Pages.guidesHub(layout), ["markdown", "text"], { mode })
        for (const format of ["markdown", "text"] as const) {
          const value = rendered[format] ?? ""
          const label = `${mode}, ${JSON.stringify(layout)}, ${format}`
          assert.strictEqual(occurrences(value, Pages.guideNote), 1, `${label}: ${value}`)
          const heading = value.indexOf("Start with the gardening basics")
          const note = value.indexOf(Pages.guideNote)
          Pages.guideBasics.forEach(([, title], index) => {
            assert.strictEqual(occurrences(value, title), 1, `${label}: ${title}: ${value}`)
            assert.isAbove(value.indexOf(title), heading, `${label}: ${title}`)
            if (layout.note === "between" && index > 0) assert.isAbove(value.indexOf(title), note, `${label}: ${title}`)
            else assert.isBelow(value.indexOf(title), note, `${label}: ${title}: ${value}`)
          })
        }
      }
    }))

  it.effect("reads a heading's place and a card's links by what the browser drew, where it is known", () =>
    Effect.gen(function*() {
      // A badge beside the section's heading, or a help block between it and the cards, that a stylesheet hides leaves
      // the heading right before the cards; an icon's link a stylesheet hides inside each card's heading is no link a
      // reader sees, so the button is still the card's only one.
      const cases: ReadonlyArray<readonly [Pages.GuidesHubOptions, string]> = [
        [{ besideHeading: "badge" }, ".badge"],
        [{ besideHeading: "help" }, ".help"],
        [{ iconInHeading: true }, ".print"],
        [{ section: "section", besideHeading: "badge" }, ".badge"],
        [{ section: "direct", besideHeading: "help" }, ".help"],
        [{ section: "section", iconInHeading: true }, ".print"]
      ]
      for (const [layout, undrawn] of cases) {
        const html = Pages.guidesHub(layout)
        const rendered = yield* render(html, ["markdown", "text"], {
          mode: "headless",
          drawn: drawnAs(html, { undrawn })
        })
        for (const format of ["markdown", "text"] as const) {
          const value = rendered[format] ?? ""
          const label = `${JSON.stringify(layout)}, ${format}`
          const heading = value.indexOf("Start with the gardening basics")
          for (const [, title] of Pages.guideBasics) {
            assert.strictEqual(occurrences(value, title), 1, `${label}: ${title}: ${value}`)
            assert.isAbove(value.indexOf(title), heading, `${label}: ${title}`)
          }
        }
      }
    }))
})

// Each of the box's six campsites is given once, linked to its own page, under the box's label.
const bookableGiven = (markdown: string, label: string) => {
  Pages.bookableCampsites.forEach((name, index) => {
    assert.include(markdown, `[${name}](${Pages.campsitePageOf(2001 + index, name)})`, `${label}: ${markdown}`)
    assert.strictEqual(occurrences(markdown, `[${name}]`), 1, `${label}: ${name}`)
  })
  assert.strictEqual(occurrences(markdown, "## Book a pitch\n"), 1, `${label}: ${markdown}`)
}

describe("Content.render, the cards of a listing's template", () => {
  it.effect("gives every card of the template the page shows in its other modules, each once, where the page shows it", () =>
    Effect.gen(function*() {
      // Only the feed is a listing; the lead cluster's and the topic sections' cards share its template, so they are
      // given with it, before it, as the page shows them.
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(Pages.storiesInModules(), ["markdown"], { mode })
        let last = -1
        Pages.moduleStories.forEach((story, index) => {
          assert.include(markdown, `[${story}](https://example.com/stories/${index + 1})`, `${mode}: ${markdown}`)
          assert.strictEqual(occurrences(markdown, story), 1, `${mode}: ${story}: ${markdown}`)
          assert.isAbove(markdown.indexOf(story), last, `${mode}: ${story}`)
          last = markdown.indexOf(story)
        })
      }
    }))

  it.effect("gives the cards of a section whose heading the main content keeps under that heading", () =>
    Effect.gen(function*() {
      // Readability keeps the topic sections' headings and nothing of their cards, which show their headline's link
      // alone: each card goes under its own section's heading, in the page's order, not beside the feed.
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(Pages.storiesInModules({ headlinesOnly: true }), ["markdown"], { mode })
        const headings = ["## Markets", "## Port", "## Energy", "## Towns", "## Latest"].map((heading) =>
          markdown.indexOf(heading)
        )
        Pages.moduleStories.slice(4, 12).forEach((story, index) => {
          const at = markdown.indexOf(`[${story}](https://example.com/stories/${index + 5})`)
          const topic = Math.floor(index / 2)
          assert.isAbove(at, headings[topic] ?? Infinity, `${mode}: ${story}: ${markdown}`)
          assert.isBelow(at, headings[topic + 1] ?? -1, `${mode}: ${story}: ${markdown}`)
          assert.strictEqual(occurrences(markdown, story), 1, `${mode}: ${story}: ${markdown}`)
        })
      }
    }))

  it.effect("gives a grid's cards that the page wraps in an element of another kind, with what they show", () =>
    Effect.gen(function*() {
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(Pages.laptopsWithSponsored(), ["markdown"], { mode })
        let last = -1
        Pages.gridLaptops.forEach((laptop, index) => {
          assert.include(markdown, `[${laptop}](https://example.com/laptops/${index + 1})`, `${mode}: ${markdown}`)
          assert.strictEqual(occurrences(markdown, laptop), 1, `${mode}: ${laptop}: ${markdown}`)
          assert.isAbove(markdown.indexOf(laptop), last, `${mode}: ${laptop}`)
          last = markdown.indexOf(laptop)
        })
        assert.strictEqual(occurrences(markdown, "Sponsored"), Pages.sponsoredLaptops.length, `${mode}: ${markdown}`)
      }
    }))

  it.effect("adds no card of the template that leads to another site, nor a menu's short entries", () =>
    Effect.gen(function*() {
      const html = Pages.storiesInModules({ partnerCards: true, menuOfTemplate: true })
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        assert.include(markdown, Pages.moduleStories[0] ?? "", `${mode}: ${markdown}`)
        for (const story of Pages.partnerStories) assert.notInclude(markdown, story, `${mode}: ${markdown}`)
        assert.notInclude(markdown, "](https://example.com/markets)", `${mode}: ${markdown}`)
      }
    }))

  it.effect("gives the cards of another design that lead to a listing's own kind of page, under their box's label, where the page shows them", () =>
    Effect.gen(function*() {
      // Among a ranked list's entries, a box labelled `Book a pitch` holds six cards of another design that lead to
      // campsites' own pages, too short to be a listing of their own: they follow the sixth entry, under the label as
      // a heading, each once, in every Mode; the boxes whose cards lead to tours' pages or to a search by a dish are
      // left out, as the box's `See all` link is.
      for (const mode of ["http", "headless", "headed"] as const) {
        const { markdown = "" } = yield* render(Pages.campsitesWithBoxes(), ["markdown"], { mode })
        for (const name of Pages.rankedCampsites) {
          assert.strictEqual(occurrences(markdown, `[${name}]`), 1, `${mode}: ${name}`)
        }
        Pages.bookableCampsites.forEach((name, index) => {
          assert.include(markdown, `[${name}](${Pages.campsitePageOf(2001 + index, name)})`, `${mode}: ${markdown}`)
          assert.strictEqual(occurrences(markdown, `[${name}]`), 1, `${mode}: ${name}`)
        })
        const label = markdown.indexOf("## Book a pitch\n")
        assert.isAbove(label, markdown.indexOf(`[${Pages.rankedCampsites[5] ?? ""}]`), `${mode}: ${markdown}`)
        assert.isBelow(label, markdown.indexOf(`[${Pages.bookableCampsites[0] ?? ""}]`), mode)
        assert.isBelow(
          markdown.indexOf(`[${Pages.bookableCampsites[5] ?? ""}]`),
          markdown.indexOf(`[${Pages.rankedCampsites[6] ?? ""}]`),
          mode
        )
        for (const other of [...Pages.campsiteWalks, ...Pages.campsiteDishes, "See all"]) {
          assert.notInclude(markdown, other, `${mode}: ${markdown}`)
        }
      }
    }))

  it.effect("gives no card of another design that shows only its link, or whose title is a count", () =>
    Effect.gen(function*() {
      // The same box drawn as a contents' links alone, or with each card titled by its count of reviews, as a number
      // of one digit or of three, or with its noun, names no card: none of the six campsites' pages is linked, in any
      // Mode.
      const shapes: ReadonlyArray<Pages.CampsitesOptions> = [
        { linksOnly: true },
        { countTitles: true },
        { countTitles: "large" },
        { countTitles: "reviews" },
        { countTitles: "short" }
      ]
      for (const options of shapes) {
        for (const mode of ["http", "headless", "headed"] as const) {
          const { markdown = "" } = yield* render(Pages.campsitesWithBoxes(options), ["markdown"], { mode })
          Pages.bookableCampsites.forEach((name, index) => {
            assert.notInclude(markdown, Pages.campsitePageOf(2001 + index, name), `${JSON.stringify(options)}, ${mode}`)
          })
          assert.notInclude(markdown, "## Book a pitch", `${JSON.stringify(options)}, ${mode}`)
        }
      }
    }))

  it.effect("gives no card of another design from a box whose label names its cards recommended", () =>
    Effect.gen(function*() {
      // The box's label, a plain text beside its `See all` link, alone or with another action beside it, or beside
      // actions whose text is longer than its own, or itself a link, alone or in a heading of the cards' titles' rank,
      // or over a subtitle, names its cards recommended: they are beside the page's content, not of it, as under a
      // heading that says so, and none of the six is given, in any Mode.
      const shapes: ReadonlyArray<Pages.CampsitesOptions> = [
        { moreActions: 0 },
        { moreActions: 1 },
        { actions: ["See all", "Manage recommendations"] },
        { actions: ["Browse all recommendations"] },
        { labelLinked: "link" },
        { labelLinked: "heading" },
        { subtitle: "Based on the campsites you saved for this trip." }
      ]
      for (const options of shapes) {
        for (const mode of ["http", "headless", "headed"] as const) {
          const label = `${JSON.stringify(options)}, ${mode}`
          const page = Pages.campsitesWithBoxes({ label: "Recommended for you", ...options })
          const { markdown = "" } = yield* render(page, ["markdown"], { mode })
          Pages.bookableCampsites.forEach((name, index) => {
            assert.notInclude(markdown, Pages.campsitePageOf(2001 + index, name), `${label}: ${markdown}`)
          })
          // Over a subtitle, the box's head reads as the page's text, which stays; no heading is made of it.
          assert.notInclude(markdown, options.subtitle === undefined ? "Recommended for you" : "# Recommended", label)
          for (const name of Pages.rankedCampsites) assert.strictEqual(occurrences(markdown, `[${name}]`), 1, label)
        }
      }
    }))

  it.effect("gives the cards of another design whose links lead to their one page by other addresses or hold one the page does not draw", () =>
    Effect.gen(function*() {
      // Each `Reserve` link carries a tracking query, or each title link and `Reserve` link a tracking query of its
      // own value, or both carry one query with a space in a value and the `Reserve` link a tracking key after it, the
      // query's keys in one order or in two: they still lead to the campsite's own page, in every Mode.
      const shapes: ReadonlyArray<Pages.CampsitesOptions> = [
        { trackedReserve: true },
        { trackedBoth: true },
        { areaQuery: true },
        { areaQuery: "reordered" }
      ]
      for (const options of shapes) {
        for (const mode of ["http", "headless", "headed"] as const) {
          const { markdown = "" } = yield* render(Pages.campsitesWithBoxes(options), ["markdown"], { mode })
          Pages.bookableCampsites.forEach((name, index) => {
            const page = Pages.campsitePageOf(2001 + index, name)
            assert.include(markdown, `[${name}](${page}`, `${JSON.stringify(options)}, ${mode}: ${markdown}`)
            assert.strictEqual(occurrences(markdown, `[${name}]`), 1, `${JSON.stringify(options)}, ${mode}: ${name}`)
          })
          assert.strictEqual(occurrences(markdown, "## Book a pitch\n"), 1, `${JSON.stringify(options)}, ${mode}`)
        }
      }
      // Each card holds a link to another campsite that the browser drew nothing of: in the browser's Modes, as it
      // drew the page, each card leads to its one campsite.
      const withOther = Pages.campsitesWithBoxes({ otherLink: true })
      for (const mode of ["headless", "headed"] as const) {
        const { markdown = "" } = yield* render(withOther, ["markdown"], {
          mode,
          drawn: drawnAs(withOther, { undrawn: ".elsewhere" })
        })
        bookableGiven(markdown, `undrawn link, ${mode}`)
        assert.notInclude(markdown, "North", mode)
      }
      // Each card opens with a link the browser drew nothing of, to a comparison of campsites or to a part of the
      // campsite's own page: as drawn, each card's title is its campsite's link.
      for (const leadLink of ["compare", "fragment"] as const) {
        const page = Pages.campsitesWithBoxes({ leadLink })
        for (const mode of ["headless", "headed"] as const) {
          const { markdown = "" } = yield* render(page, ["markdown"], {
            mode,
            drawn: drawnAs(page, { undrawn: ".lead" })
          })
          bookableGiven(markdown, `${leadLink} lead, ${mode}`)
        }
      }
    }))

  it.effect("gives no card of another design whose links lead to two items by their ids", () =>
    Effect.gen(function*() {
      // Each card's title link leads to the list of all campsites and its other links to two campsites by their ids,
      // named `id` or `ref`: three pages, so no card, in any Mode.
      for (const [byIds, key] of [[true, "?id="], ["ref", "?ref="]] as const) {
        for (const mode of ["http", "headless", "headed"] as const) {
          const { markdown = "" } = yield* render(Pages.campsitesWithBoxes({ byIds }), ["markdown"], { mode })
          assert.notInclude(markdown, key, `${key}, ${mode}: ${markdown}`)
          assert.notInclude(markdown, "## Book a pitch", `${key}, ${mode}`)
        }
      }
    }))

  it.effect("gives no card of another design of which the browser drew only its link", () =>
    Effect.gen(function*() {
      // The browser drew nothing of each card's score, line, reviews' link and `Reserve` link: as drawn, each shows
      // only its campsite's link, as a contents' entry, and none is given in the browser's Modes.
      const page = Pages.campsitesWithBoxes()
      for (const mode of ["headless", "headed"] as const) {
        const { markdown = "" } = yield* render(page, ["markdown"], {
          mode,
          drawn: drawnAs(page, { undrawn: ".mini > span, .mini > a:not(:first-child)" })
        })
        Pages.bookableCampsites.forEach((name, index) => {
          assert.notInclude(markdown, Pages.campsitePageOf(2001 + index, name), `${mode}: ${markdown}`)
        })
      }
    }))

  it.effect("gives the cards of another design in a box right before the listing's wrapper, under their box's label", () =>
    Effect.gen(function*() {
      // The box stands before the ranked list's wrapper in the same `<main>`, its `See all` a link or a button: its six
      // cards come before the first entry, under its label alone, each once, in every Mode.
      for (const actionButton of [false, true]) {
        for (const mode of ["http", "headless", "headed"] as const) {
          const at = `${actionButton ? "button" : "link"}, ${mode}`
          const page = Pages.campsitesWithBoxes({ boxBefore: true, actionButton })
          const { markdown = "" } = yield* render(page, ["markdown"], { mode })
          Pages.bookableCampsites.forEach((name, index) => {
            assert.include(markdown, `[${name}](${Pages.campsitePageOf(2001 + index, name)})`, `${at}: ${markdown}`)
            assert.strictEqual(occurrences(markdown, `[${name}]`), 1, `${at}: ${name}`)
          })
          for (const name of Pages.rankedCampsites) assert.strictEqual(occurrences(markdown, `[${name}]`), 1, at)
          const label = markdown.indexOf("## Book a pitch\n")
          assert.isAtLeast(label, 0, `${at}: ${markdown}`)
          assert.isBelow(label, markdown.indexOf(`[${Pages.bookableCampsites[0] ?? ""}]`), at)
          assert.isBelow(
            markdown.indexOf(`[${Pages.bookableCampsites[5] ?? ""}]`),
            markdown.indexOf(`[${Pages.rankedCampsites[0] ?? ""}]`),
            at
          )
          assert.notInclude(markdown, "See all", at)
        }
      }
    }))

  it.effect("gives no card of another design from a box after the listing's wrapper", () =>
    Effect.gen(function*() {
      // The same box stands after the ranked list's wrapper, where a page's footnotes and related rows stand: none of
      // its six cards is given, in any Mode, and the 16 entries each once.
      for (const mode of ["http", "headless", "headed"] as const) {
        const { markdown = "" } = yield* render(Pages.campsitesWithBoxes({ boxAfter: true }), ["markdown"], { mode })
        Pages.bookableCampsites.forEach((name, index) => {
          assert.notInclude(markdown, Pages.campsitePageOf(2001 + index, name), `${mode}: ${markdown}`)
        })
        for (const name of Pages.rankedCampsites) assert.strictEqual(occurrences(markdown, `[${name}]`), 1, mode)
      }
    }))

  it.effect("gives a box's label as its own line, without its action's text, and though the same words stand elsewhere", () =>
    Effect.gen(function*() {
      // The label is a text of its own beside the `See all` link; or the first entry's sentence, or the sixth's right
      // before the box, holds the same words in a span; or the label's words are written with a `<strong>` or a `<br>`
      // inside, or in elements of their own with spaces between them: in each, the box's heading is `Book a pitch`
      // alone, once, above its first card, in every Mode.
      const shapes: ReadonlyArray<Pages.CampsitesOptions> = [
        { labelBare: true },
        { labelInEntry: "first" },
        { labelInEntry: "sixth" },
        { labelMarkup: "strong" },
        { labelMarkup: "break" },
        { labelMarkup: "spaced" },
        { labelMarkup: "spacedEach" }
      ]
      for (const options of shapes) {
        for (const mode of ["http", "headless", "headed"] as const) {
          const label = `${JSON.stringify(options)}, ${mode}`
          const { markdown = "" } = yield* render(Pages.campsitesWithBoxes(options), ["markdown"], { mode })
          const heading = markdown.indexOf("## Book a pitch\n")
          assert.isAtLeast(heading, 0, `${label}: ${markdown}`)
          assert.strictEqual(occurrences(markdown, "## Book a pitch"), 1, label)
          assert.isAbove(heading, markdown.indexOf(`[${Pages.rankedCampsites[5] ?? ""}]`), label)
          assert.isBelow(heading, markdown.indexOf(`[${Pages.bookableCampsites[0] ?? ""}]`), label)
          assert.notInclude(markdown, "See all", label)
        }
      }
    }))

  it.effect("gives a box's label as the browser drew it", () =>
    Effect.gen(function*() {
      // The browser drew nothing of an `Extra ` run before the label's words: the heading is `Book a pitch`. It drew
      // nothing of a `<br>` inside a word: the heading is `Bookable pitches`, the word whole. It drew nothing of the
      // label's own text beside `See all`: no heading, and the six cards each once.
      const extra = Pages.campsitesWithBoxes({ labelMarkup: "extra" })
      const inWord = Pages.campsitesWithBoxes({ labelMarkup: "breakInWord" })
      const bare = Pages.campsitesWithBoxes({ labelBare: true })
      for (const mode of ["headless", "headed"] as const) {
        const whole = yield* render(inWord, ["markdown"], { mode, drawn: drawnAs(inWord, { undrawn: ".box-head br" }) })
        assert.strictEqual(
          occurrences(whole.markdown ?? "", "## Bookable pitches\n"),
          1,
          `br, ${mode}: ${whole.markdown}`
        )
        const { markdown = "" } = yield* render(extra, ["markdown"], {
          mode,
          drawn: drawnAs(extra, { undrawn: ".extra" })
        })
        assert.strictEqual(occurrences(markdown, "## Book a pitch\n"), 1, `extra, ${mode}: ${markdown}`)
        assert.notInclude(markdown, "Extra", `extra, ${mode}`)
        const unlabelled = yield* render(bare, ["markdown"], {
          mode,
          drawn: drawnAs(bare, { undrawnText: ".box-head" })
        })
        const text = unlabelled.markdown ?? ""
        assert.notInclude(text, "## Book a pitch", `bare, ${mode}: ${text}`)
        for (const name of Pages.bookableCampsites) {
          assert.strictEqual(occurrences(text, `[${name}]`), 1, `bare, ${mode}`)
        }
      }
    }))

  it.effect("writes a box's label once where the content keeps it, and makes no heading of a paragraph", () =>
    Effect.gen(function*() {
      // The box holds one card, so the content keeps its head, label and `See all` beside it; or the box opens with a
      // short paragraph beside `See all`: the label, or the paragraph, stands once, and no heading is made of it, in
      // every Mode.
      const shapes: ReadonlyArray<readonly [Pages.CampsitesOptions, string]> = [
        [{ oneCard: true }, "Book a pitch"],
        [{ shortIntro: true }, "These pitches open next month."]
      ]
      for (const [options, line] of shapes) {
        for (const mode of ["http", "headless", "headed"] as const) {
          const label = `${JSON.stringify(options)}, ${mode}`
          const { markdown = "" } = yield* render(Pages.campsitesWithBoxes(options), ["markdown"], { mode })
          assert.isAtMost(occurrences(markdown, line), 1, `${label}: ${markdown}`)
          assert.notInclude(markdown, `## ${line}`, label)
        }
      }
    }))

  it.effect("gives the cards of a box that opens with a paragraph, with no heading made of it", () =>
    Effect.gen(function*() {
      // The box opens with a paragraph of several lines, which is no label: its six cards are given, each once, and no
      // heading is put above them.
      for (const mode of ["http", "headless", "headed"] as const) {
        const { markdown = "" } = yield* render(Pages.campsitesWithBoxes({ introInBox: true }), ["markdown"], { mode })
        for (const name of Pages.bookableCampsites) {
          assert.strictEqual(occurrences(markdown, `[${name}]`), 1, `${mode}: ${name}`)
        }
        const before = markdown.slice(0, markdown.indexOf(`[${Pages.bookableCampsites[0] ?? ""}]`)).trimEnd().split(
          "\n"
        ).at(-1)
        assert.notMatch(before ?? "", /^#/, `${mode}: ${markdown}`)
      }
    }))

  it.effect("keeps what the main content held of a card where the card's copy would leave part of it out", () =>
    Effect.gen(function*() {
      // A menu of a story's other formats, which a card's copy leaves out as a box of links beside its content, and a
      // note a closed `<details>` folds, which it leaves out as unseen: the main content holds both, and keeps them.
      const menu = `<nav class="formats"><a href="/stories/5/audio">Audio version</a>` +
        `<a href="/stories/5/transcript">Transcript</a><a href="/stories/5/es">Spanish edition</a></nav>`
      const withMenu = edited(Pages.storiesInModules(), "<time>December 5</time>", `<time>December 5</time>${menu}`)
      const folded = edited(
        Pages.storiesInModules(),
        "<time>December 1</time>",
        "<details><summary>December 1</summary><p>Updated ferry opening schedule</p></details>"
      )
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(withMenu, ["markdown"], { mode })
        for (const format of ["Audio version", "Transcript", "Spanish edition"]) {
          assert.include(markdown, format, `${mode}: ${markdown}`)
        }
        assert.strictEqual(occurrences(markdown, Pages.moduleStories[4] ?? ""), 1, `${mode}: ${markdown}`)
        assert.include(markdown, `[${Pages.moduleStories[4]}](https://example.com/stories/5)`, `${mode}: ${markdown}`)
        const { markdown: foldedMarkdown = "" } = yield* render(folded, ["markdown"], { mode })
        assert.include(foldedMarkdown, "Updated ferry opening schedule", `${mode}: ${foldedMarkdown}`)
        assert.include(
          foldedMarkdown,
          `[${Pages.moduleStories[0]}](https://example.com/stories/1)`,
          `${mode}: ${foldedMarkdown}`
        )
      }
    }))

  it.effect("takes a card for given only where the main content holds its title link or a heading of its name", () =>
    Effect.gen(function*() {
      const stories = Pages.moduleStories
      // A link to story 5 in another story's summary, and a picture's link to story 6 with no text.
      const incidental = edited(
        edited(
          Pages.storiesInModules(),
          "Story 13: the harbor office",
          `Story 13: see <a href="/stories/5">earlier coverage</a>; the harbor office`
        ),
        `<a href="/stories/14">`,
        `<a href="/stories/6"><img alt="" src="/pictures/6.jpg"></a><a href="/stories/14">`
      )
      // Story 6 shares story 5's headline, at a link of its own.
      const sameName = edited(Pages.storiesInModules(), `<span>${stories[5]}</span>`, `<span>${stories[4]}</span>`)
      // A summary names the lead story's headline, and a longer headline holds story 6's.
      const mentioned = edited(
        edited(Pages.storiesInModules(), "Story 14: the harbor office", `Story 14: after "${stories[0]}", the office`),
        `<span>${stories[14]}</span>`,
        `<span>${stories[5]} for the third week</span>`
      )
      const linked = (index: number) => `[${stories[index]}](https://example.com/stories/${index + 1})`
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(incidental, ["markdown"], { mode })
        stories.forEach((_, index) => assert.include(markdown, linked(index), `${mode}: ${markdown}`))
        const { markdown: sameNameMarkdown = "" } = yield* render(sameName, ["markdown"], { mode })
        assert.include(sameNameMarkdown, linked(4), `${mode}: ${sameNameMarkdown}`)
        assert.include(
          sameNameMarkdown,
          `[${stories[4]}](https://example.com/stories/6)`,
          `${mode}: ${sameNameMarkdown}`
        )
        const { markdown: mentionedMarkdown = "" } = yield* render(mentioned, ["markdown"], { mode })
        assert.include(mentionedMarkdown, linked(0), `${mode}: ${mentionedMarkdown}`)
        assert.include(mentionedMarkdown, linked(5), `${mode}: ${mentionedMarkdown}`)
      }
    }))

  it.effect("gives once a story that a card of several stories holds and a card of its own gives too", () =>
    Effect.gen(function*() {
      const html = Pages.storiesInModules({ digestCard: true })
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        assert.include(markdown, `[${Pages.digestStory}](https://example.com/stories/21)`, `${mode}: ${markdown}`)
        Pages.moduleStories.forEach((story) =>
          assert.strictEqual(occurrences(markdown, story), 1, `${mode}: ${story}: ${markdown}`)
        )
      }
    }))

  it.effect("takes a card for given where the main content holds a link to it that shows its name", () =>
    Effect.gen(function*() {
      // Story 13's summary names story 5 by its headline, as a link to it.
      const html = edited(
        Pages.storiesInModules(),
        "Story 13: the harbor office",
        `Story 13: after <a href="/stories/5">${Pages.moduleStories[4]}</a>, the harbor office`
      )
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        assert.strictEqual(occurrences(markdown, Pages.moduleStories[4] ?? ""), 1, `${mode}: ${markdown}`)
      }
    }))

  it.effect("adds no card that leads to the page itself, nor a sign-up box, where the items are neither", () =>
    Effect.gen(function*() {
      const html = Pages.storiesInModules({ sectionCard: true, signUpCard: true })
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode, url: "https://example.com/business" })
        assert.include(markdown, `[${Pages.moduleStories[0]}](https://example.com/stories/1)`, `${mode}: ${markdown}`)
        assert.notInclude(markdown, `[${Pages.sectionCard}]`, `${mode}: ${markdown}`)
        assert.notInclude(markdown, Pages.signUpCard, `${mode}: ${markdown}`)
      }
    }))

  it.effect("adds no card for a story the main content gives already, whatever its own title link's line holds", () =>
    Effect.gen(function*() {
      // The first topic card, which Readability leaves out, is story 13's, which the feed gives, by a shorter headline
      // whose link stands beside a longer kicker.
      const kicker = "From the harbor office, the traders and the night crews on the quay this week"
      const html = edited(
        Pages.storiesInModules({ headlinesOnly: true }),
        `<a href="/stories/5"><span>${Pages.moduleStories[4]}</span></a></div>`,
        `<a href="/stories/13"><span>Fares hold</span></a> <span>${kicker}</span></div>`
      )
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        assert.strictEqual(occurrences(markdown, "](https://example.com/stories/13)"), 1, `${mode}: ${markdown}`)
      }
    }))

  it.effect("keeps each added card's byline that links where another card's or item's byline does", () =>
    Effect.gen(function*() {
      // Every topic card's label, and the first feed story's byline, links to the desk's page.
      const desk = `<a href="/desk/business">Business desk</a>`
      const html = edited(
        Pages.storiesInModules({ headlinesOnly: true }).replaceAll(
          `<span class="label">Business desk</span>`,
          `<span class="label">${desk}</span>`
        ),
        "Story 13: the harbor office",
        `<span class="byline">${desk}</span> Story 13: the harbor office`
      )
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        assert.strictEqual(
          occurrences(markdown, "[Business desk](https://example.com/desk/business)"),
          9,
          `${mode}: ${markdown}`
        )
      }
    }))

  it.effect("tells apart cards whose links are routes of one page", () =>
    Effect.gen(function*() {
      const html = Pages.storiesInModules().replaceAll(`href="/stories/`, `href="/reader#/stories/`)
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        Pages.moduleStories.forEach((story, index) =>
          assert.include(
            markdown,
            `[${story}](https://example.com/reader#/stories/${index + 1})`,
            `${mode}: ${markdown}`
          )
        )
      }
    }))

  it.effect("gives the cards under a heading the main content keeps in the page's order, and each under its own", () =>
    Effect.gen(function*() {
      const stories = Pages.moduleStories
      // Markets' cards in a wrapper Readability keeps, the second with a captioned picture in place of its label.
      const wrapped = edited(
        edited(
          Pages.storiesInModules({ headlinesOnly: true }),
          `<h2>Markets</h2><div class="extra-stories">`,
          `<h2>Markets</h2><div class="stories">`
        ),
        `${stories[5]}</span></a></div><span class="label">Business desk</span>`,
        `${stories[5]}</span></a></div><figure><figcaption>Night shift at the quay</figcaption></figure>`
      )
      // Markets' and Port's headings and cards in one section, one after another.
      const interleaved = Pages.storiesInModules({ headlinesOnly: true, interleavedTopics: true })
      const at = (markdown: string, index: number) =>
        markdown.indexOf(`[${stories[index]}](https://example.com/stories/${index + 1})`)
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(wrapped, ["markdown"], { mode })
        assert.isAbove(at(markdown, 4), markdown.indexOf("## Markets"), `${mode}: ${markdown}`)
        assert.isAbove(at(markdown, 5), at(markdown, 4), `${mode}: ${markdown}`)
        assert.isBelow(at(markdown, 5), markdown.indexOf("## Port"), `${mode}: ${markdown}`)
        const { markdown: interleavedMarkdown = "" } = yield* render(interleaved, ["markdown"], { mode })
        const port = interleavedMarkdown.indexOf("## Port")
        assert.isAbove(port, -1, `${mode}: ${interleavedMarkdown}`)
        for (const index of [4, 5]) {
          assert.isBelow(at(interleavedMarkdown, index), port, `${mode}: ${interleavedMarkdown}`)
        }
        for (const index of [6, 7]) {
          assert.isAbove(at(interleavedMarkdown, index), port, `${mode}: ${interleavedMarkdown}`)
        }
      }
    }))

  it.effect("gives a card after what the main content holds that the page shows before it, of any kind", () =>
    Effect.gen(function*() {
      // A box of the desk's words stands between the feed and two more cards: the cards go after it, not after the feed.
      const html = Pages.storiesInModules({ noteBeforeMore: true })
      // The box a plain `<div>` of its words, which Readability rewrites as a paragraph.
      const inDiv = edited(
        html,
        `<section class="desk"><h2>From the desk</h2><p>${Pages.newsroomNote}</p></section>`,
        `<div>${Pages.newsroomNote}</div>`
      )
      for (const mode of ["headless", "http"] as const) {
        for (const page of [html, inDiv]) {
          const { markdown = "" } = yield* render(page, ["markdown"], { mode })
          const note = markdown.indexOf(Pages.newsroomNote)
          assert.isAbove(note, -1, `${mode}: ${markdown}`)
          for (const story of Pages.moreStories) {
            assert.isAbove(markdown.indexOf(`[${story}]`), note, `${mode}: ${markdown}`)
          }
        }
      }
    }))

  it.effect("adds none of the cards under a heading that names them recommended, each in a wrapper of its own", () =>
    Effect.gen(function*() {
      const html = Pages.storiesInModules({ recommendedInWrappers: true })
      const heading = `<section class="more"><h2>Recommended stories</h2>`
      const end = `</ul></div></section>`
      // Both cards in one section below the heading, as a carousel.
      const carousel = edited(edited(html, heading, `${heading}<section class="carousel">`), end, `${end}</section>`)
      // Both cards in one section the heading labels.
      const labelled = edited(
        edited(
          html,
          heading,
          `<section class="more"><h2 id="recommended">Recommended stories</h2><section aria-labelledby="recommended">`
        ),
        end,
        `${end}</section>`
      )
      // The heading in a section of its own beside the section it labels, which holds both cards.
      const labelledBeside = edited(
        edited(
          html,
          heading,
          `<div class="more"><section class="more-heading"><h2 id="recommended">Recommended stories</h2></section>` +
            `<section aria-labelledby="recommended">`
        ),
        end,
        `${end}</div>`
      )
      for (const mode of ["headless", "http"] as const) {
        for (const page of [html, carousel, labelled, labelledBeside]) {
          const { markdown = "" } = yield* render(page, ["markdown"], { mode })
          assert.include(markdown, `[${Pages.moduleStories[0]}](https://example.com/stories/1)`, `${mode}: ${markdown}`)
          for (const story of Pages.recommendedStories) assert.notInclude(markdown, story, `${mode}: ${markdown}`)
        }
      }
    }))

  it.effect("adds the cards of a section beside a subsection under a heading that names its stories recommended", () =>
    Effect.gen(function*() {
      // Under Markets, a subsection of its own holds the heading, and each of Markets' two cards is in a section of its
      // own after it.
      const stories = Pages.moduleStories
      const html = edited(
        Pages.storiesInModules(),
        `<h2>Markets</h2><ul class="pair">${
          [4, 5].map((index) =>
            `<li class="story-card story-card--simple"><div class="headline"><a href="/stories/${index + 1}">` +
            `<span>${stories[index]}</span></a></div><time>December ${index + 1}</time></li>`
          ).join("")
        }</ul>`,
        `<h2>Markets</h2><section class="promo"><h3>Recommended stories</h3></section><ul class="pair">${
          [4, 5].map((index) =>
            `<section class="slot"><li class="story-card story-card--simple"><div class="headline">` +
            `<a href="/stories/${index + 1}"><span>${stories[index]}</span></a></div>` +
            `<time>December ${index + 1}</time></li></section>`
          ).join("")
        }</ul>`
      )
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        stories.forEach((story, index) =>
          assert.include(markdown, `[${story}](https://example.com/stories/${index + 1})`, `${mode}: ${markdown}`)
        )
      }
    }))

  it.effect("gives a card the label the page puts beside it in the card's own wrapper", () =>
    Effect.gen(function*() {
      // The label stands in the slot of each sponsored card, beside the card, not inside it.
      const html = Pages.laptopsWithSponsored().replaceAll(`<div class="sponsored">Sponsored</div>`, "").replaceAll(
        `<li class="sponsored-slot"><div class="sponsored-wrap">`,
        `<li class="sponsored-slot"><div class="sponsored">Sponsored</div><div class="sponsored-wrap">`
      )
      assert.strictEqual(occurrences(html, "Sponsored"), Pages.sponsoredLaptops.length)
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        Pages.gridLaptops.forEach((laptop, index) =>
          assert.include(markdown, `[${laptop}](https://example.com/laptops/${index + 1})`, `${mode}: ${markdown}`)
        )
        assert.strictEqual(occurrences(markdown, "Sponsored"), Pages.sponsoredLaptops.length, `${mode}: ${markdown}`)
      }
    }))

  it.effect("adds no card the browser drew nothing of", () =>
    Effect.gen(function*() {
      const html = Pages.storiesInModules()
      const { markdown = "" } = yield* render(html, ["markdown"], {
        drawn: drawnAs(html, { undrawn: ".cluster-list > li:first-child" })
      })
      assert.notInclude(markdown, Pages.moduleStories[0] ?? "", markdown)
      assert.include(markdown, `[${Pages.moduleStories[1]}](https://example.com/stories/2)`, markdown)
    }))

  it.effect("keeps the page's heading on top where a card added holds a heading of the page's name", () =>
    Effect.gen(function*() {
      // A card Readability leaves out, with a heading of the page's name beside its headline.
      const html = edited(
        Pages.storiesInModules({ headlinesOnly: true }),
        `${Pages.moduleStories[4]}</span></a></div>`,
        `${Pages.moduleStories[4]}</span></a></div><h2>Business</h2>`
      )
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        assert.isTrue(markdown.startsWith("# Business\n"), `${mode}: ${markdown}`)
        assert.include(markdown, `[${Pages.moduleStories[4]}](https://example.com/stories/5)`, `${mode}: ${markdown}`)
      }
    }))

  it.effect("asks the browser what it drew where cards are added, and leaves out a card it drew nothing of", () =>
    Effect.gen(function*() {
      const html = Pages.storiesInModules()
      let asked = 0
      const drawing: Content.Drawing = {
        _tag: "Browser",
        drawn: Effect.sync(() => {
          asked++
          return drawnAs(html, { undrawn: ".cluster-list > li:first-child" })
        }),
        msLeft: Effect.succeed(600_000)
      }
      const { markdown = "" } = yield* inspectedAs(html, drawing)
      assert.strictEqual(asked, 1)
      assert.notInclude(markdown, Pages.moduleStories[0] ?? "", markdown)
      assert.include(markdown, `[${Pages.moduleStories[1]}](https://example.com/stories/2)`, markdown)
    }))

  it.effect("searches once more, with places, to render again with what the browser drew", () =>
    Effect.gen(function*() {
      // On each path that asks what the browser drew, the first render searches without places, and the render made
      // again with its answer searches only with places, whose result it gives: what the browser drew is added, and
      // what it drew nothing of is left out.
      const cases: ReadonlyArray<
        readonly [string, string, string, string | undefined, ReadonlyArray<string>, ReadonlyArray<string>]
      > = [
        ["the region around the page's heading", eventWithHeldNotice, pageUrl, ".held-notice", [
          "12 Pier Street, Fernvale"
        ], ["Sold out"]],
        ["a listing read under the page's heading", Pages.lampsAboveGuide("outside"), lampsUrl, undefined, [
          Pages.guideLamps[0] ?? ""
        ], []],
        ["cards of a listing's template", Pages.storiesInModules(), pageUrl, ".cluster-list > li:first-child", [
          `[${Pages.moduleStories[1]}](https://example.com/stories/2)`
        ], [Pages.moduleStories[0] ?? ""]]
      ]
      for (const [label, html, url, undrawn, given, leftOut] of cases) {
        const drawn = drawnAs(html, undrawn === undefined ? {} : { undrawn })
        const { spans, value } = yield* spansOf(inspectedAs(html, browserGiving(drawn), url))
        const searches = (name: string) => spans.filter((span) => span.name === name).length
        assert.strictEqual(searches("Content.searchWithoutPlaces"), 1, label)
        assert.strictEqual(searches("Content.searchWithPlaces"), 1, label)
        const markdown = value.markdown ?? ""
        for (const text of given) assert.include(markdown, text, `${label}: ${markdown}`)
        for (const text of leftOut) assert.notInclude(markdown, text, `${label}: ${markdown}`)
      }
    }))

  it.effect("searches as a first render does where it is told what the browser drew but is not the render made again", () =>
    Effect.gen(function*() {
      // Told what the browser drew directly, not as the render made again for one that wanted it, the render makes the
      // search without places and gives what it gives, as it did: here Readability's pick, the notice's card, which no
      // rule reads the drawing for, where a search with places would have left that card out.
      const html = Pages.continueNoticeAmongHelpCards
      const { spans, value } = yield* spansOf(
        render(html, ["markdown"], { drawn: drawnAs(html, { undrawn: ".card:first-child" }) })
      )
      const searches = (name: string) => spans.filter((span) => span.name === name).length
      assert.strictEqual(searches("Content.searchWithoutPlaces"), 1)
      assert.strictEqual(searches("Content.searchWithPlaces"), 0)
      assert.include(value.markdown, "Order 1042 is ready")
    }))

  it.effect("takes no link that stands on a line of its own in a summary for a card's title", () =>
    Effect.gen(function*() {
      // A paragraph of story 13's card that holds only a link to story 5, and story 14's summary, which a link to story
      // 1 fills but for a word and a stop.
      const html = edited(
        edited(
          Pages.storiesInModules(),
          "<time>December 13</time>",
          `<p><a href="/stories/5">Read earlier coverage</a></p><time>December 13</time>`
        ),
        `<p class="summary">${Pages.moduleSummary(13)}</p>`,
        `<p class="summary">See <a href="/stories/1">our earlier reporting on the ferry terminal</a>.</p>`
      )
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        Pages.moduleStories.forEach((story, index) =>
          assert.include(markdown, `[${story}](https://example.com/stories/${index + 1})`, `${mode}: ${markdown}`)
        )
        assert.include(markdown, "Read earlier coverage", `${mode}: ${markdown}`)
        assert.include(markdown, "our earlier reporting on the ferry terminal", `${mode}: ${markdown}`)
      }
    }))

  it.effect("takes a heading of a card's name for that card only where it stands with a link to it", () =>
    Effect.gen(function*() {
      const stories = Pages.moduleStories
      // Story 6 shares story 5's headline, which story 5's card gives as a heading beside its picture's link.
      const sameName = edited(
        edited(Pages.storiesInModules(), `<span>${stories[5]}</span>`, `<span>${stories[4]}</span>`),
        `<div class="headline"><a href="/stories/5"><span>${stories[4]}</span></a></div>`,
        `<a href="/stories/5"><img alt="" src="/pictures/5.jpg"></a><h3>${stories[4]}</h3>`
      )
      // The first Markets story is named as the next section is.
      const sectionName = edited(Pages.storiesInModules(), `<span>${stories[4]}</span>`, "<span>Port</span>")
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(sameName, ["markdown"], { mode })
        assert.include(markdown, `[${stories[4]}](https://example.com/stories/6)`, `${mode}: ${markdown}`)
        const { markdown: sectionMarkdown = "" } = yield* render(sectionName, ["markdown"], { mode })
        assert.include(sectionMarkdown, "[Port](https://example.com/stories/5)", `${mode}: ${sectionMarkdown}`)
      }
    }))

  it.effect("adds none of the cards under a heading that names them recommended, whatever stands between", () =>
    Effect.gen(function*() {
      const [first = ""] = Pages.recommendedStories
      // The first recommended card's title link in a `<strong>`, and an introduction between the heading and the cards.
      const strong = edited(
        Pages.storiesInModules({ recommendedInWrappers: true }),
        `<a href="/stories/21"><span>${first}</span></a>`,
        `<strong><a href="/stories/21"><span>${first}</span></a></strong>`
      )
      const introduction = "Picked by the desk from the week's reading on the coast, the islands and the towns " +
        "along the bay, for readers who follow the harbor's news and want more of the stories around it, from the " +
        "ferries and the buses to the paths, the forts and the beaches that the summer brings back to life."
      const introduced = edited(
        Pages.storiesInModules({ recommendedInWrappers: true }),
        "<h2>Recommended stories</h2>",
        `<h2>Recommended stories</h2><p>${introduction}</p>`
      )
      for (const mode of ["headless", "http"] as const) {
        for (const html of [strong, introduced]) {
          const { markdown = "" } = yield* render(html, ["markdown"], { mode })
          assert.include(markdown, `[${Pages.moduleStories[0]}](https://example.com/stories/1)`, `${mode}: ${markdown}`)
          for (const story of Pages.recommendedStories) assert.notInclude(markdown, story, `${mode}: ${markdown}`)
        }
      }
    }))

  it.effect("gives a card the label the page puts beside it in the card's own wrapper, a link or not", () =>
    Effect.gen(function*() {
      // The label stands in the slot of each sponsored card, beside the card, as a link to the site's page on ads.
      const html = Pages.laptopsWithSponsored().replaceAll(`<div class="sponsored">Sponsored</div>`, "").replaceAll(
        `<li class="sponsored-slot"><div class="sponsored-wrap">`,
        `<li class="sponsored-slot"><a class="sponsored" href="/advertising">Sponsored</a><div class="sponsored-wrap">`
      )
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        Pages.gridLaptops.forEach((laptop, index) =>
          assert.include(markdown, `[${laptop}](https://example.com/laptops/${index + 1})`, `${mode}: ${markdown}`)
        )
        assert.strictEqual(occurrences(markdown, "Sponsored"), Pages.sponsoredLaptops.length, `${mode}: ${markdown}`)
      }
    }))

  it.effect("takes for given no story of a card of which only its title is added", () =>
    Effect.gen(function*() {
      const stories = Pages.moduleStories
      const menu = `<nav class="formats"><a href="/stories/5/audio">Audio version</a>` +
        `<a href="/stories/5/transcript">Transcript</a><a href="/stories/5/es">Spanish edition</a></nav>`
      // Story 5's card holds the menu and links to story 7 by its headline, in a list Readability leaves out.
      const linked = edited(
        Pages.storiesInModules(),
        "<time>December 5</time>",
        `<time>December 5</time>${menu}<ul class="extra-stories"><li><a href="/stories/7">${stories[6]}</a></li></ul>`
      )
      // The digest, with the menu, before the lead cluster, its stories in a list Readability leaves out.
      const page = Pages.storiesInModules({ digestCard: true })
      const digest = page.slice(
        page.indexOf(`<section class="digest">`),
        page.indexOf(
          "</section>",
          page.indexOf(
            `<section class="digest">`
          )
        ) + "</section>".length
      )
      const early = edited(
        edited(page.replace(digest, ""), `<section class="cluster">`, `${digest}<section class="cluster">`),
        `<ul class="digest-list extra-stories">`,
        `<ul class="digest-list">`
      ).replace(`<ul class="digest-items">`, `<ul class="digest-items extra-stories">`).replace(
        "<time>December 21</time>",
        `<time>December 21</time>${menu.replaceAll("/stories/5/", "/stories/21/")}`
      )
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(linked, ["markdown"], { mode })
        assert.include(markdown, "Spanish edition", `${mode}: ${markdown}`)
        assert.include(markdown, `[${stories[6]}](https://example.com/stories/7)`, `${mode}: ${markdown}`)
        const { markdown: earlyMarkdown = "" } = yield* render(early, ["markdown"], { mode })
        assert.include(earlyMarkdown, "Spanish edition", `${mode}: ${earlyMarkdown}`)
        for (const index of [2, 8]) {
          assert.include(
            earlyMarkdown,
            `[${stories[index]}](https://example.com/stories/${index + 1})`,
            `${mode}: ${earlyMarkdown}`
          )
        }
      }
    }))

  it.effect("gives a story under its own card's section where an earlier card links to it too", () =>
    Effect.gen(function*() {
      const stories = Pages.moduleStories
      // Story 5's card, under Markets, links to story 7 by its headline, in a list Readability leaves out; story 7's
      // card, under Port, has a byline.
      const html = edited(
        edited(
          Pages.storiesInModules(),
          "<time>December 5</time>",
          `<time>December 5</time><ul class="extra-stories"><li><a href="/stories/7">${stories[6]}</a></li></ul>`
        ),
        "<time>December 7</time>",
        `<span class="byline">By the port reporter</span><time>December 7</time>`
      )
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        const at = markdown.indexOf(`[${stories[6]}](https://example.com/stories/7)`)
        assert.isAbove(at, markdown.indexOf("## Port"), `${mode}: ${markdown}`)
        assert.isBelow(at, markdown.indexOf("## Energy"), `${mode}: ${markdown}`)
        assert.strictEqual(occurrences(markdown, stories[6] ?? ""), 1, `${mode}: ${markdown}`)
      }
    }))

  it.effect("keeps in a box's copy the stories whose own cards the box holds, in the box's order", () =>
    Effect.gen(function*() {
      // The box is a card of the opening module's template; each of its three stories is a card of the feed's.
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(Pages.storiesInBoxes(), ["markdown"], { mode })
        const at = [2, 3, 4].map((number) => markdown.indexOf(`[${Pages.boxedHeadline(number)}]`))
        const note = markdown.indexOf(Pages.boxNote)
        assert.isAbove(at[0] ?? -1, -1, `${mode}: ${markdown}`)
        assert.isAbove(at[1] ?? -1, at[0] ?? Infinity, `${mode}: ${markdown}`)
        assert.isAbove(at[2] ?? -1, at[1] ?? Infinity, `${mode}: ${markdown}`)
        assert.isAbove(note, at[2] ?? Infinity, `${mode}: ${markdown}`)
        for (const number of [2, 3, 4]) {
          assert.strictEqual(occurrences(markdown, `${Pages.boxedHeadline(number)}]`), 1, `${mode}: ${markdown}`)
        }
      }
    }))

  it.effect("tells apart cards whose links lead to parts of one page", () =>
    Effect.gen(function*() {
      const html = Pages.storiesInModules().replaceAll(`href="/stories/`, `href="/archive#story-`)
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        Pages.moduleStories.forEach((story, index) =>
          assert.include(markdown, `[${story}](https://example.com/archive#story-${index + 1})`, `${mode}: ${markdown}`)
        )
      }
    }))

  it.effect(
    "adds no card where a browser drew the page and what it drew cannot be had",
    () =>
      Effect.gen(function*() {
        // A stylesheet hides the lead card, and the browser cannot say what it drew, on a page of 20,000 elements too: no
        // card is added, as with no cards to add, and the feed is given.
        for (const [label, html] of [["a page", hiddenLeadCard], ["a large page", largeWithHiddenLeadCard]] as const) {
          let asked = 0
          const drawing: Content.Drawing = {
            _tag: "Browser",
            drawn: Effect.sync(() => {
              asked++
              return undefined
            }),
            msLeft: Effect.succeed(600_000)
          }
          const { markdown = "" } = yield* inspectedAs(html, drawing)
          assert.strictEqual(asked, 1, label)
          assert.notInclude(markdown, Pages.moduleStories[0] ?? "", `${label}: ${markdown}`)
          assert.notInclude(
            markdown,
            `[${Pages.moduleStories[1]}](https://example.com/stories/2)`,
            `${label}: ${markdown}`
          )
          for (const [index, story] of Pages.moduleStories.entries()) {
            if (index >= 12) assert.include(markdown, `[${story}](https://example.com/stories/${index + 1})`, label)
          }
        }
      }),
    60_000
  )

  it.effect(
    "adds the cards the browser drew on a large page, and leaves out the one it drew nothing of",
    () =>
      Effect.gen(function*() {
        let asked = 0
        const drawing: Content.Drawing = {
          _tag: "Browser",
          drawn: Effect.sync(() => {
            asked++
            return drawnAs(largeWithHiddenLeadCard, { undrawn: ".cluster-list > li:first-child, [hidden]" })
          }),
          msLeft: Effect.succeed(600_000)
        }
        const { markdown = "" } = yield* inspectedAs(largeWithHiddenLeadCard, drawing)
        assert.strictEqual(asked, 1)
        assert.notInclude(markdown, Pages.moduleStories[0] ?? "", markdown)
        assert.include(markdown, `[${Pages.moduleStories[1]}](https://example.com/stories/2)`, markdown)
      }),
    60_000
  )

  it.effect("warns of a small share of the page where the browser cannot say what it drew of the cards", () =>
    Effect.gen(function*() {
      // A long section of readers' comments after the `<main>`, which the main content leaves out.
      const comments = Array.from(
        { length: 60 },
        (_, index) =>
          `<div class="comment"><p>Reader ${index + 1}: the harbor office kept the minutes of every meeting on ` +
          `the quay, from the price of berths to the hours of the fish market, and I read the old plans every week.` +
          `</p></div>`
      ).join("")
      const html = edited(Pages.storiesInModules(), "</main>", `</main><section class="comments">${comments}</section>`)
      const warningsOf = (drawing: Content.Drawing) =>
        Effect.gen(function*() {
          const content = yield* Content.Content
          const inspected = yield* content.inspect({ html, url: pageUrl }, { mode: "headless" })
          return (yield* inspected.render(
            { formats: ["markdown"], fullPage: false, warningsFor: ["markdown"] },
            drawing
          ))
            .warnings
        }).pipe(Effect.scoped, Effect.provide(Content.layer))
      assert.include(yield* warningsOf({ _tag: "NoBrowser" }), "smallShareOfPage")
      assert.include(yield* warningsOf(browserGiving(undefined)), "smallShareOfPage")
      assert.include(yield* warningsOf(browserGiving(drawnAs(html, {}))), "smallShareOfPage")
    }))

  it.effect("takes a link inside a heading for a card's title only where it shows the card's name", () =>
    Effect.gen(function*() {
      // Story 13's card holds a heading that holds only a picture's link to story 5, with no alternative text.
      const picture = edited(
        Pages.storiesInModules(),
        "<time>December 13</time>",
        `<h3><a href="/stories/5"><img alt="" src="/pictures/5b.jpg"></a></h3><time>December 13</time>`
      )
      // Story 13's card holds a heading that links to story 5 by other words.
      const otherWords = edited(
        Pages.storiesInModules(),
        "<time>December 13</time>",
        `<h3><a href="/stories/5">Further reading</a></h3><time>December 13</time>`
      )
      for (const mode of ["headless", "http"] as const) {
        for (const html of [picture, otherWords]) {
          const { markdown = "" } = yield* render(html, ["markdown"], { mode })
          Pages.moduleStories.forEach((story, index) =>
            assert.include(markdown, `[${story}](https://example.com/stories/${index + 1})`, `${mode}: ${markdown}`)
          )
        }
      }
    }))

  it.effect("takes a heading of a card's name for the story of the picture beside it, not of a link that shows other text", () =>
    Effect.gen(function*() {
      const stories = Pages.moduleStories
      // Story 6 shares story 5's headline. Story 5's card gives it as a heading beside its picture's link, and links to
      // story 6 by other words, or by a picture of its own.
      const shared = edited(Pages.storiesInModules(), `<span>${stories[5]}</span>`, `<span>${stories[4]}</span>`)
      const headline = `<div class="headline"><a href="/stories/5"><span>${stories[4]}</span></a></div>`
      const beside = `<a href="/stories/5"><img alt="" src="/pictures/5.jpg"></a><h3>${stories[4]}</h3>`
      const html = edited(shared, headline, `${beside}<a href="/stories/6">Compare our second report</a>`)
      const thumbnail = edited(
        shared,
        headline,
        `${beside}<a href="/stories/6"><img alt="" src="/pictures/6s.jpg"></a>`
      )
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        assert.include(markdown, `[${stories[4]}](https://example.com/stories/6)`, `${mode}: ${markdown}`)
        assert.include(markdown, "[Compare our second report](https://example.com/stories/6)", `${mode}: ${markdown}`)
        const { markdown: thumbnailMarkdown = "" } = yield* render(thumbnail, ["markdown"], { mode })
        assert.include(
          thumbnailMarkdown,
          `[${stories[4]}](https://example.com/stories/6)`,
          `${mode}: ${thumbnailMarkdown}`
        )
      }
    }))

  it.effect("adds none of the cards under a heading that names them recommended, each in a section of its own", () =>
    Effect.gen(function*() {
      const html = Pages.storiesInModules({ recommendedInWrappers: true })
        .replaceAll(`<div class="more-slot">`, `<section class="more-slot">`)
        .replaceAll(`</ul></div>`, `</ul></section>`)
      assert.strictEqual(occurrences(html, `<section class="more-slot">`), Pages.recommendedStories.length)
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        assert.include(markdown, `[${Pages.moduleStories[0]}](https://example.com/stories/1)`, `${mode}: ${markdown}`)
        for (const story of Pages.recommendedStories) assert.notInclude(markdown, story, `${mode}: ${markdown}`)
      }
    }))

  it.effect("gives a card the label the page puts beside it in a landmark that holds the card alone", () =>
    Effect.gen(function*() {
      // Each sponsored card and its label, a link to the site's page on ads, in a region of their own.
      const html = Pages.laptopsWithSponsored().replaceAll(`<div class="sponsored">Sponsored</div>`, "").replaceAll(
        `<li class="sponsored-slot"><div class="sponsored-wrap">`,
        `<li class="sponsored-slot"><div role="region" aria-label="Sponsored product">` +
          `<a class="sponsored" href="/advertising">Sponsored</a><div class="sponsored-wrap">`
      ).replaceAll(`</ul></div></div></div></div></li>`, `</ul></div></div></div></div></div></li>`)
      assert.strictEqual(occurrences(html, `role="region"`), Pages.sponsoredLaptops.length)
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        Pages.gridLaptops.forEach((laptop, index) =>
          assert.include(markdown, `[${laptop}](https://example.com/laptops/${index + 1})`, `${mode}: ${markdown}`)
        )
        assert.strictEqual(occurrences(markdown, "Sponsored"), Pages.sponsoredLaptops.length, `${mode}: ${markdown}`)
      }
    }))

  it.effect("gives the cards that link to parts of the page itself that show their titles, and no other", () =>
    Effect.gen(function*() {
      // Each story's card is the part of the page its link names.
      const html = Pages.storiesInModules().replace(
        /<li class="story-card([^"]*)"><div class="headline"><a href="\/stories\/(\d+)">/g,
        `<li id="story-$2" class="story-card$1"><div class="headline"><a href="#story-$2">`
      )
      assert.strictEqual(occurrences(html, `href="#story-`), Pages.moduleStories.length)
      // Each story's part named by an empty anchor just before its headline's link.
      const anchored = Pages.storiesInModules().replace(
        /<div class="headline"><a href="\/stories\/(\d+)">/g,
        `<div class="headline"><a name="story-$1"></a><a href="#story-$1">`
      )
      assert.strictEqual(occurrences(anchored, `<a name="story-`), Pages.moduleStories.length)
      // Each story's card has an id its link writes percent-encoded.
      const encoded = Pages.storiesInModules().replace(
        /<li class="story-card([^"]*)"><div class="headline"><a href="\/stories\/(\d+)">/g,
        `<li id="story:$2" class="story-card$1"><div class="headline"><a href="#story%3A$2">`
      )
      assert.strictEqual(occurrences(encoded, `href="#story%3A`), Pages.moduleStories.length)
      // The section's banner links to a box to sign up in, which does not show its title.
      const signUp = edited(
        edited(Pages.storiesInModules({ sectionCard: true }), `<a href="/business">`, `<a href="#briefing">`),
        "</main>",
        `<section id="briefing"><h2>Morning briefing</h2><p>Sign up to get it by email.</p></section></main>`
      )
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        Pages.moduleStories.forEach((story, index) =>
          assert.include(markdown, `[${story}](${pageUrl}#story-${index + 1})`, `${mode}: ${markdown}`)
        )
        const { markdown: anchoredMarkdown = "" } = yield* render(anchored, ["markdown"], { mode })
        Pages.moduleStories.forEach((story, index) =>
          assert.include(anchoredMarkdown, `[${story}](${pageUrl}#story-${index + 1})`, `${mode}: ${anchoredMarkdown}`)
        )
        const { markdown: encodedMarkdown = "" } = yield* render(encoded, ["markdown"], { mode })
        Pages.moduleStories.forEach((story, index) =>
          assert.include(encodedMarkdown, `[${story}](${pageUrl}#story%3A${index + 1})`, `${mode}: ${encodedMarkdown}`)
        )
        const { markdown: signUpMarkdown = "" } = yield* render(signUp, ["markdown"], { mode })
        assert.include(signUpMarkdown, `[${Pages.moduleStories[0]}](https://example.com/stories/1)`, signUpMarkdown)
        assert.notInclude(signUpMarkdown, `[${Pages.sectionCard}]`, `${mode}: ${signUpMarkdown}`)
      }
    }))

  it.effect("puts in a card's own title link where only its title is added, not another link to its story", () =>
    Effect.gen(function*() {
      const story = Pages.moduleStories[4] ?? ""
      // Story 5's card stands in a wrapper beside a "Listen" link to it, and folds a note.
      const html = edited(
        Pages.storiesInModules(),
        `<li class="story-card story-card--simple"><div class="headline"><a href="/stories/5"><span>${story}</span>` +
          `</a></div><time>December 5</time></li>`,
        `<li class="slot"><a href="/stories/5">Listen</a><div class="story-card story-card--simple">` +
          `<div class="headline"><a href="/stories/5"><span>${story}</span></a></div>` +
          `<details><summary>Note</summary><p>Updated berth fees</p></details><time>December 5</time></div></li>`
      )
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        assert.include(markdown, `[${story}](https://example.com/stories/5)`, `${mode}: ${markdown}`)
        assert.include(markdown, "Updated berth fees", `${mode}: ${markdown}`)
      }
    }))

  it.effect("gives once a story a card of several stories gives beside its picture's link", () =>
    Effect.gen(function*() {
      const stories = Pages.moduleStories
      // The digest gives story 3's headline beside its picture's link, in place of its list; or beside a figure that
      // holds the picture's link and a credit, or a caption.
      const teaser = (picture: string) =>
        edited(
          Pages.storiesInModules({ digestCard: true }),
          `<ul class="digest-items"><li><a href="/stories/3">${stories[2]}</a></li>` +
            `<li><a href="/stories/9">${stories[8]}</a></li></ul>`,
          `<div class="teaser">${picture}<p>${stories[2]}</p></div>`
        )
      const link = `<a href="/stories/3"><img alt="" src="/pictures/3.jpg"></a>`
      const pages = [
        teaser(link),
        teaser(`<figure>${link}<span class="credit">Photo: Harbor Town Post</span></figure>`),
        teaser(`<figure>${link}<figcaption>File photo</figcaption></figure>`)
      ]
      for (const mode of ["headless", "http"] as const) {
        for (const html of pages) {
          const { markdown = "" } = yield* render(html, ["markdown"], { mode })
          assert.include(markdown, `[${Pages.digestStory}](https://example.com/stories/21)`, `${mode}: ${markdown}`)
          assert.strictEqual(occurrences(markdown, stories[2] ?? ""), 1, `${mode}: ${markdown}`)
        }
      }
    }))

  it.effect("gives once a story two links lead to whose addresses differ only in their query, of one title", () =>
    Effect.gen(function*() {
      const stories = Pages.moduleStories
      const lead = `<a href="/stories/1"><span>${stories[0]}</span></a>`
      // The lead box's first card is story 13 of the feed, its link tagged with where it was clicked.
      const tagged = edited(
        Pages.storiesInModules(),
        lead,
        `<a href="/stories/13?utm_source=frontpage"><span>${stories[12]}</span></a>`
      )
      // The lead box's first card is another story at story 13's address, told apart by its query and its title.
      const apart = edited(
        Pages.storiesInModules(),
        lead,
        `<a href="/stories/13?part=2"><span>${stories[0]}</span></a>`
      )
      // Story 13's page in two editions, each a card of story 13's headline, told apart by a parameter both carry.
      const editions = edited(
        edited(Pages.storiesInModules(), lead, `<a href="/stories/13?edition=west"><span>${stories[12]}</span></a>`),
        `<a href="/stories/13">`,
        `<a href="/stories/13?edition=east">`
      )
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(tagged, ["markdown"], { mode })
        assert.strictEqual(occurrences(markdown, stories[12] ?? ""), 1, `${mode}: ${markdown}`)
        const { markdown: apartMarkdown = "" } = yield* render(apart, ["markdown"], { mode })
        assert.include(
          apartMarkdown,
          `[${stories[0]}](https://example.com/stories/13?part=2)`,
          `${mode}: ${apartMarkdown}`
        )
        assert.include(apartMarkdown, `[${stories[12]}](https://example.com/stories/13)`, `${mode}: ${apartMarkdown}`)
        const { markdown: editionsMarkdown = "" } = yield* render(editions, ["markdown"], { mode })
        for (const edition of ["west", "east"]) {
          assert.include(
            editionsMarkdown,
            `[${stories[12]}](https://example.com/stories/13?edition=${edition})`,
            `${mode}: ${editionsMarkdown}`
          )
        }
      }
    }))

  it.effect("gives the cards of two templates under one heading in the page's order", () =>
    Effect.gen(function*() {
      for (const mode of ["headless", "http"] as const) {
        const { markdown = "" } = yield* render(Pages.storiesInBoxes({ regional: true }), ["markdown"], { mode })
        const heading = markdown.indexOf("## Regional reporting")
        const [first, second] = [20, 21].map((number) => markdown.indexOf(`[${Pages.boxedHeadline(number)}]`))
        assert.isAbove(heading, -1, `${mode}: ${markdown}`)
        assert.isAbove(first ?? -1, heading, `${mode}: ${markdown}`)
        assert.isAbove(second ?? -1, first ?? Infinity, `${mode}: ${markdown}`)
      }
    }))
})

describe("Content.render, a main content that is not what the page shows", () => {
  it.effect("gives the whole page when Readability's pick is a sliver of it, as tooLittle", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(render(Pages.storeFront, ["markdown", "text"], { mode }))
        assert.deepStrictEqual(rendered.outcomes, ["tooLittle"], mode)
        for (const format of ["markdown", "text"] as const) {
          for (const expected of ["Free shipping on every order", "Canvas tote bag", "Pewter compass", "$29.00"]) {
            assert.include(rendered.value[format], expected, `${mode} ${format}`)
          }
        }
      }
    }))

  it.effect("gives the whole page when Readability's pick is the page's footer, as footer, however long", () =>
    Effect.gen(function*() {
      const footers = [
        ["<footer>", "</footer>"],
        [`<div role="contentinfo">`, "</div>"],
        // A class that names a footer, beside words that Readability reads as the content's.
        [`<div class="SiteFooter main-content">`, "</div>"],
        // The same, with a heading of its own below the page's h1.
        [`<div class="SiteFooter main-content"><h2>Legal notices</h2>`, "</div>"]
      ] as const
      for (const mode of ["http", "headless"] as const) {
        for (const [open, close] of footers) {
          const rendered = yield* mainContentOutcomes(
            render(Pages.homesAboveLegalFooter(open, close), ["markdown", "text"], { mode })
          )
          assert.deepStrictEqual(rendered.outcomes, ["footer"], `${mode} ${open}`)
          for (const format of ["markdown", "text"] as const) {
            for (const expected of ["Trending homes in Fernvale", "48 Quarry Road, Fernvale", "$289,900"]) {
              assert.include(rendered.value[format], expected, `${mode} ${open} ${format}`)
            }
          }
        }
      }
    }))

  it.effect("gives the whole page when Readability's pick is outside the main region the page marks, as outsideMain", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        // With the grids marked aria-hidden too, the notice is more than half of what the page shows.
        for (const hiddenGrids of [false, true]) {
          const rendered = yield* mainContentOutcomes(
            render(Pages.tilesUnderNotice(hiddenGrids), ["markdown", "text"], { mode })
          )
          assert.deepStrictEqual(rendered.outcomes, ["outsideMain"], `${mode} ${hiddenGrids}`)
          for (const format of ["markdown", "text"] as const) {
            assert.include(rendered.value[format], "Picked for you", `${mode} ${hiddenGrids} ${format}`)
          }
        }
        // A notice whose text is written straight in its element, which Readability puts in a new paragraph.
        const bare = yield* mainContentOutcomes(render(Pages.productsUnderBareNotice, ["markdown", "text"], { mode }))
        assert.deepStrictEqual(bare.outcomes, ["outsideMain"], `${mode} bare`)
        for (const format of ["markdown", "text"] as const) {
          for (const expected of ["Picked for you", "Canvas tote bag", "Pewter compass"]) {
            assert.include(bare.value[format], expected, `${mode} bare ${format}`)
          }
        }
        for (const format of ["markdown", "text"] as const) {
          const rendered = yield* render(Pages.tilesUnderNotice(false), [format], { mode })
          for (const expected of ["Canvas tote bag", "Pewter compass"]) {
            assert.include(rendered[format], expected, `${mode} ${format}`)
          }
        }
      }
    }))

  it.effect("gives the whole page when Readability's pick is the page's header and menus, as frame", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.storeFrontUnderItsHeader, ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["frame"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "Open Holiday Menu Dropdown", `${mode} ${format}`)
        }
        // The deals' names are only their images' alt text, which Markdown writes and text does not.
        for (const deal of Pages.storeDeals) assert.include(rendered.value.markdown, deal, mode)
      }
    }))

  it.effect("keeps a short note whose pick holds less of the page's header than of the note", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.shortNoteUnderStoreHeader, ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        for (const format of ["markdown", "text"] as const) {
          // The pick holds the header's sale link beside the note, and not its menu.
          assert.include(rendered.value[format], "FERNHOUSE GIFT CARDS", `${mode} ${format}`)
          assert.include(rendered.value[format], "Our showrooms open at nine", `${mode} ${format}`)
          assert.notInclude(rendered.value[format], "Open Holiday Menu Dropdown", `${mode} ${format}`)
        }
      }
    }))

  it.effect("keeps a guide inside a <nav> or <header> that wraps the page's layout with its main heading or region", () =>
    Effect.gen(function*() {
      const layouts = [
        ["<nav>", "</nav>", "<main>", "</main>"],
        ["<nav>", "</nav>", "<div>", "</div>"],
        [`<div role="navigation">`, "</div>", "<main>", "</main>"],
        ["<header>", "</header>", "<div>", "</div>"]
      ] as const
      for (const mode of ["http", "headless"] as const) {
        for (const [open, close, main, mainEnd] of layouts) {
          const rendered = yield* mainContentOutcomes(
            render(Pages.guideInsideLayout(open, close, main, mainEnd), ["text"], { mode })
          )
          assert.deepStrictEqual(rendered.outcomes, ["found"], `${mode} ${open} ${main}`)
          assert.include(rendered.value.text, "Iron it damp", `${mode} ${open} ${main}`)
        }
      }
    }))

  it.effect("keeps a menu as the main content of a page that hides the rest, beside a button's label or a heading that repeats the title", () =>
    Effect.gen(function*() {
      for (
        const [page, about] of [[Pages.profileWithMenuButton, "button"], [
          Pages.profileUnderItsName,
          "heading"
        ]] as const
      ) {
        for (const mode of ["http", "headless"] as const) {
          const rendered = yield* mainContentOutcomes(render(page, ["markdown", "text"], { mode }))
          assert.deepStrictEqual(rendered.outcomes, ["found"], `${about} ${mode}`)
          for (const format of ["markdown", "text"] as const) {
            assert.notInclude(rendered.value[format], "rings stayed sharp", `${about} ${mode} ${format}`)
          }
        }
      }
    }))

  it.effect("keeps a footer that shows most of the page as the main content, beside a short link", () =>
    Effect.gen(function*() {
      for (const [open, close] of [["<footer>", "</footer>"], [`<div role="contentinfo">`, "</div>"]] as const) {
        for (const mode of ["http", "headless"] as const) {
          const rendered = yield* mainContentOutcomes(
            render(Pages.returnsPolicyInFooter(open, close), ["text"], { mode })
          )
          assert.deepStrictEqual(rendered.outcomes, ["found"], `${open} ${mode}`)
          assert.include(rendered.value.text, "Returns are free within 30 days", `${open} ${mode}`)
        }
      }
    }))

  it.effect("keeps a guide in the main region the page marks, fixed in place or named after a footer", () =>
    Effect.gen(function*() {
      const regions = [
        [`<main style="position: fixed; inset: 64px 0 0 280px; overflow: auto">`, "</main>"],
        [`<main class="main-content has-sticky-footer">`, "</main>"],
        [`<div class="main-content has-sticky-footer"><article>`, "</article></div>"]
      ] as const
      for (const mode of ["http", "headless"] as const) {
        for (const [open, close] of regions) {
          const rendered = yield* mainContentOutcomes(
            render(Pages.guideBesideLongerArchive(open, close), ["text"], { mode })
          )
          assert.deepStrictEqual(rendered.outcomes, ["found"], `${mode} ${open}`)
          assert.notInclude(rendered.value.text, "Archive entry number", `${mode} ${open}`)
        }
      }
    }))

  it.effect("keeps a guide written straight inside its main region, though Readability drops that element", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(render(Pages.bareGuideInMainRole, ["text"], { mode }))
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        assert.include(rendered.value.text, "Each row of a tide table", mode)
        assert.notInclude(rendered.value.text, "Archive entry number", mode)
      }
    }))

  it.effect("keeps a guide whose heading is in a masthead inside a wrapper named after the footer it keeps in view", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.guideUnderMastheadInStickyFooterWrapper, ["text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        assert.notInclude(rendered.value.text, "Archive entry number", mode)
      }
    }))

  it.effect("keeps a guide below its masthead in a wrapper whose class has a footer, as has-sticky-footer does", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.guideBelowMastheadInStickyFooterWrapper, ["text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        assert.include(rendered.value.text, "Each row of a tide table", mode)
        assert.notInclude(rendered.value.text, "Archive entry number", mode)
      }
    }))

  it.effect("reads no main region inside a noscript, after the page's scripts ran", () =>
    Effect.gen(function*() {
      const rendered = yield* mainContentOutcomes(
        render(Pages.articleBesideMainInNoscript, ["text"], { mode: "headless" })
      )
      assert.deepStrictEqual(rendered.outcomes, ["found"])
      assert.notInclude(rendered.value.text, "The archive")
    }))

  it.effect("keeps an article whose own footer, with the contentinfo role, is longer than the article", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(render(Pages.articleWithLongOwnFooter, ["text"], { mode }))
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        assert.include(rendered.value.text, "The author has walked this coast", mode)
        assert.notInclude(rendered.value.text, "Archive entry number", mode)
      }
    }))

  it.effect("weighs a part against what the page shows, not the text a <noscript> holds after its scripts ran", () =>
    Effect.gen(function*() {
      const rendered = yield* mainContentOutcomes(
        render(Pages.postBesideHiddenArchive, ["text"], { mode: "headless" })
      )
      assert.deepStrictEqual(rendered.outcomes, ["found"])
      assert.notInclude(rendered.value.text, "Archive entry number")
    }))

  it.effect("keeps an article inside a wrapper of the whole page that names a footer", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const page = Pages.article.replace("<body>", `<body><div class="page has-sticky-footer">`)
          .replace("</body>", "</div></body>")
        const rendered = yield* mainContentOutcomes(render(page, ["text"], { mode }))
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
      }
    }))

  it.effect("keeps a short article whose page shows little more, though a hidden menu holds far more text", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.shortArticleBesideMenu(true), ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "The tide came in slowly", `${mode} ${format}`)
          assert.notInclude(rendered.value[format], "Coastal guide number", `${mode} ${format}`)
        }
        // Shown, the same menu holds the page's most text, and the page is read whole.
        const shown = yield* mainContentOutcomes(render(Pages.shortArticleBesideMenu(false), ["text"], { mode }))
        assert.deepStrictEqual(shown.outcomes, ["tooLittle"], mode)
      }
    }))

  it.effect("keeps an article that holds a small dialog, its text counted once", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(render(Pages.articleHoldingDialog, ["text"], { mode }))
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        assert.include(rendered.value.text, "The tide came in slowly", mode)
      }
    }))

  it.effect("keeps an article whose text a closed dialog repeats, as a hidden box of more", () =>
    Effect.gen(function*() {
      const repeated = `<dialog aria-hidden="true">${Pages.articleWith("", "").split("<article>")[1]}</dialog>`
      const page = Pages.articleWith("Field notes", "").replace("</body>", `${repeated}</body>`)
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(render(page, ["text"], { mode }))
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
      }
    }))

  it.effect("keeps an article whose text a dialog shown over the page repeats", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(render(Pages.articleUnderRepeatingDialog, ["markdown"], { mode }))
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        assert.notInclude(rendered.value.markdown, "About this page", mode)
      }
    }))

  it.effect("keeps a short article beside a long menu in a closed dialog, and not beside the same dialog open", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const closed = yield* mainContentOutcomes(render(Pages.shortArticleBesideMenuDialog(false), ["text"], { mode }))
        assert.deepStrictEqual(closed.outcomes, ["found"], mode)
        assert.notInclude(closed.value.text, "Coastal guide number", mode)
        const open = yield* mainContentOutcomes(render(Pages.shortArticleBesideMenuDialog(true), ["text"], { mode }))
        assert.deepStrictEqual(open.outcomes, ["tooLittle"], mode)
      }
    }))

  it.effect("reads an inline style as it finally shows an element, a later display overriding an earlier none", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const grids = yield* mainContentOutcomes(
          render(Pages.storeFrontShownByLaterStyle, ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(grids.outcomes, ["tooLittle"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(grids.value[format], "Pewter compass", `${mode} ${format}`)
        }
        const dialog = yield* mainContentOutcomes(
          render(Pages.storeFrontUnderBareDialogShownByLaterStyle, ["markdown"], { mode })
        )
        assert.deepStrictEqual(dialog.outcomes, ["dialog"], mode)
        assert.include(dialog.value.markdown, "Pewter compass", mode)
      }
    }))

  it.effect("reads no dialog an inline style hides as the page's content, its display none important", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.storeFrontUnderBareDialogHiddenImportantly, ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["tooLittle"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "Pewter compass", `${mode} ${format}`)
        }
      }
    }))

  it.effect("reads no closed dialog as the page's content, however long its paragraphs", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.storeFrontWithClosedHelp, ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["tooLittle"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "Pewter compass", `${mode} ${format}`)
        }
      }
    }))

  it.effect("keeps a short article beside a long menu folded in closed details, and not beside the same details open", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const closed = yield* mainContentOutcomes(render(Pages.shortArticleBesideFoldedMenu(false), ["text"], { mode }))
        assert.deepStrictEqual(closed.outcomes, ["found"], mode)
        assert.notInclude(closed.value.text, "Coastal guide number", mode)
        const open = yield* mainContentOutcomes(render(Pages.shortArticleBesideFoldedMenu(true), ["text"], { mode }))
        assert.deepStrictEqual(open.outcomes, ["tooLittle"], mode)
      }
    }))

  it.effect("reads an inline style past its comments and past a declaration with no value, as a browser does", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        for (
          const style of ["display:none; display:", "display: none; display: /* soon */", "/* hidden */ display: none"]
        ) {
          const hidden = yield* mainContentOutcomes(
            render(Pages.shortArticleBesideStyledMenu(style), ["text"], { mode })
          )
          assert.deepStrictEqual(hidden.outcomes, ["found"], `${mode} ${style}`)
        }
        const shown = yield* mainContentOutcomes(
          render(
            Pages.shortArticleBesideStyledMenu("display: none; /* the grid is ready */ display: block"),
            ["text"],
            {
              mode
            }
          )
        )
        assert.deepStrictEqual(shown.outcomes, ["tooLittle"], mode)
      }
    }))

  it.effect("gives the whole page when Readability's pick is a dialog's text with no paragraph of its own", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.storeFrontUnderBareDialog, ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["dialog"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "Pewter compass", `${mode} ${format}`)
        }
      }
    }))

  it.effect("reads the page behind a modal dialog, though the page marks it aria-hidden, as a reader sees it", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.profileBehindSignUp(true), ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        for (const format of ["markdown", "text"] as const) {
          for (const expected of ["Mara Quill", "rings stayed sharp", "dark dot gone in less than a second"]) {
            assert.include(rendered.value[format], expected, `${mode} ${format}`)
          }
          // The dialog is not the content, and an icon's label the page hides with or without it stays out.
          assert.notInclude(rendered.value[format], "Say more on Starboard", `${mode} ${format}`)
          assert.notInclude(rendered.value[format], "Reply icon", `${mode} ${format}`)
        }
      }
    }))

  it.effect("reads the page behind a modal dialog beside a <noscript> that a browser running scripts does not show", () =>
    Effect.gen(function*() {
      const rendered = yield* mainContentOutcomes(
        render(Pages.profileBehindSignUpWithNoscript, ["markdown", "text"], { mode: "headless" })
      )
      assert.deepStrictEqual(rendered.outcomes, ["found"])
      for (const format of ["markdown", "text"] as const) {
        for (const expected of ["Amateur astronomer", "rings stayed sharp", "dark dot gone in less than a second"]) {
          assert.include(rendered.value[format], expected, format)
        }
        assert.notInclude(rendered.value[format], "Turn on JavaScript", format)
      }
    }))

  it.effect("keeps the spaces around an inline element inside a closed <details> in the Markdown of the main content", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(render(Pages.articleWithFoldedNote, ["markdown"], { mode }))
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        assert.include(rendered.value.markdown, "station setting inlet-depth, in meters", mode)
        assert.include(rendered.value.markdown, "Select the ![Settings](https://example.com/gear.svg) icon", mode)
      }
    }))

  it.effect("counts what a page marks aria-hidden behind a modal dialog in what it shows, reading a sliver whole", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.storeFrontBehindSignUp, ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["tooLittle"], mode)
        for (const format of ["markdown", "text"] as const) {
          for (const expected of ["Free shipping on every order", "Canvas tote bag", "Pewter compass"]) {
            assert.include(rendered.value[format], expected, `${mode} ${format}`)
          }
        }
      }
    }))

  it.effect("leaves out what a page marks aria-hidden when no modal dialog is shown over it", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.profileBehindSignUp(false), ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.notInclude(rendered.value[format], "rings stayed sharp", `${mode} ${format}`)
        }
      }
    }))

  it.effect("leaves out what a page marks aria-hidden when its modal dialog is folded out of view", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.profileBehindFoldedSignUp, ["markdown", "text"], { mode })
        )
        for (const format of ["markdown", "text"] as const) {
          assert.notInclude(rendered.value[format], "rings stayed sharp", `${mode} ${format}`)
        }
      }
    }))

  it.effect("keeps out what a page marks aria-hidden beside a modal dialog when its content is shown", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(render(Pages.articleBesideSignUp, ["markdown", "text"], { mode }))
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "the loons came back", `${mode} ${format}`)
          assert.notInclude(rendered.value[format], "Share icon", `${mode} ${format}`)
          assert.notInclude(rendered.value[format], "boathouse at dusk", `${mode} ${format}`)
        }
      }
    }))

  it.effect("leaves a modal <dialog> out of the main content, as one with a dialog's role", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.articleHoldingNativeModal, ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "a heron stood in the shallows", `${mode} ${format}`)
          assert.notInclude(rendered.value[format], "Join the lake club", `${mode} ${format}`)
        }
      }
    }))

  it.effect("reads the page behind a modal dialog, though a longer layout it hides is marked aria-hidden too", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.profileBehindSignUpBesideHiddenLayout, ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "Mara Quill", `${mode} ${format}`)
          assert.include(rendered.value[format], "rings stayed sharp", `${mode} ${format}`)
        }
      }
    }))

  it.effect("reads the page behind a modal dialog whose prompt is longer than the page", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.profileBehindLongPrompt, ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "rings stayed sharp", `${mode} ${format}`)
          assert.notInclude(rendered.value[format], "Accept all", `${mode} ${format}`)
        }
      }
    }))

  it.effect("reads every part of the page hidden apart behind a modal dialog", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* render(Pages.shopBehindSignUpInParts, ["markdown", "text"], { mode })
        for (const format of ["markdown", "text"] as const) {
          for (const expected of ["Cast iron skillet", "Cedar raised bed kit", "Japanese pull saw"]) {
            assert.include(rendered[format], expected, `${mode} ${format}`)
          }
        }
      }
    }))

  it.effect("keeps out an inactive slide inside an article beside a modal dialog, though it is longer than the article", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.articleWithLongSlideBesideSignUp, ["markdown", "text"], { mode })
        )
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "the loons came back", `${mode} ${format}`)
          assert.notInclude(rendered.value[format], "boathouse at dusk", `${mode} ${format}`)
        }
      }
    }))

  it.effect("leaves a modal alertdialog out of the main content, as one with the dialog role", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.articleHoldingAlertDialog, ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "a heron stood in the shallows", `${mode} ${format}`)
          assert.notInclude(rendered.value[format], "Join the lake club", `${mode} ${format}`)
        }
      }
    }))

  it.effect("reads the page behind a modal dialog that shares the page's main element with it", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.profileBehindSignUpInMain, ["markdown", "text"], { mode })
        )
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "rings stayed sharp", `${mode} ${format}`)
        }
      }
    }))

  it.effect("gives the whole page, prompt included, when a modal dialog over nothing but a menu shows more than the pick", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(render(Pages.menuUnderSignInWall, ["markdown", "text"], { mode }))
        assert.deepStrictEqual(rendered.outcomes, ["dialog"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "Sign in again to keep reading", `${mode} ${format}`)
        }
      }
    }))

  it.effect("takes the page behind a modal dialog whole, though the dialog shows several times its text", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.profileBehindLongNotice, ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "rings stayed sharp", `${mode} ${format}`)
          assert.notInclude(rendered.value[format], "Accept all", `${mode} ${format}`)
        }
      }
    }))

  it.effect("gives the whole page, prompt included, when a sign-in prompt shorter than the menu is over nothing else", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.menuUnderShortSignInWall, ["markdown", "text"], { mode })
        )
        assert.deepStrictEqual(rendered.outcomes, ["dialog"], mode)
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "Sign in again to keep reading", `${mode} ${format}`)
        }
      }
    }))

  for (
    const [name, page, expected] of [
      ["a profile", Pages.profileUnderLongPrompt, "rings stayed sharp"],
      ["a long article", Pages.longArticleUnderLongNotice, "a heron stood in the shallows"]
    ] as const
  ) {
    it.effect(`takes ${name} a reader sees whole under a longer modal notice, without the notice`, () =>
      Effect.gen(function*() {
        for (const mode of ["http", "headless"] as const) {
          const rendered = yield* mainContentOutcomes(render(page, ["markdown", "text"], { mode }))
          assert.deepStrictEqual(rendered.outcomes, ["found"], mode)
          for (const format of ["markdown", "text"] as const) {
            assert.include(rendered.value[format], expected, `${mode} ${format}`)
            assert.notInclude(rendered.value[format], "Accept all", `${mode} ${format}`)
          }
        }
      }))
  }

  it.effect("reads the page behind a modal dialog mounted after the page's main element that holds it", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.profileInMainBehindSignUpAfterIt, ["markdown", "text"], { mode })
        )
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "rings stayed sharp", `${mode} ${format}`)
        }
      }
    }))

  it.effect("reads the page behind a modal dialog though the footer it shows is longer than it", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(
          render(Pages.profileBehindSignUpWithLongFooter, ["markdown", "text"], { mode })
        )
        for (const format of ["markdown", "text"] as const) {
          assert.include(rendered.value[format], "rings stayed sharp", `${mode} ${format}`)
        }
      }
    }))

  it.effect("gives the whole page when Readability's pick is a dialog over it, as dialog", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const rendered = yield* mainContentOutcomes(render(Pages.storeFrontUnderDialog, ["markdown", "text"], { mode }))
        assert.deepStrictEqual(rendered.outcomes, ["dialog"], mode)
        for (const format of ["markdown", "text"] as const) {
          for (const expected of ["Canvas tote bag", "Pewter compass", "Analytical cookies tell us"]) {
            assert.include(rendered.value[format], expected, `${mode} ${format}`)
          }
        }
      }
    }))
})

/** `html` with `from`, which it must hold, replaced by `to` once. */
const edited = (html: string, from: string, to: string): string => {
  assert.include(html, from)
  return html.replace(from, to)
}

/** `Pages.storiesInModules`, its lead card hidden by a class its stylesheet hides. */
const hiddenLeadCard = edited(
  Pages.storiesInModules(),
  "</title></head>",
  "</title><style>.cluster-list > li:first-child { display: none }</style></head>"
)

/** `hiddenLeadCard` made up to more than 20,000 elements by empty ones its `hidden` attribute hides. */
const largeWithHiddenLeadCard = edited(
  hiddenLeadCard,
  "</footer>",
  `</footer><div hidden>${"<i></i>".repeat(20_000)}</div>`
)

/** How often `text` is in `within`. */
const occurrences = (within: string, text: string) => within.split(text).length - 1

/** Holds that no block of `value`, Markdown or text, what blank lines part, is given twice. */
const assertNoBlockTwice = (value: string, message: string) => {
  const blocks = value.split(/\n{2,}/).map((block) => block.replace(/\s+/g, " ").trim()).filter((block) => block !== "")
  assert.deepStrictEqual(blocks.filter((block, at) => blocks.indexOf(block) !== at), [], message)
}

// The event's page laid out otherwise: each gives the header beside the block, and the block, but not the menu.
const eventLayouts = (html: string, layout: string) =>
  Effect.gen(function*() {
    const rendered = yield* render(html, ["markdown", "text"])
    for (const format of ["markdown", "text"] as const) {
      for (const expected of ["12 Pier Street, Fernvale", "Seat Map", "is sold at the box office"]) {
        assert.include(rendered[format], expected, `${layout} ${format}`)
      }
      assert.notInclude(rendered[format], "Concerts", `${layout} ${format}`)
      // The region holds the page's heading, so the title is put above nothing.
      assert.notInclude(rendered[format], "Fernvale Tickets", `${layout} ${format}`)
    }
  })

describe("Content.render, the region of the page's own heading", () => {
  it.effect("gives the region around the page's heading where a short pick stands beside its header", () =>
    Effect.gen(function*() {
      const html = Pages.eventBesideItsHeader(Pages.seatMapNote)
      const rendered = yield* mainContentOutcomes(render(html, ["markdown", "text"]))
      assert.deepStrictEqual(rendered.outcomes, ["found"])
      for (const format of ["markdown", "text"] as const) {
        const value = rendered.value[format] ?? ""
        for (
          const expected of ["Sat, Mar 14, 8:00 PM", "12 Pier Street, Fernvale", "Encore with the trio", "Seat Map"]
        ) {
          assert.include(value, expected, format)
        }
        // Without what a reader does not see, the menu beside the region, or the heading twice.
        for (const unexpected of ["Promo code inside", "Concerts"]) assert.notInclude(value, unexpected, format)
        assert.strictEqual(occurrences(value, "Harbor Lights Quartet"), 1, format)
      }
      assert.isTrue(rendered.value.markdown?.startsWith("# Harbor Lights Quartet\n"), rendered.value.markdown)
    }))

  it.effect("gives the region around the page's heading where they share no element but the page's body", () =>
    eventLayouts(
      Pages.eventBesideItsHeader(Pages.seatMapNote).replace(`<div id="app">`, "").replace(
        "</div>\n</div></body>",
        "</div></body>"
      ),
      "without a wrapper"
    ))

  it.effect("leaves out of the region what the browser drew nothing of, where a stylesheet hides it by a class", () =>
    Effect.gen(function*() {
      const html = eventWithHeldNotice
      const drawn = drawnAs(html, { undrawn: ".held-notice" })
      for (
        const rendered of [
          yield* inspectedAs(html, browserGiving(drawn)),
          yield* render(html, ["markdown", "text"], { drawn })
        ]
      ) {
        for (const format of ["markdown", "text"] as const) {
          const value = rendered[format] ?? ""
          // The region, with what is shown.
          for (const expected of ["Sat, Mar 14, 8:00 PM", "12 Pier Street, Fernvale", "Seat Map"]) {
            assert.include(value, expected, format)
          }
          // Not what the stylesheet hides, nor what Content leaves out already: by the `hidden` attribute,
          // `aria-hidden` and an inline style.
          for (const unexpected of ["Sold out", "Promo code inside", "Members save more", "Gift cards here"]) {
            assert.notInclude(value, unexpected, format)
          }
          assertNoBlockTwice(value, format)
        }
      }
    }))

  it.effect("leaves out the text right inside an element the browser drew none of the text of, and keeps what it drew inside", () =>
    Effect.gen(function*() {
      const html = eventWithHeldNotice.replace(
        `<li class="held-notice">Sold out</li>`,
        `<li class="faded">Last seats tonight <b class="shown">Box office opens at noon</b></li>`
      )
      const rendered = yield* render(html, ["text"], { drawn: drawnAs(html, { undrawnText: ".faded" }) })
      assert.include(rendered.text ?? "", "Box office opens at noon")
      assert.notInclude(rendered.text ?? "", "Last seats tonight")
    }))

  it.effect("leaves out the text right inside the region's own element that the browser did not draw", () =>
    Effect.gen(function*() {
      // The element that holds both the heading and the block, hidden by `visibility: hidden` around what it shows.
      const html = eventWithHeldNotice.replace(`<div id="app">`, `<div id="app">Private sale starts tomorrow`)
      const rendered = yield* render(html, ["text"], { drawn: drawnAs(html, { undrawnText: "#app" }) })
      assert.include(rendered.text ?? "", "Sat, Mar 14, 8:00 PM")
      assert.notInclude(rendered.text ?? "", "Private sale starts tomorrow")
    }))

  it.effect("leaves out only the runs of text right inside an element that the browser did not draw", () =>
    Effect.gen(function*() {
      // As a shadow root's host whose slot a class hides beside text the shadow root shows: in runs of their own, and
      // in one, as Content's parse joins them once it has put the shadow root in place; and where a run shown says
      // what the run hidden says first.
      const cases = [
        { door: "Tickets at the door<br>Presale access only", runs: ["Tickets at the door", "Presale access only"] },
        { door: "Tickets at the door Presale access only", runs: ["Tickets at the door", "Presale access only"] },
        {
          door: "Sold out last night. Sold out Today: tickets available",
          runs: ["Sold out last night.", "Sold out", "Today: tickets available"]
        }
      ]
      for (const { door, runs } of cases) {
        const html = eventWithHeldNotice.replace(
          `<li class="held-notice">Sold out</li>`,
          `<li class="door">${door}</li>`
        )
        const told = drawnAs(html, { undrawnText: ".door" })
        const withRuns = (given: ReadonlyArray<{ readonly text: string; readonly drawn: boolean }>) => ({
          ...told,
          undrawnText: told.undrawnText.map(({ at }) => ({ at, runs: given }))
        })
        const drawn = withRuns(runs.map((text, at) => ({ text, drawn: at !== 1 })))
        const text = (yield* render(html, ["text"], { drawn })).text ?? ""
        for (const [at, run] of runs.entries()) {
          if (at === 1) assert.notInclude(text.replace(runs[0] ?? "", ""), run, door)
          else assert.include(text, run, door)
        }
        // Not where the runs the browser gives do not spell the element's text, as where the page changed.
        assert.deepStrictEqual(
          yield* render(html, ["text"], { drawn: withRuns([{ text: "Presale access", drawn: false }]) }),
          yield* render(html, ["text"], { drawn: "unknown" }),
          door
        )
      }
    }))

  it.effect("gives the pick alone where a run of text the browser did not draw cannot be placed once the page is cleaned", () =>
    Effect.gen(function*() {
      // An item hidden by `visibility: hidden` around a child shown, with an image of no address beside its text,
      // whose `alt` cleaning turns into text, so that the runs the browser gives no longer spell the item's text.
      const html = eventWithHeldNotice.replace(
        `<li class="held-notice">Sold out</li>`,
        `<li class="faded">Private sale starts tomorrow <img alt="Members only"> <b>Box office opens at noon</b></li>`
      )
      const rendered = yield* render(html, ["markdown", "text"], { drawn: drawnAs(html, { undrawnText: ".faded" }) })
      assert.notInclude(rendered.text, "Private sale starts tomorrow")
      assert.deepStrictEqual(rendered, yield* render(html, ["markdown", "text"], { drawn: "unknown" }))
    }))

  it.effect("leaves out the text of an image the browser drew nothing of, which cleaning gives in its place", () =>
    Effect.gen(function*() {
      // An image with no address, which cleaning turns into its `alt`, hidden by a class.
      const html = eventWithHeldNotice.replace(
        `<li class="held-notice">Sold out</li>`,
        `<li>Box office opens at noon <img class="held-notice" alt="Presale access only"></li>`
      )
      const rendered = yield* render(html, ["markdown", "text"], { drawn: drawnAs(html, { undrawn: ".held-notice" }) })
      for (const format of ["markdown", "text"] as const) {
        assert.include(rendered[format], "12 Pier Street, Fernvale", format)
        assert.include(rendered[format], "Box office opens at noon", format)
        assert.notInclude(rendered[format], "Presale access only", format)
      }
    }))

  it.effect("gives the pick alone where cutting what the browser did not draw leaves a block of the pick twice", () =>
    Effect.gen(function*() {
      // The header says what the block's status says, with a hidden word for members after it: cut, the header's
      // line is the block's.
      const html = eventWithHeldNotice.replace(" <button>Find similar events</button>", "").replace(
        `<ul><li class="held-notice">Sold out</li></ul>`,
        `<p>This event has started, so ticket sales online have ended for it.` +
          ` <span class="held-notice">Members may still call.</span></p>`
      )
      const unknown = yield* render(html, ["markdown", "text"], { drawn: "unknown" })
      const rendered = yield* render(html, ["markdown", "text"], { drawn: drawnAs(html, { undrawn: ".held-notice" }) })
      for (const format of ["markdown", "text"] as const) assertNoBlockTwice(rendered[format] ?? "", format)
      assert.deepStrictEqual(rendered, unknown)
    }))

  it.effect("gives the region where the header writes in two blocks the line the event's block writes as one", () =>
    Effect.gen(function*() {
      // The venue's address in a button of two blocks in the header, and on one line above the event's status: with
      // the two blocks written apart, the header's line in Markdown reads as the block's, which is no line given twice.
      // Text gives the button's line as the block's on `main` too, so Markdown is asked for alone.
      const html = eventWithHeldNotice.replace(
        "<h1>Harbor Lights Quartet</h1>",
        `<h1>Harbor Lights Quartet</h1><button class="venue"><div>12 Pier Street,</div><div><span>Fernvale</span></div></button>`
      ).replace(`<div class="status">`, `<p class="where">12 Pier Street, Fernvale</p><div class="status">`)
      const { markdown = "" } = yield* render(html, ["markdown"], { drawn: drawnAs(html, { undrawn: ".held-notice" }) })
      for (const expected of ["Doors open at 7:00 PM", "Step-free access", Pages.seatMapNote]) {
        assert.include(markdown, expected)
      }
      assert.strictEqual(occurrences(markdown, "12 Pier Street, Fernvale"), 3)
    }))

  it.effect("leaves out a hidden run of text though the block says the same", () =>
    Effect.gen(function*() {
      // An item of the header whose own text is hidden by `visibility: hidden` around a child shown, its text what a
      // heading of the block says.
      const html = eventWithHeldNotice.replace(
        `<li class="held-notice">Sold out</li>`,
        `<li class="faded">Seat Map <b>Box office opens at noon</b></li><li class="held-notice">Sold out</li>`
      )
      const rendered = yield* render(html, ["markdown", "text"], {
        drawn: drawnAs(html, { undrawn: ".held-notice", undrawnText: ".faded" })
      })
      for (const format of ["markdown", "text"] as const) {
        const value = rendered[format] ?? ""
        assert.include(value, "Box office opens at noon", format)
        assert.strictEqual(value.split("Seat Map").length - 1, 1, format)
        assertNoBlockTwice(value, format)
      }
    }))

  it.effect("leaves out of the region what is hidden inside a part of the pick that Readability left out of it", () =>
    Effect.gen(function*() {
      // Inside the seat map's section, which Readability keeps: a giveaway the `hidden` attribute hides, and an offer
      // in an `<aside>` a class hides, both of which Readability leaves out of its pick.
      const html = eventWithHeldNotice.replace(
        "<h2>Seat Map</h2>",
        `<h2>Seat Map</h2><span hidden>Backstage giveaway</span>` +
          `<aside class="offer"><a href="/offer">Private offer</a></aside>`
      )
      const pick = yield* render(html, ["markdown", "text"], { drawn: "unknown" })
      const rendered = yield* render(html, ["markdown", "text"], {
        drawn: drawnAs(html, { undrawn: ".held-notice, .seats [hidden], .offer" })
      })
      for (const format of ["markdown", "text"] as const) {
        const value = rendered[format] ?? ""
        assert.notInclude(pick[format], "Private offer", format)
        assert.include(value, "12 Pier Street, Fernvale", format)
        for (const unexpected of ["Backstage giveaway", "Private offer", "Sold out"]) {
          assert.notInclude(value, unexpected, format)
        }
        assertNoBlockTwice(value, format)
      }
    }))

  it.effect("gives the pick alone where only what is hidden inside a part of the pick makes the region large enough", () =>
    Effect.gen(function*() {
      // The event's header with fewer items, so that its region shows less than twice the pick, and an offer in an
      // `<aside>` a class hides inside the seat map's section, which Readability leaves out of its pick, that would
      // make it more.
      const html = eventWithHeldNotice.replace(
        /<li>(?:Doors open|All ages|Tickets from|Seated|Runs about|Bar opens|No re-entry|Step-free)[^<]*<\/li>/g,
        ""
      ).replace(
        "</p></section>",
        `</p><aside class="offer"><p>Members of the hall club are offered a private sale of the best seats in the ` +
          `house, on the floor and the balcony, from the morning before the box office opens.</p></aside></section>`
      )
      const pick = yield* render(html, ["markdown", "text"], { drawn: "unknown" })
      assert.notInclude(pick.text, "12 Pier Street, Fernvale")
      const rendered = yield* render(html, ["markdown", "text"], {
        drawn: drawnAs(html, { undrawn: ".held-notice, .offer" })
      })
      assert.deepStrictEqual(rendered, pick)
    }))

  it.effect("keeps the page's heading whole where it is the title Readability gives its pick, hidden text and all", () =>
    Effect.gen(function*() {
      // A badge in the page's heading that a class hides. Readability takes the heading out of its pick as its
      // title, which Markdown and text give with the pick as it is, so the region gives it once, as the pick does.
      const html = eventWithHeldNotice.replace(
        "<h1>Harbor Lights Quartet</h1>",
        `<h1>Harbor Lights Quartet <span class="badge">Members</span></h1>`
      )
      const rendered = yield* render(html, ["markdown", "text"], {
        drawn: drawnAs(html, { undrawn: ".held-notice, .badge" })
      })
      for (const format of ["markdown", "text"] as const) {
        const value = rendered[format] ?? ""
        assert.include(value, "Sat, Mar 14, 8:00 PM", format)
        assert.strictEqual(value.split("Harbor Lights Quartet").length - 1, 1, format)
        assertNoBlockTwice(value, format)
      }
    }))

  it.effect("gives the pick alone where the heading the HTML gives is one the browser drew nothing of", () =>
    Effect.gen(function*() {
      // A copy of the header for narrow screens, before the one shown, which a stylesheet hides on a wide one. The
      // heading is the one the HTML alone gives, the hidden copy, so that no page the HTML alone gives the pick alone
      // of is widened.
      const html = eventWithHeldNotice.replace(
        `<div class="event-top">`,
        `<div class="narrow"><h1>Harbor Lights Quartet</h1><p>Backstage giveaway</p></div><div class="event-top">`
      )
      const rendered = yield* render(html, ["markdown", "text"], {
        drawn: drawnAs(html, { undrawn: ".narrow, .held-notice" })
      })
      assert.deepStrictEqual(rendered, yield* render(html, ["markdown", "text"], { drawn: "unknown" }))
      assert.notInclude(rendered.text ?? "", "Backstage giveaway")
    }))

  it.effect("gives the pick alone where the page moved its elements between its HTML and what the browser drew", () =>
    Effect.gen(function*() {
      for (
        const [hidden, shown] of [
          ["Sold out", "Box office opens at noon"],
          // Two items of the same characters, and two of the same words in another order.
          ["Gate 12 opens at 8:00 PM", "Gate 21 opens at 8:00 PM"],
          ["Shuttle from Harbor to Central", "Shuttle from Central to Harbor"],
          ["Adults $20 Children $10", "Adults $10 Children $20"],
          // Two of the same characters in the same order, parted otherwise.
          ["Group A 12 seats", "Group A1 2 seats"]
        ]
      ) {
        const html = eventWithHeldNotice.replace(
          `<li class="held-notice">Sold out</li>`,
          `<li class="held-notice">${hidden}</li><li>${shown}</li>`
        )
        // The two items swapped by the time the browser is asked: the same elements, of the same names, in the same
        // order.
        const swapped = html.replace(
          `<li class="held-notice">${hidden}</li><li>${shown}</li>`,
          `<li>${shown}</li><li class="held-notice">${hidden}</li>`
        )
        const unknown = yield* render(html, ["markdown", "text"], { drawn: "unknown" })
        const drawn = drawnAs(swapped, { undrawn: ".held-notice" })
        assert.deepStrictEqual(yield* render(html, ["markdown", "text"], { drawn }), unknown, hidden)
        // As where the runs of text it says it did not draw are not the element's.
        const runs = drawnAs(swapped, { undrawnText: ".held-notice" })
        assert.deepStrictEqual(yield* render(html, ["markdown", "text"], { drawn: runs }), unknown, hidden)
      }
      // Two links of the same text to different pages, as two buttons to buy tickets, one hidden.
      const links = eventWithHeldNotice.replace(
        `<li class="held-notice">Sold out</li>`,
        `<li class="held-notice"><a href="/presale">Buy tickets</a></li><li><a href="/public-sale">Buy tickets</a></li>`
      )
      const swappedLinks = links.replace(
        `<li class="held-notice"><a href="/presale">Buy tickets</a></li><li><a href="/public-sale">Buy tickets</a></li>`,
        `<li><a href="/public-sale">Buy tickets</a></li><li class="held-notice"><a href="/presale">Buy tickets</a></li>`
      )
      assert.deepStrictEqual(
        yield* render(links, ["markdown", "text"], { drawn: drawnAs(swappedLinks, { undrawn: ".held-notice" }) }),
        yield* render(links, ["markdown", "text"], { drawn: "unknown" })
      )
    }))

  it.effect("gives the region where two items the browser walked in another order would be given alike", () =>
    Effect.gen(function*() {
      // A menu shown twice, once for each width of screen, the copy for narrow screens hidden: swapped or not, what
      // the region gives is the same, so the browser's word is used.
      const html = eventWithHeldNotice.replace(
        `<li class="held-notice">Sold out</li>`,
        `<li class="held-notice"><a href="/seats">Seat guide</a></li><li><a href="/seats">Seat guide</a></li>`
      )
      const rendered = yield* render(html, ["text"], { drawn: drawnAs(html, { undrawn: ".held-notice" }) })
      assert.include(rendered.text, "12 Pier Street, Fernvale")
      assert.strictEqual(occurrences(rendered.text ?? "", "Seat guide"), 1)
    }))

  it.effect("gives the render without the region where the time for asking the browser runs out", () =>
    Effect.gen(function*() {
      const unknown = yield* render(eventWithHeldNotice, ["markdown", "text"], { drawn: "unknown" })
      // The browser does not answer in the time left.
      assert.deepStrictEqual(
        yield* inspectedAs(eventWithHeldNotice, { _tag: "Browser", drawn: Effect.never, msLeft: Effect.succeed(0) }),
        unknown
      )
      // It answers, but too little time is left to render again, which nothing could stop on the Engine's thread.
      let asked = 0
      const late: Content.Drawing = {
        _tag: "Browser",
        drawn: Effect.succeed(drawnAs(eventWithHeldNotice, { undrawn: ".held-notice" })),
        msLeft: Effect.sync(() => asked++ === 0 ? 60_000 : 0)
      }
      assert.deepStrictEqual(yield* inspectedAs(eventWithHeldNotice, late), unknown)
      assert.strictEqual(asked, 2)
    }))

  it.effect("spends none of the time for asking the browser on its check for warnings, so a deadline gives the same Markdown with them asked", () =>
    Effect.gen(function*() {
      // A clock that moves on 1,000 ms each time the check starts, read against a deadline 600 ms off.
      const spans: Array<Tracer.Span> = []
      const tracer = Tracer.make({
        span(options) {
          const span = Tracer.nativeTracer.span(options)
          spans.push(span)
          return span
        }
      })
      const checks = () => spans.filter((span) => span.name === "Content.warningsOf").length
      const drawing: Content.Drawing = {
        _tag: "Browser",
        drawn: Effect.succeed(drawnAs(eventWithHeldNotice, { undrawn: ".held-notice" })),
        msLeft: Effect.sync(() => 600 - 1_000 * checks())
      }
      const renderedWith = (warningsFor: ReadonlyArray<Format>) =>
        Effect.gen(function*() {
          const content = yield* Content.Content
          const inspected = yield* content.inspect({ html: eventWithHeldNotice, url: pageUrl }, { mode: "headless" })
          return (yield* inspected.render({ formats: ["markdown"], fullPage: false, warningsFor }, drawing)).rendered
        }).pipe(Effect.scoped, Effect.provide(Content.layer), Effect.provideService(Tracer.Tracer, tracer))
      const without = yield* renderedWith([])
      assert.include(without.markdown, "12 Pier Street, Fernvale")
      const asked = yield* renderedWith(["markdown"])
      assert.strictEqual(asked.markdown, without.markdown)
      // The render with what the browser drew made the check.
      assert.strictEqual(checks(), 1)
    }))

  it.effect("reads no mark of its own in a page's attributes of the same name", () =>
    Effect.gen(function*() {
      const html = eventWithHeldNotice.replace(
        "<li>Sat, Mar 14, 8:00 PM</li>",
        `<li data-xrio-undrawn data-xrio-undrawn-text="0">Sat, Mar 14, 8:00 PM</li>`
      )
      assert.include(html, "data-xrio-undrawn")
      for (
        const rendered of [
          yield* render(html, ["text"]),
          yield* render(html, ["text"], { drawn: drawnAs(html, { undrawn: ".held-notice" }) })
        ]
      ) {
        assert.include(rendered.text ?? "", "Sat, Mar 14, 8:00 PM")
      }
    }))

  it.effect("gives the pick alone where a browser drew the page but cannot say what it drew", () =>
    Effect.gen(function*() {
      const rendered = yield* inspectedAs(eventWithHeldNotice, browserGiving(undefined))
      for (const format of ["markdown", "text"] as const) {
        const value = rendered[format] ?? ""
        assert.include(value, "Seat Map", format)
        for (const unexpected of ["12 Pier Street, Fernvale", "Sold out"]) assert.notInclude(value, unexpected, format)
      }
      // As Content gives it told it is unknown, and as when what the browser gives is not of this page.
      const unknown = yield* render(eventWithHeldNotice, ["markdown", "text"], { drawn: "unknown" })
      assert.deepStrictEqual(rendered, unknown)
      const otherPage = { ...drawnAs(eventWithHeldNotice, { undrawn: ".held-notice" }), names: 0 }
      assert.deepStrictEqual(yield* render(eventWithHeldNotice, ["markdown", "text"], { drawn: otherPage }), unknown)
      const fewer = drawnAs(eventWithHeldNotice, { undrawn: ".held-notice" })
      assert.deepStrictEqual(
        yield* render(eventWithHeldNotice, ["markdown", "text"], { drawn: { ...fewer, elements: fewer.elements - 1 } }),
        unknown
      )
    }))

  it.effect("warns of what the pick leaves out where the browser gives no answer, on a page of any size", () =>
    Effect.gen(function*() {
      // The render given in place of the one with what the browser drew, where it gives no answer, makes the check for
      // what its Formats warn of, as a render that asks nothing does: the pick leaves out what stands under the
      // page's heading, on the page and on one made up past 20,000 elements. Why the region is not given is logged all
      // the same.
      for (
        const [label, html] of [["a page", eventWithHeldNotice], [
          "a large page",
          eventWithHeldNoticeOf(20_000)
        ]] as const
      ) {
        const logged: Array<string> = []
        const logger = Logger.make((options) => void logged.push(String(options.message)))
        const { rendered, warnings } = yield* Effect.gen(function*() {
          const content = yield* Content.Content
          const inspected = yield* content.inspect({ html, url: pageUrl }, { mode: "headless" })
          return yield* inspected.render(
            { formats: ["markdown"], fullPage: false, warningsFor: ["markdown"] },
            browserGiving(undefined)
          )
        }).pipe(
          Effect.scoped,
          Effect.provide(Layer.mergeAll(Content.layer, Logger.layer([logger]))),
          Effect.provideService(References.MinimumLogLevel, "Info")
        )
        assert.deepStrictEqual(warnings, ["headingContentLeftOut"], label)
        assert.notInclude(rendered.markdown, "12 Pier Street, Fernvale", label)
        assert.include(
          logged,
          "The browser was not asked, as too little time was left, or could not say what it drew, so the region around " +
            "the page's heading is not given",
          label
        )
      }
    }))

  it.effect("asks the browser what it drew only of a page whose region around its heading may be given", () =>
    Effect.gen(function*() {
      let asked = 0
      const drawing: Content.Drawing = {
        _tag: "Browser",
        drawn: Effect.sync(() => {
          asked++
          return undefined
        }),
        msLeft: Effect.succeed(60_000)
      }
      yield* inspectedAs(articleInside(1), drawing)
      assert.strictEqual(asked, 0)
      yield* inspectedAs(eventWithHeldNotice, drawing)
      assert.strictEqual(asked, 1)
    }))

  it.effect(
    "asks the browser what it drew of a page of any number of elements",
    () =>
      Effect.gen(function*() {
        for (const elements of [1_000, 20_000, 60_000]) {
          const html = eventWithHeldNoticeOf(elements)
          let asked = 0
          const drawing: Content.Drawing = {
            _tag: "Browser",
            drawn: Effect.sync(() => {
              asked++
              return drawnAs(html, { undrawn: ".held-notice" })
            }),
            msLeft: Effect.succeed(600_000)
          }
          const rendered = yield* inspectedAs(html, drawing)
          assert.strictEqual(asked, 1, String(elements))
          // The region, without what the browser did not draw.
          assert.include(rendered.text, "12 Pier Street, Fernvale", String(elements))
          assert.notInclude(rendered.text, "Sold out", String(elements))
        }
      }),
    120_000
  )

  it.effect(
    "gives the render without the region where the render with it fails, as when its Formats are too long",
    () =>
      Effect.gen(function*() {
        const html = eventWithHeldNotice
        const drawn = drawnAs(html, { undrawn: ".held-notice" })
        const pick = (yield* render(html, ["markdown"], { drawn: "unknown" })).markdown ?? ""
        // A page whose served HTML fills the bound on Formats but for the pick's Markdown, as JSON writes them.
        const rawHtml = "x".repeat(maxFormatsLength - JSON.stringify(pick).length - 2)
        const rendered = yield* Effect.gen(function*() {
          const content = yield* Content.Content
          const inspected = yield* content.inspect({ html, rawHtml, url: pageUrl }, { mode: "headless" })
          const formatted = yield* inspected.render(
            { formats: ["rawHtml", "markdown"], fullPage: false },
            browserGiving(drawn)
          )
          return formatted.rendered
        }).pipe(Effect.scoped, Effect.provide(Content.layer))
        assert.strictEqual(rendered.markdown, pick)
      }),
    60_000
  )

  it.effect("gives the region as the HTML alone shows it where no browser drew the page", () =>
    Effect.gen(function*() {
      // A page saved and given to Content, with nothing to say what a browser would draw of it: what a stylesheet
      // hides is not known.
      for (
        const rendered of [
          yield* inspectedAs(eventWithHeldNotice, { _tag: "NoBrowser" }),
          yield* render(eventWithHeldNotice, ["markdown", "text"])
        ]
      ) {
        for (const expected of ["12 Pier Street, Fernvale", "Seat Map", "Sold out"]) {
          assert.include(rendered.text ?? "", expected)
        }
      }
    }))

  it.effect("keeps a side panel of notes in the region around the page's heading, though Readability leaves it out", () =>
    Effect.gen(function*() {
      // The event's page, its pick not too little of the page, with a note beside the block in an `<aside>`, which is
      // the page's frame and no box of links: Readability leaves it out of its pick, and the region keeps it.
      const html = Pages.eventBesideItsHeader(Pages.seatMapNote).replace(
        "</div></div>\n</div></body>",
        "</div><aside class=\"note\"><p>Bring a printed ticket, since phones are not scanned at the door.</p></aside></div>\n</div></body>"
      )
      const rendered = yield* mainContentOutcomes(render(html, ["markdown", "text"]))
      assert.deepStrictEqual(rendered.outcomes, ["found"])
      for (const format of ["markdown", "text"] as const) {
        const value = rendered.value[format] ?? ""
        for (const expected of ["Sat, Mar 14, 8:00 PM", "Seat Map", "Bring a printed ticket"]) {
          assert.include(value, expected, format)
        }
      }
    }))

  it.effect("reads the page's heading by the words a reader sees of it", () =>
    eventLayouts(
      Pages.eventBesideItsHeader(Pages.seatMapNote).replace(
        "<h1>Harbor Lights Quartet</h1>",
        "<h1>Harbor Lights Quartet<span hidden> tickets and reminders</span></h1>"
      ),
      "with hidden words in the heading"
    ))

  it.effect("reads the page's heading with a line break in it as the words it shows", () =>
    eventLayouts(
      Pages.eventBesideItsHeader(Pages.seatMapNote).replace(
        "<h1>Harbor Lights Quartet</h1>",
        "<h1>Harbor<br>Lights Quartet</h1>"
      ),
      "with a line break in the heading"
    ))

  it.effect("reads the page's heading against its title in any script", () =>
    eventLayouts(
      Pages.eventBesideItsHeader(Pages.seatMapNote).replace(
        "<title>Harbor Lights Quartet | Fernvale Tickets</title>",
        "<title>Квартет Северное Сияние | Билеты Фернвейла</title>"
      ).replace("<h1>Harbor Lights Quartet</h1>", "<h1>Квартет Северное Сияние</h1>"),
      "with a Cyrillic title"
    ))

  it.effect("gives no title of the page's in the region of its body", () =>
    Effect.gen(function*() {
      const page = Pages.eventBesideItsHeader(Pages.seatMapNote).replace(`<div id="app">`, "")
        .replace("</div>\n</div></body>", "</div></body>")
      // The page's title written at the start of its body, where an early end of its head leaves it.
      const html = page.replace(
        "<title>Harbor Lights Quartet | Fernvale Tickets</title></head><body>",
        "</head><body><title>Harbor Lights Quartet | Fernvale Tickets</title>"
      )
      yield* eventLayouts(html, "with its title in the body")
      const rendered = yield* render(html, ["markdown", "text"])
      for (const format of ["markdown", "text"] as const) {
        assert.notInclude(rendered[format], "Fernvale Tickets", format)
      }
    }))

  it.effect("gives an image a page loads lazily its real address in the region, made absolute", () =>
    Effect.gen(function*() {
      const html = Pages.eventBesideItsHeader(Pages.seatMapNote).replace(
        "<h2>Seat Map</h2>",
        `<h2>Seat Map</h2><img class="lazyload" src="/images/blank.gif" data-src="/maps/hall.png" alt="The hall seats">`
      )
      const rendered = yield* render(html, ["markdown"])
      assert.include(rendered.markdown, "12 Pier Street, Fernvale")
      assert.include(rendered.markdown, "![The hall seats](https://example.com/maps/hall.png)")
    }))

  it.effect("gives the image a <noscript> holds in place of its placeholder, in the region", () =>
    Effect.gen(function*() {
      const html = Pages.eventBesideItsHeader(Pages.seatMapNote).replace(
        "<h2>Seat Map</h2>",
        `<h2>Seat Map</h2><img src="/images/blank.gif" alt=""><noscript><img src="/maps/hall.png" alt="The hall's seats"></noscript>`
      )
      const rendered = yield* render(html, ["markdown"])
      assert.include(rendered.markdown, "12 Pier Street, Fernvale")
      assert.include(rendered.markdown, "![The hall's seats](https://example.com/maps/hall.png)")
      assert.notInclude(rendered.markdown, "blank.gif")
    }))

  it.effect("keeps a pick under the heading that says most of the title, not a masthead that names the site", () =>
    Effect.gen(function*() {
      const rendered = yield* render(Pages.articleUnderMasthead, ["markdown", "text"])
      for (const format of ["markdown", "text"] as const) {
        assert.include(rendered[format], "Forty cyclists met at the harbor", format)
        assert.include(rendered[format], "The club plans a second rally", format)
        assert.notInclude(rendered[format], "Schools in Gull Island", format)
      }
    }))

  it.effect("keeps a pick in the main region beside a banner with the page's heading, which is the page's frame", () =>
    Effect.gen(function*() {
      const layouts = {
        "as it is": Pages.timetableUnderBanner,
        // The banner wrapped in a section, or a plain `<div>`, beside the main region.
        "in a section": Pages.timetableUnderBanner.replace("<header>", "<section><header>").replace(
          "</header>",
          "</header></section>"
        ),
        "in a div": Pages.timetableUnderBanner.replace("<header>", "<div><header>").replace(
          "</header>",
          "</header></div>"
        )
      }
      for (const [layout, html] of Object.entries(layouts)) {
        const rendered = yield* render(html, ["markdown", "text"])
        for (const format of ["markdown", "text"] as const) {
          for (const expected of ["06:40", "19:35", "Fernvale to Gull Island"]) {
            assert.include(rendered[format], expected, `${layout} ${format}`)
          }
        }
      }
    }))

  it.effect("keeps a pick in the main region beside an introduction under the page's heading, of paragraphs", () =>
    Effect.gen(function*() {
      // The banner a plain `<div>`, which is no frame: whatever of it is given, the departures, the pick, stay.
      const hero = Pages.timetableUnderBanner.replace("<header>", `<div class="hero">`).replace("</header>", "</div>")
      const layouts = {
        "in a hero": hero,
        "in two linked cards": hero.replace("</h1>", `</h1><a class="card" href="/plan">`).replace(
          "<p>Tickets are sold",
          `</a><a class="card" href="/tickets"><p>Tickets are sold`
        ).replace(`</div>\n<main>`, `</a></div>\n<main>`)
      }
      for (const [layout, html] of Object.entries(layouts)) {
        const rendered = yield* render(html, ["markdown", "text"])
        for (const format of ["markdown", "text"] as const) {
          for (const expected of ["06:40", "19:35", "Fernvale to Gull Island"]) {
            assert.include(rendered[format], expected, `${layout} ${format}`)
          }
        }
      }
    }))

  it.effect("keeps a dialog the pick holds open in the region around the page's heading", () =>
    Effect.gen(function*() {
      const html = Pages.eventBesideItsHeader(Pages.seatMapNote).replace(
        "</p></section>",
        "</p><dialog open><p>Tickets at the east entrance require a printed pass.</p></dialog></section>"
      )
      yield* eventLayouts(html, "with an open dialog in the block")
      const rendered = yield* render(html, ["markdown", "text"])
      for (const format of ["markdown", "text"] as const) {
        assert.include(rendered[format], "Tickets at the east entrance require a printed pass.", format)
      }
    }))

  it.effect("keeps a pick that holds a heading that repeats the title, beside a masthead that says more of it", () =>
    Effect.gen(function*() {
      // A site's name longer than the article's heading.
      const html = Pages.articleUnderMasthead.replace(
        "<title>Morning Coffee Rally | Fernvale News</title>",
        "<title>Coffee Rally | The Fernvale County News</title>"
      ).replace("<h1>Fernvale News</h1>", "<h1>The Fernvale County News</h1>").replace(
        "<h1>Morning Coffee Rally</h1>",
        "<h1>Coffee Rally</h1>"
      )
      const rendered = yield* render(html, ["markdown", "text"])
      for (const format of ["markdown", "text"] as const) {
        assert.include(rendered[format], "Forty cyclists met at the harbor", format)
        assert.notInclude(rendered[format], "Schools in Gull Island", format)
      }
    }))

  it.effect("keeps a pick whose own heading is no <h1>, beside a masthead that names the site", () =>
    Effect.gen(function*() {
      // The article's heading an `<h2>`, and the paper's name, in its masthead's `<h1>`, the longer.
      const html = Pages.articleUnderMasthead.replace(
        "<title>Morning Coffee Rally | Fernvale News</title>",
        "<title>Coffee Rally | The Fernvale County News</title>"
      ).replace("<h1>Fernvale News</h1>", "<h1>The Fernvale County News</h1>").replace(
        "<h1>Morning Coffee Rally</h1>",
        "<h2>Coffee Rally</h2>"
      )
      const rendered = yield* render(html, ["markdown", "text"])
      for (const format of ["markdown", "text"] as const) {
        assert.include(rendered[format], "Forty cyclists met at the harbor", format)
        assert.notInclude(rendered[format], "Schools in Gull Island", format)
      }
    }))

  it.effect("reads no heading that says only the site's name in the title as the page's own", () =>
    Effect.gen(function*() {
      const layouts = {
        // The site's name in the banner and over the results, each an `<h1>`.
        "named twice": Pages.homeBesideResults.replace(
          `<header><nav>`,
          "<header><h1>Homes</h1><nav>"
        ).replace("<h2>Homes in Fernvale</h2>", "<h1>Homes</h1>"),
        // A heading over the results that the title ends with, the site's name.
        "over the results": Pages.homeBesideResults.replace(
          "<title>48 Quarry Road, Fernvale | Homes</title>",
          "<title>48 Quarry Road, Fernvale | Fernvale Homes</title>"
        ).replace(`<div class="disclaimers">`, `<h1>Fernvale Homes</h1><div class="disclaimers">`)
      }
      for (const [layout, html] of Object.entries(layouts)) {
        const rendered = yield* render(html, ["markdown", "text"])
        for (const format of ["markdown", "text"] as const) {
          // The home's details, and the pick beside them, the notes below the results.
          for (const expected of ["$289,900", "Bedrooms: 3", "$214,000", "Listing information is provided"]) {
            assert.include(rendered[format], expected, `${layout} ${format}`)
          }
        }
      }
    }))

  it.effect("gives the view around the page's heading where an article's own header holds it", () =>
    Effect.gen(function*() {
      const html = Pages.homeBesideResults.replace(
        `<div class="detail">\n<h1>48 Quarry Road, Fernvale</h1>`,
        `<article class="detail">\n<header><h1>48 Quarry Road, Fernvale</h1></header>`
      ).replace("</div></div>\n<footer>", "</article></div>\n<footer>")
      const rendered = yield* mainContentOutcomes(render(html, ["markdown", "text"]))
      assert.deepStrictEqual(rendered.outcomes, ["found"])
      for (const format of ["markdown", "text"] as const) {
        const value = rendered.value[format] ?? ""
        for (const expected of ["$289,900", "Bedrooms: 3", "$214,000", "Listing information is provided"]) {
          assert.include(value, expected, format)
        }
      }
    }))

  it.effect("reads the page's heading as one word where inline elements part it", () =>
    Effect.gen(function*() {
      const page = Pages.eventBesideItsHeader(Pages.seatMapNote)
      yield* eventLayouts(
        page.replace(
          "<title>Harbor Lights Quartet | Fernvale Tickets</title>",
          "<title>HarborFest Quartet | Fernvale Tickets</title>"
        ).replace("<h1>Harbor Lights Quartet</h1>", "<h1><strong>Harbor</strong>Fest Quartet</h1>"),
        "with a word in two elements"
      )
      yield* eventLayouts(
        page.replace("<h1>Harbor Lights Quartet</h1>", "<h1>Har<wbr>bor Lights Quartet</h1>"),
        "with a place to break a word"
      )
    }))

  it.effect("reads the page's heading shown twice, once for each width of screen, as one", () =>
    eventLayouts(
      Pages.eventBesideItsHeader(Pages.seatMapNote).replace(
        "<header><h1>Harbor Lights Quartet</h1>",
        `<header><h1 class="narrow">Harbor Lights Quartet</h1><h1 class="wide">Harbor Lights Quartet</h1>`
      ),
      "with the heading twice"
    ))

  it.effect("keeps the pick where two headings say as much of the title, each otherwise", () =>
    Effect.gen(function*() {
      const html = Pages.eventBesideItsHeader(Pages.seatMapNote).replace(
        "<header><h1>Harbor Lights Quartet</h1>",
        "<header><h1>Harbor Lights Quartet</h1><h1>Quartet Harbor Lights</h1>"
      )
      const rendered = yield* render(html, ["markdown", "text"])
      for (const format of ["markdown", "text"] as const) {
        assert.include(rendered[format], "is sold at the box office", format)
        assert.notInclude(rendered[format], "12 Pier Street, Fernvale", format)
      }
    }))

  it.effect("reads a curly apostrophe in the page's heading as a straight one in its title", () =>
    eventLayouts(
      Pages.eventBesideItsHeader(Pages.seatMapNote).replace(
        "<title>Harbor Lights Quartet | Fernvale Tickets</title>",
        "<title>D'Angelo Live | Fernvale Tickets</title>"
      ).replace("<h1>Harbor Lights Quartet</h1>", "<h1>D’Angelo Live</h1>"),
      "with a curly apostrophe"
    ))

  it.effect("keeps a short pick that shows more than half of the region around the page's heading", () =>
    Effect.gen(function*() {
      const html = Pages.eventBesideItsHeader(`${Pages.seatMapNote} `.repeat(3))
      const rendered = yield* render(html, ["markdown"])
      assert.include(rendered.markdown, "Seat Map")
      assert.notInclude(rendered.markdown, "12 Pier Street, Fernvale")
    }))

  it.effect("gives the view around the page's heading where the pick is in the main region and the heading outside it", () =>
    Effect.gen(function*() {
      const rendered = yield* mainContentOutcomes(render(Pages.homeBesideResults, ["markdown", "text"]))
      assert.deepStrictEqual(rendered.outcomes, ["found"])
      for (const format of ["markdown", "text"] as const) {
        const value = rendered.value[format] ?? ""
        for (const expected of ["$289,900", "Bedrooms: 3", "$214,000", "Greenhouse: on the south wall"]) {
          assert.include(value, expected, format)
        }
        // The pick, the results and the notes below them, stays, before the details, as in the page.
        for (const pick of ["13 Quarry Road", "Listing information is provided"]) {
          assert.include(value, pick, format)
          assert.isBelow(value.indexOf(pick), value.indexOf("48 Quarry Road, Fernvale"), format)
        }
      }
    }))

  it.effect("keeps the pick where no script ran, whose page is not its copy's tree", () =>
    Effect.gen(function*() {
      const event = yield* render(Pages.eventBesideItsHeader(Pages.seatMapNote), ["markdown"], { mode: "http" })
      assert.notInclude(event.markdown, "12 Pier Street, Fernvale")
      const home = yield* render(Pages.homeBesideResults, ["markdown"], { mode: "http" })
      assert.include(home.markdown, "Listing information is provided")
    }))

  it.effect("gives the whole page, as before, wherever the pick is too little of the page, whatever the region", () =>
    Effect.gen(function*() {
      // Pages whose pick is too little of the page to be taken, so that the whole page was given: what is given is
      // what was given before, the same code with the rule switched off, exactly, however large the region of the
      // page's heading would be.
      const options = { formats: ["markdown", "text"], fullPage: false, mode: "headless" } as const
      // The ferry's notes as a list in a plain `<div>`, with a list of routes after the page's main region; and the
      // home's page without its first note, with a list of sales nearby after the home's details. Their regions
      // show less than half of the page, though with the pick given beside them they would show more.
      const notes = [...Pages.timetableUnderBanner.matchAll(/<p>((?:Plan|Arrive|Tickets|Dogs|In fog)[^<]*)<\/p>/g)]
        .map((match) => `<li>${match[1] ?? ""}</li>`).join("")
      const ferry = Pages.timetableUnderBanner.replace(
        /<header>[\s\S]*?<\/header>/,
        `<div class="hero"><h1>Fernvale Ferry Timetable</h1><ul>${notes}</ul></div>`
      ).replace(
        "</main>",
        `</main><ul class="routes">${
          Array.from({ length: 25 }, (_, index) => `<li>Local route and connecting bus service number ${index}.</li>`)
            .join("")
        }</ul>`
      )
      const home = Pages.homeBesideResults.replace(
        /<div class="disclaimers"><p>[^<]*<\/p>/,
        `<div class="disclaimers">`
      )
        .replace(
          "</div></div>\n<footer>",
          `</div></div><ul class="sales">${
            Array.from({ length: 80 }, (_, index) => `<li>${index + 1} Mill Lane, sold for $${200 + index},000</li>`)
              .join("")
          }</ul>\n<footer>`
        )
      // The event's page with its seat map's text again in an open modal dialog in its block, and 23 shows listed
      // after its region: the region shows less than half of the page, its modal's text left out on both sides.
      const modal = eventWithModal(23)
      // The same with a menu beside the heading, which the region's copy leaves out: the region is measured as it
      // is given, its modal's text left out, not as its part of the page shows.
      const withMenu = eventWithModal(
        20,
        `<nav>${
          [
            "Buy tickets by phone with the box office",
            "Browse season ticket packages and memberships",
            "Find information about concert tickets and discounts"
          ].map((label, index) => `<a href="/menu/${index}">${label}</a>`).join(" ")
        }</nav>`
      )
      const withLink = eventWithModal(
        17,
        `<nav><ul><li><a href="/venue">Visit our venue: travel and parking guide 1</a></li></ul></nav>`
      )
      // The seat map's text again in a `<noscript>`, and in a dialog opened as a modal, which a browser writes out
      // with `open` alone, beside three items of event information after the heading.
      const withNoscript = eventWithModal(23, "", `<noscript>${Pages.seatMapNote}</noscript>`)
      const withNativeModal = eventWithModal(
        20,
        `<ul>${
          [1, 2, 3].map((entrance) => `<li>Event information, entrance ${entrance}</li>`).join("")
        }</ul><nav><ul><li><a href="/venue">Visit our venue: travel and parking guide 1</a></li></ul></nav>`,
        `<dialog open><p>${Pages.seatMapNote}</p></dialog>`
      )
      const pages: Array<readonly [string, string]> = [
        ["ferry with routes", ferry],
        ["home with sales", home],
        ["event with a modal", modal],
        ["event with a modal and a menu", withMenu],
        ["event with a modal and a link", withLink],
        ["event with a noscript", withNoscript],
        ["event with a native modal", withNativeModal],
        // With the seat map in an `<aside>`, which Readability leaves out of its pick, the notice alone.
        [
          "event with the seat map in an aside",
          Pages.eventBesideItsHeader(Pages.seatMapNote).replace(`<section class="seats">`, `<aside class="seats">`)
            .replace("</section>", "</aside>")
        ],
        ["event with 40 notes", eventWithNotes(40)],
        ["event with 160 notes", eventWithNotes(160)]
      ]
      for (const [name, html] of pages) {
        const pick = yield* renderPage({ html, url: pageUrl }, options, undefined, 0)
        assert.deepStrictEqual(pick.mainContent, { _tag: "Outcome", outcome: "tooLittle" }, name)
        const result = yield* renderPage({ html, url: pageUrl }, options)
        assert.deepStrictEqual(result, pick, name)
      }
    }))

  it.effect("gives every block of Readability's pick, in every markup the pages around the heading were written in", () =>
    Effect.gen(function*() {
      // The ferry's banner wrapped three ways, its travel notes written three ways; the event's block with a
      // dialog by element or by role, beside the seat map's text or around it; the home's details three ways.
      const notes = [
        ...Pages.timetableUnderBanner.matchAll(/<p>((?:Plan|Arrive|Tickets|Dogs|In fog)[^<]*)<\/p>/g)
      ].map((match) => match[1] ?? "")
      const banners = {
        header: (body: string) => `<header><h1>Fernvale Ferry Timetable</h1>${body}</header>`,
        div: (body: string) => `<div class="hero"><h1>Fernvale Ferry Timetable</h1>${body}</div>`,
        section: (body: string) => `<section><h1>Fernvale Ferry Timetable</h1>${body}</section>`
      }
      const noteLayouts = {
        paragraphs: notes.map((note) => `<p>${note}</p>`).join("\n"),
        list: `<ul>${notes.map((note) => `<li>${note}</li>`).join("")}</ul>`,
        divs: notes.map((note) => `<div>${note}</div>`).join("\n")
      }
      const pages: Record<string, string> = {}
      for (const [banner, wrap] of Object.entries(banners)) {
        for (const [layout, body] of Object.entries(noteLayouts)) {
          pages[`ferry, ${banner}, ${layout}`] = Pages.timetableUnderBanner.replace(
            /<header>[\s\S]*?<\/header>/,
            wrap(body)
          )
        }
      }
      const event = Pages.eventBesideItsHeader(Pages.seatMapNote)
      const pass = "<p>Tickets at the east entrance require a printed pass.</p>"
      const seats = `<p>${Pages.seatMapNote}</p>`
      pages["event, dialog element beside"] = event.replace(seats, `${seats}<dialog open>${pass}</dialog>`)
      pages["event, dialog role beside"] = event.replace(seats, `${seats}<div role="dialog">${pass}</div>`)
      pages["event, dialog role around"] = event.replace(seats, `<div role="dialog">${seats}${pass}</div>`)
      pages["event, alert dialog role beside"] = event.replace(seats, `${seats}<div role="alertdialog">${pass}</div>`)
      // Text directly in a container, which Readability moves into an element of its own.
      const passText = "Tickets at the east entrance require a printed pass."
      pages["event, text in a dialog role"] = event.replace(
        seats,
        `${seats}<div role="dialog" aria-label="Entrance instructions">${passText}</div>`
      )
      pages["event, text in a div"] = event.replace(seats, `${seats}<div>${passText}</div>`)
      // A block of the pick that is also a part of another block, in the header.
      pages["event, a block inside another"] = event.replace(
        seats,
        `${seats}<div role="dialog">Use the east entrance after 8 PM.<button>Close</button></div>`
      ).replace("No re-entry", "Superseded instruction: Use the east entrance after 8 PM.")
      // The heading over the results that Readability takes out is the page's title, word for word.
      pages["home, a heading that is the title"] = Pages.homeBesideResults.replace(
        "<h2>Homes in Fernvale</h2>",
        "<h2>48 Quarry Road, Fernvale | Homes</h2>"
      )
      pages["home, as it is"] = Pages.homeBesideResults
      pages["home, its own header"] = Pages.homeBesideResults.replace(
        `<div class="detail">\n<h1>48 Quarry Road, Fernvale</h1>`,
        `<article class="detail">\n<header><h1>48 Quarry Road, Fernvale</h1></header>`
      ).replace("</div></div>\n<footer>", "</article></div>\n<footer>")
      pages["home, a dialog"] = Pages.homeBesideResults.replace(
        `<div class="detail">`,
        `<div class="detail" role="dialog">`
      )
      const options = { formats: ["markdown", "text"], fullPage: false, mode: "headless" } as const
      for (const [name, html] of Object.entries(pages)) {
        // With no second search, what is given is what was given before the heading's region, by the same code.
        const pick = yield* renderPage({ html, url: pageUrl }, options, undefined, 0)
        const result = yield* renderPage({ html, url: pageUrl }, options)
        if (pick.mainContent?._tag === "Outcome" && pick.mainContent.outcome === "found") {
          assertHoldsBlocks(result.rendered.text, pick.rendered.text, `${name}, text`)
          assertHoldsBlocks(result.rendered.markdown, pick.rendered.markdown, `${name}, markdown`)
        } else {
          // A pick not taken, as one mostly a dialog's text, gives the whole page, as before.
          assert.deepStrictEqual(result.rendered, pick.rendered, name)
        }
      }
    }))

  it.effect.prop(
    "keeps every block of the pick of an article under a masthead that names the site, whichever part of the title the name is",
    [
      Schema.NonEmptyArray(Schema.Literals(Pages.headlineWords)).check(Schema.isMaxLength(4)),
      Schema.NonEmptyArray(Schema.Literals(Pages.siteNameWords)).check(Schema.isMaxLength(4)),
      Schema.Literals(["|", "-", "–", "—", "·", "»", "/", ":"]),
      Schema.Boolean,
      Schema.Literals(["h1", "h2", "h3", "none"]),
      Schema.Literals([1, 2])
    ],
    ([headline, site, separator, siteFirst, headingTag, mastheads]) =>
      Effect.gen(function*() {
        const page = {
          headline: headline.join(" "),
          site: site.join(" "),
          separator,
          siteFirst,
          headingTag,
          mastheads
        }
        const html = Pages.articleUnderSiteName(page)
        // With no second search, what is given is what was given before the heading's region, by the same code.
        const options = { formats: ["markdown", "text"], fullPage: false, mode: "headless" } as const
        const pick = yield* renderPage({ html, url: pageUrl }, options, undefined, 0)
        const rendered = yield* renderPage({ html, url: pageUrl }, options)
        if (pick.mainContent?._tag === "Outcome" && pick.mainContent.outcome === "found") {
          assertHoldsBlocks(rendered.rendered.text, pick.rendered.text, JSON.stringify(page))
          assertHoldsBlocks(rendered.rendered.markdown, pick.rendered.markdown, JSON.stringify(page))
        }
        assert.include(rendered.rendered.markdown, "Forty cyclists met at the harbor", JSON.stringify(page))
      }),
    { arbitrary: { runs: 60 } }
  )
})

/**
 * The event's page with its seat map's text again in `modal`, by default an open modal dialog, in its block,
 * `menu` after its heading, and `shows` listed after the region around its heading.
 */
const eventWithModal = (
  shows: number,
  menu = "",
  modal = `<dialog open aria-modal="true"><p>${Pages.seatMapNote}</p></dialog>`
) =>
  Pages.eventBesideItsHeader(Pages.seatMapNote).replace(
    `<p>${Pages.seatMapNote}</p>`,
    `<p>${Pages.seatMapNote}</p>${modal}`
  ).replace("</h1>", `</h1>${menu}`).replace(
    "</div></body>",
    `</div><ul class="shows">${
      Array.from({ length: shows }, (_, index) => `<li>Apr ${index + 1}, Tidewater Trio, Harbor Hall</li>`).join("")
    }</ul></body>`
  )

/** The event's page with `count` short notes in a list after the region around its heading. */
const eventWithNotes = (count: number) =>
  Pages.eventBesideItsHeader(Pages.seatMapNote).replace(
    "</div></body>",
    `</div><ul class="notes">${
      Array.from({ length: count }, (_, index) => `<li>Note ${index}, kept</li>`).join("")
    }</ul></body>`
  )

/** Text's blocks, the parts blank lines part, each with its runs of white space made one space. */
const textBlocksOf = (text: string): Array<string> =>
  text.split(/\n{2,}/).map((block) => block.replace(/\s+/g, " ").trim()).filter((block) => block !== "")

/**
 * Asserts that every block of `given`, Markdown or text as it was given with the rule switched off, is a block of
 * `result`, as often as `given` has it (`textBlocksOf`): what `renderPage` holds where it makes them.
 */
const assertHoldsBlocks = (result: string | undefined, given: string | undefined, message: string): void => {
  const left = new Map<string, number>()
  for (const block of textBlocksOf(result ?? "")) left.set(block, (left.get(block) ?? 0) + 1)
  for (const block of textBlocksOf(given ?? "")) {
    const count = left.get(block) ?? 0
    assert.isAbove(count, 0, `${message}: ${block}`)
    left.set(block, count - 1)
  }
}

// How many times `effect` copies a whole document, through linkedom's
// `Document.prototype.cloneNode`, which a document's copy for the search for
// its main content calls.
const withDocumentCopies = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => vi.spyOn(parseHTML("<html></html>").Document.prototype, "cloneNode")),
    (spy) => Effect.map(effect, (value) => ({ value, copies: spy.mock.calls.length })),
    (spy) => Effect.sync(() => spy.mockRestore())
  )
const documentCopies = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(withDocumentCopies(effect), ({ copies }) => copies)

describe("Content.render, the copy for the search for the main content", () => {
  it.effect("copies a page it searches, and not one too deep to search", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        assert.strictEqual(yield* documentCopies(render(articleInside(124), ["markdown", "text"], { mode })), 1, mode)
        assert.strictEqual(yield* documentCopies(render(articleInside(125), ["markdown", "text"], { mode })), 0, mode)
      }
    }))

  it.effect("copies a page again only where the region of its heading may replace the pick, in a browser Mode", () =>
    Effect.gen(function*() {
      // Searched again in a copy whose elements are marked with their places in the page.
      for (const html of [Pages.eventBesideItsHeader(Pages.seatMapNote), Pages.homeBesideResults]) {
        assert.strictEqual(yield* documentCopies(render(html, ["markdown"])), 2)
        assert.strictEqual(yield* documentCopies(render(html, ["markdown"], { mode: "http" })), 1)
      }
      // A long pick under a heading inside the main region, and one whose region around a heading outside it
      // shows less than twice the pick.
      const longArticle = Pages.article.replace(
        "</article>",
        `${
          "<p>Tides rise and fall twice a day, pulled by the moon and the sun, and the coast changes.</p>".repeat(10)
        }</article>`
      )
      assert.strictEqual(yield* documentCopies(render(longArticle, ["markdown"])), 1)
      const longPick = Pages.homeBesideResults.replace(
        /<div class="disclaimers">.*?<\/div>/s,
        (block) => block.repeat(3)
      )
      assert.strictEqual(yield* documentCopies(render(longPick, ["markdown"])), 1)
    }))

  it.effect("keeps the pick of a page with more elements than the second search may mark, and searches one with fewer again", () =>
    Effect.gen(function*() {
      // The event's page, its elements made up to about a bound of 3,000 with empty elements beside its region:
      // the rule's two sides at a bound the test sets, as `ElementBound.ratio.test.ts` holds them at the real one.
      const most = 3_000
      const event = Pages.eventBesideItsHeader(Pages.seatMapNote)
      const own = parseHTML(event).document.querySelectorAll("*").length
      const withElements = (elements: number) =>
        event.replace("</body>", `<div class="filler">${"<i></i>".repeat(elements - own - 1)}</div></body>`)
      const read = (html: string) =>
        withDocumentCopies(
          renderPage(
            { html, url: pageUrl },
            { formats: ["markdown"], fullPage: false, mode: "headless" },
            undefined,
            most
          )
        )
      const region = yield* read(withElements(most - 100))
      assert.strictEqual(region.copies, 2)
      assert.deepStrictEqual(region.value.mainContent, { _tag: "Outcome", outcome: "found" })
      assert.include(region.value.rendered.markdown, "Sat, Mar 14, 8:00 PM")
      assert.include(region.value.rendered.markdown, "Seat Map")
      // Past the bound, the page is searched once, and the region is not taken: the pick stays Readability's.
      const pick = yield* read(withElements(most + 100))
      assert.strictEqual(pick.copies, 1)
      assert.deepStrictEqual(pick.value.mainContent, { _tag: "Outcome", outcome: "found" })
      assert.include(pick.value.rendered.markdown, "Seat Map")
      assert.notInclude(pick.value.rendered.markdown, "Sat, Mar 14, 8:00 PM")
    }))
})

describe("Content.render, any input", () => {
  it.effect("reads fragments and text without markup as a browser would", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* render("", ["markdown", "text", "links", "metadata"], { fullPage: true }), {
        markdown: "",
        text: "",
        links: [],
        metadata: {}
      })
      assert.deepStrictEqual(yield* render("hello", ["text"], { fullPage: true }), { text: "hello" })
      assert.deepStrictEqual(yield* render("<p>a</p><p>b</p>", ["markdown", "text"], { fullPage: true }), {
        markdown: "a\n\nb",
        text: "a\n\nb"
      })
    }))

  it.effect("reads lone surrogates as the U+FFFD a browser writes in their place", () =>
    Effect.gen(function*() {
      // A page's script can put them in its DOM, from which a browser Mode reads the page.
      const page = `<title>A\udc00\udc00</title><p>B\udc00\udc00 C\ud800</p><p title="\udc00\udc00">D</p>`
      const { text, metadata } = yield* render(page, ["text", "metadata"], { fullPage: true })
      assert.strictEqual(metadata?.title, "A\ufffd\ufffd")
      assert.strictEqual(text, "B\ufffd\ufffd C\ufffd\n\nD")
      assert.strictEqual((yield* inspect(page)).words, 3)
    }))

  it.effect("refuses a page whose URL is not an absolute http or https URL", () =>
    Effect.gen(function*() {
      for (const url of ["/relative", "file:///etc/hosts", "not a url"]) {
        const error = yield* Effect.flip(render(Pages.short, ["markdown"], { url }))
        assert.strictEqual(error._tag, "UnreadableContent", url)
      }
    }))
})

/** How `inspectThenRender` reads a page. */
interface InspectAndRender {
  /** The Mode the page is read as, `headless` unless given. */
  readonly mode?: ResolvedMode
  /** Whether its scripts ran where its HTML was taken, as the Mode says unless given (`InspectOptions.scriptsRan`). */
  readonly scriptsRan?: boolean
  readonly fullPage?: boolean
  /** The Formats the caller is given, of which what they warn of is read: all those rendered unless given. */
  readonly warningsFor?: ReadonlyArray<Format>
}

/**
 * A page inspected as `options` says, then rendered from that inspection in
 * `formats`, with what they warn of, by `layer`, Content in the calling
 * process unless given.
 */
const inspectThenRender = (
  html: string,
  formats: ReadonlyArray<Format>,
  options: InspectAndRender = {},
  layer: Layer.Layer<Content.Content> = Content.layer
) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    return yield* Effect.scoped(Effect.gen(function*() {
      const mode = options.mode ?? "headless"
      const page = yield* content.inspect(
        { html, url: pageUrl },
        options.scriptsRan === undefined ? { mode } : { mode, scriptsRan: options.scriptsRan }
      )
      return yield* page.render({
        formats,
        fullPage: options.fullPage ?? false,
        warningsFor: options.warningsFor ?? formats
      }, { _tag: "NoBrowser" })
    }))
  }).pipe(Effect.provide(layer))

/** Forty made-up lines, more words than the article beside them, for text a page holds but a browser does not draw. */
const pickupPoints = Array.from(
  { length: 40 },
  (_, index) => `Pickup point ${index} beside the ferry terminal kiosk number ${index * 7} open early`
)

/** The product page (`Pages.productBesideItsReviews`) with a pickup point's `select` in place of its reviews. */
const productWithPickup = (select: string) =>
  Pages.productBesideItsReviews.replace(
    /<div class="box"><h2>Reviews<\/h2>[\s\S]*?<\/ul><\/div>/,
    `<div class="box"><h2>Pickup</h2><label>Pickup point ${select}</label></div>`
  )

/** How many times a page inspected and rendered as Markdown is searched a second time, for the warning, by its spans. */
const secondSearches = (html: string) =>
  Effect.map(
    spansOf(inspectThenRender(html, ["markdown"])),
    ({ spans }) => spans.filter((span) => span.name === "Content.searchUnderHeading").length
  )

describe("Content.render, a board's listing beside one item opened", () => {
  // The board's address, a search's, whatever page the job is.
  const searchUrl = "https://example.com/jobs?q=harbor"
  const plainUrl = "https://example.com/harbor-work"

  it.effect("gives the job opened and then every card, where a sign says the page is a board", () =>
    Effect.gen(function*() {
      const pages: ReadonlyArray<readonly [string, Pages.JobBoardOptions, string]> = [
        ["its address names a search", {}, searchUrl],
        ["a result count beside the cards", { count: "plain" }, plainUrl],
        ["a result count with its number in bold", { count: "bold" }, plainUrl],
        ["page links after the cards", { pageLinks: "numbered" }, plainUrl],
        ["a next page link alone, its number under the list's own key", { pageLinks: "nextByListKey" }, plainUrl],
        ["a count of results beside a pagination of one page", { count: "inPageLinks" }, plainUrl],
        [
          "a next page link in a hash route",
          { pageLinks: "hashRoute" },
          "https://example.com/portal#/harbor-work?page=1"
        ],
        [
          "numbered page links that leave out the page's own query",
          { pageLinks: "numbered" },
          `${plainUrl}?context=main`
        ],
        ["the job opened first, headed only by its qualifications", { openedFirst: "recommendedOnly" }, searchUrl],
        ["the job opened is titled as a card is", { openedTitle: "h2" }, plainUrl],
        ["the job opened is the page's h1, titled as a card is", { openedTitle: "h1" }, plainUrl],
        ["its linked data says it is a search's results", { declaresResults: true }, plainUrl],
        ["three jobs share each title", { repeatedTitles: true }, searchUrl],
        ["a card holds a paragraph Readability keeps", { paragraphInCard: true }, searchUrl],
        ["a link to save each job before its title", { saveLinks: true }, searchUrl],
        ["each job's link a hash route", { hashRoutes: true }, searchUrl],
        ["a longer section of related stories after the job", { relatedStories: true }, searchUrl],
        [
          "a card's long paragraph, the cards beside the job",
          { paragraphInCard: true, cardsBesideOpened: true },
          searchUrl
        ],
        ["a result count, its number and its noun apart", { count: "spans" }, plainUrl],
        ["a result count inside the element that holds the cards", { count: "inGrid" }, plainUrl],
        ["the job opened first, a heading above its requirements", { openedFirst: true }, searchUrl],
        ["a section of recommended reading before the board", { readingBefore: true }, searchUrl],
        [
          "a larger employer row, and a sidebar naming one employer",
          { employerRow: true, openedTitle: "h2" },
          plainUrl
        ],
        ["the page's title names the job opened", { titleIsOpened: "alone", openedTitle: "h1" }, plainUrl],
        ["its address names a search in a hash route", {}, "https://example.com/portal#/jobs?q=harbor"],
        ["its address names a search, with a fragment that names no route", {}, `${searchUrl}#//`],
        ["a card's link with a fragment that names no route", { fragmentWithoutRoute: true }, searchUrl],
        ["a larger directory of firms first, one firm's paragraph in the pick", { employerDirectory: true }, searchUrl],
        [
          "the page's title names the job opened, then the site",
          { titleIsOpened: "withSite", openedTitle: "h1" },
          plainUrl
        ],
        ["the cards inside the job opened, each emptied by Readability", { emptiedCards: true }, searchUrl]
      ]
      for (const mode of ["http", "headless"] as const) {
        for (const [label, options, url] of pages) {
          for (const format of ["markdown", "text"] as const) {
            const { [format]: given = "" } = yield* render(Pages.jobBoard(options), [format], { mode, url })
            const at = `${label}, ${mode}, ${format}`
            assert.include(given, Pages.jobDescriptionLine, at)
            for (let index = 0; index < 15; index++) {
              const age = new RegExp(`(?<![0-9])${index + 1} days ago`, "g")
              assert.strictEqual(given.match(age)?.length, 1, `${at}, job ${index}`)
              assert.include(given, Pages.jobTitle(index, options.repeatedTitles), `${at}, job ${index}`)
            }
            // The job opened first, as the pick, and the cards after it, but where they stand in one element with the
            // job, where the page shows them.
            if (options.cardsBesideOpened !== true) {
              assert.isBelow(given.indexOf(Pages.jobDescriptionLine), given.indexOf(" 2 days ago"), at)
            }
            assert.notInclude(given, "Employers", at)
          }
        }
      }
    }))

  it.effect("gives each emptied card once beside what the pick leaves out of the list or around it", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        for (const format of ["markdown", "text"] as const) {
          const notice =
            (yield* render(Pages.jobBoard({ emptiedCards: "notice" }), [format], { mode, url: searchUrl }))[
              format
            ] ?? ""
          const offices =
            (yield* render(Pages.jobBoard({ emptiedCards: "offices" }), [format], { mode, url: searchUrl }))[
              format
            ] ?? ""
          const teams = (yield* render(Pages.jobBoard({ emptiedCards: "teams" }), [format], { mode, url: searchUrl }))[
            format
          ] ?? ""
          const picture = (yield* render(Pages.jobBoard({ emptiedCards: "pictureTitle" }), [format], {
            mode,
            url: searchUrl
          }))[format] ?? ""
          const officePicture = (yield* render(Pages.jobBoard({ emptiedCards: "officesPicture" }), [format], {
            mode,
            url: searchUrl
          }))[format] ?? ""
          const batches = (yield* render(Pages.jobBoard({ emptiedCards: "twoBatches" }), [format], {
            mode,
            url: searchUrl
          }))[format] ?? ""
          const pages: ReadonlyArray<readonly [string, string, number]> = [
            ["a notice before the cards", notice, 15],
            ["a directory of offices", offices, 15],
            ["teams inside an office", teams, 15],
            ["a card named by its picture", picture, 15],
            ["a card named by its picture inside an office", officePicture, 15],
            ["cards two listings share", batches, 14]
          ]
          for (const [label, given, count] of pages) {
            for (let index = 0; index < count; index++) {
              const age = new RegExp(`(?<![0-9])${index + 1} days ago`, "g")
              assert.strictEqual(given.match(age)?.length, 1, `${label}, ${mode}, ${format}, job ${index}`)
            }
          }
          assert.strictEqual(notice.split(Pages.boardNotice).length - 1, 1, `the notice, ${mode}, ${format}`)
          for (let index = 0; index < 7; index++) {
            assert.strictEqual(
              offices.split(Pages.officeTitle(index)).length - 1,
              1,
              `office ${index}, ${mode}, ${format}`
            )
            assert.strictEqual(
              teams.split(Pages.officeTitle(index)).length - 1,
              1,
              `teams' office ${index}, ${mode}, ${format}`
            )
          }
          for (let index = 0; index < 4; index++) {
            assert.strictEqual(teams.split(Pages.teamTitle(index)).length - 1, 1, `team ${index}, ${mode}, ${format}`)
          }
          for (const [label, given] of [["alone", picture], ["inside an office", officePicture]] as const) {
            assert.strictEqual(
              given.match(/Deckhand No\. 1(?![0-9])/g)?.length,
              1,
              `the picture's name ${label}, ${mode}, ${format}`
            )
          }
        }
      }
    }))

  it.effect("gives the job opened alone where nothing says the page is a board, or it declares an article", () =>
    Effect.gen(function*() {
      const pages = [
        ["no sign", Pages.jobBoard(), plainUrl],
        ["an article", Pages.jobBoard({ declaresArticle: true, count: "plain" }), searchUrl]
      ] as const
      for (const mode of ["http", "headless"] as const) {
        for (const [label, page, url] of pages) {
          const { markdown = "" } = yield* render(page, ["markdown"], { mode, url })
          assert.include(markdown, Pages.jobDescriptionLine, `${label}, ${mode}`)
          assert.notInclude(markdown, " 2 days ago", `${label}, ${mode}`)
        }
      }
    }))

  it.effect("leaves out a row of cards beside the prose that no sign makes the page's own", () =>
    Effect.gen(function*() {
      const plain = "https://example.com/harbor-lantern"
      const pages: ReadonlyArray<readonly [string, string, string, string]> = [
        [
          "button cards",
          Pages.proseBesideCardRow("button"),
          "https://example.com/shop/harbor-lantern",
          Pages.cardRowText("button")
        ],
        [
          "a related box",
          Pages.proseBesideCardRow("related"),
          "https://example.com/topics/harbor/lantern",
          Pages.cardRowText("related")
        ],
        [
          "a related box with a line below its heading",
          Pages.proseBesideCardRow("relatedWithIntroduction"),
          "https://example.com/topics/harbor/lantern",
          Pages.cardRowText("relatedWithIntroduction")
        ],
        [
          "a heading elsewhere naming a card",
          Pages.proseBesideCardRow("headingElsewhere"),
          plain,
          Pages.cardRowText("headingElsewhere")
        ],
        ["a count in the prose", Pages.proseBesideCardRow("countInProse"), plain, Pages.cardRowText("countInProse")],
        [
          "an empty pagination",
          Pages.proseBesideCardRow("emptyPagination"),
          plain,
          Pages.cardRowText("emptyPagination")
        ],
        [
          "a link to the next article",
          Pages.proseBesideCardRow("nextArticle"),
          plain,
          Pages.cardRowText("nextArticle")
        ],
        [
          "a link to the next article, numbered one on",
          Pages.proseBesideCardRow("nextNumberedArticle"),
          "https://example.com/lanterns/28",
          Pages.cardRowText("nextNumberedArticle")
        ],
        [
          "an article that also declares a collection",
          Pages.proseBesideCardRow("articleDeclaringCollection"),
          plain,
          Pages.cardRowText("articleDeclaringCollection")
        ],
        [
          "an article that also declares a collection, at a collection's address",
          Pages.proseBesideCardRow("articleDeclaringCollection"),
          "https://example.com/topics/harbor/lantern",
          Pages.cardRowText("articleDeclaringCollection")
        ],
        [
          "a related box whose heading stands in a header with a long introduction",
          Pages.proseBesideCardRow("relatedInHeader"),
          "https://example.com/topics/harbor/lantern",
          Pages.cardRowText("relatedInHeader")
        ],
        [
          "four cards, one title link with an empty address",
          Pages.proseBesideCardRow("emptyLink"),
          "https://example.com/topics/harbor/lantern",
          Pages.cardRowText("emptyLink")
        ],
        [
          "a pagination of the next article, numbered one on",
          Pages.proseBesideCardRow("articlePagination"),
          "https://example.com/lanterns/28",
          Pages.cardRowText("articlePagination")
        ],
        [
          "a pagination of the next article, by its query",
          Pages.proseBesideCardRow("articlePagination"),
          "https://example.com/lanterns?article=brass",
          Pages.cardRowText("articlePagination")
        ],
        [
          "a count in a section of its own",
          Pages.proseBesideCardRow("countInOwnSection"),
          plain,
          Pages.cardRowText("countInOwnSection")
        ],
        [
          "a count in a section of its own inside a plain wrapper",
          Pages.proseBesideCardRow("countInWrappedSection"),
          plain,
          Pages.cardRowText("countInWrappedSection")
        ],
        [
          "a pagination of another article on the same numbered page",
          Pages.proseBesideCardRow("articleOnSamePage"),
          "https://example.com/lanterns?article=brass&page=2",
          Pages.cardRowText("articleOnSamePage")
        ],
        [
          "four cards, one title link with an empty address, beside a base of the stories' folder",
          Pages.proseBesideCardRow("emptyLinkBesideBase"),
          "https://example.com/topics/harbor/lantern",
          Pages.cardRowText("emptyLinkBesideBase")
        ],
        [
          "a related box with display buttons below its heading",
          Pages.proseBesideCardRow("relatedWithControls"),
          "https://example.com/topics/harbor/lantern",
          Pages.cardRowText("relatedWithControls")
        ],
        ["a help menu", Pages.helpAnswerBesideMenu, "https://example.com/help/search?q=refund", Pages.helpTopic]
      ]
      for (const mode of ["http", "headless"] as const) {
        for (const [label, page, url, left] of pages) {
          const { markdown = "" } = yield* render(page, ["markdown"], { mode, url })
          assert.include(markdown, Pages.jobDescriptionLine, `${label}, ${mode}`)
          assert.notInclude(markdown, left, `${label}, ${mode}`)
        }
      }
    }))

  it.effect("gives back the cards under a heading the pick holds where the page's own listing follows it", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const html = Pages.guidesHub({ section: "section", divCards: true, jobsSection: true })
        const { markdown = "" } = yield* render(html, ["markdown"], { mode })
        for (const [, title] of Pages.guideBasics) {
          assert.strictEqual(occurrences(markdown, title), 1, `${mode}: ${title}`)
        }
      }
    }))

  it.effect("reads no count, page link or heading the browser drew nothing of", () =>
    Effect.gen(function*() {
      const url = "https://example.com/harbor-lantern"
      const rows: ReadonlyArray<
        readonly [Pages.CardRow, { readonly undrawn?: string; readonly undrawnText?: string }]
      > = [
        ["hiddenCount", { undrawn: ".count" }],
        ["hiddenCountInLabel", { undrawn: ".count" }],
        ["hiddenPageLink", { undrawn: ".later" }],
        ["hiddenCountRun", { undrawnText: ".count" }],
        ["buttonHiddenSuffix", { undrawn: ".suffix" }],
        ["headingPartlyHidden", { undrawnText: ".partly" }]
      ]
      for (const [row, undrawn] of rows) {
        const html = Pages.proseBesideCardRow(row)
        const at = row === "buttonHiddenSuffix" ? "https://example.com/shop/harbor-lantern" : url
        const { markdown = "" } = yield* render(html, ["markdown"], { url: at, drawn: drawnAs(html, undrawn) })
        assert.include(markdown, Pages.jobDescriptionLine, row)
        assert.notInclude(markdown, Pages.cardRowText(row), row)
      }
    }))

  it.effect("gives every card where the browser drew nothing of a copy of each title link before it", () =>
    Effect.gen(function*() {
      const html = Pages.jobBoard({ narrowTitleCopies: true })
      const { markdown = "" } = yield* render(html, ["markdown"], {
        url: searchUrl,
        drawn: drawnAs(html, { undrawn: ".narrow" })
      })
      assert.include(markdown, Pages.jobDescriptionLine)
      for (let index = 0; index < 15; index++) {
        assert.strictEqual(occurrences(markdown, `[${Pages.jobTitle(index)}]`), 1, `job ${index}`)
      }
    }))

  it.effect("gives the module of the story a front opens, past larger modules whose stories other headings name", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const { markdown = "" } = yield* render(Pages.storyModules(), ["markdown"], {
          mode,
          url: "https://example.com/front"
        })
        assert.include(markdown, Pages.jobDescriptionLine, mode)
        for (let index = 1; index < 5; index++) {
          assert.include(markdown, Pages.moduleStory(3, index), `${mode}, ${index}`)
        }
      }
    }))

  it.effect("gives a short listing beside its own count, not a larger row that reads that count", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const { markdown = "" } = yield* render(Pages.proseBesideCardRow("jobsBesideArchive"), ["markdown"], {
          mode,
          url: "https://example.com/harbor-lantern"
        })
        assert.include(markdown, Pages.jobDescriptionLine, mode)
        for (const role of Pages.quayRoles) assert.include(markdown, role, mode)
        assert.notInclude(markdown, Pages.cardRowText("jobsBesideArchive"), mode)
      }
    }))

  it.effect("still gives the page's largest listing where the pick holds a card of a short listing of the page's own", () =>
    Effect.gen(function*() {
      const html = Pages.jobBoard({ paragraphInCard: "duties", cardsBesideOpened: true, relatedVessels: true })
      for (const mode of ["http", "headless"] as const) {
        const { markdown = "" } = yield* render(html, ["markdown"], { mode, url: searchUrl })
        assert.include(markdown, Pages.jobDescriptionLine, mode)
        for (let index = 0; index < 23; index++) assert.include(markdown, Pages.vesselTitle(index), `${mode}, ${index}`)
      }
    }))
})

describe("Content.render, a block picked beside a listing", () => {
  it.effect("gives a store's introduction and then every product, whatever its heading, in http and headless Mode", () =>
    Effect.gen(function*() {
      const pages = [
        ["named by its title", Pages.storeListing()],
        ["named otherwise", Pages.storeListing({ heading: "Everything for the Potting Bench" })],
        ["products named by their picture links' labels", Pages.storeListing({ labelOnly: true })],
        ["products in a section of their own", Pages.storeListing({ productsInSection: true })],
        // Each card a picture, a short name's link and a price, which a menu's short entries hold no picture beside.
        ["compact cards, a picture, a name and a price each", Pages.storeListing({ compact: true })]
      ] as const
      for (const mode of ["http", "headless"] as const) {
        for (const [label, page] of pages) {
          for (const format of ["markdown", "text"] as const) {
            const { rendered, warnings } = yield* inspectThenRender(page, [format], { mode })
            const given = rendered[format] ?? ""
            const at = `${label}, ${mode}, ${format}`
            const introduction = given.indexOf("tested by our own growers")
            assert.isAtLeast(introduction, 0, at)
            for (let index = 0; index < 60; index++) {
              assert.strictEqual(wholeNames(given, Pages.storeProductName(index)), 1, `${at}, product ${index}`)
              assert.include(given, Pages.storeProductPrice(index), `${at}, product ${index}`)
            }
            // The introduction first, as the page shows it, and nothing of the page's frame.
            assert.isBelow(introduction, given.indexOf(Pages.storeProductPrice(0)), at)
            assert.notInclude(given, "a made-up store", at)
            assert.deepStrictEqual(warnings, [], at)
          }
        }
      }
    }))

  it.effect("writes apart the parts of a card the page shows apart, and a name split across inline elements whole", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        for (const fullPage of [false, true]) {
          for (const format of ["markdown", "text"] as const) {
            const { rendered } = yield* inspectThenRender(Pages.storeListing({ parts: true }), [format], {
              mode,
              fullPage
            })
            const given = rendered[format] ?? ""
            const at = `${mode}, ${fullPage ? "the whole page" : "the main content"}, ${format}`
            assert.include(given, "tested by our own growers", at)
            for (let index = 0; index < 60; index++) {
              const name = `${Pages.storeProductName(index)}${Pages.storeVariant}`
              const price = Pages.storeProductPrice(index)
              // Each part after the last, once, with a space or a line between, and the price in bold in Markdown.
              const parts = format === "markdown"
                ? [name, `${Pages.storeMaker(index)} ${Pages.storeBadge} **${price}**`]
                : [name, `${Pages.storeMaker(index)}\n${Pages.storeBadge}\n${price}`]
              for (const part of parts) {
                assert.strictEqual(occurrences(given, part), 1, `${at}, product ${index}: ${part}`)
              }
              assert.isBelow(given.indexOf(parts[0] ?? ""), given.indexOf(parts[1] ?? ""), `${at}, product ${index}`)
            }
            assert.notInclude(given, `${Pages.storeBadge}${Pages.storeMaker(0)}`, at)
          }
        }
      }
    }))

  it.effect("puts the page's title on top of a block picked with no heading, though the listing after it holds one", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        for (const format of ["markdown", "text"] as const) {
          // The grid's heading differs from the page's title, so it is no heading Readability took out for it.
          const page = Pages.storeListing({ headingInGrid: true, heading: "Everything for the Potting Bench" })
          const { [format]: given = "" } = yield* render(page, [format], { mode })
          const top = format === "markdown" ? "# Garden Tools" : "Garden Tools"
          assert.isTrue(given.startsWith(top), `${mode}, ${format}: ${given.slice(0, 60)}`)
          assert.strictEqual(wholeNames(given, Pages.storeProductName(59)), 1, `${mode}, ${format}`)
        }
      }
    }))

  it.effect("puts a heading of the listing's that names the page on top, once", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        for (const format of ["markdown", "text"] as const) {
          // The grid's heading repeats the page's title, as the page's own heading would.
          const page = Pages.storeListing({ headingInGrid: true })
          const { [format]: given = "" } = yield* render(page, [format], { mode })
          const top = format === "markdown" ? "# Garden Tools" : "Garden Tools"
          assert.isTrue(given.startsWith(`${top}\n`), `${mode}, ${format}: ${given.slice(0, 60)}`)
          assert.strictEqual(given.split("Garden Tools").length - 1, 1, `${mode}, ${format}`)
          assert.strictEqual(wholeNames(given, Pages.storeProductName(59)), 1, `${mode}, ${format}`)
        }
      }
    }))

  it.effect("gives an introduction that stands with the items in one container once, the items after it", () =>
    Effect.gen(function*() {
      // Two grids of 30, so that the listing is found in the element that holds the introduction too.
      for (const mode of ["http", "headless"] as const) {
        for (const format of ["markdown", "text"] as const) {
          const { [format]: given = "" } = yield* render(Pages.storeListing({ batches: true }), [format], { mode })
          assert.strictEqual(given.split("tested by our own growers").length - 1, 1, `${mode}, ${format}`)
          for (let index = 0; index < 60; index++) {
            assert.strictEqual(wholeNames(given, Pages.storeProductName(index)), 1, `${mode}, ${format}, ${index}`)
          }
          assert.isBelow(
            given.indexOf("tested by our own growers"),
            given.indexOf(Pages.storeProductName(0)),
            `${mode}, ${format}`
          )
        }
      }
    }))

  it.effect("passes over a larger menu inside the main region for the listing beside it", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const { markdown = "" } = yield* render(Pages.storeListing({ guideMenu: true }), ["markdown"], { mode })
        assert.include(markdown, "tested by our own growers", mode)
        assert.notInclude(markdown, Pages.guidePartName(0), mode)
        for (let index = 0; index < 60; index++) {
          assert.strictEqual(wholeNames(markdown, Pages.storeProductName(index)), 1, `${mode}, ${index}`)
        }
      }
    }))

  it.effect("keeps the region of the page's heading a browser's read gives, with the listing beside it", () =>
    Effect.gen(function*() {
      // The heading and a gallery of captioned photos above the main region, which a page read with a browser gives
      // with the block picked inside it; read as served, no region is searched for. The grid follows the block, or,
      // in two batches, its items go into it, or its own heading repeats the page's, which goes above the block.
      const cases: ReadonlyArray<Pages.StoreOptions> = [
        { gallery: true },
        { gallery: true, batches: true },
        { gallery: true, headingInGrid: true },
        // A section's heading above the photos, repeated above the grid, as the page shows it twice.
        { gallery: true, sectionHeading: "Spring collection" }
      ]
      for (const options of cases) {
        const page = Pages.storeListing(options)
        // Read as served, read with a browser, and read with a browser that says it drew all of the page.
        const reads = [
          ["http", undefined],
          ["headless", undefined],
          ["headless, all drawn", drawnAs(page, {})]
        ] as const
        for (const [label, drawn] of reads) {
          for (const format of ["markdown", "text"] as const) {
            const at = `${JSON.stringify(options)}, ${label}, ${format}`
            const mode = label === "http" ? "http" : "headless"
            const { [format]: given = "" } = yield* render(page, [format], {
              mode,
              ...(drawn === undefined ? {} : { drawn })
            })
            assert.include(given, "tested by our own growers", at)
            for (let index = 0; index < 30; index++) {
              const caption = Pages.galleryCaption(index)
              assert.strictEqual(given.split(caption).length - 1, mode === "headless" ? 1 : 0, `${at}, ${index}`)
            }
            for (let index = 0; index < 60; index++) {
              assert.strictEqual(wholeNames(given, Pages.storeProductName(index)), 1, `${at}, ${index}`)
            }
            // The page's heading once, though the grid's own heading repeats it.
            assert.strictEqual(given.split("Garden Tools").length - 1, 1, at)
          }
        }
      }
    }))

  it.effect("gives no listing, and no item, the browser drew nothing of", () =>
    Effect.gen(function*() {
      // A grid a stylesheet hides, as a copy for narrow screens, beside the block picked, alone or beside the gallery
      // whose region a browser's read gives; and the second of two batches hidden so.
      for (const options of [{}, { gallery: true }] as const) {
        const page = Pages.storeListing(options)
        const drawn = drawnAs(page, { undrawn: ".product-grid" })
        const { markdown = "" } = yield* render(page, ["markdown"], { mode: "headless", drawn })
        assert.include(markdown, "tested by our own growers", JSON.stringify(options))
        assert.notInclude(markdown, Pages.storeProductPrice(0), JSON.stringify(options))
      }
      const batches = Pages.storeListing({ batches: true }).replace(
        /(<ul class="product-grid">[^]*?<\/ul>\n)<ul class="product-grid">/,
        `$1<ul class="product-grid archived">`
      )
      const { markdown = "" } = yield* render(batches, ["markdown"], {
        mode: "headless",
        drawn: drawnAs(batches, { undrawn: ".archived" })
      })
      for (let index = 0; index < 60; index++) {
        assert.strictEqual(wholeNames(markdown, Pages.storeProductName(index)), index < 30 ? 1 : 0, `batch, ${index}`)
      }
    }))

  it.effect("leaves out what the browser drew nothing of inside the cards it drew, in what it gives and in the ranking", () =>
    Effect.gen(function*() {
      // Each card's members' price, for narrow screens, which a stylesheet hides; and a grid of 20 accessories beside
      // the products, whose long descriptions a stylesheet hides, so that the products show more than they.
      const narrow = Pages.storeListing({ narrowPrices: true })
      const withAccessories = Pages.storeListing({ accessories: true })
      // The same, each hidden part's own text undrawn beside a child the browser draws, as `visibility: hidden` with a
      // visible child gives.
      const narrowWithNote = narrow.replaceAll(
        /(<span class="narrow-price">[^<]+)<\/span>/g,
        `$1 <span class="stock">Regular stock</span></span>`
      )
      const accessoriesWithNote = withAccessories.replaceAll(
        /(<span class="details">[^<]+)<\/span>/g,
        `$1<span class="shipping">Ships in a week</span></span>`
      )
      const reads = [
        ["narrow prices", narrow, drawnAs(narrow, { undrawn: ".narrow-price" })],
        ["accessories", withAccessories, drawnAs(withAccessories, { undrawn: ".details" })],
        ["narrow prices' own text", narrowWithNote, drawnAs(narrowWithNote, { undrawnText: ".narrow-price" })],
        ["accessories' own text", accessoriesWithNote, drawnAs(accessoriesWithNote, { undrawnText: ".details" })]
      ] as const
      for (const [label, page, drawn] of reads) {
        for (const format of ["markdown", "text"] as const) {
          const at = `${label}, ${format}`
          const { [format]: given = "" } = yield* render(page, [format], { mode: "headless", drawn })
          assert.include(given, "tested by our own growers", at)
          for (let index = 0; index < 60; index++) {
            assert.strictEqual(wholeNames(given, Pages.storeProductName(index)), 1, `${at}, product ${index}`)
            assert.include(given, Pages.storeProductPrice(index), `${at}, product ${index}`)
            assert.notInclude(given, Pages.storeNarrowPrice(index), `${at}, product ${index}`)
          }
          assert.notInclude(given, "Spare blades", at)
          assert.notInclude(given, "Ships in a week", at)
        }
      }
      // The note the browser draws inside each members' price stays.
      const { markdown = "" } = yield* render(narrowWithNote, ["markdown"], {
        mode: "headless",
        drawn: drawnAs(narrowWithNote, { undrawnText: ".narrow-price" })
      })
      assert.strictEqual(markdown.split("Regular stock").length - 1, 60)
    }))

  it.effect("keeps each text beside the items in its place, a note between two batches and a block after them", () =>
    Effect.gen(function*() {
      const note = "Pickup only for the products in the next group."
      const care = "Oil the handles twice a year and keep the blades dry."
      const page = Pages.storeListing({ batches: true })
        .replace(/(<\/ul>\n)(<ul class="product-grid">)/, `$1<p>${note}</p>\n$2`)
        .replace(/(<\/ul>\n)(<\/main>)/, `$1<div class="care"><p>${care}</p></div>\n$2`)
      for (const mode of ["http", "headless"] as const) {
        for (const format of ["markdown", "text"] as const) {
          const { [format]: given = "" } = yield* render(page, [format], { mode })
          const at = `${mode}, ${format}`
          const order = [
            "tested by our own growers",
            Pages.storeProductName(29),
            note,
            Pages.storeProductName(30),
            Pages.storeProductName(59),
            care
          ].map((text) => given.indexOf(text))
          assert.isTrue(order.every((place) => place >= 0), `${at}: ${order.join(", ")}`)
          assert.deepStrictEqual(order, order.toSorted((one, other) => one - other), at)
        }
      }
    }))

  it.effect("puts the page's title on top where only the listing's items hold headings, and none of theirs", () =>
    Effect.gen(function*() {
      // No heading above the introduction, and each product's name in an `<h1>`, in two batches whose items go into
      // the block picked; and a first product whose `<h2>` names the page, beside the grid that follows the block.
      const headed = Pages.storeListing({ batches: true })
        .replace("<h1>Garden Tools</h1>", "")
        .replaceAll(/<div class="product-title">(<a [^>]+>[^<]+<\/a>)<\/div>/g, `<h1 class="product-title">$1</h1>`)
      for (const mode of ["http", "headless"] as const) {
        const { markdown = "" } = yield* render(headed, ["markdown"], { mode })
        assert.isTrue(markdown.startsWith("# Garden Tools"), `${mode}: ${markdown.slice(0, 60)}`)
        assert.strictEqual(wholeNames(markdown, Pages.storeProductName(59)), 1, mode)
      }
      const set = Pages.storeListing().replace(
        `<div class="product-title"><a href="/products/1">${Pages.storeProductName(0)}</a></div>`,
        `<h2 class="product-title"><a href="/products/1">Garden Tools Set</a></h2>`
      )
      for (const mode of ["http", "headless"] as const) {
        const { markdown = "" } = yield* render(set, ["markdown"], { mode })
        const title = markdown.indexOf("Garden Tools Set")
        assert.isBelow(markdown.indexOf("tested by our own growers"), title, mode)
        assert.isBelow(title, markdown.indexOf(Pages.storeProductPrice(0)), mode)
        assert.isBelow(markdown.indexOf(Pages.storeProductPrice(0)), markdown.indexOf(Pages.storeProductName(1)), mode)
      }
    }))

  it.effect("puts the page's heading on top, though a product's heading after the block picked repeats it", () =>
    Effect.gen(function*() {
      // Readability takes out the page's heading, which repeats its title, and the first product is named by it too.
      const page = Pages.storeListing().replace(
        `<div class="product-title"><a href="/products/1">${Pages.storeProductName(0)}</a></div>`,
        `<h2 class="product-title"><a href="/products/1">Garden Tools</a></h2>`
      )
      for (const mode of ["http", "headless"] as const) {
        for (const format of ["markdown", "text"] as const) {
          const { [format]: given = "" } = yield* render(page, [format], { mode })
          const at = `${mode}, ${format}`
          const top = format === "markdown" ? "# Garden Tools" : "Garden Tools"
          assert.isTrue(given.startsWith(`${top}\n`), `${at}: ${given.slice(0, 60)}`)
          assert.isBelow(given.indexOf("tested by our own growers"), given.lastIndexOf("Garden Tools"), at)
          assert.strictEqual(wholeNames(given, Pages.storeProductName(59)), 1, at)
        }
      }
    }))

  it.effect("reads the block picked alone for whether it is a dialog's menu, not the listing added to it", () =>
    Effect.gen(function*() {
      // An open delivery dialog, taken out before the search, and products named by long links with no comma, which
      // Readability does not score, so that the introduction and the grid together are mostly links, while the
      // introduction alone is not: the grid after the introduction, or, in two batches, its items placed beside it.
      for (const batches of [false, true]) {
        const page = Pages.storeListing({ batches })
          .replace(
            "<body>",
            `<body><div role="dialog" aria-modal="true"><h2>Choose a delivery day</h2><p>Deliveries run Tuesday to Saturday.</p></div>`
          )
          .replaceAll(
            /(<div class="product-title"><a href="[^"]+">)([^<]+)(<\/a>)/g,
            "$1$2 hand forged from recycled steel and oiled by hand$3"
          )
        for (const mode of ["http", "headless"] as const) {
          const at = `${batches ? "in two batches, " : ""}${mode}`
          const { markdown = "" } = yield* render(page, ["markdown"], { mode })
          assert.include(markdown, "tested by our own growers", at)
          assert.notInclude(markdown, "Choose a delivery day", at)
          assert.notInclude(markdown, "a made-up store", at)
          assert.strictEqual(wholeNames(markdown, Pages.storeProductName(59)), 1, at)
        }
      }
    }))

  it.effect("adds nothing to the block picked on a page that declares itself one work of its own", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const { markdown = "" } = yield* render(Pages.storeListing({ head: declaredArticle }), ["markdown"], { mode })
        assert.include(markdown, "tested by our own growers", mode)
        assert.notInclude(markdown, Pages.storeProductPrice(0), mode)
      }
    }))

  it.effect("adds no listing that is the site's navigation, short links or a menu inside the main region", () =>
    Effect.gen(function*() {
      const pages = [
        ["towns", Pages.storeBesideMenu("towns"), Pages.townName(0)],
        ["guide", Pages.storeBesideMenu("guide"), Pages.guidePartName(0)],
        ["guide, each entry in a nav of its own", Pages.storeBesideMenu("guideInEntries"), Pages.guidePartName(0)],
        ["a table of contents, its sections each holding its pages", Pages.storeBesideMenu("contents"), "Sowing"],
        // Each entry a link with an icon in it, as a menu's are, unlike a product's card that shows its price too.
        ["guide, each entry a link holding an icon", Pages.storeBesideMenu("iconLinks"), Pages.guidePartName(0)]
      ] as const
      for (const mode of ["http", "headless"] as const) {
        for (const [label, page, entry] of pages) {
          const { markdown = "" } = yield* render(page, ["markdown"], { mode })
          assert.include(markdown, "tested by our own growers", `${label}, ${mode}`)
          assert.notInclude(markdown, entry, `${label}, ${mode}`)
        }
      }
    }))

  it.effect("gives the listing's items without a menu that stands among them in an entry of its own", () =>
    Effect.gen(function*() {
      const inNav = Pages.storeListing({ guideAmongCards: true })
      // The same menu in a labelled `<aside>`, a sidebar's.
      const inAside = inNav.replace(`<li class="guide-box"><nav>`, `<li class="guide-box"><aside aria-label="Guide">`)
        .replace(`</nav></li>`, `</aside></li>`)
      for (const [label, page] of [["nav", inNav], ["aside", inAside]] as const) {
        for (const mode of ["http", "headless"] as const) {
          for (const format of ["markdown", "text"] as const) {
            const at = `${label}, ${mode}, ${format}`
            const { [format]: given = "" } = yield* render(page, [format], { mode })
            for (let index = 0; index < 60; index++) {
              assert.strictEqual(wholeNames(given, Pages.storeProductName(index)), 1, `${at}, ${index}`)
            }
            assert.notInclude(given, "From the growers' guide", at)
            assert.notInclude(given, Pages.guidePartName(0), at)
          }
        }
      }
    }))

  it.effect("reads a menu's entries by what the browser drew, a hidden hint beside each link left out", () =>
    Effect.gen(function*() {
      // Each icon link of the guide with a hint beside it that a stylesheet hides.
      const page = Pages.storeBesideMenu("iconLinks").replaceAll(
        "</a></li>",
        `</a> <span class="hint">Start here</span></li>`
      )
      for (const format of ["markdown", "text"] as const) {
        const { [format]: given = "" } = yield* render(page, [format], {
          mode: "headless",
          drawn: drawnAs(page, { undrawn: ".hint" })
        })
        assert.include(given, "tested by our own growers", format)
        assert.notInclude(given, Pages.guidePartName(0), format)
      }
    }))
})

describe("Content.render, a main content that holds a small share of the page", () => {
  it.effect("warns where a listing's page gives its introduction and none of its items, whatever its heading, in http and headless Mode", () =>
    Effect.gen(function*() {
      const pages = [
        // It declares itself an article, so its products are not added; its heading names it, and the part around
        // that heading holds the items the main content leaves out.
        [Pages.storeListing({ head: declaredArticle }), ["headingContentLeftOut", "smallShareOfPage"]],
        // Its heading names it otherwise than its title, so no part around the page's own heading is read.
        [
          Pages.storeListing({ heading: "Everything for the Potting Bench", head: declaredArticle }),
          ["smallShareOfPage"]
        ],
        // The part around its heading, the main region, holds the introduction alone, and the products after it, with
        // no count or page links beside them, are no listing it adds.
        [Pages.storeListing({ productsAfterMain: true, withoutSortBar: true }), ["smallShareOfPage"]]
      ] as const
      for (const mode of ["http", "headless"] as const) {
        for (const [page, expected] of pages) {
          for (const format of ["markdown", "text"] as const) {
            const { rendered, warnings } = yield* inspectThenRender(page, [format], { mode })
            const given = rendered[format] ?? ""
            assert.include(given, "tested by our own growers", `${mode}, ${format}`)
            assert.notInclude(given, Pages.storeProductName(0), `${mode}, ${format}`)
            assert.deepStrictEqual(warnings, expected, `${mode}, ${format}`)
          }
        }
      }
    }))

  it.effect("gives a store's products after a main region that holds its heading and introduction, beside their count, and warns of nothing", () =>
    Effect.gen(function*() {
      // The products after the `<main>`, with the bar of their count above them, are the page's own listing, which
      // follows the introduction: every product's name is given, once, and the content is no small share of the page.
      for (const mode of ["http", "headless", "headed"] as const) {
        for (const format of ["markdown", "text"] as const) {
          const { rendered, warnings } = yield* inspectThenRender(Pages.storeListing({ productsAfterMain: true }), [
            format
          ], { mode })
          const given = rendered[format] ?? ""
          assert.include(given, "tested by our own growers", `${mode}, ${format}`)
          for (let index = 0; index < 60; index++) {
            // Read as a whole name, so that `No. 1` is not counted in `No. 10`.
            const name = new RegExp(`${Pages.storeProductName(index).replaceAll(".", String.raw`\.`)}(?![0-9])`, "g")
            assert.strictEqual(given.match(name)?.length ?? 0, 1, `${mode}, ${format}: ${index}`)
          }
          assert.deepStrictEqual(warnings, [], `${mode}, ${format}`)
        }
      }
    }))

  it.effect("spends no time before the browser is asked what it drew, and warns as a render that asks nothing where no answer comes", () =>
    Effect.gen(function*() {
      // The event's page with a shorter seat map note, so that the block taken holds under 30% of what the page shows,
      // and is still not too little to be taken.
      const page = eventWithHeldNotice.replace(
        Pages.seatMapNote,
        "Seats are not shown online; all are sold at the box office."
      )
      const unknown = yield* renderPage(
        { html: page, url: pageUrl },
        { formats: ["markdown"], fullPage: false, mode: "headless", warningsFor: ["markdown"], drawn: "unknown" }
      )
      assert.isTrue(unknown.wantsDrawn)
      // It reads no share, so that the time for asking the browser is spent on nothing.
      assert.isUndefined(unknown.warningsMs)
      const formattedAs = (drawing: Content.Drawing) =>
        Effect.gen(function*() {
          const content = yield* Content.Content
          const inspected = yield* content.inspect({ html: page, url: pageUrl }, { mode: "headless" })
          return yield* inspected.render({ formats: ["markdown"], fullPage: false, warningsFor: ["markdown"] }, drawing)
        }).pipe(Effect.scoped, Effect.provide(Content.layer))
      // The first render wants what the browser drew; a browser that gives no answer gives that first render's Markdown,
      // made again to check what it warns of: a left-out heading's content, and a small share of the page.
      const first = yield* formattedAs(browserGiving(undefined))
      assert.notInclude(first.rendered.markdown, "12 Pier Street, Fernvale")
      assert.strictEqual(first.rendered.markdown, unknown.rendered.markdown)
      assert.deepStrictEqual(first.warnings, ["headingContentLeftOut", "smallShareOfPage"])
      // Read in http Mode, which asks the browser nothing, the same Markdown carries the same.
      const read = yield* inspectThenRender(page, ["markdown"], { mode: "http" })
      assert.strictEqual(read.rendered.markdown, first.rendered.markdown)
      assert.deepStrictEqual(read.warnings, first.warnings)
    }))

  it.effect("does not warn where the Markdown is the whole page, or a main content that holds most of the page", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const whole = yield* inspectThenRender(Pages.storeListing(), ["markdown"], { mode, fullPage: true })
        assert.deepStrictEqual(whole.warnings, [], mode)
        const article = yield* inspectThenRender(Pages.article, ["markdown"], { mode })
        assert.deepStrictEqual(article.warnings, [], mode)
      }
    }))
})

describe("Content.render, a main content that leaves out what stands under the page's own heading", () => {
  it.effect("warns where the main content holds under half of the words under the page's heading, in http and headless Mode, of Markdown or text", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        for (const format of ["markdown", "text"] as const) {
          const { rendered, warnings } = yield* inspectThenRender(Pages.productBesideItsReviews, [format], { mode })
          const given = rendered[format] ?? ""
          // The description is given, its details and reviews are not.
          assert.include(given, "hand-blown glass", `${mode}, ${format}`)
          assert.notInclude(given, "henhouse", `${mode}, ${format}`)
          assert.deepStrictEqual(warnings, ["headingContentLeftOut"], `${mode}, ${format}`)
        }
      }
    }))

  it.effect("warns where what is left out stands in the header that holds the page's heading", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const { rendered, warnings } = yield* inspectThenRender(Pages.productWithDetailsIn("header"), ["markdown"], {
          mode
        })
        assert.include(rendered.markdown ?? "", "hand-blown glass", mode)
        assert.notInclude(rendered.markdown ?? "", "henhouse", mode)
        assert.deepStrictEqual(warnings, ["headingContentLeftOut"], mode)
      }
    }))

  it.effect("reads an aside inside the main region as the page's frame both where it gates and where it reads the heading's part", () =>
    Effect.gen(function*() {
      // A stated limit: a side panel's text is the page's frame wherever it stands, so details kept in one are not
      // counted, and the page is not searched a second time for them.
      const page = Pages.productWithDetailsIn("aside")
      for (const mode of ["http", "headless"] as const) {
        assert.deepStrictEqual((yield* inspectThenRender(page, ["markdown"], { mode })).warnings, [], mode)
      }
      assert.strictEqual(yield* secondSearches(page), 0)
    }))

  it.effect("reads an aside of article cards as the page's frame where the warning reads it", () =>
    Effect.gen(function*() {
      // A rail of related cards, each an `<article>`, beside the description: frame, however much it holds.
      const cards = Pages.productWithDetailsIn("aside").replaceAll("<li>", "<li><article>").replaceAll(
        "</li>",
        "</article></li>"
      )
      assert.include(cards, "<li><article>Bought two")
      for (const mode of ["http", "headless"] as const) {
        assert.deepStrictEqual((yield* inspectThenRender(cards, ["markdown"], { mode })).warnings, [], mode)
      }
    }))

  it.effect("reads an aside under an <h1> of its own as the page's frame, the page's heading being another", () =>
    Effect.gen(function*() {
      const rail = Pages.productWithDetailsIn("aside").replace("<h2>Reviews</h2>", "<h1>Customer Reviews</h1>")
      assert.include(rail, "<h1>Customer Reviews</h1>")
      for (const mode of ["http", "headless"] as const) {
        assert.deepStrictEqual((yield* inspectThenRender(rail, ["markdown"], { mode })).warnings, [], mode)
      }
    }))

  it.effect("warns of nothing for a datalist's options, which a browser never draws in place, in http and headless Mode", () =>
    Effect.gen(function*() {
      const options = pickupPoints.map((point) => `<option>${point}</option>`).join("")
      const page = Pages.article.replace(
        "</article>",
        `<input list="pickup"><datalist id="pickup">${options}</datalist></article>`
      )
      for (const mode of ["http", "headless"] as const) {
        assert.deepStrictEqual((yield* inspectThenRender(page, ["markdown"], { mode })).warnings, [], mode)
      }
    }))

  it.effect("warns of nothing for a canvas's fallback where the page's scripts ran, a browser's DOM read as http Mode reads a document among them", () =>
    Effect.gen(function*() {
      // The product's reviews drawn on a canvas, whose fallback a browser that runs the page's scripts does not show.
      const fallback = `<canvas width="600" height="400"><p>${pickupPoints.join(". ")}.</p></canvas>`
      const page = Pages.productBesideItsReviews.replace(
        /<div class="box"><h2>Reviews<\/h2>[\s\S]*?<\/ul><\/div>/,
        fallback
      )
      assert.notInclude(page, "henhouse")
      assert.deepStrictEqual((yield* inspectThenRender(page, ["markdown"], { mode: "headless" })).warnings, [])
      // As `auto` reads a browser's DOM on a schedule, here and in a worker: as `http` Mode reads it, its scripts run.
      for (const layer of [Content.layer, Content.layerWorkers({ size: 1, smallPage: 0 })]) {
        const dom = yield* inspectThenRender(page, ["markdown"], { mode: "http", scriptsRan: true }, layer)
        assert.deepStrictEqual(dom.warnings, [])
      }
      // Where no script ran, a reader is shown the fallback, which the main content leaves out.
      assert.deepStrictEqual(
        (yield* inspectThenRender(page, ["markdown"], { mode: "http" })).warnings,
        ["headingContentLeftOut"]
      )
    }))

  it.effect("warns of nothing for a noscript's fallback where the page's scripts ran, a browser's DOM read as http Mode reads a document among them", () =>
    Effect.gen(function*() {
      // The product's reviews only in a `<noscript>`, which a browser that runs the page's scripts does not show.
      const fallback = `<noscript><p>${pickupPoints.join(". ")}.</p></noscript>`
      const page = Pages.productBesideItsReviews.replace(
        /<div class="box"><h2>Reviews<\/h2>[\s\S]*?<\/ul><\/div>/,
        fallback
      )
      assert.notInclude(page, "henhouse")
      assert.deepStrictEqual((yield* inspectThenRender(page, ["markdown"], { mode: "headless" })).warnings, [])
      // As `auto` reads a browser's DOM on a schedule, here and in a worker: as `http` Mode reads it, its scripts run.
      for (const layer of [Content.layer, Content.layerWorkers({ size: 1, smallPage: 0 })]) {
        const dom = yield* inspectThenRender(page, ["markdown"], { mode: "http", scriptsRan: true }, layer)
        assert.deepStrictEqual(dom.warnings, [])
      }
      // Where no script ran, a reader is shown the fallback, which the main content leaves out.
      assert.deepStrictEqual(
        (yield* inspectThenRender(page, ["markdown"], { mode: "http" })).warnings,
        ["headingContentLeftOut"]
      )
    }))

  it.effect("warns of nothing for the options a collapsed select keeps until it is opened, but counts a list box's", () =>
    Effect.gen(function*() {
      const options = pickupPoints.map((point) => `<option>${point}</option>`).join("")
      const collapsed = productWithPickup(
        `<select name="pickup"><option selected>Choose a point</option>${options}</select>`
      )
      const listBox = productWithPickup(`<select name="pickup" size="8">${options}</select>`)
      for (const mode of ["http", "headless"] as const) {
        const shown = yield* inspectThenRender(collapsed, ["markdown"], { mode })
        assert.notInclude(shown.rendered.markdown ?? "", "ferry terminal", mode)
        assert.deepStrictEqual(shown.warnings, [], mode)
        assert.deepStrictEqual(
          (yield* inspectThenRender(listBox, ["markdown"], { mode })).warnings,
          ["headingContentLeftOut"],
          mode
        )
      }
    }))

  it.effect("reads what a page marks hidden behind a modal dialog as shown, as the main content does", () =>
    Effect.gen(function*() {
      const newsletter = `<div role="dialog" aria-modal="true"><h2>Lantern letters</h2><p>News from the workshop, `
        + `once a month.</p><button>Close</button></div></body>`
      const underDialog = Pages.productBesideItsReviews.replace("</body>", newsletter)
      const hiddenBehind = underDialog.replace("<main>", `<main aria-hidden="true">`)
      for (const mode of ["http", "headless"] as const) {
        const shown = yield* inspectThenRender(underDialog, ["markdown"], { mode })
        const behind = yield* inspectThenRender(hiddenBehind, ["markdown"], { mode })
        // The same main content either way, without the details and reviews.
        assert.strictEqual(behind.rendered.markdown, shown.rendered.markdown, mode)
        assert.notInclude(behind.rendered.markdown ?? "", "henhouse", mode)
        assert.deepStrictEqual(shown.warnings, ["headingContentLeftOut"], mode)
        assert.deepStrictEqual(behind.warnings, ["headingContentLeftOut"], mode)
      }
    }))

  it.effect("keeps a word one word across inline markup inside it", () =>
    Effect.gen(function*() {
      // The first letter of each word of four letters or more in the article's paragraphs in a span of its own.
      const spanned = Pages.article.replace(/<p>[\s\S]*?<\/p>/g, (paragraph) =>
        paragraph.replace(
          /(^|>)([^<]+)/g,
          (_, before: string, text: string) => before + text.replace(/\b([A-Za-z])([a-z]{3,})/g, "<span>$1</span>$2")
        ))
      assert.include(spanned, "<span>s</span>ailors")
      const plain = yield* inspectThenRender(Pages.article, ["markdown", "text"])
      const split = yield* inspectThenRender(spanned, ["markdown", "text"])
      assert.strictEqual(split.rendered.markdown, plain.rendered.markdown)
      assert.strictEqual(split.rendered.text, plain.rendered.text)
      for (const format of ["markdown", "text"] as const) {
        assert.deepStrictEqual((yield* inspectThenRender(spanned, [format])).warnings, [], format)
      }
    }))

  it.effect("keeps a word one word across emphasis inside it, which Markdown marks within the word", () =>
    Effect.gen(function*() {
      // The first letter of each word of two letters or more in the article's paragraphs in bold.
      const bold = Pages.article.replace(/<p>[\s\S]*?<\/p>/g, (paragraph) =>
        paragraph.replace(
          /(^|>)([^<]+)/g,
          (_, before: string, text: string) => before + text.replace(/\b([A-Za-z])([a-z]+)/g, "<b>$1</b>$2")
        ))
      const { rendered, warnings } = yield* inspectThenRender(bold, ["markdown"])
      assert.include(rendered.markdown ?? "", "**s**ailors")
      assert.deepStrictEqual(warnings, [])
    }))

  it.effect("reads the warning of the Formats the caller is given, not of those it asks for besides", () =>
    Effect.gen(function*() {
      // As `auto` renders a read it scores before it returns it: Markdown and metadata for the score, beside the
      // request's own Formats.
      const scored = ["html", "links", "markdown", "metadata"] as const
      const given = yield* inspectThenRender(Pages.productBesideItsReviews, scored, { warningsFor: ["html", "links"] })
      assert.include(given.rendered.markdown ?? "", "hand-blown glass")
      assert.deepStrictEqual(given.warnings, [])
      for (const warningsFor of [["markdown"], ["text"], ["html", "text"]] as const) {
        const read = yield* inspectThenRender(Pages.productBesideItsReviews, [...scored, "text"], { warningsFor })
        assert.deepStrictEqual(read.warnings, ["headingContentLeftOut"], warningsFor.join(" "))
      }
    }))

  it.effect("warns where the page names itself only in a dialog's heading, whose details are left out", () =>
    Effect.gen(function*() {
      for (const mode of ["http", "headless"] as const) {
        const { rendered, warnings } = yield* inspectThenRender(Pages.itemOpenInDialog, ["markdown"], { mode })
        assert.include(rendered.markdown ?? "", "shepherd's huts", mode)
        assert.notInclude(rendered.markdown ?? "", "rowing boat", mode)
        assert.deepStrictEqual(warnings, ["headingContentLeftOut"], mode)
      }
    }))

  it.effect("warns of nothing where the main content holds what stands under the heading, where not asked, or of the whole page", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual((yield* inspectThenRender(Pages.article, ["markdown", "text"])).warnings, [])
      const notAsked = yield* inspectThenRender(Pages.productBesideItsReviews, ["markdown"], { warningsFor: [] })
      assert.deepStrictEqual(notAsked.warnings, [])
      const wholePage = yield* inspectThenRender(Pages.productBesideItsReviews, ["markdown"], { fullPage: true })
      assert.include(wholePage.rendered.markdown ?? "", "henhouse")
      assert.deepStrictEqual(wholePage.warnings, [])
      // Formats with no Markdown or text have no main content to leave anything out.
      const links = yield* inspectThenRender(Pages.productBesideItsReviews, ["links", "metadata"])
      assert.deepStrictEqual(links.warnings, [])
    }))

  it.effect("searches the page a second time only where the main content holds under half of the words shown outside the frame", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* secondSearches(Pages.article), 0)
      assert.strictEqual(yield* secondSearches(Pages.productBesideItsReviews), 1)
    }))

  it.effect("does not search a page of more elements than its bound a second time, and warns of no left-out heading content there", () =>
    Effect.gen(function*() {
      const options = { formats: ["markdown"], fullPage: false, mode: "headless", warningsFor: ["markdown"] } as const
      const elements = parseHTML(Pages.productBesideItsReviews).document.querySelectorAll("*").length
      const source = { html: Pages.productBesideItsReviews, url: pageUrl }
      const over = yield* spansOf(renderPage(source, options, undefined, elements - 20))
      assert.deepStrictEqual(over.value.warnings, [])
      assert.isFalse(over.spans.some((span) => span.name === "Content.searchUnderHeading"))
      const under = yield* renderPage(source, options, undefined, elements)
      assert.deepStrictEqual(under.warnings, ["headingContentLeftOut"])
    }))

  it.effect("records the warning on the render's span", () =>
    Effect.gen(function*() {
      const { spans } = yield* spansOf(inspectThenRender(Pages.productBesideItsReviews, ["markdown"]))
      const rendered = spans.find((span) => span.name === "Content.render")
      assert.strictEqual(rendered?.attributes.get("content.warnings"), "headingContentLeftOut")
    }))

  it.effect("records how long its check took, apart from the render, where it was made", () =>
    Effect.gen(function*() {
      const options = { formats: ["markdown"], fullPage: false, mode: "headless" } as const
      const source = { html: Pages.productBesideItsReviews, url: pageUrl }
      assert.isNumber((yield* renderPage(source, { ...options, warningsFor: ["markdown"] })).warningsMs)
      assert.isUndefined((yield* renderPage(source, options)).warningsMs)
      const { spans } = yield* spansOf(inspectThenRender(Pages.productBesideItsReviews, ["markdown"]))
      const rendered = spans.find((span) => span.name === "Content.render")
      assert.isNumber(rendered?.attributes.get("content.warningsMs"))
    }))
})
