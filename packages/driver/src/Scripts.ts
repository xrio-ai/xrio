// SPDX-License-Identifier: AGPL-3.0-only
// Where the scripts the driver starts as workers of its own are, as the
// workspace holds them: beside its sources. The `xrio` package's bundle holds
// them elsewhere, so its build puts a module of its own in this one's place,
// with the same exports (apps/xrio/scripts/BundledDriverScripts.ts).

/**
 * The worker that makes Windows' calls about a launch's directory: its
 * creation, its moves aside, the walk that removes it and the judgment of a
 * placeholder at its path (`WindowsDirectoryCalls.ts`).
 */
export const directoryCallsWorkerScript: URL = new URL("./WindowsDirectoryWorker.ts", import.meta.url)
