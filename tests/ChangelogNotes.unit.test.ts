// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { isDependencyLine, notesForVersion } from "../infra/release/ChangelogNotes.ts"

/** Lines Changesets writes for a package moved with its dependencies. */
const dependencyLines = ["- xrio-contract@0.1.0", "  - @xrio-ai/driver@0.1.0", "- Updated dependencies [abc1234]"]

/**
 * A note's own text: a list item of a note, one of its continuation lines,
 * and a fenced example that holds a dependency line and a version heading,
 * which are the note's words, not Changesets'.
 */
const authorText = [
  "- abc1234: The command reads its settings again.",
  "  It keeps the list it read.",
  "- def5678: A schema takes `xrio-contract@0.1.0` as an example.",
  "```\n- xrio-contract@0.1.0\n## 0.0.9\n### Patch Changes\n```"
]

const Section = Schema.Struct({
  heading: Schema.Literals(["### Major Changes", "### Minor Changes", "### Patch Changes"]),
  body: Schema.Array(Schema.Literals([...dependencyLines, ...authorText]))
})

const rendered = ({ heading, body }: typeof Section.Type) => [heading, "", ...body].join("\n")

/** A changelog with `sections` under 0.1.0, between a later and an earlier version. */
const changelogOf = (sections: ReadonlyArray<typeof Section.Type>) =>
  `# xrio-sdk\n\n## 0.2.0\n\nLater notes.\n\n## 0.1.0\n\n${
    sections.map(rendered).join("\n\n")
  }\n\n## 0.0.9\n\nEarlier notes.\n`

describe("a changelog's notes for a version", () => {
  it.prop(
    "keep every section with a note's own text, in its order and whole, and leave out each of dependency lines alone",
    [Schema.Array(Section)],
    ([sections]) => {
      const kept = sections.filter(({ body }) => body.some((line) => authorText.includes(line)))
      assert.strictEqual(notesForVersion(changelogOf(sections), "0.1.0"), kept.map(rendered).join("\n\n"))
    }
  )

  it("reads the lines Changesets writes for dependencies as such, and a note's own words as none", () => {
    for (const line of dependencyLines) assert.isTrue(isDependencyLine(line), line)
    for (const line of authorText.flatMap((text) => text.split("\n"))) {
      if (line !== "- xrio-contract@0.1.0") assert.isFalse(isDependencyLine(line), line)
    }
  })

  it("gives none for a version the changelog has no section for", () => {
    assert.isUndefined(notesForVersion(changelogOf([]), "0.3.0"))
  })
})
