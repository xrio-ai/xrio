// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as SystemErrors from "../src/SystemErrors.ts"

/** What `run` throws, as Node gives it. */
const thrownBy = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  return assert.fail("it threw nothing")
}

describe("SystemErrors", () => {
  it("tells an entry that is not there from one that is there already, by Node's own errors, and nothing else for either", () => {
    const folder = mkdtempSync(join(tmpdir(), "system-errors-"))
    try {
      const missing = thrownBy(() => readFileSync(join(folder, "missing")))
      const there = thrownBy(() => mkdirSync(folder))
      assert.strictEqual(SystemErrors.codeOf(missing), "ENOENT")
      assert.isTrue(SystemErrors.isMissing(missing))
      assert.isFalse(SystemErrors.isThereAlready(missing))
      assert.strictEqual(SystemErrors.codeOf(there), "EEXIST")
      assert.isTrue(SystemErrors.isThereAlready(there))
      assert.isFalse(SystemErrors.isMissing(there))
      assert.isTrue(SystemErrors.hasCode(there, "EEXIST"))
      // Neither for what is no error of the system's: one with no code, a code that is no text, or no error at all.
      for (
        const other of [new Error("no code"), Object.assign(new Error("a number"), { code: 2 }), "ENOENT", undefined]
      ) {
        assert.isUndefined(SystemErrors.codeOf(other))
        assert.isFalse(SystemErrors.isMissing(other))
        assert.isFalse(SystemErrors.isThereAlready(other))
      }
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
