// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem, Path } from "effect"
import { type Comparison, passes, type Readings } from "./Compare.ts"

const cell = (value: unknown) =>
  `\`${(value === undefined ? "undefined" : JSON.stringify(value)).replaceAll("|", "\\|").replaceAll("`", "'")}\``

/** A comparison of one pass, with the readings it compared. */
export interface Pass {
  readonly name: string
  readonly comparison: Comparison
  readonly readings: Readings
}

/** A pass as Markdown: a summary, then each difference, each stale allowance and each probe left uncovered. */
const markdown = ({ comparison, name }: Pass): string => {
  const unexplained = comparison.differences.filter((difference) => difference.allowed === undefined)
  return [
    `## ${name}`,
    "",
    `${
      passes(comparison) ? "Passes" : "Fails"
    }: ${comparison.compared} paths compared, ${comparison.differences.length} differ, ${unexplained.length} not allowed, ${comparison.stale.length} allowed differences stale.`,
    ...(comparison.intermittent.length === 0
      ? []
      : ["", `Intermittent differences this run showed, each allowed: ${comparison.intermittent.join(", ")}.`]),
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
    ...(comparison.uncovered.length === 0
      ? []
      : [
        "",
        "Not exercised on this host, since both browsers read nothing:",
        "",
        ...comparison.uncovered.map((path) => `- ${path}`)
      ]),
    ""
  ].join("\n")
}

/**
 * Writes each pass's comparison as `parity.json` and `parity.md`, and every
 * browser's full reading as `readings.json`, to the directory named by
 * `XRIO_REFERENCE_REPORT`, which CI keeps, or else a temporary one, and
 * returns the directory.
 */
export const write = Effect.fn("Report.write")(function*(results: ReadonlyArray<Pass>) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const named = process.env["XRIO_REFERENCE_REPORT"]
  const directory = named === undefined || named === ""
    ? yield* fileSystem.makeTempDirectory({ prefix: "xrio-parity-report-" })
    : named
  yield* fileSystem.makeDirectory(directory, { recursive: true })
  const byName = <A>(value: (pass: Pass) => A) => Object.fromEntries(results.map((pass) => [pass.name, value(pass)]))
  yield* fileSystem.writeFileString(
    path.join(directory, "parity.json"),
    JSON.stringify(byName((pass) => pass.comparison), null, 2)
  )
  yield* fileSystem.writeFileString(
    path.join(directory, "parity.md"),
    ["# Parity harness", "", ...results.map(markdown)].join("\n")
  )
  yield* fileSystem.writeFileString(
    path.join(directory, "readings.json"),
    JSON.stringify(byName((pass) => pass.readings), null, 2)
  )
  return directory
})
