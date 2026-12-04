// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The license boundary: an MIT package, the contract and the SDKs, must not
 * import copyleft code, so that any program may embed it. This test holds
 * what each MIT package of the workspace declares to licenses on a short
 * list, so it holds the boundary only as far as each package imports nothing
 * it does not declare.
 *
 * So this test also holds every MIT package to the lint rules that refuse the
 * rest: `xrio/declared-imports`, which refuses an import of a package its
 * manifest does not declare, a path to a file not its own source and a
 * dynamic import of a computed specifier; and those that refuse, by name, the
 * loaders no import names: a CommonJS `require`, `node:module`,
 * `getBuiltinModule`, `eval`, and `Function` or a function's `constructor`.
 * And it holds the lint configuration, the folders above each package, the
 * package's own folder and its disable directives to turning none of those
 * rules off for the package's files, but the directives it lists with their
 * reasons; and it asks oxlint which files it lints, so that no ignore file or
 * pattern skips one of the package's files. An MIT package's source is `.ts`
 * files: the test fails on any file in one that oxlint lints and that is not
 * a `.ts` file. Its files, as git lists them, are only these: `.ts`, `.json`
 * and `.jsonc` files, any `LICENSE`, `NOTICE`, `README.md` or `CHANGELOG.md`,
 * and a `<name>.license` file beside any of these named `<name>`.
 *
 * The test holds, for each MIT package, the TypeScript configurations in the
 * package's folder, those its scripts name, those anywhere in the repository
 * that list one of its files, and each file one of those extends, each as
 * `tsc --showConfig` gives it. It finds them by walking references from the
 * root's `tsconfig.json`, from the package's own configurations and its
 * scripts', and from every `.json` or `.jsonc` file of the repository that a
 * name or a configuration's keys mark as one, or that is not plain JSON,
 * outside `node_modules`, `.venv` and `.git`. It follows no link, and fails
 * on one to a folder or to a `.json` or `.jsonc` name. Whether a
 * configuration is of the package's own work, in the package's folder or
 * opened by a script of the package, it reads by the name as written, each
 * name a configuration is reached by in its turn, and it holds a file a held
 * configuration extends under each name. Whether a file is the same as an
 * extended one, a listed file, or a source of the package's own, it reads by
 * the real path, and a manifest by its real name too.
 *
 * Each held configuration, and each file one of them extends, is plain JSON,
 * a `.jsonc` one too, or it fails. It fails on an option those configurations
 * do not set today, and on a `types` entry other than `node`. It fails on a
 * `.ts` file of the package that is listed by no configuration in the
 * package's folder or named by its scripts, other than one a held
 * configuration extends; another held configuration's list counts for no file
 * of the package. It fails on one in the package's folder, or one its scripts
 * name, other than an extended file held in its own right under another name,
 * that lists a file that is no source of the package's own, outside it or in
 * its dependencies or built output; and on a held `package.json`, read by its
 * real name too, that holds npm's `files`.
 *
 * It reads each value a held configuration, or a file it extends, writes for
 * `extends` as written: each is a relative path, beginning `./` or `../` and
 * ending `.json` or `.jsonc`, to a file not named `package.json`, whatever
 * the case of its letters, or it fails, as a package's name, a path with no
 * extension, an absolute path, one written with a backslash, a manifest, a
 * `.json` or `.jsonc` name that is a link to one, and a path to no file do.
 * Each file so extended is held in its turn, for its options, its `types`,
 * its form as plain JSON and what it extends, and its list counts for no file
 * of the package.
 *
 * It fails on a script that names `tsc` and is not, command by command, a run
 * of `tsc -p` with one configuration, or that expands anything; on an
 * `@types/node` that the package, or a held configuration whose `types` names
 * `node`, finds with no declarations, or does not find; and on an `@types`
 * package in the package's own `node_modules` folder or one above it that the
 * package does not declare. A configuration outside the package that no
 * script of it names and no held configuration extends, and whose list names
 * none of its files, is not held, whatever its program reaches by import.
 *
 * The check catches a slip: an import of an undeclared package, written the
 * way any other import is. It is no wall against code written to get past it,
 * which a review reads. So the rules read the source as written, and a load
 * in a form they do not read gets past them: a name built as the program
 * runs, reflection, as `Reflect.get(f, "constructor")`, code run as text,
 * a library's own way of importing by a string, or code run in a worker,
 * `node:vm` or a child process. The Python SDK holds its imports by a test of
 * its own, in its `tests/test_package.py`.
 *
 * @module
 */
import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, parse as parsePath, relative, resolve } from "node:path"
import { assert, describe, it } from "vitest"
import { parse } from "yaml"
import { builtOutputFolders, dependencyFields, isOwnFile } from "./Plugin.ts"

const root = join(import.meta.dirname, "..")

/**
 * The licenses an MIT package's dependencies from outside the workspace may
 * have: each lets any program embed it. A license is added here only as a
 * decision, in a reviewed change. A dependency of the workspace's own must
 * be MIT, as the contract and the SDKs are, so that no other license enters
 * them by a package of ours.
 */
const allowed: ReadonlySet<string> = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC"])

/** A package's manifest, as far as the test reads it. */
interface Manifest {
  readonly name?: string
  readonly license?: string
  readonly [field: string]: unknown
}

const readManifest = (directory: string): Manifest => JSON.parse(jsonText(join(directory, "package.json")))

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

/**
 * The rules that hold an MIT package's imports, by the key the MIT override
 * sets each with. A rule is matched by its name after its plugin's prefix,
 * since oxlint takes `eslint/no-eval` for `no-eval`.
 */
const boundaryRules = [
  "xrio/declared-imports",
  "import/no-commonjs",
  "no-restricted-imports",
  "no-restricted-properties",
  "no-restricted-globals",
  "no-eval",
  "typescript/no-implied-eval"
] as const

/**
 * What the MIT override must give each of those rules beyond an error, its
 * messages aside: compared whole, so that a key that narrows an entry, as an
 * `object` added beside a `property`, leaves the rule unheld.
 */
const boundaryOptions: Readonly<Record<string, ReadonlyArray<unknown>>> = {
  "xrio/declared-imports": [],
  "import/no-commonjs": [{ allowConditionalRequire: false }],
  "no-restricted-imports": [{
    paths: [
      { name: "node:module" },
      { name: "module" },
      { name: "node:process", importNames: ["getBuiltinModule"] },
      { name: "process", importNames: ["getBuiltinModule"] }
    ]
  }],
  "no-restricted-properties": [
    { property: "constructor" },
    { property: "eval" },
    { property: "Function" },
    { property: "getBuiltinModule" },
    { property: "require" }
  ],
  "no-restricted-globals": [{ name: "require" }, { name: "Function" }],
  "no-eval": [],
  "typescript/no-implied-eval": []
}

/** A JSON value with every `message` field taken out, and each object's keys in order, to compare as text. */
const withoutMessages = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutMessages)
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== "message").toSorted(([a], [b]) => a.localeCompare(b))
      .map(([key, item]: [string, unknown]) => [key, withoutMessages(item)])
  )
}

/** The plugins whose rules those are, which the root must turn on: the lint configuration's own and its JavaScript. */
const boundaryPlugins = ["import", "typescript"]
const boundaryJsPlugin = "./lint/Plugin.ts"

/** A rule's name after its plugin's prefix, if it has one. */
const bareName = (rule: string): string => rule.slice(rule.lastIndexOf("/") + 1)

const boundaryNames: ReadonlySet<string> = new Set(boundaryRules.map(bareName))

/** The folder of a package, relative to the workspace's root, as the lint configuration's globs name it. */
const folderOf = (directory: string): string => directory.slice(root.length + 1)

/**
 * Whether an override's glob, of its `files` or `excludeFiles`, may match a
 * file in `folder`: a negated glob, `!...`, matches every file but those it
 * names, and so may; so may a glob with a leading `/`, which may be written
 * from the file system's root, with wildcards or braces in the folder's path;
 * a glob with no slash but a trailing one is taken to match at every depth;
 * and a leading `./` roots it at the configuration's folder, as oxlint reads
 * it. A glob with a `.`, `..` or empty segment after that may too: none of
 * them matched in a run of oxlint 1.86.0, but a later version that resolves
 * them would match a file the glob's text does not name. Otherwise it may
 * when its start, up to its first wildcard, is the start of the folder's path
 * or holds that path whole. It may take a glob to reach that does not, never
 * the other way.
 */
const reaches = (glob: string, folder: string): boolean => {
  // A backslash escapes the character after it, which is then that character.
  const unescaped = glob.replace(/(?<!\\)\s+$/u, "").replaceAll(/\\(.)/gu, "$1")
  if (unescaped.startsWith("!") || unescaped.startsWith("/")) return true
  const pattern = unescaped.replace(/^(?:\.\/)+/u, "")
  if (!pattern.slice(0, -1).includes("/")) return true
  if (pattern.replace(/\/$/u, "").split("/").some((segment) => ["", ".", ".."].includes(segment))) return true
  const wildcard = pattern.search(/[*?[{]/u)
  const fixed = wildcard === -1 ? pattern : pattern.slice(0, wildcard)
  return `${folder}/`.startsWith(fixed) || fixed.startsWith(`${folder}/`)
}

/** The names of oxlint's configuration files, which change the rules it runs for the files below them. */
const configuresLinting = (name: string): boolean => /^\.oxlintrc(\.|$)|^oxlint\.config\./u.test(name)

/**
 * The files oxlint lints, from the root, as `pnpm lint` runs it, with any
 * arguments added: oxlint's own list, after every ignore file and pattern it
 * follows, the root's `.gitignore` and `.eslintignore`, nested ones and the
 * configuration's `ignorePatterns`, each read as oxlint reads it, so that the
 * test keeps no reading of its own to hold in step.
 */
const lintedByOxlint = (...added: ReadonlyArray<string>): ReadonlySet<string> =>
  new Set(
    execFileSync(join(root, "node_modules", ".bin", "oxlint"), ["--debug=files", ...added], {
      cwd: root,
      encoding: "utf8"
    }).split(/\r?\n/u).filter((line) => line !== "")
  )

/** The folders at a package's root that hold no source of its own: its dependencies and its built output. */
const notOwnSource: ReadonlySet<string> = new Set(["node_modules", ...builtOutputFolders])

/** The files oxlint lints, by their extension: a file of another kind holds no import it reads. */
const lintedKind = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/u

/**
 * The files below `directory`, relative to it, that would change what the
 * rule or oxlint read there: a `package.json` other than its own, which the
 * rule would read for the files below it; a configuration file of oxlint's,
 * which oxlint reads for the files below it instead of the root's; a
 * symbolic link, through which a path the rule takes for one of the
 * package's own files leads anywhere; and a `node_modules` folder below the
 * package's own, in which an import of a declared name finds another
 * package. The package's own `node_modules` folder, and its built output, are
 * not read.
 */
const nestedChanges = (directory: string, below = ""): ReadonlyArray<string> =>
  readdirSync(join(directory, below), { withFileTypes: true }).flatMap((entry) => {
    const path = below === "" ? entry.name : `${below}/${entry.name}`
    if (entry.isSymbolicLink()) return [path]
    if (entry.isDirectory()) {
      if (below === "") return notOwnSource.has(entry.name) ? [] : nestedChanges(directory, path)
      return entry.name === "node_modules" ? [path] : nestedChanges(directory, path)
    }
    return (entry.name === "package.json" && below !== "") || configuresLinting(entry.name) ? [path] : []
  })

/**
 * The files at the root, `base`, that change what oxlint runs beside the
 * configuration the test reads: a second configuration file, as
 * `oxlint.config.ts`, which oxlint could take in place of the one the test
 * holds.
 */
const unreadAtRoot = (base: string): ReadonlyArray<string> =>
  readdirSync(base).filter((name) => configuresLinting(name) && name !== ".oxlintrc.json")

/**
 * The configuration files of oxlint's in the folders between `base` and the
 * package in `folder`, both left out, which change the rules it runs for the
 * files below them, as the ones the walk looks for in the package's own
 * folder do.
 */
const configurationAbove = (base: string, folder: string): ReadonlyArray<string> =>
  folder.split("/").slice(0, -1).map((_, index, segments) => segments.slice(0, index + 1).join("/")).flatMap((
    path
  ) => readdirSync(join(base, path)).filter(configuresLinting).map((name) => `${path}/${name}`))

/**
 * The disable comments an MIT package may hold for a rule of the boundary,
 * each by its file, its line as written and the line that comes after it,
 * with the reason it is there. Each allows that one comment once, over that
 * one line: another, a wider one, a second copy of it, the same in another
 * file or a changed line under it fails the test, so that none turns a rule
 * off unseen.
 */
const allowedDisables: ReadonlyArray<Allowance & { readonly reason: string }> = [{
  file: "packages/sdk/test/NodeModules.ts",
  line:
    "// oxlint-disable-next-line no-restricted-imports -- its hook records what the SDK loads, and loads nothing itself.",
  next: `import { registerHooks } from "node:module"`,
  reason: "its loader hook, from node:module, records what the SDK loads, and loads nothing itself"
}]

/** A disable comment the test allows: its file, its line as written, and the line that comes after it. */
interface Allowance {
  readonly file: string
  readonly line: string
  readonly next: string
}

/**
 * A disable directive: the line that holds it and the line that comes after
 * it, both trimmed, and the rules of the boundary it turns off, or `*` when it
 * turns every rule off.
 */
interface Disable {
  readonly line: string
  readonly next: string
  readonly rules: ReadonlyArray<string>
}

/**
 * What ends a line comment's text, for oxlint's parser as for JavaScript: a
 * line feed, a carriage return, U+2028 and U+2029. Which line a directive
 * covers, oxlint counts by line feeds alone, so the test takes a directive's
 * line, and the line after it, by line feeds.
 */
const lineEnd = /\r\n|[\n\r\u2028\u2029]/u

/** Whether a directive's text names no rule before its reason after `--`, and so turns every rule off. */
const namesNoRule = (text: string): boolean => (text.split("--")[0] ?? "").replaceAll(",", "").trim() === ""

/**
 * Each disable directive in `text` that turns off a rule of the boundary, or
 * every rule: `oxlint-disable` and `eslint-disable`, for a file, a line or
 * the next line. The test does not parse the file, so it finds a directive
 * wherever its text is, in a comment or a string, and a string holding `//`
 * or `/*` cannot hide a comment after it. It reads the directive's text both
 * as a line comment's, to the end of its line, at any of the line ends
 * oxlint knows, and as a block comment's, across lines to the next `*\/`. A
 * rule of the boundary counts when its name, after any plugin's prefix,
 * appears anywhere in either reading, the reason after `--` included, since
 * oxlint takes a name followed by words for the rule; and a directive that
 * names no rule in one reading turns every rule off. So the test can only
 * find more than oxlint would.
 */
const boundaryDisables = (text: string): ReadonlyArray<Disable> =>
  [...text.matchAll(/(?:oxlint|eslint)-disable(?:-next-line|-line)?(?![\w-])/gu)].flatMap((match) => {
    const start = text.lastIndexOf("\n", match.index) + 1
    const end = text.indexOf("\n", match.index)
    const after = text.slice(match.index + match[0].length)
    const close = after.indexOf("*/")
    const toLineEnd = after.split(lineEnd)[0] ?? ""
    const toClose = close === -1 ? toLineEnd : after.slice(0, close)
    const blanket = namesNoRule(toLineEnd) || namesNoRule(toClose) ? ["*"] : []
    const rules = [...blanket, ...[...boundaryNames].filter((name) => `${toLineEnd}\n${toClose}`.includes(name))]
    const line = text.slice(start, end === -1 ? text.length : end).trim()
    const next = end === -1 ? "" : (text.slice(end + 1).split("\n")[0] ?? "").trim()
    return rules.length === 0 ? [] : [{ line, next, rules }]
  })

/** The disable directives of `found`, by file, that the allowances do not allow, each allowing its line once. */
const unallowedDisables = (
  found: ReadonlyArray<{ readonly file: string; readonly disable: Disable }>,
  allowances: ReadonlyArray<Allowance>
): ReadonlyArray<string> => {
  const left = [...allowances]
  return found.flatMap(({ file, disable }) => {
    const index = left.findIndex((allowance) =>
      allowance.file === file && allowance.line === disable.line && allowance.next === disable.next
    )
    if (index === -1) return [`${file}: ${disable.line}`]
    left.splice(index, 1)
    return []
  })
}

/** The files below `directory`, relative to it, outside its own dependencies and built output: the package's own. */
const ownFiles = (directory: string, below = ""): ReadonlyArray<string> =>
  readdirSync(join(directory, below), { withFileTypes: true }).flatMap((entry) => {
    const path = below === "" ? entry.name : `${below}/${entry.name}`
    if (entry.isDirectory()) {
      const skipped = below === "" ? notOwnSource.has(entry.name) : entry.name === "node_modules"
      return skipped ? [] : ownFiles(directory, path)
    }
    return entry.isFile() ? [path] : []
  })

/** The package's own files in `directory` that oxlint lints, by their kind. */
const lintedFiles = (directory: string): ReadonlyArray<string> =>
  ownFiles(directory).filter((path) => lintedKind.test(path))

/**
 * The files of the package in `directory`, of a kind oxlint lints, that are
 * not `.ts` files, `.d.ts` ones among those: an MIT package's source is `.ts`
 * files, and a file of any other extension, `.mts` and `.cts` included,
 * fails.
 */
const nonTsFiles = (directory: string): ReadonlyArray<string> =>
  lintedFiles(directory).filter((path) => !path.endsWith(".ts"))

/**
 * The kinds of file an MIT package may hold: `.ts` sources, `.json` and
 * `.jsonc` manifests and configurations, and any `LICENSE`, `NOTICE`,
 * `README.md` or `CHANGELOG.md`, the last of which the release tooling writes
 * into each package's folder. Any other kind fails the test, but a
 * `<name>.license` file beside a file of the package of one of these kinds
 * named `<name>` (`isSidecar`). A `LICENSE`, `NOTICE`, `README.md`,
 * `CHANGELOG.md` or `.license` file whose text is a configuration's, or a
 * `package.json` with none of `configurationKeys` but `files`, is not taken
 * as a configuration by its name or keys. One that a script of the package
 * names, or that a reference names, is read all the same, and a held
 * configuration's `extends` of one fails (`followExtends`).
 */
const allowedKinds = /(?:^|\/)(?:[^/]+\.(?:ts|jsonc?)|LICENSE|NOTICE|README\.md|CHANGELOG\.md)$/u

/**
 * The files of the package in `directory`, relative to it: those git lists,
 * tracked or added, so that a build's output or an editor's file on someone's
 * disk fails nothing; and where the folder is in no git checkout, as in a
 * copy of the repository made without its `.git` for a test run on another
 * machine, its own files outside its dependencies and built output.
 */
const trackedFiles = (directory: string): ReadonlyArray<string> => {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--", "."], { cwd: directory, encoding: "utf8" })
  return listed.status === 0 ? listed.stdout.split("\0").filter((path) => path !== "") : ownFiles(directory)
}

/**
 * Whether `path` is a `<name>.license` file, the REUSE form of a license for a
 * file that can hold no SPDX line, as plain JSON, beside a file of `files`
 * named `<name>` of a kind an MIT package may hold. A `.license` file alone,
 * or beside a file of another kind, is none.
 */
const isSidecar = (path: string, files: ReadonlySet<string>): boolean => {
  const licensed = path.slice(0, -".license".length)
  return path.endsWith(".license") && files.has(licensed) && allowedKinds.test(licensed)
}

/** The files of the package in `directory` of a kind an MIT package may not hold (`allowedKinds`, `isSidecar`). */
const unexpectedFiles = (directory: string): ReadonlyArray<string> => {
  const files = trackedFiles(directory)
  const listed = new Set(files)
  return files.filter((path) => !allowedKinds.test(path) && !isSidecar(path, listed))
}

/** The names a manifest declares, in any of its dependency fields. */
const declaredBy = (manifest: Manifest): ReadonlySet<string> =>
  new Set(dependencyFields.flatMap((field) => {
    const declared = manifest[field]
    return typeof declared === "object" && declared !== null ? Object.keys(declared) : []
  }))

/**
 * The compiler options an MIT package's TypeScript configurations may set:
 * those `tsc --showConfig` gives for them today. Any other fails the test
 * until a reviewed change adds it here, since an option can send an import
 * to another file, as `paths` does, or add one to the emitted code, as
 * `importHelpers` does; `lint/Compiler.test.ts`'s cases "sends an import to
 * the file that paths names" and "adds an import of tslib to the emitted code
 * under importHelpers" show both.
 */
const allowedOptions: ReadonlySet<string> = new Set([
  "allowImportingTsExtensions",
  "composite",
  "declaration",
  "declarationMap",
  "emitDeclarationOnly",
  "erasableSyntaxOnly",
  "exactOptionalPropertyTypes",
  "incremental",
  "isolatedModules",
  "lib",
  "module",
  "moduleDetection",
  "moduleResolution",
  "noFallthroughCasesInSwitch",
  "noImplicitOverride",
  "noImplicitReturns",
  "noUncheckedIndexedAccess",
  "noUnusedLocals",
  "noUnusedParameters",
  "outDir",
  "preserveConstEnums",
  "rewriteRelativeImportExtensions",
  "rootDir",
  "skipLibCheck",
  "sourceMap",
  "strict",
  "target",
  "types",
  "useUnknownInCatchVariables",
  "verbatimModuleSyntax"
])

/**
 * The names a configuration's `types` may hold: Node's alone. The test also
 * holds the `@types` package of each name to carrying declarations
 * (`typesWithoutDeclarations`).
 */
const allowedTypes: ReadonlySet<string> = new Set(["node"])

/**
 * The TypeScript configuration at `file` as `tsc --showConfig` gives it.
 * Each file is read once.
 */
const resolvedConfiguration = (() => {
  const resolved = new Map<string, unknown>()
  return (file: string): unknown => {
    if (!resolved.has(file)) {
      resolved.set(
        file,
        JSON.parse(
          execFileSync(join(root, "node_modules", ".bin", "tsc"), ["--showConfig", "-p", file], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"]
          })
        )
      )
    }
    return resolved.get(file)
  }
})()

/** The configuration a project path names: the file, or a folder's `tsconfig.json`. */
const projectFile = (path: string): string =>
  existsSync(path) && statSync(path).isDirectory() ? join(path, "tsconfig.json") : path

/** The configurations the resolved configuration of `file` references. */
const referencedBy = (file: string, resolved: unknown): ReadonlyArray<string> => {
  const references = fieldOf(resolved, "references")
  return (Array.isArray(references) ? references : []).flatMap((reference: unknown) => {
    const path = fieldOf(reference, "path")
    return typeof path === "string" ? [projectFile(resolve(dirname(file), path.replaceAll("\\", "/")))] : []
  })
}

/**
 * The files the resolved configuration of `file` lists, each absolute and by
 * its real path, so that one listed through a link, as a workspace package's
 * in `node_modules`, is the package's own file.
 */
const listedBy = (file: string, resolved: unknown): ReadonlyArray<string> =>
  strings(fieldOf(resolved, "files")).map((path) => {
    const listed = resolve(dirname(file), path)
    return existsSync(listed) ? realpathSync(listed) : listed
  })

/**
 * The configuration a run of `tsc` names alone, by `-p` or `--project`,
 * after one dash or two and in any case, followed by its path; undefined for
 * a run with any other argument, as `--project=<path>`, which the compiler
 * refuses, as `lint/Compiler.test.ts`'s case "refuses --project=<path>"
 * shows.
 */
const projectOf = (args: ReadonlyArray<string>): string | undefined => {
  const [first, second, ...rest] = args
  const named = /^--?(?:p|project)$/iu.test(first ?? "")
  return rest.length === 0 && second !== undefined && named ? second : undefined
}

/**
 * The commands of a shell script, each as its words, as the shell reads them,
 * and whether it expands anything the test does not read. A redirection, `>`,
 * `>>`, `<`, `2>` or `>&1`, and its target, are no words of the command; an
 * unquoted number just before it names a stream, and a quoted one is a word.
 * Commands are split at `&&`, `||`, `;`, `|`, `&` and a line feed outside
 * quotes; words at a space or a tab outside quotes, with quotes taken off;
 * and a `#` that starts a word outside quotes begins a comment, to the line's
 * end. Outside quotes, a backslash is taken off the character after it, and
 * with a line feed both are removed; inside double quotes, it is taken off
 * before `$`, a backtick, `"`, `\` or a line feed, and kept before any other
 * character; inside single quotes every character is kept, as in
 * `'tsconfig.build'.json` or `'a;b'`. A `$` or backtick outside single
 * quotes, a `*`, `?` or `[` outside quotes, and a `~` that starts a word, are
 * expansions, which make the words the test reads other than those the shell
 * passes.
 */
const shellCommands = (
  script: string
): { readonly commands: ReadonlyArray<ReadonlyArray<string>>; readonly expands: boolean } => {
  const commands: Array<Array<string>> = [[]]
  let word: string | undefined
  let quote: "'" | "\"" | undefined
  let expands = false
  let redirected = false
  // Whether the word holds a quoted or escaped character, which makes it a word even when it is all digits.
  let literal = false
  const end = () => {
    if (word !== undefined && redirected) redirected = false
    else if (word !== undefined) commands.at(-1)?.push(word)
    word = undefined
    literal = false
  }
  for (let index = 0; index < script.length; index++) {
    const char = script[index] ?? ""
    const next = script[index + 1] ?? ""
    if (quote === "'") {
      if (char === "'") quote = undefined
      else word = (word ?? "") + char
    } else if (char === "\\" && (quote === undefined || "$`\"\\\n".includes(next))) {
      index++
      if (next !== "\n") {
        word = (word ?? "") + next
        literal = true
      }
    } else if (char === "$" || char === "`") {
      expands = true
      word = (word ?? "") + char
    } else if (quote === "\"") {
      if (char === "\"") quote = undefined
      else word = (word ?? "") + char
    } else if (char === "'" || char === "\"") {
      quote = char
      word ??= ""
      literal = true
    } else if (char === ">" || char === "<") {
      // A redirection: an unquoted number just before it names a stream, and the word after it is a file, neither
      // passed; a quoted one, as `'2026'`, is a word.
      if (word !== undefined && !literal && /^\d+$/u.test(word)) word = undefined
      end()
      if (next === char || next === "&" || next === "|") index++
      redirected = true
    } else if (char === " " || char === "\t") {
      end()
    } else if (char === "#" && word === undefined) {
      const commentEnd = script.indexOf("\n", index)
      index = commentEnd === -1 ? script.length : commentEnd - 1
    } else if ("&|;\n".includes(char)) {
      end()
      if ((char === "&" || char === "|") && next === char) index++
      commands.push([])
    } else {
      if ("*?[".includes(char) || (char === "~" && word === undefined)) expands = true
      word = (word ?? "") + char
    }
  }
  end()
  return { commands: commands.filter((words) => words.length > 0), expands }
}

/** Whether `text` holds the word `tsc`, as a command or a path's last part, wherever it is, quoted or not. */
const mentionsTsc = (text: string): boolean => /(?:^|[^\w.-])tsc(?:$|[^\w.-])/u.test(text)

/**
 * How the scripts of the manifest in `directory` run the compiler: the
 * configuration each gives it, and each script the test cannot read, as
 * `script <name>: <script>`. A script that holds the word `tsc` anywhere is
 * read when each of its commands is a run of `tsc` that names one
 * configuration alone, by `-p` or `--project` and its path, quoted in whole
 * or in part or not, a folder for its `tsconfig.json`, the script read as
 * the shell reads it, quotes, backslashes and continuations included
 * (`shellCommands`). Any other such script is one the test cannot read: one
 * with a compiler option, `-b` or `--project=`, one with a command before or
 * around the run, as `cd`, `env -C`, `sh -c` or a group, and one that
 * expands anything, as `$PWD`. Both packages' scripts are one run of
 * `tsc -p tsconfig.build.json` today.
 */
const scriptRuns = (
  directory: string,
  manifest: Manifest
): { readonly projects: ReadonlyArray<string>; readonly unread: ReadonlyArray<string> } => {
  const scripts = fieldOf(manifest, "scripts")
  const projects: Array<string> = []
  const unread: Array<string> = []
  for (const [name, script] of Object.entries(typeof scripts === "object" && scripts !== null ? scripts : {})) {
    if (typeof script !== "string") continue
    const { commands, expands } = shellCommands(script)
    if (!mentionsTsc(script) && !commands.flat().some(mentionsTsc)) continue
    const read = commands.map(([first, ...args]) => first === "tsc" ? projectOf(args) : undefined)
    // A script that names `tsc` and expands anything is one the test cannot read.
    if (!expands && read.length > 0 && read.every((project) => project !== undefined)) {
      projects.push(...read.map((project) => projectFile(resolve(directory, project.replaceAll("\\", "/")))))
    } else {
      unread.push(`script ${name}: ${script}`)
    }
  }
  return { projects, unread }
}

/**
 * The name of a TypeScript configuration, wherever it is: a file whose name
 * holds `tsconfig` or `jsconfig` and ends in `.json` or `.jsonc`, in any case.
 */
const configurationName = /(?:^|\/)[^/]*[jt]sconfig[^/]*\.jsonc?$/iu

/**
 * The folders of the repository the walk for its configurations leaves out,
 * at any depth: its dependencies, JavaScript's and Python's, and its history.
 * Its built output is not left out, since a folder of that name can hold the
 * repository's own source wherever `.gitignore` does not root it.
 */
const notTheRepositorys: ReadonlySet<string> = new Set(["node_modules", ".venv", ".git"])

/**
 * The files of the repository at `base` that may be TypeScript
 * configurations, outside `notTheRepositorys`: each one named as one
 * (`configurationName`), and each other `.json` or `.jsonc` file that
 * `isConfiguration` takes, whatever its name. The test holds each one whose
 * list of files names a file of an MIT package, whether or not anything
 * references it.
 */
const repositoryConfigurations = (base: string, below = ""): ReadonlyArray<string> =>
  readdirSync(join(base, below), { withFileTypes: true }).flatMap((entry) => {
    const path = below === "" ? entry.name : `${below}/${entry.name}`
    if (entry.isDirectory()) return notTheRepositorys.has(entry.name) ? [] : repositoryConfigurations(base, path)
    return entry.isFile() && isConfiguration(path, base) ? [join(base, path)] : []
  })

/**
 * The links in the repository at `base`, outside `notTheRepositorys`, that
 * lead to a folder or bear a configuration's extension, `.json` or `.jsonc`,
 * which the walk does not follow. A link to any other file, as a worktree's
 * `AGENTS.md` or `.env`, is none.
 */
const repositoryLinks = (base: string, below = ""): ReadonlyArray<string> =>
  readdirSync(join(base, below), { withFileTypes: true }).flatMap((entry) => {
    const path = below === "" ? entry.name : `${below}/${entry.name}`
    if (entry.isDirectory()) return notTheRepositorys.has(entry.name) ? [] : repositoryLinks(base, path)
    if (!entry.isSymbolicLink()) return []
    const target = join(base, path)
    const toFolder = existsSync(target) && statSync(target).isDirectory()
    return toFolder || /\.jsonc?$/iu.test(path) ? [path] : []
  })

/**
 * The top-level keys that make a JSON file a TypeScript configuration. A
 * file with one of them alone, as an `exclude`, is one too.
 */
const configurationKeys = [
  "compilerOptions",
  "extends",
  "references",
  "files",
  "include",
  "exclude",
  "compileOnSave",
  "typeAcquisition",
  "watchOptions",
  "buildOptions"
]

/**
 * The JSON file at `path`, parsed after any byte-order mark.
 */
const readJson = (path: string): unknown => JSON.parse(jsonText(path))

/**
 * The text of the file at `path`, without a byte-order mark, which the
 * compiler passes over in a configuration and in a manifest, as
 * `lint/Compiler.test.ts`'s case "reads a configuration, and a package's
 * manifest, that begin with a byte-order mark" shows.
 */
const jsonText = (path: string): string => readFileSync(path, "utf8").replace(/^\uFEFF/u, "")

/** The real path of `file`, or `file` itself where nothing is there. */
const realOf = (file: string): string => existsSync(file) ? realpathSync(file) : file

/**
 * The files the configuration at `file` extends, and each of those extends in
 * its turn, as `followed`; and, as `unfollowed`, what their `extends` values
 * write that the test does not follow, as `<configuration>: extends <value>,
 * <why>`, each configuration relative to `directory`. The test reads each
 * value as written, an array's one by one: each is a relative path, beginning
 * `./` or `../` and ending `.json` or `.jsonc`, to a file not named
 * `package.json`, whatever the case of its letters. A package's name, a path
 * with no extension, an absolute path, one written with a backslash, a
 * manifest, a `.json` or `.jsonc` name that is a link to one, and a path to
 * no file fail. Text that is not plain JSON is not read here, and fails as a
 * held configuration of its own.
 */
const followExtends = (
  file: string,
  directory: string
): { readonly followed: ReadonlyArray<string>; readonly unfollowed: ReadonlyArray<string> } => {
  const findings: Array<string> = []
  const followed: Array<string> = []
  const read = new Set<string>()
  const waiting = [file]
  for (let current = waiting.pop(); current !== undefined; current = waiting.pop()) {
    if (read.has(current)) continue
    read.add(current)
    const shown = relative(directory, current)
    // Text that is not plain JSON fails as a held configuration of its own, so nothing more is read of it here.
    const parsed = plainJson(current)
    if (parsed === undefined) continue
    const written = fieldOf(parsed.value, "extends")
    const values: ReadonlyArray<unknown> = written === undefined ? [] : Array.isArray(written) ? written : [written]
    for (const value of values) {
      if (typeof value !== "string") findings.push(`${shown}: extends ${JSON.stringify(value)}, not a path`)
      else if (value.includes("\\")) {
        findings.push(
          `${shown}: extends ${value}, written with a backslash, which the test does not read as a separator`
        )
      } else if (!/^\.\.?\//u.test(value) || !/\.jsonc?$/u.test(value)) {
        findings.push(`${shown}: extends ${value}, not a relative path to a .json or .jsonc file`)
      } else if (basename(value).toLowerCase() === "package.json") {
        findings.push(`${shown}: extends ${value}, a manifest, whose npm files the compiler takes for sources`)
      } else if (!existsSync(resolve(dirname(current), value))) {
        findings.push(`${shown}: extends ${value}, which names no file`)
      } else if (basename(realOf(resolve(dirname(current), value))).toLowerCase() === "package.json") {
        findings.push(
          `${shown}: extends ${value}, a link to a manifest, whose npm files the compiler takes for sources`
        )
      } else {
        followed.push(resolve(dirname(current), value))
        waiting.push(resolve(dirname(current), value))
      }
    }
  }
  return { followed, unfollowed: findings }
}

/**
 * The file at `path` parsed as plain JSON, after any byte-order mark, as
 * `value`; undefined for text that is not plain JSON, or no file. The one
 * place the test decides what is plain JSON: each reader says what text that
 * is not means to it.
 */
const plainJson = (path: string): { readonly value: unknown } | undefined => {
  try {
    return { value: readJson(path) }
  } catch {
    return undefined
  }
}

/** Whether the file at `file` is plain JSON, after any byte-order mark. */
const isPlainJson = (file: string): boolean => plainJson(file) !== undefined

/** Whether the manifest at `file` holds npm's `files` field: a manifest that is not plain JSON holds none npm reads. */
const manifestHoldsFiles = (file: string): boolean => fieldOf(plainJson(file)?.value, "files") !== undefined

/**
 * Whether the file at `path` is a package's manifest, by its exact name.
 */
const isManifest = (path: string): boolean => /(?:^|\/)package\.json$/u.test(path)

/** The keys that make a `package.json` one too: the compiler's own, without npm's `files`. */
const manifestConfigurationKeys = configurationKeys.filter((key) => key !== "files")

/**
 * Whether the file at `path`, relative to `directory`, a package's or the
 * repository's root, is a TypeScript configuration, whatever its name: one
 * whose name `configurationName` takes; any other `.json` or `.jsonc` file
 * that holds one of `configurationKeys`, a `package.json` one of
 * `manifestConfigurationKeys`; or one that is not plain JSON, as one with a
 * comment, whose options `tsc --showConfig` gives, as the keys case's
 * `commented.json` shows.
 */
const isConfiguration = (path: string, directory: string): boolean => {
  if (configurationName.test(path)) return true
  if (!/\.jsonc?$/iu.test(path)) return false
  const keys = isManifest(path) ? manifestConfigurationKeys : configurationKeys
  const read = plainJson(join(directory, path))
  return read === undefined || keys.some((key) => fieldOf(read.value, key) !== undefined)
}

/**
 * What the TypeScript configurations that compile the package in `directory`
 * set that an MIT package's may not, as `<file>: <finding>`, each file
 * relative to the folder: an option `allowedOptions` does not hold; a `types`
 * entry `allowedTypes` does not; a `types` entry for which the configuration
 * finds no `@types` package with declarations from its own folder; each run
 * of the compiler its scripts make that the test cannot read; each file that
 * a configuration in its folder, or one its scripts name, other than an
 * extended file held in its own right under another name, lists and that is
 * no source of the package's own, as the rule reads one (`isOwnFile`),
 * outside the package or in its dependencies or built output; each held
 * configuration that is not plain JSON, and each held `package.json` that
 * holds npm's `files`; each `extends` value the test does not follow
 * (`followExtends`); and each `.ts` file of the package that no configuration
 * in its folder, or named by its scripts, lists, a file only an import
 * reaches among them. The configurations are those reached by references from
 * each configuration among the package's own files, whatever its name
 * (`isConfiguration`), from each its scripts give the compiler, and from each
 * in `starts`: the root's `tsconfig.json` and every configuration of the
 * repository that `repositoryConfigurations` finds, by its name or its keys,
 * in the repository's test. Of those, it holds each in the package's folder,
 * each a script names, each that lists a file of the package, as `tsc
 * --showConfig` gives them, and each file one of those extends; only the
 * lists of the first two kinds, and of those none that a held configuration
 * extends, wherever it sits, count for the package's files. A configuration
 * that reaches the package's files only by import, as `apps/xrio`'s reaches
 * the SDK's, is not held, and no outside program's imports are walked.
 */
const configurationFindings = (
  directory: string,
  manifest: Manifest,
  starts: ReadonlyArray<string> = []
): ReadonlyArray<string> => {
  const runs = scriptRuns(directory, manifest)
  // Whether a configuration is of the package's own work, in the package's folder or opened by a script, reads the
  // name as written, and each name a configuration is reached by is read in its turn: `tsc --showConfig` gives a
  // configuration's list from the folder of the name it is given, as the listing case's `alias.json` and `cfg-link`
  // steps show. Whether a file is the same as an extended one, or a source of the package's own, reads its real path,
  // and a manifest is read by its written name and its real one.
  const named = new Set(runs.projects)
  const waiting = [
    ...ownFiles(directory).filter((path) => isConfiguration(path, directory)).map((path) => join(directory, path)),
    ...runs.projects,
    ...starts
  ]
  const reached: Array<string> = []
  for (let file = waiting.pop(); file !== undefined; file = waiting.pop()) {
    if (reached.includes(file)) continue
    reached.push(file)
    waiting.push(...referencedBy(file, resolvedConfiguration(file)).filter((referenced) => existsSync(referenced)))
  }
  const own = realpathSync(directory)
  // A listed file is given by its real path, and a configuration by the name it is read under.
  const ofPackage = (path: string) => path.startsWith(`${directory}/`) || path.startsWith(`${own}/`)
  // A listed path to no file has no real path, so it is read as written, under either form of the package's folder.
  const ownSource = (path: string) =>
    existsSync(path) ? isOwnFile(realOf(path), own) : isOwnFile(path, directory) || isOwnFile(path, own)
  const ofOwnWork = (file: string) => ofPackage(file) || named.has(file)
  const held = new Set(
    reached.filter((file) => ofOwnWork(file) || listedBy(file, resolvedConfiguration(file)).some(ofPackage))
  )
  const extending = [...held].map((file) => followExtends(file, directory))
  // A file a held configuration extends is held in its turn, for its options, its `types` and what it extends; its
  // list counts for no file of the package, even when it sits in the package's folder.
  // Each compared by its real path, so that one extended through a link, as a workspace package's in `node_modules`,
  // is the file the walk found.
  const extendedFiles = new Set(extending.flatMap(({ followed }) => followed).map(realOf))
  // Those extended files that are not held in their own right, held now for what they set and extend, under each
  // name that reached them.
  const heldForExtending = new Set(extending.flatMap(({ followed }) => followed).filter((file) => !held.has(file)))
  const heldReal = new Set([...held].map(realOf))
  // A file of the package counts as listed only by a configuration of the package's own work, one in its folder or
  // one its scripts name, that no held configuration extends. Another held configuration, as the root's
  // `tsconfig.base.json`, is held for its options and `types`, but its list counts for no file of the package: with no
  // `files` or `include` it takes a TypeScript file in a folder below it, as `lint/Compiler.test.ts`'s case "takes, for
  // a configuration with no files or include, a TypeScript file in a folder below its own" shows.
  const listed = new Set(
    [...held].filter((file) => ofOwnWork(file) && !extendedFiles.has(realOf(file))).flatMap((file) =>
      listedBy(file, resolvedConfiguration(file))
    )
  )
  const unlisted = ownFiles(directory).filter((path) => path.endsWith(".ts") && !listed.has(join(own, path)))
  const findings: Array<string> = [...runs.unread, ...new Set(extending.flatMap(({ unfollowed }) => unfollowed))]
  for (const file of [...held, ...heldForExtending]) {
    const options = fieldOf(resolvedConfiguration(file), "compilerOptions")
    const set = typeof options === "object" && options !== null ? Object.keys(options) : []
    const typesNamed = strings(fieldOf(options, "types"))
    const shown = relative(directory, file)
    findings.push(
      ...set.filter((option) => !allowedOptions.has(option)).map((option) => `${shown}: ${option}`),
      ...typesNamed.filter((name) => !allowedTypes.has(name)).map((name) => `${shown}: types: ${name}`),
      ...typesWithoutDeclarations(dirname(file), true).filter((name) => typesNamed.includes(name)).map((name) =>
        `${shown}: types: ${name} from no @types package with declarations`
      ),
      // A held configuration is plain JSON, or the test cannot read what it writes, as its `extends`.
      ...(isPlainJson(file) ? [] : [`${shown}: not plain JSON: write it as plain JSON, which the test reads`]),
      // A held manifest that holds npm's `files` fails, as `followExtends` fails one a held configuration extends. A
      // manifest is read by its real name too, so a link to one under another name, as a script's, fails as it does.
      ...((isManifest(file) || isManifest(realOf(file))) && manifestHoldsFiles(file)
        ? [`${shown}: files, npm's list, which the compiler reads`]
        : [])
    )
    // One of the package's own, or one a script of it names, compiles what it lists into the package's program, so
    // a file it lists that is no source of the package's own, as the rule reads one, brings in imports the rule does
    // not hold to the package's declarations: one outside the package, or in its dependencies or built output.
    // An extended file's lists are checked under a name of the package's own work, as any configuration's are, except
    // for one also held in its own right under another name: a configuration that extends a file takes each of that
    // file's lists it does not set itself, which `--showConfig` then gives as its own and the test checks there, as
    // `lint/Compiler.test.ts`'s case "gives a configuration each list of the one it extends that it does not set
    // itself" shows.
    if (ofOwnWork(file) && !(heldForExtending.has(file) && heldReal.has(realOf(file)))) {
      findings.push(
        ...listedBy(file, resolvedConfiguration(file)).filter((path) => !ownSource(path)).map((path) =>
          `${shown}: lists ${relative(existsSync(path) ? own : directory, path)}, ${
            ofPackage(path) ? "in the package's dependencies or built output" : "outside the package"
          }`
        )
      )
    }
  }
  findings.push(...unlisted.map((path) => `${path}: listed by no configuration the test holds`))
  return findings.toSorted()
}

/** The files below `folder`, each by its path, following no symbolic link out of it. */
const filesBelow = (folder: string): ReadonlyArray<string> =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name)
    return entry.isDirectory() ? filesBelow(path) : [path]
  })

/**
 * Whether the `@types` package installed at `installed` carries no
 * declarations of its own: the file its manifest's `typings` or `types`
 * names, each that is given, or else its `index.d.ts`, is no `.d.ts` file in
 * its own folder; a file in its folder is a link out of it; or its manifest
 * has a `main` that is not empty or an `exports` field, through either of
 * which the compiler takes the package's entry and which the test does not
 * read, as `lint/Compiler.test.ts`'s case "takes an @types package's entry
 * through main, and through exports" shows; or a `typesVersions` target
 * outside its folder, its backslashes read as separators.
 */
const carriesNoDeclarations = (installed: string): boolean => {
  const own = realpathSync(installed)
  const inside = (path: string) => path === own || path.startsWith(`${own}/`)
  const manifest = existsSync(join(installed, "package.json")) ? readManifest(installed) : {}
  const named = [fieldOf(manifest, "typings"), fieldOf(manifest, "types")].filter((field) => field !== undefined)
  const taken = named.length === 0 ?
    [join(installed, "index.d.ts")] :
    named.map((field) => typeof field === "string" ? resolve(installed, field.replaceAll("\\", "/")) : "")
  const ownFile = (file: string) => existsSync(file) && statSync(file).isFile() && inside(realpathSync(file))
  const versions = fieldOf(manifest, "typesVersions")
  const targets = Object.values(typeof versions === "object" && versions !== null ? versions : {}).flatMap((map) =>
    Object.values(typeof map === "object" && map !== null ? map : {}).flatMap((paths: unknown) => strings(paths))
  )
  const main = fieldOf(manifest, "main")
  const linkedFolder = resolve(installed)
  const elsewhere = fieldOf(manifest, "exports") !== undefined || (main !== undefined && main !== "") ||
    targets.some((target) => {
      const path = resolve(installed, target.replaceAll("\\", "/").replaceAll("*", ""))
      return path !== linkedFolder && !path.startsWith(`${linkedFolder}/`)
    }) ||
    filesBelow(own).some((file) => !inside(realpathSync(file)))
  return elsewhere || taken.some((file) => !file.endsWith(".d.ts") || !ownFile(file))
}

/**
 * The names in `allowedTypes` whose `@types` package found from `folder`,
 * the first `node_modules/@types/<name>` in it or a folder above it, carries
 * no declarations of its own (`carriesNoDeclarations`). For a configuration
 * whose `types` names it (`failsWhenMissing`), none found fails too.
 */
const typesWithoutDeclarations = (folder: string, failsWhenMissing = false): ReadonlyArray<string> =>
  [...allowedTypes].filter((name) => {
    for (let above = folder;; above = dirname(above)) {
      const installed = join(above, "node_modules", "@types", name)
      if (existsSync(installed)) return carriesNoDeclarations(installed)
      if (dirname(above) === above) return failsWhenMissing
    }
  })

/**
 * The `@types` packages in the `node_modules/@types` folder of the package
 * at `folder` and of each folder above it, up to `top`, the file system's
 * root by default, that `declared` does not hold, each relative to `top`.
 * The compiler takes an import's types from such a package, as
 * `lint/Compiler.test.ts`'s case "takes the types of an import, of a package
 * that has none, from an @types package above the importing file" shows.
 */
const undeclaredTypes = (
  folder: string,
  declared: ReadonlySet<string>,
  top: string = parsePath(folder).root
): ReadonlyArray<string> => {
  const found: Array<string> = []
  for (let above = folder;; above = dirname(above)) {
    const types = join(above, "node_modules", "@types")
    if (existsSync(types)) {
      found.push(
        ...readdirSync(types).filter((name) => !declared.has(`@types/${name}`)).map((name) =>
          relative(top, join(types, name))
        )
      )
    }
    if (above === top || dirname(above) === above) return found.toSorted()
  }
}

/** The files of the package in `directory`, of a kind oxlint lints, that are not among `linted`: files oxlint skips. */
const skippedFiles = (directory: string, linted: ReadonlySet<string>): ReadonlyArray<string> =>
  lintedFiles(directory).map((path) => `${folderOf(directory)}/${path}`).filter((file) => !linted.has(file))

/** The rules each disable comment of the boundary in `text` turns off, comment by comment. */
const disabledRules = (text: string): ReadonlyArray<ReadonlyArray<string>> =>
  boundaryDisables(text).map(({ rules }) => rules)

/** The disable directives of the boundary in `text`, as found in `file`. */
const disablesIn = (text: string, file = "a.ts") => boundaryDisables(text).map((disable) => ({ file, disable }))

/** An override of the lint configuration: the globs it names and excludes, its rules, and whether it sets plugins. */
interface Override {
  readonly files: ReadonlyArray<string>
  readonly excludeFiles: ReadonlyArray<string>
  readonly rules: object
  readonly setsPlugins: boolean
}

/** The strings of a JSON array, or none when the value is not one. */
const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []

/** A field of a JSON object, or undefined when the value is not an object. */
const fieldOf = (value: unknown, field: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, field) : undefined

/** The overrides of a lint configuration, in order, as far as the test reads them. */
const overridesOf = (config: unknown): ReadonlyArray<Override> => {
  const overrides = fieldOf(config, "overrides")
  return (Array.isArray(overrides) ? overrides : []).map((override: unknown) => {
    return {
      files: strings(fieldOf(override, "files")),
      excludeFiles: strings(fieldOf(override, "excludeFiles")),
      rules: rulesIn(override),
      setsPlugins: fieldOf(override, "plugins") !== undefined || fieldOf(override, "jsPlugins") !== undefined
    }
  })
}

/** Whether a rule's setting turns it on as an error, which `pnpm lint` fails on: `error`, `deny` or 2. */
const isError = (setting: unknown): boolean =>
  setting === "error" || setting === "deny" || setting === 2 || (Array.isArray(setting) && isError(setting[0]))

/** Whether an override sets every rule of the boundary as an error, with the options each must have. */
const holdsTheBoundary = ({ rules }: Override): boolean =>
  boundaryRules.every((rule) => {
    const setting: unknown = Reflect.get(rules, rule)
    const options: unknown = Array.isArray(setting) ? setting.slice(1) : []
    return isError(setting)
      && JSON.stringify(withoutMessages(options)) === JSON.stringify(withoutMessages(boundaryOptions[rule]))
  })

/** Whether an override sets a rule of the boundary, under any plugin's prefix. */
const setsBoundary = ({ rules }: Override): boolean =>
  Object.keys(rules).some((rule) => boundaryNames.has(bareName(rule)))

/**
 * What in the lint configuration `config` leaves the files of the MIT
 * package in `folder` outside the boundary's rules, each said in a line;
 * none when every rule holds them. The rules hold them when the root turns
 * their plugins on, an override for the package's files sets each as an
 * error, and nothing turns one off: no override that sets one excludes the
 * files, and no later override that reaches them sets one or sets plugins.
 * Which files oxlint skips, by any ignore file or pattern, the test asks
 * oxlint itself.
 */
const looseRules = (config: unknown, folder: string): ReadonlyArray<string> => {
  const plugins = strings(fieldOf(config, "plugins"))
  const overrides = overridesOf(config)
  const covering = overrides.findIndex((override) =>
    override.files.includes(`${folder}/**`) && holdsTheBoundary(override)
  )
  return [
    ...boundaryPlugins.filter((plugin) => !plugins.includes(plugin)).map((plugin) =>
      `the root does not turn ${plugin} on`
    ),
    ...(fieldOf(config, "extends") === undefined
      ? []
      : ["the root extends another configuration, which the test does not read"]),
    ...(strings(fieldOf(config, "jsPlugins")).includes(boundaryJsPlugin)
      ? []
      : [`the root loads no ${boundaryJsPlugin}`]),
    ...(covering === -1 ? [`no override sets every rule of the boundary as an error for ${folder}/**`] : []),
    ...Object.keys(overrides[covering]?.rules ?? {}).filter((rule) =>
      boundaryNames.has(bareName(rule)) && !boundaryRules.some((own) => own === rule)
    ).map((rule) => `the boundary's override also sets ${rule}, which oxlint takes for one of its rules`),
    ...overrides.flatMap((override, index) => {
      const reached = override.files.some((glob) => reaches(glob, folder))
      return [
        ...(setsBoundary(override) && override.excludeFiles.some((glob) => reaches(glob, folder))
          ? [`override ${index} sets a rule of the boundary and excludes ${folder}'s files`]
          : []),
        ...(index > covering && reached && setsBoundary(override)
          ? [`override ${index}, after the boundary's, sets one of its rules for ${folder}'s files`]
          : []),
        ...(reached && override.setsPlugins ? [`override ${index} sets the plugins for ${folder}'s files`] : [])
      ]
    })
  ]
}

/** The overrides of a configuration being changed, as records. */
const overridesIn = (config: unknown): Array<Record<string, unknown>> => {
  const overrides = fieldOf(config, "overrides")
  return (Array.isArray(overrides) ? overrides : []).filter((override): override is Record<string, unknown> =>
    typeof override === "object" && override !== null
  )
}

/** The rules of an override being changed. */
const rulesIn = (override: unknown): object => {
  const rules = fieldOf(override, "rules")
  return typeof rules === "object" && rules !== null ? rules : {}
}

/** A copy of the repository's lint configuration, read anew, to change. */
const configurationToChange = (): Record<string, unknown> => {
  const config: unknown = lintConfiguration()
  return typeof config === "object" && config !== null ? { ...config } : {}
}

/** The override of a configuration being changed that sets the boundary's own rule. */
const boundaryOverrideIn = (config: unknown): Record<string, unknown> =>
  overridesIn(config).find((override) => "xrio/declared-imports" in rulesIn(override)) ?? {}

/** The repository's lint configuration, parsed. */
const lintConfiguration = (): unknown => JSON.parse(readFileSync(join(root, ".oxlintrc.json"), "utf8"))

/**
 * A new temporary folder reached through a symbolic link, as macOS's
 * temporary folder is, so that a case holds the test to a package folder
 * whose path is not real: `linked`, the link, and `real`, the folder.
 */
const linkedTemporaryFolder = (): { readonly real: string; readonly linked: string } => {
  const real = mkdtempSync(join(tmpdir(), "license-boundary-"))
  const linked = `${real}-link`
  symlinkSync(real, linked)
  return { real, linked }
}

/**
 * The time a test that runs the compiler or oxlint has, in place of the unit
 * project's five seconds: the repository's test and the configuration case
 * run `tsc` many times, the configuration case some twenty times and the
 * repository's test once for each configuration the repository holds, and
 * each took about 2 s in CI's image when this limit was added, on 2026-11-29,
 * so a loaded runner could take more than five.
 */
const compilerTimeout = 30_000

/** How `scriptRuns` reads a package whose one script, `build`, is `script`. */
const readScript = (script: string) => scriptRuns("/pkg", { scripts: { build: script } })

describe("The license boundary", () => {
  it("holds each MIT package's declared dependencies to licenses that let any program embed it", () => {
    const mit = mitPackages()
    assert.includeMembers(mit.map(({ manifest }) => manifest.name), ["xrio-contract", "xrio-sdk"])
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
      ["@xrio-dev/engine", "AGPL-3.0-only"],
      ["@xrio-dev/apache", "Apache-2.0"],
      ["permissive", "Apache-2.0"]
    ])
    const manifest = {
      dependencies: { "@xrio-dev/engine": "workspace:*", "@xrio-dev/apache": "workspace:*", permissive: "1.0.0" },
      devDependencies: { unknown: "1.0.0" }
    }
    assert.deepStrictEqual(
      offTheList(manifest, (name) => licenses.get(name), (name) => name.startsWith("@xrio-dev/")),
      [
        { field: "dependencies", name: "@xrio-dev/engine", license: "AGPL-3.0-only" },
        { field: "dependencies", name: "@xrio-dev/apache", license: "Apache-2.0" },
        { field: "devDependencies", name: "unknown", license: "none" }
      ]
    )
  })

  it("holds every MIT package's files to the rules that refuse an undeclared import and the loaders no import names", {
    timeout: compilerTimeout
  }, () => {
    const linted = lintedByOxlint()
    const starts = [join(root, "tsconfig.json"), ...repositoryConfigurations(root)]
    assert.deepStrictEqual(repositoryLinks(root), [], "a link in the repository that the walk would not follow")
    assert.deepStrictEqual(unreadAtRoot(root), [], "a configuration file at the root that the test does not read")
    for (const { directory, manifest } of mitPackages()) {
      assert.deepStrictEqual(looseRules(lintConfiguration(), folderOf(directory)), [], manifest.name)
      assert.deepStrictEqual(nestedChanges(directory), [], `${manifest.name}: a nested file sets what it reads`)
      assert.deepStrictEqual(skippedFiles(directory, linted), [], `${manifest.name}: oxlint skips these files`)
      assert.deepStrictEqual(
        nonTsFiles(directory),
        [],
        `${manifest.name}: an MIT package's source is .ts files`
      )
      assert.deepStrictEqual(
        unexpectedFiles(directory),
        [],
        `${manifest.name}: an MIT package holds only .ts, .json and .jsonc files, LICENSE, NOTICE, README.md and CHANGELOG.md, and a <name>.license file beside any of these named <name>`
      )
      assert.deepStrictEqual(
        configurationFindings(directory, manifest, starts),
        [],
        `${manifest.name}: a TypeScript configuration sets what an MIT package's may not`
      )
      assert.deepStrictEqual(
        typesWithoutDeclarations(directory),
        [],
        `${manifest.name}: an @types package of a name its configurations may give carries no declarations`
      )
      assert.deepStrictEqual(
        undeclaredTypes(directory, declaredBy(manifest)),
        [],
        `${manifest.name}: the compiler can take types from an @types package it does not declare`
      )
      assert.deepStrictEqual(
        configurationAbove(root, folderOf(directory)),
        [],
        `${manifest.name}: a file above its folder sets what oxlint reads`
      )
      const found = lintedFiles(directory).flatMap((path) =>
        boundaryDisables(readFileSync(join(directory, path), "utf8")).map((disable) => ({
          file: `${folderOf(directory)}/${path}`,
          disable
        }))
      )
      assert.deepStrictEqual(
        unallowedDisables(found, allowedDisables),
        [],
        `${manifest.name}: a disable comment turns a rule of the boundary off`
      )
    }
  })

  it("finds each disable comment that turns a rule of the boundary off, read whole, and allows each listed once", () => {
    assert.deepStrictEqual(
      [
        "// oxlint-disable-next-line no-restricted-imports -- its hook loads nothing",
        "/* eslint-disable */",
        "// oxlint-disable-line eslint/no-eval",
        "/* oxlint-disable xrio/declared-imports, no-control-regex */",
        "// eslint-disable-next-line typescript/no-implied-eval -- why",
        "// oxlint-disable-next-line no-control-regex -- the NUL is what it finds.",
        "// oxlint-disable-next-line typescript/unbound-method",
        "// a note on oxlint-disable xrio/declared-imports, counted though it is no directive"
      ].map(disabledRules),
      [
        [["no-restricted-imports"]],
        [["*"]],
        [["no-eval"]],
        [["declared-imports"]],
        [[
          "no-implied-eval"
        ]],
        [],
        [],
        [["declared-imports"]]
      ]
    )
    assert.deepStrictEqual(
      disabledRules("/* oxlint-disable typescript/unbound-method */ /* oxlint-disable xrio/declared-imports */"),
      // The first directive's line reading takes in the second comment's text, which can only find more.
      [["declared-imports"], ["declared-imports"]],
      "two comments on one line"
    )
    assert.deepStrictEqual(
      disabledRules("/* oxlint-disable typescript/unbound-method,\n   xrio/declared-imports */"),
      [["declared-imports"]],
      "a rule list across lines"
    )
    assert.deepStrictEqual(
      disabledRules("// oxlint-disable-next-line typescript/unbound-method */, xrio/declared-imports"),
      [["declared-imports"]],
      "a `*/` in a line comment"
    )
    assert.deepStrictEqual(
      disabledRules(
        [
          `export const resultFiles = "results/*.json"`,
          "// oxlint-disable-next-line xrio/declared-imports",
          `export { parse } from "yaml"`,
          "/** The results of a Batch, read. */"
        ].join("\n")
      ),
      [["declared-imports"]],
      "a `/*` in a string before it"
    )
    assert.deepStrictEqual(
      disabledRules(`export const engine = "http://127.0.0.1" /* oxlint-disable xrio/declared-imports */`),
      [["declared-imports"]],
      "a `//` in a string before it"
    )
    assert.deepStrictEqual(
      disabledRules("// oxlint-disable-next-line xrio/declared-imports because the hook needs it"),
      [["declared-imports"]],
      "a reason after a space, which oxlint takes with the rule's name"
    )
    assert.deepStrictEqual(
      disabledRules("/* oxlint-disable xrio/declared-imports no-control-regex */"),
      [["declared-imports"]],
      "rules apart by a space"
    )
    assert.deepStrictEqual(
      disabledRules(`// oxlint-disable\u2028export { parse } from "yaml"`),
      [["*"]],
      "a directive that names no rule, ended by U+2028"
    )
    assert.deepStrictEqual(
      disabledRules(`// oxlint-disable\rexport { parse } from "yaml"`),
      [["*"]],
      "a directive that names no rule, ended by a carriage return"
    )
    const listed = "// oxlint-disable-next-line no-restricted-imports -- why"
    const allowances = [{ file: "a.ts", line: listed, next: `import { registerHooks } from "node:module"` }]
    const once = disablesIn(`${listed}\nimport { registerHooks } from "node:module"\n`)
    assert.deepStrictEqual(unallowedDisables(once, allowances), [])
    assert.deepStrictEqual(unallowedDisables([...once, ...once], allowances), [`a.ts: ${listed}`], "a second copy")
    assert.deepStrictEqual(
      unallowedDisables(disablesIn(`${listed}\nimport { registerHooks } from "node:module"\n`, "b.ts"), allowances),
      [`b.ts: ${listed}`],
      "the same in another file"
    )
    assert.deepStrictEqual(
      unallowedDisables(
        disablesIn(
          `${listed}\nimport { registerHooks } from "node:module"\rimport { createRequire } from "node:module"\n`
        ),
        allowances
      ),
      [`a.ts: ${listed}`],
      "a second statement joined to the allowed line by a carriage return, which oxlint's next line takes in"
    )
    assert.deepStrictEqual(
      unallowedDisables(
        disablesIn(`${listed}\nimport { createRequire, registerHooks } from "node:module"\n`),
        allowances
      ),
      [`a.ts: ${listed}`],
      "a changed line under it"
    )
    assert.deepStrictEqual(unallowedDisables(disablesIn("/* oxlint-disable no-restricted-imports */"), allowances), [
      "a.ts: /* oxlint-disable no-restricted-imports */"
    ], "a wider one")
    const folder = mkdtempSync(join(tmpdir(), "license-boundary-"))
    try {
      for (const path of ["src/deep", "src/.hidden", "src/deep/node_modules/x", "node_modules/x", "dist"]) {
        mkdirSync(join(folder, path), { recursive: true })
      }
      for (
        const path of [
          "src/deep/a.ts",
          "src/.hidden/b.mts",
          "src/g.vue",
          "src/c.md",
          "src/deep/node_modules/x/d.js",
          "node_modules/x/e.js",
          "dist/f.js"
        ]
      ) {
        writeFileSync(join(folder, path), "")
      }
      assert.deepStrictEqual(lintedFiles(folder).toSorted(), ["src/.hidden/b.mts", "src/deep/a.ts", "src/g.vue"])
    } finally {
      rmSync(folder, { recursive: true })
    }
  })

  it("finds each file of a package of a kind an MIT package may not hold, as git lists them", () => {
    const folder = mkdtempSync(join(tmpdir(), "license-boundary-"))
    try {
      mkdirSync(join(folder, "src"))
      for (
        const path of [
          "src/a.ts",
          "b.json",
          "c.jsonc",
          "LICENSE",
          "NOTICE",
          "README.md",
          "CHANGELOG.md",
          "check.cfg",
          "src/notes.txt",
          // A `.license` file beside the file of an allowed kind that it names, beside no file, and beside a file of
          // another kind.
          "b.json.license",
          "c.jsonc.license",
          "src/alone.json.license",
          "check.cfg.license"
        ]
      ) {
        writeFileSync(join(folder, path), "")
      }
      // With no git checkout, the package's own files are read.
      assert.deepStrictEqual(unexpectedFiles(folder).toSorted(), [
        "check.cfg",
        "check.cfg.license",
        "src/alone.json.license",
        "src/notes.txt"
      ])
      // In a checkout, what git lists: an untracked file fails nothing, and an added one does; a `.license` file
      // passes only beside its file as git lists it.
      assert.strictEqual(spawnSync("git", ["init", "-q"], { cwd: folder }).status, 0, "git init")
      assert.strictEqual(
        spawnSync("git", ["add", "src/a.ts", "b.json", "b.json.license", "c.jsonc.license", "check.cfg"], {
          cwd: folder
        }).status,
        0,
        "git add"
      )
      assert.deepStrictEqual(unexpectedFiles(folder).toSorted(), ["c.jsonc.license", "check.cfg"])
    } finally {
      rmSync(folder, { recursive: true })
    }
  })

  it("finds each file of a package that is not a .ts file", () => {
    const folder = mkdtempSync(join(tmpdir(), "license-boundary-"))
    try {
      for (const path of ["src", "test/deep", "dist", "node_modules/x"]) {
        mkdirSync(join(folder, path), { recursive: true })
      }
      for (
        const path of [
          "src/index.ts",
          "src/types.d.ts",
          "src/module.mts",
          "src/module.cts",
          "src/view.tsx",
          "src/a.js",
          "test/deep/b.mjs",
          "src/c.vue"
        ]
      ) {
        writeFileSync(join(folder, path), "")
      }
      writeFileSync(join(folder, "dist", "index.js"), "")
      writeFileSync(join(folder, "node_modules", "x", "index.js"), "")
      assert.deepStrictEqual(nonTsFiles(folder).toSorted(), [
        "src/a.js",
        "src/c.vue",
        "src/module.cts",
        "src/module.mts",
        "src/view.tsx",
        "test/deep/b.mjs"
      ])
    } finally {
      rmSync(folder, { recursive: true })
    }
  })

  it("finds each option of a TypeScript configuration an MIT package's may not set, as the compiler resolves it", {
    timeout: compilerTimeout
  }, () => {
    // Through a link, so that each finding of a listed file is shown from the package's real path.
    const { real, linked: outer } = linkedTemporaryFolder()
    const folder = join(outer, "pkg")
    try {
      for (
        const path of [
          "pkg/src",
          "pkg/test",
          "pkg/type-tests",
          "pkg/dist",
          "pkg/other",
          "shared",
          "slashed",
          "scripted",
          "refd",
          "deep",
          "pkg/node_modules/@fixture/base"
        ]
      ) {
        mkdirSync(join(outer, path), { recursive: true })
      }
      for (
        const path of [
          "pkg/src/index.ts",
          "pkg/test/index.test.ts",
          "pkg/type-tests/Probe.ts",
          "pkg/other/index.ts",
          "shared/index.ts",
          "scripted/index.ts"
        ]
      ) {
        writeFileSync(join(outer, path), "export const a = 1\n")
      }
      const base = join(folder, "node_modules", "@fixture", "base")
      writeFileSync(join(base, "package.json"), JSON.stringify({ name: "@fixture/base" }))
      // The package's own `@types/node`, with declarations, for the configurations whose `types` name it.
      mkdirSync(join(folder, "node_modules", "@types", "node"), { recursive: true })
      writeFileSync(join(folder, "node_modules", "@types", "node", "index.d.ts"), "")
      writeFileSync(join(base, "tsconfig.json"), JSON.stringify({ compilerOptions: { checkJs: true } }))
      const configurations: Record<string, unknown> = {
        "pkg/base.json": { compilerOptions: { checkJs: true } },
        "pkg/tsconfig.src.json": { compilerOptions: { allowJs: true } },
        "pkg/test/tsconfig.json": { extends: "../base.json" },
        "pkg/tsconfig.absolute.json": { extends: join(folder, "base.json") },
        "pkg/tsconfig.package.json": { extends: "@fixture/base/tsconfig.json" },
        "pkg/jsconfig.json": { compilerOptions: { noEmit: false } },
        "pkg/tsconfig.paths.json": { compilerOptions: { paths: { listed: ["../../node_modules/yaml"] } } },
        "pkg/tsconfig.types.json": { compilerOptions: { types: ["node", "other"] } },
        // Outside the package, so found by nothing but what names them: read only through a reference, by its path,
        // and by a folder, for its tsconfig.json.
        "pkg/tsconfig.refers.json": {
          files: [],
          references: [{ path: "../refd/typecheck.json" }, { path: "../shared" }, {
            path: "..\\slashed\\typecheck.json"
          }]
        },
        // Read only through a reference written with backslashes.
        "slashed/typecheck.json": { compilerOptions: { noImplicitAny: false }, include: ["../pkg/other"] },
        "refd/typecheck.json": { compilerOptions: { importHelpers: true }, include: ["../pkg/other"] },
        "shared/tsconfig.json": { compilerOptions: { jsx: "react-jsx" }, include: [".", "../pkg/src"] },
        // Read only through the root's references, one a step further, the other compiling a file of the package.
        "tsconfig.json": { files: [], references: [{ path: "projects.json" }, { path: "root.json" }] },
        "projects.json": { files: [], references: [{ path: "deep/src.config.json" }] },
        "deep/src.config.json": {
          compilerOptions: { rootDirs: ["../pkg/src", "../../node_modules/yaml/dist"] },
          include: ["../pkg/src"]
        },
        "root.json": { compilerOptions: { paths: { effect: ["node_modules/yaml"] } }, include: ["pkg/type-tests"] },
        // Read only through a script, quoted in whole or in part, or by `--project`.
        "scripted/quoted.json": {
          compilerOptions: { typeRoots: ["../../node_modules/@types"] },
          include: ["../pkg/src"]
        },
        "scripted/scripted.json": { compilerOptions: { resolveJsonModule: true }, include: ["../pkg/src"] },
        "scripted/continued.json": { compilerOptions: { noEmitOnError: true }, include: ["../pkg/src"] },
        // Named by a script alone, and listing no file of the package, so held only because the script names it.
        "scripted/own.json": { compilerOptions: { importHelpers: true }, include: ["."] },
        "pkg/dist/tsconfig.json": { compilerOptions: { allowJs: true } }
      }
      for (const [path, configuration] of Object.entries(configurations)) {
        writeFileSync(join(outer, path), JSON.stringify(configuration))
      }
      // A configuration with a comment and a trailing comma fails as a held configuration that is not plain JSON.
      writeFileSync(
        join(folder, "tsconfig.json"),
        `{\n  // the package's own\n  "compilerOptions": { "strict": true, "types": ["node"], },\n}\n`
      )
      const manifest = {
        scripts: {
          build: `tsc -p "../scripted/quoted.json" && tsc --project '../scripted/script'ed.json && tsc -p .`,
          equals: "tsc --project=../scripted/scripted.json",
          moved: "cd test && tsc -p tsconfig.json",
          group: "{ cd test; tsc -p tsconfig.json; }",
          shell: "sh -c 'cd test && tsc -p tsconfig.json'",
          env: "env -C test tsc -p tsconfig.json",
          pnpm: "pnpm --dir test exec tsc -p tsconfig.json",
          builtin: "command cd test && tsc -p tsconfig.json",
          stacked: "pushd test && tsc -p tsconfig.json",
          continued: "tsc -p \\\n  ../scripted/continued.json",
          inside: "tsc -p ../scripted/contin\\\nued.json",
          spelled: "t''sc -p tsconfig.json --importHelpers",
          lint: "oxlint .",
          own: "tsc -p ../scripted/own.json",
          check: "tsc -b tsconfig.json",
          emit: "tsc -p tsconfig.json --importHelpers"
        }
      }
      // `tsc --showConfig` gives `allowJs` for a `checkJs` and for a `jsconfig.json`, as these findings show.
      assert.deepStrictEqual(
        configurationFindings(folder, manifest, [join(outer, "tsconfig.json")]),
        [
          "../root.json: paths",
          "../shared/tsconfig.json: jsx",
          "jsconfig.json: allowJs",
          "jsconfig.json: maxNodeModuleJsDepth",
          "jsconfig.json: noEmit",
          "../refd/typecheck.json: importHelpers",
          "../slashed/typecheck.json: noImplicitAny",
          "../scripted/own.json: importHelpers",
          // A script of the package names it, and it lists a file outside the package.
          "../scripted/own.json: lists ../scripted/index.ts, outside the package",
          "../scripted/quoted.json: typeRoots",
          "script check: tsc -b tsconfig.json",
          "script emit: tsc -p tsconfig.json --importHelpers",
          "script equals: tsc --project=../scripted/scripted.json",
          "script moved: cd test && tsc -p tsconfig.json",
          "script group: { cd test; tsc -p tsconfig.json; }",
          "script shell: sh -c 'cd test && tsc -p tsconfig.json'",
          "script env: env -C test tsc -p tsconfig.json",
          "script pnpm: pnpm --dir test exec tsc -p tsconfig.json",
          "script builtin: command cd test && tsc -p tsconfig.json",
          "script stacked: pushd test && tsc -p tsconfig.json",
          "script spelled: t''sc -p tsconfig.json --importHelpers",
          // A configuration by another name in the package, as the one the others extend, is found and held.
          "base.json: allowJs",
          "base.json: checkJs",
          "../scripted/continued.json: noEmitOnError",
          "../scripted/scripted.json: resolveJsonModule",
          "../deep/src.config.json: rootDirs",
          "test/tsconfig.json: allowJs",
          "test/tsconfig.json: checkJs",
          "tsconfig.absolute.json: allowJs",
          "tsconfig.absolute.json: checkJs",
          // An `extends` the test does not follow: an absolute path, and a package's name.
          `tsconfig.absolute.json: extends ${join(folder, "base.json")}, not a relative path to a .json or .jsonc file`,
          "tsconfig.package.json: allowJs",
          "tsconfig.package.json: checkJs",
          "tsconfig.package.json: extends @fixture/base/tsconfig.json, not a relative path to a .json or .jsonc file",
          "tsconfig.json: not plain JSON: write it as plain JSON, which the test reads",
          "tsconfig.paths.json: paths",
          "tsconfig.src.json: allowJs",
          "tsconfig.types.json: types: other"
        ].toSorted()
      )
      // With no script and no root, what only they reach outside the package is not read; what the package's own
      // references reach is.
      const unnamed = configurationFindings(folder, {})
      assert.deepStrictEqual(
        unnamed.filter((finding) => /^(?:\.\.\/(?:root|scripted|deep)\/?|script )/u.test(finding)),
        []
      )
      assert.includeMembers([...unnamed], ["../refd/typecheck.json: importHelpers", "../shared/tsconfig.json: jsx"])
    } finally {
      rmSync(outer)
      rmSync(real, { recursive: true })
    }
  })

  it("follows a configuration's extends only by a relative path to a .json or .jsonc file not named package.json", () => {
    const folder = mkdtempSync(join(tmpdir(), "license-boundary-"))
    try {
      const files: Record<string, string> = {
        // An array, each value by the same rule.
        "held.json": JSON.stringify({
          extends: [
            "./chain.json",
            "./base",
            "base.json",
            "../package.json",
            ".\\base.json",
            "./Package.json",
            "./tsconfig.base.jsonc"
          ]
        }),
        // Read in its turn: it extends a manifest.
        "chain.json": JSON.stringify({ extends: "./package.json" }),
        "tsconfig.base.jsonc": JSON.stringify({ compilerOptions: {} }),
        "numeric.json": JSON.stringify({ extends: 1 }),
        "commented.json": `{\n  // a comment\n  "extends": "./tsconfig.base.jsonc"\n}\n`,
        "plain.json": JSON.stringify({ extends: "./tsconfig.base.jsonc" })
      }
      for (const [path, text] of Object.entries(files)) writeFileSync(join(folder, path), text)
      const held = followExtends(join(folder, "held.json"), folder)
      assert.deepStrictEqual(held.followed, [join(folder, "chain.json"), join(folder, "tsconfig.base.jsonc")])
      assert.deepStrictEqual(held.unfollowed.toSorted(), [
        "chain.json: extends ./package.json, a manifest, whose npm files the compiler takes for sources",
        "held.json: extends ../package.json, a manifest, whose npm files the compiler takes for sources",
        "held.json: extends ./Package.json, a manifest, whose npm files the compiler takes for sources",
        "held.json: extends ./base, not a relative path to a .json or .jsonc file",
        "held.json: extends .\\base.json, written with a backslash, which the test does not read as a separator",
        "held.json: extends base.json, not a relative path to a .json or .jsonc file"
      ])
      assert.deepStrictEqual(followExtends(join(folder, "numeric.json"), folder).unfollowed, [
        "numeric.json: extends 1, not a path"
      ])
      // Text that is not plain JSON is not read here: it fails as a held configuration of its own.
      assert.deepStrictEqual(followExtends(join(folder, "commented.json"), folder).unfollowed, [])
      assert.strictEqual(isPlainJson(join(folder, "commented.json")), false)
      assert.deepStrictEqual(followExtends(join(folder, "plain.json"), folder).unfollowed, [])
      // A path to no file.
      writeFileSync(join(folder, "missing.json"), JSON.stringify({ extends: "./gone.json" }))
      assert.deepStrictEqual(followExtends(join(folder, "missing.json"), folder).unfollowed, [
        "missing.json: extends ./gone.json, which names no file"
      ])
      // A `.json` name that is a link to a manifest, as one in `node_modules` may be, is the manifest.
      writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "x", files: ["src/index.ts"] }))
      mkdirSync(join(folder, "node_modules"))
      symlinkSync(join(folder, "package.json"), join(folder, "node_modules", "manifest.json"))
      writeFileSync(join(folder, "linked.json"), JSON.stringify({ extends: "./node_modules/manifest.json" }))
      assert.deepStrictEqual(followExtends(join(folder, "linked.json"), folder), {
        followed: [],
        unfollowed: [
          "linked.json: extends ./node_modules/manifest.json, a link to a manifest, whose npm files the compiler takes for sources"
        ]
      })
    } finally {
      rmSync(folder, { recursive: true })
    }
  })

  it("finds a configuration of a package by its keys or its form, whatever its name", {
    timeout: compilerTimeout
  }, () => {
    const outer = mkdtempSync(join(tmpdir(), "license-boundary-"))
    const folder = join(outer, "pkg")
    try {
      mkdirSync(join(folder, "src"), { recursive: true })
      writeFileSync(join(folder, "src", "index.ts"), "export const a = 1\n")
      writeFileSync(join(folder, "tsconfig.json"), JSON.stringify({ include: ["src"] }))
      writeFileSync(join(outer, "loose.json"), JSON.stringify({ compilerOptions: { importHelpers: true } }))
      writeFileSync(
        join(outer, "outside.json"),
        JSON.stringify({ compilerOptions: { paths: {} }, include: ["pkg/src"] })
      )
      const found: Record<string, string> = {
        // Not plain JSON, whose option `tsc --showConfig` gives, as the findings below show.
        "commented.json": `{\n  // a comment\n  "compilerOptions": { "noEmitOnError": true }\n}\n`,
        "build.jsonc": `{\n  // a comment\n  "compilerOptions": { "resolveJsonModule": true }\n}\n`,
        // An extension in another case: one found by its keys, whose option `tsc --showConfig` gives, and one with
        // none, found by its name.
        "preview.JSON": JSON.stringify({ compilerOptions: { allowUnreachableCode: true } }),
        "tsconfig.preview.JSON": JSON.stringify({}),
        // An `extends` alone, of a configuration outside the package that sets an option.
        "loose.json": JSON.stringify({ extends: "../loose.json" }),
        // A `references` alone, to a configuration outside the package that lists its files and sets an option.
        "projects.json": JSON.stringify({ references: [{ path: "../outside.json" }] }),
        // An `exclude` alone.
        "exclude.json": JSON.stringify({ exclude: ["dist"] }),
        // Each other root key alone.
        "save.json": JSON.stringify({ compileOnSave: true }),
        "acquisition.json": JSON.stringify({ typeAcquisition: {} }),
        "watch.json": JSON.stringify({ watchOptions: {} }),
        "build.json": JSON.stringify({ buildOptions: {} }),
        // A manifest's name in another case is no manifest, so its `files` makes it a configuration.
        "Package.json": JSON.stringify({ name: "x", files: ["src/index.ts"] }),
        // Plain JSON with none of the keys is no configuration.
        "data.json": JSON.stringify({ name: "data", version: "1.0.0" })
      }
      for (const [path, text] of Object.entries(found)) writeFileSync(join(folder, path), text)
      assert.deepStrictEqual(
        Object.keys(found).filter((path) => !isConfiguration(path, folder)),
        ["data.json"]
      )
      assert.deepStrictEqual(configurationFindings(folder, {}), [
        // The configuration `loose.json` extends is held in its turn.
        "../loose.json: importHelpers",
        "../outside.json: paths",
        "build.jsonc: not plain JSON: write it as plain JSON, which the test reads",
        "build.jsonc: resolveJsonModule",
        "commented.json: noEmitOnError",
        "commented.json: not plain JSON: write it as plain JSON, which the test reads",
        "loose.json: importHelpers",
        "preview.JSON: allowUnreachableCode"
      ])
    } finally {
      rmSync(outer, { recursive: true })
    }
  })

  it("finds each link in the repository that leads to a folder or bears a configuration's name", () => {
    const base = mkdtempSync(join(tmpdir(), "license-boundary-"))
    try {
      for (const path of ["infra/ts", "node_modules/x"]) mkdirSync(join(base, path), { recursive: true })
      writeFileSync(join(base, "infra", "preview.cfg"), "{}")
      writeFileSync(join(base, "infra", "notes.md"), "")
      symlinkSync(join(base, "infra", "ts"), join(base, "configs"))
      symlinkSync(join(base, "infra", "preview.cfg"), join(base, "tsconfig.preview.json"))
      symlinkSync(join(base, "infra", "notes.md"), join(base, "AGENTS.md"))
      symlinkSync(join(base, "infra", "ts"), join(base, "node_modules", "x", "linked"))
      assert.deepStrictEqual(repositoryLinks(base).toSorted(), ["configs", "tsconfig.preview.json"])
    } finally {
      rmSync(base, { recursive: true })
    }
  })

  it("reads a script as the shell does, its quotes and continuations included", () => {
    // Inside single quotes the shell keeps a backslash and line feed, and a `;`, as part of the word, and the test
    // then reads the backslash as a separator.
    assert.deepStrictEqual(readScript("tsc -p 'contin\\\nued.json'").projects, ["/pkg/contin/\nued.json"])
    assert.deepStrictEqual(readScript("tsc -p '..\\configs\\preview.json'").projects, ["/configs/preview.json"])
    assert.deepStrictEqual(readScript("tsc -p 'semi;colon.json'").projects, ["/pkg/semi;colon.json"])
    // Outside quotes, and inside double quotes, it removes a backslash and the line feed after it.
    assert.deepStrictEqual(readScript("tsc -p contin\\\nued.json").projects, ["/pkg/continued.json"])
    assert.deepStrictEqual(readScript(`tsc -p "contin\\\nued.json"`).projects, ["/pkg/continued.json"])
    // A backslash outside quotes is taken off, so the shell's t\sc is tsc, read and refused for its option.
    assert.deepStrictEqual(readScript("t\\sc -p tsconfig.json --importHelpers").unread, [
      "script build: t\\sc -p tsconfig.json --importHelpers"
    ])
    // An escaped character outside quotes is that character alone, as an escaped space.
    assert.deepStrictEqual(readScript("tsc -p with\\ space.json").projects, ["/pkg/with space.json"])
    // Inside double quotes a backslash is taken off before `$`, so the word is a literal `$`, and the script still
    // expands nothing: a `$` the shell would expand is one the test cannot read.
    assert.deepStrictEqual(readScript(`tsc -p "dir\\$name.json"`).projects, ["/pkg/dir$name.json"])
    assert.deepStrictEqual(readScript("tsc -p $PWD/tsconfig.build.json"), {
      projects: [],
      unread: ["script build: tsc -p $PWD/tsconfig.build.json"]
    })
    assert.deepStrictEqual(readScript(`tsc -p "$PWD/tsconfig.build.json"`), {
      projects: [],
      unread: [`script build: tsc -p "$PWD/tsconfig.build.json"`]
    })
    assert.deepStrictEqual(readScript("tsc -p `pwd`/tsconfig.build.json"), {
      projects: [],
      unread: ["script build: tsc -p `pwd`/tsconfig.build.json"]
    })
    assert.deepStrictEqual(readScript("tsc -p tsconfig.*.json"), {
      projects: [],
      unread: ["script build: tsc -p tsconfig.*.json"]
    })
    assert.deepStrictEqual(readScript("tsc -p ~/tsconfig.json"), {
      projects: [],
      unread: ["script build: tsc -p ~/tsconfig.json"]
    })
    // `-P` and `--PROJECT` name a configuration as `-p` does.
    assert.deepStrictEqual(readScript("tsc -P tsconfig.build.json").projects, ["/pkg/tsconfig.build.json"])
    assert.deepStrictEqual(readScript("tsc --PROJECT tsconfig.build.json").projects, ["/pkg/tsconfig.build.json"])
    // It takes an option's name after one dash or two, so `-project` and `--p` do too.
    assert.deepStrictEqual(readScript("tsc -project tsconfig.build.json").projects, ["/pkg/tsconfig.build.json"])
    assert.deepStrictEqual(readScript("tsc --p tsconfig.build.json").projects, ["/pkg/tsconfig.build.json"])
    // A quoted number before a redirection is a word, so `'2026'` is the project, as the shell passes it.
    assert.deepStrictEqual(readScript("tsc -p '2026'>/dev/null").projects, ["/pkg/2026"])
    // A redirection and its file are not passed, so the run still names one configuration.
    assert.deepStrictEqual(readScript("tsc -p tsconfig.build.json>/dev/null").projects, ["/pkg/tsconfig.build.json"])
    assert.deepStrictEqual(readScript("tsc -p tsconfig.build.json 2>&1 > build.log").projects, [
      "/pkg/tsconfig.build.json"
    ])
    // A `#` that starts a word begins a comment, which the shell does not pass.
    assert.deepStrictEqual(readScript("tsc -p tsconfig.build.json # build the package").projects, [
      "/pkg/tsconfig.build.json"
    ])
    // Only a space or a tab parts words, as the shell parts them; a no-break space is part of a word.
    assert.deepStrictEqual(readScript("tsc -p tsconfig.build.json\u00a0").projects, ["/pkg/tsconfig.build.json\u00a0"])
    // A separator outside quotes splits commands, so a `;` there makes two, the second no run of `tsc`.
    assert.deepStrictEqual(readScript("tsc -p semi;colon.json"), {
      projects: [],
      unread: ["script build: tsc -p semi;colon.json"]
    })
  })

  it(
    "finds each .ts file of a package that no configuration the test holds lists",
    { timeout: compilerTimeout },
    () => {
      // Through a link, so that each finding of a listed file is shown from the package's real path.
      const { real, linked: outer } = linkedTemporaryFolder()
      const folder = join(outer, "pkg")
      try {
        for (const path of ["pkg/src", "pkg/type-tests", "pkg/dist"]) {
          mkdirSync(join(outer, path), { recursive: true })
        }
        for (const path of ["pkg/src/types.d.ts", "pkg/type-tests/Probe.ts", "pkg/dist/index.ts"]) {
          writeFileSync(join(outer, path), "export const a = 1\n")
        }
        // A declaration file a listed one references is not listed itself, and so fails until a configuration lists it.
        mkdirSync(join(folder, "types"))
        writeFileSync(join(folder, "types", "extra.d.ts"), "declare const extra: 1\n")
        writeFileSync(
          join(folder, "src", "index.ts"),
          `/// <reference path="../types/extra.d.ts" />\nexport const a = extra\n`
        )
        writeFileSync(join(folder, "tsconfig.json"), JSON.stringify({ include: ["src"] }))
        assert.deepStrictEqual(configurationFindings(folder, {}), [
          "type-tests/Probe.ts: listed by no configuration the test holds",
          "types/extra.d.ts: listed by no configuration the test holds"
        ])
        // One in the package's folder that lists a file outside it, or in its own built output or dependencies, which
        // no rule reads, brings that file's imports in, and fails.
        mkdirSync(join(outer, "types"))
        writeFileSync(join(outer, "types", "shared.d.ts"), "declare const shared: 1\n")
        mkdirSync(join(folder, "dist"), { recursive: true })
        writeFileSync(join(folder, "dist", "globals.d.ts"), "declare const built: 1\n")
        mkdirSync(join(folder, "node_modules", "x"), { recursive: true })
        writeFileSync(join(folder, "node_modules", "x", "index.d.ts"), "declare const installed: 1\n")
        writeFileSync(
          join(folder, "tsconfig.wide.json"),
          JSON.stringify({ files: ["dist/globals.d.ts", "node_modules/x/index.d.ts"], include: ["src", "../types"] })
        )
        assert.deepStrictEqual(configurationFindings(folder, {}), [
          "tsconfig.wide.json: lists ../types/shared.d.ts, outside the package",
          "tsconfig.wide.json: lists dist/globals.d.ts, in the package's dependencies or built output",
          "tsconfig.wide.json: lists node_modules/x/index.d.ts, in the package's dependencies or built output",
          "type-tests/Probe.ts: listed by no configuration the test holds",
          "types/extra.d.ts: listed by no configuration the test holds"
        ])
        rmSync(join(folder, "tsconfig.wide.json"))
        rmSync(join(folder, "dist", "globals.d.ts"))
        rmSync(join(folder, "node_modules", "x"), { recursive: true })
        // A configuration outside the package that lists the files is held, for its options, but covers none of them:
        // only the package's own work does.
        writeFileSync(join(outer, "tsconfig.json"), JSON.stringify({ include: ["pkg/type-tests", "pkg/types"] }))
        assert.deepStrictEqual(configurationFindings(folder, {}, [join(outer, "tsconfig.json")]), [
          "type-tests/Probe.ts: listed by no configuration the test holds",
          "types/extra.d.ts: listed by no configuration the test holds"
        ])
        // So a root configuration with no list of its own, as the repository's `tsconfig.base.json`, which takes the
        // package's TypeScript files and which the walk finds by its name, covers no file of the package: with the
        // package's own configuration emptied, each of its files fails. The emptied one has a name of its own, since
        // the test reads each configuration once.
        writeFileSync(join(outer, "tsconfig.base.json"), JSON.stringify({ compilerOptions: {} }))
        rmSync(join(folder, "tsconfig.json"))
        writeFileSync(join(folder, "tsconfig.empty.json"), JSON.stringify({ files: [] }))
        assert.deepStrictEqual(configurationFindings(folder, {}, repositoryConfigurations(outer)), [
          "src/index.ts: listed by no configuration the test holds",
          "src/types.d.ts: listed by no configuration the test holds",
          "type-tests/Probe.ts: listed by no configuration the test holds",
          "types/extra.d.ts: listed by no configuration the test holds"
        ])
        rmSync(join(outer, "tsconfig.base.json"))
        rmSync(join(folder, "tsconfig.empty.json"))
        writeFileSync(join(folder, "tsconfig.json"), JSON.stringify({ include: ["src"] }))
        // A base in the package's own folder that one of its configurations extends covers no file either, though the
        // walk also finds it there.
        writeFileSync(join(folder, "tsconfig.base.json"), JSON.stringify({ compilerOptions: {}, exclude: ["dist"] }))
        writeFileSync(
          join(folder, "tsconfig.local.json"),
          JSON.stringify({ extends: "./tsconfig.base.json", include: ["src"] })
        )
        assert.deepStrictEqual(configurationFindings(folder, {}), [
          "type-tests/Probe.ts: listed by no configuration the test holds",
          "types/extra.d.ts: listed by no configuration the test holds"
        ])
        // So does the same base extended through a link to the package, as a workspace package's in `node_modules`.
        rmSync(join(folder, "tsconfig.local.json"))
        mkdirSync(join(folder, "node_modules"), { recursive: true })
        symlinkSync(folder, join(folder, "node_modules", "self"))
        writeFileSync(
          join(folder, "tsconfig.linked.json"),
          JSON.stringify({ extends: "./node_modules/self/tsconfig.base.json", include: ["src"] })
        )
        assert.deepStrictEqual(configurationFindings(folder, {}), [
          "type-tests/Probe.ts: listed by no configuration the test holds",
          "types/extra.d.ts: listed by no configuration the test holds"
        ])
        rmSync(join(folder, "node_modules", "self"))
        rmSync(join(folder, "tsconfig.linked.json"))
        rmSync(join(folder, "tsconfig.base.json"))
        // One a script of the package names counts for what it lists, as one in the package's folder does.
        writeFileSync(join(outer, "scripted-types.json"), JSON.stringify({ include: ["pkg/type-tests"] }))
        assert.deepStrictEqual(
          configurationFindings(folder, { scripts: { "check:types": "tsc -p ../scripted-types.json" } }),
          ["types/extra.d.ts: listed by no configuration the test holds"]
        )
        rmSync(join(outer, "scripted-types.json"))
        // A script that opens a link to a configuration counts the list `tsc --showConfig` gives from the link's
        // folder, not the one its target gives where the walk finds it.
        mkdirSync(join(outer, "aliased"))
        writeFileSync(join(outer, "aliased", "target.json"), JSON.stringify({ include: ["../pkg/type-tests"] }))
        symlinkSync(join(outer, "aliased", "target.json"), join(outer, "alias.json"))
        assert.deepStrictEqual(
          configurationFindings(folder, { scripts: { "check:alias": "tsc -p ../alias.json" } }, [
            join(outer, "aliased", "target.json")
          ]).filter((finding) => finding.endsWith("listed by no configuration the test holds")),
          [
            "type-tests/Probe.ts: listed by no configuration the test holds",
            "types/extra.d.ts: listed by no configuration the test holds"
          ]
        )
        rmSync(join(outer, "alias.json"))
        rmSync(join(outer, "aliased"), { recursive: true })
        // So does one a script opens through a folder link: `tsc --showConfig` gives its list from the link's folder.
        mkdirSync(join(outer, "cfgs"))
        writeFileSync(
          join(outer, "cfgs", "sdk.json"),
          JSON.stringify({ compilerOptions: { importHelpers: true }, include: ["../pkg/type-tests"] })
        )
        mkdirSync(join(folder, "node_modules"), { recursive: true })
        symlinkSync(join(outer, "cfgs"), join(folder, "node_modules", "cfg-link"))
        assert.deepStrictEqual(
          configurationFindings(folder, { scripts: { "check:linked": "tsc -p ./node_modules/cfg-link/sdk.json" } }, [
            join(outer, "cfgs", "sdk.json")
          ]).filter((finding) =>
            finding.includes("sdk.json") || finding.endsWith("listed by no configuration the test holds")
          ),
          [
            "../cfgs/sdk.json: importHelpers",
            // Read under the name the script gives.
            "node_modules/cfg-link/sdk.json: importHelpers",
            "type-tests/Probe.ts: listed by no configuration the test holds",
            "types/extra.d.ts: listed by no configuration the test holds"
          ]
        )
        rmSync(join(folder, "node_modules", "cfg-link"))
        rmSync(join(outer, "cfgs"), { recursive: true })
        // A configuration of the package that only an outside reference reaches, through a workspace link, is read
        // under the outside name it is reached by: the outside program's, held for its options under that name,
        // its list counting for no file of the package. It sits in `dist`, which the package's own walk skips, so
        // that no name in the package's folder reaches it.
        writeFileSync(
          join(folder, "dist", "linked-data.json"),
          JSON.stringify({ compilerOptions: { importHelpers: true }, include: ["../type-tests"] })
        )
        mkdirSync(join(outer, "node_modules"), { recursive: true })
        symlinkSync(folder, join(outer, "node_modules", "pkg-link"))
        writeFileSync(
          join(outer, "linking.json"),
          JSON.stringify({ files: [], references: [{ path: "./node_modules/pkg-link/dist/linked-data.json" }] })
        )
        assert.deepStrictEqual(configurationFindings(folder, {}, [join(outer, "linking.json")]), [
          "../node_modules/pkg-link/dist/linked-data.json: importHelpers",
          "type-tests/Probe.ts: listed by no configuration the test holds",
          "types/extra.d.ts: listed by no configuration the test holds"
        ])
        rmSync(join(outer, "linking.json"))
        rmSync(join(outer, "node_modules", "pkg-link"))
        rmSync(join(folder, "dist", "linked-data.json"))
        // One the package's own configuration references through its own `node_modules`, under a name in the package's
        // folder, is the package's own work by that name, so what it lists from another folder fails.
        mkdirSync(join(outer, "other"))
        writeFileSync(join(outer, "other", "x.ts"), "export const x = 1\n")
        writeFileSync(join(outer, "other", "tsconfig.other.json"), JSON.stringify({ include: ["."] }))
        mkdirSync(join(folder, "node_modules"), { recursive: true })
        symlinkSync(join(outer, "other"), join(folder, "node_modules", "other-link"))
        writeFileSync(
          join(folder, "tsconfig.refs.json"),
          JSON.stringify({ files: [], references: [{ path: "./node_modules/other-link/tsconfig.other.json" }] })
        )
        assert.deepStrictEqual(configurationFindings(folder, {}), [
          "node_modules/other-link/tsconfig.other.json: lists ../other/x.ts, outside the package",
          "type-tests/Probe.ts: listed by no configuration the test holds",
          "types/extra.d.ts: listed by no configuration the test holds"
        ])
        rmSync(join(folder, "tsconfig.refs.json"))
        rmSync(join(folder, "node_modules", "other-link"))
        rmSync(join(outer, "other"), { recursive: true })
        // A script that names a link to the package's manifest under another name opens npm's manifest, whose `files`,
        // read from the link's folder and written to land back on the package's files, would pass for their sources.
        writeFileSync(
          join(folder, "package.json"),
          JSON.stringify({ name: "pkg", files: ["pkg/type-tests/Probe.ts", "pkg/types/extra.d.ts"] })
        )
        symlinkSync(join(folder, "package.json"), join(outer, "preview.cfg"))
        assert.deepStrictEqual(
          configurationFindings(folder, { scripts: { "check:preview": "tsc -p ../preview.cfg" } }),
          ["../preview.cfg: files, npm's list, which the compiler reads"]
        )
        rmSync(join(outer, "preview.cfg"))
        rmSync(join(folder, "package.json"))
        // From here, one of the package's own lists the rest, so that what follows is held to what it asserts alone.
        writeFileSync(join(folder, "tsconfig.covering.json"), JSON.stringify({ include: ["type-tests", "types"] }))
        // A held configuration whose `types` names `node` finds `@types/node` from its own folder up, not from the
        // package's: with the package's own copy in place, one outside that finds none, or a stub, fails.
        mkdirSync(join(folder, "node_modules", "@types", "node"), { recursive: true })
        writeFileSync(join(folder, "node_modules", "@types", "node", "index.d.ts"), "")
        const typed = { compilerOptions: { types: ["node"] }, include: ["pkg/type-tests", "pkg/types"] }
        writeFileSync(join(outer, "held.json"), JSON.stringify(typed))
        assert.deepStrictEqual(configurationFindings(folder, {}, [join(outer, "held.json")]), [
          "../held.json: types: node from no @types package with declarations"
        ])
        mkdirSync(join(outer, "node_modules", "@types", "node"), { recursive: true })
        writeFileSync(join(outer, "node_modules", "@types", "node", "package.json"), "{}")
        writeFileSync(join(outer, "stubbed.json"), JSON.stringify(typed))
        assert.deepStrictEqual(configurationFindings(folder, {}, [join(outer, "stubbed.json")]), [
          "../stubbed.json: types: node from no @types package with declarations"
        ])
        // One file extended under two names is held under each: each reports its option, and the check of its `types`
        // from each name's folder, which guards a run of the file by itself, fails where only the stub is found.
        mkdirSync(join(outer, "shared"))
        writeFileSync(
          join(outer, "shared", "typed-base.json"),
          JSON.stringify({ compilerOptions: { importHelpers: true, types: ["node"] } })
        )
        symlinkSync(join(outer, "shared"), join(folder, "node_modules", "shared-link"))
        writeFileSync(
          join(folder, "tsconfig.twice.json"),
          JSON.stringify({
            extends: ["./node_modules/shared-link/typed-base.json", "../shared/typed-base.json"],
            include: ["src"]
          })
        )
        assert.deepStrictEqual(
          configurationFindings(folder, {}).filter((finding) => finding.includes("typed-base.json")),
          [
            "../shared/typed-base.json: importHelpers",
            "../shared/typed-base.json: types: node from no @types package with declarations",
            "node_modules/shared-link/typed-base.json: importHelpers"
          ]
        )
        rmSync(join(folder, "tsconfig.twice.json"))
        rmSync(join(folder, "node_modules", "shared-link"))
        rmSync(join(outer, "shared"), { recursive: true })
        // What an extended file lists is not checked under a further name in the package's folder when the file is held
        // in its own right, here as an outside configuration that lists package files; what extends it takes nothing
        // of its lists, since it sets its own `include`.
        mkdirSync(join(outer, "listing-base"))
        writeFileSync(join(outer, "listing-base", "x.ts"), "export const x = 1\n")
        writeFileSync(join(outer, "listing-base", "base.json"), JSON.stringify({ include: [".", "../pkg/src"] }))
        symlinkSync(join(outer, "listing-base"), join(folder, "node_modules", "listing-link"))
        writeFileSync(
          join(folder, "tsconfig.ext.json"),
          JSON.stringify({ extends: "./node_modules/listing-link/base.json", include: ["src"] })
        )
        assert.deepStrictEqual(
          configurationFindings(folder, {}, [join(outer, "listing-base", "base.json")]).filter((finding) =>
            finding.includes("listing-base/x.ts")
          ),
          []
        )
        // With nothing holding it in its own right, it is checked under its name in the package's folder, as any
        // configuration of the package's own work is.
        assert.deepStrictEqual(
          configurationFindings(folder, {}).filter((finding) => finding.includes("listing-base/x.ts")),
          ["node_modules/listing-link/base.json: lists ../listing-base/x.ts, outside the package"]
        )
        rmSync(join(folder, "tsconfig.ext.json"))
        rmSync(join(folder, "node_modules", "listing-link"))
        rmSync(join(outer, "listing-base"), { recursive: true })
        rmSync(join(outer, "node_modules"), { recursive: true })
        // One outside that lists a file of the package is held though nothing references it, found anywhere in the
        // repository but its dependencies and history: by its name in any case, or by its keys whatever its name,
        // in a folder named for built output too.
        const listing = { compilerOptions: { paths: {} }, include: ["../../pkg/type-tests", "../../pkg/types"] }
        for (
          const path of ["repo/a", "repo/coverage", "repo/node_modules/x", "repo/b/node_modules/@fixture", "repo/data"]
        ) {
          mkdirSync(join(outer, path), { recursive: true })
        }
        // One that lists the package's files through a workspace link, as a package's `node_modules` holds one, is
        // held by their real paths.
        symlinkSync(folder, join(outer, "repo", "b", "node_modules", "@fixture", "pkg"))
        writeFileSync(
          join(outer, "repo", "b", "preview.json"),
          JSON.stringify({
            compilerOptions: { paths: {} },
            include: ["node_modules/@fixture/pkg/type-tests", "node_modules/@fixture/pkg/types"]
          })
        )
        // A `package.json` with the compiler's other keys is a configuration; one with npm's `files` alone is not.
        mkdirSync(join(outer, "repo", "c"))
        writeFileSync(join(outer, "repo", "c", "package.json"), JSON.stringify({ name: "c", ...listing }))
        // One with the compiler's other keys and npm's `files` fails, so that npm's list never counts as sources of a
        // configuration the test holds.
        mkdirSync(join(outer, "repo", "e"))
        writeFileSync(
          join(outer, "repo", "e", "package.json"),
          JSON.stringify({ name: "e", include: ["../../pkg/type-tests"], files: ["../../pkg/types/extra.d.ts"] })
        )
        // So does one that begins with a byte-order mark.
        mkdirSync(join(outer, "repo", "f"))
        writeFileSync(
          join(outer, "repo", "f", "package.json"),
          `\uFEFF${
            JSON.stringify({ name: "f", include: ["../../pkg/type-tests"], files: ["../../pkg/types/extra.d.ts"] })
          }`
        )
        mkdirSync(join(outer, "repo", "d"))
        writeFileSync(
          join(outer, "repo", "d", "package.json"),
          JSON.stringify({ name: "d", files: ["../../pkg/type-tests/Probe.ts"] })
        )
        // A file of data with a reference to nothing is read, and names nothing.
        writeFileSync(
          join(outer, "repo", "data", "fixture.json"),
          JSON.stringify({ references: [{ path: "missing" }] })
        )
        writeFileSync(join(outer, "repo", "a", "TSConfig.Preview.json"), JSON.stringify(listing))
        writeFileSync(join(outer, "repo", "a", "preview.json"), JSON.stringify(listing))
        writeFileSync(join(outer, "repo", "coverage", "tsconfig.json"), JSON.stringify(listing))
        writeFileSync(
          join(outer, "repo", "node_modules", "x", "tsconfig.json"),
          JSON.stringify({ compilerOptions: { paths: {} }, include: ["../../../pkg/type-tests", "../../../pkg/types"] })
        )
        assert.deepStrictEqual(configurationFindings(folder, {}, repositoryConfigurations(join(outer, "repo"))), [
          "../repo/a/TSConfig.Preview.json: paths",
          "../repo/a/preview.json: paths",
          "../repo/b/preview.json: paths",
          "../repo/c/package.json: paths",
          "../repo/coverage/tsconfig.json: paths",
          "../repo/e/package.json: files, npm's list, which the compiler reads",
          "../repo/f/package.json: files, npm's list, which the compiler reads"
        ])
        // The manifest with npm's `files` alone is none of the walk's configurations, though it lists a package file.
        assert.deepStrictEqual(
          repositoryConfigurations(join(outer, "repo")).filter((path) => path.endsWith("package.json")),
          [
            join(outer, "repo", "c", "package.json"),
            join(outer, "repo", "e", "package.json"),
            join(outer, "repo", "f", "package.json")
          ]
        )
        rmSync(join(outer, "repo"), { recursive: true })
        rmSync(join(folder, "tsconfig.covering.json"))
        // One that reaches a file of the package only by import is not held, and its imports are not walked.
        writeFileSync(join(outer, "Entry.ts"), `import { a } from "./pkg/type-tests/Probe.ts"\nexport const b = a\n`)
        writeFileSync(
          join(outer, "entry.json"),
          JSON.stringify({ compilerOptions: { allowImportingTsExtensions: true, noEmit: true }, files: ["Entry.ts"] })
        )
        assert.deepStrictEqual(configurationFindings(folder, {}, [join(outer, "entry.json")]), [
          "type-tests/Probe.ts: listed by no configuration the test holds",
          "types/extra.d.ts: listed by no configuration the test holds"
        ])
      } finally {
        rmSync(outer)
        rmSync(real, { recursive: true })
      }
    }
  )

  it("finds each @types package the compiler can reach from a package that the package does not declare, and one that carries no declarations", () => {
    const folder = mkdtempSync(join(tmpdir(), "license-boundary-"))
    try {
      for (
        const path of [
          "node_modules/@types/above",
          "workspace/node_modules/@types/node",
          "workspace/node_modules/@types/listed",
          "workspace/packages/node_modules/@types/scope__typed",
          "workspace/packages/sdk/node_modules/@types/node",
          "workspace/packages/sdk/node_modules/@types/own",
          "workspace/packages/engine/node_modules/@types/yaml"
        ]
      ) {
        mkdirSync(join(folder, path), { recursive: true })
      }
      const sdk = join(folder, "workspace", "packages", "sdk")
      assert.deepStrictEqual(undeclaredTypes(sdk, new Set(["@types/node"]), folder), [
        "node_modules/@types/above",
        "workspace/node_modules/@types/listed",
        "workspace/packages/node_modules/@types/scope__typed",
        "workspace/packages/sdk/node_modules/@types/own"
      ])
      assert.deepStrictEqual(
        undeclaredTypes(
          sdk,
          new Set(["@types/node", "@types/listed", "@types/scope__typed", "@types/own", "@types/above"]),
          folder
        ),
        []
      )
      // By default the walk goes on to the file system's root, above the workspace and the fixture's folder.
      assert.includeMembers([...undeclaredTypes(sdk, new Set(["@types/node"]))], [
        relative(parsePath(folder).root, join(folder, "node_modules", "@types", "above"))
      ])
      const node = join(folder, "workspace/packages/sdk/node_modules/@types/node")
      writeFileSync(join(node, "package.json"), "{}")
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), ["node"])
      // A manifest's `types` that names a JavaScript file, or a folder, names no declarations.
      writeFileSync(join(node, "index.js"), "")
      writeFileSync(join(node, "package.json"), JSON.stringify({ types: "./index.js" }))
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), ["node"])
      mkdirSync(join(node, "types.d.ts"))
      writeFileSync(join(node, "package.json"), JSON.stringify({ types: "types.d.ts" }))
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), ["node"])
      // Nor does one that names another package's file, as a root-installed `node`'s.
      mkdirSync(join(folder, "workspace/node_modules/node"), { recursive: true })
      writeFileSync(join(folder, "workspace/node_modules/node/index.d.ts"), "")
      writeFileSync(
        join(node, "package.json"),
        JSON.stringify({ types: "../../../../../node_modules/node/index.d.ts" })
      )
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), ["node"])
      writeFileSync(join(folder, "workspace/packages/sdk/node_modules/@types/node/index.d.ts"), "")
      // An `index.d.ts` beside a `types` that names another file changes nothing.
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), ["node"])
      writeFileSync(join(node, "package.json"), JSON.stringify({ types: "index.d.ts" }))
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), [])
      // A backslash in `types` is read as a separator, and an absolute `types` as that path.
      mkdirSync(join(node, "types"))
      writeFileSync(join(node, "types", "index.d.ts"), "")
      writeFileSync(join(node, "package.json"), JSON.stringify({ types: "types\\index.d.ts" }))
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), [])
      // Even when a file sits under the package's folder at the absolute path's text, as a join would find it.
      const absolute = join(folder, "workspace/node_modules/node/index.d.ts")
      mkdirSync(join(node, dirname(absolute)), { recursive: true })
      writeFileSync(join(node, absolute), "")
      writeFileSync(join(node, "package.json"), JSON.stringify({ types: absolute }))
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), ["node"])
      rmSync(join(node, absolute.split("/")[1] ?? ""), { recursive: true })
      writeFileSync(join(node, "package.json"), JSON.stringify({ types: "index.d.ts" }))
      // A `typings` that names another package's file fails.
      writeFileSync(
        join(node, "package.json"),
        JSON.stringify({ types: "index.d.ts", typings: "../../../../../node_modules/node/index.d.ts" })
      )
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), ["node"])
      writeFileSync(join(node, "package.json"), JSON.stringify({ types: "index.d.ts" }))
      // Nor does a manifest pass that maps its files elsewhere, by `exports` or a `typesVersions` target.
      writeFileSync(
        join(node, "package.json"),
        JSON.stringify({ types: "index.d.ts", exports: { ".": { types: "./index.d.ts" } } })
      )
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), ["node"])
      writeFileSync(
        join(node, "package.json"),
        JSON.stringify({
          types: "index.d.ts",
          typesVersions: { ">=5.8": { "*": ["../../../../../node_modules/node/*"] } }
        })
      )
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), ["node"])
      // Nor one whose `main` names a file.
      writeFileSync(join(node, "package.json"), JSON.stringify({ main: "../../../../../node_modules/node/index.d.ts" }))
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), ["node"])
      writeFileSync(
        join(node, "package.json"),
        JSON.stringify({ main: "", types: "index.d.ts", typesVersions: { "<=5.6": { "*": ["ts5.6/*"] } } })
      )
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), [])
      // A target inside the folder by its text, but through a link out of it, is outside.
      symlinkSync(join(folder, "workspace/node_modules/node"), join(node, "compat"))
      writeFileSync(
        join(node, "package.json"),
        JSON.stringify({ types: "index.d.ts", typesVersions: { ">=5.8": { "*": ["compat/*"] } } })
      )
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), ["node"])
      rmSync(join(node, "compat"))
      // A target with backslashes is read with them as separators.
      writeFileSync(
        join(node, "package.json"),
        JSON.stringify({
          types: "index.d.ts",
          typesVersions: { ">=5.8": { "*": ["..\\..\\..\\..\\..\\node_modules\\node\\*"] } }
        })
      )
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), ["node"])
      // A sibling folder whose name starts with the package's is not inside it.
      writeFileSync(
        join(node, "package.json"),
        JSON.stringify({ types: "index.d.ts", typesVersions: { ">=5.8": { "*": ["../node-other/*"] } } })
      )
      assert.deepStrictEqual(typesWithoutDeclarations(sdk), ["node"])
    } finally {
      rmSync(folder, { recursive: true })
    }
  })

  it("asks oxlint which files it lints, finds a file it skips, and finds oxlint's files above a package", {
    timeout: compilerTimeout
  }, () => {
    const sdk = join(root, "packages", "sdk")
    assert.deepStrictEqual(skippedFiles(sdk, lintedByOxlint()), [])
    assert.deepStrictEqual(
      skippedFiles(sdk, lintedByOxlint("--ignore-pattern=packages/sdk/src/index.ts")),
      ["packages/sdk/src/index.ts"],
      "a file an ignore pattern skips"
    )
    // oxlint reads an ignore file given by a path from the root, and not one given by an absolute path, so the
    // file is written at the root, under a name of this run's own, and removed after.
    const ignoreFile = `.license-boundary-${process.pid}.ignore`
    try {
      writeFileSync(join(root, ignoreFile), "packages/sdk/src/index.ts\n")
      assert.deepStrictEqual(
        skippedFiles(sdk, lintedByOxlint(`--ignore-path=${ignoreFile}`)),
        ["packages/sdk/src/index.ts"],
        "a file an ignore file skips"
      )
    } finally {
      rmSync(join(root, ignoreFile), { force: true })
    }
    const folder = mkdtempSync(join(tmpdir(), "license-boundary-"))
    try {
      mkdirSync(join(folder, "packages", "sdk"), { recursive: true })
      writeFileSync(join(folder, "packages", ".oxlintrc.json"), "{}")
      writeFileSync(join(folder, "packages", ".gitignore"), "")
      assert.deepStrictEqual(configurationAbove(folder, "packages/sdk"), ["packages/.oxlintrc.json"])
      writeFileSync(join(folder, "oxlint.config.ts"), "")
      writeFileSync(join(folder, ".oxlintrc.json"), "{}")
      assert.deepStrictEqual(unreadAtRoot(folder), ["oxlint.config.ts"])
    } finally {
      rmSync(folder, { recursive: true })
    }
  })

  it("finds each way a lint configuration leaves an MIT package's files outside a rule of the boundary", () => {
    // Each change, made to a copy of the repository's configuration, with what it leaves loose.
    const changes: ReadonlyArray<
      readonly [string, (config: Record<string, unknown>, override: Record<string, unknown>) => void]
    > = [
      ["a later override with a prefixed name", (config) => {
        config.overrides = [...overridesIn(config), {
          files: ["packages/sdk/src/Leak.ts"],
          rules: { "eslint/no-eval": "off" }
        }]
      }],
      ["excludeFiles on the boundary's override", (_, override) => {
        override.excludeFiles = ["packages/sdk/src/Leak.ts"]
      }],
      ["a rule set to warn", (_, override) => {
        Reflect.set(rulesIn(override), "no-eval", "warn")
      }],
      ["a rule turned off", (_, override) => {
        Reflect.set(rulesIn(override), "no-restricted-imports", ["off"])
      }],
      ["a restriction gone", (_, override) => {
        Reflect.set(rulesIn(override), "no-restricted-globals", ["error"])
      }],
      ["a rule of the boundary set again under another prefix", (_, override) => {
        Reflect.set(rulesIn(override), "eslint/xrio/declared-imports", "off")
      }],
      ["a restriction narrowed by another key", (_, override) => {
        Reflect.set(rulesIn(override), "no-restricted-properties", [
          "error",
          { property: "constructor" },
          { property: "eval" },
          { property: "Function" },
          { property: "getBuiltinModule", object: "process" },
          { property: "require" }
        ])
      }],
      ["a plugin the root no longer turns on", (config) => {
        config.plugins = strings(config.plugins).filter((plugin) => plugin !== "typescript")
      }],
      ["a later override whose glob starts with ./", (config) => {
        config.overrides = [...overridesIn(config), {
          files: ["./packages/sdk/src/Leak.ts"],
          rules: { "xrio/declared-imports": "off" }
        }]
      }],
      ["a later override with a glob from the file system's root, braces in it", (config) => {
        config.overrides = [...overridesIn(config), {
          files: [`${root}/packages/{contract,sdk}/test/**`],
          rules: { "xrio/declared-imports": "off" }
        }]
      }],
      ["a later override with a negated glob", (config) => {
        config.overrides = [...overridesIn(config), {
          files: ["!packages/engine/**"],
          rules: { "xrio/declared-imports": "off" }
        }]
      }],
      ["a negated glob among the boundary override's excludeFiles", (_, override) => {
        override.excludeFiles = ["!packages/engine/**"]
      }],
      ["an extended configuration", (config) => {
        config.extends = ["./base.json"]
      }],
      ["the repository's plugin not loaded", (config) => {
        config.jsPlugins = []
      }],
      ["an override that sets the plugins", (config) => {
        config.overrides = [...overridesIn(config), { files: ["packages/sdk/src/Leak.ts"], plugins: ["unicorn"] }]
      }]
    ]
    for (const [change, make] of changes) {
      const config = configurationToChange()
      make(config, boundaryOverrideIn(config))
      assert.isNotEmpty(looseRules(config, "packages/sdk"), change)
    }
    const denied = configurationToChange()
    Reflect.set(rulesIn(boundaryOverrideIn(denied)), "no-eval", "deny")
    assert.deepStrictEqual(looseRules(denied, "packages/sdk"), [], "deny is an error")
  })

  it("takes an override's glob to reach a folder's files whenever it may", () => {
    assert.deepStrictEqual(
      [
        "packages/sdk/**",
        "packages/sdk/src/Leak.ts",
        "packages/**",
        "**/generated/**",
        "packages/s*/**",
        "generated/",
        "Leak.ts",
        "/packages/sdk/**",
        "packages/*/dist/**",
        "packages/sd\\k/src/index.ts",
        "./packages/sdk/src/Leak.ts",
        "!packages/engine/**",
        `${root}/packages/sdk/src/Leak.ts`,
        `${root}/packages/{contract,sdk}/test/**`,
        `${root}/packages/*/src/Leak.ts`,
        "/tests/**",
        "packages/engine/../sdk/src/Leak.ts",
        "../*/packages/sdk/src/Leak.ts",
        "packages/./sdk/src/Leak.ts",
        "packages//sdk/src/Leak.ts"
      ].map((glob) => reaches(glob, "packages/sdk")),
      Array.from({ length: 20 }, () => true)
    )
    assert.deepStrictEqual(
      ["packages/sdk-other/**", "packages/engine/src/generated/**", "apps/**", "./tests/**", "packages/engine/"].map((
        glob
      ) => reaches(glob, "packages/sdk")),
      [false, false, false, false, false]
    )
  })

  it("finds each nested file that changes the rules the package is held to, and each symbolic link", () => {
    assert.deepStrictEqual(
      [".oxlintrc.json", ".oxlintrc.jsonc", "oxlint.config.ts", "oxlint.config.mts"].map(configuresLinting),
      [true, true, true, true]
    )
    // An ignore file changes which files oxlint lints, which the test asks oxlint itself.
    assert.deepStrictEqual(["index.ts", "oxlintrc.md", ".gitignore", ".eslintignore"].map(configuresLinting), [
      false,
      false,
      false,
      false
    ])
    const folder = mkdtempSync(join(tmpdir(), "license-boundary-"))
    try {
      for (const path of ["src/sub", "src/sub/node_modules/other", "node_modules/dependency", "dist"]) {
        mkdirSync(join(folder, path), { recursive: true })
      }
      for (
        const path of [
          "package.json",
          "src/index.ts",
          "src/sub/package.json",
          "src/.oxlintrc.json",
          "node_modules/dependency/package.json",
          "dist/package.json"
        ]
      ) {
        writeFileSync(join(folder, path), "{}")
      }
      symlinkSync(join(folder, "node_modules", "dependency"), join(folder, "src", "vendor"))
      assert.deepStrictEqual(nestedChanges(folder).toSorted(), [
        "src/.oxlintrc.json",
        "src/sub/node_modules",
        "src/sub/package.json",
        "src/vendor"
      ])
    } finally {
      rmSync(folder, { recursive: true })
    }
  })
})
