// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "vitest"
import { configFor, testFilesAtOnce } from "./vitest.config.ts"

/**
 * How many files the unit project runs at once by the configuration for
 * `threads` and `startedWith`: its own count, or else the root's, as Vitest
 * takes them; `undefined` when neither sets one, which leaves Vitest's
 * default. Fails when the unit project runs one file at a time, which would
 * take neither.
 */
const unitFilesAtOnce = (threads: number, startedWith: ReadonlyArray<string>) => {
  const test = configFor(threads, startedWith).test
  const unit = test?.projects?.flatMap((project) =>
    typeof project === "object" && "test" in project && project.test?.name === "unit" ? [project.test] : []
  )[0]
  assert.isDefined(unit, "the unit project")
  assert.notStrictEqual(unit?.fileParallelism, false)
  return unit?.maxWorkers ?? test?.maxWorkers
}

describe("testFilesAtOnce", () => {
  it("runs at most 32 files at once on a CI runner's 96 threads, where Vitest's default is 95", () => {
    assert.strictEqual(testFilesAtOnce(96, ["run", "--project", "unit", "--project", "ratios"]), 32)
    assert.strictEqual(testFilesAtOnce(96, ["--run", "--project", "unit"]), 32)
    assert.strictEqual(testFilesAtOnce(34, ["run"]), 32)
  })

  it("keeps Vitest's default for a run, one fewer than the threads, on a machine of 33 threads or fewer", () => {
    assert.strictEqual(testFilesAtOnce(33, ["run"]), 32)
    assert.strictEqual(testFilesAtOnce(16, ["run", "--project", "integration"]), 15)
    assert.strictEqual(testFilesAtOnce(1, ["run"]), 1)
  })

  it("leaves watch mode to Vitest's own default, a filter named run among its arguments too", () => {
    assert.isUndefined(testFilesAtOnce(96, ["--project", "unit", "--project", "ratios"]))
    assert.isUndefined(testFilesAtOnce(16, ["--project", "unit", "--project", "ratios", "-t", "run"]))
    assert.isUndefined(testFilesAtOnce(16, []))
  })

  it("leaves `vitest run` with --watch or -w to Vitest's watch default, as Vitest runs it in watch mode", () => {
    assert.isUndefined(testFilesAtOnce(16, ["run", "--project", "unit", "--project", "ratios", "--watch"]))
    assert.isUndefined(testFilesAtOnce(16, ["run", "-w"]))
    assert.isUndefined(testFilesAtOnce(96, ["--run", "--watch"]))
  })
})

describe("the configuration", () => {
  it("gives the unit project at most 32 files at once in a run on 96 threads, and Vitest's default in watch mode", () => {
    assert.strictEqual(unitFilesAtOnce(96, ["run", "--project", "unit", "--project", "ratios"]), 32)
    assert.strictEqual(unitFilesAtOnce(16, ["run", "--project", "unit"]), 15)
    assert.isUndefined(unitFilesAtOnce(16, ["--project", "unit", "--project", "ratios", "-t", "run"]))
    assert.isUndefined(unitFilesAtOnce(16, ["run", "--project", "unit", "--project", "ratios", "--watch"]))
  })
})
