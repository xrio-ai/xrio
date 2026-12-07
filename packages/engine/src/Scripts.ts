// SPDX-License-Identifier: AGPL-3.0-only
// Where the scripts the Engine starts as workers of its own are, as the
// workspace holds them: beside its sources. The `xrio` package's bundle holds
// them elsewhere, so its build puts a module of its own in this one's place,
// with the same exports (apps/xrio/scripts/BundledScripts.ts).

/**
 * The worker that makes Windows' calls about an entry on Windows: the reads of
 * the Engine's own files and of the folders Storage judges, and the making of
 * a private folder (`WindowsEntryCalls.ts`).
 */
export const entryCallsWorkerScript: URL = new URL("./EntryCallsWorker.ts", import.meta.url)
