// SPDX-License-Identifier: AGPL-3.0-only
// What the `xrio` package's bundle puts in place of src/OutputScripts.ts,
// with the same exports, for where the package holds those scripts: entry
// points of the bundle, beside every other module of it in dist/ (build.ts).

/** The worker that writes standard output or standard error on Windows; an entry point of the bundle. */
export const outputWriterScript: URL = new URL("./OutputWriter.js", import.meta.url)
