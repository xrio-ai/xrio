// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Which version of Chrome for Testing the harness compares Xrio Browser
 * with: the same version, or, for a Chromium version Chrome for Testing
 * publishes no build of, the version the repository's record gives in its
 * place, whose source differs from it by chrome/VERSION alone
 * (`packages/engine/tools/chrome-for-testing-references.txt`, which
 * `chrome-for-testing-version.sh` beside it reads by the same rules).
 */
import { Effect, FileSystem } from "effect"
import { fileURLToPath } from "node:url"
import { ReferenceSetupError } from "./Setup.ts"

/** For each Chromium version the record has a line for, the version of Chrome for Testing that stands in for it. */
export type References = ReadonlyMap<string, string>

const record = fileURLToPath(
  new URL("../../packages/engine/tools/chrome-for-testing-references.txt", import.meta.url)
)

const version = /^\d+\.\d+\.\d+\.\d+$/

/**
 * The record's lines, `<Chromium version> <Chrome for Testing version>`,
 * with comments and blank lines left out. A malformed line, or a second line
 * for one Chromium version, fails it, so that a mistake there does not pass
 * as a version without a line.
 */
export const parseReferences = (text: string): Effect.Effect<References, ReferenceSetupError> => {
  const references = new Map<string, string>()
  for (const [index, line] of text.split("\n").entries()) {
    if (/^[ \t]*(#|$)/.test(line)) continue
    const fields = line.trim().split(/[ \t]+/)
    const [chromium = "", chromeForTesting = ""] = fields
    const why = fields.length !== 2 || !version.test(chromium) || !version.test(chromeForTesting)
      ? "write a Chromium version and a Chrome for Testing version, and nothing else"
      : chromium === chromeForTesting
      ? "a version needs no line for itself"
      : references.has(chromium)
      ? `a second line for ${chromium}`
      : undefined
    if (why !== undefined) {
      return Effect.fail(new ReferenceSetupError({ message: `${record}, line ${index + 1}: ${why}` }))
    }
    references.set(chromium, chromeForTesting)
  }
  return Effect.succeed(references)
}

/** The repository's record. */
export const references = Effect.fn("ReferenceVersion.references")(function*() {
  const text = yield* (yield* FileSystem.FileSystem).readFileString(record).pipe(
    Effect.mapError((error) => new ReferenceSetupError({ message: `${record} cannot be read: ${error.message}` }))
  )
  return yield* parseReferences(text)
})

/**
 * Whether Chrome for Testing of version `reference` compares with Xrio
 * Browser of version `xrio`: it is the same version, or the one `known`
 * gives for it.
 */
export const comparable = (known: References, xrio: string, reference: string) =>
  reference === xrio || known.get(xrio) === reference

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
