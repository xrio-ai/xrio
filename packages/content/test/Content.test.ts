// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import type { Format, ResolvedMode } from "@xrio/contract"
import { Effect } from "effect"
import * as Content from "../src/Content.ts"
import * as Pages from "./Pages.ts"

const pageUrl = "https://example.com/blog/tides"

/**
 * Renders a page with the Content service that runs in this process, as read
 * in `headless` Mode unless `mode` says otherwise.
 */
const render = (
  html: string,
  formats: ReadonlyArray<Format>,
  options: { readonly url?: string; readonly fullPage?: boolean; readonly mode?: ResolvedMode } = {}
) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    return yield* content.render(
      { html, url: options.url ?? pageUrl },
      { formats, fullPage: options.fullPage ?? false, mode: options.mode ?? "headless" }
    )
  }).pipe(Effect.provide(Content.layer))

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
})

describe("Content.render, large and deep pages", () => {
  // Pages of short paragraphs, built once, so that only rendering is measured.
  const paragraphs = {
    small: `<!DOCTYPE html><html><body>${"<p>A short paragraph.</p>".repeat(10_000)}</body></html>`,
    large: `<!DOCTYPE html><html><body>${"<p>A short paragraph.</p>".repeat(40_000)}</body></html>`
  }

  it.effect(
    "renders a page of 40,000 paragraphs in time that grows with its size, not with its square",
    () =>
      Effect.gen(function*() {
        const fastest = { small: Number.POSITIVE_INFINITY, large: Number.POSITIVE_INFINITY }
        // The processor time this process spends rendering, which time spent
        // waiting for a processor, as on a busy machine, does not add to.
        // Each size's fastest of three, taken in turn, leaves out a render
        // slowed by a garbage collection or a cold start.
        for (let round = 0; round < 3; round++) {
          for (const size of ["small", "large"] as const) {
            const before = process.cpuUsage()
            const { text = "" } = yield* render(paragraphs[size], ["markdown", "text", "links", "html"])
            const spent = process.cpuUsage(before)
            fastest[size] = Math.min(fastest[size], spent.user + spent.system)
            assert.include(text, "A short paragraph.")
          }
        }
        // Four times the paragraphs takes at most about four times as long for
        // time that grows with the size: 3.0 to 4.7 here, beside a build. Part
        // of a render grows with the square when the text is trimmed whole at
        // each block's end, as it was: 8.8 to 16.0 here. The bound sits between
        // the two, about as far from each in proportion.
        assert.isBelow(fastest.large / fastest.small, 6.5, JSON.stringify(fastest))
      }),
    { timeout: 120_000 }
  )

  it.effect("renders a page nested 50,000 elements deep", () =>
    Effect.gen(function*() {
      // Deep enough to overflow any stack a recursive walk would use.
      const page = `${"<div>".repeat(50_000)}Bottom <a href="/deep">link</a>${"</div>".repeat(50_000)}`
      const { text, links } = yield* render(page, ["text", "links"], { fullPage: true })
      assert.strictEqual(text, "Bottom link")
      assert.deepStrictEqual(links, ["https://example.com/deep"])
    }), { timeout: 60_000 })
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

  it.effect("refuses a page whose URL is not an absolute http or https URL", () =>
    Effect.gen(function*() {
      for (const url of ["/relative", "file:///etc/hosts", "not a url"]) {
        const error = yield* Effect.flip(render(Pages.short, ["markdown"], { url }))
        assert.strictEqual(error._tag, "UnreadableContent", url)
      }
    }))
})
