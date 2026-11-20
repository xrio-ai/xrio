// SPDX-License-Identifier: AGPL-3.0-only
// The worker thread `readPdf` starts for one PDF: it reads the PDF's text with
// pdf.js, lays it out as HTML, answers once and ends.
import { Effect, Option, Schema } from "effect"
import { fileURLToPath } from "node:url"
import { parentPort, workerData } from "node:worker_threads"
import { getDocument, type PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs"
import type { PdfRead } from "./Pdf.ts"
import { htmlOf, type PdfPage, type TextRun } from "./PdfLayout.ts"

/** The reader could not open the PDF or read any of it. */
class NotRead extends Schema.TaggedError<NotRead>()("NotRead", {
  reason: Schema.Literals(["needsPassword", "damaged"]),
  detail: Schema.String
}) {}

/** pdf.js's error for a PDF that needs a password is named `PasswordException`; every other failure is damage. */
const notRead = (error: unknown) =>
  new NotRead({
    reason: error instanceof Error && error.name === "PasswordException" ? "needsPassword" : "damaged",
    detail: error instanceof Error ? error.message : String(error)
  })

// The character maps in pdf.js's package, under Adobe's BSD-style license,
// which turn the codes of a font without its own map, as many Chinese,
// Japanese and Korean PDFs use, into text. Its standard fonts, which only
// draw text, are not read: pdf.js places a font the PDF names without
// embedding it by the metrics it has built in.
// The folder ends with `/` on every platform: pdf.js takes no other ending,
// though `fileURLToPath` ends a Windows folder with `\`, and Windows reads a
// path that mixes the two.
const cMapUrl = `${fileURLToPath(new URL("../../cmaps", import.meta.resolve("pdfjs-dist/legacy/build/pdf.mjs")))}/`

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
const pageOf = Effect.fn("PdfWorker.pageOf")(function*(document: PDFDocumentProxy, pageNumber: number) {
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
 * The PDF's text as HTML. A page whose text cannot be read is left out, as a
 * viewer shows the others; a PDF with pages and none of them read is damaged.
 */
const read = Effect.fn("PdfWorker.read")(function*(data: Uint8Array) {
  // Destroyed once read, or once the read is given up, which also stops its loading.
  const loading = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        getDocument({
          data,
          cMapUrl,
          cMapPacked: true,
          // Fonts are never loaded as faces: nothing is drawn, so nothing of
          // a font is needed but its text.
          disableFontFace: true,
          useSystemFonts: false,
          enableXfa: false,
          // Errors only: its warnings name what it cannot draw.
          verbosity: 0
        }),
      catch: notRead
    }),
    (started) => Effect.promise(() => started.destroy())
  )
  const document = yield* Effect.tryPromise({ try: () => loading.promise, catch: notRead })
  const pages: Array<PdfPage> = []
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
    const page = yield* Effect.option(pageOf(document, pageNumber))
    if (Option.isSome(page)) pages.push(page.value)
  }
  if (pages.length === 0 && document.numPages > 0) {
    return yield* new NotRead({ reason: "damaged", detail: "none of its pages could be read" })
  }
  const { info, metadata } = yield* Effect.tryPromise({ try: () => document.getMetadata(), catch: notRead })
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

const answer: PdfRead = await Effect.runPromise(
  Schema.decodeUnknownEffect(Schema.Uint8Array)(workerData).pipe(
    Effect.mapError((error) => new NotRead({ reason: "damaged", detail: `no PDF was given: ${error.message}` })),
    Effect.flatMap(read),
    Effect.map((html): PdfRead => ({ _tag: "Read", html })),
    Effect.catchTag(
      "NotRead",
      (error) => Effect.succeed<PdfRead>({ _tag: "Unreadable", reason: error.reason, detail: error.detail })
    )
  )
)
// A worker thread's port, which has no origin to name, unlike a window's.
// oxlint-disable-next-line unicorn/require-post-message-target-origin
parentPort?.postMessage(answer)
