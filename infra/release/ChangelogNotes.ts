// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Reads one version's notes from a Changesets changelog, for
 * package-notes.mjs.
 */

// Changesets uses a level-two version heading. Markdown examples can use
// the same spelling inside a backtick or tilde fence.
const versionHeading = /^## ([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?)\s*$/u
const fenceLine = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/u
// A change section's heading, as `### Patch Changes`.
const changeHeading = /^### /u

/**
 * Whether `line` is one Changesets writes for a package moved with its
 * dependencies: a list item naming a package at a version, at any depth, as
 * `- xrio-contract@0.1.0`, or the line it can put above them,
 * `- Updated dependencies [abc1234]`.
 */
export const isDependencyLine = (line: string): boolean =>
  /^\s*- (?:Updated dependencies(?: \[[^\]]*\])?|(?:@[\w.-]+\/)?[\w.-]+@[0-9]\S*)\s*$/u.test(line)

interface Line {
  readonly line: string
  /** Whether the line is outside every fence, where a heading is one. */
  readonly outside: boolean
}

/**
 * The notes `contents`, a changelog, gives `version`, trimmed, or none
 * where it has no section for it: the lines after its version heading, up
 * to the next version heading outside a fence. A change section, from a
 * `### ` heading outside a fence to the next, that holds nothing but
 * dependency lines (`isDependencyLine`) outside a fence is left out, so that
 * the version every package of a group moves to adds no section of its own.
 */
export const notesForVersion = (contents: string, version: string): string | undefined => {
  let fence: string | undefined
  let collecting = false
  const parts: Array<Array<Line>> = [[]]
  for (const line of contents.split("\n")) {
    const marker = fenceLine.exec(line)
    let outside = false
    if (fence !== undefined) {
      const closing = marker?.[1]
      if (
        marker !== null && closing !== undefined && closing[0] === fence[0] && closing.length >= fence.length
        && (marker[2] ?? "").trim() === ""
      ) {
        fence = undefined
      }
    } else if (marker !== null) {
      fence = marker[1]
    } else {
      outside = true
      const heading = versionHeading.exec(line)
      if (heading !== null) {
        if (collecting) break
        collecting = heading[1] === version
        continue
      }
    }
    if (!collecting) continue
    if (outside && changeHeading.test(line)) parts.push([])
    parts.at(-1)?.push({ line, outside })
  }
  if (!collecting) return undefined
  // The text before the first change section, and each section that holds anything but dependency lines.
  const kept = parts.filter((part, index) =>
    index === 0
    || !part.slice(1).filter(({ line }) => line.trim() !== "").every(({ line, outside }) =>
      outside && isDependencyLine(line)
    )
  )
  return kept.flat().map(({ line }) => line).join("\n").trim()
}
