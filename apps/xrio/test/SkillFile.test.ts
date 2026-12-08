// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, ConfigProvider, Effect, Exit as EffectExit, Option, Result, Schema } from "effect"
import { Command, CommandSpec, Flag, GlobalFlag } from "effect/cli"
import { readFileSync } from "node:fs"
import { parse as parseYaml } from "yaml"
import { xrio } from "../src/Cli.ts"
import { engineNotRunning, engineRunning, engineUnavailable, exitCodes } from "../src/ExitCode.ts"
import { fileJsonSchema } from "../src/Settings.ts"
import { skillFolders, skillSource, stamped, writtenBy, writtenUnchanged } from "../src/SkillCommand.ts"
import { widevineShips } from "../src/WidevineRelease.ts"
import { commandsOf, settingsFlagNames, typed } from "./CommandFlags.ts"
import { xrio as runXrio } from "./Xrio.ts"

/**
 * The skill file against the command line as the parser itself has it, so
 * that the file cannot describe a command or a flag `xrio` does not have, or
 * leave one out. The file is read by these conventions, which a change to it
 * keeps:
 * - each command that runs, such as `xrio config show`, has a heading of its
 *   own, `### \`xrio config show\``, its arguments after the name, as in
 *   `### \`xrio fetch <url>...\``, and its section runs to the next heading
 *   of the same level or higher;
 * - a command's own flags, a flag scoped to it through `withGlobalFlags`
 *   included, are the items of the lists in its section that start with a
 *   flag, each naming one flag with its short names before its colon,
 *   as `` - `--format`, `-f`: What to write ``; a command that takes the
 *   settings links to them, `[the settings](#settings)`, and lists none of
 *   them itself;
 * - the settings are such items under `## Settings`, and the flags every
 *   command takes such items under `## Flags every command takes`;
 * - each exit code is an item of `## Exit codes`, as `` - **8**, `blocked`: ``,
 *   its error type in a span after the code when it has one;
 * - the frontmatter, read as YAML, holds `name`, `description` and
 *   `metadata.written-by` alone; the file holds no HTML comment, and each
 *   command one section;
 * - each value of a choice flag is given in its item, and no other span
 *   there of a value's shape;
 * - the flags every command takes state the rule on negations in one
 *   sentence, with an example of a negation `xrio` has (`statesNegation`),
 *   and the CLI holds to it: every flag that takes no value takes `--no-`
 *   before its name, and no other flag a negation, so no section names its
 *   own.
 *
 * The names are checked on the file's raw text. The test reads no shell,
 * and of Markdown only its own definitions of a fence and of a code span
 * within a line, and the forms of text a reader renders as another that
 * the last item lists:
 * - every example the file shows, a command line of a code block, a
 *   heading's synopsis or the one line of other programs it shows, is in
 *   the test's data (`examples`), and the file shows it exactly as `render`
 *   writes it, filling a whole code span of one backquote at each end, its
 *   backquotes paired as the test defines a span (`codeSpans`), on a line of
 *   prose, or filling whole lines of a shell's block, a synopsis in a span
 *   alone;
 * - the CLI's own parser accepts each of its `xrio` commands and runs its
 *   handler, on the CLI's tree rebuilt with handlers that only count that
 *   they ran (`parsing`), which a test holds to the same commands and flags
 *   as the CLI's, so that no action and no error passes; before it, a guard
 *   (`exampleProblems`, run first by `judgedBy`) holds an `xrio` example to
 *   no flag that makes the parser act at once, each taken from the tree,
 *   read as the lexer reads its words, so that no example's action runs,
 *   and to no `$`, which a shell would turn into words the parser never
 *   sees; another program to one of the file's own (`otherPrograms`), and a
 *   substitution in its words to `cat`'s of one file; and every word of an
 *   example but an `xrio` command's program to no `xrio` as a word of its
 *   own or as a path's last part, the quotes and backslashes a shell takes
 *   out taken out, which another program would run;
 * - outside the examples, every word that starts with a `-` after anything
 *   but a letter, a digit or a `-` (`dashedWords`), read as the parser's
 *   lexer reads it (`lexedFlags`), to the next blank, each character after
 *   one `-` a short flag, every mark among them, a run of hyphens alone too
 *   but the frontmatter's delimiters, and a word after a word's `=`,
 *   anywhere in the file, in prose, a span, a heading or a comment, is a
 *   flag `xrio` has, a short name after two dashes, as `--h`, among them;
 * - every lowercase `xrio` in the file is part of an example, of a span that
 *   is exactly a command's path, as `` `xrio config show` ``, or of a word
 *   of the test's data (`xrioWords`), each with its reason;
 * - after a span that is the path of a command that takes a subcommand,
 *   `xrio` itself or a group, as `xrio key`, by the CLI's tree
 *   (`isGroupPath`), no possessive `'s` stands, and the next character that
 *   is not white space is `,`, `.`, `:`, `;` or `)`, and the run of them and
 *   of the quotes `"`, `'`, `’` and `”` it starts ends at white space or its
 *   line's end, so that no mark starts a word, as `.status` or `."status"`,
 *   or there is none: read on across a line's end while a reader joins the
 *   lines, in the body to a blank line, of blanks or tabs alone, or a fence,
 *   and in the frontmatter, which YAML folds across a blank line too, on past
 *   its closing `---`, so that a word, or that `---`, on a later line fails
 *   (`trailed`). So no word after it, as in "`xrio` crawl", writes a
 *   subcommand's name half inside the span and half after it, which could be
 *   one the CLI lacks;
 * - a block opens at a fence at a line's start, a backquote fence with no
 *   backquote after it on its line (`fence`), and closes at a closing fence
 *   after up to three blanks (`closingFence`), as the test defines them;
 *   every line of a shell's code block, any block whose fence's info string
 *   does not start with a language of data (`dataLanguages`), JSON alone,
 *   is part of an example, but a blank line, of blanks or tabs alone
 *   (`blankLine`); a line of a language of data's holds neither
 *   `xrio` nor a word shaped like a flag; and no line but a fence's holds an
 *   odd count of backquotes, nor, in prose, a run of them that no run of as
 *   many on its line closes, so that no span runs across lines;
 * - it fails on these forms of text a reader renders as another, on every
 *   line, a code block's too, so that a line the test reads as a block's
 *   hides no name: a character reference, a carriage return, which a reader
 *   takes as a line's end where the test reads one line, a format or
 *   default-ignorable character, as a soft hyphen or a variation selector,
 *   and a control character but a tab; on a line of the frontmatter, a
 *   backslash, which YAML may turn into another character; outside a span,
 *   inline HTML or a processing instruction, a backslash escape, in a block's
 *   line one before ASCII punctuation alone, as a JSON escape such as `\n`
 *   escapes nothing, and a run of `*` or `~` between two letters or digits;
 *   on a line of prose outside a span, a `$`, which GitHub may read as math;
 *   on every line, two inline elements that meet with nothing between them,
 *   by a positive rule on what may stand beside each mark outside a span's
 *   text (`marksJoin`), as `` `x`[rio](#a) ``, a link or a reference that
 *   touches a letter or a digit, as `[x](#a)rio`, a span that touches a
 *   letter, a digit or a `-`, as `` --`imaginary` ``, and one ending in a `-`
 *   run into emphasis or a link, as `` `--`*imaginary* ``; and, outside the
 *   examples, a brace a shell would expand, as `x{r,a}io`, unless it is
 *   JSON's. Text that makes a name only when a shell expands it otherwise, as
 *   the glob `xri?`, writes no name, and is not read.
 *
 * It checks names, not what a command does: a flag `xrio` has, named in
 * prose beside a command that does not take it, passes, since its name
 * exists; the examples, which the parser judges, cannot do this. One item
 * is held to its words: `xrio map`'s `--max-depth`, word for word as its
 * help gives it.
 */

const skill = readFileSync(skillSource, "utf8")

/** A command's path below `xrio`, as it is typed, such as `config show`. */
type Path = string

/** What the parser has of one command: its own flags, whether it takes the settings, and its subcommands. */
interface Surface {
  readonly own: ReadonlySet<string>
  readonly takesSettings: boolean
  /** How many of the settings' flags it takes: all or none, which a test checks. */
  readonly settingsTaken: number
  /** Each flag's negation that it takes, `--no-` before the name of one that takes no value. */
  readonly negations: ReadonlySet<string>
  readonly subcommands: ReadonlyArray<string>
}

/** The names of the settings' flags, `--config` among them, as every command that reads the settings takes them. */
const settings = settingsFlagNames

/**
 * Whether a package carries the subcommand `name` of the command at `path`:
 * every one but `xrio browser widevine` while `widevineShips` keeps the
 * Widevine commands out of packages, since the skill file is packed with the
 * command and describes the command as packed.
 */
const carried = (path: ReadonlyArray<string>, name: string) =>
  widevineShips || path.join(" ") !== "browser" || name !== "widevine"

/**
 * Every command below a tree's root that a package carries (`carried`), by
 * its path, as `CommandSpec` resolves it, with the flags every command takes, those the root itself takes of
 * its own, which a test holds to none for `xrio`, every negation any
 * command takes, the names and negations of every flag that makes the
 * parser act at once, before it judges the rest of the line, which an
 * example may hold none of, each choice flag's values by each of its
 * names, and each short name after two dashes (`longAliases`).
 */
const surfacesOf = (tree: Command.Command.Any) => {
  const found = new Map<Path, Surface>()
  const negations = new Set<string>()
  const actions = new Set<string>()
  const longAliases = new Set<string>()
  const choices = new Map<string, ReadonlyArray<string>>()
  let shared: ReadonlySet<string> = new Set()
  let own: ReadonlyArray<string> = []
  const walk = (path: ReadonlyArray<string>) => {
    const spec = Option.getOrThrow(CommandSpec.resolve(tree, [tree.name, ...path]))
    // Every flag the parser takes, one hidden from the help included: the file names each, since the parser takes it.
    const accepted = spec.flags
    const local = new Set(accepted.filter((flag) => flag.scope._tag !== "Global").flatMap(typed))
    const taken = [...settings].filter((name) => local.has(name))
    for (const flag of accepted) {
      if (flag.negation !== undefined) negations.add(`--${flag.negation}`)
      for (const alias of flag.aliases) longAliases.add(`--${alias}`)
      if (flag.scope._tag === "Global" && flag.scope.kind === "Action") {
        // An alias given after `--` is the same flag, as the parser reads `--h` as `-h`.
        const spellings = [...typed(flag), ...flag.aliases.map((alias) => `--${alias}`)]
        for (const name of [...spellings, ...(flag.negation === undefined ? [] : [`--${flag.negation}`])]) {
          actions.add(name)
        }
      }
      if (flag.type._tag === "Choice") { for (const name of typed(flag)) choices.set(name, flag.type.values) }
    }
    if (path.length === 0) {
      shared = new Set(accepted.filter((flag) => flag.scope._tag === "Global").flatMap(typed))
      own = [...local]
    } else {
      found.set(path.join(" "), {
        // Its own flags, and a flag scoped to it as every command's would be, which `xrio` itself does not take.
        own: new Set([
          ...[...local].filter((name) => !settings.has(name)),
          ...accepted.filter((flag) => flag.scope._tag === "Global").flatMap(typed).filter((name) => !shared.has(name))
        ]),
        takesSettings: taken.length > 0,
        settingsTaken: taken.length,
        negations: new Set(accepted.flatMap((flag) => flag.negation === undefined ? [] : [`--${flag.negation}`])),
        subcommands: spec.subcommands.map((subcommand) => subcommand.name).filter((name) => carried(path, name))
      })
    }
    for (const subcommand of spec.subcommands) {
      if (carried(path, subcommand.name)) walk([...path, subcommand.name])
    }
  }
  walk([])
  return { commands: found, globals: shared, rootOwn: own, negations, actions, choices, longAliases }
}

const { actions: actionFlags, choices, commands, globals, longAliases, negations, rootOwn } = surfacesOf(xrio)

/** The code `xrio serve` exits with once SIGINT or SIGTERM stops it, the runtime's for an interruption. */
const interrupted = 130

/** The commands that run, rather than group others: each has a section of its own. */
const runnable = [...commands].filter(([, surface]) => surface.subcommands.length === 0).map(([path]) => path)

/** A section of the file: its heading's level and text, and its lines until the next heading of that level or higher. */
interface Section {
  readonly level: number
  readonly heading: string
  readonly lines: ReadonlyArray<string>
}

/**
 * A skill file's frontmatter, parsed as YAML as both tools parse it, and
 * its body: a description over several lines, folded or literal, read whole.
 */
const partsOf = (text: string) => {
  const end = text.indexOf("\n---\n", 4)
  // YAML that does not parse reads as no frontmatter, which the frontmatter's test then names, rather than fail the file.
  const front: unknown = text.startsWith("---\n") && end !== -1
    ? Result.getOrElse(Result.try(() => parseYaml(text.slice(4, end)) as unknown), () => undefined)
    : undefined
  const keys = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))(front).pipe(
    Option.getOrElse((): Readonly<Record<string, unknown>> => ({}))
  )
  const description = typeof keys["description"] === "string" ? keys["description"] : ""
  return {
    keys,
    description,
    front: end === -1 ? "" : text.slice(4, end),
    body: end === -1 ? text : text.slice(end + 5)
  }
}

/**
 * The frontmatter's description, which both tools read before the body to
 * decide when to use the skill: read as a paragraph of the body's prose is.
 */
const parts = partsOf(skill)
const { description, keys: frontKeys, body } = parts
const lines = body.split("\n")

/**
 * A code block's fence, as the test defines one on the raw text: three
 * backquotes or tildes or more at a line's start, a backquote fence with no
 * backquote after it on its line.
 */
const fence = /^(`{3,}(?=[^`]*$)|~{3,})/u

/**
 * A line that closes a code block, as the test defines one: up to three
 * blanks, a run of backquotes or tildes, and only blanks or tabs after it.
 */
const closingFence = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u

/** A blank line, as the test defines one: of blanks or tabs alone, not of another space, as a no-break space. */
const blankLine = /^[ \t]*$/u

/**
 * Each line of `text` as a code block's fence, a line inside one, or prose:
 * a block opens at a fence (`fence`) and closes at a closing fence
 * (`closingFence`) of the same character, as long or longer.
 */
const kindsOf = (text: ReadonlyArray<string>): ReadonlyArray<"fence" | "code" | "prose"> => {
  let open: string | undefined
  return text.map((line) => {
    if (open === undefined) {
      open = fence.exec(line)?.[1]
      return open === undefined ? "prose" : "fence"
    }
    const closing = closingFence.exec(line)?.[1]
    if (closing !== undefined && closing[0] === open[0] && closing.length >= open.length) {
      open = undefined
      return "fence"
    }
    return "code"
  })
}

/** Each heading's section, outside code blocks. */
const sectionsOf = (text: ReadonlyArray<string>): ReadonlyArray<Section> => {
  const headings: Array<{ readonly at: number; readonly level: number; readonly heading: string }> = []
  const kinds = kindsOf(text)
  text.forEach((line, at) => {
    // A heading's `#`s may stand after up to three blanks.
    const heading = kinds[at] === "prose" ? /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/u.exec(line) : null
    if (heading?.[1] !== undefined && heading[2] !== undefined) {
      headings.push({ at, level: heading[1].length, heading: heading[2] })
    }
  })
  return headings.map(({ at, level, heading }) => {
    const end = headings.find((other) => other.at > at && other.level <= level)?.at ?? text.length
    return { level, heading, lines: text.slice(at + 1, end) }
  })
}

/** Each heading's section of the skill file. */
const sections = sectionsOf(lines)

/**
 * The commands `text`'s headings name more than once, each once: a second
 * section of a command would be read by none of the checks of its flags.
 */
const headedTwice = (text: ReadonlyArray<string>) => {
  const headed = sectionsOf(text).flatMap((section) => commandOf(section.heading) ?? [])
  return [...new Set(headed.filter((path, at) => headed.indexOf(path) !== at))]
}

/**
 * The words a choice flag's `item` gives as values that the flag does not
 * take, as a value since removed or one made up, `http-fast` or `v2` among
 * them: each code span of letters, digits, `_` and `-` that starts with a
 * lowercase letter, as every choice's value is, and not a path such as
 * `skills/xrio/SKILL.md` or a variable such as `CLAUDE_CONFIG_DIR`.
 */
const madeUpValues = (item: string, values: ReadonlyArray<string>) =>
  spansOf(item).filter((span) => /^[a-z][\w-]*$/u.test(span) && !values.includes(span))

/** The flags the list items of `section` that start with one name, each with its short names, before its colon. */
const listedFlags = (section: Section) =>
  section.lines.flatMap((line) => {
    const names = /^- ((?:`-[^`]+`)(?:, `-[^`]+`)*): /u.exec(line)?.[1] ?? ""
    return [...names.matchAll(/`([^`]+)`/gu)].map((match) => match[1] ?? "")
  })

/** The section under the heading `heading`, which the file must have once. */
const sectionNamed = (heading: string): Section => {
  const [only, ...more] = sections.filter((section) => section.heading === heading)
  assert.exists(only, `the skill file has a section "${heading}"`)
  assert.isEmpty(more, `the skill file has one section "${heading}"`)
  return only
}

/** The parser's command at `path`, which the walk found. */
const surfaceOf = (path: Path): Surface => {
  const surface = commands.get(path)
  assert.exists(surface, `xrio ${path}`)
  return surface
}

/** The section of the command at `path`, which the file must have. */
const sectionOf = (path: Path): Section => {
  const section = commandSections.get(path)
  assert.exists(section, `the section of xrio ${path}`)
  return section
}

/** The command a heading names, such as `config show` for `` `xrio config show` ``; none for another heading. */
const commandOf = (heading: string) =>
  /^(`+) ?xrio ([a-z][a-z-]*(?: [a-z][a-z-]*)*)(?: [<[][^`]*)? ?\1$/u.exec(heading)?.[2]

/** The command sections, by the command each names. */
const commandSections = new Map(
  sections.flatMap((section) => {
    const path = commandOf(section.heading)
    return path === undefined ? [] : [[path, section] as const]
  })
)

/** The names `expected` holds that `found` lacks, and those `found` holds that `expected` lacks. */
const difference = (found: Iterable<string>, expected: Iterable<string>) => {
  const have = new Set(found)
  const want = new Set(expected)
  return { missing: [...want].filter((name) => !have.has(name)), extra: [...have].filter((name) => !want.has(name)) }
}

/** No difference: what each test of the file's names expects, so that a failure names what the file lacks or adds. */
const none = { missing: [], extra: [] }

/**
 * Every flag any command takes, the settings' and the shared ones included,
 * and each short name after two dashes, as `--h`, which the parser takes as
 * the flag it names.
 */
const everyFlag = new Set([...settings, ...globals, ...longAliases])
for (const surface of commands.values()) for (const flag of surface.own) everyFlag.add(flag)
for (const negation of negations) everyFlag.add(negation)

/** A code span of one line: its backquotes at each end, its text between them as written, and where that text is. */
interface Span {
  readonly ticks: number
  readonly inner: string
  readonly from: number
  readonly to: number
}

/**
 * The code spans of one line, as the test defines them: a run of backquotes
 * opens a span that the next run of as many closes, the runs of another
 * length between them its text, and a run that nothing closes is text, as
 * the line's later runs are read after it. So ``a `b` c`` is one span, of
 * two backquotes, whose text holds `` `b` ``.
 */
const codeSpans = (line: string): ReadonlyArray<Span> => runsOf(line).spans

/**
 * A line's runs of backquotes as `codeSpans` pairs them: its spans, and how
 * many runs no later run of as many on the line closes, which Markdown
 * could close on a later line of the paragraph, so that a test fails them.
 */
const runsOf = (line: string) => {
  const runs = [...line.matchAll(/`+/gu)].map((match) => ({ at: match.index, length: match[0].length }))
  const found: Array<Span> = []
  let unclosed = 0
  let next = 0
  while (next < runs.length) {
    const open = runs[next]
    const close = open === undefined ? -1 : runs.findIndex((run, at) => at > next && run.length === open.length)
    const closing = runs[close]
    if (open === undefined || closing === undefined) {
      unclosed += 1
      next += 1
      continue
    }
    const from = open.at + open.length
    found.push({ ticks: open.length, inner: line.slice(from, closing.at), from, to: closing.at })
    next = close + 1
  }
  return { spans: found, unclosed }
}

/** `line` with each code span, its backquotes too, made one blank: the line's text outside them. */
const outsideSpans = (line: string) =>
  codeSpans(line).toReversed().reduce(
    (done, { ticks, from, to }) => `${done.slice(0, from - ticks)} ${done.slice(to + ticks)}`,
    line
  )

/** The code spans of one line, each as it holds, a space at each end, when both have one, taken off. */
const spansOf = (line: string): ReadonlyArray<string> =>
  codeSpans(line).map(({ inner }) =>
    inner.startsWith(" ") && inner.endsWith(" ") && inner.trim() !== "" ? inner.slice(1, -1) : inner
  )

/** A synopsis's word, `<name>` or `<name>...`, which a shell would read as a redirection: shown as it is, in a span. */
const synopsisWord = /^<[a-z][a-z -]*>(?:\.\.\.)?$/u

/**
 * An example the skill file shows, as data: its commands, each an argument
 * array, its program first, the parts of an and-list or of a pipe; the
 * operator between them; and the arguments of the first command before
 * which its line breaks, with a backslash, and goes on indented by two.
 */
interface Example {
  readonly commands: ReadonlyArray<ReadonlyArray<string>>
  readonly joined?: "&&" | "|"
  readonly breaksBefore?: ReadonlyArray<number>
}

/**
 * The examples the skill file shows, each exactly as `render` writes it:
 * the command lines of its code blocks, the synopses of its headings and
 * the one line of other programs it shows. A command line the file shows
 * is one of these, which the CLI's parser judges; the test reads none.
 */
const examples: ReadonlyArray<Example> = [
  { commands: [["xrio", "fetch", "<url>..."]] },
  { commands: [["xrio", "fetch", "https://example.com/"]] },
  { commands: [["xrio", "fetch", "--format", "text", "--full-page", "https://example.com/"]] },
  { commands: [["xrio", "fetch", "--json", "--format", "markdown", "--format", "links", "https://example.com/"]] },
  { commands: [["xrio", "fetch", "--json", "https://example.com/a", "https://example.com/b"]] },
  { commands: [["xrio", "fetch", "--wait-for-selector", "#results", "--json", "https://example.com/search?q=rivers"]] },
  { commands: [["xrio", "fetch", "--screenshot", "page.png", "--screenshot-area", "page", "https://example.com/"]] },
  {
    commands: [[
      "xrio",
      "fetch",
      "--json",
      "--action",
      "{\"type\":\"type\",\"selector\":\"#q\",\"text\":\"rivers\\n\"}",
      "--action",
      "{\"type\":\"wait\",\"for\":{\"type\":\"selector\",\"selector\":\"#results\"}}",
      "https://example.com/"
    ]],
    breaksBefore: [5]
  },
  { commands: [["xrio", "search", "<query>..."]] },
  { commands: [["xrio", "search", "longest", "rivers", "in", "europe"]] },
  { commands: [["xrio", "search", "--json", "--limit", "20", "longest river"]] },
  { commands: [["xrio", "search", "--country", "DE", "--language", "de", "rivers"]] },
  { commands: [["xrio", "map", "<url>"]] },
  { commands: [["xrio", "map", "https://example.com/"]] },
  { commands: [["xrio", "map", "--include", "/docs/", "--max-depth", "2", "https://example.com/"]] },
  { commands: [["xrio", "map", "--json", "--sources", "sitemaps", "--limit", "5000", "https://example.com/"]] },
  { commands: [["xrio", "batch", "<url>..."]] },
  { commands: [["xrio", "batch", "--urls-file", "urls.txt", "--format", "markdown", "--format", "links"]] },
  { commands: [["xrio", "crawl", "<url>"]] },
  { commands: [["xrio", "crawl", "https://example.com/"]] },
  {
    commands: [["xrio", "crawl", "--include", "/docs/", "--max-depth", "2", "--limit", "500", "https://example.com/"]]
  },
  {
    commands: [[
      "xrio",
      "crawl",
      "--webhook",
      "https://hooks.example.com/crawls",
      "--webhook-event",
      "jobEnded",
      "https://example.com/"
    ]]
  },
  { commands: [["xrio", "job", "show", "<id>"]] },
  { commands: [["xrio", "job", "events", "<id>"]] },
  { commands: [["xrio", "job", "pages", "<id>"]] },
  { commands: [["xrio", "job", "cancel", "<id>"]] },
  { commands: [["xrio", "batch", "https://example.com/a", "https://example.com/b"]] },
  { commands: [["xrio", "job", "events", "0193f4a2-7b1c-7d3e-9f00-5a6b7c8d9e0f"]] },
  { commands: [["xrio", "job", "pages", "--json", "0193f4a2-7b1c-7d3e-9f00-5a6b7c8d9e0f"]] },
  { commands: [["xrio", "playbook", "show", "<site>"]] },
  { commands: [["xrio", "playbook", "reset", "<site>"]] },
  { commands: [["xrio", "playbook", "show", "example.com"]] },
  { commands: [["xrio", "playbook", "reset", "example.com"]] },
  { commands: [["xrio", "status"], ["xrio", "stop"]], joined: "&&" },
  { commands: [["xrio", "mcp"]] },
  { commands: [["xrio", "key", "new", "<file>"]] },
  { commands: [["mkdir", "-m", "700", "~/xrio-keys"], ["xrio", "key", "new", "~/xrio-keys/server.key"]], joined: "&&" },
  {
    commands: [
      ["printf", "Authorization: Bearer %s\\n", "$(cat \"$STATE_DIRECTORY/engine.key\")"],
      ["curl", "--noproxy", "*", "--header", "@-", "$URL/v1/health"]
    ],
    joined: "|"
  }
]

/**
 * One argument as the file shows it: as it is when it is plain, or a
 * synopsis's `<name>` or `<name>...`; in double quotes, as it is, when it
 * holds a `$`, which the shell is to expand; and in single quotes otherwise.
 * An argument it cannot show so that a shell gives back the same word, a
 * `'` to be single-quoted, or a `"`, a backquote or a backslash outside a
 * `$(...)` to be double-quoted, fails the test, rather than be shown as
 * other words than the parser judged.
 */
const shown = (argument: string) => {
  if (/^[\w./:@%+,=~-]+$/u.test(argument) || synopsisWord.test(argument)) return argument
  if (argument.includes("$")) {
    assert.notMatch(
      argument.replaceAll(/\$\([^()]*\)/gu, ""),
      /["`\\]/u,
      `${argument} cannot be shown in double quotes`
    )
    return `"${argument}"`
  }
  assert.notInclude(argument, "'", `${argument} cannot be shown in single quotes`)
  return `'${argument}'`
}

/** An example's text, as the skill file must show it, byte for byte. */
const render = (example: Example) =>
  example.commands.map((words, at) =>
    words.map(shown).reduce(
      (line, word, place) =>
        place === 0 ? word : `${line}${at === 0 && example.breaksBefore?.includes(place) ? " \\\n  " : " "}${word}`,
      ""
    )
  ).join(` ${example.joined ?? "&&"} `)

/**
 * The words of the file, by its data, that hold `xrio` and are no command
 * line, each with its reason and where it may stand: a whole line of the
 * frontmatter, a whole code span, or anywhere, for a word in which `xrio`
 * runs on into a name, so that no command can follow it. Any other
 * occurrence of `xrio`, but in an example or in a span that is exactly a
 * command's path, fails the test.
 */
const xrioWords: ReadonlyArray<
  { readonly word: string; readonly why: string; readonly where: "frontmatter" | "span" | "anywhere" }
> = [
  { word: "name: xrio", why: "the frontmatter's name, the skill's folder's", where: "frontmatter" },
  {
    word: `  written-by: ${writtenBy}`,
    why: "the stamp's line, which `xrio skill install` reads",
    where: "frontmatter"
  },
  { word: "xrio:", why: "the start of each of xrio's own messages on standard error", where: "span" },
  { word: "xrio/xrio.yaml", why: "the config file's place below the user's config folder", where: "anywhere" },
  { word: "xrio.yaml", why: "the config file's name", where: "anywhere" },
  { word: "skills/xrio/SKILL.md", why: "where each tool reads the skill file", where: "anywhere" }
]

/** The ranges of `text`, from and to, at which `part` stands, each time. */
const rangesOf = (text: string, part: string): ReadonlyArray<readonly [number, number]> => {
  const found: Array<readonly [number, number]> = []
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + part.length)) {
    found.push([at, at + part.length])
  }
  return found
}

/** A command's path as a span writes it, `xrio` alone or with its subcommands, which `xrio` has. */
const isCommandPath = (span: string) => span === "xrio" || (span.startsWith("xrio ") && commands.has(span.slice(5)))

/**
 * Whether a span is the path of a command that takes a subcommand, `xrio`
 * itself or a group, as `xrio key`, by the CLI's own tree: after one, a
 * blank and a lowercase word would write a subcommand's name half inside
 * the span and half after it, which the test cannot tell from English.
 */
const isGroupPath = (span: string) =>
  span === "xrio" || (span.startsWith("xrio ") && (commands.get(span.slice(5))?.subcommands.length ?? 0) > 0)

/** A negative number, as the parser's lexer reads one: a value, not a flag, as `-3` or `-1e3`. */
const negativeNumber = /^-(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u

/**
 * The flags a word gives, as the parser's lexer, effect's `lexTokens`,
 * reads it: none for a word that does not start with `-`, for `-` and `--`
 * alone, for a negative number and for `--=` and what follows; a long flag,
 * `--` and its name up to any `=`; and, for a word of one `-`, a short flag
 * for each character up to any `=`, so that `-hz` is `-h` and `-z`, `-f.` is
 * `-f` and `-.`, and `-=x` is `-`.
 */
const lexedFlags = (word: string): ReadonlyArray<string> => {
  if (!word.startsWith("-") || word === "-" || word === "--" || negativeNumber.test(word)) return []
  if (word.startsWith("--")) return word.startsWith("--=") ? [] : [`--${word.slice(2).split("=")[0] ?? ""}`]
  const characters = Array.from(word.slice(1).split("=")[0] ?? "")
  return characters.length === 0 ? ["-"] : characters.map((character) => `-${character}`)
}

/**
 * Each word of the raw text that starts with a `-` after anything but a
 * letter, a digit or a `-`, as after a blank, a quote of any script, a
 * backquote, `>`, `=`, `/`, `:`, `\\` or emphasis's `_`, up to the next
 * blank, in prose and in a code span alike, as a shell splits words, every
 * mark in it kept, as the lexer keeps it, so that `-?` is the flag `-?`
 * and `-h,z` gives `-,` and `-z`, a run of hyphens alone among them, as
 * `---`; and each word that starts after a word's `=`, as
 * `--json=--imaginary`.
 */
const dashedWords = (text: string): ReadonlyArray<string> =>
  text.split("\n").flatMap((line) =>
    wordsIn(outsideSpans(line)).concat(codeSpans(line).flatMap(({ inner }) => wordsIn(inner)))
  )

/** The words of `text` `dashedWords` reads: each from a `-` that starts one to the next blank, and after its `=`. */
const wordsIn = (text: string): ReadonlyArray<string> =>
  [...text.matchAll(/(?<![\p{L}\p{N}-])-\S*/gu)].flatMap((match) => {
    const value = match[0].indexOf("=")
    return value === -1 ? [match[0]] : [match[0]].concat(wordsIn(match[0].slice(value)))
  })

/** The flags the raw `text` names, each word that starts with `-` read as the parser's lexer reads it. */
const flagsNamed = (text: string) => dashedWords(text).flatMap(lexedFlags)

/** Whether `word` holds `xrio` as a word of its own, or as a path's last part, not running on into a name, as `~/xrio-keys` does. */
const holdsXrio = (word: string) => /(?<![\w.-])xrio(?![\w.-])/u.test(word)

/**
 * The programs other than `xrio` an example may run, the file's own, in
 * whose words the test seeks `xrio` with the quotes and backslashes a shell
 * takes out taken out.
 */
const otherPrograms: ReadonlySet<string> = new Set(["mkdir", "printf", "curl"])

/** Whether an example shows a synopsis's `<name>` or `<name>...`, which no shell runs: such an example stands in a span. */
const isSynopsis = (example: Example) => example.commands.some((words) => words.some((word) => synopsisWord.test(word)))

/**
 * What in an example's data the parser would not judge, in words: in an
 * `xrio` command, an action flag, read as the lexer reads its words up to
 * `--`, which the parser runs before it judges the rest, as `-vz` gives
 * `-v`, and a `$`, which a shell would turn into words the parser never
 * sees; another program than the file's own, a substitution other than
 * `cat`'s of one file; and, in any command's words but an `xrio` command's
 * program, `xrio` as a word of its own, the quotes and backslashes a shell
 * takes out taken out, which another program, or a substitution, would run
 * unparsed, as `sh -c 'xrio crawl'` and `"$(xrio crawl)"` would.
 * The parser's own run fails an action too, since its handler is not
 * reached; this check comes before that run (`judgedBy`), so that no
 * example's action, as the wizard, runs in the test, and names the flag.
 */
const exampleProblems = (example: Example): ReadonlyArray<string> =>
  example.commands.flatMap((words) => {
    const own = words[0] === "xrio"
    const end = words.indexOf("--")
    const actions = own
      ? (end === -1 ? words : words.slice(0, end)).flatMap(lexedFlags).filter((flag) => actionFlags.has(flag))
      : []
    const program = words[0] ?? ""
    // What a shell gives another program: a substitution in it is `cat`'s alone, of one file below a variable's
    // folder, as `$(cat "$STATE_DIRECTORY/engine.key")`, and `xrio` is sought with the quotes and backslashes a shell
    // takes out taken out, as `xri""o`.
    const others = own
      ? []
      : words.filter((word) => /\$\(|\$\{|`/u.test(word.replaceAll(/\$\(cat "\$[A-Z_]+\/[\w.-]+"\)/gu, "")))
    return [
      ...actions.map((flag) => `the action flag ${flag}`),
      ...(own ? words.filter((word) => word.includes("$")).map((word) => `a $ in ${word}`) : []),
      ...(own || otherPrograms.has(program) ? [] : [`the program ${program}, which the test does not name`]),
      ...others.map((word) => `a substitution other than cat's in ${word}`),
      ...words.slice(own ? 1 : 0).filter((word) => holdsXrio(word.replaceAll(/['"\\]/gu, ""))).map((word) =>
        `xrio in ${word}`
      )
    ]
  })

/**
 * What is wrong with an example, judged by `parse`, the CLI's parser's run
 * on the words after `xrio`: the guard's problems (`exampleProblems`) and,
 * only when it finds none, each `xrio` command the parser refuses, so that
 * no refused example's action, as the wizard, runs in the test.
 */
const judgedBy = (parse: (args: ReadonlyArray<string>) => Effect.Effect<boolean>) => (example: Example) => {
  const problems = exampleProblems(example)
  if (problems.length > 0) return Effect.succeed(problems)
  return Effect.forEach(
    example.commands.filter((words) => words[0] === "xrio"),
    (words) => parse(words.slice(1)).pipe(Effect.map((accepted) => accepted ? [] : [`refused: ${words.join(" ")}`]))
  ).pipe(Effect.map((each) => each.flat()))
}

/**
 * The languages of data, as a code block's info string names them in any
 * case: a block of any other, or of none, is a shell's, whose every line is
 * an example.
 */
const dataLanguages: ReadonlySet<string> = new Set(["json"])

/** Whether `at` stands in one of `ranges`, each from and to. */
const within = (ranges: ReadonlyArray<readonly [number, number]>, at: number) =>
  ranges.some(([from, to]) => at >= from && at < to)

/** `text` with each of `ranges` made blanks, its line breaks kept, the same length, so that offsets stay as they were. */
const blanked = (text: string, ranges: ReadonlyArray<readonly [number, number]>) =>
  ranges.toSorted(([a], [b]) => a - b).reduce(
    (done, [from, to]) =>
      // A blank for each UTF-16 unit, as the offsets count, not one for each character, which an emoji is two of.
      done.slice(0, from) + Array.from({ length: to - from }, (_, at) => done[from + at] === "\n" ? "\n" : " ").join("")
      + done.slice(to),
    text
  )

/**
 * Whether two inline elements of a line meet with nothing a reader
 * keeps apart, so that they render as one word, as `` `x`[rio](#a) ``,
 * `*x*[rio](#a)` or `` `--`*imaginary* ``. Its marks, none of them in a
 * span's text, which shows neither emphasis nor a link, are a code span's
 * backquotes; each `[`; each `]` not before a `(`, and each `)`, whatever
 * a link's destination and title hold; and a run of `*`, `_` or `~`,
 * which opens only where white space or the line's start is before it, and
 * closes otherwise, so that a run after `(`, `[` or a quote closes, and
 * `(*x*)` fails. Before an opening mark stands only the line's start, white
 * space, `(`, `[`, a quote or another opening mark; after a closing mark
 * only the line's end, white space, `,`, `.`, `:`, `;`, `)`, `]`, a quote or
 * another closing mark.
 */
const marksJoin = (line: string): boolean => {
  const spans = codeSpans(line)
  // Each span, its backquotes too, as characters that are no mark and no blank, so that what stands around it reads:
  // `blanked` and `outsideSpans` give blanks, which would read as white space beside a mark.
  const masked = spans.reduce(
    (done, { ticks, from, to }) =>
      done.slice(0, from - ticks) + "\u0001".repeat(to - from + 2 * ticks) + done.slice(to + ticks),
    line
  )
  const opening: Array<{ readonly at: number; readonly end: number }> = []
  const closing: Array<{ readonly at: number; readonly end: number }> = []
  for (const { ticks, from, to } of spans) {
    opening.push({ at: from - ticks, end: from })
    closing.push({ at: to, end: to + ticks })
  }
  // Every `[` opens; every `]` not before a `(` closes, and so does every `)`, a link's or not, so that whatever a
  // link's destination and title hold, as a `)` or a `(` in a title, its last `)` is read, and a reference link and a
  // link with a title are read as a plain one is.
  for (let at = 0; at < masked.length; at += 1) {
    if (masked[at] === "[") opening.push({ at, end: at + 1 })
    if ((masked[at] === "]" && masked[at + 1] !== "(") || masked[at] === ")") closing.push({ at, end: at + 1 })
  }
  for (const run of masked.matchAll(/[*_~]+/gu)) {
    const before = masked[run.index - 1]
    const mark = { at: run.index, end: run.index + run[0].length }
    if (before === undefined || /\s/u.test(before)) opening.push(mark)
    else closing.push(mark)
  }
  return opening.some(({ at }) =>
    at > 0 && !/[\s(["'\u2018\u201C]/u.test(line[at - 1] ?? "") && !opening.some(({ end }) => end === at)
  ) || closing.some(({ end }) =>
    end < line.length && !/[\s,.:;)\]"'\u2019\u201D]/u.test(line[end] ?? "") && !closing.some(({ at }) =>
      at === end
    )
  )
}

/**
 * What the test reads of a whole skill file, `text`, on its raw text, with
 * no reading of shell, and of Markdown only what the header names. An
 * example counts only where it fills a whole code span on a line of prose,
 * or whole lines of a shell's code block. It gives: the examples the file
 * does not show (`unshown`); each line that holds `xrio`
 * outside an example, a span that is exactly a command's path and the
 * data's words, each in its place (`unaccounted`); each line of a shell's
 * block that is no example's, and of another language's that holds `xrio`
 * or a flag (`unfenced`); each line with a span of a command that takes a
 * subcommand followed by `'s`, or whose next character that is not white
 * space, read on while a reader joins the lines, is no mark, or a mark that
 * starts a word (`trailed`);
 * each line with an odd count of backquotes, or a run of them its line
 * does not close (`odd`); each line where text a reader renders as another
 * could hide a name (`encoded`, `braced`); and the words shaped like a flag
 * outside the examples (`flags`), each of which must be one `xrio` has.
 */
const readingOf = (text: string) => {
  const textLines = text.split("\n")
  const front = text.startsWith("---\n") ? text.indexOf("\n---\n", 4) : -1
  // The index of the first line after the frontmatter's closing `---`: the lines before it are the frontmatter's.
  const frontEnd = front === -1 ? 0 : text.slice(0, front + 1).split("\n").length
  // A frontmatter that parses holds no line at a line's start but its keys' and its comments', so none is a fence.
  const kinds = kindsOf(textLines)
  const starts = textLines.map((_, at) => textLines.slice(0, at).reduce((sum, line) => sum + line.length + 1, 0))
  const rendered = examples.map(render)
  // The language of each line's code block, from its opening fence's info string.
  let language = ""
  const languages = textLines.map((line, at) => {
    // The info string's first word names it, as `sh title="x"` names `sh`.
    if (kinds[at] === "fence" && kinds[at - 1] !== "code") {
      language = line.replace(/^\s*(?:`{3,}|~{3,})/u, "").trim().split(/\s+/u)[0] ?? ""
    }
    return language
  })
  const shell = (at: number) => kinds[at] === "code" && !dataLanguages.has((languages[at] ?? "").toLowerCase())
  // Each example where it fills a whole span, or whole lines of a shell's block.
  // A code span of one backquote at each end, as `codeSpans` pairs them: one opened by more holds no example, which
  // fills a span of one, and no span within its text is one. Only a line of prose holds spans, not a fence's or a
  // block's line.
  const spans = textLines.flatMap((line, at) =>
    (kinds[at] === "prose" ? codeSpans(line) : []).filter(({ ticks }) => ticks === 1).map(({ inner, from, to }) => ({
      inner,
      from: (starts[at] ?? 0) + from,
      to: (starts[at] ?? 0) + to
    }))
  )
  const shownAt = rendered.map((each, number) => {
    const inSpans = spans.filter(({ inner }) => inner === each).map(({ from, to }) => [from, to] as const)
    const count = each.split("\n").length
    // A synopsis stands in a span alone: in a shell's block, its `<name>` would be a redirection.
    const synopsis = isSynopsis(examples[number] ?? { commands: [] })
    const inBlocks = synopsis ?
      [] :
      textLines.flatMap((_, at) =>
        Array.from({ length: count }, (__, place) => at + place).every(shell)
          && textLines.slice(at, at + count).join("\n") === each
          ? [[starts[at] ?? 0, (starts[at] ?? 0) + each.length] as const]
          : []
      )
    return [...inSpans, ...inBlocks]
  })
  const wordsAt = xrioWords.flatMap(({ word, where }) =>
    where === "anywhere"
      ? rangesOf(text, word)
      : where === "span"
      ? spans.filter(({ inner }) => inner === word).map(({ from, to }) => [from, to] as const)
      : textLines.flatMap((line, at) =>
        line === word && (starts[at] ?? 0) < front ? [[starts[at] ?? 0, (starts[at] ?? 0) + line.length] as const] : []
      )
  )
  const paths = spans.filter(({ inner }) => isCommandPath(inner)).map(({ from, to }) => [from, to] as const)
  const examplesAt = shownAt.flat()
  const covered = [...examplesAt, ...wordsAt, ...paths]
  const lineAt = (at: number) => textLines[starts.findLastIndex((start) => start <= at)] ?? ""
  const unaccounted = [...text.matchAll(/xrio/gu)].filter((match) => !within(covered, match.index)).map((match) =>
    lineAt(match.index)
  )
  // The text outside the examples, each example's characters a blank, its lines kept, for the words shaped like a flag.
  // The frontmatter's two lines of hyphens, by where they stand, are its delimiters, not words.
  const delimiters = front === -1 ? [] : [[0, 3] as const, [front + 1, front + 4] as const]
  const outside = blanked(text, [...examplesAt, ...delimiters])
  const outsideLines = outside.split("\n")
  const flags = flagsNamed(outside)
  const unfenced = textLines.filter((line, at) => {
    if (kinds[at] !== "code") return false
    // A shell's block holds examples alone, every line of it, so that no command there runs what the test does not
    // name, as `| sh` would; another language's, as JSON, holds neither xrio nor a flag.
    if (shell(at)) return !blankLine.test(line) && !blankLine.test(outsideLines[at] ?? "")
    return /xrio/u.test(line) || flagsNamed(line).length > 0
  })
  // After a group's path in a span, as `` `xrio` ``: no possessive `'s`, and the next character that is not white
  // space is `,`, `.`, `:`, `;` or `)`, and the run of them and of the quotes `"`, `'`, `’` and `”` it starts ends at
  // white space or its line's end, or there is none, so that no mark starts a word the CLI would read, as
  // `` `xrio` .status `` or `` `xrio` ."status" ``. It is read on across a line's end while a reader joins the lines:
  // in the body until a blank line, of blanks or tabs alone, or a fence; in the frontmatter, whose value YAML folds
  // across a blank line too, on past its closing `---`, so that a word, or that `---`, on a later line fails. So no
  // word after it, as `` `xrio` crawl ``, writes a subcommand's name half inside the span and half after it, which
  // could be one the CLI lacks (`isGroupPath`).
  const nextAfter = (rest: string, at: number): string | undefined => {
    const here = /\S.*/u.exec(rest)?.[0]
    if (here !== undefined) return here
    for (let next = at + 1; next < textLines.length; next += 1) {
      const line = textLines[next] ?? ""
      if (at >= frontEnd && (blankLine.test(line) || kinds[next] === "fence")) return undefined
      const found = /\S.*/u.exec(line)?.[0]
      if (found !== undefined) return found
    }
    return undefined
  }
  const trailed = textLines.filter((line, at) =>
    kinds[at] === "prose"
    && codeSpans(line).some(({ ticks, inner, to }) => {
      if (ticks !== 1 || !isGroupPath(inner)) return false
      const rest = line.slice(to + ticks)
      if (rest.startsWith("'s")) return true
      const next = nextAfter(rest, at)
      return next !== undefined && !/^[,.:;)][,.:;)"'\u2019\u201D]*(?:\s|$)/u.test(next)
    })
  )
  // A line with an odd count of backquotes, or, in prose, a run of them that no run of as many on its line closes:
  // so that every span the test reads stands within its line.
  const odd = textLines.filter((line, at) =>
    kinds[at] !== "fence"
    && ((line.match(/`/gu)?.length ?? 0) % 2 === 1 || (kinds[at] === "prose" && runsOf(line).unclosed > 0))
  )
  // Text a reader renders as another, which would hide a name: anywhere, a character reference, a carriage return, a
  // control character but a tab, a format character, and two inline elements that meet with nothing between them
  // (`marksJoin`), a link, a reference or a span that touches a word, a span that touches a `-` and a span ending in
  // a dash run into emphasis or a link among them; in the frontmatter, a backslash; outside the spans, inline HTML or
  // a processing instruction, a backslash escape, and a run of `*` or `~` inside a word; and, on a line of prose
  // outside the spans, a `$`, which GitHub may read as math. A brace a shell would expand is `braced`'s.
  const encoded = textLines.filter((_, at) => {
    const line = outsideLines[at] ?? ""
    const raw = textLines[at] ?? ""
    // A character reference, and a format or default-ignorable character, as a soft hyphen, a zero-width space or a
    // variation selector, which shows as nothing: anywhere, a code block's line and an example's included. A control
    // character other than a tab, which a renderer may show as nothing. A carriage return, which a reader takes as a
    // line's end where the test reads one line, so that a span the test pairs across it could hide text a reader
    // shows as prose.
    if (/&#?\w+;/u.test(raw) || /[\p{Cf}\p{Default_Ignorable_Code_Point}\r]|(?!\t)\p{Cc}/u.test(raw)) return true
    // The frontmatter's YAML turns a backslash in a double-quoted scalar into another character, a span's too.
    if (at < frontEnd && raw.includes("\\")) return true
    // Every line, a block's too, with its examples blanked, so that a line the test reads as a block's, which a reader
    // may show as prose, hides no name.
    if (marksJoin(line)) return true
    const prose = outsideSpans(line)
    // In a block's line, a backslash before a letter, as a JSON escape, escapes nothing in prose either.
    const escapes = kinds[at] === "code" ? /\\[!-/:-@[-`{-~]/u.test(prose) : prose.includes("\\")
    return /<[A-Za-z/!?]/u.test(prose) || escapes || /[A-Za-z0-9](?:\*+|~+)[A-Za-z0-9]/u.test(prose)
      || (kinds[at] === "prose" && prose.includes("$"))
  })
  const braced = outsideLines.filter((line) =>
    [...line.matchAll(/\{[^{}\s]*(?:,|\.\.)[^{}\s]*\}/gu)].some((match) =>
      Result.isFailure(Result.try(() => JSON.parse(match[0]) as unknown))
    )
  )
  return {
    encoded,
    braced,
    unshown: rendered.filter((_, at) => (shownAt[at] ?? []).length === 0),
    unaccounted: [...new Set(unaccounted)],
    unfenced,
    odd,
    trailed,
    flags
  }
}

const reading = readingOf(skill)

/**
 * How many times a command of the parsing tree reached its handler, which
 * `accepts` reads: a flag that makes the parser act at once ends the run
 * before it, however it is spelled, as `--h` for `-h`.
 */
const reached = { count: 0 }

/**
 * The CLI's tree as the test parses with it: the same commands and flags,
 * from `xrio`'s public `subcommands`, each command that runs given a handler
 * that only counts that it ran (`reached`), so that the CLI's own parser
 * judges an example with no side effect; its configuration given empty, for
 * a flag's fallback.
 */
const parsingTree = (command: Command.Command.Any): Command.Command.Any => {
  if (command.subcommands.length === 0) {
    return Command.withHandler(command, () =>
      Effect.sync(() => {
        reached.count += 1
      }))
  }
  const children = command.subcommands.flatMap((group) => group.commands).map(parsingTree)
  return Arr.isReadonlyArrayNonEmpty(children)
    ? Command.make(command.name).pipe(Command.withSubcommands(children))
    : Command.make(command.name)
}

// The same tree as `xrio`'s, built from its own commands, typed as the CLI's, so that the services it needs are the
// CLI's, which the test gives as the CLI's own runs are given them; the test of their shapes keeps the two the same.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const parsing = parsingTree(xrio) as typeof xrio

/**
 * Whether the CLI's own parser accepts `args`, the words after `xrio`,
 * judged on the tree that runs none of the CLI's own handlers: it succeeds,
 * and its command's handler, the test's, runs, which no action and no error
 * lets it do.
 */
const accepts = (args: ReadonlyArray<string>) =>
  Effect.sync(() => {
    reached.count = 0
  }).pipe(
    Effect.andThen(Effect.exit(Command.runWith(parsing, { version: "0" })(args))),
    Effect.provide(NodeServices.layer),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
    Effect.map((exit) => EffectExit.isSuccess(exit) && reached.count === 1)
  )

/** Each command of a tree by its path, with the flags it takes, as `CommandSpec` resolves them. */
const shapeOf = (tree: Command.Command.Any): ReadonlyArray<string> =>
  commandsOf(tree).map(([path, spec]) =>
    `${[tree.name, ...path].join(" ")}: ${spec.flags.flatMap(typed).toSorted().join(" ")}`
  )

/**
 * Whether a listed exit code is one `xrio` gives, with its error type when
 * it has one: the Engine that cannot start ends with a code of its own, its
 * JSON error an internal one.
 */
const known = (item: { readonly code: number; readonly type: string | undefined }) =>
  item.type === undefined
    ? [0, engineRunning, engineNotRunning, interrupted].includes(item.code)
    : Object.entries(exitCodes).some(([type, code]) => type === item.type && code === item.code)
      || item.code === engineUnavailable && item.type === "internal"

describe("the skill file", () => {
  it("has the frontmatter the tools read: its name, as its folder is named, a description and the writer's mark", () => {
    assert.strictEqual(frontKeys["name"], "xrio")
    for (const folders of Object.values(skillFolders)) assert.strictEqual(folders.at(-1), "xrio")
    // The open format's bound on a description, which both tools read, as YAML gives it; and no other key, which the
    // test would not read.
    assert.isNotEmpty(description)
    assert.isAtMost(description.length, 1024)
    assert.deepStrictEqual(Object.keys(frontKeys), ["name", "description", "metadata"])
    assert.deepStrictEqual(frontKeys["metadata"], { "written-by": writtenBy })
    assert.isTrue(writtenUnchanged(stamped(skill)), `its frontmatter gives metadata.written-by as "${writtenBy}"`)
  })

  it("holds the line that says who wrote it once, which the stamp of what was written follows", () => {
    assert.lengthOf(skill.split(`  written-by: ${writtenBy}\n`), 2)
  })

  it("has a section for each command xrio runs, and none for a command it does not have", () => {
    assert.deepStrictEqual(difference(commandSections.keys(), runnable), none, "the command sections")
    assert.deepStrictEqual(headedTwice(lines), [], "commands with two sections")
  })

  it("holds no HTML comment, whose text the test does not read and the tools may", () => {
    assert.notInclude(skill, "<!--")
  })

  it("lists each command's own flags, and no flag the command does not take", () => {
    for (const path of runnable) {
      assert.deepStrictEqual(difference(listedFlags(sectionOf(path)), surfaceOf(path).own), none, `xrio ${path}`)
    }
  })

  it("gives xrio map's --max-depth item the words of its help, which say what a Map of depth 0 lists", () => {
    // Word for word for this flag alone, since both once promised the start URL at depth 0, which the include and
    // exclude rules decide, and either could go back to it alone. The other items word their flags apart from the help.
    const flag = Option.getOrThrow(CommandSpec.resolve(xrio, [xrio.name, "map"])).flags.find((each) =>
      each.name === "max-depth"
    )
    assert.exists(flag?.description)
    const item = sectionOf("map").lines.find((line) => line.startsWith("- `--max-depth`: "))
    assert.strictEqual(item, `- \`--max-depth\`: ${flag?.description}.`)
  })

  it("finds no flag of its own on xrio or on a command that groups others, which no section would list", () => {
    assert.deepStrictEqual(rootOwn, [])
    for (const [path, surface] of commands) {
      if (surface.subcommands.length > 0) assert.deepStrictEqual([...surface.own], [], `xrio ${path}`)
    }
  })

  it("finds each command taking every setting or none, as the file says of each with one link", () => {
    for (const [path, surface] of commands) assert.include([0, settings.size], surface.settingsTaken, `xrio ${path}`)
  })

  it("gives each value of a flag that takes one of several in that flag's item", () => {
    const items = sections.flatMap((section) => section.lines).filter((line) => line.startsWith("- `-"))
    assert.isNotEmpty([...choices])
    for (const [name, values] of choices) {
      if (!name.startsWith("--")) continue
      const item = items.find((line) => line.startsWith(`- \`${name}\``))
      assert.exists(item, name)
      for (const value of values) assert.include(item, `\`${value}\``, `${name} ${value}`)
      // And no word the item gives as a value is one the flag does not take (`madeUpValues`).
      assert.deepStrictEqual(madeUpValues(item ?? "", values), [], `${name}'s values`)
    }
  })

  it("links to the settings from each command that takes them, and from no other", () => {
    for (const path of runnable) {
      assert.strictEqual(
        sectionOf(path).lines.some((line) => line.includes("](#settings)")),
        surfaceOf(path).takesSettings,
        `whether xrio ${path} says it takes the settings`
      )
    }
  })

  it("lists in --search-backend's item the names the setting takes, and no other, as the setting's schema has them", () => {
    // The flag takes any text and checks it after the parser, so the test of a choice flag's values does not read it.
    const item = sectionNamed("Settings").lines.find((line) => line.startsWith("- `--search-backend`")) ?? ""
    const listed = /and no other: ([^;]+);/u.exec(item)?.[1]?.split(/, | or /u)
    const { backend } = Schema.decodeUnknownSync(
      Schema.Struct({
        search: Schema.Struct({
          properties: Schema.Struct({ backend: Schema.Struct({ enum: Schema.Array(Schema.String) }) })
        })
      })
    )(fileJsonSchema()["properties"]).search.properties
    assert.deepStrictEqual(listed, backend.enum)
  })

  it("says in --otlp-endpoint's item that without it no traces, metrics or logs are exported, and no more", () => {
    // The setting turns off the export alone: the release check, when it is on, and each Session's Exit IP check
    // still make their requests without a collector, so the item says what the setting itself governs, as its
    // description does.
    const item = sectionNamed("Settings").lines.find((line) => line.startsWith("- `--otlp-endpoint`: "))
    assert.strictEqual(
      item,
      "- `--otlp-endpoint`: An OpenTelemetry collector to send traces, metrics and logs to. "
        + "Without it, no traces, metrics or logs are exported."
    )
  })

  it("lists every setting's flag under Settings, and nothing else", () => {
    assert.deepStrictEqual(difference(listedFlags(sectionNamed("Settings")), settings), none, "the settings")
  })

  it("gives each error type with the code xrio exits with for it, and no code xrio does not give", () => {
    const listed = sectionNamed("Exit codes").lines.flatMap((line) => {
      const item = /^- \*\*(\d+)\*\*(?:, `([a-z_]+)`)?: /u.exec(line)
      return item?.[1] === undefined ? [] : [{ code: Number(item[1]), type: item[2] }]
    })
    for (const [type, code] of Object.entries(exitCodes)) {
      assert.isTrue(listed.some((item) => item.code === code && item.type === type), `${code}, ${type}`)
    }
    assert.deepStrictEqual(listed.filter((item) => !known(item)), [])
    // Each code xrio gives with no error type of its own, or with one beside the type's own code, is listed too.
    for (const code of [0, engineUnavailable, engineRunning, engineNotRunning, interrupted]) {
      assert.isTrue(listed.some((item) => item.code === code), `the exit code ${code}`)
    }
  })

  it("lists the flags every command takes, and nothing else", () => {
    assert.deepStrictEqual(difference(listedFlags(sectionNamed("Flags every command takes")), globals), none)
  })

  it("has every flag that takes no value take its negation, and no other flag one, as the rule it states says", () => {
    // The CLI as it is: each command's negations are its flags that take no value, `--no-` before each name, alone.
    for (const path of ["", ...commands.keys()]) {
      const spec = Option.getOrThrow(CommandSpec.resolve(xrio, ["xrio", ...(path === "" ? [] : path.split(" "))]))
      for (const flag of spec.flags) {
        assert.strictEqual(flag.negation !== undefined, flag.type._tag === "Boolean", `xrio ${path} --${flag.name}`)
        if (flag.negation !== undefined) {
          assert.strictEqual(flag.negation, `no-${flag.name}`, `xrio ${path} --${flag.name}`)
        }
      }
    }
  })

  it("says that a flag that takes no value has a negation, its name after no-, which turns it off, with one xrio has", () => {
    assert.isNotEmpty(negations)
    // The rule as one sentence that states it for every such flag, with an example of a negation xrio has beside the
    // flag it negates: a sentence that states its opposite, or only an exception, does not match.
    assert.isTrue(
      sectionNamed("Flags every command takes").lines.some((line) =>
        [...negations].some((negation) => statesNegation(line, negation))
      ),
      "a sentence: A flag that takes no value, such as `--x`, also has a negation, its name after `no-`, as `--no-x`, which turns it off"
    )
  })
})

/**
 * Whether `line` states the rule on negations for every flag that takes no
 * value, in these words, with `negation` as its example beside the flag it
 * negates: "A flag that takes no value, such as `--json`, also has a
 * negation, its name after `no-`, as `--no-json`, which turns it off".
 */
const statesNegation = (line: string, negation: string) =>
  line.includes(
    `A flag that takes no value, such as \`--${
      negation.slice("--no-".length)
    }\`, also has a negation, its name after \`no-\`, as \`${negation}\`, which turns it off`
  )

describe("the commands that group others", () => {
  it.effect("run no handler of their own, so that no section misses one: each shows its help and its subcommands", () =>
    Effect.gen(function*() {
      // `xrio` itself among them, whose subcommands are the commands of one word.
      const root = { subcommands: [...commands.keys()].filter((path) => !path.includes(" ")) }
      const groups = [["", root] as const, ...[...commands].filter(([, surface]) => surface.subcommands.length > 0)]
      assert.isNotEmpty(groups)
      for (const [path, surface] of groups) {
        const ran = yield* runXrio(path === "" ? [] : path.split(" "))
        assert.strictEqual(ran.code, 0, `xrio ${path}`)
        for (const subcommand of surface.subcommands) {
          assert.include(ran.stdout + ran.stderr, subcommand, `xrio ${path}`)
        }
        assert.include(ran.stdout + ran.stderr, "SUBCOMMANDS", `xrio ${path}`)
      }
    }))
})

describe("the test's walk of a command tree", () => {
  it("counts a flag scoped to one command, as every command's flags are scoped, among that command's own", () => {
    const scoped = GlobalFlag.Setting("scoped")({ flag: Flag.Boolean("scoped") })
    const tree = Command.make("tool").pipe(
      Command.withSubcommands([Command.make("one").pipe(Command.withGlobalFlags([scoped])), Command.make("two")])
    )
    const surfaces = surfacesOf(tree).commands
    assert.deepStrictEqual([...(surfaces.get("one")?.own ?? [])], ["--scoped"])
    assert.deepStrictEqual([...(surfaces.get("two")?.own ?? [])], [])
  })

  it("takes the flags that make the parser act at once from the tree, one scoped to one command too", () => {
    assert.deepStrictEqual([...actionFlags].toSorted(), [
      "--completions",
      "--h",
      "--help",
      "--no-help",
      "--no-version",
      "--no-wizard",
      "--v",
      "--version",
      "--wizard",
      "-h",
      "-v"
    ])
    const inspect = GlobalFlag.Action({
      flag: Flag.Boolean("inspect").pipe(Flag.withAlias("i")),
      run: () => Effect.void
    })
    const tree = Command.make("tool").pipe(
      Command.withSubcommands([Command.make("one").pipe(Command.withGlobalFlags([inspect]))])
    )
    const { actions } = surfacesOf(tree)
    for (const name of ["--inspect", "-i", "--i", "--no-inspect"]) assert.isTrue(actions.has(name), name)
  })
})

describe("the skill file's names and examples, on its raw text", () => {
  it("shows every example of the test's data exactly as the data renders it", () => {
    assert.deepStrictEqual(reading.unshown, [], "examples the file does not show as rendered")
  })

  it("shows no xrio example with an action flag or a $, and no xrio in any example's words but its program", () => {
    for (const example of examples) assert.deepStrictEqual(exampleProblems(example), [], render(example))
  })

  it.effect("shows only examples whose xrio commands the CLI's own parser accepts", () =>
    Effect.gen(function*() {
      for (const example of examples) assert.deepStrictEqual(yield* judgedBy(accepts)(example), [], render(example))
    }))

  it("follows no span of a command that takes a subcommand with a word, which could be a name the CLI lacks", () => {
    assert.deepStrictEqual(reading.trailed, [])
  })

  it("parses with a tree of the same commands and flags as the CLI's", () => {
    assert.deepStrictEqual(shapeOf(parsing), shapeOf(xrio))
  })

  it("names outside its examples only flags xrio has", () => {
    assert.isNotEmpty(reading.flags)
    assert.deepStrictEqual(reading.flags.filter((flag) => !everyFlag.has(flag)), [], "flags xrio does not have")
  })

  it("holds xrio only in an example, in a span that is exactly a command's path, or in a word of the test's data", () => {
    assert.deepStrictEqual(reading.unaccounted, [], "lines that hold xrio the test does not account for")
    for (const { word, why } of xrioWords) {
      assert.isNotEmpty(why, word)
      assert.include(skill, word, `the data's word ${word}, which the file must still hold`)
    }
  })

  it("holds in a shell's block only examples, and in another language's block neither xrio nor a flag", () => {
    assert.deepStrictEqual(reading.unfenced, [], "lines of a code block that are no example")
  })

  it("has no line with an odd count of backquotes, or a run its line does not close, so that no span runs across lines", () => {
    assert.deepStrictEqual(reading.odd, [])
  })

  it("holds no text a reader renders as another, as the test's comment lists, a brace a shell expands among them", () => {
    assert.deepStrictEqual(reading.encoded, [], "lines with text a reader renders as another")
    assert.deepStrictEqual(reading.braced, [], "lines with a brace a shell would expand")
  })
})

/** A skill file of a test's own, with `body` after a frontmatter that names it and its writer. */
const skillOf = (content: string) =>
  `---\nname: xrio\ndescription: Fetch pages.\nmetadata:\n  written-by: ${writtenBy}\n---\n\n${content}\n`

describe("the test's reading of a skill file of its own", () => {
  it("finds an example the file does not show, a flag xrio does not have, and xrio it does not account for", () => {
    const read = readingOf(skillOf("Run `xrio fetch --imaginary https://example.com/` or `--imaginary`, as xrio says."))
    assert.isNotEmpty(read.unshown)
    assert.deepStrictEqual(read.flags.filter((flag) => !everyFlag.has(flag)), ["--imaginary", "--imaginary"])
    assert.deepStrictEqual(read.unaccounted, [
      "Run `xrio fetch --imaginary https://example.com/` or `--imaginary`, as xrio says."
    ])
  })

  it("finds a flag and xrio in a comment, a quotation and a heading alike, and accounts for a command's path", () => {
    const read = readingOf(
      skillOf(
        "# xrio crawl --depth\n\n> Use --imaginary for it.\n\n<!-- run xrio crawl --deep -->\n\nSee `xrio fetch` and `xrio`."
      )
    )
    assert.deepStrictEqual(read.unaccounted, ["# xrio crawl --depth", "<!-- run xrio crawl --deep -->"])
    // A comment's closing `-->` is `--` before a mark, one word to the next blank.
    assert.deepStrictEqual(read.flags, ["--depth", "--imaginary", "--deep", "-->"])
  })

  it("finds a character reference, inline HTML, a brace a shell expands, and a flag in emphasis", () => {
    const read = readingOf(
      skillOf(
        "Run &#120;rio now.\n\nRun x<b></b>rio now.\n\nRun `x{r,a}io imaginary`.\n\nGive _--imaginary_ here.\n\nKeep `{\"a\":1,\"b\":2}`."
      )
    )
    assert.deepStrictEqual(read.encoded, ["Run &#120;rio now.", "Run x<b></b>rio now."])
    assert.deepStrictEqual(read.braced, ["Run `x{r,a}io imaginary`."])
    // Read with its emphasis, as `--imaginary_`, it is no flag xrio has either, and fails the test as one.
    assert.deepStrictEqual(read.flags.filter((flag) => !everyFlag.has(flag)), ["--imaginary_"])
  })

  it("finds a line of a shell's block that is no example, though it names nothing, as a pipe to sh", () => {
    assert.deepStrictEqual(readingOf(skillOf("```sh\nprintf 'x%sio imaginary' r | sh\n```")).unfenced, [
      "printf 'x%sio imaginary' r | sh"
    ])
  })

  it("passes a blank line of a shell's block, of blanks or tabs alone, and finds one of another space", () => {
    assert.deepStrictEqual(readingOf(skillOf("```sh\n \t\n```")).unfenced, [])
    assert.deepStrictEqual(readingOf(skillOf("```sh\n\u00A0\n```")).unfenced, ["\u00A0"])
  })

  it("finds a line between fences that is no example, and a line with an odd count of backquotes", () => {
    const read = readingOf(
      skillOf("```sh\nxrio fetch --json https://example.com/x\n```\n\n```json\n{ \"a\": 1 }\n```\n\nA lone ` here.")
    )
    assert.deepStrictEqual(read.unfenced, ["xrio fetch --json https://example.com/x"])
    assert.deepStrictEqual(read.odd, ["A lone ` here."])
  })

  it.effect("has the CLI's parser refuse what it refuses, and run nothing", () =>
    Effect.gen(function*() {
      for (
        const args of [
          ["fetch", "--imaginary", "https://example.com/"],
          ["fetch", "--format", "imaginary", "https://example.com/"],
          ["config", "schema", "--json"],
          ["skill", "install", "--no-force", "true"],
          ["key", "--", "NoSuchCommand"],
          ["crawl"],
          // An action ends the run before the handler, however it is spelled: `--h` acts as `-h` does.
          ["crawl", "--h", "--imaginary"],
          ["fetch", "--v"]
        ]
      ) assert.isFalse(yield* accepts(args), args.join(" "))
      // A file the example names need not exist: the parser judges it, and no handler runs but the test's own, which
      // counts that it ran.
      assert.isTrue(yield* accepts(["key", "new", "/nonexistent/folder/server.key"]))
    }))

  it("renders an argument plain, in double quotes for a $, or in single quotes, and a break before an argument", () => {
    assert.strictEqual(
      render({ commands: [["xrio", "fetch", "--wait-for-selector", "#a b", "<url>..."]], breaksBefore: [4] }),
      "xrio fetch --wait-for-selector '#a b' \\\n  <url>..."
    )
    assert.strictEqual(render({ commands: [["printf", "$X"], ["curl", "*"]], joined: "|" }), "printf \"$X\" | curl '*'")
  })

  it("counts an example only where it fills a whole span or whole lines, so the words after it are read", () => {
    const line = render({ commands: [["xrio", "fetch", "https://example.com/"]] })
    const read = readingOf(skillOf(`Run \`${line} --format pdf\` now.\n\n\`\`\`sh\n${line} --force\n\`\`\``))
    assert.deepStrictEqual(read.unaccounted, [`Run \`${line} --format pdf\` now.`, `${line} --force`])
    assert.deepStrictEqual(read.unfenced, [`${line} --force`])
  })

  it("counts a data word only in its place: the frontmatter's name as its line, not in a sentence", () => {
    assert.deepStrictEqual(readingOf(skillOf("Try this: name: xrio imaginary.")).unaccounted, [
      "Try this: name: xrio imaginary."
    ])
  })

  it("finds -json and --_imaginary shaped like flags, as the parser's lexer reads them", () => {
    // `-json` is the short flags `-j`, `-s`, `-o` and `-n`, as the lexer reads it, none of which xrio has.
    const read = readingOf(skillOf("Give -json or --_imaginary here."))
    assert.deepStrictEqual(read.flags, ["-j", "-s", "-o", "-n", "--_imaginary"])
  })

  it("finds a backslash escape and emphasis inside a word in prose, and counts offsets past a character of two units", () => {
    const read = readingOf(skillOf("Give \\-\\-imaginary here.\n\nRun x*r*io crawl."))
    assert.deepStrictEqual(read.encoded, ["Give \\-\\-imaginary here.", "Run x*r*io crawl."])
    // An emoji is two units of UTF-16: the flag after an example on the next line is still read.
    const line = render({ commands: [["xrio", "status"]] })
    assert.deepStrictEqual(readingOf(skillOf(`😀😀 \`${line}\`\n\nUse --imaginary here.`)).flags, ["--imaginary"])
  })

  it("fails to render an argument it cannot quote so that a shell gives it back", () => {
    assert.throws(() => render({ commands: [["xrio", "fetch", "--wait-for-text", "it's ready"]] }))
    assert.throws(() => render({ commands: [["xrio", "fetch", "--wait-for-text", "a' --imaginary 'b"]] }))
    assert.throws(() => render({ commands: [["printf", "$X \"y\""]] }))
  })

  it("finds a command headed twice with a tab after its #s, or with closing #s", () => {
    assert.deepStrictEqual(headedTwice(["###\t`xrio config schema`", "", "### `xrio config schema` ###", ""]), [
      "config schema"
    ])
  })

  it("counts an example only in a span of one backquote at each end, so a longer span is read", () => {
    const line = render({ commands: [["xrio", "fetch", "https://example.com/"]] })
    const text = `Run \`\`${line}\`printf ''\` --tool claude\`\` now.`
    assert.deepStrictEqual(readingOf(skillOf(text)).unaccounted, [text])
  })

  it("finds in an example's data an action flag in a run of short flags, a $, and xrio run by another program", () => {
    assert.deepStrictEqual(exampleProblems({ commands: [["xrio", "fecth", "-vz"]] }), ["the action flag -v"])
    assert.deepStrictEqual(exampleProblems({ commands: [["xrio", "fetch", "-hz"]] }), ["the action flag -h"])
    assert.deepStrictEqual(exampleProblems({ commands: [["sh", "-c", "xrio crawl"]] }), [
      "the program sh, which the test does not name",
      "xrio in xrio crawl"
    ])
    // A shell takes out quotes and backslashes, and runs any substitution but `cat`'s it is given.
    assert.deepStrictEqual(exampleProblems({ commands: [["printf", "%s\\n", "x\"\"rio", "$(x\\rio crawl)"]] }), [
      "a substitution other than cat's in $(x\\rio crawl)",
      "xrio in x\"\"rio",
      "xrio in $(x\\rio crawl)"
    ])
    assert.deepStrictEqual(exampleProblems({ commands: [["printf", "%s\\n", "$(xrio crawl)"]] }), [
      "a substitution other than cat's in $(xrio crawl)",
      "xrio in $(xrio crawl)"
    ])
    assert.deepStrictEqual(
      exampleProblems({ commands: [["xrio", "fetch", "$(printf -- --imaginary)", "https://example.com/"]] }),
      [
        "a $ in $(printf -- --imaginary)"
      ]
    )
    // A word in which xrio runs on into a name is no command, and a flag after `--` is an argument.
    assert.deepStrictEqual(
      exampleProblems({ commands: [["mkdir", "~/xrio-keys"], ["xrio", "key", "new", "--", "-h"]] }),
      []
    )
  })

  it("reads each word that starts with - as the lexer does, -2x, -=x, ---imaginary and -f. among them", () => {
    const read = readingOf(skillOf("Give `-2x`, `-=x`, `---imaginary` or `-f.` here, and -f at a sentence's end: -f."))
    // A sentence's mark after a word is the lexer's to read, as `-f.` gives `-.` at a sentence's end too.
    // The line's prose is read before its spans.
    assert.deepStrictEqual(read.flags, ["-f", "-f", "-.", "-2", "-x", "-", "---imaginary", "-f", "-."])
    // A word starts at a `-` after anything but a letter, a digit or a `-`: a typographic quote, `\\`, `:` and `=`.
    assert.deepStrictEqual(
      readingOf(skillOf(
        "Give \u201C--imaginary\u201D for JSON.\n\nUse `\\--imaginary` or `OPTS=--imaginary`.\n\n"
          + "Option:--imaginary is required.\n\nRun it with -? for its help."
      )).flags,
      // A word runs to the next blank, the closing quote with it: `--imaginary”`, which fails as well.
      ["--imaginary”", "--imaginary", "--imaginary", "--imaginary", "-?"]
    )
    // A `-` inside a word, as a date's or a name's, starts none.
    assert.deepStrictEqual(flagsNamed("On 2026-11-28, ~/xrio-keys and UTF-8."), [])
  })

  it("blanks an example's text by UTF-16 units, an emoji inside it too, so that later offsets stay", () => {
    const text = "a😀b `x` --imaginary"
    assert.strictEqual(blanked(text, [[0, 4]]).length, text.length)
    assert.deepStrictEqual(flagsNamed(blanked(text, [[0, 4]])), ["--imaginary"])
  })

  it("finds a synopsis in a shell's block, where its <name> would be a redirection, and strong emphasis inside a word", () => {
    assert.deepStrictEqual(readingOf(skillOf("```sh\nxrio key new <file>\n```")).unfenced, ["xrio key new <file>"])
    assert.deepStrictEqual(readingOf(skillOf("Run x**r**io crawl.")).encoded, ["Run x**r**io crawl."])
  })

  it("finds a processing instruction and a link that touches a word, which a reader drops or joins into a name", () => {
    assert.deepStrictEqual(readingOf(skillOf("Run x<??>rio crawl.\n\nRun [x](#settings)rio crawl.")).encoded, [
      "Run x<??>rio crawl.",
      "Run [x](#settings)rio crawl."
    ])
    // A link between blanks or punctuation, as the file's are, joins nothing.
    assert.deepStrictEqual(
      readingOf(skillOf("See [the settings](#settings), or [Exit codes](#exit-codes).")).encoded,
      []
    )
  })

  it("reads a block of another shell, or one whose info string has more after its first word, as a shell's", () => {
    for (const opening of ["```zsh", "```fish", "```sh title=\"x\""]) {
      assert.deepStrictEqual(readingOf(skillOf(`${opening}\nprintf 'x%sio imaginary' r | sh\n\`\`\``)).unfenced, [
        "printf 'x%sio imaginary' r | sh"
      ], opening)
    }
  })

  it("pairs a span's backquotes run with run, so that a span of one inside a span of two counts as no example", () => {
    const line = render({ commands: [["xrio", "fetch", "https://example.com/"]] })
    const read = readingOf(skillOf(`Give \`\`echo \`${line}\` --tool claude\`\` to it.`))
    assert.deepStrictEqual(read.unaccounted, [`Give \`\`echo \`${line}\` --tool claude\`\` to it.`])
    assert.deepStrictEqual(codeSpans("a ``b `c` d`` e `f`").map(({ ticks, inner }) => [ticks, inner]), [
      [2, "b `c` d"],
      [1, "f"]
    ])
    // A run that nothing closes is text, and a later run is read after it.
    assert.deepStrictEqual(codeSpans("a `` b `c`").map(({ inner }) => inner), ["c"])
  })

  it("finds a reference link that touches a word, as `[x]rio` renders xrio", () => {
    assert.deepStrictEqual(readingOf(skillOf("Run [x]rio crawl.\n\n[x]: #settings")).encoded, ["Run [x]rio crawl."])
  })

  it("reads a flag after a quotation's > and a run of hyphens alone, but for the frontmatter's delimiters", () => {
    assert.deepStrictEqual(
      readingOf(skillOf(">--imaginary turns the wait off.\n\nPass `---` for plain output, or give -? or --.")).flags,
      ["--imaginary", "-?", "--.", "---"]
    )
    // The frontmatter's lines of hyphens give none, by where they stand; a table's, or one after a `:`, does.
    assert.deepStrictEqual(readingOf(skillOf("| a |\n| --- |\n\nGive :--- here.")).flags, ["---", "---"])
    // A list's `-`, and `-` or `--` before a blank, give none; `--` before a mark is read to the next blank.
    assert.deepStrictEqual(flagsNamed("- a -- b\nUse the option `--[` here, or --["), ["--[", "--["])
  })

  it("opens a block only at a fence at a line's start, with no backquote after it", () => {
    const read = readingOf(skillOf("    ```json\nx<b></b>rio imaginary\n    ```"))
    assert.deepStrictEqual(read.encoded, ["x<b></b>rio imaginary"])
    assert.deepStrictEqual(readingOf(skillOf("``` `x`\nx<b></b>rio imaginary")).encoded, ["x<b></b>rio imaginary"])
    // How each line is read: a fence after blanks, or with a backquote after it, opens no block.
    assert.deepStrictEqual(kindsOf(["    ```json", "x", "    ```"]), ["prose", "prose", "prose"])
    assert.deepStrictEqual(kindsOf(["``` `x`", "y"]), ["prose", "prose"])
    assert.deepStrictEqual(kindsOf(["```json", "x", "```"]), ["fence", "code", "fence"])
  })

  it("finds a run of ~ inside a word, which strikes through part of it", () => {
    assert.deepStrictEqual(readingOf(skillOf("Run x~~r~~io crawl.\n\nKeep it in ~/xrio-keys.")).encoded, [
      "Run x~~r~~io crawl."
    ])
  })

  it("finds a link whose destination holds parentheses, and a span, touching a word", () => {
    assert.deepStrictEqual(readingOf(skillOf("Run [x](#a(b))rio crawl.\n\nRun x`r`io crawl.")).encoded, [
      "Run [x](#a(b))rio crawl.",
      "Run x`r`io crawl."
    ])
    // A span between blanks or punctuation, as the file's, touches none.
    assert.deepStrictEqual(readingOf(skillOf("Give `--json`, or (`--format`).")).encoded, [])
  })

  it("reads every block but one of a language of data as a shell's, in any case", () => {
    for (const opening of ["```Bash", "```tcsh", "```pwsh", "```{.sh}", "```text"]) {
      assert.deepStrictEqual(readingOf(skillOf(`${opening}\nprintf 'x%sio imaginary' r | sh\n\`\`\``)).unfenced, [
        "printf 'x%sio imaginary' r | sh"
      ], opening)
    }
    assert.deepStrictEqual(readingOf(skillOf("```JSON\n{\"a\": 1}\n```")).unfenced, [])
  })

  it("credits no example in a fence's info string, and fails a run of backquotes its line does not close", () => {
    const line = render({ commands: [["xrio", "fetch", "https://example.com/"]] })
    const fenced = readingOf(skillOf(`~~~sh \`${line}\`\n~~~`))
    assert.include(fenced.unshown, line)
    assert.deepStrictEqual(fenced.unaccounted, [`~~~sh \`${line}\``])
    // A span of two that Markdown closes on the next line: its first line is refused, its runs unclosed there.
    const wrapped = `Give \`\`echo \`${line}\` --tool`
    assert.deepStrictEqual(readingOf(skillOf(`${wrapped}\nclaude\`\` to it.`)).odd, [wrapped, "claude`` to it."])
  })

  it("finds a flag after a word's =, a substitution other than cat's of one file, and a format character", () => {
    assert.deepStrictEqual(readingOf(skillOf("Give `--json=--imaginary` here.")).flags, ["--json", "--imaginary"])
    assert.deepStrictEqual(exampleProblems({ commands: [["printf", "%s", "$(cat /dev/null; pwd)"]] }), [
      "a substitution other than cat's in $(cat /dev/null; pwd)"
    ])
    assert.deepStrictEqual(
      exampleProblems({ commands: [["printf", "%s", "$(cat \"$STATE_DIRECTORY/engine.key\")"]] }),
      []
    )
    assert.deepStrictEqual(readingOf(skillOf("Run x\u00ADrio crawl.\n\nRun x\u200Brio crawl.")).encoded, [
      "Run x\u00ADrio crawl.",
      "Run x\u200Brio crawl."
    ])
  })

  it.effect("gives an example its guard refuses to no parser, so that its action never runs", () =>
    Effect.gen(function*() {
      const parsed = { count: 0 }
      const counting = () =>
        Effect.sync(() => {
          parsed.count += 1
          return true
        })
      assert.deepStrictEqual(yield* judgedBy(counting)({ commands: [["xrio", "fetch", "--wizard"]] }), [
        "the action flag --wizard"
      ])
      assert.strictEqual(parsed.count, 0)
      assert.deepStrictEqual(yield* judgedBy(counting)({ commands: [["xrio", "status"]] }), [])
      assert.strictEqual(parsed.count, 1)
      assert.deepStrictEqual(yield* judgedBy(() => Effect.succeed(false))({ commands: [["xrio", "crawl"]] }), [
        "refused: xrio crawl"
      ])
    }))

  it("reads a word to the next blank, in prose and in a span alike, so a mark inside one does not end it", () => {
    // The line's prose is read before its spans.
    assert.deepStrictEqual(readingOf(skillOf("Give `-h,z` here, or -h,z.")).flags, [
      "-h",
      "-,",
      "-z",
      "-.",
      "-h",
      "-,",
      "-z"
    ])
  })

  it("finds a format or default-ignorable character on a code block's line too", () => {
    const read = readingOf(skillOf("```json\n{\"next\": \"x\u200Brio crawl\"}\n```\n\nRun x\uFE0Frio crawl."))
    assert.deepStrictEqual(read.encoded, ["{\"next\": \"x\u200Brio crawl\"}", "Run x\uFE0Frio crawl."])
  })

  it("takes a short name after two dashes, as --h, as the flag it names", () => {
    const { flags } = readingOf(skillOf("Give --h or --v here."))
    assert.deepStrictEqual(flags, ["--h", "--v"])
    for (const flag of flags) assert.isTrue(everyFlag.has(flag), flag)
  })

  it("finds a span after a - or before one, which renders as one word with it, as --`imaginary`", () => {
    assert.deepStrictEqual(
      readingOf(skillOf("Use --`imaginary` for plain output.\n\nGive -`z`, or `--json`-like.")).encoded,
      [
        "Use --`imaginary` for plain output.",
        "Give -`z`, or `--json`-like."
      ]
    )
  })

  it("finds a backslash anywhere in the frontmatter, which YAML turns into another character", () => {
    const text =
      `---\nname: xrio\ndescription: "Run \`x\\x72io crawl\`."\nmetadata:\n  written-by: ${writtenBy}\n---\n\nBody.\n`
    assert.deepStrictEqual(readingOf(text).encoded, ["description: \"Run `x\\x72io crawl`.\""])
  })

  it("reads a word to the next blank, so a brace after a flag's name is part of it", () => {
    assert.deepStrictEqual(readingOf(skillOf("Use --json{fast} for output.")).flags, ["--json{fast}"])
  })

  it("closes a block at a closing fence after up to three blanks, and reads a block's lines for text rendered as another", () => {
    const read = readingOf(skillOf("~~~json\n{\"status\": 200}\n  ~~~\n\nRun x<b></b>rio crawl to fetch a whole site."))
    assert.deepStrictEqual(read.encoded, ["Run x<b></b>rio crawl to fetch a whole site."])
    // A line the test reads as a block's, which a reader may show as prose, is read for such text too; a JSON
    // escape, a backslash before a letter, escapes nothing in prose either, and passes.
    assert.deepStrictEqual(
      readingOf(skillOf("~~~json\nRun x<b></b>rio crawl.\n\"a\\nb\"\n\\-\\-imaginary\n~~~")).encoded,
      [
        "Run x<b></b>rio crawl.",
        "\\-\\-imaginary"
      ]
    )
    // A no-break space after the run closes none, so the block runs on and its span shows no example.
    const line = render({ commands: [["xrio", "fetch", "https://example.com/"]] })
    const open = readingOf(skillOf(`~~~json\n~~~\u00A0\n\n\`${line}\``))
    assert.include(open.unshown, line)
    assert.include(open.unfenced, `\`${line}\``)
    // How each line is read: a closing fence after up to three blanks closes the block, one after four does not, and
    // one with a no-break space after its run does not.
    assert.deepStrictEqual(kindsOf(["~~~json", "x", "  ~~~", "y"]), ["fence", "code", "fence", "prose"])
    assert.deepStrictEqual(kindsOf(["~~~json", "x", "    ~~~", "y"]), ["fence", "code", "code", "code"])
    assert.deepStrictEqual(kindsOf(["~~~json", "~~~\u00A0", "y"]), ["fence", "code", "code"])
  })

  it("finds a carriage return, across which the test would pair a span a reader shows as prose", () => {
    const text = "~~~json\n{}\n~~~\r`\r\rRun x<b></b>rio crawl.\r\r`\n~~~"
    assert.deepStrictEqual(readingOf(skillOf(text)).encoded, ["~~~\r`\r\rRun x<b></b>rio crawl.\r\r`"])
  })

  it("follows a span of a command that takes a subcommand by no 's, and reads its next character on to a mark that starts no word, or a paragraph's end", () => {
    const refused = [
      "Run `xrio` crawl.",
      "Run `xrio key` nwe.",
      "Run `xrio`  crawl.",
      "Run `xrio key`\tnwe.",
      "Run `xrio` *crawl* to fetch.",
      "Run `xrio` `crawl`.",
      "Run `xrio`\ncrawl to fetch a whole site.",
      "Run `xrio`\n\u00A0\ncrawl to fetch a whole site.",
      "Run `xrio`' crawl to fetch.",
      "Run `xrio`\u2019 crawl to fetch.",
      "Use `xrio`'s crawl to fetch a whole site.",
      "Run `xrio key`'s nwe for a key.",
      "Use `xrio`'s help.",
      // A mark that starts a word, which the CLI would read as a subcommand's name.
      "Run `xrio` .status to check the Engine.",
      "Run `xrio`.status to check the Engine.",
      "Run `xrio key`:nwe for a key.",
      "Run `xrio` .\"status\" to check the Engine.",
      "Run `xrio` .'crawl' to fetch.",
      "Run `xrio` ,\"crawl\" to fetch.",
      "Run `xrio` .\u201Dstatus to check the Engine."
    ]
    assert.deepStrictEqual(readingOf(skillOf(refused.join("\n\n"))).trailed, refused.map((each) => each.split("\n")[0]))
    // A description that YAML folds joins its lines, as a paragraph does.
    const folded = `---\nname: xrio\ndescription: Fetch pages with \`xrio\`\n  crawl, through a browser.\nmetadata:\n`
      + `  written-by: ${writtenBy}\n---\n\nBody.\n`
    assert.deepStrictEqual(readingOf(folded).trailed, ["description: Fetch pages with `xrio`"])
    // YAML folds a blank line between two of the description's lines into one line break, so it joins them too.
    assert.deepStrictEqual(readingOf(folded.replace("`xrio`\n", "`xrio`\n\n")).trailed, [
      "description: Fetch pages with `xrio`"
    ])
    const passed = [
      "Run `xrio`, or `xrio fetch` with a URL.",
      "## `xrio key`",
      "It makes keys (`xrio key`).",
      "Run `xrio`. Then `xrio`: or `xrio`; this.",
      // Marks in a row, and a quote after one.
      "It makes keys (`xrio key`). Then \"`xrio`.\" ends a quote.",
      // The mark is the next character that is not white space, after blanks or on the next line.
      "Run `xrio` , or this.",
      "Run `xrio`\n, or this.",
      "Before a fence, `xrio`\n```json\n{}\n```",
      "At the file's end, `xrio`"
    ]
    assert.deepStrictEqual(readingOf(skillOf(passed.join("\n\n"))).trailed, [])
    // A span that ends the file itself, with no line after it.
    assert.deepStrictEqual(readingOf(`${skillOf("Body.").trimEnd()}\n\nAt the file's end, \`xrio\``).trailed, [])
  })

  it("finds a span ending in a dash run into emphasis, which renders as one word with it, as `--`*imaginary*", () => {
    const text =
      "Use `--`*imaginary* for output.\n\nUse `--`[imaginary](#settings) for output.\n\nGive **`--json`** here."
    assert.deepStrictEqual(readingOf(skillOf(text)).encoded, [
      "Use `--`*imaginary* for output.",
      "Use `--`[imaginary](#settings) for output."
    ])
  })

  it("fails two inline elements that meet with nothing between them, which render as one word", () => {
    const refused = [
      "Use ` -- `*imaginary* for output.",
      "Use `--`*[imaginary](#settings)* for output.",
      "Run `x`[rio](#settings) crawl to fetch a whole site.",
      "Run *x*[rio](#settings) crawl to fetch a whole site.",
      "Run [x](#settings)[rio](#settings) crawl to fetch a whole site.",
      "Run [x](#settings \"t\")[rio](#settings \"t\") crawl to fetch a whole site.",
      "Run [x][s][rio][s] crawl to fetch a whole site.",
      "Run [x](<#a b>)[rio](<#a b>) crawl to fetch a whole site.",
      // A parenthesis in a title or in a destination in angle brackets, which a reader does not balance.
      "Run [x](#a \"t)\")rio crawl.",
      "Run [x](#a \"(t\")rio crawl.",
      "Run [x](<#a(>)rio crawl."
    ]
    assert.deepStrictEqual(readingOf(skillOf(refused.join("\n\n"))).encoded, refused)
    // Marks `marksJoin` passes, and the file may write: a span in bold, in a link, in parentheses, and each before a
    // mark. None is a group's span, as `` `xrio` ``, which `trailed` fails before a `]`.
    const passed = [
      "- **`--json`** writes the response.",
      "See [`--json`](#exit-codes), or (`--format`).",
      "Give `--format`, `-f`: what to write; `--json`'s output."
    ]
    const marked = readingOf(skillOf(passed.join("\n\n")))
    assert.deepStrictEqual(marked.encoded, [])
    assert.deepStrictEqual(marked.trailed, [])
  })

  it("fails a $ on a line of prose outside a span, which GitHub may read as math, and passes one in a span or a block", () => {
    assert.deepStrictEqual(readingOf(skillOf("Run $x$rio crawl.")).encoded, ["Run $x$rio crawl."])
    assert.deepStrictEqual(
      readingOf(skillOf("Give `$XDG_CONFIG_HOME` a path.\n\n~~~sh\necho \"$HOME\"\n~~~")).encoded,
      []
    )
  })

  it("reads a block's lines for inline elements that meet, and fails a control character but a tab", () => {
    assert.deepStrictEqual(readingOf(skillOf("~~~json\nRun [x](#settings)[rio](#settings) crawl.\n~~~")).encoded, [
      "Run [x](#settings)[rio](#settings) crawl."
    ])
    assert.deepStrictEqual(readingOf(skillOf("Run x\u0001rio crawl.\n\nA\ttab passes.")).encoded, [
      "Run x\u0001rio crawl."
    ])
  })
})
