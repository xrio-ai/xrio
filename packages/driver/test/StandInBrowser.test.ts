// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Exit, Fiber, FileSystem, Scheduler } from "effect"
import { spawnSync } from "node:child_process"
import { statSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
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
const builderRunning = Effect.fn("builderRunning")(function*(within: string) {
  const fileSystem = yield* FileSystem.FileSystem
  yield* fileSystem.readDirectory(within).pipe(
    Effect.flatMap((names) =>
      names.length === 0 ? Effect.succeed(false) : fileSystem.exists(join(within, names[0] ?? "", "running"))
    ),
    Effect.repeat({ until: (running) => running }),
    Effect.timeout("30 seconds")
  )
})

/** A builder that makes nothing and ends at once, for cases of the programs' own bookkeeping. */
const makesNothing = () => ["-e", "0"]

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

  // An ask that yields after each step, interrupted after each number of the
  // test's own yields in turn, so that some interruption falls at each point
  // between the ask's start and its wait, the build's reservation among them.
  it.effect(
    "starts each build it reserves, wherever the ask that reserved it is interrupted",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        for (let yields = 0; yields <= 50; yields++) {
          const within = yield* fileSystem.makeTempDirectoryScoped()
          const programs = windowsPrograms(makesNothing)
          yield* Effect.addFinalizer(() => programs.remove())
          const asking = yield* Effect.forkChild(
            programs.program(within).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
          )
          for (let yielded = 0; yielded < yields; yielded++) yield* Effect.yieldNow
          yield* Fiber.interrupt(asking)
          const next = yield* Effect.exit(programs.program(within).pipe(Effect.timeout("5 seconds")))
          assert.isTrue(Exit.isSuccess(next), `the next ask, after an interruption at ${yields} yields`)
        }
      }),
    { timeout: 120_000 }
  )

  it.effect("refuses an ask once its removal has started, and leaves no folder behind", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const first = yield* fileSystem.makeTempDirectoryScoped()
      const second = yield* fileSystem.makeTempDirectoryScoped()
      const programs = windowsPrograms(makesNothing)
      yield* Effect.addFinalizer(() => programs.remove())
      yield* programs.program(first)
      yield* programs.remove()
      assert.isTrue(Exit.hasDies(yield* Effect.exit(programs.program(second))), "refused")
      yield* programs.remove()
      assert.deepStrictEqual(
        [yield* fileSystem.readDirectory(first), yield* fileSystem.readDirectory(second)],
        [[], []],
        "nothing left"
      )
    }), { timeout: 60_000 })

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
        const programs = windowsPrograms(makesNothing)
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

/** Vitest's own entry, started by node, as on every system. */
const vitest = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs")

/** A test file that makes a stand-in, runs it and reads its status. */
const standInFile = `// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { spawnSync } from "node:child_process"
import { buildStandInsFirst, nodeProgram } from "../StandInBrowser.ts"

buildStandInsFirst()

layer(NodeServices.layer, { excludeTestServices: true })("a file", (it) => {
  it.effect("runs its stand-in", () =>
    Effect.gen(function*() {
      const program = yield* nodeProgram("process.exit(7)")
      assert.strictEqual(spawnSync(program, [], { stdio: "ignore" }).status, 7)
    }), { timeout: 60_000 })
})
`

layer(NodeServices.layer, { excludeTestServices: true })("buildStandInsFirst", (it) => {
  // Run without isolation, as Vitest's --no-isolate runs files, the two files
  // share this module in one worker, and the second runs after the first
  // removed its programs.
  it.effect("gives each test file programs of its own, where files share the module", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // In this folder, so that the files find this package's modules.
      const folder = yield* fileSystem.makeTempDirectoryScoped({ directory: packageFolder })
      yield* fileSystem.writeFileString(join(folder, "first.case.ts"), standInFile)
      yield* fileSystem.writeFileString(join(folder, "second.case.ts"), standInFile)
      // Its own configuration, so that Vitest does not take the repository's.
      yield* fileSystem.writeFileString(
        join(folder, "vitest.config.mjs"),
        "export default { test: { include: [\"*.case.ts\"], isolate: false, maxWorkers: 1, hookTimeout: 120000 } }\n"
      )
      // Without the outer run's variables, which would make Vitest take itself for one of its workers.
      const environment = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST"))
      )
      const run = spawnSync(process.execPath, [vitest, "run", "--root", folder, "--reporter=verbose"], {
        cwd: folder,
        env: environment,
        encoding: "utf8"
      })
      assert.strictEqual(run.status, 0, `${run.stdout}${run.stderr}`)
      assert.match(run.stdout, /2 passed/, "both files' cases")
    }), { timeout: 120_000 })
})
