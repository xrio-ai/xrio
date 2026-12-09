// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Duration, Effect, FileSystem, Option, Result, Schedule, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { spawnSync } from "node:child_process"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Browser from "../src/Browser.ts"
import * as UserDataDir from "../src/UserDataDir.ts"
import { startOf, stillStarted } from "./Processes.ts"
import { makeTestServer } from "./TestServer.ts"

/**
 * What a launcher prints once its browser answers: the launch's directory,
 * the browser's user data directory in it, the BrowserContext it opened
 * there, and its own process and the browser's.
 */
const Launched = Schema.Struct({
  launchDirectory: Schema.String,
  userDataDir: Schema.String,
  browserContextId: Schema.String,
  launcher: Schema.Int,
  browser: Schema.Int
})

const decodeLaunched = Schema.decodeUnknownEffect(Schema.fromJsonString(Launched))

/**
 * A launcher: a process of its own that launches a browser as the Engine
 * does, headless or, given `headed`, with windows, opens the test server's
 * `/stores` page in a BrowserContext of its own, which Xrio Browser keeps on
 * disk as a Session's, waits until the page has stored its data, and keeps
 * both until it is stopped. On SIGTERM, it closes them. On a line on its
 * standard input, it ends at once, running no finalizer, as a kill leaves
 * it, closing nothing (`endAtOnce`).
 */
const main = Effect.gen(function*() {
  const [executablePath, mode] = process.argv.slice(2)
  if (executablePath === undefined) return yield* Effect.die("usage: node Launcher.ts <browser> [headed]")
  process.stdin.once("data", () => process.exit(137))
  const { connection, userDataDir } = yield* Browser.launch({
    executablePath,
    headless: mode !== "headed",
    screen: { width: 1920, height: 1080 },
    webRtcPolicy: "default",
    environment: Browser.environmentFrom(process.env)
  })
  const { browserContextId } = yield* connection.send("Target.createBrowserContext", {})
  const { origin } = yield* makeTestServer
  const { targetId } = yield* connection.send("Target.createTarget", { url: `${origin}/stores`, browserContextId })
  yield* connection.send("Target.getTargetInfo", { targetId }).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("100 millis"),
      until: ({ targetInfo }) => targetInfo.title === "Stored"
    }),
    Effect.timeout("30 seconds")
  )
  const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {})
  const browser = processInfo.find((info) => info.type === "browser")?.id
  // The user data directory is in the launch's directory (`UserDataDir.make`).
  const launchDirectory = dirname(userDataDir)
  yield* Console.log(JSON.stringify({ launchDirectory, userDataDir, browserContextId, launcher: process.pid, browser }))
  return yield* Effect.never
})

/**
 * Starts a launcher with `environment`, whose `TMPDIR` decides where its
 * browser's user data directory goes, and returns what it printed. Closing
 * the scope stops it, and so closes its browser. Its browser is headless
 * unless `headless` is false.
 *
 * A launcher that is not `neverCollected` runs in this process's own process
 * group, not one of its own: Effect's spawner signals a child that leads a
 * group by the group's number, also once the child has ended, when the
 * number could name another group; a child in this process's group it
 * signals through Node's handle on it instead, which signals nothing once
 * the child has been collected.
 *
 * A launcher that `neverCollected` has a parent that never collects it once
 * it ends, so that it stays a zombie: a shell that starts it, then becomes a
 * program that never waits, `sleep` for 300 s. That shell leads a group of
 * its own, which the launcher joins, so that closing the scope ends the
 * launcher too, however the case ended. The group is signalled while `sleep`
 * still runs in it, so its number is still that group's, as long as the
 * scope closes within those 300 s, as every case's timeout makes it: should
 * `sleep` end first, Effect's spawner signals the group by its number once it
 * has collected the shell, the limit above.
 */
export const start = Effect.fn("Launcher.start")(function*(
  executablePath: string,
  environment: Readonly<Record<string, string | undefined>>,
  { headless = true, neverCollected = false }: { readonly headless?: boolean; readonly neverCollected?: boolean } = {}
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const launcherArguments = [fileURLToPath(import.meta.url), executablePath, ...(headless ? [] : ["headed"])]
  const handle = yield* spawner.spawn(
    neverCollected
      ? ChildProcess.make("/bin/sh", ["-c", "\"$0\" \"$@\" & exec sleep 300", process.execPath, ...launcherArguments], {
        env: environment,
        stderr: "inherit"
      })
      : ChildProcess.make(process.execPath, launcherArguments, {
        env: environment,
        stderr: "inherit",
        forceKillAfter: "10 seconds",
        detached: false
      })
  )
  // Its log lines, if any, come before.
  const line = yield* handle.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((text) => text.startsWith("{")),
    Stream.runHead
  )
  if (Option.isNone(line)) return yield* Effect.die("the launcher ended before its browser answered")
  const launched = yield* decodeLaunched(line.value)
  // A launcher that `neverCollected` is a child of the shell started here, which then runs `sleep`; any other, of
  // this process. Both starts are read now, once the launcher has printed its line, while both should still run. An
  // ID reused in the moment between that line and this read, as by a browser the launcher collected at once, would
  // have the start of the process given it read for it, a stated limit.
  const started: Started = {
    ...launched,
    endAtOnce: Stream.run(Stream.make(new TextEncoder().encode("end\n")), handle.stdin).pipe(
      Effect.andThen(untilEnded(launched.launcher)),
      Effect.asVoid
    ),
    parent: neverCollected ? handle.pid : process.pid,
    launcherStarted: startOf(launched.launcher),
    browserStarted: startOf(launched.browser)
  }
  return started
}, Effect.timeout("60 seconds"))

/**
 * A launcher `start` started: what it printed; the process that is its
 * parent, the one that collects it once it ends; on Linux, when the
 * launcher and its browser started, as `start` read them; and `endAtOnce`,
 * which ends the launcher alone, as a kill of it would, by a line on its
 * standard input rather than a signal by its process id, which Windows
 * could have given another process, and waits until it has ended. Its
 * browser outlives it if it can.
 */
export type Started = typeof Launched.Type & {
  readonly endAtOnce: Effect.Effect<void, unknown, FileSystem.FileSystem>
  readonly parent: number
  readonly launcherStarted: string | undefined
  readonly browserStarted: string | undefined
}

/**
 * A `ps` that says nothing of process `processId`: it could not be started, a
 * signal ended it, or it exited with a status that is neither "found" nor
 * "none found".
 */
export class ProcessUnread extends Schema.TaggedError<ProcessUnread>()("ProcessUnread", {
  processId: Schema.Number,
  reason: Schema.String
}) {}

/**
 * What `ps` gives of process `processId` in `field`, at any width, or nothing
 * when `ps` ran and found no process with that ID, which it says by exiting
 * with 1, on Linux and on macOS. The `ps` run here can itself be given the ID
 * once its process has gone, and would then list itself: it is not taken for
 * that process. Any other `ps` is `ProcessUnread`, never nothing, so that a
 * wait for a process to end does not pass on a `ps` that did not run.
 */
export const processField = (
  processId: number,
  field: "ppid" | "command"
): Result.Result<string | undefined, ProcessUnread> => {
  const ran = spawnSync("ps", ["-ww", "-o", `${field}=`, "-p", String(processId)], { encoding: "utf8" })
  const unread = (reason: string) => Result.fail(new ProcessUnread({ processId, reason }))
  if (ran.error !== undefined) return unread(`ps did not start: ${ran.error.message}`)
  if (ran.signal !== null) return unread(`ps was ended by ${ran.signal}`)
  if (ran.status === 1 || ran.pid === processId) return Result.succeed(undefined)
  if (ran.status !== 0) return unread(`ps exited with ${ran.status}: ${ran.stderr.trim()}`)
  return Result.succeed(ran.stdout.trim())
}

/**
 * Sends `signal` to the launcher of `launched` only while it is still that
 * launcher, read in the same synchronous step as the signal: its parent the
 * one `start` gave and, on Linux, its start the one `start` read
 * (`stillStarted`), which a start that could not be read never matches. Its
 * parent is this process, which collects a child only between such steps, so
 * that the launcher keeps its ID until the signal; or, for one that
 * `neverCollected`, the shell, which never collects it. So an ID the system
 * has given another process since the launcher was collected is not
 * signalled. A parent that cannot be read fails with `ProcessUnread`.
 */
const signalLauncher = Effect.fn("Launcher.signalLauncher")(function*(launched: Started, signal: NodeJS.Signals) {
  yield* Effect.suspend(() => {
    const parent = processField(launched.launcher, "ppid")
    if (Result.isFailure(parent)) return Effect.fail(parent.failure)
    if (
      Number(parent.success) === launched.parent
      && stillStarted(launched.launcher, launched.launcherStarted)
    ) process.kill(launched.launcher, signal)
    return Effect.void
  })
})

/** Waits until a process has ended, as a launch judges it, which fails after `within`. */
export const untilEnded = (processId: number, within: Duration.Input = "10 seconds") =>
  UserDataDir.isRunning(processId).pipe(
    Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: (running) => !running }),
    Effect.timeout(within)
  )

/**
 * Kills a launcher's browser with SIGKILL, every process in its group, which
 * the driver starts the browser in, and waits until it has ended. The group
 * is signalled only while the browser, which leads it, is still the launch's,
 * read right before the signal, so that a group whose number the system has
 * given another process since the browser ended is not signalled: on Linux,
 * by the start `start` read for it; elsewhere, where no start is read, by its
 * launch's user data directory, which no other launch's browser has, as a
 * word of the command line `ps` gives as one line, where an argument holding
 * that text would pass too. Either way, the browser could end, and its number
 * be given again, between that read and the signal, the window any signal
 * sent by a process's number leaves. A command line that cannot be read
 * fails with `ProcessUnread`; the signal's own failure, as for a group that
 * has ended since, is ignored.
 */
export const killBrowser = Effect.fn("Launcher.killBrowser")(function*(launched: Started) {
  yield* Effect.suspend(() => {
    const isLaunchBrowser = process.platform === "linux"
      ? Result.succeed(stillStarted(launched.browser, launched.browserStarted))
      : Result.map(
        processField(launched.browser, "command"),
        // The switch as a whole word, so that a directory whose name merely starts with this one's does not match.
        (command) => command !== undefined && ` ${command} `.includes(` --user-data-dir=${launched.userDataDir} `)
      )
    if (Result.isFailure(isLaunchBrowser)) return Effect.fail(isLaunchBrowser.failure)
    return isLaunchBrowser.success
      ? Effect.ignore(Effect.try(() => process.kill(-launched.browser, "SIGKILL")))
      : Effect.void
  })
  yield* untilEnded(launched.browser)
})

/**
 * A temporary directory of the test's own, removed with its scope, and an
 * environment whose `TMPDIR`, and on Windows `TEMP` and `TMP`, name it, for
 * launchers whose launches only this test's should see. On Windows, where a
 * launch makes its directory in `%LOCALAPPDATA%\Temp` whatever `TEMP` says
 * (`UserDataDir.launchFolder`), it is the `Temp` folder of a folder the
 * environment names as `LOCALAPPDATA`.
 */
export const temporaryDirectory = Effect.fn("Launcher.temporaryDirectory()")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const made = yield* fileSystem.makeTempDirectoryScoped()
  if (process.platform !== "win32") {
    return { directory: made, environment: { ...process.env, TMPDIR: made, TEMP: made, TMP: made } }
  }
  const directory = join(made, "Temp")
  yield* fileSystem.makeDirectory(directory)
  return { directory, environment: { ...process.env, LOCALAPPDATA: made, TEMP: directory, TMP: directory } }
})

/** Sets the environment variable `name` to `value`, or unsets it, until the scope closes, which sets it back. */
export const withVariable = Effect.fn("Launcher.withVariable")(function*(name: string, value: string | undefined) {
  const set = (to: string | undefined) =>
    Effect.sync(() => {
      if (to === undefined) delete process.env[name]
      else process.env[name] = to
    })
  yield* Effect.acquireRelease(Effect.sync(() => process.env[name]).pipe(Effect.tap(() => set(value))), set)
})

/**
 * Sets `LOCALAPPDATA`, in this process, to a folder of the test's own with a
 * `Temp` folder in it, until the scope closes, so that the test's launches on
 * Windows make their directories, and sweep, there
 * (`UserDataDir.launchFolder`), never in the user's own. Gives that `Temp`
 * folder.
 */
export const ownLocalAppData = Effect.fn("Launcher.ownLocalAppData")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const made = yield* fileSystem.makeTempDirectoryScoped()
  const folder = join(made, "Temp")
  yield* fileSystem.makeDirectory(folder)
  yield* withVariable("LOCALAPPDATA", made)
  return folder
})

/** Where a launch's directory is moved before it is removed. */
export const removalOf = (launchDirectory: string) =>
  join(dirname(launchDirectory), basename(launchDirectory).replace("xrio-browser-", "xrio-removed-"))

/** Waits until nothing is at `path`, however long that takes. */
export const untilGone = Effect.fn("Launcher.untilGone")(function*(path: string) {
  yield* (yield* FileSystem.FileSystem).exists(path).pipe(
    Effect.repeat({ schedule: Schedule.spaced("100 millis"), until: (exists) => !exists })
  )
})

/**
 * Waits until no process of a browser's process group runs, which fails
 * after thirty seconds. The driver starts a browser in a group of its own,
 * which its child processes join. On Linux a process counts as running, as
 * a launch counts it (`UserDataDir.isRunning`), while any of its threads
 * does; elsewhere a zombie counts as running too.
 */
export const untilGroupEnded = Effect.fn("Launcher.untilGroupEnded")(function*(group: number) {
  const fileSystem = yield* FileSystem.FileSystem
  const running = process.platform === "linux"
    ? Effect.gen(function*() {
      for (const entry of (yield* fileSystem.readDirectory("/proc")).filter((name) => /^\d+$/.test(name))) {
        const stat = yield* fileSystem.readFileString(`/proc/${entry}/stat`).pipe(Effect.option)
        if (
          Option.isSome(stat) && UserDataDir.parseStat(stat.value).processGroup === `${group}`
          && (yield* UserDataDir.isRunning(Number(entry)))
        ) return true
      }
      return false
    })
    : Effect.try(() => process.kill(-group, 0)).pipe(Effect.as(true), Effect.orElseSucceed(() => false))
  yield* running.pipe(
    Effect.repeat({ schedule: Schedule.spaced("100 millis"), until: (runs) => !runs }),
    Effect.timeout("30 seconds")
  )
})

/** Asks a launcher to stop, with SIGTERM: it closes its browser and removes its directory. */
export const stop = Effect.fn("Launcher.stop")(function*(launched: Started) {
  yield* signalLauncher(launched, "SIGTERM")
})

/** Kills a launcher alone with SIGKILL and waits until it has ended. Its browser outlives it if it can. */
export const killLauncher = Effect.fn("Launcher.killLauncher")(function*(launched: Started) {
  yield* signalLauncher(launched, "SIGKILL")
  yield* untilEnded(launched.launcher)
})

/**
 * Kills a launcher's browser, then the launcher, so that neither cleans up,
 * as an out-of-memory kill or a power loss would.
 */
export const kill = (launched: Started) => Effect.andThen(killBrowser(launched), killLauncher(launched))

if (import.meta.main) NodeRuntime.runMain(main.pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
