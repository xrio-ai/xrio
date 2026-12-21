// SPDX-License-Identifier: AGPL-3.0-only
/**
 * No shell test of the release scripts or of the browser's tools pipes a
 * command into a reader that can exit before its input ends: `head`; `grep`
 * told to stop at a match (`-q`, `-m`, `-l`, `-L` or their long forms); `sed`
 * with a script that quits (`q` or `Q`); or `awk` with a program that calls
 * `exit`. These tests run under `set -o pipefail`, or are sourced by one that
 * does. Once such a reader has what it needs it exits, and a writer still
 * writing then dies on the closed pipe, of SIGPIPE or of the write error it
 * reports, so the pipeline fails although the reader found its line. Whether
 * the writer is still writing depends on how much it writes and when, so the
 * failure comes and goes: a sorted list of files cut to its first line with
 * `head -n 1` failed a CI run so, with "sort: write failed: 'standard
 * output': Broken pipe". A test instead captures the writer's output first,
 * and reads it from a variable or a here-string, or gives the reader a file.
 *
 * The check reads each script's text as the shell splits it into commands
 * and words, and runs nothing. It reads quotes, escapes, line continuations,
 * command and process substitutions, whose commands it reads too,
 * here-documents, whose bodies it skips, redirections, and the assignments
 * and `env` or `command` before a command's name. Quoted text is text: a
 * command given to `bash -c` as a string is not read, since that shell runs
 * without `pipefail` unless the string sets it. A `|` in a `case` pattern is
 * read as a pipe, and `case` is not otherwise read: no shell test has such a
 * pattern naming one of the readers above.
 */
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { skipsOutsideCheckout, trackedFiles } from "./GitCheckout.ts"

/** The repository's root, above this file's folder. */
const root = fileURLToPath(new URL("../", import.meta.url))

/** The shell tests this check holds: those of the release scripts and of the browser's tools, with their fixtures. */
const isShellTest = (file: string) => /^(?:infra\/release|browser\/tools)\/(?:test[^/]*|fixtures\/.+)\.sh$/u.test(file)

/** A simple command of a script: its words as the shell passes them, the line its first word is on, and whether a pipe feeds it. */
interface Command {
  readonly words: ReadonlyArray<string>
  readonly line: number
  readonly piped: boolean
}

/**
 * The simple commands of `text`, a shell script, those in command and process
 * substitutions among them. A substitution stands in its word as `x`, since
 * what it gives cannot be read from the text.
 */
const commandsOf = (text: string): Array<Command> => {
  const commands: Array<Command> = []
  const hereDocuments: Array<{ readonly delimiter: string; readonly tabs: boolean }> = []
  let index = 0
  let line = 1
  const peek = (offset = 0) => text.charAt(index + offset)
  const advance = () => {
    const char = text.charAt(index)
    index += 1
    if (char === "\n") line += 1
    return char
  }
  /** Skips the bodies of the here-documents the line just ended opened, each up to its delimiter's line. */
  const skipHereDocuments = () => {
    for (let next = hereDocuments.shift(); next !== undefined; next = hereDocuments.shift()) {
      while (index < text.length) {
        const end = text.indexOf("\n", index)
        const body = text.slice(index, end === -1 ? text.length : end)
        index = end === -1 ? text.length : end + 1
        if (end !== -1) line += 1
        if ((next.tabs ? body.replace(/^\t+/u, "") : body) === next.delimiter) break
      }
    }
  }
  /** The text of `${ ... }`, from its `{`, braces inside it counted. */
  const braced = () => {
    let depth = 0
    let read = ""
    while (index < text.length) {
      const char = advance()
      read += char
      if (char === "\\") read += advance()
      else if (char === "{") depth += 1
      else if (char === "}" && --depth === 0) break
    }
    return read
  }
  /** The text of a double-quoted string, after its opening quote, with its substitutions read as code. */
  const doubleQuoted = () => {
    let read = ""
    while (index < text.length) {
      const char = advance()
      if (char === "\"") break
      if (char === "\\") {
        const next = advance()
        if (next !== "\n") read += "$`\"\\".includes(next) ? next : `\\${next}`
      } else if (char === "$" && peek() === "(") {
        advance()
        code(")")
        read += "x"
      } else if (char === "$" && peek() === "{") {
        read += `$${braced()}`
      } else if (char === "`") {
        code("`")
        read += "x"
      } else {
        read += char
      }
    }
    return read
  }
  /** Reads a here-document's `<<` or `<<-` and its delimiter word, whose body starts after the line ends. */
  const hereDocument = () => {
    index += 2
    const tabs = peek() === "-"
    if (tabs) index += 1
    while (peek() === " " || peek() === "\t") index += 1
    let delimiter = ""
    while (index < text.length && !/[\s;&|<>()]/u.test(peek())) {
      const char = advance()
      if (char === "'" || char === "\"") {
        const end = text.indexOf(char, index)
        delimiter += text.slice(index, end === -1 ? text.length : end)
        index = end === -1 ? text.length : end + 1
      } else if (char === "\\") {
        delimiter += advance()
      } else {
        delimiter += char
      }
    }
    hereDocuments.push({ delimiter, tabs })
  }
  /** Reads code up to `close`, the `)` or the backquote that ends a substitution, or to the text's end. */
  const code = (close: string | undefined): void => {
    let words: Array<string> = []
    let word: string | undefined
    let wordLine = line
    let start = line
    let piped = false
    let depth = 0
    const add = (read: string) => {
      if (word === undefined) wordLine = line
      word = (word ?? "") + read
    }
    const endWord = () => {
      if (word === undefined) return
      if (words.length === 0) start = wordLine
      words.push(word)
      word = undefined
    }
    const endCommand = (pipe: boolean) => {
      endWord()
      if (words.length > 0) commands.push({ words, line: start, piped })
      words = []
      piped = pipe
    }
    while (index < text.length) {
      const char = peek()
      if (char === close && (close === "`" || depth === 0)) {
        advance()
        break
      }
      if (char === "\\") {
        advance()
        const next = advance()
        if (next !== "\n") add(next)
      } else if (char === "'") {
        advance()
        const end = text.indexOf("'", index)
        const quoted = text.slice(index, end === -1 ? text.length : end)
        add(quoted)
        line += quoted.split("\n").length - 1
        index = end === -1 ? text.length : end + 1
      } else if (char === "\"") {
        add("")
        advance()
        add(doubleQuoted())
      } else if (char === "`") {
        advance()
        add("")
        code("`")
        add("x")
      } else if (char === "$" && peek(1) === "(" && peek(2) === "(") {
        // Arithmetic, in which `|` is a bitwise or.
        const end = text.indexOf("))", index)
        add(text.slice(index, end === -1 ? text.length : end + 2))
        index = end === -1 ? text.length : end + 2
      } else if ((char === "$" || char === "<" || char === ">") && peek(1) === "(") {
        index += 2
        add("")
        code(")")
        add("x")
      } else if (char === "$" && peek(1) === "{") {
        advance()
        add(`$${braced()}`)
      } else if (char === "#" && word === undefined) {
        while (index < text.length && peek() !== "\n") index += 1
      } else if (char === " " || char === "\t") {
        advance()
        endWord()
      } else if (char === "\n") {
        advance()
        endCommand(false)
        skipHereDocuments()
      } else if (char === "|") {
        advance()
        if (peek() === "|") {
          advance()
          endCommand(false)
        } else {
          if (peek() === "&") advance()
          endCommand(true)
          // A pipe may end its line: the command it feeds is on the next.
          while (/[ \t\n]/u.test(peek()) || (peek() === "\\" && peek(1) === "\n")) {
            if (advance() === "\n") skipHereDocuments()
          }
        }
      } else if (char === "&" && !(word ?? "").endsWith(">") && !(word ?? "").endsWith("<") && peek(1) !== ">") {
        advance()
        if (peek() === "&") advance()
        endCommand(false)
      } else if (char === ";") {
        while (peek() === ";" || peek() === "&") advance()
        endCommand(false)
      } else if (char === "(") {
        advance()
        depth += 1
        endCommand(false)
      } else if (char === ")") {
        advance()
        depth = Math.max(0, depth - 1)
        endCommand(false)
      } else if (char === "<" && peek(1) === "<" && peek(2) === "<") {
        // A here-string: its word follows, and no body.
        index += 3
        add("<<<")
      } else if (char === "<" && peek(1) === "<") {
        endWord()
        hereDocument()
      } else {
        add(advance())
      }
    }
    endCommand(false)
  }
  code(undefined)
  return commands
}

/** A redirection's word, as `2>&1`, `>"$log"` or `<<<x`; given alone, its target is the next word. */
const redirection = /^(?:\d*|&)(?:<<<|>>|>&|<&|<>|>|<)/u

/** `words` without their redirections and the targets given apart from them. */
const withoutRedirections = (words: ReadonlyArray<string>): Array<string> => {
  const kept: Array<string> = []
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? ""
    const operator = redirection.exec(word)
    if (operator === null) kept.push(word)
    else if (operator[0] === word) index += 1
  }
  return kept
}

/** Whether `script`, a sed script, has a `q` or `Q` command, read past its addresses and the arguments of its other commands. */
const sedQuits = (script: string): boolean => {
  let index = 0
  const at = () => script.charAt(index)
  const skipWhile = (pattern: RegExp) => {
    while (index < script.length && pattern.test(at())) index += 1
  }
  /** Skips past the next `delimiter` not escaped with a backslash. */
  const skipDelimited = (delimiter: string) => {
    while (index < script.length) {
      const char = at()
      index += 1
      if (char === "\\") index += 1
      else if (char === delimiter) return
    }
  }
  /** Skips one address, if one is there: a line number, `$`, `+n` or `~n` after a comma, or a regular expression. */
  const skipAddress = () => {
    const char = at()
    if (/[\d+~]/u.test(char)) {
      index += 1
      skipWhile(/[\d~]/u)
    } else if (char === "$") {
      index += 1
    } else if (char === "/" || char === "\\") {
      if (char === "\\") index += 1
      const delimiter = at()
      index += 1
      skipDelimited(delimiter)
      skipWhile(/[IM]/u)
    }
  }
  while (index < script.length) {
    skipWhile(/[\s;{}]/u)
    if (index >= script.length) break
    skipAddress()
    skipWhile(/[ \t]/u)
    if (at() === ",") {
      index += 1
      skipWhile(/[ \t]/u)
      skipAddress()
    }
    skipWhile(/[ \t!]/u)
    const command = at()
    index += 1
    if (command === "q" || command === "Q") return true
    if (command === "s" || command === "y") {
      const delimiter = at()
      index += 1
      skipDelimited(delimiter)
      skipDelimited(delimiter)
      // Flags, a `w` flag's file name among them, run to the command's end.
      skipWhile(/[^;\n}]/u)
    } else if ("btT".includes(command) && command !== "") {
      skipWhile(/[^;\n]/u)
    } else if ("aicrRwWe:#".includes(command) && command !== "") {
      skipWhile(/[^\n]/u)
    }
  }
  return false
}

/** The options of grep that stop it at a match, and those that take a value, as short letters and long names. */
const grepStops = { short: "qlLm", long: ["quiet", "silent", "max-count", "files-with-matches", "files-without-match"] }
const grepValues = {
  short: "efABCdD",
  long: [
    "regexp",
    "file",
    "after-context",
    "before-context",
    "context",
    "directories",
    "devices",
    "label",
    "include",
    "exclude",
    "exclude-dir",
    "exclude-from",
    "group-separator"
  ]
}

/** Whether grep's arguments `args` stop it at a match, read as grep reads options, before `--` and wherever else they stand. */
const grepStopsEarly = (args: ReadonlyArray<string>): boolean => {
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? ""
    if (word === "--") return false
    if (word.startsWith("--")) {
      const [name = "", value] = word.slice(2).split("=", 2)
      if (grepStops.long.includes(name)) return true
      if (grepValues.long.includes(name) && value === undefined) index += 1
    } else if (word.startsWith("-") && word.length > 1) {
      for (let letter = 1; letter < word.length; letter += 1) {
        const option = word.charAt(letter)
        if (grepStops.short.includes(option)) return true
        if (grepValues.short.includes(option)) {
          if (letter === word.length - 1) index += 1
          break
        }
      }
    }
  }
  return false
}

/** The scripts sed's arguments `args` give it: each `-e`'s, or else its first operand, when no `-f` gives one in a file. */
const sedScripts = (args: ReadonlyArray<string>): Array<string> => {
  const scripts: Array<string> = []
  const operands: Array<string> = []
  let fromFile = false
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? ""
    if (word === "--") {
      operands.push(...args.slice(index + 1))
      break
    }
    if (word.startsWith("--")) {
      const [name = "", value] = word.slice(2).split("=", 2)
      const takesValue = ["expression", "file", "line-length"].includes(name)
      const given = value ?? (takesValue ? args[index += 1] : undefined) ?? ""
      if (name === "expression") scripts.push(given)
      if (name === "file") fromFile = true
    } else if (word.startsWith("-") && word.length > 1) {
      for (let letter = 1; letter < word.length; letter += 1) {
        const option = word.charAt(letter)
        if (option === "i") break
        if ("efl".includes(option)) {
          const given = letter < word.length - 1 ? word.slice(letter + 1) : args[index += 1] ?? ""
          if (option === "e") scripts.push(given)
          if (option === "f") fromFile = true
          break
        }
      }
    } else {
      operands.push(word)
    }
  }
  const [first] = operands
  return scripts.length === 0 && !fromFile && first !== undefined ? [first] : scripts
}

/** The program awk's arguments `args` give it: its first operand, after the options and the values `-F` and `-v` take; none when `-f` reads it from a file. */
const awkProgram = (args: ReadonlyArray<string>): string | undefined => {
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? ""
    if (word === "--") return args[index + 1]
    if (word.startsWith("-f")) return undefined
    if (word === "-F" || word === "-v") index += 1
    else if (!word.startsWith("-") || word === "-") return word
  }
  return undefined
}

/** Whether a command of `words` is one of the readers that can exit before their input ends. */
const readsPart = (words: ReadonlyArray<string>): boolean => {
  const rest = withoutRedirections(words)
  // The assignments, `env` and `command` before the command's name, and a `!`.
  while (rest.length > 0 && /^(?:[A-Za-z_]\w*=.*|env|command|!)$/su.test(rest[0] ?? "")) rest.shift()
  const [name = "", ...args] = rest
  switch (basename(name)) {
    case "head":
      return true
    case "grep":
    case "egrep":
    case "fgrep":
      return grepStopsEarly(args)
    case "sed":
      return sedScripts(args).some(sedQuits)
    case "awk":
    case "gawk":
    case "mawk":
      return /\bexit\b/u.test(awkProgram(args) ?? "")
    default:
      return false
  }
}

/** Each line of `text` on which a pipe feeds a reader that can exit before its input ends: the line of the reader's name. */
const earlyReaders = (text: string): Array<number> =>
  commandsOf(text)
    .filter((command) => command.piped && readsPart(command.words))
    .map((command) => command.line)

/** Each shell test's line on which a pipe feeds such a reader, as `<path>:<line>`. */
const repositoryEarlyReaders = (folder: string): Array<string> =>
  trackedFiles(folder)
    .filter(isShellTest)
    .flatMap((file) => earlyReaders(readFileSync(join(folder, file), "utf8")).map((line) => `${file}:${line}`))

/** Readers, each by its words, that can exit before their input ends. */
const early: ReadonlyArray<ReadonlyArray<string>> = [
  ["head", "-n", "1"],
  ["head", "-1"],
  ["grep", "-q", "x"],
  ["grep", "-qxF", "--", "1"],
  ["grep", "-m1", "."],
  ["grep", "--quiet", "x"],
  ["grep", "-l", "x"],
  ["grep", "-e", "x", "-q"],
  ["sed", "1q"],
  ["sed", "-n", "/^1$/q"],
  ["sed", "-n", "1p;1q"],
  ["sed", "-e", "s/a/b/", "-e", "2q"],
  ["sed", "-n", "/x/{p;q}"],
  ["awk", "NR == 1 { print; exit }"]
]

/** Readers that read all of their input. */
const whole: ReadonlyArray<ReadonlyArray<string>> = [
  ["grep", "-F", "1 -q flag"],
  ["grep", "-c", "x"],
  ["grep", "-e", "-q"],
  ["grep", "--", "-q"],
  ["grep", "-v", "x"],
  ["sed", "-n", "s/quick/slow/p"],
  ["sed", "s/q/Q/"],
  ["sed", "-n", "/quiet/p"],
  ["tail", "-n", "1"],
  ["sort"],
  ["awk", "{ print $1 }"]
]

/** `word`, as a shell test may write it: bare where nothing in it needs a quote, in single quotes, or in double quotes where nothing in it expands. */
const written = (word: string, quote: "bare" | "single" | "double"): string => {
  const style = quote === "bare" && !/^[\w./=^:,+-]+$/u.test(word) ? "single" : quote
  if (style === "double" && /[$`"\\!]/u.test(word)) return `'${word}'`
  return style === "bare" ? word : style === "single" ? `'${word}'` : `"${word}"`
}

const Quote = Schema.Literals(["bare", "single", "double"])
const Gap = Schema.Literals([" ", "  ", "\t", " \\\n  "])
const Pipe = Schema.Literals([" | ", "|", " |\n  ", " | \\\n  ", " |& "])
const Prefix = Schema.Literals(["", "LC_ALL=C ", "env LC_ALL=C ", "command "])
const Frame = Schema.Literals(["plain", "captured", "condition"])

/** A script of one pipeline, `printf ... | <reader>`, laid out as the cases say, and the line its reader's name is on. */
const pipeline = (
  reader: ReadonlyArray<string>,
  quotes: ReadonlyArray<"bare" | "single" | "double">,
  gaps: ReadonlyArray<string>,
  pipe: string,
  prefix: string,
  frame: "plain" | "captured" | "condition"
): { readonly script: string; readonly line: number } => {
  const words = reader.map((word, index) => written(word, quotes[index % quotes.length] ?? "bare"))
  const command = words.reduce((text, word, index) => `${text}${gaps[(index - 1) % gaps.length] ?? " "}${word}`)
  const before = `printf '%s\\n' "$@"${pipe}${prefix}`
  const opening = { plain: "", captured: "found=$(", condition: "if " }[frame]
  const closing = { plain: "", captured: ")", condition: "; then\n  echo found\nfi" }[frame]
  const script = `#!/usr/bin/env bash\nset -euo pipefail\n${opening}${before}${command}${closing}\n`
  return { script, line: 3 + (opening + before).split("\n").length - 1 }
}

describe("a shell test under pipefail", () => {
  it.skipIf(skipsOutsideCheckout(root))("pipes into no reader that can exit before its input ends", () => {
    assert.deepStrictEqual(repositoryEarlyReaders(root), [])
  })

  it.prop(
    "is found piping into a reader that can exit early, however its words are quoted and laid out",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: early.length - 1 })),
      Schema.Array(Quote).check(Schema.isMinLength(1)),
      Schema.Array(Gap).check(Schema.isMinLength(1)),
      Pipe,
      Prefix,
      Frame
    ],
    ([which, quotes, gaps, pipe, prefix, frame]) => {
      const { line, script } = pipeline(early[which] ?? [], quotes, gaps, pipe, prefix, frame)
      assert.deepStrictEqual(earlyReaders(script), [line], script)
    }
  )

  it.prop(
    "is not found piping into a reader that reads all its input, however its words are quoted and laid out",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: whole.length - 1 })),
      Schema.Array(Quote).check(Schema.isMinLength(1)),
      Schema.Array(Gap).check(Schema.isMinLength(1)),
      Pipe,
      Prefix,
      Frame
    ],
    ([which, quotes, gaps, pipe, prefix, frame]) => {
      const { script } = pipeline(whole[which] ?? [], quotes, gaps, pipe, prefix, frame)
      assert.deepStrictEqual(earlyReaders(script), [], script)
    }
  )

  it.prop(
    "is not found in quoted text, which runs nothing",
    [Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: early.length - 1 })), Schema.Literals(["'", "\""])],
    ([which, quote]) => {
      const reader = (early[which] ?? []).join(" ").replaceAll(/[$`"\\!']/gu, "")
      const script = `fail ${quote}the list | ${reader}${quote}\n`
      assert.deepStrictEqual(earlyReaders(script), [], script)
    }
  )

  it("reads the forms the repository's tests use", () => {
    const script = [
      /* 1 */ "input=$(find \"$folder\" -type f | LC_ALL=C sort | head -n 1)",
      /* 2 */ "calls | grep -qxE -- \"$2\" || fail \"no call\"",
      /* 3 */ "if codesign --display \"$part\" 2>&1 | grep -q '^Timestamp='; then",
      /* 4 */ "  fail \"$(git log | head -n 1) is signed\"",
      /* 5 */ "fi",
      /* 6 */ "cat <<'EOF' | grep -q x",
      /* 7 */ "find . | head -n 1",
      /* 8 */ "EOF",
      /* 9 */ "grep -qxE -- \"$2\" <<<\"$(calls)\"",
      /* 10 */ "grep -v -m1 '^#' \"$series\"",
      /* 11 */ "count=$(calls | grep -cF -- \"$password\")",
      /* 12 */ "test -s \"$file\" || grep -q x \"$other\"",
      /* 13 */ "# A comment: git log | head -n 1",
      /* 14 */ "check \"kept\" bash -c \"git log -2 | grep -qxF '[Persona] A subject'\"",
      /* 15 */ "(( flags = 1 | 2 )); echo $(( 3 | 4 ))",
      /* 16 */ "diff <(sort a | head -n 2) b >&2"
    ].join("\n")
    assert.deepStrictEqual(earlyReaders(script), [1, 2, 3, 4, 6, 16])
  })
})
