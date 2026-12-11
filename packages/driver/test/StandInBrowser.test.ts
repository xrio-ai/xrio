// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Fiber, FileSystem } from "effect"
import { spawnSync } from "node:child_process"
import { statSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { buildStandInsFirst, nodeProgram, windowsPrograms } from "./StandInBrowser.ts"

buildStandInsFirst()

/** A builder that writes the file `running` in its folder once it runs, then runs in it until it is ended. */
const runs = () => ["-e", "require('node:fs').writeFileSync('running', ''); setInterval(() => {}, 60000)"]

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

  // Only Windows builds a program, as a single executable application.
  it.effect.skipIf(process.platform !== "win32")(
    "runs each stand-in's own source, each from a link to the one program",
    () =>
      Effect.gen(function*() {
        const first = yield* nodeProgram("process.exit(7)")
        const second = yield* nodeProgram("process.exit(8)")
        assert.deepStrictEqual(
          [spawnSync(first, [], { stdio: "ignore" }).status, spawnSync(second, [], { stdio: "ignore" }).status],
          [7, 8]
        )
        assert.strictEqual(statSync(first).ino, statSync(second).ino, "one file")
      }),
    { timeout: 60_000 }
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("windowsPrograms", (it) => {
  it.effect.skipIf(process.platform !== "win32")(
    "builds one program in a folder, which an ask interrupted leaves building for the next, and removes it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const within = yield* fileSystem.makeTempDirectoryScoped()
        const programs = windowsPrograms()
        const asking = yield* Effect.forkChild(programs.program(within))
        // Once the build has made its folder.
        yield* fileSystem.readDirectory(within).pipe(
          Effect.repeat({ until: (names) => names.length > 0 }),
          Effect.timeout("30 seconds")
        )
        yield* Fiber.interrupt(asking)
        const program = yield* programs.program(within)
        assert.strictEqual(yield* programs.program(within), program)
        assert.strictEqual((yield* fileSystem.readDirectory(within)).length, 1, "one folder")
        yield* programs.remove
        assert.deepStrictEqual(yield* fileSystem.readDirectory(within), [], "removed")
      }),
    { timeout: 60_000 }
  )

  // The builder here runs in the folder until it is ended, which keeps
  // Windows from removing the folder: the folder's removal, which tries
  // again for about 5.5 s, succeeds only once the builder has been ended.
  it.effect.skipIf(process.platform !== "win32")(
    "ends a build still running when its programs are removed, before its folder is removed",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const within = yield* fileSystem.makeTempDirectoryScoped()
        const programs = windowsPrograms(runs)
        yield* Effect.forkChild(programs.program(within))
        // Once the builder runs: its first step writes the file.
        yield* fileSystem.readDirectory(within).pipe(
          Effect.flatMap((names) =>
            names.length === 0 ? Effect.succeed(false) : fileSystem.exists(join(within, names[0] ?? "", "running"))
          ),
          Effect.repeat({ until: (running) => running }),
          Effect.timeout("30 seconds")
        )
        yield* programs.remove
        assert.deepStrictEqual(yield* fileSystem.readDirectory(within), [], "removed")
      }),
    { timeout: 60_000 }
  )
})
