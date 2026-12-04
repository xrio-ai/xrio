// SPDX-License-Identifier: AGPL-3.0-only
// Where the files the content package runs or reads at run time are, as the
// workspace holds them: its worker scripts beside its sources, and pdf.js's
// character maps in pdf.js's own package. The `xrio` package's bundle holds
// them elsewhere, so its build puts a module of its own in this one's place,
// with the same exports (apps/xrio/scripts/BundledFiles.ts).
import { fileURLToPath } from "node:url"

/** The worker process's script, which `Workers.ts` starts. */
export const workerScript: URL = new URL("./Worker.ts", import.meta.url)

/** The script of the thread that watches a worker process's memory, which `Worker.ts` starts. */
export const memoryWatchScript: URL = new URL("./MemoryWatch.ts", import.meta.url)

/**
 * The folder of pdf.js's character maps, under Adobe's BSD-style license,
 * which turn the codes of a font without its own map, as many Chinese,
 * Japanese and Korean PDFs use, into text. It ends with `/` on every
 * platform: pdf.js takes no other ending, though `fileURLToPath` ends a
 * Windows folder with `\`, and Windows reads a path that mixes the two.
 */
export const characterMapFolder: string = `${
  fileURLToPath(new URL("../../cmaps", import.meta.resolve("pdfjs-dist/legacy/build/pdf.mjs")))
}/`
