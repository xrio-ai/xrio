// SPDX-License-Identifier: AGPL-3.0-only
import { Duration, Effect, Option, Result, Schema, Struct } from "effect"
import { FetchData, Format, maxFormatsLength, ResolvedMode, Warning } from "xrio-contract"
import { clean, copyWith, removeNoscript, removeTitles, type TakenOut, unwrapNoscript } from "./Cleaning.ts"
import { Drawn, type DrawnParts, drawnPartsOf } from "./Drawn.ts"
import { FormatsTooLong, type PageRefused, UnreadableContent } from "./Errors.ts"
import { jsonArrayLength, jsonLength, jsonObjectLength } from "./JsonLength.ts"
import { holdsSmallShare, leavesOut, mayLeaveOut, shareOfPageGiven } from "./LeftOut.ts"
import { linksOf } from "./Links.ts"
import { nameItems } from "./Listings.ts"
import {
  behindModalOf,
  drawingByPlaces,
  headingRegionOf,
  leastMainContentCharacters,
  leastMainContentShare,
  type MainContent,
  mainContentOf,
  markPlaces,
  mayTakeHeadingRegion,
  modalTextLengthOf,
  notContentBecause,
  ownHeadingRegionOf,
  type Places,
  regionTextOf,
  removedHeadingOf,
  removeFolded,
  shownTextLengthOf,
  unmarkPlaces,
  unseenByReaderIn
} from "./MainContent.ts"
import { markdownFromHtml } from "./MarkdownSpacing.ts"
import { type DeclaredContent, declaredContentOf, metadataOf, nothingDeclared } from "./Metadata.ts"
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
import { type FoundMainContent, type MainContentSearch, type PageSignals, signalsOf, unshownWhere } from "./Signals.ts"
import { textOf } from "./Text.ts"
import { comparableWordsIn, readerWordsOf } from "./Words.ts"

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
  fullPage: Schema.Boolean,
  /**
   * The Formats the caller is given, of whose main content what the Formats
   * warn of is read (`RenderedPage`'s `warnings`): its Markdown where they
   * hold it, or else its text; nothing where they hold neither, or where
   * this is not given, since the check can take a second search of the page
   * for its main content. A caller given fewer Formats than it asks for, as
   * a read scored before it is returned, names those it is given.
   */
  warningsFor: Schema.optionalKey(Schema.Array(Format))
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
  mode: ResolvedMode,
  /**
   * Whether the page's scripts ran where its HTML was taken, for what its
   * reader was shown, which the check of what the Formats warn of reads
   * (`unshownWhere`): by default, true in every Mode but `http`. A browser's
   * DOM read as `http` Mode reads a document is parsed and searched as that
   * Mode reads it, while its reader was shown what a browser that ran its
   * scripts shows.
   */
  scriptsRan: Schema.optionalKey(Schema.Boolean),
  /**
   * What the browser drew of the page, for the region around the page's own
   * heading (`headingRegionOf`), which leaves out what it did not draw: not
   * given where no browser drew the HTML, and the region is given as the
   * HTML alone shows it; `unknown` where one drew it but what it drew is not
   * known, and the region is not given, but `RenderedPage.wantsDrawn` says
   * when it may be, given what the browser drew.
   */
  drawn: Schema.optionalKey(Drawn),
  /**
   * Whether this is the render made again, with what the browser drew
   * (`drawn`), for a render that wanted it (`RenderedPage.wantsDrawn`): that
   * render's search handed over to the search that reads what the browser
   * drew, whose result it gave, so this one makes only that search
   * (`findMainContent`). A render told what the browser drew without it
   * searches as a first render does.
   */
  madeAgain: Schema.optionalKey(Schema.Literal(true))
})
export type RenderOptions = typeof RenderOptions.Type

/** What a render is told of what the browser drew of its page (`RenderOptions.drawn`, `RenderOptions.madeAgain`). */
export type DrawnOptions = Pick<RenderOptions, "drawn" | "madeAgain">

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
  mainContent: Schema.optionalKey(MainContentOutcome),
  /**
   * Given a render whose `drawn` was `unknown`, which so gave Readability's
   * pick, where the region around the page's own heading may be given in
   * its place once what the browser drew is known: it is the render to make
   * again with it.
   */
  wantsDrawn: Schema.optionalKey(Schema.Literal(true)),
  /**
   * What the Formats the caller is given warn of (`FormatOptions.warningsFor`):
   * `headingContentLeftOut`, where their Markdown or text of the main
   * content hold under half of the words the page shows under its own
   * heading, and `smallShareOfPage`, where they hold a small share of the
   * words the page shows outside its frame (`warningsOf`).
   */
  warnings: Schema.Array(Warning),
  /**
   * How many milliseconds of the render that check took, where it was made,
   * so that the render's span records it apart from what the render itself
   * took. A render that wants what the browser drew makes no check, but for
   * one that wants it only for cards of a listing's template, which it
   * leaves out, as a render with none to add does.
   */
  warningsMs: Schema.optionalKey(Schema.Number)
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

// Pages with more elements than this, counted in the cleaned page, without
// its `<noscript>`s and `<title>`s, are not searched a second time for the
// region of their own heading (`mayTakeHeadingRegion`), and keep
// Readability's pick: the second search's copy, marked with its elements'
// places, costs memory with each element, and a Content worker that runs out
// of its heap fails the read. Measured on pages of the rule's shape, the
// smallest worker heap that reads one with the second search grows 5.0 to
// 5.2 MB a thousand elements, on those measured: 951 to 1,025 MB at 200,000
// elements, as one-letter `<b>`s or table rows of two-digit cells, filled to
// 5 MB or not, and 1,452 to 1,536 MB at 300,000, against the 2,048 MB a
// worker has. At this bound such a page takes 1,200 to 1,280 MB, under two
// thirds of the heap. A table of 4.75 MiB of such cells, 470,000 elements,
// took 2,145 MB with the second search and 1,714 MB without it. The pages
// the rule is for hold far fewer: of the saved pages it reads again, the
// largest holds 5,035.
export const mostElementsForPlaces = 250_000

/**
 * The most elements a page a browser drew may hold for the browser to be
 * asked what it drew of it, for the region around its heading
 * (`RenderedPage.wantsDrawn`); a page of more gives Readability's pick, as
 * before that region was given. Asking, and rendering the page again with
 * the answer, add to a Fetch as the page grows: measured on pages of the
 * rule's shape, a whole Fetch took 0.6 seconds more at the median at 14,000
 * elements, about a second more at 20,000, and 9.2 seconds more at about
 * 160,000. The saved pages the region rule widens hold 837 to 5,035
 * elements.
 */
export const mostElementsForDrawing = 15_000

/**
 * Whether `root` holds more than `most` elements, counted without recursion
 * and stopped at the first past it.
 */
const holdsMoreElementsThan = (root: Node, most: number): boolean => {
  let count = 0
  const pending: Array<Node> = [root]
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    for (const child of childrenOf(node)) {
      if (!isElement(child)) continue
      count++
      if (count > most) return true
      pending.push(child)
    }
  }
  return false
}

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
export const escapeMarkdown = (text: string): string => text.replace(/[\\`*_[\]<>]/g, "\\$&")

/**
 * The heading to put on top of the main content, and where it comes from,
 * or undefined when it shows its own. When Readability took out a heading for
 * repeating its title, that heading goes back (`takenOut`) unless the pick
 * shows one of its text (`MainContent.pick`), whatever a listing given after
 * it holds, as a product named so; otherwise a
 * heading made from the page's title as Readability reads it, from its
 * `<title>` or its metadata, goes on top of content whose pick holds no
 * `<h1>` (`MainContent.pick`), whatever a listing given after it holds
 * (`title`). `document` is the page before Readability changed it.
 */
const headingOf = (
  document: Document,
  main: MainContent
): { readonly text: string; readonly from: "takenOut" | "title" } | undefined => {
  if (main.title === undefined) return undefined
  const removed = removedHeadingOf(document, main.title)
  if (removed === undefined) {
    return main.pick.querySelector("h1") === null ? { text: main.title, from: "title" } : undefined
  }
  const shown = [...main.pick.querySelectorAll("h1, h2, h3, h4, h5, h6")]
    .some((heading) => collapseWhiteSpace(heading.textContent ?? "") === removed)
  return shown ? undefined : { text: removed, from: "takenOut" }
}

/** The heading to put on top of the main content, as `headingOf` gives it, or undefined. */
const headingFor = (document: Document, main: MainContent): string | undefined => headingOf(document, main)?.text

/**
 * The heading Readability took out of `main`, its pick, which Markdown and
 * text put back above it (`headingOf`), known by where it came from, never
 * by its text; undefined when it took none out, or the pick shows it.
 */
const takenOutHeadingOf = (document: Document, main: MainContent): string | undefined => {
  const heading = headingOf(document, main)
  return heading?.from === "takenOut" ? heading.text : undefined
}

/**
 * `root`'s Markdown, under `top` as a heading, with the pieces of text a page
 * shows apart written apart, or, `asWritten`, as the writer gives them
 * (`markdownFromHtml`); undefined when its HTML is too long to write out.
 */
const markdownOf = (
  root: Element,
  top: string | undefined,
  scripting: boolean,
  pieces: "apart" | "asWritten" = "apart"
): string | undefined => {
  const html = serializeWithin(root, { scripting }, maxFormatsLength)
  return html === undefined
    ? undefined
    : withHeading(markdownFromHtml(html, pieces).trim(), top === undefined ? undefined : `# ${escapeMarkdown(top)}`)
}

/** `root`'s text, under `top`. */
const textFor = (root: Element, top: string | undefined): string => withHeading(textOf(root), top)

/**
 * Whether `main`, a pick of `page`, is too little of the page to be taken, so
 * that Markdown and text give the whole page: shorter than
 * `leastMainContentCharacters` and than `leastMainContentShare` of what the
 * page shows, the page's text read only for a pick that short.
 */
const isTooLittle = (main: MainContent, page: Document): boolean => {
  const length = shownTextLengthOf(main.element)
  return length < leastMainContentCharacters &&
    length < leastMainContentShare * (shownTextLengthOf(bodyOf(page), behindModalOf(page)) - modalTextLengthOf(page))
}

/** `text` with each run of white space made one space, and none at its ends. */
const collapsed = (text: string): string => text.replace(/\s+/g, " ").trim()

/** `text`'s blocks, what blank lines part, each `collapsed`, the empty ones left out. */
const blocksOf = (text: string): Array<string> => text.split(/\n{2,}/).map(collapsed).filter((block) => block !== "")

/**
 * `result`, Markdown or text, with each block of `given` that is no block of
 * it added at its end, in `given`'s order, where `given` is the same Format
 * as it was given before the region of the page's own heading, made by the
 * same functions: the step that holds that the region is given together with
 * what was given before, whatever placed its parts. A block is what blank
 * lines part, its runs of white space made one space, and is in `result` only
 * as a block of it, as often as `given` has it.
 */
const withBlocksOf = (result: string, given: string): string => {
  const left = new Map<string, number>()
  for (const block of blocksOf(result)) left.set(block, (left.get(block) ?? 0) + 1)
  const missing: Array<string> = []
  for (const block of given.split(/\n{2,}/)) {
    const wanted = collapsed(block)
    if (wanted === "") continue
    const count = left.get(wanted) ?? 0
    if (count > 0) left.set(wanted, count - 1)
    else missing.push(block.trim())
  }
  return missing.length === 0 ? result : [result, ...missing].join("\n\n")
}

/**
 * Whether `made`, Markdown or text with the region of the page's heading,
 * gives a block of `given`, what was given before, more often than `given`
 * does, blocks read as `withBlocksOf` reads them; with `pick`, the pick as
 * Readability gave it where a listing was added to it, only a block that
 * pick holds, so that one the listing's copy alone holds, as a section's
 * heading the page shows twice, is none.
 */
const givesTwice = (
  { given, made }: { readonly made: string | undefined; readonly given: string | undefined },
  pick?: string
) => {
  if (made === undefined || given === undefined) return false
  const madeCounts = blockCountsOf(made)
  const read = pick === undefined ? undefined : blockCountsOf(pick)
  return [...blockCountsOf(given)].some(([block, times]) =>
    (read === undefined || read.has(block)) && (madeCounts.get(block) ?? 0) > times
  )
}

/** How often each block of `text` stands in it, blocks read as `withBlocksOf` reads them. */
const blockCountsOf = (text: string): Map<string, number> => {
  const counts = new Map<string, number>()
  for (const block of blocksOf(text)) counts.set(block, (counts.get(block) ?? 0) + 1)
  return counts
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
 * `main`, whose parts' places in `page` `places` gives (`markPlaces`): the
 * pick, or the whole page when there is none, when the pick is mostly a
 * dialog's text or the page's footer's, when it is mostly outside the main
 * region the page marks or the page's frame, its header, menus, side panels
 * and footer; the region of the page's own heading, when the pick holds none
 * of it and is a part of that region (`headingRegionOf`), copied by
 * `copyPart` with its URLs made absolute against `base`, without what
 * `drawn` says the browser did not draw, which holds that heading, so that
 * none is put above it (`holdsHeading`); or else the whole
 * page when the pick holds too little of the page's, as
 * `leastMainContentCharacters` says. The whole page's text is read only for
 * a pick short enough to be too little. The pick's listed items are named
 * (`MainContent.itemNames`) once all this is read of it, in the pick and in
 * the region, which names its own copies (`headingRegionOf`).
 */
const coverOf = (
  main: MainContent | undefined,
  page: Document,
  places: Places,
  base: URL,
  drawn: DrawnParts | undefined,
  copyPart: (element: Element) => Node = (element) => element.cloneNode(true)
) => {
  if (main === undefined) return { main, outcome: { _tag: "Outcome", outcome: "notFound" } as const }
  const notContent = notContentBecause(main)
  if (notContent !== undefined) return wholePage(notContent)
  const tooLittle = isTooLittle(main, page)
  // A pick too little to be taken gives the whole page, as it did before, and no region of the heading.
  const takenOut = tooLittle ? undefined : takenOutHeadingOf(page, main)
  const region = tooLittle ? undefined : headingRegionOf(main, page, places, copyPart, base, takenOut, drawn)
  if (places.length > 0) unmarkPlaces(main.element)
  if (!tooLittle) nameItems(main.itemNames)
  // The region holds the page's own heading where the page shows it, so no heading is put above it.
  if (region !== undefined) {
    return {
      main: { ...main, element: region },
      outcome: { _tag: "Outcome", outcome: "found" } as const,
      holdsHeading: true,
      // What was given before, Readability's pick under the heading Readability took out of it, but for a heading
      // made from the page's title as Readability reads it, put above a pick with no `<h1>` where it took none
      // out, whose place the region's own heading takes.
      before: { element: main.element, heading: takenOut, pick: main }
    } as const
  }
  return tooLittle ? wholePage("tooLittle") : { main, outcome: { _tag: "Outcome", outcome: "found" } as const }
}

/**
 * The main content of a cleaned page, `page`, or undefined when there is
 * none to take, with how it went, as `coverOf` says, found in the copy
 * `takeCopy` gives, which it gives once. A pick that the region of the
 * page's own heading may replace (`mayTakeHeadingRegion`), which only the
 * places of its parts in `page` can say, is searched for again, in a copy
 * of `page` that `copyAgain` makes, as the first was, marked with them
 * (`markPlaces`), and the region's copy is made by it too, so that it
 * holds the page's `<noscript>`s, whose images it recovers: marked on every
 * element, they took a large page's read a seventh more memory, so only the
 * few pages that may need them pay it, and none with more elements than
 * `mostElements`. `copyAgain` is undefined where no
 * script ran: such a page's `<noscript>`s are unwrapped in it, and its tree
 * is no longer its copy's. `renderPage` searches no page larger than
 * `largestPageForMainContent` characters, or with an element deeper than
 * `deepestPageForMainContent`. `pageUrl` is the page's own address, which
 * the names of its listed items read, and `declared` what its markup
 * declares its content to be (`mainContentOf`).
 *
 * The region leaves out what `drawn` says the browser did not draw. Where a
 * browser drew the page but what it drew is `unknown`, a pick the region
 * may replace is not searched again: the pick is given, with `wantsDrawn`,
 * since the region would give text the browser may not show. Where what it
 * drew is known, a pick the page's largest listing was added to
 * (`MainContent.picked`), or a content the first search left cards of a
 * listing's template out of (`MainContent.cardsLeftOut`), is searched again
 * too, so that the places of the copy's elements tell which listing or cards
 * the browser drew (`drawingByPlaces`), and those it drew are added;
 * where it is `unknown`, a pick a listing read under the page's heading
 * follows (`MainContent.underHeading`), or a content cards were left out of,
 * is given with `wantsDrawn`, so that what the browser drew of that listing
 * or those cards is asked for. Where a browser drew the page and no search
 * reads what it drew, no card is added, as without them.
 *
 * The render made again with what the browser drew for a render that
 * wanted it (`RenderOptions.madeAgain`) follows a search that handed over,
 * on each of the paths above, to the search with places, whose result was
 * the one given: that render is given no `takeCopy`, and makes only the
 * search with places (`renderPage`).
 */
const findMainContent = Effect.fn("Content.findMainContent")(function*(
  takeCopy: (() => Document | undefined) | undefined,
  page: Document,
  base: URL,
  pageUrl: URL,
  declared: DeclaredContent,
  scriptsRan: boolean,
  copyAgain: ((node: Node) => Node) | undefined,
  mostElements: number,
  drawn: DrawnParts | "unknown" | undefined
) {
  return yield* Effect.gen(function*() {
    const searched = takeCopy === undefined ? undefined : yield* searchWithoutPlaces(
      takeCopy(),
      page,
      base,
      pageUrl,
      declared,
      scriptsRan,
      copyAgain !== undefined,
      mostElements,
      drawn
    )
    return searched ?? (yield* searchWithPlaces(page, base, pageUrl, declared, scriptsRan, copyAgain, drawn))
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({ main: undefined, outcome: { _tag: "Failed", reason: error.reason } as const })
    )
  )
})

/** `searchedWithoutPlaces`, as a step of its own, so that its span records each search it makes. */
const searchWithoutPlaces = Effect.fn("Content.searchWithoutPlaces")(function*(
  copy: Document | undefined,
  page: Document,
  base: URL,
  pageUrl: URL,
  declared: DeclaredContent,
  scriptsRan: boolean,
  withPlaces: boolean,
  mostElements: number,
  drawn: DrawnParts | "unknown" | undefined
) {
  return yield* Effect.try({
    try: () => searchedWithoutPlaces(copy, page, base, pageUrl, declared, scriptsRan, withPlaces, mostElements, drawn),
    catch: unreadable
  })
})

/**
 * What `coverOf` gives for the main content of a copy of `page` that
 * `copyAgain` makes, marked with the places of its parts in `page`
 * (`markPlaces`), so that what `drawn` says the browser drew is read by
 * them (`drawingByPlaces`); made only where `copyAgain` is given and what
 * the browser drew is not unknown (`findMainContent`).
 */
const searchWithPlaces = Effect.fn("Content.searchWithPlaces")(function*(
  page: Document,
  base: URL,
  pageUrl: URL,
  declared: DeclaredContent,
  scriptsRan: boolean,
  copyAgain: ((node: Node) => Node) | undefined,
  drawn: DrawnParts | "unknown" | undefined
) {
  return yield* Effect.try({
    try: () => {
      const copy = copyAgain?.(page)
      const parts = drawn === "unknown" ? undefined : drawn
      if (copy === undefined || !isDocument(copy)) return coverOf(undefined, page, [], base, parts)
      const places = markPlaces(copy, page)
      const main = mainContentOf(copy, base, {
        scriptsRan,
        listings: true,
        pageUrl,
        declared,
        ...(parts === undefined ? {} : { drawing: drawingByPlaces(places, parts) })
      })
      return coverOf(main, page, places, base, parts, copyAgain)
    },
    catch: unreadable
  })
})

/**
 * What `coverOf` gives for Readability's pick in `copy`, read without the
 * places of its parts; undefined, when places can be had (`withPlaces`),
 * for a pick that the region of the page's own heading may replace
 * (`mayTakeHeadingRegion`), which needs them, and is not too little of the
 * page to be taken (`isTooLittle`), which gives the whole page, on a page of
 * no more than `mostElements` elements, or, where what the browser drew is
 * known, a pick the page's largest listing was added to
 * (`MainContent.picked`), or a content cards of a listing's template were
 * left out of (`MainContent.cardsLeftOut`), whose listing or cards those
 * places check against what it drew; for a pick the region may replace on a
 * page whose drawing is `unknown`, one a listing read under the page's
 * heading follows (`MainContent.underHeading`), whose items no main region
 * vouches for, or a content cards were left out of, none of which
 * Readability vouches for, the render with `wantsDrawn`, which says too
 * whether it wants it for those cards alone (`forCardsAlone`); on a page a
 * browser drew where no second search can read what it drew, such a listing
 * is not read, nor such cards added. A function of its own, so
 * that nothing holds the pick, or the copy it was taken from, once it is done.
 * `pageUrl` is the page's own address, and `declared` what its markup
 * declares its content to be.
 */
const searchedWithoutPlaces = (
  copy: Document | undefined,
  page: Document,
  base: URL,
  pageUrl: URL,
  declared: DeclaredContent,
  scriptsRan: boolean,
  withPlaces: boolean,
  mostElements: number,
  drawn: DrawnParts | "unknown" | undefined
) => {
  const withinBound = !holdsMoreElementsThan(page, mostElements)
  // A listing under the page's heading outside its main regions is read where no browser drew the page, or where what
  // it drew of that listing is read in a second search, which a page past the bound, or with no copy to search
  // again, never has: no main region vouches for its items, which a stylesheet may hide.
  const underHeading = drawn === undefined || (withPlaces && withinBound)
  // Cards of a listing's template are added here only where no browser drew the page: where one did, they are added
  // only by a second search that reads what it drew, since Readability vouches for none of them, which a stylesheet
  // may hide.
  const main = copy === undefined
    ? undefined
    : mainContentOf(copy, base, {
      scriptsRan,
      listings: true,
      pageUrl,
      declared,
      underHeading,
      addsCards: drawn === undefined
    })
  const searchAgain = withPlaces && main !== undefined && notContentBecause(main) === undefined &&
    !isTooLittle(main, page) && withinBound
  const mayTakeRegion = searchAgain && mayTakeHeadingRegion(main, page)
  // What the browser drew is read for a listing added to the pick, or for cards of a listing's template left out of
  // the content, only through the places of a second search.
  const listingToCheck = searchAgain && typeof drawn === "object" &&
    (main.picked !== undefined || main.cardsLeftOut === true)
  if (listingToCheck) return undefined
  // A listing read under the page's heading outside its main regions, or cards of a listing's template left out of the
  // content, are given only once what the browser drew of them is asked: no main region vouches for those items, and
  // Readability for none of those cards, which a stylesheet may hide.
  const listingToAsk = searchAgain && drawn === "unknown" &&
    (main.underHeading === true || main.cardsLeftOut === true)
  if (!mayTakeRegion && !listingToAsk) return coverOf(main, page, [], base, undefined)
  if (drawn !== "unknown") return undefined
  // Wanted for the cards alone, the render gives what a render with no cards to add gives.
  const forCardsAlone = !mayTakeRegion && main.underHeading !== true
  return {
    ...coverOf(main, page, [], base, undefined),
    wantsDrawn: true as const,
    ...(forCardsAlone ? { forCardsAlone } : {})
  }
}

/**
 * `value`, held until taken: the first call gives it and lets go of it, so
 * that what its taker changes is held by no one once the taker is done; each
 * later call gives undefined.
 */
const heldUntilTaken = <A>(value: A): () => A | undefined => {
  let held: A | undefined = value
  return () => {
    const taken = held
    held = undefined
    return taken
  }
}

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
 *
 * A page of more than `mostElements` elements, `mostElementsForPlaces`
 * unless given, is not searched a second time (`findMainContent`).
 */
export const renderPage = Effect.fn("Content.renderPage")(function*(
  source: Source,
  options: RenderOptions,
  parsed?: Document,
  mostElements: number = mostElementsForPlaces
) {
  const wanted = new Set(options.formats)
  const rendered: { -readonly [Key in keyof Rendered]?: Rendered[Key] } = {}
  const page = (
    parsedHere: boolean,
    mainContent?: MainContentOutcome,
    warnings: ReadonlyArray<Warning> = []
  ): RenderedPage =>
    mainContent === undefined
      ? { rendered, parsed: parsedHere, warnings }
      : { rendered, parsed: parsedHere, mainContent, warnings }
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
  // What the browser drew, matched to the page as parsed, before anything of it moves; `unknown` where the
  // browser's walk of the page does not agree with the parse's, as for a page it gave unknown.
  const told = options.drawn
  const drawn = told === undefined || !scriptsRan
    ? undefined
    : told === "unknown"
    ? "unknown"
    : yield* Effect.try({ try: () => drawnPartsOf(document, told) ?? "unknown", catch: unreadable })
  const baseElement = baseOf(document, { scripting: scriptsRan })
  const base = baseUrlOf(baseElement, pageUrl)
  // What the page declares itself, read for its main content before cleaning takes out the scripts that hold its
  // linked data.
  const declared = (wanted.has("markdown") || wanted.has("text")) && !options.fullPage
    ? yield* Effect.try({ try: () => declaredContentOf(document, pageUrl, base), catch: unreadable })
    : nothingDeclared
  // A page a browser drew is asked about only up to `mostElementsForDrawing` elements, counted as the browser walks
  // it, before cleaning takes its scripts and styles out; a larger one is not searched again for the region, so that
  // its pick is given alone, with no card of a listing's template (`MainContent.cardsLeftOut`).
  const tooLargeToAsk = drawn === "unknown" && holdsMoreElementsThan(document, mostElementsForDrawing)
  // The text cleaning puts in place of an element the browser drew nothing of is not drawn either.
  const standIn = typeof drawn === "object"
    ? (image: Element, text: Text) => void (drawn.undrawn.has(image) && drawn.standIns.add(text))
    : undefined
  const cleanedWithin = yield* Effect.try({
    try: () => clean(document, base, baseElement, maxFormatsLength, standIn),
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
  // copied: its size is that of the HTML written after the copy, below. The
  // copy is held only until its search takes it (`heldUntilTaken`), so that
  // nothing holds what that search changed once a second copy is searched.
  const wantsMainContent = (wantsMarkdown || wantsText) && !options.fullPage
  const tooDeep = wantsMainContent && deeperThan(document, deepestPageForMainContent)
  // The render made again with what the browser drew makes only the search with places (`findMainContent`), in a copy
  // made as the first would have been (`copyWith`), so it takes no first copy, which, never searched, would only add
  // to what it holds. A page of more elements than that search reads is searched without places, as before, and gives
  // its pick. A render told what the browser drew that is not the one made again searches as before too: without
  // places first, then with them where that first search hands over to it.
  const withPlacesAlone = options.madeAgain === true && typeof drawn === "object" &&
    !holdsMoreElementsThan(document, mostElements)
  const takeCopy = wantsMainContent && !tooDeep && !withPlacesAlone
    ? yield* Effect.try({ try: () => document.cloneNode(true), catch: unreadable }).pipe(
      Effect.filterOrFail(isDocument, () => new UnreadableContent({ reason: "the page could not be copied" })),
      Effect.map(heldUntilTaken)
    )
    : undefined
  // Where scripts ran, what the page loses here and below is kept, so that
  // a second copy can be made as the first was (`copyWith`).
  const lost: Array<TakenOut> = []
  // Where the page is read as no script ran though its scripts ran where its HTML was taken, as `auto` reads a
  // browser's DOM, what its `<noscript>`s held is unwrapped for its Formats, but a reader was shown none of it, as of
  // a `<canvas>`'s fallback: the check for what the Formats warn of reads it as unseen.
  const shownScriptsRan = options.scriptsRan ?? scriptsRan
  const unshownFallbacks = new Set<Node>()
  yield* Effect.try({
    try: () => {
      if (scriptsRan) lost.push(...removeNoscript(document))
      else {
        const unwrapped = unwrapNoscript(document)
        if (shownScriptsRan) { for (const node of unwrapped) unshownFallbacks.add(node) }
      }
    },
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
  const titles = yield* Effect.try({ try: () => removeTitles(document), catch: unreadable })
  lost.push(...titles)
  // The page's title, as a browser takes it, its first: the check reads a side panel as content only where it holds
  // the heading that names the page by it.
  const title = titles[0] === undefined ? undefined : collapseWhiteSpace(titles[0].element.textContent ?? "").trim()

  const { outcome, wantsDrawn, forCardsAlone } = yield* coveredFormats(
    {
      document,
      base,
      pageUrl,
      declared,
      scriptsRan,
      lost,
      mostElements: tooLargeToAsk ? 0 : mostElements,
      drawn,
      wanted: { markdown: wantsMarkdown, text: wantsText },
      search: !wantsMainContent
        ? "fullPage"
        : cleaned === undefined || cleaned.length > largestPageForMainContent
        ? "tooLarge"
        : tooDeep
        ? "tooDeep"
        : takeCopy ?? "withPlaces"
    },
    budget,
    rendered
  )
  // Read once Markdown and text are made, and the main content found for them let go: the page may be searched again.
  // Not in a render that wants what the browser drew, which a render with it is to replace: the check is made in the
  // render given, after the time for asking the browser, so that it spends none of that time. But for one that wants
  // it only for cards of a listing's template, which it leaves out: it gives what a render with none to add gives, and
  // makes the check such a render makes, which it gives where the browser cannot say what it drew.
  const warnedOf = options.warningsFor?.includes("markdown") === true
    ? "markdown"
    : options.warningsFor?.includes("text") === true
    ? "text"
    : undefined
  const given = warnedOf === undefined ? undefined : rendered[warnedOf]
  const checked =
    (!wantsDrawn || forCardsAlone) && given !== undefined && warnedOf !== undefined && outcome._tag === "Outcome" &&
      outcome.outcome === "found"
      ? yield* Effect.timed(warningsOf(
        { format: warnedOf, made: given },
        document,
        { base, pageUrl, declared, scriptsRan, shownScriptsRan, unshownFallbacks, lost, mostElements, title }
      ))
      : undefined
  const result = page(parsedHere, outcome, checked?.[1] ?? [])
  return {
    ...result,
    ...(checked === undefined ? {} : { warningsMs: Duration.toMillis(checked[0]) }),
    ...(wantsDrawn ? { wantsDrawn: true as const } : {})
  }
})

/** What `coveredFormats` reads a cleaned page with. */
interface Covering {
  /** The cleaned page, without its `<noscript>`s and `<title>`s. */
  readonly document: Document
  /** The URL the page's relative URLs resolve against. */
  readonly base: URL
  /** The page's own URL (`findMainContent`). */
  readonly pageUrl: URL
  /** What the page's markup declares its content to be (`declaredContentOf`), read before it was cleaned. */
  readonly declared: DeclaredContent
  /** Whether the page's scripts ran, as its Mode says. */
  readonly scriptsRan: boolean
  /** What the page lost as it was cleaned, so that a copy of it can be made as it was (`copyWith`). */
  readonly lost: ReadonlyArray<TakenOut>
  /** The most elements a page may hold to be searched a second time (`findMainContent`). */
  readonly mostElements: number
  /** What the browser drew of the page, matched to its parse (`findMainContent`). */
  readonly drawn: DrawnParts | "unknown" | undefined
  /** The Formats asked for of the two. */
  readonly wanted: { readonly markdown: boolean; readonly text: boolean }
  /**
   * How to find what they cover: the copy that the search for the main
   * content takes; `withPlaces`, for the search with places alone, which
   * makes its own copy (`findMainContent`); or why it is not searched for,
   * so that they give the whole page.
   */
  readonly search: (() => Document | undefined) | "withPlaces" | "fullPage" | "tooLarge" | "tooDeep"
}

/**
 * Markdown and text of a cleaned page, as `covering` says, its main content
 * or the whole page, each counted against `budget` as it is made, and put in
 * `rendered`, in that order, how its main content was found, whether the
 * render wants what the browser drew (`RenderedPage.wantsDrawn`), and whether
 * it wants it only for cards of a listing's template it left out
 * (`MainContent.cardsLeftOut`), so that it gives what a render with no cards
 * to add gives. A function
 * of its own, so that nothing holds the main content found, or the copy it
 * was found in, once they are made.
 */
const coveredFormats = Effect.fn("Content.coveredFormats")(function*(
  covering: Covering,
  budget: ReturnType<typeof allowance>,
  rendered: { -readonly [Key in keyof Rendered]?: Rendered[Key] }
) {
  const { document, base, pageUrl, declared, scriptsRan, lost, mostElements, drawn, wanted, search } = covering
  const found = typeof search === "string" && search !== "withPlaces"
    ? wholePage(search)
    : yield* findMainContent(
      search === "withPlaces" ? undefined : search,
      document,
      base,
      pageUrl,
      declared,
      scriptsRan,
      scriptsRan ? (node) => copyWith(node, lost) : undefined,
      mostElements,
      drawn
    )
  const { main } = found
  // What was given before the region of the page's heading, where the region is given with it.
  const before = "before" in found ? found.before : undefined
  // Markdown and text of `element` under `heading`, each with what `given`, what was given before, gives, made by the
  // same functions, only to hold that each of its blocks is in what is given. Markdown too long to be written out
  // before failed as too long: it gave none.
  const formatsOf = (
    element: Element,
    heading: string | undefined,
    given: { readonly element: Element; readonly heading: string | undefined } | undefined
  ) =>
    Effect.gen(function*() {
      const markdown = wanted.markdown
        ? yield* Effect.try({
          try: () => {
            const made = markdownOf(element, heading, scriptsRan)
            return {
              made,
              given: made === undefined || given === undefined
                ? undefined
                : markdownOf(given.element, given.heading, scriptsRan)
            }
          },
          catch: madeTooLong("markdown")
        })
        : undefined
      if (markdown !== undefined && markdown.made === undefined) return yield* tooLong("markdown")
      const text = wanted.text
        ? yield* Effect.try({
          try: () => ({
            made: textFor(element, heading),
            given: given === undefined ? undefined : textFor(given.element, given.heading)
          }),
          catch: madeTooLong("text")
        })
        : undefined
      return { markdown, text }
    })
  const regionElement = main?.element ?? bodyOf(document)
  const regionHeading = main === undefined || "holdsHeading" in found ? undefined : headingFor(document, main)
  const regionFormats = yield* formatsOf(regionElement, regionHeading, before)
  // Where what the browser did not draw was cut from the region, a block of the pick given more often than the pick
  // gives it, as a line of the page's header that says what a block says once a hidden word after it is cut, gives the
  // pick alone, as where the region is not given. Where a listing was added to the pick, only the blocks of the pick
  // as Readability gave it (`MainContent.picked`) are read so: a block the listing's copy alone holds, as a section's
  // heading the page shows above a gallery and again above the grid, is no block of the pick given twice.
  const picked = before?.pick.picked
  // Markdown is read here as the writer gives text inside a list item, a cell, a heading, a caption or a link, run
  // together, as the decision was measured, so that writing apart what the page shows apart makes no line of the
  // page's header, as an address in two blocks, the same block as one the content gives once, and so gives the pick
  // alone where the region was given before.
  const markdownAsWritten = (element: Element, heading: string | undefined) =>
    Effect.try({ try: () => markdownOf(element, heading, scriptsRan, "asWritten"), catch: madeTooLong("markdown") })
  const givenTwice = before !== undefined && typeof drawn === "object" && (
    (regionFormats.markdown !== undefined && givesTwice(
      {
        made: yield* markdownAsWritten(regionElement, regionHeading),
        given: yield* markdownAsWritten(before.element, before.heading)
      },
      picked === undefined ? undefined : yield* markdownAsWritten(picked, before.heading)
    )) || (regionFormats.text !== undefined && givesTwice(
      regionFormats.text,
      picked === undefined
        ? undefined
        : yield* Effect.try({ try: () => textFor(picked, before.heading), catch: madeTooLong("text") })
    ))
  )
  const formats = givenTwice && before !== undefined
    ? yield* formatsOf(before.pick.element, headingFor(document, before.pick), undefined)
    : regionFormats
  if (formats.markdown !== undefined) {
    const { given, made = "" } = formats.markdown
    const markdown = given === undefined ? made : withBlocksOf(made, given)
    yield* budget.take("markdown", jsonLength(markdown))
    rendered.markdown = markdown
  }
  if (formats.text !== undefined) {
    const { given, made } = formats.text
    const text = given === undefined ? made : withBlocksOf(made, given)
    yield* budget.take("text", jsonLength(text))
    rendered.text = text
  }
  return { outcome: found.outcome, wantsDrawn: "wantsDrawn" in found, forCardsAlone: "forCardsAlone" in found }
})

/** What `warningsOf` reads a cleaned page with, beside the page itself. */
interface LeftOutReading {
  /** The URL the page's relative URLs resolve against. */
  readonly base: URL
  /** The page's own URL, which the names of its listed items read (`mainContentOf`). */
  readonly pageUrl: URL
  /** What the page's markup declares its content to be (`mainContentOf`). */
  readonly declared: DeclaredContent
  /** Whether the page's scripts ran, as its Mode says, for how it is searched for its main content. */
  readonly scriptsRan: boolean
  /** Whether its scripts ran where its HTML was taken, for what its reader was shown (`RenderOptions.scriptsRan`). */
  readonly shownScriptsRan: boolean
  /**
   * What the page's `<noscript>`s held, unwrapped where it is read as no
   * script ran though its scripts ran where its HTML was taken: its reader
   * was shown none of it.
   */
  readonly unshownFallbacks: ReadonlySet<Node>
  /** The page's title, which names its own heading (`textBesideFrameOf`); none where it has no `<title>`. */
  readonly title: string | undefined
  /** What the page lost as it was cleaned, so that a copy of it can be made as it was (`copyWith`). */
  readonly lost: ReadonlyArray<TakenOut>
  /** The most elements a page may hold to be searched a second time (`mostElementsForPlaces`). */
  readonly mostElements: number
}

/**
 * What the main content `given` gives, as Markdown or as text, the Format
 * the caller is given (`FormatOptions.warningsFor`), warns of, given the
 * share of the words `page`, cleaned and without its `<noscript>`s and
 * `<title>`s, shows outside its frame that it holds (`shareOfPageGiven`):
 * `headingContentLeftOut`, where it leaves out most of what the page shows
 * under its own heading; and `smallShareOfPage`, where that share is small
 * (`holdsSmallShare`), whatever the page's heading. What a reader sees is
 * read by one rule for the whole check, the share, the heading and the part
 * under it (`unseenByReaderIn`), given what a browser never draws as
 * `reading.shownScriptsRan` says (`unshownWhere`), and what
 * `reading.unshownFallbacks` holds. The part under the heading is read only
 * where the share is under half (`mayLeaveOut`), and on a page of no more
 * than `reading.mostElements` elements, since it is found by a second search
 * (`searchUnderHeading`). Measured on 3,982 pages a browser read, a sixth of
 * them passed that gate, and the search took them 43.2 ms at the median and
 * 146 ms at the 90th percentile, 1.5 s at most, before the gate read what a
 * page marks hidden behind a modal dialog, which looks at every element once
 * more. A share that cannot be read gives no warning; a search that fails,
 * as a search can, gives no `headingContentLeftOut`.
 */
const warningsOf = Effect.fn("Content.warningsOf")(function*(
  given: { readonly format: "markdown" | "text"; readonly made: string },
  page: Document,
  reading: LeftOutReading
) {
  const gated = Effect.try({
    try: () => {
      const neverDrawn = unshownWhere(reading.shownScriptsRan)
      const unseenByReader = unseenByReaderIn(
        page,
        (node) => neverDrawn(node) || reading.unshownFallbacks.has(node)
      )
      const words = given.format === "markdown" ? readerWordsOf(given.made) : comparableWordsIn(given.made)
      const share = shareOfPageGiven(words, bodyOf(page), unseenByReader, reading.title)
      return {
        words,
        unseenByReader,
        small: holdsSmallShare(share),
        search: mayLeaveOut(share) && !holdsMoreElementsThan(page, reading.mostElements)
      }
    },
    catch: unreadable
  })
  return yield* Effect.flatMap(gated, ({ search, small, unseenByReader, words }) =>
    (search
      ? searchUnderHeading(words, page, reading, unseenByReader).pipe(Effect.catch(() => Effect.succeed(false)))
      : Effect.succeed(false)).pipe(
        Effect.map((leftOut): ReadonlyArray<Warning> => [
          ...(leftOut ? ["headingContentLeftOut" as const] : []),
          ...(small ? ["smallShareOfPage" as const] : [])
        ])
      )).pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<Warning>>([])))
})

/**
 * Whether a main content whose words are `given` leaves out most of what
 * `page` shows under its own heading (`leavesOut`), what a reader sees read
 * as `unseenByReader` (`unseenByReaderIn`) says: the page is searched for its
 * main content again, as `reading.scriptsRan` says, in a copy that
 * `copyWith` makes of it and `reading.lost`, marked with its elements'
 * places (`markPlaces`), so that the part under the heading can be found
 * around the pick's parts (`ownHeadingRegionOf`), and what it shows read as
 * the page's text outside its frame is (`regionTextOf`). A search that finds
 * no main content, or one Markdown and text do not take
 * (`notContentBecause`), finds none.
 */
const searchUnderHeading = Effect.fn("Content.searchUnderHeading")(function*(
  given: ReadonlyArray<string>,
  page: Document,
  { base, pageUrl, declared, scriptsRan, lost, title }: LeftOutReading,
  unseenByReader: (node: Node) => boolean
) {
  return yield* Effect.try({
    try: () => {
      const copy = copyWith(page, lost)
      if (!isDocument(copy)) return false
      const places = markPlaces(copy, page)
      if (places.length === 0) return false
      const main = mainContentOf(copy, base, { scriptsRan, listings: true, pageUrl, declared })
      if (main === undefined || notContentBecause(main) !== undefined) return false
      const region = ownHeadingRegionOf(main, page, places, unseenByReader)
      return region !== undefined && leavesOut(given, regionTextOf(region, unseenByReader, title))
    },
    catch: unreadable
  })
})

/**
 * The main content Markdown and text would find in `document`, a page parsed
 * as its Formats parse it, read as `mode` reads it, left as it is, with the
 * heading they would put above it: found as `renderPage` finds it, in a
 * cleaned copy, before Markdown and text give the whole page for a sliver of
 * it (`leastMainContentCharacters`), and Readability's pick even where they
 * give the listing that pick is one item of, but without what closed
 * `<details>` fold (`removeFolded`), in the copy searched and in the page the
 * heading is read from, so that both hold only what a reader sees. None when the search finds none, or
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
    // Readability's pick, before a listing takes its place: the Verdict asks of it whether it is a short notice.
    const main = mainContentOf(copy, base, { scriptsRan, listings: false, pageUrl, declared: nothingDeclared })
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
 * its Formats read it, and keeps that parse for them. `scriptsRan` says
 * whether the page's scripts ran where its HTML was taken, for what a
 * browser that runs them never shows (`PageSignals.frameOnly`).
 */
export const inspectPage = Effect.fn("Content.inspectPage")(function*(
  source: Source,
  mode: ResolvedMode,
  scriptsRan: boolean
) {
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
  const signals = yield* Effect.try({
    try: () => signalsOf(document, mainContent, scriptsRan),
    catch: madeTooLong("verdictText")
  })
  const inspected: InspectedPage = { signals, parsed: formatsParse }
  return inspected
})
