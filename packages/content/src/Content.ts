// SPDX-License-Identifier: AGPL-3.0-only
import { htmlToMarkdown } from "@mdream/js"
import type { FetchData, Format, ResolvedMode } from "@xrio/contract"
import { Context, Effect, Layer, Semaphore } from "effect"
import { clean, removeNoscript, removeTitles, removeUnshown, unwrapNoscript } from "./Cleaning.ts"
import { UnreadableContent } from "./Errors.ts"
import { linksOf } from "./Links.ts"
import { type MainContent, mainContentOf, removedHeadingOf } from "./MainContent.ts"
import { metadataOf } from "./Metadata.ts"
import { baseOf, baseUrlOf, collapseWhiteSpace, isDocument, isWebUrl, parseDocument } from "./Parsing.ts"
import { readPdf, type UnreadablePdf } from "./Pdf.ts"
import { serialize } from "./Serializing.ts"
import { flattenShadowRoots } from "./ShadowRoots.ts"
import { type PageSignals, signalsOf } from "./Signals.ts"
import { textOf } from "./Text.ts"

export { UnreadableContent } from "./Errors.ts"
export { UnreadablePdf } from "./Pdf.ts"
export { isPdf, mayBePdf, readServed } from "./Served.ts"
export type { Served, ServedResponse } from "./Served.ts"
export { refreshDelayOf } from "./Signals.ts"
export type { PageSignals } from "./Signals.ts"

/**
 * A page's HTML, and the URL it was finally loaded from, which its relative
 * URLs resolve against. Read from a browser, the HTML is the document as the
 * browser built it, shadow roots included; read without one, it is what the
 * server sent, or for text such as JSON, the document a browser shows it in.
 */
export interface Source {
  readonly html: string
  readonly url: string
}

/** What to make of a page. */
export interface RenderOptions {
  /** The Formats to produce; nothing else is computed. */
  readonly formats: ReadonlyArray<Format>
  /** Markdown and text of the whole page instead of its main content. */
  readonly fullPage: boolean
  /**
   * The Mode that read the page. In `http` Mode no script ran, so the page
   * keeps what its `<noscript>` holds, as a browser with scripting off shows
   * it; in a browser Mode, scripts ran and `<noscript>` shows nothing.
   */
  readonly mode: ResolvedMode
}

/** A page in the requested Formats: the contract's FetchData without the URL. */
export type Rendered = Omit<FetchData, "url">

/**
 * Turns a page's HTML into Formats: Markdown and text of its main content or
 * of the whole page, cleaned HTML, the HTML it was given, its links and its
 * metadata. Also measures what a page shows, the signals its Verdict is
 * judged by, and reads a PDF's text as a page to render.
 */
export class Content extends Context.Service<Content, {
  readonly render: (source: Source, options: RenderOptions) => Effect.Effect<Rendered, UnreadableContent>
  /** Measures what the whole page shows, for judging its Verdict. */
  readonly inspect: (source: Source) => Effect.Effect<PageSignals, UnreadableContent>
  /**
   * The text of a PDF, given as its bytes, as an HTML document to render:
   * its headings, paragraphs and lists, in reading order, read from how its
   * text is laid out, with the title and the language it names. Text in
   * images is not read, so a PDF with no text of its own is a document with
   * an empty body. Fails with `UnreadablePdf` for a PDF that needs a
   * password to open, or that is too damaged or too large to read.
   */
  readonly readPdf: (body: Uint8Array) => Effect.Effect<string, UnreadablePdf | UnreadableContent>
}>()("xrio/content/Content") {}

// Pages larger than this are not searched for their main content: Readability
// takes about 0.3 seconds a megabyte, measured on a 2 MB page, and blocks the
// process meanwhile.
const largestPageForMainContent = 5 * 1024 * 1024

const unreadable = (error: unknown) =>
  new UnreadableContent({ reason: error instanceof Error ? error.message : String(error) })

/** Text that Markdown shows as written, not as formatting or links. */
const escapeMarkdown = (text: string): string => text.replace(/[\\`*_[\]<>]/g, "\\$&")

/**
 * The heading to put on top of the main content, or undefined when it shows
 * its own. When Readability took out a heading for repeating its title, that
 * heading goes back; otherwise the title goes on top of content without an
 * `<h1>`. `document` is the page before Readability changed it.
 */
const headingFor = (document: Document, main: MainContent): string | undefined => {
  if (main.title === undefined) return undefined
  const removed = removedHeadingOf(document, main.title)
  if (removed === undefined) return main.element.querySelector("h1") === null ? main.title : undefined
  const shown = [...main.element.querySelectorAll("h1, h2, h3, h4, h5, h6")]
    .some((heading) => collapseWhiteSpace(heading.textContent ?? "") === removed)
  return shown ? undefined : removed
}

/** `body` under `top`, a blank line apart, leaving out whichever is empty. */
const withHeading = (body: string, top: string | undefined): string =>
  [top, body].filter((part) => part !== undefined && part !== "").join("\n\n")

/**
 * Parses a page as a browser running scripts or not, as `scripting` says,
 * with its shadow roots put where a browser shows them.
 */
const parsePage = (html: string, options: { readonly scripting: boolean }): Document => {
  const parsed = parseDocument(html, options)
  // Shadow content moved into its host can form what no parser builds, such
  // as a table row outside any table, which the Markdown converter fails on;
  // parsed again, in the mode it was first read in, the page is one a browser
  // could have parsed.
  return flattenShadowRoots(parsed)
    ? parseDocument(serialize(parsed, { ...options, keepQuirksMode: true }), options)
    : parsed
}

/**
 * The main content of a cleaned page, found in `copy`, or undefined when there
 * is none to look for or none found. Each outcome is recorded on the span, and
 * a failure is logged, since Markdown and text then cover the whole page.
 */
const findMainContent = Effect.fn("Content.findMainContent")(function*(
  copy: Document,
  size: number,
  base: URL,
  scriptsRan: boolean
) {
  if (size > largestPageForMainContent) {
    yield* Effect.annotateCurrentSpan("content.mainContent", "tooLarge")
    return undefined
  }
  const found = yield* Effect.try({ try: () => mainContentOf(copy, base, { scriptsRan }), catch: unreadable }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Readability failed, so Markdown and text cover the whole page").pipe(
        Effect.annotateLogs({ reason: error.reason })
      )
    ),
    Effect.map((main) => ({ main, outcome: main === undefined ? "notFound" : "found" })),
    Effect.orElseSucceed(() => ({ main: undefined, outcome: "failed" }))
  )
  yield* Effect.annotateCurrentSpan("content.mainContent", found.outcome)
  return found.main
})

/** The page's URL, which must be an absolute http or https URL. */
const pageUrlOf = (source: Source): Effect.Effect<URL, UnreadableContent> => {
  const url = URL.parse(source.url)
  return url !== null && isWebUrl(url)
    ? Effect.succeed(url)
    : Effect.fail(new UnreadableContent({ reason: "the page's URL is not an absolute http or https URL" }))
}

/** The page's `<body>`. Not `document.body`: in linkedom it adds a `<body>` to a page of frames. */
const bodyOf = (document: Document): Element => document.querySelector("body") ?? document.documentElement

const render = Effect.fn("Content.render")(function*(source: Source, options: RenderOptions) {
  const wanted = new Set(options.formats)
  const rendered: { -readonly [Key in keyof Rendered]?: Rendered[Key] } = {}
  if (wanted.has("rawHtml")) rendered.rawHtml = source.html
  if (![...wanted].some((format) => format !== "rawHtml")) return rendered

  const pageUrl = yield* pageUrlOf(source)
  // In `http` Mode no script ran, so the page is parsed as a browser with
  // scripting off builds it.
  const scriptsRan = options.mode !== "http"
  const document = yield* Effect.try({
    try: () => parsePage(source.html, { scripting: scriptsRan }),
    catch: unreadable
  })
  const baseElement = baseOf(document, { scripting: scriptsRan })
  const base = baseUrlOf(baseElement, pageUrl)
  yield* Effect.try({ try: () => clean(document, base, baseElement), catch: unreadable })
  const wantsMarkdown = wanted.has("markdown")
  const wantsText = wanted.has("text")
  // Readability reads a copy taken while `<noscript>` is still there, so that
  // it can recover lazily loaded images from it.
  const copy = (wantsMarkdown || wantsText) && !options.fullPage
    ? yield* Effect.try({ try: () => document.cloneNode(true), catch: unreadable }).pipe(
      Effect.filterOrFail(isDocument, () => new UnreadableContent({ reason: "the page could not be copied" }))
    )
    : undefined
  yield* Effect.try({
    try: () => scriptsRan ? removeNoscript(document) : unwrapNoscript(document),
    catch: unreadable
  })
  const cleaned = serialize(document, { scripting: scriptsRan })
  if (wanted.has("html")) rendered.html = cleaned
  if (wanted.has("links")) rendered.links = yield* Effect.try({ try: () => linksOf(document, base), catch: unreadable })
  if (wanted.has("metadata")) {
    rendered.metadata = yield* Effect.try({ try: () => metadataOf(document, base), catch: unreadable })
  }
  if (!wantsMarkdown && !wantsText) return rendered
  yield* Effect.try({ try: () => removeTitles(document), catch: unreadable })

  if (copy === undefined) yield* Effect.annotateCurrentSpan("content.mainContent", "fullPage")
  const main = copy === undefined ? undefined : yield* findMainContent(copy, cleaned.length, base, scriptsRan)
  const element = main?.element ?? bodyOf(document)
  const heading = main === undefined ? undefined : headingFor(document, main)
  if (wantsMarkdown) {
    const markdown = yield* Effect.try({
      try: () => htmlToMarkdown(serialize(element, { scripting: scriptsRan })).trim(),
      catch: unreadable
    })
    rendered.markdown = withHeading(markdown, heading === undefined ? undefined : `# ${escapeMarkdown(heading)}`)
  }
  if (wantsText) {
    rendered.text = withHeading(yield* Effect.try({ try: () => textOf(element), catch: unreadable }), heading)
  }
  return rendered
})

// The signals need only what the page never shows taken out: its URLs stay
// as written, and nothing else is cleaned. `<noscript>` goes in every Mode,
// `http` included, where the Formats keep it. A page whose words are all in
// `<noscript>` often says only to turn JavaScript on, or is a site's refusal,
// so it is judged to show none rather than to be the site's own page.
const inspect = Effect.fn("Content.inspect")(function*(source: Source) {
  yield* pageUrlOf(source)
  return yield* Effect.try({
    try: () => {
      // With scripting, `<noscript>` keeps all it holds inside it, even in
      // `<head>`, so that removing it takes all of it, in every Mode.
      const document = parsePage(source.html, { scripting: true })
      removeUnshown(document)
      removeNoscript(document)
      return signalsOf(document)
    },
    catch: unreadable
  })
})

// How many PDFs are read at once, each in a worker of its own: Fetches run
// side by side, ten in a request of several URLs and more in a Batch, and
// each reader can take its heap's gigabyte and the buffers outside it. The
// others wait, within their requests' time.
const pdfsAtOnce = 2

/** The Content service, working in the calling process, but for PDFs, read in worker threads, two at a time. */
export const layer = Layer.effect(Content)(Effect.gen(function*() {
  const reading = yield* Semaphore.make(pdfsAtOnce)
  return Content.of({ inspect, readPdf: (body) => reading.withPermit(readPdf(body)), render })
}))
