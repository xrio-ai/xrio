// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Which versions the harness compares: Xrio Browser of the version
 * `browser/chromium_version.txt` pins, and Chrome for Testing of that
 * version or, for a Chromium version Chrome for Testing publishes no build
 * of, of the version the repository's record gives in its place, whose
 * source differs from it by chrome/VERSION alone
 * (`packages/engine/tools/chrome-for-testing-references.txt`).
 * `chrome-for-testing-version.sh` beside the record reads it by the same
 * rules, and prints the same reference's version, for the fetch script and
 * CI's runner image.
 */
import { Effect, FileSystem, Option, Schema } from "effect"
import { fileURLToPath } from "node:url"
import { BrowserVersion } from "xrio-contract"
import { ReferenceSetupError } from "./Setup.ts"

/** For each Chromium version the record has a line for, the version of Chrome for Testing that stands in for it. */
export type References = ReadonlyMap<string, string>

/** The versions the harness compares. */
export interface Versions {
  /** Xrio Browser's: the one `browser/chromium_version.txt` pins. */
  readonly xrio: string
  /** Chrome for Testing's: the one the record gives for Xrio Browser's, or that version itself. */
  readonly reference: string
}

const pinFile = fileURLToPath(new URL("../../browser/chromium_version.txt", import.meta.url))
const recordFile = fileURLToPath(
  new URL("../../packages/engine/tools/chrome-for-testing-references.txt", import.meta.url)
)

/** A line of the record: a Chromium version and a Chrome for Testing version, as the contract writes a version. */
const Line = Schema.Tuple([BrowserVersion, BrowserVersion])

/**
 * The record's lines, `<Chromium version> <Chrome for Testing version>`: a
 * line's carriage return at its end is left out, a line of blanks or one
 * whose first character after blanks is `#` is passed over, and every other
 * line is two versions apart from blanks, which are spaces and tabs alone. A
 * malformed line, a line for a version itself or a second line for one
 * Chromium version fails it, so that a mistake there does not pass as a
 * version without a line.
 */
export const parseReferences = Effect.fn("ReferenceVersion.parseReferences")(function*(text: string) {
  const references = new Map<string, string>()
  for (const [index, line] of text.split("\n").map((each) => each.replace(/\r$/, "")).entries()) {
    if (/^[ \t]*(#|$)/.test(line)) continue
    const refuse = (why: string) => new ReferenceSetupError({ message: `${recordFile}, line ${index + 1}: ${why}` })
    const decoded = Schema.decodeUnknownOption(Line)(line.replace(/^[ \t]+|[ \t]+$/g, "").split(/[ \t]+/))
    if (Option.isNone(decoded)) {
      return yield* refuse("write a Chromium version and a Chrome for Testing version, and nothing else")
    }
    const [chromium, chromeForTesting] = decoded.value
    if (chromium === chromeForTesting) return yield* refuse("a version needs no line for itself")
    if (references.has(chromium)) return yield* refuse(`a second line for ${chromium}`)
    references.set(chromium, chromeForTesting)
  }
  return references
})

/** The versions the harness compares for the pinned version `pinned`, by the record `known`. */
export const versionsFor = (known: References, pinned: string): Versions => ({
  xrio: pinned,
  reference: known.get(pinned) ?? pinned
})

/**
 * The version the pin file's text `text` pins, read as a shell reads the file
 * whole: its text without the line feeds after it, and nothing else left out,
 * which must be a version.
 */
const parsePin = Effect.fn("ReferenceVersion.parsePin")(function*(text: string) {
  const pinned = text.replace(/\n+$/, "")
  if (Option.isNone(Schema.decodeOption(BrowserVersion)(pinned))) {
    return yield* new ReferenceSetupError({ message: `${pinFile} holds '${pinned}', not a version` })
  }
  return pinned
})

/**
 * Text as the file's bytes hold it, a byte-order mark kept, as a shell reads a
 * file, so that a mark at a file's start fails both readers alike.
 */
const asWritten = new TextDecoder("utf-8", { ignoreBOM: true })

/** The versions the harness compares, by the pin file at `pinPath` and the record at `recordPath`. */
export const versionsAt = Effect.fn("ReferenceVersion.versionsAt")(function*(pinPath: string, recordPath: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const read = (path: string) =>
    fileSystem.readFile(path).pipe(
      Effect.map((bytes) => asWritten.decode(bytes)),
      Effect.mapError((error) => new ReferenceSetupError({ message: `${path} cannot be read: ${error.message}` }))
    )
  const pinned = yield* parsePin(yield* read(pinPath))
  return versionsFor(yield* parseReferences(yield* read(recordPath)), pinned)
})

/** The versions the harness compares, by the repository's pin and record. */
export const versions = versionsAt(pinFile, recordFile)

/**
 * The value `value`, as a reading of Chrome for Testing of version `from`
 * would read in Chrome of version `to`, where the record gives `from` for
 * `to`: every string that holds `from` as a whole version number holds `to`
 * in its place, in a list or an object at any depth, and nothing else
 * changes.
 */
export const asVersion = (value: unknown, from: string, to: string): unknown => {
  if (from === to) return value
  // Not part of a longer number, such as 1159.0.8154.112 or 159.0.8154.1120.
  const pattern = new RegExp(`(?<![\\d.])${from.replaceAll(".", "\\.")}(?!\\.?\\d)`, "g")
  const replaced = (inner: unknown): unknown =>
    typeof inner === "string"
      ? inner.replace(pattern, to)
      : Array.isArray(inner)
      ? inner.map(replaced)
      : inner !== null && typeof inner === "object"
      ? Object.fromEntries(Object.entries(inner).map(([key, item]) => [key, replaced(item)]))
      : inner
  return replaced(value)
}
