// SPDX-License-Identifier: AGPL-3.0-only
// Reads a PDF's text with pdf.js and lays it out as HTML. Only the worker
// processes that read PDFs load it (see `Worker.ts`): pdf.js sets globals of
// its own when it loads in Node, and warns there that it cannot draw, which
// Xrio never asks it to; both stay in those processes, whose output is
// discarded.
import { Effect, Option, Schema } from "effect"
import { getDocument, type PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs"
// pdf.js's worker module, loaded here, where it makes its handler a global
// that pdf.js reads before anything else: otherwise pdf.js imports it in
// Node by a path it builds from its own file's place, which the `xrio`
// package's bundle, holding pdf.js inside one of its own files, does not have.
// oxlint-disable-next-line import/no-unassigned-import -- the global the module sets on loading is what it is for.
import "pdfjs-dist/legacy/build/pdf.worker.mjs"
import { UnreadablePdf } from "./Errors.ts"
import { characterMapFolder } from "./Files.ts"
import { htmlOf, type PdfPage, type TextRun } from "./PdfLayout.ts"

// What V8 says when it is refused the memory for an `ArrayBuffer`, as under
// Linux's limit on a reader's writable memory (`Workers.ts`).
const refusal = "Array buffer allocation failed"

// Whether V8 refused memory for a buffer during the read in hand. pdf.js
// catches most errors in what it reads, a refused buffer among them, and
// goes on without what it could not read: a refusal would otherwise read as
// a page with less text, or none, or a PDF without its metadata. So the
// constructors of buffers and typed arrays note a refusal as they make it,
// in this process alone: only the worker processes that read PDFs load this
// module, and they read one PDF at a time, so the flag is that read's.
let refused = false
for (
  const name of [
    "ArrayBuffer",
    "Uint8Array",
    "Uint8ClampedArray",
    "Int8Array",
    "Uint16Array",
    "Int16Array",
    "Uint32Array",
    "Int32Array",
    "Float32Array",
    "Float64Array"
  ]
) {
  const constructor: unknown = Reflect.get(globalThis, name)
  if (typeof constructor !== "function") continue
  Reflect.set(
    globalThis,
    name,
    new Proxy(constructor, {
      construct: (target, args, newTarget) => {
        try {
          return Reflect.construct(target, args, newTarget)
        } catch (error) {
          if (error instanceof RangeError && error.message === refusal) refused = true
          throw error
        }
      }
    })
  )
}

/** The reader was refused memory: the PDF is too large to read within its reader's limits. */
const tooLarge = () => new UnreadablePdf({ reason: "tooLarge", detail: "its reader was refused memory" })

/**
 * pdf.js's error for a PDF that needs a password is named `PasswordException`;
 * a read V8 refused memory for, as the constructors noted, is too large,
 * whatever the error says, since a PDF can write any text into an error;
 * every other failure is damage.
 */
const notRead = (error: unknown) =>
  refused ? tooLarge() : new UnreadablePdf({
    reason: error instanceof Error && error.name === "PasswordException" ? "needsPassword" : "damaged",
    detail: error instanceof Error ? error.message : String(error)
  })

/**
 * What the PDF says of itself, as pdf.js reports it: its information
 * dictionary's title and its catalog's language, each `null` when the PDF
 * names none, or missing.
 */
const Information = Schema.Struct({
  Title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  Language: Schema.optionalKey(Schema.NullOr(Schema.String))
})

/** One page's text runs, in the order its content stream draws them, placed as the page shows them. */
const pageOf = Effect.fn("PdfReading.pageOf")(function*(document: PDFDocumentProxy, pageNumber: number) {
  const page = yield* Effect.tryPromise({ try: () => document.getPage(pageNumber), catch: notRead })
  const content = yield* Effect.tryPromise({ try: () => page.getTextContent(), catch: notRead }).pipe(
    Effect.ensuring(Effect.sync(() => page.cleanup()))
  )
  // Positions as the page shows them, its rotation and its box's offset
  // applied, the y axis turned to run up the page, as PDF measures.
  const { height, transform } = page.getViewport({ scale: 1 })
  const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = transform.map(Number)
  const runs: Array<TextRun> = []
  for (const item of content.items) {
    if (!("str" in item)) continue
    const [, , textC = 0, textD = 0, x = 0, y = 0] = item.transform.map(Number)
    runs.push({
      text: item.str,
      x: a * x + c * y + e,
      y: height - (b * x + d * y + f),
      width: item.width,
      size: Math.hypot(textC, textD),
      endsLine: item.hasEOL
    })
  }
  const read: PdfPage = { runs }
  return read
})

/**
 * A PDF's text as an HTML document (see `htmlOf` in `PdfLayout.ts`). A page
 * whose text cannot be read is left out, as a viewer shows the others; a PDF
 * with pages and none of them read is damaged. Fails with `UnreadablePdf`
 * for a PDF that needs a password to open, or that is too damaged to read,
 * or too large: one V8 refused memory for, as under a limit on its
 * process's memory. Reads one PDF at a time in a process: whether V8 refused
 * memory is kept for the process, from the start of one read to its end.
 */
export const readPdfText = Effect.fn("PdfReading.readPdfText")(function*(data: Uint8Array) {
  refused = false
  // Destroyed once read, or once the read is given up, which also stops its loading.
  const loading = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        getDocument({
          data,
          // The character maps alone: pdf.js's standard fonts, which only
          // draw text, are not read, as it places a font the PDF names
          // without embedding it by the metrics it has built in.
          cMapUrl: characterMapFolder,
          cMapPacked: true,
          // Fonts are never loaded as faces: nothing is drawn, so nothing of
          // a font is needed but its text.
          disableFontFace: true,
          useSystemFonts: false,
          enableXfa: false,
          // Nothing on the console: its warnings name what it cannot draw,
          // and the worker's standard error is kept for what ends it.
          verbosity: 0
        }),
      catch: notRead
    }),
    (started) => Effect.promise(() => started.destroy())
  )
  const document = yield* Effect.tryPromise({ try: () => loading.promise, catch: notRead })
  const pages: Array<PdfPage> = []
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
    // A page that cannot be read is left out, but one its reader was refused memory for ends the read.
    const page = yield* pageOf(document, pageNumber).pipe(
      Effect.map(Option.some),
      Effect.catchIf((error) => error.reason !== "tooLarge", () => Effect.succeed(Option.none<PdfPage>()))
    )
    if (Option.isSome(page)) pages.push(page.value)
  }
  if (refused) return yield* tooLarge()
  if (pages.length === 0 && document.numPages > 0) {
    return yield* new UnreadablePdf({ reason: "damaged", detail: "none of its pages could be read" })
  }
  const { info, metadata } = yield* Effect.tryPromise({ try: () => document.getMetadata(), catch: notRead })
  if (refused) return yield* tooLarge()
  const { Language, Title } = Option.getOrElse(
    Schema.decodeUnknownOption(Information)(info),
    (): typeof Information.Type => ({})
  )
  // The XMP metadata's title, which a producer may set without the dictionary's.
  const title = Title !== undefined && Title !== null && Title.trim() !== ""
    ? Title
    : Option.getOrUndefined(Schema.decodeUnknownOption(Schema.String)(metadata?.get("dc:title")))
  return htmlOf({ pages, title, language: Language ?? undefined })
}, Effect.scoped)
