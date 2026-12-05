// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

/** A command a leak test reads the machine with did not run as it should. */
export class CommandError extends Schema.TaggedError<CommandError>()("CommandError", {
  message: Schema.String
}) {}

/** Runs `command` with `args`, its input closed, and gives what it printed and its exit code, whatever that is. */
const run = Effect.fn("Command.run")(function*(command: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(ChildProcess.make(command, args, { stdin: "ignore" }))
  const [stdout, stderr, exitCode] = yield* Effect.all([
    handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
    handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
    handle.exitCode
  ], { concurrency: "unbounded" })
  return { stdout, stderr, exitCode: Number(exitCode) }
}, Effect.scoped)

/**
 * Runs `command` as `run` does, and gives what it printed to its output and
 * to its error output, and its exit code, failing unless it exited with one
 * of `accepted`.
 */
export const outcome = Effect.fn("Command.outcome")(
  function*(command: string, args: ReadonlyArray<string>, accepted: ReadonlyArray<number>) {
    const result = yield* run(command, args)
    if (!accepted.includes(result.exitCode)) {
      return yield* new CommandError({
        message: `${command} ${args.join(" ")} exited with ${result.exitCode}: ${result.stderr.trim()}`
      })
    }
    return result
  }
)

/** Runs `command` as `run` does, and gives what it printed, failing unless it exited with one of `accepted`, 0 by default. */
export const output = Effect.fn("Command.output")(
  function*(command: string, args: ReadonlyArray<string>, accepted: ReadonlyArray<number> = [0]) {
    const result = yield* run(command, args)
    if (!accepted.includes(result.exitCode)) {
      return yield* new CommandError({
        message: `${command} ${args.join(" ")} exited with ${result.exitCode}: ${result.stderr.trim()}`
      })
    }
    return result.stdout
  }
)
