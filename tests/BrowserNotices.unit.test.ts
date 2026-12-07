// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Xrio Browser's own credit entries, `browser/xrio/notices`, against the
 * build's arguments that add them to `chrome://credits`, against the credits
 * a release's notices need, and against the texts they stand for. The parity
 * test `Credits.test.ts` reads the page a build shows.
 */
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { noticeEntries, noticeFoldersOf, readmeFields, requiredCredits, root, shownDigest } from "./BrowserNotices.ts"

/** The folders `browser/args/common.gn` gives the setting `extra_third_party_notice_dirs`. */
const namedFolders = (): ReadonlyArray<string> => {
  const folders = noticeFoldersOf(readFileSync(join(root, "browser/args/common.gn"), "utf8"))
  assert.isDefined(folders, "browser/args/common.gn does not set extra_third_party_notice_dirs to a list of strings")
  return folders
}

/**
 * The notice the comment at the head of `file` gives, after its SPDX line:
 * the lines up to the first that is not a `//` comment, without their marks.
 */
const headerNotice = (file: string): string => {
  const lines = readFileSync(join(root, file), "utf8").split("\n").slice(1)
  const end = lines.findIndex((line) => !line.startsWith("//"))
  return (end === -1 ? lines : lines.slice(0, end)).map((line) => line.replace(/^\/\/ ?/, "")).join("\n")
}

/** `text` with each run of white space one space, and none at its ends. */
const oneSpaced = (text: string): string => text.replace(/\s+/g, " ").trim()

/** The license text the entry named `name` holds in its folder, or none. */
const license = (name: string): string => noticeEntries().find((entry) => entry.name === name)?.license ?? ""

describe("Xrio Browser's credit entries", () => {
  it("are each named by the build's arguments, which name no other folder", () => {
    assert.deepStrictEqual(namedFolders(), noticeEntries().map(({ folder }) => `xrio/notices/${folder}`))
  })

  it("are each a credit the notices need, and a text an entry's folder holds is that credit's whole", () => {
    for (const entry of noticeEntries()) {
      const credit = requiredCredits.find(({ name, url }) => name === entry.name && url === entry.url)
      assert.isDefined(credit, `${entry.folder}: ${entry.name} at ${entry.url} is not a required credit`)
      assert.isNotEmpty(entry.licenseFiles, entry.folder)
      if (entry.license === undefined) continue
      assert.strictEqual(shownDigest(entry.license), credit.sha256, entry.folder)
    }
  })

  it("give Xrio Browser the repository's license, and AOCL-LibM the notice the log10f port carries", () => {
    assert.strictEqual(license("Xrio Browser"), readFileSync(join(root, "LICENSE"), "utf8"))
    assert.strictEqual(
      oneSpaced(license("AOCL-LibM")),
      oneSpaced(headerNotice("browser/xrio/common/windows_log10f.cc"))
    )
  })
})

/** One line of text, which may hold a quote, a backslash, a `#` or a bracket. */
const Line = Schema.String.check(Schema.isPattern(/^[^\n]*$/))

/** `value` as a GN string, its quotes included. */
const gnString = (value: string): string => `"${value.replace(/[\\"$]/g, "\\$&")}"`

describe("noticeFoldersOf", () => {
  it("does not take a quoted word in a comment after a list item for a folder", () => {
    const text = "extra_third_party_notice_dirs = [\n  \"xrio/notices/aocl-libm\",  # AMD calls this \"AOCL-LibM\"\n]\n"
    assert.deepStrictEqual(noticeFoldersOf(text), ["xrio/notices/aocl-libm"])
  })

  it.prop(
    "reads each folder of the list, whatever the comments around its items say",
    [Schema.Array(Schema.Struct({ folder: Line, comment: Line })), Line, Line, Schema.Boolean],
    ([items, before, after, trailingComma]) => {
      const lines = items.map(({ comment, folder }, index) =>
        `  ${gnString(folder)}${index < items.length - 1 || trailingComma ? "," : ""}  #${comment}`
      )
      const text = [
        `# ${before}`,
        `is_official_build = true  #${before}`,
        `extra_third_party_notice_dirs = [  #${after}`,
        ...lines,
        `]  #${after}`,
        `other_dirs = [ ${gnString(after)} ]`
      ].join("\n")
      assert.deepStrictEqual(noticeFoldersOf(text), items.map(({ folder }) => folder))
    }
  )

  it.prop("gives none for a file that does not set the list", [Schema.Array(Line)], ([comments]) => {
    const text = comments.map((comment) => `#extra_third_party_notice_dirs = [ ${gnString(comment)} ]`).join("\n")
    assert.isUndefined(noticeFoldersOf(text))
  })
})

/** A field's value as the license tool reads it: one line, with no white space at its ends. */
const Value = Schema.String.check(Schema.isPattern(/^(?:\S|\S[^\n]*\S)$/))

/** White space at a line's ends, which the license tool trims. */
const Indent = Schema.String.check(Schema.isPattern(/^[ \t]*$/))

/** How a field's name is written: the license tool reads it in any case. */
const Case = Schema.Literals(["as written", "lower", "upper"])
const written = (name: string, way: typeof Case.Type): string =>
  way === "lower" ? name.toLowerCase() : way === "upper" ? name.toUpperCase() : name

describe("readmeFields", () => {
  it.prop(
    "reads Name, URL and License File, in any case and any order, among other fields and the description's lines",
    [
      Schema.Struct({ name: Value, url: Value, licenseFile: Value }),
      Schema.Array(Schema.Struct({ indent: Indent, written: Case })),
      Schema.Array(Value.check(Schema.isPattern(/^[^:]*$/))),
      Value
    ],
    ([values, ways, description, other]) => {
      const fields = [["Name", values.name], ["URL", values.url], ["License File", values.licenseFile]] as const
      const lines = fields.map(([name, value], index) => {
        const way = ways[index] ?? { indent: "", written: "as written" }
        return `${way.indent}${written(name, way.written)}: ${value}${way.indent}`
      })
      const text = [
        lines[2],
        `Version: ${other}`,
        lines[0],
        `License: ${other}`,
        "Description:",
        ...description,
        lines[1]
      ].join("\n")
      assert.deepStrictEqual(Object.fromEntries(readmeFields(text)), {
        Name: values.name,
        URL: values.url,
        "License File": values.licenseFile
      })
    }
  )
})
