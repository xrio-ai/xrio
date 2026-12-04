// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Every source file of the repository's own starts with an
 * `SPDX-License-Identifier` line, and every patch to the browser ends with a
 * `License:` trailer, which states its license, and a `Verified-By:` trailer,
 * which names the tests that show it works. `browser/tools/export.sh` refuses
 * to export a commit without either trailer, but a patch edited by hand
 * reaches the repository without passing it; this test, which `pnpm check`
 * runs on every pull request, holds the line and both trailers.
 *
 * Each file Git tracks is either a source file, which needs the line, or
 * another kind the test names, which does not. Source is code, configuration
 * written in a language of its own, and the settings files of Git and the
 * tools, each of which holds a comment. The other kinds are documents, data
 * and test fixtures, license texts, binary files, the lists a tool reads line
 * by line as its entries, and a file a tool reads whole as one value. A file
 * of a kind the test does not know fails it, so that a new kind is sorted
 * when it first comes, not left unchecked.
 */
import { Schema } from "effect"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { basename, dirname, extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"
import { isCheckout, trackedFiles, withCheckout } from "./GitCheckout.ts"

/** The repository's root, above this file's folder. */
const root = fileURLToPath(new URL("../", import.meta.url))

/** The extensions of source files: code, and configuration in a language of its own. */
const sourceExtensions: ReadonlySet<string> = new Set([
  ".cc",
  ".conf",
  ".css",
  ".gn",
  ".h",
  ".html",
  ".inc",
  ".js",
  ".mjs",
  ".pdl",
  ".py",
  ".sh",
  ".toml",
  ".ts",
  ".yaml",
  ".yml"
])

/** The names of source files with no extension of the list above: Git's and the tools' settings. */
const sourceNames: ReadonlySet<string> = new Set([
  ".env.example",
  ".gitattributes",
  ".gitignore",
  ".shellcheckrc",
  "Dockerfile"
])

/**
 * The extensions of files that are not source: documents (`.md`), data and
 * test fixtures (`.aff`, `.bdic`, `.db`, `.dic`, `.json`, `.pem`, `.typed`),
 * license texts (`.license`), and lists a tool reads line by line (`.packages`,
 * `.txt`), as `browser/fonts/sources.txt`, which the browser's build reads as
 * one of its inputs. A browser patch, `.patch`, states its license in its own
 * trailer instead.
 */
const otherExtensions: ReadonlySet<string> = new Set([
  ".aff",
  ".bdic",
  ".db",
  ".dic",
  ".json",
  ".license",
  ".md",
  ".packages",
  ".patch",
  ".pem",
  ".txt",
  ".typed"
])

/**
 * The names of files that are not source and have no extension of the list
 * above: license texts, the browser patches' `series`, which `export.sh`
 * writes and `import.sh` reads as a list, and `.node-version`, which version
 * managers read whole as one value.
 */
const otherNames: ReadonlySet<string> = new Set([".node-version", "LICENSE", "series"])

/**
 * Files that need no SPDX line, by their paths from the repository's root:
 * the lockfiles, which pnpm and uv write whole.
 */
const generatedFiles: ReadonlySet<string> = new Set(["pnpm-lock.yaml", "sdks/python/uv.lock"])

/**
 * The manifest of the detectors the parity harness serves, copied in from
 * their projects. It lists each copied file, by its path from its own folder.
 */
const detectorManifest = "tests/reference/detectors/manifest.json"

/** What this test reads of the detectors' manifest: the files it lists. */
const DetectorManifest = Schema.fromJsonString(Schema.Struct({ files: Schema.Record(Schema.String, Schema.Unknown) }))

/** The `LICENSE` beside `file`, in its folder. */
const licenseOf = (file: string) => join(dirname(file), "LICENSE")

/**
 * The copied detectors' files, by their paths from the repository's root:
 * those the manifest lists in a folder whose `LICENSE` it lists too and Git
 * tracks, `tracked`. They keep their projects' text as it was, and that
 * `LICENSE` states their license. A file of ours beside them, as the script
 * that posts a detector's results or the page that loads it, is source as any
 * other.
 */
const copiedDetectorFiles = (folder: string, tracked: ReadonlySet<string>): ReadonlySet<string> => {
  if (!tracked.has(detectorManifest)) return new Set()
  const manifestFolder = dirname(detectorManifest)
  const text = readFileSync(join(folder, detectorManifest), "utf8")
  const listed = Object.keys(Schema.decodeUnknownSync(DetectorManifest)(text).files)
  return new Set(
    listed
      .filter((file) => listed.includes(licenseOf(file)) && tracked.has(join(manifestFolder, licenseOf(file))))
      .map((file) => join(manifestFolder, file))
  )
}

/** The operators of an SPDX license expression, which no license's identifier may be. */
const operators: ReadonlySet<string> = new Set(["AND", "OR", "WITH"])

/** A license's identifier, or an exception's, as `AGPL-3.0-only`, `GPL-2.0+` or `LicenseRef-Ours`. */
const identifier = /^[A-Za-z0-9][A-Za-z0-9.+-]*$/

/**
 * Whether `expression` is an SPDX license expression: licenses joined by
 * `AND` or `OR`, each an identifier, an identifier `WITH` an exception's, or
 * an expression in parentheses, as `AGPL-3.0-only` or
 * `(MIT OR Apache-2.0) AND BSD-3-Clause`. A parenthesis left open or never
 * opened, an operator with nothing on one side and two licenses with no
 * operator between them are not.
 */
const isLicenseExpression = (expression: string): boolean => {
  const tokens = expression.match(/[()]|[^\s()]+/g) ?? []
  let next = 0
  const takeIdentifier = (): boolean => {
    const token = tokens[next]
    if (token === undefined || !identifier.test(token) || operators.has(token)) return false
    next += 1
    return true
  }
  const takeLicense = (): boolean => {
    if (tokens[next] === "(") {
      next += 1
      if (!takeExpression() || tokens[next] !== ")") return false
      next += 1
      return true
    }
    if (!takeIdentifier()) return false
    if (tokens[next] !== "WITH") return true
    next += 1
    return takeIdentifier()
  }
  const takeExpression = (): boolean => {
    if (!takeLicense()) return false
    while (tokens[next] === "AND" || tokens[next] === "OR") {
      next += 1
      if (!takeLicense()) return false
    }
    return true
  }
  return takeExpression() && next === tokens.length
}

/** A line that only opens a block comment, as `/*`, `/**` or `<!--`. */
const commentOpener = /^\s*(?:\/\*+|<!--)\s*$/

/**
 * A line that may come before a file's SPDX line: an XML declaration, a
 * document type, or a line that only opens a comment. A shebang may too, as
 * the first line.
 */
const preamble = /^(?:<\?xml\b.*\?>|<!doctype\b[^>]*>)\s*$/i

/**
 * The SPDX line as a comment of its own: the marker and its license
 * expression, after a comment's mark, and before nothing but the end of a
 * block comment.
 */
const commentedSpdxLine = /^\s*(?:\/\/|#|\/\*+|\*|<!--)\s*SPDX-License-Identifier: (.*?)\s*(?:\*\/|-->)?\s*$/

/** The SPDX line inside a block comment opened on an earlier line: the marker and its license expression alone. */
const bareSpdxLine = /^\s*SPDX-License-Identifier: (.*?)\s*$/

/**
 * Whether the file whose text is `text` starts with its SPDX line: the first
 * line that is neither a shebang on the first line, of the `preamble` nor a
 * `commentOpener` is one, with a license expression. It may be bare only
 * inside a comment a line before it opened, so that a page's or a program's
 * own text that names the marker is no SPDX line.
 */
const startsWithSpdxLine = (text: string): boolean => {
  const lines = text.split("\n")
  const first = lines.findIndex((line, index) =>
    !(index === 0 && line.startsWith("#!")) && !preamble.test(line) && !commentOpener.test(line)
  )
  const line = lines[first] ?? ""
  const inComment = lines.slice(0, first).some((before) => commentOpener.test(before))
  const expression = commentedSpdxLine.exec(line)?.[1] ?? (inComment ? bareSpdxLine.exec(line)?.[1] : undefined)
  return expression !== undefined && isLicenseExpression(expression)
}

/**
 * The commit message of the patch whose text is `text`, as `git log
 * --format=%B` gives it to `export.sh`: its subject, a blank line, and its
 * body, which runs from the blank line after the mail's headers to the `---`
 * line before the patch's summary; a line of the diff below it is no part of
 * it. A header too long for a line goes on in lines that start with a blank.
 */
const commitMessage = (text: string): string | undefined => {
  const lines = text.split("\n")
  const headersEnd = lines.indexOf("")
  const bodyEnd = lines.indexOf("---", headersEnd)
  if (headersEnd === -1 || bodyEnd === -1) return undefined
  const subjectStart = lines.findIndex((line, index) => index < headersEnd && line.startsWith("Subject: "))
  if (subjectStart === -1) return undefined
  const subjectEnd = lines.findIndex((line, index) => index > subjectStart && !/^[ \t]/.test(line))
  const subject = lines.slice(subjectStart, subjectEnd).join("").slice("Subject: ".length)
  return [subject, "", ...lines.slice(headersEnd + 1, bodyEnd)].join("\n")
}

/**
 * The trailers `export.sh` asks of every patch's commit message, each by its
 * name with what its value must be: `License:` a license expression, and
 * `Verified-By:` the tests that show the patch still works, in any words.
 */
const requiredTrailers: ReadonlyArray<readonly [name: string, isValue: (value: string) => boolean]> = [
  ["License", isLicenseExpression],
  ["Verified-By", (value) => value.trim() !== ""]
]

/**
 * The names of the required trailers that the patch whose text is `text`
 * lacks, as `git interpret-trailers --parse` reads the trailers of its commit
 * message, which is how `export.sh` reads them.
 */
const missingTrailers = (text: string): Array<string> => {
  const message = commitMessage(text)
  const trailers = message === undefined
    ? []
    : execFileSync("git", ["interpret-trailers", "--parse"], { input: message, encoding: "utf8" }).split("\n")
  return requiredTrailers
    .filter(([name, isValue]) =>
      !trailers.some((line) => line.startsWith(`${name}: `) && isValue(line.slice(`${name}: `.length)))
    )
    .map(([name]) => name)
}

/**
 * The browser patches among `tracked`, by their paths from the root: each
 * `.patch` file under `browser/patches/`, and each file a `series` there
 * names, whatever its name, since `import.sh` applies every file its series
 * names. A `series` names each by its path from its own folder, one to a line,
 * and skips blank lines and those that start with `#`, as `import.sh` does.
 */
const browserPatches = (folder: string, tracked: ReadonlyArray<string>): ReadonlySet<string> => {
  const underPatches = tracked.filter((file) => file.startsWith("browser/patches/"))
  const named = underPatches
    .filter((file) => basename(file) === "series")
    .flatMap((series) =>
      readFileSync(join(folder, series), "utf8")
        .split("\n")
        .filter((line) => !/^\s*(?:#|$)/.test(line))
        .map((line) => join(dirname(series), line))
    )
  return new Set([...underPatches.filter((file) => file.endsWith(".patch")), ...named])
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
 * What the checkout at `folder` lacks, one line for each file that breaks
 * the rule above, by its path from it: each file Git tracks there, in Git's
 * order, then each patch a `series` names that Git does not track.
 */
const licenseLineFaults = (folder: string): Array<string> => {
  const files = trackedFiles(folder)
  const tracked = new Set(files)
  const copied = copiedDetectorFiles(folder, tracked)
  const patches = browserPatches(folder, files)
  const untrackedPatches = [...patches]
    .filter((patch) => !tracked.has(patch))
    .map((patch) => `${patch}: named by its series, but not in the repository`)
  return files.flatMap((file) => {
    const text = readFileSync(join(folder, file), "latin1")
    if (patches.has(file)) {
      return missingTrailers(text).map((name) => `${file}: no ${name}: trailer in its commit message`)
    }
    if (generatedFiles.has(file) || copied.has(file)) return []
    const kind = kindOf(file, text)
    if (kind === "unknown") {
      return [`${file}: of a kind this test does not know; add its extension or name to a list`]
    }
    if (kind === "other") return []
    return startsWithSpdxLine(text) ? [] : [`${file}: does not start with an SPDX-License-Identifier line`]
  }).concat(untrackedPatches)
}

/** A patch as `export.sh` writes one, with `message` as its commit message's body. */
const patch = (message: string, diff = " context\n+added\n") =>
  [
    "From 0000000000000000000000000000000000000000 Mon Sep 17 00:00:00 2001",
    "From: An Author <author@example.com>",
    "Date: Sat, 7 Nov 2026 10:17:08 +0000",
    "Subject: Change a file whose name is long enough that the subject",
    " goes on in a second line",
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

  it("are found at a tracked file's start and in a patch's trailers, and nowhere else", () => {
    const trailers = "License: AGPL-3.0-only\nVerified-By: a test"
    const tracked = {
      "src/stated.ts": "// SPDX-License-Identifier: AGPL-3.0-only\nexport const a = 1\n",
      "src/unstated.ts": "export const a = 1\n",
      "src/empty.ts": "// SPDX-License-Identifier: \nexport const a = 1\n",
      "src/reminder.ts": "// TODO: add SPDX-License-Identifier: AGPL-3.0-only\nexport const a = 1\n",
      "src/after-code.ts": "export const a = 1\n\n// SPDX-License-Identifier: MIT\n",
      "src/comment.css": "/* SPDX-License-Identifier: (MIT OR Apache-2.0) */\n",
      "src/compound.ts": "// SPDX-License-Identifier: (MIT OR Apache-2.0) AND BSD-3-Clause\n",
      "src/exception.ts": "// SPDX-License-Identifier: GPL-2.0-only WITH Classpath-exception-2.0\n",
      "src/unclosed.ts": "// SPDX-License-Identifier: (MIT OR Apache-2.0\n",
      "src/unopened.ts": "// SPDX-License-Identifier: MIT OR Apache-2.0)\n",
      "src/dangling.ts": "// SPDX-License-Identifier: MIT OR\n",
      "src/unjoined.ts": "// SPDX-License-Identifier: MIT Apache-2.0\n",
      "src/bare.html": "<!doctype html>\nSPDX-License-Identifier: MIT\n",
      "src/block.h": "/*\n * SPDX-License-Identifier: BSD-3-Clause\n */\n",
      "src/declared.html": "<!doctype html>\n<!-- SPDX-License-Identifier: MIT -->\n",
      "src/fonts.conf": "<?xml version=\"1.0\"?>\n<!DOCTYPE fontconfig>\n<!--\n\tSPDX-License-Identifier: MIT\n-->\n",
      "tools/stated": "#!/usr/bin/env bash\n# SPDX-License-Identifier: AGPL-3.0-only\n",
      "tools/unstated": "#!/usr/bin/env bash\necho\n",
      "Dockerfile": "FROM scratch\n",
      ".gitignore": "node_modules/\n",
      ".node-version": "26\n",
      "notes.md": "No line is needed here.\n",
      "data.unknown": "A kind the test does not know.\n",
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      [detectorManifest]: JSON.stringify({
        files: {
          "copied/LICENSE": {},
          "copied/lib.js": {},
          "unlicensed/lib.js": {},
          "untracked-license/LICENSE": {},
          "untracked-license/lib.js": {}
        }
      }),
      "tests/reference/detectors/copied/LICENSE": "MIT License\n",
      "tests/reference/detectors/copied/lib.js": "export const copied = 1\n",
      "tests/reference/detectors/copied/capture.js": "import \"./lib.js\"\n",
      "tests/reference/detectors/unlicensed/lib.js": "export const copied = 1\n",
      "tests/reference/detectors/untracked-license/lib.js": "export const copied = 1\n",
      "browser/patches/Stated.patch": patch(`Why.\n\n${trailers}\n`),
      "browser/patches/Unspaced.patch": patch("Why.\n\nLicense:BSD-3-Clause\nVerified-By:a test\n"),
      "browser/patches/third_party/angle/Stated.patch": patch("Why.\n\nLicense: BSD-3-Clause\nVerified-By: a test\n"),
      "browser/patches/Unlicensed.patch": patch("Why.\n\nVerified-By: a test\n"),
      "browser/patches/Unclosed.patch": patch("Why.\n\nLicense: (MIT OR Apache-2.0\nVerified-By: a test\n"),
      "browser/patches/Unverified.patch": patch("Why.\n\nLicense: AGPL-3.0-only\n"),
      "browser/patches/Verified-by-nothing.patch": patch("Why.\n\nLicense: AGPL-3.0-only\nVerified-By: \n"),
      "browser/patches/Not-a-trailer.patch": patch(`${trailers}\n\nWhy, after it.\n`),
      "browser/patches/After-prose.patch": patch("Why.\nLicense: BSD-3-Clause\nVerified-By: a test\n"),
      "browser/patches/In-the-diff.patch": patch("Why.\n", ` ${trailers}\n+License: MIT\n`),
      "browser/patches/Listed.txt": patch("Why.\n\nVerified-By: a test\n"),
      "browser/patches/Unlisted.txt": "Notes, which no series names.\n",
      "browser/patches/series": "# The order.\n\nStated.patch\nListed.txt\nMissing.patch\n"
    }
    const untracked = {
      "src/untracked.ts": "export const a = 1\n",
      "tests/reference/detectors/untracked-license/LICENSE": "MIT License\n"
    }
    assert.deepStrictEqual(withCheckout(tracked, untracked, licenseLineFaults).toSorted(), [
      ".gitignore: does not start with an SPDX-License-Identifier line",
      "Dockerfile: does not start with an SPDX-License-Identifier line",
      "browser/patches/After-prose.patch: no License: trailer in its commit message",
      "browser/patches/After-prose.patch: no Verified-By: trailer in its commit message",
      "browser/patches/In-the-diff.patch: no License: trailer in its commit message",
      "browser/patches/In-the-diff.patch: no Verified-By: trailer in its commit message",
      "browser/patches/Listed.txt: no License: trailer in its commit message",
      "browser/patches/Missing.patch: named by its series, but not in the repository",
      "browser/patches/Not-a-trailer.patch: no License: trailer in its commit message",
      "browser/patches/Not-a-trailer.patch: no Verified-By: trailer in its commit message",
      "browser/patches/Unclosed.patch: no License: trailer in its commit message",
      "browser/patches/Unlicensed.patch: no License: trailer in its commit message",
      "browser/patches/Unverified.patch: no Verified-By: trailer in its commit message",
      "browser/patches/Verified-by-nothing.patch: no Verified-By: trailer in its commit message",
      "data.unknown: of a kind this test does not know; add its extension or name to a list",
      "src/after-code.ts: does not start with an SPDX-License-Identifier line",
      "src/bare.html: does not start with an SPDX-License-Identifier line",
      "src/dangling.ts: does not start with an SPDX-License-Identifier line",
      "src/empty.ts: does not start with an SPDX-License-Identifier line",
      "src/reminder.ts: does not start with an SPDX-License-Identifier line",
      "src/unclosed.ts: does not start with an SPDX-License-Identifier line",
      "src/unjoined.ts: does not start with an SPDX-License-Identifier line",
      "src/unopened.ts: does not start with an SPDX-License-Identifier line",
      "src/unstated.ts: does not start with an SPDX-License-Identifier line",
      "tests/reference/detectors/copied/capture.js: does not start with an SPDX-License-Identifier line",
      "tests/reference/detectors/unlicensed/lib.js: does not start with an SPDX-License-Identifier line",
      "tests/reference/detectors/untracked-license/lib.js: does not start with an SPDX-License-Identifier line",
      "tools/unstated: does not start with an SPDX-License-Identifier line"
    ])
  })
})
