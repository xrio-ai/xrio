// SPDX-License-Identifier: AGPL-3.0-only
// A process that reads one PDF that inflates to `argv[2]` MiB, as `argv[3]`
// says: its page's content in `joined` streams, in `one` stream, or as its
// XMP `metadata`; with `PdfReading` directly, in itself, and prints how the
// read ended: for the test that runs it under a limit on its writable
// memory, which pdf.js may meet without ending the process.
import { Effect } from "effect"
import { readPdfText } from "../src/PdfReading.ts"
import { inflatingPdfOf } from "./Pdfs.ts"

const shape = process.argv[3]
const pdf = inflatingPdfOf(Number(process.argv[2]), {
  filler: " ",
  content: shape === "one" || shape === "metadata" ? shape : "joined"
})
const ended = await Effect.runPromise(
  readPdfText(new Uint8Array(pdf)).pipe(
    Effect.match({ onSuccess: (html) => `read ${html.length}`, onFailure: (error) => error.reason })
  )
)
process.stdout.write(`${ended}\n`)
