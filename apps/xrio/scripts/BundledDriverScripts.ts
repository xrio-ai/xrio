// SPDX-License-Identifier: AGPL-3.0-only
// What the `xrio` package's bundle puts in place of the driver's
// src/Scripts.ts, with the same exports, for where the package holds those
// scripts: entry points of the bundle, beside every other module of it in
// dist/ (build.ts).

/**
 * The worker that makes Windows' calls about a launch's directory: its
 * creation, its moves aside, the walk that removes it and the judgment of a
 * placeholder at its path; an entry point of the bundle.
 */
export const directoryCallsWorkerScript: URL = new URL("./WindowsDirectoryWorker.js", import.meta.url)
