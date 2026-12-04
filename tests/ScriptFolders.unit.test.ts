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

/** A `cd` or `pushd`, after any options it is given, with its folder: the word after them. */
const change = /(?:^|[;&|({\s])(?:cd|pushd)\s+(?:-\S+\s+)*(?<folder>[^\s;&|)]+)/gu

/**
 * Whether `line`, outside a comment, changes to a folder that is not a
 * literal full path, quoted or not.
 */
const changesToRelative = (line: string): boolean =>
  !line.trimStart().startsWith("#") &&
  [...line.matchAll(change)].some(({ groups }) => !/^["']?\//u.test(groups?.["folder"] ?? ""))

/** A line that unsets CDPATH, as a command of its own. */
const unset = /^\s*unset\s+CDPATH\s*$/u

/**
 * Whether the file `file`, whose text `textOf` reads, is a shell script: by
 * its name, or, for a file whose name has no extension, by its first line.
 */
const isScript = (file: string, textOf: () => string): boolean =>
  file.endsWith(".sh") ||
  (!basename(file).includes(".") && /^#!.*\b(?:ba)?sh\b/u.test(textOf().split("\n", 1)[0] ?? ""))

/**
 * The shell scripts the checkout at `folder` tracks whose first line that
 * changes to a folder not given as a full path (`changesToRelative`) comes
 * with no line before it that unsets CDPATH, each with that line's number.
 */
const changesWithoutUnset = (folder: string): ReadonlyArray<string> =>
  trackedFiles(folder).flatMap((file) => {
    const textOf = () => readFileSync(join(folder, file), "utf8")
    if (!isScript(file, textOf)) return []
    const lines = textOf().split("\n")
    const first = lines.findIndex(changesToRelative)
    return first === -1 || lines.slice(0, first).some((line) => unset.test(line)) ? [] : [`${file}:${first + 1}`]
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
      // A shell script by its first line, without a name that says so.
      "tools/run": script("here=$(cd \"$(dirname \"$0\")\" && pwd)"),
      "unset-first.sh": script(...unsetLines, "here=$(cd \"$(dirname \"$0\")\" && pwd)"),
      // Named in a comment, not looked up.
      "commented.sh": script("# as $(cd \"$(dirname \"$0\")\" && pwd) would", "true"),
      // A folder given as a full path, which CDPATH never takes, and words that hold cd.
      "full-path.sh": script("cd /tmp", "(cd \"/opt/x\" && pwd)", "cd '/srv'", "echo abcd decided"),
      // Not a shell script.
      "notes.md": "here=$(cd \"$(dirname \"$0\")\" && pwd)\n",
      "tool.py": "#!/usr/bin/env python3\n# cd \"$(dirname \"$0\")\"\n"
    }
    assert.deepStrictEqual(withCheckout(tracked, {}, changesWithoutUnset).toSorted(), [
      "argument.sh:3",
      "in-a-subshell.sh:4",
      "optioned.sh:3",
      "own.sh:3",
      "pushed.sh:3",
      "sourced.sh:3",
      "tools/run:3",
      "trimmed.sh:3",
      "two-step.sh:4",
      "unset-after.sh:3",
      "unset-in-a-comment.sh:4"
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
