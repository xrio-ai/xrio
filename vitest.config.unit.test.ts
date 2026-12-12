// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "vitest"
import type { TestSpecification, Vitest } from "vitest/node"
import { configFor, parityFilesAtOnce, testFilesAtOnce, withStartedFirst } from "./vitest.config.ts"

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

/** How many files the parity project runs at once by the configuration for `threads`, in a run. */
const parityFiles = (threads: number) =>
  configFor(threads, ["run"]).test?.projects?.flatMap((project) =>
    typeof project === "object" && "test" in project && project.test?.name === "parity"
      ? [project.test.maxWorkers]
      : []
  )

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

const root = "/home/runner/_work/xrio/xrio"
const longestSearch = "packages/sdk/test/LongestTimeout.integration.test.ts"

/** A file at `path` from the repository's root, as Vitest names it. */
const file = (path: string) => ({ moduleId: `${root}/${path}` })

describe("withStartedFirst", () => {
  it("puts the SDK's longest Search before the integration files Vitest put first, and keeps their order", () => {
    const files = [
      file("packages/engine/test/Searcher.integration.test.ts"),
      file("packages/engine/test/FetcherDocuments.integration.test.ts"),
      file(longestSearch),
      file("packages/driver/test/Connection.integration.test.ts")
    ]
    assert.deepStrictEqual(withStartedFirst(root, files), [files[2], files[0], files[1], files[3]])
  })

  it("leaves the order of files that hold none of them, one of the same name elsewhere and one whose path ends as its does", () => {
    const files = [
      file("packages/engine/test/Searcher.integration.test.ts"),
      file("packages/other/test/LongestTimeout.integration.test.ts"),
      file(`apps/other/test/${longestSearch}`),
      file("apps/xrio/test/Serve.integration.test.ts")
    ]
    assert.deepStrictEqual(withStartedFirst(root, files), files)
  })
})

describe("the configuration", () => {
  it("sorts the files with Vitest's own order, the largest first without earlier results, but the SDK's longest Search first", async () => {
    const Sequencer = configFor(96, ["run", "--project", "integration"]).test?.sequence?.sequencer
    assert.isDefined(Sequencer)
    // The integration files by size, as Vitest's own order reads them, with
    // no results of an earlier run, as in CI: the longest Search's file is
    // among the smallest.
    const sizes = new Map([
      ["packages/driver/test/Connection.integration.test.ts", 2_000],
      [longestSearch, 4_000],
      ["packages/engine/test/FetcherDocuments.integration.test.ts", 20_000],
      ["packages/engine/test/Searcher.integration.test.ts", 30_000]
    ])
    const project = { name: "integration", config: { sequence: { groupOrder: 4 }, isolate: true } }
    // What Vitest's own sequencer reads of its context and of each file.
    const context = {
      config: { root },
      cache: {
        getFileTestResults: () => undefined,
        getFileStats: (key: string) => {
          const size = sizes.get(key.slice(`${project.name}:`.length))
          return size === undefined ? undefined : { size }
        }
      }
    }
    const files = [...sizes.keys()].map((path) => ({ project, ...file(path) }))
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in for the parts of Vitest's context and files its sequencer reads.
    const sequencer = new Sequencer(context as unknown as Vitest)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion, unicorn/no-array-sort -- the same stand-in; the sequencer returns a sorted copy.
    const sorted = await sequencer.sort(files as unknown as Array<TestSpecification>)
    assert.deepStrictEqual(sorted.map((sortedFile) => sortedFile.moduleId.slice(root.length + 1)), [
      longestSearch,
      "packages/engine/test/Searcher.integration.test.ts",
      "packages/engine/test/FetcherDocuments.integration.test.ts",
      "packages/driver/test/Connection.integration.test.ts"
    ])
  })

  it("gives the unit project at most 32 files at once in a run on 96 threads, and Vitest's default in watch mode", () => {
    assert.strictEqual(unitFilesAtOnce(96, ["run", "--project", "unit", "--project", "ratios"]), 32)
    assert.strictEqual(unitFilesAtOnce(16, ["run", "--project", "unit"]), 15)
    assert.isUndefined(unitFilesAtOnce(16, ["--project", "unit", "--project", "ratios", "-t", "run"]))
    assert.isUndefined(unitFilesAtOnce(16, ["run", "--project", "unit", "--project", "ratios", "--watch"]))
  })

  it("gives the parity project one file a thread, but at most twelve", () => {
    assert.deepStrictEqual(parityFiles(2), [2])
    assert.deepStrictEqual(parityFiles(8), [8])
    assert.deepStrictEqual(parityFiles(96), [12])
    assert.strictEqual(parityFilesAtOnce(1), 1)
    assert.strictEqual(parityFilesAtOnce(0), 1)
  })

  it("asks the build whether it applies Personas before the parity and Persona projects, and before no other", () => {
    const projects =
      configFor(16, ["run"]).test?.projects?.flatMap((project) =>
        typeof project === "object" && "test" in project && project.test !== undefined ? [project.test] : []
      ) ?? []
    const asking = projects.filter((project) => project.globalSetup !== undefined)
    assert.sameMembers(asking.map((project) => project.name), ["parity", "persona"])
    for (const project of asking) assert.deepStrictEqual(project.globalSetup, ["tests/NoPersonaSetup.ts"])
  })
})
