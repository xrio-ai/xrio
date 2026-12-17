// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Cause, Console, Context, Effect, Logger, Option, References, Stdio, Struct, Terminal } from "effect"
import { CliError, CliOutput, Command } from "effect/cli"
import { format } from "node:util"
import { ruleFlagNames } from "./DiscoveryFlags.ts"
import { EngineConnection } from "./EngineConnection.ts"
import { Exit, exitCodes, usageError } from "./ExitCode.ts"
import { checkNodeRelease } from "./NodeRelease.ts"
import {
  ArgumentsCut,
  argumentsCut,
  cleanedJsonLine,
  CommandLine,
  jsonLogger,
  valueCut,
  withFormatCharactersEscaped
} from "./Output.ts"
import * as RunningEngine from "./RunningEngine.ts"
import { version } from "./Version.ts"

/**
 * `xrio`'s subcommands, in the order its help lists them, each by its name
 * and loaded from its own module only when it is needed
 * (`subcommandsFor`), so that a command line that runs one command loads
 * that command and the modules it imports, and no other command's but those:
 * `xrio batch` and `xrio crawl` load the job command's module too, and
 * `xrio serve` the fetch command's.
 */
const subcommands = {
  fetch: () => import("./FetchCommand.ts").then((module) => module.fetchCommand),
  search: () => import("./SearchCommand.ts").then((module) => module.searchCommand),
  map: () => import("./MapCommand.ts").then((module) => module.mapCommand),
  batch: () => import("./BatchCommand.ts").then((module) => module.batchCommand),
  crawl: () => import("./CrawlCommand.ts").then((module) => module.crawlCommand),
  job: () => import("./JobCommand.ts").then((module) => module.jobCommand),
  playbook: () => import("./PlaybookCommand.ts").then((module) => module.playbookCommand),
  serve: () => import("./ServeCommand.ts").then((module) => module.serveCommand),
  status: () => import("./EngineCommands.ts").then((module) => module.statusCommand),
  stop: () => import("./EngineCommands.ts").then((module) => module.stopCommand),
  mcp: () => import("./McpCommand.ts").then((module) => module.mcpCommand),
  config: () => import("./ConfigCommand.ts").then((module) => module.configCommand),
  browser: () => import("./BrowserCommand.ts").then((module) => module.browserCommand),
  key: () => import("./KeyCommand.ts").then((module) => module.keyCommand),
  skill: () => import("./SkillCommand.ts").then((module) => module.skillCommand),
  update: () => import("./UpdateCommand.ts").then((module) => module.updateCommand)
}

type SubcommandName = keyof typeof subcommands

type Subcommand = Awaited<ReturnType<(typeof subcommands)[SubcommandName]>>

/** The names of `xrio`'s subcommands, in the order its help lists them. */
const subcommandNames: ReadonlyArray<SubcommandName> = Struct.keys(subcommands)

/** Whether `word` names one of `xrio`'s subcommands. */
const isSubcommandName = (word: string | undefined): word is SubcommandName =>
  word !== undefined && Object.hasOwn(subcommands, word)

/**
 * The subcommand `name`, loaded from its module, as Effect's named
 * operation `Cli.loadCommand`, whose span a tracer in place as it runs sees,
 * as a test's does. The collector `xrio`'s settings name does not receive
 * it: a command installs that tracer as it runs, once it has been loaded.
 */
const loadCommand = Effect.fn("Cli.loadCommand")(function*(name: SubcommandName) {
  return yield* Effect.promise((): Promise<Subcommand> => subcommands[name]())
})

/** The `xrio` command with `names`' subcommands, each loaded from its module. */
const xrioWith = (names: ReadonlyArray<SubcommandName>) =>
  Effect.forEach(names, loadCommand, { concurrency: "unbounded" }).pipe(
    Effect.map((loaded) =>
      Command.make("xrio").pipe(
        Command.withDescription("Xrio: fetch pages through a coherent, current browser"),
        Command.withSubcommands(loaded)
      )
    )
  )

/** The `xrio` command and all its subcommands, which the skill file describes. */
export const xrio = xrioWith(subcommandNames)

/**
 * Whether standard output is a terminal, where the wizard's prompts draw
 * what a person types; the process's own by default.
 */
export const StdoutIsTerminal = Context.Reference<boolean>("xrio/xrio/StdoutIsTerminal", {
  // A stream that is no terminal has no `isTTY` at all, though its type says it is a boolean.
  defaultValue: () => "isTTY" in process.stdout && process.stdout.isTTY
})

/** Effect's own flags that act in place of a command, in the order it looks for them, by the names it reads. */
const actions = [
  { action: "help", names: ["help", "no-help", "h"] },
  { action: "version", names: ["version", "no-version", "v"] },
  { action: "wizard", names: ["wizard", "no-wizard"] },
  { action: "completions", names: ["completions"] }
] as const

/** The arguments Effect's lexer reads as flags and their values: those before `--`, which ends the flags. */
const beforeOperands = (args: ReadonlyArray<string>) => {
  const end = args.indexOf("--")
  return end === -1 ? args : args.slice(0, end)
}

/**
 * The names of the flags `args` gives, as Effect's lexer reads them: none
 * after `--` ({@link beforeOperands}); `--name` or `--name=value` as
 * `name`; and each letter of a short cluster such as `-hv`, to its `=`.
 */
const flagNames = (args: ReadonlyArray<string>) =>
  beforeOperands(args).flatMap((arg) => {
    if (arg.startsWith("--")) return [arg.slice(2).split("=")[0] ?? ""]
    if (arg.startsWith("-") && arg.length > 1) return Array.from(arg.slice(1).split("=")[0] ?? "")
    return []
  })

/**
 * Whether the command line asks for an output that goes to standard output:
 * help, the version, or a completion script. Effect runs the first of its
 * own flags given, whatever value it reads for it, `false` included, so that
 * `--no-wizard` starts the wizard too, and refuses a value it cannot read as
 * that flag's; in the order help, version, wizard, completions: with the
 * wizard given, `--completions` writes no script, and the wizard's command
 * blocks go where they go without such a flag, to standard error, cleaned.
 * Effect 4.1.4's parser reads no flag's name as another flag's value, so
 * this reading and Effect's agree; should a later parser read one so, what
 * is typed at the wizard's prompts still goes to standard error, whatever
 * this says ({@link running}).
 */
const asksForOutput = (args: ReadonlyArray<string>) => {
  const first = firstAction(args)
  return first !== undefined && first !== "wizard"
}

/** Which of Effect's own flags that act in place of a command `args` give acts, the first of them in its order. */
const firstAction = (args: ReadonlyArray<string>) => {
  const given = new Set(flagNames(args))
  return actions.find(({ names }) => names.some((name) => given.has(name)))?.action
}

/**
 * The words Effect 4.1.4's parser takes as a Boolean flag's value when one
 * follows the flag: its schemas `TrueLiterals` and `FalseLiterals`, which
 * it marks internal and leaves out of its type declarations.
 */
const booleanWords: ReadonlySet<string> = new Set(["true", "yes", "on", "1", "y", "false", "no", "off", "0", "n"])

/**
 * The names of Effect's own Boolean flags, help, the version and the wizard,
 * and their negations, which take the next argument as their value only when
 * it is a Boolean word ({@link booleanWords}).
 */
const booleanFlagNames: ReadonlySet<string> = new Set(
  actions.flatMap(({ action, names }) => action === "completions" ? [] : names)
)

/**
 * The names of Effect's own flags that take the next argument as their
 * value, whatever word it is: `--completions` and `--log-level`.
 */
const wordFlagNames: ReadonlySet<string> = new Set(["completions", "log-level"])

/**
 * Whether Effect's lexer reads `arg` as a word rather than a flag: one that
 * does not start with `-`; a lone `-`; a negative number, as `-3`; or one
 * that starts with `--=`, which names no flag.
 */
const isWord = (arg: string) =>
  !arg.startsWith("-") || arg === "-" || /^-(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u.test(arg) || arg.startsWith("--=")

/**
 * The name of the flag of `arg` that could take the next argument as its
 * value, as Effect's lexer reads it: a long flag's name, `--name`, or a
 * short cluster's last letter, `-hv`'s `v`; none when `arg` gives its value
 * after `=`.
 */
const flagTakingNext = (arg: string) =>
  arg.includes("=") ? undefined : arg.startsWith("--") ? arg.slice(2) : Array.from(arg.slice(1)).at(-1)

/**
 * The name of the subcommand Effect 4.1.4's parser selects for `args`, or
 * none: the first word before `--` that is no value of Effect's own flags,
 * when it names one of `xrio`'s subcommands. `xrio` itself takes no flag of
 * its own, so the parser reads each other flag before that word as unknown
 * and takes no value for it; and it reads the next word as the value of
 * `--completions` and `--log-level` ({@link wordFlagNames}), and of a
 * Boolean of its own when that word is a Boolean's ({@link booleanFlagNames}),
 * so that `xrio --log-level fetch map` selects `xrio map`.
 */
const selectedSubcommand = (args: ReadonlyArray<string>) => {
  const flags = beforeOperands(args)
  for (let index = 0; index < flags.length; index++) {
    const arg = flags[index] ?? ""
    if (isWord(arg)) return isSubcommandName(arg) ? arg : undefined
    const name = flagTakingNext(arg)
    const next = flags[index + 1]
    if (
      name !== undefined && next !== undefined && isWord(next)
      && (wordFlagNames.has(name) || (booleanFlagNames.has(name) && booleanWords.has(next)))
    ) {
      index++
    }
  }
  return undefined
}

/**
 * Whether `args` give `--wizard` a value, as Effect's parser reads one:
 * after `=`, or as the next argument when that is a word it takes as a
 * Boolean's ({@link booleanWords}); none after `--` ({@link beforeOperands}).
 * Effect starts the wizard for any Boolean word, `false` included, and the
 * wizard replays one given as an argument of its own as one of the
 * command's operands, as a URL to fetch or a word of a query; any other
 * value after `=` it refuses itself, quoting it. `xrio` refuses each with
 * one message, which quotes nothing.
 */
export const givesWizardValue = (args: ReadonlyArray<string>) => {
  const flags = beforeOperands(args)
  return flags.some((arg, index) =>
    arg.startsWith("--wizard=") || (arg === "--wizard" && booleanWords.has(flags[index + 1] ?? ""))
  )
}

/**
 * Refuses a command line before the parser reads it, with `message`, which
 * quotes none of it, as the parser refuses one.
 */
const refuseUnread = Effect.fn("xrio.refuseUnread")(function*(message: string) {
  const formatter = yield* CliOutput.Formatter
  yield* Console.error(formatter.formatErrors([new CliError.ValidationError({ message })]))
  return yield* new Exit({ code: usageError })
})

/**
 * `write` given, for what it is given, the text the console would write,
 * formatted as it formats it (`util.format`), an error or a format string
 * with its arguments included, and then written by `rewrite`, which escapes
 * it, and on standard error cuts and cleans it first: so that a cut reads
 * the whole text the console writes, not each of its parts.
 */
const writingWith =
  (rewrite: (text: string) => string) => (write: (text: string) => void) => (...items: ReadonlyArray<unknown>) =>
    write(rewrite(format(...items)))

/**
 * Runs the command line, so that standard output carries only what was asked
 * for, once the Node release it runs on is found in the range its package
 * declares, or is let through by `XRIO_SKIP_NODE_CHECK` (`checkNodeRelease`),
 * before the command line is read: otherwise `xrio` ends there, whatever the
 * command, with the reason on standard error. Log lines go to standard
 * error as JSON, warnings and worse unless `--log-level` says otherwise.
 * What is written through the console, such as the help shown for a command
 * line that cannot be read, goes to standard error too, unless the command
 * line asks for help, the version or shell completions. A command line that
 * cannot be read exits with the code of an
 * invalid request, and so does one that gives `--wizard` a value
 * ({@link givesWizardValue}), or that starts the wizard for `xrio search`,
 * `xrio map` or `xrio crawl` with any other word than the command's name
 * ({@link wizardWithOtherWords}), each refused before the parser reads it,
 * quoting none of it. What the console
 * writes, such as the parser's help and its errors, has Unicode's format
 * characters escaped, so that the parser's colors and line breaks stay and a
 * shell completion script keeps its backslashes
 * (`withFormatCharactersEscaped`). The parser renders an argument before
 * `xrio` sees it, so a character and the text of its escape can show alike
 * there. The log's lines are written as JSON that reads back the same
 * (`jsonLogger`).
 *
 * What is written to standard error, and the log, is cut of a URL's query,
 * fragment and user info, within the limits of the telemetry's step and of
 * the cut of a caller's value (`valueCut`):
 * - each value a refusal of the parser's quotes is cut before the parser
 *   formats it ({@link presenterCutting});
 * - each log line and each text the console writes there has the command
 *   line's arguments cut from it (`argumentsCut`, which `ArgumentsCut` gives
 *   every other text `xrio` writes of its own), and is then cleaned, a log
 *   line string by string so that it stays JSON (`cleanedJsonLine`).
 *
 * What goes to standard output, help, the version and completions, is
 * written whole, its format characters escaped as before, so that a
 * completion script is written as it is: none of them quotes an argument,
 * and a cut of the arguments there could rewrite a script's text that an
 * operand matches. The wizard's command blocks go to standard error,
 * cleaned, with `--completions` given too ({@link asksForOutput}); the
 * arguments' cut finds an argument there quoted for a shell too. Once
 * anything reads the terminal, which only the wizard's prompts do, the
 * console's `log` and `info` go to standard error, cleaned, whatever the
 * command line asked, so that what is typed there never reaches standard
 * output. What a person types at a prompt is drawn as typed, on that
 * person's own terminal, but at the prompt of a redacted value, as `xrio
 * map`'s and `xrio crawl`'s URL and rules and `xrio search`'s query, where each character is
 * drawn masked; and the prompts draw nothing when standard output is not a
 * terminal ({@link StdoutIsTerminal}).
 *
 * A failure of no command's own, such as a defect, is logged, cleaned, and
 * exits with the code of an internal failure.
 */
export const running = <A, R>(args: ReadonlyArray<string>, program: Effect.Effect<A, Exit | CliError.CliError, R>) =>
  Effect.gen(function*() {
    const console = yield* Console.Console
    // Built once for the command line: each text cleaned, a log line string by string.
    const cut = argumentsCut(args)
    const cleaned = (text: string) => cleanedJsonLine(text, cut)
    // A text escaped, as standard output was before; or cleaned, the command line's arguments first, and escaped.
    const escaping = writingWith(withFormatCharactersEscaped)
    const cleaning = writingWith((text) => withFormatCharactersEscaped(cleaned(text)))
    const asked = asksForOutput(args)
    // Set once anything reads the terminal: the wizard's prompts, whose answers its command blocks then quote.
    let prompted = false
    const terminal = yield* Effect.serviceOption(Terminal.Terminal)
    // The prompts draw on standard output, what is typed among it: only where that is a terminal, and on no
    // file or pipe it is sent to, which a partly typed URL could reach before its secrets can be read as such.
    const onTerminal = yield* StdoutIsTerminal
    const prompting = Option.map(terminal, (inner) =>
      Terminal.make({
        ...inner,
        display: (text) => onTerminal ? inner.display(text) : Effect.void,
        readInput: Effect.suspend(() => {
          prompted = true
          return inner.readInput
        }),
        readLine: Effect.suspend(() => {
          prompted = true
          return inner.readLine
        })
      }))
    // Where the console's `log` and `info` write: standard output, escaped and otherwise whole, when the command
    // line asks for output and nothing has read the terminal yet; and otherwise standard error, cleaned.
    const logWriter = (target: Console.Console) =>
      asked && !prompted ? escaping(target.log.bind(target)) : cleaning(target.error.bind(target))
    // The same console, with the format characters of what it writes escaped, what goes to standard error cleaned,
    // and its `log` and `info` where `logWriter` sends them.
    const cleaningConsole = new Proxy(console, {
      get: (target, key, receiver) =>
        key === "log" || key === "info"
          ? logWriter(target)
          : key === "error" || key === "warn"
          ? cleaning(target[key].bind(target))
          : Reflect.get(target, key, receiver)
    })
    // The log's lines, JSON, go to the console cleaned, and with what JSON leaves raw escaped, so that they read
    // back the same.
    const logger = jsonLogger((line) => console.error(line), cleaned)
    // Refused before the parser reads it, under the same console and log as the parser's own refusals.
    const read: Effect.Effect<A, Exit | CliError.CliError, R> = givesWizardValue(args)
      ? refuseUnread("--wizard takes no value: give --wizard by itself")
      : wizardWithOtherWords(args)
      ? refuseUnread(
        `--wizard with ${
          [...withholdingNames].map((name) => `xrio ${name}`).join(" or ")
        } takes no other word than the command's name, since its previews could show one as given: give each value at its prompts`
      )
      : program
    // Before the command line is read, so that no command, help and the version included, runs on a release whose
    // JSON.parse can give wrong data: one rule for every command, with one way past it, rather than a list to keep.
    return yield* checkNodeRelease().pipe(
      Effect.andThen(read),
      Effect.catchTag(
        "ShowHelp",
        (help) => help.errors.length === 0 ? Effect.void : Effect.fail(new Exit({ code: usageError }))
      ),
      // A failure of no command's own, such as a defect, is logged here, cleaned, rather than by the runtime,
      // which would write it as it is; and ends `xrio` as an internal failure.
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) || Option.isSome(Option.filter(Cause.findErrorOption(cause), isExit))
          ? Effect.failCause(cause)
          : Effect.andThen(Effect.logError("xrio failed", cause), Effect.fail(new Exit({ code: exitCodes.internal })))
      ),
      Effect.provideService(Console.Console, cleaningConsole),
      Option.isSome(prompting) ? Effect.provideService(Terminal.Terminal, prompting.value) : (effect) => effect,
      Effect.provideService(ArgumentsCut, cut),
      Effect.provideService(CommandLine, args),
      Effect.provideService(CliOutput.Presenter, presenterCutting(cut, withholds(args))),
      Effect.provide(Logger.layer([logger]))
    )
  }).pipe(Effect.provideService(References.MinimumLogLevel, "Warn"))

/**
 * What a refusal of the parser's writes in place of a value of a command
 * line that withholds its values ({@link withholds}).
 */
const withheld = "(not shown)"

/**
 * The commands whose values the parser's refusals withhold, by their own
 * names: `xrio search`, any of whose words can be a word of the query, as
 * one that starts with `-` and is read as an unknown flag, or one read as a
 * flag's value; and `xrio map` and `xrio crawl`, whose include and exclude
 * rules and URL are the caller's own, and which a rule given where the
 * parser takes no value, as a second operand, would quote.
 */
const withholdingNames: ReadonlySet<string> = new Set<SubcommandName>(["search", "map", "crawl"])

/**
 * Whether the parser's refusals of `args` withhold its values: whenever any
 * word of it is the name of a command whose values are withheld, after a
 * `--` too, whatever command the parser resolved, so that a word it cannot
 * place before that name, as a rule given before `map`, with or without a
 * `--` between them, or a query's word before `search`, which it takes for
 * an unknown subcommand of `xrio`, is not quoted either. A command line of
 * another command that holds such a word, as a page named `map`, has its
 * refusals withheld too, which quotes less and loses nothing else. The
 * refusals of a command line that names one of the rule flags of `xrio map`
 * and `xrio crawl` (`ruleFlagNames`), which no other command takes, are
 * withheld too, so that a rule given with a mistyped command's name, as
 * `xrio --include <rule> mapp`, which the parser takes for an unknown
 * subcommand of `xrio`'s, is not quoted either.
 */
const withholds = (args: ReadonlyArray<string>) =>
  args.some((arg) =>
    withholdingNames.has(arg) || (arg.startsWith("--") && ruleFlagNames.has(arg.slice(2).split("=")[0] ?? ""))
  )

/**
 * Whether `args` start the wizard for a command whose values are withheld,
 * the wizard being the first of Effect's own actions they give
 * ({@link firstAction}), so that help and the version still come first, and
 * the command being the one the parser selects ({@link selectedSubcommand}),
 * so that `map` given to another command, as `xrio fetch --wizard map`, or
 * as a value of Effect's own flags, as `xrio --log-level map fetch --wizard`,
 * leaves that command's wizard as it was; with any word other than that
 * name and the wizard's own flag, before the name or after it. The wizard's
 * previews of the command line repeat the words before the command's name
 * as given, and the values of Effect's own flags after it, as
 * `--log-level`'s, before they are checked, so a rule or a query's word
 * given in any of those places would be shown; every value the command
 * takes, the wizard asks for at its prompts.
 */
const wizardWithOtherWords = (args: ReadonlyArray<string>) => {
  const command = selectedSubcommand(args)
  return firstAction(args) === "wizard" && command !== undefined && withholdingNames.has(command)
    && args.some((arg) => arg !== command && arg !== "--wizard" && arg !== "--no-wizard")
}

/**
 * Effect's own presenter, with each value an error of a command line that
 * cannot be read quotes cut at its source ({@link valuesCut}), or, for a
 * command line whose values are withheld ({@link withholds}), left out
 * ({@link withheld}), before the parser formats it, since it escapes some
 * characters as it does, which a cut of the text it writes could then not
 * match.
 */
const presenterCutting = (cut: (text: string) => string, withholding: boolean): CliOutput.Presenter => ({
  present: (event) =>
    CliOutput.defaultPresenter.present(
      event._tag === "InvalidInvocation"
        ? {
          ...event,
          errors: event.errors.map((error) =>
            valuesCut(error, cut, withholding ? event.commandPath.join(" ") : undefined)
          )
        }
        : event
    )
})

/**
 * `error`, a parser's error, built again by its own class with each value
 * it quotes from the command line cut (`valueCut`): a refused value, an
 * unknown flag or subcommand, an argument it did not expect; a refused
 * value's hint, which can quote the argument whole, with `cut`, the command
 * line's arguments' cut; and a validation's message cleaned as a text, after
 * `cut`. An error that quotes no value, such as a missing flag, is left as
 * it is. With `withholding`, the path of the command the parser resolved,
 * for a command line whose values are withheld, a refused value, an unknown
 * flag or subcommand and an argument it did not expect are written as
 * {@link withheld}; a refused value's hint, which can quote the value in a
 * form of its own, as JSON's, is replaced by one that quotes nothing and
 * names that command's help; and an unknown flag or subcommand gets no
 * suggestion, since the parser picks one by its likeness to the text.
 */
const valuesCut = (
  error: CliError.NonShowHelpErrors,
  cut: (text: string) => string,
  withholding: string | undefined
): CliError.NonShowHelpErrors => {
  const shown = (value: string) => withholding === undefined ? valueCut(value) : withheld
  switch (error._tag) {
    case "InvalidValue":
      return new CliError.InvalidValue({
        option: error.option,
        // A flag given no value says so, with nothing to leave out.
        value: error.value === "" ? "" : shown(error.value),
        // Effect's hint can quote the argument whole, as for a value given to a negated flag, `--no-json=…`, or the
        // value as JSON writes it, as a number's check does; a withholding command's gives none of the text it was given.
        expected: withholding !== undefined && error.value !== ""
          ? `what ${withholding} --help gives for ${
            error.kind === "argument" ? `<${error.option}>` : `--${error.option}`
          }`
          : cut(error.expected),
        kind: error.kind
      })
    case "UnrecognizedOption":
      return new CliError.UnrecognizedOption({
        option: shown(error.option),
        command: error.command,
        suggestions: withholding === undefined ? error.suggestions : []
      })
    case "UnexpectedArgument":
      return new CliError.UnexpectedArgument({ arguments: error.arguments.map(shown) })
    case "UnknownSubcommand":
      return new CliError.UnknownSubcommand({
        subcommand: shown(error.subcommand),
        parent: error.parent,
        suggestions: withholding === undefined ? error.suggestions : []
      })
    case "ValidationError":
      return new CliError.ValidationError({ message: cleanedJsonLine(error.message, cut) })
    default:
      return error
  }
}

/** Whether `error` is the `Exit` a command ends with. */
const isExit = (error: unknown): error is Exit => error instanceof Exit

/**
 * The names of the subcommands `xrio` loads to run `args`: the one their
 * first word names alone, when they ask for none of Effect's own actions,
 * help, the version, the wizard or completions, whose output reads the
 * whole command tree; otherwise every one. Effect's parser takes a first
 * word that names a subcommand as that subcommand, with nothing of `xrio`'s
 * own before it to read, so that, given that one alone, it reads the rest of
 * the command line as it would given all of them.
 */
export const subcommandsFor = (args: ReadonlyArray<string>): ReadonlyArray<SubcommandName> => {
  const first = args[0]
  return isSubcommandName(first) && firstAction(args) === undefined ? [first] : subcommandNames
}

/**
 * Runs `args` with `names`' subcommands, by default those they need
 * (`subcommandsFor`), as `xrio` runs every command line.
 */
const runCommandLine = (args: ReadonlyArray<string>, names = subcommandsFor(args)) =>
  running(args, Effect.flatMap(xrioWith(names), (command) => Command.runWith(command, { version })(args)))

/**
 * Runs `xrio` with the command line it was started with: for `xrio mcp`, by
 * its first word, within the standard streams the command writes
 * (`McpCommand.withStandardStreams`), given before the command line is
 * read, so that on Windows a refusal of the command line, which can be long
 * as it quotes what was given, cannot hold the process on standard error a
 * client keeps open and reads no more either; every other command as it is.
 */
const run = Effect.flatMap(Stdio.Stdio, (stdio) => stdio.args).pipe(
  Effect.flatMap((args) =>
    args[0] === "mcp"
      // Loaded by its named load first, so that the import below, and the one the command line's run makes, find
      // the module already loaded.
      ? loadCommand("mcp").pipe(
        Effect.andThen(Effect.promise(() => import("./McpCommand.ts"))),
        Effect.flatMap(({ withStandardStreams }) => withStandardStreams(() => runCommandLine(args)))
      )
      : runCommandLine(args)
  ),
  // The running Engine, found or started with each command's settings, for the commands that send it requests.
  Effect.provideService(EngineConnection, RunningEngine.connection)
)

/**
 * Runs `xrio` with `args`, the command line without the program's name, as
 * tests do: with the subcommands it needs, as `xrio` runs it, or, with
 * `allSubcommands`, with every one, as for a command line that asks for help.
 */
export const runWith = (args: ReadonlyArray<string>, options: { readonly allSubcommands?: boolean } = {}) =>
  runCommandLine(args, options.allSubcommands === true ? subcommandNames : subcommandsFor(args))

/** Runs `xrio` as the process's command, on Node's services, and ends the process as the command ends. */
export const main = () => NodeRuntime.runMain(run.pipe(Effect.provide(NodeServices.layer)))
