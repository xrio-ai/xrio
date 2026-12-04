// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The third-party notices of a bundled package: the license text and notice
 * of every package whose code the bundle holds under a license other than
 * the bundle's own, written into one file at the package's root,
 * `THIRD_PARTY_NOTICES.txt`, which is packed with it. It is written for the
 * `xrio` package's build, to be called after the bundler has written its
 * files and before the package is packed.
 */
import { Effect, FileSystem, Path, Schema } from "effect"
import semver from "semver"
import { parse as parseYaml } from "yaml"

/** The file this module writes, at the root of the package it is given. */
export const noticesFileName = "THIRD_PARTY_NOTICES.txt"

/**
 * The licenses a bundled package may declare, each by its SPDX identifier:
 * the permissive licenses most npm packages carry, MIT, ISC, the two BSD
 * licenses and Apache-2.0; and CC0-1.0, a dedication to the public domain,
 * which `@photostructure/tz-lookup`, the Engine's lookup of a location's
 * timezone, declares. A package declaring any other expression fails, a
 * choice of two listed ones such as `MIT OR Apache-2.0` included, until the
 * license is added here with the reason it is.
 */
const allowedLicenses: ReadonlySet<string> = new Set([
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "CC0-1.0"
])

/** A bundled package declares a license that is not on the list of those a bundled package may have. */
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

/** The workspace's patches: each key of `patchedDependencies`, with its patch file's path from the workspace's root. */
const WorkspaceSettings = Schema.Struct({
  patchedDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
})
const decodeWorkspaceSettings = Schema.decodeUnknownEffect(WorkspaceSettings)

/** One bundled package, as its notice names it. */
interface BundledPackage {
  readonly name: string
  readonly version: string
  readonly license: string
  /** Its license and notice files, each by its path from the package's root, with its text as the package ships it. */
  readonly files: ReadonlyArray<readonly [path: string, text: string]>
  /** The workspace's patch that changes it, by its path from the workspace's root. */
  readonly patch: string | undefined
}

/**
 * The folder of the package a module of the bundle comes from: the one under
 * the last `node_modules` folder in its path, scoped or not, since pnpm keeps
 * each package at `node_modules/.pnpm/<name>@<version>/node_modules/<name>`,
 * and npm at `node_modules/<name>`, with a dependency it cannot place at the
 * top under its dependent's own `node_modules`. Nothing for a path with no
 * `node_modules` folder, or with no file inside the package it names.
 */
export const packageFolderOf = (moduleId: string): string | undefined => {
  const parts = moduleId.split(/[\\/]/)
  const at = parts.lastIndexOf("node_modules")
  if (at === -1) return undefined
  const nameParts = parts[at + 1]?.startsWith("@") ? 2 : 1
  const inside = parts.slice(at + 1 + nameParts)
  if (parts.slice(at + 1, at + 1 + nameParts).some((part) => part === "") || inside.length === 0) return undefined
  // The folder's own text, separators as written: its parts and one separator after each but the last.
  const length = parts.slice(0, at + 1 + nameParts).reduce((total, part) => total + part.length + 1, -1)
  return moduleId.slice(0, length)
}

/**
 * What a key of `patchedDependencies` selects, read as pnpm reads it: a name
 * and an exact version; a name and a range of versions; or a name alone, or
 * with the range `*`, for every version. The version is after the key's last
 * `@` that does not start it, as a scope's does. Nothing for a version that is
 * neither, which pnpm refuses.
 */
export const patchSelectorOf = (
  key: string
): { readonly name: string; readonly versions: "exact" | "range" | "all"; readonly version: string } | undefined => {
  const at = key.lastIndexOf("@")
  if (at <= 0) return { name: key, versions: "all", version: "*" }
  const name = key.slice(0, at)
  const version = key.slice(at + 1)
  if (semver.valid(version) === version) return { name, versions: "exact", version }
  if (version.trim() === "*") return { name, versions: "all", version }
  return semver.validRange(version) === null ? undefined : { name, versions: "range", version }
}

/** A package's license files, by the names they are given by convention, `LICENSE-MIT` among them. */
const isLicenseFile = (fileName: string): boolean => /^(?:licen[cs]e|copying)/i.test(fileName)

/** Code and data, which a name such as `license.js` or `notices.json` is, not a text to pass on. */
const isCode = (fileName: string): boolean => /\.(?:[cm]?[jt]sx?|json|map)$/i.test(fileName)

/**
 * A license file, or a notice file, whose name holds the word anywhere, so
 * that a package's own collected notices, as `THIRD_PARTY_NOTICES.txt`, are
 * passed on with it.
 */
const isLicenseOrNotice = (fileName: string): boolean =>
  !isCode(fileName) && (isLicenseFile(fileName) || /notice/i.test(fileName))

/** The folder of the workspace `folder` is in: the nearest above it, or itself, that holds `pnpm-workspace.yaml`. */
const workspaceRootOf = Effect.fn("ThirdPartyNotices.workspaceRootOf")(function*(folder: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  let candidate = path.resolve(folder)
  for (;;) {
    const settings = path.join(candidate, "pnpm-workspace.yaml")
    const found = yield* fileSystem.exists(settings).pipe(
      Effect.mapError((error) => new NoticesProblem({ message: `${settings} cannot be looked up: ${error.message}` }))
    )
    if (found) return candidate
    const parent = path.dirname(candidate)
    if (parent === candidate) {
      return yield* new NoticesProblem({
        message: `${folder} is in no pnpm workspace: no pnpm-workspace.yaml above it`
      })
    }
    candidate = parent
  }
})

/** The workspace's patches, each key of `patchedDependencies` with its patch file. */
const workspacePatches = Effect.fn("ThirdPartyNotices.workspacePatches")(function*(root: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(root, "pnpm-workspace.yaml")
  const problem = (why: string) => new NoticesProblem({ message: `${file} cannot be read: ${why}` })
  const text = yield* fileSystem.readFileString(file).pipe(Effect.mapError((error) => problem(error.message)))
  const parsed = yield* Effect.try({
    try: () => parseYaml(text) as unknown,
    catch: (error) => problem(`it is no YAML: ${error instanceof Error ? error.message : String(error)}`)
  })
  const settings = yield* decodeWorkspaceSettings(parsed ?? {}).pipe(
    Effect.mapError(() => problem("its patchedDependencies is no mapping of packages to patch files"))
  )
  return Object.entries(settings.patchedDependencies ?? {})
})

/**
 * The workspace's patch of one version of a package, chosen as pnpm chooses
 * it: the patch of that exact version, else of the one range that holds it,
 * else of every version. Two ranges that hold it fail, as pnpm refuses them.
 */
const patchOf = Effect.fn("ThirdPartyNotices.patchOf")(function*(
  patches: ReadonlyArray<readonly [key: string, file: string]>,
  name: string,
  version: string
) {
  const selected = patches.flatMap(([key, file]) => {
    const selector = patchSelectorOf(key)
    return selector?.name === name ? [{ ...selector, key, file }] : []
  })
  const exact = selected.find((selector) => selector.versions === "exact" && selector.version === version)
  if (exact !== undefined) return exact.file
  const ranges = selected.filter((selector) =>
    selector.versions === "range" && semver.satisfies(version, selector.version)
  )
  if (ranges.length > 1) {
    return yield* new NoticesProblem({
      message: `${name} ${version} is in more than one range the workspace patches: ${
        ranges.map((range) => range.key).join(", ")
      }`
    })
  }
  return ranges[0]?.file ?? selected.find((selector) => selector.versions === "all")?.file
})

/** The manifest of the package at `folder`. */
const readManifest = Effect.fn("ThirdPartyNotices.readManifest")(function*(folder: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(folder, "package.json")
  const problem = (why: string) =>
    new NoticesProblem({ message: `${file} cannot be read as a package's manifest: ${why}` })
  const text = yield* fileSystem.readFileString(file).pipe(Effect.mapError((error) => problem(error.message)))
  return yield* decodeManifest(text).pipe(Effect.mapError((error) => problem(error.message)))
})

/** The license and notice files in `folder`, each by its path from `root`, with its text. */
const licenseAndNoticeFiles = Effect.fn("ThirdPartyNotices.licenseAndNoticeFiles")(function*(
  root: string,
  folder: string
) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = yield* fileSystem.readDirectory(folder).pipe(
    Effect.mapError((error) => new NoticesProblem({ message: `${folder} cannot be listed: ${error.message}` }))
  )
  return yield* Effect.forEach(names.filter(isLicenseOrNotice).toSorted(), (fileName) => {
    const file = path.join(folder, fileName)
    return fileSystem.readFileString(file).pipe(
      Effect.map((text) => [path.relative(root, file), text] as const),
      Effect.mapError((error) => new NoticesProblem({ message: `${file} cannot be read: ${error.message}` }))
    )
  })
})

/**
 * The package at `folder`, read for its notice: its manifest, and its license
 * and notice files at its root and in each of its `folders`, the folders the
 * bundled modules are in and those between them and the root, by their paths
 * from the root, since a folder's own license covers the files under it.
 */
const readPackage = Effect.fn("ThirdPartyNotices.readPackage")(function*(
  folder: string,
  folders: ReadonlySet<string>,
  patches: ReadonlyArray<readonly [key: string, file: string]>
) {
  const path = yield* Path.Path
  const { name, version, license } = yield* readManifest(folder)
  if (license === undefined) {
    return yield* new NoticesProblem({ message: `${name} ${version} declares no license, in ${folder}` })
  }
  if (!allowedLicenses.has(license)) return yield* new LicenseNotAllowed({ packageName: name, version, license })
  const rootFiles = yield* licenseAndNoticeFiles(folder, folder)
  const licenseText = rootFiles.some(([file, text]) => isLicenseFile(file) && text.trim() !== "")
  if (!licenseText) {
    return yield* new NoticesProblem({
      message:
        `${name} ${version} ships no license file with text at its root, ${folder}, so its license cannot be passed on`
    })
  }
  const inner = [...folders].filter((inside) => inside !== "").toSorted()
  const innerFiles = yield* Effect.forEach(inner, (inside) => licenseAndNoticeFiles(folder, path.join(folder, inside)))
  const patch = yield* patchOf(patches, name, version)
  return { name, version, license, files: [...rootFiles, ...innerFiles.flat()], patch } satisfies BundledPackage
})

/** `folder` and each folder above it up to `root`, the nearest first, each by its path from `root`, `""` for `root` itself. */
const foldersFrom = (path: Path.Path, root: string, folder: string): ReadonlyArray<string> => {
  const parts = path.relative(root, folder).split(path.sep).filter((part) => part !== "")
  return parts.map((_, index) => parts.slice(0, parts.length - index).join(path.sep)).concat("")
}

/** The folder of the workspace's package that holds `module`: the nearest above it that holds `package.json`. */
const workspacePackageOf = Effect.fn("ThirdPartyNotices.workspacePackageOf")(function*(root: string, module: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  for (const inside of foldersFrom(path, root, path.dirname(module))) {
    const candidate = path.join(root, inside)
    const manifest = path.join(candidate, "package.json")
    const found = yield* fileSystem.exists(manifest).pipe(
      Effect.mapError((error) => new NoticesProblem({ message: `${manifest} cannot be looked up: ${error.message}` }))
    )
    if (found) return candidate
  }
  return yield* new NoticesProblem({ message: `the module ${module} is in no package of the workspace at ${root}` })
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
      ...bundled.files.flatMap(([file, text]) => ["", `---- ${file} ----`, "", text.trimEnd()])
    ].join("\n")
  )
  return [
    "Third-party notices",
    "",
    "This package bundles code from the packages below, each under its own",
    "license. Each is listed with the license it declares and the license and",
    "notice files it ships, at its root and in each of its folders that bundled",
    "code comes from.",
    "",
    ...notices.flatMap((notice) => [notice, ""])
  ].join("\n")
}

/**
 * Writes `THIRD_PARTY_NOTICES.txt` at the root of `packageFolder`, with the
 * notice of every package whose modules are among `modules`, the paths of
 * the modules a bundler put in the package. Each package is listed once by
 * name and version, with the license its manifest declares, its license and
 * notice files at its root and in each of its folders that a module comes
 * from, as it ships them, and the workspace's patch that changes it, if one
 * does (`patchedDependencies` in `pnpm-workspace.yaml`). Two copies of one
 * version that ship different files are each listed.
 *
 * A module under a `node_modules` folder is a dependency's. Any other is the
 * workspace's own, and its package, the nearest folder above it with a
 * `package.json`, is listed only when it declares a license other than the
 * bundled package's own, as an MIT package of the workspace does inside an
 * AGPL-3.0-only one. A module whose id starts with a NUL character is one the
 * bundler makes up, as its runtime, and no package ships. A module that is
 * none of these fails, since what it is cannot be told.
 *
 * Gives the written file's path. Nothing is written when a listed package
 * declares a license other than those allowed (`LicenseNotAllowed`), or
 * declares none, ships no license file with text at its root, or cannot be
 * read (`NoticesProblem`).
 */
export const writeThirdPartyNotices = Effect.fn("ThirdPartyNotices.write")(function*(options: {
  readonly packageFolder: string
  readonly modules: ReadonlyArray<string>
}) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* workspaceRootOf(options.packageFolder)
  const own = yield* readManifest(options.packageFolder)
  // Each package's folder, with the folders inside it that bundled modules are in.
  const packages = new Map<string, Set<string>>()
  // The workspace's packages under the bundled package's own license, which need no notice.
  const ownLicensed = new Set<string>()
  for (const moduleId of options.modules) {
    if (moduleId.startsWith("\0")) continue
    const fromRoot = path.relative(root, moduleId)
    const inWorkspace = !fromRoot.startsWith("..") && !path.isAbsolute(fromRoot)
    const dependency = path.isAbsolute(moduleId) ? packageFolderOf(moduleId) : undefined
    if (!path.isAbsolute(moduleId) || (dependency === undefined && !inWorkspace)) {
      return yield* new NoticesProblem({
        message: `the module ${moduleId} is neither in a package nor in the workspace at ${root}`
      })
    }
    const folder = dependency ?? (yield* workspacePackageOf(root, moduleId))
    if (ownLicensed.has(folder)) continue
    if (dependency === undefined && (yield* readManifest(folder)).license === own.license) {
      ownLicensed.add(folder)
      continue
    }
    const folders = packages.get(folder) ?? new Set<string>()
    for (const inside of foldersFrom(path, folder, path.dirname(moduleId))) folders.add(inside)
    packages.set(folder, folders)
  }
  const patches = yield* workspacePatches(root)
  const read = yield* Effect.forEach([...packages], ([folder, folders]) => readPackage(folder, folders, patches))
  // A package reached through two folders is listed once when the two ship the same files.
  const byNotice = new Map(read.map((bundled) => [JSON.stringify(bundled), bundled]))
  const listed = [...byNotice].toSorted(([aKey, a], [bKey, b]) =>
    a.name !== b.name
      ? a.name < b.name ? -1 : 1
      : a.version !== b.version
      ? a.version.localeCompare(b.version, "en", { numeric: true })
      : aKey < bKey
      ? -1
      : 1
  )
  const written = path.join(options.packageFolder, noticesFileName)
  yield* fileSystem.writeFileString(written, noticesText(listed.map(([, bundled]) => bundled))).pipe(
    Effect.mapError((error) => new NoticesProblem({ message: `${written} cannot be written: ${error.message}` }))
  )
  return written
})
