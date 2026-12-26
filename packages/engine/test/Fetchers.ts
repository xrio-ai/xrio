// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert } from "@effect/vitest"
import { Content } from "@xrio-ai/content"
import { productBesideItsReviews } from "@xrio-ai/content/test/Pages"
import { type Block, inflatingPdfOf, layOut, pdfOf } from "@xrio-ai/content/test/Pdfs"
import { Browser, Png } from "@xrio-ai/driver"
import { Context, Duration, Effect, FileSystem, Layer, Logger, References, Schema, Scope } from "effect"
import { createServer } from "node:http"
import { FetchRequest, type FetchResponse, maxFormatsLength, Screenshot } from "xrio-contract"
import type { BrowserLimitsSettings } from "../src/BrowserHealth.ts"
import * as Cache from "../src/Cache.ts"
import type { CompleteReadScore } from "../src/CompleteReadScore.ts"
import * as Cost from "../src/Cost.ts"
import { DiagnosticOptions } from "../src/Diagnostic.ts"
import * as Engine from "../src/Engine.ts"
import * as Fetcher from "../src/Fetcher.ts"
import * as Guard from "../src/Guard.ts"
import { type PlaybookSettingsInput } from "../src/Playbook.ts"
import * as Politeness from "../src/Politeness.ts"
import type { SiteLimitsSettings } from "../src/Politeness.ts"
import type { ProxySource, SessionPoolOptions } from "../src/SessionPool.ts"
import * as Storage from "../src/Storage.ts"
import { checkInAFrame, failedPage, page, passingCheckPage } from "./BlockSite.ts"
import { perlProgram } from "./BrowserFilters.ts"
import { libraryBesideWrapper } from "./BuildFolder.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { listen, makeTextSite, type Received } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// What the Fetcher's tests with a browser share: the browser under test, the
// local site that stands in for the web, the Engine built on them, and the
// pages and checks that several of their files use. The tests are split by
// topic among the Fetcher*.integration.test.ts files, because Vitest runs
// the tests of one file one after another and the files side by side: in one
// file, they took most of CI's time. A helper that one file alone uses is in
// that file.

/** The browser to test, usually a build of Xrio Browser. */
export const executablePath = process.env["XRIO_BROWSER_PATH"]

/** A paragraph of prose, long enough to read as a page's main content. */
export const paragraph = "The river runs from the mountains to the sea, past farms, towns and old stone bridges. "
  .repeat(6)

/**
 * A site's menu of twelve links, as the site's own pages have. The Verdict counts
 * the links without following them, so they need no page behind them.
 */
const siteMenu = `<nav>${
  Array.from({ length: 12 }, (_, index) => `<a href="/section-${index}">Section ${index}</a>`).join("")
}</nav>`

/** A page whose script fills it with an article 3 s after it loads, asking for nothing meanwhile. */
const filledLate = page(
  `<script>addEventListener("load", () => setTimeout(() => { document.body.innerHTML = ${
    JSON.stringify(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`)
  } }, 3000))</script>`
)

const challenge = page(
  `<h1>Checking</h1>${checkInAFrame("/diagnostic-check", "location.replace('/diagnostic-final')")}`
)
const selfReplace = "<script>setTimeout(() => location.replace('/diagnostic-final'), 2500)</script>"
// A paragraph the page adds after its load event, before its network has
// been quiet for long enough to count as settled.
const afterLoad =
  "<script>addEventListener('load', () => setTimeout(() => { const p = document.createElement('p'); p.textContent = 'Text added after load'; document.body.append(p) }, 250))</script>"

/**
 * A page exactly `height` CSS pixels tall that writes the size of its
 * viewport, its width without a scroll bar and its device pixel ratio, for a
 * test to compare with its Screenshot.
 */
export const tallPage = (height: number) =>
  page(
    `<div style="height: ${height}px; background: linear-gradient(#fff, #000)"></div><p id="viewport"></p><p>${paragraph}</p>`
      + "<script>document.getElementById('viewport').textContent = 'Viewport ' + "
      + "[innerWidth, innerHeight, document.documentElement.clientWidth, devicePixelRatio].join(' ')</script>",
    "<title>Tall</title><style>body { margin: 0 } p { position: absolute; top: 0; margin: 0 }</style>"
  )
// How long the text is that `/builds` and `/grows` build: 34 Mi characters, past `maxFormatsLength`.
const builtLength = 34 * 1024 * 1024

/**
 * A page that is a canvas of random pixels, `width` by `height` of the
 * image's own pixels whatever the Session's device pixel ratio, which a PNG
 * cannot compress: about four characters of base64 a pixel of its whole-page
 * Screenshot, beside the plain rest of the page.
 */
const noisePage = (width: number, height: number) =>
  page(
    `<script>const c = document.createElement('canvas'); c.width = ${width}; c.height = ${height};`
      + " c.style.display = 'block'; c.style.width = c.width / devicePixelRatio + 'px';"
      + " c.style.height = c.height / devicePixelRatio + 'px'; document.body.append(c); const x = c.getContext('2d');"
      + " const image = x.createImageData(c.width, c.height); const d = image.data;"
      + " for (let i = 0; i < d.length; i += 65536) crypto.getRandomValues(d.subarray(i, Math.min(i + 65536, d.length)));"
      + " for (let i = 3; i < d.length; i += 4) d[i] = 255; x.putImageData(image, 0, 0)</script>",
    "<title>Noise</title><style>body { margin: 0 }</style>"
  )
// A report as a word processor saves one as a PDF.
const reportBlocks: ReadonlyArray<Block> = [
  { heading: 1, text: "Rivers of Europe" },
  {
    paragraph:
      "The Danube rises in the Black Forest and flows east through ten countries, past Vienna and Budapest, before it reaches the Black Sea."
  },
  { heading: 2, text: "Where they end" },
  { bullet: "The Danube reaches the Black Sea." },
  { bullet: "The Rhine reaches the North Sea." },
  { numbered: "Find the river." },
  { numbered: "Read its length." }
]
/** The report as a PDF. */
export const report = pdfOf({ title: "A report on rivers", pages: layOut(reportBlocks) })

// A PDF with no text, as a scan is.
const scannedPdf = {
  status: 200,
  type: "application/pdf",
  body: pdfOf({ title: "Scanned letter", pages: [{ image: true }] })
}
/** The Markdown Xrio reads from `report`. */
export const reportMarkdown = [
  "# Rivers of Europe",
  "The Danube rises in the Black Forest and flows east through ten countries, past Vienna and Budapest, before it reaches the Black Sea.",
  "## Where they end",
  // One list, each item keeping its label: the numbers too, which Markdown escapes.
  "- The Danube reaches the Black Sea.\n- The Rhine reaches the North Sea.\n- 1\\. Find the river.\n- 2\\. Read its length."
].join("\n\n")

/**
 * The types Chrome saves as a file, under which servers send PDFs, each with
 * the paths that send a PDF and a zip's start under it.
 */
export const savedTypes = [
  "application/octet-stream",
  "binary/octet-stream",
  "application/x-pdf",
  "application/force-download"
].map((type) => ({ type, reportPath: `/report-as/${type}`, archivePath: `/archive-as/${type}` }))

/** A zip's first kilobyte. */
export const zipStart = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), Buffer.alloc(1020)])

/** A page of `body`, sent as text/html with `status` and `headers`. */
export const html = (status: number, body: string, headers: Readonly<Record<string, string>> = {}) => ({
  status,
  type: "text/html",
  body,
  headers
})

/** A PNG of one pixel. */
export const onePixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
)

/**
 * Redirects that set a cookie each, to an article: a chain for each Mode, and
 * one for a reference navigation that DevTools does not intercept, a
 * diagnostic attempt's.
 */
export const redirectChains = Object.fromEntries((["http", "headless", "reference"] as const).flatMap((mode) => [
  [`/${mode}-hop-1`, { status: 302, body: "", headers: { location: `/${mode}-hop-2`, "set-cookie": "first=1" } }],
  [`/${mode}-hop-2`, { status: 307, body: "", headers: { location: `/${mode}-hop-3`, "set-cookie": "second=2" } }],
  [`/${mode}-hop-3`, html(200, page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`))]
]))

/** A page that writes the referrer it arrived from, and its place in its tab's history. */
export const arrival = html(
  200,
  page(
    "<h1>Arrival</h1><p id='arrival'></p><script>document.getElementById('arrival').textContent = 'Arrived from (' + document.referrer + ') as page ' + history.length + ' of its tab'</script>"
  )
)

/**
 * A page's script that takes memory until the renderer's V8 heap runs out,
 * which crashes the renderer in a browser that gives it little.
 */
export const outOfMemory = "const kept = []; for (;;) kept.push(new Array(1_000_000).fill(Math.random()))"

/** The pages of a local site, and an IP echo endpoint. */
export const site = makeTextSite({
  "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" },
  "/article": html(
    200,
    page(
      `<article><h1>Rivers of Europe</h1><p>${paragraph}</p><p>${paragraph}</p><a href="/sources">Sources</a></article>`,
      "<title>Rivers</title><meta name=\"description\" content=\"About rivers\">"
    )
  ),
  "/gone": html(404, page("<h1>Not found</h1><p>This page is not here any more.</p>")),
  "/gone-without-body": html(404, ""),
  // A refusal that replaces itself with a page that has no body, which Chrome shows a page of its own for, late
  // enough to be judged first, so that the rules' wait sees the replacement.
  "/refusal-to-bodiless": html(
    403,
    page("<h1>Checking</h1><script>setTimeout(() => location.replace('/gone-without-body'), 3000)</script>")
  ),
  "/blank": html(200, page("")),
  // Blank pages read only by the test of the Retry Rules' wait on an empty page, which counts their requests.
  "/blank-stays": html(200, page("")),
  // A page whose script fills it 3 s after it loads, asking for nothing meanwhile: late enough that the attempt first
  // judges it empty, after its network has gone quiet. The second is led to by a check that passes.
  "/filled-late": html(200, filledLate),
  "/filled-late-after-check": html(200, filledLate),
  "/filled-late-after-capture": html(200, filledLate),
  "/filled-late-after-refusal": html(200, filledLate),
  // A refusal that goes on, at the `resize` event a whole-page capture fires, to a page its script fills 3 s after it
  // loads.
  "/screenshot-refusal-moves-to-filled-late": html(
    403,
    page(
      "<h1>Access denied</h1><script>addEventListener('resize', () => location.replace('/filled-late-after-refusal'))</script>"
    )
  ),
  // Tall pages that go on, at the `resize` event a whole-page capture fires, to a blank page that goes on 3 s after it
  // loads to a check that fails: by going on to a page the browser cannot load, or by crashing its renderer.
  ...Object.fromEntries(
    ["failing", "crashing"].map((how) => [
      `/screenshot-moves-to-blank-then-${how}-check`,
      html(
        200,
        tallPage(3_000).replace(
          "<title>Tall</title>",
          `<title>First</title><script>addEventListener('resize', () => location.replace('/blank-then-${how}-check'))</script>`
        )
      )
    ])
  ),
  "/blank-then-failing-check": html(
    200,
    page("<script>setTimeout(() => location.replace('/refusal-failed-replacement'), 3000)</script>")
  ),
  "/blank-then-crashing-check": html(
    200,
    page("<script>setTimeout(() => location.replace('/refusal-crashes'), 3000)</script>")
  ),
  "/refusal-crashes": html(
    403,
    page(`<h1>Checking</h1><script>setTimeout(() => { ${outOfMemory} }, 1500)</script>`)
  ),
  // A page 3,000 CSS pixels tall that goes on, at the `resize` event a whole-page capture fires, so during the
  // capture, to a page its script fills 3 s after it loads.
  "/screenshot-moves-to-filled-late": html(
    200,
    tallPage(3_000).replace(
      "<title>Tall</title>",
      "<title>First</title><script>addEventListener('resize', () => location.replace('/filled-late-after-capture'))</script>"
    )
  ),
  // A blank page whose renderer is busy for 12 s from 2 s after it loads, so that it answers no read meanwhile.
  "/blank-busy": html(
    200,
    page(
      "<script>addEventListener(\"load\", () => setTimeout(() => { const end = Date.now() + 12000; while (Date.now() < end) {} }, 2000))</script>"
    )
  ),
  // A page 3,000 CSS pixels tall that goes on, at the `resize` event a whole-page capture fires, to the blank page
  // below, which goes on to a check.
  "/screenshot-moves-to-blank-then-check": html(
    200,
    tallPage(3_000).replace(
      "<title>Tall</title>",
      "<title>First</title><script>addEventListener('resize', () => location.replace('/blank-then-check'))</script>"
    )
  ),
  // A blank page that goes on, 3 s after it loads, to a check that passes 1 s later and leads to an article.
  "/blank-then-check": html(
    200,
    page("<script>setTimeout(() => location.replace('/check-then-article'), 3000)</script>")
  ),
  "/check-then-article": html(
    403,
    page("<h1>Checking</h1><script>setTimeout(() => location.replace('/article'), 1000)</script>")
  ),
  // A check that passes 3 s after it loads, late enough to be judged first, and leads to a page its script fills 3 s
  // after that one loads.
  "/check-then-filled-late": html(
    403,
    page("<h1>Checking</h1><script>setTimeout(() => location.replace('/filled-late-after-check'), 3000)</script>")
  ),
  // Short documents that are no HTML page, which have no frame of their own.
  "/note.xml": { status: 200, type: "application/xml", body: "<note><to>Rivers</to><body>Bridges</body></note>" },
  "/label.svg": {
    status: 200,
    type: "image/svg+xml",
    body:
      "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"200\" height=\"40\"><text x=\"0\" y=\"20\">Rivers</text></svg>"
  },
  // A page whose body is one frame as large as the page, which shows a short notice in plain text.
  "/framed-notice": html(
    200,
    page(`<iframe src="/notice.txt" style="position: fixed; inset: 0; width: 100%; height: 100%; border: 0"></iframe>`)
  ),
  "/notice.txt": { status: 200, type: "text/plain", body: "Closed for maintenance until noon." },
  // A product's page whose main content, its description, leaves out its details and reviews under the same heading.
  "/storm-lantern": html(200, productBesideItsReviews),
  // An app's page that has drawn its header, menus and footer, and no content, as when its data never came.
  "/app-shell": html(
    200,
    page(
      `<header><a href="/">Rivers</a>${siteMenu}</header><main id="app"></main>` +
        `<footer><a href="/help">Help</a><a href="/terms">Terms</a><p>© 2026 Rivers.</p></footer>`,
      "<title>Rivers of Europe</title>"
    )
  ),
  // A page whose script builds its content, sent as a shell that shows a word.
  "/shell": html(
    200,
    page(
      `<main id="app">Loading</main><script>document.getElementById("app").innerHTML = ${
        JSON.stringify(`<h1>Rivers of Europe</h1><p>${paragraph}</p><p>${paragraph}</p>`)
      }</script>`
    )
  ),
  // More unclosed elements than the 4,096 Xrio parses open at once, with
  // `<html>` and `<body>` beneath them. Chrome places elements past 512
  // levels beside their parent, so the page it shows nests no deeper.
  "/deep": html(200, page(`${"<div>".repeat(4096)}Bottom`)),
  // A page longer than the HTML Content parses, the Formats' bound.
  "/long": html(200, page("a".repeat(maxFormatsLength))),
  // Text whose document, as a browser shows it, passes that bound, though
  // the text is a fifth of it: `&` takes five characters there.
  "/long-text": { status: 200, type: "text/plain", body: "&".repeat(7_000_000) },
  // An article of about 4 MiB of short sections, on which a Content worker with 64 MB of heap runs out, as Content's
  // own tests of its workers measure.
  "/tides": html(
    200,
    page(
      `<article><h1>Tides</h1>${
        Array.from(
          { length: 18_000 },
          (_, index) =>
            `<h2>Section ${index}</h2><p>The tide rose over the flats at the turn of the hour, and the gulls followed`
            + ` it inland, crying over the reeds. <a href="/notes/${index}">Notes</a> on section ${index}.</p>`
        ).join("\n")
      }</article>`
    )
  ),
  // 38 distinct `<b>`s left open in a closed `<p>`, then 200 blocks, inside
  // each of which the parser opens all of them again: far more elements than
  // the page's 1,300 or so characters, which a browser writes out as it built
  // them, each `<b>` again in each block.
  "/reopened": html(
    200,
    page(`<p>${Array.from({ length: 38 }, (_, n) => `<b class=${n}>`).join("")}</p>${"<p>x".repeat(200)}`)
  ),
  // A `<noscript>` that leaves 38 distinct `<b>`s open, then 200 blocks: with
  // scripting off they are opened again in each block, with scripting on the
  // `<noscript>` holds them as text.
  "/reopened-after-noscript": html(
    200,
    page(`<noscript>${Array.from({ length: 38 }, (_, n) => `<b class=${n}>`).join("")}</noscript>${"<p>x".repeat(200)}`)
  ),
  // A shadow root that, put in place, puts a `<noscript>`'s paragraphs in a
  // paragraph of 30 open `<b>`s, which the page parsed again opens in each.
  "/reopened-through-shadow": html(
    200,
    page(
      `<div><template shadowrootmode="open"><p>${
        Array.from({ length: 30 }, (_, n) => `<b class=${n}>`).join("")
      }<slot></slot></p></template><noscript>${"<p>x</p>".repeat(40)}</noscript></div>`
    )
  ),
  // A shadow root whose slot sits in a paragraph of 30 open `<b>`s, and 40
  // paragraphs slotted into it: put in place and parsed again, the `<b>`s are
  // opened again in each.
  "/reopened-in-slot": html(
    200,
    page(
      `<div><template shadowrootmode="open"><p>${
        Array.from({ length: 30 }, (_, n) => `<b class=${n}>`).join("")
      }<slot></slot></p></template>${"<p>x</p>".repeat(40)}</div>`
    )
  ),
  // A paragraph of 38 `<b>`s holding 200 paragraphs, which only a page's
  // script can build: a browser writes it out as it is, and the paragraphs,
  // parsed, open the `<b>`s again each.
  "/reopened-by-script": html(
    200,
    page(
      `<p id="top"></p><script>let at = document.getElementById("top"); for (let n = 0; n < 38; n++) { const b = document.createElement("b"); b.className = "c" + n; at.append(b); at = b } for (let n = 0; n < 200; n++) { const p = document.createElement("p"); p.textContent = "x"; at.append(p) }</script>`
    )
  ),
  // The same inside a `<noscript>`, after a paragraph a page shows: a browser
  // running scripts keeps what the `<noscript>` holds as text, which Content
  // parses as elements.
  "/reopened-in-noscript": html(
    200,
    page(
      `<p>Shown</p><noscript><p>${Array.from({ length: 38 }, (_, n) => `<b class=${n}>`).join("")}</p>${
        "<p>x".repeat(200)
      }</noscript>`
    )
  ),
  "/screenshot-tall": html(200, tallPage(3_000)),
  // Small pages whose script builds, in an element not shown, so that nothing is laid out, more text than Xrio
  // parses: 35,651,584 characters of `中`, written as an escape so that they are the same whatever the page's
  // charset is read as, each six bytes as the browser's answer writes it, past the longest answer the Engine reads
  // for a page's HTML. `/builds` as it loads, and `/grows` 4 s after its script runs, so that its first read is
  // small.
  "/builds": html(200, page(`<p id=b hidden></p><script>b.textContent = '\\u4e2d'.repeat(${builtLength})</script>`)),
  "/grows": html(
    200,
    page(
      `<p id=b hidden></p><script>setTimeout(() => { b.textContent = '\\u4e2d'.repeat(${builtLength}) }, 4000)</script>`
    )
  ),
  // A thin refusal that goes on to `/builds` at the `resize` event a whole-page capture fires.
  "/refusal-grows": html(
    403,
    page("<h1>Access denied</h1><script>addEventListener('resize', () => location.replace('/builds'))</script>")
  ),
  // Random pixels whose whole page, cut at 4,096 by 16,384 pixels, passes one Screenshot's bound, about 269 million
  // characters; and a page of 1,200 by 12,000 of them, about 58 million, within it.
  "/screenshot-noise-tall": html(200, noisePage(4_096, 16_384)),
  "/screenshot-noise": html(200, noisePage(1_200, 12_000)),
  // A refusal whose whole page, of the same random pixels, passes one Screenshot's bound.
  "/screenshot-noise-refusal": html(
    403,
    noisePage(4_096, 16_384).replace("<title>Noise</title>", "<title>Access denied</title>")
  ),
  "/screenshot-very-tall": html(200, tallPage(40_000)),
  // A page 3,000 CSS pixels tall that goes on to one 2,000 tall at the
  // `resize` event a whole-page capture fires, so during the capture.
  "/screenshot-moves": html(
    200,
    tallPage(3_000).replace(
      "<title>Tall</title>",
      "<title>First</title><script>addEventListener('resize', () => location.replace('/screenshot-moved'))</script>"
    )
  ),
  "/screenshot-moved": html(200, tallPage(2_000).replace("<title>Tall</title>", "<title>Moved</title>")),
  // A page that loads itself again at the `resize` event each whole-page
  // capture fires, so during every one.
  "/screenshot-reloads": html(
    200,
    tallPage(3_000).replace(
      "<title>Tall</title>",
      "<title>Reloads</title><script>addEventListener('resize', () => location.reload())</script>"
    )
  ),
  // A thin refusal that goes on to an ordinary page at the `resize` event a
  // whole-page capture fires, so during a capture of the block.
  "/screenshot-refusal-moves": html(
    403,
    page(
      "<h1>Access denied</h1><script>addEventListener('resize', () => location.replace('/screenshot-moved'))</script>"
    )
  ),
  // The same refusal, but going on to `/screenshot-moves`, which goes on
  // again at its own capture's `resize` event: two documents in turn.
  "/screenshot-refusal-moves-twice": html(
    403,
    page(
      "<h1>Access denied</h1><script>addEventListener('resize', () => location.replace('/screenshot-moves'))</script>"
    )
  ),
  // As the two above, but the first holds `#ready` at once, and the second
  // adds it 1.5 s after it loads, well after its default wait.
  "/screenshot-moves-ready": html(
    200,
    tallPage(3_000).replace(
      "<title>Tall</title>",
      "<title>First</title><script>addEventListener('resize', () => location.replace('/screenshot-moved-ready'))</script>"
    ).replace("<p id=\"viewport\"></p>", "<p id=\"viewport\"></p><p id=\"ready\">Ready at once</p>")
  ),
  "/screenshot-moved-ready": html(
    200,
    tallPage(2_000).replace(
      "<title>Tall</title>",
      "<title>Moved</title><script>addEventListener('load', () => setTimeout(() => document.body.append("
        + "Object.assign(document.createElement('p'), { id: 'ready', textContent: 'Ready late' })), 1500))</script>"
    )
  ),
  // A page 1,000 CSS pixels tall that grows to 5,000 well after its default
  // wait, adding the element that makes it so, and then writes its viewport
  // again: a scroll bar may only take room once it has grown.
  "/screenshot-grows": html(
    200,
    tallPage(1_000).replace(
      "<title>Tall</title>",
      "<title>Grows</title><script>addEventListener('load', () => setTimeout(() => {"
        + " const grown = Object.assign(document.createElement('div'), { style: 'height: 4000px' });"
        + " document.body.append(grown);"
        + " document.getElementById('viewport').textContent = 'Viewport ' + [innerWidth, innerHeight,"
        + " document.documentElement.clientWidth, devicePixelRatio].join(' ');"
        + " grown.id = 'grown' }, 1500))</script>"
    )
  ),
  // The same page 1,000 CSS pixels tall, grown to 5,000 by a click on its
  // button rather than by time.
  "/screenshot-acts": html(
    200,
    tallPage(1_000).replace(
      "<title>Tall</title>",
      "<title>Acts</title><script>addEventListener('load', () => document.getElementById('grow').onclick = () => {"
        + " document.body.append(Object.assign(document.createElement('div'), { style: 'height: 4000px' }));"
        + " document.getElementById('viewport').textContent = 'Viewport ' + [innerWidth, innerHeight,"
        + " document.documentElement.clientWidth, devicePixelRatio].join(' ') })</script>"
    ).replace(
      "<p id=\"viewport\"></p>",
      "<p id=\"viewport\"></p><button id=\"grow\" style=\"position: absolute; top: 0; left: 50%; z-index: 1\">Grow</button>"
    )
  ),
  "/screenshot-refusal": html(403, page("<h1>Request refused</h1>")),
  // An ordinary page that goes on to a refusal at the `resize` event a
  // whole-page capture fires, so during its capture.
  "/screenshot-goes-to-refusal": html(
    200,
    tallPage(3_000).replace(
      "<title>Tall</title>",
      "<title>Goes</title><script>addEventListener('resize', () => location.replace('/screenshot-refusal'))</script>"
    )
  ),
  // A thin refusal that goes on to `/screenshot-acts` at the `resize` event a
  // whole-page capture fires, so during a capture of the block.
  "/screenshot-refusal-acts": html(
    403,
    page(
      "<h1>Access denied</h1><script>addEventListener('resize', () => location.replace('/screenshot-acts'))</script>"
    )
  ),
  // A page that opens each kind of dialog as it loads, and says how each was answered.
  "/dialogs": html(
    200,
    page(
      `<h1>Dialogs</h1><p>${paragraph}</p><p id="answers"></p><script>alert("Hello"); const confirmed = confirm("Go on?"); const named = prompt("Your name?", "Ada"); document.getElementById("answers").textContent = "Answered: confirm " + confirmed + ", prompt " + named</script>`
    )
  ),
  // A page that takes memory until the renderer's V8 heap runs out
  // (`outOfMemory`), a second after the page has loaded.
  "/out-of-memory-after-load": html(
    200,
    page(
      `<p>${paragraph}</p><script>addEventListener("load", () => setTimeout(() => { ${outOfMemory} }, 1_000))</script>`
    )
  ),
  // A page whose button's click takes memory until the renderer's V8 heap
  // runs out, which crashes the renderer while the click is being sent.
  "/out-of-memory-on-click": html(
    200,
    page(
      `<h1>Grow</h1><p>${paragraph}</p><button id="grow" style="width: 200px; height: 60px">Grow</button><script>document.getElementById("grow").addEventListener("click", () => { ${outOfMemory} })</script>`
    )
  ),
  // One for each Fetch that reads what its requests carried.
  ...Object.fromEntries(
    ["/playbook-empty", "/playbook-full"].map((path) => [path, html(200, page(`<p>${paragraph}</p>`))])
  ),
  // A page whose script writes its content, which http Mode, running no
  // script, reads as empty; its response sets a cookie, which the Session
  // keeps. One for each test that reads its requests.
  ...Object.fromEntries(
    ["/written-by-script", "/written-by-script-diagnosed", "/written-by-script-unprobed"].map((path) => [
      path,
      html(
        200,
        page(
          `<script>document.body.innerHTML = "<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>"</script>`
        ),
        { "set-cookie": "visited=1" }
      )
    ])
  ),
  // A question page whose HTML as sent says only that something went wrong,
  // which its script replaces with the question and its answer: http Mode,
  // running no script, reads it as `error`, and a browser shows the page.
  "/question-written-by-script": html(
    200,
    page(
      `<div id="root"><h1>Something went wrong</h1><p>Please reload the page.</p></div><script>document.getElementById("root").innerHTML = "<article><h1>Which rivers of Europe flow into the Black Sea?</h1><p>${paragraph}</p></article>"</script>`
    )
  ),
  // Read only by the test of the cache, which counts its requests.
  "/cached": html(200, page(`<article><h1>Kept</h1><p>${paragraph}</p></article>`)),
  // A refusal without a body, which the Fetch does not wait on.
  "/cached-refusal": html(403, ""),
  "/cached-slowly": html(200, page(`<article><h1>Kept slowly</h1><p>${paragraph}</p></article>`)),
  "/read-slowly": html(200, page(`<article><h1>Read slowly</h1><p>${paragraph}</p></article>`)),
  "/read-slowly-held": html(200, page(`<article><h1>Read slowly, held</h1><p>${paragraph}</p></article>`)),
  // Pages that say what their scripts read of how they were reached, one for each test that reads its request.
  ...Object.fromEntries(
    ["/arrival-asked", "/arrival-same-origin", "/arrival-diagnosed", "/arrival-default"].map((path) => [path, arrival])
  ),
  "/diagnostic-refusal": html(403, page("<h1>Request refused</h1>")),
  "/diagnostic-late-redirect": html(
    403,
    page(
      "<h1>Checking</h1><script>setTimeout(() => location.replace('/diagnostic-final'), 3000)</script>"
    )
  ),
  "/diagnostic-final": html(201, page("<h1 id='finished'>Finished article</h1><p>Visible destination content.</p>")),
  // Refusals whose cross-site frame runs a check and, once it passes, has the
  // page replace itself; the page's own network is quiet meanwhile.
  "/diagnostic-challenge": html(403, challenge),
  "/diagnostic-challenge-429": html(429, challenge),
  "/diagnostic-check": html(200, passingCheckPage(1_500)),
  // A check that replaces itself with another, which then lets the page through.
  "/checked-twice": html(
    403,
    page("<h1>Checking</h1><script>setTimeout(() => location.replace('/checked-twice-again'), 1000)</script>")
  ),
  "/checked-twice-again": html(
    429,
    page("<h1>Checking</h1><script>setTimeout(() => location.replace('/diagnostic-final'), 1000)</script>")
  ),
  // A refusal that replaces itself with a page that settles only after its
  // text has come, and one that replaces itself with a page the browser
  // cannot load.
  "/settling-challenge": html(
    403,
    page(`<h1>Checking</h1>${checkInAFrame("/diagnostic-check", "location.replace('/settling-final')")}`)
  ),
  "/settling-final": html(200, page(`<h1>Finished article</h1>${afterLoad}`)),
  "/refusal-failed-replacement": html(
    403,
    page("<h1>Checking</h1><script>setTimeout(() => location.replace('http://127.0.0.1:1/unreachable'), 1500)</script>")
  ),
  // Pages that replace themselves but are no block: an article, and an
  // article with the site's menu, which the Verdict reads as a page that leads
  // on, served with 403 as some sites serve their own pages.
  "/diagnostic-self-replace": html(200, page(`<h1>First article</h1><p>${paragraph}</p>${selfReplace}`)),
  "/diagnostic-self-replace-403": html(
    403,
    page(`${siteMenu}<h1>First article</h1><p>${paragraph}</p><p>${paragraph}</p>${selfReplace}`)
  ),
  // A site's own long page for a refusal that replaces itself, served with 403
  // and leading nowhere, so a block whose own navigation the Fetch waits for.
  "/diagnostic-long-refusal": html(
    403,
    page(`<h1>Members only</h1><p>${paragraph}</p><p>${paragraph}</p>${selfReplace}`)
  ),
  "/diagnostic-text": html(
    200,
    page(
      "<p>Initial text</p><script>setTimeout(() => { const p = document.createElement('p'); p.textContent = 'Delayed article text'; document.body.append(p) }, 900)</script>"
    )
  ),
  "/diagnostic-cross-frame": html(
    200,
    page(
      "<h1>Main article</h1><script>const frame = document.createElement('iframe'); frame.src = location.origin.replace('127.0.0.1', 'localhost') + '/article'; document.body.append(frame)</script>"
    )
  ),
  "/diagnostic-failed-redirect": html(
    200,
    page(
      "<h1>Initial article</h1><script>setTimeout(() => location.replace('http://127.0.0.1:1/unreachable'), 1200)</script>"
    )
  ),
  // Loads, and then its script sends the page to an address the browser refuses to load.
  "/away-once-loaded": html(
    200,
    page(
      "<h1>Initial article</h1><script>addEventListener('load', () => location.replace('http://127.0.0.1:1/unreachable'))</script>"
    )
  ),
  // A page served with 200 that says only that it failed, with nothing to follow or fill in.
  "/diagnostic-failed-page": html(200, failedPage),
  "/data.csv": {
    status: 200,
    type: "text/csv",
    body: "a,b\n1,2\n",
    headers: { "content-disposition": "attachment; filename=data.csv" }
  },
  ...redirectChains,
  "/held-refusal": html(403, page("<h1>Request refused</h1>")),
  "/refused-before-a-failed-launch": html(403, page("<h1>Request refused</h1>")),
  "/held-json": { status: 200, type: "application/json", body: "{\"river\":\"<Danube>\"}" },
  "/held-text": { status: 200, type: "text/plain; charset=utf-8", body: "The Danube & the Rhine\n" },
  "/held-image": { status: 200, type: "image/png", body: onePixel },
  "/report.pdf": { status: 200, type: "application/pdf", body: report },
  // The report, an image, a badge drawn as SVG and a short text, each at an address whose query's name names a check
  // for bots, which redirects lead to.
  "/report.pdf?bot_check=1": { status: 200, type: "application/pdf", body: report },
  "/to-report-named": { status: 302, body: "", headers: { location: "/report.pdf?bot_check=1" } },
  "/badge.svg?bot_check=1": {
    status: 200,
    type: "image/svg+xml",
    body:
      "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"80\" height=\"20\"><text x=\"4\" y=\"14\">Online</text></svg>"
  },
  "/to-badge-named": { status: 302, body: "", headers: { location: "/badge.svg?bot_check=1" } },
  "/report.txt?bot_check=1": { status: 200, type: "text/plain; charset=utf-8", body: "Status: online\n" },
  "/to-text-named": { status: 302, body: "", headers: { location: "/report.txt?bot_check=1" } },
  "/held-image?captcha_id=7": { status: 200, type: "image/png", body: onePixel },
  "/to-image-named": { status: 302, body: "", headers: { location: "/held-image?captcha_id=7" } },
  // A page whose links lead to the PDF Chrome shows, and to the same PDF sent as one it saves.
  "/to-report": html(
    200,
    page(
      `<h1>Reports</h1><p>${paragraph}</p><a id="report" href="/report.pdf">Report</a> <a id="attached" href="/report-attached">Attached</a>`
    )
  ),
  // Sent without a type, which Chrome sniffs from its first bytes.
  "/report-untyped": { status: 200, type: null, body: report },
  // Sent to be saved as a file, a blank line before its header, as a server's
  // script may write one: a reader finds the header past it.
  "/report-attached-late": {
    status: 200,
    type: "application/pdf",
    body: Buffer.concat([Buffer.from("\n"), report]),
    headers: { "content-disposition": "attachment; filename=report.pdf" }
  },
  // Sent under a type Chrome saves as a file, and a zip's start sent so: longer
  // than the five bytes a held body's start is, so that those five bytes, not
  // the body's end, decide whether the rest is read.
  ...Object.fromEntries(savedTypes.flatMap(({ archivePath, reportPath, type }) => [
    [reportPath, { status: 200, type, body: report }],
    [archivePath, { status: 200, type, body: zipStart }]
  ])),
  // Sent to be saved as a file, which Chrome would download.
  "/report-attached": {
    status: 200,
    type: "application/pdf",
    body: report,
    headers: { "content-disposition": "attachment; filename=report.pdf" }
  },
  // The same report refused, sent as a file to save: a thin refusal no page shows.
  "/report-refused-attached": {
    status: 403,
    type: "application/pdf",
    body: report,
    headers: { "content-disposition": "attachment; filename=report.pdf" }
  },
  "/locked.pdf": {
    status: 200,
    type: "application/pdf",
    body: pdfOf({ pages: layOut(reportBlocks), encryption: { userPassword: "user", ownerPassword: "owner" } })
  },
  "/damaged.pdf": { status: 200, type: "application/pdf", body: "%PDF-1.7\nnot a PDF at all\n" },
  // A few megabytes whose streams inflate to 4 GiB, past what its reader may take.
  "/inflating.pdf": { status: 200, type: "application/pdf", body: inflatingPdfOf(4096) },
  "/scan.pdf": scannedPdf,
  // The same, apart from the tests of other layers that load `/scan.pdf`, for the test that counts its requests.
  "/scan-probed.pdf": scannedPdf,
  "/held-attachment": {
    status: 200,
    type: "text/html",
    body: page("<p>Saved, not shown</p>"),
    headers: { "content-disposition": "attachment; filename=page.html" }
  }
})

/** The local site the tests fetch from, and the requests it received. */
export class LocalSite extends Context.Service<LocalSite, {
  readonly origin: string
  readonly received: ReadonlyArray<Received>
}>()("test/LocalSite") {}

/** `value` quoted for a POSIX shell. */
export const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/**
 * Site limits that hold no request. The local sites share the Site
 * 127.0.0.1, so that under the default limits each case would wait for the
 * turns of the cases before it, and for the holds their refusals and errors
 * bring.
 */
export const unlimited: SiteLimitsSettings = {
  maxInFlight: 1_000,
  intervalMs: 0,
  backoffMs: 0,
  maxBackoffMs: 0
}

/** A location database, removed with the scope, that places 93.184.216.0/24 in Berlin. */
export const berlinDatabase = temporaryFile(maxMindDb([["93.184.216.0/24", {
  city: { names: { en: "Berlin" } },
  country: { iso_code: "DE" },
  location: { latitude: 52.5244, longitude: 13.4105 }
}]]))

/**
 * The Engine on `browser`, the browser under test unless given, with the IP
 * echo endpoint `echoEndpoint`, through `proxySource` or else Direct, and
 * `siteLimits`, or else none, and Playbooks with `playbooks`, which probe no
 * cheaper Mode unless they say, its browser's environment `environment`, or
 * else this process's, its location database `locationDatabase`, or else
 * a new `berlinDatabase`, keeping its state in `stateDirectory`, or else
 * a new directory, and taking cached results only when a request asks. Its
 * browser's launch waits `startTimeout` for it to answer, or else the
 * driver's own limit. A Direct Session reuses the last Direct Exit IP for
 * `directExitIpMaxAgeMs`, or else the Engine's default; a test of the check
 * each Session makes gives 0. A Fetch in `auto` returns a complete read of a
 * page's main document at its body's end only with `completeReadsInAuto`.
 * Its browsers start through `launch`, or else `Browser.launch`. Its Guard
 * opens loopback, where local sites stand in for the web.
 */
export const engineLayer = (options: {
  readonly echoEndpoint: string
  readonly browser?: string
  readonly proxySource?: ProxySource
  readonly siteLimits?: SiteLimitsSettings
  readonly playbooks?: PlaybookSettingsInput
  readonly stateDirectory?: string
  readonly rates?: Cost.RatesSettings
  readonly maxBodyMiB?: number
  readonly environment?: Readonly<Record<string, string>>
  readonly locationDatabase?: string
  readonly browserLimits?: BrowserLimitsSettings
  readonly startTimeout?: Duration.Input
  readonly directExitIpMaxAgeMs?: number
  readonly completeReadsInAuto?: Engine.EngineOptions["completeReadsInAuto"]
  readonly completeReadScore?: CompleteReadScore
  readonly earlyReadMemory?: boolean
  readonly launch?: SessionPoolOptions["launch"]
}) =>
  Layer.unwrap(Effect.gen(function*() {
    return Engine.layer({
      browser: {
        executablePath: options.browser ?? executablePath ?? "",
        screen: { width: 1920, height: 1080 },
        environment: options.environment ?? Browser.environmentFrom(process.env),
        ...(options.startTimeout === undefined ? {} : { startTimeout: options.startTimeout })
      },
      locationDatabase: options.locationDatabase ?? (yield* berlinDatabase),
      stateDirectory: options.stateDirectory ?? (yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()),
      echoEndpoint: options.echoEndpoint,
      ...(options.proxySource === undefined ? {} : { proxySource: options.proxySource }),
      allow: ["127.0.0.1", "localhost"],
      siteLimits: options.siteLimits ?? unlimited,
      // Unless a test asks for probes, no request in auto probes http, so
      // that each loads in headless, as most tests read it.
      playbooks: { probeShare: 0, ...options.playbooks },
      ...(options.rates === undefined ? {} : { rates: options.rates }),
      ...(options.maxBodyMiB === undefined ? {} : { maxBodyMiB: options.maxBodyMiB }),
      ...(options.browserLimits === undefined ? {} : { browserLimits: options.browserLimits }),
      ...(options.directExitIpMaxAgeMs === undefined ? {} : { directExitIpMaxAgeMs: options.directExitIpMaxAgeMs }),
      ...(options.completeReadsInAuto === undefined ? {} : { completeReadsInAuto: options.completeReadsInAuto }),
      ...(options.completeReadScore === undefined ? {} : { completeReadScore: options.completeReadScore }),
      ...(options.earlyReadMemory === undefined ? {} : { earlyReadMemory: options.earlyReadMemory }),
      ...(options.launch === undefined ? {} : { launch: options.launch })
    })
  }))

/**
 * A Fetcher of its own over `engine`'s Session Pool and Playbooks, with
 * `options` and the Engine's other services as the tests' Engine has them
 * but for Content, `content`, or else read in the calling process, and its
 * cache, empty, as `cache` changes it: for an option the Engine does not let
 * its settings give.
 */
export const fetcherOver = <S>(
  engine: Context.Context<S>,
  options: Fetcher.FetcherOptions,
  content: Layer.Layer<Content.Content> = Content.layer,
  cache: (kept: Cache.Cache["Service"]) => Cache.Cache["Service"] = (kept) => kept
) =>
  Effect.gen(function*() {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
    const built = yield* Layer.build(
      Fetcher.layer(options).pipe(
        Layer.provide(Layer.mergeAll(
          content,
          Guard.layer({ allow: ["127.0.0.1", "localhost"] }),
          Layer.effect(Cache.Cache)(Effect.gen(function*() {
            return Cache.Cache.of(cache(yield* Cache.Cache))
          })).pipe(
            Layer.provide(Cache.layer(directory)),
            Layer.provide(Storage.layer(directory))
          ),
          Politeness.layer(unlimited),
          Layer.succeedContext(engine)
        ))
      )
    )
    return Context.get(built, Fetcher.Fetcher)
  })

/**
 * The Engine with the local site beside it, which stands in for the web.
 * `echo` gives the IP echo endpoint; the Engine has `siteLimits`, or else
 * none, Playbooks with `playbooks`, and its longest body `maxBodyMiB`, as
 * `engineLayer` takes them.
 */
export const fetcherLayer = (
  echo: (origin: string) => Effect.Effect<string, never, Scope.Scope>,
  options: {
    readonly siteLimits?: SiteLimitsSettings
    readonly playbooks?: PlaybookSettingsInput
    readonly maxBodyMiB?: number
  } = {}
) =>
  Layer.unwrap(Effect.gen(function*() {
    const { origin, received } = yield* site
    return Layer.mergeAll(
      engineLayer({
        echoEndpoint: yield* echo(origin),
        ...options
      }),
      Layer.succeed(LocalSite)(LocalSite.of({ origin, received }))
    )
  })).pipe(Layer.provideMerge(NodeServices.layer))

/** The end of an attempt whose page was not ok, which the Retry Rules try again. */
export const retryMessage = "The attempt's page was not ok, so the Retry Rules try again"

/**
 * The line of a wait on a drawn CAPTCHA that the Retry Rules skipped, as one
 * had expired earlier in the Fetch.
 */
const skippedWaitMessage =
  "The Retry Rules skipped their wait on a drawn CAPTCHA, as one had expired earlier in the Fetch"

/** The end of an attempt the browser failed, which a new Session follows. */
const browserFailedMessage = "The browser failed the attempt's page, so the Fetch tries again in a new Session"

/** The end of an attempt the browser failed while its Session was prepared, which a new Session follows. */
const browserFailedInPreparationMessage =
  "The browser failed while the attempt's Session was prepared, so the Fetch tries again in a new Session"

/** What `effect` gives, with the messages it logged. */
export const logging = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const messages: Array<string> = []
    const logger = Logger.make((options) => {
      messages.push(String(options.message))
    })
    const value = yield* effect.pipe(Effect.provide(Logger.layer([logger])))
    return { value, messages }
  })

/**
 * What the effect `make` makes gives, with each start and end of a Retry
 * Rules wait it logged, each wait on a drawn CAPTCHA they skipped, and each
 * attempt it logged, as their lines' annotations record them. Each wait,
 * and each one skipped, carries the attempt that was active for its request. `make` is given the starts as they are logged, so that it can
 * act once a wait has begun.
 */
export const waitsOf = <A, E, R>(
  make: (logged: { readonly began: ReadonlyArray<Readonly<Record<string, unknown>>> }) => Effect.Effect<A, E, R>
) =>
  Effect.gen(function*() {
    const began: Array<Readonly<Record<string, unknown>>> = []
    const waits: Array<Readonly<Record<string, unknown>>> = []
    const attempts: Array<Readonly<Record<string, unknown>>> = []
    const notBegun: Array<Readonly<Record<string, unknown>>> = []
    const started: Array<Readonly<Record<string, unknown>>> = []
    const stopped: Array<Readonly<Record<string, unknown>>> = []
    const skipped: Array<Readonly<Record<string, unknown>>> = []
    const logger = Logger.make((options) => {
      const message = String(options.message)
      const {
        action,
        attempt,
        drawn,
        mode,
        outcome,
        reason,
        requestId,
        skippedMs,
        startedAfterMs,
        tookMs,
        verdict,
        waitedMs
      } = options
        .fiber
        .getRef(
          References.CurrentLogAnnotations
        )
      // The attempt a line of the Retry Rules' waits is about: the request's latest to begin.
      const waitAttempt = () => started.findLast((entry) => entry["requestId"] === requestId)?.["attempt"]
      if (message === "The Retry Rules' wait began") began.push({ attempt: waitAttempt(), drawn, verdict })
      if (message === "The Retry Rules' wait ended") {
        waits.push({ attempt: waitAttempt(), drawn, outcome, verdict, waitedMs })
      }
      if (message === skippedWaitMessage) skipped.push({ attempt: waitAttempt(), drawn, verdict, skippedMs })
      if (message === retryMessage) attempts.push({ action, attempt, mode, tookMs, verdict })
      if (message === "The request's last attempt ended") {
        attempts.push({ attempt, mode, requestId, tookMs, verdict, ...(reason === undefined ? {} : { reason }) })
      }
      if (message === browserFailedMessage || message === browserFailedInPreparationMessage) {
        attempts.push({ action, attempt, mode, reason, tookMs, verdict })
      }
      if (message === "The request's attempt did not begin") {
        notBegun.push({ attempt, mode, reason, ...(verdict === undefined ? {} : { verdict }) })
      }
      if (message === "The request's attempt began") {
        started.push({ attempt, mode, requestId, startedAfterMs, tookMs })
      }
      if (message === "The request's attempt was stopped") {
        stopped.push({ attempt, mode, tookMs })
      }
    })
    const value = yield* make({ began }).pipe(Effect.provide(Logger.layer([logger])))
    return { value, began, waits, skipped, attempts, notBegun, started, stopped }
  })

/** A FetchRequest decoded from its fields, as the API decodes one. */
export const request = Schema.decodeUnknownEffect(FetchRequest)

/**
 * `browser`, the browser under test unless named, through a wrapper in
 * `directory` that passes the driver's commands, which the browser reads on
 * fd 3, through `filter`, and, with `answersFilter`, the browser's answers and
 * events, which it writes on fd 4, through that: each a Perl program, run with
 * `marker` and the wrapper's process, the same for both of one browser, as its
 * arguments, that reads each message from its input and prints those to
 * pass. The commands' substitution closes fd 4, the event pipe, as
 * `diagnosedThroughABrowserExit`'s does in FetcherAttempts.integration.test.ts,
 * and the answers' closes fd 3, so that neither holds the other's pipe. The
 * browser's Persona library is linked beside the wrapper, where `directory`
 * holds none yet (`libraryBesideWrapper`).
 */
export const browserReadingThrough = (
  directory: string,
  filter: ReadonlyArray<string>,
  marker: string,
  browser = executablePath ?? "",
  answersFilter?: ReadonlyArray<string>
) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const program = (name: string, lines: ReadonlyArray<string>) =>
      Effect.as(fileSystem.writeFileString(`${directory}/${name}`, perlProgram(lines)), `${directory}/${name}`)
    yield* libraryBesideWrapper(browser, directory)
    const commands = yield* program("commands.pl", filter)
    const answers = answersFilter === undefined ? undefined : yield* program("answers.pl", answersFilter)
    const wrapper = `${directory}/browser`
    yield* fileSystem.writeFileString(
      wrapper,
      [
        "#!/usr/bin/env bash",
        `exec 3< <(exec 4>&-; exec perl ${quote(commands)} ${quote(marker)} "$$" <&3)`,
        ...(answers === undefined ? [] : [
          "exec 5>&4",
          `exec 4> >(exec 3<&-; exec perl ${quote(answers)} ${quote(marker)} "$$" >&5 5>&-)`,
          "exec 5>&-"
        ]),
        `exec ${quote(browser)} "$@"`
      ].join("\n") + "\n"
    )
    yield* fileSystem.chmod(wrapper, 0o755)
    return wrapper
  })

/** A Fetch of `path` on the local site, with the request's other `fields`. */
export const fetchPath = (path: string, fields: Readonly<Record<string, unknown>> = {}) =>
  Effect.gen(function*() {
    const fetcher = yield* Fetcher.Fetcher
    const { origin } = yield* LocalSite
    return yield* fetcher.fetch(yield* request({ url: `${origin}${path}`, ...fields }))
  })

/**
 * Runs a diagnostic attempt on `url` with the tests' budgets, changed by
 * `fields`, its request changed by `requestFields`.
 */
export const fetcherDiagnose = Effect.fn("test.fetcherDiagnose")(
  function*(
    url: string,
    fields: Readonly<Record<string, unknown>> = {},
    requestFields: Readonly<Record<string, unknown>> = {}
  ) {
    const fetcher = yield* Fetcher.Fetcher
    return yield* fetcher.diagnose(
      yield* request({ url, ...requestFields }),
      yield* Schema.decodeUnknownEffect(DiagnosticOptions)({
        loadTimeoutMs: 5_000,
        networkIdleTimeoutMs: 2_000,
        assertionTimeoutMs: 3_000,
        ...fields
      })
    )
  }
)

/** The headers, in lower case, of the one request the site received for `path`. */
export const headersOf = (received: ReadonlyArray<Received>, path: string) => {
  const sent = received.filter(({ line }) => line.startsWith(`GET ${path} `))
  assert.lengthOf(sent, 1, path)
  return sent[0]?.headers.map((header) => header.toLowerCase()) ?? []
}

/** The client hints among a request's headers, in lower case, and its other headers, each in order. */
const hints = (headers: ReadonlyArray<string>) => headers.filter((header) => header.startsWith("sec-ch-ua"))
const rest = (headers: ReadonlyArray<string>) => headers.filter((header) => !header.startsWith("sec-ch-ua"))

/**
 * A site that refuses its first `refusals` requests for its page with
 * `refusal`, of `type`, setting a cookie, as a site may refuse a Session, and
 * serves the article to every request after them; with the statuses it
 * answered the page's requests with, and the cookies each request carried.
 */
export const refusingFirst = (
  refusal: string | Buffer = page("<h1>Access denied</h1>"),
  type = "text/html; charset=utf-8",
  refusals = 1
) =>
  Effect.gen(function*() {
    const statuses: Array<number> = []
    const cookies: Array<string | undefined> = []
    const server = createServer((incoming, response) => {
      // The browser's own requests, such as for a favicon, are not the page's.
      if (incoming.url !== "/") {
        response.writeHead(404).end()
        return
      }
      const status = statuses.length < refusals ? 403 : 200
      statuses.push(status)
      cookies.push(incoming.headers.cookie)
      response.writeHead(status, {
        "content-type": status === 403 ? type : "text/html; charset=utf-8",
        ...(status === 403 ? { "set-cookie": "refused=1" } : {})
      })
      response.end(status === 403 ? refusal : page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`))
    })
    return { origin: `http://127.0.0.1:${yield* listen(server, new Set())}`, statuses, cookies }
  })

/**
 * A site that refuses every request for its page, each with a refusal that
 * says which it is, `Refusal 1` first, and holds `more` of its own; with how
 * many it has answered.
 */
export const refusingEvery = (more = "") =>
  Effect.gen(function*() {
    let refusals = 0
    const server = createServer((incoming, response) => {
      // The browser's own requests, such as for a favicon, are not the page's.
      if (incoming.url !== "/") {
        response.writeHead(404).end()
        return
      }
      refusals++
      response.writeHead(403, { "content-type": "text/html; charset=utf-8" })
      response.end(page(`<h1>Access denied</h1><p>Refusal ${refusals}</p>${more}`))
    })
    return { origin: `http://127.0.0.1:${yield* listen(server, new Set())}`, refusals: () => refusals }
  })

/** How long after its load event a page of the waiting site changes: well past its default wait. */
export const lateMs = 1_500 * timeScale

/** A script that runs `script` `ms` milliseconds after the page's load event. */
export const runAfterLoad = (ms: number, script: string) =>
  `<script>addEventListener("load", () => setTimeout(() => { ${script} }, ${ms}))</script>`

/**
 * A script that logs each click, key, input and wheel event the page sees,
 * with its target, whether it is trusted and its key, if it has one, and
 * each scroll of the page, with its position, to a box laid over the page's
 * right edge, which takes no room from the rest.
 */
const logInput = `<pre id="log" style="position: fixed; top: 0; right: 0; width: 400px; margin: 0"></pre><script>
window.log = (line) => { document.getElementById("log").textContent += line + "\\n" }
for (const type of ["click", "keydown", "input", "wheel"]) {
  addEventListener(type, (event) => log([type, event.target.id, event.isTrusted, event.key].filter((part) => part !== undefined).join(" ")), true)
}
addEventListener("scroll", () => log("scrolled " + scrollY))
</script>`

/**
 * A site whose page takes actions: a field, a button, links and a form that
 * go on to other documents, one of them of the other site, one whose network
 * never goes quiet once it has loaded and one that answers after
 * `?slow=<ms>`, a button whose click its handler holds for `?busy=<ms>`, a
 * long task of `?longtask=<ms>` that starts well after its default wait and
 * adds an element two seconds after it ends, a refusal that a second after it
 * loads replaces itself with the slow document, and one that does so with the
 * page whose network never goes quiet, a button that opens a pop-up, a frame
 * of its own site and one that holds another, a button its script adds well
 * after the page's default wait, and room to scroll. It logs the input it
 * sees (`logInput`), its frame to it too. It also serves `/recording`, a page
 * that records each pointer move, press, key and wheel turn with its time
 * (`recordInput`); `/alerts`, a page that opens four alerts one after
 * another and shows how long each held it; `/goes-to-refusal`, a page that
 * goes to `/refused-recording`, a refusal with the same button that records
 * its input, during a person's pause before a first click, timed by three
 * requests to `/held`, which the site answers after `?ms=`;
 * `/refused-to-recording`, a refusal that replaces itself with `/recording` 6
 * seconds after it loads; and `/goes-to-sign-in`, an ordinary page that well
 * after its default wait replaces itself with `/sign-in`, a sign-in page, at
 * an address whose query names a check for bots. With the URL of each request
 * it received, its query included.
 */
export const makeActingSite = Effect.gen(function*() {
  const received: Array<string> = []
  const acting = page(
    `<h1>Acting</h1><p>${paragraph}</p><input id="q"><button id="button">Button</button>
<a id="next" href="/next-document">Next</a> <a id="refused" href="/refused">Refused</a>
<button id="pop-up" onclick="window.open('/pop-up')">Pop-up</button>
<a id="other-site">Other site</a> <a id="busy-network" href="/busy-network">Busy network</a>
<a id="slow-link" href="/slow-document">Slow</a>
<button id="busy-click" onclick="const end = Date.now() + Number(new URLSearchParams(location.search).get('busy')); while (Date.now() < end) {} log('busy click done')">Busy</button>
<form action="/searched"><input id="search" name="q"><button id="submit">Search</button></form>
<iframe id="frame" src="/acting-frame"></iframe><iframe id="outer" src="/acting-outer"></iframe><div style="height: 5000px"></div>${logInput}<script>
// The same page, at the address of the other site: localhost and 127.0.0.1 are two sites.
document.getElementById("other-site").href = location.origin.replace("127.0.0.1", "localhost") + "/acting?case=moved"
// Each turn of the wheel held for the time ?wheelbusy= gives, by a handler that may cancel the scroll, so that its
// command is answered only once the handler has run.
const wheelBusy = Number(new URLSearchParams(location.search).get("wheelbusy"))
if (wheelBusy > 0) addEventListener("wheel", () => { const end = Date.now() + wheelBusy; while (Date.now() < end) {} }, { passive: false })
// A long task, of the length ?longtask= gives, well after the page's default wait.
const longTask = Number(new URLSearchParams(location.search).get("longtask"))
// Two seconds after it ends, an element the page did not have.
if (longTask > 0) addEventListener("load", () => setTimeout(() => {
  const end = Date.now() + longTask
  while (Date.now() < end) {}
  setTimeout(() => document.body.append(Object.assign(document.createElement("p"), { id: "after-task", textContent: "After" })), 2000)
}, ${lateMs}))
</script>${
      runAfterLoad(
        lateMs,
        "document.body.append(Object.assign(document.createElement('button'), { id: 'late', textContent: 'Late' }))"
      )
    }`
  )
  const frame = page(
    `<button id="inner">Inner</button><script>addEventListener("click", (event) => parent.log("frame click " + event.target.id + " " + event.isTrusted), true)</script>`
  )
  const server = createServer((incoming, response) => {
    const url = incoming.url ?? "/"
    received.push(url)
    const { pathname, searchParams } = new URL(url, "http://127.0.0.1")
    // Never answered, so that the page keeps a request open.
    if (pathname === "/hang") return
    // Answered after `?ms=`, so that, with two more such requests open, the page's network goes quiet only then.
    if (pathname === "/held") {
      setTimeout(() => response.writeHead(204).end(), Number(searchParams.get("ms")))
      return
    }
    const referer = new URL(incoming.headers.referer ?? "http://127.0.0.1/")
    if (pathname === "/slow-document") {
      const slowMs = Number(new URLSearchParams(referer.search).get("slow"))
      setTimeout(
        () =>
          response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page("<h1>Slow document</h1>")),
        slowMs
      )
      return
    }
    const [status, body] = pathname === "/acting"
      ? [200, acting]
      : pathname === "/acting-frame"
      ? [200, frame]
      : pathname === "/acting-outer"
      // A frame that holds the frame above, and passes on what it logs to its parent.
      ? [
        200,
        page(
          `<script>window.log = (line) => parent.log(line)</script><iframe id="nested" src="/acting-frame"></iframe>`
        )
      ]
      : pathname === "/next-document"
      ? [203, page(`<h1>Next document</h1><p>${paragraph}</p>`)]
      : pathname === "/history-start"
      // pageshow runs on both a restored page and a fresh load. The marker distinguishes the return.
      ? [
        200,
        page(`<h1>History start</h1><p>${paragraph}</p><a id="next" href="/history-next">Next</a>
<script>
addEventListener("pageshow", () => {
  if (sessionStorage.getItem("wentBack") === "yes") document.querySelector("h1").id = "returned"
})
</script>`)
      ]
      : pathname === "/history-next"
      ? [
        200,
        page(`<h1>History next</h1><p>${paragraph}</p>
<button id="back" onclick="sessionStorage.setItem('wentBack', 'yes'); history.back()">Back</button>`)
      ]
      : pathname === "/searched"
      // With a sign-in form in its header, as many sites' pages have.
      ? [
        201,
        page(
          `<header><form action="/signed-in"><input name="user"><input name="password" type="password"></form></header>` +
            `<h1>Searched for ${searchParams.get("q") ?? ""}</h1><p>${paragraph}</p>`
        )
      ]
      : pathname === "/refused"
      ? [403, page("<h1>Access denied</h1>")]
      : pathname === "/goes-to-sign-in"
      // An ordinary page that the site sends on, well past its default wait, to its sign-in page at an address that
      // names a check for bots, as a check in the browser may once it has run.
      ? [
        200,
        page(
          `<h1>Going</h1><p>${paragraph}</p>${runAfterLoad(lateMs, "location.replace('/sign-in?from=bot-detection')")}`
        )
      ]
      : pathname === "/sign-in"
      ? [
        200,
        page(
          `<h1>Sign in</h1><form><input name="user"><input id="password" name="password" type="password"></form>` +
            `<p>${paragraph}</p><a href="/acting">Home</a>`
        )
      ]
      : pathname === "/refused-moving"
      // As a check in the browser does once it passes; the slow document takes its time from this page's query.
      ? [403, page(`<h1>Access denied</h1>${runAfterLoad(1_000, "location.replace('/slow-document')")}`)]
      : pathname === "/refused-to-recording"
      // As a check in the browser does once it passes, to the page that records its input: 6 s after load, past the
      // navigation's end and a person's pause of 2 s at most after it in either browser, so that the refusal is
      // judged first.
      ? [403, page(`<h1>Access denied</h1>${runAfterLoad(6_000, "location.replace('/recording')")}`)]
      : pathname === "/refused-moving-busy"
      // The same, to a page whose network never goes quiet.
      ? [403, page(`<h1>Access denied</h1>${runAfterLoad(1_000, "location.replace('/busy-network')")}`)]
      : pathname === "/busy-network"
      // Three requests that never end, more than the default wait's quiet allows.
      ? [
        200,
        page(`<h1>Busy network</h1><p>${paragraph}</p><script>for (const n of [1, 2, 3]) fetch("/hang?" + n)</script>`)
      ]
      : pathname === "/pop-up"
      ? [200, page(`<h1>Pop-up</h1><script>alert("From the pop-up")</script>`)]
      : pathname === "/recording"
      ? [
        200,
        page(`<h1>Recording</h1><p>${paragraph}</p><input id="q"><button id="button">Button</button>
<div style="height: 5000px"></div>${recordInput}`)
      ]
      : pathname === "/goes-to-refusal"
      // A button, three requests the site answers a second later, and 1.4 s after those answers a refusal in its
      // place. The test relies on that timing and on its seed: the navigation ends once at most two requests have
      // been open for 500 ms, so with three open it ends 500 ms after their answers at the earliest, and the refusal
      // comes after that, within the pause before the first click, which the test's seed draws long, and which now
      // comes before the page's first judgement.
      ? [
        200,
        page(
          `<h1>Going</h1><p>${paragraph}</p><button id="button">Button</button>${
            runAfterLoad(
              0,
              "Promise.all([1, 2, 3].map((n) => fetch('/held?ms=1000&n=' + n)))"
                + ".then(() => setTimeout(() => location.replace('/refused-recording'), 1_400))"
            )
          }`
        )
      ]
      : pathname === "/refused-recording"
      // A refusal with the same button, which records any input that reaches it.
      ? [403, page(`<h1>Access denied</h1><button id="button">Button</button>${recordInput}`)]
      : pathname === "/alerts"
      // Four alerts, one after another, and how long each held the page, as the page reads its clock around it.
      ? [
        200,
        page(`<h1>Alerts</h1><p>${paragraph}</p><p id="held"></p><script>
const held = []
for (let alerted = 0; alerted < 4; alerted++) {
  const start = performance.now()
  alert("Alert " + alerted)
  held.push(Math.round(performance.now() - start))
}
document.getElementById("held").textContent = held.join(" ")
</script>`)
      ]
      : [404, page("<h1>Not found</h1>")]
    response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(body)
  })
  return { origin: `http://127.0.0.1:${yield* listen(server, new Set())}`, received }
})

/**
 * A site whose page has globals of its own and reports what its own world
 * sees: a click on `#look` writes, in `#seen`, the globals its window gained
 * since it loaded, and whether `fromCaller`, `declared` and `alsoCaller` are
 * there; `#mark` is text for a script to change. Links go on to a document
 * of its own and to a refusal. With the URL of each request it received.
 */
export const makeScriptingSite = Effect.gen(function*() {
  const received: Array<string> = []
  const scripting = page(
    `<h1>Scripting</h1><p>${paragraph}</p><p id="mark">As served</p><pre id="seen"></pre>
<button id="look">Look</button><a id="next" href="/next-document">Next</a><script>
var pageGlobal = "the page's own"
const loaded = new Set(Object.getOwnPropertyNames(window))
document.getElementById("look").addEventListener("click", () => {
  const gained = Object.getOwnPropertyNames(window).filter((name) => !loaded.has(name))
  document.getElementById("seen").textContent = JSON.stringify({
    gained,
    fromCaller: typeof fromCaller,
    declared: typeof declared,
    alsoCaller: typeof window.alsoCaller
  })
})
</script>`,
    "<title>Scripting</title>"
  )
  const server = createServer((incoming, response) => {
    const url = incoming.url ?? "/"
    received.push(url)
    const { pathname } = new URL(url, "http://127.0.0.1")
    const [status, body] = pathname === "/scripting"
      ? [200, scripting]
      : pathname === "/next-document"
      ? [203, page(`<h1>Next document</h1><p>${paragraph}</p>`)]
      : pathname === "/refused"
      ? [403, page("<h1>Access denied</h1>")]
      : [404, page("<h1>Not found</h1>")]
    response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(body)
  })
  return { origin: `http://127.0.0.1:${yield* listen(server, new Set())}`, received }
})

/**
 * A recorder of a page's input, as a page's own script can read it: each
 * pointer move, press, key and turn of the wheel, with when it came, in
 * whole milliseconds of the page's clock, and a key's name, a wheel's
 * distance down or the pointer's place, separated by tabs, which no key's
 * name holds, one line each, in a box the page does not show.
 */
const recordInput = `<pre id="recorded" style="display: none"></pre><script>
for (const type of ["pointermove", "pointerdown", "keydown", "wheel"]) {
  addEventListener(type, (event) => {
    document.getElementById("recorded").textContent +=
      [
        type,
        Math.round(event.timeStamp),
        event.key ?? (type === "wheel" ? event.deltaY : event.clientX + "," + event.clientY)
      ].join("\\t") + "\\n"
  }, true)
}
</script>`

/** What `recordInput` recorded: each event's type, its time and its key, distance or the pointer's place. */
export const recordedIn = (rawHtml: string | undefined) =>
  (/<pre id="recorded"[^>]*>([^<]*)<\/pre>/.exec(rawHtml ?? "")?.[1] ?? "").split("\n").filter((line) => line !== "")
    .map((line) => {
      const [type = "", at = "0", detail = ""] = line.split("\t")
      return { type, at: Number(at), detail }
    })

/** The lines a page of the acting site logged (`logInput`), as its HTML holds them. */
export const loggedIn = (rawHtml: string | undefined) =>
  (/<pre id="log"[^>]*>([^<]*)<\/pre>/.exec(rawHtml ?? "")?.[1] ?? "").split("\n").filter((line) => line !== "")

/**
 * Asserts that each hop of the `http` chain and of the `headless` chain sent
 * what the same hop of the reference chain sent, its cookies too: in Xrio
 * Browser header for header. The reference is a navigation DevTools does not
 * intercept, a diagnostic attempt's, so it is Chrome's own. After a redirect,
 * Chrome's navigation sends its client hints again, last, where DevTools'
 * interception, which holds the `http` navigation and reads a `headless`
 * page's documents, keeps them where the first request had them in any
 * Chrome but Xrio Browser, whose patch keeps Chrome's order: so in Xrio
 * Browser this fails without the patch, and in any other Chrome it asserts
 * the difference.
 */
export const assertSameHops = (received: ReadonlyArray<Received>, xrioBrowser: boolean) => {
  for (const hop of [1, 2, 3]) {
    const reference = headersOf(received, `/reference-hop-${hop}`)
    for (const mode of ["http", "headless"]) {
      const sent = headersOf(received, `/${mode}-hop-${hop}`)
      const label = `${mode}, hop ${hop}`
      if (hop === 1 || xrioBrowser) assert.deepStrictEqual(sent, reference, label)
      // Elsewhere the order differs, which shows that the reference is not intercepted.
      else assert.notDeepEqual(sent, reference, label)
      assert.deepStrictEqual([hints(sent), rest(sent)], [hints(reference), rest(reference)], label)
      const cookie = sent.find((header) => header.startsWith("cookie:"))
      assert.strictEqual(cookie, [undefined, "cookie: first=1", "cookie: first=1; second=2"][hop - 1], label)
    }
  }
}

/**
 * The size of its viewport, its width without a scroll bar and its device
 * pixel ratio, as the page `/screenshot-tall` wrote them in its text.
 */
export const viewportIn = (text: string | undefined) => {
  const [width = 0, height = 0, clientWidth = 0, ratio = 0] = (/Viewport ([\d. ]+)/.exec(text ?? "")?.[1] ?? "")
    .trim().split(" ").map(Number)
  return { width, height, clientWidth, ratio }
}

/** A Screenshot's format and size, and the size its PNG's own header gives. */
export const shapeOf = (screenshot: Screenshot | undefined) =>
  screenshot === undefined ? undefined : {
    mediaType: screenshot.mediaType,
    width: screenshot.width,
    height: screenshot.height,
    header: Png.sizeOfBase64(screenshot.data)
  }

/**
 * Asserts that a Fetch's Screenshot is a PNG whose size is in its header and,
 * divided by the device pixel ratio its own page read, is the CSS size `shows`
 * takes from what that page read, within one CSS pixel: a page reads its CSS
 * sizes rounded, so at 1.25 a viewport of 1,172 pixels reads as 938.
 */
export const assertShows = (
  fetched: FetchResponse,
  shows: (read: ReturnType<typeof viewportIn>) => [number, number],
  wholePage = false
) => {
  const read = viewportIn(fetched.data.text)
  assert.isAbove(read.width * read.height * read.ratio, 0)
  const shown = shapeOf(fetched.data.screenshot)
  assert.strictEqual(shown?.mediaType, "image/png")
  assert.deepStrictEqual(shown?.header, { width: shown?.width, height: shown?.height })
  const [width, height] = shows(read)
  assert.closeTo((shown?.width ?? 0) / read.ratio, width, 1)
  // A whole page's height is taken to grow with its width, from as it was
  // laid out with its scroll bar to the viewport's whole width it is drawn
  // at, a strip below a page whose height does not grow. The driver takes
  // that growth in whole device pixels, where the page reads its widths in
  // CSS pixels rounded, so the two can differ by a fraction of a pixel more.
  assert.isAtLeast((shown?.height ?? 0) / read.ratio, height - 1)
  assert.isAtMost((shown?.height ?? 0) / read.ratio, wholePage ? tallestDrawn(height, read) : height + 1)
}

/**
 * The tallest, in CSS pixels, a whole page `height` tall can be drawn, as
 * `assertShows` says: grown with its width, and two pixels more.
 */
export const tallestDrawn = (height: number, read: ReturnType<typeof viewportIn>) =>
  height * read.width / read.clientWidth + 2
