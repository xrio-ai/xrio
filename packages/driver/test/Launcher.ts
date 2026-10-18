// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Duration, Effect, FileSystem, Option, Schedule, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Browser from "../src/Browser.ts"
import * as UserDataDir from "../src/UserDataDir.ts"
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
 * both until it is stopped. On SIGTERM, it closes them.
 */
const main = Effect.gen(function*() {
  const [executablePath, mode] = process.argv.slice(2)
  if (executablePath === undefined) return yield* Effect.die("usage: node Launcher.ts <browser> [headed]")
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
 * unless `headless` is false. A launcher that `neverCollected` has a parent
 * that never collects it once it ends, so that it stays a zombie: a shell
 * that starts it, then becomes a program that never waits.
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
        forceKillAfter: "10 seconds"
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
  return yield* decodeLaunched(line.value)
}, Effect.timeout("60 seconds"))

/** Waits until a process has ended, as a launch judges it, which fails after `within`. */
export const untilEnded = (processId: number, within: Duration.Input = "10 seconds") =>
  UserDataDir.isRunning(processId).pipe(
    Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: (running) => !running }),
    Effect.timeout(within)
  )

/**
 * Kills a launcher's browser with SIGKILL, every process in its group, which
 * the driver starts the browser in, and waits until it has ended.
 */
export const killBrowser = Effect.fn("Launcher.killBrowser")(function*(launched: typeof Launched.Type) {
  yield* Effect.try(() => process.kill(-launched.browser, "SIGKILL")).pipe(Effect.ignore)
  yield* untilEnded(launched.browser)
})

/**
 * A temporary directory of the test's own, removed with its scope, and an
 * environment whose `TMPDIR` names it, for launchers whose launches only
 * this test's should see.
 */
export const temporaryDirectory = Effect.gen(function*() {
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
  return { directory, environment: { ...process.env, TMPDIR: directory } }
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
export const stop = Effect.fn("Launcher.stop")(function*(launched: typeof Launched.Type) {
  yield* Effect.try(() => process.kill(launched.launcher, "SIGTERM")).pipe(Effect.ignore)
})

/** Kills a launcher alone with SIGKILL and waits until it has ended. Its browser outlives it if it can. */
export const killLauncher = Effect.fn("Launcher.killLauncher")(function*(launched: typeof Launched.Type) {
  yield* Effect.try(() => process.kill(launched.launcher, "SIGKILL")).pipe(Effect.ignore)
  yield* untilEnded(launched.launcher)
})

/**
 * Kills a launcher's browser, then the launcher, so that neither cleans up,
 * as an out-of-memory kill or a power loss would.
 */
export const kill = (launched: typeof Launched.Type) => Effect.andThen(killBrowser(launched), killLauncher(launched))

if (import.meta.main) NodeRuntime.runMain(main.pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
