// SPDX-License-Identifier: AGPL-3.0-only
/**
 * No shell test of the release scripts or of the browser's tools pipes a
 * command into a reader that can exit before its input ends: `head`, `grep`
 * told to stop at a match (`-q`, `-m`, `-l`, `-L` or their long forms), or
 * `sed` told to quit (`sed 1q`). These tests run under `set -o pipefail`, or
 * are sourced by one that does. Once such a reader has what it needs it
 * exits, and a writer still writing then dies on the closed pipe, of
 * SIGPIPE or of the write error it reports, so the pipeline fails although
 * the reader found its line. Whether the writer is still writing depends on
 * how much it writes and when, so the failure comes and goes: a sorted list
 * of files cut to its first line with `head -n 1` failed a CI run so, with
 * "sort: write failed: 'standard output': Broken pipe". A test instead
 * captures the writer's output first, and reads it from a variable or a
 * here-string, or gives the reader a file.
 *
 * The check reads each script's text by pattern; it runs nothing. A pipe is
 * a `|` or `|&` that is not part of `||`, and the command after it may start
 * on the next line. A comment line is skipped; quoted text is read as code,
 * since a command given to `bash -c` is quoted, so a message that quotes such
 * a pipe is taken for one, and is reworded.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"
import { skipsOutsideCheckout, trackedFiles } from "./GitCheckout.ts"

/** The repository's root, above this file's folder. */
const root = fileURLToPath(new URL("../", import.meta.url))

/** The shell tests this check holds: those of the release scripts and of the browser's tools, with their fixtures. */
const isShellTest = (file: string) => /^(?:infra\/release|browser\/tools)\/(?:test[^/]*|fixtures\/.+)\.sh$/u.test(file)

/**
 * A pipe, with the command after it up to the next separator: a pipe that
 * ends its line, alone or with a `\`, goes on with the next line's command.
 */
const pipe = /(?<![|])\|&?(?![|])[ \t]*(?:\\?\n[ \t]*)?(?<command>[^|;&)\n]*)/gu

/**
 * Whether `command` reads only part of its input when it may: `head`; `grep`
 * with an option that stops it at a match, alone or in a group such as
 * `-qxF` or `-m1`; and `sed` with a script that quits.
 */
const readsPart = (command: string): boolean => {
  const [name, ...words] = command.trim().split(/\s+/u)
  switch (name) {
    case "head":
      return true
    case "grep": {
      const end = words.indexOf("--")
      return (end === -1 ? words : words.slice(0, end)).some(
        (word) =>
          /^-[A-Za-z]*[qlLm]/u.test(word) ||
          /^--(?:quiet|silent|max-count|files-with-matches|files-without-match)\b/u.test(word)
      )
    }
    case "sed":
      return /(?:^|[\s'";{])\d*q\b/u.test(words.join(" "))
    default:
      return false
  }
}

/** Each line of `text`, by its number from 1, that pipes into a reader that can exit before its input ends. */
const earlyReaders = (text: string): Array<number> => {
  const code = text
    .split("\n")
    .map((line) => (line.trimStart().startsWith("#") ? "" : line))
    .join("\n")
  return [...code.matchAll(pipe)]
    .filter((match) => readsPart(match.groups?.["command"] ?? ""))
    .map((match) => code.slice(0, match.index).split("\n").length)
}

/** Each shell test's line that pipes into such a reader, as `<path>:<line>`. */
const repositoryEarlyReaders = (folder: string): Array<string> =>
  trackedFiles(folder)
    .filter(isShellTest)
    .flatMap((file) => earlyReaders(readFileSync(join(folder, file), "utf8")).map((line) => `${file}:${line}`))

describe("a shell test under pipefail", () => {
  it.skipIf(skipsOutsideCheckout(root))("pipes into no reader that can exit before its input ends", () => {
    assert.deepStrictEqual(repositoryEarlyReaders(root), [])
  })

  it("is found piping into head, grep told to stop at a match, or sed told to quit", () => {
    const lines = [
      "input=$(find \"$folder\" -type f | LC_ALL=C sort | head -n 1)",
      "calls | grep -qxE -- \"$2\" || fail \"no call\"",
      "first=$(grep -v \"^#\" \"$series\" | grep -m1 .)",
      "if codesign --display \"$part\" 2>&1 | grep -q \"^Timestamp=\"; then",
      "printf \"%s\\n\" \"$@\" |& grep --quiet x",
      "git log | grep -l x",
      "git log | sed 1q",
      "check \"kept\" bash -c \"git log -2 | grep -qxF '[Persona] A subject'\"",
      "tr \"\\n\" \" \" <\"$log\" |",
      "  grep -qF -- \"$archive\" || fail \"not uploaded\"",
      "tr \"\\n\" \" \" <\"$log\" | \\",
      "  head -c 10"
    ]
    assert.deepStrictEqual(earlyReaders(lines.join("\n")), [1, 2, 3, 4, 5, 6, 7, 8, 9, 11])
  })

  it("is not found reading a file, a captured output, or the whole of a pipe", () => {
    const lines = [
      "grep -qF \"x\" \"$work/log\"",
      "grep -qxE -- \"$2\" <<<\"$(calls)\"",
      "grep -v -m1 \"^#\" \"$series\"",
      "inputs=$(find \"$folder\" -type f | LC_ALL=C sort)",
      "count=$(calls | grep -cF -- \"$password\")",
      "version=$(git show \"$ref\" | node -p \"x\")",
      "test -s \"$file\" || grep -q x \"$other\"",
      "# A comment: git log | head -n 1",
      "git log | sed -n \"s/quick/slow/p\"",
      "git log | tail -n 1"
    ]
    assert.deepStrictEqual(earlyReaders(lines.join("\n")), [])
  })
})
