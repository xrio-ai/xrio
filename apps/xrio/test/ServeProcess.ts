// SPDX-License-Identifier: AGPL-3.0-only
import { maxMindDb, temporaryFile } from "@xrio/engine/test/MaxMindDb"
import { systemPath } from "@xrio/engine/test/Paths"
import { Deferred, Duration, Effect, Fiber, FileSystem, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as ProcessState from "../src/ProcessState.ts"

/** The script `xrio` runs from, which a test runs as a process of its own. */
export const main = fileURLToPath(new URL("../src/main.ts", import.meta.url))

/** The browser to test, usually a build of Xrio Browser: the Engine starts it as it starts. */
export const executablePath = process.env["XRIO_BROWSER_PATH"]

/**
 * A new state directory, in a temporary directory of the test's own, a cache
 * folder there that holds no location database, and a config file of the
 * test's own that names one for tests, so that no test reads a developer's
 * `xrio.yaml`, and each shows `xrio serve` taking a setting from its file: on
 * Linux, with the cache folder as `XDG_CACHE_HOME`, the default place holds
 * none.
 */
export const places = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  // As the system resolves it, as the Engine will, so that the system and the path's text read every path joined
  // below it alike.
  const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
  const locationDatabase = yield* temporaryFile(maxMindDb([]))
  const configFile = join(folder, "xrio.yaml")
  yield* fileSystem.writeFileString(configFile, `locationDatabase: ${JSON.stringify(locationDatabase)}\n`)
  return { stateDirectory: join(folder, "state"), cacheFolder: join(folder, "cache"), configFile }
})

/** Where a test's `xrio serve` keeps its state, its cache and its config file, as `places` gives them. */
export type Where = {
  readonly stateDirectory: string | undefined
  readonly cacheFolder: string
  readonly configFile: string
}

/**
 * The environment a test's `xrio` runs with: this process's, without its
 * `XRIO_` and `OTEL_` variables, with `where`'s folders, the browser
 * `XRIO_BROWSER_PATH` names and no Content workers.
 */
export const environmentFor = (where: Where): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] =>
      entry[1] !== undefined && !entry[0].startsWith("XRIO_") && !entry[0].startsWith("OTEL_")
    )
  ),
  ...(where.stateDirectory === undefined ? {} : { XRIO_STATE_DIRECTORY: where.stateDirectory }),
  HOME: join(dirname(where.cacheFolder), "home"),
  XDG_DATA_HOME: join(dirname(where.cacheFolder), "data"),
  // Its location database comes from its own config file alone: the default place, in a cache folder of
  // the test's own, holds none.
  XRIO_CONFIG: where.configFile,
  XDG_CACHE_HOME: where.cacheFolder,
  XRIO_BROWSER_PATH: executablePath ?? "",
  XRIO_CONTENT_WORKERS: "0"
})

/** How a test starts `xrio serve`: how many lines it waits for, and the variables it sets beside its own. */
export interface ServeOptions {
  readonly lines?: number
  readonly variables?: Readonly<Record<string, string>>
}

/** `xrio serve` with `args`, as `serve` and `serveEnds` start it, and the `variables` `serve` is given beside its own. */
const command = (where: Where, args: ReadonlyArray<string>, variables: Readonly<Record<string, string>> = {}) =>
  ChildProcess.make(process.execPath, [main, "serve", "--log-level", "all", ...args], {
    env: { ...environmentFor(where), ...variables }
  })

/**
 * Starts `xrio serve` with `args` as a process of its own on `stateDirectory`,
 * or, with none, on what its config file names, or else the default, with
 * `HOME` and `XDG_DATA_HOME` pointed at folders beside `cacheFolder`, so that
 * no test runs on a developer's own state directory, on Linux or macOS. It
 * logs everything, with the browser `XRIO_BROWSER_PATH` names, and sets
 * `options.variables` beside its own. Gives its first line as `url`, its
 * first `options.lines` lines, 1 by default, as `urls`, once it has written
 * them whole, its handle, and `drained`, which waits until both its standard
 * output and its standard error have ended and gives all they held;
 * it fails the test if the process ends before it listens. It is stopped when
 * the scope closes, if it still runs.
 */
export const serve = (where: Where, args: ReadonlyArray<string> = [], options: ServeOptions = {}) =>
  Effect.gen(function*() {
    const lines = options.lines ?? 1
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(command(where, args, options.variables))
    const written = { stdout: "", stderr: "" }
    const listening = yield* Deferred.make<ReadonlyArray<string>>()
    const stdout = yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) =>
        Effect.suspend(() => {
          written.stdout += text
          // Its first lines, once it has written them whole.
          const whole = written.stdout.split("\n").slice(0, -1)
          return whole.length < lines ? Effect.void : Deferred.succeed(listening, whole.slice(0, lines))
        })
      ),
      Effect.forkScoped
    )
    const stderr = yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) =>
        Effect.sync(() => {
          written.stderr += text
        })
      ),
      Effect.forkScoped
    )
    // Its standard error read to its end first, which can come after its exit, so that its last line is in what the
    // test is told; 5 s at most, should a child of the Engine's hold the pipe open.
    const ended = Effect.flatMap(
      handle.exitCode,
      (code) =>
        Fiber.join(stderr).pipe(
          Effect.timeout(Duration.seconds(5)),
          Effect.ignore,
          Effect.andThen(
            Effect.suspend(() => Effect.die(`xrio serve exited with ${code} before it listened: ${written.stderr}`))
          )
        )
    )
    const urls = yield* Effect.raceFirst(Deferred.await(listening), ended).pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(60),
        orElse: () => Effect.die(`xrio serve wrote no URL in time: ${written.stderr}`)
      })
    )
    const drained = Effect.as(Fiber.joinAll([stdout, stderr]), written)
    return { url: urls[0] ?? "", urls, handle, drained }
  })

/**
 * Runs `xrio serve` with `args` as `serve` starts it, until it ends by itself,
 * as one that cannot start does, and gives its exit code and all it wrote.
 * It fails the test if the process has not ended within 60 seconds.
 */
export const serveEnds = (where: Where, args: ReadonlyArray<string> = []) =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(command(where, args))
    const [stdout, stderr, exitCode] = yield* Effect.all([
      handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
      handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
      handle.exitCode
    ], { concurrency: "unbounded" }).pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(60),
        orElse: () => Effect.die("xrio serve did not end in time")
      })
    )
    return { exitCode, stdout, stderr }
  })

/** An Engine's process, by its id and its start, as read when the process was named or as its record gave it, on Linux. */
export interface Launched {
  readonly pid: number
  readonly started: string | undefined
}

/**
 * Whether an Engine is still running and not a process given its id since:
 * its start the one read as it was named, or its record's, which is given
 * on Linux;
 * elsewhere, where there is none, a process with its id. One that has ended
 * but whose exit has not been read yet keeps its start, and is not taken for
 * running.
 */
export const stillOurs = ({ pid, started }: Launched) =>
  Effect.gen(function*() {
    if (yield* ProcessState.hasEnded(pid)) return false
    if (started !== undefined) return (yield* ProcessState.startOf(pid)) === started
    return process.platform !== "linux"
  })
