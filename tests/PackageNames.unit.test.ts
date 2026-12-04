// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { assert, describe, it } from "vitest"
import { parse } from "yaml"
import { npmNames, packedNameProblem, pypiNames, unpublishedScope } from "./PackageNames.ts"

/** The workspace's root, above this file's folder. */
const root = new URL("../", import.meta.url)

/** A workspace package's manifest, in the fields this file reads. */
interface Manifest {
  readonly name?: string
  readonly version?: string
  readonly private?: boolean
}

/** The workspace's packages, each by its folder from the root, as pnpm finds them, with its manifest. */
const workspace = (): ReadonlyArray<readonly [string, Manifest]> => {
  const { packages }: { readonly packages: ReadonlyArray<string> } = parse(
    readFileSync(new URL("pnpm-workspace.yaml", root), "utf8")
  )
  const folders = packages.flatMap((pattern) =>
    pattern.endsWith("/*")
      ? readdirSync(new URL(`${pattern.slice(0, -2)}/`, root), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${pattern.slice(0, -2)}/${entry.name}`)
      : [pattern]
  )
  return folders
    .filter((folder) => existsSync(new URL(`${folder}/package.json`, root)))
    .map((folder) => [folder, JSON.parse(readFileSync(new URL(`${folder}/package.json`, root), "utf8"))] as const)
}

/**
 * The value of `key` in the `[project]` table of the pyproject.toml at
 * `text`, written as `key = "value"` on a line of its own, as the Python
 * SDK's is: enough for its name and version, which are plain strings.
 */
const projectField = (text: string, key: string): string | undefined => {
  const table = text.split(/^\[/mu).find((part) => part.startsWith("project]"))
  return table?.match(new RegExp(`^${key} = "([^"]*)"$`, "mu"))?.[1]
}

/** The Python SDK's pyproject.toml, by its folder. */
const pyproject = (folder: string): string => readFileSync(new URL(`${folder}/pyproject.toml`, root), "utf8")

describe("the packages' names", () => {
  it("are, for each package that is published, the name the list gives for its folder", () => {
    const names = Object.fromEntries(workspace().map(([folder, manifest]) => [folder, manifest.name]))
    assert.deepStrictEqual(
      Object.fromEntries(Object.keys(npmNames).map((folder) => [folder, names[folder]])),
      npmNames
    )
    assert.deepStrictEqual(
      Object.fromEntries(Object.keys(pypiNames).map((folder) => [folder, projectField(pyproject(folder), "name")])),
      pypiNames
    )
  })

  it("leave every other package private, those under apps/ and packages/ in the scope that is ours", () => {
    const others = workspace().filter(([folder]) => npmNames[folder] === undefined)
    // The Engine, the driver and the content package at least, so that an empty list does not pass.
    assert.includeMembers(others.map(([folder]) => folder), ["packages/content", "packages/driver", "packages/engine"])
    assert.deepStrictEqual(others.filter(([, manifest]) => manifest.private !== true).map(([folder]) => folder), [])
    assert.deepStrictEqual(
      others
        .filter(([folder]) => /^(apps|packages)\//u.test(folder))
        .filter(([, manifest]) => !manifest.name?.startsWith(`${unpublishedScope}/`))
        .map(([folder]) => folder),
      []
    )
  })

  it("hold a packed file to the list, by any name it gives for npm or by its folder's", () => {
    assert.isUndefined(packedNameProblem("xrio-dev", "apps/xrio"))
    assert.isUndefined(packedNameProblem("xrio-sdk"))
    assert.strictEqual(
      packedNameProblem("xrio"),
      "the package is named xrio, which is not a name it may be published under: xrio-dev, xrio-contract, xrio-sdk"
    )
    assert.strictEqual(
      packedNameProblem(undefined),
      "the package is named nothing, which is not a name it may be published under: xrio-dev, xrio-contract, xrio-sdk"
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

describe("the packages' versions", () => {
  // One version for every package, released together: each workspace package's, and the Python SDK's.
  it("are one version, the same in every workspace package and the Python SDK", () => {
    const versions = [
      ...workspace().map(([folder, manifest]) => [folder, manifest.version] as const),
      ...Object.keys(pypiNames).map((folder) => [folder, projectField(pyproject(folder), "version")] as const)
    ]
    assert.includeMembers(versions.map(([folder]) => folder), [...Object.keys(npmNames), ...Object.keys(pypiNames)])
    const [, first] = versions[0] ?? []
    assert.isString(first)
    assert.deepStrictEqual(versions, versions.map(([folder]) => [folder, first] as const))
  })

  it("are read from a pyproject.toml's [project] table and no other", () => {
    const text =
      `[build-system]\nversion = "9.9.9"\n\n[project]\nname = "xrio"\nversion = "0.1.0"\n\n[tool.x]\nname = "y"\n`
    assert.strictEqual(projectField(text, "version"), "0.1.0")
    assert.strictEqual(projectField(text, "name"), "xrio")
    assert.isUndefined(projectField("[tool.x]\nversion = \"1\"\n", "version"))
  })
})
