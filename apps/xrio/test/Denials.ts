// SPDX-License-Identifier: AGPL-3.0-only
// Loaded with `--import` into a process that runs under Node's permission model: writes each access the model
// denies to standard error, a line each, as the model publishes it, so that a test sees a denial the program
// caught and let go, which its exit code alone would hide.
import { subscribe } from "node:diagnostics_channel"

/** What `Denials.ts` starts each line it writes with. */
export const deniedMark = "permission denied: "

// Only where the model is on, so that a test importing the mark subscribes nothing in its own process.
if (process.permission !== undefined) {
  for (const scope of ["fs", "child", "worker", "net", "inspector", "wasi", "addon"]) {
    subscribe(`node:permission-model:${scope}`, (message) => {
      process.stderr.write(`${deniedMark}${scope} ${JSON.stringify(message)}\n`)
    })
  }
}
