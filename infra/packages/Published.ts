// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The packages Xrio publishes, each by its folder in the repository, with the
 * registry it goes to, the name it is published under there, as the names
 * were reserved on npm and PyPI on 2026-12-03, and the license it is under,
 * one of Xrio's own two, `ownLicenses`; and the reader of a Python project's
 * manifest, `pyproject.toml`. The
 * command's package is `xrio-dev`, since npm refused the name `xrio`; the
 * command it installs is `xrio` all the same. `xrio-engine` and `xrio-cli`
 * are reserved too, and no package of v0.1.0 is published under them.
 *
 * Read by `tests/PackageNames.unit.test.ts`, which holds the workspace's
 * manifests and the Python SDK's to this list, by
 * `tests/Notices.unit.test.ts`, which holds each listed package's license
 * files, by `tests/LicenseLines.ts`, which counts Xrio's own licenses among
 * those a file may state, and by `names-check.mjs`, which holds each packed
 * file to it.
 *
 * @module
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { root } from "./Workspace.ts"

/** Xrio's own licenses: the AGPL for its code, and MIT for the contract and the SDKs, which an application imports. */
export const ownLicenses = ["AGPL-3.0-only", "MIT"] as const

/** A package Xrio publishes. */
export interface Publication {
  /** Its folder, from the repository's root. */
  readonly folder: string
  /** The registry it is published to, which also says its manifest: `package.json` for npm, `pyproject.toml` for PyPI. */
  readonly registry: "npm" | "pypi"
  /** Its name on that registry. */
  readonly name: string
  /** The license it is under, one of `ownLicenses`: the AGPL for the command's package, and MIT for the contract and the SDKs. */
  readonly license: (typeof ownLicenses)[number]
}

/** The packages Xrio publishes: the command's, the contract, and the two SDKs. */
export const published: ReadonlyArray<Publication> = [
  { folder: "apps/xrio", registry: "npm", name: "xrio-dev", license: "AGPL-3.0-only" },
  { folder: "packages/contract", registry: "npm", name: "xrio-contract", license: "MIT" },
  { folder: "packages/sdk", registry: "npm", name: "xrio-sdk", license: "MIT" },
  { folder: "sdks/python", registry: "pypi", name: "xrio", license: "MIT" }
]

/** The name each package published to `registry` is published under, by its folder. */
export const namesOn = (registry: Publication["registry"]): Readonly<Record<string, string>> =>
  Object.fromEntries(published.filter((entry) => entry.registry === registry).map(({ folder, name }) => [folder, name]))

/**
 * The npm scope of the workspace's packages that are never published: the
 * Engine, the driver and the content package. It is ours, so no name in it
 * can resolve to another's package.
 */
export const unpublishedScope = "@xrio-dev"

/**
 * What is wrong, if anything, with the name `name` of a packed file, as
 * `names-check.mjs` reads it: that it is not a name the list gives for npm,
 * or, when `folder` is given, not the one it gives for that folder.
 */
export const packedNameProblem = (name: string | undefined, folder?: string): string | undefined => {
  const names = namesOn("npm")
  const listed = Object.values(names)
  if (name === undefined || !listed.includes(name)) {
    return `the package is named ${name ?? "nothing"}, which is not a name it may be published under: ${
      listed.join(", ")
    }`
  }
  if (folder === undefined) return undefined
  const expected = names[folder]
  if (expected === undefined) return `${folder} is not a folder of a package that is published`
  return name === expected ? undefined : `the package of ${folder} is named ${name}, not ${expected}`
}

/** The `[project]` table of a pyproject.toml, in the fields the checks read. */
export interface PythonProject {
  readonly name?: string
  readonly version?: string
  readonly description?: string
  readonly license?: string
}

/**
 * The newest Python the CI runner's image installs, as `<major>.<minor>`,
 * from the versions its `PYTHON_VERSIONS` names, which the Python SDK's
 * tests run on too.
 */
export const newestPython = (): string => {
  const dockerfile = readFileSync(join(root, "infra", "ci-runner", "Dockerfile"), "utf8")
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
 * the CI runner; no `python3` on PATH is read. Without uv on PATH, it fails,
 * saying so.
 */
export const projectTable = (text: string): PythonProject => {
  const python = newestPython()
  const run = ["run", "--no-project", "--no-python-downloads", "--python", python, "--", "python", "-I", "-c"]
  try {
    return JSON.parse(execFileSync("uv", [...run, readProject], { input: text, encoding: "utf8" }))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(
        `these checks read pyproject.toml with Python ${python}'s tomllib, run by uv, which is not on PATH`,
        { cause: error }
      )
    }
    throw error
  }
}

/** The `[project]` table of the pyproject.toml in `folder`, from the repository's root. */
export const pythonProject = (folder: string): PythonProject =>
  projectTable(readFileSync(join(root, folder, "pyproject.toml"), "utf8"))
