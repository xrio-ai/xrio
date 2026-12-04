// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Each of the repository's shell scripts that changes to a folder with `cd`
 * or `pushd`, other than one given as a full path, unsets CDPATH before it:
 * the script's own folder, as `$(cd "$(dirname "$0")" && pwd)`, a folder a
 * caller gives it, or one held in a variable. With CDPATH set in the
 * caller's shell, `cd` looks a relative folder up there first: it can take a
 * folder of the same name elsewhere, and when it takes one from CDPATH it
 * prints the folder, so that a command substitution gets two lines where it
 * expects one. A script run by a relative path, as
 * `bash infra/packages/check-packed.sh`, gives `cd` a relative folder, and
 * so does a caller that names one. Whether a variable holds a full path
 * cannot be read from the script's text, so only a literal full path is
 * taken as one.
 */
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"
import { skipsOutsideCheckout, trackedFiles, withCheckout } from "./GitCheckout.ts"

/** The repository's root, above this file's folder. */
const root = fileURLToPath(new URL("../", import.meta.url))

/**
 * A `cd` or `pushd` where a command starts, after any options it is given,
 * with its folder: the word after them. A command starts a line, or follows
 * `;`, `&`, `|`, `(`, `{`, `!` or a keyword that a command follows, so that
 * the word `cd` in a sentence is no command.
 */
const change =
  /(?:^|[;&|(!{]|\b(?:then|do|else|if|elif|while|until|time)\b)\s*(?:cd|pushd)\s+(?:-\S+\s+)*(?<folder>[^\s;&|)]+)/gu

/**
 * `line` with each single-quoted string read as one word, which the shell
 * runs nothing in: `/` when what it holds starts with `/`, and `q`
 * otherwise, so that its text is never read as a command and a quoted
 * folder keeps whether it is a full path.
 */
const singleQuotesRead = (line: string): string =>
  line.replace(/'[^']*'/gu, (quoted) => (quoted.startsWith("'/") ? "/" : "q"))

/**
 * Whether `line`, outside a comment, changes to a folder that is not a
 * literal full path, quoted or not.
 */
const changesToRelative = (line: string): boolean =>
  !line.trimStart().startsWith("#") &&
  [...singleQuotesRead(line).matchAll(change)].some(({ groups }) => !/^"?\//u.test(groups?.["folder"] ?? ""))

/** A line that unsets CDPATH, as a command of its own. */
const unset = /^\s*unset\s+CDPATH\s*$/u

/** A line that opens a function's body, which a line that starts with `}` closes. */
const opensFunction = /^\s*(?:function\s+[\w-]+(?:\s*\(\))?|[\w-]+\s*\(\))\s*\{\s*$/u

/**
 * For each of `lines`, the line that opens the function whose body it is in,
 * or -1 for a line at the script's top level. A function's body ends at the
 * first line after it that starts with `}`, as the repository's scripts
 * write it.
 */
const functionOf = (lines: ReadonlyArray<string>): ReadonlyArray<number> => {
  let open = -1
  return lines.map((line, index) => {
    if (open === -1 && opensFunction.test(line)) {
      open = index
      return -1
    }
    if (open !== -1 && line.startsWith("}")) {
      open = -1
      return -1
    }
    return open
  })
}

/**
 * Whether the file `file`, whose text `textOf` reads, is a shell script: by
 * its name, or, for a file whose name has no extension, by its first line.
 */
const isScript = (file: string, textOf: () => string): boolean =>
  file.endsWith(".sh") ||
  (!basename(file).includes(".") && /^#!.*\b(?:ba)?sh\b/u.test(textOf().split("\n", 1)[0] ?? ""))

/**
 * The shell scripts the checkout at `folder` tracks with a line that changes
 * to a folder not given as a full path (`changesToRelative`) and that no
 * line before it unsets CDPATH for, each with the first such line's number.
 * An unset counts at the script's top level, which runs before what follows
 * it there, or in the body of the function the line is in; one in another
 * function's body may never run.
 */
const changesWithoutUnset = (folder: string): ReadonlyArray<string> =>
  trackedFiles(folder).flatMap((file) => {
    const textOf = () => readFileSync(join(folder, file), "utf8")
    if (!isScript(file, textOf)) return []
    const lines = textOf().split("\n")
    const scopes = functionOf(lines)
    const unsetBefore = (index: number) =>
      lines.slice(0, index).some((line, before) =>
        unset.test(line) && (scopes[before] === -1 || scopes[before] === scopes[index])
      )
    const first = lines.findIndex((line, index) => changesToRelative(line) && !unsetBefore(index))
    return first === -1 ? [] : [`${file}:${first + 1}`]
  })

/** The lines the repository's scripts unset CDPATH with, before their first such `cd`. */
const unsetLines = [
  "# So that `cd` takes a relative folder from the working directory, and prints",
  "# nothing of its own, whatever CDPATH the caller's shell set.",
  "unset CDPATH"
]

/** A fixture's bash script: its first line, `set -euo pipefail`, then `lines`, each its own line. */
const script = (...lines: ReadonlyArray<string>) => `#!/usr/bin/env bash\nset -euo pipefail\n${lines.join("\n")}\n`

describe("a shell script that changes to a folder with cd", () => {
  it.skipIf(skipsOutsideCheckout(root))("unsets CDPATH before it, in each of the repository's scripts", () => {
    assert.deepStrictEqual(changesWithoutUnset(root), [])
  })

  it("is found when it changes to a folder not given as a full path before unsetting CDPATH, or without it", () => {
    const tracked = {
      "own.sh": script("here=$(cd \"$(dirname \"$0\")\" && pwd)"),
      "sourced.sh": script("root=\"$(cd \"$(dirname \"${BASH_SOURCE[0]}\")/..\" && pwd)\""),
      "optioned.sh": script("  folder=$(cd -P -- \"$(dirname -- \"$path\")\" > /dev/null && pwd -P)"),
      "trimmed.sh": script("cd \"${0%/*}\""),
      // A folder the caller gives.
      "argument.sh": script("repo=$(cd \"${1:?$usage}\" && pwd)"),
      // The script's folder, looked up in two steps.
      "two-step.sh": script("script_dir=$(dirname \"$0\")", "here=$(cd \"$script_dir\" && pwd)"),
      "pushed.sh": script("pushd \"$work\" > /dev/null"),
      "in-a-subshell.sh": script("true", "(cd \"$work\" && make)"),
      "unset-after.sh": script("cd \"$(dirname \"$0\")\"", "unset CDPATH"),
      "unset-in-a-comment.sh": script("# unset CDPATH", "cd \"$(dirname \"$0\")\""),
      // Unset in a function that is never called, then a folder looked up at the top level.
      "unset-in-a-function.sh": script("quiet() {", "  unset CDPATH", "}", "here=$(cd \"$(dirname \"$0\")\" && pwd)"),
      // Unset at the top level, and a later change in a function, which runs after it.
      "unset-then-a-function.sh": script(...unsetLines, "enter() {", "  cd \"$1\"", "}"),
      // Unset in the function that changes folder, before its cd.
      "unset-in-its-function.sh": script("enter() {", "  unset CDPATH", "  cd \"$1\"", "}"),
      // Unset after a function that changes folder: the function's cd comes first.
      "unset-after-a-function.sh": script("enter() {", "  cd \"$1\"", "}", "unset CDPATH"),
      // A shell script by its first line, without a name that says so.
      "tools/run": script("here=$(cd \"$(dirname \"$0\")\" && pwd)"),
      "unset-first.sh": script(...unsetLines, "here=$(cd \"$(dirname \"$0\")\" && pwd)"),
      // Named in a comment, not looked up.
      "commented.sh": script("# as $(cd \"$(dirname \"$0\")\" && pwd) would", "true"),
      // A folder given as a full path, which CDPATH never takes, and words that hold cd.
      "full-path.sh": script("cd /tmp", "(cd \"/opt/x\" && pwd)", "cd '/srv'", "echo abcd decided"),
      // cd in text: a sentence, quoted either way, and a single-quoted string after a separator.
      "text.sh": script(
        "printf '%s\\n' 'To reproduce this locally, cd into the build directory.'",
        "echo \"Then, cd into the build directory.\"",
        "echo 'run: x; cd build'"
      ),
      // In a condition and after a keyword.
      "conditioned.sh": script("if cd \"$work\"; then true; fi"),
      // Not a shell script.
      "notes.md": "here=$(cd \"$(dirname \"$0\")\" && pwd)\n",
      "tool.py": "#!/usr/bin/env python3\n# cd \"$(dirname \"$0\")\"\n"
    }
    assert.deepStrictEqual(withCheckout(tracked, {}, changesWithoutUnset).toSorted(), [
      "argument.sh:3",
      "conditioned.sh:3",
      "in-a-subshell.sh:4",
      "optioned.sh:3",
      "own.sh:3",
      "pushed.sh:3",
      "sourced.sh:3",
      "tools/run:3",
      "trimmed.sh:3",
      "two-step.sh:4",
      "unset-after-a-function.sh:4",
      "unset-after.sh:3",
      "unset-in-a-comment.sh:4",
      "unset-in-a-function.sh:6"
    ])
  })

  it("run by a relative path with CDPATH=., finds its own folder once it unsets CDPATH, and not before", () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "script-folders-")))
    try {
      mkdirSync(join(folder, "tools"))
      const lookupLine = "here=$(cd \"$(dirname \"$0\")\" && pwd)"
      writeFileSync(join(folder, "tools", "without.sh"), `set -euo pipefail\n${lookupLine}\necho "$here"\n`)
      writeFileSync(
        join(folder, "tools", "with.sh"),
        `set -euo pipefail\n${unsetLines.join("\n")}\n${lookupLine}\necho "$here"\n`
      )
      const run = (name: string) =>
        execFileSync("bash", [`tools/${name}`], {
          cwd: folder,
          env: { ...process.env, CDPATH: "." },
          encoding: "utf8"
        })
      assert.strictEqual(run("with.sh"), `${join(folder, "tools")}\n`)
      // cd took the folder from CDPATH, and printed it before pwd did.
      assert.strictEqual(run("without.sh"), `${join(folder, "tools")}\n${join(folder, "tools")}\n`)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
