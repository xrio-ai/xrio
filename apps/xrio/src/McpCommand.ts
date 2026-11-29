// SPDX-License-Identifier: AGPL-3.0-only
import type { Storage } from "@xrio/engine"
import { Effect, Exit, type FileSystem, type Path, type Stdio } from "effect"
import { Command } from "effect/cli"
import type { Readable, Writable } from "node:stream"
import { configFlag } from "./ConfigFile.ts"
import * as EngineLines from "./EngineLines.ts"
import type { EngineRecordUnavailable } from "./EngineRecord.ts"
import { engineUnavailable, usageError } from "./ExitCode.ts"
import * as Finder from "./Finder.ts"
import type { KeyFileUnavailable } from "./KeyFile.ts"
import { exchangeWith } from "./McpExchange.ts"
import * as McpRelay from "./McpRelay.ts"
import { endWith, valueCut, warn } from "./Output.ts"
import { engineVariables, readSettings, settingsFlags, valuesOf } from "./Settings.ts"

const mcpFlags = { config: configFlag, settings: settingsFlags }

/**
 * Why no Engine could be found or started, as a sentence for standard
 * error, each path and reason cut as `xrio status` cuts them
 * (`EngineLines`).
 */
const notFoundLine = (
  problem:
    | Finder.EngineNotFound
    | Finder.VariableNameInvalid
    | Finder.VariableNotPassed
    | Finder.VariableTooLong
    | EngineRecordUnavailable
    | KeyFileUnavailable
    | Storage.StorageUnavailable
) =>
  // A refusal of the caller's settings as the Engine's variables, whose message names no value.
  problem._tag === "VariableNameInvalid" || problem._tag === "VariableNotPassed" || problem._tag === "VariableTooLong"
    ? problem.message
    : problem._tag === "EngineNotFound"
    ? `No Engine could be found or started on ${valueCut(problem.stateDirectory)}: ${valueCut(problem.reason)}`
    : problem._tag === "StorageUnavailable"
    ? EngineLines.unusableFolder(problem.path, problem.reason)
    : EngineLines.fileLine(problem)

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

/** How long `xrio mcp`'s end waits for standard output's writes still pending, as to a client that reads no more. */
const outputWaitMs = 2_000

/**
 * Waits up to `waitMs` for `output`'s writes still pending, then, if some
 * still are, calls `stuck`. Node's own standard output is never closed by
 * `destroy`, and a write it holds keeps the process alive, so `xrio mcp`
 * gives a `stuck` that ends the process (`endOutput`),
 * so that a client that keeps standard output open but reads no more cannot
 * keep it from ending. `output` is standard output but in a test.
 */
export const settleOutput = Effect.fn("McpCommand.settleOutput")(function*(
  output: Writable,
  waitMs: number,
  stuck: () => void
) {
  const pending = () => !output.destroyed && output.writableLength > 0
  yield* Effect.gen(function*() {
    while (pending()) yield* Effect.sleep(10)
  }).pipe(Effect.timeoutOrElse({ duration: waitMs, orElse: () => Effect.sync(stuck) }))
})

/**
 * Ends the process with `code`, as `xrio mcp`'s end does when standard
 * output still holds a write past its wait: Node never closes its own
 * standard output, and a write it holds keeps the process alive.
 */
const exitWith = (code: number) => () => process.exit(code)

/** The code `xrio mcp` exits with once the relay has ended as `exit` says: 130 on a signal, else 0. */
export const endCodeOf = (exit: Exit.Exit<unknown, unknown>) => Exit.hasInterrupts(exit) ? 130 : 0

/**
 * `xrio mcp`'s end of standard output, once the relay has ended as `exit`
 * says: up to `waitMs`, 2 s, for its writes still pending, then the process
 * ended with `endCodeOf(exit)` if some still are.
 */
export const endOutput = (exit: Exit.Exit<unknown, unknown>, waitMs: number = outputWaitMs) =>
  settleOutput(process.stdout, waitMs, exitWith(endCodeOf(exit)))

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
 * `xrio mcp`: the MCP server over stdio, for an agent's client that starts
 * it as a command. It finds the Engine on the state directory the settings
 * name, or starts one in the background (`Finder.findOrStart`): one it
 * starts is on loopback with the key file's key, and takes none of the
 * caller's server mode settings; it is given the settings `xrio mcp` read,
 * its flags' and the config file `--config` names, in its variables
 * (`Settings.engineVariables`, `FindOptions.variables`), as any client gives
 * an Engine it starts. One it finds already runs with its own. It relays each
 * message the client writes to standard input to the Engine's `/mcp`, and
 * each JSON-RPC message of the answer to standard output, which carries
 * nothing else (`McpRelay`); its own lines and logs go to standard error.
 *
 * At the end of standard input, once every line before it has been handed
 * on, it ends the session and exits 0, and leaves the Engine running; it ends
 * the same way once standard output cannot be written. Either way it waits
 * up to 2 s for standard output's writes still pending (`settleOutput`). On
 * SIGINT or SIGTERM it ends the session too, and exits 130, as
 * Effect's runtime ends a program a signal interrupts. With no Engine found
 * or started within the finder's wait, or a state directory, key file or
 * Engine's record it cannot use, it exits with `engineUnavailable`, 3.
 */
export const mcpCommand = Command.make("mcp", mcpFlags, (input) =>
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
    const runInBackground = Effect.runForkWith(yield* Effect.context<Stdio.Stdio>())
    const onStart = (pid: number) =>
      void runInBackground(Effect.ignore(warn(EngineLines.startedInBackground(stateDirectory, pid))))
    const connect = Finder.findOrStart(stateDirectory, { variables, onStart }).pipe(
      Effect.provideContext(services),
      Effect.map(exchangeWith),
      Effect.mapError((problem) => new McpRelay.EngineGone({ reason: notFoundLine(problem), mayHaveArrived: false }))
    )
    const write = yield* makeLineWriter()
    const relay = yield* McpRelay.make({ connect, write }).pipe(
      Effect.catchTag("EngineGone", (gone) => endWith(gone.reason, engineUnavailable))
    )
    // Standard output that cannot be written ends the relay as the end of standard input does.
    // Standard output still held past the end's waits ends the process with the code it would have: 130 on a
    // signal, else 0.
    return yield* Effect.raceFirst(readInput(relay), Effect.ignore(relay.closed)).pipe(
      Effect.onExit((exit) =>
        Effect.andThen(
          relay.end,
          endOutput(exit)
        )
      )
    )
  }).pipe(Effect.scoped)).pipe(
    Command.withDescription(
      "Serve the MCP server over stdio, relayed to the Engine, which it finds or starts, an Engine it starts given "
        + "these settings"
    )
  )
