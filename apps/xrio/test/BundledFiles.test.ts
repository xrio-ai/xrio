// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import * as WorkspaceFiles from "@xrio-dev/content/Files"
import * as BundledFiles from "../scripts/BundledFiles.ts"

describe("BundledFiles", () => {
  it("exports every name the content package's Files.ts does, and only those, as the bundle holds it in that one's place", () => {
    assert.deepStrictEqual(Object.keys(BundledFiles).toSorted(), Object.keys(WorkspaceFiles).toSorted())
  })

  it("names the worker scripts as the bundle's entry points, beside it", () => {
    assert.strictEqual(BundledFiles.workerScript.href, new URL("../scripts/Worker.js", import.meta.url).href)
    assert.strictEqual(BundledFiles.memoryWatchScript.href, new URL("../scripts/MemoryWatch.js", import.meta.url).href)
  })
})
