// SPDX-License-Identifier: AGPL-3.0-only
import { startOf } from "@xrio-ai/driver/test/Processes"
import { maxMindDb, temporaryFile } from "@xrio-ai/engine/test/MaxMindDb"
import { systemPath } from "@xrio-ai/engine/test/Paths"
import { Deferred, Duration, Effect, Fiber, FileSystem, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as EngineRecord from "../src/EngineRecord.ts"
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
 * `XRIO_BROWSER_PATH` names, no Content workers and the release check off,
 * so that no test reads the public release list.
 */
export const environmentFor = (where: Where): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] =>
      entry[1] !== undefined && !entry[0].startsWith("XRIO_") && !entry[0].startsWith("OTEL_")
    )
  ),
  ...(where.stateDirectory === undefined ? {} : { XRIO_STATE_DIRECTORY: where.stateDirectory }),
  HOME: join(dirname(where.cacheFolder), "home"),
  USERPROFILE: join(dirname(where.cacheFolder), "home"),
  XDG_DATA_HOME: join(dirname(where.cacheFolder), "data"),
  // Windows' folder for both, where it keeps the default state directory and caches.
  LOCALAPPDATA: join(dirname(where.cacheFolder), "local"),
  // Its location database comes from its own config file alone: the default place, in a cache folder of
  // the test's own, holds none.
  XRIO_CONFIG: where.configFile,
  XDG_CACHE_HOME: where.cacheFolder,
  XRIO_BROWSER_PATH: executablePath ?? "",
  XRIO_CONTENT_WORKERS: "0",
  XRIO_RELEASE_CHECK: "false"
})

/**
 * How a test starts `xrio serve`: how many lines it waits for, the variables
 * it sets beside its own, and the script it runs `xrio` from, `main` unless
 * given.
 */
export interface ServeOptions {
  readonly lines?: number
  readonly variables?: Readonly<Record<string, string>>
  readonly script?: string
}

/**
 * `xrio serve` with `args`, as `serve` and `serveEnds` start it, and the
 * `variables` `serve` is given beside its own, run from `script`.
 */
const command = (
  where: Where,
  args: ReadonlyArray<string>,
  variables: Readonly<Record<string, string>> = {},
  script: string = main
) =>
  ChildProcess.make(process.execPath, [script, "serve", "--log-level", "all", ...args], {
    env: { ...environmentFor(where), ...variables }
  })

/**
 * Starts `xrio serve` with `args` as a process of its own on `stateDirectory`,
 * or, with none, on what its config file names, or else the default, with
 * `HOME`, `XDG_DATA_HOME` and, for Windows, `USERPROFILE` and `LOCALAPPDATA`
 * pointed at folders beside `cacheFolder`, so that no test runs on a
 * developer's own state directory or caches. It logs everything, with the
 * browser `XRIO_BROWSER_PATH` names, and sets `options.variables` beside its
 * own. Gives its first line as `url`, its first `options.lines` lines, 1 by
 * default, as `urls`, once it has written them whole, its handle, and
 * `drained`, which waits until both its standard output and its standard error
 * have ended and gives all they held; it fails the test if the process ends
 * before it listens. It is stopped when the scope closes, if it still runs.
 */
export const serve = (where: Where, args: ReadonlyArray<string> = [], options: ServeOptions = {}) =>
  Effect.gen(function*() {
    const lines = options.lines ?? 1
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(command(where, args, options.variables, options.script))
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
 * running. Off Linux its true is for a wait, never grounds for a signal: a
 * process the system gave the id since passes it there.
 */
export const stillOurs = ({ pid, started }: Launched) =>
  Effect.gen(function*() {
    if (yield* ProcessState.hasEnded(pid)) return false
    if (started !== undefined) return (yield* ProcessState.startOf(pid)) === started
    return process.platform !== "linux"
  })

/** The Engine whose record is in `stateDirectory`, by its process and, on Linux, its start, if one can be read. */
export const recordedEngine = (stateDirectory: string): Launched | undefined => {
  try {
    const record: unknown = JSON.parse(readFileSync(join(stateDirectory, EngineRecord.recordFileName), "utf8"))
    return Schema.is(EngineRecord.EngineRecord)(record) ? { pid: record.pid, started: record.started } : undefined
  } catch {
    return undefined
  }
}

/** An Engine whose start was read, the only kind a cleanup signals. */
type Started = Launched & { readonly started: string }

/**
 * Sends `signal` to `engine` only while a start read for its ID now is the
 * one read for it, checked in the same synchronous step as the signal, so
 * that a child of this process's, which Node collects only between such
 * steps, keeps its ID until the signal. So the start is read by the driver's
 * synchronous `startOf`, not by the Effect `ProcessState.startOf` that
 * `stillOurs` uses. Where no start is read, as off Linux, nothing is sent.
 * One that has ended but is not yet collected passes, and the signal reaches
 * nothing.
 */
const signalIfOurs = (engine: Started, signal: NodeJS.Signals) =>
  Effect.try(() => {
    const now = startOf(engine.pid)
    if (now !== undefined && now === engine.started) process.kill(engine.pid, signal)
  }).pipe(Effect.ignore)

/**
 * Runs `xrio stop` on `where`'s state directory as a process of this one's,
 * with Node's own `spawn` and no output kept, and gives once it has ended or
 * once `within` milliseconds have passed, when it is killed with SIGKILL
 * through Node's handle on it, which signals nothing once the process has
 * been collected. It gives then without waiting for the process to end, so
 * that a process the system holds in a wait it cannot be woken from holds the
 * cleanup no longer than `within`; Effect's spawner would wait for its end.
 */
export const stopWithin = (where: Where, within: number) =>
  Effect.callback<void>((resume) => {
    const child = spawn(process.execPath, [main, "stop"], { env: environmentFor(where), stdio: "ignore" })
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      resume(Effect.void)
    }, within)
    const ended = () => {
      clearTimeout(timer)
      resume(Effect.void)
    }
    child.once("exit", ended)
    child.once("error", ended)
  })

/**
 * Ends `engines`, Engines a test started on `where`'s state directory, as the
 * test's cleanup. `xrio stop` there first, which stops an Engine that wrote its
 * record wherever it runs, given up to 60 s (`stopWithin`, or `stop` where a
 * test gives its own); then, should a record be there after it, as one an
 * Engine published after the first request looked, once more, given as long.
 * Then, with the Engine that record names, SIGTERM to each still running, so
 * that it closes its browsers, up to 30 s for them to end, and SIGKILL to each
 * still running after that, waited for up to 10 s, each wait by the steady
 * clock and past its deadline by at most one check of the Engines. Each is
 * signalled only while its start is the one read for it (`signalIfOurs`), so
 * where no start is read, as off Linux, an Engine that wrote no record, or
 * one that stopped answering, is left running.
 */
export const endEngines = (
  where: Where,
  engines: ReadonlyArray<Launched>,
  stop: (where: Where) => Effect.Effect<void> = (stopping) => stopWithin(stopping, 60_000)
) =>
  Effect.gen(function*() {
    yield* stop(where)
    // The record as it stands now too, for an Engine that published it while the cleanup ran, which the first request
    // may have found no Engine for, whether it was named at its launch or not: it is asked to stop once more, bounded
    // as before, which stops it wherever it runs, its start read or not. An Engine the first request stopped has
    // removed its record as it ended.
    const last = where.stateDirectory === undefined ? undefined : recordedEngine(where.stateDirectory)
    if (last !== undefined) yield* stop(where)
    const ours = [...engines, ...(last === undefined ? [] : [last])].filter((engine): engine is Started =>
      engine.started !== undefined
    )
    const anyOurs = Effect.map(Effect.forEach(ours, stillOurs), (each) => each.some(Boolean))
    const signal = (name: NodeJS.Signals) => Effect.forEach(ours, (engine) => signalIfOurs(engine, name))
    const whileAnyOurs = (millis: number) =>
      Effect.gen(function*() {
        const deadline = performance.now() + millis
        const left = () => Math.max(0, deadline - performance.now())
        while (left() > 0 && (yield* anyOurs)) yield* Effect.sleep(Duration.millis(Math.min(100, left())))
      })
    yield* signal("SIGTERM")
    yield* whileAnyOurs(30_000)
    // One that outlives SIGTERM is killed, so that no Engine of the test's outlives it.
    yield* signal("SIGKILL")
    yield* whileAnyOurs(10_000)
  })
