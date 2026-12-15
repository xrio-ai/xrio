// SPDX-License-Identifier: AGPL-3.0-only
/**
 * How the repository's files state their licenses, for the tests that read
 * them: the licenses a file may state, Xrio's own two among them; each kind
 * of file, with the comments of its language; and the reader of the SPDX
 * line a source file starts with. The license lines' test holds every file
 * to it, and the notices' test reads with it which license a bundled file
 * states, so that the two read a file alike.
 */
import { basename, extname } from "node:path"
import { ownLicenses } from "../infra/packages/Published.ts"

/**
 * The license expressions this repository's files and patches state, each
 * for its reason. A line or a trailer that states any other fails, so that a
 * new license is added here, with its reason, when it first comes.
 */
const licenses: ReadonlySet<string> = new Set([
  // Xrio's own two: the AGPL for its code, and MIT for the contract and the
  // SDKs, which an application that uses Xrio imports.
  ...ownLicenses,
  // Code and data taken in from projects under that license, Chromium's
  // among them, the files generated from them, and the patches that keep the
  // license of the code they change.
  "BSD-3-Clause",
  // fontconfig's configuration files, which keep fontconfig's license.
  "HPND-sell-variant",
  // Docker's AppArmor profile for containers, which the image's profile
  // keeps with Docker's license.
  "Apache-2.0",
  // The driver's types of the DevTools protocol, generated from Xrio's own
  // domain and from Chromium's and V8's definitions, whose descriptions they
  // keep.
  "AGPL-3.0-only AND BSD-3-Clause"
])

/** Whether `expression`, an SPDX line's or a `License:` trailer's, states one of `licenses`. */
export const isLicense = (expression: string): boolean => licenses.has(expression)

/** The licenses of `licenses` that Xrio's own code carries; any other is another project's. */
export const ownLicenseSet: ReadonlySet<string> = new Set(ownLicenses)

/**
 * The patterns that find a file's SPDX line in a language's comments, each
 * capturing the line's license expression.
 */
export interface CommentSyntax {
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

/**
 * The comments of the shells, Python, GN, the DevTools protocol's PDL, TOML,
 * YAML, AppArmor's profiles and the settings files: `#`.
 */
const hashComments = commentSyntax({ lineMark: "#" })

/** The comments of HTML and XML: `<!--` to `-->`, after the document's declarations. */
const markupComments = commentSyntax({ block: { open: "<!--", close: "-->" }, declarations: true })

/**
 * The extensions of source files, code and configuration in a language of its
 * own, each with its language's comments.
 */
const sourceExtensions: ReadonlyMap<string, CommentSyntax> = new Map([
  [".apparmor", hashComments],
  [".cc", cComments],
  [".conf", markupComments],
  [".css", cssComments],
  [".gn", hashComments],
  [".gni", hashComments],
  [".h", cComments],
  [".html", markupComments],
  [".inc", cComments],
  [".js", cComments],
  [".mjs", cComments],
  [".pdl", hashComments],
  [".plist", markupComments],
  [".ps1", hashComments],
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
 * test fixtures (`.aff`, `.bdic`, `.db`, `.dic`, `.json`, `.mp4`, `.pem`, `.typed`),
 * images (`.svg`), as the README's logo, which no license of the repository
 * covers, license texts (`.license`), and lists a tool reads line by line (`.packages`,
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
  ".mp4",
  ".packages",
  ".patch",
  ".pem",
  ".svg",
  ".txt",
  ".typed"
])

/**
 * The names of files that are not source and have no extension of the list
 * above: license texts and notices, the browser patches' `series`, which
 * `export.sh` writes and `import.sh` reads as a list, `.node-version`,
 * which version managers read whole as one value, and `README.chromium`,
 * the fields Chromium's license tool reads for an entry of the browser's
 * credits, which hold no comment.
 */
const otherNames: ReadonlySet<string> = new Set([".node-version", "LICENSE", "NOTICE", "README.chromium", "series"])

/** A markup document's declaration, which may come before its SPDX line: an XML declaration or a document type. */
const declaration = /^(?:<\?xml\b.*\?>|<!doctype\b[^>]*>)\s*$/i

/**
 * The license the file whose text is `text`, written in a language whose
 * comments are `comments`, states in the SPDX line it starts with, when it
 * starts with one: the first line that is neither a shebang on the first
 * line, a declaration where the language has them, nor a line that only
 * opens a comment, is one, stating a license of `licenses`. It may stand
 * without a comment's mark only inside a block comment a line before it
 * opened, and only a mark of the file's own language makes a comment, so
 * that a page's or a program's own text that names the marker is no SPDX
 * line.
 */
export const statedLicense = (text: string, comments: CommentSyntax): string | undefined => {
  const { declarations, inBlock, opener, ownComments } = comments
  const lines = text.split("\n")
  const first = lines.findIndex((line, index) =>
    !(index === 0 && line.startsWith("#!")) && !(declarations && declaration.test(line)) && opener?.test(line) !== true
  )
  const line = lines[first] ?? ""
  const opened = opener !== undefined && lines.slice(0, first).some((before) => opener.test(before))
  const expression = ownComments.map((pattern) => pattern.exec(line)?.[1]).find((found) => found !== undefined) ??
    (opened ? inBlock?.exec(line)?.[1] : undefined)
  return expression !== undefined && isLicense(expression) ? expression : undefined
}

/**
 * Whether the file at `file`, whose text is `text`, is source, given as its
 * language's comments, needs no line, or is of a kind this module does not
 * know. A file with neither a known name nor a known extension is source
 * when it starts with a shebang, and read as a shell's, with `#` comments.
 */
export const kindOf = (file: string, text: string): CommentSyntax | "other" | "unknown" => {
  const name = basename(file)
  const comments = sourceNames.get(name) ?? sourceExtensions.get(extname(name))
  if (comments !== undefined) return comments
  if (otherNames.has(name) || otherExtensions.has(extname(name))) return "other"
  return text.startsWith("#!") ? hashComments : "unknown"
}

/**
 * The license the source file at `file`, whose text is `text`, states in the
 * SPDX line it starts with, read by its language's comments; none for a file
 * that is not source, or that starts with no such line.
 */
export const sourceLicense = (file: string, text: string): string | undefined => {
  const kind = kindOf(file, text)
  return kind === "other" || kind === "unknown" ? undefined : statedLicense(text, kind)
}
