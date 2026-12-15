// SPDX-License-Identifier: AGPL-3.0-only
// Changesets uses version headings. A note can also show Markdown headings
// inside fences without starting a new version. A change section that holds
// only the lines Changesets writes for a package moved with its
// dependencies is left out, and one that holds a note beside them is kept.
import { strictEqual, throws } from "node:assert"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const notesTool = fileURLToPath(new URL("./package-notes.mjs", import.meta.url))
const folder = mkdtempSync(join(tmpdir(), "xrio-package-notes."))
const changelog = join(folder, "CHANGELOG.md")
try {
  for (const kind of ["`", "~"]) {
    for (const size of [3, 4, 6]) {
      for (const indent of ["", "  ", "   "]) {
        for (const heading of ["## Example heading", "## 0.1.0", "## 0.0.9"]) {
          const fence = indent + kind.repeat(size)
          const note = [
            "The note starts here.",
            "",
            fence + "markdown",
            heading,
            indent + kind.repeat(size - 1),
            "## 0.2.0",
            fence,
            "",
            "## Explanation",
            "The note ends here."
          ].join("\n")
          writeFileSync(
            changelog,
            `# xrio-sdk\n\n## 0.2.0\n\nLater notes.\n\n## 0.1.0\n\n${note}\n\n## 0.0.9\n\nEarlier notes.\n`
          )
          const actual = execFileSync(process.execPath, [notesTool, "0.1.0", changelog], { encoding: "utf8" })
          strictEqual(actual, note + "\n", `fence ${JSON.stringify(fence)} with ${heading}`)
        }
      }
    }
  }
  const notes = (changelogs) =>
    execFileSync(process.execPath, [notesTool, "0.1.0", ...changelogs], { encoding: "utf8" })
  const write = (name, text) => {
    const path = join(folder, name)
    writeFileSync(path, text)
    return path
  }
  const command = write(
    "command.md",
    "# xrio-ai\n\n## 0.1.0\n\n### Minor Changes\n\n- abc1234: The first release.\n\n"
      + "### Patch Changes\n\n- Updated dependencies [abc1234]\n  - xrio-contract@0.1.0\n  - @xrio-ai/engine@0.1.0\n\n"
      + "## 0.0.9\n\nEarlier notes.\n"
  )
  const sdk = write("sdk.md", "# xrio-sdk\n\n## 0.1.0\n\n### Patch Changes\n\n- xrio-contract@0.1.0\n")
  // A dependency line beside a note keeps its section, and one inside a fence is the note's own text.
  const mixed = write(
    "mixed.md",
    "# xrio-contract\n\n## 0.1.0\n\n### Patch Changes\n\n- def5678: A schema reads its field again.\n- xrio-sdk@0.1.0\n"
  )
  const fenced = write("fenced.md", "# xrio-sdk\n\n## 0.1.0\n\n### Patch Changes\n\n```\n- xrio-contract@0.1.0\n```\n")
  strictEqual(notes([command]), "### Minor Changes\n\n- abc1234: The first release.\n", "a dependency-only section")
  strictEqual(
    notes([command, sdk]),
    "### Minor Changes\n\n- abc1234: The first release.\n",
    "a dependency-only package"
  )
  strictEqual(
    notes([command, mixed]),
    "## xrio-ai\n\n### Minor Changes\n\n- abc1234: The first release.\n\n"
      + "## xrio-contract\n\n### Patch Changes\n\n- def5678: A schema reads its field again.\n- xrio-sdk@0.1.0\n",
    "a note beside a dependency line"
  )
  strictEqual(notes([fenced]), "### Patch Changes\n\n```\n- xrio-contract@0.1.0\n```\n", "a fenced dependency line")
  throws(() => execFileSync(process.execPath, [notesTool, "0.1.0", sdk], { stdio: "ignore" }), "dependency lines alone")
} finally {
  rmSync(folder, { recursive: true, force: true })
}
process.stdout.write(
  "The release notes preserve headings inside fences, exclude adjacent versions and leave out sections of dependency lines alone\n"
)
