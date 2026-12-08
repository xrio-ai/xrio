// SPDX-License-Identifier: AGPL-3.0-only
// Where the scripts the CLI starts as workers of its own are: beside this
// module in the workspace, and in the package's bundle where
// scripts/BundledOutputScripts.ts, which takes this module's place there,
// says (build.ts).

/** The worker that writes standard output or standard error on Windows (`WorkerOutput.workerOutput`). */
export const outputWriterScript: URL = new URL("./OutputWriter.ts", import.meta.url)
