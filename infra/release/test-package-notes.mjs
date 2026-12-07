// SPDX-License-Identifier: AGPL-3.0-only
// Changesets uses version headings. A note can also show Markdown headings
// inside fences without starting a new version.
import { strictEqual } from "node:assert"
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
} finally {
  rmSync(folder, { recursive: true, force: true })
}
process.stdout.write("The release notes preserve headings inside fences and exclude adjacent versions\n")
