// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What the license boundary reads, in one place for its two checks: the
 * license boundary's test, which holds each MIT package's source, and
 * `lint/PackedBoundary.ts`, which holds each one as packed for a registry.
 * So that the two cannot come to read the boundary differently with neither
 * failing, each reads through this module the licenses an MIT package may
 * depend on, the workspace's packages and what is installed for them, the
 * texts an MIT package may hold beside its code, the lint configuration's
 * override for each MIT package's folder, a rule's name as oxlint matches
 * it, and oxlint itself, with the files it lints.
 *
 * @module
 */
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { parse } from "yaml"
import { dependencyFields } from "./Plugin.ts"

const root = join(import.meta.dirname, "..")

/**
 * The texts an MIT package may hold beside its code and its manifests, by
 * their names: its license, its notice, its readme and its changelog, the
 * last of which the release tooling writes into each package's folder. The
 * source may hold each, and so may the packed package at its root.
 */
export const packageTexts: ReadonlyArray<string> = ["LICENSE", "NOTICE", "README.md", "CHANGELOG.md"]

/** The repository's lint configuration, parsed. */
export const lintConfiguration = (): unknown => JSON.parse(readFileSync(join(root, ".oxlintrc.json"), "utf8"))

/**
 * The override of the lint configuration `configuration` that holds the MIT
 * package in `folder`, from the workspace's root, to the boundary: the first
 * whose `files` name the package's files, `<folder>/**`, and that sets
 * `xrio/declared-imports`, the boundary's own rule. Both checks take this
 * one: the license boundary's test holds it to set every rule of the
 * boundary, and the check of the packed files runs its rules. It is the
 * configuration's own object, so that a change made to it is made to the
 * configuration.
 */
export const mitOverride = (configuration: unknown, folder: string): Record<string, unknown> | undefined => {
  const overrides: unknown = typeof configuration === "object" && configuration !== null &&
      "overrides" in configuration
    ? configuration.overrides
    : []
  return (Array.isArray(overrides) ? overrides : []).find((override: unknown): override is Record<
    string,
    unknown
  > => {
    if (typeof override !== "object" || override === null || !("rules" in override) || !("files" in override)) {
      return false
    }
    const { files, rules }: { readonly files: unknown; readonly rules: unknown } = override
    return Array.isArray(files) && files.includes(`${folder}/**`) && typeof rules === "object" && rules !== null &&
      "xrio/declared-imports" in rules
  })
}

/** A rule's name after its plugin's prefix, as oxlint matches a rule's name: `eslint/no-eval` is `no-eval`. */
export const bareName = (rule: string): string => rule.slice(rule.lastIndexOf("/") + 1)

/** The workspace's oxlint, which both checks run. */
export const oxlintExecutable = join(root, "node_modules", ".bin", "oxlint")

/**
 * The files oxlint lints, run from `folder` with `options`: oxlint's own
 * list, after every ignore file and pattern it follows, each read as oxlint
 * reads it, so that no check keeps a reading of its own to hold in step.
 */
export const lintedByOxlint = (folder: string, options: ReadonlyArray<string>): ReadonlySet<string> =>
  new Set(
    execFileSync(oxlintExecutable, ["--debug=files", ...options], {
      cwd: folder,
      encoding: "utf8"
    }).split(/\r?\n/u).filter((line) => line !== "")
  )

/**
 * The licenses an MIT package's dependencies from outside the workspace may
 * have: each lets any program embed it. A license is added here only as a
 * decision, in a reviewed change. A dependency of the workspace's own must
 * be MIT, as the contract and the SDKs are, so that no other license enters
 * them by a package of ours.
 */
const allowedLicenses: ReadonlySet<string> = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC"
])

/** A package's manifest, as far as the checks read it. */
export interface Manifest {
  readonly name?: string
  readonly license?: string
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

/** The workspace's packages, by their folder: every folder `pnpm-workspace.yaml`'s `packages` names that holds one. */
export const workspace = (): ReadonlyArray<{ readonly directory: string; readonly manifest: Manifest }> => {
  const read: unknown = parse(readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"))
  const listed: unknown = typeof read === "object" && read !== null && "packages" in read ? read.packages : []
  const packages = Array.isArray(listed) ? listed.filter((glob): glob is string => typeof glob === "string") : []
  return packages.flatMap((glob) => {
    const folders = glob.endsWith("/*")
      ? readdirSync(join(root, glob.slice(0, -2))).map((name) => join(root, glob.slice(0, -2), name))
      : [join(root, glob)]
    return folders.filter((folder) => existsSync(join(folder, "package.json"))).map((directory) => ({
      directory,
      manifest: readManifest(directory)
    }))
  })
}

/** The manifest of the dependency `name` of the package in `directory`, as installed for it, if it is. */
export const installedManifest = (directory: string, name: string): Manifest | undefined => {
  const installed = join(directory, "node_modules", name)
  return existsSync(installed) ? readManifest(realpathSync(installed)) : undefined
}

/** The license the dependency `name` of the package in `directory` declares, as installed for it. */
export const installedLicense = (directory: string, name: string): string | undefined =>
  installedManifest(directory, name)?.license

/**
 * Each dependency `manifest` declares whose license, as `licenseOf` reads it,
 * is not one it may have, with that license, or none when it declares none:
 * MIT for one of the workspace's own (`isOurs`), and one on the list for any
 * other.
 */
export const offTheList = (
  manifest: Manifest,
  licenseOf: (name: string) => string | undefined,
  isOurs: (name: string) => boolean
): ReadonlyArray<{ readonly field: string; readonly name: string; readonly license: string }> =>
  dependencyFields.flatMap((field) => {
    const declared = manifest[field]
    if (typeof declared !== "object" || declared === null) return []
    return Object.keys(declared).flatMap((name) => {
      const license = licenseOf(name)
      const taken = license !== undefined && (isOurs(name) ? license === "MIT" : allowedLicenses.has(license))
      return taken ? [] : [{ field, name, license: license ?? "none" }]
    })
  })
