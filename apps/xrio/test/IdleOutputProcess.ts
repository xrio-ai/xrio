// SPDX-License-Identifier: AGPL-3.0-only
import { fileURLToPath } from "node:url"
import { workerOutput } from "../src/WorkerOutput.ts"

/**
 * Run as a process of its own: it makes a stream of `workerOutput` for
 * standard output and one for standard error, as `xrio mcp` does on Windows,
 * writes nothing to either, and then has nothing left to do, so that it ends
 * of itself, as `xrio mcp` does once a client that sent nothing closes
 * standard input, unless an idle worker keeps it.
 */
if (import.meta.main) {
  workerOutput(1)
  workerOutput(2)
}

/** This file, which a test runs as a process of its own. */
export const path = fileURLToPath(import.meta.url)
