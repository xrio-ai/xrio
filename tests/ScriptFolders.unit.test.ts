// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Each of the repository's shell scripts that looks a folder up with `cd`,
 * its own as `$(cd "$(dirname "$0")" && pwd)` or another's by `dirname`,
 * unsets CDPATH before it. With CDPATH set in the caller's shell, `cd` looks
 * a relative folder up there first: it can take a folder of the same name
 * elsewhere, and when it takes one from CDPATH it prints the folder, so that
 * a command substitution gets two lines where it expects one. A script run
 * by a relative path, as `bash infra/packages/check-packed.sh`, gives `cd` a
 * relative folder.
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
 * A `cd` to a folder looked up by `dirname`, or from the script's own path,
 * `$0` or `BASH_SOURCE`, after any options it is given.
 */
const lookup = /(?:^|[^\w-])cd\s+(?:-\S+\s+)*"?(?:\$\(dirname\b|\$\{?(?:0|BASH_SOURCE)\b)/u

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
 * looks a folder up with `cd`, outside a comment, comes with no line before
 * it that unsets CDPATH, each with that line's number.
 */
const lookupsWithoutUnset = (folder: string): ReadonlyArray<string> =>
  trackedFiles(folder).flatMap((file) => {
    const textOf = () => readFileSync(join(folder, file), "utf8")
    if (!isScript(file, textOf)) return []
    const lines = textOf().split("\n")
    const first = lines.findIndex((line) => !line.trimStart().startsWith("#") && lookup.test(line))
    return first === -1 || lines.slice(0, first).some((line) => unset.test(line)) ? [] : [`${file}:${first + 1}`]
  })

/** The lines the repository's scripts unset CDPATH with, before their lookup. */
const unsetLines = [
  "# So that `cd` takes a relative folder from the working directory, and prints",
  "# nothing of its own, whatever CDPATH the caller's shell set.",
  "unset CDPATH"
]

/** A fixture's bash script: its first line, `set -euo pipefail`, then `lines`, each its own line. */
const script = (...lines: ReadonlyArray<string>) => `#!/usr/bin/env bash\nset -euo pipefail\n${lines.join("\n")}\n`

describe("a shell script that looks a folder up with cd", () => {
  it.skipIf(skipsOutsideCheckout(root))("unsets CDPATH before it, in each of the repository's scripts", () => {
    assert.deepStrictEqual(lookupsWithoutUnset(root), [])
  })

  it("is found when it looks a folder up before unsetting CDPATH, or without unsetting it", () => {
    const tracked = {
      "own.sh": script("here=$(cd \"$(dirname \"$0\")\" && pwd)"),
      "sourced.sh": script("root=\"$(cd \"$(dirname \"${BASH_SOURCE[0]}\")/..\" && pwd)\""),
      "optioned.sh": script("  folder=$(cd -P -- \"$(dirname -- \"$path\")\" > /dev/null && pwd -P)"),
      "trimmed.sh": script("cd \"${0%/*}\""),
      "unset-after.sh": script("cd \"$(dirname \"$0\")\"", "unset CDPATH"),
      "unset-in-a-comment.sh": script("# unset CDPATH", "cd \"$(dirname \"$0\")\""),
      // A shell script by its first line, without a name that says so.
      "tools/run": script("here=$(cd \"$(dirname \"$0\")\" && pwd)"),
      "unset-first.sh": script(...unsetLines, "here=$(cd \"$(dirname \"$0\")\" && pwd)"),
      // Named in a comment, not looked up.
      "commented.sh": script("# as $(cd \"$(dirname \"$0\")\" && pwd) would", "true"),
      // A folder given as a full path, which CDPATH never takes.
      "full-path.sh": script("cd \"$here/..\"", "cd /tmp"),
      // Not a shell script.
      "notes.md": "here=$(cd \"$(dirname \"$0\")\" && pwd)\n",
      "tool.py": "#!/usr/bin/env python3\n# cd \"$(dirname \"$0\")\"\n"
    }
    assert.deepStrictEqual(withCheckout(tracked, {}, lookupsWithoutUnset).toSorted(), [
      "optioned.sh:3",
      "own.sh:3",
      "sourced.sh:3",
      "tools/run:3",
      "trimmed.sh:3",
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
