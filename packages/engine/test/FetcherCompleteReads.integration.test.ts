// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Content } from "@xrio-ai/content"
import { productBesideItsReviews } from "@xrio-ai/content/test/Pages"
import { Connection } from "@xrio-ai/driver"
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Logger, References, Tracer } from "effect"
import { writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { HttpUrl, maxFormatsLength } from "xrio-contract"
import type { Cache } from "../src/Cache.ts"
import { checkScore, type CompleteReadScore, type ScoreMoment } from "../src/CompleteReadScore.ts"
import * as Fetcher from "../src/Fetcher.ts"
import { Playbooks, type PlaybookSettingsInput } from "../src/Playbook.ts"
import * as Site from "../src/Site.ts"
import { botSuspicionPage, page } from "./BlockSite.ts"
import { headedOutOfSight } from "./Browsers.ts"
import { eventPage } from "./EventPages.ts"
import { browserReadingThrough, engineLayer, executablePath, fetcherOver, paragraph, request } from "./Fetchers.ts"
import { listen } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// The Fetcher's tests with a browser of a Fetch in `auto` that returns a
// complete read of its page's main document at its body's end
// (`completeReadsInAuto`), and of the requests it leaves to the browser.

// How long the site holds the picture its complete page shows, which keeps the page's load, and so the browser's read
// of the page, from ending meanwhile.
const heldMs = 10_000 * timeScale

// How long the site holds the picture of the pages a complete read leaves to the browser, which keeps the browser's
// read of each from ending before the read of its main document is decided.
const brieflyHeldMs = 2_000 * timeScale

// When `/fetching-later` fetches its data, after its script runs, about as long after its body's end: after the DOM's
// read at 1,000 ms and before 1,600 ms.
const fetchesAfterMs = 1_300

// How long the site holds the page `/moves` goes on to, so that the page is still on its way there once the read of
// the document it left has been decided.
const movedMs = 3_000 * timeScale

/**
 * A made-up score that returns a read at the moments `at` names and at no
 * other, whatever the page: each moment's one tree is a leaf of 0.5, and its
 * threshold 0 where it returns and 1 where it does not.
 */
const scoreReturningAt = (...at: ReadonlyArray<ScoreMoment>): CompleteReadScore => ({
  inputs: [],
  models: (["bodyEnd", "1000", "2000"] as const).map((moment) => ({
    moment,
    threshold: at.includes(moment) ? 0 : 1,
    trees: [{ feature: [], threshold: [], defaultLeft: [], missing: [], left: [], right: [], leaf: [0.5] }]
  }))
})

/** The Site of the local site at `origin`, whose Playbook a Fetch there teaches. */
const siteOf = (origin: string) => Site.of(HttpUrl.make(origin))

/**
 * How the early reads of the local site at `origin` held, as the Playbooks
 * of `engine` give them once a recording has landed, which comes apart from
 * the Fetch: within 5 s, or none.
 */
const earlyReadsLearned = (engine: Context.Context<Playbooks>, origin: string) =>
  Effect.gen(function*() {
    const playbooks = yield* Playbooks.pipe(Effect.provide(engine))
    let held = yield* playbooks.earlyReads(siteOf(origin))
    for (let tries = 0; held === undefined && tries < 100; tries++) {
      yield* Effect.sleep("50 millis")
      held = yield* playbooks.earlyReads(siteOf(origin))
    }
    return held
  })

/** A tree that is one leaf, `value`: a model of it gives every page that score. */
const leafOf = (value: number) => ({
  feature: [],
  threshold: [],
  defaultLeft: [],
  missing: [],
  left: [],
  right: [],
  leaf: [value]
})

/**
 * A Fetcher of its own over `engine`'s Sessions and Playbooks, with memory,
 * deciding at the body's end alone at `strict` by `score`, Content read in
 * the calling process as `changed` gives it, and its cache as `cache` does.
 */
const rememberingOver = <S>(
  engine: Context.Context<S>,
  score: CompleteReadScore,
  changed: (content: Content.Content["Service"]) => Content.Content["Service"],
  cache?: (kept: Cache["Service"]) => Cache["Service"]
) =>
  Effect.gen(function*() {
    const content = Layer.effect(Content.Content)(Effect.gen(function*() {
      return Content.Content.of(changed(yield* Content.Content))
    })).pipe(Layer.provide(Content.layer))
    return yield* fetcherOver(
      engine,
      {
        completeReadsInAuto: atStrict,
        completeReadScore: yield* checkScore(score, "score"),
        earlyReadMemory: true
      },
      content,
      cache
    )
  })

/**
 * `content` with each render of Markdown alone, as only a scored page's
 * Markdown for learning is rendered, through an inspection or not, taking
 * `slowMs` longer, and `ended` told as each such render ends.
 */
const slowMarkdownAlone = (content: Content.Content["Service"], slowMs: number, ended: () => void) => {
  const slowed =
    (options: { readonly formats: ReadonlyArray<string> }) =>
    <A, E>(render: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      options.formats.length === 1 && options.formats[0] === "markdown"
        ? Effect.andThen(Effect.sleep(slowMs), render).pipe(Effect.tap(() => Effect.sync(ended)))
        : render
  return Content.Content.of({
    ...content,
    render: (source, options) => slowed(options)(content.render(source, options)),
    inspect: (source, options) =>
      Effect.map(content.inspect(source, options), (inspected) => ({
        ...inspected,
        render: (formatOptions, drawing) => slowed(formatOptions)(inspected.render(formatOptions, drawing))
      }))
  })
}

/** The setting that decides at the body's end alone, at the strictest level. */
const atStrict = { at: "bodyEnd", level: "strict" } as const

/**
 * The product page whose main content leaves out its details and reviews,
 * with an HTML comment of `pad` characters, which a read's `rawHtml` holds and
 * no other Format does, and a script that takes every comment out of the page
 * as it loads, so that only its served document holds it; with the picture
 * the site holds, which keeps the browser's read of the page from ending
 * before the Engine's read of that long document is decided.
 */
const paddedProduct = (pad: number) =>
  productBesideItsReviews.replace(
    "</main>",
    `<img src="/held.png" alt=""><!--${
      "x".repeat(pad)
    }--><script>const comments = document.createTreeWalker(document, NodeFilter.SHOW_COMMENT);`
      + "for (let node = comments.nextNode(); node !== null; node = comments.nextNode()) node.remove()</script></main>"
  )

/** Where the site serves `paddedProduct(pad)`, its length the same for every pad up to a billion characters. */
const paddedPath = (pad: number) => `/padded-product?pad=${String(pad).padStart(9, "0")}`

/** A read's Formats' length as one result counts it: each Format as `JSON.stringify` writes it. */
const formatsLengthOf = (rendered: Content.Rendered): number =>
  [rendered.rawHtml, rendered.html, rendered.markdown, rendered.text].reduce(
    (length, format) => length + (format === undefined ? 0 : JSON.stringify(format).length),
    (rendered.links === undefined ? 0 : JSON.stringify(rendered.links).length) +
      (rendered.metadata === undefined ? 0 : JSON.stringify(rendered.metadata).length)
  )

/** The setting that decides at the body's end and at a second look after it, at `high`. */
const lookingAgain = { at: "bodyEndAndHalfSecond", level: "high" } as const

/**
 * A made-up score whose body-end model and second look each give every page
 * 0.5, with the threshold at `high` `bodyEnd` at the body's end and `look` at
 * the second look: 0 returns every read there, and 1 none.
 */
const scoreLookingAgain = (bodyEnd: number, look: number): CompleteReadScore => ({
  ...scoreReturningAt(),
  levels: { high: bodyEnd },
  secondLook: {
    trees: [{ feature: [], threshold: [], defaultLeft: [], missing: [], left: [], right: [], leaf: [0.5] }],
    levels: { high: look }
  }
})

// An article long enough to be a complete read, its title's words in it.
const article = `<article><h1>Rivers of Europe</h1>${`<p>${paragraph}</p>`.repeat(5)}</article>`

// When `growing`'s script adds the second part of its paragraphs, about as long after its body's end: well after the
// second look's moment of 500 ms, and well before the body-end decision `bodyEndDecidedLate` holds ends.
const growsAgainAfterMs = 1_200

/**
 * The article, with the picture the site holds, whose script adds five of
 * its paragraphs as it runs, at the body's end, and fifteen more
 * `growsAgainAfterMs` later: its markup is about 1.75 times the served
 * document's at 500 ms, and about 4 times once it grows again.
 */
const growing = page(
  `${article}<div id="more"></div><img src="/held.png" alt=""><script>const add = (count) =>`
    + ` document.getElementById("more").insertAdjacentHTML("beforeend", Array(count).fill(${
      JSON.stringify(`<p>${paragraph}</p>`)
    }).join("")); add(5); setTimeout(() => add(15), ${growsAgainAfterMs})</script>`,
  "<title>Rivers of Europe</title>"
)

/**
 * A made-up score that returns no page at the body's end, at `high`, and at
 * the second look only a page whose HTML read is between 1.4 and 3 times as
 * long as its served document: `growing` at 500 ms, and neither its served
 * document nor its HTML once it has grown again.
 */
const scoreOfGrowingAtLook: CompleteReadScore = {
  ...scoreLookingAgain(1, 0),
  inputs: ["h_html"],
  secondLook: {
    trees: [{
      feature: [0, 0],
      threshold: [1.4, 3],
      defaultLeft: [1, 1],
      missing: [0, 0],
      left: [-1, -2],
      right: [1, -3],
      leaf: [-1, 1, -1]
    }],
    levels: { high: 0 }
  }
}

// The document of the frame `/framed` fills the page with, which its served document does not hold.
const harbors = `<h1>Harbors of the North</h1>${
  "<p>The harbor shelters fishing boats, ferries and old wooden piers from the winter storms.</p>".repeat(8)
}`

/**
 * The local site: `/complete`, the article with a picture the site holds for
 * `heldMs`; `/shell`, a page whose script fills it with the article;
 * `/short`, a page of one paragraph, too short to be a complete read, which
 * its script then adds the article to, both with a picture the site holds
 * for `brieflyHeldMs`; `/plain`, the article alone, which
 * loads at once; `/moves`, the article, whose script replaces the page, as
 * it is read, with `/moved`, the article again, which the site holds for
 * `movedMs`; `/moves-later`, the article with the picture the site holds,
 * whose script replaces the page with `/moved` 500 ms after it runs, once
 * its served document has been read; `/rewrites`, the article with the
 * picture `/short` has, whose script renames its document `/rewritten`, by
 * `history.replaceState`; `/challenged-once`, the article with the picture
 * `/short` has, whose script, on the first visit alone, puts a refusal in
 * its place once it has loaded; `/grows-large`, the article, whose script
 * adds a paragraph of 2,500,000 words to it as it is parsed, so that a
 * browser's read of it is about 12.5 million characters in each of its
 * `rawHtml`, its text and its Markdown; `/held-article`, the article with
 * the picture `/short` has, whose end the site holds until
 * `releaseArticle`, telling `articleAsked` once it is asked for; `/event`,
 * an event's page whose stylesheet hides text in the region around its
 * heading (`eventPage`), with the picture `/short` has;
 * `/fetching`, `/short` whose script also fetches data the site
 * holds for half as long again as its picture; `/landing`, `/short` whose
 * script moves the page to `/products/42/` within its document, by
 * `history.replaceState`, and adds a link to `details`, which leads from
 * there; `/listed`, `/short` with a list of 3,000 bridges, whose layout
 * snapshot is longer than 64 KiB; `/fetching-later`, `/short` whose script
 * fetches the data `/fetching` does `fetchesAfterMs` after it runs;
 * `/catalog`, the article with the picture `releasePicture` answers, served
 * with a catalog of about 4 MB that its script takes out of the page as it
 * loads, so that only its served document is that long;
 * `/catalog-fetching`, `/catalog` whose served document's end the site
 * holds until the page has parsed its catalog and asked for `/parsed.png`
 * as it does, with a picture the site holds until `signal` is run, a request
 * the gate does not count, whose failure has the page fetch
 * `/released-data`, which the site answers once `releaseData` is run, and a
 * picture it answers once `releasePicture` is run, so that the page's load,
 * and with it the browser's read of the page, waits for what the test waits
 * on, as the complete read's decision;
 * `/released`, the article with the picture `releasePicture` answers;
 * `/framed`, the article, which its script replaces with a frame that fills
 * the page, its document written with `srcdoc`, `harbors`;
 * `/canvas-shell` and `/noscript-shell`, an app's header and menu with a
 * paragraph of fallback, a `<canvas>`'s or a `<noscript>`'s, which a browser
 * that runs the page's scripts does not show, whose script adds one short
 * line, with the picture `/short` has; `/storm-lantern`, a product's page
 * whose main content leaves out its details and reviews, with the picture
 * the site holds; `/padded-product?pad=<n>`, `paddedProduct` of that pad;
 * `/growing`, `growing`; and the IP echo endpoint.
 * `pictureEnded` says whether the held picture's response has ended.
 */
const completeSite = Effect.gen(function*() {
  let pictureEnded = false
  // Whether `/challenged-once` has been visited.
  let challenged = false
  const parsed = Promise.withResolvers<void>()
  const signalled = Promise.withResolvers<void>()
  const dataReleased = Promise.withResolvers<void>()
  const pictureReleased = Promise.withResolvers<void>()
  const articleAsked = Promise.withResolvers<void>()
  const articleReleased = Promise.withResolvers<void>()
  const catalog = Array.from(
    { length: 40_000 },
    (_, index) =>
      `<li><a href="/items/${index}">Item ${index}, a ${["river", "bridge", "harbor", "valley"][index % 4]} print`
      + ` that ships in ${index % 9} days</a></li>`
  ).join("")
  const server = createServer((incoming, response) => {
    const { pathname } = new URL(incoming.url ?? "/", "http://127.0.0.1")
    const answer = (body: string) => response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body)
    if (pathname === "/trace") {
      response.writeHead(200, { "content-type": "text/plain" }).end("ip=93.184.216.34\nloc=de\n")
    } else if (pathname === "/complete") {
      answer(page(`${article}<img src="/held.png" alt="">`, "<title>Rivers of Europe</title>"))
    } else if (pathname === "/padded-product") {
      answer(paddedProduct(Number(new URL(incoming.url ?? "/", "http://127.0.0.1").searchParams.get("pad"))))
    } else if (pathname === "/growing") {
      answer(growing)
    } else if (pathname === "/storm-lantern") {
      answer(productBesideItsReviews.replace("</main>", `<img src="/held.png" alt=""></main>`))
    } else if (pathname === "/shell") {
      answer(
        page(
          `<div id="app"></div><script>document.getElementById("app").innerHTML = ${JSON.stringify(article)}</script>`
            + `<img src="/briefly-held.png" alt="">`,
          "<title>Rivers of Europe</title>"
        )
      )
    } else if (pathname === "/moves") {
      answer(
        page(`<script>location.replace("/moved")</script>${article}`, "<title>Rivers of Europe</title>")
      )
    } else if (pathname === "/rewrites") {
      answer(
        page(
          `${article}<img src="/briefly-held.png" alt=""><script>history.replaceState(null, "", "/rewritten")</script>`,
          "<title>Rivers of Europe</title>"
        )
      )
    } else if (pathname === "/challenged-once") {
      const refusal = challenged
        ? ""
        : `<script>addEventListener("load", () => { document.title = "Closed for now"; document.body.innerHTML = ${
          JSON.stringify(
            botSuspicionPage.slice(botSuspicionPage.indexOf("<body>") + 6, botSuspicionPage.indexOf("</body>"))
          )
        } })</script>`
      challenged = true
      answer(page(`${article}<img src="/briefly-held.png" alt="">${refusal}`, "<title>Rivers of Europe</title>"))
    } else if (pathname === "/grows-large") {
      answer(
        page(
          `${article}<script>document.body.insertAdjacentHTML("beforeend", "<p>" + "word ".repeat(2_500_000) + "</p>")</script>`,
          "<title>Rivers of Europe</title>"
        )
      )
    } else if (pathname === "/event") {
      answer(eventPage({ beside: `<img src="/briefly-held.png" alt="">` }))
    } else if (pathname === "/held-article") {
      const whole = page(`${article}<img src="/briefly-held.png" alt="">`, "<title>Rivers of Europe</title>")
      const end = whole.indexOf("</article>")
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).write(whole.slice(0, end))
      articleAsked.resolve()
      void articleReleased.promise.then(() => response.end(whole.slice(end)))
    } else if (pathname === "/moves-later") {
      answer(
        page(
          `<script>setTimeout(() => location.replace("/moved"), 500)</script>${article}<img src="/held.png" alt="">`,
          "<title>Rivers of Europe</title>"
        )
      )
    } else if (pathname === "/moved") {
      const timer = setTimeout(() => answer(page(article, "<title>Rivers of Europe</title>")), movedMs)
      response.on("close", () => clearTimeout(timer))
    } else if (pathname === "/note.xml") {
      response.writeHead(200, { "content-type": "application/xml" }).end(
        "<note><to>Rivers</to><body>Bridges</body></note>"
      )
    } else if (pathname === "/canvas-shell" || pathname === "/noscript-shell") {
      const fallback = pathname === "/canvas-shell"
        ? `<canvas width="800" height="600"><p>${paragraph}</p></canvas>`
        : `<noscript><p>${paragraph}</p></noscript>`
      answer(
        page(
          `<header><a href="/">Rivers</a><nav><a href="/maps">Maps</a><a href="/routes">Routes</a></nav></header>`
            + `<main>${fallback}<p id="status"></p></main>`
            + `<script>document.getElementById("status").textContent = "Dashboard ready"</script>`
            + `<img src="/briefly-held.png" alt="">`,
          "<title>Rivers dashboard</title>"
        )
      )
    } else if (pathname === "/plain") {
      answer(page(article, "<title>Rivers of Europe</title>"))
    } else if (pathname === "/released") {
      answer(page(`${article}<img src="/released.png" alt="">`, "<title>Rivers of Europe</title>"))
    } else if (pathname === "/framed") {
      answer(
        page(
          `<div id="served">${article}</div><script>document.getElementById("served").remove();`
            + ` const frame = document.createElement("iframe"); frame.srcdoc = ${JSON.stringify(harbors)};`
            + ` frame.style.cssText = "display: block; width: 100%; height: 100%; border: 0";`
            + " document.body.append(frame)</script>",
          "<title>Rivers of Europe</title><style>html, body { height: 100%; margin: 0 }</style>"
        )
      )
    } else if (pathname === "/short") {
      answer(
        page(
          `<h1>Rivers of Europe</h1><p>${paragraph}</p><div id="app"></div>`
            + `<script>document.getElementById("app").innerHTML = ${JSON.stringify(article)}</script>`
            + `<img src="/briefly-held.png" alt="">`,
          "<title>Rivers of Europe</title>"
        )
      )
    } else if (pathname === "/fetching") {
      answer(
        page(
          `<h1>Rivers of Europe</h1><p>${paragraph}</p><div id="app"></div>`
            + `<script>document.getElementById("app").innerHTML = ${
              JSON.stringify(article)
            }; fetch("/held-data")</script>`
            + `<img src="/briefly-held.png" alt="">`,
          "<title>Rivers of Europe</title>"
        )
      )
    } else if (pathname === "/landing") {
      answer(
        page(
          `<h1>Rivers of Europe</h1><p>${paragraph}</p><div id="app"></div>`
            + `<script>history.replaceState(null, "", "/products/42/");`
            + ` document.getElementById("app").innerHTML = ${
              JSON.stringify(`${article}<p><a href="details">The bridges in detail</a></p>`)
            }</script>`
            + `<img src="/briefly-held.png" alt="">`,
          "<title>Rivers of Europe</title>"
        )
      )
    } else if (pathname === "/fetching-later") {
      answer(
        page(
          `<h1>Rivers of Europe</h1><p>${paragraph}</p><div id="app"></div>`
            + `<script>document.getElementById("app").innerHTML = ${
              JSON.stringify(article)
            }; setTimeout(() => fetch("/held-data"), ${fetchesAfterMs})</script>`
            + `<img src="/briefly-held.png" alt="">`,
          "<title>Rivers of Europe</title>"
        )
      )
    } else if (pathname === "/listed") {
      const bridges = Array.from({ length: 3_000 }, (_, index) => `<li>Bridge number ${index + 1}</li>`).join("")
      answer(
        page(
          `<h1>Rivers of Europe</h1><p>${paragraph}</p><div id="app"></div><ul>${bridges}</ul>`
            + `<script>document.getElementById("app").innerHTML = ${JSON.stringify(article)}</script>`
            + `<img src="/briefly-held.png" alt="">`,
          "<title>Rivers of Europe</title>"
        )
      )
    } else if (pathname === "/catalog") {
      answer(
        page(
          `${article}<ul id="catalog">${catalog}</ul><script>document.getElementById("catalog").remove()</script>`
            + `<img src="/released.png" alt="">`,
          "<title>Rivers of Europe</title>"
        )
      )
    } else if (pathname === "/catalog-fetching") {
      const whole = page(
        `<img src="/signal.png" alt="" onerror="fetch('/released-data')">${article}<ul id="catalog">${catalog}</ul>`
          + `<script>document.getElementById("catalog").remove(); new Image().src = "/parsed.png"</script>`
          + `<img src="/released.png" alt="">`,
        "<title>Rivers of Europe</title>"
      )
      const end = whole.indexOf(`<img src="/released.png"`)
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).write(whole.slice(0, end))
      void parsed.promise.then(() => response.end(whole.slice(end)))
    } else if (pathname === "/parsed.png") {
      parsed.resolve()
      response.writeHead(404).end()
    } else if (pathname === "/signal.png") {
      void signalled.promise.then(() => response.writeHead(404).end())
    } else if (pathname === "/released-data") {
      void dataReleased.promise.then(() => response.writeHead(200, { "content-type": "application/json" }).end("{}"))
    } else if (pathname === "/held-data") {
      const timer = setTimeout(
        () => response.writeHead(200, { "content-type": "application/json" }).end("{}"),
        brieflyHeldMs * 1.5
      )
      response.on("close", () => clearTimeout(timer))
    } else if (pathname === "/briefly-held.png") {
      const timer = setTimeout(() => response.writeHead(404).end(), brieflyHeldMs)
      response.on("close", () => clearTimeout(timer))
    } else if (pathname === "/released.png") {
      void pictureReleased.promise.then(() => response.writeHead(404).end())
    } else if (pathname === "/held.png") {
      const timer = setTimeout(() => {
        pictureEnded = true
        response.writeHead(404).end()
      }, heldMs)
      response.on("close", () => clearTimeout(timer))
    } else response.writeHead(404).end()
  })
  const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
  return {
    origin,
    pictureEnded: () => pictureEnded,
    signal: () => signalled.resolve(),
    releaseData: () => dataReleased.resolve(),
    releasePicture: () => pictureReleased.resolve(),
    articleAsked: articleAsked.promise,
    releaseArticle: () => articleReleased.resolve()
  }
})

/** The Engine's log line once a complete read of the page's main document is decided, whatever it decided. */
const decisionLine = "The page's main document was read at its body's end"

/**
 * A `fetchLogged` line listener that runs `release` once the complete read
 * has decided: given the site's `releasePicture`, it holds the page's load
 * event until then, so that the end of a fixed hold on the page's picture no
 * longer lets the browser's read end first and leave the decision abandoned
 * on a slow machine. The page's own deadline still bounds the browser's read.
 */
const releasedOnDecision = (release: () => void) => (message: string) => {
  if (message === decisionLine) release()
}

/**
 * A Fetch of `path` on `origin` with the request's other `fields`, and the
 * annotations of the log lines it wrote; each line's message is also given to
 * `onLine` as it is written.
 */
const fetchLogged = (
  origin: string,
  path: string,
  fields: Readonly<Record<string, unknown>> = {},
  onLine: (message: string) => void = () => {}
) =>
  Effect.gen(function*() {
    const lines: Array<{ readonly message: string; readonly annotations: Readonly<Record<string, unknown>> }> = []
    const logger = Logger.make((options) => {
      lines.push({
        message: String(options.message),
        annotations: options.fiber.getRef(References.CurrentLogAnnotations)
      })
      onLine(String(options.message))
    })
    const fetcher = yield* Fetcher.Fetcher
    const result = yield* fetcher.fetch(yield* request({ url: `${origin}${path}`, ...fields })).pipe(
      Effect.provide(Logger.layer([logger]))
    )
    const annotationsOf = (message: string) => lines.find((line) => line.message === message)?.annotations
    return {
      result,
      read: annotationsOf(decisionLine),
      returned: annotationsOf("The attempt returns the complete read of the page's main document"),
      notStreamed: annotationsOf("The page's main document could not be streamed, so the browser reads the page")
    }
  })

/**
 * The Engine, `completeReadsInAuto` as given, with `playbooks`, on `browser`
 * and deciding by `score` when given, else by a score that returns every read
 * judged `ok` at its body's end, beside `completeSite`.
 */
const engineBeside = (
  completeReadsInAuto: Fetcher.FetcherOptions["completeReadsInAuto"],
  { score = scoreReturningAt("bodyEnd"), ...options }: {
    readonly playbooks?: PlaybookSettingsInput
    readonly browser?: string
    readonly score?: CompleteReadScore
    readonly earlyReadMemory?: boolean
  } = {}
) =>
  Effect.gen(function*() {
    const site = yield* completeSite
    const engine = yield* Layer.build(
      engineLayer({
        echoEndpoint: `${site.origin}/trace`,
        ...(completeReadsInAuto === undefined ? {} : { completeReadsInAuto }),
        completeReadScore: score,
        ...options
      })
    )
    return { ...site, engine }
  })

/**
 * A Fetch of `/catalog-fetching` whose page makes a fetch during the DOM's
 * read at 1,000 ms, the read's answer passed on only after the fetch's end,
 * in the order the comments below give. With `earlierS`, every `Network`
 * event the browser sends before that read begins carries a timestamp that
 * many seconds earlier, as if each had reached the Engine that much after its
 * time: the two clocks are set that far apart until the read, and only the
 * events received during it set them right. Gives the Fetch's log and result,
 * and whether the read's answer was passed on after the fetch's end.
 */
const fetchingDuringRead = (earlierS: number) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const directory = yield* fileSystem.makeTempDirectoryScoped()
    const marker = `${directory}/marker`
    // The page's served document ends once the page has parsed it, so that the browser, however long it takes to
    // parse, reports the end as it comes, on the clock the page's requests are timed by. It cannot stream the
    // document, so the Engine reads its body once its load has ended, and has it 2,000 ms after the browser's
    // report of that end: the gate at a DOM read's moment sees the page's requests as they stood 2,000 ms before
    // the read ended, which leaves the fetch below that long from its start to the read's end. That is a margin,
    // not an order: the Engine has the body, and so sets how far the gate looks back, before the read begins,
    // while the fetch comes only during the read. The fetch takes the 100 ms the site holds it and what the
    // machine adds, about 155 ms from its start to the read's end on a release build, slowed or not; the case
    // fails once that nears 2,000 ms. With `earlierS`, the body end's timestamp, among the events before the
    // read, is that much earlier too, and the gate at the read's moment looks back that much further on the
    // requests' clock, 5,000 ms with 3 s, which only widens the margin. The read at 1,000 ms, the fourth the
    // schedule takes, is marked as it starts. The stand-in holds the browser's answer to its layout snapshot, the read's last step, so that the
    // browser's own work on the read is done; then the site answers the picture it held, and the page, as the
    // picture fails, fetches its data, which the site answers 100 ms after the browser has told the Engine of the
    // fetch. The answer is passed on once the browser's report of the fetch's end has been, and the Engine reads
    // the two in that order. So the fetch starts during the read, after the moment its gate sees, however long
    // the browser takes over the read, is pending in it, and has ended, as the Engine sees it, before the read
    // ends, and so before the read is decided.
    const browser = yield* browserReadingThrough(
      directory,
      [
        "my $delayed = 0;",
        "my $asked = 0;",
        "while (my $message = <STDIN>) {",
        String
          .raw`  $message =~ s/"method":"Network\.streamResourceContent"/"method":"Network.streamResourceContentRefused"/;`,
        String.raw`  if (!$delayed && $message =~ /"method":"Network\.getResponseBody"/) {`,
        "    $delayed = 1;",
        "    select(undef, undef, undef, 2);",
        "  }",
        String
          .raw`  if (!$asked && -e "$ARGV[0].moment" && $message =~ /"method":"DOMSnapshot\.captureSnapshot"/) {`,
        "    $asked = 1;",
        String.raw`    my ($id) = $message =~ /"id":(\d+)/;`,
        "    open(my $file, '>', \"$ARGV[0].snapshot.new\");",
        "    print $file $id;",
        "    close($file);",
        "    rename(\"$ARGV[0].snapshot.new\", \"$ARGV[0].snapshot\");",
        "  }",
        "  print $message;",
        "}"
      ],
      marker,
      undefined,
      // The browser's answer to the read's layout snapshot, by its command's id, held until the browser's report
      // of the end of the page's fetch has been passed on; the report of the fetch marked once passed on.
      [
        "my ($id, $held, $fetch, $answered);",
        "while (my $message = <STDIN>) {",
        ...(earlierS === 0 ? [] : [
          String.raw`  if (!-e "$ARGV[0].moment" && $message =~ /"method":"Network\./) {`,
          `    $message =~ s/"timestamp":([0-9.]+)/sprintf('"timestamp":%.6f', $1 - ${earlierS})/e;`,
          "  }"
        ]),
        "  if (!defined $id && -e \"$ARGV[0].snapshot\") {",
        "    open(my $file, '<', \"$ARGV[0].snapshot\");",
        "    $id = <$file>;",
        "    close($file);",
        "  }",
        String.raw`  if (defined $id && !defined $held && $message =~ /^\{"id":\Q$id\E,"result":/) {`,
        "    $held = $message;",
        "    mark(\"$ARGV[0].read\");",
        "    next;",
        "  }",
        "  print $message;",
        String
          .raw`  if (defined $held && !defined $fetch && $message =~ /"method":"Network\.requestWillBeSent"/ && $message =~ /\/released-data"/) {`,
        String.raw`    ($fetch) = $message =~ /"requestId":"([^"]+)"/;`,
        "    mark(\"$ARGV[0].fetched\");",
        "  }",
        String
          .raw`  if (defined $fetch && !$answered && $message =~ /"method":"Network\.loadingFinished"/ && $message =~ /"requestId":"\Q$fetch\E"/) {`,
        "    $answered = 1;",
        "    print $held;",
        "    mark(\"$ARGV[0].answered\");",
        "  }",
        "}"
      ]
    )
    // Each read the schedule takes starts a span, the moments in order: the fourth's start is marked at once,
    // before the read asks the browser for anything, since other reads of the page ask for its document too.
    let reads = 0
    const tracer = Tracer.make({
      span(options) {
        if (options.name === "CompleteReadSchedule.readAt" && ++reads === 4) writeFileSync(`${marker}.moment`, "")
        return Tracer.nativeTracer.span(options)
      }
    })
    const { engine, origin, signal, releaseData, releasePicture } = yield* engineBeside(true, {
      browser,
      score: scoreReturningAt("1000")
    })
    const marked = (name: string) =>
      Effect.gen(function*() {
        while (!(yield* fileSystem.exists(`${marker}.${name}`))) yield* Effect.sleep("5 millis")
      })
    yield* Effect.forkScoped(Effect.gen(function*() {
      yield* marked("read")
      signal()
      yield* marked("fetched")
      yield* Effect.sleep("100 millis")
      releaseData()
    }))
    const { read, result, returned } = yield* fetchLogged(
      origin,
      "/catalog-fetching",
      {},
      releasedOnDecision(releasePicture)
    ).pipe(
      Effect.provide(engine),
      Effect.provideService(Tracer.Tracer, tracer)
    )
    return { read, result, returned, answered: yield* fileSystem.exists(`${marker}.answered`) }
  })

/**
 * A Fetch of `/growing` with a second look at `high`, by
 * `scoreOfGrowingAtLook`, and by a Fetcher of its own whose Content gives the
 * body-end decision the inputs of the document's text 2,000 ms after it has
 * read them, as a slow parse of a long document would: the body's end leaves
 * the page to the second look only then, well after the second look's moment
 * of 500 ms and after the page has grown again. The page's picture, which the
 * site holds for `heldMs`, keeps the browser's read from ending meanwhile. Gives the Fetch's log and result, when the body-end decision had
 * those inputs, and when each read of the page's HTML after the body's end
 * was sent, each in milliseconds since the epoch.
 */
const bodyEndDecidedLate = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const directory = yield* fileSystem.makeTempDirectoryScoped()
  const marker = `${directory}/marker`
  // Each `DOM.getOuterHTML` sent after the body's end, as the enabling of the page's metrics marks it, with when it was
  // sent, before it is passed on: the Engine reads the page's DOM as it opens it too.
  const browser = yield* browserReadingThrough(directory, [
    "use Time::HiRes;",
    "my $ended = 0;",
    "while (my $message = <STDIN>) {",
    String.raw`  $ended = 1 if $message =~ /"method":"Performance\.enable"/;`,
    String.raw`  if ($ended && $message =~ /"method":"DOM\.getOuterHTML"/) {`,
    String
      .raw`    open(my $file, '>>', "$ARGV[0].html"); printf $file "%.0f\n", Time::HiRes::time() * 1000; close($file);`,
    "  }",
    "  print $message;",
    "}"
  ], marker)
  const score = scoreOfGrowingAtLook
  const { engine, origin } = yield* engineBeside(lookingAgain, { browser, score })
  let bodyEndInputsAt: number | undefined
  // Content as the Engine has it, but for the hold on the body-end decision's last input.
  const slowDocumentInputs = Layer.effect(Content.Content)(Effect.gen(function*() {
    const content = yield* Content.Content
    return Content.Content.of({
      ...content,
      readDocumentInputs: (body, markdown) =>
        content.readDocumentInputs(body, markdown).pipe(
          Effect.tap(() => Effect.sleep("2 seconds")),
          Effect.tap(() => Effect.sync(() => (bodyEndInputsAt = Date.now())))
        )
    })
  })).pipe(Layer.provide(Content.layer))
  const fetcher = yield* fetcherOver(engine, {
    completeReadsInAuto: lookingAgain,
    completeReadScore: yield* checkScore(score, "score")
  }, slowDocumentInputs)
  const { read, result } = yield* fetchLogged(origin, "/growing").pipe(Effect.provideService(Fetcher.Fetcher, fetcher))
  const htmlReadsSentAt = (yield* fileSystem.exists(`${marker}.html`))
    ? (yield* fileSystem.readFileString(`${marker}.html`)).trim().split("\n").map(Number)
    : []
  return { read, result, bodyEndInputsAt, htmlReadsSentAt }
})

describe.skipIf(executablePath === undefined)("Fetcher with a browser and complete reads", () => {
  layer(NodeServices.layer, { excludeTestServices: true })("in auto", (it) => {
    it.effect(
      "returns a complete read of the page's main document at its body's end, while the browser's read of the page is held",
      () =>
        Effect.gen(function*() {
          const { engine, origin, pictureEnded } = yield* engineBeside(true)
          const { read, result, returned } = yield* fetchLogged(origin, "/complete").pipe(Effect.provide(engine))
          assert.isFalse(pictureEnded())
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict, result.meta.attempts], ["http", "ok", 1])
          assert.match(result.data.markdown ?? "", /^# Rivers of Europe/)
          assert.include(result.data.markdown ?? "", "old stone bridges")
          assert.isBelow(result.meta.timingsMs.total, heldMs / 2)
          // The body ended, then the read was decided, then returned, each timed from before the page was asked for.
          assert.strictEqual(read?.["complete"], true)
          const bodyEnded = Number(read?.["bodyEndedAfterMs"])
          const decided = Number(read?.["decidedAfterMs"])
          const returnedAfter = Number(returned?.["returnedAfterMs"])
          assert.isAtMost(bodyEnded, decided)
          assert.isAtMost(decided, returnedAfter)
          assert.isBelow(returnedAfter, result.meta.timingsMs.total)
        }),
      60_000 * timeScale
    )

    it.effect(
      "warns of no frame on a complete read of a short document that is no HTML page",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(true)
          const { result, returned } = yield* fetchLogged(origin, "/note.xml").pipe(Effect.provide(engine))
          assert.strictEqual(result.meta.verdict, "ok")
          // Read early, from the document as it arrived, which is the case this holds.
          assert.isDefined(returned)
          assert.notProperty(result.meta, "warnings")
        }),
      60_000 * timeScale
    )

    it.effect(
      "warns of a complete read whose main content leaves out most of what stands under the page's heading, of the Formats asked for alone",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(true)
          const { result, returned } = yield* fetchLogged(origin, "/storm-lantern").pipe(Effect.provide(engine))
          // Read early, from the document as it arrived, which is the case this holds.
          assert.isDefined(returned)
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["http", "ok"])
          assert.include(result.data.markdown ?? "", "hand-blown glass")
          assert.deepStrictEqual(result.meta.warnings, ["headingContentLeftOut"])
          // Asked for no Markdown or text, the read is still scored on its Markdown, which the result does not give.
          const unasked = yield* fetchLogged(origin, "/storm-lantern", { formats: ["html", "links"] }).pipe(
            Effect.provide(engine)
          )
          assert.isDefined(unasked.returned)
          assert.isUndefined(unasked.result.data.markdown)
          assert.include(unasked.result.data.html ?? "", "henhouse")
          assert.isUndefined(unasked.result.meta.warnings)
        }),
      60_000 * timeScale
    )

    it.effect("gives a complete read in the Formats the request asks for alone", () =>
      Effect.gen(function*() {
        const { engine, origin } = yield* engineBeside(true)
        const { result } = yield* fetchLogged(origin, "/complete", { formats: ["html", "links"] }).pipe(
          Effect.provide(engine)
        )
        assert.strictEqual(result.meta.mode, "http")
        assert.deepStrictEqual(Object.keys(result.data).toSorted(), ["html", "links", "url"])
        assert.include(result.data.html ?? "", "old stone bridges")
      }), 60_000 * timeScale)

    it.effect(
      "returns a complete page that loads at once from either read, its Mode saying which",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(true)
          const { read, result, returned } = yield* fetchLogged(origin, "/plain").pipe(Effect.provide(engine))
          // The browser's read of the page, when it ended first, returned at once, as its Mode says, and may have
          // left the read of the main document undecided.
          assert.strictEqual(result.meta.mode, returned === undefined ? "headless" : "http")
          if (returned !== undefined) assert.strictEqual(read?.["complete"], true)
          assert.deepStrictEqual([result.meta.verdict, result.meta.attempts], ["ok", 1])
          assert.include(result.data.markdown ?? "", "old stone bridges")
        }),
      60_000 * timeScale
    )

    it.effect(
      "leaves a page to the browser when its read is not judged ok, or the score is not confident at any moment",
      () =>
        Effect.gen(function*() {
          const returning = yield* engineBeside(true)
          const notConfident = yield* engineBeside(true, { score: scoreReturningAt() })
          // Judged `empty` as the server sent it, before its script ran; and judged `ok`, but never returned.
          for (
            const [{ engine, origin }, path, why] of [
              [returning, "/shell", "empty"],
              [notConfident, "/short", "notConfident"]
            ] as const
          ) {
            const { read, result, returned } = yield* fetchLogged(origin, path).pipe(Effect.provide(engine))
            assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
            // The text the page's script wrote.
            assert.include(result.data.markdown ?? "", "old stone bridges")
            assert.deepStrictEqual([read?.["complete"], read?.["why"]], [false, why])
            assert.isUndefined(returned)
          }
        }),
      60_000 * timeScale
    )

    it.effect(
      "at the body's end alone, returns the document's read when the body-end score reaches the level's threshold",
      () =>
        Effect.gen(function*() {
          // The body-end model's own threshold, the three moments', returns nothing; the level's returns the read.
          const { engine, origin, pictureEnded } = yield* engineBeside(atStrict, {
            score: { ...scoreReturningAt(), levels: { strict: 0 } }
          })
          const { read, result, returned } = yield* fetchLogged(origin, "/complete").pipe(Effect.provide(engine))
          assert.isFalse(pictureEnded())
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict, result.meta.attempts], ["http", "ok", 1])
          assert.include(result.data.markdown ?? "", "old stone bridges")
          assert.deepStrictEqual([read?.["complete"], read?.["returnedAt"]], [true, "bodyEnd"])
          assert.isDefined(returned)
        }),
      60_000 * timeScale
    )

    it.effect(
      "with memory, teaches the Site how much of the browser's read the scored document's read held, once the browser's read is returned",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(atStrict, {
            score: { ...scoreReturningAt(), levels: { strict: 1 } },
            earlyReadMemory: true
          })
          const { read, result } = yield* fetchLogged(origin, "/complete").pipe(Effect.provide(engine))
          assert.deepStrictEqual([result.meta.mode, read?.["why"]], ["headless", "notConfident"])
          // Recorded apart from the Fetch, so read once the recording has landed.
          const playbooks = yield* Playbooks.pipe(Effect.provide(engine))
          const site = siteOf(origin)
          let held = (yield* playbooks.show(site)).earlyReads
          for (let tries = 0; held === undefined && tries < 100; tries++) {
            yield* Effect.sleep("50 millis")
            held = (yield* playbooks.show(site)).earlyReads
          }
          // The page's document holds the whole of what the browser shows of it.
          assert.deepStrictEqual(held, { scored: 1, known: 1, held: 1, coverage: { mean: 1, lowest: 1 } })
        }),
      60_000 * timeScale
    )

    it.effect(
      "with memory, teaches the Site only that a page returned early was scored, and without it, nothing",
      () =>
        Effect.gen(function*() {
          const score = { ...scoreReturningAt(), levels: { strict: 0 } }
          const remembering = yield* engineBeside(atStrict, { score, earlyReadMemory: true })
          const early = yield* fetchLogged(remembering.origin, "/complete").pipe(Effect.provide(remembering.engine))
          assert.deepStrictEqual(early.read?.["returnedAt"], "bodyEnd")
          const playbooks = yield* Playbooks.pipe(Effect.provide(remembering.engine))
          const site = siteOf(remembering.origin)
          let held = (yield* playbooks.show(site)).earlyReads
          for (let tries = 0; held === undefined && tries < 100; tries++) {
            yield* Effect.sleep("50 millis")
            held = (yield* playbooks.show(site)).earlyReads
          }
          assert.deepStrictEqual(held, { scored: 1, known: 0, held: 0, coverage: undefined })
          // Without memory, the same Fetch and one left to the browser teach the Site nothing of its early reads.
          for (const strict of [0, 1]) {
            const forgetting = yield* engineBeside(atStrict, { score: { ...scoreReturningAt(), levels: { strict } } })
            yield* fetchLogged(forgetting.origin, "/complete").pipe(Effect.provide(forgetting.engine))
            yield* Effect.sleep("500 millis")
            const unlearned = yield* Playbooks.pipe(Effect.provide(forgetting.engine))
            assert.isUndefined((yield* unlearned.show(siteOf(forgetting.origin))).earlyReads)
          }
        }),
      60_000 * timeScale
    )

    it.effect(
      "with memory models, decides a page of a Site with a known early read by them, and the Site's first page without",
      () =>
        Effect.gen(function*() {
          const leaf = { feature: [], threshold: [], defaultLeft: [], missing: [], left: [], right: [], leaf: [0.5] }
          // The level's own threshold returns nothing; the body-end model with memory returns every page it decides.
          const score = {
            ...scoreReturningAt(),
            levels: { strict: 1 },
            memory: { inputs: [], bodyEnd: { trees: [leaf], levels: { strict: 0 } } }
          }
          const { engine, origin } = yield* engineBeside(atStrict, { score, earlyReadMemory: true })
          const first = yield* fetchLogged(origin, "/complete").pipe(Effect.provide(engine))
          assert.deepStrictEqual([first.result.meta.mode, first.read?.["why"]], ["headless", "notConfident"])
          const playbooks = yield* Playbooks.pipe(Effect.provide(engine))
          let held = (yield* playbooks.show(siteOf(origin))).earlyReads
          for (let tries = 0; held === undefined && tries < 100; tries++) {
            yield* Effect.sleep("50 millis")
            held = (yield* playbooks.show(siteOf(origin))).earlyReads
          }
          assert.strictEqual(held?.known, 1)
          const second = yield* fetchLogged(origin, "/complete").pipe(Effect.provide(engine))
          assert.deepStrictEqual([second.result.meta.mode, second.read?.["returnedAt"]], ["http", "bodyEnd"])
          assert.include(second.result.data.markdown ?? "", "old stone bridges")
        }),
      60_000 * timeScale
    )

    it.effect(
      "with memory, takes a second look at strict only on a page of a Site with a known early read, by the memory models",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const marker = `${directory}/marker`
          // Counts the page's metrics enabled, which a second look's reads begin with as the body ends.
          const browser = yield* browserReadingThrough(directory, [
            "my $enabled = 0;",
            "while (my $message = <STDIN>) {",
            String.raw`  mark("$ARGV[0].enable" . ++$enabled) if $message =~ /"method":"Performance\.enable"/;`,
            "  print $message;",
            "}"
          ], marker)
          const leaf = { feature: [], threshold: [], defaultLeft: [], missing: [], left: [], right: [], leaf: [0.5] }
          // Nothing is returned at the body's end, with memory or without; the second look with memory returns every
          // page it decides.
          const score = {
            ...scoreReturningAt(),
            levels: { strict: 1 },
            memory: {
              inputs: [],
              bodyEnd: { trees: [leaf], levels: { strict: 1 } },
              secondLook: { trees: [leaf], levels: { strict: 0 } }
            }
          }
          const { engine, origin } = yield* engineBeside(
            { at: "bodyEndAndHalfSecond", level: "strict" },
            { browser, score, earlyReadMemory: true }
          )
          // The Site's first page, with no memory, is decided at the body's end alone, as at strict there: left to the
          // browser at once, with no second look.
          const first = yield* fetchLogged(origin, "/complete").pipe(Effect.provide(engine))
          assert.deepStrictEqual([first.result.meta.mode, first.read?.["why"]], ["headless", "notConfident"])
          assert.isBelow(Number(first.read?.["decidedAfterMs"]) - Number(first.read?.["bodyEndedAfterMs"]), 500)
          assert.isFalse(yield* fileSystem.exists(`${marker}.enable1`))
          const playbooks = yield* Playbooks.pipe(Effect.provide(engine))
          let held = (yield* playbooks.show(siteOf(origin))).earlyReads
          for (let tries = 0; held === undefined && tries < 100; tries++) {
            yield* Effect.sleep("50 millis")
            held = (yield* playbooks.show(siteOf(origin))).earlyReads
          }
          assert.strictEqual(held?.known, 1)
          // Its next page, with memory, is returned at the second look.
          const second = yield* fetchLogged(origin, "/complete").pipe(Effect.provide(engine))
          assert.deepStrictEqual([second.result.meta.mode, second.read?.["returnedAt"]], ["http", "secondLook"])
          assert.include(second.result.data.markdown ?? "", "old stone bridges")
          assert.isTrue(yield* fileSystem.exists(`${marker}.enable1`))
        }),
      60_000 * timeScale
    )

    it.effect(
      "with memory, teaches the Site only that a page was scored when the browser read the document the page went on to",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(atStrict, {
            score: { ...scoreReturningAt(), levels: { strict: 1 } },
            earlyReadMemory: true
          })
          const { read, result } = yield* fetchLogged(origin, "/moves-later").pipe(Effect.provide(engine))
          // Scored, and left to the browser.
          assert.deepStrictEqual([read?.["complete"], read?.["why"]], [false, "notConfident"])
          // The browser's read, of the article again, at the address the page went on to: as much as the scored
          // document holds, but not its read.
          assert.deepStrictEqual([result.data.url, result.meta.verdict], [`${origin}/moved`, "ok"])
          assert.deepStrictEqual(yield* earlyReadsLearned(engine, origin), {
            scored: 1,
            known: 0,
            held: 0,
            coverage: undefined
          })
        }),
      60_000 * timeScale
    )

    it.effect(
      "with memory, teaches the Site the coverage of a page that renamed its document as it loaded",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(atStrict, {
            score: { ...scoreReturningAt(), levels: { strict: 1 } },
            earlyReadMemory: true
          })
          const { result } = yield* fetchLogged(origin, "/rewrites").pipe(Effect.provide(engine))
          // The browser's read of the same document, under the address it gave itself.
          assert.deepStrictEqual([result.data.url, result.meta.verdict], [`${origin}/rewritten`, "ok"])
          assert.strictEqual((yield* earlyReadsLearned(engine, origin))?.known, 1)
        }),
      60_000 * timeScale
    )

    it.effect(
      "with memory, teaches the Site of each scored attempt once: one a retry follows, and the one that ends the Fetch",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(atStrict, {
            score: { ...scoreReturningAt(), levels: { strict: 1 } },
            earlyReadMemory: true
          })
          const { result } = yield* fetchLogged(origin, "/challenged-once").pipe(Effect.provide(engine))
          // The first attempt's page put a refusal in its place, and the retry in a new Session read the article.
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict, result.meta.attempts], ["headless", "ok", 2])
          // Both attempts were scored: the first learned as scored alone, the second with its coverage.
          const playbooks = yield* Playbooks.pipe(Effect.provide(engine))
          let held = yield* playbooks.earlyReads(siteOf(origin))
          for (let tries = 0; (held?.scored ?? 0) < 2 && tries < 100; tries++) {
            yield* Effect.sleep("50 millis")
            held = yield* playbooks.earlyReads(siteOf(origin))
          }
          assert.deepStrictEqual(held, { scored: 2, known: 1, held: 1, coverage: { mean: 1, lowest: 1 } })
        }),
      60_000 * timeScale
    )

    it.effect(
      "with memory, returns a page whose Formats fit though they would not with Markdown, and teaches its coverage apart",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(atStrict, {
            score: { ...scoreReturningAt(), levels: { strict: 1 } },
            earlyReadMemory: true
          })
          const { result } = yield* fetchLogged(origin, "/grows-large", { formats: ["rawHtml", "text"] }).pipe(
            Effect.provide(engine)
          )
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          assert.isUndefined(result.data.markdown)
          // Its Formats fit, and with its Markdown, of about as many characters as its text, they would not.
          const length = (result.data.rawHtml?.length ?? 0) + (result.data.text?.length ?? 0)
          assert.isBelow(length, maxFormatsLength)
          assert.isAbove(length + (result.data.text?.length ?? 0), maxFormatsLength)
          assert.strictEqual((yield* earlyReadsLearned(engine, origin))?.known, 1)
        }),
      120_000 * timeScale
    )

    it.effect(
      "with memory, teaches the Site that a page was scored when the browser's read it returns is too long to render",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(atStrict, {
            score: { ...scoreReturningAt(), levels: { strict: 1 } },
            earlyReadMemory: true
          })
          const error = yield* Effect.flip(
            fetchLogged(origin, "/grows-large", { formats: ["rawHtml", "text", "markdown"] }).pipe(
              Effect.provide(engine)
            )
          )
          assert.include(error.message, "longer than one result holds")
          assert.deepStrictEqual(yield* earlyReadsLearned(engine, origin), {
            scored: 1,
            known: 0,
            held: 0,
            coverage: undefined
          })
        }),
      120_000 * timeScale
    )

    it.effect(
      "with memory, returns a page by its time limit however long its Markdown for learning takes, which teaches after",
      () =>
        Effect.gen(function*() {
          const score = { ...scoreReturningAt(), levels: { strict: 1 } }
          const { engine, origin } = yield* engineBeside(atStrict, { score, earlyReadMemory: true })
          // The Markdown rendered for learning alone, as the Formats hold none, takes the whole of the page's time.
          const timeoutMs = 8_000 * timeScale
          let rendersEnded = 0
          const fetcher = yield* rememberingOver(
            engine,
            score,
            (content) => slowMarkdownAlone(content, timeoutMs, () => rendersEnded++)
          )
          const { result } = yield* fetchLogged(origin, "/short", { formats: ["rawHtml"], timeoutMs }).pipe(
            Effect.provideService(Fetcher.Fetcher, fetcher)
          )
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          assert.strictEqual(rendersEnded, 0)
          const playbooks = yield* Playbooks.pipe(Effect.provide(engine))
          let held = yield* playbooks.earlyReads(siteOf(origin))
          for (let tries = 0; held === undefined && tries < 400; tries++) {
            yield* Effect.sleep("50 millis")
            held = yield* playbooks.earlyReads(siteOf(origin))
          }
          // Known, whatever share of the page its script's article leaves the served document.
          assert.deepStrictEqual([held?.scored, held?.known, rendersEnded], [1, 1, 1])
        }),
      60_000 * timeScale
    )

    it.effect(
      "with memory and Content on the Engine's thread, sets the two reads against each other only once the cache has kept the result and the caller has it",
      () =>
        Effect.gen(function*() {
          const score = { ...scoreReturningAt(), levels: { strict: 1 } }
          const { engine, origin } = yield* engineBeside(atStrict, { score, earlyReadMemory: true })
          let comparedAt: number | undefined
          let keptAt: number | undefined
          const fetcher = yield* rememberingOver(
            engine,
            score,
            (content) =>
              Content.Content.of({
                ...content,
                readCoverage: (asked) =>
                  Effect.andThen(Effect.sync(() => (comparedAt = performance.now())), content.readCoverage(asked))
              }),
            // A cache whose keeping of the result, which the Fetch waits for, takes 200 ms more.
            (kept) => ({
              through: (fetchRequest, fetch, live) =>
                kept.through(fetchRequest, fetch, live).pipe(
                  Effect.tap(() => Effect.sleep("200 millis")),
                  Effect.tap(() => Effect.sync(() => (keptAt = performance.now())))
                )
            })
          )
          const result = yield* fetcher.fetch(yield* request({ url: `${origin}/complete` }))
          const returnedAt = performance.now()
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          assert.strictEqual((yield* earlyReadsLearned(engine, origin))?.known, 1)
          assert.isAbove(returnedAt, keptAt ?? Number.POSITIVE_INFINITY)
          assert.isAbove(comparedAt ?? Number.NEGATIVE_INFINITY, returnedAt)
        }),
      60_000 * timeScale
    )

    it.effect(
      "with memory, teaches nothing of a page scored before its Site was reset, though the reset came as its result was rendered",
      () =>
        Effect.gen(function*() {
          const score = { ...scoreReturningAt(), levels: { strict: 1 } }
          const { engine, origin } = yield* engineBeside(atStrict, { score, earlyReadMemory: true })
          const playbooks = yield* Playbooks.pipe(Effect.provide(engine))
          // The Site reset once, as the first browser's read's result begins to render, after its page was scored.
          let reset = false
          const fetcher = yield* rememberingOver(engine, score, (content) =>
            Content.Content.of({
              ...content,
              inspect: (source, options) =>
                Effect.map(content.inspect(source, options), (inspected) =>
                  options.mode === "http" ? inspected : {
                    ...inspected,
                    render: (formatOptions, drawing) =>
                      Effect.andThen(
                        Effect.suspend(() => {
                          if (reset) return Effect.void
                          reset = true
                          return Effect.ignore(playbooks.reset(siteOf(origin)))
                        }),
                        inspected.render(formatOptions, drawing)
                      )
                  })
            }))
          const fetchOnce = fetchLogged(origin, "/complete").pipe(Effect.provideService(Fetcher.Fetcher, fetcher))
          const { result } = yield* fetchOnce
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict, reset], ["headless", "ok", true])
          // The next page, scored after the reset, is the only one the Site learns of.
          yield* fetchOnce
          assert.deepStrictEqual(yield* earlyReadsLearned(engine, origin), {
            scored: 1,
            known: 1,
            held: 1,
            coverage: { mean: 1, lowest: 1 }
          })
          yield* Effect.sleep("500 millis")
          assert.strictEqual((yield* playbooks.earlyReads(siteOf(origin)))?.scored, 1)
        }),
      60_000 * timeScale
    )

    it.effect(
      "with memory models, decides a page by what its Site learned after its request began and before its body ended",
      () =>
        Effect.gen(function*() {
          // The level's own threshold returns nothing; the body-end model with memory returns every page it decides.
          const score = {
            ...scoreReturningAt(),
            levels: { strict: 1 },
            memory: { inputs: [], bodyEnd: { trees: [leafOf(0.5)], levels: { strict: 0 } } }
          }
          const site = yield* completeSite
          const engine = yield* Layer.build(
            engineLayer({ echoEndpoint: `${site.origin}/trace`, completeReadScore: score, earlyReadMemory: true })
          )
          // The first page's reads are set against each other only once the second page's request has reached the site.
          const compared = yield* Deferred.make<void>()
          let comparisons = 0
          const fetcher = yield* rememberingOver(engine, score, (content) =>
            Content.Content.of({
              ...content,
              readCoverage: (asked) =>
                Effect.andThen(
                  comparisons++ === 0 ? Deferred.await(compared) : Effect.void,
                  content.readCoverage(asked)
                )
            }))
          const fetchOf = (path: string) =>
            fetchLogged(site.origin, path).pipe(Effect.provideService(Fetcher.Fetcher, fetcher))
          const first = yield* fetchOf("/complete")
          assert.deepStrictEqual([first.result.meta.mode, first.read?.["why"]], ["headless", "notConfident"])
          const second = yield* Effect.forkChild(fetchOf("/held-article"))
          yield* Effect.promise(() => site.articleAsked)
          yield* Deferred.succeed(compared, undefined)
          assert.strictEqual((yield* earlyReadsLearned(engine, site.origin))?.known, 1)
          site.releaseArticle()
          const { read, result } = yield* Fiber.join(second)
          assert.deepStrictEqual([result.meta.mode, read?.["returnedAt"]], ["http", "bodyEnd"])
          assert.include(result.data.markdown ?? "", "old stone bridges")
        }),
      60_000 * timeScale
    )

    it.effect(
      "with memory, sets the same Markdown of the browser's read against the early read whether the Formats hold Markdown or not",
      () =>
        Effect.gen(function*() {
          const score = { ...scoreReturningAt(), levels: { strict: 1 } }
          const { engine, origin } = yield* engineBeside(atStrict, { score, earlyReadMemory: true })
          const compared: Array<string> = []
          const fetcher = yield* rememberingOver(engine, score, (content) =>
            Content.Content.of({
              ...content,
              readCoverage: (asked) =>
                Effect.andThen(Effect.sync(() => compared.push(asked.browser)), content.readCoverage(asked))
            }))
          const playbooks = yield* Playbooks.pipe(Effect.provide(engine))
          for (const [formats, pages] of [[["markdown"], 1], [["text"], 2]] as const) {
            const { result } = yield* fetchLogged(origin, "/event", { formats }).pipe(
              Effect.provideService(Fetcher.Fetcher, fetcher)
            )
            assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
            // The returned Markdown leaves out what the stylesheet hides, as the browser drew the page.
            if (result.data.markdown !== undefined) assert.notInclude(result.data.markdown, "Sold out")
            let held = yield* playbooks.earlyReads(siteOf(origin))
            for (let tries = 0; (held?.known ?? 0) < pages && tries < 100; tries++) {
              yield* Effect.sleep("50 millis")
              held = yield* playbooks.earlyReads(siteOf(origin))
            }
            assert.strictEqual(held?.known, pages)
          }
          // The Markdown learned from is the same for both requests, whatever the returned one holds.
          assert.strictEqual(compared.length, 2)
          assert.strictEqual(compared[0], compared[1])
        }),
      60_000 * timeScale
    )

    it.effect(
      "with memory, teaches the Site the coverage of a page whose Formats hold no Markdown, and returns none",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(atStrict, {
            score: { ...scoreReturningAt(), levels: { strict: 1 } },
            earlyReadMemory: true
          })
          const { result } = yield* fetchLogged(origin, "/complete", { formats: ["text"] }).pipe(
            Effect.provide(engine)
          )
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          assert.isUndefined(result.data.markdown)
          assert.include(result.data.text ?? "", "old stone bridges")
          assert.deepStrictEqual(yield* earlyReadsLearned(engine, origin), {
            scored: 1,
            known: 1,
            held: 1,
            coverage: { mean: 1, lowest: 1 }
          })
        }),
      60_000 * timeScale
    )

    it.effect(
      "with memory, gives the second look with memory the body-end model with memory's score as the document's",
      () =>
        Effect.gen(function*() {
          // The body-end model gives every page 0.5 and the body-end model with memory 2, neither returning it at the
          // body's end; the second look with memory returns a page whose document's score is over 1, which only the
          // body-end model with memory's is.
          const score: CompleteReadScore = {
            ...scoreReturningAt(),
            levels: { strict: 1 },
            memory: {
              inputs: ["doc_score"],
              bodyEnd: { trees: [leafOf(2)], levels: { strict: 3 } },
              secondLook: {
                trees: [{
                  feature: [0],
                  threshold: [1],
                  defaultLeft: [1],
                  missing: [0],
                  left: [-1],
                  right: [-2],
                  leaf: [-1, 1]
                }],
                levels: { strict: 0 }
              }
            }
          }
          const { engine, origin } = yield* engineBeside(
            { at: "bodyEndAndHalfSecond", level: "strict" },
            { score, earlyReadMemory: true }
          )
          yield* fetchLogged(origin, "/complete").pipe(Effect.provide(engine))
          assert.strictEqual((yield* earlyReadsLearned(engine, origin))?.known, 1)
          const { read, result } = yield* fetchLogged(origin, "/complete").pipe(Effect.provide(engine))
          assert.deepStrictEqual([result.meta.mode, read?.["returnedAt"]], ["http", "secondLook"])
        }),
      60_000 * timeScale
    )

    it.effect(
      "at the body's end alone, reads nothing of the page after it, and leaves the page to the browser at once",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const marker = `${directory}/marker`
          // Marks each layout snapshot of the page's DOM the Engine asks for, which only its scheduled reads take.
          const browser = yield* browserReadingThrough(directory, [
            "while (my $message = <STDIN>) {",
            String.raw`  mark("$ARGV[0].snapshot") if $message =~ /"method":"DOMSnapshot\.captureSnapshot"/;`,
            "  print $message;",
            "}"
          ], marker)
          // A score that returns the DOM's read at 1,000 ms, and the document's at no level.
          const score = { ...scoreReturningAt("1000"), levels: { strict: 1 } }
          const atBodyEnd = yield* engineBeside(atStrict, { browser, score })
          const { read, result, returned } = yield* fetchLogged(atBodyEnd.origin, "/short").pipe(
            Effect.provide(atBodyEnd.engine)
          )
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          // The browser's read, which holds the article the page's script wrote beside the served paragraph.
          assert.isAbove(
            result.data.markdown?.split("old stone bridges").length ?? 0,
            paragraph.split("old stone bridges").length
          )
          assert.deepStrictEqual([read?.["complete"], read?.["why"]], [false, "notConfident"])
          assert.isUndefined(returned)
          // Decided at the body's end, before the first DOM read the three moments would wait for, with no snapshot.
          assert.isBelow(Number(read?.["decidedAfterMs"]) - Number(read?.["bodyEndedAfterMs"]), 1_000 * timeScale)
          assert.isFalse(yield* fileSystem.exists(`${marker}.snapshot`))
          // The three moments, through the same browser, read the page's DOM and return it at 1,000 ms.
          const atMoments = yield* engineBeside(true, { browser, score })
          const moments = yield* fetchLogged(atMoments.origin, "/short").pipe(Effect.provide(atMoments.engine))
          assert.deepStrictEqual([moments.read?.["complete"], moments.read?.["returnedAt"]], [true, 1_000])
          assert.isTrue(yield* fileSystem.exists(`${marker}.snapshot`))
        }),
      60_000 * timeScale
    )

    it.effect(
      "at the body's end alone, stops watching the page once it has decided, while the page loads on",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const marker = `${directory}/marker`
          // Marks the Engine's setting of the page's Network buffers back to none once its document's stream has set
          // them, which the close of what watches the page for the decision does.
          const browser = yield* browserReadingThrough(directory, [
            "my $streaming = 0;",
            "while (my $message = <STDIN>) {",
            String
              .raw`  $streaming = 1 if $message =~ /"method":"Network\.enable"/ && $message =~ /"maxTotalBufferSize":100000000/;`,
            String
              .raw`  mark("$ARGV[0].unset") if $streaming && $message =~ /"method":"Network\.enable"/ && $message =~ /"maxTotalBufferSize":0[,}]/;`,
            "  print $message;",
            "}"
          ], marker)
          const { engine, origin, pictureEnded } = yield* engineBeside(atStrict, {
            browser,
            score: { ...scoreReturningAt(), levels: { strict: 1 } }
          })
          const fetching = yield* Effect.forkChild(fetchLogged(origin, "/complete").pipe(Effect.provide(engine)))
          // Whether the picture the site holds, and so the page's load, had ended once the buffers were set back.
          let endedAsUnset: boolean | undefined
          while (endedAsUnset === undefined && fetching.pollUnsafe() === undefined) {
            if (yield* fileSystem.exists(`${marker}.unset`)) endedAsUnset = pictureEnded()
            else yield* Effect.sleep("20 millis")
          }
          const { read, result } = yield* Fiber.join(fetching)
          assert.deepStrictEqual([result.meta.mode, read?.["complete"], read?.["why"]], [
            "headless",
            false,
            "notConfident"
          ])
          assert.isFalse(endedAsUnset)
        }),
      60_000 * timeScale
    )

    it.effect(
      "at the body's end alone, scores no read whose Formats pass the bound only with the text its main content left out",
      () =>
        Effect.gen(function*() {
          // With memory, which learns only of a read that was scored.
          const { engine, origin } = yield* engineBeside(atStrict, {
            score: { ...scoreReturningAt(), levels: { strict: 0 } },
            earlyReadMemory: true
          })
          // The Formats the read at the body's end is rendered in, as the Engine reads the served document, with no
          // padding and then with the left-out text: the padding is sized so that the first is under the bound a
          // result's Formats have and the second over it.
          const formats = ["markdown", "rawHtml", "metadata", "text"] as const
          const lengths = yield* Effect.gen(function*() {
            const content = yield* Content.Content
            const source = { html: paddedProduct(0), url: `${origin}${paddedPath(0)}` }
            const inspected = yield* content.inspect(source, { mode: "http" })
            const { rendered } = yield* inspected.render({ formats: [...formats], fullPage: false }, {
              _tag: "NoBrowser"
            })
            const { markdown, metadata } = rendered
            if (markdown === undefined || metadata === undefined) return yield* Effect.die("no Markdown")
            const measured = yield* content.measureRead(source, { ...rendered, markdown, metadata })
            return { rendered: formatsLengthOf(rendered), withLeftOut: formatsLengthOf(measured.rendered) }
          }).pipe(Effect.provide(Content.layer))
          const leftOut = lengths.withLeftOut - lengths.rendered
          assert.isAbove(leftOut, 100)
          const pad = maxFormatsLength - lengths.rendered - Math.ceil(leftOut / 2)
          const { read, result } = yield* fetchLogged(origin, paddedPath(pad), { formats: ["markdown", "rawHtml"] })
            .pipe(Effect.provide(engine))
          // Left at once, though the score would return it: its inputs are never read.
          assert.deepStrictEqual([read?.["complete"], read?.["why"]], [false, "tooLong"])
          // The browser's read, whose DOM the page's script has taken the comment out of.
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          // Never scored, so its Site learns nothing of it.
          yield* Effect.sleep("500 millis")
          const playbooks = yield* Playbooks.pipe(Effect.provide(engine))
          assert.isUndefined(yield* playbooks.earlyReads(siteOf(origin)))
        }),
      60_000 * timeScale
    )

    it.effect(
      "with a second look, disables the page's metrics as the browser's read comes first, before the decision ends, and gives that read at once",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const marker = `${directory}/marker`
          // Each written before its command is passed on, so before the browser answers it: the id of the probe at
          // 500 ms, the third `Performance.getMetrics`; and the disabling's id, with when it was sent, in
          // milliseconds since the epoch.
          const put = String
            .raw`sub put { open(my $file, '>', "$_[0].new"); print $file $_[1]; close($file); rename("$_[0].new", $_[0]); }`
          const browser = yield* browserReadingThrough(
            directory,
            [
              "use Time::HiRes;",
              put,
              "my $probes = 0;",
              "while (my $message = <STDIN>) {",
              String.raw`  my ($id) = $message =~ /"id":(\d+)/;`,
              String
                .raw`  put("$ARGV[0].probe", $id) if $message =~ /"method":"Performance\.getMetrics"/ && ++$probes == 3;`,
              String
                .raw`  put("$ARGV[0].disable", sprintf("%d %.0f", $id, Time::HiRes::time() * 1000)) if $message =~ /"method":"Performance\.disable"/;`,
              "  print $message;",
              "}"
            ],
            marker,
            undefined,
            // The probe's answer, held, so that the second look's decision waits for it, until the disabling has been
            // sent, which marks it sent while the decision waited; the disabling's answer never passed on.
            [
              "sub got { open(my $file, '<', $_[0]); my $line = <$file>; close($file); return $line; }",
              "my ($probe, $disable, $held, $released);",
              "while (my $message = <STDIN>) {",
              String.raw`  $probe = got("$ARGV[0].probe") if !defined $probe && -e "$ARGV[0].probe";`,
              String
                .raw`  ($disable) = split(/ /, got("$ARGV[0].disable")) if !defined $disable && -e "$ARGV[0].disable";`,
              "  if (defined $held && defined $disable && !$released) {",
              "    $released = 1;",
              String.raw`    mark("$ARGV[0].disabled-while-held");`,
              "    print $held;",
              "  }",
              String.raw`  if (defined $probe && !defined $held && $message =~ /^\{"id":\Q$probe\E,"result":/) {`,
              "    $held = $message;",
              String.raw`    mark("$ARGV[0].held");`,
              "    next;",
              "  }",
              String.raw`  next if defined $disable && $message =~ /^\{"id":\Q$disable\E,/;`,
              "  print $message;",
              "}"
            ]
          )
          // The page's picture, and with it the page's load and the browser's read, held until the probe's answer is:
          // the browser's read comes first while the second look, which would return the page, waits for its probe.
          const { engine, origin, releasePicture } = yield* engineBeside(lookingAgain, {
            browser,
            score: scoreLookingAgain(1, 0)
          })
          yield* Effect.forkScoped(Effect.gen(function*() {
            while (!(yield* fileSystem.exists(`${marker}.held`))) yield* Effect.sleep("5 millis")
            releasePicture()
          }))
          const { result } = yield* fetchLogged(origin, "/released").pipe(Effect.provide(engine))
          const answeredAt = Date.now()
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          assert.isTrue(yield* fileSystem.exists(`${marker}.disabled-while-held`))
          // Given without waiting for the browser's answer to the disabling, which never comes: well within the five
          // seconds the Engine would wait for it.
          const disabledAt = Number((yield* fileSystem.readFileString(`${marker}.disable`)).split(" ")[1])
          assert.isBelow(answeredAt - disabledAt, 2_500)
        }),
      60_000 * timeScale
    )

    it.effect(
      "with a second look, reads no HTML of the page while the browser reads the frame that fills it",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const marker = `${directory}/marker`
          // The browser's read of the page begins about half a second after the Engine has the body, as late as the
          // second look's read of 500 ms: the Engine's body is held instead until the browser's read of the frame is,
          // so that the second look's moment falls within that read, as on a page whose body reaches the Engine late.
          // The page's document is not streamed, so that the Engine reads its body by `Network.getResponseBody` once
          // its load has ended. Written before its command is passed on: that read's id, and the id of the first
          // owner the browser's read of the filling frame asks for; marked, the disabling of the page's metrics,
          // which the second look's decision sends once it has passed its read of 500 ms, and any read of the page's
          // DOM sent while the owner's answer is held: the frame's read sends its commands one after another, so that
          // one can only be the second look's.
          const put = String
            .raw`sub put { open(my $file, '>', "$_[0].new"); print $file $_[1]; close($file); rename("$_[0].new", $_[0]); }`
          const browser = yield* browserReadingThrough(
            directory,
            [
              put,
              "while (my $message = <STDIN>) {",
              String.raw`  my ($id) = $message =~ /"id":(\d+)/;`,
              String
                .raw`  $message =~ s/"method":"Network\.streamResourceContent"/"method":"Network.streamResourceContentRefused"/;`,
              String
                .raw`  put("$ARGV[0].body", $id) if !-e "$ARGV[0].body" && $message =~ /"method":"Network\.getResponseBody"/;`,
              String
                .raw`  mark("$ARGV[0].overlap") if -e "$ARGV[0].held" && !-e "$ARGV[0].released" && $message =~ /"method":"DOM\./;`,
              String
                .raw`  put("$ARGV[0].owner", $id) if !-e "$ARGV[0].owner" && $message =~ /"method":"DOM\.getFrameOwner"/;`,
              String.raw`  mark("$ARGV[0].disable") if $message =~ /"method":"Performance\.disable"/;`,
              "  print $message;",
              "}"
            ],
            marker,
            undefined,
            // The body's answer held until the owner's is; the owner's held, unless the decision has passed its read of
            // 500 ms already, until it has.
            [
              "sub got { open(my $file, '<', $_[0]); my $line = <$file>; close($file); return $line; }",
              "my ($body, $owner, $heldBody, $heldOwner);",
              "while (my $message = <STDIN>) {",
              String.raw`  $body = got("$ARGV[0].body") if !defined $body && -e "$ARGV[0].body";`,
              String.raw`  $owner = got("$ARGV[0].owner") if !defined $owner && -e "$ARGV[0].owner";`,
              String.raw`  if (defined $heldOwner && -e "$ARGV[0].disable") {`,
              String.raw`    mark("$ARGV[0].released");`,
              "    print $heldOwner;",
              "    undef $heldOwner;",
              "  }",
              String
                .raw`  if (defined $body && !defined $heldBody && !-e "$ARGV[0].held" && $message =~ /^\{"id":\Q$body\E,/) {`,
              "    $heldBody = $message;",
              "    next;",
              "  }",
              String
                .raw`  if (defined $owner && !-e "$ARGV[0].held" && !-e "$ARGV[0].disable" && $message =~ /^\{"id":\Q$owner\E,"result":/) {`,
              "    $heldOwner = $message;",
              String.raw`    mark("$ARGV[0].held");`,
              "    print $heldBody if defined $heldBody;",
              "    next;",
              "  }",
              "  print $message;",
              "}"
            ]
          )
          // A score that returns the page neither at the body's end nor at the second look, which reads its HTML.
          const { engine, origin } = yield* engineBeside(lookingAgain, { browser, score: scoreLookingAgain(1, 1) })
          const { read, result } = yield* fetchLogged(origin, "/framed").pipe(Effect.provide(engine))
          // The browser's read of the frame's document.
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          assert.include(result.data.markdown ?? "", "wooden piers")
          assert.deepStrictEqual([read?.["complete"], read?.["why"]], [false, "notConfident"])
          // The frame's read was under way at the second look's moment, which read nothing of the page's DOM beside it.
          assert.isTrue(yield* fileSystem.exists(`${marker}.held`))
          assert.isFalse(yield* fileSystem.exists(`${marker}.overlap`))
        }),
      60_000 * timeScale
    )

    it.effect(
      "with a second look, stops its read of the page's HTML once the browser's read asks for the page's DOM",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const marker = `${directory}/marker`
          // Written before its command is passed on: the id of the second look's read of the page's HTML, the first
          // `DOM.getOuterHTML` after the probe of 500 ms, the third `Performance.getMetrics`; and the disabling, with
          // when it was sent. Marked, any `Performance` command or layout probe after the disabling.
          const put = String
            .raw`sub put { open(my $file, '>', "$_[0].new"); print $file $_[1]; close($file); rename("$_[0].new", $_[0]); }`
          const browser = yield* browserReadingThrough(
            directory,
            [
              "use Time::HiRes;",
              put,
              "my $probes = 0;",
              "while (my $message = <STDIN>) {",
              String.raw`  my ($id) = $message =~ /"id":(\d+)/;`,
              String
                .raw`  mark("$ARGV[0].after-disable") if -e "$ARGV[0].disable" && $message =~ /"method":"(Performance\.|Page\.getLayoutMetrics)/;`,
              String.raw`  $probes++ if $message =~ /"method":"Performance\.getMetrics"/;`,
              String
                .raw`  put("$ARGV[0].html", $id) if $probes >= 3 && !-e "$ARGV[0].html" && $message =~ /"method":"DOM\.getOuterHTML"/;`,
              String
                .raw`  put("$ARGV[0].disable", sprintf("%.0f", Time::HiRes::time() * 1000)) if $message =~ /"method":"Performance\.disable"/;`,
              "  print $message;",
              "}"
            ],
            marker,
            undefined,
            // The answer to the second look's read held for good, with when it was held.
            [
              "use Time::HiRes;",
              put,
              "sub got { open(my $file, '<', $_[0]); my $line = <$file>; close($file); return $line; }",
              "my $html;",
              "while (my $message = <STDIN>) {",
              String.raw`  $html = got("$ARGV[0].html") if !defined $html && -e "$ARGV[0].html";`,
              String.raw`  if (defined $html && $message =~ /^\{"id":\Q$html\E,/) {`,
              String.raw`    put("$ARGV[0].held", sprintf("%.0f", Time::HiRes::time() * 1000));`,
              "    next;",
              "  }",
              "  print $message;",
              "}"
            ]
          )
          // The page's picture, and with it the page's load and the browser's read, held until the second look's read
          // is: the browser's read then asks for the page's DOM while the look's read holds it. The second look's score
          // would return the page from that read.
          const { engine, origin, releasePicture } = yield* engineBeside(lookingAgain, {
            browser,
            score: scoreLookingAgain(1, 0)
          })
          yield* Effect.forkScoped(Effect.gen(function*() {
            while (!(yield* fileSystem.exists(`${marker}.held`))) yield* Effect.sleep("5 millis")
            releasePicture()
          }))
          const { read, result } = yield* fetchLogged(origin, "/released").pipe(Effect.provide(engine))
          const answeredAt = Date.now()
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          assert.deepStrictEqual([read?.["complete"], read?.["why"]], [false, "notConfident"])
          // The browser's read, without the look's answer, which never comes: well within the five seconds the look
          // would wait for it.
          const heldAt = Number(yield* fileSystem.readFileString(`${marker}.held`))
          assert.isBelow(answeredAt - heldAt, 2_500)
          // The look, stopped, still disables the page's metrics, and probes nothing after.
          assert.isTrue(yield* fileSystem.exists(`${marker}.disable`))
          assert.isFalse(yield* fileSystem.exists(`${marker}.after-disable`))
        }),
      60_000 * timeScale
    )

    it.effect(
      "with a second look, returns the document's read at it when the body's end did not and its score is reached",
      () =>
        Effect.gen(function*() {
          const { engine, origin, pictureEnded } = yield* engineBeside(lookingAgain, { score: scoreLookingAgain(1, 0) })
          const { read, result, returned } = yield* fetchLogged(origin, "/complete").pipe(Effect.provide(engine))
          // Returned while the page still loads the picture the site holds, so before the browser's read.
          assert.isFalse(pictureEnded())
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict, result.meta.attempts], ["http", "ok", 1])
          assert.include(result.data.markdown ?? "", "old stone bridges")
          assert.deepStrictEqual([read?.["complete"], read?.["returnedAt"]], [true, "secondLook"])
          assert.isDefined(returned)
          // Decided once the probe and the read of the page's HTML at 500 ms after the body's end were in.
          assert.isAtLeast(Number(read?.["decidedAfterMs"]) - Number(read?.["bodyEndedAfterMs"]), 500)
        }),
      60_000 * timeScale
    )

    it.effect(
      "with a second look, returns the document's read at it when the body's end leaves the page to it only after 500 ms",
      () =>
        Effect.gen(function*() {
          const { read, result } = yield* bodyEndDecidedLate
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["http", "ok"])
          assert.deepStrictEqual([read?.["complete"], read?.["returnedAt"]], [true, "secondLook"])
          // Decided once the body's end had, past the hold on its last input.
          assert.isAtLeast(Number(read?.["decidedAfterMs"]) - Number(read?.["bodyEndedAfterMs"]), 2_000)
        }),
      60_000 * timeScale
    )

    it.effect(
      "with a second look, decides on its read of the page's HTML at 500 ms, never on one after a later body-end decision",
      () =>
        Effect.gen(function*() {
          const { bodyEndInputsAt, htmlReadsSentAt, read } = yield* bodyEndDecidedLate
          // Returned by a score that only the page's HTML as it stood at 500 ms reaches: not its served document,
          // nor its HTML once it had grown again, before the body-end decision ended.
          assert.deepStrictEqual([read?.["complete"], read?.["returnedAt"]], [true, "secondLook"])
          // The one read of the page's HTML after the body's end, the second look's, sent before the body-end decision
          // had its last input, two seconds after it began: none was read as that decision left the page to the
          // second look, or after.
          assert.lengthOf(htmlReadsSentAt, 1)
          assert.isBelow(htmlReadsSentAt[0] ?? Number.POSITIVE_INFINITY, bodyEndInputsAt ?? 0)
        }),
      60_000 * timeScale
    )

    it.effect(
      "with a second look, leaves a page its score does not return to the browser, with no layout snapshot",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const marker = `${directory}/marker`
          // Marks the page's metrics enabled, read and disabled, and each layout snapshot, which only the scheduled
          // reads take.
          const browser = yield* browserReadingThrough(directory, [
            "while (my $message = <STDIN>) {",
            String.raw`  mark("$ARGV[0].enable") if $message =~ /"method":"Performance\.enable"/;`,
            String.raw`  mark("$ARGV[0].metrics") if $message =~ /"method":"Performance\.getMetrics"/;`,
            String.raw`  mark("$ARGV[0].disable") if $message =~ /"method":"Performance\.disable"/;`,
            String.raw`  mark("$ARGV[0].snapshot") if $message =~ /"method":"DOMSnapshot\.captureSnapshot"/;`,
            "  print $message;",
            "}"
          ], marker)
          const { engine, origin } = yield* engineBeside(lookingAgain, { browser, score: scoreLookingAgain(1, 1) })
          const { read, result, returned } = yield* fetchLogged(origin, "/short").pipe(Effect.provide(engine))
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          // The browser's read, which holds the article the page's script wrote beside the served paragraph.
          assert.isAbove(
            result.data.markdown?.split("old stone bridges").length ?? 0,
            paragraph.split("old stone bridges").length
          )
          assert.deepStrictEqual([read?.["complete"], read?.["why"]], [false, "notConfident"])
          assert.isUndefined(returned)
          assert.isAtLeast(Number(read?.["decidedAfterMs"]) - Number(read?.["bodyEndedAfterMs"]), 500)
          assert.isTrue(yield* fileSystem.exists(`${marker}.enable`))
          assert.isTrue(yield* fileSystem.exists(`${marker}.metrics`))
          // Left to the browser, the page no longer has its metrics counted.
          assert.isTrue(yield* fileSystem.exists(`${marker}.disable`))
          assert.isFalse(yield* fileSystem.exists(`${marker}.snapshot`))
        }),
      60_000 * timeScale
    )

    it.effect(
      "with a second look, probes nothing after the body's end has returned the page",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const marker = `${directory}/marker`
          // Marks the page's metrics enabled, as the body ends, and each of the second look's probes of them, at 100,
          // 250 and 500 ms after the body's end, by their count.
          const browser = yield* browserReadingThrough(directory, [
            "my $probes = 0;",
            "while (my $message = <STDIN>) {",
            String.raw`  mark("$ARGV[0].enable") if $message =~ /"method":"Performance\.enable"/;`,
            String.raw`  mark("$ARGV[0].probe" . ++$probes) if $message =~ /"method":"Performance\.getMetrics"/;`,
            "  print $message;",
            "}"
          ], marker)
          const { engine, origin } = yield* engineBeside(lookingAgain, { browser, score: scoreLookingAgain(0, 0) })
          const { read, result } = yield* fetchLogged(origin, "/complete").pipe(Effect.provide(engine))
          assert.deepStrictEqual([result.meta.mode, read?.["returnedAt"]], ["http", "bodyEnd"])
          // Past the moment of the second look's last probe.
          yield* Effect.sleep("1 second")
          assert.isTrue(yield* fileSystem.exists(`${marker}.enable`))
          // A probe goes out only at a moment that came before the page was returned: none, unless the body-end
          // decision itself took 100 ms or more.
          const decidedMs = Number(read?.["decidedAfterMs"]) - Number(read?.["bodyEndedAfterMs"])
          const probes = (yield* fileSystem.readDirectory(directory)).filter((name) => name.startsWith("marker.probe"))
          assert.isAtMost(probes.length, [100, 250, 500].filter((moment) => moment <= decidedMs).length)
        }),
      60_000 * timeScale
    )

    it.effect(
      "returns the DOM's read at 1,000 ms when the score is confident there, nothing is pending and it is longer",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(true, { score: scoreReturningAt("1000") })
          const { read, result, returned } = yield* fetchLogged(origin, "/short").pipe(Effect.provide(engine))
          // In the attempt's Mode, since the page's script built what was read.
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict, result.meta.attempts], [
            "headless",
            "ok",
            1
          ])
          // The text the page's script wrote, which the document's read did not hold.
          assert.include(result.data.markdown ?? "", "old stone bridges")
          assert.deepStrictEqual([read?.["complete"], read?.["returnedAt"]], [true, 1_000])
          assert.isDefined(returned)
          assert.isBelow(result.meta.timingsMs.total, brieflyHeldMs + 1_000 * timeScale)
        }),
      60_000 * timeScale
    )

    it.effect(
      "warns of no frame on a DOM's read it returns, leaving out the fallback a browser that ran the scripts hides",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(true, { score: scoreReturningAt("1000") })
          for (const path of ["/canvas-shell", "/noscript-shell"]) {
            const { read, result, returned } = yield* fetchLogged(origin, path).pipe(Effect.provide(engine))
            // The DOM's read, returned at 1,000 ms in the attempt's Mode, which is the case this holds.
            assert.deepStrictEqual([result.meta.mode, result.meta.verdict, read?.["returnedAt"]], [
              "headless",
              "ok",
              1_000
            ], path)
            assert.isDefined(returned, path)
            assert.include(result.data.markdown ?? "", "Dashboard ready", path)
            assert.deepStrictEqual(result.meta.warnings, ["frameOnly"], path)
          }
        }),
      60_000 * timeScale
    )

    it.effect(
      "gives the DOM's HTML as the raw HTML of a DOM's read it returns, as a headless read gives it",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(true, { score: scoreReturningAt("1000") })
          const { read, result, returned } = yield* fetchLogged(origin, "/short", { formats: ["markdown", "rawHtml"] })
            .pipe(Effect.provide(engine))
          assert.deepStrictEqual([result.meta.mode, read?.["returnedAt"]], ["headless", 1_000])
          assert.isDefined(returned)
          // The DOM's read, which holds the text the page's script wrote, in its Markdown and its raw HTML alike.
          assert.include(result.data.markdown ?? "", "old stone bridges")
          assert.include(result.data.rawHtml ?? "", `<div id="app"><article>`)
        }),
      60_000 * timeScale
    )

    it.effect(
      "returns the browser's read of a page whose script moved it within its document, its links leading from there",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(true, { score: scoreReturningAt("1000", "2000") })
          const { read, result, returned } = yield* fetchLogged(origin, "/landing", { formats: ["markdown", "links"] })
            .pipe(Effect.provide(engine))
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          assert.include(result.data.links ?? [], `${origin}/products/42/details`)
          assert.notInclude(result.data.links ?? [], `${origin}/details`)
          assert.deepStrictEqual([read?.["complete"], read?.["why"]], [false, "replaced"])
          assert.isUndefined(returned)
        }),
      60_000 * timeScale
    )

    it.effect(
      "returns no DOM's read while a fetch of the page's is pending",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(true, { score: scoreReturningAt("1000", "2000") })
          const { read, result, returned } = yield* fetchLogged(origin, "/fetching").pipe(Effect.provide(engine))
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          assert.include(result.data.markdown ?? "", "old stone bridges")
          assert.notStrictEqual(read?.["complete"], true)
          assert.isUndefined(returned)
        }),
      60_000 * timeScale
    )

    it.effect(
      "returns no DOM's read at a moment whose layout snapshot's answer is longer than the Fetcher reads",
      () =>
        Effect.gen(function*() {
          const score = scoreReturningAt("1000")
          const { engine, origin } = yield* engineBeside(true, { score })
          // The page is returned at 1,000 ms by the Engine's own Fetcher, whose snapshots may be 256 MiB long.
          const unbounded = yield* fetchLogged(origin, "/listed").pipe(Effect.provide(engine))
          assert.deepStrictEqual([unbounded.read?.["complete"], unbounded.read?.["returnedAt"]], [true, 1_000])
          // By one whose snapshots may be 64 KiB long, less than the page's, it is returned at no moment.
          const bounded = yield* fetcherOver(engine, {
            completeReadsInAuto: true,
            completeReadScore: yield* checkScore(score, "score"),
            maxSnapshotAnswerBytes: Connection.MessageBytes.make(64 * 1024)
          })
          const { read, result, returned } = yield* fetchLogged(origin, "/listed").pipe(
            Effect.provideService(Fetcher.Fetcher, bounded)
          )
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          assert.include(result.data.markdown ?? "", "old stone bridges")
          assert.deepStrictEqual([read?.["complete"], read?.["why"]], [false, "notConfident"])
          assert.isUndefined(returned)
        }),
      60_000 * timeScale
    )

    it.effect(
      "returns no DOM's read while a fetch the page started before the read is pending, its body read after its load",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          // The browser cannot stream the page's document, so the Engine reads its body once its load has ended, and
          // has it 600 ms after the browser's report of that end: the DOM's read at 1,000 ms comes about 1,600 ms
          // after it, as the page's requests are timed, after the page's fetch at about 1,300 ms, which the gate at
          // 1,000 ms leaves out.
          const browser = yield* browserReadingThrough(directory, [
            "my $delayed = 0;",
            "while (my $message = <STDIN>) {",
            String
              .raw`  $message =~ s/"method":"Network\.streamResourceContent"/"method":"Network.streamResourceContentRefused"/;`,
            String.raw`  if (!$delayed && $message =~ /"method":"Network\.getResponseBody"/) {`,
            "    $delayed = 1;",
            "    select(undef, undef, undef, 0.6);",
            "  }",
            "  print $message;",
            "}"
          ], `${directory}/marker`)
          const { engine, origin } = yield* engineBeside(true, { browser, score: scoreReturningAt("1000") })
          const { read, result, returned } = yield* fetchLogged(origin, "/fetching-later").pipe(Effect.provide(engine))
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          assert.include(result.data.markdown ?? "", "old stone bridges")
          assert.deepStrictEqual([read?.["complete"], read?.["why"]], [false, "pending"])
          assert.isUndefined(returned)
        }),
      60_000 * timeScale
    )

    it.effect(
      "returns no DOM's read when a fetch the page started after the read is pending as the read would be returned",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const marker = `${directory}/marker`
          // The check that the page still shows its document, which the Engine asks once a read is to be returned,
          // after the 1,000 ms read's layout snapshot, the fourth, waits until the page has sent its fetch, at about
          // 1,300 ms, for at most 900 ms: the fetch starts after the read was decided on and before it is served.
          const browser = yield* browserReadingThrough(
            directory,
            [
              "my $snapshots = 0;",
              "my $held = 0;",
              "while (my $message = <STDIN>) {",
              String.raw`  $snapshots++ if $message =~ /"method":"DOMSnapshot\.captureSnapshot"/;`,
              String.raw`  if (!$held && $snapshots >= 4 && $message =~ /"method":"Page\.getFrameTree"/) {`,
              "    $held = 1;",
              "    for (1 .. 90) { last if -e \"$ARGV[0].fetched\"; select(undef, undef, undef, 0.01); }",
              "  }",
              "  print $message;",
              "}"
            ],
            marker,
            undefined,
            [
              "while (my $message = <STDIN>) {",
              String
                .raw`  mark("$ARGV[0].fetched") if $message =~ /"method":"Network\.requestWillBeSent"/ && $message =~ /\/held-data"/;`,
              "  print $message;",
              "}"
            ]
          )
          const { engine, origin } = yield* engineBeside(true, { browser, score: scoreReturningAt("1000") })
          const { read, result, returned } = yield* fetchLogged(origin, "/fetching-later").pipe(Effect.provide(engine))
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          assert.include(result.data.markdown ?? "", "old stone bridges")
          assert.deepStrictEqual([read?.["complete"], read?.["why"]], [false, "pending"])
          assert.isUndefined(returned)
          assert.isTrue(yield* fileSystem.exists(`${marker}.fetched`))
        }),
      60_000 * timeScale
    )

    it.effect(
      "reads the score's inputs of a large page's text off the Engine's thread, in a Content worker",
      () =>
        Effect.gen(function*() {
          const { engine, origin, releasePicture } = yield* engineBeside(true, { score: scoreReturningAt() })
          // Every span the Fetch starts, Content's reads among them, each of which records where it ran.
          const spans: Array<Tracer.Span> = []
          const tracer = Tracer.make({
            span(options) {
              const span = Tracer.nativeTracer.span(options)
              spans.push(span)
              return span
            }
          })
          // The page's load event waits for the decision, which on a 4 MB page under load can come after a fixed hold.
          const { read, result } = yield* fetchLogged(origin, "/catalog", {}, releasedOnDecision(releasePicture)).pipe(
            Effect.provide(engine),
            Effect.provideService(Tracer.Tracer, tracer)
          )
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          // Scored at every moment, the served document's inputs read of its 4 MB of markup and Markdown.
          assert.deepStrictEqual([read?.["complete"], read?.["why"]], [false, "notConfident"])
          // Where the work ran, which no load on the machine changes, rather than how late a timer ran: the
          // document's inputs and those of the DOM's reads at 1,000 and 2,000 ms, each read once, each in a worker.
          // A read made on the Engine's thread, through Content or around it, changes this list.
          const inputs = spans.filter((span) => span.name.startsWith("Content.read") && span.name.endsWith("Inputs"))
          assert.deepStrictEqual(inputs.map((span) => [span.name, span.attributes.get("content.ranIn")]), [
            ["Content.readDocumentInputs", "worker"],
            ["Content.readMarkInputs", "worker"],
            ["Content.readMarkInputs", "worker"]
          ])
        }),
      90_000 * timeScale
    )

    it.effect(
      "returns no DOM's read when a fetch the page made during the read was pending in it, though it ended before the read did",
      () =>
        Effect.gen(function*() {
          const { answered, read, result, returned } = yield* fetchingDuringRead(0)
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          assert.deepStrictEqual([read?.["complete"], read?.["why"]], [false, "pending"])
          assert.isUndefined(returned)
          // The read's answer was passed on after the fetch's end, as the order above needs.
          assert.isTrue(answered)
        }),
      90_000 * timeScale
    )

    it.effect(
      "withholds a DOM's read by a quicker event received during it, though the events before it came late",
      () =>
        Effect.gen(function*() {
          // Every event before the read seems 3 s late, the fetch's events during it on time: the clocks set as the
          // reads began would put the read 3 s early on the requests' clock, before the fetch, and let it through the
          // gate, which withholds it here only when it reads them as they stand once the read has ended.
          const { answered, read, result, returned } = yield* fetchingDuringRead(3)
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
          assert.deepStrictEqual([read?.["complete"], read?.["why"]], [false, "pending"])
          assert.isUndefined(returned)
          assert.isTrue(answered)
        }),
      90_000 * timeScale
    )

    it.effect(
      "reads the page in the browser for a named Mode, a wait condition and the whole page, and by default",
      () =>
        Effect.gen(function*() {
          const on = yield* engineBeside(true)
          const named = yield* fetchLogged(on.origin, "/complete", { mode: "headless" }).pipe(Effect.provide(on.engine))
          const waited = yield* fetchLogged(on.origin, "/complete", { waitFor: { type: "time", ms: 100 } }).pipe(
            Effect.provide(on.engine)
          )
          const whole = yield* fetchLogged(on.origin, "/complete", { fullPage: true }).pipe(Effect.provide(on.engine))
          const byDefault = yield* engineBeside(undefined)
          const unset = yield* fetchLogged(byDefault.origin, "/complete").pipe(Effect.provide(byDefault.engine))
          for (const { read, result } of [named, waited, whole, unset]) {
            assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
            assert.include(result.data.markdown ?? "", "old stone bridges")
            assert.isUndefined(read)
          }
        }),
      120_000 * timeScale
    )

    it.effect(
      "reads the page the browser goes on to, not a complete read of a document the page has left",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(true)
          const { result } = yield* fetchLogged(origin, "/moves").pipe(Effect.provide(engine))
          assert.deepStrictEqual([result.data.url, result.meta.verdict], [`${origin}/moved`, "ok"])
          assert.include(result.data.markdown ?? "", "old stone bridges")
        }),
      60_000 * timeScale
    )

    it.effect(
      "reads the page in the browser when the browser refuses to stream its main document",
      () =>
        Effect.gen(function*() {
          const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
          // The Network buffers the stream needs, set to a value the browser refuses.
          const browser = yield* browserReadingThrough(directory, [
            "while (my $message = <STDIN>) {",
            String.raw`  $message =~ s/"maxTotalBufferSize":100000000/"maxTotalBufferSize":"refused"/;`,
            "  print $message;",
            "}"
          ], `${directory}/unused`)
          const { engine, origin } = yield* engineBeside(true, { browser })
          const { notStreamed, read, result } = yield* fetchLogged(origin, "/plain").pipe(Effect.provide(engine))
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict, result.meta.attempts], ["headless", "ok", 1])
          assert.include(result.data.markdown ?? "", "old stone bridges")
          assert.isDefined(notStreamed)
          assert.isUndefined(read)
        }),
      60_000 * timeScale
    )

    it.effect(
      "reads the page's DOM at its fixed moments with the switch on, and never with it off",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const snapshotsTaken = Effect.fnUntraced(function*(completeReadsInAuto: boolean | undefined) {
            const directory = yield* fileSystem.makeTempDirectoryScoped()
            const marker = `${directory}/marker`
            // Each layout snapshot the Engine asks for leaves a file, and is passed on to the browser.
            const browser = yield* browserReadingThrough(directory, [
              "my $count = 0;",
              "while (my $message = <STDIN>) {",
              String
                .raw`  if ($message =~ /"method":"DOMSnapshot\.captureSnapshot"/) { $count++; mark("$ARGV[0].$count"); }`,
              "  print $message;",
              "}"
            ], marker)
            const { engine, origin } = yield* engineBeside(completeReadsInAuto, { browser, score: scoreReturningAt() })
            const { result } = yield* fetchLogged(origin, "/short").pipe(Effect.provide(engine))
            assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headless", "ok"])
            return (yield* fileSystem.readDirectory(directory)).filter((name) => name.startsWith("marker.")).length
          })
          // The page's picture holds its load past the 1,000 ms read: the reads at 0, 250, 500 and 1,000 ms at least.
          assert.isAtLeast(yield* snapshotsTaken(true), 4)
          assert.strictEqual(yield* snapshotsTaken(undefined), 0)
        }),
      120_000 * timeScale
    )

    it.effect(
      "returns a complete read without waiting for the browser to answer the stop of the page's load",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const marker = `${directory}/marker`
          // The stop is never passed to the browser, so that it is never answered.
          const browser = yield* browserReadingThrough(directory, [
            "while (my $message = <STDIN>) {",
            String.raw`  if ($message =~ /"method":"Page\.stopLoading"/) { mark("$ARGV[0].stop"); next; }`,
            "  print $message;",
            "}"
          ], marker)
          const { engine, origin } = yield* engineBeside(true, { browser })
          const { result } = yield* fetchLogged(origin, "/complete").pipe(Effect.provide(engine))
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["http", "ok"])
          assert.isBelow(result.meta.timingsMs.total, heldMs / 2)
          assert.isTrue(yield* fileSystem.exists(`${marker}.stop`))
        }),
      60_000 * timeScale
    )

    it.effect.skipIf(!headedOutOfSight)(
      "reads the page in the browser for an attempt in headed, as for a Site pinned there",
      () =>
        Effect.gen(function*() {
          const { engine, origin } = yield* engineBeside(true, {
            playbooks: { pinnedModes: { "127.0.0.1": "headed" } }
          })
          const { read, result } = yield* fetchLogged(origin, "/plain").pipe(Effect.provide(engine))
          assert.deepStrictEqual([result.meta.mode, result.meta.verdict], ["headed", "ok"])
          assert.isUndefined(read)
        }),
      60_000 * timeScale
    )
  })
})
