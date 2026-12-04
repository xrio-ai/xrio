// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Every source file of the repository's own starts with an
 * `SPDX-License-Identifier` line, and every patch to the browser ends with a
 * `License:` trailer, which states its license, and a `Verified-By:` trailer,
 * which names the tests that show it works. `browser/tools/export.sh` refuses
 * to export a commit without either trailer, but a patch edited by hand
 * reaches the repository without passing it; this test, which `pnpm check`
 * runs in CI before a pull request can merge, holds the line and both
 * trailers. The line is a comment in its file's own language, and the line
 * and the `License:` trailer each state one of the licenses this repository
 * carries.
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

/**
 * The license expressions this repository's files and patches state, each
 * for its reason. A line or a trailer that states any other fails, so that a
 * new license is added here, with its reason, when it first comes.
 */
const licenses: ReadonlySet<string> = new Set([
  // Xrio's own code, but for the packages the next names.
  "AGPL-3.0-only",
  // The contract and the SDKs, which an application that uses Xrio imports.
  "MIT",
  // Code taken in from projects under that license, Chromium's among them,
  // and the patches that keep the license of the code they change.
  "BSD-3-Clause",
  // fontconfig's configuration files, which keep fontconfig's license.
  "HPND-sell-variant"
])

/**
 * The patterns that find a file's SPDX line in a language's comments, each
 * capturing the line's license expression.
 */
interface CommentSyntax {
  /** A line that only opens a block comment, after which the SPDX line may stand bare. */
  readonly opener: RegExp | undefined
  /** The SPDX line as a comment of its own, in each form the language has. */
  readonly ownComments: ReadonlyArray<RegExp>
  /** The SPDX line inside a block comment an earlier line opened. */
  readonly inBlock: RegExp | undefined
  /** Whether a markup document's declarations may come before the line. */
  readonly declarations: boolean
}

/** `text`, with each character a regular expression gives a meaning escaped. */
const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")

/** The SPDX line's marker and its license expression, which the patterns capture. */
const marker = "SPDX-License-Identifier: (.*?)\\s*"

/**
 * The syntax of a language whose comments run from `lineMark` to the line's
 * end, or from `block.open` to `block.close`, a block's own lines starting
 * with `block.innerMark` or nothing, and whose documents may start with
 * `declarations`. An opener may repeat its inner mark, as `/**` does.
 */
const commentSyntax = (marks: {
  readonly lineMark?: string
  readonly block?: { readonly open: string; readonly close: string; readonly innerMark?: string }
  readonly declarations?: boolean
}): CommentSyntax => {
  const { block, lineMark } = marks
  const lineComments = lineMark === undefined ? [] : [new RegExp(`^\\s*${literal(lineMark)}\\s*${marker}$`)]
  const declarations = marks.declarations ?? false
  if (block === undefined) return { opener: undefined, ownComments: lineComments, inBlock: undefined, declarations }
  const inner = block.innerMark === undefined ? "" : literal(block.innerMark)
  const open = `${literal(block.open)}${inner === "" ? "" : `${inner}*`}`
  const close = `(?:${literal(block.close)}\\s*)?`
  return {
    opener: new RegExp(`^\\s*${open}\\s*$`),
    ownComments: [...lineComments, new RegExp(`^\\s*${open}\\s*${marker}${close}$`)],
    inBlock: new RegExp(`^\\s*${inner === "" ? "" : `(?:${inner}\\s*)?`}${marker}${close}$`),
    declarations
  }
}

/** The comments of C, C++, JavaScript and TypeScript: `//`, and block comments from `/*`, whose lines may start with `*`. */
const cComments = commentSyntax({ lineMark: "//", block: { open: "/*", close: "*/", innerMark: "*" } })

/** CSS's comments: block comments from `/*` only, as C's. */
const cssComments = commentSyntax({ block: { open: "/*", close: "*/", innerMark: "*" } })

/** The comments of the shells, Python, GN, the DevTools protocol's PDL, TOML, YAML and the settings files: `#`. */
const hashComments = commentSyntax({ lineMark: "#" })

/** The comments of HTML and XML: `<!--` to `-->`, after the document's declarations. */
const markupComments = commentSyntax({ block: { open: "<!--", close: "-->" }, declarations: true })

/**
 * The extensions of source files, code and configuration in a language of its
 * own, each with its language's comments.
 */
const sourceExtensions: ReadonlyMap<string, CommentSyntax> = new Map([
  [".cc", cComments],
  [".conf", markupComments],
  [".css", cssComments],
  [".gn", hashComments],
  [".h", cComments],
  [".html", markupComments],
  [".inc", cComments],
  [".js", cComments],
  [".mjs", cComments],
  [".pdl", hashComments],
  [".py", hashComments],
  [".sh", hashComments],
  [".toml", hashComments],
  [".ts", cComments],
  [".yaml", hashComments],
  [".yml", hashComments]
])

/**
 * The names of source files with no extension of the list above, Git's and
 * the tools' settings, each with its comments.
 */
const sourceNames: ReadonlyMap<string, CommentSyntax> = new Map([
  [".env.example", hashComments],
  [".gitattributes", hashComments],
  [".gitignore", hashComments],
  [".shellcheckrc", hashComments],
  ["Dockerfile", hashComments]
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

/** A markup document's declaration, which may come before its SPDX line: an XML declaration or a document type. */
const declaration = /^(?:<\?xml\b.*\?>|<!doctype\b[^>]*>)\s*$/i

/**
 * Whether the file whose text is `text`, written in a language whose comments
 * are `comments`, starts with its SPDX line: the first line that is neither a
 * shebang on the first line, a declaration where the language has them, nor a
 * line that only opens a comment, is one, stating a license of `licenses`. It
 * may stand without a comment's mark only inside a block comment a line
 * before it opened, and only a mark of the file's own language makes a
 * comment, so that a page's or a program's own text that names the marker is
 * no SPDX line.
 */
const startsWithSpdxLine = (text: string, comments: CommentSyntax): boolean => {
  const { declarations, inBlock, opener, ownComments } = comments
  const lines = text.split("\n")
  const first = lines.findIndex((line, index) =>
    !(index === 0 && line.startsWith("#!")) && !(declarations && declaration.test(line)) && opener?.test(line) !== true
  )
  const line = lines[first] ?? ""
  const opened = opener !== undefined && lines.slice(0, first).some((before) => opener.test(before))
  const expression = ownComments.map((pattern) => pattern.exec(line)?.[1]).find((found) => found !== undefined) ??
    (opened ? inBlock?.exec(line)?.[1] : undefined)
  return expression !== undefined && licenses.has(expression)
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
 * name with what its value must be: `License:` one of `licenses`, and
 * `Verified-By:` the tests that show the patch still works, in any words.
 */
const requiredTrailers: ReadonlyArray<readonly [name: string, isValue: (value: string) => boolean]> = [
  ["License", (value) => licenses.has(value)],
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
 * Whether the file at `file`, whose text is `text`, is source, given as its
 * language's comments, needs no line, or is of a kind this test does not
 * know. A file with neither a known name nor a known extension is source
 * when it starts with a shebang, and read as a shell's, with `#` comments.
 */
const kindOf = (file: string, text: string): CommentSyntax | "other" | "unknown" => {
  const name = basename(file)
  const comments = sourceNames.get(name) ?? sourceExtensions.get(extname(name))
  if (comments !== undefined) return comments
  if (otherNames.has(name) || otherExtensions.has(extname(name))) return "other"
  return text.startsWith("#!") ? hashComments : "unknown"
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
    return startsWithSpdxLine(text, kind) ? [] : [`${file}: does not start with an SPDX-License-Identifier line`]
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
      "src/comment.css": "/* SPDX-License-Identifier: MIT */\n",
      "src/unlisted.ts": "// SPDX-License-Identifier: MIT OR Apache-2.0\n",
      "src/doubled-plus.ts": "// SPDX-License-Identifier: GPL-2.0++\n",
      "src/dangling.ts": "// SPDX-License-Identifier: MIT OR\n",
      "src/bare.html": "<!doctype html>\nSPDX-License-Identifier: MIT\n",
      "src/block.h": "/*\n * SPDX-License-Identifier: BSD-3-Clause\n */\n",
      "src/starred.h": " * SPDX-License-Identifier: BSD-3-Clause\n",
      "src/hashed.ts": "# SPDX-License-Identifier: MIT\n",
      "src/marked-up.ts": "<!--\nSPDX-License-Identifier: MIT\n-->\n",
      "src/declared.ts": "<!doctype html>\n// SPDX-License-Identifier: MIT\n",
      "src/slashed.css": "// SPDX-License-Identifier: MIT\n",
      "src/declared.html": "<!doctype html>\n<!-- SPDX-License-Identifier: MIT -->\n",
      "src/c-block.html": "<!doctype html>\n/*\nSPDX-License-Identifier: MIT\n*/\n",
      "src/hashed.html": "<!doctype html>\n# SPDX-License-Identifier: MIT\n",
      "src/slashed.html": "<!doctype html>\n// SPDX-License-Identifier: MIT\n",
      "src/fonts.conf": "<?xml version=\"1.0\"?>\n<!DOCTYPE fontconfig>\n<!--\n\tSPDX-License-Identifier: MIT\n-->\n",
      "tools/stated": "#!/usr/bin/env bash\n# SPDX-License-Identifier: AGPL-3.0-only\n",
      "tools/slashed.py": "// SPDX-License-Identifier: MIT\n",
      "tools/c-block.sh": "/*\n * SPDX-License-Identifier: MIT\n */\n",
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
      "browser/patches/Unlisted.patch": patch("Why.\n\nLicense: MIT OR Apache-2.0\nVerified-By: a test\n"),
      "browser/patches/Doubled-plus.patch": patch("Why.\n\nLicense: GPL-2.0++\nVerified-By: a test\n"),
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
      "browser/patches/Doubled-plus.patch: no License: trailer in its commit message",
      "browser/patches/In-the-diff.patch: no License: trailer in its commit message",
      "browser/patches/In-the-diff.patch: no Verified-By: trailer in its commit message",
      "browser/patches/Listed.txt: no License: trailer in its commit message",
      "browser/patches/Missing.patch: named by its series, but not in the repository",
      "browser/patches/Not-a-trailer.patch: no License: trailer in its commit message",
      "browser/patches/Not-a-trailer.patch: no Verified-By: trailer in its commit message",
      "browser/patches/Unlicensed.patch: no License: trailer in its commit message",
      "browser/patches/Unlisted.patch: no License: trailer in its commit message",
      "browser/patches/Unverified.patch: no Verified-By: trailer in its commit message",
      "browser/patches/Verified-by-nothing.patch: no Verified-By: trailer in its commit message",
      "data.unknown: of a kind this test does not know; add its extension or name to a list",
      "src/after-code.ts: does not start with an SPDX-License-Identifier line",
      "src/bare.html: does not start with an SPDX-License-Identifier line",
      "src/c-block.html: does not start with an SPDX-License-Identifier line",
      "src/dangling.ts: does not start with an SPDX-License-Identifier line",
      "src/declared.ts: does not start with an SPDX-License-Identifier line",
      "src/doubled-plus.ts: does not start with an SPDX-License-Identifier line",
      "src/empty.ts: does not start with an SPDX-License-Identifier line",
      "src/hashed.html: does not start with an SPDX-License-Identifier line",
      "src/hashed.ts: does not start with an SPDX-License-Identifier line",
      "src/marked-up.ts: does not start with an SPDX-License-Identifier line",
      "src/reminder.ts: does not start with an SPDX-License-Identifier line",
      "src/slashed.css: does not start with an SPDX-License-Identifier line",
      "src/slashed.html: does not start with an SPDX-License-Identifier line",
      "src/starred.h: does not start with an SPDX-License-Identifier line",
      "src/unlisted.ts: does not start with an SPDX-License-Identifier line",
      "src/unstated.ts: does not start with an SPDX-License-Identifier line",
      "tests/reference/detectors/copied/capture.js: does not start with an SPDX-License-Identifier line",
      "tests/reference/detectors/unlicensed/lib.js: does not start with an SPDX-License-Identifier line",
      "tests/reference/detectors/untracked-license/lib.js: does not start with an SPDX-License-Identifier line",
      "tools/c-block.sh: does not start with an SPDX-License-Identifier line",
      "tools/slashed.py: does not start with an SPDX-License-Identifier line",
      "tools/unstated: does not start with an SPDX-License-Identifier line"
    ])
  })
})
