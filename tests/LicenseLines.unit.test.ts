// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Every source file of the repository's own states its license in an
 * `SPDX-License-Identifier` line in its header, and every patch to the
 * browser in a `License:` trailer. `browser/tools/export.sh` refuses to
 * export a commit without that trailer, but a patch edited by hand, or
 * written by a Chromium roll, reaches the repository without passing it;
 * this test, which `pnpm check` runs on every pull request, holds both.
 *
 * Each file Git tracks is either a source file, which needs the line, or
 * another kind the test names, as a document, data or a license text, which
 * does not. A file of a kind the test does not know fails it, so that a new
 * language is sorted when it first comes, not left unchecked.
 */
import { Schema } from "effect"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"
import { isCheckout, trackedFiles } from "./TrackedFiles.ts"

/** The repository's root, above this file's folder. */
const root = fileURLToPath(new URL("../", import.meta.url))

/** The extensions of source files: each of a language that holds a comment. */
const sourceExtensions: ReadonlySet<string> = new Set([
  ".c",
  ".cc",
  ".cjs",
  ".cpp",
  ".css",
  ".cts",
  ".gn",
  ".gni",
  ".h",
  ".htm",
  ".html",
  ".inc",
  ".js",
  ".mjs",
  ".mm",
  ".mojom",
  ".mts",
  ".pdl",
  ".py",
  ".sh",
  ".toml",
  ".ts",
  ".yaml",
  ".yml"
])

/** The names of source files that have no extension of the list above. */
const sourceNames: ReadonlySet<string> = new Set(["Dockerfile"])

/**
 * The extensions of files that are not source: documents, data, test
 * fixtures and license texts, many in formats that hold no comment. A
 * browser patch, `.patch`, states its license in its own trailer instead.
 */
const otherExtensions: ReadonlySet<string> = new Set([
  ".aff",
  ".bdic",
  ".conf",
  ".db",
  ".dic",
  ".json",
  ".jsonc",
  ".license",
  ".lock",
  ".md",
  ".packages",
  ".patch",
  ".pem",
  ".txt",
  ".typed"
])

/** The names of files that are not source and have no extension of the list above. */
const otherNames: ReadonlySet<string> = new Set([
  ".env.example",
  ".gitattributes",
  ".gitignore",
  ".node-version",
  ".shellcheckrc",
  "LICENSE",
  "series"
])

/**
 * Source files that need no SPDX line, by their paths from the repository's
 * root: `pnpm-lock.yaml`, which pnpm writes whole and in which it keeps no
 * comment.
 */
const generated: ReadonlySet<string> = new Set(["pnpm-lock.yaml"])

/**
 * The manifest of the detectors the parity harness serves, copied in from
 * their projects. It lists each copied file, by its path from its own folder.
 */
const detectorManifest = "tests/reference/detectors/manifest.json"

/** What this test reads of the detectors' manifest: the files it lists. */
const DetectorManifest = Schema.fromJsonString(Schema.Struct({ files: Schema.Record(Schema.String, Schema.Unknown) }))

/**
 * The copied detectors' files, by their paths from the repository's root:
 * those the manifest lists in a folder whose `LICENSE` it lists too. They
 * keep their projects' text as it was, and that `LICENSE` states their
 * license. A file of ours beside them, as the script that posts a detector's
 * results or the page that loads it, is source as any other.
 */
const copiedDetectorFiles = (folder: string): ReadonlySet<string> => {
  const manifestPath = join(folder, detectorManifest)
  if (!existsSync(manifestPath)) return new Set()
  const listed = Object.keys(Schema.decodeUnknownSync(DetectorManifest)(readFileSync(manifestPath, "utf8")).files)
  return new Set(
    listed
      .filter((file) => listed.includes(join(dirname(file), "LICENSE")))
      .map((file) => join(dirname(detectorManifest), file))
  )
}

/**
 * The lines of a file's header that may hold its SPDX line: room for a
 * shebang, an XML declaration and a document type before the comment that
 * holds it.
 */
const headerLines = 5

/**
 * An SPDX license expression: identifiers joined by `AND`, `OR` or `WITH`,
 * any of them in parentheses, as `AGPL-3.0-only` or `(MIT OR Apache-2.0)`.
 */
const licenseExpression = /^\(*[A-Za-z0-9][A-Za-z0-9.+-]*\)*(?: (?:AND|OR|WITH) \(*[A-Za-z0-9][A-Za-z0-9.+-]*\)*)*$/

/**
 * Whether `line` states a license: the marker, then a license expression,
 * after which only the end of a block comment may come.
 */
const statesLicense = (line: string, marker: string): boolean => {
  const start = line.indexOf(marker)
  if (start === -1) return false
  const expression = line.slice(start + marker.length).replace(/\s*(?:\*\/|-->)?\s*$/, "")
  return licenseExpression.test(expression)
}

/**
 * Whether the file at `file`, whose text is `text`, is source, needs no line,
 * or is of a kind this test does not know. A file with neither a known name
 * nor a known extension is source when it starts with a shebang.
 */
const kindOf = (file: string, text: string): "source" | "other" | "unknown" => {
  const name = basename(file)
  if (sourceNames.has(name) || sourceExtensions.has(extname(name))) return "source"
  if (otherNames.has(name) || otherExtensions.has(extname(name))) return "other"
  return text.startsWith("#!") ? "source" : "unknown"
}

/**
 * Whether the browser patch whose text is `text` has a `License:` trailer: a
 * line in the last paragraph of its commit message, as `git
 * interpret-trailers` reads trailers and `export.sh` asks for this one. The
 * message runs from the blank line after the mail's headers to the `---`
 * line before the patch's summary; a line of the diff below it never counts.
 */
const hasLicenseTrailer = (text: string): boolean => {
  const lines = text.split("\n")
  const start = lines.indexOf("")
  const end = lines.indexOf("---", start)
  if (start === -1 || end === -1) return false
  const paragraphs = lines
    .slice(start + 1, end)
    .join("\n")
    .split(/\n\s*\n/)
    .filter((paragraph) => paragraph.trim() !== "")
  const trailers = paragraphs.at(-1)?.split("\n") ?? []
  return trailers.some((line) => line.startsWith("License: ") && statesLicense(line, "License: "))
}

/**
 * What the checkout at `folder` lacks, one line for each file Git tracks
 * there that breaks the rule above, by its path from it, in Git's order.
 */
const licenseLineFaults = (folder: string): Array<string> => {
  const copied = copiedDetectorFiles(folder)
  return trackedFiles(folder).flatMap((file) => {
    const text = readFileSync(join(folder, file), "latin1")
    if (file.startsWith("browser/patches/") && file.endsWith(".patch")) {
      return hasLicenseTrailer(text) ? [] : [`${file}: no License: trailer in its commit message`]
    }
    const kind = kindOf(file, text)
    if (kind === "unknown") {
      return [`${file}: of a kind this test does not know; add its extension or name to a list`]
    }
    if (kind === "other" || generated.has(file) || copied.has(file)) return []
    return text.split("\n", headerLines).some((line) => statesLicense(line, "SPDX-License-Identifier: "))
      ? []
      : [`${file}: no SPDX-License-Identifier line in its first ${headerLines} lines`]
  })
}

/** A patch as `export.sh` writes one, with `message` as its commit message's body. */
const patch = (message: string, diff = " context\n+added\n") =>
  [
    "From 0000000000000000000000000000000000000000 Mon Sep 17 00:00:00 2001",
    "From: An Author <author@example.com>",
    "Date: Sat, 7 Nov 2026 10:17:08 +0000",
    "Subject: Change a file",
    "",
    message,
    "---",
    " a.cc | 1 +",
    " 1 file changed, 1 insertion(+)",
    "",
    "diff --git a/a.cc b/a.cc",
    "--- a/a.cc",
    "+++ b/a.cc",
    "@@ -1 +1,2 @@",
    diff
  ].join("\n")

describe("license lines", () => {
  // Skipped only outside CI, where a copy may lack Git's data: in CI, a Git
  // that cannot read the checkout fails the case rather than skipping it.
  it.skipIf(!isCheckout(root) && process.env["GITHUB_ACTIONS"] !== "true")(
    "are in every source file and every browser patch of the repository",
    () => {
      assert.deepStrictEqual(licenseLineFaults(root), [])
    }
  )

  it("are found in a tracked file's header and a patch's trailers, and nowhere else", () => {
    const folder = mkdtempSync(join(tmpdir(), "license-lines-"))
    try {
      const write = (file: string, text: string) => {
        mkdirSync(dirname(join(folder, file)), { recursive: true })
        writeFileSync(join(folder, file), text)
      }
      execFileSync("git", ["init", "-q"], { cwd: folder })
      write("src/stated.ts", "// SPDX-License-Identifier: AGPL-3.0-only\nexport const a = 1\n")
      write("src/unstated.ts", "export const a = 1\n")
      write("src/empty.ts", "// SPDX-License-Identifier: \nexport const a = 1\n")
      write("src/late.py", `${"# A line.\n".repeat(headerLines)}# SPDX-License-Identifier: MIT\n`)
      write("src/comment.css", "/* SPDX-License-Identifier: (MIT OR Apache-2.0) */\n")
      write("src/declared.html", "<!doctype html>\n<!-- SPDX-License-Identifier: MIT -->\n")
      write("tools/stated", "#!/usr/bin/env bash\n# SPDX-License-Identifier: AGPL-3.0-only\n")
      write("tools/unstated", "#!/usr/bin/env bash\necho\n")
      write("Dockerfile", "FROM scratch\n")
      write("notes.md", "No line is needed here.\n")
      write("data.unknown", "A kind the test does not know.\n")
      write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n")
      write(
        detectorManifest,
        JSON.stringify({ files: { "copied/LICENSE": {}, "copied/lib.js": {}, "unlicensed/lib.js": {} } })
      )
      write("tests/reference/detectors/copied/LICENSE", "MIT License\n")
      write("tests/reference/detectors/copied/lib.js", "export const copied = 1\n")
      write("tests/reference/detectors/copied/capture.js", "import \"./lib.js\"\n")
      write("tests/reference/detectors/unlicensed/lib.js", "export const copied = 1\n")
      const trailers = "License: AGPL-3.0-only\nVerified-By: a test"
      write("browser/patches/0001-Stated.patch", patch(`Why.\n\n${trailers}\n`))
      write("browser/patches/third_party/angle/0001-Stated.patch", patch("Why.\n\nLicense: BSD-3-Clause\n"))
      write("browser/patches/0002-Unstated.patch", patch("Why.\n\nVerified-By: a test\n"))
      write("browser/patches/0003-Not-a-trailer.patch", patch(`${trailers}\n\nWhy, after it.\n`))
      write("browser/patches/0004-In-the-diff.patch", patch("Why.\n", ` ${trailers}\n+License: MIT\n`))
      // Added whatever ignore files the machine's Git settings name.
      execFileSync("git", ["add", "--force", "."], { cwd: folder })
      write("src/untracked.ts", "export const a = 1\n")
      assert.deepStrictEqual(licenseLineFaults(folder).toSorted(), [
        "Dockerfile: no SPDX-License-Identifier line in its first 5 lines",
        "browser/patches/0002-Unstated.patch: no License: trailer in its commit message",
        "browser/patches/0003-Not-a-trailer.patch: no License: trailer in its commit message",
        "browser/patches/0004-In-the-diff.patch: no License: trailer in its commit message",
        "data.unknown: of a kind this test does not know; add its extension or name to a list",
        "src/empty.ts: no SPDX-License-Identifier line in its first 5 lines",
        "src/late.py: no SPDX-License-Identifier line in its first 5 lines",
        "src/unstated.ts: no SPDX-License-Identifier line in its first 5 lines",
        "tests/reference/detectors/copied/capture.js: no SPDX-License-Identifier line in its first 5 lines",
        "tests/reference/detectors/unlicensed/lib.js: no SPDX-License-Identifier line in its first 5 lines",
        "tools/unstated: no SPDX-License-Identifier line in its first 5 lines"
      ])
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
