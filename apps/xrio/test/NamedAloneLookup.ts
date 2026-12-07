// SPDX-License-Identifier: AGPL-3.0-only
// Run by SettingsWindowsPaths.test.ts as a Node process of its own, in the
// environment that case gives it, as a user's shell would: looks up the
// browser named alone in its first argument by `browserFileOf`'s own default
// search path, which reads this process's environment, with this process's
// working directory and home as the place, and prints the file found, or the
// refusal's words. With `--no-search-path` after the name, it first removes
// its search path, in any letter case: on Windows Node's launch of a process
// gives it the parent's `PATH` where the environment it is given has none.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, Result } from "effect"
import { homedir } from "node:os"
import { Place } from "../src/ConfigFile.ts"
import { browserFileOf } from "../src/Settings.ts"

if (process.argv[3] === "--no-search-path") {
  for (const name of Object.keys(process.env)) {
    if (name.toUpperCase() === "PATH") delete process.env[name]
  }
}

const found = await Effect.runPromise(
  Effect.result(browserFileOf(process.argv[2] ?? "chrome.exe")).pipe(
    Effect.provideService(Place, { workingDirectory: process.cwd(), platform: process.platform, home: homedir() }),
    Effect.provide(NodeServices.layer)
  )
)
process.stdout.write(`${Result.isSuccess(found) ? found.success : found.failure.message}\n`)
