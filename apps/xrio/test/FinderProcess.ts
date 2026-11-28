// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect } from "effect"
import { appendFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import * as Finder from "../src/Finder.ts"

/** The script `xrio` runs from, which the Engine this process starts runs `serve` in. */
const main = fileURLToPath(new URL("../src/main.ts", import.meta.url))

/**
 * A client of the Engine on the state directory its first argument names, as
 * the CLI and the MCP server are: it finds the Engine running there, or
 * starts one with this repository's `xrio` and its own environment, and
 * prints what it found as one line of JSON, `{ "url", "pid" }`, or why it
 * found none. The process of each Engine it starts is added, as a line, to
 * the file its second argument names, as it starts, so that a test can end
 * it whatever the client finds.
 */
const program = Effect.gen(function*() {
  const startedFile = process.argv[3]
  const engine = yield* Finder.findOrStart(process.argv[2] ?? "", {
    xrio: [process.execPath, main],
    ...(startedFile === undefined ? {} : { onStart: (pid: number) => appendFileSync(startedFile, `${pid}\n`) })
  })
  yield* Console.log(JSON.stringify({ url: engine.url, pid: engine.pid }))
}).pipe(Effect.catch((error) => Console.log(JSON.stringify({ refused: error._tag }))))

/** This file, which a test runs as a process of its own. */
export const path = fileURLToPath(import.meta.url)

if (import.meta.main) {
  NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
}
