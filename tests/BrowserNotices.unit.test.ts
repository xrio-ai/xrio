// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Xrio Browser's own credit entries, `browser/xrio/notices`, against the
 * build's arguments that add them to `chrome://credits`, against the credits
 * a release's notices need, and against the texts they stand for. The parity
 * test `Credits.test.ts` reads the page a build shows.
 */
import { assert, describe, it } from "@effect/vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { noticeEntries, requiredCredits, root, shownDigest } from "./BrowserNotices.ts"

/**
 * The folders `browser/args/common.gn` gives the setting
 * `extra_third_party_notice_dirs`, each as written between its quotes.
 */
const namedFolders = (): ReadonlyArray<string> => {
  const text = readFileSync(join(root, "browser/args/common.gn"), "utf8")
  const list = /^extra_third_party_notice_dirs = \[([^\]]*)\]/m.exec(text)?.[1]
  assert.isDefined(list, "browser/args/common.gn does not set extra_third_party_notice_dirs")
  return [...list.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? "")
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
