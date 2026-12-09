// SPDX-License-Identifier: AGPL-3.0-only
// How a launch on Windows judges a launch's directory abandoned: it is this
// user's, holds the file its launcher created and held, and Windows lets it
// rename it, which Windows refuses while any process keeps a file in it open.
// No case here stops a process by its id, which Windows may by then have
// given another process: a launcher ends by a line on its standard input, and
// a stand-in browser once a file appears or by Node's handle on it.
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import {
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Logger,
  PlatformError,
  References,
  Schedule,
  Scope
} from "effect"
import { spawn } from "node:child_process"
import { linkSync, readFileSync, symlinkSync } from "node:fs"
import { basename, join } from "node:path"
import * as UserDataDir from "../src/UserDataDir.ts"
import * as Launcher from "./Launcher.ts"
import { standInBrowser } from "./StandInBrowser.ts"

/** The file a launcher creates and holds in its directory on Windows. */
const launcherHold = "xrio-launcher"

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

/**
 * A launch's sweep of `directory`, as one made a minute and more after the
 * case's directories runs it, so that no case holds only because its
 * directories are young.
 */
const sweep = (directory: string) =>
  Clock.clockWith((clock) =>
    UserDataDir.removeAbandoned(directory).pipe(
      Effect.provideService(Clock.Clock, later(clock, Duration.seconds(61)))
    )
  )

/** A directory in `directory` named as a launch's, with a profile's folder in it, and its launcher's file, closed, where `held` says so. */
const launchDirectoryIn = Effect.fn("launchDirectoryIn")(function*(directory: string, held: boolean) {
  const fileSystem = yield* FileSystem.FileSystem
  const launchDirectory = yield* fileSystem.makeTempDirectory({ directory, prefix: "xrio-browser-" })
  yield* fileSystem.makeDirectory(join(launchDirectory, "user-data"))
  if (held) yield* fileSystem.writeFileString(join(launchDirectory, launcherHold), "")
  return launchDirectory
})

/**
 * A launcher's directory once the launcher has ended at once, as a kill
 * leaves it. Its browser has ended with it: Node puts a child it does not
 * detach, as the driver's spawner does not on Windows, in a job that Windows
 * ends with its parent.
 */
const endedLaunch = Effect.fn("endedLaunch")(function*(environment: Readonly<Record<string, string | undefined>>) {
  const launched = yield* Launcher.start(yield* standInBrowser(), environment)
  yield* launched.endAtOnce
  // As Windows ends the job, a moment after the launcher itself.
  yield* Launcher.untilEnded(launched.browser, "5 seconds")
  return launched
})

/**
 * A stand-in browser that this process starts itself, detached, so that
 * nothing ends it but the case, in a launch's directory of its own in
 * `directory`, which its launcher held and let go. It keeps its profile's
 * `lockfile` open, as Chromium does, and once its pipes are closed runs until
 * the case lets it end, which `letEnd` does, waiting for its exit. When the
 * scope closes, from its start on, its pipes are closed and it is let end
 * too, ended by Node's handle on it should it not end within 10 s, and
 * waited for 5 s more, past which the case fails. `started` is given the
 * process as it starts.
 */
const runningBrowser = Effect.fn("runningBrowser")(function*(
  directory: string,
  started: (browser: ReturnType<typeof spawn>) => void = () => {}
) {
  const fileSystem = yield* FileSystem.FileSystem
  const stop = join(yield* fileSystem.makeTempDirectoryScoped(), "stop")
  const program = yield* standInBrowser({ until: stop })
  const launchDirectory = yield* launchDirectoryIn(directory, true)
  const browser = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const process = spawn(program, [`--user-data-dir=${join(launchDirectory, "user-data")}`], {
        stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
        detached: true
      })
      started(process)
      return process
    }),
    (process) =>
      Effect.sync(() => closePipes(process)).pipe(
        Effect.andThen(Effect.ignore(fileSystem.writeFileString(stop, ""))),
        Effect.andThen(endedWithin(process, 10_000)),
        Effect.flatMap((ended) =>
          ended ? Effect.succeed(true) : Effect.sync(() => process.kill()).pipe(
            Effect.andThen(endedWithin(process, 5_000))
          )
        ),
        Effect.flatMap((ended) => ended ? Effect.void : Effect.die("the stand-in browser did not end"))
      )
  )
  // Its first line comes once it holds its lockfile; an exit or a failed start before it fails the case.
  const ready = yield* Effect.callback<string>((resume) => {
    browser.stderr?.once("data", () => resume(Effect.succeed("ready")))
    browser.once("exit", (code) => resume(Effect.succeed(`exited with ${code}`)))
    browser.once("error", (error) => resume(Effect.succeed(`did not start: ${error.message}`)))
  }).pipe(Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed("said nothing within 10 s") }))
  assert.strictEqual(ready, "ready", "the stand-in browser started")
  closePipes(browser)
  const letEnd = fileSystem.writeFileString(stop, "").pipe(
    Effect.andThen(endedWithin(browser, 10_000)),
    Effect.flatMap((ended) => ended ? Effect.void : Effect.die("the stand-in browser did not end within 10 s"))
  )
  return { launchDirectory, letEnd }
})

/** Closes the DevTools pipes of a stand-in browser this process started, as a launcher that ends closes them. */
const closePipes = (browser: ReturnType<typeof spawn>) => {
  for (const pipe of [browser.stdio[3], browser.stdio[4]]) pipe?.destroy()
}

/** Whether `child` has ended within `millis` milliseconds, as Node's handle on it says. */
const endedWithin = (child: ReturnType<typeof spawn>, millis: number) =>
  Effect.callback<boolean>((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) return resume(Effect.succeed(true))
    const timer = setTimeout(() => resume(Effect.succeed(false)), millis)
    child.once("exit", () => {
      clearTimeout(timer)
      resume(Effect.succeed(true))
    })
  })

layer(NodeServices.layer, { excludeTestServices: true })("removeAbandoned on Windows", (it) => {
  it.effect.skipIf(process.platform !== "win32")(
    "removes a directory whose launcher has ended, and its browser with it, as after a kill, at once",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory
        const launched = yield* endedLaunch(environment)
        assert.isTrue(yield* fileSystem.exists(launched.launchDirectory), "left behind by the ended launcher")

        // A launch right after, with no time passed.
        yield* UserDataDir.removeAbandoned(directory)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a directory whose launch has not yet opened its file, however old",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory
        // As `make` leaves it between creating it and opening its file.
        const starting = yield* launchDirectoryIn(directory, false)

        yield* sweep(directory)
        assert.isTrue(yield* fileSystem.exists(starting))
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a directory whose launcher could not open its file, however old, and warns as it starts",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory
        // The real file system, but the launcher's file cannot be opened.
        const failing: FileSystem.FileSystem = {
          ...fileSystem,
          open: (path, options) =>
            basename(path) === launcherHold
              ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "open",
                  pathOrDescriptor: path
                })
              )
              : fileSystem.open(path, options)
        }
        const logged: Array<string> = []
        const logger = Logger.make((entry) => void logged.push(String(entry.message)))
        const launch = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(launch, Exit.void))
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(FileSystem.FileSystem, failing),
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(References.MinimumLogLevel, "All")
        )
        assert.include(logged, "A later launch cannot remove this launch's directory if this process is killed")

        yield* sweep(directory)
        assert.isTrue(yield* fileSystem.exists(launchDirectory))
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a directory that is no launch's, though named as one, however old",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory
        const backup = join(directory, "xrio-browser-backup")
        yield* fileSystem.makeDirectory(backup)
        yield* fileSystem.writeFileString(join(backup, "kept"), "a user's own")

        yield* sweep(directory)
        assert.strictEqual(yield* fileSystem.readFileString(join(backup, "kept")), "a user's own")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a directory whose browser still runs, with no launcher, and removes it once the browser has ended",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory
        const { launchDirectory, letEnd } = yield* runningBrowser(directory)

        yield* sweep(directory)
        assert.isTrue(yield* fileSystem.exists(launchDirectory), "kept while its browser runs")

        yield* letEnd
        yield* sweep(directory)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a directory whose launcher holds it, and one in which a process keeps a file open, however old",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory
        const launch = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(launch, Exit.void))
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(Scope.provide(launch))
        // As a launch's directory whose launcher has gone, with a file still open in a folder of its profile.
        const opened = yield* launchDirectoryIn(directory, true)
        const holder = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(holder, Exit.void))
        yield* fileSystem.open(join(opened, "user-data", "Cookies"), { flag: "w" }).pipe(Scope.provide(holder))

        yield* sweep(directory)
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(directory)).toSorted(),
          [basename(launchDirectory), basename(opened)].toSorted()
        )

        // Each goes once let go: the open file by a later launch, the launcher's own with its scope.
        yield* Scope.close(holder, Exit.void)
        yield* sweep(directory)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [basename(launchDirectory)])
        yield* Scope.close(launch, Exit.void)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes a directory already moved aside that holds its launcher's file, and leaves one that does not",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory
        // As a removal cut short leaves it: the launcher's file goes last.
        const removing = yield* fileSystem.makeTempDirectory({ directory, prefix: "xrio-removed-" })
        yield* fileSystem.writeFileString(join(removing, launcherHold), "")
        yield* fileSystem.writeFileString(join(removing, "Local State"), "{}")
        // A user's own, named as one.
        const unrelated = join(directory, "xrio-removed-backup")
        yield* fileSystem.makeDirectory(unrelated)
        yield* fileSystem.writeFileString(join(unrelated, "kept"), "a user's own")

        yield* UserDataDir.removeAbandoned(directory)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [basename(unrelated)])
      })
  )

  // A process whose working folder is in the profile keeps Windows from
  // removing it, as a file another process keeps open there without sharing
  // its removal does, and ends 1.5 s later.
  it.effect.skipIf(process.platform !== "win32")(
    "keeps the launcher's file of a directory whose removal was refused, and removes the rest once let go",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory
        const launch = yield* Scope.make()
        const { launchDirectory, userDataDir } = yield* UserDataDir.make(directory).pipe(Scope.provide(launch))
        const holder = spawn(process.execPath, ["-e", "console.log('running'); setTimeout(() => {}, 1500)"], {
          cwd: userDataDir,
          stdio: ["ignore", "pipe", "ignore"]
        })
        // Its working folder is opened as it starts to run, after Node's spawn event; its line comes once it runs.
        yield* Effect.callback<void>((resume) => void holder.stdout?.once("data", () => resume(Effect.void)))
        yield* Scope.close(launch, Exit.void)
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(launchDirectory)).toSorted(),
          [launcherHold, "user-data"].toSorted(),
          "the launcher's file stays beside what could not go"
        )

        assert.isTrue(yield* endedWithin(holder, 10_000), "the holder ended")
        yield* UserDataDir.removeAbandoned(directory)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes an abandoned directory in a temporary folder given in Windows' extended form",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory
        const abandoned = yield* launchDirectoryIn(directory, true)

        yield* UserDataDir.removeAbandoned(`\\\\?\\${directory}`)
        assert.isFalse(yield* fileSystem.exists(abandoned))
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "ends a running browser it started when the case is interrupted before the browser is ready",
    () =>
      Effect.gen(function*() {
        const { directory } = yield* Launcher.temporaryDirectory
        let browser: ReturnType<typeof spawn> | undefined
        yield* Effect.scoped(Effect.gen(function*() {
          const starting = yield* Effect.forkScoped(runningBrowser(directory, (process) => (browser = process)))
          yield* Effect.sync(() => browser).pipe(
            Effect.repeat({ schedule: Schedule.spaced("1 millis"), until: (found) => found !== undefined }),
            Effect.timeout("30 seconds")
          )
          yield* Fiber.interrupt(starting)
        }))
        assert.isTrue(browser !== undefined && (browser.exitCode !== null || browser.signalCode !== null))
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a link named as a launch's directory, and what it points to",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory
        const target = yield* fileSystem.makeTempDirectory({ directory, prefix: "target-" })
        yield* fileSystem.writeFileString(join(target, launcherHold), "")
        // A junction, which a user may make without the right to make symbolic links.
        symlinkSync(target, join(directory, "xrio-browser-link"), "junction")

        yield* sweep(directory)
        assert.isTrue(yield* fileSystem.exists(join(directory, "xrio-browser-link")))
        assert.isTrue(yield* fileSystem.exists(target))
      })
  )
})

/** This user's own temporary folder, Windows' default for `TEMP`. */
const ownTemporaryFolder = () => join(process.env["LOCALAPPDATA"] ?? "", "Temp")

layer(NodeServices.layer, { excludeTestServices: true })("sweeps on Windows", (it) => {
  it.effect.skipIf(process.platform !== "win32")(
    "sweeps this user's own temporary folder, however a path names it",
    () =>
      Effect.gen(function*() {
        const own = ownTemporaryFolder()
        const { directory } = yield* Launcher.temporaryDirectory
        const junction = join(directory, "temporary")
        symlinkSync(own, junction, "junction")
        for (const path of [own, own.toUpperCase(), `\\\\?\\${own}`, junction]) {
          assert.isTrue(yield* UserDataDir.sweeps(path), path)
        }
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "sweeps nothing in a temporary folder elsewhere",
    () =>
      Effect.gen(function*() {
        const { directory } = yield* Launcher.temporaryDirectory
        assert.isFalse(yield* UserDataDir.sweeps(directory))
      })
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("make on Windows", (it) => {
  // A hard link, which any user may make to a file it can write, put at the
  // name of the launcher's file before the launcher opens it.
  it.effect.skipIf(process.platform !== "win32")(
    "opens no entry already at its file's name, and leaves what it links to as it was",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory
        const outside = join(yield* fileSystem.makeTempDirectoryScoped(), "outside")
        yield* fileSystem.writeFileString(outside, "kept")
        // The real file system, but the launch's directory comes with the link in it.
        const linking: FileSystem.FileSystem = {
          ...fileSystem,
          makeTempDirectory: (options) =>
            Effect.tap(fileSystem.makeTempDirectory(options), (made) =>
              Effect.sync(() => linkSync(outside, join(made, launcherHold))))
        }
        const launch = yield* Scope.make()
        yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(FileSystem.FileSystem, linking)
        )
        yield* Scope.close(launch, Exit.void)

        assert.strictEqual(readFileSync(outside, "utf8"), "kept")
      })
  )
})
