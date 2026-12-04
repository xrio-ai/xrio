// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The workspace's packages and their manifests, read in one place for every
 * check that reads them: the license boundary's checks under `lint/`, the
 * tests of the packages' names, versions and Node range under `tests/`, and
 * the checks of the packed packages here. Each check that read the
 * workspace on its own could come to find other packages than pnpm does,
 * with none of them failing.
 *
 * @module
 */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parse } from "yaml"

/** The repository's root, which holds the workspace's `pnpm-workspace.yaml`. */
export const root = join(import.meta.dirname, "..", "..")

/** A package's manifest, as far as the checks read it. */
export interface Manifest {
  readonly name?: string
  readonly version?: string
  readonly license?: string
  readonly private?: boolean
  readonly engines?: { readonly node?: string }
  readonly [field: string]: unknown
}

/**
 * The text of the file at `path`, without a byte-order mark, which the
 * compiler passes over in a configuration and in a manifest, as
 * `lint/Compiler.test.ts`'s case "reads a configuration, and a package's
 * manifest, that begin with a byte-order mark" shows.
 */
export const jsonText = (path: string): string => readFileSync(path, "utf8").replace(/^\uFEFF/u, "")

/** The manifest of the package in `directory`. */
export const readManifest = (directory: string): Manifest => JSON.parse(jsonText(join(directory, "package.json")))

/**
 * A package of the workspace: its folder from the workspace's top, with
 * `/` between its parts on every system, as `apps/xrio`; its full path; and
 * its manifest.
 */
export interface WorkspacePackage {
  readonly folder: string
  readonly directory: string
  readonly manifest: Manifest
}

/**
 * The packages of the workspace at `top`, the repository's by default, as
 * pnpm finds them: each folder that the `packages` of its
 * `pnpm-workspace.yaml` names, by its path or by a folder's `/*`, and that
 * holds a manifest, in the order the file names them. A test gives the
 * folder of a workspace of its own.
 */
export const workspace = (top: string = root): ReadonlyArray<WorkspacePackage> => {
  const read: unknown = parse(readFileSync(join(top, "pnpm-workspace.yaml"), "utf8"))
  const listed: unknown = typeof read === "object" && read !== null && "packages" in read ? read.packages : []
  const patterns = Array.isArray(listed) ? listed.filter((glob): glob is string => typeof glob === "string") : []
  return patterns
    .flatMap((pattern) =>
      pattern.endsWith("/*")
        ? readdirSync(join(top, pattern.slice(0, -2))).toSorted().map((name) => `${pattern.slice(0, -2)}/${name}`)
        : [pattern]
    )
    .filter((folder) => existsSync(join(top, folder, "package.json")))
    .map((folder) => ({ folder, directory: join(top, folder), manifest: readManifest(join(top, folder)) }))
}
