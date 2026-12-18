// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Exit, FileSystem, Logger, Option, PlatformError, Schedule, Schema, Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { symlinkSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { hostname } from "node:os"
import { basename, join, normalize } from "node:path"
import * as UserDataDir from "../src/UserDataDir.ts"
import * as WindowsDirectoryCalls from "../src/WindowsDirectoryCalls.ts"
import * as Launcher from "./Launcher.ts"
import { buildStandInsFirst, standInBrowser } from "./StandInBrowser.ts"

// Its stand-ins run only on other systems than Windows, so it builds no Windows program.
buildStandInsFirst([])

// The record of who uses a directory, as `UserDataDir` writes it.
const DirectoryRecord = Schema.fromJsonString(Schema.Struct({
  host: Schema.String,
  boot: Schema.optional(Schema.String),
  processNamespace: Schema.optional(Schema.String),
  processId: Schema.optional(Schema.Int),
  started: Schema.optional(Schema.String)
}))

/**
 * Whether the tests' launcher runs here as on Windows: there a launch's
 * directory is held by its launcher's file, not by a Unix socket judged with
 * its record, and the launcher is not signalled by its process group, so the
 * cases that start it, or that read its socket, run on Linux and macOS. The
 * sweep's cases on Windows are in `WindowsAbandoned.test.ts`.
 */
const launcherOnWindows = process.platform === "win32"

/**
 * What a launch's close leaves in its folder of the directory at
 * `launchDirectory`: on Windows, a placeholder at its path, so that a process
 * of its browser that writes late can put nothing back there; elsewhere,
 * nothing.
 */
const leftByClose = (launchDirectory: string) => process.platform === "win32" ? [basename(launchDirectory)] : []

/** On Windows, that what is at `launchDirectory` is a launch's placeholder (`leftByClose`). */
const placeholderAt = Effect.fn("placeholderAt")(function*(launchDirectory: string) {
  if (process.platform !== "win32") return
  const fileSystem = yield* FileSystem.FileSystem
  assert.strictEqual(yield* fileSystem.readFileString(launchDirectory), UserDataDir.placeholderText)
})

/** Whether the Unix socket at `path` accepts a connection. */
const answers = Effect.fn("answers")((path: string) =>
  Effect.callback<boolean>((resume) => {
    const socket = connect({ path })
    socket.once("connect", () => {
      socket.destroy()
      resume(Effect.succeed(true))
    })
    socket.once("error", () => resume(Effect.succeed(false)))
    return Effect.sync(() => void socket.destroy())
  })
)

/** Changes the record of who uses a launch's directory. */
const rewriteRecord = Effect.fn("rewriteRecord")(function*(
  launchDirectory: string,
  change: (record: typeof DirectoryRecord.Type) => typeof DirectoryRecord.Type
) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = `${launchDirectory}/xrio-browser.json`
  // Strict, so that a field this copy lacks fails rather than being dropped.
  const record = yield* Schema.decodeUnknownEffect(DirectoryRecord, { onExcessProperty: "error" })(
    yield* fileSystem.readFileString(path)
  )
  yield* fileSystem.writeFileString(path, yield* Schema.encodeEffect(DirectoryRecord)(change(record)))
})

layer(NodeServices.layer, { excludeTestServices: true })("removeAbandoned", (it) => {
  it.effect.skipIf(launcherOnWindows)(
    "removes the directory of a browser killed with its launcher, and leaves a running launcher's",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const executablePath = yield* standInBrowser()
        const killed = yield* Launcher.start(executablePath, environment)
        const running = yield* Launcher.start(executablePath, environment)
        yield* Launcher.kill(killed)
        assert.isTrue(yield* fileSystem.exists(killed.launchDirectory), "left behind by the killed launcher")

        yield* UserDataDir.removeAbandoned(directory)
        assert.isFalse(yield* fileSystem.exists(killed.launchDirectory))
        assert.isTrue(yield* fileSystem.exists(running.launchDirectory))
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(launcherOnWindows)(
    "leaves a running launcher's directory whichever processes its record names",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const executablePath = yield* standInBrowser()
        const killed = yield* Launcher.start(executablePath, environment)
        const running = yield* Launcher.start(executablePath, environment)
        yield* Launcher.kill(killed)
        // As a launcher in another PID namespace sees a record: its browser's
        // id names a process that does not run here.
        yield* rewriteRecord(running.launchDirectory, (record) => ({ ...record, processId: killed.browser }))

        yield* UserDataDir.removeAbandoned(directory)
        assert.isTrue(yield* fileSystem.exists(running.launchDirectory))
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(launcherOnWindows)(
    "removes the directory of a browser that outlives its killed launcher once it ends, without waiting for it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const launched = yield* Launcher.start(yield* standInBrowser("forever"), environment)
        // A `ps` that could not be read is not ignored with the rest: it fails the case.
        yield* Effect.addFinalizer(() =>
          Launcher.killBrowser(launched).pipe(Effect.catchTag("ProcessUnread", Effect.die), Effect.ignore)
        )
        yield* Launcher.killLauncher(launched)
        yield* UserDataDir.removeAbandoned(directory)
        assert.isTrue(yield* fileSystem.exists(launched.launchDirectory), "kept while its browser runs")

        yield* Launcher.killBrowser(launched)
        yield* Launcher.untilGone(launched.launchDirectory)
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(launcherOnWindows)(
    "removes at once the directory of a browser in another PID namespace, behind a file its late writers cannot write under",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const launched = yield* Launcher.start(yield* standInBrowser("writes late"), environment)
        // A `ps` that could not be read is not ignored with the rest: it fails the case.
        yield* Effect.addFinalizer(() =>
          Launcher.killBrowser(launched).pipe(Effect.catchTag("ProcessUnread", Effect.die), Effect.ignore)
        )
        yield* Launcher.killLauncher(launched)
        // As a launch in another container on this kernel reads a record:
        // its browser runs where this process cannot see it.
        yield* rewriteRecord(launched.launchDirectory, (record) => ({ ...record, processNamespace: "pid:[1]" }))

        yield* UserDataDir.removeAbandoned(directory)
        // The browser writes once its directory has gone, then ends.
        yield* Launcher.untilEnded(launched.browser)
        const left = yield* fileSystem.stat(launched.launchDirectory)
        assert.deepStrictEqual([left.type, Number(left.size)], ["File", 0])
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [basename(launched.launchDirectory)])
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(launcherOnWindows)(
    "moves a directory a late writer makes again aside too, until the file is in place",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const killed = yield* Launcher.start(yield* standInBrowser(), environment)
        yield* Launcher.kill(killed)
        yield* rewriteRecord(killed.launchDirectory, (record) => ({ ...record, processNamespace: "pid:[1]" }))
        // The real file system, but a writer makes the directory again, with a
        // file in it, right after it is first moved, before the file is there.
        let moves = 0
        const racing: FileSystem.FileSystem = {
          ...fileSystem,
          rename: (from, to) =>
            fileSystem.rename(from, to).pipe(
              Effect.tap(() =>
                from === killed.launchDirectory && moves++ === 0
                  ? fileSystem.makeDirectory(`${from}/Xrio Sessions`, { recursive: true }).pipe(
                    Effect.andThen(fileSystem.writeFileString(`${from}/Xrio Sessions/late`, "stored late")),
                    Effect.orDie
                  )
                  : Effect.void
              )
            )
        }

        yield* UserDataDir.removeAbandoned(directory).pipe(Effect.provideService(FileSystem.FileSystem, racing))
        assert.strictEqual(moves, 2)
        const left = yield* fileSystem.stat(killed.launchDirectory)
        assert.deepStrictEqual([left.type, Number(left.size)], ["File", 0])
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [basename(killed.launchDirectory)])
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "linux")(
    "names in its record the PID namespace its launcher runs in",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { environment } = yield* Launcher.temporaryDirectory()
        const launched = yield* Launcher.start(yield* standInBrowser(), environment)
        const record = yield* Schema.decodeUnknownEffect(DirectoryRecord)(
          yield* fileSystem.readFileString(`${launched.launchDirectory}/xrio-browser.json`)
        )
        assert.strictEqual(record.processNamespace, yield* fileSystem.readLink("/proc/self/ns/pid"))
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "linux")(
    "removes a killed browser's directory once its process id has gone to another process",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const killed = yield* Launcher.start(yield* standInBrowser(), environment)
        yield* Launcher.kill(killed)
        // As when ids wrap around in this PID namespace: the id names a
        // running process, this one, which started at another time.
        yield* rewriteRecord(killed.launchDirectory, (record) => ({ ...record, processId: process.pid }))

        yield* UserDataDir.removeAbandoned(directory)
        assert.isFalse(yield* fileSystem.exists(killed.launchDirectory))
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(launcherOnWindows)(
    "leaves a directory whose browser ran on another host",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const killed = yield* Launcher.start(yield* standInBrowser(), environment)
        yield* Launcher.kill(killed)
        // Another name, and on Linux another kernel's boot id.
        yield* rewriteRecord(killed.launchDirectory, ({ boot, ...record }) => ({
          ...record,
          host: `not-${record.host}`,
          ...(boot === undefined ? {} : { boot: `not-${boot}` })
        }))

        yield* UserDataDir.removeAbandoned(directory)
        assert.isTrue(yield* fileSystem.exists(killed.launchDirectory))
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "linux")(
    "removes a killed launcher's directory recorded under another name on this kernel, as by another container in this PID namespace",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const killed = yield* Launcher.start(yield* standInBrowser(), environment)
        yield* Launcher.kill(killed)
        yield* rewriteRecord(killed.launchDirectory, (record) => ({ ...record, host: `not-${record.host}` }))

        yield* UserDataDir.removeAbandoned(directory)
        assert.isFalse(yield* fileSystem.exists(killed.launchDirectory))
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "linux")(
    "removes a killed launcher's directory recorded before this kernel booted, as after a power loss",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const killed = yield* Launcher.start(yield* standInBrowser(), environment)
        yield* Launcher.kill(killed)
        yield* rewriteRecord(killed.launchDirectory, (record) => ({ ...record, boot: `not-${record.boot}` }))

        yield* UserDataDir.removeAbandoned(directory)
        assert.isFalse(yield* fileSystem.exists(killed.launchDirectory))
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(launcherOnWindows)(
    "leaves a directory no launcher holds, as one made before launchers held theirs",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const killed = yield* Launcher.start(yield* standInBrowser(), environment)
        yield* Launcher.kill(killed)
        yield* fileSystem.remove(`${killed.launchDirectory}/xrio-launcher`)

        yield* UserDataDir.removeAbandoned(directory)
        assert.isTrue(yield* fileSystem.exists(killed.launchDirectory))
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(launcherOnWindows)(
    "removes the directory of a launcher killed before its browser started",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const killed = yield* Launcher.start(yield* standInBrowser(), environment)
        yield* Launcher.kill(killed)
        // As the record is until the browser starts: this host alone.
        yield* rewriteRecord(
          killed.launchDirectory,
          ({ boot, host }) => ({ host, ...(boot === undefined ? {} : { boot }) })
        )

        yield* UserDataDir.removeAbandoned(directory)
        assert.isFalse(yield* fileSystem.exists(killed.launchDirectory))
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "linux")(
    "leaves a directory whose launcher has made its socket but not yet listens on it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const killed = yield* Launcher.start(yield* standInBrowser(), environment)
        yield* Launcher.kill(killed)
        // As a launcher starting: its record names this host alone, and its
        // socket refuses connections until it listens, 50 ms later here.
        yield* rewriteRecord(
          killed.launchDirectory,
          ({ boot, host }) => ({ host, ...(boot === undefined ? {} : { boot }) })
        )
        const socket = `${killed.launchDirectory}/xrio-launcher`
        yield* fileSystem.remove(socket)
        // In this process's own process group, as the thread case's below, so that Effect's spawner reaches it through
        // Node's handle on it, and not its group by the group's number.
        const starting = yield* spawner.spawn(ChildProcess.make("python3", [
          "-c",
          "import socket, sys, time\ns = socket.socket(socket.AF_UNIX)\ns.bind(sys.argv[1])\nprint('bound', flush=True)\ntime.sleep(0.05)\ns.listen()\ntime.sleep(60)",
          socket
        ], { detached: false }))
        yield* starting.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead)

        yield* UserDataDir.removeAbandoned(directory)
        assert.isTrue(yield* fileSystem.exists(killed.launchDirectory))
      }),
    { timeout: 30_000 }
  )

  // On Windows a directory moved aside is removed only while it holds its launcher's file, which this one, as a
  // removal on Linux and macOS leaves it, does not: the case on Windows is in `WindowsAbandoned.test.ts`.
  it.effect.skipIf(process.platform === "win32")("removes what a removal cut short left", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory } = yield* Launcher.temporaryDirectory()
      // As a removal leaves it: renamed once judged abandoned, partly removed.
      const removing = yield* fileSystem.makeTempDirectory({ directory, prefix: "xrio-removed-" })
      yield* fileSystem.writeFileString(`${removing}/Local State`, "{}")

      yield* UserDataDir.removeAbandoned(directory)
      assert.isFalse(yield* fileSystem.exists(removing))
    }))

  // A temporary directory given through a link and `..`: the system reads
  // `link/..` as the link's target's parent, `real`, where `path.join` would
  // read it as the directory the link is in.
  it.effect.skipIf(process.platform === "win32")(
    "removes what it listed by the path it listed it at, and moves aside there, given a directory through a link and ..",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        yield* fileSystem.makeDirectory(`${directory}/real/inner`, { recursive: true })
        yield* fileSystem.symlink(`${directory}/real/inner`, `${directory}/link`)
        const listed = `${directory}/real/xrio-removed-listed`
        yield* fileSystem.makeDirectory(listed)
        // A launch's directory whose launcher has ended before its browser started, its socket's place refusing
        // connections, as a file there does, which is moved aside before it is removed.
        const abandoned = `${directory}/real/xrio-browser-abandoned`
        yield* fileSystem.makeDirectory(abandoned)
        yield* fileSystem.writeFileString(`${abandoned}/xrio-browser.json`, JSON.stringify({ host: hostname() }))
        yield* fileSystem.writeFileString(`${abandoned}/xrio-launcher`, "")
        // Of the same names, beside the link, which the listing does not reach, each holding something of its own.
        const beside = [`${directory}/xrio-removed-listed`, `${directory}/xrio-removed-abandoned`]
        for (const folder of beside) {
          yield* fileSystem.makeDirectory(folder)
          yield* fileSystem.writeFileString(`${folder}/kept`, "its own")
        }

        yield* UserDataDir.removeAbandoned(`${directory}/link/..`)
        assert.isFalse(yield* fileSystem.exists(listed))
        assert.isFalse(yield* fileSystem.exists(abandoned), "moved aside in the folder listed, and removed")
        for (const folder of beside) assert.deepStrictEqual(yield* fileSystem.readDirectory(folder), ["kept"])
        assert.deepStrictEqual(yield* fileSystem.readDirectory(`${directory}/real`), ["inner"])
      })
  )

  it.effect("keeps the browser's user data and temporary directories apart from the launch's own files", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory } = yield* Launcher.temporaryDirectory()
      const { launchDirectory, temporaryDirectory, userDataDir } = yield* UserDataDir.make(directory)
      assert.strictEqual(userDataDir, join(launchDirectory, "user-data"))
      assert.strictEqual(temporaryDirectory, join(launchDirectory, "tmp"))
      assert.deepStrictEqual(yield* fileSystem.readDirectory(userDataDir), [])
      assert.deepStrictEqual(yield* fileSystem.readDirectory(temporaryDirectory), [])
      assert.deepStrictEqual(
        (yield* fileSystem.readDirectory(launchDirectory)).toSorted(),
        process.platform === "win32"
          ? ["tmp", "user-data", "xrio-launcher"]
          : ["tmp", "user-data", "xrio-browser.json", "xrio-launcher"]
      )
    }))

  // As its owner, the removal cannot empty a folder it may not write; as root it could. On Windows the folder's
  // mode cannot make that denial, since its access list decides who may write in it.
  it.effect.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "leaves a directory whose launcher could not remove it to a later launch",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(Scope.provide(scope))
        const removing = Launcher.removalOf(launchDirectory)
        // Writable again under either name, so that the test's directory can go even if a check fails.
        yield* Effect.addFinalizer(() =>
          Effect.forEach([launchDirectory, removing], (path) =>
            fileSystem.chmod(`${path}/kept`, 0o700).pipe(Effect.ignore))
        )
        yield* fileSystem.makeDirectory(`${launchDirectory}/kept`)
        yield* fileSystem.writeFileString(`${launchDirectory}/kept/file`, "")
        yield* fileSystem.chmod(`${launchDirectory}/kept`, 0o500)
        yield* Scope.close(scope, Exit.void)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [basename(removing)])

        yield* fileSystem.chmod(`${removing}/kept`, 0o700)
        yield* UserDataDir.removeAbandoned(directory)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
      })
  )

  it.effect.skipIf(launcherOnWindows)(
    "leaves a directory a later launch removes when its launcher is killed while removing it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const launched = yield* Launcher.start(yield* standInBrowser(), environment)
        // Enough files that the removal is still going on when the kill lands.
        yield* Effect.forEach(
          Array.from({ length: 5_000 }, (_, index) => `${launched.launchDirectory}/${index}`),
          (file) => fileSystem.writeFileString(file, ""),
          { concurrency: 16, discard: true }
        )
        yield* Launcher.stop(launched)
        // The moment the launcher lets go of the directory: moved aside, or its socket closed.
        yield* Effect.all([
          fileSystem.exists(launched.launchDirectory),
          fileSystem.exists(`${launched.launchDirectory}/xrio-launcher`)
        ]).pipe(
          Effect.repeat({ schedule: Schedule.spaced("1 millis"), until: ([held, listening]) => !held || !listening }),
          Effect.timeout("10 seconds")
        )
        yield* Launcher.killLauncher(launched)

        yield* UserDataDir.removeAbandoned(directory)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
      }),
    { timeout: 30_000 }
  )

  it.effect("leaves a link named as a removal, and what it points to", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory } = yield* Launcher.temporaryDirectory()
      // As another user could make one in a shared temporary directory: on Windows a junction, which a user may
      // make without the right to make symbolic links.
      const target = yield* fileSystem.makeTempDirectory({ directory })
      symlinkSync(target, `${directory}/xrio-removed-link`, "junction")

      yield* UserDataDir.removeAbandoned(directory)
      assert.strictEqual(yield* fileSystem.readLink(`${directory}/xrio-removed-link`), normalize(target))
      assert.isTrue(yield* fileSystem.exists(target))
    }))

  it.effect.skipIf(process.platform !== "linux")(
    "counts a killed launcher whose parent never collects it as ended",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const killed = yield* Launcher.start(yield* standInBrowser(), environment, { neverCollected: true })
        yield* Launcher.kill(killed)
        yield* UserDataDir.removeAbandoned(directory)
        assert.isFalse(yield* fileSystem.exists(killed.launchDirectory))
      }),
    { timeout: 30_000 }
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("make", (it) => {
  it.effect("removes its directory when its scope closes", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory } = yield* Launcher.temporaryDirectory()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const { launchDirectory, userDataDir } = yield* UserDataDir.make(directory).pipe(Scope.provide(scope))
      yield* fileSystem.writeFileString(`${userDataDir}/Local State`, "{}")
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), leftByClose(launchDirectory))
      yield* placeholderAt(launchDirectory)
    }))

  it.effect("warns of nothing when another launch's look removes what its close moved aside before it looks at it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const calls = yield* WindowsDirectoryCalls.Calls
      const { directory } = yield* Launcher.temporaryDirectory()
      // The real moves, but right after the close moves its directory aside, another launch, starting, looks for what
      // earlier launches left, and removes it; whether it did is read before the close goes on.
      let swept = false
      let removedFirst = false
      const sweepAfter = (to: string) =>
        Effect.suspend(() => {
          if (swept || !basename(to).startsWith("xrio-removed-")) return Effect.void
          swept = true
          return Effect.scoped(UserDataDir.removeAbandoned(directory)).pipe(
            Effect.andThen(fileSystem.exists(to)),
            Effect.map((left) => {
              removedFirst = !left
            }),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(WindowsDirectoryCalls.Calls, calls)
          )
        })
      const sweeping: FileSystem.FileSystem = {
        ...fileSystem,
        rename: (from, to) => Effect.andThen(fileSystem.rename(from, to), sweepAfter(to))
      }
      const sweepingCalls: WindowsDirectoryCalls.Operations = {
        ...calls,
        move: (from, to) => Effect.andThen(calls.move(from, to), sweepAfter(to))
      }
      const warnings: Array<string> = []
      const logger = Logger.make((entry) => {
        if (entry.logLevel === "Warn") warnings.push(String(entry.message))
      })
      const { launchDirectory } = yield* Effect.scoped(UserDataDir.make(directory)).pipe(
        Effect.provideService(FileSystem.FileSystem, sweeping),
        Effect.provideService(WindowsDirectoryCalls.Calls, sweepingCalls),
        Effect.provide(Logger.layer([logger]))
      )

      assert.isTrue(removedFirst, "the look did not remove what the close moved aside")
      assert.deepStrictEqual(warnings, [])
      assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), leftByClose(launchDirectory))
      yield* placeholderAt(launchDirectory)
    }))

  it.effect.skipIf(process.platform === "win32")(
    "puts back a file another process puts at its launch's path before the close moves it, and removes it nowhere",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // The real file system, but right before the close moves its directory aside, a file of another's takes its
        // place.
        let replaced = ""
        const replacing: FileSystem.FileSystem = {
          ...fileSystem,
          rename: (from, to) =>
            Effect.suspend(() => {
              if (replaced !== "" || !basename(to).startsWith("xrio-removed-")) return fileSystem.rename(from, to)
              replaced = from
              return fileSystem.rename(from, join(directory, "replaced")).pipe(
                Effect.andThen(fileSystem.writeFileString(from, "another's")),
                Effect.andThen(fileSystem.rename(from, to))
              )
            })
        }
        const scope = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(scope),
          Effect.provideService(FileSystem.FileSystem, replacing)
        )
        yield* Scope.close(scope, Exit.void)

        assert.strictEqual(replaced, launchDirectory, "replaced as it closed")
        assert.strictEqual(yield* fileSystem.readFileString(launchDirectory), "another's", "put back as it was")
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(directory)).filter((name) => name.startsWith("xrio-removed-")),
          [],
          "nothing left under a name to remove"
        )
      })
  )

  it.effect.skipIf(process.platform === "win32")(
    "leaves a file another process puts at its launch's path before the close moves it, when it cannot look at what it moved",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // As the case above, but the look at what was moved is refused.
        let replaced = ""
        const replacing: FileSystem.FileSystem = {
          ...fileSystem,
          rename: (from, to) =>
            Effect.suspend(() => {
              if (replaced !== "" || !basename(to).startsWith("xrio-removed-")) return fileSystem.rename(from, to)
              replaced = from
              return fileSystem.rename(from, join(directory, "replaced")).pipe(
                Effect.andThen(fileSystem.writeFileString(from, "another's")),
                Effect.andThen(fileSystem.rename(from, to))
              )
            }),
          lstat: (path) =>
            basename(path).startsWith("xrio-removed-")
              ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "lstat",
                  pathOrDescriptor: path
                })
              )
              : fileSystem.lstat(path)
        }
        const scope = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(scope),
          Effect.provideService(FileSystem.FileSystem, replacing)
        )
        yield* Scope.close(scope, Exit.void)

        assert.strictEqual(replaced, launchDirectory, "replaced as it closed")
        assert.strictEqual(yield* fileSystem.readFileString(Launcher.removalOf(launchDirectory)), "another's", "left")
      })
  )

  it.effect.skipIf(process.platform === "win32")(
    "leaves a file another process puts at its launch's path when the close cannot move it aside",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // The real file system, but right before the close moves its directory aside, a file of another's takes its
        // place, and the move is refused.
        let replaced = ""
        const replacing: FileSystem.FileSystem = {
          ...fileSystem,
          rename: (from, to) =>
            Effect.suspend(() => {
              if (!basename(to).startsWith("xrio-removed-")) return fileSystem.rename(from, to)
              replaced = from
              return fileSystem.rename(from, join(directory, "replaced")).pipe(
                Effect.andThen(fileSystem.writeFileString(from, "another's")),
                Effect.andThen(Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: from
                  })
                ))
              )
            })
        }
        const scope = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(scope),
          Effect.provideService(FileSystem.FileSystem, replacing)
        )
        yield* Scope.close(scope, Exit.void)

        assert.strictEqual(replaced, launchDirectory, "replaced as it closed")
        assert.strictEqual(yield* fileSystem.readFileString(launchDirectory), "another's", "left as it was")
      })
  )

  it.effect.skipIf(process.platform === "win32")(
    "removes a link another process puts at its launch's path after the close looks at it as itself, and nothing it points to",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const target = `${directory}/target`
        yield* fileSystem.makeDirectory(target)
        yield* fileSystem.writeFileString(`${target}/kept`, "another's")
        // The real file system, but the close's move aside is refused, and once its removal in place has looked at
        // the directory, a link to a folder of another's takes its place.
        let refused = ""
        let replaced = false
        const replacing: FileSystem.FileSystem = {
          ...fileSystem,
          rename: (from, to) =>
            Effect.suspend(() => {
              if (!basename(to).startsWith("xrio-removed-")) return fileSystem.rename(from, to)
              refused = from
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: from
                })
              )
            }),
          lstat: (path) =>
            Effect.tap(fileSystem.lstat(path), () =>
              Effect.suspend(() => {
                if (replaced || path !== refused) return Effect.void
                replaced = true
                return fileSystem.rename(path, join(directory, "replaced")).pipe(
                  Effect.andThen(fileSystem.symlink(target, path))
                )
              }))
        }
        const scope = yield* Scope.make()
        yield* UserDataDir.make(directory).pipe(
          Scope.provide(scope),
          Effect.provideService(FileSystem.FileSystem, replacing)
        )
        yield* Scope.close(scope, Exit.void)

        assert.isTrue(replaced, "replaced after the look")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(target), ["kept"], "nothing removed through the link")
      })
  )

  it.effect.skipIf(process.platform !== "linux")(
    "removes its launch's directory with an entry whose name is no UTF-8, when it cannot move it aside",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // The real file system, but the close's move aside is refused, so that it removes the directory in place.
        const refusing: FileSystem.FileSystem = {
          ...fileSystem,
          rename: (from, to) =>
            basename(to).startsWith("xrio-removed-")
              ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: from
                })
              )
              : fileSystem.rename(from, to)
        }
        const scope = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(scope),
          Effect.provideService(FileSystem.FileSystem, refusing)
        )
        // Linux keeps a name's bytes as given; 0xff is in no UTF-8 text.
        writeFileSync(Buffer.concat([Buffer.from(`${launchDirectory}/`), Buffer.from([0x6e, 0xff])]), "")
        yield* Scope.close(scope, Exit.void)

        assert.isFalse(yield* fileSystem.exists(launchDirectory), "removed, the entry with it")
      })
  )

  it.effect.skipIf(launcherOnWindows)(
    "moves its directory aside while its launcher's socket still answers",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // The real file system, which notes, for every directory it moves,
        // whether a launcher's socket in it still answers.
        const answered = new Map<string, boolean>()
        const noting: FileSystem.FileSystem = {
          ...fileSystem,
          rename: (from, to) =>
            answers(`${from}/xrio-launcher`).pipe(
              Effect.tap((answer) => Effect.sync(() => answered.set(from, answer))),
              Effect.andThen(fileSystem.rename(from, to))
            )
        }
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(scope),
          Effect.provideService(FileSystem.FileSystem, noting)
        )
        yield* Scope.close(scope, Exit.void)
        assert.isTrue(answered.get(launchDirectory))
      })
  )

  it.effect("removes in place a directory whose removal name another entry holds, and leaves that entry", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory } = yield* Launcher.temporaryDirectory()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const { launchDirectory } = yield* UserDataDir.make(directory).pipe(Scope.provide(scope))
      // As another user could make one in a shared temporary directory, seeing the directory's name: on Windows a
      // junction, which a user may make without the right to make symbolic links.
      const target = yield* fileSystem.makeTempDirectory({ directory })
      const removing = Launcher.removalOf(launchDirectory)
      symlinkSync(target, removing, "junction")
      yield* Scope.close(scope, Exit.void)

      assert.deepStrictEqual(
        (yield* fileSystem.readDirectory(directory)).toSorted(),
        [...leftByClose(launchDirectory), basename(removing), basename(target)].toSorted()
      )
      yield* placeholderAt(launchDirectory)
      assert.strictEqual(yield* fileSystem.readLink(removing), normalize(target))
      assert.deepStrictEqual(yield* fileSystem.readDirectory(target), [])
    }))
})

/**
 * A line of `/proc/<id>/stat`, as Linux writes it, with the thread's command
 * name in parentheses, its state third, its process group fifth and its
 * start time twenty-second.
 */
const statLine = (name: string, state: string, started: string, group = "4242") =>
  `4242 (${name}) ${state} 1 ${group} 4242 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 ${started} 1000 100 0`

// Linux keeps a command's name to 15 bytes, of any characters but the end of a string.
const CommandName = Schema.String.check(Schema.isMaxLength(15), Schema.isPattern(/^[^\0]*$/))
const State = Schema.Literals(["R", "S", "D", "Z", "T", "t", "X", "I"])
const Started = Schema.String.check(Schema.isPattern(/^[0-9]{1,12}$/))
const ProcessGroup = Schema.String.check(Schema.isPattern(/^[0-9]{1,7}$/))

describe("parseStat", () => {
  it.prop(
    "reads the state, start time and process group whatever the command's name holds",
    [CommandName, State, Started, ProcessGroup],
    ([name, state, started, processGroup]) => {
      assert.deepStrictEqual(UserDataDir.parseStat(statLine(name, state, started, processGroup)), {
        ended: state === "Z" || state === "X",
        started,
        processGroup
      })
    }
  )

  it("reads a name that holds parentheses and spaces", () => {
    assert.deepStrictEqual(UserDataDir.parseStat(statLine(") Z (x) S", "R", "77", "9")), {
      ended: false,
      started: "77",
      processGroup: "9"
    })
  })
})

/** A process's `/proc/<id>/status` in Linux's format, cut to a few of its lines: the name first, the count of threads fifth. */
const statusOf = (name: string, threads: number) =>
  [`Name:\t${name}`, "Umask:\t0022", "State:\tZ (zombie)", "Tgid:\t4242", `Threads:\t${threads}`, "SigQ:\t0/63445", ""]
    .join("\n")

// Linux escapes a line break in a process's name, so a name holds any character but `\n`.
const StatusName = Schema.String.check(Schema.isMaxLength(15), Schema.isPattern(/^[^\n]*$/))
const ThreadCount = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))

describe("parseThreadCount", () => {
  it.prop(
    "reads the count of threads whatever the process's name holds",
    [StatusName, ThreadCount],
    ([name, threads]) => {
      assert.strictEqual(UserDataDir.parseThreadCount(statusOf(name, threads)), threads)
    }
  )

  it("reads the count past a name that holds what ends a line in a regular expression", () => {
    for (const name of ["a\rb", "a\u2028b\u2029c", "x\rThreads:\t9"]) {
      assert.strictEqual(UserDataDir.parseThreadCount(statusOf(name, 1)), 1, JSON.stringify(name))
    }
  })

  it("reads none from a status without the count", () => {
    assert.isUndefined(UserDataDir.parseThreadCount("Name:\tnode\nState:\tZ (zombie)\n"))
  })

  // A process judged by such a count would be counted running, or ended, wrongly.
  it("reads none from a count that Linux does not write", () => {
    for (const count of ["", " 2", "-1", "1.5", "0x2"]) {
      assert.isUndefined(
        UserDataDir.parseThreadCount(`Name:\tnode\nThreads:\t${count}\n`),
        JSON.stringify(count)
      )
    }
  })
})

layer(NodeServices.layer, { excludeTestServices: true })("isRunning", (it) => {
  it.effect.skipIf(process.platform !== "linux")(
    "counts a process as running while any of its threads runs, though its first has ended and a listing of its threads misses the others",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        // The first thread ends, a zombie, while a second sleeps. In this process's own process group, so that
        // Effect's spawner signals it through Node's handle on it, which signals nothing once it has been collected,
        // and not its own group by the group's number.
        const handle = yield* spawner.spawn(ChildProcess.make("python3", [
          "-c",
          "import ctypes, threading, time\nthreading.Thread(target=time.sleep, args=(60,)).start()\nctypes.CDLL(None).pthread_exit(None)"
        ], { detached: false }))
        const firstThread = fileSystem.readFileString(`/proc/${handle.pid}/stat`).pipe(
          Effect.map(UserDataDir.parseStat),
          Effect.option
        )
        yield* firstThread.pipe(
          Effect.repeat({
            schedule: Schedule.spaced("50 millis"),
            until: (status) => Option.isSome(status) && status.value.ended
          }),
          Effect.timeout("10 seconds")
        )
        // The real file system, but listing the process's threads misses the
        // one still running, as such a listing can while threads exit.
        const missing: FileSystem.FileSystem = {
          ...fileSystem,
          readDirectory: (path, options) =>
            path === `/proc/${handle.pid}/task`
              ? Effect.succeed([`${handle.pid}`])
              : fileSystem.readDirectory(path, options)
        }
        const isRunning = (processId: number) =>
          UserDataDir.isRunning(processId).pipe(Effect.provideService(FileSystem.FileSystem, missing))
        assert.isTrue(yield* isRunning(handle.pid))

        yield* handle.kill({ killSignal: "SIGKILL" })
        yield* handle.exitCode.pipe(Effect.ignore)
        assert.isFalse(yield* isRunning(handle.pid))
      }),
    { timeout: 30_000 }
  )
})
