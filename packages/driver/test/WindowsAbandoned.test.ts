// SPDX-License-Identifier: AGPL-3.0-only
// How a launch on Windows judges a launch's directory abandoned: it is a
// minute old and Windows lets it rename it, which Windows refuses while any
// process keeps a file in it open; and how a launcher removes its own while
// something still holds it. No case here stops a process by its id,
// which Windows may by then have given another process: a launcher ends by a
// line on its standard input, and a stand-in browser once a file appears.
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Clock, Duration, Effect, Exit, FileSystem, Logger, References, Scope } from "effect"
import { spawn } from "node:child_process"
import { symlinkSync } from "node:fs"
import { basename, join } from "node:path"
import * as UserDataDir from "../src/UserDataDir.ts"
import * as Launcher from "./Launcher.ts"
import { standInBrowser } from "./StandInBrowser.ts"

/**
 * This clock, `by` later: what a launch made a while after the directories
 * the case made reads, without the case waiting that long. Its sleeps are
 * the clock's own.
 */
const later = (clock: Clock.Clock, by: Duration.Duration): Clock.Clock => {
  const millis = Duration.toMillis(by)
  return {
    currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + millis,
    currentTimeMillis: Effect.map(clock.currentTimeMillis, (now) => now + millis),
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe() + BigInt(millis) * 1_000_000n,
    currentTimeNanos: Effect.map(clock.currentTimeNanos, (now) => now + BigInt(millis) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    sleep: (duration) => clock.sleep(duration)
  }
}

/** A launch's sweep of `directory`, as one made `after` the case's directories runs it. */
const sweepAfter = (directory: string, after: Duration.Input) =>
  Clock.clockWith((clock) =>
    UserDataDir.removeAbandoned(directory).pipe(
      Effect.provideService(Clock.Clock, later(clock, Duration.fromInputUnsafe(after)))
    )
  )

/**
 * A launcher's directory once the launcher has ended at once, as a kill
 * leaves it. Its browser has ended with it: Node puts a child it does not
 * detach, as the driver's spawner does not on Windows, in a job that Windows
 * ends with its parent.
 */
const endedLaunch = Effect.fn("endedLaunch")(function*(environment: Readonly<Record<string, string | undefined>>) {
  const launched = yield* Launcher.start(yield* standInBrowser(), environment)
  yield* launched.endAtOnce
  assert.isFalse(yield* UserDataDir.isRunning(launched.browser), "its browser ended with it")
  return launched
})

/**
 * A stand-in browser that this process starts itself, detached, so that
 * nothing ends it but the case, in a launch's directory of its own in
 * `directory`, with no launcher. It keeps its profile's `lockfile` open, as
 * Chromium does, and once its pipes are closed runs until the case lets it
 * end, which `letEnd` does, waiting for its exit. So does the scope's close.
 */
const runningBrowser = Effect.fn("runningBrowser")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const stop = join(yield* fileSystem.makeTempDirectoryScoped(), "stop")
  const program = yield* standInBrowser({ until: stop })
  const launchDirectory = yield* fileSystem.makeTempDirectory({ directory, prefix: "xrio-browser-" })
  yield* fileSystem.makeDirectory(join(launchDirectory, "user-data"))
  const browser = spawn(program, [`--user-data-dir=${join(launchDirectory, "user-data")}`], {
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    detached: true
  })
  const exited = new Promise<void>((resolve) => browser.once("exit", () => resolve()))
  // Its first line comes once it holds its lockfile.
  yield* Effect.promise(() => new Promise<void>((resolve) => browser.stderr?.once("data", () => resolve())))
  for (const pipe of [browser.stdio[3], browser.stdio[4]]) if (pipe !== null && pipe !== undefined) pipe.destroy()
  const letEnd = fileSystem.writeFileString(stop, "").pipe(
    Effect.andThen(Effect.promise(() => exited)),
    Effect.timeout("10 seconds")
  )
  yield* Effect.addFinalizer(() => Effect.orDie(letEnd))
  return { launchDirectory, letEnd }
})

layer(NodeServices.layer, { excludeTestServices: true })("removeAbandoned on Windows", (it) => {
  it.effect.skipIf(process.platform !== "win32")(
    "removes a directory a minute old whose launcher has ended, and its browser with it, as after a kill",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory
        const launched = yield* endedLaunch(environment)
        assert.isTrue(yield* fileSystem.exists(launched.launchDirectory), "left behind by the ended launcher")

        yield* sweepAfter(directory, "61 seconds")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a directory younger than a minute, as one whose launcher may not yet hold it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory
        const launched = yield* endedLaunch(environment)

        yield* sweepAfter(directory, "50 seconds")
        assert.isTrue(yield* fileSystem.exists(launched.launchDirectory))
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a directory whose browser still runs, with no launcher, and removes it once the browser has ended",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory
        const { launchDirectory, letEnd } = yield* runningBrowser(directory)

        yield* sweepAfter(directory, "61 seconds")
        assert.isTrue(yield* fileSystem.exists(launchDirectory), "kept while its browser runs")

        yield* letEnd
        yield* sweepAfter(directory, "61 seconds")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a directory whose launcher holds it, and one in which a process keeps a file open",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory
        const launch = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(launch, Exit.void))
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(Scope.provide(launch))
        // As a launch's directory whose launcher has gone, with a file still open in a folder of its profile.
        const opened = yield* fileSystem.makeTempDirectory({ directory, prefix: "xrio-browser-" })
        yield* fileSystem.makeDirectory(join(opened, "user-data"))
        const holder = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(holder, Exit.void))
        yield* fileSystem.open(join(opened, "user-data", "Cookies"), { flag: "w" }).pipe(Scope.provide(holder))

        yield* sweepAfter(directory, "61 seconds")
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(directory)).toSorted(),
          [basename(launchDirectory), basename(opened)].toSorted()
        )

        // Each goes once let go: the open file by a later launch, the launcher's own with its scope.
        yield* Scope.close(holder, Exit.void)
        yield* sweepAfter(directory, "61 seconds")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [basename(launchDirectory)])
        yield* Scope.close(launch, Exit.void)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a link named as a launch's directory, and what it points to",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory
        const target = yield* fileSystem.makeTempDirectory({ directory, prefix: "target-" })
        // A junction, which a user may make without the right to make symbolic links.
        symlinkSync(target, join(directory, "xrio-browser-link"), "junction")

        yield* sweepAfter(directory, "61 seconds")
        assert.isTrue(yield* fileSystem.exists(join(directory, "xrio-browser-link")))
        assert.isTrue(yield* fileSystem.exists(target))
      })
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("make on Windows", (it) => {
  // A process whose working folder is the directory, which keeps Windows
  // from removing it, as a file another process keeps open there without
  // sharing its removal does, and which ends by itself 1.5 s later.
  it.effect.skipIf(process.platform !== "win32")(
    "tries the removal of its own directory again while something holds it, and says so",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory
        const logged: Array<string> = []
        const logger = Logger.make((entry) => void logged.push(String(entry.message)))
        yield* Effect.scoped(Effect.gen(function*() {
          const { launchDirectory } = yield* UserDataDir.make(directory)
          // Its working folder is opened as it starts to run, after Node's spawn event; its line comes once it runs.
          yield* Effect.callback<void>((resume) => {
            spawn(process.execPath, ["-e", "console.log('running'); setTimeout(() => {}, 1500)"], {
              cwd: launchDirectory,
              stdio: ["ignore", "pipe", "ignore"]
            }).stdout?.once("data", () => resume(Effect.void))
          })
        })).pipe(Effect.provide(Logger.layer([logger])), Effect.provideService(References.MinimumLogLevel, "All"))

        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
        assert.include(logged, "The launch's directory was removed only on a later try, once nothing held it")
      }),
    { timeout: 30_000 }
  )
})
