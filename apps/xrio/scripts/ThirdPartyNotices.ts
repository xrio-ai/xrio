// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The third-party notices of a bundled package: the license text and notice
 * of every npm package whose code the bundle holds, written into one file at
 * the package's root, `THIRD_PARTY_NOTICES.txt`, which is packed with it.
 * The `xrio` package's build calls `writeThirdPartyNotices` after the bundler
 * has written its files and before the package is packed.
 */
import { Effect, FileSystem, Path, Schema } from "effect"
import semver from "semver"
import { parse as parseYaml } from "yaml"

/** The file this module writes, at the root of the package it is given. */
export const noticesFileName = "THIRD_PARTY_NOTICES.txt"

/**
 * The licenses a bundled package may declare, each with why it may: every one
 * asks of a redistributor no more than to pass its text and notices on, which
 * the notices file does, and none restricts the AGPL-3.0-only program that
 * bundles it. A package declaring any other expression, a choice of two such
 * as `MIT OR Apache-2.0` included, fails until the license is added here with
 * its reason.
 */
const allowedLicenses: ReadonlyMap<string, string> = new Map([
  ["MIT", "permissive: its copyright notice and permission notice go with every copy"],
  ["ISC", "permissive: MIT's terms in fewer words"],
  ["BSD-2-Clause", "permissive: its notice goes with every copy, in a binary's documentation too"],
  ["BSD-3-Clause", "BSD-2-Clause's terms, and its authors' names are not used to promote the bundle"],
  ["Apache-2.0", "permissive, and compatible with the AGPL-3.0: its NOTICE file goes with every copy"],
  [
    "CC0-1.0",
    "a dedication to the public domain, with a permissive license where that is not possible, which asks nothing of a redistributor; `@photostructure/tz-lookup` declares it"
  ]
])

/** A bundled package declares a license that `allowedLicenses` does not list. */
export class LicenseNotAllowed extends Schema.TaggedError<LicenseNotAllowed>()("LicenseNotAllowed", {
  packageName: Schema.String,
  version: Schema.String,
  license: Schema.String
}) {
  override get message(): string {
    return `${this.packageName} ${this.version} declares the license ${this.license}, which is not one a bundled package may have`
  }
}

/** The notices cannot be written: what was read, and why it cannot be used. */
export class NoticesProblem extends Schema.TaggedError<NoticesProblem>()("NoticesProblem", {
  message: Schema.String
}) {}

/** A package's manifest, as far as its notice reads it. */
const Manifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  license: Schema.optionalKey(Schema.String)
})
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))

/**
 * The workspace's patches, by the selector pnpm reads each with: a name
 * alone, or a name and a range of versions after its last `@`.
 */
const WorkspaceSettings = Schema.Struct({
  patchedDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
})
const decodeWorkspaceSettings = Schema.decodeUnknownEffect(WorkspaceSettings)

/** One bundled package, as its notice names it. */
interface BundledPackage {
  readonly name: string
  readonly version: string
  readonly license: string
  /** Its license and notice files, by name, each with its text as the package ships it. */
  readonly files: ReadonlyArray<readonly [name: string, text: string]>
  /** The workspace's patch that changes it, by its path from the workspace's root. */
  readonly patch: string | undefined
}

/**
 * The folder of the package a module of the bundle comes from: the one under
 * the last `node_modules` in its path, scoped or not, since pnpm keeps each
 * package at `node_modules/.pnpm/<name>@<version>/node_modules/<name>`, and
 * npm at `node_modules/<name>`, with a dependency it cannot place at the top
 * under its dependent's own `node_modules`. Nothing for a module outside
 * every `node_modules`.
 */
const packageFolderOf = (moduleId: string): string | undefined =>
  /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(moduleId)?.[1]

/** A package's license and notice files, as their names are written by convention. */
const isLicenseOrNotice = (fileName: string): boolean => /^(?:licen[cs]e|copying|notice)(?:[.-].*)?$/i.test(fileName)

/** Whether `selector`, a key of the workspace's `patchedDependencies`, applies to this version of a package. */
const patchApplies = (selector: string, name: string, version: string): boolean => {
  const at = selector.lastIndexOf("@")
  if (at <= 0) return selector === name
  return selector.slice(0, at) === name && semver.satisfies(version, selector.slice(at + 1))
}

/** The folder of the workspace `folder` is in: the nearest above it, or itself, that holds `pnpm-workspace.yaml`. */
const workspaceRootOf = Effect.fn("ThirdPartyNotices.workspaceRootOf")(function*(folder: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  let candidate = path.resolve(folder)
  for (;;) {
    if (yield* fileSystem.exists(path.join(candidate, "pnpm-workspace.yaml"))) return candidate
    const parent = path.dirname(candidate)
    if (parent === candidate) {
      return yield* new NoticesProblem({
        message: `${folder} is in no pnpm workspace: no pnpm-workspace.yaml above it`
      })
    }
    candidate = parent
  }
})

/** The workspace's patches, by their selectors (`patchApplies`), each with its path from the workspace's root. */
const workspacePatches = Effect.fn("ThirdPartyNotices.workspacePatches")(function*(root: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(root, "pnpm-workspace.yaml")
  const problem = (why: string) => new NoticesProblem({ message: `${file} cannot be read: ${why}` })
  const text = yield* fileSystem.readFileString(file).pipe(Effect.mapError((error) => problem(error.message)))
  const parsed = yield* Effect.try({ try: () => parseYaml(text) as unknown, catch: () => problem("it is no YAML") })
  const settings = yield* decodeWorkspaceSettings(parsed ?? {}).pipe(
    Effect.mapError(() => problem("its patchedDependencies is no mapping of packages to patch files"))
  )
  return Object.entries(settings.patchedDependencies ?? {})
})

/** The package at `folder`, read for its notice, with the workspace's `patches` that may change it. */
const readPackage = Effect.fn("ThirdPartyNotices.readPackage")(function*(
  folder: string,
  patches: ReadonlyArray<readonly [selector: string, file: string]>
) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const manifestFile = path.join(folder, "package.json")
  const manifest = yield* fileSystem.readFileString(manifestFile).pipe(
    Effect.flatMap(decodeManifest),
    Effect.mapError(() => new NoticesProblem({ message: `${manifestFile} cannot be read as a package's manifest` }))
  )
  const { name, version, license } = manifest
  if (license === undefined) {
    return yield* new NoticesProblem({ message: `${name} ${version} declares no license, in ${manifestFile}` })
  }
  if (!allowedLicenses.has(license)) return yield* new LicenseNotAllowed({ packageName: name, version, license })
  const names = yield* fileSystem.readDirectory(folder).pipe(
    Effect.mapError((error) => new NoticesProblem({ message: `${folder} cannot be listed: ${error.message}` }))
  )
  const fileNames = names.filter(isLicenseOrNotice).toSorted()
  if (fileNames.length === 0) {
    return yield* new NoticesProblem({
      message: `${name} ${version} ships no license file in ${folder}, so its license text cannot be passed on`
    })
  }
  const files = yield* Effect.forEach(
    fileNames,
    (fileName) =>
      fileSystem.readFileString(path.join(folder, fileName)).pipe(
        Effect.map((text) => [fileName, text] as const),
        Effect.mapError((error) =>
          new NoticesProblem({ message: `${path.join(folder, fileName)} cannot be read: ${error.message}` })
        )
      )
  )
  const patch = patches.find(([selector]) => patchApplies(selector, name, version))?.[1]
  return { name, version, license, files, patch } satisfies BundledPackage
})

/** The notices file's text: a paragraph on what it holds, then each package's notice, by name and version. */
const noticesText = (packages: ReadonlyArray<BundledPackage>): string => {
  const rule = "=".repeat(80)
  const notices = packages.map((bundled) =>
    [
      rule,
      `${bundled.name} ${bundled.version}`,
      `License: ${bundled.license}`,
      ...(bundled.patch === undefined
        ? []
        : [`Modified by the patch ${bundled.patch} of the source this package is built from`]),
      ...bundled.files.flatMap(([fileName, text]) => ["", `---- ${fileName} ----`, "", text.trimEnd()])
    ].join("\n")
  )
  return [
    "Third-party notices",
    "",
    "This package bundles code from the npm packages below. Each is listed with",
    "the license it declares and its license and notice files as it ships them.",
    "",
    ...notices.flatMap((notice) => [notice, ""])
  ].join("\n")
}

/**
 * Writes `THIRD_PARTY_NOTICES.txt` at the root of `packageFolder`, with the
 * notice of every npm package that `modules`, the paths of the modules a
 * bundler put in the package, come from: each package once, by name and
 * version, with the license its manifest declares, its license and notice
 * files as it ships them, and the workspace's patch that changes it, if one
 * does (`patchedDependencies` in `pnpm-workspace.yaml`).
 *
 * A module outside every `node_modules` folder is the workspace's own, and a
 * module whose id starts with a NUL character is one the bundler makes up,
 * as its runtime, and no package ships. Any other module outside the
 * workspace fails, since what it is cannot be told.
 *
 * Gives the written file's path. Nothing is written when a package declares a license `allowedLicenses`
 * does not list (`LicenseNotAllowed`), or declares none, ships no license
 * file or cannot be read (`NoticesProblem`).
 */
export const writeThirdPartyNotices = Effect.fn("ThirdPartyNotices.write")(function*(options: {
  readonly packageFolder: string
  readonly modules: ReadonlyArray<string>
}) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* workspaceRootOf(options.packageFolder)
  const folders = new Set<string>()
  for (const moduleId of options.modules) {
    if (moduleId.startsWith("\0")) continue
    const folder = packageFolderOf(moduleId)
    if (folder !== undefined) {
      folders.add(folder)
      continue
    }
    const fromRoot = path.relative(root, moduleId)
    if (!path.isAbsolute(moduleId) || fromRoot.startsWith("..") || path.isAbsolute(fromRoot)) {
      return yield* new NoticesProblem({
        message: `the module ${moduleId} is neither in a package nor in the workspace at ${root}`
      })
    }
  }
  const patches = yield* workspacePatches(root)
  const read = yield* Effect.forEach([...folders], (folder) => readPackage(folder, patches))
  // A package reached by two paths, as pnpm and npm may both link, is listed once.
  const byKey = new Map(read.map((bundled) => [`${bundled.name}@${bundled.version}`, bundled]))
  const packages = [...byKey.values()].toSorted((a, b) =>
    a.name === b.name ? a.version.localeCompare(b.version, "en", { numeric: true }) : a.name < b.name ? -1 : 1
  )
  const written = path.join(options.packageFolder, noticesFileName)
  yield* fileSystem.writeFileString(written, noticesText(packages)).pipe(
    Effect.mapError((error) => new NoticesProblem({ message: `${written} cannot be written: ${error.message}` }))
  )
  return written
})
