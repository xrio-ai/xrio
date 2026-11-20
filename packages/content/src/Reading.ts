// SPDX-License-Identifier: AGPL-3.0-only
import { htmlToMarkdown } from "@mdream/js"
import { FetchData, Format, ResolvedMode } from "@xrio/contract"
import { Effect, Schema, Struct } from "effect"
import { clean, removeNoscript, removeTitles, unwrapNoscript } from "./Cleaning.ts"
import { UnreadableContent } from "./Errors.ts"
import { linksOf } from "./Links.ts"
import { type MainContent, mainContentOf, removedHeadingOf } from "./MainContent.ts"
import { metadataOf } from "./Metadata.ts"
import { baseOf, baseUrlOf, collapseWhiteSpace, isDocument, isWebUrl, madeNoscript, parseDocument } from "./Parsing.ts"
import { serialize } from "./Serializing.ts"
import { flattenShadowRoots } from "./ShadowRoots.ts"
import { type PageSignals, signalsOf } from "./Signals.ts"
import { textOf } from "./Text.ts"

/**
 * A page's HTML, and the URL it was finally loaded from, which its relative
 * URLs resolve against. Read from a browser, the HTML is the document as the
 * browser built it, shadow roots included; read without one, it is what the
 * server sent, or for text such as JSON, the document a browser shows it in.
 */
export const Source = Schema.Struct({ html: Schema.String, url: Schema.String })
export type Source = typeof Source.Type

/** Which Formats to make of a page, and of how much of it. */
export const FormatOptions = Schema.Struct({
  /** The Formats to produce; nothing else is computed. */
  formats: Schema.Array(Format),
  /** Markdown and text of the whole page instead of its main content. */
  fullPage: Schema.Boolean
})
export type FormatOptions = typeof FormatOptions.Type

/** What to make of a page. */
export const RenderOptions = Schema.Struct({
  ...FormatOptions.fields,
  /**
   * The Mode that read the page. In `http` Mode no script ran, so the page
   * keeps what its `<noscript>` holds, as a browser with scripting off shows
   * it; in a browser Mode, scripts ran and `<noscript>` shows nothing.
   */
  mode: ResolvedMode
})
export type RenderOptions = typeof RenderOptions.Type

/** A page in the requested Formats: the contract's FetchData without the URL. */
export const Rendered = FetchData.mapFields(Struct.omit(["url"]))
export type Rendered = typeof Rendered.Type

/**
 * How Markdown and text found what to cover: the whole page as asked
 * (`fullPage`), or its main content, which was `found`, `notFound`, not looked
 * for in a page too large to search (`tooLarge`), or `failed`, the reason
 * given, so that they cover the whole page.
 */
export const MainContentOutcome = Schema.Union([
  Schema.TaggedStruct("Outcome", { outcome: Schema.Literals(["fullPage", "tooLarge", "found", "notFound"]) }),
  Schema.TaggedStruct("Failed", { reason: Schema.String })
])
export type MainContentOutcome = typeof MainContentOutcome.Type

/**
 * A page rendered, whether the render parsed it itself, rather than taking
 * the parse its inspection kept, and how its main content was found when
 * Markdown or text was asked for, for the caller to record: reading may run
 * in a worker, whose own traces and logs reach no one.
 */
export const RenderedPage = Schema.Struct({
  rendered: Rendered,
  parsed: Schema.Boolean,
  mainContent: Schema.optionalKey(MainContentOutcome)
})
export type RenderedPage = typeof RenderedPage.Type

// Pages larger than this are not searched for their main content: Readability
// takes about 0.3 seconds a megabyte, measured on a 2 MB page, and holds the
// thread it runs on meanwhile.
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
 * A page as parsed, and whether parsing it with scripting off may build
 * another tree, as asked of its first parse, before anything moved.
 */
interface ParsedPage {
  readonly document: Document
  readonly mayParseOtherwise: boolean
}

/**
 * Whether a page parsed with scripting on may parse otherwise with scripting
 * off. The two read the same tokens, and build different trees only from the
 * first `<noscript>` start tag the parser takes as an element, which a parse
 * with scripting on makes an element too, kept in the document or not: a
 * `<frameset>` can take away the body that holds it, and putting shadow roots
 * in place drops a host's children that fill no slot. So a page whose parse
 * with scripting on made none parses the same way with scripting off; text
 * that only spells the tag, in a comment or a script, makes none.
 */
const mayParseOtherwise = (document: Document): boolean => madeNoscript(document)

/**
 * Parses a page as a browser running scripts or not, as `scripting` says,
 * with its shadow roots put where a browser shows them.
 */
const parsePage = (html: string, options: { readonly scripting: boolean }): ParsedPage => {
  const parsed = parseDocument(html, options)
  const otherwise = mayParseOtherwise(parsed)
  // Shadow content moved into its host can form what no parser builds, such
  // as a table row outside any table, which the Markdown converter fails on;
  // parsed again, in the mode it was first read in, the page is one a browser
  // could have parsed.
  const document = flattenShadowRoots(parsed)
    ? parseDocument(serialize(parsed, { ...options, keepQuirksMode: true }), options)
    : parsed
  return { document, mayParseOtherwise: otherwise }
}

/**
 * Parses a page as `parsePage` does, in a span of its own, which counts the
 * page's parses: a page read once is parsed once where the Mode allows. A
 * page with shadow roots is written out and parsed again within its parse,
 * as `parsePage` says.
 */
const parse = Effect.fn("Content.parse")(function*(html: string, options: { readonly scripting: boolean }) {
  return yield* Effect.try({ try: () => parsePage(html, options), catch: unreadable })
})

/**
 * The main content of a cleaned page, found in `copy`, or undefined when there
 * is none to look for or none found, with how it went.
 */
const findMainContent = Effect.fn("Content.findMainContent")(function*(
  copy: Document,
  size: number,
  base: URL,
  scriptsRan: boolean
) {
  if (size > largestPageForMainContent) {
    return { main: undefined, outcome: { _tag: "Outcome", outcome: "tooLarge" } as const }
  }
  return yield* Effect.try({ try: () => mainContentOf(copy, base, { scriptsRan }), catch: unreadable }).pipe(
    Effect.map((main) => ({
      main,
      outcome: { _tag: "Outcome", outcome: main === undefined ? "notFound" : "found" } as const
    })),
    Effect.catch((error) =>
      Effect.succeed({ main: undefined, outcome: { _tag: "Failed", reason: error.reason } as const })
    )
  )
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

/**
 * Turns a page into the requested Formats. `parsed`, when given, is the page
 * already parsed as `options.mode` reads it, left as parsing built it, and
 * is cleaned in place; without it, the page is parsed here.
 */
export const renderPage = Effect.fn("Content.renderPage")(function*(
  source: Source,
  options: RenderOptions,
  parsed?: Document
) {
  const wanted = new Set(options.formats)
  const rendered: { -readonly [Key in keyof Rendered]?: Rendered[Key] } = {}
  const page = (parsedHere: boolean, mainContent?: MainContentOutcome): RenderedPage =>
    mainContent === undefined ? { rendered, parsed: parsedHere } : { rendered, parsed: parsedHere, mainContent }
  if (wanted.has("rawHtml")) rendered.rawHtml = source.html
  if (![...wanted].some((format) => format !== "rawHtml")) return page(false)

  const pageUrl = yield* pageUrlOf(source)
  // In `http` Mode no script ran, so the page is parsed as a browser with
  // scripting off builds it.
  const scriptsRan = options.mode !== "http"
  const parsedHere = parsed === undefined
  const document = parsed ?? (yield* parse(source.html, { scripting: scriptsRan })).document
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
  if (!wantsMarkdown && !wantsText) return page(parsedHere)
  yield* Effect.try({ try: () => removeTitles(document), catch: unreadable })

  const found = copy === undefined
    ? { main: undefined, outcome: { _tag: "Outcome", outcome: "fullPage" } as const }
    : yield* findMainContent(copy, cleaned.length, base, scriptsRan)
  const { main } = found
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
  return page(parsedHere, found.outcome)
})

/** A page's signals, and the parse they were read from when it can serve the page's Formats too. */
interface InspectedPage {
  readonly signals: PageSignals
  /**
   * The page as parsed for its signals, left as parsing built it, when the
   * Formats of the Mode that read it parse it the same way: undefined in
   * `http` Mode for a page that its Formats may parse otherwise
   * (`mayParseOtherwise`).
   */
  readonly parsed: Document | undefined
}

/**
 * Measures what the whole page shows, for judging its Verdict. The signals
 * need only what the page never shows left out: its URLs stay as written, and
 * nothing else is cleaned. The page is parsed with scripting on in every
 * Mode, so that `<noscript>` keeps all it holds inside it, even in `<head>`,
 * and none of it counts. A browser Mode's Formats parse it the same way, and
 * so do `http` Mode's, with scripting off, for a page that `mayParseOtherwise`
 * finds would parse the same: that parse is kept for them.
 */
export const inspectPage = Effect.fn("Content.inspectPage")(function*(source: Source, mode: ResolvedMode) {
  yield* pageUrlOf(source)
  const { document, mayParseOtherwise: parsesOtherwise } = yield* parse(source.html, { scripting: true })
  const signals = yield* Effect.try({ try: () => signalsOf(document), catch: unreadable })
  const inspected: InspectedPage = {
    signals,
    parsed: mode !== "http" || !parsesOtherwise ? document : undefined
  }
  return inspected
})
