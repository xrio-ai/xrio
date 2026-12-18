// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeSink from "@effect/platform-node/NodeSink"
import { Cause, Effect, Exit, type FileSystem, Option, type Path, type Redacted, Stdio } from "effect"
import { Command } from "effect/cli"
import { systemError } from "effect/PlatformError"
import type { Readable, Writable } from "node:stream"
import { type EngineOutdated, errorInfo } from "xrio-contract"
import { configFlag } from "./ConfigFile.ts"
import type { EngineNotReached, SettingsDiffer } from "./EngineConnection.ts"
import * as EngineLines from "./EngineLines.ts"
import { engineUnavailable, Exit as CliExit, exitCodes, usageError } from "./ExitCode.ts"
import * as Finder from "./Finder.ts"
import { exchangeWith } from "./McpExchange.ts"
import * as McpRelay from "./McpRelay.ts"
import { endWith, warn } from "./Output.ts"
import * as RunningEngine from "./RunningEngine.ts"
import { comparable, engineOptionsFor, engineVariables, readSettings, settingsFlags, valuesOf } from "./Settings.ts"
import { settingsDifferLine } from "./ThroughEngine.ts"
import {
  type DiagnosticOutput,
  diagnosticOutput,
  endProcess,
  isPipeOnWindows,
  standardErrorWrite,
  workerOutput
} from "./WorkerOutput.ts"

const mcpFlags = { config: configFlag, settings: settingsFlags }

/**
 * Writes lines to `output`, standard output but in a test: each line failing
 * with `OutputClosed` once a write has failed, as once the client has closed
 * its end of the pipe. Node calls a
 * failed write's callback and then emits `error` on the stream, which with no
 * listener would end the process before the session is ended, so the stream
 * has one for the rest of the process's life, a write still pending as the
 * relay ends among what it hears.
 */
export const makeLineWriter = Effect.fn("McpCommand.makeLineWriter")(function*(output: Writable = process.stdout) {
  let broken: string | undefined
  const onError = (cause: Error) => {
    broken ??= cause.message
  }
  // For the process's life, not the scope's: a write still pending as the relay ends can fail after it.
  yield* Effect.sync(() => output.on("error", onError))
  return Effect.fn("McpCommand.writeLine")(function*(line: string) {
    if (broken !== undefined) return yield* new McpRelay.OutputClosed({ reason: broken })
    return yield* Effect.callback<void, McpRelay.OutputClosed>((resume) => {
      output.write(`${line}\n`, (cause) => {
        if (cause === null || cause === undefined) return resume(Effect.void)
        broken ??= cause.message
        return resume(Effect.fail(new McpRelay.OutputClosed({ reason: cause.message })))
      })
    })
  })
})

/**
 * Standard output as `xrio mcp` writes it: on Windows, where it is a pipe,
 * through a worker of its own (`WorkerOutput.workerOutput`), since Node
 * writes such a pipe synchronously, so that a client that keeps it open and
 * reads no more holds the worker and never the main thread, with its timers
 * and signal handlers; Node's own standard output otherwise.
 */
const standardOutput = Effect.fn("McpCommand.standardOutput")(function*() {
  return yield* Effect.sync((): Writable => isPipeOnWindows(1) ? workerOutput(1) : process.stdout)
})

/**
 * On Windows, where standard error is a pipe, Node's standard error written
 * through a worker of its own as standard output is (`standardOutput`), its
 * `write` taken by `WorkerOutput.standardErrorWrite`, so that every line of
 * `xrio`'s own and every log line goes there, and a client that reads it no
 * more cannot hold the main thread either, nor make it hold more than a
 * bound: the stream that writes, which `endOutput` waits for too. Nothing, and nothing changed, otherwise, where
 * `endOutput` waits for standard output alone, as before.
 */
const standardError = Effect.fn("McpCommand.standardError")(function*() {
  return yield* Effect.sync((): ReadonlyArray<Writable> => {
    if (!isPipeOnWindows(2)) return []
    const errors = workerOutput(2)
    // Its `drain` given as standard error's, which a writer told to wait, as Effect's standard error, waits on.
    process.stderr.write = standardErrorWrite(errors, () => process.stderr.emit("drain"))
    return [errors]
  })
})

/** How long `xrio mcp`'s end waits for standard output's writes still pending, as to a client that reads no more. */
const outputWaitMs = 2_000

/**
 * Waits up to `waitMs` for the writes still pending of each of `outputs`,
 * then, if one still holds some, calls `stuck` with it. Node's own standard
 * output is never closed by `destroy`, and a write it holds keeps the process
 * alive, so `xrio mcp` gives a `stuck` that ends the process (`endOutput`),
 * so that a client that keeps standard output open but reads no more cannot
 * keep it from ending. `outputs` are standard output and standard error but in
 * a test.
 */
export const settleOutput = Effect.fn("McpCommand.settleOutput")(function*(
  outputs: ReadonlyArray<Writable>,
  waitMs: number,
  stuck: (output: Writable) => void
) {
  const pending = () => outputs.find((output) => !output.destroyed && output.writableLength > 0)
  yield* Effect.gen(function*() {
    while (pending() !== undefined) yield* Effect.sleep(10)
  }).pipe(Effect.timeoutOrElse({
    duration: waitMs,
    orElse: () =>
      Effect.sync(() => {
        const held = pending()
        if (held !== undefined) stuck(held)
      })
  }))
})

/**
 * The code `xrio mcp` exits with once it has ended as `exit` says: 130 on a
 * signal; the code of an `Exit` it failed with, as a refusal as it starts
 * ends it; 1, an internal failure, for any other failure; else 0.
 */
export const endCodeOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.hasInterrupts(exit)
    ? 130
    : Exit.isSuccess(exit)
    ? 0
    : Option.match(Cause.findErrorOption(exit.cause), {
      onNone: () => exitCodes.internal,
      onSome: (error) => error instanceof CliExit ? error.code : exitCodes.internal
    })

/**
 * `xrio mcp`'s end of `outputs`, standard output and standard error as it
 * writes them, once it has ended as `exit` says: up to `waitMs`, 2 s, for
 * their writes still pending, a line that says why it could not start among
 * them, then the process ended with `endCodeOf(exit)` if one still holds
 * some (`WorkerOutput.endProcess`): by `process.exit`, but on Windows where a
 * worker still holds a write, which `process.exit` would wait for, by
 * `TerminateProcess`. Where a relay was made, it runs after the relay's own
 * end (`withStandardStreams`), which has tried to end the session, and may
 * have given up on that.
 */
const endOutput = Effect.fn("McpCommand.endOutput")(function*(
  exit: Exit.Exit<unknown, unknown>,
  outputs: ReadonlyArray<Writable>,
  waitMs: number = outputWaitMs
) {
  yield* settleOutput(outputs, waitMs, (held) => endProcess(endCodeOf(exit), held))
})

/**
 * `stdio` with its standard error written to `diagnostics`, as Node's own
 * `Stdio` writes it to `process.stderr`, and all else as it is.
 */
const withDiagnostics = (stdio: Stdio.Stdio, diagnostics: Writable) =>
  Stdio.make({
    args: stdio.args,
    stdinIsTerminal: stdio.stdinIsTerminal,
    stdoutIsTerminal: stdio.stdoutIsTerminal,
    stderrIsTerminal: stdio.stderrIsTerminal,
    stdin: stdio.stdin,
    stdout: (options) => stdio.stdout(options),
    stderr: (options) =>
      NodeSink.fromWritable({
        evaluate: () => diagnostics,
        onError: (cause) => systemError({ module: "Stdio", method: "stderr", _tag: "Unknown", cause }),
        endOnDone: options?.endOnDone ?? false
      })
  })

/** Standard output, standard error where it goes through a worker, and `xrio`'s own lines' stream onto it. */
interface StandardStreams {
  readonly output: Writable
  readonly errors: ReadonlyArray<Writable>
  readonly diagnostics: DiagnosticOutput | undefined
}

/** The streams `standardStreams` made, once a process. */
let made: StandardStreams | undefined

/**
 * Standard output and standard error as `xrio mcp` writes them
 * (`standardOutput`, `standardError`), and, where standard error goes
 * through a worker, the stream `xrio`'s own lines take onto it
 * (`WorkerOutput.diagnosticOutput`): made once a process, so that `xrio`
 * when it runs `xrio mcp` (`Cli.run`) and the command itself have the same,
 * and Node's standard error is taken once.
 */
const standardStreams = Effect.fn("McpCommand.standardStreams")(function*() {
  if (made !== undefined) return made
  const errors = yield* standardError()
  const output = yield* standardOutput()
  const first = errors[0]
  made = { output, errors, diagnostics: first === undefined ? undefined : diagnosticOutput(first, outputWaitMs) }
  return made
})

/**
 * The failure `body` ended with, as `withStandardStreams` gives it: a
 * refusal (`Exit`) whose line on standard error was never written, as when
 * the reader closed standard error during the end's own wait, ends `xrio`
 * with 1, as a line standard error cannot take does everywhere, in place of
 * the refusal's code; anything else as it is.
 */
export const endedWith = <E>(error: E, lineFailed: boolean): E | CliExit =>
  lineFailed && error instanceof CliExit ? new CliExit({ code: exitCodes.internal }) : error

/**
 * Runs `body` with standard output and standard error as `xrio mcp` writes
 * them (`standardStreams`), given before anything is read or written, so
 * that a refusal as it starts goes through them too; and, however `body`
 * ends, with a refusal, a failure, a signal or not, ends them (`endOutput`),
 * after whatever `body` ends of its own, as the relay's end. `body` is given
 * standard output.
 *
 * Where standard error goes through a worker, `xrio`'s own lines, which
 * Effect's `Stdio` writes, take a stream of their own onto it
 * (`WorkerOutput.diagnosticOutput`), so that none is let go and none waits
 * on a reader that reads no more past the end's own wait, while the log lines
 * go through Node's standard error. A line's text still held without its line
 * break is written before the end, and a refusal whose line failed ends with
 * 1 (`endedWith`).
 */
export const withStandardStreams = Effect.fn("McpCommand.withStandardStreams")(function*<A, E, R>(
  body: (output: Writable) => Effect.Effect<A, E, R>
) {
  const { output, errors, diagnostics } = yield* standardStreams()
  const stdio = yield* Effect.serviceOption(Stdio.Stdio)
  const routed = diagnostics === undefined || Option.isNone(stdio)
    ? body(output)
    : Effect.provideService(body(output), Stdio.Stdio, withDiagnostics(stdio.value, diagnostics.stream))
  return yield* routed.pipe(
    Effect.onExit((exit) =>
      Effect.andThen(Effect.sync(() => diagnostics?.flush()), endOutput(exit, [output, ...errors]))
    ),
    Effect.mapError((error) => endedWith(error, diagnostics?.failed() === true))
  )
})

/**
 * Reads standard input to its end, handing each line to `relay` in turn: one
 * chunk at a time, standard input paused while a chunk's lines wait for room
 * among the messages in flight, so that the relay holds no more than one
 * line's bound of what it has not sent; and the last line, at the end, only
 * once every chunk before it has been handed on. `input` is standard input
 * but in a test.
 */
export const readInput = Effect.fn("McpCommand.readInput")(function*(
  relay: { readonly line: (read: McpRelay.ReadLine) => Effect.Effect<void> },
  input: Readable = process.stdin
) {
  const context = yield* Effect.context()
  const run = Effect.runPromiseWith(context)
  const reader = McpRelay.makeLineReader()
  yield* Effect.callback<void>((resume) => {
    // Each chunk's lines handed on after the chunk before's, the end's after all of them; once the reading has
    // been stopped, as when standard output closed first, a chunk being handed on resumes standard input no more.
    let queued = Promise.resolve()
    let stopped = false
    // A chunk's lines being handed on stop once the reading has been stopped, so that none is sent after the end.
    const handed = (read: ReadonlyArray<McpRelay.ReadLine>) =>
      Effect.forEach(read, (each) => stopped ? Effect.void : relay.line(each), { discard: true })
    const onData = (chunk: Buffer) => {
      input.pause()
      queued = queued.then(() => run(handed(reader.push(chunk)))).then(() => {
        if (!stopped) input.resume()
      }, () => undefined)
    }
    const onEnd = () => {
      queued = queued.then(() => run(handed(reader.end()))).then(() => resume(Effect.void), () => resume(Effect.void))
    }
    input.on("data", onData)
    input.once("end", onEnd)
    input.once("error", onEnd)
    return Effect.sync(() => {
      stopped = true
      input.off("data", onData)
      input.off("end", onEnd)
      input.off("error", onEnd)
      input.pause()
    })
  })
})

/**
 * The relay's error for an Engine `xrio mcp` found and cannot use: one whose
 * settings differ from the command's was reached and refused
 * (`EngineRefused`), in the refusal's own words, naming the setting and no
 * value, as is one older than its state directory's database, in its
 * `engine_outdated`'s; one that did not answer when asked them was not
 * reached (`EngineGone`).
 */
export const foundEngineProblem = (problem: SettingsDiffer | EngineOutdated | EngineNotReached) =>
  problem._tag === "SettingsDiffer"
    ? new McpRelay.EngineRefused({ reason: settingsDifferLine(problem, false) })
    : problem._tag === "EngineOutdated"
    ? new McpRelay.EngineRefused({ reason: problem.message, type: errorInfo.EngineOutdated.type })
    : new McpRelay.EngineGone({ reason: problem.reason, mayHaveArrived: false })

/**
 * `xrio mcp`: the MCP server over stdio, for an agent's client that starts
 * it as a command. It finds the Engine on the state directory the settings
 * name, or starts one in the background (`Finder.findOrStart`): one it
 * starts is on loopback with the key file's key, and takes none of the
 * caller's server mode settings; it is given the settings `xrio mcp` read,
 * its flags' and the config file `--config` names, in its variables
 * (`Settings.engineVariables`, `FindOptions.variables`), as any client gives
 * an Engine it starts. One it finds already runs with its own, but for the
 * webhooks' secret: when the settings set one, an Engine that signs with
 * another is not used (`RunningEngine.foundEngineVerdict`), whether found as
 * it starts, which ends it with `engineUnavailable`, or found again later,
 * after which each request gets the refusal; nor is one older than its state
 * directory's database, which answers that check with `engine_outdated`, as
 * it starts ending it with that error's code. It relays each
 * message the client writes to standard input to the Engine's `/mcp`, and
 * each JSON-RPC message of the answer to standard output, which carries
 * nothing else (`McpRelay`); its own lines and logs go to standard error.
 *
 * At the end of standard input, once every line before it has been handed
 * on, it ends the session and exits 0, and leaves the Engine running; it ends
 * the same way once standard output cannot be written. Either way it waits
 * up to 2 s for standard output's writes still pending (`settleOutput`). On
 * SIGINT or SIGTERM it ends the session too, and exits 130, as
 * Effect's runtime ends a program a signal interrupts. On Windows, where
 * standard output or standard error is a pipe, it writes it from a worker
 * (`standardOutput`, `standardError`), since Node writes such a pipe
 * synchronously; its end waits for both, and one still held past the wait
 * ends the process by `TerminateProcess` (`endOutput`). There a signal from
 * another process is `TerminateProcess` itself; an end on a console Ctrl+C
 * is not shown, as a hosted runner's Ctrl+C reached no SIGINT handler. With no Engine found
 * or started within the finder's wait, a state directory, key file or
 * Engine's record it cannot use, or an Engine found as it starts that signs
 * with another webhooks' secret, it exits with `engineUnavailable`, 3.
 */
export const mcpCommand = Command.make(
  "mcp",
  mcpFlags,
  (input) =>
    withStandardStreams((output) =>
      Effect.gen(function*() {
        const { reads } = yield* readSettings(input.config, input.settings).pipe(
          Effect.catch((problem) => endWith(problem.message, usageError))
        )
        const stateDirectory = valuesOf(reads).stateDirectory
        // The caller's settings, for an Engine it starts, as its variables: the config file as it was named, which the
        // Engine, started in this working directory, reads as this process read it, and each flag as it was given.
        const variables = engineVariables(input.config, reads)
        // The finder's own services, the file system's and paths', from the command's, for each time it is run.
        const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
        // An Engine it starts is named on standard error as it starts, by its process, so that one that never comes
        // to answer can be found and stopped.
        const streams = yield* Effect.context<Stdio.Stdio>()
        const runInBackground = Effect.runForkWith(streams)
        const onStart = (pid: number) =>
          void runInBackground(Effect.ignore(warn(EngineLines.startedInBackground(stateDirectory, pid))))
        // This command's settings as `GET /v1/engine` gives an Engine's, made with its key, so that an Engine of
        // another release a client started is started again on this one only where it runs with them; none where
        // they cannot be made, as with no browser named, and such an Engine is then refused.
        const settings = valuesOf(reads)
        const options = Option.isSome(settings.browser)
          ? yield* engineOptionsFor(settings, settings.browser.value).pipe(Effect.option)
          : Option.none()
        const comparableWith = (key: Redacted.Redacted) =>
          Option.map(options, (engineOptions) => comparable(reads, key, Option.some(engineOptions)))
        const find = (inPlace: RunningEngine.InPlace) =>
          Finder.findOrStart(stateDirectory, {
            variables: { ...variables, ...inPlace.variables },
            ...(inPlace.logLevel === undefined ? {} : { logLevel: inPlace.logLevel }),
            onStart
          }).pipe(
            Effect.provideContext(services),
            Effect.mapError((problem) =>
              new McpRelay.EngineGone({ reason: EngineLines.notFoundLine(problem), mayHaveArrived: false })
            )
          )
        // An Engine of another release is stopped and started again on this one, or refused, which this command
        // says on standard error (`RunningEngine.findOfThisRelease`). One it finds is used with its own settings,
        // but for the webhooks' secret, when this command sets one, which the Engine's MCP server signs an agent's
        // Crawls with, and not at all when it is older than its state directory's database
        // (`RunningEngine.foundEngineVerdict`): checked at each connection, a reconnection's too.
        const connect = RunningEngine.findOfThisRelease({
          find,
          stateDirectory,
          port: Finder.givenPort(variables),
          settings: comparableWith,
          say: (line) => Effect.ignore(warn(line)).pipe(Effect.provideContext(streams))
        }).pipe(
          Effect.provideContext(services),
          Effect.mapError((problem) =>
            problem._tag === "EngineOfAnotherRelease"
              ? new McpRelay.EngineRefused({ reason: EngineLines.anotherReleaseLine(problem) })
              : problem._tag === "EngineNotReached"
              ? new McpRelay.EngineGone({ reason: problem.reason, mayHaveArrived: false })
              : problem
          ),
          Effect.flatMap(({ found }) =>
            RunningEngine.foundEngineVerdict(found, reads).pipe(
              Effect.mapError(foundEngineProblem),
              Effect.as(exchangeWith(found))
            )
          )
        )
        const write = yield* makeLineWriter(output)
        const relay = yield* McpRelay.make({ connect, write }).pipe(
          Effect.catchTags({
            EngineGone: (gone) => endWith(gone.reason, engineUnavailable),
            EngineRefused: (refused) =>
              endWith(refused.reason, refused.type === undefined ? engineUnavailable : exitCodes[refused.type])
          })
        )
        // Standard output that cannot be written ends the relay as the end of standard input does. The relay's end comes
        // first; standard output or standard error still held past the end's waits then ends the process with the code
        // it would have: 130 on a signal, else 0 (`withStandardStreams`).
        return yield* Effect.raceFirst(readInput(relay), Effect.ignore(relay.closed)).pipe(
          Effect.onExit(() => relay.end)
        )
      }).pipe(Effect.scoped)
    )
).pipe(
  Command.withDescription(
    "Serve the MCP server over stdio, relayed to the Engine, which it finds or starts, an Engine it starts given "
      + "these settings"
  )
)
