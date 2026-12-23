// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { hasConsoleWindow, workerHasConsoleWindow } from "@xrio-ai/content/test/ConsoleWindow"
import { Console, Effect } from "effect"
import { writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import * as Finder from "../src/Finder.ts"

/**
 * Run with a state directory as its argument, a client that starts an Engine
 * there with `Finder.findOrStart`'s default command, which runs this file
 * again, with `serve`: it prints what the finder found as one line of JSON,
 * `{ "refused", "reason" }` when it found none. Run with `serve`, the Engine
 * it starts, which takes no Engine's part: it writes its Node options and
 * `NODE_OPTIONS` to the file `XRIO_TEST_ENGINE_OPTIONS` names, as JSON
 * `{ "execArgv", "args", "nodeOptions", "serverVariables", "consoleWindow",
 * "workerConsoleWindow" }`, `serverVariables` the names of `XRIO_HOST`,
 * `XRIO_API_KEY`, `XRIO_PORT`, `XRIO_NO_AUTHENTICATION` and `XRIO_CDP_PORT`
 * it has, `consoleWindow` whether it has a console window on Windows, and
 * `workerConsoleWindow` whether a worker process it starts as the Engine's
 * pool starts one, to read pages, has one, each `null` elsewhere; then it
 * exits 0, which ends the client's wait at once. With `XRIO_TEST_CLEAR_NODE_DEBUG` of 1, the client removes
 * `NODE_DEBUG` from its environment before it looks.
 */
const client = Effect.gen(function*() {
  // A client that removes NODE_DEBUG from its environment after Node has read it.
  if (process.env["XRIO_TEST_CLEAR_NODE_DEBUG"] === "1") delete process.env["NODE_DEBUG"]
  const engine = yield* Finder.findOrStart(process.argv[2] ?? "")
  yield* Console.log(JSON.stringify({ url: engine.url, pid: engine.pid }))
}).pipe(
  Effect.catch((error) =>
    Console.log(JSON.stringify({ refused: error._tag, reason: "reason" in error ? error.reason : "" }))
  )
)

/** This file, which a test runs as a process of its own. */
export const path = fileURLToPath(import.meta.url)

if (import.meta.main) {
  if (process.argv[2] === "serve") {
    const onWindows = process.platform === "win32"
    writeFileSync(
      process.env["XRIO_TEST_ENGINE_OPTIONS"] ?? "",
      JSON.stringify({
        execArgv: process.execArgv,
        args: process.argv.slice(2),
        nodeOptions: process.env["NODE_OPTIONS"] ?? null,
        serverVariables: ["XRIO_HOST", "XRIO_API_KEY", "XRIO_PORT", "XRIO_NO_AUTHENTICATION", "XRIO_CDP_PORT"].filter((
          name
        ) => process.env[name] !== undefined),
        consoleWindow: onWindows ? hasConsoleWindow() : null,
        workerConsoleWindow: onWindows ? await workerHasConsoleWindow() : null
      })
    )
  } else {
    NodeRuntime.runMain(client.pipe(Effect.provide(NodeServices.layer)))
  }
}
