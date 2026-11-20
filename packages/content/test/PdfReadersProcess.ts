// SPDX-License-Identifier: AGPL-3.0-only
// A process that reads one small PDF in a pool of PDF readers with a 512 MiB
// budget, and prints the limit on writable memory its reader runs under, as
// Linux reports it: for the tests of that limit, run with the limits a test
// gives this process.
import { Effect } from "effect"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import * as Workers from "../src/Workers.ts"
import { layOut, pdfOf } from "./Pdfs.ts"

const limit = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
  const readers = yield* Workers.make({ size: 1, memoryMiB: 512, startFirst: false })
  yield* readers.readPdf(pdfOf({ pages: layOut([{ heading: 1, text: "Rivers" }]) }))
  const [reader] = execFileSync("bash", ["-c", `pgrep -P ${process.pid}`], { encoding: "utf8" }).trim().split("\n")
  return /^Max data size\s+(\S+)/m.exec(readFileSync(`/proc/${reader}/limits`, "utf8"))?.[1] ?? "none"
})))
process.stdout.write(`${limit}\n`)
