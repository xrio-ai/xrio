// SPDX-License-Identifier: AGPL-3.0-only
import { Console, Effect, Logger, Option, References, Schema, Stdio } from "effect"
import { type CliError, Command } from "effect/cli"
import { createRequire } from "node:module"
import { browserCommand } from "./BrowserCommand.ts"
import { configCommand } from "./ConfigCommand.ts"
import { Exit, usageError } from "./ExitCode.ts"
import { fetchCommand } from "./FetchCommand.ts"
import { jsonLogger, withFormatCharactersEscaped } from "./Output.ts"
import { serveCommand } from "./ServeCommand.ts"

// The package's own version, which releases set.
const packageJson: unknown = createRequire(import.meta.url)("../package.json")
const version = Schema.decodeUnknownOption(Schema.Struct({ version: Schema.String }))(packageJson).pipe(
  Option.match({ onNone: () => "unknown", onSome: (found) => found.version })
)

/** The `xrio` command and its subcommands. */
const xrio = Command.make("xrio").pipe(
  Command.withDescription("Xrio: fetch pages through a coherent, current browser"),
  Command.withSubcommands([fetchCommand, serveCommand, configCommand, browserCommand])
)

// Flags whose answer is the output asked for, which goes to standard output.
const asksForOutput = (args: ReadonlyArray<string>) =>
  args.some((arg) =>
    ["--help", "-h", "--version", "-v", "--completions"].includes(arg) || arg.startsWith("--completions=")
  )

/** `write` with each text it is given written by `escape` first. */
const escapingWith =
  (escape: (text: string) => string) =>
  (write: (...items: ReadonlyArray<unknown>) => void) =>
  (...items: ReadonlyArray<unknown>) => write(...items.map((item) => typeof item === "string" ? escape(item) : item))

/**
 * Runs the command line, so that standard output carries only what was asked
 * for. Log lines go to standard error as JSON, warnings and worse unless
 * `--log-level` says otherwise. What is written through the console, such as
 * the help shown for a command line that cannot be read, goes to standard
 * error too, unless the command line asks for help, the version or shell
 * completions. A command line that cannot be read exits with the code of an
 * invalid request. What the console writes, such as the parser's help and
 * its errors, which quote an argument as given, has Unicode's format
 * characters escaped, and nothing else, so that the parser's colours and
 * line breaks stay and a shell completion script keeps its backslashes
 * (`withFormatCharactersEscaped`). The parser renders an argument before
 * `xrio` sees it, so a character and the text of its escape can show alike
 * there. The log's lines are written as JSON that reads back the same
 * (`jsonLogger`).
 */
const running = <A, R>(args: ReadonlyArray<string>, program: Effect.Effect<A, Exit | CliError.CliError, R>) =>
  Effect.gen(function*() {
    const console = yield* Console.Console
    const escaping = escapingWith(withFormatCharactersEscaped)
    // The same console, with the format characters of what it writes escaped; and, unless the command line asks for
    // output, writing what it would log to standard error.
    const asked = asksForOutput(args)
    const escapedConsole = new Proxy(console, {
      get: (target, key, receiver) =>
        key === "log" || key === "info"
          ? escaping(asked ? target.log.bind(target) : target.error.bind(target))
          : key === "error" || key === "warn"
          ? escaping(target[key].bind(target))
          : Reflect.get(target, key, receiver)
    })
    // The log's lines, JSON, go to the console with what JSON leaves raw escaped, so that they read back the same.
    const logger = jsonLogger((line) => console.error(line))
    return yield* program.pipe(
      Effect.catchTag(
        "ShowHelp",
        (help) => help.errors.length === 0 ? Effect.void : Effect.fail(new Exit({ code: usageError }))
      ),
      Effect.provideService(Console.Console, escapedConsole),
      Effect.provide(Logger.layer([logger]))
    )
  }).pipe(Effect.provideService(References.MinimumLogLevel, "Warn"))

/** Runs `xrio` with the command line it was started with. */
export const run = Effect.flatMap(Stdio.Stdio, (stdio) => stdio.args).pipe(
  Effect.flatMap((args) => running(args, Command.run(xrio, { version })))
)

/** Runs `xrio` with `args`, the command line without the program's name, as tests do. */
export const runWith = (args: ReadonlyArray<string>) => running(args, Command.runWith(xrio, { version })(args))
