// SPDX-License-Identifier: AGPL-3.0-only
import { Console, Effect, Logger, Option, References, Schema, Stdio } from "effect"
import { type CliError, Command } from "effect/cli"
import { createRequire } from "node:module"
import { configCommand } from "./ConfigCommand.ts"
import { Exit, usageError } from "./ExitCode.ts"
import { fetchCommand } from "./FetchCommand.ts"
import { serveCommand } from "./ServeCommand.ts"

// The package's own version, which releases set.
const packageJson: unknown = createRequire(import.meta.url)("../package.json")
const version = Schema.decodeUnknownOption(Schema.Struct({ version: Schema.String }))(packageJson).pipe(
  Option.match({ onNone: () => "unknown", onSome: (found) => found.version })
)

/** The `xrio` command and its subcommands. */
const xrio = Command.make("xrio").pipe(
  Command.withDescription("Xrio: fetch pages through a coherent, current browser"),
  Command.withSubcommands([fetchCommand, serveCommand, configCommand])
)

// Flags whose answer is the output asked for, which goes to standard output.
const asksForOutput = (args: ReadonlyArray<string>) =>
  args.some((arg) =>
    ["--help", "-h", "--version", "-v", "--completions"].includes(arg) || arg.startsWith("--completions=")
  )

/**
 * Runs the command line, so that standard output carries only what was asked
 * for. Log lines go to standard error as JSON, warnings and worse unless
 * `--log-level` says otherwise. What is written through the console, such as
 * the help shown for a command line that cannot be read, goes to standard
 * error too, unless the command line asks for help, the version or shell
 * completions. A command line that cannot be read exits with the code of an
 * invalid request.
 */
const running = <A, R>(args: ReadonlyArray<string>, program: Effect.Effect<A, Exit | CliError.CliError, R>) =>
  Effect.gen(function*() {
    const console = yield* Console.Console
    // The same console, writing what it would log to standard error.
    const toStandardError = new Proxy(console, {
      get: (target, key, receiver) =>
        key === "log" || key === "info" ? target.error.bind(target) : Reflect.get(target, key, receiver)
    })
    return yield* program.pipe(
      Effect.catchTag(
        "ShowHelp",
        (help) => help.errors.length === 0 ? Effect.void : Effect.fail(new Exit({ code: usageError }))
      ),
      asksForOutput(args) ? (effect) => effect : Effect.provideService(Console.Console, toStandardError)
    )
  }).pipe(
    Effect.provide(Logger.layer([Logger.withConsoleError(Logger.formatJson)])),
    Effect.provideService(References.MinimumLogLevel, "Warn")
  )

/** Runs `xrio` with the command line it was started with. */
export const run = Effect.flatMap(Stdio.Stdio, (stdio) => stdio.args).pipe(
  Effect.flatMap((args) => running(args, Command.run(xrio, { version })))
)

/** Runs `xrio` with `args`, the command line without the program's name, as tests do. */
export const runWith = (args: ReadonlyArray<string>) => running(args, Command.runWith(xrio, { version })(args))
