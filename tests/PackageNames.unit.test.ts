// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process"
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

/** The `[project]` table of a pyproject.toml, in the fields this file reads. */
interface Project {
  readonly name?: string
  readonly version?: string
  readonly description?: string
}

/**
 * The newest Python the CI runner's image installs, as `<major>.<minor>`,
 * from the versions its `PYTHON_VERSIONS` names, which the Python SDK's
 * tests run on too.
 */
const newestPython = (): string => {
  const dockerfile = readFileSync(new URL("infra/ci-runner/Dockerfile", root), "utf8")
  const pinned = dockerfile.match(/^ARG PYTHON_VERSIONS="([^"]*)"$/mu)?.[1]
  if (pinned === undefined) throw new Error("infra/ci-runner/Dockerfile names no PYTHON_VERSIONS")
  const [newest] = pinned
    .split(" ")
    .map((version) => version.split(".").slice(0, 2).map(Number))
    .toSorted(([major = 0, minor = 0], [otherMajor = 0, otherMinor = 0]) => otherMajor - major || otherMinor - minor)
  if (newest === undefined) throw new Error("infra/ci-runner/Dockerfile's PYTHON_VERSIONS names no version")
  return newest.join(".")
}

/** The program `projectTable` runs: the `[project]` table of the TOML on its standard input, as JSON. */
const readProject = "import json, sys, tomllib; print(json.dumps(tomllib.loads(sys.stdin.read()).get('project', {})))"

/**
 * The `[project]` table of the pyproject.toml whose text is `text`, as
 * Python's own TOML reader, `tomllib`, reads it, so that it is read as pip
 * and the build read it; an empty table when it has none. The Python is the
 * one `newestPython` names, which uv finds, as the Python SDK's checks and
 * tests ask uv for a Python they name, and which it never downloads, as on
 * the CI runner;
 * no `python3` on PATH is read. Without uv on PATH, it fails, saying so.
 */
const projectTable = (text: string): Project => {
  const python = newestPython()
  const run = ["run", "--no-project", "--no-python-downloads", "--python", python, "--", "python", "-I", "-c"]
  try {
    return JSON.parse(execFileSync("uv", [...run, readProject], { input: text, encoding: "utf8" }))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(
        `these tests read pyproject.toml with Python ${python}'s tomllib, run by uv, which is not on PATH`,
        { cause: error }
      )
    }
    throw error
  }
}

/** The `[project]` table of the pyproject.toml in `folder`. */
const project = (folder: string): Project =>
  projectTable(readFileSync(new URL(`${folder}/pyproject.toml`, root), "utf8"))

/**
 * The workspace's packages that are released, by their folders: each under
 * apps/ and packages/, published or not. `tests` is the workspace's folder
 * of tests, which is never released, and so has no version of Xrio's.
 */
const released = (): ReadonlyArray<readonly [string, Manifest]> =>
  workspace().filter(([folder]) => /^(apps|packages)\//u.test(folder))

/**
 * Whether the package name `pattern` of Changesets' configuration names the
 * package `name`: by the name itself, or by a scope's `/*`, the two forms
 * the configuration writes.
 */
const namedBy = (pattern: string, name: string): boolean =>
  pattern.endsWith("/*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern

describe("the packages' names", () => {
  it("are, for each package that is published, the name the list gives for its folder", () => {
    const names = Object.fromEntries(workspace().map(([folder, manifest]) => [folder, manifest.name]))
    assert.deepStrictEqual(
      Object.fromEntries(Object.keys(npmNames).map((folder) => [folder, names[folder]])),
      npmNames
    )
    assert.deepStrictEqual(
      Object.fromEntries(Object.keys(pypiNames).map((folder) => [folder, project(folder).name])),
      pypiNames
    )
  })

  it("leave every other package private, those under apps/ and packages/ in the scope that is ours", () => {
    const others = workspace().filter(([folder]) => npmNames[folder] === undefined)
    // The Engine, the driver and the content package at least, so that an empty list does not pass.
    assert.includeMembers(others.map(([folder]) => folder), ["packages/content", "packages/driver", "packages/engine"])
    assert.deepStrictEqual(others.filter(([, manifest]) => manifest.private !== true).map(([folder]) => folder), [])
    assert.deepStrictEqual(
      released()
        .filter(([folder]) => npmNames[folder] === undefined)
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
  // One version for every package, released together: each released workspace package's, and the Python SDK's.
  it("are one version, the same in every released workspace package and the Python SDK", () => {
    const versions = [
      ...released().map(([folder, manifest]) => [folder, manifest.version] as const),
      ...Object.keys(pypiNames).map((folder) => [folder, project(folder).version] as const)
    ]
    assert.includeMembers(versions.map(([folder]) => folder), [...Object.keys(npmNames), ...Object.keys(pypiNames)])
    const [, first] = versions[0] ?? []
    assert.isString(first)
    assert.deepStrictEqual(versions, versions.map(([folder]) => [folder, first] as const))
  })

  // One fixed group of Changesets' configuration names every released package, and each name in a group is a package's.
  it("move together as Changesets versions them", () => {
    const { fixed }: { readonly fixed: ReadonlyArray<ReadonlyArray<string>> } = JSON.parse(
      readFileSync(new URL(".changeset/config.json", root), "utf8")
    )
    const names = released().map(([, manifest]) => manifest.name ?? "")
    assert.includeMembers(names, Object.values(npmNames))
    // Changesets drops a pattern that names no package with a warning alone, so a name left behind would pass it.
    const workspaceNames = workspace().map(([, manifest]) => manifest.name ?? "")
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
