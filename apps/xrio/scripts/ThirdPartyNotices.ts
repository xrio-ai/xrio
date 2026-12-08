// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The third-party notices of a bundled package: the license text and notice
 * of every dependency whose code the bundle holds, and of every package of
 * the workspace it holds under a license other than its own, written into
 * one file at the package's root, `THIRD_PARTY_NOTICES.txt`, which is packed
 * with it. It is written for the `xrio` package's build, to be called after
 * the bundler has written its files and before the package is packed.
 */
import { Effect, FileSystem, Path, Result, Schema } from "effect"
import { fileURLToPath } from "node:url"
import semver from "semver"
import { parse as parseYaml } from "yaml"
import { parsedCode } from "./ParsedCode.ts"

/** The file this module writes, at the root of the package it is given. */
export const noticesFileName = "THIRD_PARTY_NOTICES.txt"

/**
 * The licenses a bundled package may declare, each by its SPDX identifier:
 * the permissive licenses most npm packages carry, MIT, ISC, the two BSD
 * licenses and Apache-2.0; and CC0-1.0, a dedication to the public domain,
 * which `@photostructure/tz-lookup`, the Engine's lookup of a location's
 * timezone, declares. And one license that is not permissive, the Mozilla
 * Public License 2.0, under which pdf.js adapted a function from Rob Wu's
 * `open-in-browser`, whose notice says where the license and the code's
 * source are. A package declaring any other expression fails, a choice of
 * two listed ones such as `MIT OR Apache-2.0` included, until the license is
 * added here with the reason it is.
 */
const allowedLicenses: ReadonlySet<string> = new Set([
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "CC0-1.0",
  "MPL-2.0"
])

/** A package that an installed package carries inside its own files, as its own build bundled it. */
export interface EmbeddedPackage {
  readonly name: string
  /** The version the host embeds, as the host's files show it, whose license text this repository keeps. */
  readonly version: string
  readonly license: string
  /** The package that embeds it, and the one version of it whose files were read for `version`. */
  readonly host: string
  readonly hostVersion: string
}

/**
 * The packages installed packages embed, each with the license it declares.
 * An embedded package need not be installed, nor installed at the version
 * embedded, so its license text is not read from `node_modules`: this
 * repository keeps it in `embedded/<name>@<version>/LICENSE` beside this
 * module, copied from that version's npm release. Each is kept for one version
 * of its host only, since another version of the host may embed another
 * version, whose copyright lines differ: a host at any other version fails
 * until its files are read again and the text kept for what it embeds.
 *
 * - pdf.js's legacy builds embed core-js, whose version they record as `3.51.0`.
 * - tldts's builds but its ES one embed tldts-core, built from the same commit
 *   as tldts-core 7.5.4, as the two releases' `gitHead` shows.
 */
export const embeddedPackages: ReadonlyArray<EmbeddedPackage> = [
  { name: "core-js", version: "3.51.0", license: "MIT", host: "pdfjs-dist", hostVersion: "6.5.438" },
  { name: "tldts-core", version: "7.5.4", license: "MIT", host: "tldts", hostVersion: "7.5.4" }
]

/** A file of a package's own source tree that holds another project's code, or its own named apart, and its builds embed. */
interface EmbeddedWork {
  /** The project, as the host names it where it says the code's license. */
  readonly name: string
  readonly license: string
  /**
   * The copyright lines of the file's own header, which a bundler drops with
   * its comments, so that the notice keeps them.
   */
  readonly copyright: ReadonlyArray<string>
  /**
   * Its license text: a file the host ships, by its path from the host's
   * root; or, where the host ships none, a file this repository keeps, copied
   * from the host's source at that version, in
   * `embedded/<host>@<host's version>/<project>/LICENSE`.
   */
  readonly licenseText: { readonly shippedByHost: string } | "kept"
}

/**
 * A copyright line of the headers of a package's own code, which a bundler
 * drops with its comments, so that the package's notice keeps it.
 */
interface OwnCopyright {
  /** The line, with its holder's years spanning those of every header that names the holder. */
  readonly line: string
  /** The one file whose header holds it, by its path under the tree's root, where it is only that file's. */
  readonly file?: string
}

/**
 * An installed package's own source tree, as its builds' source maps name
 * its files: the folders of the package's own code, the copyright lines of
 * their headers, and each file of other projects' code that its builds embed.
 * A source of the host's maps named by a URL is read as the URL it resolves
 * to, its `.` and `..` segments included. One in no package that is under the
 * tree's root but in neither, or outside the root, fails, since whose it is
 * cannot be told. Each is kept for one version of the host, as
 * `embeddedPackages` are: a host at any other version, as a host no tree
 * names, fails on any such source until its files are read again.
 */
export interface SourceTree {
  readonly host: string
  readonly hostVersion: string
  /** The start of the name a map gives every file of the host's builds. */
  readonly root: string
  /** The folders of the host's own code, and of its bundler's runtime, by their paths under `root`. */
  readonly own: ReadonlyArray<string>
  /** The copyright lines of the headers of the host's own code, printed in its notice. */
  readonly ownCopyright: ReadonlyArray<OwnCopyright>
  /** Each file of other projects' code that the host's builds embed, by its path under `root`. */
  readonly embedded: Readonly<Record<string, EmbeddedWork>>
}

/**
 * pdf.js's own code is in `src/`, and its viewer's in `web/`; webpack, which
 * builds it, names its runtime under `webpack/`. The headers of its own code
 * name Mozilla, each with the year of its file, and two files another holder:
 * `src/core/flate_stream.js`, a port of XPDF's code, Glyph & Cog, and
 * `src/shared/murmurhash3.js`, Opera. Its worker embeds five files
 * of its `external/` folder, each as pdf.js 6.5.438's source holds it, byte
 * for byte. Their licenses are those pdf.js's `external/<name>/README.md`
 * gives: Brotli's decoder is Google's, under Brotli's MIT license, whose text
 * `pdfjs-dist` does not ship, so it is kept as pdf.js's
 * `external/brotli/LICENSE_BROTLI` holds it; the QCMS, JBIG2 and OpenJPEG
 * files are generated from Mozilla's `pdf.js.qcms`, `pdf.js.jbig2` and
 * `pdf.js.openjpeg`, and released under their licenses, which `pdfjs-dist`
 * ships in its `wasm/` folder; and `qcms_utils.js` is pdf.js's own, under its
 * Apache-2.0 license, listed apart for its header's copyright line. The
 * libraries that pdf.js compiles to WebAssembly, PDFium's JBIG2 decoder,
 * OpenJPEG and qcms, are in `wasm/`, which the `xrio` package does not ship.
 *
 * domutils 3.2.2 and entities 4.5.0, which TypeScript builds one file at a
 * time, name each file's source by its URL on GitHub, at the commit the
 * release was built from: every source each names is a file of its own
 * repository's `src/`. Their built files keep their comments, and no header
 * there names a holder.
 */
export const sourceTrees: ReadonlyArray<SourceTree> = [
  {
    host: "pdfjs-dist",
    hostVersion: "6.5.438",
    root: "webpack://pdf.js/",
    own: ["./src/", "./web/", "webpack/"],
    ownCopyright: [
      { line: "Copyright 2012-2026 Mozilla Foundation" },
      { line: "Copyright 1996-2003 Glyph & Cog, LLC", file: "./src/core/flate_stream.js" },
      { line: "Copyright 2014 Opera Software ASA", file: "./src/shared/murmurhash3.js" }
    ],
    embedded: {
      "./external/brotli/decode.js": {
        name: "brotli",
        license: "MIT",
        copyright: ["Copyright 2017 Google Inc. All Rights Reserved."],
        licenseText: "kept"
      },
      "./external/qcms/qcms.js": {
        name: "pdf.js.qcms",
        license: "MIT",
        copyright: [],
        licenseText: { shippedByHost: "wasm/LICENSE_PDFJS_QCMS" }
      },
      "./external/qcms/qcms_utils.js": {
        name: "pdf.js",
        license: "Apache-2.0",
        copyright: ["Copyright 2025 Mozilla Foundation"],
        licenseText: { shippedByHost: "LICENSE" }
      },
      "./external/jbig2/jbig2.js": {
        name: "pdf.js.jbig2",
        license: "Apache-2.0",
        copyright: [],
        licenseText: { shippedByHost: "wasm/LICENSE_PDFJS_JBIG2" }
      },
      "./external/openjpeg/openjpeg.js": {
        name: "pdf.js.openjpeg",
        license: "BSD-2-Clause",
        copyright: [],
        licenseText: { shippedByHost: "wasm/LICENSE_PDFJS_OPENJPEG" }
      }
    }
  },
  {
    host: "domutils",
    hostVersion: "3.2.2",
    root: "https://raw.githubusercontent.com/fb55/domutils/0ab8bcf1ecfc70dfc93291a4cb2496578ac25e9c/",
    own: ["src/"],
    ownCopyright: [],
    embedded: {}
  },
  {
    host: "entities",
    hostVersion: "4.5.0",
    root: "https://raw.githubusercontent.com/fb55/entities/61afd4701eaa736978b13c7351cd3de9a96b04bc/",
    own: ["src/"],
    ownCopyright: [],
    embedded: {}
  }
]

/**
 * The ways a bundled file's comment says that its code came from another
 * project, as the files of the command's dependencies and the sources their
 * maps hold write them, in any case: each followed, on its own line or the
 * comment's next, by the address of where it came from.
 */
export const adaptedMarkerForms: ReadonlyArray<string> = [
  "adapted from",
  "taken from",
  "borrowed from",
  "ported from",
  "lifted from",
  "copied from",
  "forked from",
  "based on",
  "original work"
]

/** `text` as a regular expression that matches it as written. */
const literal = (text: string): string => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Any of `adaptedMarkerForms`, as a whole phrase. */
const markerForm = new RegExp(`\\b(?:${adaptedMarkerForms.map(literal).join("|")})\\b`, "gi")

/**
 * The ways a comment says where its code came from by its first word alone,
 * as "// From https://..." does: each a form only at the start of a comment
 * or of a line within one, and only with an address right after it, since
 * the word alone says nothing of the kind anywhere else.
 */
export const adaptedLeadingForms: ReadonlyArray<string> = ["from", "source:"]

/**
 * A line of a comment whose first word, after any `*` or `/` that marks the
 * line, is one of `adaptedLeadingForms`, right before an address; its form is
 * the group.
 */
const leadingForm = new RegExp(
  `^\\s*(?:[*/]+\\s*)?(${adaptedLeadingForms.map(literal).join("|")})(?=\\s+https?:\\/\\/)`,
  "i"
)

/** An address as a marker writes it: a URL up to whitespace, a quote, an angle bracket or a backslash. */
const markerAddress = /https?:\/\/[^\s"'`<>\\]+/gi

/** How many times `character` is in `text`. */
const countOf = (text: string, character: string): number => text.split(character).length - 1

/**
 * `found` without what ends the sentence or the brackets around it: a stop,
 * a comma, a semicolon or a colon at its end, and a closing bracket it does
 * not open, as in "(https://example.com/project).".
 */
const trimmedAddress = (found: string): string => {
  const last = found.at(-1) ?? ""
  const opening = last === ")" ? "(" : last === "]" ? "[" : undefined
  const unopened = opening !== undefined && countOf(found, last) > countOf(found, opening)
  return /^[.,;:]$/.test(last) || unopened ? trimmedAddress(found.slice(0, -1)) : found
}

/** The addresses in `text`, each as `trimmedAddress` reads it, with where it ends there. */
const addressesIn = (text: string): ReadonlyArray<{ readonly address: string; readonly end: number }> =>
  [...text.matchAll(markerAddress)].map((match) => {
    const address = trimmedAddress(match[0])
    return { address, end: match.index + address.length }
  })

/** The words `line`, a line of a comment, says: without any `*` or `/` that marks it, or the whitespace around them. */
const commentWords = (line: string): string => line.replace(/^\s*(?:[*/]+)?\s*/, "").trimEnd()

/** Whether a line's text after its last address leaves its sentence open for another, as "and", "or", "&" or a comma does. */
const leavesOpen = (text: string): boolean => /(?:\band|\bor|&|,)\s*$/i.test(text)

/** The forms on `line`, a line of a comment: each of `adaptedMarkerForms`, and a leading form, by where each starts. */
const formsOn = (line: string): ReadonlyArray<{ readonly form: string; readonly index: number }> => {
  const leading = leadingForm.exec(line)
  const forms = [...line.matchAll(markerForm)].map((match) => ({ form: match[0], index: match.index }))
  const first = leading?.[1]
  return first === undefined || leading === null
    ? forms
    : [{ form: first, index: leading.index + leading[0].length - first.length }, ...forms]
}

/**
 * A comment of a file, as its lines, each with its line in the file, counted
 * from 1, and its text without the marks that open and close the comment.
 */
type SourceComment = ReadonlyArray<{ readonly line: number; readonly text: string }>

/**
 * Whether `value`, a line comment's text, is a source map's or a source's own
 * directive, as `//# sourceMappingURL=` or `//@ sourceURL=`, which says
 * nothing of where code came from.
 */
const isDirective = (value: string): boolean => /^[#@]\s*source(?:Mapping)?URL=/.test(value)

/** JavaScript's line terminators, a CR and LF together as one, as the parser ends a line comment at each. */
const lineTerminator = /\r\n|[\n\r\u2028\u2029]/g

/** Text between two comments that holds one line terminator and, around it, whitespace that ends no line. */
const oneLineBreak = /^[^\S\n\r\u2028\u2029]*(?:\r\n|[\n\r\u2028\u2029])[^\S\n\r\u2028\u2029]*$/

/**
 * The comments of `text`, read by the bundler's parser as the language the
 * path `file` gives, so that a string, a template or a regular expression
 * that holds what starts a comment is none: each block comment, and each run
 * of line comments on consecutive lines with only whitespace between them, as
 * a comment that wraps its sentence over several `//` lines is one; but no
 * source map's directive. Lines end at each of JavaScript's line terminators,
 * as the parser's do. A text that does not parse as a module is read as
 * CommonJS, which a `return` at its top level needs. A JSON file, by its
 * path, has none, since JSON has no comments. Fails with the parser's errors
 * when it reads `text` neither way.
 */
export const commentsOf = (file: string, text: string): Result.Result<ReadonlyArray<SourceComment>, string> => {
  if (/\.json$/i.test(file)) return Result.succeed([])
  const asModule = parsedCode(file, text)
  const parsed = Result.isSuccess(asModule) ? asModule : parsedCode(file, text, { sourceType: "commonjs" })
  if (Result.isFailure(parsed)) {
    return Result.fail(
      `as a module: ${Result.isFailure(asModule) ? asModule.failure : ""}; as CommonJS: ${parsed.failure}`
    )
  }
  // The comments are in source order, so each line break only needs to be read once.
  const lineBreaks = text.matchAll(lineTerminator)
  let nextBreak = lineBreaks.next().value
  let lineNumber = 1
  const comments = new Array<Array<{ readonly line: number; readonly text: string }>>()
  let previous: { readonly type: string; readonly end: number } | undefined
  for (const comment of parsed.success.comments) {
    if (comment.type === "Line" && isDirective(comment.value)) {
      previous = undefined
      continue
    }
    while (nextBreak !== undefined && nextBreak.index + nextBreak[0].length <= comment.start) {
      lineNumber += 1
      nextBreak = lineBreaks.next().value
    }
    const lines = comment.value.split(lineTerminator).map((line, index) => ({ line: lineNumber + index, text: line }))
    const last = comments.at(-1)
    const continues = comment.type === "Line" && previous?.type === "Line" &&
      oneLineBreak.test(text.slice(previous.end, comment.start))
    if (continues && last !== undefined) last.push(...lines)
    else comments.push(lines)
    previous = comment
  }
  return Result.succeed(comments)
}

/** An address a line of a file gives, saying that its code came from another project. */
export interface AdaptedMarker {
  /** Its line, counted from 1. */
  readonly line: number
  /** The form of `adaptedMarkerForms` or `adaptedLeadingForms` it says it with, as the file writes it. */
  readonly form: string
  /** The address it gives. */
  readonly address: string
  /**
   * The words of the attribution that gives it, as the file writes them: its
   * line's, and the next line's where the marker reads that line too, joined
   * by a space, each without the `*` or `/` that marks it or the whitespace
   * around it, and never past the comment they are in.
   */
  readonly words: string
}

/**
 * Each address that a line of one of `comments` (`commentsOf`) gives after a
 * form of `adaptedMarkerForms`, or of `adaptedLeadingForms` where the line
 * starts with it: those after the form on its line and before any other form
 * there, each a marker of its own, since one sentence may name two projects;
 * and, for the last form of a line, those on the comment's next line too,
 * where the line gives none after the form or leaves its sentence open after
 * its last one ("... and"), and the next line holds no form of its own, as a
 * comment that wraps its sentence does. A marker never reads past its
 * comment. A form that gives no address there is none, since the check
 * cannot tell where its code came from.
 *
 * A limit: a line whose words hold a form and no address, followed in its
 * comment by a line with an address, is read as an attribution even where its
 * sentence has ended, as "Score based on link density." before "See
 * https://example.org/docs" is. Such a line stops the build until its words
 * are listed, with no notice and the reason. No rule tells it from a real
 * credit: Effect's `queryString.js` writes "This has been taken from Node.js
 * project." with a full stop, and its address on the next line.
 */
export const adaptedMarkersOf = (comments: ReadonlyArray<SourceComment>): ReadonlyArray<AdaptedMarker> =>
  comments.flatMap((lines) =>
    lines.flatMap(({ line, text }, index) => {
      const forms = formsOn(text)
      const next = lines[index + 1]?.text
      const following = next ?? ""
      return forms.flatMap(({ form, index: start }, at) => {
        const after = text.slice(start + form.length, forms[at + 1]?.index)
        const onLine = addressesIn(after)
        // After the last address as read, so that what `trimmedAddress` drops, as a comma, is the sentence's.
        const wraps = at === forms.length - 1 && next !== undefined &&
          (onLine.length === 0 || leavesOpen(after.slice(onLine.at(-1)?.end))) && formsOn(next).length === 0
        const words = [text, ...(wraps ? [following] : [])].map(commentWords).filter((said) => said !== "").join(" ")
        return [...onLine, ...(wraps ? addressesIn(following) : [])].map(({ address }) => ({
          line,
          form,
          address,
          words
        }))
      })
    })
  )

/** Code a bundled package's own files, or the sources their maps hold, say they hold from another project, and its notice. */
export interface AdaptedCode {
  /**
   * The package whose code holds it, by name, at whatever version: the one
   * whose file carries the marker, or whose source a map carries it in, as a
   * package another embeds, whose source the host's map holds.
   */
  readonly package: string
  /** The project it came from, as its notice is headed. */
  readonly origin: string
  /** How the package's files say so: by their markers' words, or by a file and its words. */
  readonly found: FoundByMarker | FoundByFile
  /** The notice it gets: a kept text, or none, with why. */
  readonly notice: KeptNotice | NoNotice
}

/**
 * Code the package's markers give the address of, by the words of their
 * attribution, whole and exactly as the markers' files write them
 * (`AdaptedMarker`): so that a release whose marker names another commit or
 * another file of the project, or says it otherwise, as "copied from" where
 * an idea was "based on" it, or says more, as "and includes code from it",
 * fails until it is read again.
 */
interface FoundByMarker {
  readonly _tag: "Marker"
  readonly says: string
}

/**
 * Code a marker with no address names, which the check cannot find and a
 * reading did: the file that holds it, by its path from the package's root,
 * and the words of the line of a comment it says it on, whole, as a marker's
 * line's words are read (`AdaptedMarker`), which a line of the file's
 * comments must still say when it is bundled, so that a release whose words
 * name another version of the project fails until it is read again.
 */
interface FoundByFile {
  readonly _tag: "File"
  readonly file: string
  readonly says: string
}

/**
 * A notice this repository keeps, as `<origin's folder>/<file>` in
 * `embedded/adapted/`, under its license, with where it was taken from.
 */
interface KeptNotice {
  readonly _tag: "Kept"
  readonly license: string
  readonly kept: string
  readonly takenFrom: string
}

/** No notice, with the reason none is needed. */
interface NoNotice {
  readonly _tag: "None"
  readonly reason: string
}

/** Code found by markers whose attribution `says` these words, as `FoundByMarker` says. */
const byMarker = (says: string): FoundByMarker => ({ _tag: "Marker", says })

/** Code found by `file` and the words it `says`, as `FoundByFile` says. */
const byFile = (file: string, says: string): FoundByFile => ({ _tag: "File", file, says })

/** The kept notice of an origin of `adaptedCode`. */
const keptNotice = (license: string, kept: string, takenFrom: string): KeptNotice => ({
  _tag: "Kept",
  license,
  kept,
  takenFrom
})

/** An origin of `adaptedCode` that needs no notice, since its marker names `what`, an idea and no code. */
const anIdea = (what: string): NoNotice => ({ _tag: "None", reason: `it names ${what}: an idea, and no code` })

const he = keptNotice(
  "MIT",
  "he/LICENSE-MIT.txt",
  "https://github.com/mathiasbynens/he/blob/36afe179392226cf1b6ccdb16ebbb7a5a844d93a/LICENSE-MIT.txt"
)
const heCode = byMarker(
  "Adapted from https://github.com/mathiasbynens/he/blob/36afe179392226cf1b6ccdb16ebbb7a5a844d93a/src/he.js#L106-L134"
)
const nodeJs = keptNotice(
  "MIT",
  "node/LICENSE",
  "the part on Node.js's own code of https://github.com/nodejs/node/blob/0610a76a54a0fd9f973a480d543e4ed8f0b55673/LICENSE"
)
const sizzle = keptNotice(
  "MIT",
  "sizzle/LICENSE.txt",
  "https://github.com/jquery/sizzle/blob/aec9caa8a4e545b28db63ea0e212b46e53a4cf89/LICENSE.txt"
)
const sizzleCode = byMarker(
  "Unescape function taken from https://github.com/jquery/sizzle/blob/master/src/sizzle.js#L152"
)
const xregexp = keptNotice(
  "MIT",
  "xregexp/LICENSE",
  "https://github.com/slevithan/xregexp/blob/95eeebeb8fac8754d54eafe2b4743661ac1cf028/LICENSE"
)
const xregexpCode = byMarker(
  "Taken from XRegExp, (c) 2007-2020 Steven Levithan under the MIT license https://github.com/slevithan/xregexp/blob/95eeebeb8fac8754d54eafe2b4743661ac1cf028/src/xregexp.js#L794"
)
// pdf.js's built files and core-js's sources, which pdf.js's maps hold, both carry it.
const proposal = keptNotice(
  "MIT",
  "proposal-math-sum/LICENSE",
  "https://github.com/tc39/proposal-math-sum/blob/3513d58323a1ae25560e8700aa5294500c6c9287/polyfill/LICENSE"
)
const proposalCode = byMarker(
  "adapted from https://github.com/tc39/proposal-math-sum/blob/3513d58323a1ae25560e8700aa5294500c6c9287/polyfill/polyfill.mjs"
)

/**
 * The code that the files of the command's dependencies, and the sources
 * their maps hold, say they hold from other projects, each with its origin's
 * notice: the origin's own, from its repository, at the commit the marker
 * names where it names one; the header that is its whole notice where the
 * origin keeps no other file of it, as isaac.js and Arc90's readability.js
 * do; or, for the BSD-licensed work between isaac.js and Effect's
 * `Random.js`, the notice that file carries, since nothing names where that
 * work is. The check reads the comments of each bundled file of a
 * dependency, and of each source its map holds, for a marker
 * (`adaptedMarkersOf`), and fails on one whose words, whole, this list does
 * not hold for the package whose text holds it. A marker with no address is
 * found by reading, not by the check: Effect's `mimeTypes.js` says it was
 * copied from mime 4.1.0, and its `Random.js` names the work of William P.
 * McMeans.
 *
 * Markus Kuhn's `utf8_check.c` says its license is the page it names, which
 * lets its code be used under any of nine licenses, MIT among them, and names
 * no copyright holder: it is taken under MIT, with its attribution and that
 * page's text as its notice. Rob Wu's `open-in-browser`, which pdf.js adapted
 * a function from, is under the Mozilla Public License 2.0, whose notice says
 * where the license and the code's source are.
 */
export const adaptedCode: ReadonlyArray<AdaptedCode> = [
  { package: "entities", origin: "he", found: heCode, notice: he },
  { package: "linkedom", origin: "he", found: heCode, notice: he },
  {
    package: "effect",
    origin: "fastify-cookie",
    found: byMarker("Adapted from https://github.com/fastify/fastify-cookie under MIT License"),
    notice: keptNotice(
      "MIT",
      "fastify-cookie/LICENSE",
      "https://github.com/fastify/fastify-cookie/blob/750e3ae60f5b9a8a65c5080daf7752b338e4c714/LICENSE"
    )
  },
  {
    package: "effect",
    origin: "secure-json-parse",
    found: byMarker(
      "Code adapted from https://github.com/fastify/secure-json-parse/blob/783fcb1b5434709466759847cec974381939673a/index.js"
    ),
    notice: keptNotice(
      "BSD-3-Clause",
      "secure-json-parse/LICENSE",
      "https://github.com/fastify/secure-json-parse/blob/783fcb1b5434709466759847cec974381939673a/LICENSE"
    )
  },
  {
    package: "effect",
    origin: "fast-querystring",
    found: byMarker("Taken from https://github.com/anonrig/fast-querystring under MIT License"),
    notice: keptNotice(
      "MIT",
      "fast-querystring/LICENSE",
      "https://github.com/anonrig/fast-querystring/blob/9fe75ffc0b81c0cce4e200e5484560ff1b40da9f/LICENSE"
    )
  },
  {
    package: "effect",
    origin: "fast-content-type-parse",
    found: byMarker("taken from https://github.com/fastify/fast-content-type-parse"),
    notice: keptNotice(
      "MIT",
      "fast-content-type-parse/LICENSE",
      "https://github.com/fastify/fast-content-type-parse/blob/c12e5dc4cebf2508893d5e2c77997484db867ad6/LICENSE"
    )
  },
  {
    package: "effect",
    origin: "Node.js",
    found: byMarker(
      "This has been taken from Node.js project. Full implementation can be found from https://github.com/nodejs/node/blob/main/lib/internal/querystring.js"
    ),
    notice: nodeJs
  },
  {
    package: "effect",
    origin: "Node.js",
    found: byMarker(
      "The following functions are adapted from the Node.js source code: https://github.com/nodejs/node/blob/main/lib/internal/url.js"
    ),
    notice: nodeJs
  },
  {
    package: "mmdb-lib",
    origin: "Node.js",
    found: byMarker("Borrowed from https://github.com/nodejs/node/blob/main/lib/internal/net.js"),
    notice: nodeJs
  },
  {
    package: "undici",
    origin: "Node.js",
    found: byMarker(
      "headerCharRegex have been lifted from https://github.com/nodejs/node/blob/main/lib/_http_common.js"
    ),
    notice: nodeJs
  },
  {
    package: "effect",
    origin: "isaac.js",
    found: byMarker(
      "Original work copyright (c) 2012 Yves-Marie K. Rinquin, under MIT license. https://github.com/rubycon/isaac.js"
    ),
    notice: keptNotice(
      "MIT",
      "isaac.js/NOTICE",
      "the header of https://github.com/rubycon/isaac.js/blob/e64e3a3cc8e5fa2b610a73276da4210a0af507b9/isaac.js"
    )
  },
  {
    package: "effect",
    origin: "isaacCSPRNG, by William P. McMeans",
    found: byFile(
      "dist/Random.js",
      `This is a derivative work copyright (c) 2018, William P. "Mac" McMeans, under BSD license.`
    ),
    notice: keptNotice(
      "BSD-3-Clause",
      "isaacCSPRNG/NOTICE",
      "the comment of effect 4.1.4's dist/Random.js that carries it"
    )
  },
  {
    package: "effect",
    origin: "mime",
    found: byFile(
      "dist/http/internal/mimeTypes.js",
      "Standard MIME type data copied from mime 4.1.0, plus `text/x-python` and"
    ),
    notice: keptNotice(
      "MIT",
      "mime/LICENSE",
      "https://github.com/broofa/mime/blob/a3c97a312e40f6ce7157742f4b1f5fd00702422a/LICENSE, at mime 4.1.0"
    )
  },
  { package: "css-what", origin: "Sizzle", found: sizzleCode, notice: sizzle },
  { package: "linkedom", origin: "Sizzle", found: sizzleCode, notice: sizzle },
  { package: "css-select", origin: "XRegExp", found: xregexpCode, notice: xregexp },
  { package: "linkedom", origin: "XRegExp", found: xregexpCode, notice: xregexp },
  {
    package: "@mozilla/readability",
    origin: "Arc90's readability.js",
    found: byMarker(
      "This code is heavily based on Arc90's readability.js (1.7.1) script available at: http://code.google.com/p/arc90labs-readability"
    ),
    notice: keptNotice(
      "Apache-2.0",
      "arc90-readability/NOTICE",
      "the header of trunk/js/readability.js, version 1.7.1, in Google Code's archive of http://code.google.com/p/arc90labs-readability"
    )
  },
  { package: "pdfjs-dist", origin: "proposal-math-sum", found: proposalCode, notice: proposal },
  {
    package: "core-js",
    origin: "proposal-math-sum",
    found: proposalCode,
    notice: proposal
  },
  {
    package: "pdfjs-dist",
    origin: "open-in-browser, by Rob Wu",
    found: byMarker(
      "This getFilenameFromContentDispositionHeader function is adapted from https://github.com/Rob--W/open-in-browser/blob/7e2e35a38b8b4e981b11da7b2f01df0149049e92/extension/content-disposition.js"
    ),
    notice: keptNotice(
      "MPL-2.0",
      "open-in-browser/LICENSE",
      "https://github.com/Rob--W/open-in-browser/blob/7e2e35a38b8b4e981b11da7b2f01df0149049e92/LICENSE; the source of the code is https://github.com/Rob--W/open-in-browser/blob/7e2e35a38b8b4e981b11da7b2f01df0149049e92/extension/content-disposition.js"
    )
  },
  {
    package: "pdfjs-dist",
    origin: "Shumway",
    found: byMarker(
      "The code for XMLParserBase copied from https://github.com/mozilla/shumway/blob/16451d8836fa85f4b16eeda8b4bda2fa9e2b22b0/src/avm2/natives/xml.ts"
    ),
    notice: keptNotice(
      "Apache-2.0",
      "shumway/LICENSE",
      "https://github.com/mozilla/shumway/blob/16451d8836fa85f4b16eeda8b4bda2fa9e2b22b0/LICENSE"
    )
  },
  {
    package: "pdfjs-dist",
    origin: "jpgjs",
    found: byMarker("This code was forked from https://github.com/notmasteryet/jpgjs."),
    notice: keptNotice(
      "Apache-2.0",
      "jpgjs/LICENSE",
      "https://github.com/notmasteryet/jpgjs/blob/f1d30922fda93417669246f5a25cf2393dd9c108/LICENSE"
    )
  },
  {
    package: "pdfjs-dist",
    origin: "MurmurHash3",
    found: byMarker("Based on https://code.google.com/p/smhasher/wiki/MurmurHash3."),
    notice: anIdea("MurmurHash3, the hash function, whose page pdf.js's own implementation is based on")
  },
  {
    package: "pdfjs-dist",
    origin: "Google Ink",
    found: byMarker("Based on Google Ink's sliding window input model (https://github.com/google/ink)."),
    notice: anIdea("Google Ink's sliding window input model, which pdf.js's input smoother follows")
  },
  {
    package: "pdfjs-dist",
    origin: "Suzuki and Abe's border following",
    found: byMarker(
      "Based on the Suzuki's algorithm: https://web.archive.org/web/20231213161741/https://www.nevis.columbia.edu/~vgenty/public/suzuki_et_al.pdf"
    ),
    notice: anIdea("the paper on border following that pdf.js's signature drawing implements")
  },
  {
    package: "pdfjs-dist",
    origin: "the Ramer-Douglas-Peucker algorithm",
    found: byMarker(
      "Based on the Douglas-Peucker algorithm: https://en.wikipedia.org/wiki/Ramer%E2%80%93Douglas%E2%80%93Peucker_algorithm"
    ),
    notice: anIdea("Wikipedia's article on the algorithm that pdf.js's signature drawing implements")
  },
  {
    package: "pdfjs-dist",
    origin: "Adobe's black point compensation",
    found: byMarker(
      "The following calculations are based on this document: http://www.adobe.com/content/dam/Adobe/en/devnet/photoshop/sdk/"
    ),
    notice: anIdea("Adobe's document whose calculations pdf.js's color spaces follow")
  },
  {
    package: "pdfjs-dist",
    origin: "Snap.svg",
    found: byMarker(
      "From https://github.com/adobe-webplatform/Snap.svg/blob/b365287722a72526000ac4bfcf0ce4cac2faa015/src/path.js#L852"
    ),
    notice: keptNotice(
      "Apache-2.0",
      "snap.svg/NOTICE",
      "the header of https://github.com/adobe-webplatform/Snap.svg/blob/b365287722a72526000ac4bfcf0ce4cac2faa015/src/path.js, which holds its copyright line"
    )
  },
  {
    package: "pdfjs-dist",
    origin: "MathML's safe list",
    found: byMarker("From https://w3c.github.io/mathml-docs/mathml-safe-list."),
    notice: anIdea("the W3C's document that lists the MathML elements and attributes pdf.js's viewer keeps")
  },
  {
    package: "pdfjs-dist",
    origin: "RFC 2616",
    found: byMarker("From http://www.w3.org/Protocols/rfc2616/rfc2616-sec14.html#sec14.35.2:"),
    notice: anIdea("the HTTP specification's grammar of a byte range, which pdf.js's network code reads")
  },
  {
    package: "undici",
    origin: "MDN's page on URL",
    found: byMarker("From https://developer.mozilla.org/en-US/docs/Web/API/URL/URL:"),
    notice: anIdea("MDN's description of the URL constructor, which undici's check follows")
  },
  {
    package: "effect",
    origin: "kubernetes-types",
    found: byMarker(
      "Source: https://github.com/silverlyra/kubernetes-types/tree/a46eb94629404af98a6758cd843b31816237d7d0"
    ),
    notice: keptNotice(
      "Apache-2.0",
      "kubernetes-types/NOTICE",
      "the comment of effect 4.1.4's dist/cluster/K8sTypes.js that carries it, since kubernetes-types keeps no license file and its package.json declares Apache-2.0"
    )
  },
  {
    package: "ws",
    origin: "async-limiter",
    found: byMarker(
      "A very simple job queue with adjustable concurrency. Adapted from https://github.com/STRML/async-limiter"
    ),
    notice: keptNotice(
      "MIT",
      "async-limiter/LICENSE",
      "https://github.com/STRML/async-limiter/blob/818bd7e9414734875afe503231550461d987cb6e/LICENSE"
    )
  },
  {
    package: "ws",
    origin: "utf8_check.c, by Markus Kuhn",
    found: byMarker("Ported from https://www.cl.cam.ac.uk/%7Emgk25/ucs/utf8_check.c by"),
    notice: keptNotice(
      "MIT",
      "utf8_check/NOTICE",
      "https://www.cl.cam.ac.uk/~mgk25/ucs/utf8_check.c and the page its header names"
    )
  }
]

/**
 * What this repository records of the code installed packages embed: the
 * packages (`embeddedPackages`), the source trees (`sourceTrees`), the code
 * their own files say they adapted from other projects (`adaptedCode`), and
 * the folder that holds the license texts and notices it keeps for them.
 */
export interface EmbeddedRecord {
  readonly packages: ReadonlyArray<EmbeddedPackage>
  readonly trees: ReadonlyArray<SourceTree>
  readonly adapted: ReadonlyArray<AdaptedCode>
  /**
   * Holds `<name>@<version>/LICENSE` for each package,
   * `<host>@<host's version>/<project>/LICENSE` for each kept work, and
   * `adapted/<kept>` for each kept notice of adapted code.
   */
  readonly keptFolder: string
}

/** The record the notices are written from: `embeddedPackages`, `sourceTrees`, `adaptedCode`, and `embedded/` beside this module. */
const embeddedRecord: EmbeddedRecord = {
  packages: embeddedPackages,
  trees: sourceTrees,
  adapted: adaptedCode,
  keptFolder: fileURLToPath(new URL("embedded", import.meta.url))
}

/** A bundled package, or code one embeds, has a license that is not on the list of those a bundled package may have. */
export class LicenseNotAllowed extends Schema.TaggedError<LicenseNotAllowed>()("LicenseNotAllowed", {
  /** What has the license, as its notice would name it. */
  named: Schema.String,
  license: Schema.String
}) {
  override get message(): string {
    return `${this.named} is under the license ${this.license}, which is not one a bundled package may have`
  }
}

/** The notices cannot be written: what was read, and why it cannot be used. */
export class NoticesProblem extends Schema.TaggedError<NoticesProblem>()("NoticesProblem", {
  message: Schema.String
}) {}

/** A package's manifest, as far as its notice reads it. */
const Manifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  license: Schema.optionalKey(Schema.String)
})
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))

/** The workspace's patches: each key of `patchedDependencies`, with its patch file's path from the workspace's root. */
const WorkspaceSettings = Schema.Struct({
  patchedDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
})
const decodeWorkspaceSettings = Schema.decodeUnknownEffect(WorkspaceSettings)

/**
 * A source map, as far as its `sources`, under its `sourceRoot`, name the
 * files it was built from, and its `sourcesContent` holds their text.
 */
const SourceMap = Schema.Struct({
  sourceRoot: Schema.optionalKey(Schema.NullOr(Schema.String)),
  sources: Schema.Array(Schema.NullOr(Schema.String)),
  sourcesContent: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.NullOr(Schema.String))))
})
const decodeSourceMap = Schema.decodeUnknownEffect(Schema.fromJsonString(SourceMap))

/** What every notice holds after its heading. */
interface NoticeBody {
  readonly license: string
  /** Copyright lines its license text does not hold, as those of the header a bundler drops. */
  readonly copyright: ReadonlyArray<string>
  /** Its license and notice files, each by the path it is labeled with, with its text. */
  readonly files: ReadonlyArray<readonly [path: string, text: string]>
}

/** A bundled package, or one an installed package embeds, by name and version. */
interface PackageNotice extends NoticeBody {
  readonly _tag: "Package"
  readonly name: string
  readonly version: string
  /** For a package another embeds, the package that embeds it, by name and version. */
  readonly embeddedIn: string | undefined
  /** The workspace's patch that changes it, and what that patch says of itself. */
  readonly patch: Patch | undefined
}

/** Another project's code that a package's source tree holds, which the host gives no version. */
interface WorkNotice extends NoticeBody {
  readonly _tag: "Work"
  readonly name: string
  /** The package whose tree holds it, by name and version. */
  readonly embeddedIn: string
  /** Its file in that tree, by its path there. */
  readonly embeddedAs: string
}

/** A project whose code bundled packages' own files say they hold, with the notice `adaptedCode` keeps for it. */
interface AdaptedNotice extends NoticeBody {
  readonly _tag: "Adapted"
  readonly name: string
  /** The bundled packages whose files hold its code, each by name and version. */
  readonly adaptedIn: ReadonlyArray<string>
  /** Where the kept notice was taken from. */
  readonly takenFrom: string
}

/** One notice of the notices file. */
type Notice = PackageNotice | WorkNotice | AdaptedNotice

/** A package, as a notice names it: by name and version. */
const nameAndVersion = (bundled: { readonly name: string; readonly version: string }): string =>
  `${bundled.name} ${bundled.version}`

/** The first line of a notice, which names what it is for: a version of a package, a file of another's, or a project packages adapted code from. */
const headingOf = (notice: Notice): string => {
  if (notice._tag === "Package") {
    return `${nameAndVersion(notice)}${notice.embeddedIn === undefined ? "" : `, embedded in ${notice.embeddedIn}`}`
  }
  if (notice._tag === "Work") return `${notice.name}, embedded in ${notice.embeddedIn} as ${notice.embeddedAs}`
  return `${notice.name}, adapted in ${notice.adaptedIn.join(", ")}`
}

/** The version a notice is sorted by: a work or an origin has none, and comes before every version of a package of its name. */
const versionOf = (notice: Notice): string => notice._tag === "Package" ? notice.version : ""

/** Whether a license text holds any text but whitespace. */
const holdsText = (text: string): boolean => text.trim() !== ""

/**
 * The folder of the package a module of the bundle comes from: the one under
 * the last `node_modules` folder in its path, scoped or not, since pnpm keeps
 * each package at `node_modules/.pnpm/<name>@<version>/node_modules/<name>`,
 * and npm at `node_modules/<name>`, with a dependency it cannot place at the
 * top under its dependent's own `node_modules`. Nothing for a path with no
 * `node_modules` folder, or with no file inside the package it names.
 */
export const packageFolderOf = (moduleId: string): string | undefined => {
  const parts = moduleId.split(/[\\/]/)
  const at = parts.lastIndexOf("node_modules")
  if (at === -1) return undefined
  const nameParts = parts[at + 1]?.startsWith("@") ? 2 : 1
  const inside = parts.slice(at + 1 + nameParts)
  if (parts.slice(at + 1, at + 1 + nameParts).some((part) => part === "") || inside.length === 0) return undefined
  // The folder's own text, separators as written: its parts and one separator after each but the last.
  const length = parts.slice(0, at + 1 + nameParts).reduce((total, part) => total + part.length + 1, -1)
  return moduleId.slice(0, length)
}

/** The name of the package at `folder`, as `packageFolderOf` gives it: its last part, with its scope's before it. */
export const packageNameOf = (folder: string): string => {
  const parts = folder.split(/[\\/]/)
  const name = parts.at(-1) ?? ""
  const scope = parts.at(-2) ?? ""
  return scope.startsWith("@") ? `${scope}/${name}` : name
}

/**
 * What a key of `patchedDependencies` selects, read as pnpm reads it: a name
 * and an exact version; a name and a range of versions; or a name alone, or
 * with the range `*`, for every version. The version is after the key's last
 * `@` that does not start it, as a scope's does. Nothing for a version that is
 * neither, which pnpm refuses.
 */
export const patchSelectorOf = (
  key: string
): { readonly name: string; readonly versions: "exact" | "range" | "all"; readonly version: string } | undefined => {
  const at = key.lastIndexOf("@")
  if (at <= 0) return { name: key, versions: "all", version: "*" }
  const name = key.slice(0, at)
  const version = key.slice(at + 1)
  if (semver.valid(version) === version) return { name, versions: "exact", version }
  if (version.trim() === "*") return { name, versions: "all", version }
  return semver.validRange(version) === null ? undefined : { name, versions: "range", version }
}

/** A package's license files, by the names they are given by convention, `LICENSE-MIT` among them. */
const isLicenseFile = (fileName: string): boolean => /^(?:licen[cs]e|copying)/i.test(fileName)

/** Code and data, which a name such as `license.js` or `notices.json` is, not a text to pass on. */
const isCode = (fileName: string): boolean => /\.(?:[cm]?[jt]sx?|json|map)$/i.test(fileName)

/**
 * A license file, or a notice file, whose name holds the word anywhere, so
 * that a package's own collected notices, as `THIRD_PARTY_NOTICES.txt`, are
 * passed on with it.
 */
const isLicenseOrNotice = (fileName: string): boolean =>
  !isCode(fileName) && (isLicenseFile(fileName) || /notice/i.test(fileName))

/**
 * Whether a license or notice file, by its path from the package's root, is a
 * license text: one named as a license file, or one in a folder so named, as
 * REUSE's `LICENSES/MIT.txt`, but for a notice there, as `LICENSES/NOTICE.txt`.
 */
const isLicenseText = (file: string): boolean => {
  const [name = "", folder] = file.split(/[\\/]/).toReversed()
  return isLicenseFile(name) || (folder !== undefined && isLicenseFile(folder) && !/notice/i.test(name))
}

/** The first of `folders` that holds a file named `fileName`. */
const firstHolding = Effect.fn("ThirdPartyNotices.firstHolding")(function*(
  folders: ReadonlyArray<string>,
  fileName: string
) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  for (const folder of folders) {
    const file = path.join(folder, fileName)
    const found = yield* fileSystem.exists(file).pipe(
      Effect.mapError((error) => new NoticesProblem({ message: `${file} cannot be looked up: ${error.message}` }))
    )
    if (found) return folder
  }
  return undefined
})

/** The folder of the workspace `folder` is in: the nearest above it, or itself, that holds `pnpm-workspace.yaml`. */
const workspaceRootOf = Effect.fn("ThirdPartyNotices.workspaceRootOf")(function*(folder: string) {
  const path = yield* Path.Path
  const above = [path.resolve(folder)]
  for (let parent = path.dirname(above[0] ?? ""); parent !== above.at(-1); parent = path.dirname(parent)) {
    above.push(parent)
  }
  const root = yield* firstHolding(above, "pnpm-workspace.yaml")
  if (root === undefined) {
    return yield* new NoticesProblem({ message: `${folder} is in no pnpm workspace: no pnpm-workspace.yaml above it` })
  }
  return root
})

/**
 * A workspace's patch: its file, by its path from the workspace's root, and
 * what the patch says of itself before its first diff, such as its license,
 * where it says anything.
 */
interface Patch {
  readonly file: string
  readonly says: string | undefined
}

/** How a patch's first diff starts its line. */
const diffStart = "diff --git "

/**
 * What a patch, as `text`, says of itself before its first diff, trimmed, or
 * nothing where it says nothing. A diff starts a line, and a line starts
 * only after a line feed, as Git writes them, never after a carriage return
 * or another of the characters a regular expression takes to end a line,
 * which the text before the diff may hold.
 */
export const patchHeaderOf = (text: string): string | undefined => {
  const diffAt = text.startsWith(diffStart) ? 0 : text.indexOf(`\n${diffStart}`)
  const header = (diffAt === -1 ? text : text.slice(0, diffAt)).trim()
  return header === "" ? undefined : header
}

/** What the patch at `file`, from `root`, says of itself before its first diff (`patchHeaderOf`). */
const patchHeader = Effect.fn("ThirdPartyNotices.patchHeader")(function*(root: string, file: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = yield* fileSystem.readFileString(path.join(root, file)).pipe(
    Effect.mapError((error) => new NoticesProblem({ message: `the patch ${file} cannot be read: ${error.message}` }))
  )
  return patchHeaderOf(text)
})

/** The workspace's patches, each key of `patchedDependencies` with its patch file. */
const workspacePatches = Effect.fn("ThirdPartyNotices.workspacePatches")(function*(root: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(root, "pnpm-workspace.yaml")
  const problem = (why: string) => new NoticesProblem({ message: `${file} cannot be read: ${why}` })
  const text = yield* fileSystem.readFileString(file).pipe(Effect.mapError((error) => problem(error.message)))
  const parsed = yield* Effect.try({
    try: () => parseYaml(text) as unknown,
    catch: (error) => problem(`it is no YAML: ${error instanceof Error ? error.message : String(error)}`)
  })
  const settings = yield* decodeWorkspaceSettings(parsed ?? {}).pipe(
    Effect.mapError(() => problem("its patchedDependencies is no mapping of packages to patch files"))
  )
  return yield* Effect.forEach(
    Object.entries(settings.patchedDependencies ?? {}),
    ([key, patchFile]) =>
      Effect.map(patchHeader(root, patchFile), (says): readonly [string, Patch] => [key, { file: patchFile, says }])
  )
})

/**
 * The workspace's patch of one version of a package, chosen as pnpm chooses
 * it: the patch of that exact version, else of the one range that holds it,
 * else of every version. Two ranges that hold it fail, as pnpm refuses them.
 */
const patchOf = Effect.fn("ThirdPartyNotices.patchOf")(function*(
  patches: ReadonlyArray<readonly [key: string, patch: Patch]>,
  name: string,
  version: string
) {
  const selected = patches.flatMap(([key, patch]) => {
    const selector = patchSelectorOf(key)
    return selector?.name === name ? [{ ...selector, key, patch }] : []
  })
  const exact = selected.find((selector) => selector.versions === "exact" && selector.version === version)
  if (exact !== undefined) return exact.patch
  const ranges = selected.filter((selector) =>
    selector.versions === "range" && semver.satisfies(version, selector.version)
  )
  if (ranges.length > 1) {
    return yield* new NoticesProblem({
      message: `${name} ${version} is in more than one range the workspace patches: ${
        ranges.map((range) => range.key).join(", ")
      }`
    })
  }
  return ranges[0]?.patch ?? selected.find((selector) => selector.versions === "all")?.patch
})

/** The manifest of the package at `folder`. */
const readManifest = Effect.fn("ThirdPartyNotices.readManifest")(function*(folder: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(folder, "package.json")
  const problem = (why: string) =>
    new NoticesProblem({ message: `${file} cannot be read as a package's manifest: ${why}` })
  const text = yield* fileSystem.readFileString(file).pipe(Effect.mapError((error) => problem(error.message)))
  return yield* decodeManifest(text).pipe(Effect.mapError((error) => problem(error.message)))
})

/** The names in `folder`, sorted. */
const namesIn = Effect.fn("ThirdPartyNotices.namesIn")(function*(folder: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const names = yield* fileSystem.readDirectory(folder).pipe(
    Effect.mapError((error) => new NoticesProblem({ message: `${folder} cannot be listed: ${error.message}` }))
  )
  return names.toSorted()
})

/** What `entry` is: a file, a folder, or something else, as a link to nothing. */
const kindOf = Effect.fn("ThirdPartyNotices.kindOf")(function*(entry: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const info = yield* fileSystem.stat(entry).pipe(
    Effect.mapError((error) => new NoticesProblem({ message: `${entry} cannot be read: ${error.message}` }))
  )
  return info.type
})

/** The text of the file `file`. */
const readText = Effect.fn("ThirdPartyNotices.readText")(function*(file: string) {
  const fileSystem = yield* FileSystem.FileSystem
  return yield* fileSystem.readFileString(file).pipe(
    Effect.mapError((error) => new NoticesProblem({ message: `${file} cannot be read: ${error.message}` }))
  )
})

/**
 * The text of the file `file`, by its path from `root`, written with `/` on
 * every system, so that the notices name a file alike wherever the package
 * is packed.
 */
const fileText = Effect.fn("ThirdPartyNotices.fileText")(function*(root: string, file: string) {
  const path = yield* Path.Path
  return [path.relative(root, file).split(path.sep).join("/"), yield* readText(file)] as const
})

/**
 * The license text at `file` from `root`, which a host ships or this
 * repository keeps for the code `heading` names, labeled by that path: it
 * fails when the file cannot be read or holds no text.
 */
const readLicenseText = Effect.fn("ThirdPartyNotices.readLicenseText")(function*(
  root: string,
  file: string,
  heading: string
) {
  const path = yield* Path.Path
  const full = path.join(root, file)
  const [label, text] = yield* fileText(root, full)
  if (!holdsText(text)) {
    return yield* new NoticesProblem({ message: `the license text of ${heading}, ${full}, holds no text` })
  }
  return [label, text] as const
})

/**
 * The license and notice files in `folder`, each by its path from `root`,
 * with its text: each such file, and each file directly in a folder of such
 * a name, as the `LICENSES` folder that the REUSE convention keeps license
 * texts in.
 */
const licenseAndNoticeFiles = Effect.fn("ThirdPartyNotices.licenseAndNoticeFiles")(function*(
  root: string,
  folder: string
) {
  const path = yield* Path.Path
  const found = yield* Effect.forEach(
    (yield* namesIn(folder)).filter(isLicenseOrNotice),
    (name) =>
      Effect.gen(function*() {
        const entry = path.join(folder, name)
        const kind = yield* kindOf(entry)
        if (kind === "File") return [yield* fileText(root, entry)]
        if (kind !== "Directory") return []
        const inside = (yield* namesIn(entry)).filter((inner) => !isCode(inner)).map((inner) => path.join(entry, inner))
        const files = yield* Effect.filter(
          inside,
          (file) => Effect.map(kindOf(file), (innerKind) => innerKind === "File")
        )
        return yield* Effect.forEach(files, (file) => fileText(root, file))
      })
  )
  return found.flat()
})

/** Where a module's source map is, as its `sourceMappingURL` comment names it. */
export type SourceMapReference =
  /** The map is the comment's own data, this JSON. */
  | { readonly _tag: "Inline"; readonly json: string }
  /** The map is the file at this path from the module's folder. */
  | { readonly _tag: "File"; readonly path: string }
  /** The comment holds a `data:` URL of another form, whose map cannot be read. */
  | { readonly _tag: "Unreadable"; readonly url: string }

/** A `data:` URL of JSON in base64, with any parameters of its media type, as the `charset=utf-8` that bundlers write. */
const inlineMap = /^data:application\/json(?:;[^;,]*)*;base64,/i

/** Whether `url` starts with a scheme, as `data:` or `webpack:` does, and is no path. */
const hasScheme = (url: string): boolean => /^[a-z][a-z0-9+.-]*:/i.test(url)

/**
 * Where the source map is that `text`, a module's, names after its last
 * `sourceMappingURL=`, up to the first whitespace: a `data:` URL of JSON in
 * base64 is the map itself, whatever parameters its media type has; any
 * other `data:` URL is unreadable; a relative path is a file beside the
 * module. Nothing for a module that names none, or names a map elsewhere, by
 * an absolute path or a URL of another scheme, which is not read.
 */
export const sourceMapReferenceOf = (text: string): SourceMapReference | undefined => {
  const comment = "sourceMappingURL="
  const at = text.lastIndexOf(comment)
  if (at === -1) return undefined
  const url = text.slice(at + comment.length).split(/\s/, 1)[0] ?? ""
  const inline = inlineMap.exec(url)
  if (inline !== null) {
    return { _tag: "Inline", json: Buffer.from(url.slice(inline[0].length), "base64").toString("utf8") }
  }
  if (/^data:/i.test(url)) return { _tag: "Unreadable", url }
  if (url === "" || hasScheme(url) || url.startsWith("/")) return undefined
  return { _tag: "File", path: url }
}

/**
 * The text of the source map `module`, whose text is `text`, names, as
 * `sourceMapReferenceOf` reads it, the comment's own data or a file beside
 * it, with the folder its relative `sources` are read from: the map file's,
 * or the module's for its own data. Nothing when it names none, or a file it
 * does not ship, or a map elsewhere. Fails on a `data:` URL it cannot read,
 * since what that map names would go unlisted.
 */
const sourceMapOf = Effect.fn("ThirdPartyNotices.sourceMapOf")(function*(module: string, text: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const reference = sourceMapReferenceOf(text)
  if (reference === undefined) return undefined
  if (reference._tag === "Inline") return { text: reference.json, folder: path.dirname(module) }
  if (reference._tag === "Unreadable") {
    return yield* new NoticesProblem({
      message: `${module} names its source map in a data URL that holds no JSON in base64, which cannot be read`
    })
  }
  const file = path.join(path.dirname(module), reference.path)
  const shipped = yield* fileSystem.exists(file).pipe(
    Effect.mapError((error) => new NoticesProblem({ message: `${file} cannot be looked up: ${error.message}` }))
  )
  if (!shipped) return undefined
  return { text: yield* readText(file), folder: path.dirname(file) }
})

/** A bundled module of a dependency: its path, its text, and the source map it names, read, with the folder of its relative sources. */
interface BundledModule {
  readonly path: string
  readonly text: string
  readonly map: (typeof SourceMap.Type & { readonly folder: string }) | undefined
}

/** The bundled module at `module`, with its text and its source map, each read once for all that is read of them. */
const readBundledModule = Effect.fn("ThirdPartyNotices.readBundledModule")(function*(module: string) {
  const text = yield* readText(module)
  const map = yield* sourceMapOf(module, text)
  if (map === undefined) return { path: module, text, map: undefined } satisfies BundledModule
  const decoded = yield* decodeSourceMap(map.text).pipe(
    Effect.mapError((error) =>
      new NoticesProblem({ message: `the source map of ${module} cannot be read as one: ${error.message}` })
    )
  )
  return { path: module, text, map: { ...decoded, folder: map.folder } } satisfies BundledModule
})

/** An installed package whose modules are bundled, by its folder, name and version. */
interface Host {
  readonly folder: string
  readonly name: string
  readonly version: string
}

/** Where a source map names one of its sources: at a URL, a `file:` one for a file on this machine, or nowhere that can be read. */
export type SourceLocation =
  /** The URL the source resolves to, with no query or fragment. */
  | { readonly _tag: "Url"; readonly resolved: URL }
  | { readonly _tag: "Unreadable" }

/**
 * `url` with a `/` at the end of its path where it ends in none, so that what
 * is resolved under it stays inside it. The `/` goes on the path, not the
 * text, which may end in a query or a fragment.
 */
const asFolder = (url: URL): URL => {
  const folder = new URL(url)
  if (!folder.pathname.endsWith("/")) folder.pathname = `${folder.pathname}/`
  return folder
}

/**
 * The URL a map's source names, as WHATWG's URL standard resolves it: the
 * source is a reference resolved against its map's `sourceRoot`, read as a
 * folder, which is itself resolved against the folder of the map, `folder`.
 * So a source or a root that is a URL, as a bundler's own scheme
 * (`webpack://`) or where a package's sources are published, is read as one,
 * and one given by a path names a `file:` URL under the map's folder, `.` and
 * `..` segments included either way. The query and the fragment are dropped,
 * since they name no file. A root whose path ends in no `/` is read as the
 * folder it names, and an empty one is the map's folder. Readers that join
 * the root to the source as text, as `source-map-js` does, differ only for a
 * source that starts with `/` under a root with a path of its own, which the
 * standard reads from the top of the root's host.
 */
export const sourceLocationOf = (folder: URL, sourceRoot: string, source: string): SourceLocation => {
  const mapFolder = asFolder(folder)
  const root = sourceRoot === "" ? mapFolder : URL.parse(sourceRoot, mapFolder.href)
  const resolved = root === null ? null : URL.parse(source, asFolder(root).href)
  if (resolved === null) return { _tag: "Unreadable" }
  resolved.search = ""
  resolved.hash = ""
  return { _tag: "Url", resolved }
}

/** Where a URL a map resolves to lies in a package's source tree. */
export type TreePlace =
  | { readonly _tag: "Outside" }
  /** In a folder of the package's own code, by its path under the tree's root. */
  | { readonly _tag: "Own"; readonly path: string }
  /** A file of another project's code, by its key in the tree's `embedded`. */
  | { readonly _tag: "Work"; readonly file: string; readonly work: EmbeddedWork }
  /** Under the root, but in no folder of its own code and no file the tree names. */
  | { readonly _tag: "Unplaced" }

/**
 * Where `resolved` lies in `tree`, whose root, folders of its own code and
 * files of other projects' code are resolved as URLs too, so that
 * `webpack://pdf.js/./src/` and `webpack://pdf.js/src/` are one folder.
 */
export const placeInTree = (tree: SourceTree, resolved: URL): TreePlace => {
  const under = (inside: string) => new URL(inside, tree.root).href
  const root = under("")
  if (!resolved.href.startsWith(root)) return { _tag: "Outside" }
  const work = Object.entries(tree.embedded).find(([file]) => under(file) === resolved.href)
  if (work !== undefined) return { _tag: "Work", file: work[0], work: work[1] }
  if (tree.own.some((folder) => resolved.href.startsWith(under(folder)))) {
    return { _tag: "Own", path: resolved.href.slice(root.length) }
  }
  return { _tag: "Unplaced" }
}

/**
 * What a module of the package `host` embeds, as its source map's `sources`
 * name them under its `sourceRoot`: the packages other than `host` itself,
 * by name, and the files of other projects' code in `host`'s own tree, each
 * with what `record` says of it; and the texts its markers are read in
 * (`markedTextsOf`), each source's with the package it is in and read as the
 * path it resolves to.
 *
 * Each source is resolved to the URL it names (`sourceLocationOf`), and read
 * for the package it is in by a `node_modules` folder in that URL's path. A
 * file on this machine, as a source given by a path names, is that package's
 * even outside the host's folder, as a build of several packages names its
 * siblings (`../../tldts-core/src/`); one in no package fails, since what the
 * module holds of it cannot be listed. Any other URL, as a bundler's own
 * scheme (`webpack://`) or where a package's sources are published, that is
 * in no package is placed by `host`'s tree at its version
 * (`record.trees`, `placeInTree`): a file the tree names as another
 * project's, or a file in a folder of `host`'s own code. Any other fails,
 * since whose code it names cannot be told: one outside the tree, as a later
 * build may name its files under another namespace, or in no folder the tree
 * names, and any such URL of a host that no tree names at its version. A
 * module without a source map embeds none that can be seen.
 */
const embeddedPackagesOf = Effect.fn("ThirdPartyNotices.embeddedPackagesOf")(function*(
  bundled: BundledModule,
  host: Host,
  record: EmbeddedRecord
) {
  const path = yield* Path.Path
  const { path: module, map } = bundled
  const embedded = {
    packages: new Array<string>(),
    works: new Array<readonly [file: string, work: EmbeddedWork]>()
  }
  // For each source, by its place in the map, the path of the URL it resolves to, and the package other than the host that it is in.
  const placed = new Map<number, PlacedSource>()
  if (map === undefined) return { ...embedded, ...yield* markedTextsOf(bundled, placed, host) }
  const { sourceRoot, sources } = map
  const root = sourceRoot ?? ""
  const mapFolder = yield* path.toFileUrl(map.folder).pipe(
    Effect.mapError((error) =>
      new NoticesProblem({ message: `the folder of the source map of ${module} cannot be read: ${error.message}` })
    )
  )
  const tree = record.trees.find((candidate) => candidate.host === host.name && candidate.hostVersion === host.version)
  for (const [index, source] of sources.entries()) {
    if (source === null) continue
    // A failure names the source as the map writes it, since the URL it
    // resolves to may be nowhere a reader can look.
    const named = root === "" ? source : `${source} under its sourceRoot ${root}`
    const problem = (why: string) =>
      new NoticesProblem({ message: `the source map of ${module} names ${named}, ${why}` })
    const location = sourceLocationOf(mapFolder, root, source)
    if (location._tag === "Unreadable") return yield* problem("which cannot be read as a URL")
    const { resolved } = location
    placed.set(index, { path: resolved.pathname, owner: undefined })
    const onDisk = resolved.protocol === "file:"
    const folder = packageFolderOf(
      onDisk
        ? yield* path.fromFileUrl(resolved).pipe(
          Effect.mapError(() => problem(`which resolves to ${resolved.href}, which names no file on this machine`))
        )
        : resolved.pathname
    )
    if (folder !== undefined) {
      if (packageNameOf(folder) !== host.name) {
        embedded.packages.push(packageNameOf(folder))
        placed.set(index, { path: resolved.pathname, owner: packageNameOf(folder) })
      }
      continue
    }
    if (onDisk) return yield* problem("which is in no package, so what the module holds of it cannot be listed")
    if (tree === undefined) {
      const namedAt = record.trees.filter((candidate) => candidate.host === host.name)
      return yield* problem(
        namedAt.length === 0
          ? `which is in no package, and sourceTrees names no tree of ${host.name}'s, so whose it is cannot be told: read whose it is, and name ${host.name}'s tree in sourceTrees`
          : `which is in no package, and sourceTrees names ${host.name}'s tree only as ${
            namedAt.map((candidate) => nameAndVersion({ name: candidate.host, version: candidate.hostVersion })).join(
              ", "
            )
          } has it: read the files of ${nameAndVersion(host)} again, and name its tree in sourceTrees`
      )
    }
    const place = placeInTree(tree, resolved)
    if (place._tag === "Outside") {
      return yield* problem(
        `which is in no package and not under ${tree.root}, where sourceTrees names ${host.name}'s files, so whose it is cannot be told`
      )
    }
    if (place._tag === "Unplaced") {
      return yield* problem(
        `which is outside ${
          nameAndVersion(host)
        }'s own code and not named as another project's: read whose it is and its license, and name it in sourceTrees`
      )
    }
    if (place._tag === "Work") embedded.works.push([place.file, place.work])
  }
  return { ...embedded, ...yield* markedTextsOf(bundled, placed, host) }
})

/**
 * What `record` keeps of `name` as the package `host`, at its version, embeds
 * it: its version and license. Fails when it keeps nothing of it for that
 * version of `host`, naming the versions of `host` it does keep it for.
 */
const keptEmbedding = Effect.fn("ThirdPartyNotices.keptEmbedding")(function*(
  name: string,
  host: Host,
  record: EmbeddedRecord
) {
  const kept = record.packages.filter((embedded) => embedded.name === name && embedded.host === host.name)
  const embedded = kept.find((candidate) => candidate.hostVersion === host.version)
  if (embedded !== undefined) return embedded
  const keptFor = kept.map((candidate) => nameAndVersion({ name: candidate.host, version: candidate.hostVersion }))
    .join(", ")
  return yield* new NoticesProblem({
    message: `${nameAndVersion(host)} embeds ${name}, whose license text this repository ${
      kept.length === 0 ? "does not keep" : `keeps only as ${keptFor} embeds it`
    }: read which version of ${name} it embeds, and keep that version's text in embeddedPackages`
  })
})

/**
 * The notice of `name`, which the package `host` embeds, from the license text
 * `record` keeps for it as that version of `host` embeds it.
 */
const readEmbedded = Effect.fn("ThirdPartyNotices.readEmbedded")(function*(
  name: string,
  host: Host,
  record: EmbeddedRecord
) {
  const path = yield* Path.Path
  const embedded = yield* keptEmbedding(name, host, record)
  const notice = {
    _tag: "Package",
    name,
    version: embedded.version,
    embeddedIn: nameAndVersion(host),
    license: embedded.license,
    copyright: [],
    files: [],
    patch: undefined
  } satisfies PackageNotice
  // A kept text is held to the list every other package is.
  if (!allowedLicenses.has(notice.license)) {
    return yield* new LicenseNotAllowed({ named: headingOf(notice), license: notice.license })
  }
  const licenseText = yield* readLicenseText(
    path.join(record.keptFolder, `${embedded.name}@${embedded.version}`),
    "LICENSE",
    headingOf(notice)
  )
  return { ...notice, files: [licenseText] } satisfies PackageNotice
})

/**
 * The notices of `works`, the files of other projects' code that the package
 * `host` embeds from its own tree, each by its path there with what
 * `record`'s tree of `host` says of it: one for each file, with its project,
 * the copyright lines of its header and its license's text, kept by `record`
 * or shipped by `host`. Fails on a license text with no text in it.
 */
const readWorks = Effect.fn("ThirdPartyNotices.readWorks")(function*(
  host: Host,
  works: ReadonlyArray<readonly [file: string, work: EmbeddedWork]>,
  record: EmbeddedRecord
) {
  const path = yield* Path.Path
  // A kept text is in the folder of the host's version, in its project's folder.
  const keptFolder = path.join(record.keptFolder, `${host.name}@${host.version}`)
  return yield* Effect.forEach(works, ([file, work]) =>
    Effect.gen(function*() {
      const notice = {
        _tag: "Work",
        name: work.name,
        embeddedIn: nameAndVersion(host),
        embeddedAs: file.replace(/^\.\//, ""),
        license: work.license,
        copyright: work.copyright,
        files: []
      } satisfies WorkNotice
      // A work's license is held to the list every package is.
      if (!allowedLicenses.has(notice.license)) {
        return yield* new LicenseNotAllowed({ named: headingOf(notice), license: notice.license })
      }
      const licenseText = work.licenseText === "kept"
        ? yield* readLicenseText(keptFolder, `${work.name}/LICENSE`, headingOf(notice))
        : yield* readLicenseText(host.folder, work.licenseText.shippedByHost, headingOf(notice))
      return { ...notice, files: [licenseText] } satisfies WorkNotice
    }))
})

/**
 * A source of a module's map, as the module's reading places it: the path of
 * the URL it resolves to, and the package other than the module's own that
 * it is in, if any.
 */
interface PlacedSource {
  readonly path: string
  readonly owner: string | undefined
}

/**
 * A text of a bundled module that markers are read in, its own or a source's
 * its map holds, as its comments (`commentsOf`), with the package whose text
 * it is and how a failure names it.
 */
interface MarkedText {
  readonly comments: ReadonlyArray<SourceComment>
  readonly owner: string
  readonly where: (line: number) => string
}

/**
 * The comments of `text` (`commentsOf`), read as the file `file` names, and
 * named in a failure as `named` says. Fails when the parser cannot read it,
 * since what its comments say could not be told.
 */
const readComments = Effect.fn("ThirdPartyNotices.readComments")(function*(file: string, text: string, named: string) {
  const comments = commentsOf(file, text)
  if (Result.isFailure(comments)) {
    return yield* new NoticesProblem({
      message:
        `${named} cannot be read by the parser, so what its comments say of code from other projects cannot be told: ${comments.failure}`
    })
  }
  return comments.success
})

/**
 * The texts of `module`, a module of the package `host`, that markers are
 * read in: its own, which is `host`'s, and each source's content its map
 * holds, which is the package's that `placed` names for it by its place in
 * the map, as one `host` embeds, or else `host`'s. Each is read by the
 * parser, as the path of its file, or of the URL its source resolves to,
 * gives its language, not a query or a fragment of the source's name, and
 * fails, naming it, when the parser cannot read it, since what its comments
 * say could not be told.
 */
const markedTextsOf = Effect.fn("ThirdPartyNotices.markedTextsOf")(function*(
  module: BundledModule,
  placed: ReadonlyMap<number, PlacedSource>,
  host: Host
) {
  const own: MarkedText = {
    comments: yield* readComments(module.path, module.text, module.path),
    owner: host.name,
    where: (line) => `${module.path}, line ${line},`
  }
  const sources = new Array<MarkedText>()
  for (const [index, content] of (module.map?.sourcesContent ?? []).entries()) {
    if (content === null) continue
    const source = module.map?.sources[index] ?? `source ${index}`
    const named = `the source map of ${module.path} holds ${source}, which`
    sources.push({
      comments: yield* readComments(placed.get(index)?.path ?? source, content, named),
      owner: placed.get(index)?.owner ?? host.name,
      where: (line) => `the source map of ${module.path} holds ${source}, whose line ${line}`
    })
  }
  return { own, sources }
})

/**
 * The entries of `record.adapted` that `texts`, the texts of a module of the
 * package `host` (`markedTextsOf`), need, each with the package, by name and
 * version, whose code needs it. A marker (`adaptedMarkersOf`) belongs to the
 * package whose text holds it, `host` or one it embeds, at the version the
 * record keeps for it as `host` embeds it, and needs the entry of that
 * package's whose words are the marker's, whole. Fails on a marker that no
 * entry of its package's says, naming its file, or its map's source, and its
 * line, and on one of a package whose text the record does not keep.
 *
 * A marker in a built file that bundles another package's code is credited to
 * the built file's package, as well as to the package its map's source names:
 * the built file's lines are not mapped back to their sources, so its notice
 * may name one package too many, and never one too few.
 */
const adaptedCodeIn = Effect.fn("ThirdPartyNotices.adaptedCodeIn")(function*(
  texts: ReadonlyArray<MarkedText>,
  host: Host,
  record: EmbeddedRecord
) {
  const needed = new Array<readonly [entry: AdaptedCode, adaptedIn: string]>()
  for (const { comments, owner, where } of texts) {
    for (const marker of adaptedMarkersOf(comments)) {
      const entry = record.adapted.find(({ package: name, found }) =>
        name === owner && found._tag === "Marker" && found.says === marker.words
      )
      if (entry === undefined) {
        return yield* new NoticesProblem({
          message: `${
            where(marker.line)
          } says its code is ${marker.form} ${marker.address}, in the words "${marker.words}", which adaptedCode lists for no origin of ${owner}'s: read the origin's license and notice, and list those words in adaptedCode, with its notice or the reason it needs none`
        })
      }
      const version = owner === host.name ? host.version : (yield* keptEmbedding(owner, host, record)).version
      needed.push([entry, nameAndVersion({ name: owner, version })])
    }
  }
  return needed
})

/**
 * The entries of `record.adapted` of the package `host` that its module at
 * `modulePath`, whose own text is `own`, needs: those found by its file
 * (`FoundByFile`), when a line of one of its comments says the entry's words,
 * whole, as a marker's line's words are read. Fails on such an entry whose
 * words the module no longer says.
 */
const adaptedFilesIn = Effect.fn("ThirdPartyNotices.adaptedFilesIn")(function*(
  modulePath: string,
  own: MarkedText,
  host: Host,
  record: EmbeddedRecord
) {
  const path = yield* Path.Path
  const file = path.relative(host.folder, modulePath).split(path.sep).join("/")
  const said = new Set(own.comments.flatMap((lines) => lines.map(({ text }) => commentWords(text))))
  const needed = new Array<AdaptedCode>()
  for (const entry of record.adapted) {
    if (entry.package !== host.name || entry.found._tag !== "File" || entry.found.file !== file) continue
    if (!said.has(entry.found.says)) {
      return yield* new NoticesProblem({
        message:
          `${modulePath}, which adaptedCode names for ${entry.origin}'s code, no longer says "${entry.found.says}": read it again, and list what it holds now in adaptedCode`
      })
    }
    needed.push(entry)
  }
  return needed
})

/**
 * `adapted`, checked: fails when it lists one package's code by the same
 * words twice, in whatever order and with whatever notices, since which
 * notice a marker gets would then depend on that order.
 */
const checkAdaptedCode = Effect.fn("ThirdPartyNotices.checkAdaptedCode")(function*(
  adapted: ReadonlyArray<AdaptedCode>
) {
  const listed = new Set<string>()
  for (const { package: name, found } of adapted) {
    const key = JSON.stringify([name, found.says])
    if (listed.has(key)) {
      return yield* new NoticesProblem({
        message: `adaptedCode lists ${name}'s code twice by the words "${found.says}": keep one entry for them`
      })
    }
    listed.add(key)
  }
  return adapted
})

/** Whether two notices of adapted code say the same: both none, or both the same kept text, license and source. */
const sameNotice = (a: AdaptedCode["notice"], b: AdaptedCode["notice"]): boolean =>
  a._tag === "None" || b._tag === "None"
    ? a._tag === b._tag
    : a.license === b.license && a.kept === b.kept && a.takenFrom === b.takenFrom

/**
 * The notices of the origins of `adapted`, the entries of `record.adapted`
 * that bundled packages need, each with the packages, by name and version,
 * that need it: one for each origin with a kept notice, from the text
 * `record` keeps for it, naming every such package; none for an origin that
 * needs none. Fails when two entries of one origin give it different notices,
 * two kept ones that differ or a kept one beside none, on a license off the
 * list, and on a kept text with no text in it. Two entries that each need
 * none agree, whatever their reasons, since neither writes anything.
 */
const readAdapted = Effect.fn("ThirdPartyNotices.readAdapted")(function*(
  adapted: ReadonlyMap<AdaptedCode, ReadonlySet<string>>,
  record: EmbeddedRecord
) {
  const path = yield* Path.Path
  const byOrigin = new Map<string, { readonly notice: AdaptedCode["notice"]; readonly adaptedIn: Set<string> }>()
  for (const [entry, packages] of adapted) {
    const origin = byOrigin.get(entry.origin) ?? { notice: entry.notice, adaptedIn: new Set<string>() }
    if (!sameNotice(origin.notice, entry.notice)) {
      return yield* new NoticesProblem({ message: `adaptedCode gives ${entry.origin} two different notices` })
    }
    for (const bundled of packages) origin.adaptedIn.add(bundled)
    byOrigin.set(entry.origin, origin)
  }
  const kept = [...byOrigin].flatMap(([name, { notice, adaptedIn }]) =>
    notice._tag === "Kept" ? [{ name, notice, adaptedIn }] : []
  )
  return yield* Effect.forEach(
    kept,
    ({ name, notice: { license, kept: file, takenFrom }, adaptedIn }) =>
      Effect.gen(function*() {
        const notice = {
          _tag: "Adapted",
          name,
          adaptedIn: [...adaptedIn].toSorted((a, b) => a.localeCompare(b, "en", { numeric: true })),
          takenFrom,
          license,
          copyright: [],
          files: []
        } satisfies AdaptedNotice
        if (!allowedLicenses.has(license)) {
          return yield* new LicenseNotAllowed({ named: headingOf(notice), license })
        }
        const text = yield* readLicenseText(path.join(record.keptFolder, "adapted"), file, headingOf(notice))
        return { ...notice, files: [text] } satisfies AdaptedNotice
      })
  )
})

/**
 * The package at `folder`, read for its notice: its manifest, and its license
 * and notice files at its root and in each of its `folders`, the folders the
 * bundled modules are in and those between them and the root, by their paths
 * from the root, since a folder's own license covers the files under it; and
 * the copyright lines of its own code's headers that `record`'s trees name
 * for its version, each one file's with that file.
 */
const readPackage = Effect.fn("ThirdPartyNotices.readPackage")(function*(
  folder: string,
  folders: ReadonlySet<string>,
  patches: ReadonlyArray<readonly [key: string, patch: Patch]>,
  record: EmbeddedRecord
) {
  const path = yield* Path.Path
  const { name, version, license } = yield* readManifest(folder)
  if (license === undefined) {
    return yield* new NoticesProblem({ message: `${name} ${version} declares no license, in ${folder}` })
  }
  if (!allowedLicenses.has(license)) {
    return yield* new LicenseNotAllowed({ named: nameAndVersion({ name, version }), license })
  }
  const rootFiles = yield* licenseAndNoticeFiles(folder, folder)
  if (!rootFiles.some(([file, text]) => isLicenseText(file) && holdsText(text))) {
    return yield* new NoticesProblem({
      message:
        `${name} ${version} ships no license file with text at its root, ${folder}, so its license cannot be passed on`
    })
  }
  const inner = [...folders].filter((inside) => inside !== "").toSorted()
  const innerFiles = yield* Effect.forEach(inner, (inside) => licenseAndNoticeFiles(folder, path.join(folder, inside)))
  const patch = yield* patchOf(patches, name, version)
  const tree = record.trees.find((candidate) => candidate.host === name && candidate.hostVersion === version)
  return {
    _tag: "Package",
    name,
    version,
    embeddedIn: undefined,
    copyright: (tree?.ownCopyright ?? []).map(({ line, file }) =>
      file === undefined ? line : `${line} (${file.replace(/^\.\//, "")})`
    ),
    license,
    files: [...rootFiles, ...innerFiles.flat()],
    patch
  } satisfies PackageNotice
})

/**
 * `folder` and each folder above it up to `root`, the nearest first, each by
 * its path from `root` written with `/` on every system, `""` for `root`
 * itself: so that a package's folders sort alike wherever it is packed.
 */
export const foldersFrom = (
  path: Pick<Path.Path, "relative" | "sep">,
  root: string,
  folder: string
): ReadonlyArray<string> => {
  const parts = path.relative(root, folder).split(path.sep).filter((part) => part !== "")
  return parts.map((_, index) => parts.slice(0, parts.length - index).join("/")).concat("")
}

/** The folder of the workspace's package that holds `module`: the nearest above it that holds `package.json`. */
const workspacePackageOf = Effect.fn("ThirdPartyNotices.workspacePackageOf")(function*(root: string, module: string) {
  const path = yield* Path.Path
  const folders = foldersFrom(path, root, path.dirname(module)).map((inside) => path.join(root, inside))
  const folder = yield* firstHolding(folders, "package.json")
  if (folder === undefined) {
    return yield* new NoticesProblem({ message: `the module ${module} is in no package of the workspace at ${root}` })
  }
  return folder
})

/**
 * The notices file's text: a paragraph on what it holds, then each package's
 * notice, by name and version; each other project's that a package embeds,
 * by name and the file of it that the package holds; and each project's that
 * packages adapted code from, by name and the packages that hold its code.
 */
const noticesText = (listed: ReadonlyArray<Notice>): string => {
  const rule = "=".repeat(80)
  const notices = listed.map((notice) =>
    [
      rule,
      headingOf(notice),
      `License: ${notice.license}`,
      ...notice.copyright,
      ...(notice._tag === "Package" && notice.patch !== undefined
        ? [
          `Modified by the patch ${notice.patch.file} of the source this package is built from`,
          ...(notice.patch.says === undefined ? [] : ["The patch says of itself:", notice.patch.says])
        ]
        : []),
      ...(notice._tag === "Adapted" ? [`Its notice, as taken from ${notice.takenFrom}`] : []),
      ...notice.files.flatMap(([file, text]) => ["", `---- ${file} ----`, "", text.trimEnd()])
    ].join("\n")
  )
  return [
    "Third-party notices",
    "",
    "This package bundles code from the packages below, each under its own",
    "license. Each is listed with the license it declares and the license and",
    "notice files it ships, at its root and in each of its folders that bundled",
    "code comes from. Code that one of them embeds from another project is",
    "listed as embedded in it, with that project's license, and code that one",
    "of their own files says it adapted from another project is listed by",
    "that project, with its notice.",
    "",
    ...notices.flatMap((notice) => [notice, ""])
  ].join("\n")
}

/**
 * Writes `THIRD_PARTY_NOTICES.txt` at the root of `packageFolder`, with the
 * notice of every package whose modules are among `modules`, the paths of
 * the modules a bundler put in the package. Each package is listed once by
 * name and version, with the license its manifest declares, the copyright
 * lines of its own code's headers where the record's trees name them, its
 * license and notice files at its root and in each of its folders that a
 * module comes from, as it ships them, and the workspace's patch that
 * changes it, if one does (`patchedDependencies` in `pnpm-workspace.yaml`).
 * Two copies of one version that ship different files are each listed. A
 * package that a dependency's module embeds, as its source map's `sources`
 * name it by a `node_modules` folder or by a path outside the dependency's
 * own folder, is listed too, with the version and the license text the
 * record keeps for it as that version of the dependency embeds it. So is each file of other
 * projects' code in a dependency's own source tree that its module embeds, as
 * its map names it there, with the copyright lines of its header and its
 * license's text. So is each project whose code a dependency's module, or a
 * source its map holds, says in its comments it holds, by a marker whose
 * words the record's adapted code lists for the package whose text holds it,
 * or by the module's file and words the record names, once, naming every
 * package that holds it, with the notice the record keeps for it, unless the
 * record says it needs none. The record is `options.record`, or else this
 * module's own: `embeddedPackages`, `sourceTrees`, `adaptedCode`, and the
 * texts it keeps in `embedded/` beside it.
 *
 * A module under a `node_modules` folder is a dependency's. Any other is the
 * workspace's own, and its package, the nearest folder above it with a
 * `package.json`, is listed only when it declares a license other than the
 * bundled package's own, as an MIT package of the workspace does inside an
 * AGPL-3.0-only one. A module whose id starts with a NUL character is one the
 * bundler makes up, as its runtime, and no package ships. A module that is
 * none of these fails, since what it is cannot be told.
 *
 * Gives the written file's path. Nothing is written when a listed package
 * declares a license other than those allowed (`LicenseNotAllowed`), or
 * declares none, ships no license file with text at its root, or cannot be
 * read, or when a module embeds a package whose license text the record
 * does not keep for that version of the module's package, or a license text
 * with no text in it, names its source map in a `data:` URL that cannot be
 * read, or has a map that names a source in no package by a path, or by a URL
 * that the package's tree at its version does not place, in a folder of its
 * own code or as a file of another project's, which any such URL is for a
 * package no tree names at its version, or when a dependency's module, or a
 * source its map holds, cannot be read by the parser, or says its code came
 * from another project by a marker whose words the record's adapted code does
 * not list for its package, or a module the record names by its file no
 * longer says what the record says it does, or the record lists one
 * package's code by the same words twice, or gives one origin two different
 * notices, a kept one beside none among them (`NoticesProblem`). Code a
 * package embeds or adapts is held to the list of licenses as the package is
 * (`LicenseNotAllowed`).
 */
export const writeThirdPartyNotices = Effect.fn("ThirdPartyNotices.write")(function*(options: {
  readonly packageFolder: string
  readonly modules: ReadonlyArray<string>
  readonly record?: EmbeddedRecord
}) {
  const record = options.record ?? embeddedRecord
  yield* checkAdaptedCode(record.adapted)
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* workspaceRootOf(options.packageFolder)
  const own = yield* readManifest(options.packageFolder)
  // Each package's folder, with the folders inside it that bundled modules are in.
  const packages = new Map<string, Set<string>>()
  // Each dependency's folder, with its name and version, the packages its
  // bundled modules embed, and the files of other projects' code in its own
  // tree that they embed, by their paths there.
  const embeds = new Map<
    string,
    { readonly host: Host; readonly packages: Set<string>; readonly works: Map<string, EmbeddedWork> }
  >()
  // Each entry of the record's adapted code that a bundled module needs, with
  // the packages, by name and version, whose modules need it.
  const adapted = new Map<AdaptedCode, Set<string>>()
  // The workspace's packages under the bundled package's own license, which need no notice.
  const ownLicensed = new Set<string>()
  for (const moduleId of options.modules) {
    if (moduleId.startsWith("\0")) continue
    const fromRoot = path.relative(root, moduleId)
    const inWorkspace = !fromRoot.startsWith("..") && !path.isAbsolute(fromRoot)
    const dependency = path.isAbsolute(moduleId) ? packageFolderOf(moduleId) : undefined
    if (!path.isAbsolute(moduleId) || (dependency === undefined && !inWorkspace)) {
      return yield* new NoticesProblem({
        message: `the module ${moduleId} is neither in a package nor in the workspace at ${root}`
      })
    }
    const folder = dependency ?? (yield* workspacePackageOf(root, moduleId))
    if (ownLicensed.has(folder)) continue
    if (dependency === undefined && (yield* readManifest(folder)).license === own.license) {
      ownLicensed.add(folder)
      continue
    }
    const folders = packages.get(folder) ?? new Set<string>()
    for (const inside of foldersFrom(path, folder, path.dirname(moduleId))) folders.add(inside)
    packages.set(folder, folders)
    if (dependency !== undefined) {
      const embedded = embeds.get(folder) ?? {
        host: yield* Effect.map(readManifest(folder), ({ name, version }) => ({ folder, name, version })),
        packages: new Set<string>(),
        works: new Map<string, EmbeddedWork>()
      }
      const module = yield* readBundledModule(moduleId)
      const found = yield* embeddedPackagesOf(module, embedded.host, record)
      for (const name of found.packages) embedded.packages.add(name)
      for (const [file, work] of found.works) embedded.works.set(file, work)
      embeds.set(folder, embedded)
      const needed = [
        ...yield* adaptedCodeIn([found.own, ...found.sources], embedded.host, record),
        ...(yield* adaptedFilesIn(module.path, found.own, embedded.host, record)).map((entry) =>
          [entry, nameAndVersion(embedded.host)] as const
        )
      ]
      for (const [entry, adaptedIn] of needed) {
        adapted.set(entry, (adapted.get(entry) ?? new Set<string>()).add(adaptedIn))
      }
    }
  }
  const patches = yield* workspacePatches(root)
  const adaptedNotices = yield* readAdapted(adapted, record)
  const read = yield* Effect.forEach([...packages], ([folder, folders]) =>
    Effect.gen(function*() {
      const bundled = yield* readPackage(folder, folders, patches, record)
      const embedded = embeds.get(folder)
      if (embedded === undefined) return [bundled]
      const notices: ReadonlyArray<Notice> = [
        bundled,
        ...yield* Effect.forEach(
          [...embedded.packages].toSorted(),
          (name) => readEmbedded(name, embedded.host, record)
        ),
        ...yield* readWorks(
          embedded.host,
          [...embedded.works].toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
          record
        )
      ]
      return notices
    })).pipe(Effect.map((all) => [...all.flat(), ...adaptedNotices]))
  // A package reached through two folders is listed once when the two ship the same files.
  const byNotice = new Map(read.map((notice) => [JSON.stringify(notice), notice]))
  const listed = [...byNotice].toSorted(([aKey, a], [bKey, b]) =>
    a.name !== b.name
      ? a.name < b.name ? -1 : 1
      : versionOf(a) !== versionOf(b)
      ? versionOf(a).localeCompare(versionOf(b), "en", { numeric: true })
      : aKey < bKey
      ? -1
      : 1
  )
  const written = path.join(options.packageFolder, noticesFileName)
  yield* fileSystem.writeFileString(written, noticesText(listed.map(([, notice]) => notice))).pipe(
    Effect.mapError((error) => new NoticesProblem({ message: `${written} cannot be written: ${error.message}` }))
  )
  return written
})
