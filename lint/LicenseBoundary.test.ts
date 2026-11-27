// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The license boundary: an MIT package, the contract and the SDKs, must not
 * import copyleft code, so that any program may embed it. What a package can
 * import is what it declares: the compiler resolves each import against the
 * package's own dependencies, so a workspace package it does not declare does
 * not resolve and `pnpm typecheck` fails, and its `rootDir` refuses a
 * relative import out of the package. So this test holds what each MIT
 * package declares to licenses on a short list, and holds every MIT package
 * to the lint rules that refuse the loads the compiler does not resolve: a
 * CommonJS `require`, `node:module`, whose `createRequire` makes a loader of
 * any name, and `process.getBuiltinModule`, which reaches it too.
 *
 * @module
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { parse } from "yaml"

const root = join(import.meta.dirname, "..")

/**
 * The licenses an MIT package's dependencies from outside the workspace may
 * have: each lets any program embed it. A license is added here only as a
 * decision, in a reviewed change. A dependency of the workspace's own must
 * be MIT, as the contract and the SDKs are, so that no other license enters
 * them by a package of ours.
 */
const allowed: ReadonlySet<string> = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC"])

/** The fields of a manifest that name what a package may import. */
const dependencyFields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const

/** A package's manifest, as far as the test reads it. */
interface Manifest {
  readonly name?: string
  readonly license?: string
  readonly [field: string]: unknown
}

const readManifest = (directory: string): Manifest => JSON.parse(readFileSync(join(directory, "package.json"), "utf8"))

/** The workspace's packages, by their folder: every folder `pnpm-workspace.yaml`'s `packages` names that holds one. */
const workspace = (): ReadonlyArray<{ readonly directory: string; readonly manifest: Manifest }> => {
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

/** The license the dependency `name` of the package in `directory` declares, as installed for it. */
const installedLicense = (directory: string, name: string): string | undefined => {
  const installed = join(directory, "node_modules", name)
  return existsSync(installed) ? readManifest(realpathSync(installed)).license : undefined
}

/**
 * Each dependency `manifest` declares whose license, as `licenseOf` reads it,
 * is not one it may have, with that license, or none when it declares none:
 * MIT for one of the workspace's own (`isOurs`), and one on the list for any
 * other.
 */
const offTheList = (
  manifest: Manifest,
  licenseOf: (name: string) => string | undefined,
  isOurs: (name: string) => boolean
) =>
  dependencyFields.flatMap((field) => {
    const declared = manifest[field]
    if (typeof declared !== "object" || declared === null) return []
    return Object.keys(declared).flatMap((name) => {
      const license = licenseOf(name)
      const taken = license !== undefined && (isOurs(name) ? license === "MIT" : allowed.has(license))
      return taken ? [] : [{ field, name, license: license ?? "none" }]
    })
  })

const mitPackages = () => workspace().filter(({ manifest }) => manifest.license === "MIT")

describe("The license boundary", () => {
  it("holds each MIT package's declared dependencies to licenses that let any program embed it", () => {
    const mit = mitPackages()
    assert.includeMembers(mit.map(({ manifest }) => manifest.name), ["@xrio/contract", "@xrio/sdk"])
    const ours = new Set(workspace().map(({ manifest }) => manifest.name))
    for (const { directory, manifest } of mit) {
      assert.deepStrictEqual(
        offTheList(manifest, (name) => installedLicense(directory, name), (name) => ours.has(name)),
        [],
        manifest.name
      )
    }
  })

  it("refuses a dependency of a copyleft license or of none, and one of ours that is not MIT", () => {
    const licenses = new Map([
      ["@xrio/engine", "AGPL-3.0-only"],
      ["@xrio/apache", "Apache-2.0"],
      ["permissive", "Apache-2.0"]
    ])
    const manifest = {
      dependencies: { "@xrio/engine": "workspace:*", "@xrio/apache": "workspace:*", permissive: "1.0.0" },
      devDependencies: { unknown: "1.0.0" }
    }
    assert.deepStrictEqual(offTheList(manifest, (name) => licenses.get(name), (name) => name.startsWith("@xrio/")), [
      { field: "dependencies", name: "@xrio/engine", license: "AGPL-3.0-only" },
      { field: "dependencies", name: "@xrio/apache", license: "Apache-2.0" },
      { field: "devDependencies", name: "unknown", license: "none" }
    ])
  })

  it("lints every MIT package's files with the rules that refuse a CommonJS load, node:module and getBuiltinModule", () => {
    const config: unknown = JSON.parse(readFileSync(join(root, ".oxlintrc.json"), "utf8"))
    const overrides: unknown = typeof config === "object" && config !== null && "overrides" in config
      ? config.overrides
      : []
    // Each override's files and its rules, as JSON text, which the checks below read.
    const covering = (Array.isArray(overrides) ? overrides : []).flatMap((override: unknown) => {
      if (typeof override !== "object" || override === null || !("files" in override) || !("rules" in override)) {
        return []
      }
      const rules = JSON.stringify(override.rules)
      const refuses = rules.includes(`"import/no-commonjs":["error",{"allowConditionalRequire":false}]`)
        && rules.includes(`"node:module"`) && rules.includes(`"name":"module"`)
        && rules.includes(`"property":"getBuiltinModule"`)
      return refuses && Array.isArray(override.files) ? [override.files] : []
    })
    for (const { directory, manifest } of mitPackages()) {
      const files = `${directory.slice(root.length + 1)}/**`
      assert.isTrue(covering.some((covered) => covered.includes(files)), `${manifest.name}: ${files}`)
    }
  })
})
