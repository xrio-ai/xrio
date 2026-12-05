// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { sep } from "node:path"
import { besideBuild } from "../src/Files.ts"

/** `parts` joined as the system writes a path, with none of them normalized. */
const written = (...parts: ReadonlyArray<string>) => parts.join(sep)

describe("besideBuild", () => {
  it("finds a Linux or Windows build's archive files beside its executable", () => {
    assert.strictEqual(besideBuild(written("", "build", "chrome"), "personas"), written("", "build", "personas"))
    assert.strictEqual(
      besideBuild(written("", "build", "chrome.exe"), "xrio-build.json"),
      written("", "build", "xrio-build.json")
    )
  })

  it("finds a macOS build's archive files beside its app bundle, outside it", () => {
    assert.strictEqual(
      besideBuild(written("", "build", "Chromium.app", "Contents", "MacOS", "Chromium"), "xrio-build.json"),
      written("", "build", "xrio-build.json")
    )
    // Taken as given, not normalized, so that the system resolves it as it resolves the executable's path.
    assert.strictEqual(
      besideBuild(written("", "work", "link", "..", "Chromium.app", "Contents", "MacOS", "Chromium"), "personas"),
      written("", "work", "link", "..", "personas")
    )
  })

  it("finds the files beside the executable where only an earlier part of its path looks like a bundle", () => {
    for (
      const folder of [
        written("", "build", "Chromium.app", "Contents", "MacOS", "nested"),
        written("", "build", "Chromium.app", "Contents", "Resources"),
        written("", "build", "Chromium", "Contents", "MacOS"),
        written("", "build", ".app", "Contents", "MacOS")
      ]
    ) {
      assert.strictEqual(besideBuild(written(folder, "chrome"), "personas"), written(folder, "personas"), folder)
    }
  })
})
