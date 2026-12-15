// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import {
  namesOn,
  newestPython,
  packedNameProblem,
  projectTable,
  pythonProject,
  unpublishedScope
} from "../infra/packages/Published.ts"
import { root, workspace, type WorkspacePackage } from "../infra/packages/Workspace.ts"

const npmNames = namesOn("npm")
const pypiNames = namesOn("pypi")

/**
 * The workspace's packages that are released, by their folders: each under
 * apps/ and packages/, published or not. `tests` is the workspace's folder
 * of tests, which is never released, and so has no version of Xrio's.
 */
const released = (): ReadonlyArray<WorkspacePackage> =>
  workspace().filter(({ folder }) => /^(apps|packages)\//u.test(folder))

/**
 * Whether the package name `pattern` of Changesets' configuration names the
 * package `name`: by the name itself, or by a scope's `/*`, the two forms
 * the configuration writes.
 */
const namedBy = (pattern: string, name: string): boolean =>
  pattern.endsWith("/*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern

describe("the packages' names", () => {
  it("are, for each package that is published, the name the list gives for its folder", () => {
    const names = Object.fromEntries(workspace().map(({ folder, manifest }) => [folder, manifest.name]))
    assert.deepStrictEqual(
      Object.fromEntries(Object.keys(npmNames).map((folder) => [folder, names[folder]])),
      npmNames
    )
    assert.deepStrictEqual(
      Object.fromEntries(Object.keys(pypiNames).map((folder) => [folder, pythonProject(folder).name])),
      pypiNames
    )
  })

  it("leave each package published on npm publishable, its manifest not private", () => {
    const published = workspace().filter(({ folder }) => npmNames[folder] !== undefined)
    assert.sameMembers(published.map(({ folder }) => folder), Object.keys(npmNames))
    assert.deepStrictEqual(
      published.filter(({ manifest }) => manifest.private === true).map(({ folder }) => folder),
      []
    )
  })

  it("leave every other package private, those under apps/ and packages/ in the scope that is ours", () => {
    const others = workspace().filter(({ folder }) => npmNames[folder] === undefined)
    // The Engine, the driver and the content package at least, so that an empty list does not pass.
    assert.includeMembers(others.map(({ folder }) => folder), [
      "packages/content",
      "packages/driver",
      "packages/engine"
    ])
    assert.deepStrictEqual(others.filter(({ manifest }) => manifest.private !== true).map(({ folder }) => folder), [])
    assert.deepStrictEqual(
      released()
        .filter(({ folder }) => npmNames[folder] === undefined)
        .filter(({ manifest }) => !manifest.name?.startsWith(`${unpublishedScope}/`))
        .map(({ folder }) => folder),
      []
    )
  })

  it("hold a packed file to the list, by any name it gives for npm or by its folder's", () => {
    assert.isUndefined(packedNameProblem("xrio-ai", "apps/xrio"))
    assert.isUndefined(packedNameProblem("xrio-sdk"))
    assert.strictEqual(
      packedNameProblem("xrio"),
      "the package is named xrio, which is not a name it may be published under: xrio-ai, xrio-contract, xrio-sdk"
    )
    assert.strictEqual(
      packedNameProblem(undefined),
      "the package is named nothing, which is not a name it may be published under: xrio-ai, xrio-contract, xrio-sdk"
    )
    assert.strictEqual(
      packedNameProblem("xrio-sdk", "packages/contract"),
      "the package of packages/contract is named xrio-sdk, not xrio-contract"
    )
    assert.strictEqual(
      packedNameProblem("xrio-sdk", "packages/engine"),
      "packages/engine is not a folder of a package that is published"
    )
  })
})

describe("npm Trusted Publishing", () => {
  it("names the publishing repository in each npm package's manifest", () => {
    const repositories = Object.fromEntries(
      workspace()
        .filter(({ folder }) => npmNames[folder] !== undefined)
        .map(({ folder, manifest }) => [folder, manifest.repository])
    )
    for (const folder of Object.keys(npmNames)) {
      assert.deepEqual(repositories[folder], { type: "git", url: "git+https://github.com/xrio-ai/xrio.git" }, folder)
    }
  })
})

describe("the packages' versions", () => {
  // One version for every package, released together: each released workspace package's, and the Python SDK's.
  it("are one version, the same in every released workspace package and the Python SDK", () => {
    const versions = [
      ...released().map(({ folder, manifest }) => [folder, manifest.version] as const),
      ...Object.keys(pypiNames).map((folder) => [folder, pythonProject(folder).version] as const)
    ]
    assert.includeMembers(versions.map(([folder]) => folder), [...Object.keys(npmNames), ...Object.keys(pypiNames)])
    const [, first] = versions[0] ?? []
    assert.isString(first)
    assert.deepStrictEqual(versions, versions.map(([folder]) => [folder, first] as const))
  })

  // One fixed group of Changesets' configuration names every released package, and each name in a group is a package's.
  it("move together as Changesets versions them", () => {
    const { fixed }: { readonly fixed: ReadonlyArray<ReadonlyArray<string>> } = JSON.parse(
      readFileSync(join(root, ".changeset", "config.json"), "utf8")
    )
    const names = released().map(({ manifest }) => manifest.name ?? "")
    assert.includeMembers(names, Object.values(npmNames))
    // Changesets drops a pattern that names no package with a warning alone, so a name left behind would pass it.
    const workspaceNames = workspace().map(({ manifest }) => manifest.name ?? "")
    assert.deepStrictEqual(
      fixed.flat().filter((pattern) => !workspaceNames.some((name) => namedBy(pattern, name))),
      []
    )
    assert.isTrue(
      fixed.some((group) => names.every((name) => group.some((pattern) => namedBy(pattern, name)))),
      `no fixed group of .changeset/config.json names every released package: ${names.join(", ")}`
    )
  })

  it("are read from a pyproject.toml's [project] table, as Python reads TOML", () => {
    // The newest Python the runner's image installs, which has tomllib, as each from 3.11 on does.
    assert.match(newestPython(), /^3\.(1[1-9]|[2-9]\d)$/u)
    const text = [
      "[build-system]",
      "version = \"9.9.9\"",
      "",
      "[project]",
      "name = \"xrio\"",
      "description = \"\"\"",
      "version = \"0.0.0\"",
      "\"\"\"",
      "version = \"0.1.0\" # one version for every package",
      "",
      "[tool.x]",
      "name = \"y\"",
      ""
    ].join("\n")
    assert.deepStrictEqual(projectTable(text), { name: "xrio", description: "version = \"0.0.0\"\n", version: "0.1.0" })
    assert.deepStrictEqual(projectTable("[tool.x]\nversion = \"1\"\n"), {})
  })
})
