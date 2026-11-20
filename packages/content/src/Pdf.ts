// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { Worker } from "node:worker_threads"
import { UnreadableContent } from "./Errors.ts"

/**
 * A PDF whose text cannot be read: one that needs a password to open, one
 * too damaged for the reader to recover, or one too large to read within
 * the memory a PDF is given.
 */
export class UnreadablePdf extends Schema.TaggedError<UnreadablePdf>()("UnreadablePdf", {
  reason: Schema.Literals(["needsPassword", "damaged", "tooLarge"]),
  /** What the reader reported, for a damaged PDF. */
  detail: Schema.String
}) {}

/** What the worker answers: the PDF's text as HTML, or why it could not read it. */
export const PdfRead = Schema.Union([
  Schema.TaggedStruct("Read", { html: Schema.String }),
  Schema.TaggedStruct("Unreadable", { reason: UnreadablePdf.fields.reason, detail: Schema.String })
])
export type PdfRead = typeof PdfRead.Type

/**
 * The JavaScript heap a worker may take to read one PDF, in megabytes, unless
 * told otherwise: a file of a few hundred megabytes fits. The limit covers
 * the heap alone: the buffers pdf.js keeps the file and its decoded streams
 * in are outside it, in the Engine's process, so a file whose streams
 * inflate to gigabytes can still take that memory.
 */
const defaultHeapMb = 1024

/**
 * Reads a PDF's text as an HTML document (see `htmlOf` in `PdfLayout.ts`),
 * with Mozilla's pdf.js, in a worker thread of its own: reading a PDF takes
 * time in proportion to its size, which would hold the Engine's thread, and
 * interrupting the read stops the worker, and with it the work. pdf.js also
 * sets globals of its own when it loads in Node and warns there that it
 * cannot draw, which Xrio never asks it to; both stay in the worker, whose
 * output is discarded. A PDF that runs the worker out of `heapMb` of heap is
 * too large to read; a failure of the worker itself is `UnreadableContent`.
 */
export const readPdf = Effect.fn("Content.readPdf")(function*(body: Uint8Array, heapMb: number = defaultHeapMb) {
  const worker = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        // A copy in a buffer of its own, handed over to the worker, so that
        // the caller's bytes stay its own: a Node Buffer's may be shared.
        const data = new Uint8Array(body)
        return new Worker(new URL("./PdfWorker.ts", import.meta.url), {
          workerData: data,
          transferList: [data.buffer],
          stdout: true,
          stderr: true,
          resourceLimits: { maxOldGenerationSizeMb: heapMb }
        })
      },
      catch: (error) => new UnreadableContent({ reason: `The PDF reader could not start: ${String(error)}` })
    }),
    (started) => Effect.promise(() => started.terminate())
  )
  worker.stdout.resume()
  worker.stderr.resume()
  const answer = yield* Effect.callback<unknown, UnreadablePdf | UnreadableContent>((resume) => {
    worker.once("message", (message: unknown) => resume(Effect.succeed(message)))
    // The worker answers every failure of pdf.js's itself; an error here is
    // its heap running out, or the worker failing, which is the Engine's.
    worker.once("error", (error) =>
      resume(Effect.fail(
        "code" in error && error.code === "ERR_WORKER_OUT_OF_MEMORY"
          ? new UnreadablePdf({ reason: "tooLarge", detail: error.message })
          : new UnreadableContent({ reason: `The PDF reader failed: ${error.message}` })
      )))
    worker.once(
      "exit",
      (code) =>
        resume(
          Effect.fail(new UnreadableContent({ reason: `The PDF reader stopped with code ${code} without an answer` }))
        )
    )
  })
  const read = yield* Schema.decodeUnknownEffect(PdfRead)(answer).pipe(
    Effect.mapError((error) => new UnreadableContent({ reason: `The PDF reader answered ${error.message}` }))
  )
  if (read._tag === "Unreadable") return yield* new UnreadablePdf({ reason: read.reason, detail: read.detail })
  return read.html
}, Effect.scoped)
