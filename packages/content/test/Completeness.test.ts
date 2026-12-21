// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, type Layer, Schema } from "effect"
import { maxFormatsLength } from "xrio-contract"
import * as Content from "../src/Content.ts"
import { spansOf } from "./Spans.ts"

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

/** A post of five sentences, the `index`th, as an `<article>`. */
const post = (index: number): string => `<article class="post">${paragraphs(5, index * 5)}</article>`

/** A feed of `posts` posts in a `<section>`, with `before` before the first and `after` after the last. */
const feed = (posts: number, { before = "", after = "" }: { readonly before?: string; readonly after?: string } = {}) =>
  `<main><h1>Harbor board</h1><section class="feed">${before}${
    Array.from({ length: posts }, (_, index) => post(index)).join("")
  }${after}</section></main>`

/** The page rendered as `http` Mode renders it, in Markdown, text and metadata. */
const render = (html: string, url = pageUrl) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    const rendered = yield* content.render(
      { html, url },
      { formats: ["markdown", "text", "metadata"], fullPage: false, mode: "http" }
    )
    const { markdown, metadata } = rendered
    assert.isDefined(markdown)
    assert.isDefined(metadata)
    return { ...rendered, markdown, metadata }
  })

/** The page's `http` read, and its completeness, with the Content service `layer` gives, by default `Content.layer`. */
const read = (html: string, url = pageUrl, layer: Layer.Layer<Content.Content> = Content.layer) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    const rendered = yield* render(html, url)
    const completeness = yield* content.checkCompleteness({ html, url }, rendered)
    return { rendered, completeness }
  }).pipe(Effect.provide(layer))

/** Why the page's read is incomplete, or `complete`. */
const verdictOf = (html: string, url = pageUrl) =>
  Effect.map(read(html, url), ({ completeness }) => completeness._tag === "Complete" ? "complete" : completeness.reason)

/** The Formats of the page's read when it is complete; a failure otherwise. */
const completeRead = (html: string) =>
  Effect.gen(function*() {
    const { completeness, rendered } = yield* read(html)
    assert.strictEqual(completeness._tag, "Complete", completeness._tag === "Incomplete" ? completeness.reason : "")
    return { rendered, complete: completeness._tag === "Complete" ? completeness.rendered : rendered }
  })

const leftOutHeading = "The page's other text"

describe("Content.checkCompleteness", () => {
  it.effect("finds an article of its title's words, long enough and whole, complete", () =>
    Effect.gen(function*() {
      const { complete, rendered } = yield* completeRead(
        pageOf("Harbor tides and the keepers", article("Harbor tides and the keepers", 30))
      )
      // Nothing of the page's prose was left out, so the read is returned as it was rendered.
      assert.deepStrictEqual(complete, rendered)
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

  it.effect("finds the title's words in a headline the page draws, but not in one put on top of it", () =>
    Effect.gen(function*() {
      // The page's own headline, which repeats its title, is the only place its words are.
      const headline = "Quarterly gathering minutes"
      const drawn = pageOf(headline, article(headline, 30))
      assert.isTrue((yield* render(drawn).pipe(Effect.provide(Content.layer))).markdown.startsWith(`# ${headline}`))
      assert.strictEqual(yield* verdictOf(drawn), "complete")
      // Content puts the title on top of a main content without a heading: the page draws none.
      const untitled = pageOf(headline, `<main><article>${paragraphs(30)}</article></main>`)
      assert.isTrue((yield* render(untitled).pipe(Effect.provide(Content.layer))).markdown.startsWith(`# ${headline}`))
      assert.strictEqual(yield* verdictOf(untitled), "titleMissing")
    }))

  it.effect("does not take the left-out text's own heading for the title's words", () =>
    Effect.gen(function*() {
      const html = pageOf("Other text", `${article("Notes", 30)}<aside class="related">${paragraphs(9, 100)}</aside>`)
      const { completeness, rendered } = yield* read(html)
      assert.deepStrictEqual(completeness, { _tag: "Incomplete", reason: "titleMissing" })
      // The page's prose holds neither word: only the heading the left-out text would go under does.
      assert.notMatch(rendered.markdown, /other|text/i)
    }))

  it.effect("finds a page under the bar too short, the title put on top not counted", () =>
    Effect.gen(function*() {
      const short = pageOf("Harbor tides", article("Harbor tides", 12))
      assert.isTrue((yield* render(short).pipe(Effect.provide(Content.layer))).markdown.startsWith("# Harbor tides"))
      assert.strictEqual(yield* verdictOf(short), "tooShort")
    }))

  it.effect("counts a link as its label, escaped brackets and all, not its address", () =>
    Effect.gen(function*() {
      const address = `https://example.com/reports/${"coastal-survey-".repeat(6)}`
      const links = (label: string) =>
        Array.from({ length: 20 }, (_, index) => `<li><a href="${address}${index}">${label} ${index}</a></li>`)
          .join("")
      const index = (label: string) =>
        pageOf("Harbor reports", `<main><h1>Harbor reports</h1><ul>${links(label)}</ul></main>`)
      assert.strictEqual(yield* verdictOf(index("Coastal report PDF")), "tooShort")
      assert.strictEqual(yield* verdictOf(index("Coastal report [PDF]")), "tooShort")
    }))

  it.effect("counts the drawn text the main content left out toward the bar, and returns it after the read", () =>
    Effect.gen(function*() {
      const story = article("Harbor tides", 16)
      const aside = `<aside class="related">${paragraphs(9, 100)}</aside>`
      assert.strictEqual(yield* verdictOf(pageOf("Harbor tides", story)), "tooShort")
      const { complete, rendered } = yield* completeRead(pageOf("Harbor tides", `${story}${aside}`))
      const leftOut = sentences(9, 100)
      for (const sentence of leftOut) assert.notInclude(rendered.markdown, sentence)
      assert.isTrue(complete.markdown?.startsWith(`${rendered.markdown}\n\n## ${leftOutHeading}\n\n- `))
      assert.isTrue(complete.text?.startsWith(`${rendered.text}\n\n${leftOutHeading}\n\n`))
      // Each text node of the aside is one paragraph of three sentences, on a line of its own.
      assert.include(complete.markdown, `\n- ${leftOut.slice(0, 3).join(" ")}\n`)
      assert.include(complete.text, `\n${leftOut.slice(0, 3).join(" ")}\n`)
      // The menu's and footer's single words are not prose.
      assert.notInclude(complete.text?.slice((rendered.text ?? "").length), "Terms")
    }))

  it.effect("neither counts nor returns the text a page hides", () =>
    Effect.gen(function*() {
      const hidden = `<aside hidden>${paragraphs(9, 100)}</aside><div style="display: none">${paragraphs(9, 200)}</div>`
      assert.strictEqual(
        yield* verdictOf(pageOf("Harbor tides", `${article("Harbor tides", 16)}${hidden}`)),
        "tooShort"
      )
      const { complete } = yield* completeRead(pageOf("Harbor tides", `${article("Harbor tides", 30)}${hidden}`))
      assert.notInclude(complete.markdown, leftOutHeading)
      assert.notInclude(complete.text, leftOutHeading)
    }))

  it.effect("leaves out no text the Markdown holds, whatever its punctuation", () =>
    Effect.gen(function*() {
      // Characters Markdown escapes or formats with: `#`, `_`, `*`, `|`, `>`, brackets.
      const prose = [
        "The keepers filed pull request #100 for the north jetty.",
        "The pump_control valve opens at *high* water.",
        "Tide | wind | swell readings > 2 m close the pier [today]."
      ]
      const story = article("Harbor tides", 30).replace("<p>", `<p>${prose.join(" ")}</p><p>`)
      const { complete, rendered } = yield* completeRead(pageOf("Harbor tides", story))
      assert.include(rendered.markdown, "pull request #100")
      assert.notInclude(complete.markdown, leftOutHeading)
    }))

  it.effect("keeps prose in scripts that write their vowels as marks", () =>
    Effect.gen(function*() {
      const hindi = "बंदरगाह पर ज्वार हर शाम ऊँचा होता है और नावें धीरे धीरे लौटती हैं।"
      const { complete } = yield* completeRead(
        pageOf(
          "Harbor tides",
          `${article("Harbor tides", 16)}<aside class="related"><p>${hindi}</p>${paragraphs(9, 100)}</aside>`
        )
      )
      assert.include(complete.markdown, `- ${hindi}`)
      assert.include(complete.text, hindi)
    }))

  it.effect("finds a page whose read holds text left for its scripts to fill incomplete", () =>
    Effect.gen(function*() {
      for (
        const marker of [
          "{{ visitor.name }}",
          "${visitor}",
          "${user2}",
          "&lt;% greeting %&gt;",
          "&lt;div&gt;",
          "&lt;order-card&gt;",
          "&lt;order-card status=\"pending\"&gt;",
          "${user_name}"
        ]
      ) {
        const html = pageOf("Harbor tides", article("Harbor tides", 30).replace("<p>", `<p>Welcome back ${marker}. `))
        assert.strictEqual(yield* verdictOf(html), "unfilledTemplate", marker)
      }
      // In the left-out text too, which the read would return.
      for (const marker of ["&lt;% visitor %&gt;", "&lt;div&gt;"]) {
        const aside = `<aside><p>Ask the harbor manager ${marker} before every tour of the pier.</p></aside>`
        const html = pageOf("Harbor tides", `${article("Harbor tides", 30)}${aside}`)
        assert.strictEqual(yield* verdictOf(html), "unfilledTemplate", marker)
      }
    }))

  it.effect("finds a main content that is a sliver of what the page draws incomplete", () =>
    Effect.gen(function*() {
      // A short notice and a few related links shown, and the page's content kept hidden until a script shows it.
      const html = pageOf(
        "Harbor tides",
        `${article("Harbor tides", 9)}<aside class="related">${paragraphs(14, 100)}</aside><div hidden>${
          paragraphs(30, 200)
        }</div>`
      )
      assert.strictEqual(yield* verdictOf(html), "mainContentSliver")
    }))

  it.effect("counts none of the Markdown that the page hides or shows only without scripts", () =>
    Effect.gen(function*() {
      // A shell: a heading and an empty root, with a menu kept hidden, or a fallback for readers without scripts.
      const routes = Array.from(
        { length: 150 },
        (_, index) => `<li><a href="/route/${index}">Harbor route ${index}</a></li>`
      )
      for (
        const shell of [
          `<main><h1>Harbor app</h1><div id="app"></div></main><div hidden><ul>${routes.join("")}</ul></div>`,
          `<main><h1>Harbor app</h1><div id="app"></div><noscript>${paragraphs(30)}</noscript></main>`
        ]
      ) {
        const html = pageOf("Harbor app", shell)
        const { markdown } = yield* render(html).pipe(Effect.provide(Content.layer))
        assert.isAbove(markdown.length, 2_000, "the Markdown alone would pass the bar")
        assert.strictEqual(yield* verdictOf(html), "tooShort", shell.slice(0, 80))
      }
    }))

  it.effect("counts a link as its label when its address holds parentheses inside parentheses", () =>
    Effect.gen(function*() {
      const links = Array.from(
        { length: 20 },
        (_, index) =>
          `<li><a href="/catalog/Coastal_(state_(district))/${
            "survey-".repeat(10)
          }${index}">Coastal report [PDF] ${index}</a></li>`
      ).join("")
      const html = pageOf("Harbor reports", `<main><h1>Harbor reports</h1><ul>${links}</ul></main>`)
      assert.strictEqual(yield* verdictOf(html), "tooShort")
    }))

  it.effect("takes no hidden headline for the title's", () =>
    Effect.gen(function*() {
      const headline = "Quarterly gathering minutes"
      const html = pageOf(
        headline,
        `<main><article>${paragraphs(30)}</article></main><aside hidden><h1>${headline}</h1></aside>`
      )
      assert.strictEqual(yield* verdictOf(html), "titleMissing")
      // A heading shown, whose words are hidden inside it.
      const inside = pageOf(
        headline,
        `<h1><span hidden>${headline}</span></h1><main><article>${paragraphs(30)}</article></main>`
      )
      assert.strictEqual(yield* verdictOf(inside), "titleMissing")
      // The title's words only in a fallback for readers without scripts, which the Markdown holds in `http` Mode.
      const fallback = pageOf(
        headline,
        `<main><article>${paragraphs(30)}<noscript><p>${headline}</p></noscript></article></main>`
      )
      assert.include((yield* render(fallback).pipe(Effect.provide(Content.layer))).markdown, headline)
      assert.strictEqual(yield* verdictOf(fallback), "titleMissing")
    }))

  it.effect("keeps a shown left-out text that a longer hidden one holds", () =>
    Effect.gen(function*() {
      const notice = "Sailings to the outer islands leave from the north pier this week."
      const html = pageOf(
        "Harbor tides",
        `${article("Harbor tides", 16)}<aside class="related"><p>${notice}</p>${paragraphs(9, 100)}</aside>` +
          `<div hidden><p>Help: ${notice} Ask at the harbor desk for the timetable.</p></div>`
      )
      const { complete } = yield* completeRead(html)
      assert.include(complete.markdown, `\n- ${notice}`)
      assert.notInclude(complete.markdown, "Ask at the harbor desk")
    }))

  it.effect("leaves out a text whose words the Markdown holds only apart", () =>
    Effect.gen(function*() {
      const notice = "Ferry appointments resume Monday following scheduled harbor maintenance."
      // Every three words of the notice in a row, each in a sentence of its own.
      const apart = [
        "Ferry appointments resume soon.",
        "Appointments resume Monday at nine.",
        "Crews resume Monday following the storm.",
        "Arrivals Monday following scheduled checks wait.",
        "Work following scheduled harbor rules is slow.",
        "The scheduled harbor maintenance ran late."
      ].join(" ")
      const story = article("Harbor tides", 30).replace("<p>", `<p>${apart}</p><p>`)
      const { complete } = yield* completeRead(
        pageOf("Harbor tides", `${story}<aside class="related"><p>${notice}</p>${paragraphs(3, 100)}</aside>`)
      )
      assert.include(complete.markdown, `\n- ${notice}`)
    }))

  it.effect("compares text in scripts without spaces between words letter by letter", () =>
    Effect.gen(function*() {
      const inStory = "港口的潮水每天傍晚都会上涨，渔船慢慢回到码头。"
      const leftOut = "灯塔守护者在日志里记下了每一次风暴的到来。"
      const story = article("Harbor tides", 16).replace("<p>", `<p>${inStory}</p><p>`)
      const { complete } = yield* completeRead(
        pageOf(
          "Harbor tides",
          `${story}<aside class="related"><p>${inStory}</p><p>${leftOut}</p>${paragraphs(9, 100)}</aside>`
        )
      )
      const added = complete.markdown?.slice(complete.markdown.indexOf(leftOutHeading)) ?? ""
      assert.include(added, `- ${leftOut}`)
      assert.notInclude(added, inStory)
    }))

  it.effect("finds a main content a sliver of a page that hides most of its text, whatever that text is", () =>
    Effect.gen(function*() {
      const rows = Array.from({ length: 150 }, (_, index) => `<tr><td>2025-01-${index}</td><td>3.${index} m</td></tr>`)
      const html = pageOf(
        "Harbor tides",
        `${article("Harbor tides", 9)}<aside class="related">${paragraphs(14, 100)}</aside>` +
          `<div hidden><table>${rows.join("")}</table></div>`
      )
      assert.strictEqual(yield* verdictOf(html), "mainContentSliver")
    }))

  it.effect("returns a shown text in its own words, though a hidden copy alike but for a sign comes first", () =>
    Effect.gen(function*() {
      const shown = "Delivery to the outer islands costs €25 for every parcel this week."
      const hidden = "Delivery to the outer islands costs $25 for every parcel this week."
      const html = pageOf(
        "Harbor tides",
        `<div hidden><p>${hidden}</p></div>${article("Harbor tides", 16)}` +
          `<aside class="related"><p>${shown}</p>${paragraphs(9, 100)}</aside>`
      )
      const { complete } = yield* completeRead(html)
      assert.include(complete.markdown, `\n- ${shown}`)
      assert.notInclude(complete.markdown, "$25")
    }))

  it.effect("leaves out a text whose words end one block of the Markdown and start the next", () =>
    Effect.gen(function*() {
      const notice = "Ferry service resumes Monday after maintenance."
      const story = article("Harbor tides", 30).replace(
        "<p>",
        "<p>The airport crews wait all week for the ferry service</p><h2>Resumes Monday after maintenance</h2><p>"
      )
      const { complete } = yield* completeRead(
        pageOf("Harbor tides", `${story}<aside class="related"><p>${notice}</p>${paragraphs(3, 100)}</aside>`)
      )
      assert.include(complete.markdown, `\n- ${notice}`)
      // And of one list item and the next.
      const listed = article("Harbor tides", 30).replace(
        "<p>",
        "<ul><li>Ferry service</li><li>Resumes Monday after maintenance of the airport shuttle.</li></ul><p>"
      )
      const { complete: fromList } = yield* completeRead(
        pageOf("Harbor tides", `${listed}<aside class="related"><p>${notice}</p>${paragraphs(3, 100)}</aside>`)
      )
      assert.include(fromList.markdown, `\n- ${notice}`)
    }))

  it.effect("finds a page whose body itself is hidden too short", () =>
    Effect.gen(function*() {
      for (const body of [`<body hidden>`, `<body style="display: none">`]) {
        // A title of no long word, which passes whatever the page shows.
        const html = `<!DOCTYPE html><html><head><title>A to Z</title></head>${body}${
          article("A to Z", 30)
        }</body></html>`
        assert.strictEqual(yield* verdictOf(html), "tooShort", body)
      }
    }))

  it.effect("counts none of the fallback a shell holds in `<noscript>`, whatever else the page shows", () =>
    Effect.gen(function*() {
      // A short bulletin and a footer of links shown, and a long schedule for readers without scripts.
      // Each link a word and a number, which reads as no prose.
      const ports = Array.from({ length: 250 }, (_, index) => `<a href="/port/${index}">Port ${index}</a>`)
      const bulletin = pageOf(
        "Harbor bulletin",
        `<main><h1>Harbor bulletin</h1><div id="app"></div>${paragraphs(12)}<noscript>${
          paragraphs(30, 100)
        }</noscript></main>` +
          `<footer>${ports.join(" ")}</footer>`
      )
      assert.strictEqual(yield* verdictOf(bulletin), "tooShort")
      // An empty root, a long catalog for readers without scripts, and a sidebar of readings shown.
      const readings = Array.from({ length: 300 }, (_, index) => `<tr><td>06:${index}</td><td>${index}.2 m</td></tr>`)
      const catalog = pageOf(
        "Harbor catalog",
        `<main><h1>Harbor catalog</h1><div id="app"></div><noscript>${paragraphs(30, 200)}</noscript></main>` +
          `<aside class="related"><table>${readings.join("")}</table></aside>`
      )
      assert.strictEqual(yield* verdictOf(catalog), "tooShort")
      // A fallback whose entries repeat one label.
      const routes = Array.from(
        { length: 48 },
        (_, index) =>
          `<li><a href="/route/${index}">Route ${index}</a> ` +
          `<a href="/route/${index}/times">View current departure times and passenger booking information</a></li>`
      )
      const directory = pageOf(
        "Harbor routes",
        `<main><h1>Harbor routes</h1><div id="app"></div><noscript><ul>${routes.join("")}</ul></noscript></main>`
      )
      assert.strictEqual(yield* verdictOf(directory), "tooShort")
    }))

  it.effect("finds a listing that names its next page to load after its last item incomplete", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* verdictOf(pageOf("Harbor board", feed(5))), "complete")
      for (
        const after of [
          `<feed-more slot="load-after" src="/board/more?after=5"></feed-more>`,
          `<div class="more"><feed-more data-url="/board/more?after=5"></feed-more></div>`,
          `<div hx-get="/board/page/2" hx-trigger="revealed"></div>`,
          // An item of the listing's own tag that loads the next page in its place.
          `<article hx-get="/board/page/2" hx-trigger="revealed" hx-swap="outerHTML"></article>`,
          // The page's own path, with the next page's query.
          `<div hx-get="?page=2" hx-trigger="revealed"></div>`,
          // A loader that shows text, as an item would, and loads more in its place.
          `<article hx-get="/board/page/2" hx-trigger="revealed">Loading more harbor updates</article>`,
          // An item of the listing's tag that holds only a button that loads more.
          `<article><button hx-get="/board/page/2">Load more harbor notices</button></article>`,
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

  it.effect("takes no dialog for a listing's item or placeholder", () =>
    Effect.gen(function*() {
      const cards = Array.from({ length: 5 }, (_, index) => `<div class="card">${paragraphs(5, index * 5)}</div>`).join(
        ""
      )
      const mounts = `<div role="dialog" class="modal-placeholder" hidden></div>`.repeat(2)
      assert.strictEqual(
        yield* verdictOf(pageOf("Harbor board", `<main><section>${cards}${mounts}</section></main>`)),
        "complete"
      )
      const loader = `<div hx-get="/board/page/2" hx-trigger="revealed"></div>`
      const signIn = `<div role="dialog" hidden><p>Sign in to follow the harbor board and all of its notices.</p></div>`
      for (const after of [signIn, `<div class="modal-root">${signIn}</div>`]) {
        assert.strictEqual(
          yield* verdictOf(pageOf("Harbor board", `<main><section>${cards}${loader}${after}</section></main>`)),
          "continuationDeclared",
          after
        )
      }
      // A custom element that loads more, with a label as long as an item's, in an item of the listing's tag.
      const more = `<div><feed-more data-next="/board/more">Load more harbor notices</feed-more></div>`
      assert.strictEqual(
        yield* verdictOf(pageOf("Harbor board", `<main><section>${cards}${more}</section></main>`)),
        "continuationDeclared"
      )
    }))

  it.effect("gives a declared continuation before placeholders, whichever listing comes first", () =>
    Effect.gen(function*() {
      const placeholders = feed(5, { after: `<article class="post skeleton"></article>`.repeat(2) })
      const continued = `<section>${[5, 6, 7, 8].map(post).join("")}<feed-more src="/board/more"></feed-more></section>`
      for (const body of [`${placeholders}${continued}`, `${continued}${placeholders}`]) {
        assert.strictEqual(yield* verdictOf(pageOf("Harbor board", body)), "continuationDeclared")
      }
    }))

  it.effect("reads nothing of the same elements before a listing, outside one or in a dialog", () =>
    Effect.gen(function*() {
      const menu = `<nav><site-menu src="/menu/main">Menu</site-menu></nav>`
      const before = `<feed-more src="/board/newer"></feed-more>` +
        `<article class="post skeleton"></article>`.repeat(3)
      const dialog = `<login-dialog src="/account/login"></login-dialog>`
      assert.strictEqual(yield* verdictOf(pageOf("Harbor board", `${menu}${feed(5, { before })}${dialog}`)), "complete")
      for (
        const after of [
          `<dialog><login-dialog src="/account/login"></login-dialog></dialog>`,
          `<div role="dialog"><login-dialog src="/account/login"></login-dialog></div>`,
          // A listing of a dialog's own, with its own loader or placeholders.
          `<dialog><ul>${
            Array.from({ length: 4 }, (_, index) => `<li>Harbor office number ${index} by the pier</li>`).join("")
          }` +
          `<li hx-get="/locations/more"></li></ul></dialog>`,
          `<dialog><ul>${
            Array.from({ length: 4 }, (_, index) => `<li>Harbor office number ${index} by the pier</li>`).join("")
          }` +
          `<li class="skeleton"></li><li class="skeleton"></li></ul></dialog>`
        ]
      ) {
        assert.strictEqual(yield* verdictOf(pageOf("Harbor board", feed(5, { after }))), "complete", after)
      }
    }))

  it.effect("reads nothing of a URL that is the page's own, a static file or another site's", () =>
    Effect.gen(function*() {
      for (
        const after of [
          `<variant-picker data-url="/board"></variant-picker>`,
          `<variant-picker data-url="/board/"></variant-picker>`,
          `<variant-picker data-url="#reviews"></variant-picker>`,
          `<lazy-media data-src="/media/next.webp"></lazy-media>`,
          `<feed-more src="https://other-example.net/board/more"></feed-more>`,
          `<feed-more src="javascript:void(0)"></feed-more>`,
          // Neither a custom element nor one with `hx-get`: an image's own source.
          `<img src="/board/more">`
        ]
      ) {
        assert.strictEqual(yield* verdictOf(pageOf("Harbor board", feed(5, { after }))), "complete", after)
      }
    }))

  it.effect("leaves the Formats it is given as they were, and adds nothing to a render", () =>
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
      const completeness = yield* content.checkCompleteness({ html, url: pageUrl }, given)
      assert.deepStrictEqual(given, before)
      assert.strictEqual(completeness._tag, "Complete")
      if (completeness._tag !== "Complete") return
      // Only Markdown and text take the left-out text.
      const { markdown: _markdown, text: _text, ...others } = completeness.rendered
      const { markdown: _givenMarkdown, text: _givenText, ...givenOthers } = given
      assert.deepStrictEqual(others, givenOthers)
    }).pipe(Effect.provide(Content.layer)))

  it.effect("checks in a worker when the Content service has them, and refuses a page longer than it reads", () =>
    Effect.gen(function*() {
      const html = pageOf("Harbor tides", article("Harbor tides", 30))
      const checkedHere = (layer: Layer.Layer<Content.Content>) =>
        Effect.map(
          spansOf(read(html, pageUrl, layer)),
          ({ spans }) => spans.some((span) => span.name === "Content.completenessOf")
        )
      assert.isTrue(yield* checkedHere(Content.layer))
      assert.isFalse(yield* checkedHere(Content.layerWorkers({ size: 1, smallPage: 0 })))
      const long = `<p>${"a".repeat(maxFormatsLength)}</p>`
      for (const layer of [Content.layer, Content.layerWorkers({ size: 1, smallPage: 0 })]) {
        const check = Effect.gen(function*() {
          const content = yield* Content.Content
          return yield* content.checkCompleteness({ html: long, url: pageUrl }, { markdown: "a", metadata: {} })
        })
        const exit = yield* Effect.exit(check.pipe(Effect.provide(layer)))
        assert.deepStrictEqual(
          exit,
          Exit.fail(new Content.FormatsTooLong({ passed: "page", maxLength: maxFormatsLength }))
        )
      }
    }))

  it.effect("decides alike in a worker", () =>
    Effect.gen(function*() {
      const html = pageOf("Harbor tides", `${article("Harbor tides", 16)}<aside>${paragraphs(9, 100)}</aside>`)
      const here = yield* read(html)
      const there = yield* read(html, pageUrl, Content.layerWorkers({ size: 1, smallPage: 0 }))
      assert.deepStrictEqual(there, here)
      assert.strictEqual(there.completeness._tag, "Complete")
      const short = pageOf("Harbor tides", article("Harbor tides", 12))
      const shortThere = yield* read(short, pageUrl, Content.layerWorkers({ size: 1, smallPage: 0 }))
      assert.deepStrictEqual(shortThere.completeness, { _tag: "Incomplete", reason: "tooShort" })
    }))

  it.effect("fails for a URL that is not an absolute http or https URL", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      const exit = yield* Effect.exit(
        content.checkCompleteness({ html: "<p>x</p>", url: "file:///board" }, { markdown: "x", metadata: {} })
      )
      assert.isTrue(Exit.isFailure(exit))
    }).pipe(Effect.provide(Content.layer)))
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
    "<dialog>",
    "<details>",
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

describe("Content.checkCompleteness, for any markup", () => {
  it.effect.prop(
    "decides every page Content renders, and adds to a complete read's Markdown and text alone, after them",
    [Schema.Array(Soup).check(Schema.isMaxLength(6))],
    ([parts]) =>
      Effect.gen(function*() {
        const html = parts.map((part) => part.join("")).join("<article>")
        const rendered = yield* Effect.exit(render(html))
        // A page past Content's bounds fails its render, and is not checked.
        if (Exit.isFailure(rendered)) return
        const content = yield* Content.Content
        const completeness = yield* content.checkCompleteness({ html, url: pageUrl }, rendered.value)
        if (completeness._tag === "Incomplete") return
        const { markdown, text, ...others } = completeness.rendered
        const { markdown: givenMarkdown, text: givenText, ...givenOthers } = rendered.value
        assert.isTrue(markdown?.startsWith(givenMarkdown), JSON.stringify(html))
        assert.isTrue(text?.startsWith(givenText ?? ""), JSON.stringify(html))
        assert.deepStrictEqual(others, givenOthers)
      }).pipe(Effect.provide(Content.layer))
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
        const items = Array.from({ length: posts }, (_, index) => post(index))
        items.splice(place, 0, `<feed-more src="/board/more"></feed-more>`)
        const html = pageOf("Harbor board", `<main><section>${items.join("")}</section></main>`)
        assert.strictEqual(yield* verdictOf(html), place === posts ? "continuationDeclared" : "complete", `${place}`)
      })
  )
})

describe("Content.measureRead", () => {
  /** The page's `http` read as `measureRead` gives it, and as `checkCompleteness` does, with `layer`'s Content service. */
  const measured = (html: string, layer: Layer.Layer<Content.Content> = Content.layer) =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      const rendered = yield* render(html)
      const measuredRead = yield* content.measureRead({ html, url: pageUrl }, rendered)
      const completeness = yield* content.checkCompleteness({ html, url: pageUrl }, rendered)
      return { rendered, measuredRead, completeness }
    }).pipe(Effect.provide(layer))

  it.effect("decides as the check does, and gives the complete read's Formats and the lengths it held", () =>
    Effect.gen(function*() {
      const html = pageOf(
        "Harbor tides and the keepers",
        `${article("Harbor tides and the keepers", 30)}<aside><p>${sentences(2, 90).join(" ")}</p></aside>`
      )
      const { completeness, measuredRead } = yield* measured(html)
      assert.deepStrictEqual(measuredRead.completeness, completeness)
      assert.strictEqual(completeness._tag, "Complete")
      if (completeness._tag !== "Complete") return
      assert.deepStrictEqual(measuredRead.rendered, completeness.rendered)
      assert.isFalse(measuredRead.tooLong)
      const { bodyLength, unshown, markdown, kept, length } = measuredRead.length
      assert.strictEqual(unshown, 0)
      assert.strictEqual(markdown, bodyLength)
      assert.isAbove(kept, 0)
      assert.strictEqual(length, markdown + kept)
      assert.isAtLeast(length, Content.leastCompleteCharacters)
    }))

  it.effect("measures a read the check finds incomplete, with its left-out text after it all the same", () =>
    Effect.gen(function*() {
      const html = pageOf(
        "Harbor tides",
        `${article("Harbor tides", 4)}<aside><p>${sentences(2, 90).join(" ")}</p></aside>`
      )
      const { completeness, measuredRead, rendered } = yield* measured(html)
      assert.deepStrictEqual(completeness, { _tag: "Incomplete", reason: "tooShort" })
      assert.deepStrictEqual(measuredRead.completeness, completeness)
      assert.isBelow(measuredRead.length.length, Content.leastCompleteCharacters)
      assert.isAbove(measuredRead.length.kept, 0)
      assert.include(measuredRead.rendered.markdown ?? "", `## ${leftOutHeading}`)
      assert.isTrue((measuredRead.rendered.markdown ?? "").startsWith(rendered.markdown))
    }))

  it.effect("gives the same read in a worker as in the calling process", () =>
    Effect.gen(function*() {
      const html = pageOf("Harbor tides and the keepers", article("Harbor tides and the keepers", 30))
      const here = yield* measured(html)
      const inAWorker = yield* measured(html, Content.layerWorkers({ size: 1, smallPage: 0 }))
      assert.deepStrictEqual(inAWorker.measuredRead, here.measuredRead)
    }))
})
