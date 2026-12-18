// SPDX-License-Identifier: AGPL-3.0-only
import { Duration, Effect, Exit, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { mkdirSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as EngineRecord from "../src/EngineRecord.ts"
import * as ProcessState from "../src/ProcessState.ts"
import { environmentFor, type Launched, main, places, stillOurs, type Where } from "./ServeProcess.ts"

/**
 * Runs `xrio <args>` as a process of its own, with `where`'s environment and
 * `env` over it, `undefined` leaving a variable out, to its end, and gives
 * its code and what it wrote; `seen` is given what it writes to standard
 * error as it comes, while it runs.
 */
const xrioProcess = (
  where: Where,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>> = {},
  input?: ReadonlyArray<string>,
  seen: (text: string) => Effect.Effect<void> = () => Effect.void,
  script: string = main
) =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const environment = Object.fromEntries(
      Object.entries({ ...environmentFor(where), ...env }).filter((entry): entry is [string, string] =>
        entry[1] !== undefined
      )
    )
    // Lines written to standard input, one a line, and the input then ended, as an MCP client writes to `xrio mcp`.
    const stdin = input === undefined
      ? {}
      : { stdin: Stream.make(...input.map((line) => new TextEncoder().encode(`${line}\n`))) }
    const handle = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [script, ...args], { env: environment, ...stdin })
    )
    const [stdout, stderr, code] = yield* Effect.all([
      Stream.mkString(Stream.decodeText(handle.stdout)),
      Stream.mkString(Stream.decodeText(handle.stderr).pipe(Stream.tap(seen))),
      handle.exitCode
    ], { concurrency: "unbounded" })
    return { code, stdout, stderr }
  }).pipe(Effect.scoped)

/** The Engine whose record is in `stateDirectory`, by its process and its start, if the record can be read. */
const recorded = (stateDirectory: string): Launched | undefined => {
  try {
    const record: unknown = JSON.parse(readFileSync(join(stateDirectory, EngineRecord.recordFileName), "utf8"))
    return Schema.is(EngineRecord.EngineRecord)(record) ? { pid: record.pid, started: record.started } : undefined
  } catch {
    return undefined
  }
}

/** `xrio` with what an Engine it starts writes kept (`KeepEngineOutput.ts`). */
const keepEngineOutput = fileURLToPath(new URL("KeepEngineOutput.ts", import.meta.url))

/**
 * `xrio` as `keepEngineOutput` runs it, of the release `OTHER_RELEASE`
 * names, where it is set (`OtherRelease.ts`), for `run`'s `script`.
 */
export const otherRelease = fileURLToPath(new URL("OtherRelease.ts", import.meta.url))

/** The finder's failure for an Engine a command started that exited before it was found (`Finder.failure`). */
const exitedBeforeFound = /the Engine started there exited with .* before it was found running/u

/** What the Engines kept in `folder` wrote, each under its process's id, for a failure to give. */
const keptOutput = (folder: string): string => {
  const files = readdirSync(folder).filter((name) => name.endsWith(".log")).toSorted()
  return files.length === 0
    ? "\nThe Engine it started wrote nothing the test kept."
    : files.map((name) =>
      `\nWhat the Engine of process ${name.slice(0, -4)} wrote:\n${readFileSync(join(folder, name), "utf8")}`
    )
      .join("")
}

/** The process of the Engine whose record is in `stateDirectory`, if one can be read. */
export const recordedPid = (stateDirectory: string) => recorded(stateDirectory)?.pid

/**
 * The places of a test's own, as `places` gives them, with the Engine a
 * command starts there stopped when the test's scope closes: by `xrio stop`,
 * and, where its start can be read, as on Linux, by SIGKILL if it still
 * runs, each Engine recorded and signalled only while it is still that
 * process. `run` runs `xrio` there as `xrioProcess` does, taking each Engine
 * a command starts as the command writes its debug line, while it runs, by
 * its process and its start read then, as `keepEngineOutput` or the
 * `script` given, as `otherRelease`; `note` records the record's Engine.
 * For test files that are skipped without a browser, as each that uses it
 * is: the limits its finalizer states hold only where one is named.
 */
export const placesWithEngine = Effect.gen(function*() {
  const where = yield* places
  const stateDirectory = where.stateDirectory ?? ""
  const launched: Array<Launched> = []
  yield* Effect.addFinalizer((exit) =>
    Effect.gen(function*() {
      // An Engine a command was starting, or one a later command started in place of another, is waited for, up to
      // the finder's 60 s in all, past it by at most one look's synchronous read of the lock, so that it is stopped
      // and not left running. Each look is `EngineRecord.look`'s, which looks at the lock without taking it and reads
      // the record only while another process holds it.
      // - Where the test succeeded, every command ran to its end and was read whole: the wait is while an Engine holds
      //   the state directory and has written no record (`Starting`), and a look that fails ends it.
      // - Where it did not, as one cut at its timeout, a command may have been cut between its Engine's spawn and its
      //   lock: the wait is until an Engine holds it with a record whose process is still that record's, so that a
      //   record a killed Engine left, read as a replacement takes the lock, is not taken for one that runs; a look
      //   that fails keeps it waiting.
      // The limits of this cleanup, each of which closing would need product code or a platform's own feature whose
      // only user would be this cleanup:
      // - an Engine whose start is cut before the line that names it is read, and that writes no record within the
      //   finder's 60 s, is not stopped;
      // - a process id reused in the moment between an Engine's spawn and the reading of its start could be taken for
      //   that Engine's, and one reused between the check that a process is still ours and its signal could be
      //   signalled, a signal by number being all POSIX gives;
      // - where no process's start can be read, as on macOS, an Engine is stopped by nothing but `xrio stop`'s request,
      //   so one that has published its record and stopped answering is left running.
      // Each test file that uses it is skipped without a browser, so it runs only where one is named: a container
      // that ends with each run ends an Engine one of these leaves running, a CI runner's container outlives its job,
      // and on a machine of one's own it is left to whoever ran the tests.
      const succeeded = Exit.isSuccess(exit)
      const pending = EngineRecord.look(stateDirectory).pipe(
        Effect.flatMap((found) =>
          succeeded
            ? Effect.succeed(found._tag === "Starting")
            : found._tag === "Running"
            ? Effect.map(stillOurs({ pid: found.record.pid, started: found.record.started }), (ours) => !ours)
            : Effect.succeed(true)
        ),
        Effect.orElseSucceed(() => !succeeded)
      )
      // Bounded by a deadline on the steady clock, which each look counts against as each sleep does. A look's read
      // of the lock is synchronous, and no timer cuts it, as `Finder.look`'s doc says of its own bound: so the wait can
      // pass its deadline by that one read.
      const deadline = performance.now() + 60_000
      const left = () => Math.max(0, deadline - performance.now())
      while (
        left() > 0
        && (yield* pending.pipe(
          Effect.timeoutOrElse({ duration: Duration.millis(left()), orElse: () => Effect.succeed(false) })
        ))
      ) {
        yield* Effect.sleep(Duration.millis(Math.min(500, left())))
      }
      yield* xrioProcess(where, ["stop"]).pipe(Effect.ignore)
      // The record as it then stands too, for an Engine no command was seen to start. Each Engine is signalled only
      // with an identity read for it, its start, and only while that is still its process's.
      const last = recorded(stateDirectory)
      for (const engine of last === undefined ? launched : [...launched, last]) {
        if (engine.started !== undefined && (yield* stillOurs(engine))) {
          yield* Effect.try(() => process.kill(engine.pid, "SIGKILL")).pipe(Effect.ignore)
        }
      }
    })
  )
  // The Engines named, each by its process and its start read then, so that a replacement given an earlier Engine's
  // process id is an Engine of its own; and each line that names one, counted, a replacement's among them. Read in
  // each command's standard error a whole line at a time as it comes, each command's own lines apart from another's,
  // so that a command that writes much, as under NODE_DEBUG, is not read again with each piece.
  const named = new Set<string>()
  const launches = { counted: 0 }
  const naming = /Started an Engine in the background on .*: process (\d+)/u
  const seenBy = () => {
    const partial = { text: "" }
    return (text: string) =>
      Effect.gen(function*() {
        const lines = `${partial.text}${text}`.split("\n")
        partial.text = lines.pop() ?? ""
        for (const line of lines) {
          const pid = naming.exec(line)?.[1]
          if (pid !== undefined) {
            launches.counted += 1
            const engine = { pid: Number(pid), started: yield* ProcessState.startOf(Number(pid)) }
            const identity = `${engine.pid}:${engine.started ?? ""}`
            if (!named.has(identity)) {
              named.add(identity)
              launched.push(engine)
            }
          }
        }
      })
  }
  // What each Engine the commands start writes, kept by `KeepEngineOutput.ts`, which `run` runs as `xrio`. When a
  // command's Engine exited before it was found, what every Engine the test's commands started wrote, each under its
  // process's id, is added to what that command wrote, so that the failure says why.
  const engineOutput = join(dirname(where.cacheFolder), "engine-output")
  mkdirSync(engineOutput, { recursive: true })
  const run = (
    args: ReadonlyArray<string>,
    env: Readonly<Record<string, string | undefined>> = {},
    input?: ReadonlyArray<string>,
    script: string = keepEngineOutput
  ) =>
    xrioProcess(where, args, { KEEP_ENGINE_OUTPUT: engineOutput, ...env }, input, seenBy(), script).pipe(
      Effect.map((ran) =>
        exitedBeforeFound.test(ran.stderr) ? { ...ran, stderr: `${ran.stderr}${keptOutput(engineOutput)}` } : ran
      )
    )
  /** Records the Engine whose record is in the state directory, for the finalizer. */
  const note = Effect.sync(() => {
    const engine = recorded(stateDirectory)
    if (engine !== undefined) launched.push(engine)
    return engine?.pid
  })
  /** How many times the commands run here named an Engine as the finder spawned it. */
  const startedCount = () => launches.counted
  return { where, stateDirectory, note, run, startedCount }
})
