// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Exit, Fiber, FileSystem } from "effect"
import { spawnSync } from "node:child_process"
import { statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { buildStandInsFirst, nodeProgram, standInProgramBuilt, windowsPrograms } from "./StandInBrowser.ts"

/** This package's own folder, an ES module package's. */
const packageFolder = fileURLToPath(new URL(".", import.meta.url))

buildStandInsFirst([tmpdir(), packageFolder])

/** A builder that writes the file `running` in its folder once it runs, then runs in it until it is ended. */
const runs = () => ["-e", "require('node:fs').writeFileSync('running', ''); setInterval(() => {}, 60000)"]

layer(NodeServices.layer, { excludeTestServices: true })("nodeProgram", (it) => {
  // Only Windows builds a program, as a single executable application. The
  // first case of the file, so that no stand-in has asked for a program yet.
  it.effect.skipIf(process.platform !== "win32")(
    "has each named folder's program built before the file's first case",
    () =>
      Effect.sync(() => {
        assert.isTrue(standInProgramBuilt(), "the temporary directory's")
        assert.isTrue(standInProgramBuilt(packageFolder), "the package folder's")
      })
  )

  // This package is an ES module package, whose files Node runs as ES modules
  // unless they are named otherwise.
  it.effect("runs its CommonJS source from a folder inside an ES module package", () =>
    Effect.gen(function*() {
      const program = yield* nodeProgram("process.exit(typeof require === \"function\" ? 7 : 1)", packageFolder)
      assert.strictEqual(spawnSync(program, [], { stdio: "ignore" }).status, 7)
    }), { timeout: 60_000 })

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

/** Once a builder of `runs`' kind runs in its folder in `within`: its first step writes the file `running`. */
const builderRunning = (within: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    yield* fileSystem.readDirectory(within).pipe(
      Effect.flatMap((names) =>
        names.length === 0 ? Effect.succeed(false) : fileSystem.exists(join(within, names[0] ?? "", "running"))
      ),
      Effect.repeat({ until: (running) => running }),
      Effect.timeout("30 seconds")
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
        yield* Effect.addFinalizer(() => programs.remove())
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
        yield* programs.remove()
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
        // Removed however the case ends, so that its builder never outlives it.
        yield* Effect.addFinalizer(() => programs.remove())
        yield* Effect.forkChild(programs.program(within))
        yield* builderRunning(within)
        yield* programs.remove()
        assert.deepStrictEqual(yield* fileSystem.readDirectory(within), [], "removed")
      }),
    { timeout: 60_000 }
  )

  it.effect("ends an ask still waiting on a build that the removal ends", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const within = yield* fileSystem.makeTempDirectoryScoped()
      const programs = windowsPrograms(runs)
      yield* Effect.addFinalizer(() => programs.remove())
      const asking = yield* Effect.forkChild(programs.program(within))
      yield* builderRunning(within)
      yield* programs.remove()
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(asking).pipe(Effect.timeout("5 seconds"))), "interrupted")
    }), { timeout: 60_000 })

  // A builder that takes half a second to end once it is asked to, as Windows
  // does not let a process put off its end.
  it.effect.skipIf(process.platform === "win32")(
    "goes on with a removal whose caller is interrupted, and a later removal waits for its end",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const within = yield* fileSystem.makeTempDirectoryScoped()
        const programs = windowsPrograms(() => [
          "-e",
          "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 500)); require('node:fs').writeFileSync('running', ''); setInterval(() => {}, 60000)"
        ])
        yield* Effect.addFinalizer(() => programs.remove())
        yield* Effect.forkChild(programs.program(within))
        yield* builderRunning(within)
        const removing = yield* Effect.forkChild(programs.remove())
        yield* Effect.sleep("100 millis")
        yield* Fiber.interrupt(removing)
        yield* programs.remove()
        assert.deepStrictEqual(yield* fileSystem.readDirectory(within), [], "removed")
      }),
    { timeout: 60_000 }
  )

  // Where a folder's permissions keep what is in it from being removed, which
  // neither Windows nor the root account holds to. The builder makes nothing,
  // since only the removal is under test.
  it.effect.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fails its removal where a program's folder cannot be removed",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const within = yield* fileSystem.makeTempDirectoryScoped()
        const programs = windowsPrograms(() => ["-e", "0"])
        // However the case ends; its own removal's failure is the case's to read.
        yield* Effect.addFinalizer(() => Effect.exit(programs.remove()))
        yield* programs.program(within)
        // Writable again before the programs' removal at the case's end, and the case's own folder's.
        yield* Effect.acquireRelease(
          fileSystem.chmod(within, 0o500),
          () => Effect.orDie(fileSystem.chmod(within, 0o700))
        )
        assert.isTrue(Exit.hasDies(yield* Effect.exit(programs.remove())), "the removal failed")
      }),
    { timeout: 60_000 }
  )
})
