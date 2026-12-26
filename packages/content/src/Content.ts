// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Context, Duration, Effect, Layer, type Scope, Semaphore } from "effect"
import { maxFormatsLength, type ResolvedMode, type Warning } from "xrio-contract"
import {
  type CheckedFormats,
  type Completeness,
  completenessOf,
  type MeasuredRead,
  measuredReadOf
} from "./Completeness.ts"
import {
  type CoverageAsked,
  type CoverageRead,
  coverageRead,
  type DocumentBody,
  type DocumentInputsRead,
  documentInputsRead,
  type LookInputsAsked,
  type LookInputsRead,
  lookInputsRead,
  type Mark,
  type MarkInputsAsked,
  type MarkInputsRead,
  markInputsRead
} from "./CompleteReadText.ts"
import type { Drawing } from "./Drawn.ts"
import { FormatsTooLong, type ReadFailure, type UnreadableContent, type UnreadablePdf } from "./Errors.ts"
import {
  type DrawnOptions,
  type FormatOptions,
  inspectPage,
  type MainContentOutcome,
  type Rendered,
  type RenderedPage,
  type RenderOptions,
  renderPage,
  type Source
} from "./Reading.ts"
import type { PageSignals } from "./Signals.ts"
import * as Workers from "./Workers.ts"

export type { CheckedFormats, Completeness, Incompleteness, MeasuredRead, ReadLength } from "./Completeness.ts"
export { leastCompleteCharacters } from "./Completeness.ts"
export type {
  CoverageAsked,
  CoverageRead,
  DocumentBody,
  DocumentInputsRead,
  LookInputsAsked,
  LookInputsRead,
  MarkInputsAsked,
  MarkInputsRead
} from "./CompleteReadText.ts"
export { type Drawing, DrawnPage, namesHashOf, renderedAttributesOf, textsHashOf, type WalkedText } from "./Drawn.ts"
export {
  FormatsTooLong,
  type PageRefused,
  PageTooDeep,
  PageTooLarge,
  PageTooManyElements,
  ReadFailure,
  refusalMessage,
  refusalOf,
  UnreadableContent,
  UnreadablePdf
} from "./Errors.ts"
export { parseDocument } from "./Parsing.ts"
export type { FormatOptions, Rendered, RenderOptions, Source } from "./Reading.ts"
export { bytesToTell, isDownload, isPdf, mayBePdf, readServed } from "./Served.ts"
export type { Served, ServedResponse } from "./Served.ts"
export { captchaSelector, drawnCaptchaAtLeast, drawnCaptchaSelector, fewLinks, refreshDelayOf } from "./Signals.ts"
export type { PageSignals } from "./Signals.ts"
export { comparableWordsOf } from "./Words.ts"

/** How `Content.inspect` reads a page. */
export interface InspectOptions {
  /** The Mode the page is read as. */
  readonly mode: ResolvedMode
  /**
   * Whether the page's scripts ran where its HTML was taken, so that what a
   * browser that runs them never shows is not counted as shown, by its
   * signals and by what its render warns of (`RenderOptions.scriptsRan`):
   * true for a browser's DOM, though it is read as `http` Mode reads a
   * document; by default, true in every Mode but `http`.
   */
  readonly scriptsRan?: boolean
}

/**
 * A page measured for its Verdict, which keeps the parse its first render
 * cleans, so that a page read once is parsed no more than its Formats need.
 * In every browser Mode, and in `http` Mode for a page whose parse made no
 * `<noscript>` element, kept in the document or not, that is the parse its
 * signals were read from. In `http` Mode for any other page, whose Formats
 * parse it with scripting off into another tree, the inspection makes that
 * parse too and keeps it, but none when that parse passes `maxPageDepth`,
 * which its render then meets. Any later render parses the page again.
 */
export interface Inspected {
  /** What the whole page shows, for judging its Verdict. */
  readonly signals: PageSignals
  /**
   * The page in the requested Formats, as the Mode it was inspected for
   * reads it, and, for the region around the page's own heading, as
   * `drawing` says the browser drew it: a page a browser drew is rendered
   * without the region first, and rendered again with it, once the browser
   * is asked what it drew, only where the region may be given. With what
   * the Formats `options.warningsFor` names warn of (`Formatted`).
   */
  readonly render: (options: FormatOptions, drawing: Drawing) => Effect.Effect<Formatted, ReadFailure>
}

/**
 * A page in the requested Formats, and what those the caller is given warn
 * of (`FormatOptions.warningsFor`): `headingContentLeftOut`, where Markdown
 * or text of the main content leave out most of what the page shows under
 * its own heading, and `smallShareOfPage`, where they hold a small share of
 * what the page shows outside its frame. None when not asked.
 */
export interface Formatted {
  readonly rendered: Rendered
  readonly warnings: ReadonlyArray<Warning>
}

/**
 * How many times what a page's first render took must be left before the
 * time for asking the browser ends for the render again to start: that
 * render makes the search that reads what the browser drew, and took 1.2
 * times the first at the median on the saved pages a browser read that take
 * it, and 0.7 to 1.2 times it on made-up pages of 15,000 to 150,000
 * elements, and a render on the Engine's own thread, with no worker, cannot
 * be stopped once it starts.
 */
const secondRenderTimes = 4

/** Whether a render's Formats ask what they warn of, as `renderPage` checks it (`FormatOptions.warningsFor`). */
const warnsOf = (formats: FormatOptions): boolean =>
  formats.warningsFor?.includes("markdown") === true || formats.warningsFor?.includes("text") === true

/**
 * Renders a page with `renderWith`, told what the browser drew of it as
 * `drawing` says: with nothing for HTML no browser drew; for one a browser
 * drew, as `unknown` first, and again with what the browser drew only where
 * that first render wants it (`RenderedPage.wantsDrawn`) and the browser
 * says. The first render is given where the browser cannot say, where the
 * render with what it drew fails, as where its Formats are too long, where no
 * more than `secondRenderTimes` what the first render took is left of
 * `drawing.msLeft` once it has, and where that time runs out first, which
 * stops the ask and a render in a worker. A first render that wants what the
 * browser drew makes no check for what its Formats warn of, so that the
 * check, itself a search of the page, spends none of that time: the render
 * with what the browser drew makes it; but one that wants it only for cards
 * of a listing's template, which it leaves out, gives what a render with no
 * cards to add gives, and makes its check. Where the browser gives no answer
 * and the Formats' warnings are asked for (`warns`), the first render is made
 * again, the one given in its place (`RenderOptions.givenInPlace`), which
 * makes the check, where it made none and the time left allows a render
 * again, as for the render with what the browser drew. Each ask
 * is logged, and each page whose region is then not given, with why, so that
 * how often each happens can be read. A page's number of elements bounds
 * the ask only where the search that reads the answer would read none, past
 * the elements its places are kept for (`mostElementsForPlaces`), whose page
 * asks nothing; otherwise the time left bounds the ask and the render again,
 * as above, and the Engine sets aside an answer larger than it reads or that
 * comes too late. Measured on made-up pages whose cards were left
 * out, asking and rendering again added about 0.25 to 0.45 seconds at 15,000
 * elements, 0.9 to 1.6 at 50,000 and 2.9 to 4.9 at 150,000.
 */
const renderedAsDrawn = Effect.fn("Content.renderedAsDrawn")(function*(
  renderWith: (told: DrawnOptions) => Effect.Effect<RenderedPage, ReadFailure>,
  drawing: Drawing,
  warns: boolean
) {
  if (drawing._tag === "NoBrowser") return yield* renderWith({})
  const startedAt = yield* Clock.currentTimeMillis
  const first = yield* renderWith({ drawn: "unknown" })
  if (first.wantsDrawn !== true) return first
  const firstMs = (yield* Clock.currentTimeMillis) - startedAt
  yield* Effect.logInfo("The browser is asked what it drew, for the region around the page's heading")
  const notGiven = (why: string) =>
    Effect.logInfo(`${why}, so the region around the page's heading is not given`).pipe(Effect.as(first))
  const again = Effect.gen(function*() {
    const drawn = yield* drawing.drawn
    if (drawn === undefined) {
      // Logged whichever render is given: the region is not given either way.
      yield* notGiven("The browser was not asked, as too little time was left, or could not say what it drew")
      if (!warns || first.warningsMs !== undefined || (yield* drawing.msLeft) <= secondRenderTimes * firstMs) {
        return first
      }
      // The render given in place of the one with what the browser drew makes the check for its warnings; it gives the
      // first's Formats, and the first where it fails.
      const given = yield* renderWith({ drawn: "unknown", givenInPlace: true }).pipe(
        Effect.catch(() => Effect.succeed(undefined))
      )
      return given ?? first
    }
    if ((yield* drawing.msLeft) <= secondRenderTimes * firstMs) {
      return yield* notGiven("Too little time is left to render the page again with what the browser drew")
    }
    // A render with the region that fails, as one whose Formats are then too long, gives the first in its place.
    const second = yield* renderWith({ drawn, madeAgain: true }).pipe(Effect.catch(() => Effect.succeed(undefined)))
    if (second === undefined) return yield* notGiven("The render with what the browser drew failed")
    if (second.wantsDrawn !== true) return second
    return yield* notGiven("What the browser drew is not of the page's HTML as parsed")
  })
  const msLeft = yield* drawing.msLeft
  const outOfTime = Effect.sleep(Duration.millis(msLeft)).pipe(
    Effect.andThen(notGiven("The time for asking the browser what it drew ran out"))
  )
  return yield* Effect.raceFirst(again, outOfTime)
})

/**
 * Turns a page's HTML into Formats: Markdown and text of its main content or
 * of the whole page, cleaned HTML, the HTML it was given, its links and its
 * metadata. Also measures what a page shows, the signals its Verdict is
 * judged by, and reads a PDF's text as a page to render.
 */
export class Content extends Context.Service<Content, {
  /**
   * Makes the requested Formats of a page. Any Format but `rawHtml` is made
   * from the page's parse, so a render that asks for one fails with
   * `PageTooDeep` for a page that holds more elements open inside one another
   * than `maxPageDepth`, and with `PageTooManyElements` for one whose parse
   * makes more than `maxPageElements` gives for its length, as an
   * inspection, which always parses, does. It fails with `FormatsTooLong`
   * when they would be longer than one result holds (`maxFormatsLength`),
   * and, read in a worker, with `PageTooLarge` when the page alone takes more
   * memory than a worker has.
   */
  readonly render: (source: Source, options: RenderOptions) => Effect.Effect<Rendered, ReadFailure>
  /**
   * Measures what the whole page shows, for judging its Verdict, as read in
   * `mode`, and keeps the page's parse for its render, where the render can
   * use it (see `Inspected`), until the scope closes (`InspectOptions`). It
   * fails with
   * `FormatsTooLong` for a page whose HTML is longer than Content parses
   * (`page`), or whose shown text, normalized for its Verdict as one string,
   * is longer than JavaScript holds (`verdictText`).
   */
  readonly inspect: (
    source: Source,
    options: InspectOptions
  ) => Effect.Effect<Inspected, ReadFailure, Scope.Scope>
  /**
   * Whether a read of a page's served document is complete, as a browser's
   * read of the page, with its scripts run, would be: `source`, the document
   * as `http` Mode reads it, and `formats`, its Formats rendered in `http`
   * Mode, among them its Markdown and its metadata, whose title it reads.
   * A read is complete when each of these holds, and otherwise incomplete
   * for the first that does not, as `Incompleteness` names them:
   * - at least half of the title's words, runs of three or more letters in
   *   any case, are in its Markdown or the drawn text it left out, the
   *   title line Content puts on top counted only when the page shows that
   *   heading itself (a title with no such word passes);
   * - its Markdown's body, without that title line, its links read as their
   *   text and its white space collapsed, less what it holds only from text
   *   the page hides or holds in `<noscript>`, together with the drawn text
   *   the main content left out that a reader is shown, holds at least
   *   `leastCompleteCharacters` characters;
   * - the Markdown it would return holds no text left for scripts to fill;
   * - its main content is no sliver of the text the page draws, hidden text
   *   included: under 1,000 characters and under a quarter of it;
   * - no listing, outside a dialog, declares after its last item that it has
   *   more to load: an element with `hx-get`, or a custom element of another
   *   tag than its items, that names a page of the same site to load, or
   *   empty items that name a placeholder's class.
   *
   * The drawn text the main content left out is what a browser running
   * scripts draws of the page's body, outside scripts, styles, templates,
   * `<noscript>` and SVG, that reads as prose and that the Markdown does not
   * hold, word for word. A complete read's Formats are `formats` with the
   * part of that text a reader is shown after its Markdown and its text,
   * when it has any, under a heading of their own, each text on a line of
   * its own; its other Formats are as given.
   *
   * Only the document's own markup is read: what its elements, attributes
   * and classes say, never a site's name. The page is parsed again, as a
   * render parses it, within the same bounds, and fails as a render does
   * for a page past them, and with `FormatsTooLong` when the left-out text
   * would make the Formats longer than one result holds.
   */
  readonly checkCompleteness: (source: Source, formats: CheckedFormats) => Effect.Effect<Completeness, ReadFailure>
  /**
   * A page's Formats as `checkCompleteness` reads them, with what it measured
   * on the way, whatever it decided: its Formats with the left-out text, as
   * a complete read gives them, whether those are longer than one result
   * holds, and the lengths the check holds a read to. The score that decides
   * whether `auto` may return a read early reads them all.
   */
  readonly measureRead: (source: Source, formats: CheckedFormats) => Effect.Effect<MeasuredRead, ReadFailure>
  /**
   * The inputs of the Engine's score that decides whether `auto` may return
   * a read early that are read from the text of a page's main document: its
   * body, as the Engine read it, and its read's Markdown as `measureRead`
   * gives it (`CompleteReadText.documentTextInputs`), as numbers alone, with
   * its markup's length, its read's count of runs and its markup's count of
   * characters. Read where a page's
   * read is, in a worker for a page that would hold the calling thread.
   */
  readonly readDocumentInputs: (body: DocumentBody, markdown: string) => Effect.Effect<DocumentInputsRead, ReadFailure>
  /**
   * The inputs of that score at the read of a page's DOM about `mark` ms
   * after its body's end that are read from its text, set against the read
   * before it and its document's (`CompleteReadText.markTextInputs`), as
   * numbers alone, with its read's count of runs. Read where a page's read
   * is, as `readDocumentInputs` is.
   */
  readonly readMarkInputs: (mark: Mark, asked: MarkInputsAsked) => Effect.Effect<MarkInputsRead, ReadFailure>
  /**
   * What a second look of that score, about 500 ms after a page's body
   * end, reads of its read of the page's HTML then: its read's count of runs
   * and its HTML's count of characters (`CompleteReadText.lookInputsRead`),
   * as numbers alone. Read where a page's read is, as `readDocumentInputs`
   * is.
   */
  readonly readLookInputs: (asked: LookInputsAsked) => Effect.Effect<LookInputsRead, ReadFailure>
  /**
   * How much of a browser's read of a page an early read of it holds
   * (`CompleteReadText.coverageRead`): the share of the browser's read's
   * runs that are the early read's too, none when it has none. Read where a
   * page's read is, as `readDocumentInputs` is.
   */
  readonly readCoverage: (asked: CoverageAsked) => Effect.Effect<CoverageRead, ReadFailure>
  /**
   * The text of a PDF, given as its bytes, as an HTML document to render:
   * its headings, paragraphs and lists, in reading order, read from how its
   * text is laid out, with the title and the language it names. Text in
   * images is not read, so a PDF with no text of its own is a document with
   * an empty body. Fails with `UnreadablePdf` for a PDF that needs a
   * password to open, or that is too damaged to read, or too large: one
   * that runs its reader past its memory (`pdfReaders`).
   */
  readonly readPdf: (body: Uint8Array) => Effect.Effect<string, UnreadablePdf | UnreadableContent>
}>()("xrio/content/Content") {}

/**
 * The worker processes that read PDFs (`Workers.make`), apart from those
 * that read pages, so that pdf.js loads only where PDFs are read. Two read
 * at once, each one PDF at a time: Fetches run side by side, ten in a
 * request of several URLs and more in a Batch, and each reader can take its
 * memory; the others wait, within their requests' time. Each starts when a
 * PDF first needs it.
 *
 * Each reader's watch ends it once a sample of its resident memory, taken
 * every 10 ms, its JavaScript heap included, is past 2 GiB: pdf.js keeps
 * the file and the streams it inflates in buffers outside the heap, which a
 * small PDF can make gigabytes. The watch sees memory only at the instant it
 * samples: a peak between two samples that has gone by the next is not seen,
 * and on macOS resident memory leaves out what the system has compressed,
 * so the 2 GiB is the threshold the samples are held to, not a ceiling. On
 * Linux the reader also runs under a limit on its writable memory, twice
 * the budget plus 1.5 GiB (5.5 GiB here), which is enforced: an allocation
 * it refuses fails that PDF as too large, the reader going on. A PDF whose
 * reader ran out of memory, by its watch, its heap or that limit, fails as
 * too large, `invalid_request` for its Fetch; a reader that ended is
 * replaced for the PDFs after it, and other Fetches go on, so long as the
 * machine, or the container the Engine shares with its readers, has room for
 * the Engine, its browser and both readers.
 */
const pdfReaders = Workers.make({ size: 2, memoryMiB: 2048, startFirst: false })

/**
 * Records on the span of the render whether it parsed the page itself
 * (`content.parsed`), rather than taking its inspection's parse, how
 * Markdown and text found what to cover, what its Formats warn of
 * (`content.warnings`) and how long that check took
 * (`content.warningsMs`), and logs a failure to find the main content, since
 * they then cover the whole page.
 */
const recorded = Effect.fnUntraced(function*(page: RenderedPage): Effect.fn.Return<Formatted> {
  yield* Effect.annotateCurrentSpan("content.parsed", page.parsed)
  const outcome: MainContentOutcome | undefined = page.mainContent
  if (outcome?._tag === "Outcome") yield* Effect.annotateCurrentSpan("content.mainContent", outcome.outcome)
  if (page.warnings.length > 0) yield* Effect.annotateCurrentSpan("content.warnings", page.warnings.join(" "))
  if (page.warningsMs !== undefined) yield* Effect.annotateCurrentSpan("content.warningsMs", page.warningsMs)
  if (outcome?._tag === "Failed") {
    yield* Effect.annotateCurrentSpan("content.mainContent", "failed")
    yield* Effect.logWarning("Readability failed, so Markdown and text cover the whole page").pipe(
      Effect.annotateLogs({ reason: outcome.reason })
    )
  }
  return { rendered: page.rendered, warnings: page.warnings }
})

/**
 * Renders a page as `render` does, and records it on the span
 * `Content.render`, with what its Formats warn of (`Formatted`).
 */
const formattedBy = <E>(render: Effect.Effect<RenderedPage, E>) =>
  render.pipe(Effect.flatMap(recorded), Effect.withSpan("Content.render"))

/** Renders a page as `formattedBy` does, the page in its Formats alone. */
const renderedBy = <E>(render: Effect.Effect<RenderedPage, E>) =>
  formattedBy(render).pipe(Effect.map(({ rendered }) => rendered))

/**
 * Fails a page whose HTML is longer than `maxFormatsLength` characters, before
 * it is parsed or handed to a worker: no result can hold its Formats but by
 * leaving most of it out, and its parse alone can take more memory than a
 * worker has, as a page of 100 MiB does.
 */
const refuseUnparsable = (source: Source): Effect.Effect<void, FormatsTooLong> =>
  source.html.length > maxFormatsLength
    ? Effect.fail(new FormatsTooLong({ passed: "page", maxLength: maxFormatsLength }))
    : Effect.void

/**
 * An inspected page as the calling process holds it: its signals, and the
 * render of the parse its inspection kept, as `mode` reads it and told
 * whether its scripts ran (`RenderOptions.scriptsRan`), each run inside
 * `around`; the first render takes the parse.
 */
const heldInThisProcess = (
  source: Source,
  { mode, scriptsRan }: { readonly mode: ResolvedMode; readonly scriptsRan: boolean },
  { signals, parsed }: { readonly signals: PageSignals; readonly parsed: Document | undefined },
  around: <A, E, R>(render: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (render) => render
) => {
  let held = parsed
  return {
    signals,
    render: (formats: FormatOptions, told: DrawnOptions) =>
      around(Effect.suspend(() => {
        const document = held
        held = undefined
        return renderPage(source, { ...formats, mode, scriptsRan, ...told }, document)
      }))
  }
}

/**
 * Records where a read of the score's inputs ran on its span, so that a trace
 * tells the calling thread's time from a worker's.
 */
const ranIn = (where: "thread" | "worker") => Effect.annotateCurrentSpan("content.ranIn", where)

/** Reads pages in the calling process, as `layer` does. */
const inTheCallingProcess = {
  render: (source: Source, options: RenderOptions) =>
    Effect.andThen(refuseUnparsable(source), renderedBy(renderPage(source, options))),
  checkCompleteness: (source: Source, formats: CheckedFormats) =>
    Effect.andThen(refuseUnparsable(source), completenessOf(source, formats)),
  measureRead: (source: Source, formats: CheckedFormats) =>
    Effect.andThen(refuseUnparsable(source), measuredReadOf(source, formats)),
  readDocumentInputs: Effect.fn("Content.readDocumentInputs")((body: DocumentBody, markdown: string) =>
    Effect.sync(() => documentInputsRead(body, markdown))
  ),
  readMarkInputs: Effect.fn("Content.readMarkInputs")((mark: Mark, asked: MarkInputsAsked) =>
    Effect.sync(() => markInputsRead(mark, asked))
  ),
  readLookInputs: Effect.fn("Content.readLookInputs")((asked: LookInputsAsked) =>
    Effect.sync(() => lookInputsRead(asked))
  ),
  readCoverage: Effect.fn("Content.readCoverage")((asked: CoverageAsked) => Effect.sync(() => coverageRead(asked))),
  inspect: (source: Source, { mode, scriptsRan = mode !== "http" }: InspectOptions) =>
    Effect.andThen(refuseUnparsable(source), inspectPage(source, mode, scriptsRan)).pipe(
      Effect.map((inspected): Inspected => {
        const held = heldInThisProcess(source, { mode, scriptsRan }, inspected)
        return {
          signals: held.signals,
          render: (formats, drawing) =>
            formattedBy(renderedAsDrawn((told) => held.render(formats, told), drawing, warnsOf(formats)))
        }
      }),
      Effect.withSpan("Content.inspect")
    )
}

/**
 * The Content service, working in the calling process, whose thread each
 * page holds while it is read. An inspected page holds its parse in memory
 * until nothing refers to it. PDFs are read in worker processes of their own
 * (`pdfReaders`), which stop with the Layer.
 */
export const layer = Layer.effect(Content)(
  Effect.map(pdfReaders, (pdfs) => Content.of({ readPdf: pdfs.readPdf, ...inTheCallingProcess }))
)

// The default threshold below which a page is read on the calling thread when
// the worker it would go to is not answering or has a call in hand. A worker is
// not answering while it starts, which takes a fraction of a second on an idle
// machine and seconds on a loaded one, and while it starts again. So a small
// page's inspection, and a render with no inspection before it, such as a
// Session's check of its Exit IP, which reads a line of text, wait neither for
// a worker to start nor behind a worker's page, except in the rare race
// `wouldWait` names; they wait only for the reads already taking their turns on
// the calling thread, each of which is a small page's. A page a worker
// inspected is rendered there, from the parse that worker holds, and waits for
// it if it is busy or starting again. Otherwise small pages go to the workers:
// handing a page to a running worker holds the calling thread less than reading
// it there. Nothing can stop a read on the calling thread, as a worker can be
// ended, and every Fetch waits while it runs, so the threshold is set by what
// the costliest page below it takes: a page of nested lists, tables or divs
// within the depths Content searches costs far more than its size suggests, and
// one that has the parser open its formatting elements again in every block
// more still, until `maxPageElements` refuses it. In the CI runner's image,
// each page made to cost the most was read five times, each read an inspection
// and its render, timed by the wall clock. In its steady reads, the costliest
// page under 1,024 characters still read, a chain of divs, took at most 58 ms
// on a quiet host and 94 ms beside 64 busy processes, and every page that
// opens its formatting elements again was refused in under 6 ms. A major
// collection by V8 can add about a fifth of a second to any read on the
// calling thread, as to anything else it does: that is set by the process's
// heap, not by the page, and no threshold removes it. What the calling thread
// is kept for, such as the line of text a check of the Exit IP reads, is far
// under 1,024 characters.
const defaultSmallPage = 1024

/**
 * Waits for a `setImmediate`, which runs its callback in the event loop's
 * check phase, after the loop has polled for input, and, set from one of its
 * own callbacks, in the turn after. So reads that each wait for one, one at a
 * time, run in turns of their own, and timers and input have a chance to run
 * between them; a timer already due when the wait is set from an input
 * callback can still run after it. Effect's own `yieldNow` may run the fiber
 * again in the turn it is in.
 */
const nextTurn = Effect.callback<void>((resume) => {
  const handle = setImmediate(() => resume(Effect.void))
  return Effect.sync(() => clearImmediate(handle))
})

/** How the Content service reads pages in workers. */
export interface WorkersLayerOptions extends Workers.WorkersOptions {
  /**
   * Pages of fewer characters than this are read on the calling thread when
   * the worker they would go to is not answering or has a call in hand: by
   * default 1,024; 0 sends every page to a worker. A page inspected in a
   * worker is rendered there, from the parse that worker holds.
   */
  readonly smallPage?: number | undefined
}

/**
 * The Content service, reading pages in worker processes (see `Workers.make`),
 * so that a large page does not hold the calling thread: each worker holds its
 * own pages' parses until their scopes close. A page of fewer characters than
 * `options.smallPage`, by default 1,024, is read on the calling thread, as
 * `layer` reads it, when the worker it would go to is not answering or has a
 * call in hand: one read at a time, each in a turn of the event loop of its
 * own, since nothing can stop a read there. A page inspected in a worker is
 * rendered there, from the parse that worker holds. The first worker starts
 * with the Layer, which does not wait for it, and each other one when a page
 * first needs it; all stop with the Layer. PDFs are read as `layer` reads
 * them, in worker processes of their own (`pdfReaders`).
 */
export const layerWorkers = (options: WorkersLayerOptions) =>
  Layer.effect(Content)(Effect.gen(function*() {
    const workers = yield* Workers.make(options)
    const pdfs = yield* pdfReaders
    const small = (length: number) => length < (options.smallPage ?? defaultSmallPage)
    // One read on the calling thread at a time, each in a turn of the event
    // loop of its own. Fibers ready together run in one turn, so reads of
    // pages that arrive together would otherwise run back to back and hold
    // the thread for all of them: at the earlier threshold of 8,192
    // characters, ten pages of nested div chains held it for 708 ms where
    // one read of such a page took at most 174. A read takes the permit, then
    // waits for a `setImmediate`, as `nextTurn` says, so that consecutive
    // reads start in turns of their own and timers and input have a chance to
    // run between them: the permit alone hands the next read the thread in
    // the same turn.
    const callingThread = yield* Semaphore.make(1)
    const inTurns = <A, E, R>(read: Effect.Effect<A, E, R>) => callingThread.withPermit(Effect.andThen(nextTurn, read))
    // Reads a small page on the calling thread, with `here`, taking its turn
    // there, when its worker would make it wait, and otherwise in a worker,
    // with `there`. Where a page goes is decided as its read runs, not as it
    // is built.
    const hereOrInAWorker = <A, E, R>(length: number, here: Effect.Effect<A, E, R>, there: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => small(length) && workers.wouldWait() ? inTurns(here) : there)
    return Content.of({
      readPdf: pdfs.readPdf,
      render: (source, renderOptions) =>
        renderedBy(Effect.andThen(
          refuseUnparsable(source),
          hereOrInAWorker(source.html.length, renderPage(source, renderOptions), workers.render(source, renderOptions))
        )),
      checkCompleteness: (source, formats) =>
        Effect.andThen(
          refuseUnparsable(source),
          hereOrInAWorker(
            source.html.length,
            completenessOf(source, formats),
            workers.checkCompleteness(source, formats)
          )
        ),
      measureRead: (source, formats) =>
        Effect.andThen(
          refuseUnparsable(source),
          hereOrInAWorker(source.html.length, measuredReadOf(source, formats), workers.measureRead(source, formats))
        ),
      // By the length of every text the inputs read whole, so that a small
      // DOM read beside a large document's Markdown, or a large read before
      // it, is not read on the calling thread.
      readDocumentInputs: Effect.fn("Content.readDocumentInputs")((body: DocumentBody, markdown: string) =>
        hereOrInAWorker(
          (body._tag === "Served" ? body.bytes.length : body.text.length) + markdown.length,
          Effect.andThen(ranIn("thread"), Effect.sync(() => documentInputsRead(body, markdown))),
          Effect.andThen(ranIn("worker"), workers.readDocumentInputs(body, markdown))
        )
      ),
      readMarkInputs: Effect.fn("Content.readMarkInputs")((mark: Mark, asked: MarkInputsAsked) =>
        hereOrInAWorker(
          asked.html.length + asked.markdown.length + (asked.previous?.length ?? 0) + asked.document.markdown.length,
          Effect.andThen(ranIn("thread"), Effect.sync(() => markInputsRead(mark, asked))),
          Effect.andThen(ranIn("worker"), workers.readMarkInputs(mark, asked))
        )
      ),
      readLookInputs: Effect.fn("Content.readLookInputs")((asked: LookInputsAsked) =>
        hereOrInAWorker(
          asked.html.length + asked.markdown.length,
          Effect.andThen(ranIn("thread"), Effect.sync(() => lookInputsRead(asked))),
          Effect.andThen(ranIn("worker"), workers.readLookInputs(asked))
        )
      ),
      readCoverage: Effect.fn("Content.readCoverage")((asked: CoverageAsked) =>
        hereOrInAWorker(
          asked.browser.length + asked.early.length,
          Effect.andThen(ranIn("thread"), Effect.sync(() => coverageRead(asked))),
          Effect.andThen(ranIn("worker"), workers.readCoverage(asked))
        )
      ),
      inspect: (source, { mode, scriptsRan = mode !== "http" }) =>
        Effect.andThen(
          refuseUnparsable(source),
          hereOrInAWorker(
            source.html.length,
            Effect.map(
              inspectPage(source, mode, scriptsRan),
              (inspected) => heldInThisProcess(source, { mode, scriptsRan }, inspected, inTurns)
            ),
            workers.inspect(source, mode, scriptsRan)
          )
        ).pipe(
          Effect.map(({ signals, render }): Inspected => ({
            signals,
            render: (formats, drawing) =>
              formattedBy(renderedAsDrawn((told) => render(formats, told), drawing, warnsOf(formats)))
          })),
          Effect.withSpan("Content.inspect")
        )
    })
  }))
