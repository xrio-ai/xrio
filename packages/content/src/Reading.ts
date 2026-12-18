// SPDX-License-Identifier: AGPL-3.0-only
import { htmlToMarkdown } from "@mdream/js"
import { Effect, Option, Result, Schema, Struct } from "effect"
import { FetchData, Format, maxFormatsLength, ResolvedMode } from "xrio-contract"
import { clean, removeNoscript, removeTitles, unwrapNoscript } from "./Cleaning.ts"
import { FormatsTooLong, type PageRefused, UnreadableContent } from "./Errors.ts"
import { jsonArrayLength, jsonLength, jsonObjectLength } from "./JsonLength.ts"
import { linksOf } from "./Links.ts"
import {
  behindModalOf,
  type MainContent,
  mainContentOf,
  modalTextLengthOf,
  notContentBecause,
  removedHeadingOf,
  removeFolded,
  shownTextLengthOf
} from "./MainContent.ts"
import { metadataOf } from "./Metadata.ts"
import {
  baseOf,
  baseUrlOf,
  childrenOf,
  collapseWhiteSpace,
  isDocument,
  isElement,
  isWebUrl,
  madeNoscript,
  parseDocument
} from "./Parsing.ts"
import { serializeWithin } from "./Serializing.ts"
import { flattenShadowRoots } from "./ShadowRoots.ts"
import { type FoundMainContent, type MainContentSearch, type PageSignals, signalsOf } from "./Signals.ts"
import { textOf } from "./Text.ts"

/**
 * A page's HTML, and the URL it was finally loaded from, which its relative
 * URLs resolve against. Read from a browser, the HTML is the document as the
 * browser built it, shadow roots included; read without one, it is what the
 * server sent, or for text such as JSON, the document a browser shows it in.
 */
export const Source = Schema.Struct({
  html: Schema.String,
  url: Schema.String,
  /**
   * What a result's `rawHtml` holds of the page, when it is not `html`: the
   * text the server sent, for a page a browser shows in a `<pre>`. It is
   * what the bound counts for `rawHtml`, and what `rawHtml` is.
   */
  rawHtml: Schema.optionalKey(Schema.String)
})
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
 * for in a page too large (`tooLarge`) or too deep (`tooDeep`) to search,
 * found but too little of the page (`tooLittle`), a dialog over it
 * (`dialog`), its footer (`footer`), outside the main region it marks
 * (`outsideMain`) or its frame, its header, menus, side panels and footer
 * (`frame`), or
 * `failed`, the reason given, so that they cover the whole page.
 */
export const MainContentOutcome = Schema.Union([
  Schema.TaggedStruct("Outcome", {
    outcome: Schema.Literals([
      "fullPage",
      "tooLarge",
      "tooDeep",
      "found",
      "notFound",
      "tooLittle",
      "dialog",
      "footer",
      "outsideMain",
      "frame"
    ])
  }),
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
// thread it runs on meanwhile. Pages made to cost it more take far longer:
// 5 MiB of nested divs, within the depth below, took 81 seconds of processor
// time in the CI runner's image.
const largestPageForMainContent = 5 * 1024 * 1024

// Pages whose copy for the search, cleaned with its `<noscript>` kept, has an
// element deeper than this, `<html>` being 1, are not searched for their main
// content either. Readability reads the text of every list, table and div of
// a page, and of each such element inside them again, so that its time grows
// with about the cube of how deep they nest: 2.4 seconds for 512 nested
// lists, 35 for 1,024, a page of 9 KB. Within this depth, on the pages
// measured, nested chains of lists, tables, divs, blockquotes and spans side
// by side, and 30 or 62 nested lists 1,000 to 4,000 items wide, it grew about
// as the page did. 128 is twice the depth of the deepest real page measured,
// 64 levels, among about 8,900 pages of 134 hosts.
const deepestPageForMainContent = 128

// Readability's pick is taken for a page's main content only when it holds a
// fair part of what the page shows. On a page that is no article, such as a
// store's front page, a profile or a listing, it can pick a sliver: a
// promotion, the links that skip to the content, one video's caption, from a
// page of hundreds of products or posts. A pick shorter than this, in
// characters of the text it shows, that is also less than this share of the
// text the whole page shows (`shownTextLengthOf`, so that a menu the page
// keeps hidden does not count, while what it hides from screen readers
// behind a modal dialog, `behindModalOf`, does, and the modal dialogs shown
// over it, `modalTextLengthOf`, do not, since the pick leaves them out as
// well) gives the whole page instead, as a reader who asked for the page
// would rather have all of it than a sliver. Measured on real pages of
// every kind, articles, documentation, forums, products and
// listings: no article, documentation page or forum thread measured had a
// pick so small, while the listings and store pages that did had most of
// their own content outside it. An article shorter than this on a page that
// shows more than four times as much, such as a news brief under long link
// lists, is read whole too.
const leastMainContentCharacters = 1_000
const leastMainContentShare = 0.25

/** Markdown and text of the whole page, and why: the page's main content was not searched for, or not taken. */
const wholePage = (
  outcome: "fullPage" | "tooLarge" | "tooDeep" | "tooLittle" | "dialog" | "footer" | "outsideMain" | "frame"
) => ({ main: undefined, outcome: { _tag: "Outcome", outcome } as const }) as const

/**
 * Whether any element under `root` is deeper than `depth`, its children being
 * 1 deep, walked without recursion and ended at the first such element.
 */
const deeperThan = (root: Node, depth: number): boolean => {
  const pending: Array<{ readonly node: Node; readonly depth: number }> = [{ node: root, depth: 0 }]
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    if (entry.depth > depth) return true
    for (const child of childrenOf(entry.node)) {
      if (isElement(child)) pending.push({ node: child, depth: entry.depth + 1 })
    }
  }
  return false
}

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
 * with its shadow roots put where a browser shows them, or fails with
 * `PageTooDeep` or `PageTooManyElements` for a page that nests deeper, or
 * makes more elements, than `parseDocument` parses, and with
 * `FormatsTooLong` for one whose shadow roots, put in place and written
 * out, are longer than the HTML Content parses (`maxFormatsLength`).
 */
const parsePage = (
  html: string,
  options: { readonly scripting: boolean }
): Result.Result<ParsedPage, PageRefused | FormatsTooLong> =>
  Result.flatMap(parseDocument(html, options), (parsed) => {
    const otherwise = mayParseOtherwise(parsed)
    // Shadow content moved into its host can form what no parser builds,
    // such as a table row outside any table, which the Markdown converter
    // fails on; parsed again, in the mode it was first read in, the page is
    // one a browser could have parsed. It is held to the bounds too, as the
    // page's first parse is: formatting a shadow root wraps around a slot is
    // opened again there in each block slotted into it, and to the length
    // Content parses, since writing it out can make it longer than it was.
    const document: Result.Result<Document, PageRefused | FormatsTooLong> = flattenShadowRoots(parsed)
      ? Result.flatMap(
        Result.fromNullishOr(
          serializeWithin(parsed, { ...options, keepQuirksMode: true }, maxFormatsLength),
          () => tooLong("page")
        ),
        (flattened) => parseDocument(flattened, options)
      )
      : Result.succeed(parsed)
    return Result.map(document, (flattened) => ({ document: flattened, mayParseOtherwise: otherwise }))
  })

/**
 * Parses a page as `parsePage` does, in a span of its own, which counts the
 * page's parses: a page read once is parsed once where the Mode allows. A
 * page with shadow roots is written out and parsed again within its parse,
 * as `parsePage` says. A page that nests deeper, or makes more elements,
 * than Content parses fails with `PageTooDeep` or `PageTooManyElements`.
 */
const parse = Effect.fn("Content.parse")(function*(html: string, options: { readonly scripting: boolean }) {
  return yield* Effect.try({ try: () => parsePage(html, options), catch: unreadable }).pipe(
    Effect.flatMap(Effect.fromResult)
  )
})

/**
 * What Markdown and text of `page` cover, given Readability's pick in it,
 * `main`: the pick, or the whole page when there is none, when the pick is
 * mostly a dialog's text or the page's footer's, when it is mostly outside
 * the main region the page marks or the page's frame, its header, menus,
 * side panels and footer, or when it holds too little of the page's,
 * as `leastMainContentCharacters` says. The whole page's text is read only
 * for a pick short enough to be too little.
 */
const coverOf = (main: MainContent | undefined, page: Document) => {
  if (main === undefined) return { main, outcome: { _tag: "Outcome", outcome: "notFound" } as const }
  const notContent = notContentBecause(main)
  if (notContent !== undefined) return wholePage(notContent)
  const length = shownTextLengthOf(main.element)
  if (
    length < leastMainContentCharacters &&
    length < leastMainContentShare * (shownTextLengthOf(bodyOf(page), behindModalOf(page)) - modalTextLengthOf(page))
  ) {
    return wholePage("tooLittle")
  }
  return { main, outcome: { _tag: "Outcome", outcome: "found" } as const }
}

/**
 * The main content of a cleaned page, `page`, found in `copy`, or undefined
 * when there is none to take, with how it went, as `coverOf` says.
 * `renderPage` searches no page larger than `largestPageForMainContent`
 * characters, or with an element deeper than `deepestPageForMainContent`.
 */
const findMainContent = Effect.fn("Content.findMainContent")(function*(
  copy: Document,
  page: Document,
  base: URL,
  scriptsRan: boolean
) {
  return yield* Effect.try({ try: () => coverOf(mainContentOf(copy, base, { scriptsRan }), page), catch: unreadable })
    .pipe(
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

/** The page's Formats are longer than one result holds, as what `passed` the bound says. */
const tooLong = (passed: FormatsTooLong["passed"]) => new FormatsTooLong({ passed, maxLength: maxFormatsLength })

/**
 * What a call that makes what `passed` names failed with: a string longer
 * than JavaScript holds, which a library that writes a Format whole meets
 * before any count of ours can, means it passed the bound too.
 */
const madeTooLong = (passed: FormatsTooLong["passed"]) => (error: unknown) =>
  error instanceof RangeError && error.message === "Invalid string length" ? tooLong(passed) : unreadable(error)

/**
 * What is left of `maxFormatsLength` as a page's Formats are made, each
 * counted as JSON: `take` fails once a Format would pass it.
 */
const allowance = () => {
  let left = maxFormatsLength
  return {
    left: () => left,
    take: (format: Format, length: number): Effect.Effect<void, FormatsTooLong> => {
      if (length > left) return Effect.fail(tooLong(format))
      left -= length
      return Effect.void
    }
  }
}

/**
 * Turns a page into the requested Formats. `parsed`, when given, is the page
 * already parsed as `options.mode` reads it, left as parsing built it, and
 * is cleaned in place; without it, the page is parsed here.
 *
 * The Formats, written as JSON, take at most `maxFormatsLength` characters
 * together. Each is counted as it is made, in the order below, and the one
 * that would pass the bound fails the render with `FormatsTooLong`, before
 * the rest are made. The HTML that Markdown is made from, and the URLs the
 * page has made absolute, are bounded at `maxFormatsLength` themselves, so
 * that no step holds a page grown far past it.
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
  const budget = allowance()
  if (wanted.has("rawHtml")) {
    const raw = source.rawHtml ?? source.html
    yield* budget.take("rawHtml", jsonLength(raw))
    rendered.rawHtml = raw
  }
  if (![...wanted].some((format) => format !== "rawHtml")) return page(false)

  const pageUrl = yield* pageUrlOf(source)
  // In `http` Mode no script ran, so the page is parsed as a browser with
  // scripting off builds it.
  const scriptsRan = options.mode !== "http"
  const parsedHere = parsed === undefined
  const document = parsed ?? (yield* parse(source.html, { scripting: scriptsRan })).document
  const baseElement = baseOf(document, { scripting: scriptsRan })
  const base = baseUrlOf(baseElement, pageUrl)
  const cleanedWithin = yield* Effect.try({
    try: () => clean(document, base, baseElement, maxFormatsLength),
    catch: unreadable
  })
  if (!cleanedWithin) return yield* tooLong("absoluteUrls")
  const wantsMarkdown = wanted.has("markdown")
  const wantsText = wanted.has("text")
  // Readability reads a copy taken while `<noscript>` is still there, so that
  // it can recover lazily loaded images from it. The depth that keeps a page
  // from being searched is the copy's, so it is read from the page before the
  // copy is taken, and a page too deep to search is not copied: the copy took
  // about a quarter of such a page's render, and as much memory as its parse.
  // A page too large to search but within the depth is still walked whole and
  // copied: its size is that of the HTML written after the copy, below.
  const wantsMainContent = (wantsMarkdown || wantsText) && !options.fullPage
  const tooDeep = wantsMainContent && deeperThan(document, deepestPageForMainContent)
  const copy = wantsMainContent && !tooDeep
    ? yield* Effect.try({ try: () => document.cloneNode(true), catch: unreadable }).pipe(
      Effect.filterOrFail(isDocument, () => new UnreadableContent({ reason: "the page could not be copied" }))
    )
    : undefined
  yield* Effect.try({
    try: () => scriptsRan ? removeNoscript(document) : unwrapNoscript(document),
    catch: unreadable
  })
  // Written whole only for `html`; otherwise only its length is needed, and
  // a page longer than the bound is too long to search for main content.
  // For `html`, each part is counted as JSON writes it, without the quotes,
  // before it is written, so that the HTML stops at what is left of the
  // bound as JSON.
  const cleaned = yield* Effect.try({
    try: () =>
      wanted.has("html")
        ? serializeWithin(document, { scripting: scriptsRan }, budget.left() - 2, "json")
        : serializeWithin(document, { scripting: scriptsRan }, maxFormatsLength),
    catch: madeTooLong("html")
  })
  if (wanted.has("html")) {
    if (cleaned === undefined) return yield* tooLong("html")
    yield* budget.take("html", jsonLength(cleaned))
    rendered.html = cleaned
  }
  if (wanted.has("links")) {
    const links = yield* Effect.try({ try: () => linksOf(document, base, budget.left()), catch: unreadable })
    if (links === undefined) return yield* tooLong("links")
    yield* budget.take("links", jsonArrayLength(links))
    rendered.links = links
  }
  if (wanted.has("metadata")) {
    const metadata = yield* Effect.try({ try: () => metadataOf(document, base), catch: unreadable })
    // Counted without writing it, since its values can be written longer
    // than JavaScript holds, as three that repeat one long `<meta>` can.
    yield* budget.take("metadata", jsonObjectLength(metadata))
    rendered.metadata = metadata
  }
  if (!wantsMarkdown && !wantsText) return page(parsedHere)
  yield* Effect.try({ try: () => removeTitles(document), catch: unreadable })

  const found = !wantsMainContent
    ? wholePage("fullPage")
    : cleaned === undefined || cleaned.length > largestPageForMainContent
    ? wholePage("tooLarge")
    : copy === undefined
    ? wholePage("tooDeep")
    : yield* findMainContent(copy, document, base, scriptsRan)
  const { main } = found
  const element = main?.element ?? bodyOf(document)
  const heading = main === undefined ? undefined : headingFor(document, main)
  if (wantsMarkdown) {
    const html = yield* Effect.try({
      try: () => serializeWithin(element, { scripting: scriptsRan }, maxFormatsLength),
      catch: madeTooLong("markdown")
    })
    if (html === undefined) return yield* tooLong("markdown")
    const markdown = yield* Effect.try({ try: () => htmlToMarkdown(html).trim(), catch: madeTooLong("markdown") })
    const withTitle = yield* Effect.try({
      try: () => withHeading(markdown, heading === undefined ? undefined : `# ${escapeMarkdown(heading)}`),
      catch: madeTooLong("markdown")
    })
    yield* budget.take("markdown", jsonLength(withTitle))
    rendered.markdown = withTitle
  }
  if (wantsText) {
    const text = yield* Effect.try({ try: () => withHeading(textOf(element), heading), catch: madeTooLong("text") })
    yield* budget.take("text", jsonLength(text))
    rendered.text = text
  }
  return page(parsedHere, found.outcome)
})

/**
 * The main content Markdown and text would find in `document`, a page parsed
 * as its Formats parse it, read as `mode` reads it, left as it is, with the
 * heading they would put above it: found as `renderPage` finds it, in a
 * cleaned copy, before Markdown and text give the whole page for a sliver of
 * it (`leastMainContentCharacters`), but without what closed `<details>`
 * fold (`removeFolded`), in the copy searched and in the page the heading is
 * read from, so that both hold only what a reader sees. None when the search finds none, or
 * finds what they do not take for the page's content (`notContentBecause`),
 * but for a pick that is mostly the page's frame (`frame`): a short notice
 * that a page puts in its header is what it asks of its visitor, though
 * Markdown and text give the whole page around it;
 * for a page too large or too deep to search, measured as `renderPage`
 * measures it (`largestPageForMainContent`, `deepestPageForMainContent`);
 * and for one whose search fails, which leaves its signals as they are.
 */
const mainContentFoundIn = (document: Document, pageUrl: URL, mode: ResolvedMode) => {
  const scriptsRan = mode !== "http"
  const found = Option.liftThrowable((): FoundMainContent | undefined => {
    const page = document.cloneNode(true)
    if (!isDocument(page)) return undefined
    const baseElement = baseOf(page, { scripting: scriptsRan })
    const base = baseUrlOf(baseElement, pageUrl)
    if (!clean(page, base, baseElement, maxFormatsLength) || deeperThan(page, deepestPageForMainContent)) {
      return undefined
    }
    // As `renderPage` does: Readability reads a copy that still has `<noscript>`, and the page is measured once a
    // browser's `<noscript>` is gone, or unwrapped where no script ran. Unlike there, both then lose what closed
    // `<details>` fold, which a reader does not see however Readability rearranges it, nor as the heading put
    // back above the content.
    const copy = page.cloneNode(true)
    if (!isDocument(copy)) return undefined
    removeFolded(copy)
    if (scriptsRan) removeNoscript(page)
    else unwrapNoscript(page)
    if (serializeWithin(page, { scripting: scriptsRan }, largestPageForMainContent) === undefined) return undefined
    removeFolded(page)
    removeTitles(page)
    const main = mainContentOf(copy, base, { scriptsRan })
    if (main === undefined) return undefined
    const notContent = notContentBecause(main)
    if (notContent !== undefined && notContent !== "frame") return undefined
    return { element: main.element, heading: headingFor(page, main) }
  })()
  return Option.getOrUndefined(found)
}

/** A page's signals, and the parse they were read from when it can serve the page's Formats too. */
interface InspectedPage {
  readonly signals: PageSignals
  /**
   * The page as its Formats parse it, left as parsing built it: the parse
   * for its signals, but in `http` Mode for a page that its Formats parse
   * otherwise (`mayParseOtherwise`), its parse with scripting off, which the
   * inspection makes too; undefined for such a page whose parse with
   * scripting off passes the depth's bound, which its Formats then meet.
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
 * finds would parse the same: that parse is kept for them. For any other
 * page in `http` Mode, the inspection parses it with scripting off too, as
 * its Formats read it, and keeps that parse for them.
 */
export const inspectPage = Effect.fn("Content.inspectPage")(function*(source: Source, mode: ResolvedMode) {
  const pageUrl = yield* pageUrlOf(source)
  const { document, mayParseOtherwise: parsesOtherwise } = yield* parse(source.html, { scripting: true })
  // A page its Formats parse again with scripting off is parsed so here, as
  // they will parse it, shadow roots and all, and the parse is kept for
  // them: formatting its `<noscript>` leaves open goes on past it there, so
  // that parse can make more elements than this one, and a page past the
  // bound on elements is refused here, before its Verdict, whatever Formats
  // are asked for. One past the depth's bound there is left to its Formats,
  // as `maxPageDepth` says.
  const formatsParse = mode === "http" && parsesOtherwise
    ? yield* parse(source.html, { scripting: false }).pipe(
      Effect.map(({ document: formatted }) => formatted),
      Effect.catchTag("PageTooDeep", () => Effect.succeed(undefined))
    )
    : document
  // The signals read the page's shown text as one string, normalized, which
  // a page within the bound can make longer than JavaScript holds: a single
  // character can normalize to 18.
  const mainContent: MainContentSearch = {
    formatsParse: formatsParse === document ? undefined : formatsParse,
    find: () => formatsParse === undefined ? undefined : mainContentFoundIn(formatsParse, pageUrl, mode)
  }
  const signals = yield* Effect.try({ try: () => signalsOf(document, mainContent), catch: madeTooLong("verdictText") })
  const inspected: InspectedPage = { signals, parsed: formatsParse }
  return inspected
})
