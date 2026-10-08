// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem, Path } from "effect"
import { type Comparison, passes, type Readings } from "./Compare.ts"

const cell = (value: unknown) =>
  `\`${(value === undefined ? "undefined" : JSON.stringify(value)).replaceAll("|", "\\|").replaceAll("`", "'")}\``

/** The comparison as Markdown: a summary, then each difference and each stale allowance. */
const markdown = (comparison: Comparison): string => {
  const unexplained = comparison.differences.filter((difference) => difference.allowed === undefined)
  return [
    "# Parity harness",
    "",
    `${
      passes(comparison) ? "Passes" : "Fails"
    }: ${comparison.compared} paths compared, ${comparison.differences.length} differ, ${unexplained.length} not allowed, ${comparison.stale.length} allowed differences stale.`,
    "",
    "| Path | Xrio Browser | Reference | Label | Allowed |",
    "|---|---|---|---|---|",
    ...comparison.differences.map((difference) =>
      `| ${difference.path} | ${cell(difference.xrio)} | ${cell(difference.reference)} | ${difference.label} | ${
        difference.allowed === undefined ? "**no**" : `${difference.allowed.category}: ${difference.allowed.reason}`
      } |`
    ),
    ...(comparison.stale.length === 0
      ? []
      : ["", "Stale allowed differences:", "", ...comparison.stale.map((entry) => `- ${entry.path}: ${entry.reason}`)]),
    ""
  ].join("\n")
}

/**
 * Writes the comparison as `parity.json` and `parity.md`, and every browser's
 * full reading as `readings.json`, to the directory named by
 * `XRIO_REFERENCE_REPORT`, which CI keeps, or else a temporary one, and
 * returns the directory.
 */
export const write = Effect.fn("Report.write")(function*(comparison: Comparison, readings: Readings) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const named = process.env["XRIO_REFERENCE_REPORT"]
  const directory = named === undefined || named === ""
    ? yield* fileSystem.makeTempDirectory({ prefix: "xrio-parity-report-" })
    : named
  yield* fileSystem.makeDirectory(directory, { recursive: true })
  yield* fileSystem.writeFileString(path.join(directory, "parity.json"), JSON.stringify(comparison, null, 2))
  yield* fileSystem.writeFileString(path.join(directory, "parity.md"), markdown(comparison))
  yield* fileSystem.writeFileString(path.join(directory, "readings.json"), JSON.stringify(readings, null, 2))
  return directory
})
