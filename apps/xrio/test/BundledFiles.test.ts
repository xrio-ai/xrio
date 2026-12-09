// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import * as WorkspaceFiles from "@xrio-dev/content/Files"
import * as WorkspaceDriverScripts from "@xrio-dev/driver/Scripts"
import * as WorkspaceScripts from "@xrio-dev/engine/Scripts"
import * as BundledDriverScripts from "../scripts/BundledDriverScripts.ts"
import * as BundledFiles from "../scripts/BundledFiles.ts"
import * as BundledOutputScripts from "../scripts/BundledOutputScripts.ts"
import * as BundledScripts from "../scripts/BundledScripts.ts"
import * as WorkspaceOutputScripts from "../src/OutputScripts.ts"

describe("BundledFiles", () => {
  it("exports every name the content package's Files.ts does, and only those, as the bundle holds it in that one's place", () => {
    assert.deepStrictEqual(Object.keys(BundledFiles).toSorted(), Object.keys(WorkspaceFiles).toSorted())
  })

  it("names the worker scripts as the bundle's entry points, beside it", () => {
    assert.strictEqual(BundledFiles.workerScript.href, new URL("../scripts/Worker.js", import.meta.url).href)
    assert.strictEqual(BundledFiles.memoryWatchScript.href, new URL("../scripts/MemoryWatch.js", import.meta.url).href)
  })
})

describe("BundledScripts", () => {
  it("exports every name the Engine's Scripts.ts does, and only those, as the bundle holds it in that one's place", () => {
    assert.deepStrictEqual(Object.keys(BundledScripts).toSorted(), Object.keys(WorkspaceScripts).toSorted())
  })

  it("names the worker script as an entry point of the bundle, beside it", () => {
    assert.strictEqual(
      BundledScripts.entryCallsWorkerScript.href,
      new URL("../scripts/EntryCallsWorker.js", import.meta.url).href
    )
  })
})

describe("BundledDriverScripts", () => {
  it("exports every name the driver's Scripts.ts does, and only those, as the bundle holds it in that one's place", () => {
    assert.deepStrictEqual(Object.keys(BundledDriverScripts).toSorted(), Object.keys(WorkspaceDriverScripts).toSorted())
  })

  it("names the worker script as an entry point of the bundle, beside it", () => {
    assert.strictEqual(
      BundledDriverScripts.directoryCallsWorkerScript.href,
      new URL("../scripts/WindowsDirectoryWorker.js", import.meta.url).href
    )
  })
})

describe("BundledOutputScripts", () => {
  it("exports every name the CLI's OutputScripts.ts does, and only those, as the bundle holds it in that one's place", () => {
    assert.deepStrictEqual(Object.keys(BundledOutputScripts).toSorted(), Object.keys(WorkspaceOutputScripts).toSorted())
  })

  it("names the writer of standard output and standard error as an entry point of the bundle, beside it", () => {
    assert.strictEqual(
      BundledOutputScripts.outputWriterScript.href,
      new URL("../scripts/OutputWriter.js", import.meta.url).href
    )
  })
})
