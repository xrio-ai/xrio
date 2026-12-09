// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Fiber, FileSystem } from "effect"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { nodeProgram } from "./StandInBrowser.ts"

layer(NodeServices.layer, { excludeTestServices: true })("nodeProgram", (it) => {
  // This package is an ES module package, whose files Node runs as ES modules
  // unless they are named otherwise.
  it.effect("runs its CommonJS source from a folder inside an ES module package", () =>
    Effect.gen(function*() {
      const program = yield* nodeProgram(
        "process.exit(typeof require === \"function\" ? 7 : 1)",
        fileURLToPath(new URL(".", import.meta.url))
      )
      assert.strictEqual(spawnSync(program, [], { stdio: "ignore" }).status, 7)
    }), { timeout: 60_000 })

  // Only Windows builds the program, as a single executable application.
  it.effect.skipIf(process.platform !== "win32")(
    "ends a build interrupted while it runs, before its folder is removed, which then stays removed",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const within = yield* fileSystem.makeTempDirectoryScoped()
        yield* Effect.scoped(Effect.gen(function*() {
          const building = yield* Effect.forkScoped(nodeProgram("process.exit(0)", within))
          // Once the build has started: its folder holds the build's configuration.
          yield* fileSystem.readDirectory(within).pipe(
            Effect.flatMap((names) =>
              names.length === 0 ? Effect.succeed(false) : fileSystem.exists(`${within}/${names[0]}/sea.json`)
            ),
            Effect.repeat({ until: (started) => started }),
            Effect.timeout("30 seconds")
          )
          yield* Fiber.interrupt(building)
        }))
        assert.deepStrictEqual(yield* fileSystem.readDirectory(within), [], "removed")
        yield* Effect.sleep("3 seconds")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(within), [], "still removed")
      }),
    { timeout: 60_000 }
  )
})
