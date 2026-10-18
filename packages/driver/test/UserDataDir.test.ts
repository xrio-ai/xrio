// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Exit, FileSystem, Option, Schedule, Schema, Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { connect } from "node:net"
import { basename } from "node:path"
import * as UserDataDir from "../src/UserDataDir.ts"
import * as Launcher from "./Launcher.ts"
import { standInBrowser } from "./StandInBrowser.ts"

/** A temporary directory of the test's own, where the launchers it starts keep their browsers' directories. */
const temporaryDirectory = Effect.gen(function*() {
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
  return { directory, environment: { ...process.env, TMPDIR: directory } }
})

// The record of who uses a directory, as `UserDataDir` writes it.
const DirectoryRecord = Schema.fromJsonString(Schema.Struct({
  host: Schema.String,
  boot: Schema.optional(Schema.String),
  processId: Schema.optional(Schema.Int),
  started: Schema.optional(Schema.String)
}))

/** Where a user data directory in `directory` is moved before it is removed. */
const removalOf = (directory: string, userDataDir: string) =>
  `${directory}/${basename(userDataDir).replace("xrio-browser-", "xrio-removed-")}`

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

/** Changes the record of who uses a user data directory. */
const rewriteRecord = Effect.fn("rewriteRecord")(function*(
  userDataDir: string,
  change: (record: typeof DirectoryRecord.Type) => typeof DirectoryRecord.Type
) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = `${userDataDir}/xrio-browser.json`
  // Strict, so that a field this copy lacks fails rather than being dropped.
  const record = yield* Schema.decodeUnknownEffect(DirectoryRecord, { onExcessProperty: "error" })(
    yield* fileSystem.readFileString(path)
  )
  yield* fileSystem.writeFileString(path, yield* Schema.encodeEffect(DirectoryRecord)(change(record)))
})

layer(NodeServices.layer, { excludeTestServices: true })("removeAbandoned", (it) => {
  it.effect(
    "removes the directory of a browser killed with its launcher, and leaves a running launcher's",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* temporaryDirectory
        const executablePath = yield* standInBrowser()
        const killed = yield* Launcher.start(executablePath, environment)
        const running = yield* Launcher.start(executablePath, environment)
        yield* Launcher.kill(killed)
        assert.isTrue(yield* fileSystem.exists(killed.userDataDir), "left behind by the killed launcher")

        yield* UserDataDir.removeAbandoned(directory)
        assert.isFalse(yield* fileSystem.exists(killed.userDataDir))
        assert.isTrue(yield* fileSystem.exists(running.userDataDir))
      }),
    { timeout: 30_000 }
  )

  it.effect("leaves a running launcher's directory whichever processes its record names", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory, environment } = yield* temporaryDirectory
      const executablePath = yield* standInBrowser()
      const killed = yield* Launcher.start(executablePath, environment)
      const running = yield* Launcher.start(executablePath, environment)
      yield* Launcher.kill(killed)
      // As a launcher in another PID namespace sees a record: its browser's
      // id names a process that does not run here.
      yield* rewriteRecord(running.userDataDir, (record) => ({ ...record, processId: killed.browser }))

      yield* UserDataDir.removeAbandoned(directory)
      assert.isTrue(yield* fileSystem.exists(running.userDataDir))
    }), { timeout: 30_000 })

  it.effect(
    "waits for a browser that outlives its killed launcher, then removes its directory",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* temporaryDirectory
        const launched = yield* Launcher.start(yield* standInBrowser(1_000), environment)
        yield* Launcher.killLauncher(launched)
        assert.isTrue(yield* UserDataDir.isRunning(launched.browser), "the browser outlives its launcher")

        yield* UserDataDir.removeAbandoned(directory)
        assert.isFalse(yield* fileSystem.exists(launched.userDataDir))
      }),
    { timeout: 30_000 }
  )

  it.effect(
    "leaves the directory of a browser that keeps running after its launcher was killed, until it ends",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* temporaryDirectory
        const launched = yield* Launcher.start(yield* standInBrowser("forever"), environment)
        yield* Launcher.killLauncher(launched)
        yield* UserDataDir.removeAbandoned(directory)
        assert.isTrue(yield* fileSystem.exists(launched.userDataDir))

        yield* Launcher.killBrowser(launched)
        yield* UserDataDir.removeAbandoned(directory)
        assert.isFalse(yield* fileSystem.exists(launched.userDataDir))
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "linux")(
    "removes a killed browser's directory once its process id has gone to another process",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* temporaryDirectory
        const killed = yield* Launcher.start(yield* standInBrowser(), environment)
        yield* Launcher.kill(killed)
        // As in a container started again, where the ids start over: the id
        // names a running process, this one, which started at another time.
        yield* rewriteRecord(killed.userDataDir, (record) => ({ ...record, processId: process.pid }))

        yield* UserDataDir.removeAbandoned(directory)
        assert.isFalse(yield* fileSystem.exists(killed.userDataDir))
      }),
    { timeout: 30_000 }
  )

  it.effect("leaves a directory whose browser ran on another host", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory, environment } = yield* temporaryDirectory
      const killed = yield* Launcher.start(yield* standInBrowser(), environment)
      yield* Launcher.kill(killed)
      // Another name, and on Linux another kernel's boot id.
      yield* rewriteRecord(killed.userDataDir, ({ boot, ...record }) => ({
        ...record,
        host: `not-${record.host}`,
        ...(boot === undefined ? {} : { boot: `not-${boot}` })
      }))

      yield* UserDataDir.removeAbandoned(directory)
      assert.isTrue(yield* fileSystem.exists(killed.userDataDir))
    }), { timeout: 30_000 })

  it.effect.skipIf(process.platform !== "linux")(
    "removes a killed launcher's directory recorded under another name on this kernel, as by another container",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* temporaryDirectory
        const killed = yield* Launcher.start(yield* standInBrowser(), environment)
        yield* Launcher.kill(killed)
        yield* rewriteRecord(killed.userDataDir, (record) => ({ ...record, host: `not-${record.host}` }))

        yield* UserDataDir.removeAbandoned(directory)
        assert.isFalse(yield* fileSystem.exists(killed.userDataDir))
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "linux")(
    "removes a killed launcher's directory recorded before this kernel booted, as after a power loss",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* temporaryDirectory
        const killed = yield* Launcher.start(yield* standInBrowser(), environment)
        yield* Launcher.kill(killed)
        yield* rewriteRecord(killed.userDataDir, (record) => ({ ...record, boot: `not-${record.boot}` }))

        yield* UserDataDir.removeAbandoned(directory)
        assert.isFalse(yield* fileSystem.exists(killed.userDataDir))
      }),
    { timeout: 30_000 }
  )

  it.effect(
    "leaves a directory no launcher holds, as one made before launchers held theirs",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* temporaryDirectory
        const killed = yield* Launcher.start(yield* standInBrowser(), environment)
        yield* Launcher.kill(killed)
        yield* fileSystem.remove(`${killed.userDataDir}/xrio-launcher`)

        yield* UserDataDir.removeAbandoned(directory)
        assert.isTrue(yield* fileSystem.exists(killed.userDataDir))
      }),
    { timeout: 30_000 }
  )

  it.effect("removes the directory of a launcher killed before its browser started", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory, environment } = yield* temporaryDirectory
      const killed = yield* Launcher.start(yield* standInBrowser(), environment)
      yield* Launcher.kill(killed)
      // As the record is until the browser starts: this host alone.
      yield* rewriteRecord(killed.userDataDir, ({ boot, host }) => ({ host, ...(boot === undefined ? {} : { boot }) }))

      yield* UserDataDir.removeAbandoned(directory)
      assert.isFalse(yield* fileSystem.exists(killed.userDataDir))
    }), { timeout: 30_000 })

  it.effect.skipIf(process.platform !== "linux")(
    "leaves a directory whose launcher has made its socket but not yet listens on it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const { directory, environment } = yield* temporaryDirectory
        const killed = yield* Launcher.start(yield* standInBrowser(), environment)
        yield* Launcher.kill(killed)
        // As a launcher starting: its record names this host alone, and its
        // socket refuses connections until it listens, 50 ms later here.
        yield* rewriteRecord(
          killed.userDataDir,
          ({ boot, host }) => ({ host, ...(boot === undefined ? {} : { boot }) })
        )
        const socket = `${killed.userDataDir}/xrio-launcher`
        yield* fileSystem.remove(socket)
        const starting = yield* spawner.spawn(ChildProcess.make("python3", [
          "-c",
          "import socket, sys, time\ns = socket.socket(socket.AF_UNIX)\ns.bind(sys.argv[1])\nprint('bound', flush=True)\ntime.sleep(0.05)\ns.listen()\ntime.sleep(60)",
          socket
        ]))
        yield* starting.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead)

        yield* UserDataDir.removeAbandoned(directory)
        assert.isTrue(yield* fileSystem.exists(killed.userDataDir))
      }),
    { timeout: 30_000 }
  )

  it.effect("removes what a removal cut short left", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory } = yield* temporaryDirectory
      // As a removal leaves it: renamed once judged abandoned, partly removed.
      const removing = yield* fileSystem.makeTempDirectory({ directory, prefix: "xrio-removed-" })
      yield* fileSystem.writeFileString(`${removing}/Local State`, "{}")

      yield* UserDataDir.removeAbandoned(directory)
      assert.isFalse(yield* fileSystem.exists(removing))
    }))

  // As its owner, the removal cannot empty a folder it may not write; as root it could.
  it.effect.skipIf(process.getuid?.() === 0)(
    "leaves a directory whose launcher could not remove it to a later launch",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* temporaryDirectory
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const userDataDir = yield* UserDataDir.make(directory).pipe(Scope.provide(scope))
        const removing = removalOf(directory, userDataDir)
        // Writable again under either name, so that the test's directory can go even if a check fails.
        yield* Effect.addFinalizer(() =>
          Effect.forEach([userDataDir, removing], (path) => fileSystem.chmod(`${path}/kept`, 0o700).pipe(Effect.ignore))
        )
        yield* fileSystem.makeDirectory(`${userDataDir}/kept`)
        yield* fileSystem.writeFileString(`${userDataDir}/kept/file`, "")
        yield* fileSystem.chmod(`${userDataDir}/kept`, 0o500)
        yield* Scope.close(scope, Exit.void)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [basename(removing)])

        yield* fileSystem.chmod(`${removing}/kept`, 0o700)
        yield* UserDataDir.removeAbandoned(directory)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
      })
  )

  it.effect(
    "leaves a directory a later launch removes when its launcher is killed while removing it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* temporaryDirectory
        const launched = yield* Launcher.start(yield* standInBrowser(), environment)
        // Enough files that the removal is still going on when the kill lands.
        yield* Effect.forEach(
          Array.from({ length: 5_000 }, (_, index) => `${launched.userDataDir}/${index}`),
          (file) => fileSystem.writeFileString(file, ""),
          { concurrency: 16, discard: true }
        )
        yield* Launcher.stop(launched)
        // The moment the launcher lets go of the directory: moved aside, or its socket closed.
        yield* Effect.all([
          fileSystem.exists(launched.userDataDir),
          fileSystem.exists(`${launched.userDataDir}/xrio-launcher`)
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
      const { directory } = yield* temporaryDirectory
      // As another user could make one in a shared temporary directory.
      const target = yield* fileSystem.makeTempDirectory({ directory })
      yield* fileSystem.symlink(target, `${directory}/xrio-removed-link`)

      yield* UserDataDir.removeAbandoned(directory)
      assert.strictEqual(yield* fileSystem.readLink(`${directory}/xrio-removed-link`), target)
      assert.isTrue(yield* fileSystem.exists(target))
    }))

  it.effect.skipIf(process.platform !== "linux")(
    "counts a killed launcher whose parent never collects it as ended",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* temporaryDirectory
        const killed = yield* Launcher.start(yield* standInBrowser(), environment, { neverCollected: true })
        yield* Launcher.kill(killed)
        yield* UserDataDir.removeAbandoned(directory)
        assert.isFalse(yield* fileSystem.exists(killed.userDataDir))
      }),
    { timeout: 30_000 }
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("make", (it) => {
  it.effect("removes its directory when its scope closes", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory } = yield* temporaryDirectory
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const userDataDir = yield* UserDataDir.make(directory).pipe(Scope.provide(scope))
      yield* fileSystem.writeFileString(`${userDataDir}/Local State`, "{}")
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
    }))

  it.effect("moves its directory aside while its launcher's socket still answers", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory } = yield* temporaryDirectory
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
      const userDataDir = yield* UserDataDir.make(directory).pipe(
        Scope.provide(scope),
        Effect.provideService(FileSystem.FileSystem, noting)
      )
      yield* Scope.close(scope, Exit.void)
      assert.isTrue(answered.get(userDataDir))
    }))

  it.effect("removes in place a directory whose removal name another entry holds, and leaves that entry", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory } = yield* temporaryDirectory
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const userDataDir = yield* UserDataDir.make(directory).pipe(Scope.provide(scope))
      // As another user could make one in a shared temporary directory, seeing the directory's name.
      const target = yield* fileSystem.makeTempDirectory({ directory })
      const removing = removalOf(directory, userDataDir)
      yield* fileSystem.symlink(target, removing)
      yield* Scope.close(scope, Exit.void)

      assert.deepStrictEqual(
        (yield* fileSystem.readDirectory(directory)).toSorted(),
        [basename(removing), basename(target)].toSorted()
      )
      assert.strictEqual(yield* fileSystem.readLink(removing), target)
      assert.deepStrictEqual(yield* fileSystem.readDirectory(target), [])
    }))
})

/**
 * A line of `/proc/<id>/stat`, as Linux writes it, with the thread's command
 * name in parentheses, its state third and its start time twenty-second.
 */
const statLine = (name: string, state: string, started: string) =>
  `4242 (${name}) ${state} 1 4242 4242 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 ${started} 1000 100 0`

// Linux keeps a command's name to 15 bytes, of any characters but the end of a string.
const CommandName = Schema.String.check(Schema.isMaxLength(15), Schema.isPattern(/^[^\0]*$/))
const State = Schema.Literals(["R", "S", "D", "Z", "T", "t", "X", "I"])
const Started = Schema.String.check(Schema.isPattern(/^[0-9]{1,12}$/))

describe("parseStat", () => {
  it.prop("reads the state and start time whatever the command's name holds", [CommandName, State, Started], (
    [name, state, started]
  ) => {
    assert.deepStrictEqual(UserDataDir.parseStat(statLine(name, state, started)), {
      ended: state === "Z" || state === "X",
      started
    })
  })

  it("reads a name that holds parentheses and spaces", () => {
    assert.deepStrictEqual(UserDataDir.parseStat(statLine(") Z (x) S", "R", "77")), { ended: false, started: "77" })
  })
})

layer(NodeServices.layer, { excludeTestServices: true })("isRunning", (it) => {
  it.effect.skipIf(process.platform !== "linux")(
    "counts a process as running while any of its threads runs, though its first has ended",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        // The first thread ends, a zombie, while a second sleeps.
        const handle = yield* spawner.spawn(ChildProcess.make("python3", [
          "-c",
          "import ctypes, threading, time\nthreading.Thread(target=time.sleep, args=(60,)).start()\nctypes.CDLL(None).pthread_exit(None)"
        ]))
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
        assert.isTrue(yield* UserDataDir.isRunning(handle.pid))

        yield* handle.kill({ killSignal: "SIGKILL" })
        yield* handle.exitCode.pipe(Effect.ignore)
        assert.isFalse(yield* UserDataDir.isRunning(handle.pid))
      }),
    { timeout: 30_000 }
  )
})
