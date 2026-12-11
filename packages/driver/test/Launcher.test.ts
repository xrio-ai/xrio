// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Result } from "effect"
import { spawnSync } from "node:child_process"
import * as Launcher from "./Launcher.ts"
import { endsWithin, idleProcess, startOf } from "./Processes.ts"
import { buildStandInsFirst, standInBrowser } from "./StandInBrowser.ts"

buildStandInsFirst()

/**
 * A launch as `Launcher.start` gives one, with its processes as given, each
 * with its start as read now unless given, and a user data directory no
 * launch has.
 */
const launchOf = (
  processes: { readonly launcher: number; readonly parent: number; readonly browser: number },
  starts: { readonly launcherStarted?: string; readonly browserStarted?: string } = {}
): Launcher.Started => ({
  launchDirectory: "/nonexistent/xrio-browser-launch",
  userDataDir: "/nonexistent/xrio-browser-launch/user-data",
  browserContextId: "context",
  ...processes,
  launcherStarted: starts.launcherStarted ?? startOf(processes.launcher),
  browserStarted: starts.browserStarted ?? startOf(processes.browser),
  // No case here ends one this way.
  endAtOnce: Effect.die("a launch no launcher started")
})

/**
 * Gives a function that runs `read` with `PATH` naming only a folder of the
 * test's own, removed with its scope, that holds a `ps` of `script`. `PATH` is
 * set and put back in one synchronous step, so that nothing else of this
 * process runs with it.
 */
const withPs = Effect.fn("Launcher.test.withPs")(function*(script: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const folder = yield* fileSystem.makeTempDirectoryScoped()
  yield* fileSystem.writeFileString(`${folder}/ps`, script)
  yield* fileSystem.chmod(`${folder}/ps`, 0o755)
  return <A>(read: () => A): A => {
    const path = process.env["PATH"]
    process.env["PATH"] = folder
    try {
      return read()
    } finally {
      if (path === undefined) delete process.env["PATH"]
      else process.env["PATH"] = path
    }
  }
})

/** The process group of process `processId`, as `ps` gives it. */
const groupOf = (processId: number) => {
  const listed = spawnSync("ps", ["-o", "pgid=", "-p", String(processId)], { encoding: "utf8" })
  assert.strictEqual(listed.status, 0, listed.stderr)
  return Number(listed.stdout.trim())
}

describe("the tests' launcher, as it signals", () => {
  it.live("starts a launcher in this process's own process group, not one it leads", () =>
    Effect.gen(function*() {
      const { environment } = yield* Launcher.temporaryDirectory()
      const launched = yield* Launcher.start(yield* standInBrowser(), environment)
      assert.strictEqual(
        groupOf(launched.launcher),
        groupOf(process.pid),
        "the launcher is not in this process's group"
      )
      assert.notStrictEqual(groupOf(launched.launcher), launched.launcher, "the launcher leads a process group")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 60_000)

  it.live("stops a launcher only while its parent, and on Linux its start, are the ones its start gave", () =>
    Effect.gen(function*() {
      const launcher = yield* idleProcess([], { detached: true })
      const pid = launcher.pid ?? 0
      // Its parent is this process, not the one named: it is sent nothing.
      yield* Launcher.stop(launchOf({ launcher: pid, parent: pid, browser: pid }))
      assert.isFalse(yield* endsWithin(launcher, 1_000), "a launcher whose parent is another was signalled")
      if (process.platform === "linux") {
        // A start that is not its own, as for a process given its ID since.
        yield* Launcher.stop(launchOf({ launcher: pid, parent: process.pid, browser: pid }, { launcherStarted: "0" }))
        assert.isFalse(yield* endsWithin(launcher, 1_000), "a launcher of another start was signalled")
      }
      yield* Launcher.stop(launchOf({ launcher: pid, parent: process.pid, browser: pid }))
      assert.isTrue(yield* endsWithin(launcher, 10_000))
      assert.strictEqual(launcher.signalCode, "SIGTERM")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "kills a browser's group only while the browser is its launch's, on Linux by its start, elsewhere by its user data directory",
    () =>
      Effect.gen(function*() {
        const launch = launchOf({ launcher: 0, parent: 0, browser: 0 })
        // A directory whose name starts with the launch's, which is not the launch's, and a start that is not its own.
        const other = yield* idleProcess([`--user-data-dir=${launch.userDataDir}-other`], { detached: true })
        const otherPid = other.pid ?? 0
        const refused = yield* Effect.flip(
          Launcher.killBrowser({ ...launch, browser: otherPid, browserStarted: "0" })
        )
        assert.strictEqual(refused._tag, "TimeoutError")
        assert.isFalse(yield* endsWithin(other, 1_000), "a browser of another launch was signalled")
        const own = yield* idleProcess([`--user-data-dir=${launch.userDataDir}`], { detached: true })
        const ownPid = own.pid ?? 0
        yield* Launcher.killBrowser({ ...launch, browser: ownPid, browserStarted: startOf(ownPid) })
        assert.isTrue(yield* endsWithin(own, 10_000))
        assert.strictEqual(own.signalCode, "SIGKILL")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  // On Linux, where the browser's start, not its command line, says whether it is the launch's.
  it.live.skipIf(process.platform !== "linux")(
    "kills no browser's group whose start is not the launch's, though an argument holds the launch's switch",
    () =>
      Effect.gen(function*() {
        const launch = launchOf({ launcher: 0, parent: 0, browser: 0 })
        // One argument that holds the switch among other words: `ps` joins the arguments with spaces, so the
        // command line has it as a word of its own.
        const other = yield* idleProcess([`note --user-data-dir=${launch.userDataDir} here`], { detached: true })
        const refused = yield* Effect.flip(
          Launcher.killBrowser({ ...launch, browser: other.pid ?? 0, browserStarted: "0" })
        )
        assert.strictEqual(refused._tag, "TimeoutError")
        assert.isFalse(yield* endsWithin(other, 1_000), "a process of another start was signalled")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )
})

describe("the tests' reading of a process", () => {
  it.effect("reads a process's parent, and no process where ps ran and found none", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(Launcher.processField(process.pid, "ppid"), Result.succeed(String(process.ppid)))
      // `ps` exits with 1 when it finds no such process.
      const read = (yield* withPs("#!/bin/sh\nexit 1\n"))(() => Launcher.processField(process.pid, "ppid"))
      assert.deepStrictEqual(read, Result.succeed(undefined))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("fails a reading whose ps did not run, was ended by a signal or exited otherwise, never reading it as none", () =>
    Effect.gen(function*() {
      for (
        const [what, script, reason] of [
          ["cannot run", "#!/nonexistent/interpreter\n", "ps did not start"],
          ["a signal ends", "#!/bin/sh\nkill -KILL $$\n", "ps was ended by SIGKILL"],
          ["exits with 2", "#!/bin/sh\nexit 2\n", "ps exited with 2"]
        ] as const
      ) {
        const read = (yield* withPs(script))(() => Launcher.processField(process.pid, "ppid"))
        assert.isTrue(
          Result.isResult(read) && Result.isFailure(read) && read.failure.reason.startsWith(reason),
          `a ps that ${what} was read as ${JSON.stringify(read)}`
        )
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
