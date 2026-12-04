// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The license boundary, held on an MIT package as packed for a registry, so
 * that what a user installs imports no copyleft code, as the source does
 * not: the license boundary's test holds each MIT package's source, and this
 * check the files its build and `pnpm pack` give, which no rule of the source
 * reads.
 *
 * It holds the packed package to three things, read from the archive itself.
 * Its entries are folders and files alone, no link of either kind, each
 * inside the archive's `package/` folder, as a registry unpacks it; and its
 * files are only its manifest and the texts its source may hold at its root,
 * and JavaScript (`.js`) and declarations (`.d.ts`) anywhere. Each
 * dependency its packed manifest declares names the version the workspace
 * installs for the package of the manifest's name, and that version's
 * license is one the source's dependencies may have. Its JavaScript and
 * declarations pass the rules of the lint configuration's override for the
 * package's folder in the workspace, the one the license boundary's test
 * holds the source to, which oxlint runs on them as on the source, with
 * `xrio/declared-imports` reading the package as packed: a path into its
 * built output is one of its own, and a development dependency, which an
 * install does not bring, counts for no import. Oxlint lints a copy in which
 * every directive word it follows, `oxlint-disable`, `oxlint-enable`,
 * `eslint-disable` and `eslint-enable` with their `-line` and `-next-line`
 * forms, is respelled at the same length wherever it stands, so that it
 * follows none and the rules report what stood under one; oxlint has no
 * option to read no directive. Oxlint is asked which files it lints, so that
 * none of the package's goes unread. A header of the archive that it cannot
 * read fails the check.
 *
 * A type that a comment of a JavaScript file names, in JSDoc, is not read as
 * an import: nothing loads it when the package is installed or runs, and a
 * compiler that reads the package reads its declarations, whose imports,
 * `import()` types among them, the rules read as code.
 *
 * @module
 */
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { gunzipSync } from "node:zlib"
import {
  installedManifest,
  lintConfiguration,
  lintedByOxlint,
  type Manifest,
  mitOverride,
  offTheList,
  oxlintExecutable,
  packageTexts,
  readManifest,
  workspace
} from "./Boundary.ts"
import { dependencyFields } from "./Plugin.ts"

const root = join(import.meta.dirname, "..")

/** The files a packed MIT package may hold at its root beside its code: its manifest, and the texts its source may hold. */
const rootFiles: ReadonlySet<string> = new Set(["package.json", ...packageTexts])

/** Whether `path` is code of a packed package, JavaScript or declarations, which oxlint is to lint. */
const isCode = (path: string): boolean => /\.(?:js|d\.ts)$/u.test(path)

/**
 * Whether a packed MIT package may hold a file at `path`, from its package
 * folder: one of its root files, or code anywhere.
 */
export const isPackedFile = (path: string): boolean => rootFiles.has(path) || isCode(path)

/** An entry of a tar archive: its path, and its type's letter, `0` for a file and `5` for a folder. */
interface Entry {
  readonly path: string
  readonly type: string
}

/** The text of the NUL-ended field of `length` bytes at `start` of a tar header. */
const field = (header: Buffer, start: number, length: number): string => {
  const text = header.subarray(start, start + length).toString("utf8")
  const end = text.indexOf("\0")
  return end === -1 ? text : text.slice(0, end)
}

/**
 * The entries of the gzipped tar archive at `packed`, read from its headers:
 * a path a pax header (`x`) or a GNU long name (`L`) gives is the next
 * entry's, and a global pax header (`g`) is no entry. A header whose size is
 * not written in octal, as tar's base-256 form for a very large file, stops
 * the reading, and `unread` says where, so that no entry after it goes
 * unchecked.
 */
const entriesOf = (
  packed: string
): { readonly entries: ReadonlyArray<Entry>; readonly unread: string | undefined } => {
  const archive = gunzipSync(readFileSync(packed))
  const entries: Array<Entry> = []
  let longPath: string | undefined
  for (let offset = 0; offset + 512 <= archive.length;) {
    const header = archive.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const written = field(header, 124, 12).trim()
    if (!/^[0-7]*$/u.test(written)) {
      return { entries, unread: `the archive's header at byte ${offset} gives a size the check cannot read` }
    }
    const size = Number.parseInt(written || "0", 8)
    const type = field(header, 156, 1) || "0"
    const data = archive.subarray(offset + 512, offset + 512 + size).toString("utf8")
    offset += 512 + Math.ceil(size / 512) * 512
    if (type === "x") longPath = /(?:^|\n)\d+ path=([^\n]*)\n/u.exec(data)?.[1] ?? longPath
    else if (type === "L") longPath = data.replace(/\0+$/u, "")
    else if (type !== "g") {
      const prefix = field(header, 345, 155)
      const path = longPath ?? (prefix === "" ? field(header, 0, 100) : `${prefix}/${field(header, 0, 100)}`)
      longPath = undefined
      entries.push({ path, type })
    }
  }
  return { entries, unread: undefined }
}

/** What a tar entry's type letter is, for those a packed package may not hold. */
const entryKinds: Readonly<Record<string, string>> = { "1": "a hard link", "2": "a symbolic link" }

/** Each entry of the archive that is neither a file nor a folder, lies outside `package/`, or is a file of another kind. */
const entryProblems = (entries: ReadonlyArray<Entry>): ReadonlyArray<string> =>
  entries.flatMap(({ path, type }) => {
    if (type !== "0" && type !== "5") {
      return [`${path}: ${entryKinds[type] ?? `an entry of the tar type ${type}`}, where a file or a folder belongs`]
    }
    if (!path.startsWith("package/")) return [`${path}: outside the archive's package folder, which a registry unpacks`]
    const inside = path.slice("package/".length).replace(/\/$/u, "")
    if (type === "5" || isPackedFile(inside)) return []
    return [
      `${inside}: a file a packed MIT package may not hold, whose files are its code and ${[...rootFiles].join(", ")}`
    ]
  })

/**
 * Each dependency of the packed manifest `manifest`, named `name`, that
 * names another version than the workspace installs for its package in
 * `source`, or whose license, as installed there, an MIT package may not
 * depend on.
 */
const dependencyProblems = (manifest: Manifest, name: string, source: string): ReadonlyArray<string> => {
  const ours = new Set(workspace().map((member) => member.manifest.name))
  const versions = dependencyFields.flatMap((dependencyField) => {
    const declared = manifest[dependencyField]
    if (typeof declared !== "object" || declared === null) return []
    return Object.entries(declared).flatMap(([dependency, specifier]: [string, unknown]) => {
      const version = installedManifest(source, dependency)?.version
      const installed = typeof version === "string" ? version : "none"
      return specifier === installed ? [] : [
        `${name}: its ${dependencyField} give ${dependency} as ${
          JSON.stringify(specifier)
        }, while the workspace installs ${installed}, whose license the check reads`
      ]
    })
  })
  const licenses = offTheList(
    manifest,
    (dependency) => installedManifest(source, dependency)?.license,
    (dependency) => ours.has(dependency)
  ).map(({ field: dependencyField, name: dependency, license }) =>
    license === "none"
      ? `${name}: its ${dependencyField} give ${dependency}, which declares no license, or is not installed`
      : `${name}: its ${dependencyField} give ${dependency}, whose license, ${license}, an MIT package may not depend on`
  )
  return [...versions, ...licenses]
}

/**
 * The rules the check runs on the packed MIT package whose source is in
 * `folder`, from the workspace's root: those of the lint configuration
 * `configuration`'s override for that folder, the one the license boundary's
 * test holds the source to, with `xrio/declared-imports` reading the package
 * as packed; none when no override sets that rule for the folder.
 */
export const packedRules = (configuration: unknown, folder: string): Readonly<Record<string, unknown>> | undefined => {
  const rules: unknown = mitOverride(configuration, folder)?.rules
  return typeof rules === "object" && rules !== null
    ? { ...rules, "xrio/declared-imports": ["error", { packed: true }] }
    : undefined
}

/**
 * `text` with each directive word oxlint follows respelled at the same
 * length, its hyphen made an underscore, so that oxlint follows none and
 * every line and column stays where it was. Oxlint 1.86.0 follows these in
 * lower case alone, but every case is respelled.
 */
const withoutDirectives = (text: string): string => text.replaceAll(/\b(oxlint|eslint)-(disable|enable)/giu, "$1_$2")

/**
 * What oxlint finds in the package in `folder` by `rules`, run from `work`,
 * which holds `folder` and the configurations written for the run, with no
 * directive followed; and each file of `code` that it does not lint. The
 * files of `code` in `folder` are rewritten without their directives: the
 * folder is the check's own copy, linted and never shipped.
 */
const lintProblems = (
  rules: Readonly<Record<string, unknown>>,
  folder: string,
  work: string,
  code: ReadonlyArray<string>
): ReadonlyArray<string> => {
  for (const path of code) {
    writeFileSync(join(folder, path), withoutDirectives(readFileSync(join(folder, path), "utf8")))
  }
  const oxlintConfiguration = join(work, "oxlintrc.json")
  writeFileSync(
    oxlintConfiguration,
    JSON.stringify({
      plugins: ["import", "typescript"],
      jsPlugins: [join(root, "lint", "Plugin.ts")],
      categories: { correctness: "off" },
      rules
    })
  )
  // The type-aware rules read the package's files through a TypeScript configuration of their own.
  const typescriptConfiguration = join(work, "tsconfig.json")
  writeFileSync(
    typescriptConfiguration,
    JSON.stringify({
      compilerOptions: { allowJs: true, noEmit: true, module: "nodenext", types: [] },
      include: [join(folder, "**", "*")]
    })
  )
  const options = ["-c", oxlintConfiguration, "--disable-nested-config", "--no-ignore", "package"]
  const linted = lintedByOxlint(work, options)
  const unlinted = code.filter((path) => !linted.has(`package/${path}`)).map((path) =>
    `${path}: code oxlint does not lint, so no rule reads it`
  )
  const run = spawnSync(
    oxlintExecutable,
    ["--type-aware", "--tsconfig", typescriptConfiguration, "--format=unix", ...options],
    {
      cwd: work,
      encoding: "utf8",
      // Oxlint looks the type-aware rules' program up from the folder it runs in, which is not the workspace's.
      env: { ...process.env, OXLINT_TSGOLINT_PATH: join(root, "node_modules", ".bin", "tsgolint") }
    }
  )
  const found = run.status === 0 ?
    [] :
    `${run.stdout}${run.stderr}`.split(/\r?\n/u).filter((line) => line.startsWith("package/"))
  // A failing run that names no file has failed itself, and says why.
  const failed = run.status !== 0 && found.length === 0 ? [`oxlint failed: ${run.stdout}${run.stderr}`] : []
  return [...unlinted, ...found, ...failed]
}

/**
 * What keeps the package in `folder`, unpacked from the archive in `work`,
 * with its code `code`, from holding the license boundary by its manifest and
 * its code: its manifest's license, the workspace package of its name, its
 * dependencies, and its code under that package's rules.
 */
const packageProblems = (folder: string, work: string, code: ReadonlyArray<string>): ReadonlyArray<string> => {
  const manifest = readManifest(folder)
  const name = manifest.name ?? "the package"
  if (manifest.license !== "MIT") return [`${name}: its license is ${manifest.license ?? "not given"}, not MIT`]
  const source = workspace().find((member) => member.manifest.name === manifest.name)?.directory
  if (source === undefined) {
    return [`${name}: no package of the workspace has this name, so no install gives its licenses and no rules hold it`]
  }
  const sourceFolder = relative(root, source)
  const rules = packedRules(lintConfiguration(), sourceFolder)
  return [
    ...dependencyProblems(manifest, name, source),
    ...(rules === undefined
      ? [`.oxlintrc.json: no override sets xrio/declared-imports for ${sourceFolder}/**, so no rules hold ${name}`]
      : lintProblems(rules, folder, work, code))
  ]
}

/**
 * What keeps the packed file at `packed`, as `pnpm pack` writes it, from
 * holding the license boundary: none when it holds it.
 */
export const packedProblems = (packed: string): ReadonlyArray<string> => {
  const { entries, unread } = entriesOf(packed)
  if (unread !== undefined) return [unread]
  const work = mkdtempSync(join(tmpdir(), "packed-boundary-"))
  try {
    execFileSync("tar", ["-xzf", packed, "-C", work])
    const code = entries.flatMap(({ path, type }) =>
      type === "0" && path.startsWith("package/") && isCode(path) ? [path.slice("package/".length)] : []
    )
    return [...entryProblems(entries), ...packageProblems(join(work, "package"), work, code)]
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
