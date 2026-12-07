// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Xrio Browser's own credit entries, `browser/xrio/notices`, against the
 * build's arguments that add them to `chrome://credits`, and Xrio Browser's
 * entry against the repository's license. The parity test `Credits.test.ts`
 * reads the page a build shows.
 */
import { assert, describe, it } from "@effect/vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { noticeEntries, root } from "./BrowserNotices.ts"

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

describe("Xrio Browser's credit entries", () => {
  it("are each named by the build's arguments, which name no other folder", () => {
    assert.deepStrictEqual(namedFolders(), noticeEntries().map(({ folder }) => `xrio/notices/${folder}`))
  })

  it("each have a name, an address and a license file, and Xrio Browser's license is the repository's", () => {
    for (const entry of noticeEntries()) {
      assert.isNotEmpty(entry.name, entry.folder)
      assert.match(entry.url, /^https?:\/\//, entry.folder)
      assert.isNotEmpty(entry.licenseFiles, entry.folder)
    }
    const browser = noticeEntries().find(({ name }) => name === "Xrio Browser")
    assert.strictEqual(browser?.url, "https://github.com/xrio-dev/xrio")
    assert.strictEqual(browser?.license, readFileSync(join(root, "LICENSE"), "utf8"))
  })
})
