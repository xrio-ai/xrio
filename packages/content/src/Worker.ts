// SPDX-License-Identifier: AGPL-3.0-only
// The worker process that `Workers.ts` starts: it reads pages for the Content
// service, off the Engine's thread, and holds each page it parsed for a
// Verdict until the page is rendered or let go; or it reads PDFs. Given a
// memory budget, in bytes, as its one argument, it ends itself past it.
import * as NodeWorkerRunner from "@effect/platform-node/NodeWorkerRunner"
import { Effect, Layer, Option, Schema } from "effect"
import { RpcServer } from "effect/rpc"
import { Worker } from "node:worker_threads"
import { completenessOf, measuredReadOf } from "./Completeness.ts"
import { coverageRead, documentInputsRead, lookInputsRead, markInputsRead } from "./CompleteReadText.ts"
import { memoryWatchScript } from "./Files.ts"
import { type MemoryWatchData, watching } from "./MemoryBudget.ts"
import { inspectPage, renderPage } from "./Reading.ts"
import { ContentRpcs } from "./Rpcs.ts"

// The memory budget, watched by a thread of its own (`MemoryWatch.ts`), which
// has read the process's memory once before this worker answers anything, so
// that no read starts unwatched. A watch that ends, as one that fails does,
// ends the process: its read then fails as the worker's failure.
const budget = Schema.decodeUnknownOption(Schema.NumberFromString)(process.argv[2])
if (Option.isSome(budget)) {
  const data: typeof MemoryWatchData.Encoded = { budgetBytes: budget.value }
  const watch = new Worker(memoryWatchScript, { workerData: data })
  watch.unref()
  watch.once("exit", () => process.exit(1))
  // The watch's port, while it has a listener, also keeps this process up
  // until its channel to the Engine is in use; taken away once it has spoken.
  await new Promise<void>((resolve) => {
    const heard = (message: unknown) => {
      if (message !== watching) return
      watch.off("message", heard)
      resolve()
    }
    watch.on("message", heard)
  })
}

// The pages this worker parsed for their signals and holds for their render,
// by the number their caller gave them.
const held = new Map<number, Document>()

/** Takes the page held under `page`, if any: a render cleans it, so it serves one render only. */
const take = (page: number | undefined): Document | undefined => {
  if (page === undefined) return undefined
  const document = held.get(page)
  held.delete(page)
  return document
}

const handlers = ContentRpcs.toLayer({
  Inspect: ({ page, source, mode, scriptsRan }) =>
    inspectPage(source, mode, scriptsRan).pipe(
      Effect.map(({ signals, parsed }) => {
        if (parsed !== undefined) held.set(page, parsed)
        return { signals, held: parsed !== undefined }
      })
    ),
  Render: ({ page, source, options }) => Effect.suspend(() => renderPage(source, options, take(page))),
  Release: ({ page }) => Effect.sync(() => void held.delete(page)),
  CheckCompleteness: ({ source, formats }) => completenessOf(source, formats),
  MeasureRead: ({ source, formats }) => measuredReadOf(source, formats),
  ReadDocumentInputs: ({ body, markdown }) => Effect.sync(() => documentInputsRead(body, markdown)),
  ReadMarkInputs: ({ asked, mark }) => Effect.sync(() => markInputsRead(mark, asked)),
  ReadLookInputs: ({ asked }) => Effect.sync(() => lookInputsRead(asked)),
  ReadCoverage: ({ asked }) => Effect.sync(() => coverageRead(asked)),
  // Loaded at the first PDF, so that a worker that reads only pages never loads pdf.js.
  // Node's channel gives the bytes as a `Buffer`, which pdf.js refuses: a plain view of the same bytes.
  ReadPdf: ({ body }) =>
    Effect.promise(() => import("./PdfReading.ts")).pipe(
      Effect.flatMap(({ readPdfText }) => readPdfText(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)))
    )
})

// A worker ends only as the Engine ends it: when the Engine's pool kills it,
// or when its channel to the Engine closes, as when the Engine is killed. A
// terminal's Ctrl+C, or a service manager stopping every process of the
// Engine's, reaches the worker too, which shares the Engine's process group:
// it is left to the Engine, which closes its pool as it stops.
process.once("disconnect", () => process.exit(0))
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => undefined)

RpcServer.layer(ContentRpcs).pipe(
  Layer.provide(handlers),
  Layer.provide(RpcServer.layerProtocolWorkerRunner),
  Layer.provide(NodeWorkerRunner.layer),
  Layer.launch,
  Effect.runFork
)
