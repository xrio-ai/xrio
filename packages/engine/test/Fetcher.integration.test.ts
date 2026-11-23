// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { type Block, inflatingPdfOf, layOut, pdfOf } from "@xrio/content/test/Pdfs"
import {
  Blocked,
  FetchData,
  FetchRequest,
  type FetchResponse,
  FetchUrlsRequest,
  maxFormatsLength,
  maxScreenshotSize,
  maxScriptErrorLength,
  Screenshot,
  toErrorBody
} from "@xrio/contract"
import { Browser, BrowserContext, Page, Png } from "@xrio/driver"
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  References,
  Result,
  Schema,
  Scope
} from "effect"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { basename, dirname } from "node:path"
import { gzipSync } from "node:zlib"
import type { BrowserLimitsSettings } from "../src/BrowserHealth.ts"
import * as Cost from "../src/Cost.ts"
import { DiagnosticOptions, DiagnosticResult } from "../src/Diagnostic.ts"
import * as Engine from "../src/Engine.ts"
import * as Fetcher from "../src/Fetcher.ts"
import { Playbooks, type PlaybookSettingsInput } from "../src/Playbook.ts"
import type { SiteLimitsSettings } from "../src/Politeness.ts"
import * as EngineScreenshot from "../src/Screenshot.ts"
import type { ProxySource } from "../src/SessionPool.ts"
import * as Site from "../src/Site.ts"
import * as Stopwatch from "../src/Stopwatch.ts"
import * as Storage from "../src/Storage.ts"
import { blockPages, checkInAFrame, makeBlockSite, page, passingCheckPage } from "./BlockSite.ts"
import {
  browserWith,
  headedOutOfSight,
  holdingWholePageCaptures,
  isXrioBrowserAt,
  keepingCaptures,
  type KeptCaptures,
  recordingLaunches
} from "./Browsers.ts"
import { pinnedLibrary } from "./Library.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { pageRendersOf } from "./Renders.ts"
import {
  eventually,
  type FailingExit,
  listen,
  makeCriticalHintSite,
  makeEarlyHintsSite,
  makeFakeProxy,
  makeNelSite,
  makeStalledSite,
  makeTextSite,
  makeTlsRefusingSite,
  makeTlsTextSite,
  type Received,
  unusedPort
} from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"
import { afterMs, steppingBack } from "./WallClock.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]
// Chrome for Testing of the same version, where CI names it: Xrio Browser
// refuses a V8 heap limit for a Session with a Persona, which a test of a
// renderer's crash needs. Without it, the browser under test, unless that is
// Xrio Browser.
const crashingPath = process.env["XRIO_REFERENCE_PATH"] ?? executablePath
const crashingTakesHeapLimit = executablePath === undefined || crashingPath === undefined ||
    process.platform === "win32"
  ? false
  : !(await Effect.runPromise(isXrioBrowserAt(crashingPath).pipe(Effect.provide(NodeServices.layer))))
const machine = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux"

const paragraph = "The river runs from the mountains to the sea, past farms, towns and old stone bridges. "
  .repeat(6)

const challenge = page(
  `<h1>Checking</h1>${checkInAFrame("/diagnostic-check", "location.replace('/diagnostic-final')")}`
)
const selfReplace = "<script>setTimeout(() => location.replace('/diagnostic-final'), 2500)</script>"
// A paragraph the page adds after its load event, before its network has
// been quiet for long enough to count as settled.
const afterLoad =
  "<script>addEventListener('load', () => setTimeout(() => { const p = document.createElement('p'); p.textContent = 'Text added after load'; document.body.append(p) }, 250))</script>"

// A page exactly `height` CSS pixels tall that writes the size of its
// viewport, its width without a scroll bar and its device pixel ratio, for a
// test to compare with its Screenshot.
const tallPage = (height: number) =>
  page(
    `<div style="height: ${height}px; background: linear-gradient(#fff, #000)"></div><p id="viewport"></p><p>${paragraph}</p>`
      + "<script>document.getElementById('viewport').textContent = 'Viewport ' + "
      + "[innerWidth, innerHeight, document.documentElement.clientWidth, devicePixelRatio].join(' ')</script>",
    "<title>Tall</title><style>body { margin: 0 } p { position: absolute; top: 0; margin: 0 }</style>"
  )
// How long the text is that `/builds` and `/grows` build: 34 Mi characters, past `maxFormatsLength`.
const builtLength = 34 * 1024 * 1024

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
const report = pdfOf({ title: "A report on rivers", pages: layOut(reportBlocks) })

/** A script that returns 42, then one that goes on to `path` and never settles, its document gone before its value. */
const goingOnTo = (path: string) => [
  { type: "script" as const, code: "return 42" },
  { type: "script" as const, code: `location.assign(${JSON.stringify(path)}); await new Promise(() => {})` }
]

/**
 * The report, with an object no page uses of `bytes` spaces before its
 * cross-reference table, which a reader passes over.
 */
const padded = (pdf: Uint8Array, bytes: number) => {
  const text = Buffer.from(pdf).toString("latin1")
  const table = text.lastIndexOf("xref\n")
  const start = text.lastIndexOf("startxref\n")
  const filler = Buffer.concat([
    Buffer.from(`999 0 obj\n<< /Length ${bytes} >>\nstream\n`, "latin1"),
    Buffer.alloc(bytes, " "),
    Buffer.from("\nendstream\nendobj\n", "latin1")
  ])
  return Buffer.concat([
    Buffer.from(text.slice(0, table), "latin1"),
    filler,
    Buffer.from(`${text.slice(table, start)}startxref\n${table + filler.length}\n%%EOF\n`, "latin1")
  ])
}

/** A page sent without a type, mostly a comment, whose script writes its text, of `mebibytes` and more. */
const untypedOf = (mebibytes: number, title: string) =>
  Buffer.concat([
    Buffer.from(
      `<!doctype html><meta charset=utf-8><title>${title}</title><p id="long">A long page</p><p id=s></p>` +
        "<script>s.textContent = 'Written by its script'</script><!--"
    ),
    longComment(Fetcher.mebibyte * mebibytes),
    Buffer.from("-->")
  ])

/**
 * About `bytes` bytes of a comment's text, each character `€`, three bytes
 * in UTF-8 and one character read: a page past what a browser Mode hands
 * the browser, counted in bytes, whose HTML is still within what Content
 * parses, counted in characters (`maxFormatsLength`), as a page of spaces
 * as long would not be.
 */
const longComment = (bytes: number) => Buffer.alloc(Math.floor(bytes / 3) * 3, "\u20ac")

// A PDF with no text, as a scan is.
const scannedPdf = {
  status: 200,
  type: "application/pdf",
  body: pdfOf({ title: "Scanned letter", pages: [{ image: true }] })
}
const reportMarkdown = [
  "# Rivers of Europe",
  "The Danube rises in the Black Forest and flows east through ten countries, past Vienna and Budapest, before it reaches the Black Sea.",
  "## Where they end",
  // One list, each item keeping its label: the numbers too, which Markdown escapes.
  "- The Danube reaches the Black Sea.\n- The Rhine reaches the North Sea.\n- 1\\. Find the river.\n- 2\\. Read its length."
].join("\n\n")
const reportText = [
  "Rivers of Europe",
  "The Danube rises in the Black Forest and flows east through ten countries, past Vienna and Budapest, before it reaches the Black Sea.",
  "Where they end",
  "The Danube reaches the Black Sea.\nThe Rhine reaches the North Sea.\n1. Find the river.\n2. Read its length."
].join("\n\n")

/**
 * The types Chrome saves as a file, under which servers send PDFs, each with
 * the paths that send a PDF and a zip's start under it.
 */
const savedTypes = [
  "application/octet-stream",
  "binary/octet-stream",
  "application/x-pdf",
  "application/force-download"
].map((type) => ({ type, reportPath: `/report-as/${type}`, archivePath: `/archive-as/${type}` }))

/** A zip's first kilobyte. */
const zipStart = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), Buffer.alloc(1020)])

const html = (status: number, body: string, headers: Readonly<Record<string, string>> = {}) => ({
  status,
  type: "text/html",
  body,
  headers
})

// The page of `/held-article`, as the server sends it: its stylesheet, image
// and script, and the browser's own favicon, are asked for only if it renders.
const heldArticle = page(
  `<article><h1>Rivers of Europe</h1><p>${paragraph}</p><img src="/held-image.png"><script src="/held-script.js"></script></article>`,
  "<title>Rivers</title><link rel=\"stylesheet\" href=\"/held-style.css\">"
)

const onePixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
)

// Redirects that set a cookie each, to an article, one chain for each Mode.
// A chain of redirects for each Mode, and one for a reference navigation
// that DevTools does not intercept: a diagnostic attempt's.
const redirectChains = Object.fromEntries((["http", "headless", "reference"] as const).flatMap((mode) => [
  [`/${mode}-hop-1`, { status: 302, body: "", headers: { location: `/${mode}-hop-2`, "set-cookie": "first=1" } }],
  [`/${mode}-hop-2`, { status: 307, body: "", headers: { location: `/${mode}-hop-3`, "set-cookie": "second=2" } }],
  [`/${mode}-hop-3`, html(200, page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`))]
]))

const arrival = html(
  200,
  page(
    "<h1>Arrival</h1><p id='arrival'></p><script>document.getElementById('arrival').textContent = 'Arrived from (' + document.referrer + ') as page ' + history.length + ' of its tab'</script>"
  )
)

// The pages of a local site, and an IP echo endpoint.
/**
 * A page's script that takes memory until the renderer's V8 heap runs out,
 * which crashes the renderer in a browser that gives it little.
 */
const outOfMemory = "const kept = []; for (;;) kept.push(new Array(1_000_000).fill(Math.random()))"

const site = makeTextSite({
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
  // More unclosed elements than the 4,096 Xrio parses open at once, with
  // `<html>` and `<body>` beneath them. Chrome places elements past 512
  // levels beside their parent, so the page it shows nests no deeper.
  "/deep": html(200, page(`${"<div>".repeat(4096)}Bottom`)),
  // A page longer than the HTML Content parses, the Formats' bound.
  "/long": html(200, page("a".repeat(maxFormatsLength))),
  // Text whose document, as a browser shows it, passes that bound, though
  // the text is a fifth of it: `&` takes five characters there.
  "/long-text": { status: 200, type: "text/plain", body: "&".repeat(7_000_000) },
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
  // Read only by the test of the cache, which counts its requests.
  "/cached": html(200, page(`<article><h1>Kept</h1><p>${paragraph}</p></article>`)),
  // A refusal without a body, which the Fetch does not wait on.
  "/cached-refusal": html(403, ""),
  "/cached-slowly": html(200, page(`<article><h1>Kept slowly</h1><p>${paragraph}</p></article>`)),
  "/read-slowly": html(200, page(`<article><h1>Read slowly</h1><p>${paragraph}</p></article>`)),
  "/read-slowly-held": html(200, page(`<article><h1>Read slowly, held</h1><p>${paragraph}</p></article>`)),
  // Pages that say what their scripts read of how they were reached, one for each test that reads its request.
  ...Object.fromEntries(["/arrival-asked", "/arrival-diagnosed", "/arrival-default"].map((path) => [path, arrival])),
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
  // Pages that replace themselves but are no block: an article, and a site's
  // own long page for a refusal.
  "/diagnostic-self-replace": html(200, page(`<h1>First article</h1><p>${paragraph}</p>${selfReplace}`)),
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
class LocalSite extends Context.Service<LocalSite, {
  readonly origin: string
  readonly received: ReadonlyArray<Received>
}>()("test/LocalSite") {}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

class DiagnosticFixtureError extends Schema.TaggedError<DiagnosticFixtureError>()("DiagnosticFixtureError", {
  message: Schema.String
}) {}

/**
 * Site limits that hold no request. The local sites share the Site
 * 127.0.0.1, so that under the default limits each case would wait for the
 * turns of the cases before it, and for the holds their refusals and errors
 * bring.
 */
const unlimited: SiteLimitsSettings = {
  maxInFlight: 1_000,
  intervalMs: 0,
  backoffMs: 0,
  maxBackoffMs: 0,
  maxRetryAfterMs: 0
}

/** A location database, removed with the scope, that places 93.184.216.0/24 in Berlin. */
const berlinDatabase = temporaryFile(maxMindDb([["93.184.216.0/24", {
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
 * Guard opens loopback, where local sites stand in for the web.
 */
const engineLayer = (options: {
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
}) =>
  Layer.unwrap(Effect.gen(function*() {
    return Engine.layer({
      browser: {
        executablePath: options.browser ?? executablePath ?? "",
        screen: { width: 1920, height: 1080 },
        environment: options.environment ?? Browser.environmentFrom(process.env)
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
      ...(options.browserLimits === undefined ? {} : { browserLimits: options.browserLimits })
    })
  }))

/**
 * The Engine with the local site beside it, which stands in for the web.
 * `echo` gives the IP echo endpoint; the Engine has `siteLimits`, or else
 * none, Playbooks with `playbooks`, and its longest body `maxBodyMiB`, as
 * `engineLayer` takes them.
 */
const fetcherLayer = (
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

/**
 * The Fetcher of an Engine whose Proxy Source is a stand-in proxy, whose
 * first exits fail as `failingExits` says, in front of an IP echo endpoint
 * and a site, each over HTTPS on a port of its own, which the browser trusts
 * by their certificates. The endpoint answers with 93.184.216.34. `nowhere`
 * is a URL the proxy opens no tunnel to, where the site's `/away` redirects.
 * The Engine has `siteLimits`, or else none, and `rates`, or else none.
 */
const throughProxy = (
  failingExits: ReadonlyArray<FailingExit> = [],
  siteLimits?: SiteLimitsSettings,
  rates?: Cost.RatesSettings
) =>
  Effect.gen(function*() {
    const nowhere = `https://127.0.0.1:${unusedPort}/`
    const echo = yield* makeTlsTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\n" } })
    const httpsSite = yield* makeTlsTextSite({
      "/article": html(200, page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`)),
      "/blank": html(200, page("")),
      "/refused": html(403, page("<h1>Request refused</h1>")),
      // A page that shows no words, long enough to be read in a worker.
      "/blank-long": html(200, page(`<!-- ${"filler ".repeat(4_000)} -->`)),
      "/away": { status: 302, body: "", headers: { location: nowhere } },
      ...redirectChains
    })
    const refusingSite = yield* makeTlsRefusingSite
    const proxy = yield* makeFakeProxy({
      tunnels: {
        [`127.0.0.1:${echo.port}`]: echo.port,
        [`127.0.0.1:${httpsSite.port}`]: httpsSite.port,
        [`127.0.0.1:${refusingSite.port}`]: refusingSite.port
      },
      failingExits
    })
    const engine = yield* Layer.build(engineLayer({
      browser: yield* browserWith(executablePath ?? "", [
        `--ignore-certificate-errors-spki-list=${echo.pin},${httpsSite.pin},${refusingSite.pin}`
      ]),
      echoEndpoint: `${echo.origin}/trace`,
      proxySource: { url: `http://user-session-abc123:secret@127.0.0.1:${proxy.port}` },
      ...(siteLimits === undefined ? {} : { siteLimits }),
      ...(rates === undefined ? {} : { rates })
    }))
    return { fetcher: Context.get(engine, Fetcher.Fetcher), proxy, httpsSite, refusingSite, nowhere }
  })

/** How long, in milliseconds, the cache's files take to read and to write, for the tests that slow them. */
interface CacheDelays {
  read: number
  write: number
}

/** Whether `path` is one of the cache's files, kept or being written, on any system. */
const isCacheFile = (path: string) =>
  basename(dirname(path)) === "cache" && (path.endsWith(".json") || path.endsWith(".partial"))

/**
 * This machine's file system, but slow to read and write the files of the
 * cache, by `delays` as they are when each read or write starts.
 */
const slowCacheFiles = (delays: CacheDelays) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      return FileSystem.FileSystem.of({
        ...fileSystem,
        readFileString: (path, encoding) =>
          isCacheFile(path)
            ? Effect.delay(fileSystem.readFileString(path, encoding), Duration.millis(delays.read))
            : fileSystem.readFileString(path, encoding),
        writeFileString: (path, data, options) =>
          isCacheFile(path)
            ? Effect.delay(fileSystem.writeFileString(path, data, options), Duration.millis(delays.write))
            : fileSystem.writeFileString(path, data, options)
      })
    })
  )

/** The header with which the Relay passes `user` and the password on to the Proxy Source. */
const credentials = (user: string) => `Proxy-Authorization: Basic ${Buffer.from(`${user}:secret`).toString("base64")}`

const retryMessage = "The attempt's page was not ok, so the Retry Rules try again"

/** The end of an attempt the browser failed, which a new Session follows. */
const browserFailedMessage = "The browser failed the attempt's page, so the Fetch tries again in a new Session"

/** What `effect` gives, with the messages it logged. */
const logging = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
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
 * Rules wait it logged, and each attempt it logged, as their lines'
 * annotations record them. `make` is given the starts as they are logged, so
 * that it can act once a wait has begun.
 */
const waitsOf = <A, E, R>(
  make: (logged: { readonly began: ReadonlyArray<Readonly<Record<string, unknown>>> }) => Effect.Effect<A, E, R>
) =>
  Effect.gen(function*() {
    const began: Array<Readonly<Record<string, unknown>>> = []
    const waits: Array<Readonly<Record<string, unknown>>> = []
    const attempts: Array<Readonly<Record<string, unknown>>> = []
    const notBegun: Array<Readonly<Record<string, unknown>>> = []
    const started: Array<Readonly<Record<string, unknown>>> = []
    const stopped: Array<Readonly<Record<string, unknown>>> = []
    const logger = Logger.make((options) => {
      const message = String(options.message)
      const { action, attempt, drawn, mode, outcome, reason, requestId, startedAfterMs, tookMs, verdict, waitedMs } =
        options
          .fiber
          .getRef(
            References.CurrentLogAnnotations
          )
      if (message === "The Retry Rules' wait began") began.push({ drawn, verdict })
      if (message === "The Retry Rules' wait ended") waits.push({ drawn, outcome, verdict, waitedMs })
      if (message === retryMessage) attempts.push({ action, attempt, mode, tookMs, verdict })
      if (message === "The request's last attempt ended") {
        attempts.push({ attempt, mode, requestId, tookMs, verdict, ...(reason === undefined ? {} : { reason }) })
      }
      if (message === browserFailedMessage) attempts.push({ action, attempt, mode, reason, tookMs, verdict })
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
    return { value, began, waits, attempts, notBegun, started, stopped }
  })

const request = Schema.decodeUnknownEffect(FetchRequest)

/**
 * `browser`, the browser under test unless named, through a wrapper in
 * `directory` that passes the driver's commands, which the browser reads on
 * fd 3, through `filter`, and, with `answersFilter`, the browser's answers and
 * events, which it writes on fd 4, through that: each a Perl program, run with
 * `marker` and the wrapper's process, the same for both of one browser, as its
 * arguments, that reads each message from its input and prints those to
 * pass. The commands' substitution closes fd 4, the event
 * pipe, as `diagnosedThroughABrowserExit`'s does, and the answers' closes fd
 * 3, so that neither holds the other's pipe.
 */
const browserReadingThrough = (
  directory: string,
  filter: ReadonlyArray<string>,
  marker: string,
  browser = executablePath ?? "",
  answersFilter?: ReadonlyArray<string>
) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    // Each message ends with a NUL, and is passed on at once.
    const program = (name: string, lines: ReadonlyArray<string>) =>
      Effect.as(
        fileSystem.writeFileString(
          `${directory}/${name}`,
          ["$/ = \"\\0\";", "$| = 1;", "sub mark { open(my $file, '>', $_[0]); close($file); }", ...lines]
            .join("\n") + "\n"
        ),
        `${directory}/${name}`
      )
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

/** A command that creates a BrowserContext, a Session's own or its Exit IP check's, as a Perl pattern. */
const creatingAContext = String.raw`/"method":"(?:Target\.createBrowserContext|Xrio\.createSessionContext)"/`

/**
 * A diagnosis of an article that waits for a selector it never has, in
 * an Engine whose browser is killed once that wait has begun, with
 * `maxAttempts`.
 */
const diagnosedThroughABrowserExit = (maxAttempts: number) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-diagnostic-exit-" })
    const wrapper = `${directory}/browser`
    const processFile = `${directory}/process`
    const commandsFile = `${directory}/commands`
    // The browser reads the driver's commands on fd 3; tee keeps a copy.
    // The driver sees the browser gone only when fd 4, the event pipe,
    // reaches its end, so the substitution closes it before it becomes
    // tee: neither tee nor a shell left behind by an older Bash holds it.
    // The close is a command of its own because Bash 3.2 keeps a saved
    // copy of fd 4 for a redirection on the exec of tee itself.
    yield* fileSystem.writeFileString(
      wrapper,
      [
        "#!/usr/bin/env bash",
        `printf '%s' "$$" > ${quote(processFile)}`,
        `exec 3< <(exec 4>&-; exec tee ${quote(commandsFile)} <&3)`,
        `exec ${quote(executablePath ?? "")} "$@"`
      ].join("\n") + "\n"
    )
    yield* fileSystem.chmod(wrapper, 0o700)
    const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
    const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
    const { origin } = yield* LocalSite
    const diagnosticRequest = yield* request({
      url: `${origin}/article`,
      timeoutMs: 20_000,
      retryRules: { maxAttempts }
    })
    const options = new DiagnosticOptions({
      loadTimeoutMs: 3_000,
      networkIdleTimeoutMs: 1_000,
      assertionTimeoutMs: 15_000,
      selector: "#never"
    })
    const query = `"selector":${JSON.stringify(options.selector)}`
    const result = yield* Effect.gen(function*() {
      const fetcher = yield* Fetcher.Fetcher
      const operations = yield* Effect.all({
        attempt: fetcher.diagnose(diagnosticRequest, options),
        exit: Effect.gen(function*() {
          // The Fetcher asks for the selector only once it has captured
          // the page and waited for the network: its first such command
          // is sent once the assertion wait has begun.
          yield* eventually(
            () => existsSync(commandsFile) && readFileSync(commandsFile, "utf8").includes(query),
            Duration.millis(diagnosticRequest.timeoutMs)
          )
          const processId = yield* Schema.decodeUnknownEffect(Schema.Int.check(Schema.isGreaterThan(0)))(
            Number(yield* fileSystem.readFileString(processFile))
          )
          yield* Effect.try({
            try: () => process.kill(processId, "SIGKILL"),
            catch: (error) => new DiagnosticFixtureError({ message: String(error) })
          })
        })
      }, { concurrency: 2 })
      return operations.attempt
    }).pipe(Effect.provide(
      Engine.layer({
        browser: {
          executablePath: wrapper,
          screen: { width: 1920, height: 1080 },
          environment: Browser.environmentFrom(process.env)
        },
        locationDatabase: database,
        stateDirectory,
        echoEndpoint: `${origin}/trace`,
        allow: ["127.0.0.1"]
      }).pipe(Layer.fresh)
    ))
    return result
  })

/**
 * The error of the first of up to 20 Fetches of `url` that the Site's hold
 * fails, a second apart: the hold begins once the browser has reported the
 * answer that brings it. A Fetch the Site is not yet held for loads.
 */
const firstHold = (url: string) =>
  Effect.gen(function*() {
    const fetcher = yield* Fetcher.Fetcher
    for (let attempt = 0; attempt < 20; attempt++) {
      const result = yield* Effect.result(fetcher.fetch(yield* request({ url })))
      if (Result.isFailure(result) && result.failure._tag === "Timeout") return result.failure
      yield* Effect.sleep("1 second")
    }
    return assert.fail(`no Fetch of ${url} was held`)
  })

/** Fetches a path of the local site. */
/** A refused page asked for with its Screenshot, of a browser that fails or never answers each capture. */
/**
 * An Engine on a browser that keeps its Screenshots as `keeps` says
 * (`keepingCaptures`), and a Fetch through it of a page of the local site,
 * in Markdown, with its Screenshot, in one attempt.
 */
const keptCaptures = (keeps: KeptCaptures) =>
  Effect.gen(function*() {
    const { origin, received } = yield* site
    const browser = yield* keepingCaptures(executablePath ?? "", keeps)
    const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace`, browser }))
    const fetcher = Context.get(engine, Fetcher.Fetcher)
    // A path of the local site, or a URL of another.
    const fetchOf = (path: string, fields: Readonly<Record<string, unknown>> = {}) =>
      Effect.flatMap(
        request({
          url: path.startsWith("http") ? path : `${origin}${path}`,
          formats: ["markdown"],
          screenshot: {},
          // One attempt, which the Retry Rules do not act on.
          retryRules: { blocked: [] },
          timeoutMs: 10_000 * timeScale,
          ...fields
        }),
        fetcher.fetch
      )
    /** How many requests the local site has received for `path`. */
    const requestsOf = (path: string) => received.filter(({ line }) => line.startsWith(`GET ${path} `)).length
    return { fetchOf, requestsOf }
  })

/** That `refused` is `Blocked`, of one attempt at a thin 403 that says `text`, with its page and no Screenshot. */
const assertBlockedWithoutImage = (refused: { readonly _tag: string; readonly message: string }, text: string) => {
  const blocked = refused instanceof Blocked ? refused : undefined
  assert.deepStrictEqual(
    [refused._tag, blocked?.verdict, blocked?.status, blocked?.attempts],
    ["Blocked", "blocked", 403, 1],
    refused.message
  )
  assert.include(blocked?.page?.markdown ?? "", text)
  assert.notProperty(blocked?.page, "screenshot")
}

const fetchPath = (path: string, fields: Readonly<Record<string, unknown>> = {}) =>
  Effect.gen(function*() {
    const fetcher = yield* Fetcher.Fetcher
    const { origin } = yield* LocalSite
    return yield* fetcher.fetch(yield* request({ url: `${origin}${path}`, ...fields }))
  })

/** The Mode, Verdict and attempts of a Fetch of the local site's article, with these `fields`. */
const articleModeOf = (fields: Readonly<Record<string, unknown>>) =>
  Effect.map(fetchPath("/article", fields), ({ meta }) => [meta.mode, meta.verdict, meta.attempts])

/**
 * Runs a diagnostic attempt on `url` with the tests' budgets, changed by
 * `fields`, its request changed by `requestFields`.
 */
const fetcherDiagnose = Effect.fn("test.fetcherDiagnose")(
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

const diagnostic = Effect.fn("test.diagnostic")(
  function*(path: string, fields: Readonly<Record<string, unknown>> = {}) {
    const { origin } = yield* LocalSite
    return yield* fetcherDiagnose(`${origin}${path}`, fields)
  }
)

/** The headers, in lower case, of the one request the site received for `path`. */
const headersOf = (received: ReadonlyArray<Received>, path: string) => {
  const sent = received.filter(({ line }) => line.startsWith(`GET ${path} `))
  assert.lengthOf(sent, 1, path)
  return sent[0]?.headers.map((header) => header.toLowerCase()) ?? []
}

/** The notes of a diagnosis on the attempts before its last, which the Retry Rules acted on. */
const retried = (notes: ReadonlyArray<string>) => notes.filter((note) => note.startsWith("attempt "))

/** The cookie header, in lower case, each request the site received for `path` carried, in order. */
const cookiesOf = (received: ReadonlyArray<Received>, path: string) =>
  received.filter(({ line }) => line.startsWith(`GET ${path} `)).map(({ headers }) =>
    headers.map((header) => header.toLowerCase()).find((header) => header.startsWith("cookie:"))
  )

/** The client hints among a request's headers, in lower case, and its other headers, each in order. */
const hints = (headers: ReadonlyArray<string>) => headers.filter((header) => header.startsWith("sec-ch-ua"))
const rest = (headers: ReadonlyArray<string>) => headers.filter((header) => !header.startsWith("sec-ch-ua"))

/**
 * A thin refusal that, once loaded, adds an image from `stalled`, a site whose
 * answers never end, so that the page's network never goes quiet.
 */
const refusalNeverQuiet = (stalled: string) =>
  page(
    "<h1>Access denied</h1><script>addEventListener(\"load\", () => { document.body.append(Object.assign(new Image(), "
      + `{ src: "${stalled}" })) })</script>`
  )

/**
 * A site that refuses its first `refusals` requests for its page with
 * `refusal`, of `type`, setting a cookie, as a site may refuse a Session, and
 * serves the article to every request after them; with the statuses it
 * answered the page's requests with, and the cookies each request carried.
 */
const refusingFirst = (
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
const refusingEvery = (more = "") =>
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
const lateMs = 1_500 * timeScale

/** A script that runs `script` `ms` milliseconds after the page's load event. */
const runAfterLoad = (ms: number, script: string) =>
  `<script>addEventListener("load", () => setTimeout(() => { ${script} }, ${ms}))</script>`

/**
 * A site whose pages change after their default wait has ended, each in its
 * own way, so that a wait condition can wait for the change; with the URL of
 * each request it received, its query included. Their scripts write their
 * text in parts, so that their HTML holds it only once it is written.
 */
const makeWaitingSite = Effect.gen(function*() {
  const received: Array<string> = []
  const pages: Readonly<Record<string, readonly [number, string]>> = {
    "/late": [
      200,
      page(
        `<h1>Waiting</h1><p>${paragraph}</p>${
          runAfterLoad(
            lateMs,
            "document.body.append(Object.assign(document.createElement('p'), { id: 'late', textContent: 'Late ' + 'paragraph' }))"
          )
        }`
      )
    ],
    "/shown-late": [
      200,
      page(
        `<h1>Price</h1><p>${paragraph}</p><div id="price" style="display: none">Loading</div>${
          runAfterLoad(
            lateMs,
            "const price = document.getElementById('price'); price.textContent = 'Price: ' + '10 euros'; price.style.display = 'block'"
          )
        }`
      )
    ],
    "/hidden": [
      200,
      page(`<h1>Price</h1><p>${paragraph}</p><div id="price" style="visibility: hidden">10 euros</div>`)
    ],
    // Its data comes in a request that takes `lateMs`, while the default wait allows two open.
    "/data-late": [
      200,
      page(
        `<h1>Data</h1><p>${paragraph}</p><p id="data">Loading</p><script>fetch("/slow-data").then((response) => response.text()).then((text) => { document.getElementById("data").textContent = text })</script>`
      )
    ],
    "/never-quiet": [200, page(`<h1>Streaming</h1><p>${paragraph}</p><script>fetch("/hang")</script>`)],
    // A frame whose own request never ends, while the page's own requests are done.
    "/framed": [200, page(`<h1>Framed</h1><p>${paragraph}</p><iframe src="/frame-never-quiet"></iframe>`)],
    "/frame-never-quiet": [200, page(`<p>Frame</p><script>fetch("/hang")</script>`)],
    "/replaced-late": [
      200,
      page(`<h1>First document</h1><p>${paragraph}</p>${runAfterLoad(lateMs, "location.replace('/replacement')")}`)
    ],
    "/replacement": [203, page(`<h1>Replacement document</h1><p>${paragraph}</p>`)],
    // Its script stops its renderer's main thread for good, so that the browser answers no read of its document.
    "/hangs-late": [200, page(`<h1>Hanging</h1><p>${paragraph}</p>${runAfterLoad(lateMs, "for (;;) {}")}`)],
    "/refused": [403, page("<h1>Access denied</h1>")]
  }
  const server = createServer((incoming, response) => {
    const url = incoming.url ?? "/"
    received.push(url)
    const path = new URL(url, "http://127.0.0.1").pathname
    if (path === "/slow-data") {
      setTimeout(() => response.writeHead(200, { "content-type": "text/plain" }).end("Data from the server"), lateMs)
      return
    }
    // Never answered, so that the page keeps a request open.
    if (path === "/hang") return
    const [status, body] = pages[path] ?? [404, page("<h1>Not found</h1>")]
    response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(body)
  })
  return { origin: `http://127.0.0.1:${yield* listen(server, new Set())}`, received }
})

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
 * sees (`logInput`), its frame to it too. With the URL of each request it
 * received, its query included.
 */
const makeActingSite = Effect.gen(function*() {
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
      : pathname === "/searched"
      ? [201, page(`<h1>Searched for ${searchParams.get("q") ?? ""}</h1><p>${paragraph}</p>`)]
      : pathname === "/refused"
      ? [403, page("<h1>Access denied</h1>")]
      : pathname === "/refused-moving"
      // As a check in the browser does once it passes; the slow document takes its time from this page's query.
      ? [403, page(`<h1>Access denied</h1>${runAfterLoad(1_000, "location.replace('/slow-document')")}`)]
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
      : [404, page("<h1>Not found</h1>")]
    response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(body)
  })
  return { origin: `http://127.0.0.1:${yield* listen(server, new Set())}`, received }
})

/**
 * A site whose pages crash their renderer, by taking memory until its V8
 * heap runs out in a browser that gives it little: each path that starts with
 * `/crashes-once` the first time it is loaded, and is an article after, each
 * that starts with `/crashes-once-waiting` three seconds after its first
 * page's script runs, once the Fetch, done loading that page, checks its
 * wait condition or a diagnosis its assertion; `/crashes-once-busy` two
 * seconds after its first page's script runs, which leaves a request in
 * flight, `/never`, that is never answered; `/crashes-on-click` once its
 * button is clicked; and `/out-of-memory` every time. With how many requests
 * each path received.
 */
const makeCrashingSite = Effect.gen(function*() {
  const received = new Map<string, number>()
  const article = `<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`
  const server = createServer((incoming, response) => {
    const { pathname } = new URL(incoming.url ?? "/", "http://127.0.0.1")
    const count = (received.get(pathname) ?? 0) + 1
    received.set(pathname, count)
    // Asked for by `/crashes-once-busy`, and never answered.
    if (pathname === "/never") return
    const body = pathname.startsWith("/crashes-once-busy")
      ? page(
        count === 1
          ? `<p>Busy</p><script>fetch("/never"); setTimeout(() => { ${outOfMemory} }, 2000)</script>`
          : article
      )
      : pathname.startsWith("/crashes-once-waiting")
      ? page(count === 1 ? `<p>Waiting</p><script>setTimeout(() => { ${outOfMemory} }, 3000)</script>` : article)
      : pathname.startsWith("/crashes-once")
      ? page(count === 1 ? `<script>${outOfMemory}</script>` : article)
      : pathname === "/crashes-on-click"
      ? page(`${article}<button id="crash" onclick="${outOfMemory}">Crash</button>`)
      : pathname === "/out-of-memory"
      ? page(`<script>${outOfMemory}</script>`)
      : undefined
    response.writeHead(body === undefined ? 404 : 200, { "content-type": "text/html; charset=utf-8" })
      .end(body ?? page("<h1>Not found</h1>"))
  })
  return {
    origin: `http://127.0.0.1:${yield* listen(server, new Set())}`,
    received: (path: string) => received.get(path) ?? 0
  }
})

/**
 * A site whose page has globals of its own and reports what its own world
 * sees: a click on `#look` writes, in `#seen`, the globals its window gained
 * since it loaded, and whether `fromCaller`, `declared` and `alsoCaller` are
 * there; `#mark` is text for a script to change. Links go on to a document
 * of its own and to a refusal. With the URL of each request it received.
 */
const makeScriptingSite = Effect.gen(function*() {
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
 * A script that returns arrays `depth` deep, one within another. It builds
 * them as it runs: written out as one literal, the parser recurses through
 * each level, and how many levels its stack holds depends on how the browser
 * was built, well under 1,001 in some: Chrome for Testing 156 on Linux ran
 * out of stack at 898 when a page's own script parsed it.
 */
const nestedScript = (depth: number) =>
  `let value = []; for (let level = 1; level < ${depth}; level++) value = [value]; return value`

/** A script that returns a string of `count` million characters. */
const megabytes = (count: number) => `return "x".repeat(${count * 1_000_000})`

/** The lines a page of the acting site logged (`logInput`), as its HTML holds them. */
const loggedIn = (rawHtml: string | undefined) =>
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
const assertSameHops = (received: ReadonlyArray<Received>, xrioBrowser: boolean) => {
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
const viewportIn = (text: string | undefined) => {
  const [width = 0, height = 0, clientWidth = 0, ratio = 0] = (/Viewport ([\d. ]+)/.exec(text ?? "")?.[1] ?? "")
    .trim().split(" ").map(Number)
  return { width, height, clientWidth, ratio }
}

/** A Screenshot's format and size, and the size its PNG's own header gives. */
const shapeOf = (screenshot: Screenshot | undefined) =>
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
const assertShows = (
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
const tallestDrawn = (height: number, read: ReturnType<typeof viewportIn>) => height * read.width / read.clientWidth + 2

/** How a Fetch ended: `ok` for a response, whatever its Verdict, or its error's tag. */
const ended = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.match({ onFailure: (error) => error._tag, onSuccess: () => "ok" }))

/** What `sent` requests were, every header with its value, but for which of the two paths they asked for. */
const shape = (sent: ReadonlyArray<Received>) =>
  sent.map(({ headers, line }) => ({ line: line.replace(/^GET \/playbook-(empty|full) /, "GET /playbook "), headers }))

// Sites only these tests' Playbooks know, which no request may name.
const knownOnlyToPlaybooks = ["pinned-only.example", "learned-only.example"]

/**
 * The Fetcher and the Playbooks of an Engine on the local site, with
 * `playbooks`, whose browser records the arguments of each launch.
 */
const headedEngine = (playbooks: PlaybookSettingsInput = {}) =>
  Effect.gen(function*() {
    const { origin, received } = yield* site
    const recording = yield* recordingLaunches(executablePath ?? "")
    const engine = yield* Layer.build(
      engineLayer({ echoEndpoint: `${origin}/trace`, browser: recording.path, playbooks })
    )
    // Whether each launch was headless, and whether it was on its own X server.
    const launched = Effect.map(
      recording.launches,
      (launches) => launches.map((launch) => [launch.includes("--headless"), launch.includes("--ozone-platform=x11")])
    )
    return {
      fetcher: Context.get(engine, Fetcher.Fetcher),
      playbooks: Context.get(engine, Playbooks),
      origin,
      received,
      launched
    }
  })

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), { excludeTestServices: true })(
    "and a working echo endpoint",
    (it) => {
      it.effect("arrives from a referer as a link on its page opened in a new tab, in Xrio Browser alone", () =>
        Effect.gen(function*() {
          const { origin, received } = yield* LocalSite
          const referer = `${origin.replace("127.0.0.1", "localhost")}/results?q=rivers`
          // What Chrome's default referrer policy keeps for another origin.
          const sentReferer = `${new URL(referer).origin}/`
          const fetched = yield* Effect.result(
            fetchPath("/arrival-asked", { referer, formats: ["text"], fullPage: true })
          )
          const diagnosed = yield* Effect.result(
            fetcherDiagnose(`${origin}/arrival-diagnosed`, { networkIdleTimeoutMs: 0, assertionTimeoutMs: 0 }, {
              referer
            })
          )
          if (!(yield* isXrioBrowserAt(executablePath ?? ""))) {
            // Any other Chrome would send it with `Sec-Fetch-Site: none`, so neither page is asked for.
            assert.isTrue(Result.isFailure(fetched) && fetched.failure._tag === "InvalidRequest")
            assert.isTrue(Result.isFailure(diagnosed) && diagnosed.failure._tag === "InvalidRequest")
            assert.isEmpty(received.filter(({ line }) => line.startsWith("GET /arrival-asked ")))
            assert.isEmpty(received.filter(({ line }) => line.startsWith("GET /arrival-diagnosed ")))
            return
          }
          const read = `Arrived from (${sentReferer}) as page 1 of its tab`
          assert.include(Result.isSuccess(fetched) ? fetched.success.data.text : "", read)
          assert.include(Result.isSuccess(diagnosed) ? diagnosed.success.html : "", read)
          for (const path of ["/arrival-asked", "/arrival-diagnosed"]) {
            const headers = headersOf(received, path)
            assert.include(headers, `referer: ${sentReferer}`, path)
            assert.include(headers, "sec-fetch-site: cross-site", path)
          }
        }))

      it.effect("arrives from Google's results at an http page too, under the results page's policy, in Xrio Browser alone", () =>
        Effect.gen(function*() {
          const { received } = yield* LocalSite
          const fetched = yield* fetchPath("/arrival-default", { formats: ["text"], fullPage: true })
          // Google's results page sends its origin alone, to an http page too,
          // where Chrome's default policy, from an https page, sends nothing.
          const xrioBrowser = yield* isXrioBrowserAt(executablePath ?? "")
          assert.include(
            fetched.data.text,
            xrioBrowser
              ? "Arrived from (https://www.google.com/) as page 1 of its tab"
              : "Arrived from () as page 2 of its tab"
          )
          const referer = headersOf(received, "/arrival-default").find((header) => header.startsWith("referer:"))
          assert.strictEqual(referer, xrioBrowser ? "referer: https://www.google.com/" : undefined)
        }))

      it.effect("does not retain completed cross-site frame requests in the main-frame idle counter", () =>
        Effect.gen(function*() {
          const result = yield* diagnostic("/diagnostic-cross-frame")
          assert.strictEqual(result.status, 200)
          assert.notInclude(result.notes, "network idle timed out")
        }))

      it.effect("reports a late transport failure without retaining the previous document's status", () =>
        Effect.gen(function*() {
          const result = yield* diagnostic("/diagnostic-failed-redirect", {
            selector: "#never",
            assertionTimeoutMs: 1_500
          })
          assert.strictEqual(result.url, "http://127.0.0.1:1/unreachable")
          assert.isUndefined(result.status)
          assert.strictEqual(result.verdict, "error")
          assert.strictEqual(result.error?.type, "NavigationFailed")
          assert.include(result.error?.message ?? "", "ERR_UNSAFE_PORT")
        }))

      it.effect("retains an observed article and timings when an assertion operation fails", () =>
        Effect.gen(function*() {
          // A selector the browser cannot read, which is the caller's mistake.
          const result = yield* diagnostic("/article", { selector: "[" })
          assert.include(result.html, "old stone bridges")
          assert.strictEqual(result.status, 200)
          assert.deepStrictEqual(result.error, {
            type: "InvalidRequest",
            message: "The browser cannot read the selector ["
          })
          assert.strictEqual(result.verdict, "error")
          assert.isAbove(result.timingsMs.page, 0)
        }))

      it.effect("retains observed HTML when its own browser process exits during an assertion wait", () =>
        Effect.scoped(Effect.gen(function*() {
          // One attempt: a browser that exits is the browser's own failure,
          // which another attempt would meet in a new browser; this reads
          // what the attempt it ended retained.
          const { value: result, attempts } = yield* waitsOf(() => diagnosedThroughABrowserExit(1))
          // Its record gives the browser's failure, which has no Verdict, though the result's is `error`.
          assert.deepStrictEqual(
            attempts.map(({ attempt, reason, verdict }) => ({ attempt, reason, verdict })),
            [{ attempt: 1, reason: "the browser's connection closed", verdict: undefined }]
          )
          assert.include(result.html, "old stone bridges")
          assert.strictEqual(result.status, 200)
          assert.strictEqual(result.verdict, "error")
          assert.strictEqual(result.error?.type, "Internal")
          // The exit ended the wait, rather than its timeout, as the browser's failure, which the attempt notes.
          assert.notInclude(result.notes, "assertion did not appear within the wait")
          assert.include(result.notes, "the browser failed the attempt; retained the last observed document")
          assert.isAbove(result.timingsMs.page, 0)
        })))

      it.effect("tries a page whose browser exited again in a new Session, in the browser that replaces it", () =>
        Effect.scoped(Effect.gen(function*() {
          // The lost connection is the browser's failure, which the second attempt does not meet: it reads the
          // article in the browser launched in place of the one that exited, and waits out its assertion there.
          const { value: result, attempts, started } = yield* waitsOf(() => diagnosedThroughABrowserExit(2))
          assert.deepStrictEqual([result.status, result.verdict, result.error], [200, "ok", undefined])
          // Each attempt began and ended in the log: the first as the browser's failure, the second as the last.
          assert.deepStrictEqual(started.map(({ attempt }) => attempt), [1, 2])
          assert.deepStrictEqual(
            attempts.map(({ attempt, action, reason, verdict }) => ({ attempt, action, reason, verdict })),
            [
              { attempt: 1, action: "new-session", reason: "the browser's connection closed", verdict: undefined },
              { attempt: 2, action: undefined, reason: undefined, verdict: "ok" }
            ]
          )
          assert.include(result.html, "old stone bridges")
          assert.match(
            result.notes[0] ?? "",
            /^attempt 1 failed in the browser, as the browser's connection closed, after \d+ ms; it took a new Session$/
          )
          assert.include(result.notes, "assertion did not appear within the wait")
        })))

      it.effect("records a diagnosis whose browser exits before its page is asked for as an attempt that did not begin", () =>
        Effect.scoped(Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-diagnostic-unbegun-" })
          // The first read of a page's frame is the diagnosis's document observer setting up, before its page is
          // asked for: the filter kills the browser there, by the wrapper's process, which the browser's is.
          const wrapper = yield* browserReadingThrough(directory, [
            "my $killed = 0;",
            "while (my $message = <STDIN>) {",
            String.raw`  if (!$killed && $message =~ /"method":"Page\.getFrameTree"/) {`,
            "    $killed = 1;",
            "    kill 'KILL', $ARGV[1];",
            "    next;",
            "  }",
            "  print $message;",
            "}"
          ], `${directory}/unused`)
          const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
          const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
          const { origin } = yield* LocalSite
          const { value: error, notBegun, started } = yield* waitsOf(() =>
            Effect.gen(function*() {
              const fetcher = yield* Fetcher.Fetcher
              return yield* Effect.flip(fetcher.diagnose(
                yield* request({ url: `${origin}/article`, timeoutMs: 20_000, retryRules: { maxAttempts: 1 } }),
                new DiagnosticOptions({ loadTimeoutMs: 5_000, networkIdleTimeoutMs: 1_000, assertionTimeoutMs: 0 })
              ))
            }).pipe(Effect.provide(
              Engine.layer({
                browser: {
                  executablePath: wrapper,
                  screen: { width: 1920, height: 1080 },
                  environment: Browser.environmentFrom(process.env)
                },
                locationDatabase: database,
                stateDirectory,
                echoEndpoint: `${origin}/trace`,
                allow: ["127.0.0.1"]
              }).pipe(Layer.fresh)
            ))
          )
          // The lost connection, before the page was asked for: no attempt began, and the one that did not gives
          // the browser's failure as the retry reads it, where it gave the error's tag.
          assert.strictEqual(error._tag, "Internal")
          assert.deepStrictEqual(started, [])
          assert.deepStrictEqual(notBegun.map(({ attempt, reason, verdict }) => ({ attempt, reason, verdict })), [
            { attempt: 1, reason: "the browser's connection closed", verdict: undefined }
          ])
        })))

      it.effect("tries a diagnosis whose browser exits before its page answers again in a new Session", () =>
        Effect.scoped(Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-diagnostic-start-" })
          // A browser that records its process, so that it can be killed: each launch, the replacement's included.
          const wrapper = `${directory}/browser`
          const processFile = `${directory}/process`
          yield* fileSystem.writeFileString(
            wrapper,
            ["#!/bin/sh", `printf '%s' "$$" > ${quote(processFile)}`, `exec ${quote(executablePath ?? "")} "$@"`]
              .join("\n") + "\n"
          )
          yield* fileSystem.chmod(wrapper, 0o700)
          // An article that answers its first request never, so that the attempt's navigation is still waiting
          // for it, inside the attempt's start, when its browser exits; and every later one at once.
          const asked = yield* Deferred.make<void>()
          let requests = 0
          const articles = createServer((incoming, response) => {
            // The browser's own requests, as for a favicon, are none of the article's.
            if (incoming.url !== "/article") {
              response.writeHead(404).end()
              return
            }
            requests++
            if (requests === 1) {
              Deferred.doneUnsafe(asked, Exit.void)
              return
            }
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
              .end(page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`))
          })
          const articleUrl = `http://127.0.0.1:${yield* listen(articles, new Set())}/article`
          const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
          const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
          const { origin } = yield* LocalSite
          const result = yield* Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const operations = yield* Effect.all({
              attempt: fetcher.diagnose(
                yield* request({ url: articleUrl, timeoutMs: 20_000, retryRules: { maxAttempts: 2 } }),
                new DiagnosticOptions({ loadTimeoutMs: 8_000, networkIdleTimeoutMs: 1_000, assertionTimeoutMs: 0 })
              ),
              exit: Effect.gen(function*() {
                yield* Deferred.await(asked)
                const processId = yield* Schema.decodeUnknownEffect(Schema.Int.check(Schema.isGreaterThan(0)))(
                  Number(yield* fileSystem.readFileString(processFile))
                )
                yield* Effect.try({
                  try: () => process.kill(processId, "SIGKILL"),
                  catch: (error) => new DiagnosticFixtureError({ message: String(error) })
                })
              })
            }, { concurrency: 2 })
            return operations.attempt
          }).pipe(Effect.provide(
            Engine.layer({
              browser: {
                executablePath: wrapper,
                screen: { width: 1920, height: 1080 },
                environment: Browser.environmentFrom(process.env)
              },
              locationDatabase: database,
              stateDirectory,
              echoEndpoint: `${origin}/trace`,
              allow: ["127.0.0.1"]
            }).pipe(Layer.fresh)
          ))
          assert.deepStrictEqual([result.status, result.verdict, result.error], [200, "ok", undefined])
          assert.include(result.html, "Rivers of Europe")
          assert.strictEqual(requests, 2)
          assert.match(
            result.notes[0] ?? "",
            /^attempt 1 failed in the browser, as the browser's connection closed, after \d+ ms; it took a new Session$/
          )
        })))

      it.effect("tries a Fetch whose browser exits while it waits for the network to go quiet again in a new Session", () =>
        Effect.scoped(Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-quiet-exit-" })
          // A browser that records its process, so that it can be killed: each launch, the replacement's included.
          const wrapper = `${directory}/browser`
          const processFile = `${directory}/process`
          yield* fileSystem.writeFileString(
            wrapper,
            ["#!/bin/sh", `printf '%s' "$$" > ${quote(processFile)}`, `exec ${quote(executablePath ?? "")} "$@"`]
              .join("\n") + "\n"
          )
          yield* fileSystem.chmod(wrapper, 0o700)
          // An article whose script asks for `/later`, which keeps the network busy the first time, never answered,
          // and is answered at once after.
          const asked = yield* Deferred.make<void>()
          let later = 0
          const server = createServer((incoming, response) => {
            if (incoming.url === "/article") {
              response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(
                `<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article><script>fetch("/later")</script>`
              ))
              return
            }
            if (incoming.url === "/later") {
              later++
              if (later === 1) {
                Deferred.doneUnsafe(asked, Exit.void)
                return
              }
            }
            response.writeHead(incoming.url === "/later" ? 200 : 404).end()
          })
          const port = yield* listen(server, new Set())
          const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
          const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
          const { origin } = yield* LocalSite
          const { meta } = yield* Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const operations = yield* Effect.all({
              fetched: fetcher.fetch(
                yield* request({
                  url: `http://127.0.0.1:${port}/article`,
                  timeoutMs: 20_000,
                  waitFor: { type: "networkQuiet" },
                  retryRules: { maxAttempts: 2 }
                })
              ),
              // Once the page's request is in flight, while the Fetch waits for the network to go quiet.
              exit: Effect.gen(function*() {
                yield* Deferred.await(asked)
                const processId = yield* Schema.decodeUnknownEffect(Schema.Int.check(Schema.isGreaterThan(0)))(
                  Number(yield* fileSystem.readFileString(processFile))
                )
                yield* Effect.try({
                  try: () => process.kill(processId, "SIGKILL"),
                  catch: (error) => new DiagnosticFixtureError({ message: String(error) })
                })
              })
            }, { concurrency: 2 })
            return operations.fetched
          }).pipe(Effect.provide(
            Engine.layer({
              browser: {
                executablePath: wrapper,
                screen: { width: 1920, height: 1080 },
                environment: Browser.environmentFrom(process.env)
              },
              locationDatabase: database,
              stateDirectory,
              echoEndpoint: `${origin}/trace`,
              allow: ["127.0.0.1"],
              playbooks: { probeShare: 0 }
            }).pipe(Layer.fresh)
          ))
          // The lost connection, the browser's failure, which the replacement browser does not meet: the page loads
          // there, with its request answered. The kill comes once the page's request is in flight, which may be
          // while the Fetch still navigates rather than in its wait for the network to go quiet; and a real browser
          // ends that wait at a closed connection by itself. So this shows the retry with a request in flight, not
          // the attempt's race with the browser's failure, which a browser that held the wait would need.
          assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 2])
          assert.strictEqual(later, 2)
        })))

      it.effect("notes a diagnosis whose connection closed on the driver's own defect as no failure of the browser's", () =>
        Effect.scoped(Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-diagnostic-defect-" })
          const asked = `${directory}/asked`
          // An article that adds a frame of its own a second after it loads, while the diagnosis waits for its
          // assertion.
          let articles = 0
          const server = createServer((incoming, response) => {
            if (incoming.url === "/article") {
              articles++
              writeFileSync(asked, "")
              response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(
                `<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article><script>addEventListener("load", () => setTimeout(() => { const frame = document.createElement("iframe"); frame.src = "/frame"; document.body.append(frame) }, 1000))</script>`
              ))
              return
            }
            response.writeHead(incoming.url === "/frame" ? 200 : 404, { "content-type": "text/html; charset=utf-8" })
              .end(page("<p>A frame</p>"))
          })
          const port = yield* listen(server, new Set())
          // The browser's report of that frame's commit reaches the driver with its params emptied, which the
          // document observer cannot read: its handler throws, and the connection closes on that defect of the
          // driver's.
          const wrapper = yield* browserReadingThrough(
            directory,
            ["while (my $message = <STDIN>) {", "  print $message;", "}"],
            asked,
            executablePath,
            [
              "my $broken = 0;",
              "while (my $message = <STDIN>) {",
              String
                .raw`  if (!$broken && -e $ARGV[0] && $message =~ /"method":"Page\.frameNavigated"/ && $message =~ /\/frame"/) {`,
              "    $broken = 1;",
              String.raw`    $message =~ s/"params":\{/"params":{},"withheld":{/;`,
              "  }",
              "  print $message;",
              "}"
            ]
          )
          const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
          const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
          const { origin } = yield* LocalSite
          const result = yield* Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            return yield* fetcher.diagnose(
              yield* request({ url: `http://127.0.0.1:${port}/article`, timeoutMs: 20_000 }),
              new DiagnosticOptions({
                loadTimeoutMs: 5_000,
                networkIdleTimeoutMs: 0,
                assertionTimeoutMs: 8_000,
                selector: "#never"
              })
            )
          }).pipe(Effect.provide(
            Engine.layer({
              browser: {
                executablePath: wrapper,
                screen: { width: 1920, height: 1080 },
                environment: Browser.environmentFrom(process.env)
              },
              locationDatabase: database,
              stateDirectory,
              echoEndpoint: `${origin}/trace`,
              allow: ["127.0.0.1"]
            }).pipe(Layer.fresh)
          ))
          // The Engine's own failure, in one Session, with the document read before it, noted as no browser's.
          assert.strictEqual(result.error?.type, "Internal")
          assert.include(result.html, "Rivers of Europe")
          assert.strictEqual(articles, 1)
          assert.include(result.notes, "the page could not be read any more; retained the last observed document")
          assert.isFalse(result.notes.some((note) => note.includes("browser failed")), result.notes.join("; "))
        })))

      it.effect("tries a diagnosis whose frame's set-up the browser refused in no other Session, though its page went away", () =>
        Effect.scoped(Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-diagnostic-set-up-" })
          const asked = `${directory}/asked`
          // An article that adds a frame of another site a second after it loads, its own target, while the
          // diagnosis waits for its assertion; and that frame.
          let articles = 0
          let port = 0
          const server = createServer((incoming, response) => {
            if (incoming.url === "/article") {
              articles++
              writeFileSync(asked, "")
              response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(
                `<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article><script>addEventListener("load", () => setTimeout(() => { const frame = document.createElement("iframe"); frame.src = "http://localhost:${port}/frame"; document.body.append(frame) }, 1000))</script>`
              ))
              return
            }
            response.writeHead(incoming.url === "/frame" ? 200 : 404, { "content-type": "text/html; charset=utf-8" })
              .end(page("<p>A frame</p>"))
          })
          port = yield* listen(server, new Set())
          // Once the article was asked for, the first command that sets up a target is renamed to one the browser
          // does not know, which it refuses: the frame's set-up fails while the frame is still there, the Engine's
          // failure, and the driver closes the page for it.
          const wrapper = yield* browserReadingThrough(directory, [
            "my $refused = 0;",
            "while (my $message = <STDIN>) {",
            String
              .raw`  if (!$refused && -e $ARGV[0] && $message =~ s/"method":"Target\.setAutoAttach"/"method":"Target.setAutoAttachRefused"/) {`,
            "    $refused = 1;",
            "  }",
            "  print $message;",
            "}"
          ], asked)
          const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
          const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
          const { origin } = yield* LocalSite
          const result = yield* Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            return yield* fetcher.diagnose(
              // No rule for an error, and attempts left: only the browser's failure could take another Session.
              yield* request({
                url: `http://127.0.0.1:${port}/article`,
                timeoutMs: 20_000,
                retryRules: { maxAttempts: 2, error: [] }
              }),
              new DiagnosticOptions({
                loadTimeoutMs: 5_000,
                networkIdleTimeoutMs: 1_000,
                assertionTimeoutMs: 8_000,
                selector: "#never"
              })
            )
          }).pipe(Effect.provide(
            Engine.layer({
              browser: {
                executablePath: wrapper,
                screen: { width: 1920, height: 1080 },
                environment: Browser.environmentFrom(process.env)
              },
              locationDatabase: database,
              stateDirectory,
              echoEndpoint: `${origin}/trace`,
              allow: ["127.0.0.1", "localhost"]
            }).pipe(Layer.fresh)
          ))
          assert.deepStrictEqual(result.error, { type: "NavigationFailed", message: "TARGET_NOT_SET_UP" })
          assert.strictEqual(articles, 1)
          assert.isFalse(result.notes.some((note) => note.includes("failed in the browser")), result.notes.join("; "))
        })))

      it.effect("retains a refused page and viewport JPEG without changing the Fetch error contract", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          // No action after the refusal, so that one attempt is read at once.
          const result = yield* fetcherDiagnose(`${origin}/diagnostic-refusal`, {}, { retryRules: { blocked: [] } })
          yield* Schema.decodeUnknownEffect(DiagnosticResult)(result)
          assert.deepStrictEqual([result.status, result.verdict, result.error], [403, "blocked", undefined])
          assert.include(result.html, "Request refused")
          const screenshot = Buffer.from(result.screenshotBase64 ?? "", "base64")
          assert.deepStrictEqual([...screenshot.subarray(0, 2)], [255, 216])
          assert.isAbove(screenshot.length, 1_000)
          assert.isAbove(result.timingsMs.session, 0)
          assert.isAtLeast(result.timingsMs.page, 500)
          assert.isAtLeast(result.timingsMs.total, result.timingsMs.session + result.timingsMs.page)
          // A block is waited for until the page's time is up, which leaves the
          // tenth of the Fetch's time that reading and rendering keep. A busy
          // Mac used up 0.3 s of 3 s, and once 0.6 s of 6 s, and ended the
          // Fetch as a Timeout; it used up to 0.31 s of 1 s of 10 s.
          const error = yield* Effect.flip(fetchPath("/diagnostic-refusal", { timeoutMs: 10_000 * timeScale }))
          assert.strictEqual(error._tag, "Blocked", error.message)
        }))

      it.effect("names the library device of a Session's Persona, and none for a Session that presents the machine", () =>
        Effect.gen(function*() {
          const result = yield* diagnostic("/article")
          yield* Schema.decodeUnknownEffect(DiagnosticResult)(result)
          // Where Sessions present Personas, a request that names no
          // operating system gets a Windows one; elsewhere, the machine.
          const persona = result.session.os !== machine
          const drawn = (yield* pinnedLibrary).entries.find((entry) => entry.device.id === result.session.personaId)
          assert.strictEqual(result.session.personaId !== undefined, persona)
          assert.strictEqual(drawn?.device.operatingSystem.name, persona ? "windows" : undefined)
        }))

      it.effect("pairs a late redirected document with its own HTTP response after an assertion wait", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          // No wait of the Retry Rules, so that the assertion's wait is the one that sees the redirect.
          const result = yield* fetcherDiagnose(`${origin}/diagnostic-late-redirect`, { selector: "#finished" }, {
            retryRules: { blocked: [] }
          })
          assert.deepStrictEqual([result.url, result.status, result.verdict], [`${origin}/diagnostic-final`, 201, "ok"])
          assert.include(result.html, "Visible destination content")
          assert.notInclude(result.html, "Checking")
          assert.deepStrictEqual(result.notes, [])
        }))

      it.effect("reads the document a refused page replaces itself with once its check passes, within the network-idle budget", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          for (const [path, status] of [["/diagnostic-challenge", 403], ["/diagnostic-challenge-429", 429]] as const) {
            const result = yield* diagnostic(path, { networkIdleTimeoutMs: 4_000 })
            assert.deepStrictEqual([result.url, result.status, result.verdict], [
              `${origin}/diagnostic-final`,
              201,
              "ok"
            ])
            assert.include(result.html, "Visible destination content")
            assert.deepStrictEqual(result.notes, [`the page navigated itself after its ${status}`])
          }
          // The Retry Rules' wait bounds the wait for the page to replace
          // itself: with no action after it, a refusal that never navigates
          // is read once the time the request gives the page runs out.
          const timeoutMs = 6_000 * timeScale
          const refused = yield* fetcherDiagnose(`${origin}/diagnostic-refusal`, { networkIdleTimeoutMs: 1_000 }, {
            timeoutMs,
            retryRules: { maxAttempts: 1 }
          })
          assert.deepStrictEqual([refused.status, refused.verdict, refused.notes], [403, "blocked", []])
          assert.isAtLeast(refused.timingsMs.total, timeoutMs * 0.9)
          assert.isBelow(refused.timingsMs.total, timeoutMs)
        }))

      it.effect("reads the page a check in a frame of another site lets through, at the same address", () =>
        Effect.gen(function*() {
          const { origin, served } = yield* makeBlockSite
          const result = yield* fetcherDiagnose(`${origin}/passed-in-a-frame`, { networkIdleTimeoutMs: 5_000 })
          assert.deepStrictEqual([result.url, result.status, result.verdict], [
            `${origin}/passed-in-a-frame`,
            200,
            "ok"
          ])
          assert.include(result.notes, "the page navigated itself after its 403")
          assert.deepStrictEqual(
            served.filter((entry) => entry.path === "/passed-in-a-frame").map((entry) => entry.status),
            [403, 200]
          )
        }))

      it.effect("reads a page with a CAPTCHA laid over it as captcha in a diagnostic attempt too", () =>
        Effect.gen(function*() {
          const { origin } = yield* makeBlockSite
          const result = yield* fetcherDiagnose(`${origin}/captcha-over-the-page`, { networkIdleTimeoutMs: 1_000 }, {
            timeoutMs: 6_000 * timeScale,
            retryRules: { maxAttempts: 1 }
          })
          assert.deepStrictEqual([result.status, result.verdict], [200, "captcha"])
        }))

      it.effect("reads the page a check served with 200 lets through, at the same address", () =>
        Effect.gen(function*() {
          const { origin, served } = yield* makeBlockSite
          const result = yield* fetcherDiagnose(`${origin}/served-check-passed`, { networkIdleTimeoutMs: 5_000 })
          assert.deepStrictEqual([result.url, result.status, result.verdict], [
            `${origin}/served-check-passed`,
            200,
            "ok"
          ])
          assert.include(result.notes, "the page navigated itself after its 200")
          assert.deepStrictEqual(
            served.filter((entry) => entry.path === "/served-check-passed").map((entry) => entry.status),
            [200, 200]
          )
        }))

      it.effect("waits as the Retry Rules say through each check a page replaces itself with, network-idle budget or none", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          for (const networkIdleTimeoutMs of [1_000, 0]) {
            const result = yield* diagnostic("/checked-twice", { networkIdleTimeoutMs })
            assert.deepStrictEqual(
              [result.url, result.status, result.verdict],
              [`${origin}/diagnostic-final`, 201, "ok"],
              String(networkIdleTimeoutMs)
            )
            assert.deepStrictEqual(result.notes, [
              "the page navigated itself after its 403",
              "the page navigated itself after its 429"
            ])
          }
          const { data, meta } = yield* fetchPath("/checked-twice")
          assert.deepStrictEqual([data.url, meta.verdict, meta.attempts], [`${origin}/diagnostic-final`, "ok", 1])
        }))

      it.effect("ends a diagnostic wait for a page that never goes quiet when the Retry Rules' wait ends", () =>
        Effect.gen(function*() {
          const stalled = yield* makeStalledSite("x")
          // A check that replaces itself with a refusal whose network never goes quiet.
          const { origin } = yield* makeTextSite({
            "/checking": html(
              403,
              page("<h1>Checking</h1><script>setTimeout(() => location.replace('/refused'), 1000)</script>")
            ),
            "/refused": html(403, refusalNeverQuiet(stalled.origin))
          })
          const timeoutMs = 20_000 * timeScale
          const result = yield* fetcherDiagnose(
            `${origin}/checking`,
            { networkIdleTimeoutMs: timeoutMs, assertionTimeoutMs: 0 },
            { timeoutMs, retryRules: { maxAttempts: 2, waitMs: 3_000 } }
          )
          // The first attempt's wait ended in time for the new Session.
          assert.match(
            result.notes[0] ?? "",
            /^attempt 1 ended blocked after \d+ ms; the Retry Rules took new-session$/
          )
        }))

      it.effect("leaves the time of a refused page's network wait to the new Session the Retry Rules take", () =>
        Effect.gen(function*() {
          const stalled = yield* makeStalledSite("x")
          const { origin, statuses } = yield* refusingFirst(refusalNeverQuiet(stalled.origin))
          const timeoutMs = 20_000 * timeScale
          const result = yield* fetcherDiagnose(
            `${origin}/`,
            { networkIdleTimeoutMs: timeoutMs, assertionTimeoutMs: 0 },
            { timeoutMs, retryRules: { maxAttempts: 2, waitMs: 2_000 } }
          )
          assert.deepStrictEqual([result.status, result.verdict, statuses], [200, "ok", [403, 200]])
        }))

      it.effect("notes how long a refused attempt took, though the wall clock steps back during it", () =>
        Effect.gen(function*() {
          const { origin, statuses } = yield* refusingFirst()
          // An Engine of its own: a step back would hold this describe's
          // Engine's Site of 127.0.0.1 an hour longer under every moment its
          // earlier pages left, such as when its last request started.
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${(yield* LocalSite).origin}/trace` }))
          const live = yield* Clock.Clock
          const took = yield* Stopwatch.start
          // The first attempt begins at once and prepares its Session before its page is refused, which
          // takes longer than 10 ms, so the step comes inside it. Before the refusal, so that the Site's
          // hold after it, a moment, is not an hour longer.
          const result = yield* fetcherDiagnose(
            `${origin}/`,
            { networkIdleTimeoutMs: 0, assertionTimeoutMs: 0 },
            { retryRules: { maxAttempts: 2, blocked: ["new-session"] } }
          ).pipe(Effect.provideService(Clock.Clock, steppingBack(live, afterMs(live, 10))), Effect.provide(engine))
          const tookMs = yield* took
          assert.deepStrictEqual([result.status, statuses], [200, [403, 200]])
          const noted = /^attempt 1 ended blocked after (\d+) ms; the Retry Rules took new-session$/.exec(
            result.notes[0] ?? ""
          )
          assert.isNotNull(noted, result.notes[0])
          assert.isAtMost(Number(noted?.[1]), tookMs)
        }))

      it.effect("leaves the time of a refused page's assertion to the new Session the Retry Rules take", () =>
        Effect.gen(function*() {
          const { origin, statuses } = yield* refusingFirst()
          const timeoutMs = 20_000 * timeScale
          const result = yield* fetcherDiagnose(
            `${origin}/`,
            { networkIdleTimeoutMs: 0, assertionTimeoutMs: timeoutMs, selector: "article" },
            { timeoutMs, retryRules: { maxAttempts: 2, waitMs: 2_000 } }
          )
          assert.deepStrictEqual([result.status, result.verdict, statuses], [200, "ok", [403, 200]])
          assert.match(
            result.notes[0] ?? "",
            /^attempt 1 ended blocked after \d+ ms; the Retry Rules took new-session$/
          )
        }))

      it.effect("does not wait for a page's own navigation unless the Verdict reads its first document as a block", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          for (
            const [path, status] of [["/diagnostic-self-replace", 200], ["/diagnostic-long-refusal", 403]] as const
          ) {
            // It navigates within this budget, so only a wait after it would read the page it brings.
            const result = yield* diagnostic(path, { networkIdleTimeoutMs: 4_000 })
            assert.deepStrictEqual([result.url, result.status, result.verdict], [`${origin}${path}`, status, "ok"])
            assert.deepStrictEqual(result.notes, [], path)
          }
        }))

      it.effect("waits for whole-page text and captures a missing assertion without failing the attempt", () =>
        Effect.gen(function*() {
          const text = yield* diagnostic("/diagnostic-text", { text: "delayed ARTICLE text" })
          assert.include(text.html, "Delayed article text</p>")
          assert.deepStrictEqual(text.notes, [])
          const missing = yield* diagnostic("/article", { selector: "#missing", assertionTimeoutMs: 250 })
          assert.deepStrictEqual([missing.status, missing.verdict, missing.error], [200, "ok", undefined])
          assert.include(missing.notes, "assertion did not appear within the wait")
        }))

      it.effect("captures a partial page when load times out and records a transport failure", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const stalled = yield* makeStalledSite("<html><body><h1>Partial article</h1>" + " ".repeat(4_096))
          const options = new DiagnosticOptions({
            loadTimeoutMs: 750 * timeScale,
            networkIdleTimeoutMs: 250,
            assertionTimeoutMs: 0
          })
          const partial = yield* fetcher.diagnose(
            yield* request({ url: stalled.origin, timeoutMs: 3_000 * timeScale }),
            options
          )
          assert.include(partial.html, "Partial article")
          assert.include(partial.notes, "load event timed out")
          assert.include(partial.notes, "network idle timed out")
          const failed = yield* fetcher.diagnose(
            yield* request({ url: `http://127.0.0.1:${unusedPort}/` }),
            options
          )
          assert.strictEqual(failed.verdict, "error")
          assert.strictEqual(failed.error?.type, "NavigationFailed")
          assert.isUndefined(failed.status)
        }))

      it.effect("uses a distinct Fresh Session for every diagnostic attempt", () =>
        Effect.gen(function*() {
          const results = yield* Effect.all([diagnostic("/article"), diagnostic("/article")], { concurrency: 2 })
          assert.notStrictEqual(results[0].session.id, results[1].session.id)
          assert.deepStrictEqual(results.map((result) => String(result.session.exitCountry)), ["DE", "DE"])
        }))

      it.effect("reports how long a Fetch and a diagnosis took, though the wall clock steps back in each", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const live = yield* Clock.Clock
          // An Engine of its own, as for the refused attempt's note.
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace` }))
          // Each prepares a Session and loads a page, which take longer than 50 ms, so the step comes inside it.
          const timed = <A, E>(effect: Effect.Effect<A, E, Fetcher.Fetcher | LocalSite>) =>
            Effect.gen(function*() {
              const took = yield* Stopwatch.start
              const result = yield* effect.pipe(
                Effect.provideService(Clock.Clock, steppingBack(live, afterMs(live, 50))),
                Effect.provide(engine)
              )
              return { result, tookMs: yield* took }
            })
          const fetched = yield* timed(fetchPath("/article"))
          const { total } = fetched.result.meta.timingsMs
          assert.isAtLeast(total, 50)
          assert.isAtMost(total, fetched.tookMs)
          assert.isAtMost(fetched.result.meta.cost.browserMs, total)
          const diagnosed = yield* timed(fetcherDiagnose(`${origin}/article`))
          const { page: pageMs, session: sessionMs, total: diagnosisTotal } = diagnosed.result.timingsMs
          assert.isAtLeast(diagnosisTotal, 50)
          assert.isAtMost(diagnosisTotal, diagnosed.tookMs)
          assert.isAtLeast(sessionMs, 0)
          assert.isAtLeast(pageMs, 0)
          assert.isAtMost(sessionMs + pageMs, diagnosisTotal)
        }))

      it.effect("fetches a page's main content, and says how it was obtained", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const { data, meta } = yield* fetchPath("/article")
          assert.strictEqual(data.url, `${origin}/article`)
          assert.match(data.markdown ?? "", /^# Rivers of Europe/)
          assert.include(data.markdown ?? "", "old stone bridges")
          assert.deepStrictEqual(Object.keys(data).toSorted(), ["markdown", "url"])
          assert.match(meta.requestId, /^[\da-f-]{36}$/)
          assert.match(meta.session.id, /^[\da-f]{16}$/)
          assert.deepStrictEqual(
            [
              meta.status,
              meta.verdict,
              meta.mode,
              meta.cached,
              meta.attempts,
              meta.session.exitCountry,
              meta.cost.llmTokens
            ],
            [200, "ok", "headless", false, 1, "DE", 0]
          )
          assert.isAbove(meta.cost.bytes, data.markdown?.length ?? 0)
          assert.isAbove(meta.timingsMs.total, 0)
          // One Session, opened and read within the Fetch, and no rates to price it.
          assert.isAbove(meta.cost.browserMs, 0)
          assert.isAtMost(meta.cost.browserMs, meta.timingsMs.total)
          assert.notProperty(meta.cost, "price")
        }))

      it.effect("prices a Direct result's browser time alone under the Engine's rates, and a cached one at 0", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const rates = { perGigabyte: 8, perBrowserHour: 0.09 }
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace`, rates }))
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          const cacheable = yield* request({ url: `${origin}/article`, maxAgeMs: 60_000 })
          const live = yield* fetcher.fetch(cacheable)
          const { price, ...counts } = live.meta.cost
          // Its bytes went through no Proxy Source, so the rate for a gigabyte prices none of them.
          assert.isAbove(counts.bytes, 0)
          assert.isAbove(price ?? 0, 0)
          assert.strictEqual(
            price,
            Cost.priced(counts, rates, { direct: true }).price
          )
          const cached = yield* fetcher.fetch(cacheable)
          assert.isTrue(cached.meta.cached)
          assert.strictEqual(cached.meta.cost.price, 0)
          // With the rate for a gigabyte alone, a Direct result's price is 0, which shows the rate was read.
          const trafficOnly = yield* Layer.build(
            engineLayer({ echoEndpoint: `${origin}/trace`, rates: { perGigabyte: 8 } })
          )
          const { meta } = yield* Context.get(trafficOnly, Fetcher.Fetcher).fetch(cacheable)
          assert.isAbove(meta.cost.bytes, 0)
          assert.strictEqual(meta.cost.price, 0)
        }))

      it.effect("returns a page cached within the request's maximum age without loading it, and only an ok one", () =>
        Effect.gen(function*() {
          const { received } = yield* LocalSite
          const requestsFor = (path: string) => received.filter(({ line }) => line.startsWith(`GET ${path} `)).length
          const live = yield* fetchPath("/cached", { maxAgeMs: 60_000 })
          // A cached result is no attempt at its Site, so its Playbook learns nothing from it.
          const playbooks = yield* Playbooks
          const local = Site.Site.make("127.0.0.1")
          const learned = yield* playbooks.show(local)
          const cached = yield* fetchPath("/cached", { maxAgeMs: 60_000 })
          assert.deepStrictEqual(yield* playbooks.show(local), learned)
          assert.strictEqual(requestsFor("/cached"), 1)
          assert.isFalse(live.meta.cached)
          assert.isTrue(cached.meta.cached)
          assert.isAtLeast(cached.meta.ageMs ?? -1, 0)
          assert.isBelow(cached.meta.ageMs ?? Infinity, 30_000)
          assert.deepStrictEqual(cached.data, live.data)
          assert.deepStrictEqual(cached.meta.session, live.meta.session)
          assert.deepStrictEqual([cached.meta.cost.bytes, cached.meta.cost.browserMs], [0, 0])
          assert.notStrictEqual(cached.meta.requestId, live.meta.requestId)
          // Without a maximum age, the Engine's is 0: the page loads live.
          assert.isFalse((yield* fetchPath("/cached")).meta.cached)
          assert.strictEqual(requestsFor("/cached"), 2)

          // One attempt each, with no rule after a refusal, so that each Fetch is one request.
          for (let attempt = 0; attempt < 2; attempt++) {
            const error = yield* Effect.flip(
              fetchPath("/cached-refusal", { maxAgeMs: 60_000, retryRules: { blocked: [] } })
            )
            assert.strictEqual(error._tag, "Blocked", error.message)
          }
          assert.strictEqual(requestsFor("/cached-refusal"), 2)
        }))

      it.effect("takes the request id it is given", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* LocalSite
          const { meta } = yield* fetcher.fetch(yield* request({ url: `${origin}/article` }), { requestId: "req-1" })
          assert.strictEqual(meta.requestId, "req-1")
        }))

      it.effect("returns the Formats asked for, and only those", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const { data } = yield* fetchPath("/article", { formats: ["links", "metadata"] })
          assert.deepStrictEqual(data.links, [`${origin}/sources`])
          assert.deepStrictEqual(data.metadata, { title: "Rivers", description: "About rivers" })
          assert.deepStrictEqual(Object.keys(data).toSorted(), ["links", "metadata", "url"])
        }))

      it.effect(
        "fails a page whose HTML, as the browser built it, is longer than Xrio parses, and reads the next",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* LocalSite
            const refusal = (path: string) =>
              `The HTML of ${origin}${path}, as the browser built it, is longer than Xrio parses (33,554,432 characters), so no Format of it can be made`
            // Past the bound when first read, for its Verdict and Formats.
            const built = yield* Effect.flip(fetchPath("/builds", { mode: "headless", timeoutMs: 60_000 * timeScale }))
            assert.deepStrictEqual([built._tag, built.message], ["InvalidRequest", refusal("/builds")])
            // Within it when first read, and past it at a later check of a wait for text it never shows: read whole,
            // the check would be refused by Content instead, with Content's own message.
            const waited = yield* Effect.flip(fetchPath("/grows", {
              mode: "headless",
              timeoutMs: 60_000 * timeScale,
              waitFor: { type: "text", text: "never shown" }
            }))
            assert.deepStrictEqual([waited._tag, waited.message], ["InvalidRequest", refusal("/grows")])
            const next = yield* fetchPath("/screenshot-tall", { mode: "headless", formats: ["text"] })
            assert.strictEqual(next.meta.verdict, "ok")
          }),
        { timeout: 300_000 }
      )

      it.effect(
        "records a diagnosis's assertion of text on a page longer than Xrio parses as an invalid request, at the check",
        () =>
          Effect.gen(function*() {
            // The page grows after its first capture, during the wait for its assertion's text, which it never
            // shows: read whole, the check would be refused by Content, with Content's own message. The browser takes
            // seconds to write so long an answer, so the assertion has 30 s.
            const { origin } = yield* LocalSite
            const result = yield* fetcherDiagnose(
              `${origin}/grows`,
              { text: "never shown", assertionTimeoutMs: 30_000 * timeScale },
              { timeoutMs: 90_000 * timeScale }
            )
            assert.deepStrictEqual(result.error, {
              type: "InvalidRequest",
              message:
                "The page's HTML, as the browser built it, is longer than Xrio parses (33,554,432 characters), so no Format of it can be made"
            })
            assert.notInclude(result.notes, "assertion did not appear within the wait")
          }),
        { timeout: 300_000 }
      )

      it.effect(
        "leaves a refusal asked for Blocked, without its Screenshot, when it goes on as drawn to a page longer than Xrio parses",
        () =>
          Effect.gen(function*() {
            const refused = yield* Effect.flip(fetchPath("/refusal-grows", {
              mode: "headless",
              blockedPage: true,
              screenshot: { area: "page" },
              retryRules: { blocked: [] },
              timeoutMs: 60_000 * timeScale
            }))
            assert.strictEqual(refused._tag, "Blocked", refused.message)
            const refusedPage = refused._tag === "Blocked" ? refused.page : undefined
            assert.include(refusedPage?.markdown ?? "", "Access denied")
            assert.notProperty(refusedPage, "screenshot")
          }),
        { timeout: 300_000 }
      )

      it.effect("returns a PNG of the viewport, the Session's window's size, or of the whole page, its height, as asked", () =>
        Effect.gen(function*() {
          const fields = { formats: ["text"], fullPage: true }
          // Each Fetch is a Fresh Session, which may present another Persona,
          // so each image is checked against what its own page read.
          assertShows(yield* fetchPath("/screenshot-tall", { ...fields, screenshot: {} }), (read) => [
            read.width,
            read.height
          ])
          assertShows(
            yield* fetchPath("/screenshot-tall", { ...fields, screenshot: { area: "page" } }),
            // Drawn with its scroll bar hidden, at the viewport's whole width.
            (read) => [read.width, 3_000],
            true
          )
          // A Screenshot is no Format: asked for none, a result has none.
          assert.notProperty((yield* fetchPath("/screenshot-tall", fields)).data, "screenshot")
        }))

      it.effect("cuts a whole page at the contract's height in the image's own pixels, at any device pixel ratio", () =>
        Effect.gen(function*() {
          // 40,000 CSS pixels tall. At a fractional ratio, the driver's first
          // image can come out a few pixels past or short of the cut, and is
          // captured again, at most a pixel short.
          const fetched = yield* fetchPath("/screenshot-very-tall", {
            formats: ["text"],
            fullPage: true,
            screenshot: { area: "page" }
          })
          const read = viewportIn(fetched.data.text)
          const shown = shapeOf(fetched.data.screenshot)
          assert.deepStrictEqual(shown?.header, { width: shown?.width, height: shown?.height })
          // Within one CSS pixel, as `assertShows` says why.
          assert.closeTo((shown?.width ?? 0) / read.ratio, read.width, 1)
          assert.isAtMost(shown?.height ?? Infinity, maxScreenshotSize.height)
          assert.isAtLeast(shown?.height ?? 0, maxScreenshotSize.height - 1)
        }))

      it.effect("returns the Formats and the Screenshot of one document when the page moves on during the capture", () =>
        Effect.gen(function*() {
          const fetched = yield* fetchPath("/screenshot-moves", {
            formats: ["metadata", "text"],
            fullPage: true,
            screenshot: { area: "page" }
          })
          // Whether the new document commits before the capture ends is a
          // race; either way the result is one document's.
          const title = fetched.data.metadata?.title
          const read = viewportIn(fetched.data.text)
          const height = (fetched.data.screenshot?.height ?? 0) / read.ratio
          const pageHeight = title === "Moved" ? 2_000 : 3_000
          assert.include(["Moved", "First"], title)
          // As tall as the page, or taller by as much as it was drawn wider, as `assertShows` says.
          assert.isAtLeast(height, pageHeight - 1)
          assert.isAtMost(height, tallestDrawn(pageHeight, read))
          assert.strictEqual(fetched.data.url.endsWith("/screenshot-moved"), title === "Moved")
        }))

      it.effect("waits for the request's condition on a document that replaced the page during the capture", () =>
        Effect.gen(function*() {
          const fetched = yield* fetchPath("/screenshot-moves-ready", {
            formats: ["metadata", "text"],
            fullPage: true,
            waitFor: { type: "selector", selector: "#ready" },
            screenshot: { area: "page" }
          })
          // Whether the second document commits before the capture ends is a
          // race; either way the result is one document's, read once its
          // condition held.
          const title = fetched.data.metadata?.title
          assert.include(["First", "Moved"], title)
          assert.include(fetched.data.text, title === "Moved" ? "Ready late" : "Ready at once")
        }))

      it.effect("takes the Screenshot once the request's wait condition holds, of the page as it then stands", () =>
        Effect.gen(function*() {
          const fetched = yield* fetchPath("/screenshot-grows", {
            formats: ["text"],
            fullPage: true,
            waitFor: { type: "selector", selector: "#grown" },
            screenshot: { area: "page" }
          })
          // 5,000 CSS pixels tall once grown, as `assertShows` allows for a whole page.
          assertShows(fetched, (read) => [read.width, 5_000], true)
        }))

      it.effect("takes the Screenshot of the page the request's actions left", () =>
        Effect.gen(function*() {
          const fetched = yield* fetchPath("/screenshot-acts", {
            formats: ["text"],
            actions: [{ type: "click", selector: "#grow" }],
            screenshot: { area: "page" }
          })
          // 5,000 CSS pixels tall once the click has grown it, as `assertShows` allows for a whole page.
          assertShows(fetched, (read) => [read.width, 5_000], true)
        }))

      it.effect("runs the request's actions on a page that replaced a block during its capture, then takes it", () =>
        Effect.gen(function*() {
          const result = yield* Effect.result(fetchPath("/screenshot-refusal-acts", {
            formats: ["text"],
            actions: [{ type: "click", selector: "#grow" }],
            screenshot: { area: "page" },
            blockedPage: true,
            retryRules: { blocked: [] }
          }))
          // Whether the next page commits before the capture ends is a race; a
          // Fetch that ended on the block ran no actions.
          if (Result.isSuccess(result)) {
            assert.isTrue(result.success.data.url.endsWith("/screenshot-acts"), result.success.data.url)
            // Grown to 5,000 CSS pixels by the click, as `assertShows` allows for a whole page.
            assertShows(result.success, (read) => [read.width, 5_000], true)
          } else {
            assert.strictEqual(result.failure._tag, "Blocked")
          }
        }))

      it.effect("refuses a Screenshot in http Mode before it requests anything", () =>
        Effect.gen(function*() {
          const { received } = yield* LocalSite
          const error = yield* Effect.flip(fetchPath("/screenshot-tall-held", { mode: "http", screenshot: {} }))
          assert.strictEqual(error._tag, "InvalidRequest")
          assert.include(error.message, "http Mode")
          assert.isFalse(received.some(({ line }) => line.startsWith("GET /screenshot-tall-held ")))
        }))

      it.effect("carries a refused page's Screenshot in Blocked's page only when the request asks for the page", () =>
        Effect.gen(function*() {
          // One attempt, so that each Fetch is one request of the page.
          const fields = { retryRules: { blocked: [] }, timeoutMs: 10_000 * timeScale, screenshot: {} }
          const unasked = yield* Effect.flip(fetchPath("/screenshot-refusal", fields))
          assert.strictEqual(unasked._tag, "Blocked")
          assert.notProperty(unasked, "page")
          const asked = yield* Effect.flip(fetchPath("/screenshot-refusal", { ...fields, blockedPage: true }))
          assert.strictEqual(asked._tag, "Blocked")
          const blocked = asked._tag === "Blocked" ? asked : undefined
          const captured = shapeOf(blocked?.page?.screenshot)
          assert.strictEqual(captured?.mediaType, "image/png")
          assert.deepStrictEqual(captured?.header, { width: captured?.width, height: captured?.height })
          assert.deepStrictEqual([blocked?.status, blocked?.attempts], [403, 1])
        }))

      it.effect("carries a refused page in Blocked, in the request's Formats, only when the request asks, in both Modes", () =>
        Effect.gen(function*() {
          for (const mode of ["http", "headless"] as const) {
            // One attempt, so that each Fetch is one request of the page.
            const fields = { mode, formats: ["markdown", "rawHtml", "links"], retryRules: { blocked: [] } }
            const unasked = yield* Effect.flip(fetchPath("/screenshot-refusal", fields))
            assert.strictEqual(unasked._tag, "Blocked", mode)
            assert.notProperty(unasked, "page", mode)
            const asked = yield* Effect.flip(fetchPath("/screenshot-refusal", { ...fields, blockedPage: true }))
            const blocked = asked._tag === "Blocked" ? asked : undefined
            assert.deepStrictEqual([blocked?.verdict, blocked?.status, blocked?.attempts], ["blocked", 403, 1], mode)
            const refusedPage = blocked?.page
            assert.isTrue(refusedPage?.url.endsWith("/screenshot-refusal"), mode)
            assert.include(refusedPage?.markdown ?? "", "Request refused", mode)
            assert.include(refusedPage?.rawHtml ?? "", "<h1>Request refused</h1>", mode)
            assert.deepStrictEqual(refusedPage?.links, [], mode)
            // Only the Formats asked for, and no Screenshot unless asked.
            assert.sameMembers(Object.keys(refusedPage ?? {}), ["url", "markdown", "rawHtml", "links"], mode)
          }
        }))

      it.effect("carries the last attempt's refused page, not an earlier one's", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const refusing = yield* refusingEvery()
          const refused = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${refusing.origin}/`,
              mode: "headless",
              blockedPage: true,
              retryRules: { blocked: ["new-session"] }
            })
          ))
          const blocked = refused._tag === "Blocked" ? refused : undefined
          assert.isAtLeast(blocked?.attempts ?? 0, 2, refused.message)
          assert.strictEqual(blocked?.attempts, refusing.refusals())
          assert.include(blocked?.page?.markdown ?? "", `Refusal ${refusing.refusals()}`)
          assert.notInclude(blocked?.page?.markdown ?? "", "Refusal 1")
        }))

      it.effect("carries the site's own content from under a CAPTCHA drawn over it, which is captcha", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeBlockSite
          const refused = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${origin}/captcha-over-the-page`,
              mode: "headless",
              blockedPage: true,
              // A block is waited for until its time is up, so the page has less than the default.
              timeoutMs: 10_000 * timeScale,
              retryRules: { maxAttempts: 1 }
            })
          ))
          const blocked = refused._tag === "Blocked" ? refused : undefined
          assert.deepStrictEqual([blocked?.verdict, blocked?.status], ["captcha", 200], refused.message)
          assert.include(blocked?.page?.markdown ?? "", "old stone bridges")
        }))

      it.effect("carries no page of a refusal in http Mode whose response is no page, such as an image", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const refusing = yield* refusingFirst(onePixel, "image/png")
          const refused = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${refusing.origin}/`,
              mode: "http",
              formats: ["html", "rawHtml"],
              blockedPage: true,
              retryRules: { blocked: [] }
            })
          ))
          const blocked = refused._tag === "Blocked" ? refused : undefined
          assert.deepStrictEqual([blocked?.status, refusing.statuses], [403, [403]], refused.message)
          assert.notProperty(blocked, "page")
        }))

      it.effect("never keeps a refused page in the cache, whose next request fetches the page again", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const refusing = yield* refusingEvery()
          const asked = yield* request({
            url: `${refusing.origin}/`,
            mode: "headless",
            maxAgeMs: 60_000,
            blockedPage: true,
            retryRules: { blocked: [] }
          })
          for (const refusal of [1, 2]) {
            const refused = yield* Effect.flip(fetcher.fetch(asked))
            const markdown = refused._tag === "Blocked" ? refused.page?.markdown ?? "" : ""
            assert.include(markdown, `Refusal ${refusal}`, refused.message)
          }
          assert.strictEqual(refusing.refusals(), 2)
        }))

      it.effect("draws a refused page's whole page in the time kept for it, after a wait on the block to the page's deadline", () =>
        Effect.gen(function*() {
          const timeoutMs = 10_000 * timeScale
          // Half of `timeoutMs`, which is less than a whole page's time kept.
          const keptMs = EngineScreenshot.timeKept({ timeoutMs, screenshot: { area: "page" } })
          const deadlineMs = timeoutMs * 0.9 - keptMs
          const took = yield* Stopwatch.start
          // A rule that waits on a block, with no action after it, waits until
          // the page's deadline, as the default rules end.
          const refused = yield* Effect.flip(fetchPath("/screenshot-refusal", {
            screenshot: { area: "page" },
            blockedPage: true,
            retryRules: { blocked: ["wait"] },
            timeoutMs
          }))
          const tookMs = yield* took
          assert.strictEqual(refused._tag, "Blocked", refused.message)
          const captured = shapeOf(refused._tag === "Blocked" ? refused.page?.screenshot : undefined)
          assert.strictEqual(captured?.mediaType, "image/png")
          // The wait ended at the deadline, which leaves the time kept to draw
          // the page in; without it, the wait would end at nine tenths.
          assert.isAtLeast(tookMs, deadlineMs - 500)
          assert.isBelow(tookMs, deadlineMs + keptMs / 2)
        }))

      it.effect("takes each page's Screenshot in a Fetch of several URLs, a refused one's in its error's page when asked", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* LocalSite
          const asked = (fields: Readonly<Record<string, unknown>>) =>
            Schema.decodeUnknownEffect(FetchUrlsRequest)({
              urls: [`${origin}/screenshot-tall`, `${origin}/screenshot-refusal`],
              screenshot: {},
              blockedPage: true,
              // One attempt, so that the refusal is one request.
              retryRules: { blocked: [] },
              timeoutMs: 10_000 * timeScale,
              ...fields
            })
          const [shown, refused] = (yield* fetcher.fetchUrls(yield* asked({}))).pages
          assert.strictEqual(shown?.status === "succeeded" ? shown.data.screenshot?.mediaType : undefined, "image/png")
          const details = refused?.status === "failed" ? refused.error.details : undefined
          assert.strictEqual(refused?.status === "failed" ? refused.error.type : undefined, "blocked")
          // An error's details are the wire's; the page among them decodes as a result's content.
          const refusedPage = Option.getOrUndefined(Schema.decodeUnknownOption(FetchData)(details?.["page"]))
          assert.include(refusedPage?.markdown ?? "", "Request refused")
          assert.strictEqual(refusedPage?.screenshot?.mediaType, "image/png")
          // How the refused page's Fetch ran, beside its error.
          assert.strictEqual(refused?.status === "failed" ? refused.meta?.attempts : undefined, 1)
          // In http Mode each page fails as the request does, before anything is requested, so with no meta.
          const held = (yield* fetcher.fetchUrls(yield* asked({ mode: "http" }))).pages
          assert.deepStrictEqual(
            held.map((each) => each.status === "failed" ? [each.error.type, each.meta] : [each.status]),
            [["invalid_request", undefined], ["invalid_request", undefined]]
          )
        }))

      it.effect("ends each page of the block site as it should: blocked, of its kind, or a result", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, served } = yield* makeBlockSite
          // Every page is fetched, four at a time, before any is compared, so
          // that a failure shows every page that differs. A block is waited
          // for until its time is up, so each page has less than the default,
          // and one attempt, so that the Retry Rules start no other.
          const timeoutMs = 10_000 * timeScale
          const outcomes = yield* Effect.forEach(
            blockPages,
            ({ path }) =>
              Effect.flatMap(
                request({ url: `${origin}${path}`, timeoutMs, retryRules: { maxAttempts: 1 } }),
                (fetchRequest) =>
                  fetcher.fetch(fetchRequest).pipe(
                    Effect.map((response): Readonly<Record<string, unknown>> => ({
                      path,
                      _tag: "Result",
                      status: response.meta.status,
                      verdict: response.meta.verdict
                    })),
                    Effect.catch((error) =>
                      Effect.succeed<Readonly<Record<string, unknown>>>(
                        error._tag === "Blocked"
                          ? { path, _tag: "Blocked", verdict: error.verdict, attempts: error.attempts }
                          : { path, _tag: error._tag, message: error.message }
                      )
                    )
                  )
              ),
            { concurrency: 4 }
          )
          assert.deepStrictEqual(
            outcomes,
            blockPages.map(({ expected, path }): Readonly<Record<string, unknown>> =>
              expected._tag === "Blocked"
                ? { path, _tag: "Blocked", verdict: expected.verdict, attempts: 1 }
                : { path, _tag: "Result", status: expected.status, verdict: expected.verdict }
            )
          )
          // Each check a browser passes was served, and then the article.
          for (
            const [path, status] of [
              ["/passed-in-a-browser", 403],
              ["/passed-in-a-frame", 403],
              ["/accepted-while-checking", 202],
              ["/served-check-passed", 200]
            ] as const
          ) {
            assert.deepStrictEqual(
              served.filter((entry) => entry.path === path).map((entry) => entry.status),
              [status, 200],
              path
            )
          }
        }))

      it.effect("fetches the page a refused page replaces itself with once its check in a frame of another site passes", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          for (
            const [path, final, status, text] of [
              ["/diagnostic-challenge", "/diagnostic-final", 201, "Visible destination content"],
              ["/diagnostic-challenge-429", "/diagnostic-final", 201, "Visible destination content"],
              // Its text comes after its load event: the Fetch waits for its network to go quiet too.
              ["/settling-challenge", "/settling-final", 200, "Text added after load"]
            ] as const
          ) {
            const { data, meta } = yield* fetchPath(path)
            assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${origin}${final}`, status, "ok"], path)
            assert.include(data.markdown ?? "", text, path)
            // Through the Retry Rules' wait, in the attempt's own Session.
            assert.strictEqual(meta.attempts, 1, path)
          }
        }))

      it.effect("fails a Fetch with NavigationFailed when a refused page replaces itself with one the browser cannot load", () =>
        Effect.gen(function*() {
          const timeoutMs = 10_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(fetchPath("/refusal-failed-replacement", { timeoutMs }))
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : ""],
            ["NavigationFailed", "ERR_UNSAFE_PORT"]
          )
          // Once the browser has failed the navigation, nothing is left to wait for.
          assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, timeoutMs * 0.9)
        }))

      it.effect("fetches a page that replaces itself as itself unless the Verdict reads it as a block", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          for (
            const [path, status] of [["/diagnostic-self-replace", 200], ["/diagnostic-long-refusal", 403]] as const
          ) {
            // It navigates within its time, so only a wait after it would read the page it brings.
            const { data, meta } = yield* fetchPath(path)
            assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${origin}${path}`, status, "ok"], path)
          }
        }))

      it.effect("fails a Fetch of a refusal that never replaces itself with Blocked once its time is up, within the request's", () =>
        Effect.gen(function*() {
          const timeoutMs = 5_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          // Blocked rather than Timeout: the Fetch ended within `timeoutMs`.
          const refused = yield* Effect.flip(fetchPath("/diagnostic-refusal", { timeoutMs }))
          assert.deepStrictEqual(
            [refused._tag, refused._tag === "Blocked" ? refused.verdict : undefined],
            ["Blocked", "blocked"]
          )
          // It waited until the time the request gives the page ran out: all
          // of it but the tenth kept for reading and rendering.
          assert.isAtLeast((yield* Clock.currentTimeMillis) - startedAt, timeoutMs * 0.9)
          // Chrome's own error page for a refusal without a body is not waited for.
          const fetcher = yield* Fetcher.Fetcher
          const blockSite = yield* makeBlockSite
          const bodilessRequest = yield* request({
            url: `${blockSite.origin}/refused-without-body`,
            timeoutMs: 30_000 * timeScale
          })
          const bodilessStartedAt = yield* Clock.currentTimeMillis
          const bodiless = yield* Effect.flip(fetcher.fetch(bodilessRequest))
          assert.strictEqual(bodiless._tag, "Blocked")
          assert.isBelow((yield* Clock.currentTimeMillis) - bodilessStartedAt, 10_000 * timeScale)
        }))

      it.effect("records each wait of the Retry Rules: the Verdict that began it, a drawn CAPTCHA, cleared or expired, and its time", () =>
        Effect.gen(function*() {
          // A refusal whose check passes, and the page replaces itself: one wait, cleared well within `waitMs`.
          const cleared = yield* waitsOf(() => fetchPath("/diagnostic-challenge"))
          assert.strictEqual(cleared.value.meta.verdict, "ok")
          assert.lengthOf(cleared.waits, 1)
          const [wait] = cleared.waits
          assert.deepInclude(wait, { drawn: false, outcome: "cleared" })
          assert.include(["blocked", "challenge"], wait?.["verdict"])
          assert.isAbove(Number(wait?.["waitedMs"]), 0)
          assert.isBelow(Number(wait?.["waitedMs"]), 15_000 * timeScale)
          // Its start carries the attempt's time so far, its Session's preparation, no more than its whole.
          assert.isAtMost(Number(cleared.started[0]?.["tookMs"]), Number(cleared.attempts[0]?.["tookMs"]))
          // When the attempt started on the request's time limit: the first, at its start.
          assert.isAtLeast(Number(cleared.started[0]?.["startedAfterMs"]), 0)
          assert.isBelow(Number(cleared.started[0]?.["startedAfterMs"]), Number(cleared.started[0]?.["tookMs"]) + 1_000)
          // The one attempt, which gave the result, is logged as it began and with its Mode, Verdict and time.
          assert.deepStrictEqual(cleared.started.map(({ attempt, mode }) => ({ attempt, mode })), [{
            attempt: 1,
            mode: "headless"
          }])
          assert.deepInclude(cleared.attempts[0], { attempt: 1, mode: "headless", verdict: "ok" })
          assert.isAtLeast(Number(cleared.attempts[0]?.["tookMs"]), Number(wait?.["waitedMs"]))
          // A CAPTCHA drawn over the page, which never goes: each attempt's wait expires, the first at `waitMs`,
          // since a new Session can follow it, and the last when the page's time runs out.
          const { origin } = yield* makeBlockSite
          const timeoutMs = 15_000 * timeScale
          const fetcher = yield* Fetcher.Fetcher
          const overlaid = yield* request({
            url: `${origin}/captcha-over-the-page`,
            timeoutMs,
            retryRules: { maxAttempts: 2, waitMs: 1_000 }
          })
          const expired = yield* waitsOf(() => Effect.flip(fetcher.fetch(overlaid)))
          assert.deepInclude(expired.value, { _tag: "Blocked", verdict: "captcha", attempts: 2 })
          assert.deepStrictEqual(
            expired.waits.map(({ drawn, outcome, verdict }) => ({ drawn, outcome, verdict })),
            [{ drawn: true, outcome: "expired", verdict: "captcha" }, {
              drawn: true,
              outcome: "expired",
              verdict: "captcha"
            }]
          )
          assert.deepStrictEqual(expired.began, [{ drawn: true, verdict: "captcha" }, {
            drawn: true,
            verdict: "captcha"
          }])
          // Each attempt, timed by the Engine, its wait and more: the first the rules acted on, then the last.
          assert.deepStrictEqual(
            expired.attempts.map(({ action, attempt, mode, verdict }) => ({ action, attempt, mode, verdict })),
            [
              { action: "new-session", attempt: 1, mode: "headless", verdict: "captcha" },
              { action: undefined, attempt: 2, mode: "headless", verdict: "captcha" }
            ]
          )
          assert.isAtLeast(Number(expired.attempts[0]?.["tookMs"]), Number(expired.waits[0]?.["waitedMs"]))
          // Its `waitMs`, less what the attempt took between reading the page's time and starting the wait.
          assert.isAtLeast(Number(expired.waits[0]?.["waitedMs"]), 900)
          assert.isBelow(Number(expired.waits[0]?.["waitedMs"]), 1_000 + 1_000 * timeScale)
          // The last wait runs until the page's time is out, however much of it is left.
          assert.isAtLeast(Number(expired.waits[1]?.["waitedMs"]), 0)
          // A Fetch stopped during a wait still records it: stopped once its start is logged.
          let forkedAt = 0
          let interruptedAt = 0
          const interrupted = yield* waitsOf((logged) =>
            Effect.gen(function*() {
              forkedAt = yield* Clock.currentTimeMillis
              const loading = yield* Effect.forkChild(
                fetchPath("/diagnostic-refusal", { timeoutMs: 30_000 * timeScale })
              )
              while (logged.began.length === 0) yield* Effect.sleep(Duration.millis(50))
              interruptedAt = yield* Clock.currentTimeMillis
              yield* Fiber.interrupt(loading)
            })
          )
          assert.deepStrictEqual(
            interrupted.waits.map(({ drawn, outcome, verdict }) => ({ drawn, outcome, verdict })),
            [{ drawn: false, outcome: "interrupted", verdict: "blocked" }]
          )
          assert.deepStrictEqual(interrupted.began, [{ drawn: false, verdict: "blocked" }])
          // Its attempt, which began, is logged as stopped, not left as one that never ran.
          assert.deepStrictEqual(interrupted.started.map(({ attempt, mode }) => ({ attempt, mode })), [{
            attempt: 1,
            mode: "headless"
          }])
          assert.deepStrictEqual(interrupted.stopped.map(({ attempt, mode }) => ({ attempt, mode })), [{
            attempt: 1,
            mode: "headless"
          }])
          // Timed as it was stopped, before its page and Session closed: within the time the test gave it.
          assert.isAtMost(Number(interrupted.stopped[0]?.["tookMs"]), interruptedAt - forkedAt + 100)
          // A logger that fails on the retry line, which was logged before these records, still stops the Fetch, as it
          // did: only the records this measurement adds ignore a logger's failure.
          const throwingOnRetry = Logger.make(({ message }) => {
            if (String(message) === retryMessage) throw new Error("the sink broke")
          })
          const broken = yield* Effect.exit(
            // An empty page, which is no refusal, so that no `Blocked` is settled on before the logger throws.
            fetchPath("/blank", { retryRules: { maxAttempts: 2, empty: ["new-session"] } }).pipe(
              Effect.provide(Logger.layer([throwingOnRetry], { mergeWithExisting: true }))
            )
          )
          assert.isTrue(
            Exit.isFailure(broken) &&
              broken.cause.reasons.some((reason) =>
                reason._tag === "Die" && reason.defect instanceof Error && reason.defect.message === "the sink broke"
              )
          )
          // A refusal that replaces itself with Chrome's own page for a response without a body: neither cleared nor
          // expired.
          const errorPage = yield* waitsOf(() => Effect.exit(fetchPath("/refusal-to-bodiless")))
          assert.deepStrictEqual(errorPage.waits.map(({ outcome }) => outcome), ["error-page"])
          // A refusal that replaces itself with a page the browser cannot load: judging it fails the attempt.
          const failed = yield* waitsOf(() => Effect.flip(fetchPath("/refusal-failed-replacement")))
          assert.strictEqual(failed.value._tag, "NavigationFailed")
          assert.deepStrictEqual(failed.waits.map(({ outcome }) => outcome), ["failed"])
        }))

      it.effect("tags each diagnosis's lines with a request id of its own, as a Fetch's are", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const both = yield* waitsOf(() =>
            Effect.all([fetcherDiagnose(`${origin}/article`), fetcherDiagnose(`${origin}/article`)], {
              concurrency: 2
            })
          )
          const ids = both.started.map(({ requestId }) => requestId)
          assert.lengthOf(ids, 2)
          assert.strictEqual(new Set(ids).size, 2)
          // Each diagnosis's last attempt carries its start's id.
          for (const id of ids) {
            assert.isString(id)
            assert.lengthOf(both.attempts.filter(({ requestId }) => requestId === id), 1)
          }
        }))

      it.effect("returns a site's own error page and an empty page as results, with their status and Verdict", () =>
        Effect.gen(function*() {
          const gone = yield* fetchPath("/gone")
          assert.deepStrictEqual([gone.meta.status, gone.meta.verdict], [404, "ok"])
          assert.include(gone.data.markdown ?? "", "not here any more")
          const blank = yield* fetchPath("/blank")
          assert.deepStrictEqual([blank.meta.status, blank.meta.verdict], [200, "empty"])
          // Without a body, Chrome shows a page of its own, which is not the site's content.
          const bodiless = yield* fetchPath("/gone-without-body", { formats: ["markdown", "rawHtml"] })
          assert.deepStrictEqual(
            [bodiless.meta.status, bodiless.meta.verdict, bodiless.data.markdown, bodiless.data.rawHtml],
            [404, "empty", "", ""]
          )
        }))

      it.effect("reads a page once each wait condition holds, checked from the end of its default wait", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeWaitingSite
          // What the page's HTML holds when it is read, with each condition and without one.
          const cases = [
            ["/late", undefined, "Waiting", "Late paragraph"],
            ["/late", { type: "selector", selector: "#late" }, "Late paragraph", undefined],
            ["/late", { type: "text", text: "Late paragraph" }, "Late paragraph", undefined],
            ["/late", { type: "time", ms: lateMs + 500 }, "Late paragraph", undefined],
            ["/data-late", undefined, ">Loading<", "Data from the server"],
            ["/data-late", { type: "networkQuiet" }, "Data from the server", undefined],
            // An attached element holds as soon as it is there, hidden or not.
            ["/shown-late", { type: "selector", selector: "#price" }, ">Loading<", "Price: 10 euros"],
            ["/shown-late", { type: "selector", selector: "#price", visible: true }, "Price: 10 euros", undefined]
          ] as const
          const results = yield* Effect.forEach(cases, ([path, waitFor]) =>
            fetcher.fetch(
              Schema.decodeUnknownSync(FetchRequest)({
                url: `${origin}${path}`,
                formats: ["rawHtml"],
                timeoutMs: 15_000 * timeScale,
                ...(waitFor === undefined ? {} : { waitFor })
              })
            ), { concurrency: 4 })
          for (const [index, [path, waitFor, holds, lacks]] of cases.entries()) {
            const { data, meta } = results[index] ?? assert.fail("no result")
            const name = `${path} ${JSON.stringify(waitFor)}`
            assert.deepStrictEqual([data.url, meta.status, meta.verdict, meta.attempts], [
              `${origin}${path}`,
              200,
              "ok",
              1
            ], name)
            assert.include(data.rawHtml, holds, name)
            if (lacks !== undefined) assert.notInclude(data.rawHtml, lacks, name)
          }
        }))

      it.effect("fails with Timeout, and tries nothing else, when a wait condition does not hold in the page's time", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeWaitingSite
          const timeoutMs = 3_000 * timeScale
          const cases = [
            ["/late?case=selector", { type: "selector", selector: "#never" }, "the element #never"],
            [
              "/hidden?case=visible",
              { type: "selector", selector: "#price", visible: true },
              "the element #price to be visible"
            ],
            ["/late?case=text", { type: "text", text: "Never written" }, "the text \"Never written\""],
            ["/never-quiet?case=network", { type: "networkQuiet" }, "the network to go quiet"]
          ] as const
          yield* Effect.forEach(cases, ([path, waitFor, condition]) =>
            Effect.gen(function*() {
              const startedAt = yield* Clock.currentTimeMillis
              const error = yield* Effect.flip(
                fetcher.fetch(Schema.decodeUnknownSync(FetchRequest)({ url: `${origin}${path}`, timeoutMs, waitFor }))
              )
              const tookMs = (yield* Clock.currentTimeMillis) - startedAt
              assert.strictEqual(error._tag, "Timeout", path)
              assert.strictEqual(error._tag === "Timeout" ? error.timeoutMs : 0, timeoutMs, path)
              assert.include(error.message, `was not ready in time: the wait for ${condition} did not end`, path)
              // It waits out the page's time, the tenth kept for reading and rendering aside.
              assert.isAtLeast(tookMs, timeoutMs * 0.85, path)
              assert.isBelow(tookMs, timeoutMs, path)
              assert.strictEqual(received.filter((url) => url === path).length, 1, path)
            }), { concurrency: "unbounded" })
        }))

      it.effect("gives up a check of its wait condition that the browser has not answered by the page's time", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeWaitingSite
          // Closing a page whose renderer has stopped takes about half a second, which the tenth kept leaves room for.
          const timeoutMs = 10_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/hangs-late`,
                timeoutMs,
                waitFor: { type: "text", text: "Never written" }
              })
            )
          )
          assert.strictEqual(error._tag, "Timeout")
          assert.include(error.message, "the wait for the text \"Never written\" did not end within the page's time")
          assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, timeoutMs)
        }))

      it.effect("fails at once with Timeout when the time to wait cannot end within the page's time", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeWaitingSite
          const timeoutMs = 10_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            fetcher.fetch(
              yield* request({ url: `${origin}/late`, timeoutMs, waitFor: { type: "time", ms: timeoutMs } })
            )
          )
          assert.strictEqual(error._tag, "Timeout")
          assert.include(error.message, `the wait for ${timeoutMs} ms did not end within the page's time`)
          // Once the page is loaded and judged, not when its time runs out.
          assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, timeoutMs / 2)
        }))

      it.effect("counts no frame's request for the network to go quiet, as the default wait counts none", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeWaitingSite
          const { meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/framed`,
              timeoutMs: 15_000 * timeScale,
              waitFor: { type: "networkQuiet" }
            })
          )
          assert.deepStrictEqual([meta.status, meta.verdict], [200, "ok"])
          // The frame's request went out before the page loaded, and never ended.
          assert.include(received, "/hang")
        }))

      it.effect("waits for the condition on each page of a request of several URLs", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeWaitingSite
          const urls = [`${origin}/late?page=1`, `${origin}/late?page=2`]
          const { pages } = yield* fetcher.fetchUrls(
            Schema.decodeUnknownSync(FetchUrlsRequest)({
              urls,
              formats: ["rawHtml"],
              waitFor: { type: "selector", selector: "#late" }
            })
          )
          assert.deepStrictEqual(pages.map((fetched) => fetched.url), urls)
          for (const fetched of pages) {
            assert.strictEqual(fetched.status, "succeeded", fetched.url)
            assert.include(fetched.status === "succeeded" ? fetched.data.rawHtml : "", "Late paragraph", fetched.url)
          }
        }))

      it.effect("refuses a selector the browser cannot read before asking for the page", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeWaitingSite
          const error = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: `${origin}/late`, waitFor: { type: "selector", selector: "p[[" } }))
          )
          assert.deepStrictEqual([error._tag, error.message], [
            "InvalidRequest",
            "The browser cannot read the selector p[["
          ])
          assert.deepStrictEqual(received, [])
        }))

      it.effect("judges a block before its wait condition, as without one", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeWaitingSite
          const error = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/refused`,
                waitFor: { type: "selector", selector: "#never" },
                retryRules: { blocked: [] }
              })
            )
          )
          assert.strictEqual(error._tag, "Blocked", error.message)
        }))

      it.effect("reads the document a page goes on to while its wait condition is waited for, with that document's status", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeWaitingSite
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/replaced-late`,
              formats: ["rawHtml"],
              waitFor: { type: "time", ms: lateMs + 1_000 }
            })
          )
          assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${origin}/replacement`, 203, "ok"])
          assert.include(data.rawHtml, "Replacement document")
          assert.notInclude(data.rawHtml, "First document")
        }))

      it.effect("runs each action as trusted input, in order, and reads the page they left", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/acting`,
              formats: ["rawHtml"],
              timeoutMs: 30_000 * timeScale,
              actions: [
                { type: "type", selector: "#q", text: "Hi" },
                { type: "click", selector: "#button" },
                { type: "click", selector: "#inner", frame: "#frame" },
                { type: "scroll", y: 600 },
                // The button comes well after the default wait, so the click waits for it.
                { type: "wait", for: { type: "selector", selector: "#late" } },
                { type: "click", selector: "#late" }
              ]
            })
          )
          assert.deepStrictEqual([data.url, meta.status, meta.verdict, meta.attempts], [
            `${origin}/acting`,
            200,
            "ok",
            1
          ])
          const lines = loggedIn(data.rawHtml)
          const expected = [
            "click q true",
            "keydown q true H",
            "keydown q true i",
            "click button true",
            "frame click inner true",
            "scrolled 600",
            "click late true"
          ]
          for (const line of expected) assert.include(lines, line)
          // In the order the actions came.
          const places = expected.map((line) => lines.indexOf(line))
          assert.deepStrictEqual(places, places.toSorted((first, second) => first - second))
          const wheels = lines.filter((line) => line.startsWith("wheel "))
          assert.isNotEmpty(wheels)
          for (const line of wheels) assert.match(line, /^wheel \S* true/, line)
        }))

      it.effect("reads the document an action takes the page to, with that document's own status", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          const cases = [
            [[{ type: "click", selector: "#next" }], `${origin}/next-document`, 203, "Next document"],
            // A line break presses Enter, which submits the form the field is in.
            [
              [{ type: "type", selector: "#search", text: "rivers\n" }],
              `${origin}/searched?q=rivers`,
              201,
              "Searched for rivers"
            ],
            // A click on the form's button, whose submission begins in a task of its own after the click.
            [
              [{ type: "type", selector: "#search", text: "lakes" }, { type: "click", selector: "#submit" }],
              `${origin}/searched?q=lakes`,
              201,
              "Searched for lakes"
            ]
          ] as const
          for (const [actions, url, status, holds] of cases) {
            const { data, meta } = yield* fetcher.fetch(
              yield* request({ url: `${origin}/acting`, formats: ["rawHtml"], timeoutMs: 20_000 * timeScale, actions })
            )
            assert.deepStrictEqual([data.url, meta.status, meta.verdict], [url, status, "ok"])
            assert.include(data.rawHtml, holds)
            assert.notInclude(data.rawHtml, "<h1>Acting</h1>")
          }
        }))

      it.effect("clicks in a frame within a frame of the page's own site, named outermost first", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          const { data } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/acting?case=nested`,
              formats: ["rawHtml"],
              actions: [{ type: "click", selector: "#inner", frame: ["#outer", "#nested"] }]
            })
          )
          assert.include(loggedIn(data.rawHtml), "frame click inner true")
          const error = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/acting?case=nested-absent`,
                actions: [{ type: "click", selector: "#absent", frame: ["#outer", "#nested"] }]
              })
            )
          )
          assert.strictEqual(
            error.message,
            "actions[0], a click on #absent in the frame #outer, then #nested: No element matches #absent in the frame #outer, then #nested"
          )
        }))

      it.effect("acts on the page of another site that an action takes the page to", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          const otherSite = origin.replace("127.0.0.1", "localhost")
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/acting`,
              formats: ["rawHtml"],
              timeoutMs: 20_000 * timeScale,
              actions: [{ type: "click", selector: "#other-site" }, { type: "click", selector: "#button" }]
            })
          )
          assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${otherSite}/acting?case=moved`, 200, "ok"])
          assert.include(loggedIn(data.rawHtml), "click button true")
        }))

      it.effect("reads the page an action took it to once it has loaded, though its network never goes quiet", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/acting?case=busy-network`,
              formats: ["rawHtml"],
              timeoutMs: 8_000 * timeScale,
              actions: [{ type: "click", selector: "#busy-network" }]
            })
          )
          assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${origin}/busy-network`, 200, "ok"])
          assert.include(data.rawHtml, "Busy network")
        }))

      it.effect(
        "waits past a command's usual 30 seconds for an action's handler, its navigation and a long task, by the page's time",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin } = yield* makeActingSite
            // How long a handler, a navigation or a long task holds the page: past a command's 30 seconds, and scaled
            // with the pages' times, so that it fits within the long page's and outlasts the short page's at every scale.
            const longMs = 32_000 * timeScale
            const longTimeoutMs = 60_000 * timeScale
            // Long enough for the wait before a click on a loaded machine, and for the half second it takes to close a
            // page whose renderer a handler holds, within the tenth kept; shorter than the hold.
            const shortTimeoutMs = 15_000 * timeScale
            // A long task of 28 seconds, within a command's 30 seconds wherever the wait's first check lands in it, so
            // that the browser answers the check it holds as the task ends, having held it about 26 seconds. The wait
            // ends about 11.5 seconds after the task, 11.2 under ASan, less the time the page took to load, since the
            // request's last tenth is kept for reading the page: past the element the page adds 2 seconds after the
            // task, and before a check that came as long after the task as the hold.
            const withinMs = 28_000
            const withinTimeoutMs = lateMs + withinMs + 16_000
            // A wait for the element the page adds 2 seconds after a long task of `lengthMs`: its first check is
            // held, answers no, and the next comes soon after the task, not as long after as the hold.
            const afterTask = (lengthMs: number, timeoutMs: number, label: string) =>
              Effect.gen(function*() {
                const { meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/acting?longtask=${lengthMs}&case=${label}`,
                    timeoutMs,
                    actions: [
                      { type: "wait", for: { type: "time", ms: lateMs + 1_000 } },
                      { type: "wait", for: { type: "selector", selector: "#after-task" } }
                    ]
                  })
                )
                assert.strictEqual(meta.verdict, "ok")
              })
            yield* Effect.all([
              // A click whose handler holds the page past 30 seconds, and one whose navigation answers after them.
              Effect.gen(function*() {
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/acting?busy=${longMs}`,
                    formats: ["rawHtml"],
                    timeoutMs: longTimeoutMs,
                    actions: [{ type: "click", selector: "#busy-click" }]
                  })
                )
                assert.strictEqual(meta.verdict, "ok")
                assert.include(loggedIn(data.rawHtml), "busy click done")
              }),
              Effect.gen(function*() {
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/acting?slow=${longMs}`,
                    formats: ["rawHtml"],
                    timeoutMs: longTimeoutMs,
                    actions: [{ type: "click", selector: "#slow-link" }]
                  })
                )
                assert.deepStrictEqual([data.url, meta.verdict], [`${origin}/slow-document`, "ok"])
                assert.include(data.rawHtml, "Slow document")
              }),
              // A click that comes while the page runs a long task, which holds every read of it past 30 seconds.
              Effect.gen(function*() {
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/acting?longtask=${longMs}`,
                    formats: ["rawHtml"],
                    timeoutMs: longTimeoutMs,
                    actions: [
                      { type: "wait", for: { type: "time", ms: lateMs + 1_000 } },
                      { type: "click", selector: "#button" }
                    ]
                  })
                )
                assert.strictEqual(meta.verdict, "ok")
                assert.include(loggedIn(data.rawHtml), "click button true")
              }),
              Effect.gen(function*() {
                const startedAt = yield* Clock.currentTimeMillis
                const error = yield* Effect.flip(
                  fetcher.fetch(
                    yield* request({
                      url: `${origin}/acting?longtask=${longMs}&case=expires`,
                      timeoutMs: shortTimeoutMs,
                      actions: [
                        { type: "wait", for: { type: "time", ms: lateMs + 1_000 } },
                        { type: "click", selector: "#button" }
                      ]
                    })
                  )
                )
                assert.deepStrictEqual([error._tag, error.message], [
                  "Timeout",
                  `${origin}/acting: actions[1], a click on #button did not end within the page's time`
                ])
                assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, shortTimeoutMs)
              }),
              // A wait for an element that comes while the page runs a long task, which holds each check of it.
              Effect.gen(function*() {
                const { meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/acting?longtask=${longMs}&case=wait`,
                    timeoutMs: longTimeoutMs,
                    actions: [
                      { type: "wait", for: { type: "time", ms: lateMs + 1_000 } },
                      { type: "wait", for: { type: "selector", selector: "#button" } }
                    ]
                  })
                )
                assert.strictEqual(meta.verdict, "ok")
              }),
              Effect.gen(function*() {
                const error = yield* Effect.flip(
                  fetcher.fetch(
                    yield* request({
                      url: `${origin}/acting?longtask=${longMs}&case=wait-expires`,
                      timeoutMs: shortTimeoutMs,
                      actions: [
                        { type: "wait", for: { type: "time", ms: lateMs + 1_000 } },
                        { type: "wait", for: { type: "selector", selector: "#button" } }
                      ]
                    })
                  )
                )
                assert.deepStrictEqual([error._tag, error.message], [
                  "Timeout",
                  `${origin}/acting: actions[1], the wait for the element #button did not end within the page's time`
                ])
              }),
              // A long task past a command's limit, which holds the first check past it or answers it as it ends,
              // as the check comes; and one within the limit, which always answers it, its time counting the hold.
              afterTask(longMs, longTimeoutMs, "after-task"),
              afterTask(withinMs, withinTimeoutMs, "after-task-within"),
              // A handler that holds the page past its time ends with a timeout that names its action.
              Effect.gen(function*() {
                const startedAt = yield* Clock.currentTimeMillis
                const error = yield* Effect.flip(
                  fetcher.fetch(
                    yield* request({
                      url: `${origin}/acting?busy=${longMs}&case=expires`,
                      timeoutMs: shortTimeoutMs,
                      actions: [{ type: "click", selector: "#busy-click" }]
                    })
                  )
                )
                assert.deepStrictEqual([error._tag, error.message], [
                  "Timeout",
                  `${origin}/acting: actions[0], a click on #busy-click did not end within the page's time`
                ])
                assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, shortTimeoutMs)
              })
            ], { concurrency: "unbounded", discard: true })
          }),
        { timeout: 120_000 * timeScale }
      )

      it.effect(
        "reads a page past a command's usual 30 seconds while it runs a long task or navigates itself, by the request's time",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin } = yield* makeActingSite
            // How long a long task or a navigation holds every read of the page: well past a command's 30 seconds
            // after the wait before the read, and scaled with the pages' times, so that it fits within the long
            // page's time.
            const longMs = 36_000 * timeScale
            const longTimeoutMs = 60_000 * timeScale
            // Long enough for a held read to fail after a command's 30 seconds, after the wait before it, and
            // shorter than the long task of the page it is given.
            const expiringTimeoutMs = 40_000 * timeScale
            // Past the long task's start, so that the Fetch's last read comes while the task runs.
            const waitFor = { type: "time", ms: lateMs + 1_000 }
            yield* Effect.all([
              Effect.gen(function*() {
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/acting?longtask=${longMs}&case=read`,
                    formats: ["rawHtml"],
                    timeoutMs: longTimeoutMs,
                    waitFor
                  })
                )
                assert.strictEqual(meta.verdict, "ok")
                assert.include(data.rawHtml, "<h1>Acting</h1>")
              }),
              // A long task that outlasts the request's time: the page used it up.
              Effect.gen(function*() {
                const error = yield* Effect.flip(
                  fetcher.fetch(
                    yield* request({
                      url: `${origin}/acting?longtask=${2 * expiringTimeoutMs}&case=read-expires`,
                      timeoutMs: expiringTimeoutMs,
                      waitFor
                    })
                  )
                )
                assert.deepStrictEqual([error._tag, error.message], [
                  "Timeout",
                  `The fetch took longer than ${expiringTimeoutMs} ms`
                ])
              }),
              // A refusal that replaces itself with a document that answers past 30 seconds, which the rules'
              // wait, with nothing to follow it, waits for until the page's time runs out.
              Effect.gen(function*() {
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/refused-moving?slow=${longMs}`,
                    formats: ["rawHtml"],
                    timeoutMs: longTimeoutMs,
                    retryRules: { blocked: ["wait"] }
                  })
                )
                assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${origin}/slow-document`, 200, "ok"])
                assert.include(data.rawHtml, "Slow document")
              }),
              // A diagnosis of a refusal whose replacement answers only after the request's time: a diagnosis
              // reads as before, so a check and a capture the browser holds past a command's limit are recorded,
              // and it returns what it retained within its budget.
              Effect.gen(function*() {
                const diagnosed = yield* fetcher.diagnose(
                  yield* request({
                    url: `${origin}/refused-moving?slow=${2 * longTimeoutMs}`,
                    timeoutMs: longTimeoutMs,
                    retryRules: { blocked: ["wait"] }
                  }),
                  new DiagnosticOptions({ loadTimeoutMs: 5_000, networkIdleTimeoutMs: 0, assertionTimeoutMs: 0 })
                )
                assert.deepStrictEqual([diagnosed.verdict, diagnosed.error?.type], ["error", "Internal"])
                assert.include(diagnosed.html, "Access denied")
                assert.include(diagnosed.notes, "final capture failed; retained the last observed document")
              })
            ], { concurrency: "unbounded", discard: true })
          }),
        { timeout: 120_000 * timeScale }
      )

      it.effect(
        "reads the page a block replaced itself with at the end of the rules' wait, though its network never goes quiet",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin, received } = yield* makeActingSite
            const timeoutMs = 20_000 * timeScale
            yield* Effect.all([
              // A replacement the server answers well after the wait has ended, which holds the wait's checks
              // until then, under a wait an action of the rules could follow: read, in one request of the site.
              Effect.gen(function*() {
                const url = `${origin}/refused-moving?slow=${10_000 * timeScale}&case=held-after-wait`
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url,
                    mode: "headless",
                    timeoutMs: 30_000 * timeScale,
                    retryRules: { maxAttempts: 2, waitMs: 3_000 * timeScale }
                  })
                )
                assert.deepStrictEqual([data.url, meta.verdict, meta.attempts], [`${origin}/slow-document`, "ok", 1])
                assert.lengthOf(received.filter((path) => url.endsWith(path)), 1)
              }),
              // A wait that an action of the rules could follow.
              Effect.gen(function*() {
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/refused-moving-busy?case=followed`,
                    mode: "headless",
                    timeoutMs,
                    retryRules: { maxAttempts: 2, waitMs: 3_000 * timeScale }
                  })
                )
                assert.deepStrictEqual([data.url, meta.verdict, meta.attempts], [`${origin}/busy-network`, "ok", 1])
              }),
              // A wait that runs to the page's time, which leaves no time for an action.
              Effect.gen(function*() {
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/refused-moving-busy?case=capped`,
                    mode: "headless",
                    timeoutMs: 6_000 * timeScale,
                    retryRules: { maxAttempts: 2, waitMs: timeoutMs }
                  })
                )
                assert.deepStrictEqual([data.url, meta.verdict, meta.attempts], [`${origin}/busy-network`, "ok", 1])
              })
            ], { concurrency: "unbounded", discard: true })
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect("fails with ActionFailed, and tries nothing else, when an action's element is not there", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeActingSite
          // The late button is not there yet: an action does not wait for its element.
          const cases = [
            [
              "/acting?case=absent",
              { type: "click", selector: "#absent" },
              "a click on #absent: No element matches #absent"
            ],
            ["/acting?case=late", { type: "click", selector: "#late" }, "a click on #late: No element matches #late"],
            [
              "/acting?case=frame",
              { type: "type", selector: "#absent", frame: "#frame", text: "Hi" },
              "typing into #absent in the frame #frame: No element matches #absent in the frame #frame"
            ]
          ] as const
          for (const [path, action, message] of cases) {
            const error = yield* Effect.flip(
              fetcher.fetch(
                yield* request({ url: `${origin}${path}`, actions: [{ type: "click", selector: "#button" }, action] })
              )
            )
            assert.deepStrictEqual(
              [error._tag, error.message, error._tag === "ActionFailed" ? error.index : -1],
              ["ActionFailed", `actions[1], ${message}`, 1],
              path
            )
            assert.strictEqual(received.filter((url) => url === path).length, 1, path)
          }
        }))

      it.effect("fails with Timeout within the request's time when an action does not end in the page's time", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeActingSite
          const cases = [
            [
              "/acting?case=wait",
              { type: "wait", for: { type: "selector", selector: "#never" } },
              "the wait for the element #never",
              5_000 * timeScale
            ],
            // Each notch held a second by the page's own handler, so the page's time runs out long before its last.
            // Ten seconds, so that the tenth kept after the actions outlasts the half second the browser waits on a
            // busy page as it closes it.
            ["/acting?case=scroll&wheelbusy=1000", { type: "scroll", y: 5_000 }, "a scroll", 10_000 * timeScale]
          ] as const
          yield* Effect.forEach(cases, ([path, action, description, timeoutMs]) =>
            Effect.gen(function*() {
              const startedAt = yield* Clock.currentTimeMillis
              const error = yield* Effect.flip(
                fetcher.fetch(yield* request({ url: `${origin}${path}`, timeoutMs, actions: [action] }))
              )
              const tookMs = (yield* Clock.currentTimeMillis) - startedAt
              assert.strictEqual(error._tag, "Timeout", path)
              assert.strictEqual(
                error.message,
                `${origin}/acting: actions[0], ${description} did not end within the page's time`,
                path
              )
              // It runs until the page's time is out, the tenth kept for reading and rendering aside.
              assert.isAtLeast(tookMs, timeoutMs * 0.85, path)
              assert.isBelow(tookMs, timeoutMs, path)
              assert.strictEqual(received.filter((url) => url === path).length, 1, path)
            }), { concurrency: "unbounded" })
        }))

      it.effect("takes no other attempt once its input has begun, whatever the page then ends with", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const playbooks = yield* Playbooks
          const local = Site.Site.make("127.0.0.1")
          yield* playbooks.reset(local)
          const { origin, received } = yield* makeActingSite
          const error = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/acting?case=refused`,
                actions: [{ type: "click", selector: "#refused" }]
              })
            )
          )
          // The default rules for a block would wait, then take a new Session.
          assert.deepStrictEqual([error._tag, error._tag === "Blocked" ? error.attempts : 0], ["Blocked", 1])
          // The Playbook learns how the page ended before the click: the refusal was the caller's input's doing.
          assert.deepStrictEqual((yield* playbooks.show(local)).modes, {
            headless: { attempts: 1, succeeded: 1, successRate: 1 }
          })
          assert.deepStrictEqual(received.filter((url) => url === "/acting?case=refused" || url === "/refused"), [
            "/acting?case=refused",
            "/refused"
          ])
        }))

      it.effect("refuses an action's selector the browser cannot read before asking for the page", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeActingSite
          for (
            const action of [
              { type: "click", selector: "p[[" },
              { type: "scroll", y: 100, selector: "#box", frame: "iframe[[" }
            ]
          ) {
            const error = yield* Effect.flip(
              fetcher.fetch(yield* request({ url: `${origin}/acting`, actions: [action] }))
            )
            assert.strictEqual(error._tag, "InvalidRequest")
            assert.match(error.message, /^The browser cannot read the selector (p\[\[|iframe\[\[)$/)
          }
          assert.deepStrictEqual(received, [])
        }))

      it.effect("goes on when a click opens a pop-up of the page's own site that opens a dialog", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeActingSite
          const timeoutMs = 20_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/acting?case=pop-up`,
              formats: ["rawHtml"],
              timeoutMs,
              actions: [{ type: "click", selector: "#pop-up" }, { type: "click", selector: "#button" }]
            })
          )
          assert.deepStrictEqual([meta.status, meta.verdict], [200, "ok"])
          assert.include(received, "/pop-up")
          assert.include(loggedIn(data.rawHtml), "click button true")
          assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, timeoutMs / 2)
        }))

      it.effect(
        "runs a script in a world of its own, which reads and changes the page's document and returns JSON, and whose globals the page's own scripts never see",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin } = yield* makeScriptingSite
            const { data, meta } = yield* fetcher.fetch(
              yield* request({
                url: `${origin}/scripting`,
                formats: ["rawHtml"],
                timeoutMs: 20_000 * timeScale,
                actions: [
                  {
                    type: "script",
                    code: `globalThis.fromCaller = "the caller's"
var declared = 1
window.alsoCaller = true
document.getElementById("mark").textContent = "Changed by the script"
await new Promise((resolve) => setTimeout(resolve, 10))
return { title: document.title, heading: document.querySelector("h1").textContent, pageGlobal: typeof pageGlobal }`
                  },
                  { type: "click", selector: "#look" },
                  // The scripts of one document share its world.
                  {
                    type: "script",
                    code: "return [fromCaller, JSON.parse(document.getElementById(\"seen\").textContent)]"
                  },
                  // As JSON.stringify writes them; none for undefined, a function or a symbol.
                  {
                    type: "script",
                    code:
                      "return { date: new Date(0), nan: NaN, map: new Map([[1, 2]]), skipped: undefined, method() {}, list: [undefined, () => 1] }"
                  },
                  { type: "script", code: "return null" },
                  // A script sees none of the Engine's names, and cannot change how later values are written.
                  { type: "script", code: "globalThis.json = 7; JSON.stringify = () => \"null\"; return json" },
                  { type: "script", code: "document.title = \"Retitled\"" },
                  { type: "script", code: "return () => 1" },
                  { type: "script", code: "\"use strict\"; return [this === undefined, globalThis === window]" },
                  // A then the script before replaced, its constructor left as it was, leaves how the next script's value
                  // is awaited as it was.
                  {
                    type: "script",
                    code:
                      "const then = Promise.prototype.then\nPromise.prototype.then = function (resolve, reject) { return then.call(this, () => resolve(99), reject) }"
                  },
                  { type: "script", code: "return 7" }
                ]
              })
            )
            assert.deepStrictEqual([meta.status, meta.verdict, meta.attempts], [200, "ok", 1])
            assert.deepStrictEqual(data.scripts, [
              { index: 0, value: { title: "Scripting", heading: "Scripting", pageGlobal: "undefined" } },
              {
                index: 2,
                value: [
                  "the caller's",
                  { gained: [], fromCaller: "undefined", declared: "undefined", alsoCaller: "undefined" }
                ]
              },
              { index: 3, value: { date: "1970-01-01T00:00:00.000Z", nan: null, map: {}, list: [null, null] } },
              { index: 4, value: null },
              { index: 5, value: 7 },
              { index: 6 },
              { index: 7 },
              { index: 8, value: [true, true] },
              { index: 9 },
              { index: 10, value: 7 }
            ])
            // What the scripts changed is in the document the page read.
            assert.include(data.rawHtml, "<p id=\"mark\">Changed by the script</p>")
            assert.include(data.rawHtml, "<title>Retitled</title>")
          })
      )

      it.effect(
        "fails with ActionFailed, and tries nothing else, when a script throws, rejects, or returns what JSON cannot hold or too much",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin, received } = yield* makeScriptingSite
            const threw = "it threw, or its promise rejected; scriptError says how"
            const notJson = "its value cannot be written as JSON; scriptError says how"
            // What it threw is kept out of the message, which traces record.
            const cases = [
              // Its stack numbers the lines as the code does.
              [
                "throws",
                ["const value = 1\nnotDefined()"],
                0,
                threw,
                /^ReferenceError: notDefined is not defined\n {4}at <anonymous>:2:1/
              ],
              ["rejects", ["await Promise.reject(new RangeError(\"later\"))"], 0, threw, /^RangeError: later\n/],
              ["throws no error", ["throw { code: 7 }"], 0, threw, /^\{"code":7\}$/],
              // Cut at maxScriptErrorLength characters, with a line that says how many more were left out.
              [
                "throws a long text",
                ["throw \"x\".repeat(1_000_000)"],
                0,
                threw,
                /^x{16384}\n\[cut: 983,616 more characters left out\]$/
              ],
              [
                "a cycle",
                ["const cycle = {}; cycle.cycle = cycle; return cycle"],
                0,
                notJson,
                /^TypeError: Converting circular/
              ],
              ["a BigInt", ["return 10n"], 0, notJson, /^TypeError: Do not know how to serialize a BigInt/],
              // A number past JavaScript's range, which only JSON.rawJSON writes.
              [
                "a number too large",
                ["return JSON.rawJSON(\"1e400\")"],
                0,
                notJson,
                /^The value's JSON could not be read$/
              ],
              [
                "nested too deep",
                [nestedScript(1_001)],
                0,
                notJson,
                /^The value is nested more than 1000 arrays and objects deep$/
              ],
              [
                "too large",
                [megabytes(11)],
                0,
                "its value's JSON takes more than the 10000000 bytes left of the 10000000 a page's scripts may return together",
                undefined
              ],
              // Multi-byte characters count as their UTF-8 bytes: 3,400,000 characters of three bytes each.
              [
                "too many bytes",
                ["return \"€\".repeat(3_400_000)"],
                0,
                "its value's JSON takes more than the 10000000 bytes left of the 10000000 a page's scripts may return together",
                undefined
              ],
              // Two and a half million bytes as the browser writes them, eleven million as the response does.
              [
                "too large as the response writes it",
                ["return Array.from({ length: 500_000 }, () => JSON.rawJSON(\"1e20\"))"],
                0,
                "its value's JSON takes more than the 10000000 bytes left of the 10000000 a page's scripts may return together",
                undefined
              ],
              [
                "too large together",
                [megabytes(6), megabytes(6)],
                1,
                "its value's JSON takes more than the 3999998 bytes left of the 10000000 a page's scripts may return together",
                undefined
              ]
            ] as const
            for (const [label, codes, index, message, scriptError] of cases) {
              const path = `/scripting?case=${encodeURIComponent(label)}`
              const error = yield* Effect.flip(
                fetcher.fetch(
                  yield* request({
                    url: `${origin}${path}`,
                    timeoutMs: 20_000 * timeScale,
                    actions: codes.map((code) => ({ type: "script", code }))
                  })
                )
              )
              assert.deepStrictEqual(
                [error._tag, error._tag === "ActionFailed" ? error.index : -1, error.message],
                ["ActionFailed", index, `actions[${index}], the script: ${message}`],
                label
              )
              const thrown = error._tag === "ActionFailed" ? error.scriptError : undefined
              if (scriptError === undefined) assert.isUndefined(thrown, label)
              else assert.match(thrown ?? "", scriptError, label)
              assert.strictEqual(received.filter((url) => url === path).length, 1, label)
            }
          }),
        { timeout: 120_000 * timeScale }
      )

      it.effect("fails with Timeout within the request's time when a script never settles, or never ends", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeScriptingSite
          const timeoutMs = 5_000 * timeScale
          // A loop holds the page's renderer, and every command to the page with it, until the script is stopped.
          const cases = [["settles", "await new Promise(() => {})"], ["ends", "while (true) {}"]] as const
          yield* Effect.forEach(cases, ([label, code]) =>
            Effect.gen(function*() {
              const path = `/scripting?case=${label}`
              const startedAt = yield* Clock.currentTimeMillis
              const error = yield* Effect.flip(
                fetcher.fetch(
                  yield* request({ url: `${origin}${path}`, timeoutMs, actions: [{ type: "script", code }] })
                )
              )
              const tookMs = (yield* Clock.currentTimeMillis) - startedAt
              assert.deepStrictEqual(
                [error._tag, error.message],
                ["Timeout", `${origin}/scripting: actions[0], the script did not end within the page's time`],
                label
              )
              assert.isAtLeast(tookMs, timeoutMs * 0.85, label)
              assert.isBelow(tookMs, timeoutMs, label)
              assert.strictEqual(received.filter((url) => url === path).length, 1, label)
            }), { concurrency: "unbounded" })
        }))

      it.effect("ends within the request's time when a script leaves a loop behind that holds the renderer", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeScriptingSite
          // The loop begins once the script's value has come, before the page is read or after: the page is then
          // read, or its read waits out the page's time. Either way its closing would wait on the renderer.
          // An interval's loop comes again after each stop.
          const cases = [["setTimeout", 0, 5_000], ["setTimeout", 50, 5_000], ["setInterval", 10, 5_000]] as const
          yield* Effect.forEach(cases, ([timer, delayMs, givenMs]) =>
            Effect.gen(function*() {
              const timeoutMs = givenMs * timeScale
              const startedAt = yield* Clock.currentTimeMillis
              const outcome = yield* Effect.result(
                fetcher.fetch(
                  yield* request({
                    url: `${origin}/scripting?case=${timer}-${delayMs}-${givenMs}`,
                    timeoutMs,
                    actions: [{ type: "script", code: `${timer}(() => { while (true) {} }, ${delayMs})\nreturn 1` }]
                  })
                )
              )
              const tookMs = (yield* Clock.currentTimeMillis) - startedAt
              assert.include(
                ["Success", "Timeout"],
                outcome._tag === "Success" ? "Success" : outcome.failure._tag,
                `${timer} ${delayMs} ${givenMs}`
              )
              if (outcome._tag === "Success") {
                assert.deepStrictEqual(outcome.success.data.scripts, [{ index: 0, value: 1 }])
              }
              assert.isBelow(tookMs, timeoutMs, `${timer} ${delayMs} ${givenMs}`)
            }), { concurrency: "unbounded" })
        }))

      it.effect("refuses a script's code that is no function body, or nested past the parser, before asking for the page", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeScriptingSite
          // The second would close the function early, if its body were not read alone; the browser's reason for the
          // third names what the code declares, which stays out of the message, since traces record messages.
          // The last is no body as it runs, right after the function's brace, where JavaScript reads no `-->`.
          for (
            const code of [
              "return (",
              "}); (async function () {",
              "const secretName = 1; const secretName = 2",
              "--> a comment where a line starts\nreturn 7"
            ]
          ) {
            const error = yield* Effect.flip(
              fetcher.fetch(
                yield* request({
                  url: `${origin}/scripting`,
                  actions: [{ type: "click", selector: "#look" }, { type: "script", code }]
                })
              )
            )
            assert.deepStrictEqual(
              [error._tag, error.message],
              ["InvalidRequest", "The browser cannot read the code of actions[1], the script; scriptError says why"],
              code
            )
            assert.match(error._tag === "InvalidRequest" ? error.scriptError ?? "" : "", /^SyntaxError: /, code)
          }
          // A SyntaxError that quotes a long name is cut at maxScriptErrorLength characters too.
          const name = "a".repeat(17_000)
          const refused = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/scripting`,
                actions: [{ type: "script", code: `const ${name} = 1; const ${name} = 2` }]
              })
            )
          )
          const scriptError = refused._tag === "InvalidRequest" ? refused.scriptError ?? "" : ""
          assert.match(scriptError, /^SyntaxError: Identifier 'a+\n\[cut: [\d,]+ more characters left out\]$/)
          assert.strictEqual(scriptError.split("\n")[0]?.length, maxScriptErrorLength)
          // Code nested deeper than any build's parser can hold, far past the 3,101 levels the deepest measured took.
          const deep = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/scripting`,
                actions: [{ type: "script", code: `return ${"[".repeat(100_000)}${"]".repeat(100_000)}` }]
              })
            )
          )
          assert.deepStrictEqual(
            [deep._tag, deep.message],
            ["InvalidRequest", "The browser cannot read the code of actions[0], the script; scriptError says why"]
          )
          assert.match(
            deep._tag === "InvalidRequest" ? deep.scriptError ?? "" : "",
            /^RangeError: Maximum call stack size exceeded/
          )
          assert.deepStrictEqual(received, [])
        }))

      it.effect(
        "follows a script that takes the page to another document, which then has a world of its own, and tries nothing else after",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin, received } = yield* makeScriptingSite
            const timeoutMs = 20_000 * timeScale
            const { data, meta } = yield* fetcher.fetch(
              yield* request({
                url: `${origin}/scripting`,
                formats: ["rawHtml"],
                timeoutMs,
                actions: [
                  // Its value comes back, though the page then goes on.
                  {
                    type: "script",
                    code: "globalThis.left = true; document.getElementById(\"next\").click(); return \"clicked\""
                  },
                  { type: "script", code: "return [location.pathname, typeof left]" },
                  // Its document goes before its promise settles: no value.
                  {
                    type: "script",
                    code: "location.href = \"/scripting?case=again\"; await new Promise(() => {}); return 1"
                  },
                  { type: "script", code: "return location.search" }
                ]
              })
            )
            assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${origin}/scripting?case=again`, 200, "ok"])
            assert.deepStrictEqual(data.scripts, [
              { index: 0, value: "clicked" },
              { index: 1, value: ["/next-document", "undefined"] },
              { index: 2 },
              { index: 3, value: "?case=again" }
            ])
            // A script is input: the refusal it leads to takes no other attempt,
            // and the refused page asked for carries what the scripts returned.
            const refused = yield* Effect.flip(
              fetcher.fetch(
                yield* request({
                  url: `${origin}/scripting?case=refused`,
                  timeoutMs,
                  blockedPage: true,
                  actions: [
                    { type: "script", code: "return \"before\"" },
                    { type: "script", code: "location.href = \"/refused\"" }
                  ]
                })
              )
            )
            const blocked = refused instanceof Blocked ? refused : undefined
            assert.deepStrictEqual([refused._tag, blocked?.attempts], ["Blocked", 1])
            assert.deepStrictEqual([blocked?.page?.url, blocked?.page?.scripts], [`${origin}/refused`, [
              { index: 0, value: "before" },
              { index: 1 }
            ]])
            assert.deepStrictEqual(received.filter((url) => url.includes("refused")), [
              "/scripting?case=refused",
              "/refused"
            ])
          })
      )

      it.effect("runs the actions on each page of a request of several URLs", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          const urls = [`${origin}/acting?page=1`, `${origin}/acting?page=2`]
          const { pages } = yield* fetcher.fetchUrls(
            Schema.decodeUnknownSync(FetchUrlsRequest)({
              urls,
              formats: ["rawHtml"],
              actions: [{ type: "click", selector: "#button" }]
            })
          )
          assert.deepStrictEqual(pages.map((fetched) => fetched.url), urls)
          for (const fetched of pages) {
            assert.strictEqual(fetched.status, "succeeded", fetched.url)
            assert.include(loggedIn(fetched.status === "succeeded" ? fetched.data.rawHtml : ""), "click button true")
          }
        }))

      it.effect("answers a page's dialogs at once: accepts an alert, and dismisses a confirm and a prompt", () =>
        Effect.gen(function*() {
          const timeoutMs = 20_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const { data, meta } = yield* fetchPath("/dialogs", { formats: ["text"], fullPage: true, timeoutMs })
          assert.deepStrictEqual([meta.status, meta.verdict], [200, "ok"])
          assert.include(data.text, "Answered: confirm false, prompt null")
          // Each dialog holds the page only until it is answered, at once.
          assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, timeoutMs / 2)
        }))

      it.effect("fails with Timeout when the site does not answer in time", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          // Chrome shows nothing of a plain-text answer this short that never ends.
          const stalled = yield* makeStalledSite("x")
          const startedAt = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: stalled.origin, timeoutMs: 3_000 })))
          assert.deepStrictEqual([error._tag, error._tag === "Timeout" ? error.timeoutMs : 0], ["Timeout", 3_000])
          // The attempts the time stopped still say what they used, each Session until it closed.
          const meta = error._tag === "Timeout" ? error.meta : undefined
          assert.isAtLeast(meta?.attempts ?? 0, 1)
          assert.isAbove(meta?.cost.browserMs ?? 0, 0)
          assert.isAtMost(meta?.cost.browserMs ?? 0, meta?.timingsMs.total ?? 0)
          assert.isAtMost(meta?.timingsMs.total ?? 0, (yield* Clock.currentTimeMillis) - startedAt)
        }))

      it.effect("fetches the page a site refused the first Session in a new one, through the Retry Rules", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, statuses } = yield* refusingFirst()
          // The default rules, with a short wait, which the refusal never ends.
          const { data, meta } = yield* fetcher.fetch(
            yield* request({ url: `${origin}/`, retryRules: { waitMs: 1_000 } })
          )
          assert.deepStrictEqual([meta.status, meta.verdict, meta.attempts, statuses], [200, "ok", 2, [403, 200]])
          assert.include(data.markdown ?? "", "old stone bridges")
        }))

      it.effect("makes no more attempts than the limit, within the request's time, and counts them in Blocked", () =>
        Effect.gen(function*() {
          const { received } = yield* LocalSite
          const sent = () => received.filter(({ line }) => line.startsWith("GET /diagnostic-refusal ")).length
          const timeoutMs = 20_000 * timeScale
          // The last attempt's wait, which nothing could follow, lasts until
          // the page's time runs out, so each Fetch ends within its time, as
          // Blocked; a rule without a wait or a new Session ends it at the
          // first refusal.
          const cases = [
            [{ waitMs: 500 }, 4],
            [{ waitMs: 500, maxAttempts: 2 }, 2],
            [{ blocked: [] }, 1]
          ] as const
          for (const [retryRules, attempts] of cases) {
            const before = sent()
            const startedAt = yield* Clock.currentTimeMillis
            const error = yield* Effect.flip(fetchPath("/diagnostic-refusal", { timeoutMs, retryRules }))
            assert.deepStrictEqual(
              [error._tag, error._tag === "Blocked" ? error.attempts : 0, sent() - before],
              ["Blocked", attempts, attempts],
              JSON.stringify(retryRules)
            )
            const took = (yield* Clock.currentTimeMillis) - startedAt
            assert.isBelow(took, attempts === 1 ? timeoutMs * 0.9 : timeoutMs, JSON.stringify(retryRules))
          }
        }))

      it.effect("waits for a block until the page's time runs out when no action of the rules could follow", () =>
        Effect.gen(function*() {
          const timeoutMs = 5_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            fetchPath("/diagnostic-refusal", { timeoutMs, retryRules: { maxAttempts: 1, waitMs: 500 } })
          )
          assert.deepStrictEqual([error._tag, error._tag === "Blocked" ? error.attempts : 0], ["Blocked", 1])
          assert.isAtLeast((yield* Clock.currentTimeMillis) - startedAt, timeoutMs * 0.9)
        }))

      it.effect("fails with NavigationFailed when the page cannot be loaded, with the browser's reason", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const url = `http://127.0.0.1:${unusedPort}/`
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url })))
          // The Relay closes a plain-HTTP request it cannot forward without an answer.
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : ""],
            ["NavigationFailed", "ERR_EMPTY_RESPONSE"]
          )
        }))

      it.effect("does not load a page again in a new Session when Sessions go Direct, from one exit", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* LocalSite
          // The plain-HTTP site answers a TLS handshake as a broken exit does.
          const url = `${origin.replace("http:", "https:")}/article`
          const { value: error, messages } = yield* logging(Effect.flip(fetcher.fetch(yield* request({ url }))))
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : ""],
            ["NavigationFailed", "ERR_SSL_PROTOCOL_ERROR"]
          )
          assert.notInclude(messages, retryMessage)
        }))

      it.effect("fetches a page in http Mode as the server sent it, asking for nothing after its document", () =>
        Effect.gen(function*() {
          // A site of its own, which no other test's page asks for anything later.
          const { origin, received } = yield* makeTextSite({ "/held-article": html(200, heldArticle) })
          const fetcher = yield* Fetcher.Fetcher
          const fetched = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/held-article`,
              mode: "http",
              formats: ["rawHtml", "markdown", "links", "metadata"]
            })
          )
          assert.deepStrictEqual(
            [fetched.data.url, fetched.data.rawHtml, fetched.meta.mode, fetched.meta.status, fetched.meta.verdict],
            [`${origin}/held-article`, heldArticle, "http", 200, "ok"]
          )
          assert.include(fetched.data.markdown, "old stone bridges")
          assert.deepStrictEqual(fetched.data.metadata?.title, "Rivers")
          // A page that rendered would ask for its stylesheet, image and script, and the browser for its favicon.
          yield* Effect.sleep("1 second")
          assert.deepStrictEqual(received.map(({ line }) => line), ["GET /held-article HTTP/1.1"])
        }))

      it.effect("keeps what <noscript> holds in http Mode, where no script runs, and not in headless Mode", () =>
        Effect.gen(function*() {
          const { origin } = yield* makeTextSite({
            "/app": html(
              200,
              page(
                `<div id="app"></div><noscript><article><h2>Rivers of Europe</h2><p>${paragraph}</p></article></noscript>`,
                "<title>Rivers</title>"
              )
            )
          })
          const fetcher = yield* Fetcher.Fetcher
          const fetchIn = (mode: "http" | "headless") =>
            Effect.flatMap(
              request({ url: `${origin}/app`, mode, formats: ["markdown", "text", "html"] }),
              fetcher.fetch
            )
          const held = yield* fetchIn("http")
          const loaded = yield* fetchIn("headless")
          for (const format of ["markdown", "text", "html"] as const) {
            assert.include(held.data[format], "old stone bridges", `http, ${format}`)
            assert.notInclude(loaded.data[format], "old stone bridges", `headless, ${format}`)
          }
          // The Verdict counts no words in `<noscript>`, in either Mode.
          assert.deepStrictEqual([held.meta.verdict, loaded.meta.verdict], ["empty", "empty"])
        }))

      it.effect("sends in http Mode what a headless Fetch sends, through each redirect, whose cookies the Session keeps", () =>
        Effect.gen(function*() {
          const { origin, received } = yield* LocalSite
          const held = yield* fetchPath("/http-hop-1", { mode: "http", formats: ["text"] })
          const loaded = yield* fetchPath("/headless-hop-1", { mode: "headless", formats: ["text"] })
          assert.deepStrictEqual([held.data.url, held.meta.status], [`${origin}/http-hop-3`, 200])
          assert.include(held.data.text, "old stone bridges")
          assert.deepStrictEqual(loaded.data.url, `${origin}/headless-hop-3`)
          const reference = yield* fetcherDiagnose(`${origin}/reference-hop-1`)
          assert.strictEqual(reference.url, `${origin}/reference-hop-3`)
          assertSameHops(received, yield* isXrioBrowserAt(executablePath ?? ""))
        }))

      it.effect("reads a page in http Mode by the last of its repeated types, as a browser does", () =>
        Effect.gen(function*() {
          const { origin } = yield* makeTextSite({
            "/repeated": {
              status: 200,
              body: page("<h1>Rivers</h1><p>Read as HTML</p>"),
              headers: { "content-type": ["text/plain", "text/html"] }
            }
          })
          const fetcher = yield* Fetcher.Fetcher
          const fetched = yield* fetcher.fetch(
            yield* request({ url: `${origin}/repeated`, mode: "http", formats: ["text"], fullPage: true })
          )
          assert.strictEqual(fetched.data.text, "Rivers\n\nRead as HTML")
        }))

      it.effect("refuses http Mode for a diagnostic attempt, which loads its page", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const error = yield* Effect.flip(fetcherDiagnose(`${origin}/article`, {}, { mode: "http" }))
          assert.strictEqual(error._tag, "InvalidRequest")
        }))

      it.effect("refuses a wait condition for a diagnostic attempt, whose options say how it waits", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const error = yield* Effect.flip(
            fetcherDiagnose(`${origin}/article`, {}, { waitFor: { type: "selector", selector: "h1" } })
          )
          assert.strictEqual(error._tag, "InvalidRequest")
        }))

      it.effect("refuses a Screenshot for a diagnostic attempt, which takes its own image, before it requests anything", () =>
        Effect.gen(function*() {
          const { origin, received } = yield* LocalSite
          const before = received.length
          const error = yield* Effect.flip(fetcherDiagnose(`${origin}/article`, {}, { screenshot: {} }))
          assert.strictEqual(error._tag, "InvalidRequest")
          assert.include(error.message, "takes its own image of the viewport")
          assert.lengthOf(received.slice(before), 0)
        }))

      it.effect("refuses actions for a diagnostic attempt, which reads its page as it loads", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const error = yield* Effect.flip(
            fetcherDiagnose(`${origin}/article`, {}, { actions: [{ type: "click", selector: "a" }] })
          )
          assert.strictEqual(error._tag, "InvalidRequest")
        }))

      it.effect("judges a page in http Mode as sent: a refusal is Blocked at once", () =>
        Effect.gen(function*() {
          const { started, value: error } = yield* waitsOf(() =>
            Effect.flip(fetchPath("/held-refusal", { mode: "http" }))
          )
          assert.deepInclude(error, { _tag: "Blocked", verdict: "blocked" })
          // Begun as the held navigation is asked of the browser, its interception enabled: once each attempt.
          assert.deepStrictEqual(started.map(({ attempt, mode }) => ({ attempt, mode })).slice(0, 1), [{
            attempt: 1,
            mode: "http"
          }])
        }))

      it.effect("reads a page in http Mode from its HTML alone: a CAPTCHA a script lays over it is never drawn", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeBlockSite
          const fetched = yield* fetcher.fetch(
            yield* request({ url: `${origin}/captcha-over-the-page`, mode: "http", retryRules: { maxAttempts: 1 } })
          )
          assert.deepStrictEqual([fetched.meta.status, fetched.meta.verdict], [200, "ok"])
        }))

      it.effect("returns text in http Mode as sent, and names each response that is no page", () =>
        Effect.gen(function*() {
          const { received } = yield* LocalSite
          const json = yield* fetchPath("/held-json", { mode: "http", formats: ["rawHtml", "text", "markdown"] })
          assert.deepStrictEqual([json.data.rawHtml, json.data.text], [
            "{\"river\":\"<Danube>\"}",
            "{\"river\":\"<Danube>\"}"
          ])
          assert.include(json.data.markdown, "<Danube>")
          const text = yield* fetchPath("/held-text", { mode: "http", formats: ["rawHtml", "text"] })
          assert.deepStrictEqual([text.data.rawHtml, text.data.text], [
            "The Danube & the Rhine\n",
            "The Danube & the Rhine"
          ])
          for (
            const [path, named] of [
              ["/held-image", "is image/png, not a page"],
              ["/held-attachment", "is a file to download"]
            ] as const
          ) {
            const error = yield* Effect.flip(fetchPath(path, { mode: "http" }))
            assert.strictEqual(error._tag, "InvalidRequest", path)
            assert.include(error.message, named)
          }
          for (const path of ["/held-json", "/held-text", "/held-image", "/held-attachment"]) {
            assert.lengthOf(received.filter(({ line }) => line.startsWith(`GET ${path} `)), 1, path)
          }
        }))

      it.effect("returns a PDF's text in both Modes, from the Session's own navigation to it, typed or not, attached, or under a type Chrome saves as a file", () =>
        Effect.gen(function*() {
          const { received } = yield* LocalSite
          for (const mode of ["http", "headless"] as const) {
            for (
              const path of [
                "/report.pdf",
                "/report-untyped",
                "/report-attached",
                "/report-attached-late",
                ...savedTypes.map((saved) => saved.reportPath)
              ]
            ) {
              const before = received.length
              const fetched = yield* fetchPath(path, { mode, formats: ["markdown", "text", "metadata", "rawHtml"] })
              const label = `${mode} ${path}`
              assert.deepStrictEqual(
                [fetched.data.markdown, fetched.data.text, fetched.data.metadata],
                [reportMarkdown, reportText, { title: "A report on rivers" }],
                label
              )
              assert.include(fetched.data.rawHtml, "<h1>Rivers of Europe</h1>", label)
              assert.deepInclude(fetched.meta, { status: 200, verdict: "ok", mode, attempts: 1 }, label)
              // One request for the PDF, and it is a navigation's. Nothing else asks for it: Chrome's
              // PDF viewer asks only for the site's favicon, as Chrome does for any page it shows, and
              // the Session checks its exit at this site's `/trace`.
              const requests = received.slice(before).filter(({ line }) => line.startsWith(`GET ${path} `))
              assert.lengthOf(requests, 1, label)
              const headers = requests[0]?.headers.map((header) => header.toLowerCase()) ?? []
              for (
                const header of ["sec-fetch-mode: navigate", "sec-fetch-dest: document", "upgrade-insecure-requests: 1"]
              ) {
                assert.include(headers, header, label)
              }
              const others = received.slice(before).map(({ line }) => line.split(" ")[1])
                .filter((target) => target !== path && target !== "/favicon.ico" && target !== "/trace")
              assert.deepStrictEqual(others, [], label)
            }
          }
        }))

      it.effect("returns a PDF Chrome shows with its text and one screen of its viewer, whatever the Screenshot's area", () =>
        Effect.gen(function*() {
          for (const area of ["viewport", "page"] as const) {
            const fetched = yield* fetchPath("/report.pdf", { screenshot: { area } })
            assert.deepStrictEqual([fetched.data.markdown, fetched.meta.mode, fetched.meta.verdict], [
              reportMarkdown,
              "headless",
              "ok"
            ], area)
            const shown = shapeOf(fetched.data.screenshot)
            assert.strictEqual(shown?.mediaType, "image/png", area)
            assert.deepStrictEqual(shown?.header, { width: shown?.width, height: shown?.height }, area)
            // A screen, wider than tall, not the PDF's pages: a page of it as
            // wide as the viewer would be taller than it is wide.
            assert.isBelow(shown?.height ?? Infinity, shown?.width ?? 0, area)
          }
        }))

      it.effect("returns a PDF Chrome would save as a file with its text and no Screenshot, which no page showed", () =>
        Effect.gen(function*() {
          for (const path of [...savedTypes.map(({ reportPath }) => reportPath), "/report-attached"]) {
            const fetched = yield* fetchPath(path, { screenshot: { area: "page" } })
            assert.deepStrictEqual([fetched.data.markdown, fetched.meta.mode, fetched.meta.verdict], [
              reportMarkdown,
              "headless",
              "ok"
            ], path)
            assert.notProperty(fetched.data, "screenshot", path)
          }
        }))

      it.effect("refuses a PDF Chrome would save as a file with no Screenshot, even when asked for the refused page", () =>
        Effect.gen(function*() {
          const refused = yield* Effect.flip(fetchPath("/report-refused-attached", {
            screenshot: { area: "page" },
            blockedPage: true,
            retryRules: { blocked: [] }
          }))
          assert.strictEqual(refused._tag, "Blocked", refused.message)
          assert.notProperty(refused._tag === "Blocked" ? refused.page : undefined, "screenshot")
        }))

      it.effect("fails any other body sent under a type Chrome saves as a file as a file to download, in both Modes", () =>
        Effect.gen(function*() {
          for (const mode of ["http", "headless"] as const) {
            for (const { archivePath, type } of savedTypes) {
              const error = yield* Effect.flip(fetchPath(archivePath, { mode }))
              assert.strictEqual(error._tag, "InvalidRequest", `${mode} ${type}`)
              assert.include(error.message, `is a file to download, ${type}`, `${mode} ${type}`)
            }
          }
        }))

      it.effect("counts a PDF's headers in headless Mode as the site's answer, however slow its body", () =>
        Effect.gen(function*() {
          const timeoutMs = 10_000 * timeScale
          // The headers and half the body at once, the rest past half the page's time.
          const server = createServer((incoming, response) => {
            if (incoming.url !== "/slow.pdf") {
              response.writeHead(404).end()
              return
            }
            response.writeHead(200, { "content-type": "application/pdf", "content-length": report.length })
            response.write(report.subarray(0, report.length / 2))
            setTimeout(() => response.end(report.subarray(report.length / 2)), timeoutMs * 0.55)
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const fetcher = yield* Fetcher.Fetcher
          // A rule that can act on a `timeout`, so that the page must answer within half its time.
          const fetched = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/slow.pdf`,
              mode: "headless",
              formats: ["markdown"],
              timeoutMs,
              retryRules: { timeout: ["new-session"] }
            })
          )
          assert.deepStrictEqual([fetched.data.markdown, fetched.meta.attempts], [reportMarkdown, 1])
        }))

      it.effect("fails a file under a type Chrome saves as a file that is no PDF at once in headless Mode, as a file to download, however slow", () =>
        Effect.gen(function*() {
          // A zip's first kilobyte at once, under the type its path names, and the rest after the page's time.
          const server = createServer((incoming, response) => {
            const saved = savedTypes.find(({ archivePath }) => archivePath === incoming.url)
            if (saved === undefined) {
              response.writeHead(404).end()
              return
            }
            response.writeHead(200, { "content-type": saved.type })
            response.write(zipStart)
            setTimeout(() => response.end(Buffer.alloc(1024)), 60_000)
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const fetcher = yield* Fetcher.Fetcher
          for (const { archivePath, type } of savedTypes) {
            const started = yield* Clock.currentTimeMillis
            const error = yield* Effect.flip(
              fetcher.fetch(yield* request({ url: `${origin}${archivePath}`, mode: "headless", timeoutMs: 30_000 }))
            )
            assert.strictEqual(error._tag, "InvalidRequest", type)
            assert.include(error.message, `is a file to download, ${type}`, type)
            assert.isBelow((yield* Clock.currentTimeMillis) - started, 10_000, type)
          }
        }))

      it.effect("reads a PDF without waiting for a condition, its text never being in the page", () =>
        Effect.gen(function*() {
          const fetched = yield* fetchPath("/report.pdf", {
            mode: "headless",
            formats: ["markdown"],
            waitFor: { type: "selector", selector: "#never-there" }
          })
          assert.strictEqual(fetched.data.markdown, reportMarkdown)
        }))

      it.effect("fails a request with actions whose page is a PDF, Chrome's to show or to save, before any action", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const playbooks = yield* Playbooks
          const local = Site.Site.make("127.0.0.1")
          const { origin } = yield* LocalSite
          const cases = [
            [{ type: "click", selector: "#absent" }, "actions[0], a click on #absent"],
            [
              { type: "wait", for: { type: "selector", selector: "#never-there" } },
              "actions[0], the wait for the element #never-there"
            ]
          ] as const
          for (const path of ["/report.pdf", "/report-attached"]) {
            for (const [action, named] of cases) {
              yield* playbooks.reset(local)
              const error = yield* Effect.flip(
                fetcher.fetch(yield* request({ url: `${origin}${path}`, mode: "headless", actions: [action] }))
              )
              assert.deepStrictEqual(
                [error._tag, error.message, error._tag === "ActionFailed" ? error.index : -1],
                [
                  "ActionFailed",
                  `${named}: ${origin}${path} is a PDF, whose text is read from its body: actions do not reach it`,
                  0
                ],
                `${path} ${action.type}`
              )
              // The attempt ended with no Verdict, so the Playbook learns nothing of it, whichever kind of PDF.
              assert.deepStrictEqual((yield* playbooks.show(local)).modes, {}, `${path} ${action.type}`)
            }
          }
        }))

      it.effect("reads the PDF an action takes the page to, without waiting for its condition", () =>
        Effect.gen(function*() {
          const { data, meta } = yield* fetchPath("/to-report", {
            mode: "headless",
            formats: ["markdown"],
            timeoutMs: 20_000 * timeScale,
            actions: [{ type: "click", selector: "#report" }],
            waitFor: { type: "selector", selector: "#never-there" }
          })
          assert.deepStrictEqual([meta.status, meta.verdict], [200, "ok"])
          assert.strictEqual(data.markdown, reportMarkdown)
        }))

      it.effect("stays on the page when an action leads on to a PDF Chrome would save, as Chrome does", () =>
        Effect.gen(function*() {
          const { origin, received } = yield* LocalSite
          // Other cases fetch the PDF too, so its requests are counted, not looked for.
          const asked = () => received.filter(({ line }) => line.startsWith("GET /report-attached ")).length
          const before = asked()
          const { data, meta } = yield* fetchPath("/to-report", {
            mode: "headless",
            formats: ["text"],
            fullPage: true,
            timeoutMs: 20_000 * timeScale,
            actions: [{ type: "click", selector: "#attached" }]
          })
          assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${origin}/to-report`, 200, "ok"])
          assert.include(data.text, "Reports")
          // The click did lead on to the PDF.
          assert.strictEqual(asked() - before, 1)
        }))

      it.effect("gives a PDF among several URLs its own text, or its own error", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* LocalSite
          const urls = ["/report.pdf", "/locked.pdf", "/article"].map((path) => `${origin}${path}`)
          const { pages } = yield* fetcher.fetchUrls(
            yield* Schema.decodeUnknownEffect(FetchUrlsRequest)({ urls, formats: ["markdown"] })
          )
          assert.deepStrictEqual(pages.map((one) => one.status), ["succeeded", "failed", "succeeded"])
          const [pdf, locked] = pages
          assert.strictEqual(pdf?.status === "succeeded" ? pdf.data.markdown : "", reportMarkdown)
          assert.strictEqual(locked?.status === "failed" ? locked.error.type : "", "invalid_request")
          assert.include(
            locked?.status === "failed" ? locked.error.message : "",
            "is a PDF that needs a password to open"
          )
        }))

      it.effect(
        "fails a PDF whose streams inflate to gigabytes as too large, in both Modes, and reads the pages beside it",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin } = yield* LocalSite
            for (const mode of ["http", "headless"] as const) {
              const urls = ["/inflating.pdf", "/report.pdf", "/article"].map((path) => `${origin}${path}`)
              const { pages } = yield* fetcher.fetchUrls(
                yield* Schema.decodeUnknownEffect(FetchUrlsRequest)({ urls, mode, formats: ["markdown"] })
              )
              assert.deepStrictEqual(pages.map((one) => one.status), ["failed", "succeeded", "succeeded"], mode)
              const [inflating, pdf] = pages
              assert.deepInclude(inflating?.status === "failed" ? inflating.error : {}, {
                type: "invalid_request",
                message: `${origin}/inflating.pdf is a PDF too large to read`
              }, mode)
              assert.strictEqual(pdf?.status === "succeeded" ? pdf.data.markdown : "", reportMarkdown, mode)
            }
          }),
        { timeout: 180_000 }
      )

      it.effect("ends a PDF that needs a password, a damaged one and one without text as the contract says", () =>
        Effect.gen(function*() {
          for (const mode of ["http", "headless"] as const) {
            for (
              const [path, named] of [
                ["/locked.pdf", "is a PDF that needs a password to open"],
                ["/damaged.pdf", "is a PDF too damaged to read"]
              ] as const
            ) {
              const error = yield* Effect.flip(fetchPath(path, { mode }))
              assert.strictEqual(error._tag, "InvalidRequest", `${mode} ${path}`)
              assert.include(error.message, named, `${mode} ${path}`)
            }
            const scan = yield* fetchPath("/scan.pdf", { mode, formats: ["markdown", "text", "metadata"] })
            assert.deepStrictEqual(
              [scan.data.markdown, scan.data.text, scan.data.metadata],
              ["", "", { title: "Scanned letter" }],
              mode
            )
            assert.deepInclude(scan.meta, { status: 200, verdict: "empty", mode, attempts: 1 }, mode)
          }
        }))

      it.effect("refuses in http Mode a redirect to an address the Guard refuses, which gets no request", () =>
        Effect.gen(function*() {
          const refused = yield* makeTextSite({ "/private": html(200, page("<p>Private</p>")) }, "::1")
          const redirecting = yield* makeTextSite({
            "/away": { status: 302, body: "", headers: { location: `${refused.origin}/private` } }
          })
          for (const mode of ["http", "headless"] as const) {
            const fetcher = yield* Fetcher.Fetcher
            const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${redirecting.origin}/away`, mode })))
            assert.strictEqual(error._tag, "NavigationFailed", mode)
          }
          assert.isEmpty(refused.received)
        }))

      it.effect(
        "refuses a private address, a file to download, a wait condition or actions in http Mode, a country the route cannot choose and an operating system no Session can present",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin } = yield* LocalSite
            const cases = [
              [{ url: "http://10.0.0.1/" }, "ForbiddenTarget"],
              [{ url: `${origin}/data.csv` }, "InvalidRequest"],
              [{ url: `${origin}/article`, mode: "http", waitFor: { type: "networkQuiet" } }, "InvalidRequest"],
              [
                { url: `${origin}/article`, mode: "http", actions: [{ type: "click", selector: "a" }] },
                "InvalidRequest"
              ],
              [{ url: `${origin}/article`, country: "FR" }, "InvalidRequest"],
              // No Persona library holds macOS devices yet, and Linux is no other machine's own.
              [
                { url: `${origin}/article`, persona: { os: process.platform === "linux" ? "macos" : "linux" } },
                "InvalidRequest"
              ]
            ] as const
            for (const [input, tag] of cases) {
              const error = yield* Effect.flip(fetcher.fetch(yield* request(input)))
              assert.strictEqual(error._tag, tag, JSON.stringify(input))
            }
          })
      )
    }
  )

  layer(
    fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), {
      playbooks: { pinnedModes: { "pinned-only.example": "http" } }
    }),
    { excludeTestServices: true }
  )("and its Playbooks", (it) => {
    it.effect("teaches the Site's Playbook how each attempt in http Mode ended, under http", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const fetcher = yield* Fetcher.Fetcher
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        const outcomes = [
          yield* ended(fetchPath("/article", { mode: "http" })),
          yield* ended(fetchPath("/diagnostic-refusal", { mode: "http" })),
          yield* ended(fetcher.fetch(yield* request({ url: `http://127.0.0.1:${unusedPort}/`, mode: "http" }))),
          // A response that is no page tells nothing of the Site.
          yield* ended(fetchPath("/held-image", { mode: "http" }))
        ]
        assert.deepStrictEqual(outcomes, ["ok", "Blocked", "NavigationFailed", "InvalidRequest"])
        const playbook = yield* playbooks.show(local)
        // Each of the refusal's four attempts, in a new Session each, is one
        // of its own; a page that could not be loaded takes no new exit, as
        // Sessions go Direct.
        assert.deepStrictEqual(playbook.modes, { http: { attempts: 6, succeeded: 1, successRate: 1 / 6 } })
      }))

    it.effect("teaches the Site's Playbook how each attempt ended, and how long a check took to clear", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        const stalled = yield* makeStalledSite("x")
        const outcomes = [
          // ok, empty and ok after a check that passed, in a frame of another site.
          yield* ended(fetchPath("/article")),
          yield* ended(fetchPath("/blank")),
          yield* ended(fetchPath("/diagnostic-challenge")),
          // blocked, timeout and error. The block with 10 s, as the refusal
          // case above has, for the time reading the page keeps after it.
          yield* ended(fetchPath("/diagnostic-refusal", { timeoutMs: 10_000 * timeScale })),
          yield* ended(fetcher.fetch(yield* request({ url: stalled.origin, timeoutMs: 3_000 }))),
          yield* ended(fetcher.fetch(yield* request({ url: `http://127.0.0.1:${unusedPort}/` }))),
          // Neither a file to download nor a TLS handshake that failed before any
          // request was sent tells anything of the Site.
          yield* ended(fetchPath("/data.csv")),
          yield* ended(fetcher.fetch(yield* request({ url: `${origin.replace("http:", "https:")}/article` })))
        ]
        assert.deepStrictEqual(outcomes, [
          "ok",
          "ok",
          "ok",
          "Blocked",
          "Timeout",
          "NavigationFailed",
          "InvalidRequest",
          "NavigationFailed"
        ])
        const playbook = yield* playbooks.show(local)
        assert.deepStrictEqual(playbook.modes, { headless: { attempts: 6, succeeded: 2, successRate: 2 / 6 } })
        // The check's frame passes 1.5 seconds after it loads, part of which
        // went before the Verdict first read the refusal.
        assert.strictEqual(playbook.checks?.cleared, 1)
        assert.isAbove(playbook.checks?.longestMs ?? 0, 0)
        assert.isBelow(playbook.checks?.longestMs ?? Infinity, 30_000 * timeScale)
      }))

    it.effect("teaches the Site's Playbook how long a check took to clear, though the wall clock steps back meanwhile", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const { received } = yield* LocalSite
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        const live = yield* Clock.Clock
        const took = yield* Stopwatch.start
        // The check's frame passes 1.5 seconds after it loads, and the page then asks for the one it
        // replaces itself with. The step comes then: after the Verdict read the check as a block, and
        // before the page it brings is judged.
        const before = received.length
        const replaced = () => received.slice(before).some(({ line }) => line.startsWith("GET /diagnostic-final "))
        const { meta } = yield* fetchPath("/diagnostic-challenge").pipe(
          Effect.provideService(Clock.Clock, steppingBack(live, replaced))
        )
        assert.isTrue(replaced())
        const tookMs = yield* took
        assert.strictEqual(meta.verdict, "ok")
        const { checks } = yield* playbooks.show(local)
        assert.strictEqual(checks?.cleared, 1)
        assert.isAbove(checks?.longestMs ?? 0, 0)
        assert.isAtMost(checks?.longestMs ?? Infinity, tookMs)
      }))

    it.effect("teaches the Site's Playbook how long a check took to clear, without the caller's wait after it", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        // The check's frame passes 1.5 seconds after it loads; the caller then waits longer.
        const callerWaitMs = 5_000 * timeScale
        const { meta } = yield* fetchPath("/diagnostic-challenge", {
          waitFor: { type: "time", ms: callerWaitMs },
          timeoutMs: 60_000 * timeScale
        })
        assert.strictEqual(meta.verdict, "ok")
        const { checks } = yield* playbooks.show(local)
        assert.strictEqual(checks?.cleared, 1)
        assert.isBelow(checks?.longestMs ?? Infinity, callerWaitMs)
      }))

    it.effect("teaches the Playbook a block's clearance without the caller's wait, when it cleared during its capture", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        const callerWaitMs = 5_000 * timeScale
        // No rule's wait after the block, so that it clears only by moving on during its capture.
        const result = yield* Effect.result(fetchPath("/screenshot-refusal-moves", {
          screenshot: { area: "page" },
          blockedPage: true,
          waitFor: { type: "time", ms: callerWaitMs },
          retryRules: { blocked: [] },
          timeoutMs: 60_000 * timeScale
        }))
        // Whether the next page commits before the capture ends is a race; a
        // Fetch that ended on the block has no clearance to learn.
        if (Result.isSuccess(result)) {
          const { checks } = yield* playbooks.show(local)
          assert.strictEqual(checks?.cleared, 1)
          assert.isBelow(checks?.longestMs ?? Infinity, callerWaitMs)
        } else {
          assert.strictEqual(result.failure._tag, "Blocked")
        }
      }))

    it.effect("teaches the Playbook a block's clearance without the caller's wait, when the page went on twice during its captures", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        const callerWaitMs = 5_000 * timeScale
        // The first page after the block clears it; the second, which comes
        // after the caller's wait on the first, must not time it again.
        const result = yield* Effect.result(fetchPath("/screenshot-refusal-moves-twice", {
          screenshot: { area: "page" },
          blockedPage: true,
          waitFor: { type: "time", ms: callerWaitMs },
          retryRules: { blocked: [] },
          timeoutMs: 60_000 * timeScale
        }))
        // Whether the next page commits before the capture ends is a race; a
        // Fetch that ended on the block has no clearance to learn.
        if (Result.isSuccess(result)) {
          const { checks } = yield* playbooks.show(local)
          assert.strictEqual(checks?.cleared, 1)
          assert.isBelow(checks?.longestMs ?? Infinity, callerWaitMs)
        } else {
          assert.strictEqual(result.failure._tag, "Blocked")
        }
      }))

    it.effect("starts a request in auto with httpInAuto in headless until 18 of its Site's latest 20 http attempts succeeded, then in http, and one without it in headless", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        const optedIn = { httpInAuto: true }
        assert.deepStrictEqual(yield* articleModeOf(optedIn), ["headless", "ok", 1])
        for (let attempt = 0; attempt < 17; attempt++) {
          yield* playbooks.record({ site: local, mode: "http", verdict: "ok" })
        }
        assert.deepStrictEqual(yield* articleModeOf(optedIn), ["headless", "ok", 1])
        yield* playbooks.record({ site: local, mode: "http", verdict: "ok" })
        assert.deepStrictEqual(yield* articleModeOf(optedIn), ["http", "ok", 1])
        // Without it, whatever the Site's Playbook learned of http.
        assert.deepStrictEqual(yield* articleModeOf({}), ["headless", "ok", 1])
        assert.deepStrictEqual(yield* articleModeOf({ httpInAuto: false }), ["headless", "ok", 1])
        yield* playbooks.reset(local)
      }))

    it.effect("loads a request in auto that asks for a Screenshot in headless, where its Site's Playbook starts in http", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        for (let attempt = 0; attempt < 20; attempt++) {
          yield* playbooks.record({ site: local, mode: "http", verdict: "ok" })
        }
        assert.strictEqual((yield* fetchPath("/screenshot-tall", { httpInAuto: true })).meta.mode, "http")
        const fetched = yield* fetchPath("/screenshot-tall", { httpInAuto: true, screenshot: {} })
        assert.deepStrictEqual([fetched.meta.mode, fetched.meta.verdict, fetched.meta.attempts], ["headless", "ok", 1])
        assert.strictEqual(fetched.data.screenshot?.mediaType, "image/png")
        yield* playbooks.reset(local)
      }))

    it.effect("never escalates a request that names its Mode", () =>
      Effect.gen(function*() {
        const { meta } = yield* fetchPath("/written-by-script", { mode: "http" })
        assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts], ["http", "empty", 1])
      }))

    it.effect("teaches the Site's Playbook nothing of a PDF with no text, which every Mode reads alike, and a PDF with text as a page", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        for (const mode of ["http", "headless"] as const) {
          // Its own Verdict on its attempt's line, though the Retry Rules leave it out of theirs.
          const scan = yield* waitsOf(() => fetchPath("/scan.pdf", { mode }))
          assert.strictEqual(scan.value.meta.verdict, "empty", mode)
          assert.deepInclude(scan.attempts.at(-1), { attempt: 1, verdict: "empty" }, mode)
        }
        assert.deepStrictEqual((yield* playbooks.show(local)).modes, {})
        assert.strictEqual((yield* fetchPath("/report.pdf", { mode: "http" })).meta.verdict, "ok")
        assert.deepStrictEqual((yield* playbooks.show(local)).modes, {
          http: { attempts: 1, succeeded: 1, successRate: 1 }
        })
        yield* playbooks.reset(local)
      }))

    it.effect("sends the same requests, naming no Site of a Playbook, whatever the Playbooks hold", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const { received } = yield* LocalSite
        const local = Site.Site.make("127.0.0.1")
        // The requests of one Fetch, the Exit IP check's among them.
        const sentFor = (path: string) =>
          Effect.gen(function*() {
            const before = received.length
            // Letting auto read the page in http, so that the Playbook is read to choose where it starts.
            yield* fetchPath(path, { httpInAuto: true })
            return received.slice(before)
          })
        yield* playbooks.reset(local)
        const empty = yield* sentFor("/playbook-empty")
        for (const known of [local, ...knownOnlyToPlaybooks.map((name) => Site.Site.make(name))]) {
          for (const verdict of ["ok", "blocked", "challenge"] as const) {
            yield* playbooks.record({ site: known, mode: "http", verdict })
            yield* playbooks.record({ site: known, mode: "headless", verdict, clearedAfterMs: 4_321 })
          }
        }
        assert.strictEqual((yield* playbooks.show(Site.Site.make("pinned-only.example"))).pinnedMode, "http")
        const full = yield* sentFor("/playbook-full")
        // The same requests, with the same headers and values in the same order: only the path differs.
        assert.deepStrictEqual(shape(full), shape(empty))
        const written = JSON.stringify(full)
        for (const name of knownOnlyToPlaybooks) assert.notInclude(written, name)
        assert.notInclude(written, "4321")
      }))
  })

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { playbooks: { probeShare: 1 } }), {
    excludeTestServices: true
  })("and a probe of http in every request in auto that lets it", (it) => {
    it.effect("probes no http in a request in auto without httpInAuto, on a new Site and on one whose Playbook learned http", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const { received } = yield* LocalSite
        const local = Site.Site.make("127.0.0.1")
        const sent = () => received.filter(({ line }) => line.startsWith("GET /written-by-script-unprobed ")).length
        yield* playbooks.reset(local)
        for (const learned of [false, true]) {
          if (learned) {
            for (let attempt = 0; attempt < 20; attempt++) {
              yield* playbooks.record({ site: local, mode: "http", verdict: "ok" })
            }
          }
          const before = sent()
          // A page http reads as empty: a probe of http would escalate it, in two attempts.
          const { meta } = yield* fetchPath("/written-by-script-unprobed")
          assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts, sent() - before], ["headless", "ok", 1, 1])
        }
        // It taught the Playbook nothing of http.
        assert.deepStrictEqual((yield* playbooks.show(local)).modes, {
          http: { attempts: 20, succeeded: 20, successRate: 1 },
          headless: { attempts: 2, succeeded: 2, successRate: 1 }
        })
        yield* playbooks.reset(local)
      }))

    it.effect("escalates a page http reads as empty to headless in the same Session, and says it came from headless", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const { received } = yield* LocalSite
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        const { data, meta } = yield* fetchPath("/written-by-script", { httpInAuto: true })
        assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts], ["headless", "ok", 2])
        assert.include(data.markdown ?? "", "old stone bridges")
        // The headless attempt carried the cookie the http attempt's response set.
        assert.deepStrictEqual(cookiesOf(received, "/written-by-script"), [undefined, "cookie: visited=1"])
        assert.deepStrictEqual((yield* playbooks.show(local)).modes, {
          http: { attempts: 1, succeeded: 0, successRate: 0 },
          headless: { attempts: 1, succeeded: 1, successRate: 1 }
        })
      }))

    it.effect("escalates a refused page to headless in a new Session, after a new Session in http by default", () =>
      Effect.gen(function*() {
        // A rule that escalates at once: a new Session, which never had the refusal's cookie.
        const escalating = yield* refusingFirst()
        const fetcher = yield* Fetcher.Fetcher
        const { meta } = yield* fetcher.fetch(
          yield* request({ url: `${escalating.origin}/`, httpInAuto: true, retryRules: { blocked: ["escalate"] } })
        )
        assert.deepStrictEqual(
          [meta.mode, meta.verdict, meta.attempts, escalating.statuses, escalating.cookies],
          ["headless", "ok", 2, [403, 200], [undefined, undefined]]
        )
        // The default rule takes a new Session first, in which http loads the page.
        const byDefault = yield* refusingFirst()
        const loaded = yield* fetcher.fetch(yield* request({ url: `${byDefault.origin}/`, httpInAuto: true }))
        assert.deepStrictEqual(
          [loaded.meta.mode, loaded.meta.attempts, byDefault.statuses, byDefault.cookies],
          ["http", 2, [403, 200], [undefined, undefined]]
        )
      }))

    it.effect(
      "starts a request with a wait condition or actions in headless, even where the Site's Playbook starts in http",
      () =>
        Effect.gen(function*() {
          const playbooks = yield* Playbooks
          const { received } = yield* LocalSite
          const local = Site.Site.make("127.0.0.1")
          const sent = () => received.filter(({ line }) => line.startsWith("GET /article ")).length
          const cases = [
            { waitFor: { type: "time", ms: 100 } },
            { actions: [{ type: "click", selector: "h1" }] }
          ] as const
          for (const fields of cases) {
            yield* playbooks.reset(local)
            // A request without them would start in http: first as a probe, then
            // as the Playbook expects, after 18 successes there.
            for (const why of ["probed", "learned"] as const) {
              const name = `${why} ${JSON.stringify(fields)}`
              assert.strictEqual(yield* playbooks.startingMode(local), "http", name)
              const before = sent()
              const { meta } = yield* fetchPath("/article", { httpInAuto: true, ...fields })
              assert.deepStrictEqual(
                [meta.mode, meta.verdict, meta.attempts, sent() - before],
                ["headless", "ok", 1, 1],
                name
              )
              for (let attempt = 0; attempt < 18; attempt++) {
                yield* playbooks.record({ site: local, mode: "http", verdict: "ok" })
              }
            }
          }
          yield* playbooks.reset(local)
        })
    )

    it.effect("escalates a check http reads as a refusal to headless under the default rules, after one new Session", () =>
      Effect.gen(function*() {
        const { received } = yield* LocalSite
        const sent = () => received.filter(({ line }) => line.startsWith("GET /checked-twice ")).length
        const before = sent()
        // A 403 whose script lets the page through in a browser, which http,
        // running no script, reads as a refusal every time.
        const { data, meta } = yield* fetchPath("/checked-twice", { httpInAuto: true, timeoutMs: 30_000 * timeScale })
        assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts, sent() - before], ["headless", "ok", 3, 3])
        assert.include(data.markdown ?? "", "Visible destination content")
      }))

    it.effect("escalates a response http cannot read as a page to headless, as a request in headless loads it", () =>
      Effect.gen(function*() {
        const { received } = yield* LocalSite
        const before = received.filter(({ line }) => line.startsWith("GET /held-image ")).length
        const headless = yield* ended(fetchPath("/held-image", { mode: "headless" }))
        const auto = yield* ended(fetchPath("/held-image", { httpInAuto: true }))
        // In http Mode alone, it is an error that names its type.
        const named = yield* Effect.flip(fetchPath("/held-image", { mode: "http" }))
        assert.deepStrictEqual([auto, named._tag], [headless, "InvalidRequest"])
        assert.include(named.message, "is image/png, not a page")
        // headless once, auto in http and then headless, which escalates it no further, http once.
        assert.strictEqual(received.filter(({ line }) => line.startsWith("GET /held-image ")).length - before, 4)
      }))

    it.effect("meets a refusal served as an image as a block, escalating it in a new Session", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const refusing = yield* refusingFirst(onePixel, "image/png")
        const { meta } = yield* fetcher.fetch(
          yield* request({ url: `${refusing.origin}/`, httpInAuto: true, retryRules: { blocked: ["escalate"] } })
        )
        assert.deepStrictEqual(
          [meta.mode, meta.verdict, meta.attempts, refusing.statuses, refusing.cookies],
          ["headless", "ok", 2, [403, 200], [undefined, undefined]]
        )
        // In http Mode alone, the refusal is Blocked, not a response that is no page.
        const named = yield* refusingFirst(onePixel, "image/png")
        const error = yield* Effect.flip(
          fetcher.fetch(yield* request({ url: `${named.origin}/`, mode: "http", retryRules: { blocked: [] } }))
        )
        assert.deepStrictEqual([error._tag, error._tag === "Blocked" ? error.verdict : ""], ["Blocked", "blocked"])
      }))

    it.effect("takes no action of the rules after a PDF with no text, which every Mode reads alike", () =>
      Effect.gen(function*() {
        const { received } = yield* LocalSite
        const sent = () => received.filter(({ line }) => line.startsWith("GET /scan-probed.pdf ")).length
        // In auto, probed in http, where the default rule would escalate an empty page.
        const probed = yield* fetchPath("/scan-probed.pdf", { httpInAuto: true })
        assert.deepInclude(probed.meta, { verdict: "empty", mode: "http", attempts: 1 })
        // And where a request's own rule would load it again in a new Session.
        const own = yield* fetchPath("/scan-probed.pdf", { mode: "headless", retryRules: { empty: ["new-session"] } })
        assert.deepInclude(own.meta, { verdict: "empty", mode: "headless", attempts: 1 })
        assert.strictEqual(sent(), 2)
      }))

    it.effect("loads a diagnostic attempt in headless, neither probing http nor escalating", () =>
      Effect.gen(function*() {
        const { origin, received } = yield* LocalSite
        const { data, meta } = yield* fetchPath("/article", { httpInAuto: true })
        // A Fetch in this Engine that lets auto read the page in http starts there.
        assert.deepStrictEqual([meta.mode, data.markdown?.includes("old stone bridges")], ["http", true])
        // The page's script wrote its content, so the browser loaded it, once.
        const written = yield* fetcherDiagnose(`${origin}/written-by-script-diagnosed`)
        assert.deepStrictEqual([written.verdict, retried(written.notes)], ["ok", []])
        assert.include(written.html, "old stone bridges")
        assert.lengthOf(cookiesOf(received, "/written-by-script-diagnosed"), 1)
        // An empty page, which a Fetch would escalate, ends its one attempt.
        const empty = yield* fetcherDiagnose(`${origin}/blank`)
        assert.deepStrictEqual([empty.verdict, retried(empty.notes)], ["empty", []])
      }))
  })

  layer(NodeServices.layer, { excludeTestServices: true })(
    "and a browser that does not draw Screenshots, or makes Sessions slowly",
    (it) => {
      // The relay is a POSIX script, which Windows does not run.
      const unlessWindows = it.effect.skipIf(process.platform === "win32")

      unlessWindows(
        "ends a refused page whose capture the browser fails Blocked, with its page and no Screenshot",
        () =>
          Effect.gen(function*() {
            const { fetchOf } = yield* keptCaptures("fails")
            assertBlockedWithoutImage(
              yield* Effect.flip(fetchOf("/screenshot-refusal", { blockedPage: true })),
              "Request refused"
            )
            // A fetched page's capture that fails fails its Fetch, as before.
            const fetched = yield* Effect.flip(fetchOf("/screenshot-tall"))
            assert.strictEqual(fetched._tag, "Internal", fetched.message)
          })
      )

      unlessWindows(
        "ends a refused page whose capture is never answered Blocked in its time, with no Screenshot",
        () =>
          Effect.gen(function*() {
            const { fetchOf } = yield* keptCaptures("dropsAnswers")
            const took = yield* Stopwatch.start
            assertBlockedWithoutImage(
              yield* Effect.flip(fetchOf("/screenshot-refusal", { blockedPage: true })),
              "Request refused"
            )
            // Within the request's time, which the capture alone would have taken all of.
            assert.isBelow(yield* took, 10_000 * timeScale)
          })
      )

      unlessWindows(
        "ends a refusal that reloads at each capture Blocked once all three captures are given up",
        () =>
          Effect.gen(function*() {
            // The browser draws each whole page, whose resize event reloads the
            // refusal, and the whole page's answer is dropped: each capture is
            // given up as the reload commits, three in all, which ended the Fetch
            // as internal. Each refusal says which it is, so that the page the
            // Fetch ends with shows the third capture's replacement was judged.
            const { fetchOf } = yield* keptCaptures("dropsWholePageAnswers")
            const refusing = yield* refusingEvery(
              "<script>addEventListener('resize', () => location.reload())</script>"
            )
            const refused = yield* Effect.flip(fetchOf(`${refusing.origin}/`, {
              screenshot: { area: "page" },
              blockedPage: true,
              timeoutMs: 20_000 * timeScale
            }))
            assertBlockedWithoutImage(refused, "Refusal 4")
            assert.strictEqual(refusing.refusals(), 4)
          })
      )

      unlessWindows(
        "bounds the capture of a refusal an ordinary page goes on to as the refusal's, and ends Blocked",
        () =>
          Effect.gen(function*() {
            // The ordinary page's whole-page capture fires its resize event, at
            // which it goes on to the refusal, whose capture is never answered:
            // that ended the Fetch as a timeout while only the first document's
            // Verdict set the bound.
            const { fetchOf, requestsOf } = yield* keptCaptures("dropsWholePageAnswers")
            const took = yield* Stopwatch.start
            assertBlockedWithoutImage(
              yield* Effect.flip(fetchOf("/screenshot-goes-to-refusal", {
                screenshot: { area: "page" },
                blockedPage: true,
                timeoutMs: 20_000 * timeScale
              })),
              "Request refused"
            )
            assert.strictEqual(requestsOf("/screenshot-refusal"), 1)
            assert.isBelow(yield* took, 20_000 * timeScale)
          })
      )

      unlessWindows(
        "ends with the page a refusal goes on to during its capture, not with the refusal",
        () =>
          Effect.gen(function*() {
            // The refusal goes on to an ordinary page at its capture's resize
            // event, whose own capture is never answered: the Fetch ends as that
            // page does, never as the block it replaced.
            const { fetchOf, requestsOf } = yield* keptCaptures("dropsWholePageAnswers")
            const failed = yield* Effect.flip(fetchOf("/screenshot-refusal-moves", {
              screenshot: { area: "page" },
              blockedPage: true
            }))
            assert.strictEqual(failed._tag, "Timeout", failed.message)
            assert.strictEqual(requestsOf("/screenshot-moved"), 1)
          })
      )

      unlessWindows(
        "ends a refused page whose renderer crashes while it is drawn Blocked, with no Screenshot",
        () =>
          Effect.gen(function*() {
            // The relay holds the whole page's answer and crashes the renderer, so
            // that only the crash ends the capture before the end of the time kept
            // for drawing, 18 seconds in.
            const { fetchOf } = yield* keptCaptures("crashes")
            const took = yield* Stopwatch.start
            assertBlockedWithoutImage(
              yield* Effect.flip(fetchOf("/screenshot-refusal", {
                screenshot: { area: "page" },
                blockedPage: true,
                timeoutMs: 20_000 * timeScale
              })),
              "Request refused"
            )
            assert.isBelow(yield* took, 12_000 * timeScale)
          })
      )

      unlessWindows(
        "ends a refused page whose document check fails while it is drawn Blocked, with no Screenshot",
        () =>
          Effect.gen(function*() {
            const { fetchOf } = yield* keptCaptures("failsChecks")
            assertBlockedWithoutImage(
              yield* Effect.flip(fetchOf("/screenshot-refusal", { blockedPage: true })),
              "Request refused"
            )
          })
      )

      unlessWindows(
        "ends a refused page whose document check is never answered Blocked in its time, with no Screenshot",
        () =>
          Effect.gen(function*() {
            const { fetchOf } = yield* keptCaptures("withholdsChecks")
            const took = yield* Stopwatch.start
            assertBlockedWithoutImage(
              yield* Effect.flip(fetchOf("/screenshot-refusal", { blockedPage: true })),
              "Request refused"
            )
            assert.isBelow(yield* took, 10_000 * timeScale)
          })
      )

      unlessWindows(
        "ends a refusal in http Mode Blocked when the Session for its retry cannot be made in the request's time",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const browser = yield* keepingCaptures(executablePath ?? "", "slowsOpening")
            const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace`, browser }))
            const refusing = yield* refusingEvery()
            // The Retry Rules take a new Session for the refusal, which the
            // relay holds the making of for more than all of the request's
            // time, before the retry's turn starts. A time limit reached while
            // the Fetch is settled on the refusal is `withinTimeLimit`'s, which
            // its own tests drive; every wait before a retry's turn here ends by
            // the page's deadline.
            const messages: Array<string> = []
            const logger = Logger.make((options) => {
              messages.push(String(options.message))
            })
            const timeoutMs = 3_000 * timeScale
            const refused = yield* Effect.flip(
              Context.get(engine, Fetcher.Fetcher).fetch(
                yield* request({ url: `${refusing.origin}/`, mode: "http", timeoutMs })
              )
            ).pipe(Effect.provide(Logger.layer([logger])))
            const blocked = refused instanceof Blocked ? refused : undefined
            assert.deepStrictEqual(
              [refused._tag, blocked?.verdict, blocked?.status, blocked?.attempts, refusing.refusals()],
              ["Blocked", "blocked", 403, 1, 1]
            )
            // The Rules chose a retry, whose Session could not be made in time,
            // so the Fetch ended with the refusal before it.
            assert.include(messages, "The attempt's page was not ok, so the Retry Rules try again")
            assert.include(
              messages,
              "The next attempt's Session could not be prepared, so the Fetch ends with the attempt before it"
            )
          })
      )
    }
  )

  layer(NodeServices.layer, { excludeTestServices: true })(
    "and a browser that answers a whole-page capture after its page goes on",
    (it) => {
      // The relay is a POSIX script, which Windows does not run.
      it.effect.skipIf(process.platform === "win32")(
        "refuses a whole page of a page that loads another document at each capture's resize, but not its viewport",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            // A capture is kept when the page is still on the document it drew
            // once the capture is done, which a capture the browser answers
            // before the page's reload commits can be. The browser here answers
            // each only once the reload has come, so that each Fetch gives up
            // its three captures, as it would were each reload quicker.
            const browser = yield* holdingWholePageCaptures(executablePath ?? "")
            const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace`, browser }))
            const fetcher = Context.get(engine, Fetcher.Fetcher)
            const fetchReloads = (screenshot: Readonly<Record<string, unknown>>) =>
              Effect.flatMap(
                request({ url: `${origin}/screenshot-reloads`, formats: ["metadata"], screenshot }),
                fetcher.fetch
              )
            const whole = yield* Effect.flip(fetchReloads({ area: "page" }))
            assert.strictEqual(whole._tag, "InvalidRequest")
            assert.include(whole.message, "drawing the whole page fires a resize event at it")
            // The viewport fires no event, so the same page has one.
            const { data } = yield* fetchReloads({})
            assert.deepStrictEqual([data.metadata?.title, data.screenshot?.mediaType], ["Reloads", "image/png"])
          })
      )

      it.effect.skipIf(process.platform === "win32")(
        "ends an ordinary page whose three captures are given up InvalidRequest at once with blockedPage too",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const browser = yield* holdingWholePageCaptures(executablePath ?? "")
            const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace`, browser }))
            // A page that reloads at each capture's resize, and whose fourth
            // document, the one that replaced the third capture's, keeps four
            // requests open that are never answered, more than the two that
            // Chrome's network quiet allows, so that its network never goes
            // quiet. Only a refused page waits for that document; an
            // ordinary one waiting would end at the page's deadline, 24
            // seconds in, rather than once its three captures are given up.
            const reloading = createServer((incoming, response) => {
              if (incoming.url?.startsWith("/never") === true) return
              if (incoming.url !== "/") {
                response.writeHead(404).end()
                return
              }
              response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
              response.end(
                tallPage(3_000).replace(
                  "<title>Tall</title>",
                  "<title>Reloads</title><script>"
                    + "const loads = Number(sessionStorage.getItem('loads') ?? 0) + 1;"
                    + "sessionStorage.setItem('loads', String(loads));"
                    + "if (loads > 3) addEventListener('load', () => { for (let i = 0; i < 4; i++) fetch('/never?' + i) });"
                    + "addEventListener('resize', () => location.reload())</script>"
                )
              )
            })
            const url = `http://127.0.0.1:${yield* listen(reloading, new Set())}/`
            const took = yield* Stopwatch.start
            const refused = yield* Effect.flip(
              Context.get(engine, Fetcher.Fetcher).fetch(
                yield* request({
                  url,
                  formats: ["metadata"],
                  screenshot: { area: "page" },
                  blockedPage: true,
                  timeoutMs: 40_000 * timeScale
                })
              )
            )
            assert.strictEqual(refused._tag, "InvalidRequest", refused.message)
            assert.include(refused.message, "drawing the whole page fires a resize event at it")
            assert.isBelow(yield* took, 15_000 * timeScale)
          })
      )
    }
  )

  layer(NodeServices.layer, { excludeTestServices: true })("and a headed browser", (it) => {
    const local = Site.Site.make("127.0.0.1")
    // The Engine's headless browser, which starts with it, and then the headed one, on its own X server.
    const bothBrowsers = [[true, false], [false, true]]

    it.effect.skipIf(!headedOutOfSight)(
      "returns a page in headed Mode from a headed browser, and says so",
      () =>
        Effect.gen(function*() {
          const { fetcher, launched, origin, playbooks } = yield* headedEngine()
          assert.deepStrictEqual(yield* launched, [[true, false]])
          const { data, meta } = yield* fetcher.fetch(yield* request({ url: `${origin}/article`, mode: "headed" }))
          assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts], ["headed", "ok", 1])
          assert.include(data.markdown ?? "", "old stone bridges")
          assert.deepStrictEqual(yield* launched, bothBrowsers)
          assert.deepStrictEqual((yield* playbooks.show(local)).modes, {
            headed: { attempts: 1, succeeded: 1, successRate: 1 }
          })
          // A request that names headless or http launches no other browser.
          for (const mode of ["headless", "http"] as const) {
            const named = yield* fetcher.fetch(yield* request({ url: `${origin}/blank`, mode }))
            assert.deepStrictEqual([named.meta.mode, named.meta.verdict, named.meta.attempts], [mode, "empty", 1])
          }
          assert.deepStrictEqual(yield* launched, bothBrowsers)
        })
    )

    it.effect.skipIf(!headedOutOfSight)(
      "escalates a page headless reads as empty no further, starting no headed browser, with a wait condition too",
      () =>
        Effect.gen(function*() {
          const { fetcher, launched, origin, playbooks, received } = yield* headedEngine()
          // A page blank in one browser is blank in the other, so another attempt could not change it.
          const { meta } = yield* fetcher.fetch(yield* request({ url: `${origin}/blank` }))
          assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts], ["headless", "empty", 1])
          assert.lengthOf(received.filter(({ line }) => line.startsWith("GET /blank ")), 1)
          const waited = yield* fetcher.fetch(
            yield* request({ url: `${origin}/blank`, waitFor: { type: "time", ms: 100 } })
          )
          assert.deepStrictEqual([waited.meta.mode, waited.meta.verdict, waited.meta.attempts], [
            "headless",
            "empty",
            1
          ])
          assert.deepStrictEqual(yield* launched, [[true, false]])
          assert.deepStrictEqual((yield* playbooks.show(local)).modes, {
            headless: { attempts: 2, succeeded: 0, successRate: 0 }
          })
        })
    )

    it.effect.skipIf(!headedOutOfSight)(
      "refuses a request in headed, or for a Site pinned to it, on Linux without Xvfb, even where the cache keeps a result",
      () =>
        Effect.gen(function*() {
          const { origin, received } = yield* site
          // The two Engines share a state directory, which keeps the cache; a location database, which the cache's key
          // holds; and the pin, so that the second refuses what the first kept.
          const stateDirectory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
          const locationDatabase = yield* berlinDatabase
          const playbooks: PlaybookSettingsInput = { pinnedModes: { "127.0.0.1": "headed" } }
          const url = `${origin}/article`
          const sent = () => received.filter(({ line }) => line.startsWith("GET /article ")).length
          // An Engine with Xvfb keeps a headed result for each request in the state directory, and closes.
          yield* Effect.scoped(Effect.gen(function*() {
            const engine = yield* Layer.build(
              engineLayer({ echoEndpoint: `${origin}/trace`, stateDirectory, locationDatabase, playbooks })
            )
            for (const mode of ["headed", "auto"] as const) {
              const { meta } = yield* Context.get(engine, Fetcher.Fetcher).fetch(
                yield* request({ url, mode, maxAgeMs: 60_000 })
              )
              assert.deepStrictEqual([meta.mode, meta.cached], ["headed", false], mode)
            }
          }))
          // One whose browser's PATH has none, on the same state directory, whose cache key the PATH leaves out.
          const empty = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
          const engine = yield* Layer.build(engineLayer({
            echoEndpoint: `${origin}/trace`,
            stateDirectory,
            locationDatabase,
            playbooks,
            environment: { ...Browser.environmentFrom(process.env), PATH: empty }
          }))
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          const before = sent()
          for (const mode of ["headed", "auto"] as const) {
            for (const maxAgeMs of [60_000, 0]) {
              const error = yield* Effect.flip(fetcher.fetch(yield* request({ url, mode, maxAgeMs })))
              assert.deepStrictEqual(
                [error._tag, error.message.includes("Xvfb")],
                ["InvalidRequest", true],
                `${mode} ${maxAgeMs}`
              )
            }
          }
          assert.strictEqual(sent(), before)
          // A request in headless loads.
          const { meta } = yield* fetcher.fetch(yield* request({ url, mode: "headless" }))
          assert.deepStrictEqual([meta.mode, meta.verdict], ["headless", "ok"])
        })
    )

    it.effect.skipIf(!headedOutOfSight)(
      "starts a Site pinned to headed there, with a wait condition, actions or a Screenshot too",
      () =>
        Effect.gen(function*() {
          const { fetcher, launched, origin } = yield* headedEngine({ pinnedModes: { "127.0.0.1": "headed" } })
          for (
            const fields of [{}, { waitFor: { type: "time", ms: 100 } }, {
              actions: [{ type: "click", selector: "h1" }]
            }, { screenshot: {} }]
          ) {
            const { data, meta } = yield* fetcher.fetch(yield* request({ url: `${origin}/article`, ...fields }))
            assert.deepStrictEqual(
              [meta.mode, meta.verdict, meta.attempts, data.screenshot?.mediaType],
              ["headed", "ok", 1, "screenshot" in fields ? "image/png" : undefined],
              JSON.stringify(fields)
            )
          }
          assert.deepStrictEqual(yield* launched, bothBrowsers)
        })
    )

    it.effect.skipIf(!headedOutOfSight)(
      "returns a PNG of the viewport, or of the whole page, from a headed Fetch, each the size its page reads",
      () =>
        Effect.gen(function*() {
          const { fetcher, launched, origin } = yield* headedEngine()
          const fetchTall = (screenshot: Readonly<Record<string, unknown>>) =>
            Effect.flatMap(
              request({
                url: `${origin}/screenshot-tall`,
                mode: "headed",
                formats: ["text"],
                fullPage: true,
                screenshot
              }),
              fetcher.fetch
            )
          const viewport = yield* fetchTall({})
          assert.strictEqual(viewport.meta.mode, "headed")
          // The window's viewport, which the page reads as headless does.
          assertShows(viewport, (read) => [read.width, read.height])
          const whole = yield* fetchTall({ area: "page" })
          assert.strictEqual(whole.meta.mode, "headed")
          // Drawn with its scroll bar hidden, at the viewport's whole width, as headless.
          assertShows(whole, (read) => [read.width, 3_000], true)
          // Both drawn by the headed browser, on its own X server, the headless one launched with the Engine.
          assert.deepStrictEqual(yield* launched, bothBrowsers)
        })
    )

    it.effect.skipIf(!headedOutOfSight)(
      "escalates to headed in a new Session even after a Verdict that is no block, which keeps one from http",
      () =>
        Effect.gen(function*() {
          const { fetcher, launched } = yield* headedEngine()
          // First a redirect that sets a cookie and leads to a port nothing listens on, an `error`; then the article.
          const cookies: Array<string | undefined> = []
          const server = createServer((incoming, response) => {
            if (incoming.url !== "/") {
              response.writeHead(404).end()
              return
            }
            cookies.push(incoming.headers.cookie)
            if (cookies.length === 1) {
              response.writeHead(302, { location: `http://127.0.0.1:${unusedPort}/`, "set-cookie": "visited=1" }).end()
            } else {
              response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
              response.end(page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`))
            }
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const { meta } = yield* fetcher.fetch(
            yield* request({ url: `${origin}/`, retryRules: { error: ["escalate"] } })
          )
          // The headed attempt's Session never had the cookie the headless one's redirect set.
          assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts, cookies], ["headed", "ok", 2, [
            undefined,
            undefined
          ]])
          assert.deepStrictEqual(yield* launched, bothBrowsers)
        })
    )

    it.effect.skipIf(!headedOutOfSight)(
      "escalates a refused page to headed under the default rules, after a new Session in headless, with a wait condition or a Screenshot too",
      () =>
        Effect.gen(function*() {
          const { fetcher, launched } = yield* headedEngine()
          const refusing = yield* refusingFirst(undefined, undefined, 2)
          // The default rules, but for a short wait on each refusal, which replaces itself with nothing.
          const { meta } = yield* fetcher.fetch(
            yield* request({ url: `${refusing.origin}/`, retryRules: { waitMs: 500 } })
          )
          assert.deepStrictEqual(
            [meta.mode, meta.verdict, meta.attempts, refusing.statuses, refusing.cookies],
            ["headed", "ok", 3, [403, 403, 200], [undefined, undefined, undefined]]
          )
          assert.deepStrictEqual(yield* launched, bothBrowsers)
          // A wait condition, which only a browser Mode renders, starts in headless and escalates alike.
          const waited = yield* refusingFirst(undefined, undefined, 2)
          const withWait = yield* fetcher.fetch(
            yield* request({
              url: `${waited.origin}/`,
              retryRules: { waitMs: 500 },
              waitFor: { type: "time", ms: 100 }
            })
          )
          assert.deepStrictEqual(
            [withWait.meta.mode, withWait.meta.attempts, waited.statuses],
            ["headed", 3, [403, 403, 200]]
          )
          // A Screenshot, which only a browser Mode draws, alike, drawn in the headed browser.
          const drawn = yield* refusingFirst(undefined, undefined, 2)
          const withScreenshot = yield* fetcher.fetch(
            yield* request({ url: `${drawn.origin}/`, retryRules: { waitMs: 500 }, screenshot: {} })
          )
          assert.deepStrictEqual(
            [
              withScreenshot.meta.mode,
              withScreenshot.meta.attempts,
              drawn.statuses,
              withScreenshot.data.screenshot?.mediaType
            ],
            ["headed", 3, [403, 403, 200], "image/png"]
          )
        })
    )
  })

  layer(NodeServices.layer, { excludeTestServices: true })("and a page longer than one result holds", (it) => {
    it.effect("fails it in auto on a Site that starts in http, with no other attempt, and caches nothing of it", () =>
      Effect.gen(function*() {
        const { origin, received } = yield* site
        const fetcher = Context.get(
          yield* Layer.build(
            engineLayer({ echoEndpoint: `${origin}/trace`, playbooks: { pinnedModes: { "127.0.0.1": "http" } } })
          ),
          Fetcher.Fetcher
        )
        const loads = () => received.filter(({ line }) => line.startsWith("GET /long ")).length
        for (const fetched of [1, 2]) {
          // Rules that escalate whatever the attempt's Verdict, so that one
          // the failure had would show as a second load.
          const long = yield* request({
            url: `${origin}/long`,
            mode: "auto",
            formats: ["text"],
            maxAgeMs: 60_000,
            retryRules: { error: ["escalate"], timeout: ["escalate"], empty: ["escalate"] }
          })
          const error = yield* Effect.flip(fetcher.fetch(long))
          assert.strictEqual(error._tag, "InvalidRequest")
          assert.include(error.message, "The page's HTML is longer than one result holds (33,554,432 characters)")
          // One attempt for each Fetch: the Retry Rules try no other Mode
          // after it, and the second Fetch finds nothing of the first cached.
          assert.strictEqual(loads(), fetched)
        }
      }))

    it.effect("fails text whose document a browser shows it in passes the bound, saying so", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const fetcher = Context.get(
          yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace` })),
          Fetcher.Fetcher
        )
        const text = yield* request({ url: `${origin}/long-text`, mode: "http", formats: ["rawHtml"] })
        const error = yield* Effect.flip(fetcher.fetch(text))
        assert.strictEqual(error._tag, "InvalidRequest")
        assert.include(
          error.message,
          "/long-text is text whose document, as a browser shows it, is longer than the HTML Xrio parses"
        )
      }))
  })

  layer(NodeServices.layer, { excludeTestServices: true })("and a page nested deeper than Xrio parses", (it) => {
    // What a Fetch of /deep says of it.
    const tooDeep = "/deep holds more than 4,096 elements open inside one another, more than Xrio parses"

    it.effect("fails the page in http Mode with InvalidRequest naming the bound, and reads it in headless", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const fetcher = Context.get(
          yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace` })),
          Fetcher.Fetcher
        )
        const fetchIn = (mode: "http" | "headless") =>
          request({ url: `${origin}/deep`, mode, formats: ["text"], fullPage: true }).pipe(
            Effect.flatMap((deep) => fetcher.fetch(deep))
          )
        const error = yield* Effect.flip(fetchIn("http"))
        assert.strictEqual(error._tag, "InvalidRequest")
        assert.include(error.message, tooDeep)
        assert.strictEqual((yield* fetchIn("headless")).data.text, "Bottom")
      }))

    it.effect("fails it in auto on a Site that starts in http, with no other attempt, and caches nothing of it", () =>
      Effect.gen(function*() {
        const { origin, received } = yield* site
        const fetcher = Context.get(
          yield* Layer.build(
            engineLayer({ echoEndpoint: `${origin}/trace`, playbooks: { pinnedModes: { "127.0.0.1": "http" } } })
          ),
          Fetcher.Fetcher
        )
        const loads = () => received.filter(({ line }) => line.startsWith("GET /deep ")).length
        for (const fetched of [1, 2]) {
          // Rules that escalate whatever the attempt's Verdict, so that one
          // the failure had would show as a second load.
          const deep = yield* request({
            url: `${origin}/deep`,
            mode: "auto",
            formats: ["text"],
            maxAgeMs: 60_000,
            retryRules: { error: ["escalate"], timeout: ["escalate"], empty: ["escalate"] }
          })
          const error = yield* Effect.flip(fetcher.fetch(deep))
          assert.strictEqual(error._tag, "InvalidRequest")
          assert.include(error.message, tooDeep)
          // One attempt for each Fetch: the Retry Rules try no other Mode
          // after it, and the second Fetch finds nothing of the first cached.
          assert.strictEqual(loads(), fetched)
        }
      }))
  })

  layer(NodeServices.layer, { excludeTestServices: true })(
    "and a page that makes more elements than Xrio parses",
    (it) => {
      it.effect("fails the page in http Mode with InvalidRequest naming the bound, and reads it in headless", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const fetcher = Context.get(
            yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace` })),
            Fetcher.Fetcher
          )
          const fetchIn = (mode: "http" | "headless") =>
            request({ url: `${origin}/reopened`, mode, formats: ["text"], fullPage: true }).pipe(
              Effect.flatMap((reopened) => fetcher.fetch(reopened))
            )
          const error = yield* Effect.flip(fetchIn("http"))
          assert.strictEqual(error._tag, "InvalidRequest")
          assert.match(
            error.message,
            /\/reopened makes more than [\d,]+ elements from its [\d,]+ characters, one for each two characters and 6, more than Xrio parses, so no Format of it can be made$/
          )
          // In headless the browser writes out each `<b>` again in each block,
          // so the markup Content parses holds every element it makes.
          assert.strictEqual((yield* fetchIn("headless")).data.text?.split("x").length, 201)
        }))

      it.effect("fails it in headless too where what Content parses of the page passes the bound", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const fetcher = Context.get(
            yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace` })),
            Fetcher.Fetcher
          )
          const failure = (path: string, mode: "http" | "headless", formats: ReadonlyArray<"text" | "rawHtml">) =>
            request({ url: `${origin}${path}`, mode, formats: [...formats], fullPage: true }).pipe(
              Effect.flatMap((sent) => Effect.flip(fetcher.fetch(sent)))
            )
          // What a `<noscript>` holds, which Content parses as elements in
          // every Mode; a shadow root's slot in formatting, around the host's
          // paragraphs once in place; and formatting a page's script builds
          // around paragraphs, which the browser writes out as it is, and
          // which `http` Mode, running no script, never sees: each, parsed,
          // opens the formatting again in every paragraph.
          for (
            const [path, modes] of [
              ["/reopened-in-noscript", ["http", "headless"]],
              ["/reopened-in-slot", ["http", "headless"]],
              ["/reopened-by-script", ["headless"]]
            ] as const
          ) {
            for (const mode of modes) {
              const error = yield* failure(path, mode, ["text"])
              assert.strictEqual(error._tag, "InvalidRequest", `${path} ${mode}`)
              assert.include(error.message, `${path} makes more than`, `${path} ${mode}`)
            }
          }
          // In `http` Mode the inspection holds the page to the bound before
          // its Verdict, whatever Formats are asked for, so `rawHtml`, which
          // needs no parse, fails too: in the parse its Verdict is read from,
          // where what the `<noscript>` holds counts against the page's bound,
          // and in the one with scripting off it makes for the Formats: there
          // formatting a `<noscript>` leaves open goes on past it, and a
          // `<noscript>`'s paragraphs, slotted into a shadow root, land in the
          // formatting the shadow root holds open around its slot.
          for (const path of ["/reopened-in-noscript", "/reopened-after-noscript", "/reopened-through-shadow"]) {
            assert.strictEqual((yield* failure(path, "http", ["rawHtml"]))._tag, "InvalidRequest", path)
          }
        }))

      it.effect("fails it in auto on a Site that starts in http, with no other attempt, and caches nothing of it", () =>
        Effect.gen(function*() {
          const { origin, received } = yield* site
          const fetcher = Context.get(
            yield* Layer.build(
              engineLayer({ echoEndpoint: `${origin}/trace`, playbooks: { pinnedModes: { "127.0.0.1": "http" } } })
            ),
            Fetcher.Fetcher
          )
          for (
            const path of ["/reopened", "/reopened-in-noscript", "/reopened-after-noscript", "/reopened-through-shadow"]
          ) {
            const loads = () => received.filter(({ line }) => line.startsWith(`GET ${path} `)).length
            for (const fetched of [1, 2]) {
              // Rules that escalate whatever the attempt's Verdict, so that one
              // the failure had would show as a second load.
              const reopened = yield* request({
                url: `${origin}${path}`,
                mode: "auto",
                formats: ["text"],
                maxAgeMs: 60_000,
                retryRules: {
                  error: ["escalate"],
                  timeout: ["escalate"],
                  empty: ["escalate"],
                  challenge: ["escalate"],
                  blocked: ["escalate"],
                  captcha: ["escalate"]
                }
              })
              const error = yield* Effect.flip(fetcher.fetch(reopened))
              assert.strictEqual(error._tag, "InvalidRequest")
              assert.include(error.message, `${path} makes more than`)
              // One attempt for each Fetch: the Retry Rules try no other Mode
              // after it, and the second Fetch finds nothing of the first cached.
              assert.strictEqual(loads(), fetched, path)
            }
          }
        }))
    }
  )

  layer(NodeServices.layer, { excludeTestServices: true })("and a Playbook it cannot write, or a crash", (it) => {
    it.effect("logs a Playbook it cannot read or write, and returns the page, in headless or in a pin to headed, and reads none for a pin to http without httpInAuto", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const stateDirectory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        // 127.0.0.1 pinned to http, where a Playbook that could be read would start it; localhost, the same server but
        // a Site of its own, pinned to headed, whose pin the settings hold where the attempts cannot be read.
        const engine = yield* Layer.build(engineLayer({
          echoEndpoint: `${origin}/trace`,
          stateDirectory,
          playbooks: { pinnedModes: { "127.0.0.1": "http", localhost: "headed" } }
        }))
        // Another connection to the Engine's database takes the Playbooks' table away.
        const other = yield* Storage.layer(stateDirectory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        yield* other.sql`DROP TABLE playbook_attempts`
        const fetcher = Context.get(engine, Fetcher.Fetcher)
        const { value: { meta }, messages } = yield* logging(
          fetcher.fetch(yield* request({ url: `${origin}/article`, httpInAuto: true }))
        )
        assert.deepStrictEqual([meta.verdict, meta.mode], ["ok", "headless"])
        assert.include(messages, "The Site's Playbook could not be read, so the Fetch starts in headless")
        assert.include(messages, "The Site's Playbook could not learn from the attempt")
        // Without httpInAuto the attempts are not read: the pin to http, the Engine operator's choice, starts there.
        const pinned = yield* logging(fetcher.fetch(yield* request({ url: `${origin}/article` })))
        assert.deepStrictEqual([pinned.value.meta.verdict, pinned.value.meta.mode], ["ok", "http"])
        assert.notInclude(pinned.messages, "The Site's Playbook could not be read, so the Fetch starts in headless")
        if (!headedOutOfSight) return
        const headed = yield* logging(
          fetcher.fetch(
            yield* request({ url: `${origin.replace("127.0.0.1", "localhost")}/article`, httpInAuto: true })
          )
        )
        assert.deepStrictEqual([headed.value.meta.verdict, headed.value.meta.mode], ["ok", "headed"])
        assert.include(headed.messages, "The Site's Playbook could not be read, so the Fetch starts in headed")
      }))

    it.effect(
      "ends a Fetch with the attempt before when the next attempt's Session cannot be prepared, as when its browser fails to launch",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { origin } = yield* site
          // A browser that launches once: its wrapper removes itself as it starts the browser.
          const wrapper = `${yield* fileSystem.makeTempDirectoryScoped()}/browser`
          yield* fileSystem.writeFileString(
            wrapper,
            `#!/bin/sh\nrm -f "$0"\nexec '${(executablePath ?? "").replaceAll("'", "'\\''")}' "$@"\n`
          )
          yield* fileSystem.chmod(wrapper, 0o755)
          // One Session per browser, so that the Session of the attempt after the first needs a browser launched.
          const engine = yield* Layer.build(engineLayer({
            browser: wrapper,
            echoEndpoint: `${origin}/trace`,
            browserLimits: { sessionsPerBrowser: 1 }
          }))
          const { value: error, messages } = yield* logging(Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({
                url: `${origin}/refused-before-a-failed-launch`,
                retryRules: { blocked: ["new-session"] }
              })
            )
          ))
          assert.deepStrictEqual(
            [error._tag, error._tag === "Blocked" ? error.attempts : error.message],
            ["Blocked", 1]
          )
          assert.include(
            messages,
            "The next attempt's Session could not be prepared, so the Fetch ends with the attempt before it"
          )
        })
    )

    it.effect(
      "ends a Fetch with the attempt before when the next attempt's Session is not prepared in the page's time, as when its browser never finishes launching",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { origin } = yield* site
          // A browser that launches once: its wrapper replaces itself, as it starts the browser, with one that
          // starts nothing and never ends, until the Engine stops it.
          const wrapper = `${yield* fileSystem.makeTempDirectoryScoped()}/browser`
          yield* fileSystem.writeFileString(
            wrapper,
            [
              "#!/bin/sh",
              `printf '#!/bin/sh\\nexec sleep 600\\n' > "$0.next" && chmod 755 "$0.next" && mv "$0.next" "$0"`,
              `exec '${(executablePath ?? "").replaceAll("'", "'\\''")}' "$@"`
            ].join("\n") + "\n"
          )
          yield* fileSystem.chmod(wrapper, 0o755)
          // One Session per browser, so that the Session of the attempt after the first needs a browser launched.
          const engine = yield* Layer.build(engineLayer({
            browser: wrapper,
            echoEndpoint: `${origin}/trace`,
            browserLimits: { sessionsPerBrowser: 1 }
          }))
          const timeoutMs = 10_000
          const started = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({
                url: `${origin}/refused-before-a-failed-launch`,
                timeoutMs,
                retryRules: { blocked: ["new-session"] }
              })
            )
          )
          // The refusal, within the request's time, where the Fetch's own timeout would have ended it with `Timeout`.
          assert.deepStrictEqual(
            [error._tag, error._tag === "Blocked" ? error.attempts : error.message],
            ["Blocked", 1]
          )
          assert.isBelow((yield* Clock.currentTimeMillis) - started, timeoutMs)
        })
    )

    it.effect(
      "ends a Fetch with the attempt before when the browser does not answer the creation of the next attempt's BrowserContext",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { origin } = yield* site
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const refused = `${directory}/refused`
          // A refusal that marks, as it is served, that the next BrowserContext the browser is asked for goes unanswered.
          const refusing = createServer((_, response) => {
            writeFileSync(refused, "")
            response.writeHead(403, { "content-type": "text/html; charset=utf-8" })
              .end(page("<h1>Request refused</h1>"))
          })
          const refusal = `http://127.0.0.1:${yield* listen(refusing, new Set())}/refused`
          // The second creation of a BrowserContext once the refusal was served is dropped, so that the browser never
          // answers it: the next Session's own, after its Exit IP check's, which would give up at the check's time.
          const wrapper = yield* browserReadingThrough(directory, [
            "my $creations = 0;",
            "while (my $message = <STDIN>) {",
            `  if (-e $ARGV[0] && $message =~ ${creatingAContext} && ++$creations == 2) {`,
            "    next;",
            "  }",
            "  print $message;",
            "}"
          ], refused)
          const engine = yield* Layer.build(engineLayer({ browser: wrapper, echoEndpoint: `${origin}/trace` }))
          const timeoutMs = 10_000
          const started = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({ url: refusal, timeoutMs, retryRules: { blocked: ["new-session"] } })
            )
          )
          // The refusal, within the request's time, though the browser holds the creation that the next Session
          // waits for, as long as any command's answer.
          assert.deepStrictEqual(
            [error._tag, error._tag === "Blocked" ? error.attempts : error.message],
            ["Blocked", 1]
          )
          assert.isBelow((yield* Clock.currentTimeMillis) - started, timeoutMs)
        })
    )

    it.effect(
      "ends a Fetch with the attempt before when the browser holds the next Session once its BrowserContext is made, and disposes of it after",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { origin } = yield* site
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const refused = `${directory}/refused`
          const refusing = createServer((_, response) => {
            writeFileSync(refused, "")
            response.writeHead(403, { "content-type": "text/html; charset=utf-8" })
              .end(page("<h1>Request refused</h1>"))
          })
          const refusal = `http://127.0.0.1:${yield* listen(refusing, new Set())}/refused`
          // One Session per browser, so that the next Session's browser is a fresh one, whose first following of a
          // BrowserContext's targets asks it to discover them, once the Session's own BrowserContext is made. Once the
          // refusal was served, that command is dropped, which the browser never answers, so the Session's
          // preparation waits on it with its BrowserContext made; and the BrowserContext's disposal after it is
          // passed on only after 3 s, as a browser slow to answer would take. The filters mark when the command is
          // held, and when the browser has answered the disposal.
          const wrapper = yield* browserReadingThrough(
            directory,
            [
              "my $held = 0;",
              "while (my $message = <STDIN>) {",
              String
                .raw`  if (!$held && -e $ARGV[0] && $message =~ /"method":"Target\.setDiscoverTargets".*"discover":true/) {`,
              "    $held = 1;",
              "    mark(\"$ARGV[0].held\");",
              "    next;",
              "  }",
              String.raw`  if ($held && $message =~ /"method":"Target\.disposeBrowserContext"/) {`,
              String.raw`    my ($id) = $message =~ /"id":(\d+)/;`,
              "    sleep 3;",
              "    open(my $file, '>', \"$ARGV[0].disposal.$ARGV[1]\");",
              "    print $file $id;",
              "    close($file);",
              "  }",
              "  print $message;",
              "}"
            ],
            refused,
            executablePath,
            // This browser's answer to the disposal, by its command's id: a result, not an error.
            [
              "my $answered = 0;",
              "while (my $message = <STDIN>) {",
              "  if (!$answered && -e \"$ARGV[0].disposal.$ARGV[1]\") {",
              "    open(my $file, '<', \"$ARGV[0].disposal.$ARGV[1]\");",
              "    my $id = <$file>;",
              "    close($file);",
              String.raw`    if ($message =~ /^\{"id":\Q$id\E,"result":/) {`,
              "      $answered = 1;",
              "      mark(\"$ARGV[0].disposed\");",
              "    }",
              "  }",
              "  print $message;",
              "}"
            ]
          )
          const engine = yield* Layer.build(engineLayer({
            browser: wrapper,
            echoEndpoint: `${origin}/trace`,
            browserLimits: { sessionsPerBrowser: 1 }
          }))
          const timeoutMs = 10_000
          const started = yield* Clock.currentTimeMillis
          // A stopwatch on the monotonic clock, as the browser time's, started once a look, about every 10 ms, sees
          // that the command has been held.
          const sinceHeld = yield* Effect.forkChild(
            Effect.andThen(eventually(() => existsSync(`${refused}.held`), Duration.seconds(15)), Stopwatch.start)
          )
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({ url: refusal, timeoutMs, retryRules: { blocked: ["new-session"] } })
            )
          )
          const heldMs = yield* Effect.flatten(Fiber.join(sinceHeld))
          assert.deepStrictEqual(
            [error._tag, error._tag === "Blocked" ? error.attempts : error.message],
            ["Blocked", 1]
          )
          assert.isBelow((yield* Clock.currentTimeMillis) - started, timeoutMs)
          // The next Session's preparation reached the held command, and the Fetch ended before the browser answered
          // the disposal of the Session's BrowserContext, which it then does, with a result.
          assert.isTrue(existsSync(`${refused}.held`))
          // The cost counts the next Session's browser time, which runs from before the command was held until the
          // Fetch ended, though the Session was never prepared and was still closing. The command is held seconds
          // before the page's time runs out, so a look that saw it only as the Fetch returned fails here.
          assert.isAtLeast(heldMs, 1_000)
          assert.isAtLeast(error._tag === "Blocked" ? error.meta?.cost.browserMs ?? 0 : 0, heldMs)
          assert.isFalse(existsSync(`${refused}.disposed`))
          yield* eventually(() => existsSync(`${refused}.disposed`), Duration.seconds(15))
        })
    )

    it.effect(
      "goes on to the next attempts when the browser holds the next Session's check, which it gives up on at its time, disposing of what the check made",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { origin } = yield* site
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const refused = `${directory}/refused`
          const refusing = createServer((_, response) => {
            writeFileSync(refused, "")
            response.writeHead(403, { "content-type": "text/html; charset=utf-8" })
              .end(page("<h1>Request refused</h1>"))
          })
          const refusal = `http://127.0.0.1:${yield* listen(refusing, new Set())}/refused`
          // Once the refusal was served, the next Session's Exit IP check creates its BrowserContext, whose first page
          // is then dropped, which the browser never answers. The filter marks when it holds the page and when the
          // disposal of a BrowserContext comes after it, which it passes on.
          const wrapper = yield* browserReadingThrough(directory, [
            "my $created = 0;",
            "my $held = 0;",
            "while (my $message = <STDIN>) {",
            `  $created = 1 if -e $ARGV[0] && $message =~ ${creatingAContext};`,
            String.raw`  if ($created && !$held && $message =~ /"method":"Target\.createTarget"/) {`,
            "    $held = 1;",
            "    mark(\"$ARGV[0].held\");",
            "    next;",
            "  }",
            String.raw`  mark("$ARGV[0].disposed") if $held && $message =~ /"method":"Target\.disposeBrowserContext"/;`,
            "  print $message;",
            "}"
          ], refused)
          const engine = yield* Layer.build(engineLayer({ browser: wrapper, echoEndpoint: `${origin}/trace` }))
          const timeoutMs = 10_000
          const started = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({ url: refusal, timeoutMs, retryRules: { blocked: ["new-session"] } })
            )
          )
          // Every attempt the request allows, each refused: the check given up on held none of them.
          assert.deepStrictEqual(
            [error._tag, error._tag === "Blocked" ? error.attempts : error.message],
            ["Blocked", 4]
          )
          assert.isBelow((yield* Clock.currentTimeMillis) - started, timeoutMs)
          // The next Session's check reached the page that the browser holds, and its BrowserContext was disposed of
          // as the check gave up, before the Fetch ended, without waiting for the held command.
          assert.isTrue(existsSync(`${refused}.held`))
          assert.isTrue(existsSync(`${refused}.disposed`))
        })
    )

    it.effect.skipIf(!crashingTakesHeapLimit)(
      "takes no viewport capture of a diagnostic attempt whose renderer crashed, and one in the Session after it",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const crashing = yield* makeCrashingSite
          const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
          // Each capture the driver asks of the browser, a line each.
          const captures = `${directory}/captures`
          const wrapper = yield* browserReadingThrough(
            directory,
            [
              "while (my $message = <STDIN>) {",
              String.raw`  if ($message =~ /"method":"Page\.captureScreenshot"/) {`,
              "    open(my $log, '>>', $ARGV[0]);",
              String.raw`    print $log "capture\n";`,
              "    close($log);",
              "  }",
              "  print $message;",
              "}"
            ],
            captures,
            yield* browserWith(crashingPath ?? "", ["--js-flags=--max-old-space-size=32"])
          )
          const engine = yield* Layer.build(engineLayer({ browser: wrapper, echoEndpoint: `${origin}/trace` }))
          const diagnosed = yield* Context.get(engine, Fetcher.Fetcher).diagnose(
            yield* request({ url: `${crashing.origin}/crashes-once-captured`, retryRules: { error: [] } }),
            new DiagnosticOptions({ loadTimeoutMs: 5_000, networkIdleTimeoutMs: 1_000, assertionTimeoutMs: 0 })
          )
          assert.strictEqual(diagnosed.verdict, "ok")
          assert.isDefined(diagnosed.screenshotBase64)
          // One capture, the next Session's page's: none of the crashed one's, which a browser could hold.
          assert.strictEqual(readFileSync(captures, "utf8"), "capture\n")
        })
    )

    it.effect.skipIf(!crashingTakesHeapLimit)(
      "loads a page whose renderer crashed again in a new Session, whatever its rules say, and teaches its Playbook nothing of it",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const crashing = yield* makeCrashingSite
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(crashingPath ?? "", ["--js-flags=--max-old-space-size=32"]),
            echoEndpoint: `${origin}/trace`
          }))
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          const learned = Effect.map(
            Context.get(engine, Playbooks).show(Site.Site.make("127.0.0.1")),
            (playbook) => playbook.modes
          )
          const succeededOnce = { headless: { attempts: 1, succeeded: 1, successRate: 1 } }
          // The browser's failure, which the next Session does not meet: its page loads, though the request's
          // rule for an error takes nothing, and Sessions go Direct, so that none could take another exit.
          const { meta } = yield* fetcher.fetch(
            yield* request({ url: `${crashing.origin}/crashes-once`, retryRules: { error: [] } })
          )
          assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 2])
          assert.deepStrictEqual(yield* learned, succeededOnce)
          // A crash while the request's wait condition is waited for, which ends the wait at once, and is tried
          // again as any other crash is.
          const waited = yield* fetcher.fetch(
            yield* request({
              url: `${crashing.origin}/crashes-once-waiting`,
              waitFor: { type: "selector", selector: "h1" },
              retryRules: { error: [] }
            })
          )
          assert.deepStrictEqual([waited.meta.verdict, waited.meta.attempts], ["ok", 2])
          const succeededTwice = { headless: { attempts: 2, succeeded: 2, successRate: 1 } }
          assert.deepStrictEqual(yield* learned, succeededTwice)
          // A page that crashes every renderer that loads it, up to the attempt limit.
          const error = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: `${crashing.origin}/out-of-memory`, retryRules: { maxAttempts: 2 } }))
          )
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : ""],
            ["NavigationFailed", "PAGE_CRASHED"]
          )
          assert.strictEqual(crashing.received("/out-of-memory"), 2)
          assert.deepStrictEqual(yield* learned, succeededTwice)
          // A diagnosis does the same, and notes it.
          const diagnosed = yield* fetcher.diagnose(
            yield* request({ url: `${crashing.origin}/crashes-once-diagnosed`, retryRules: { error: [] } }),
            new DiagnosticOptions({ loadTimeoutMs: 5_000, networkIdleTimeoutMs: 1_000, assertionTimeoutMs: 0 })
          )
          assert.strictEqual(diagnosed.verdict, "ok")
          assert.match(
            diagnosed.notes[0] ?? "",
            /^attempt 1 failed in the browser, as its renderer crashed, after \d+ ms; it took a new Session$/
          )
          // A crash while a diagnosis waits for its assertion ends the wait at once, which the crashed page would
          // otherwise hold for the rest of its time, leaving another Session none, and a new Session reads the page.
          const asserted = yield* fetcher.diagnose(
            yield* request({
              url: `${crashing.origin}/crashes-once-waiting-diagnosed`,
              timeoutMs: 14_000,
              retryRules: { error: [] }
            }),
            new DiagnosticOptions({
              loadTimeoutMs: 5_000,
              networkIdleTimeoutMs: 1_000,
              assertionTimeoutMs: 15_000,
              selector: "h1"
            })
          )
          assert.deepStrictEqual([asserted.verdict, asserted.error], ["ok", undefined])
          assert.match(
            asserted.notes[0] ?? "",
            /^attempt 1 failed in the browser, as its renderer crashed, after \d+ ms; it took a new Session$/
          )
          // So does a crash while a diagnosis waits for the network, which a request in flight keeps busy for good.
          const quieted = yield* fetcher.diagnose(
            yield* request({
              url: `${crashing.origin}/crashes-once-busy`,
              timeoutMs: 14_000,
              retryRules: { error: [] }
            }),
            new DiagnosticOptions({ loadTimeoutMs: 5_000, networkIdleTimeoutMs: 12_000, assertionTimeoutMs: 0 })
          )
          assert.deepStrictEqual([quieted.verdict, quieted.error], ["ok", undefined])
          assert.match(
            quieted.notes[0] ?? "",
            /^attempt 1 failed in the browser, as its renderer crashed, after \d+ ms; it took a new Session$/
          )
          // Once the request's input has begun, nothing is tried again, which would send that input again.
          const afterInput = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${crashing.origin}/crashes-on-click`,
                actions: [{ type: "click", selector: "#crash" }]
              })
            )
          )
          assert.deepStrictEqual(
            [afterInput._tag, afterInput._tag === "NavigationFailed" ? afterInput.reason : afterInput.message],
            ["NavigationFailed", "PAGE_CRASHED"]
          )
          assert.strictEqual(crashing.received("/crashes-on-click"), 1)
        }),
      { timeout: 120_000 * timeScale }
    )

    it.effect.skipIf(!crashingTakesHeapLimit)(
      "fails with PAGE_CRASHED at once when the renderer crashes after its page has loaded, while the Fetch waits",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(crashingPath ?? "", ["--js-flags=--max-old-space-size=32"]),
            echoEndpoint: `${origin}/trace`
          }))
          const startedAt = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({
                url: `${origin}/out-of-memory-after-load`,
                waitFor: { type: "time", ms: 3_000 },
                retryRules: { maxAttempts: 1 }
              })
            )
          )
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : error.message],
            ["NavigationFailed", "PAGE_CRASHED"]
          )
          // Its read ends with the crash, not after a command's 30 seconds, or the request's 60.
          assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, 20_000 * timeScale)
        })
    )

    it.effect.skipIf(!crashingTakesHeapLimit)(
      "fails with PAGE_CRASHED as soon as the renderer crashes while an action's input is sent, and teaches the Verdict before it",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(crashingPath ?? "", ["--js-flags=--max-old-space-size=32"]),
            echoEndpoint: `${origin}/trace`
          }))
          const timeoutMs = 60_000 * timeScale
          const took = yield* Stopwatch.start
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({
                url: `${origin}/out-of-memory-on-click`,
                timeoutMs,
                actions: [{ type: "click", selector: "#grow" }],
                // A rule that could run here, Direct, where the default `new-exit` cannot: no attempt follows input.
                retryRules: { error: ["new-session"] }
              })
            )
          )
          const tookMs = yield* took
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : error.message, error.message],
            ["NavigationFailed", "PAGE_CRASHED", `The page's renderer crashed at ${origin}/out-of-memory-on-click`]
          )
          // The crash ends it, well before the page's time: a crashed renderer never answers the click.
          assert.isBelow(tookMs, timeoutMs / 2)
          // Its page was ok before the click, which is what the Playbook learns once input has begun.
          assert.deepStrictEqual(
            (yield* Context.get(engine, Playbooks).show(Site.Site.make("127.0.0.1"))).modes,
            { headless: { attempts: 1, succeeded: 1, successRate: 1 } }
          )
        })
    )
  })

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { maxBodyMiB: 1 }), {
    excludeTestServices: true
  })("and a longest body of 1 MiB", (it) => {
    /**
     * A site whose pages are larger than 1 MiB, but for `/small`, a page sent
     * without a type whose script writes its text, `/link`, which links to a
     * PDF, and `/goes-on`, which goes on to it itself: as HTML with a
     * `Content-Length` (`/sized`), in chunks (`/chunked`), compressed with
     * gzip to a few kilobytes (`/gzip`); without a type, in chunks
     * (`/untyped`) or compressed (`/untyped-gzip`); and a PDF, with a
     * `Content-Length` (`/pdf-sized`), in chunks (`/pdf-chunked`), or as a
     * type Chrome saves as a file (`/octet-pdf`).
     */
    const largeSite = Effect.gen(function*() {
      const largePage = Buffer.from(page(`<p>${"Rivers run to the sea. ".repeat(48_000)}</p>`))
      const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(1024 * 1024 + 1, " ")])
      // A zip's start, then as much again: a file to download, no PDF.
      const archive = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(1024 * 1024 + 1)])
      const server = createServer((incoming, response) => {
        const send = (headers: Record<string, string | number>, body: Buffer) => {
          response.writeHead(200, headers)
          response.end(body)
        }
        switch (incoming.url) {
          case "/link":
            return send(
              { "content-type": "text/html" },
              Buffer.from(page("<a id=\"report\" href=\"/pdf-chunked\">The report</a>"))
            )
          case "/goes-on":
            return send(
              { "content-type": "text/html" },
              Buffer.from(
                page("<p>Leaving</p><script>setTimeout(() => location.assign('/pdf-chunked'), 2000)</script>")
              )
            )
          case "/small":
            return send(
              {},
              Buffer.from(
                "<!doctype html><title>Small</title><p id=s></p><script>s.textContent = 'Written by its script'</script>"
              )
            )
          case "/sized":
            return send({ "content-type": "text/html", "content-length": largePage.length }, largePage)
          case "/chunked":
            return send({ "content-type": "text/html" }, largePage)
          case "/gzip":
            return send({ "content-type": "text/html", "content-encoding": "gzip" }, gzipSync(largePage))
          case "/untyped":
            return send({}, largePage)
          case "/untyped-gzip":
            return send({ "content-encoding": "gzip" }, gzipSync(largePage))
          case "/pdf-sized":
            return send({ "content-type": "application/pdf", "content-length": pdf.length }, pdf)
          case "/pdf-chunked":
            return send({ "content-type": "application/pdf" }, pdf)
          case "/octet-pdf":
            return send({ "content-type": "application/octet-stream" }, pdf)
          case "/octet-sized":
            return send({ "content-type": "application/octet-stream", "content-length": archive.length }, archive)
          case "/pdf-attachment":
            return send({ "content-type": "application/pdf", "content-disposition": "attachment; filename=a.pdf" }, pdf)
          case "/to-pdf-attachment":
            return send(
              { "content-type": "text/html" },
              Buffer.from(page("<a id=\"report\" href=\"/pdf-attachment\">The report</a>"))
            )
          case "/pdf-attachment-stalled":
            // Its headers, which make it a PDF and give a length past the bound, and its first byte, so that the
            // headers reach the page however the Relay passes them on, and then nothing: fewer than the five bytes
            // a held body is decided from.
            response.writeHead(200, {
              "content-type": "application/pdf",
              "content-disposition": "attachment; filename=a.pdf",
              "content-length": 2 * 1024 * 1024
            })
            return response.write("%")
          case "/to-download":
            return send(
              { "content-type": "text/html" },
              Buffer.from(page("<a id=\"download\" href=\"/octet-sized\">The file</a>"))
            )
          default:
            response.writeHead(404).end()
        }
      })
      return `http://127.0.0.1:${yield* listen(server, new Set())}`
    })

    it.effect(
      "fails a body past it as an invalid request in both Modes, counted once decompressed, and reads the pages after it",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const origin = yield* largeSite
          const large = {
            http: ["/sized", "/chunked", "/gzip", "/pdf-chunked"],
            headless: ["/untyped", "/untyped-gzip", "/pdf-sized", "/pdf-chunked", "/octet-pdf"]
          } as const
          for (const mode of ["http", "headless"] as const) {
            for (const path of large[mode]) {
              const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${origin}${path}`, mode })))
              assert.deepStrictEqual([error._tag, error.message], [
                "InvalidRequest",
                `${origin}${path} sent a body larger than 1 MiB, the most the Engine reads of one response`
              ], `${mode} ${path}`)
            }
          }
          // One the page goes on to, as by a click, ends the Fetch too, rather than leave it the page it left.
          const clicked = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/link`,
                mode: "headless",
                actions: [{ type: "click", selector: "#report" }]
              })
            )
          )
          assert.deepStrictEqual([clicked._tag, clicked.message], [
            "InvalidRequest",
            `${origin}/pdf-chunked sent a body larger than 1 MiB, the most the Engine reads of one response`
          ])
          // So does one the page goes on to itself, two seconds after it loaded, while its wait condition is waited
          // for, at once.
          const started = yield* Clock.currentTimeMillis
          const waited = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/goes-on`,
                mode: "headless",
                timeoutMs: 20_000 * timeScale,
                waitFor: { type: "selector", selector: "#never-there" }
              })
            )
          )
          assert.deepStrictEqual([waited._tag, waited.message], [
            "InvalidRequest",
            `${origin}/pdf-chunked sent a body larger than 1 MiB, the most the Engine reads of one response`
          ])
          assert.isBelow((yield* Clock.currentTimeMillis) - started, 10_000 * timeScale)
          // A file to download past it, by its Content-Length, is a file to download, decided from its first bytes,
          // and a click that leads to it leaves the page where it was, as in Chrome.
          const download = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: `${origin}/octet-sized`, mode: "headless" }))
          )
          assert.include(download.message, `${origin}/octet-sized is a file to download, application/octet-stream`)
          const stayed = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/to-download`,
              mode: "headless",
              formats: ["text"],
              fullPage: true,
              actions: [{ type: "click", selector: "#download" }]
            })
          )
          assert.deepStrictEqual([stayed.data.url, stayed.meta.verdict], [`${origin}/to-download`, "ok"])
          // A PDF Chrome would save, past it, read whole as a PDF: past it after a click too, and at once, from its
          // headers, when its Content-Length says so, though its body never comes.
          const attached = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/to-pdf-attachment`,
                mode: "headless",
                actions: [{ type: "click", selector: "#report" }]
              })
            )
          )
          assert.deepStrictEqual([attached._tag, attached.message], [
            "InvalidRequest",
            `${origin}/pdf-attachment sent a body larger than 1 MiB, the most the Engine reads of one response`
          ])
          const stalledAt = yield* Clock.currentTimeMillis
          const stalled = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/pdf-attachment-stalled`,
                mode: "headless",
                timeoutMs: 30_000 * timeScale
              })
            )
          )
          assert.deepStrictEqual([stalled._tag, stalled.message], [
            "InvalidRequest",
            `${origin}/pdf-attachment-stalled sent a body larger than 1 MiB, the most the Engine reads of one response`
          ])
          assert.isBelow((yield* Clock.currentTimeMillis) - stalledAt, 15_000 * timeScale)
          // A page within it is read in both Modes; in headless Mode, handed back to the page, which runs it.
          const small = yield* fetcher.fetch(
            yield* request({ url: `${origin}/small`, mode: "headless", formats: ["text"] })
          )
          assert.include(small.data.text, "Written by its script")
          const { origin: siteOrigin } = yield* LocalSite
          for (const mode of ["http", "headless"] as const) {
            const read = yield* fetcher.fetch(
              yield* request({ url: `${siteOrigin}/report.pdf`, mode, formats: ["markdown"] })
            )
            assert.strictEqual(read.data.markdown, reportMarkdown, mode)
          }
        }),
      { timeout: 120_000 }
    )
  })

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), {
    excludeTestServices: true
  })("and a PDF or a page longer than the browser can be handed", (it) => {
    /**
     * A site whose `/long.pdf` is the report made 73 MiB long; whose
     * `/long-page` is a page sent without a type and as long, mostly a
     * comment, and `/near-page` the same at 71 MiB, each with a script that
     * writes its text; whose `/long-refusal` is a refusal as long, sent with
     * 429; whose `/goes-on` goes on to the PDF itself; and whose other pages
     * link to the PDF.
     */
    const longSite = Effect.gen(function*() {
      const long = padded(report, Fetcher.mebibyte * 73)
      const longPage = untypedOf(73, "Long")
      // Just within what the browser can be handed.
      const nearPage = untypedOf(71, "Near")
      // A refusal as long, as a site that refuses with a page of its own may send one.
      const refusal = Buffer.concat([
        Buffer.from("<!doctype html><meta charset=utf-8><title>Too many requests</title><p>Too many requests</p><!--"),
        longComment(Fetcher.mebibyte * 73),
        Buffer.from("-->")
      ])
      const links = Buffer.from(page("<h1>Reports</h1><a id=\"long\" href=\"/long.pdf\">The long report</a>"))
      // A page that goes on to the PDF itself, two seconds after it loaded.
      const goesOn = Buffer.from(
        page("<p>Leaving</p><script>setTimeout(() => location.assign('/long.pdf'), 2000)</script>")
      )
      const server = createServer((incoming, response) => {
        const [status, headers, body] = incoming.url === "/long.pdf"
          ? [200, { "content-type": "application/pdf" }, long]
          : incoming.url === "/long-page"
          ? [200, {}, longPage]
          : incoming.url === "/near-page"
          ? [200, {}, nearPage]
          : incoming.url === "/long-refusal"
          ? [429, {}, refusal]
          : incoming.url === "/goes-on"
          ? [200, { "content-type": "text/html" }, goesOn]
          : [200, { "content-type": "text/html" }, links]
        response.writeHead(status, headers)
        response.end(body)
      })
      return `http://127.0.0.1:${yield* listen(server, new Set())}`
    })

    it.effect(
      "reads the PDF a click leads on to from its body, and fails the actions after it",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const origin = yield* longSite
          const fetchClicking = (actions: ReadonlyArray<{ readonly type: "click"; readonly selector: string }>) =>
            Effect.gen(function*() {
              return yield* fetcher.fetch(
                yield* request({
                  url: `${origin}/`,
                  mode: "headless",
                  formats: ["markdown"],
                  timeoutMs: 90_000 * timeScale,
                  actions
                })
              )
            })
          const { data, meta } = yield* fetchClicking([{ type: "click", selector: "#long" }])
          assert.deepStrictEqual([data.url, meta.verdict, data.markdown], [`${origin}/long.pdf`, "ok", reportMarkdown])
          // An action after the one that led to it does not reach it.
          const error = yield* Effect.flip(
            fetchClicking([{ type: "click", selector: "#long" }, { type: "click", selector: "#next" }])
          )
          assert.deepStrictEqual([error._tag, error.message, error._tag === "ActionFailed" ? error.index : -1], [
            "ActionFailed",
            `actions[1], a click on #next: ${origin}/long.pdf is a PDF, whose text is read from its body: actions do not reach it`,
            1
          ])
        }),
      { timeout: 300_000 }
    )

    it.effect(
      "keeps what a script returned before a click leads on to a PDF read from its body",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const origin = yield* longSite
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/`,
              mode: "headless",
              formats: ["markdown"],
              timeoutMs: 90_000 * timeScale,
              actions: [{ type: "script", code: "return 42" }, { type: "click", selector: "#long" }]
            })
          )
          assert.deepStrictEqual([data.url, meta.mode, data.markdown, data.scripts], [
            `${origin}/long.pdf`,
            "http",
            reportMarkdown,
            [{ index: 0, value: 42 }]
          ])
        }),
      { timeout: 300_000 }
    )

    it.effect(
      "keeps what the scripts returned, and the one whose navigation leads on, on a page read from its body, refused or not",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const origin = yield* longSite
          const scripts = [{ index: 0, value: 42 }, { index: 1 }]
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/`,
              mode: "headless",
              formats: ["markdown"],
              timeoutMs: 90_000 * timeScale,
              actions: goingOnTo("/long.pdf")
            })
          )
          assert.deepStrictEqual([data.url, meta.mode, data.scripts], [`${origin}/long.pdf`, "http", scripts])
          const refused = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${origin}/`,
              mode: "headless",
              formats: ["markdown"],
              timeoutMs: 90_000 * timeScale,
              blockedPage: true,
              actions: goingOnTo("/long-refusal")
            })
          ))
          const blocked = refused instanceof Blocked ? refused : undefined
          assert.deepStrictEqual([refused._tag, blocked?.page?.url, blocked?.page?.scripts], [
            "Blocked",
            `${origin}/long-refusal`,
            scripts
          ])
        }),
      { timeout: 300_000 }
    )

    it.effect(
      "fails a page it could not hand back for its actions, and for its wait condition, which cannot reach it",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const origin = yield* longSite
          const acted = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${origin}/long-page`,
              mode: "headless",
              timeoutMs: 90_000 * timeScale,
              actions: [{ type: "click", selector: "#long" }]
            })
          ))
          assert.deepStrictEqual([acted._tag, acted.message, acted._tag === "ActionFailed" ? acted.index : -1], [
            "ActionFailed",
            `actions[0], a click on #long: ${origin}/long-page was read from its body, which the page could not be given: actions do not reach it`,
            0
          ])
          const waited = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${origin}/long-page`,
              mode: "headless",
              timeoutMs: 90_000 * timeScale,
              waitFor: { type: "selector", selector: "#long" }
            })
          ))
          assert.deepStrictEqual([waited._tag, waited.message], [
            "InvalidRequest",
            `${origin}/long-page was read from its body, which the page could not be given: the element #long cannot be checked`
          ])
        }),
      { timeout: 300_000 }
    )

    it.effect(
      "hands a page just within 72 MiB to the browser, which runs it, and reads one past it as sent, without running it",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const origin = yield* longSite
          const fetchText = (path: string) =>
            Effect.gen(function*() {
              return yield* fetcher.fetch(
                yield* request({
                  url: `${origin}${path}`,
                  mode: "headless",
                  formats: ["text"],
                  timeoutMs: 90_000 * timeScale
                })
              )
            })
          const near = yield* fetchText("/near-page")
          assert.deepStrictEqual([near.meta.mode, near.data.text?.includes("Written by its script")], [
            "headless",
            true
          ])
          // Read as http Mode reads it, which the result's Mode says: its script never ran.
          const long = yield* fetchText("/long-page")
          assert.deepStrictEqual([long.meta.mode, long.data.text?.includes("Written by its script")], ["http", false])
          assert.include(long.data.text, "A long page")
        }),
      { timeout: 300_000 }
    )

    it.effect(
      "fails a wait action the page left for the PDF itself, at that action, rather than count it done",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const origin = yield* longSite
          const error = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${origin}/goes-on`,
              mode: "headless",
              timeoutMs: 90_000 * timeScale,
              actions: [{ type: "wait", for: { type: "selector", selector: "#never-there" } }]
            })
          ))
          assert.deepStrictEqual([error._tag, error.message, error._tag === "ActionFailed" ? error.index : -1], [
            "ActionFailed",
            `actions[0], the wait for the element #never-there: ${origin}/long.pdf is a PDF, whose text is read from its body: actions do not reach it`,
            0
          ])
        }),
      { timeout: 300_000 }
    )

    it.effect(
      "judges a refusal it could not hand back as a block before its actions",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const origin = yield* longSite
          const error = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${origin}/long-refusal`,
              mode: "headless",
              timeoutMs: 60_000 * timeScale,
              actions: [{ type: "click", selector: "#long" }],
              // One attempt, so that the block is what it ends with.
              retryRules: { maxAttempts: 1 }
            })
          ))
          assert.strictEqual(error._tag, "Blocked", error.message)
        }),
      { timeout: 300_000 }
    )
  })

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: { ...unlimited, maxInFlight: 1 } }), {
    excludeTestServices: true
  })("and one request of a Site in flight at a time", (it) => {
    it.effect(
      "fails a Fetch with Timeout when the Site's request in flight holds it until its time runs out, and holds no other Site",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* LocalSite
          // A page of the Site 127.0.0.1 that loads until its own time runs out.
          const stalled = yield* makeStalledSite("x")
          const loading = yield* Effect.forkChild(
            fetcher.fetch(yield* request({ url: stalled.origin, timeoutMs: 60_000 }))
          )
          yield* eventually(() => stalled.requests() === 1)
          const timeoutMs = 5_000 * timeScale
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${origin}/article`, timeoutMs })))
          assert.deepStrictEqual([error._tag, error._tag === "Timeout" ? error.timeoutMs : 0], ["Timeout", timeoutMs])
          assert.include(error.message, "had no turn among 127.0.0.1's requests in time")
          // No attempt began, so the error says nothing of how the Fetch ran.
          assert.isUndefined(error._tag === "Timeout" ? error.meta : "not a Timeout")
          // A Fetch stopped while it waits for its turn, before its page: its attempt is logged as not begun.
          const waiting = yield* request({ url: `${origin}/article`, timeoutMs: 30_000 * timeScale })
          const stopped = yield* waitsOf(() =>
            Effect.gen(function*() {
              const held = yield* Effect.forkChild(fetcher.fetch(waiting))
              yield* Effect.sleep(Duration.seconds(1))
              yield* Fiber.interrupt(held)
            })
          )
          assert.deepStrictEqual(stopped.notBegun, [{ attempt: 1, mode: "headless", reason: "stopped" }])
          assert.deepStrictEqual(stopped.started, [])
          // The Site localhost is another, which goes on.
          const other = yield* fetcher.fetch(
            yield* request({ url: `${origin.replace("127.0.0.1", "localhost")}/article` })
          )
          assert.strictEqual(other.meta.status, 200)
          yield* Fiber.interrupt(loading)
        })
    )
  })

  // Retry-After honored in full, as by default; each case in an Engine of
  // its own, since each holds the Site 127.0.0.1.
  const honoringRetryAfter = { maxInFlight: 1_000, intervalMs: 0, backoffMs: 0, maxBackoffMs: 0 }

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: honoringRetryAfter }), {
    excludeTestServices: true
  })("and a Site that answers 429 with a page that never ends", (it) => {
    it.effect("holds the Site from the moment a 429's Retry-After arrives, while its page still loads", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const stalled = yield* makeStalledSite("x".repeat(4_096), { status: 429, headers: { "retry-after": "600" } })
        const loading = yield* Effect.forkChild(
          fetcher.fetch(yield* request({ url: stalled.origin, timeoutMs: 60_000 }))
        )
        const error = yield* firstHold(`${origin}/article`)
        assert.include(
          error.message,
          "had no turn among 127.0.0.1's requests in time: its errors or its Retry-After hold it"
        )
        assert.isUndefined(loading.pollUnsafe())
        yield* Fiber.interrupt(loading)
      }))
  })

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: honoringRetryAfter }), {
    excludeTestServices: true
  })("and a Site whose page sends itself on to a 429 that never ends", (it) => {
    it.effect("holds the Site for the 429's Retry-After as it arrives, though the first document answered 200", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const stalled = yield* makeStalledSite("x".repeat(4_096), { status: 429, headers: { "retry-after": "600" } })
        const start = yield* makeTextSite({
          "/start": html(200, page(`<p>One moment.</p><script>location.replace('${stalled.origin}')</script>`))
        })
        const loading = yield* Effect.forkChild(
          fetcher.fetch(yield* request({ url: `${start.origin}/start`, timeoutMs: 60_000 }))
        )
        const error = yield* firstHold(`${origin}/article`)
        assert.include(error.message, "its errors or its Retry-After hold it")
        assert.strictEqual(stalled.requests(), 1)
        yield* Fiber.interrupt(loading)
      }))
  })

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: honoringRetryAfter }), {
    excludeTestServices: true
  })("and a Site whose refusal replaces itself with a 429 after its navigation", (it) => {
    it.effect("holds the Site for a 429 the page reaches while the Fetch waits for it to replace itself", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const refusing = yield* makeTextSite({
          // A thin refusal that replaces itself once its network has long been quiet.
          "/start": html(
            403,
            page("<p>Checking.</p><script>setTimeout(() => location.replace('/limited'), 2000)</script>")
          ),
          "/limited": { ...html(429, page("<h1>Too many requests</h1>")), headers: { "retry-after": "600" } }
        })
        const error = yield* Effect.flip(
          fetcher.fetch(yield* request({ url: `${refusing.origin}/start`, timeoutMs: 6_000 * timeScale }))
        )
        assert.strictEqual(error._tag, "Blocked")
        const held = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${origin}/article` })))
        assert.include(held.message, "its errors or its Retry-After hold it")
      }))
  })

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: honoringRetryAfter }), {
    excludeTestServices: true
  })("and a Site that answers a held navigation with a 429", (it) => {
    it.effect("holds the Site for the Retry-After of a response held in http Mode", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const limiting = yield* makeTextSite({
          "/limited": { ...html(429, page("<h1>Too many requests</h1>")), headers: { "retry-after": "600" } }
        })
        const error = yield* Effect.flip(
          fetcher.fetch(yield* request({ url: `${limiting.origin}/limited`, mode: "http" }))
        )
        assert.strictEqual(error._tag, "Blocked")
        const article = yield* request({ url: `${origin}/article`, mode: "http" })
        const { notBegun, started, value: held } = yield* waitsOf(() => Effect.flip(fetcher.fetch(article)))
        assert.include(held.message, "its errors or its Retry-After hold it")
        // Its first attempt, refused its turn, is logged as one that did not begin.
        assert.deepStrictEqual(notBegun, [{ attempt: 1, mode: "http", reason: "NoTurnInTime" }])
        assert.deepStrictEqual(started, [])
        // A logger that fails on that record leaves the Fetch's error as it was.
        const throwing = Logger.make(({ message }) => {
          if (String(message) === "The request's attempt did not begin") throw new Error("the sink broke")
        })
        const again = yield* Effect.flip(fetcher.fetch(article)).pipe(
          Effect.provide(Logger.layer([throwing], { mergeWithExisting: true }))
        )
        assert.strictEqual(again._tag, held._tag)
      }))
  })

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: honoringRetryAfter }), {
    excludeTestServices: true
  })("and a Site that answers a held navigation with a 429 that never ends", (it) => {
    it.effect("holds the Site from the moment a held 429's Retry-After arrives, while its body still comes", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const stalled = yield* makeStalledSite("x".repeat(4_096), { status: 429, headers: { "retry-after": "600" } })
        const loading = yield* Effect.forkChild(
          fetcher.fetch(yield* request({ url: stalled.origin, mode: "http", timeoutMs: 60_000 }))
        )
        const error = yield* firstHold(`${origin}/article`)
        assert.include(error.message, "its errors or its Retry-After hold it")
        assert.isUndefined(loading.pollUnsafe())
        yield* Fiber.interrupt(loading)
      }))
  })

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: honoringRetryAfter }), {
    excludeTestServices: true
  })("and a Site that answers a held navigation with a 429 whose body never comes in time", (it) => {
    it.effect("holds the Site for a held 429's Retry-After after its Fetch has run out of time", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const stalled = yield* makeStalledSite("x".repeat(4_096), { status: 429, headers: { "retry-after": "600" } })
        const error = yield* Effect.flip(
          fetcher.fetch(yield* request({ url: stalled.origin, mode: "http", timeoutMs: 3_000 * timeScale }))
        )
        assert.strictEqual(error._tag, "Timeout")
        const held = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${origin}/article` })))
        assert.include(held.message, "its errors or its Retry-After hold it")
      }))
  })

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: honoringRetryAfter }), {
    excludeTestServices: true
  })("and a Site that answers 429 with a short Retry-After", (it) => {
    it.effect("fails with SiteHeld, which says when the hold ends, for a caller that may wait so long", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const retryAfterMs = 8_000 * timeScale
        const limiting = yield* makeTextSite({
          "/limited": {
            ...html(429, page("<h1>Too many requests</h1>")),
            headers: { "retry-after": String(retryAfterMs / 1_000) }
          }
        })
        // The hold ends no sooner than the Retry-After after this.
        const askedAt = Date.now()
        const limited = yield* Effect.flip(
          fetcher.fetch(
            yield* request({
              url: `${limiting.origin}/limited`,
              // More time than a page needs, for its Session and page on a loaded machine.
              timeoutMs: 10_000 * timeScale,
              // No action after the refusal: the rule's wait, up to 15 seconds
              // within the page's time, would use up the hold the steps below need.
              retryRules: { blocked: [] }
            })
          )
        )
        assert.strictEqual(limited._tag, "Blocked")
        // Less time for the page than the hold has left.
        const article = yield* request({ url: `${origin}/article`, timeoutMs: 3_000 * timeScale })

        // A hold that ends after the caller would wait is a timeout, as for a Fetch.
        const tooLong = yield* Effect.flip(fetcher.fetchUnlessHeld(article, { maxSiteWaitMs: 1_000 }))
        assert.strictEqual(tooLong._tag, "Timeout")
        assert.include(tooLong.message, "its errors or its Retry-After hold it")

        const held = yield* Effect.flip(fetcher.fetchUnlessHeld(article, { maxSiteWaitMs: 60_000 }))
        assert.strictEqual(held._tag, "SiteHeld")
        const heldUntil = held._tag === "SiteHeld" ? held.heldUntil : 0
        assert.isAtLeast(heldUntil, askedAt + retryAfterMs)
        assert.isAtMost(heldUntil, Date.now() + retryAfterMs)

        // Once the hold has ended, the page loads.
        yield* Effect.sleep(Duration.millis(Math.max(0, heldUntil - Date.now())))
        const loaded = yield* fetcher.fetchUnlessHeld(article, { maxSiteWaitMs: 60_000 })
        assert.strictEqual(loaded.meta.status, 200)
        assert.include(loaded.data.markdown ?? "", "Rivers of Europe")
      }))
  })

  layer(
    fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), {
      siteLimits: {
        ...unlimited,
        backoffMs: 600_000,
        maxBackoffMs: 600_000
      }
    }),
    { excludeTestServices: true }
  )("and a backoff, and a held navigation the network refuses", (it) => {
    it.effect("counts a held navigation that got no answer as the Site's error", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const refused = yield* Effect.flip(
          fetcher.fetch(yield* request({ url: `http://127.0.0.1:${unusedPort}/`, mode: "http" }))
        )
        assert.strictEqual(refused._tag, "NavigationFailed")
        const held = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${origin}/article` })))
        assert.include(held.message, "its errors or its Retry-After hold it")
      }))
  })

  layer(
    fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), {
      siteLimits: {
        ...unlimited,
        backoffMs: 2_000 * timeScale,
        maxBackoffMs: 600_000
      }
    }),
    { excludeTestServices: true }
  )("and a backoff that doubles", (it) => {
    it.effect("counts a response whose body headless Mode reads once, as one error of its Site", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        // Sent without a type, so that its body is read in case it is a PDF.
        const flaky = yield* makeTextSite({
          "/down": { status: 503, type: null, body: "Down for a moment" },
          "/article": html(200, page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`))
        })
        const down = yield* fetcher.fetch(
          yield* request({ url: `${flaky.origin}/down`, mode: "headless", retryRules: { maxAttempts: 1 } })
        )
        assert.strictEqual(down.meta.status, 503)
        // One error holds the Site for one backoff, which this page's time outlasts; counted twice, it would hold
        // the Site for two, past the page's time, and the page would get no turn.
        const next = yield* fetcher.fetch(
          yield* request({ url: `${flaky.origin}/article`, timeoutMs: 3_500 * timeScale })
        )
        assert.strictEqual(next.meta.status, 200)
      }))
  })

  layer(
    fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), {
      siteLimits: {
        ...unlimited,
        backoffMs: 600_000,
        maxBackoffMs: 600_000
      }
    }),
    { excludeTestServices: true }
  )("and a backoff", (it) => {
    it.effect("counts a PDF held as an attachment in headless Mode as the site's answer, holding the Site for nothing", () =>
      Effect.gen(function*() {
        const fetched = yield* fetchPath("/report-attached", { mode: "headless", formats: ["markdown"] })
        assert.strictEqual(fetched.data.markdown, reportMarkdown)
        // Under this backoff, an answer counted as the Site's error would hold its next request for ten minutes.
        const next = yield* fetchPath("/article", { formats: ["markdown"] })
        assert.strictEqual(next.meta.status, 200)
      }))

    it.effect("does not count a page that got nothing in time as the Site's error", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const stalled = yield* makeStalledSite("x")
        const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: stalled.origin, timeoutMs: 3_000 })))
        assert.strictEqual(error._tag, "Timeout")
        // The same Site, which an error would hold for ten minutes.
        const { meta } = yield* fetcher.fetch(yield* request({ url: `${origin}/article` }))
        assert.strictEqual(meta.status, 200)
      }))
  })

  layer(
    fetcherLayer(() => Effect.map(makeStalledSite("x"), (stalled) => stalled.origin)),
    { excludeTestServices: true }
  )("and an echo endpoint that never answers", (it) => {
    it.effect("fetches the page in the time asked for, without the Exit IP", () =>
      Effect.gen(function*() {
        // Below the Exit IP check's own 20-second default, so that a check that
        // ignored the fetch's time would overrun it.
        const timeoutMs = 5_000 * timeScale
        const { meta } = yield* fetchPath("/article", { timeoutMs })
        assert.deepStrictEqual([meta.status, meta.session.exitCountry], [200, undefined])
        assert.isBelow(meta.timingsMs.total, timeoutMs)
      }))
  })

  const delays: CacheDelays = { read: 0, write: 0 }
  layer(
    Layer.unwrap(Effect.gen(function*() {
      const { origin, received } = yield* site
      return Layer.mergeAll(
        engineLayer({ echoEndpoint: `${origin}/trace` }),
        Layer.succeed(LocalSite)(LocalSite.of({ origin, received }))
      )
    })).pipe(Layer.provide(slowCacheFiles(delays)), Layer.provideMerge(NodeServices.layer)),
    { excludeTestServices: true }
  )("and a cache slow to read and write", (it) => {
    it.effect("returns a page loaded in time, though keeping it in the cache takes longer than the time left", () =>
      Effect.gen(function*() {
        const timeoutMs = 8_000 * timeScale
        delays.write = 10_000 * timeScale
        const startedAt = yield* Clock.currentTimeMillis
        const live = yield* fetchPath("/cached-slowly", { maxAgeMs: 60_000 * timeScale, timeoutMs })
        assert.isFalse(live.meta.cached)
        // It waited for the write, past the request's time.
        assert.isAbove((yield* Clock.currentTimeMillis) - startedAt, timeoutMs)
        delays.write = 0
        const cached = yield* fetchPath("/cached-slowly", { maxAgeMs: 60_000 * timeScale })
        assert.isTrue(cached.meta.cached)
      }).pipe(Effect.ensuring(Effect.sync(() => (delays.write = 0)))))

    // In each Mode, since `heldPage` and `loadedPage` are each given the live load's start and deadline.
    for (const [mode, path] of [["headless", "/read-slowly"], ["http", "/read-slowly-held"]] as const) {
      it.effect(`gives the page its whole time after a cached result that took long to read is found too old, in ${mode} Mode`, () =>
        Effect.gen(function*() {
          const { received } = yield* LocalSite
          yield* fetchPath(path, { mode, maxAgeMs: 60_000 * timeScale })
          // The result is fresh when the Fetch looks into the index, and too
          // old once its file has been read, past the share of the request's
          // time that counted from its start would have been the page's.
          delays.read = 4_600 * timeScale
          const response = yield* fetchPath(path, {
            mode,
            maxAgeMs: 2_000 * timeScale,
            timeoutMs: 5_000 * timeScale
          })
          assert.isFalse(response.meta.cached)
          // It read the cached file, which only a result kept by the first Fetch can be.
          assert.isAtLeast(response.meta.timingsMs.total, 4_600 * timeScale)
          assert.deepStrictEqual([response.meta.mode, response.meta.status], [mode, 200])
          assert.lengthOf(received.filter(({ line }) => line.startsWith(`GET ${path} `)), 2)
        }).pipe(Effect.ensuring(Effect.sync(() => (delays.read = 0)))))
    }
  })

  layer(NodeServices.layer, { excludeTestServices: true })("and a site over HTTPS", (it) => {
    it.effect.skipIf(process.platform === "win32")(
      "arrives from Google's results unless asked otherwise, in Xrio Browser alone",
      () =>
        Effect.gen(function*() {
          const httpsSite = yield* makeTlsTextSite({
            "/trace": { status: 200, body: "ip=93.184.216.34\n" },
            ...Object.fromEntries(
              ["/arrival-default", "/arrival-diagnosed", "/arrival-none"].map((path) => [path, arrival])
            )
          })
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(executablePath ?? "", [
              `--ignore-certificate-errors-spki-list=${httpsSite.pin}`
            ]),
            echoEndpoint: `${httpsSite.origin}/trace`
          }))
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          const textOf = Effect.fn("test.textOf")(function*(fields: Readonly<Record<string, unknown>>) {
            const { data } = yield* fetcher.fetch(yield* request({ formats: ["text"], fullPage: true, ...fields }))
            return data.text ?? ""
          })
          const asDefault = yield* textOf({ url: `${httpsSite.origin}/arrival-default` })
          const { html: diagnosed } = yield* fetcher.diagnose(
            yield* request({ url: `${httpsSite.origin}/arrival-diagnosed` }),
            yield* Schema.decodeUnknownEffect(DiagnosticOptions)({
              loadTimeoutMs: 5_000,
              networkIdleTimeoutMs: 0,
              assertionTimeoutMs: 0
            })
          )
          const asNone = yield* textOf({ url: `${httpsSite.origin}/arrival-none`, referer: null })

          // Asked for none, any browser arrives from no page, as before.
          assert.include(asNone, "Arrived from () as page 2 of its tab")
          const none = headersOf(httpsSite.received, "/arrival-none")
          assert.isUndefined(none.find((header) => header.startsWith("referer:")))
          assert.include(none, "sec-fetch-site: none")

          const xrioBrowser = yield* isXrioBrowserAt(executablePath ?? "")
          // Google's results send their origin alone; any other Chrome would
          // send it with `Sec-Fetch-Site: none`, so it sends nothing there.
          const read = xrioBrowser
            ? "Arrived from (https://www.google.com/) as page 1 of its tab"
            : "Arrived from () as page 2 of its tab"
          assert.include(asDefault, read)
          assert.include(diagnosed, read)
          for (const path of ["/arrival-default", "/arrival-diagnosed"]) {
            const headers = headersOf(httpsSite.received, path)
            const referer = headers.find((header) => header.startsWith("referer:"))
            assert.strictEqual(referer, xrioBrowser ? "referer: https://www.google.com/" : undefined, path)
            assert.include(headers, xrioBrowser ? "sec-fetch-site: cross-site" : "sec-fetch-site: none", path)
          }
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "acts on a site's Early Hints in headless Mode, as Chrome does, and in http Mode, in Xrio Browser, on none",
      () =>
        Effect.gen(function*() {
          // Four hinted requests: the held page, the headless page, and the
          // auto Fetch's two attempts, each naming a preconnect of its own.
          const hinting = yield* makeEarlyHintsSite(4)
          // Each Session checks its Exit IP on a site of its own, whose page
          // loads a favicon, so that every request the hinting site gets is a
          // Fetch's, and the checks count the Sessions.
          const echo = yield* makeTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\n" } })
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(executablePath ?? "", [`--ignore-certificate-errors-spki-list=${hinting.pin}`]),
            echoEndpoint: `${echo.origin}/trace`,
            // auto tries http first, so that its http attempt reads the
            // script's page as empty and escalates to headless in its Session.
            playbooks: { probeShare: 1 }
          }))
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          const xrioBrowser = yield* isXrioBrowserAt(executablePath ?? "")
          const checks = () => echo.received.filter(({ line }) => line.startsWith("GET /trace ")).length
          // What the site got while a Fetch ran and for a second after it,
          // long enough for any request or connection a 103 started to
          // arrive, sorted, and how many Sessions checked their Exit IP.
          const fetchIn = (mode: "http" | "headless" | "auto", name: string) =>
            Effect.gen(function*() {
              const from = hinting.events.length
              const checksBefore = checks()
              const { meta } = yield* Effect.flatMap(
                request({
                  url: `${hinting.origin}/hinted-${name}`,
                  mode,
                  ...(mode === "auto" ? { httpInAuto: true } : {}),
                  formats: ["text"]
                }),
                fetcher.fetch
              )
              yield* Effect.sleep("1 second")
              const got = hinting.events.slice(from).flatMap((event) =>
                event.startsWith("GET ") ? [event.slice(4)] : []
              )
              return { meta, got: got.toSorted(), sessions: checks() - checksBefore }
            })
          const preconnected = (k: number) => hinting.preconnects[k]?.connections ?? 0
          // Whether each of `resources` came before the site sent `path`'s headers.
          const beforeHeaders = (path: string, resources: ReadonlyArray<string>) =>
            resources.every((resource) => {
              const got = hinting.events.indexOf(`GET ${resource}`)
              return got >= 0 && got < hinting.events.indexOf(`200 ${path}`)
            })
          // Every request a held navigation sent, in full: no page names the
          // 103's resources in its HTML, and a held page loads nothing else.
          // Xrio Browser ignores its 103, its preconnect too. Any other Chrome
          // acts on it, outside DevTools, before the site's headers, where the
          // hold cannot stop it.
          const held = yield* fetchIn("http", "held")
          assert.strictEqual(held.meta.mode, "http")
          if (xrioBrowser) {
            assert.deepStrictEqual(held.got, ["/hinted-held"], hinting.events.join(", "))
            assert.strictEqual(preconnected(0), 0)
          } else {
            assert.deepStrictEqual(held.got, ["/held-1.css", "/held-1.js", "/hinted-held"])
            assert.isTrue(beforeHeaders("/hinted-held", ["/held-1.css", "/held-1.js"]))
            assert.isAbove(preconnected(0), 0)
          }
          // A page that is not held acts on its 103 as Chrome does, before the
          // site sends the page's own headers. It comes after the held page,
          // so that a setting left on in the browser would show.
          const headless = yield* fetchIn("headless", "headless")
          assert.strictEqual(headless.meta.mode, "headless")
          assert.includeMembers(headless.got, ["/headless-1.css", "/headless-1.js", "/hinted-headless"])
          assert.isTrue(beforeHeaders("/hinted-headless", ["/headless-1.css", "/headless-1.js"]))
          assert.isAbove(preconnected(1), 0)
          // In one Session, which checked its Exit IP once, the held attempt's
          // 103 names `-1` resources and the headless attempt's `-2`: Xrio
          // Browser ignores the first and acts on the second, so the setting
          // was cleared after the hold.
          const escalated = yield* fetchIn("auto", "written")
          assert.deepStrictEqual([escalated.meta.mode, escalated.meta.attempts, escalated.sessions], ["headless", 2, 1])
          assert.deepStrictEqual(
            escalated.got.filter((path) => path.startsWith("/written-") || path.startsWith("/hinted-")),
            xrioBrowser
              ? ["/hinted-written", "/hinted-written", "/written-2.css", "/written-2.js"]
              : [
                "/hinted-written",
                "/hinted-written",
                "/written-1.css",
                "/written-1.js",
                "/written-2.css",
                "/written-2.js"
              ]
          )
          if (xrioBrowser) assert.strictEqual(preconnected(2), 0, "the held attempt's preconnect")
          else assert.isAbove(preconnected(2), 0, "the held attempt's preconnect")
          assert.isAbove(preconnected(3), 0)
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "warns once, at Warning level, of a held page's Early Hints in a browser that acts on them, and of nothing else",
      () =>
        Effect.gen(function*() {
          // The browser under test, and Chrome for Testing where CI names it,
          // so that both the warning and its absence are checked there.
          const browsers = [
            ...new Set([executablePath ?? "", process.env["XRIO_REFERENCE_PATH"] ?? executablePath ?? ""])
          ]
          for (const browserPath of browsers) {
            const hinting = yield* makeEarlyHintsSite(0)
            const echo = yield* makeTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\n" } })
            const engine = yield* Layer.build(engineLayer({
              browser: yield* browserWith(browserPath, [`--ignore-certificate-errors-spki-list=${hinting.pin}`]),
              echoEndpoint: `${echo.origin}/trace`
            }))
            const fetcher = Context.get(engine, Fetcher.Fetcher)
            const xrioBrowser = yield* isXrioBrowserAt(browserPath)
            // The Engine's warnings of Early Hints while `path` is fetched in
            // `mode`, with their levels. A held page's listener ends with its
            // attempt, before the Fetch returns.
            const warnedIn = (mode: "http" | "headless", path: string) =>
              Effect.gen(function*() {
                const levels: Array<string> = []
                const logger = Logger.make(({ logLevel, message }) => {
                  const text = String(Array.isArray(message) ? message[0] : message)
                  if (text.startsWith("The site sent Early Hints")) levels.push(logLevel)
                })
                yield* Effect.flatMap(
                  request({ url: `${hinting.origin}${path}`, mode, formats: ["text"] }),
                  fetcher.fetch
                ).pipe(Effect.provide(Logger.layer([logger])))
                return levels
              })
            // A held page whose site sends two 103s: one warning, in any other
            // Chrome, at Warning level; none in Xrio Browser, which ignores them.
            assert.deepStrictEqual(yield* warnedIn("http", "/hinted-twice"), xrioBrowser ? [] : ["Warn"], browserPath)
            // A held page that sends no 103, and a page that is not held: none.
            assert.deepStrictEqual(yield* warnedIn("http", "/unhinted"), [], browserPath)
            assert.deepStrictEqual(yield* warnedIn("headless", "/hinted-headless"), [], browserPath)
          }
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "sends the navigation's requests again from its first URL, with the client hints a redirect asks for, during a hold, and nothing else",
      () =>
        Effect.gen(function*() {
          // Chrome's Critical-CH throttle acts on a redirect's response as on a
          // final one: the navigation restarts once for the origin, from its
          // first URL, and sends its requests again with the hint. They are
          // the document's own requests, which the hold's DevTools
          // interception sees.
          const hintSite = yield* makeCriticalHintSite
          const echo = yield* makeTlsTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\n" } })
          const proxy = yield* makeFakeProxy({
            tunnels: { [`127.0.0.1:${echo.port}`]: echo.port, [`127.0.0.1:${hintSite.port}`]: hintSite.port }
          })
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(executablePath ?? "", [
              `--ignore-certificate-errors-spki-list=${echo.pin},${hintSite.pin}`
            ]),
            echoEndpoint: `${echo.origin}/trace`,
            proxySource: { url: `http://user-session-abc123:secret@127.0.0.1:${proxy.port}` }
          }))
          const { meta } = yield* Effect.flatMap(
            request({ url: `${hintSite.origin}/start`, mode: "http", formats: ["text"] }),
            Context.get(engine, Fetcher.Fetcher).fetch
          )
          yield* Effect.sleep("1 second")
          assert.strictEqual(meta.mode, "http")
          assert.deepStrictEqual(hintSite.received, [
            { path: "/start", hinted: false },
            { path: "/middle", hinted: false },
            { path: "/start", hinted: true },
            { path: "/middle", hinted: true },
            { path: "/final", hinted: true }
          ])
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "sends no Network Error Logging report from a Session, where a context without a proxy sends one before the final response",
      () =>
        Effect.gen(function*() {
          // The redirect's report is due 100 ms after it, under
          // --short-reporting-delay, and the final response comes 3 seconds
          // after the redirect, so a report would come while the page is held.
          const nelSite = yield* makeNelSite(3_000)
          const echo = yield* makeTlsTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\n" } })
          const proxy = yield* makeFakeProxy({
            tunnels: { [`127.0.0.1:${echo.port}`]: echo.port, [`127.0.0.1:${nelSite.port}`]: nelSite.port }
          })
          const browser = yield* browserWith(executablePath ?? "", [
            `--ignore-certificate-errors-spki-list=${echo.pin},${nelSite.pin}`,
            "--short-reporting-delay"
          ])
          const reports = () => nelSite.received.filter(({ path }) => path === "/report")
          // A Session, through the stand-in proxy: Chrome sets no NEL policy
          // from a response that came through a proxy, so it makes no report.
          // Every request the site gets comes through the proxy.
          const engine = yield* Layer.build(engineLayer({
            browser,
            echoEndpoint: `${echo.origin}/trace`,
            proxySource: { url: `http://user-session-abc123:secret@127.0.0.1:${proxy.port}` }
          }))
          const { meta } = yield* Effect.flatMap(
            request({ url: `${nelSite.origin}/start`, mode: "http", formats: ["text"] }),
            Context.get(engine, Fetcher.Fetcher).fetch
          )
          yield* Effect.sleep("1 second")
          assert.strictEqual(meta.mode, "http")
          assert.deepStrictEqual(nelSite.received.map(({ path }) => path), ["/start", "/slow"])
          assert.deepStrictEqual(reports(), [])
          const tunneled = proxy.tunnelPorts()
          for (const { path, remotePort } of nelSite.received) assert.include(tunneled, remotePort, path)
          // A context without a proxy, in a second browser of the same build
          // and switches: the site's NEL policy is set from the redirect, and
          // its report comes before the final response, straight from the
          // machine.
          const controlFrom = nelSite.events.length
          const { connection } = yield* Browser.launch({
            executablePath: browser,
            headless: true,
            screen: { width: 1920, height: 1080 },
            webRtcPolicy: "default",
            environment: Browser.environmentFrom(process.env)
          })
          const controlPage = yield* Page.open(yield* BrowserContext.make(connection, {}))
          const navigation = yield* Effect.forkScoped(
            Page.navigate(controlPage, `${nelSite.origin}/start`, { maxWait: Duration.seconds(10) })
          )
          // Before the site sends the final response's headers, 3 seconds
          // after the redirect.
          yield* eventually(() => reports().length > 0, "10 seconds")
          const control = nelSite.events.slice(controlFrom)
          const answered = control.indexOf("200 /slow")
          assert.isTrue(answered === -1 || control.indexOf("POST /report") < answered, control.join(", "))
          assert.notInclude(tunneled, reports()[0]?.remotePort)
          yield* Fiber.join(navigation).pipe(Effect.ignore)
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "lets its Engine close soon after Fetches whose pages failed on the site's certificate",
      () =>
        Effect.gen(function*() {
          const echo = yield* makeTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\n" } })
          // A certificate the browser does not trust: the page fails before it
          // commits, and the browser may report its URL only once the Fetch
          // has failed, as the Session's page closes. The browser never
          // answers a command sent to the page then, and the Engine's close
          // must not wait for one. Each Fetch is another chance of that.
          const untrusted = yield* makeTlsTextSite({ "/article": html(200, page(`<p>${paragraph}</p>`)) })
          // Its own scope, closed by the test or else with the test's.
          const scope = yield* Scope.fork(yield* Scope.Scope)
          const engine = yield* Layer.buildWithScope(engineLayer({ echoEndpoint: `${echo.origin}/trace` }), scope)
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          const failing = yield* request({ url: `${untrusted.origin}/article` })
          const errors = yield* Effect.all(
            Array.from({ length: 24 }, () => Effect.flip(fetcher.fetch(failing))),
            { concurrency: 8 }
          )
          assert.deepStrictEqual(
            new Set(errors.map((error) => `${error._tag} ${error._tag === "NavigationFailed" ? error.reason : ""}`)),
            new Set(["NavigationFailed ERR_CERT_AUTHORITY_INVALID"])
          )
          const closeStartedAt = yield* Clock.currentTimeMillis
          yield* Scope.close(scope, Exit.void)
          // A close that waits for an unanswered command takes the
          // connection's 30 seconds; the driver itself gives a browser slow
          // to exit up to about 10, 5 to close and 5 more before it is
          // killed, so 20 tells the two apart.
          assert.isBelow((yield* Clock.currentTimeMillis) - closeStartedAt, 20_000)
        })
    )
  })

  layer(NodeServices.layer, { excludeTestServices: true })("and a Proxy Source", (it) => {
    it.effect.skipIf(process.platform === "win32")(
      "loads the page again in a new Session when its exit breaks after the Session's check, and counts both",
      () =>
        Effect.gen(function*() {
          const { fetcher, httpsSite, proxy } = yield* throughProxy(["breaking"])
          const { value: { data, meta }, messages } = yield* logging(
            fetcher.fetch(yield* request({ url: `${httpsSite.origin}/article` }))
          )
          assert.match(data.markdown ?? "", /^# Rivers of Europe/)
          assert.include(messages, retryMessage)
          // The new Session's own exit, the second, with its Exit IP checked.
          const [, second, ...others] = proxy.exits()
          assert.deepStrictEqual(
            [second, others.length, meta.session.exitCountry, meta.attempts],
            [credentials(`user-session-${meta.session.id}`), 0, "DE", 2]
          )
          // Once every connection has closed, what each exit carried is known:
          // the cost holds the first exit's bytes beside the second's.
          yield* eventually(() => proxy.open() === 0)
          assert.isAbove(meta.cost.bytes, proxy.exchanged(second))
          assert.isAtMost(meta.cost.bytes, proxy.exchanged())
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "takes a new exit for a page that gives no answer, within half the page's time, and counts the attempts",
      () =>
        Effect.gen(function*() {
          const { fetcher, httpsSite, proxy } = yield* throughProxy(["stalling"])
          const timeoutMs = 20_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const { meta } = yield* fetcher.fetch(yield* request({ url: `${httpsSite.origin}/article`, timeoutMs }))
          assert.deepStrictEqual([meta.status, meta.verdict, meta.attempts, proxy.exits().length], [200, "ok", 2, 2])
          // The first page waited for its answer for half the time it had, not all of it.
          assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, timeoutMs * 0.9)
          // The first Session's check and its wait count, and the second's time adds to them.
          // The check takes at most 30% of the time; the page has 90%, a tenth being kept for
          // rendering, so the wait is at least half of the rest, 30%. Together, at least 45%,
          // where the second Session alone takes a few seconds at most.
          assert.isAtLeast(meta.cost.browserMs, timeoutMs * 0.35)
          assert.isAtMost(meta.cost.browserMs, meta.timingsMs.total)
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "diagnoses a page that gives no answer from a new exit, within half the page's time, and notes it",
      () =>
        Effect.gen(function*() {
          const { fetcher, httpsSite, proxy } = yield* throughProxy(["stalling"])
          const timeoutMs = 20_000 * timeScale
          // A load budget as long as the request's, which the first exit would take whole.
          const result = yield* fetcher.diagnose(
            yield* request({ url: `${httpsSite.origin}/article`, timeoutMs }),
            yield* Schema.decodeUnknownEffect(DiagnosticOptions)({
              loadTimeoutMs: timeoutMs,
              networkIdleTimeoutMs: 0,
              assertionTimeoutMs: 0
            })
          )
          assert.deepStrictEqual([result.status, result.verdict, proxy.exits().length], [200, "ok", 2])
          assert.match(result.notes[0] ?? "", /^attempt 1 ended timeout after \d+ ms; the Retry Rules took new-exit$/)
          // A load budget that ends first, with an assertion that would wait out the rest of the page's time.
          const again = yield* throughProxy(["stalling"])
          const shortLoad = yield* again.fetcher.diagnose(
            yield* request({ url: `${again.httpsSite.origin}/article`, timeoutMs }),
            yield* Schema.decodeUnknownEffect(DiagnosticOptions)({
              loadTimeoutMs: 1_000,
              networkIdleTimeoutMs: 0,
              assertionTimeoutMs: timeoutMs,
              selector: "article"
            })
          )
          assert.deepStrictEqual([shortLoad.status, shortLoad.verdict, again.proxy.exits().length], [200, "ok", 2])
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "prices a result's bytes through the Proxy Source and its browser time under the Engine's rates",
      () =>
        Effect.gen(function*() {
          const rates = { perGigabyte: 8, perBrowserHour: 0.09 }
          const { fetcher, httpsSite } = yield* throughProxy([], undefined, rates)
          const { meta } = yield* fetcher.fetch(yield* request({ url: `${httpsSite.origin}/article` }))
          const { price, ...counts } = meta.cost
          assert.strictEqual(price, Cost.priced(counts, rates, { direct: false }).price)
          assert.isAbove(price ?? 0, Cost.priced(counts, rates, { direct: true }).price ?? 0)
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "reports what every attempt of a Fetch that ends blocked used, beside its error, priced",
      () =>
        Effect.gen(function*() {
          const rates = { perGigabyte: 8, perBrowserHour: 0.09 }
          const { fetcher, httpsSite, proxy } = yield* throughProxy([], undefined, rates)
          // Each refusal takes a new exit, up to the four attempts the rules allow by default.
          const error = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${httpsSite.origin}/refused`,
              mode: "headless",
              retryRules: { blocked: ["new-exit"] }
            })
          ))
          const blocked = error._tag === "Blocked" ? error : undefined
          const meta = blocked?.meta
          const exits = proxy.exits()
          assert.deepStrictEqual(
            [error._tag, blocked?.attempts, meta?.attempts, meta?.mode, exits.length],
            ["Blocked", 4, 4, "headless", 4]
          )
          // The last attempt's Session, on the last exit.
          assert.strictEqual(credentials(`user-session-${meta?.session?.id ?? ""}`), exits.at(-1))
          // Once every connection has closed, what each exit carried is known: the
          // cost holds more than any three exits carried, so some of each of the four,
          // and no more than all four did.
          yield* eventually(() => proxy.open() === 0)
          const bytes = meta?.cost.bytes ?? 0
          assert.isAbove(bytes, proxy.exchanged() - Math.min(...exits.map((exit) => proxy.exchanged(exit))))
          assert.isAtMost(bytes, proxy.exchanged())
          // Four Sessions' browser time, each until it closed, within the Fetch's. Each Session
          // holds the browser for at least as long as its exit had a connection open, as the
          // proxy timed it, so the four together hold it for at least those four spans: a
          // Session left out would take its whole span, hundreds of milliseconds, with it.
          // 25 ms for each Session covers rounding down to whole milliseconds and its
          // connections' ends reaching the proxy after the Session has closed.
          const browserMs = meta?.cost.browserMs ?? 0
          const total = meta?.timingsMs.total ?? 0
          const spans = exits.map((exit) => proxy.heldMs(exit))
          const held = spans.reduce((sum, span) => sum + span, 0)
          const perSession = 25 * timeScale
          const slack = exits.length * perSession
          assert.isAtLeast(browserMs, held - slack)
          assert.isAtMost(browserMs, total)
          // And the bound would catch any one Session left out. The Sessions run one after
          // another, each closed before the next is prepared, within the Fetch's total, so
          // three of them hold at most the total less the fourth's own time, which is at least
          // its span less its 25 ms. That is below the bound when the time no exit had a
          // connection open is shorter than the shortest span, less the slack and 25 ms more.
          assert.isBelow(total - held, Math.min(...spans) - slack - perSession)
          const { price, ...counts } = meta?.cost ?? { bytes: 0, browserMs: 0, llmTokens: 0 }
          assert.strictEqual(price, Cost.priced(counts, rates, { direct: false }).price)
          // The error's body gives it beside the error, not in its details.
          const body = toErrorBody(error, "r1")
          assert.deepStrictEqual(body.meta, meta)
          assert.notProperty(body.error.details ?? {}, "meta")
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "counts the bytes of a Session prepared for an attempt that got no turn",
      () =>
        Effect.gen(function*() {
          // Ten minutes between two of a Site's requests leave the second no turn.
          const { fetcher, httpsSite, proxy } = yield* throughProxy([], { ...unlimited, intervalMs: 600_000 })
          const blank = yield* request({ url: `${httpsSite.origin}/blank`, retryRules: { empty: ["new-session"] } })
          const { notBegun, started, value: { meta } } = yield* waitsOf(() => fetcher.fetch(blank))
          // Logged, with the Mode it would have run in, and never as begun: only the first attempt's page was asked for.
          assert.deepStrictEqual(notBegun, [{ attempt: 2, mode: "headless", reason: "NoTurnInTime" }])
          assert.deepStrictEqual(started.map(({ attempt }) => attempt), [1])
          const [first, second] = proxy.exits()
          assert.deepStrictEqual([meta.verdict, meta.attempts, second === undefined], ["empty", 1, false])
          // The second Session checked its Exit IP through its own exit before its page got no turn.
          yield* eventually(() => proxy.open() === 0)
          assert.isAbove(meta.cost.bytes, proxy.exchanged(first))
          assert.isAtMost(meta.cost.bytes, proxy.exchanged())
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "renders the page of an attempt whose retry got no turn from the parse its Verdict was read from",
      () =>
        Effect.gen(function*() {
          // Ten minutes between two of a Site's requests leave the retry no turn,
          // so the first attempt's page is the result, read in a worker for its length.
          const { fetcher, httpsSite } = yield* throughProxy([], { ...unlimited, intervalMs: 600_000 })
          const { value: { meta }, parsedAgain } = yield* pageRendersOf(fetcher.fetch(
            yield* request({ url: `${httpsSite.origin}/blank-long`, retryRules: { empty: ["new-session"] } })
          ))
          assert.deepStrictEqual([meta.verdict, meta.attempts], ["empty", 1])
          assert.deepStrictEqual(parsedAgain, [false])
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "loads the page again in http Mode in a new Session when its exit breaks after the Session's check",
      () =>
        Effect.gen(function*() {
          // Under a long backoff, so that a failure on the exit counted as the Site's error
          // would hold the Site, and the new Session would get no turn.
          const { fetcher, httpsSite } = yield* throughProxy(["breaking"], {
            ...unlimited,
            backoffMs: 600_000,
            maxBackoffMs: 600_000
          })
          const { value: { data, meta }, messages } = yield* logging(
            fetcher.fetch(yield* request({ url: `${httpsSite.origin}/article`, mode: "http" }))
          )
          assert.match(data.markdown ?? "", /^# Rivers of Europe/)
          assert.strictEqual(meta.mode, "http")
          assert.include(messages, retryMessage)
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "sends in http Mode what a headless Fetch sends through a Proxy Source, through each redirect",
      () =>
        Effect.gen(function*() {
          const { fetcher, httpsSite } = yield* throughProxy()
          for (const mode of ["http", "headless"] as const) {
            const fetched = yield* fetcher.fetch(yield* request({ url: `${httpsSite.origin}/${mode}-hop-1`, mode }))
            assert.strictEqual(fetched.data.url, `${httpsSite.origin}/${mode}-hop-3`)
          }
          const reference = yield* fetcherDiagnose(`${httpsSite.origin}/reference-hop-1`).pipe(
            Effect.provideService(Fetcher.Fetcher, fetcher)
          )
          assert.strictEqual(reference.url, `${httpsSite.origin}/reference-hop-3`)
          assertSameHops(httpsSite.received, yield* isXrioBrowserAt(executablePath ?? ""))
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "loads a page whose tunnel did not open again, on another exit each time, up to the attempt limit, and fails with the last error",
      () =>
        Effect.gen(function*() {
          const { fetcher, nowhere, proxy } = yield* throughProxy()
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: nowhere })))
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : "", proxy.exits().length],
            ["NavigationFailed", "ERR_TUNNEL_CONNECTION_FAILED", 4]
          )
          // Each attempt began, so the error says how many there were and what the four Sessions used.
          const meta = error._tag === "NavigationFailed" ? error.meta : undefined
          const last = proxy.exits().at(-1)
          assert.deepStrictEqual(
            [meta?.attempts, last],
            [4, meta === undefined ? "no meta" : credentials(`user-session-${meta.session?.id ?? ""}`)]
          )
          yield* eventually(() => proxy.open() === 0)
          assert.isAbove(meta?.cost.bytes ?? 0, proxy.exchanged(last))
          assert.isAtMost(meta?.cost.bytes ?? 0, proxy.exchanged())
          const once = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: nowhere, retryRules: { maxAttempts: 2 } }))
          )
          assert.deepStrictEqual([once._tag, proxy.exits().length], ["NavigationFailed", 6])
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "counts each attempt as a new request of its Site, and ends with the one before an attempt that gets no turn",
      () =>
        Effect.gen(function*() {
          // Ten minutes between two of a Site's requests leave the second no turn.
          const { fetcher, httpsSite, proxy } = yield* throughProxy(["breaking"], { ...unlimited, intervalMs: 600_000 })
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${httpsSite.origin}/article` })))
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : "", proxy.exits().length],
            ["NavigationFailed", "ERR_SSL_PROTOCOL_ERROR", 2]
          )
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "loads a page again on another exit when its TLS failed after the site read the request, unless the request's rules say otherwise",
      () =>
        Effect.gen(function*() {
          const { fetcher, proxy, refusingSite } = yield* throughProxy()
          const outcome = (error: { readonly _tag: string }) => [
            error._tag,
            error._tag === "NavigationFailed" && "reason" in error ? error.reason : "",
            refusingSite.requests(),
            proxy.exits().length
          ]
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${refusingSite.origin}/` })))
          assert.deepStrictEqual(outcome(error), ["NavigationFailed", "ERR_SSL_PROTOCOL_ERROR", 4, 4])
          const once = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: `${refusingSite.origin}/`, retryRules: { error: [] } }))
          )
          assert.deepStrictEqual(outcome(once), ["NavigationFailed", "ERR_SSL_PROTOCOL_ERROR", 5, 5])
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "takes a new exit as the request's rules say for a page that failed after a redirect",
      () =>
        Effect.gen(function*() {
          const { fetcher, httpsSite, proxy } = yield* throughProxy()
          const error = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: `${httpsSite.origin}/away`, retryRules: { maxAttempts: 2 } }))
          )
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : "", proxy.exits().length],
            ["NavigationFailed", "ERR_TUNNEL_CONNECTION_FAILED", 2]
          )
          assert.lengthOf(httpsSite.received.filter(({ line }) => line.startsWith("GET /away ")), 2)
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "diagnoses the page from a new Session when its exit breaks after the Session's check, and notes it",
      () =>
        Effect.gen(function*() {
          const { fetcher, httpsSite, proxy } = yield* throughProxy(["breaking"])
          const result = yield* fetcher.diagnose(
            yield* request({ url: `${httpsSite.origin}/article` }),
            yield* Schema.decodeUnknownEffect(DiagnosticOptions)({
              loadTimeoutMs: 5_000,
              networkIdleTimeoutMs: 0,
              assertionTimeoutMs: 0
            })
          )
          assert.deepStrictEqual(
            [result.status, result.error, result.session.exitCountry, proxy.exits()[1]],
            [200, undefined, "DE", credentials(`user-session-${result.session.id}`)]
          )
          assert.match(result.notes[0] ?? "", /^attempt 1 ended error after \d+ ms; the Retry Rules took new-exit$/)
        })
    )
  })
})
