// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { fileURLToPath } from "node:url"

/**
 * Starts this Node on the test program at `script`, a module's
 * `import.meta.url`, with `args`, and gives the lines it prints, as it
 * prints them, and its handle.
 */
export const startProgram = Effect.fn("TestProcess.startProgram")(function*(
  script: string,
  args: ReadonlyArray<string>
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [fileURLToPath(script), ...args]))
  return { handle, lines: handle.stdout.pipe(Stream.decodeText(), Stream.splitLines) }
})

/** A log line a test program writes to stderr as JSON, as `Logger.formatJson` writes it. */
export const LogLine = Schema.Struct({
  message: Schema.String,
  level: Schema.String,
  annotations: Schema.Record(Schema.String, Schema.Unknown)
})

const decodeLogLine = Schema.decodeUnknownEffect(Schema.fromJsonString(LogLine))

/**
 * The log lines in a program's stderr, each of its lines that `keep` keeps,
 * by default every one that is not empty, read as JSON, so that a line that
 * is not one fails.
 */
export const logLines = (stderr: string, keep: (line: string) => boolean = (line) => line !== "") =>
  Effect.forEach(stderr.split("\n").filter(keep), (line) => decodeLogLine(line))

/** This process's `PATH`, all that a program `runToEnd` starts needs of its environment. */
export const pathOnly: Readonly<Record<string, string>> = { PATH: process.env["PATH"] ?? "" }

const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

/**
 * Runs `command` with `args`, with `environment` alone and nothing on its
 * stdin, until it ends, and gives what it printed on stdout, trimmed, and on
 * stderr, and its exit code.
 */
export const runToEnd = Effect.fn("TestProcess.runToEnd")(function*(
  command: string,
  args: ReadonlyArray<string>,
  environment: Readonly<Record<string, string>>
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(
    ChildProcess.make(command, args, { env: environment, extendEnv: false, stdin: "ignore" })
  )
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [text(handle.stdout), text(handle.stderr), handle.exitCode],
    { concurrency: 3 }
  )
  return { stdout: stdout.trim(), stderr, exitCode }
}, Effect.scoped)
