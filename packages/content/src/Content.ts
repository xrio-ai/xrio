// SPDX-License-Identifier: AGPL-3.0-only
import type { ResolvedMode } from "@xrio/contract"
import { Context, Effect, Layer, type Scope, Semaphore } from "effect"
import type { UnreadableContent } from "./Errors.ts"
import { readPdf, type UnreadablePdf } from "./Pdf.ts"
import {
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

export { UnreadableContent } from "./Errors.ts"
export { UnreadablePdf } from "./Pdf.ts"
export type { FormatOptions, Rendered, RenderOptions, Source } from "./Reading.ts"
export { isPdf, mayBePdf, readServed } from "./Served.ts"
export type { Served, ServedResponse } from "./Served.ts"
export { captchaSelector, refreshDelayOf } from "./Signals.ts"
export type { PageSignals } from "./Signals.ts"

/**
 * A page measured for its Verdict, which renders from the parse its signals
 * were read from, so that a page read once is parsed once: in every browser
 * Mode, and in `http` Mode for a page whose Formats, parsed with scripting
 * off, would build the same tree: every page whose parse made no
 * `<noscript>` element, kept in the document or not. Its first render cleans
 * that parse; any later one parses the page again.
 */
export interface Inspected {
  /** What the whole page shows, for judging its Verdict. */
  readonly signals: PageSignals
  /** The page in the requested Formats, as the Mode it was inspected for reads it. */
  readonly render: (options: FormatOptions) => Effect.Effect<Rendered, UnreadableContent>
}

/**
 * Turns a page's HTML into Formats: Markdown and text of its main content or
 * of the whole page, cleaned HTML, the HTML it was given, its links and its
 * metadata. Also measures what a page shows, the signals its Verdict is
 * judged by, and reads a PDF's text as a page to render.
 */
export class Content extends Context.Service<Content, {
  readonly render: (source: Source, options: RenderOptions) => Effect.Effect<Rendered, UnreadableContent>
  /**
   * Measures what the whole page shows, for judging its Verdict, as read in
   * `mode`, and keeps the page's parse for its render, where the render can
   * use it (see `Inspected`), until the scope closes.
   */
  readonly inspect: (
    source: Source,
    options: { readonly mode: ResolvedMode }
  ) => Effect.Effect<Inspected, UnreadableContent, Scope.Scope>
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

// How many PDFs are read at once, each in a worker of its own: Fetches run
// side by side, ten in a request of several URLs and more in a Batch, and
// each reader can take its heap's gigabyte and the buffers outside it. The
// others wait, within their requests' time.
const pdfsAtOnce = 2

/** Reads PDFs as `readPdf` does, `pdfsAtOnce` at a time, each in a worker thread of its own. */
const pdfReader = Effect.map(
  Semaphore.make(pdfsAtOnce),
  (reading) => (body: Uint8Array) => reading.withPermit(readPdf(body))
)

/**
 * Records on the span of the render whether it parsed the page itself
 * (`content.parsed`), rather than taking its inspection's parse, and how
 * Markdown and text found what to cover, and logs a failure to find the main
 * content, since they then cover the whole page.
 */
const recorded = Effect.fnUntraced(function*(page: RenderedPage) {
  yield* Effect.annotateCurrentSpan("content.parsed", page.parsed)
  const outcome: MainContentOutcome | undefined = page.mainContent
  if (outcome?._tag === "Outcome") yield* Effect.annotateCurrentSpan("content.mainContent", outcome.outcome)
  if (outcome?._tag === "Failed") {
    yield* Effect.annotateCurrentSpan("content.mainContent", "failed")
    yield* Effect.logWarning("Readability failed, so Markdown and text cover the whole page").pipe(
      Effect.annotateLogs({ reason: outcome.reason })
    )
  }
  return page.rendered
})

/** Renders a page as `render` does, and records it on the span `Content.render`. */
const renderedBy = <E>(render: Effect.Effect<RenderedPage, E>) =>
  render.pipe(Effect.flatMap(recorded), Effect.withSpan("Content.render"))

/** Reads pages in the calling process, as `layer` does. */
const inTheCallingProcess = {
  render: (source: Source, options: RenderOptions) => renderedBy(renderPage(source, options)),
  inspect: (source: Source, { mode }: { readonly mode: ResolvedMode }) =>
    inspectPage(source, mode).pipe(
      Effect.map(({ signals, parsed }): Inspected => {
        let held = parsed
        return {
          signals,
          render: (formats) =>
            Effect.suspend(() => {
              const document = held
              held = undefined
              return renderedBy(renderPage(source, { ...formats, mode }, document))
            })
        }
      }),
      Effect.withSpan("Content.inspect")
    )
}

/**
 * The Content service, working in the calling process, whose thread each
 * page holds while it is read. An inspected page holds its parse in memory
 * until nothing refers to it. PDFs are read in worker threads, two at a time.
 */
export const layer = Layer.effect(Content)(
  Effect.map(pdfReader, (readPdfs) => Content.of({ readPdf: readPdfs, ...inTheCallingProcess }))
)

// The default threshold below which a page is read on the calling thread
// when the worker it would go to is not answering or has a call in hand. A
// worker is not answering while it starts, which takes a fraction of a second
// on an idle machine and seconds on a loaded one, and while it starts again.
// So a small page's inspection, and a render with no inspection before it,
// such as a Session's check of its Exit IP, which reads a line of text, wait
// neither for a worker to start nor behind another page, except in the rare
// race `wouldWait` names. A page a worker inspected is rendered there, from
// the parse that worker holds, and waits for it if it is busy or starting
// again. Otherwise small pages go to the workers: handing a page to a running
// worker holds the calling thread less than reading it there.
const defaultSmallPage = 16 * 1024

/** How the Content service reads pages in workers. */
export interface WorkersLayerOptions extends Workers.WorkersOptions {
  /**
   * Pages of fewer characters than this are read on the calling thread when
   * the worker they would go to is not answering or has a call in hand: by
   * default 16,384; 0 sends every page to a worker. A page inspected in a
   * worker is rendered there, from the parse that worker holds.
   */
  readonly smallPage?: number | undefined
}

/**
 * The Content service, reading pages in worker processes (see `Workers.make`),
 * so that a large page does not hold the calling thread: each worker holds
 * its own pages' parses until their scopes close. A page of fewer characters
 * than `options.smallPage`, by default 16,384, is read on the calling thread,
 * as `layer` reads it, when the worker it would go to is not answering or
 * has a call in hand; a page inspected in a worker is rendered there, from
 * the parse that worker holds. The first worker starts with the Layer, which
 * does not wait for it, and each other one when a page first needs it; all
 * stop with the Layer. PDFs are read as `layer` reads them, each in a worker
 * thread of its own, two at a time.
 */
export const layerWorkers = (options: WorkersLayerOptions) =>
  Layer.effect(Content)(Effect.gen(function*() {
    const workers = yield* Workers.make(options)
    const readPdfs = yield* pdfReader
    const onThisThread = (source: Source) =>
      source.html.length < (options.smallPage ?? defaultSmallPage) && workers.wouldWait()
    return Content.of({
      readPdf: readPdfs,
      // Where a page goes is decided as its read runs, not as it is built.
      render: (source, renderOptions) =>
        Effect.suspend(() =>
          onThisThread(source)
            ? inTheCallingProcess.render(source, renderOptions)
            : renderedBy(workers.render(source, renderOptions))
        ),
      inspect: (source, inspectOptions) =>
        Effect.suspend(() =>
          onThisThread(source)
            ? inTheCallingProcess.inspect(source, inspectOptions)
            : workers.inspect(source, inspectOptions.mode).pipe(
              Effect.map(({ signals, render }): Inspected => ({
                signals,
                render: (formats) => renderedBy(render(formats))
              })),
              Effect.withSpan("Content.inspect")
            )
        )
    })
  }))
