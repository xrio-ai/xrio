// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Content } from "@xrio-ai/content"
import { Clock, Context, Duration, Effect, Fiber, FileSystem, Layer, Schema } from "effect"
import { existsSync } from "node:fs"
import { createServer } from "node:http"
import { createServer as createNetServer } from "node:net"
import { gzipSync } from "node:zlib"
import { Blocked, FailureMeta, FetchUrlsRequest, HttpUrl, InvalidRequest } from "xrio-contract"
import * as Cache from "../src/Cache.ts"
import * as Discovery from "../src/Discovery.ts"
import * as Fetcher from "../src/Fetcher.ts"
import * as Guard from "../src/Guard.ts"
import { Playbooks } from "../src/Playbook.ts"
import * as Politeness from "../src/Politeness.ts"
import * as RobotsTxts from "../src/RobotsTxts.ts"
import * as Site from "../src/Site.ts"
import * as Storage from "../src/Storage.ts"
import { makeBlockSite, page } from "./BlockSite.ts"
import { countingBodyReads, isXrioBrowserAt } from "./Browsers.ts"
import {
  assertSameHops,
  browserReadingThrough,
  engineLayer,
  executablePath,
  fetcherDiagnose,
  fetcherLayer,
  fetchPath,
  html,
  LocalSite,
  paragraph,
  report,
  reportMarkdown,
  request,
  savedTypes,
  shapeOf,
  site,
  unlimited,
  waitsOf,
  zipStart
} from "./Fetchers.ts"
import { eventually, listen, makeTextSite } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// The Fetcher's tests with a browser of http Mode, PDFs, and pages larger than
// a result or the browser holds. What they share with the other Fetcher files
// is in Fetchers.ts.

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

const reportText = [
  "Rivers of Europe",
  "The Danube rises in the Black Forest and flows east through ten countries, past Vienna and Budapest, before it reaches the Black Sea.",
  "Where they end",
  "The Danube reaches the Black Sea.\nThe Rhine reaches the North Sea.\n1. Find the river.\n2. Read its length."
].join("\n\n")

/** A port of 127.0.0.1 that nothing listens on: one taken, and given back. */
const closedPort = Effect.callback<number>((resume) => {
  const server = createNetServer()
  server.listen(0, "127.0.0.1", () => {
    const address = server.address()
    const port = typeof address === "object" && address !== null ? address.port : 0
    server.close(() => resume(Effect.succeed(port)))
  })
})

/** A judge's refusal of a redirect, as a caller's own error. */
class OutOfRules extends Schema.TaggedError<OutOfRules>()("OutOfRules", {
  target: Schema.String,
  meta: Schema.optionalKey(FailureMeta)
}) {
  withMeta(meta: FailureMeta) {
    return new OutOfRules({ target: this.target, meta })
  }
}

/** The `meta` a refusal carries, for a Fetch that a refused redirect ended. */
const metaOfRefusal = (error: { readonly _tag: string }) => error instanceof OutOfRules ? error.meta : undefined

// A caller's own error for a page the Fetch was served and refuses to read, with what its `InvalidRequest` says.
class Unparsed extends Schema.TaggedError<Unparsed>()("Unparsed", {
  message: Schema.String,
  reason: Schema.String,
  meta: Schema.optionalKey(InvalidRequest.fields.meta)
}) {}

// The caller's own error made of a page's refusal, as `RefusedPageOptions.pageRefused` makes it.
const unparsed = ({ error, reason }: Fetcher.PageRefusal) =>
  new Unparsed({ message: error.message, reason, ...(error.meta === undefined ? {} : { meta: error.meta }) })

// The page of `/held-article`, as the server sends it: its stylesheet, image
// and script, and the browser's own favicon, are asked for only if it renders.
const heldArticle = page(
  `<article><h1>Rivers of Europe</h1><p>${paragraph}</p><img src="/held-image.png"><script src="/held-script.js"></script></article>`,
  "<title>Rivers</title><link rel=\"stylesheet\" href=\"/held-style.css\">"
)

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), { excludeTestServices: true })(
    "and a working echo endpoint",
    (it) => {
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

      it.effect("reads a PDF, an image, a drawing or a text a redirect led to as the document it is, whatever its address's query names", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          // A short PDF that leads nowhere, at an address whose parameter's name names a check for bots.
          for (const mode of ["http", "headless"] as const) {
            const { data, meta } = yield* fetchPath("/to-report-named", { mode, formats: ["markdown"] })
            assert.deepStrictEqual([data.url, meta.verdict, data.markdown], [
              `${origin}/report.pdf?bot_check=1`,
              "ok",
              reportMarkdown
            ], mode)
          }
          // An image so named, no page, as any image is.
          const error = yield* Effect.flip(fetchPath("/to-image-named", { mode: "http" }))
          assert.strictEqual(error._tag, "InvalidRequest")
          assert.include(error.message, "is image/png, not a page")
          // A badge drawn as SVG, held in http Mode, and a short text, read in both Modes and by a diagnostic attempt.
          const badge = yield* fetchPath("/to-badge-named", { mode: "http", formats: ["text"] })
          assert.deepStrictEqual([badge.data.url, badge.meta.verdict], [`${origin}/badge.svg?bot_check=1`, "ok"])
          for (const mode of ["http", "headless"] as const) {
            const text = yield* fetchPath("/to-text-named", { mode, formats: ["text"] })
            assert.deepStrictEqual([text.data.url, text.meta.verdict], [`${origin}/report.txt?bot_check=1`, "ok"], mode)
          }
          const diagnosed = yield* fetcherDiagnose(`${origin}/to-text-named`)
          assert.strictEqual(diagnosed.verdict, "ok")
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

      // The relay that counts what the Engine reads is a POSIX script, which Windows does not run.
      it.effect.skipIf(process.platform === "win32")(
        "stops reading a file to download in http Mode at its first bytes, at once, however long or slow",
        () =>
          Effect.gen(function*() {
            // A zip of 64 MiB, within the body's bound, written as fast as the connection takes it, with and without
            // its Content-Length, and without a type, so that its first kilobyte tells what it is; a typed one
            // whose first 500 bytes come at once and the rest after the page's time; a typed one whose headers
            // come and then nothing; and an SVG attachment whose headers come and then nothing. Its type alone
            // tells each of the two typed zips, and its disposition the SVG.
            const size = 64 * 1024 * 1024
            const written = new Map<string, number>()
            const server = createServer((incoming, response) => {
              const path = incoming.url ?? ""
              if (path === "/headers-only.zip" || path === "/attached.svg") {
                // Its headers, and then nothing: its type, or its disposition, alone tells.
                response.writeHead(
                  200,
                  path === "/attached.svg"
                    ? { "content-type": "image/svg+xml", "content-disposition": "attachment; filename=a.svg" }
                    : { "content-type": "application/zip" }
                )
                response.flushHeaders()
                return
              }
              if (path === "/slow.zip") {
                response.writeHead(200, { "content-type": "application/zip" })
                response.write(zipStart.subarray(0, 500))
                setTimeout(() => response.end(Buffer.alloc(1024)), 60_000)
                return
              }
              if (path !== "/long.zip" && path !== "/long-sized.zip" && path !== "/long-untyped.zip") {
                response.writeHead(404).end()
                return
              }
              response.writeHead(200, {
                ...(path === "/long-untyped.zip" ? {} : { "content-type": "application/zip" }),
                ...(path === "/long-sized.zip" ? { "content-length": size } : {})
              })
              const socket = incoming.socket
              response.on("close", () => written.set(path, socket.bytesWritten))
              const piece = Buffer.alloc(64 * 1024)
              let sent = 0
              const more = (): void => {
                while (sent < size && !response.destroyed) {
                  sent += piece.length
                  const chunk = sent === piece.length
                    ? Buffer.concat([zipStart, piece.subarray(zipStart.length)])
                    : piece
                  if (sent >= size) {
                    response.end(chunk)
                    return
                  }
                  if (!response.write(chunk)) {
                    response.once("drain", more)
                    return
                  }
                }
              }
              more()
            })
            const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
            // An Engine of its own, whose browser counts the bodies' streams and bytes the Engine asks it for.
            const browser = yield* countingBodyReads(executablePath ?? "")
            const engine = yield* Layer.build(
              engineLayer({ echoEndpoint: `${(yield* site).origin}/trace`, browser: browser.path })
            )
            const fetcher = Context.get(engine, Fetcher.Fetcher)
            // The streams the Engine opened and the bytes it read of each Fetch's body.
            const read = new Map<string, { readonly streams: number; readonly bytes: number }>()
            for (
              const path of [
                "/long.zip",
                "/long-sized.zip",
                "/long-untyped.zip",
                "/slow.zip",
                "/headers-only.zip",
                "/attached.svg"
              ]
            ) {
              const started = yield* Clock.currentTimeMillis
              const before = yield* browser.bodyReads
              const error = yield* Effect.flip(
                fetcher.fetch(yield* request({ url: `${origin}${path}`, mode: "http", timeoutMs: 30_000 * timeScale }))
              )
              const after = yield* browser.bodyReads
              read.set(path, { streams: after.streams - before.streams, bytes: after.bytes - before.bytes })
              assert.deepStrictEqual([error._tag, error.message], [
                "InvalidRequest",
                `${origin}${path} is a file to download, ${
                  path === "/attached.svg" ? "image/svg+xml" : "application/zip"
                }; Xrio fetches pages`
              ], path)
              assert.isBelow((yield* Clock.currentTimeMillis) - started, 10_000 * timeScale, path)
            }
            // What the Engine read of each: nothing of those whose headers tell, no stream asked for, so not the
            // slow zip's first 500 bytes either; and of the untyped zip exactly its first kilobyte, Chrome's window
            // for sniffing, which tells what it is.
            assert.deepStrictEqual(Object.fromEntries(read), {
              "/long.zip": { streams: 0, bytes: 0 },
              "/long-sized.zip": { streams: 0, bytes: 0 },
              "/long-untyped.zip": { streams: 1, bytes: 1024 },
              "/slow.zip": { streams: 0, bytes: 0 },
              "/headers-only.zip": { streams: 0, bytes: 0 },
              "/attached.svg": { streams: 0, bytes: 0 }
            })
            // What the origin wrote or queued of each long one before the connection closed: what the sockets'
            // buffers on both sides of the Relay and the browser's took while the Engine decided. They cap it, at
            // about 22 MB with Linux's defaults however long the Engine takes, not the whole file.
            for (const path of ["/long.zip", "/long-sized.zip", "/long-untyped.zip"]) {
              yield* eventually(() => written.has(path), "5 seconds")
              assert.isBelow(written.get(path) ?? Infinity, size, path)
            }
          })
      )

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
          const { data: { pages } } = yield* fetcher.fetchUrls(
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
              const { data: { pages } } = yield* fetcher.fetchUrls(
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

      it.effect("judges each redirect before the browser follows it, and a refused one's target gets no request", () =>
        Effect.gen(function*() {
          const target = yield* makeTextSite({ "/out": html(200, page("<p>Out of the rules</p>")) })
          const redirecting = yield* makeTextSite({
            "/first": { status: 301, body: "", headers: { location: "/second?step=2" } },
            "/second?step=2": { status: 302, body: "", headers: { location: `${target.origin}/out` } },
            // Gone to by the page itself, as it loads, whose redirect is judged as a navigation's is.
            "/goes-on": html(200, page("<p>Going on</p><script>location.assign('/first')</script>"))
          })
          const fetcher = yield* Fetcher.Fetcher
          for (const [mode, path] of [["http", "/first"], ["headless", "/first"], ["headless", "/goes-on"]] as const) {
            const judged: Array<string> = []
            const error = yield* Effect.flip(
              fetcher.fetch(yield* request({ url: `${redirecting.origin}${path}`, mode }), {
                judgeRedirect: (url) =>
                  Effect.suspend(() => {
                    judged.push(url)
                    return url.endsWith("/out") ? Effect.fail(new OutOfRules({ target: url })) : Effect.void
                  })
              })
            )
            assert.deepInclude(error, { _tag: "OutOfRules", target: `${target.origin}/out` }, `${mode} ${path}`)
            // How the Fetch ran until the refusal: its one attempt, in its Mode, and what its Session used.
            const meta = metaOfRefusal(error)
            assert.deepStrictEqual([meta?.mode, meta?.attempts], [mode, 1], `${mode} ${path}`)
            assert.isAbove(meta?.cost.bytes ?? 0, 0, `${mode} ${path}`)
            assert.deepStrictEqual(
              judged,
              [`${redirecting.origin}/second?step=2`, `${target.origin}/out`],
              `${mode} ${path}`
            )
          }
          // The job queue's Fetch judges the same.
          const held = yield* Effect.flip(
            fetcher.fetchUnlessHeld(yield* request({ url: `${redirecting.origin}/first`, mode: "http" }), {
              maxSiteWaitMs: 1_000,
              judgeRedirect: (url) => url.endsWith("/out") ? Effect.fail(new OutOfRules({ target: url })) : Effect.void
            })
          )
          assert.deepInclude(held, { _tag: "OutOfRules", target: `${target.origin}/out` })
          assert.deepStrictEqual([metaOfRefusal(held)?.mode, metaOfRefusal(held)?.attempts], ["http", 1])
          // Long enough for a request the browser would have sent to arrive.
          yield* Effect.sleep("1 second")
          assert.isEmpty(target.received)
          // The same redirects, judged to be followed, reach the page they lead to.
          for (const mode of ["http", "headless"] as const) {
            const fetched = yield* fetcher.fetch(yield* request({ url: `${redirecting.origin}/first`, mode }), {
              judgeRedirect: () => Effect.void
            })
            assert.deepStrictEqual([fetched.data.url, fetched.meta.status], [`${target.origin}/out`, 200], mode)
          }
          // One request for the page in each Mode; a page that renders also asks for what it shows, as its icon.
          assert.lengthOf(target.received.filter(({ line }) => line === "GET /out HTTP/1.1"), 2)
        }))

      it.effect("follows no redirect to a URL other than http or https, or with a user name, when it judges redirects", () =>
        Effect.gen(function*() {
          const target = yield* makeTextSite({ "/out": html(200, page("<p>Out</p>")) })
          const redirecting = yield* makeTextSite({
            "/mail": { status: 302, body: "", headers: { location: "mailto:rivers@example.com" } },
            "/broken": { status: 302, body: "", headers: { location: "http://[broken" } },
            "/credentials": {
              status: 302,
              body: "",
              headers: { location: target.origin.replace("http://", "http://reader:secret@") + "/out" }
            }
          })
          const fetcher = yield* Fetcher.Fetcher
          const cases = [
            ["/mail", "ERR_UNSAFE_REDIRECT"],
            ["/broken", "ERR_INVALID_REDIRECT"],
            ["/credentials", "ERR_UNSAFE_REDIRECT"]
          ] as const
          for (const mode of ["http", "headless"] as const) {
            for (const [path, reason] of cases) {
              const judged: Array<string> = []
              const error = yield* Effect.flip(
                fetcher.fetch(yield* request({ url: `${redirecting.origin}${path}`, mode }), {
                  judgeRedirect: (url) => Effect.sync(() => void judged.push(url))
                })
              )
              assert.deepInclude(error, { _tag: "NavigationFailed", reason }, `${mode} ${path}`)
              assert.isEmpty(judged, `${mode} ${path}`)
            }
          }
          // Long enough for a request the browser would have sent to arrive.
          yield* Effect.sleep("1 second")
          assert.isEmpty(target.received)
        }))

      it.effect("still cuts short a page whose redirect its judge let through, when the target gives no first answer", () =>
        Effect.gen(function*() {
          // Takes each request and never answers it.
          const silent = `http://127.0.0.1:${yield* listen(createServer(() => {}), new Set())}`
          const { origin } = yield* makeTextSite({
            "/to-silence": { status: 302, body: "", headers: { location: `${silent}/silent` } }
          })
          const fetcher = yield* Fetcher.Fetcher
          for (const mode of ["http", "headless"] as const) {
            let judged = 0
            const error = yield* Effect.flip(fetcher.fetch(
              yield* request({
                url: `${origin}/to-silence`,
                mode,
                timeoutMs: 12_000 * timeScale,
                retryRules: { timeout: ["new-session"] }
              }),
              { judgeRedirect: () => Effect.sync(() => void judged++) }
            ))
            // The first attempt was cut short at half its time and another followed, which met the redirect again.
            assert.strictEqual(error._tag, "Timeout", mode)
            assert.isAtLeast(judged, 2, mode)
          }
        }))

      it.effect("waits for a judge past the share of its time a page waits for a first answer, the Site having answered", () =>
        Effect.gen(function*() {
          const { origin } = yield* makeTextSite({
            "/judged-slowly": { status: 302, body: "", headers: { location: "/judged" } },
            "/judged": html(200, page("<p>Judged</p>"))
          })
          const fetcher = yield* Fetcher.Fetcher
          for (const mode of ["http", "headless"] as const) {
            let judged = 0
            // A timeout the rules act on, so that the page waits for its first answer for half its time alone.
            const fetched = yield* fetcher.fetch(
              yield* request({
                url: `${origin}/judged-slowly`,
                mode,
                timeoutMs: 12_000 * timeScale,
                retryRules: { timeout: ["new-session"] }
              }),
              {
                judgeRedirect: () =>
                  Effect.andThen(Effect.sync(() => judged++), Effect.sleep(Duration.millis(7_000 * timeScale)))
              }
            )
            assert.deepStrictEqual(
              [fetched.data.url, fetched.meta.attempts, judged],
              [`${origin}/judged`, 1, 1],
              mode
            )
          }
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
              // No Linux machine presents macOS, and Linux is no other machine's own.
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
    fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: { ...unlimited, maxInFlight: 1 } }),
    { excludeTestServices: true }
  )("and one request of a Site in flight at a time", (it) => {
    it.effect("judges a redirect by a robots.txt of its Site, read while the page keeps the Site's one place", () =>
      Effect.gen(function*() {
        // Two origins of one Site, 127.0.0.1: the redirect's target's robots.txt is one of the Site's requests.
        const target = yield* makeTextSite({
          "/robots.txt": { status: 200, body: "User-agent: *\nDisallow: /private\n" },
          "/out": html(200, page("<p>Allowed</p>")),
          "/private": html(200, page("<p>Disallowed</p>"))
        })
        const redirecting = yield* makeTextSite({
          "/to-out": { status: 302, body: "", headers: { location: `${target.origin}/out` } },
          "/to-private": { status: 302, body: "", headers: { location: `${target.origin}/private` } }
        })
        const fetcher = yield* Fetcher.Fetcher
        const robots = yield* RobotsTxts.make(fetcher)
        const start = HttpUrl.make(`${redirecting.origin}/to-out`)
        const discovery = Discovery.make(yield* Discovery.rulesOf(start), robots)
        // A robots.txt that cannot be read fails the test, so that it is never taken for one that disallows.
        const judgeRedirect = (url: HttpUrl) =>
          Effect.flatMap(
            Effect.orDie(discovery.judge(url, 1)),
            (judgment) => judgment === "Load" ? Effect.void : Effect.fail(new OutOfRules({ target: url }))
          )
        for (const mode of ["http", "headless"] as const) {
          const fetched = yield* fetcher.fetch(yield* request({ url: start, mode, timeoutMs: 20_000 * timeScale }), {
            judgeRedirect
          })
          assert.strictEqual(fetched.data.url, `${target.origin}/out`, mode)
          const error = yield* Effect.flip(
            fetcher.fetch(
              yield* request({ url: `${redirecting.origin}/to-private`, mode, timeoutMs: 20_000 * timeScale }),
              {
                judgeRedirect
              }
            )
          )
          assert.deepInclude(error, { _tag: "OutOfRules", target: `${target.origin}/private` }, mode)
        }
        yield* Effect.sleep("1 second")
        const lines = target.received.map(({ line }) => line)
        assert.notInclude(lines, "GET /private HTTP/1.1")
        assert.deepStrictEqual(lines.filter((line) => line.startsWith("GET /robots.txt ")).length, 1)
      }))

    it.effect("keeps its place while a redirect that a newer navigation replaced is judged and refused", () =>
      Effect.gen(function*() {
        // How many of the Site's requests that the test follows are in flight at the server, and the most at once.
        let inFlight = 0
        let most = 0
        let nextAsked = false
        const followed = new Set(["/next", "/after"])
        const server = createServer((incoming, response) => {
          const path = incoming.url ?? ""
          if (followed.has(path)) {
            inFlight++
            most = Math.max(most, inFlight)
            response.on("close", () => void inFlight--)
          }
          const send = (status: number, body: string, headers: Record<string, string> = {}) =>
            response.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }).end(body)
          if (path === "/start") {
            // Goes to a redirect, which its judge holds, and then, while it is still judged, on to `/next`.
            return send(
              200,
              page(
                `<p>Start</p><script>addEventListener('load', () => { location.assign('/away'); setTimeout(() => location.assign('/next'), ${
                  3_000 * timeScale
                }) })</script>`
              )
            )
          }
          if (path === "/away") return send(302, "", { location: "/out" })
          if (path === "/next") {
            nextAsked = true
            // Long enough for a request of the Site asked meanwhile to arrive, had it the place.
            return void setTimeout(() => send(200, page("<p>Next</p>")), 1_500 * timeScale)
          }
          if (path === "/after") {
            // Answered only once `/next` has been asked for, and then after as long, so that the two overlap had
            // `/after` come while the page was judged; or after 20 s should `/next` never come, as when the test
            // fails otherwise. Its pending timer goes with its connection, so that none outlives the test.
            const givesUpAt = Date.now() + 20_000 * timeScale
            let pending: ReturnType<typeof setTimeout> | undefined
            const answer = (): void => {
              pending = nextAsked || Date.now() >= givesUpAt
                ? setTimeout(() => send(200, page("<p>After</p>")), 1_500 * timeScale)
                : setTimeout(answer, 50)
            }
            response.on("close", () => clearTimeout(pending))
            return answer()
          }
          return send(404, "")
        })
        const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
        const fetcher = yield* Fetcher.Fetcher
        const scope = yield* Effect.scope
        const timeoutMs = 30_000 * timeScale
        const fetchOf = (path: string) =>
          Effect.flatMap(request({ url: `${origin}${path}`, mode: "http", timeoutMs }), (asked) => fetcher.fetch(asked))
        let after: Fiber.Fiber<unknown, unknown> | undefined
        const fetched = yield* fetcher.fetch(yield* request({ url: `${origin}/start`, mode: "headless", timeoutMs }), {
          judgeRedirect: (url) =>
            Effect.gen(function*() {
              // A request of the Site asked while the redirect is judged.
              after = yield* Effect.forkIn(fetchOf("/after"), scope)
              // The page goes on to `/next` meanwhile, which replaces the redirect's navigation.
              yield* Effect.orDie(eventually(() => nextAsked, Duration.seconds(20 * timeScale)))
              return yield* new OutOfRules({ target: url })
            })
        })
        assert.strictEqual(fetched.data.url, `${origin}/next`)
        assert.isDefined(after)
        if (after !== undefined) yield* Fiber.join(after)
        // `/after` waited for the page's end, which kept the Site's one place while its redirect was judged.
        assert.strictEqual(most, 1)
      }))
  })

  layer(
    fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), {
      siteLimits: { ...unlimited, backoffMs: 60_000, maxBackoffMs: 60_000 }
    }),
    { excludeTestServices: true }
  )("and Sites that one error holds for a minute", (it) => {
    it.effect("takes a redirect it refuses as its Site's answer, not as no answer, which would hold the Site", () =>
      Effect.gen(function*() {
        const { origin } = yield* makeTextSite({
          "/away": { status: 302, body: "", headers: { location: "/out" } },
          "/stay": html(200, page("<p>Stayed</p>"))
        })
        const fetcher = yield* Fetcher.Fetcher
        // In a browser Mode, the browser may end the navigation for the failed redirect before the page's
        // reader stops on it: a few rounds, so that either order is met.
        for (const mode of ["http", "headless", "headless", "headless", "headless"] as const) {
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${origin}/away`, mode }), {
            judgeRedirect: (target) => Effect.fail(new OutOfRules({ target }))
          }))
          assert.strictEqual(error._tag, "OutOfRules", mode)
          // A hold would keep this page past its time.
          const fetched = yield* fetcher.fetch(yield* request({ url: `${origin}/stay`, mode, timeoutMs: 10_000 }))
          assert.strictEqual(fetched.meta.status, 200, mode)
        }
      }))

    // Last in this Engine, whose Site it leaves held.
    it.effect("counts a network failure in headless Mode after a redirect its judge let through as no answer, as without a judge", () =>
      Effect.gen(function*() {
        const closed = yield* closedPort
        const { origin } = yield* makeTextSite({
          "/to-closed": { status: 302, body: "", headers: { location: `http://127.0.0.1:${closed}/gone` } },
          "/stay": html(200, page("<p>Stayed</p>"))
        })
        const fetcher = yield* Fetcher.Fetcher
        yield* Effect.flip(fetcher.fetch(
          yield* request({ url: `${origin}/to-closed`, mode: "headless", retryRules: { maxAttempts: 1 } }),
          { judgeRedirect: () => Effect.void }
        ))
        // The failure holds the Site for a minute: a page of it now has no turn in its time.
        const held = yield* Effect.flip(
          fetcher.fetch(yield* request({ url: `${origin}/stay`, mode: "headless", timeoutMs: 5_000 }))
        )
        assert.strictEqual(held._tag, "Timeout")
      }))
  })

  layer(NodeServices.layer, { excludeTestServices: true })("and a browser slow to answer a failing", (it) => {
    it.effect(
      "ends with the judge's refusal of a redirect whose failing the browser has not answered when the time runs out",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const pages = yield* makeTextSite({
            // Goes to a redirect once loaded, whose judging the attempt waits on past the page's time for loading.
            "/goes-away": html(
              200,
              page("<p>Going away</p><script>addEventListener('load', () => location.assign('/away'))</script>")
            ),
            "/away": { status: 302, body: "", headers: { location: "/out" } },
            "/out": html(200, page("<p>Out</p>"))
          })
          const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
          const marker = `${directory}/marker`
          const timeoutMs = 16_000 * timeScale
          // The failing of the refused redirect, and every command after it, are passed to the browser only once the
          // Fetch's time has run out, so that none is answered by then.
          const wrapper = yield* browserReadingThrough(directory, [
            "my $held = 0;",
            "while (my $message = <STDIN>) {",
            String.raw`  if (!$held && $message =~ /"method":"Fetch\.failRequest"/) {`,
            "    $held = 1;",
            "    mark(\"$ARGV[0].failing\");",
            `    sleep ${14 * timeScale};`,
            "  }",
            "  print $message;",
            "}"
          ], marker)
          const fetcher = Context.get(
            yield* Layer.build(engineLayer({ browser: wrapper, echoEndpoint: `${origin}/trace` })),
            Fetcher.Fetcher
          )
          const startedAt = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${pages.origin}/goes-away`,
              mode: "headless",
              timeoutMs,
              // Its time kept for drawing ends the page's time for loading 6.4 s after the Fetch's start.
              screenshot: { area: "page" },
              retryRules: { maxAttempts: 1 }
            }),
            {
              // Refused once the page's time for loading has ended, which reads a refusal still being failed as
              // stopped, so that the refusal is still being failed when the Fetch's own time runs out.
              judgeRedirect: (url) =>
                Effect.gen(function*() {
                  const loadingEnded = startedAt + 8_000 * timeScale
                  yield* Effect.sleep(Duration.millis(Math.max(0, loadingEnded - (yield* Clock.currentTimeMillis))))
                  return yield* new OutOfRules({ target: url })
                })
            }
          ))
          assert.deepInclude(error, { _tag: "OutOfRules", target: `${pages.origin}/out` })
          assert.isTrue(existsSync(`${marker}.failing`))
          assert.isEmpty(pages.received.filter(({ line }) => line.startsWith("GET /out ")))
        }),
      { timeout: 120_000 }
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

    it.effect(
      "ends each page it was served and refuses to read with its caller's own error, and keeps InvalidRequest for a request at fault",
      () =>
        Effect.gen(function*() {
          const { origin, received } = yield* site
          const fetcher = Context.get(
            yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace` })),
            Fetcher.Fetcher
          )
          const loads = () => received.filter(({ line }) => line.startsWith("GET /deep ")).length
          const before = loads()
          // The page nested too deep, and the refusals met where a page is held and read from its body, as in http
          // Mode: text whose document is longer than the HTML Xrio parses, a response that is no page, and a file to
          // download told by its body. Each is made from the `InvalidRequest` the Fetch ends with without the
          // caller's error, its `meta` included, and all are fetched before any is judged.
          const refused: Array<ReadonlyArray<unknown>> = []
          for (
            const [path, format] of [
              ["/deep", "rawHtml"],
              ["/long", "text"],
              ["/long-text", "rawHtml"],
              ["/held-image", "rawHtml"],
              ["/data.csv", "rawHtml"]
            ] as const
          ) {
            const asked = yield* request({ url: `${origin}${path}`, mode: "http", formats: [format] })
            const error = yield* Effect.flip(fetcher.fetch(asked, { pageRefused: unparsed }))
            refused.push([
              path,
              error._tag,
              ...(error._tag === "Unparsed" ? [error.reason, error.meta?.attempts] : [error.message])
            ])
          }
          const most = (33_554_432).toLocaleString("en-US")
          assert.deepStrictEqual(refused, [
            [
              "/deep",
              "Unparsed",
              "it holds more than 4,096 elements open inside one another, more than Xrio parses",
              1
            ],
            ["/long", "Unparsed", `its HTML is longer than one result holds (${most} characters)`, 1],
            [
              "/long-text",
              "Unparsed",
              `it is text whose document, as a browser shows it, is longer than the HTML Xrio parses (${most} characters,`
              + " in which & takes five and < and > four)",
              1
            ],
            ["/held-image", "Unparsed", "it is image/png, not a page", 1],
            ["/data.csv", "Unparsed", "it is a file to download, text/csv", 1]
          ])
          assert.strictEqual(loads(), before + 1)
          // Without the caller's error, `InvalidRequest`, with the `meta` of its one attempt.
          const deep = yield* request({ url: `${origin}/deep`, mode: "http", formats: ["rawHtml"] })
          const invalid = yield* Effect.flip(fetcher.fetch(deep))
          assert.strictEqual(invalid._tag, "InvalidRequest")
          if (invalid._tag === "InvalidRequest") assert.strictEqual(invalid.meta?.attempts, 1)
          assert.strictEqual(loads(), before + 2)
          // A request at fault keeps its `InvalidRequest`, though the caller gives its own error for a page.
          const atFault = yield* request({ url: `${origin}/deep`, mode: "http", httpInAuto: true })
          assert.strictEqual(
            (yield* Effect.flip(fetcher.fetch(atFault, { pageRefused: unparsed })))._tag,
            "InvalidRequest"
          )
          assert.strictEqual(loads(), before + 2)
        })
    )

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
    "and a page that takes more memory to read than a Content worker has",
    (it) => {
      it.effect("ends it with its caller's own error when the caller gives one, and with InvalidRequest otherwise", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace` }))
          const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
          // The Engine's own Fetcher, built over the Engine's Session Pool and Playbooks, but for a Content of one
          // worker with 64 MB of heap, which the Engine does not let its settings make: the page runs it out.
          const fetcher = Context.get(
            yield* Layer.build(
              Fetcher.layer().pipe(
                Layer.provide(Layer.mergeAll(
                  Content.layerWorkers({ size: 1, heapMb: 64, smallPage: 0 }),
                  Guard.layer({ allow: ["127.0.0.1", "localhost"] }),
                  Cache.layer(directory).pipe(Layer.provide(Storage.layer(directory))),
                  Politeness.layer(unlimited),
                  Layer.succeedContext(engine)
                ))
              )
            ),
            Fetcher.Fetcher
          )
          const tides = yield* request({ url: `${origin}/tides`, mode: "http", formats: ["markdown"], maxAgeMs: 0 })
          const own = yield* Effect.flip(fetcher.fetch(tides, { pageRefused: unparsed }))
          assert.strictEqual(own._tag, "Unparsed")
          if (own._tag === "Unparsed") {
            assert.deepStrictEqual([own.reason, own.meta?.attempts], [
              "it takes more memory to read than a Content worker has",
              1
            ])
          }
          const invalid = yield* Effect.flip(fetcher.fetch(tides))
          assert.deepStrictEqual([invalid._tag, invalid.message], [
            "InvalidRequest",
            "The page takes more memory to read than a Content worker has, so no Format of it can be made"
          ])
        }))
    }
  )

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
          case "/zip-sized":
            // An archive past the bound by its Content-Length, whose type tells a file to download.
            return send({ "content-type": "application/zip", "content-length": archive.length }, archive)
          case "/untyped-zip-sized":
            // An archive without a type, past the bound by its Content-Length: its headers do not tell a file to
            // download, so it is refused by its length, none of it read.
            return send({ "content-length": archive.length }, archive)
          case "/image-sized":
            // An image past the bound by its Content-Length: no page, read as before.
            return send(
              { "content-type": "image/png", "content-length": archive.length + 8 },
              Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), archive])
            )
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

    it.effect("tells a file to download past it in http Mode from its headers, and refuses any other by its length at once", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const origin = yield* largeSite
        const outcomes: ReadonlyArray<readonly [string, string]> = [
          ["/zip-sized", "is a file to download, application/zip; Xrio fetches pages"],
          ["/octet-sized", "sent a body larger than 1 MiB, the most the Engine reads of one response"],
          ["/untyped-zip-sized", "sent a body larger than 1 MiB, the most the Engine reads of one response"],
          ["/image-sized", "sent a body larger than 1 MiB, the most the Engine reads of one response"]
        ]
        for (const [path, message] of outcomes) {
          const started = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: `${origin}${path}`, mode: "http", timeoutMs: 30_000 * timeScale }))
          )
          assert.deepStrictEqual([error._tag, error.message], ["InvalidRequest", `${origin}${path} ${message}`], path)
          // Each at once, none of its body read: the zip's headers tell a file to download, and the others'
          // leave it to bytes that would only tell which of two refusals it is.
          assert.isBelow((yield* Clock.currentTimeMillis) - started, 10_000 * timeScale, path)
        }
      }))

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
     * link to the PDF, once at an address whose query names a check for bots,
     * as a link of the site's own may.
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
      const links = Buffer.from(
        page(
          "<h1>Reports</h1><a id=\"long\" href=\"/long.pdf\">The long report</a>" +
            "<a id=\"named\" href=\"/long.pdf?bot_check=1\">The report on checks</a>"
        )
      )
      // A page that goes on to the PDF itself, two seconds after it loaded.
      const goesOn = Buffer.from(
        page("<p>Leaving</p><script>setTimeout(() => location.assign('/long.pdf'), 2000)</script>")
      )
      const server = createServer((incoming, response) => {
        const [status, headers, body] = incoming.url === "/long.pdf" || incoming.url === "/long.pdf?bot_check=1"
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
          // At an address whose query names a check for bots, which the click led to, not the site: the report.
          const named = yield* fetchClicking([{ type: "click", selector: "#named" }])
          assert.deepStrictEqual([named.data.url, named.meta.verdict, named.data.markdown], [
            `${origin}/long.pdf?bot_check=1`,
            "ok",
            reportMarkdown
          ])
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
})
