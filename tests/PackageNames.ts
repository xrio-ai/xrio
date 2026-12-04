// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The names Xrio's packages are published under, each by its folder in the
 * repository, as they were reserved on npm and PyPI on 2026-12-03. The
 * command's package is `xrio-dev`, since npm refused the name `xrio`; the
 * command it installs is `xrio` all the same. `xrio-engine` and `xrio-cli` are
 * reserved too, and no package of v0.1.0 is published under them.
 *
 * Read by `PackageNames.unit.test.ts`, which holds the workspace's manifests
 * and the Python SDK's to this list, and by `infra/packages/names-check.mjs`,
 * which holds each packed file to it.
 */
export const npmNames: Readonly<Record<string, string>> = {
  "apps/xrio": "xrio-dev",
  "packages/contract": "xrio-contract",
  "packages/sdk": "xrio-sdk"
}

/** The Python SDK's name on PyPI, by its folder. */
export const pypiNames: Readonly<Record<string, string>> = {
  "sdks/python": "xrio"
}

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
  const listed = Object.values(npmNames)
  if (name === undefined || !listed.includes(name)) {
    return `the package is named ${name ?? "nothing"}, which is not a name it may be published under: ${
      listed.join(", ")
    }`
  }
  if (folder === undefined) return undefined
  const expected = npmNames[folder]
  if (expected === undefined) return `${folder} is not a folder of a package that is published`
  return name === expected ? undefined : `the package of ${folder} is named ${name}, not ${expected}`
}
