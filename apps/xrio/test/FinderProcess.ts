// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, Option } from "effect"
import { Command } from "effect/cli"
import { appendFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import * as Finder from "../src/Finder.ts"
import * as ProcessState from "../src/ProcessState.ts"
import {
  comparable,
  engineOptionsFor,
  engineVariables,
  readSettings,
  settingsFlags,
  valuesOf
} from "../src/Settings.ts"

/** The script `xrio` runs from, which the Engine this process starts runs `serve` in. */
const main = fileURLToPath(new URL("../src/main.ts", import.meta.url))

/**
 * A client of the Engine on the state directory its first argument names, as
 * the CLI and the MCP server are: it finds the Engine running there, or
 * starts one with this repository's `xrio` and its own environment, and
 * prints what it found as one line of JSON, `{ "url", "pid" }`, or why it
 * found none. The process of each Engine it starts is added, as a line, to
 * the file its second argument names, as it starts, by its id and then, on
 * Linux, its start, read then, so that a test can end it whatever the client
 * finds, and only while it is still that process. Any further arguments are
 * setting flags, as a command of the CLI's takes them: it reads its settings
 * from them, its environment and the config files as such a command does,
 * gives an Engine it starts those its flags gave (`Settings.engineVariables`),
 * and prints its own settings as `GET /v1/engine` gives an Engine's, made with
 * the key it found, as `settings`.
 */
const client = Command.make("client", { settings: settingsFlags }, ({ settings: flags }) =>
  Effect.gen(function*() {
    const { reads } = yield* readSettings(Option.none(), flags)
    const startedFile = process.argv[3]
    const engine = yield* Finder.findOrStart(process.argv[2] ?? "", {
      xrio: [process.execPath, main],
      variables: engineVariables(Option.none(), reads),
      ...(startedFile === undefined ? {} : {
        onStart: (pid: number) =>
          appendFileSync(startedFile, `${pid} ${Effect.runSync(ProcessState.startOf(pid)) ?? ""}\n`)
      })
    })
    // The Engine's options as `xrio serve` makes them, for the browser it runs.
    const settings = valuesOf(reads)
    const browser = Option.isSome(settings.browser)
      ? Option.some(yield* engineOptionsFor(settings, settings.browser.value))
      : Option.none()
    yield* Console.log(
      JSON.stringify({ url: engine.url, pid: engine.pid, settings: yield* comparable(reads, engine.key, browser) })
    )
  }).pipe(Effect.catch((error) => Console.log(JSON.stringify({ refused: error._tag })))))

const program = Command.runWith(client, { version: "test" })(process.argv.slice(4))

/** This file, which a test runs as a process of its own. */
export const path = fileURLToPath(import.meta.url)

if (import.meta.main) {
  NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
}
