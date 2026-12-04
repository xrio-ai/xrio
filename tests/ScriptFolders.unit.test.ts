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
 *
 * The check reads each script's text by pattern, line by line; it runs
 * nothing. It holds the forms the repository's scripts use and those its
 * cases below name. Quoted text is read as text, but for a command
 * substitution, `$( ... )`, whose commands run in double quotes too. An
 * unset counts only where it surely runs before the `cd`: at column 0 of the
 * script's top level, or at the first level of the body of the function the
 * `cd` is in; one inside `( ... )` or a branch does not. Two things the text
 * cannot tell, it takes the strict way: a variable is taken never to hold a
 * full path, and a function's `cd` above a top-level unset is taken to run
 * first, though the function may only be called after it. A form found later
 * that hides a real `cd` from the check, or that fails a script which needs
 * no unset, is fixed here with its case.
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
 * `;`, `&`, `|`, `(`, `{`, `!`, the `)` that ends a `case` arm's pattern, or
 * a keyword that a command follows, so that the word `cd` in a sentence is
 * no command.
 */
const change =
  /(?:^|[;&|(!{)]|\b(?:then|do|else|if|elif|while|until|time)\b)\s*(?:cd|pushd)\s+(?:-\S+\s+)*(?<folder>[^\s;&|)]+)/gu

/**
 * `line` with the text of each quoted string, in which the shell runs
 * nothing, read as `x`, but for each `/`, so that the text is never read as
 * a command and a quoted folder keeps whether it is a full path. In double
 * quotes, a command substitution, `$( ... )`, is read as code, since its
 * commands run, with the quotes inside it read the same way. A quote left
 * open at the line's end holds the rest of the line.
 */
const quotesRead = (line: string): string => {
  let read = ""
  let index = 0
  const textOf = (end: number) => {
    read += line.slice(index, end).replace(/[^/]/gu, "x")
    index = end
  }
  /** Code up to the line's end, or, in a substitution, up to the `)` that closes it, which is left unread. */
  const code = (inSubstitution: boolean): void => {
    let depth = 0
    while (index < line.length) {
      const char = line.charAt(index)
      if (char === "'") {
        const close = line.indexOf("'", index + 1)
        read += "'"
        index += 1
        textOf(close === -1 ? line.length : close)
        if (close !== -1) {
          read += "'"
          index += 1
        }
        continue
      }
      if (char === "\"") {
        doubleQuoted()
        continue
      }
      if (char === "(") depth += 1
      if (char === ")") {
        if (inSubstitution && depth === 0) return
        depth -= 1
      }
      // A backslash keeps the character after it from opening a quote or a group.
      const length = char === "\\" ? 2 : 1
      read += line.slice(index, index + length)
      index += length
    }
  }
  const doubleQuoted = (): void => {
    read += "\""
    index += 1
    while (index < line.length && line.charAt(index) !== "\"") {
      if (line.startsWith("$(", index)) {
        read += "$("
        index += 2
        code(true)
        if (index < line.length) {
          read += ")"
          index += 1
        }
      } else {
        textOf(Math.min(index + (line.charAt(index) === "\\" ? 2 : 1), line.length))
      }
    }
    if (index < line.length) {
      read += "\""
      index += 1
    }
  }
  code(false)
  return read
}

/**
 * Whether `line`, outside a comment, changes to a folder that is not a
 * literal full path, quoted or not.
 */
const changesToRelative = (line: string): boolean =>
  !line.trimStart().startsWith("#") &&
  [...quotesRead(line).matchAll(change)].some(({ groups }) => !/^["']?\//u.test(groups?.["folder"] ?? ""))

/** A line that unsets CDPATH, as a command of its own. */
const unset = /^\s*unset\s+CDPATH\s*$/u

/** The count of blanks a line starts with. */
const indentOf = (line: string): number => line.length - line.trimStart().length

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
 * An unset counts at column 0 of the script's top level, which runs before
 * what follows it there, or at the first level of the body of the function
 * the line is in, the indent of that body's first line. One indented at the
 * top level, or deeper in a function's body, is inside `( ... )` or a branch,
 * and may not run in the shell that runs the `cd`; one in another function's
 * body may never run. Which function runs when is not read, so a function's
 * `cd` above a top-level unset is taken to come first, though the function
 * may only be called after the unset.
 */
const changesWithoutUnset = (folder: string): ReadonlyArray<string> =>
  trackedFiles(folder).flatMap((file) => {
    const textOf = () => readFileSync(join(folder, file), "utf8")
    if (!isScript(file, textOf)) return []
    const lines = textOf().split("\n")
    const scopes = functionOf(lines)
    /** The indent of the first line of the body of the function opened on the line `opening`. */
    const firstLevel = (opening: number) =>
      indentOf(lines.find((line, index) => index > opening && scopes[index] === opening && line.trim() !== "") ?? "")
    const unsetBefore = (index: number) =>
      lines.slice(0, index).some((line, before) => {
        const scope = scopes[before] ?? -1
        if (!unset.test(line)) return false
        if (scope === -1) return indentOf(line) === 0
        return scope === scopes[index] && indentOf(line) === firstLevel(scope)
      })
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
      // Unset after a function that changes folder. Defining the function runs nothing, so the unset may
      // run first; which runs first cannot be read from the text, so the function's cd is taken to.
      "unset-after-a-function.sh": script("enter() {", "  cd \"$1\"", "}", "unset CDPATH"),
      // Unset in a subshell or a skipped branch, which leaves CDPATH set in the shell that runs the cd.
      "unset-in-a-subshell.sh": script("(", "  unset CDPATH", ")", "here=$(cd \"$(dirname \"$0\")\" && pwd)"),
      "unset-in-a-branch.sh": script(
        "if [[ -n ${quiet:-} ]]; then",
        "  unset CDPATH",
        "fi",
        "here=$(cd \"$(dirname \"$0\")\" && pwd)"
      ),
      "unset-in-a-branch-of-its-function.sh": script(
        "enter() {",
        "  if [[ -n ${quiet:-} ]]; then",
        "    unset CDPATH",
        "  fi",
        "  cd \"$1\"",
        "}"
      ),
      // In a case arm written on one line.
      "case-arm.sh": script("case \"$1\" in", "  local) cd \"$checkout\" ;;", "esac"),
      // A shell script by its first line, without a name that says so.
      "tools/run": script("here=$(cd \"$(dirname \"$0\")\" && pwd)"),
      "unset-first.sh": script(...unsetLines, "here=$(cd \"$(dirname \"$0\")\" && pwd)"),
      // Named in a comment, not looked up.
      "commented.sh": script("# as $(cd \"$(dirname \"$0\")\" && pwd) would", "true"),
      // A folder given as a full path, which CDPATH never takes, and words that hold cd.
      "full-path.sh": script("cd /tmp", "(cd \"/opt/x\" && pwd)", "cd '/srv'", "echo abcd decided"),
      // cd in text: a sentence, quoted either way, and quoted strings after a separator.
      "text.sh": script(
        "printf '%s\\n' 'To reproduce this locally, cd into the build directory.'",
        "echo \"Then, cd into the build directory.\"",
        "echo 'run: x; cd build'",
        "printf '%s\\n' \"Use a local checkout; cd into the build directory.\"",
        "echo \"don't; cd x\" '\"; cd y'"
      ),
      // A command substitution in double-quoted text, whose commands run.
      "quoted-substitution.sh": script("echo \"now in $(cd \"$work\" && pwd); done\""),
      // In a condition and after a keyword.
      "conditioned.sh": script("if cd \"$work\"; then true; fi"),
      // Not a shell script.
      "notes.md": "here=$(cd \"$(dirname \"$0\")\" && pwd)\n",
      "tool.py": "#!/usr/bin/env python3\n# cd \"$(dirname \"$0\")\"\n"
    }
    assert.deepStrictEqual(withCheckout(tracked, {}, changesWithoutUnset).toSorted(), [
      "argument.sh:3",
      "case-arm.sh:4",
      "conditioned.sh:3",
      "in-a-subshell.sh:4",
      "optioned.sh:3",
      "own.sh:3",
      "pushed.sh:3",
      "quoted-substitution.sh:3",
      "sourced.sh:3",
      "tools/run:3",
      "trimmed.sh:3",
      "two-step.sh:4",
      "unset-after-a-function.sh:4",
      "unset-after.sh:3",
      "unset-in-a-branch-of-its-function.sh:7",
      "unset-in-a-branch.sh:6",
      "unset-in-a-comment.sh:4",
      "unset-in-a-function.sh:6",
      "unset-in-a-subshell.sh:6"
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
