// SPDX-License-Identifier: AGPL-3.0-only
// What the `xrio` package's bundle puts in place of the Engine's
// src/Scripts.ts, with the same exports, for where the package holds those
// scripts: entry points of the bundle, beside every other module of it in
// dist/ (build.ts).

/**
 * The worker that makes Windows' calls about an entry on Windows: the reads of
 * the Engine's own files and of the folders Storage judges, and the making of
 * a private folder; an entry point of the bundle.
 */
export const entryCallsWorkerScript: URL = new URL("./EntryCallsWorker.js", import.meta.url)
