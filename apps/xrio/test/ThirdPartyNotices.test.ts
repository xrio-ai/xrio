// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Path, Schema } from "effect"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  LicenseNotAllowed,
  noticesFileName,
  NoticesProblem,
  writeThirdPartyNotices
} from "../scripts/ThirdPartyNotices.ts"

/** Files to write, each by its path from the workspace's root, with its text. */
type Files = Readonly<Record<string, string>>

/** A package's manifest, as a fixture writes it. */
const manifest = (name: string, version: string, license?: string) =>
  JSON.stringify({ name, version, ...(license === undefined ? {} : { license }) })

/** A package in pnpm's layout, with its manifest, a module and `files`, at `node_modules/.pnpm/<name>@<version>/node_modules/<name>`. */
const stored = (name: string, version: string, license: string | undefined, files: Files): Files => {
  const folder = `node_modules/.pnpm/${name.replace("/", "+")}@${version}/node_modules/${name}`
  return Object.fromEntries([
    [`${folder}/package.json`, manifest(name, version, license)],
    [`${folder}/index.js`, "export {}\n"],
    ...Object.entries(files).map(([file, text]) => [`${folder}/${file}`, text])
  ])
}

/** The path of a module of a package `stored` wrote. */
const storedModule = (root: string, name: string, version: string, module = "index.js") =>
  join(root, "node_modules/.pnpm", `${name.replace("/", "+")}@${version}`, "node_modules", name, module)

/**
 * A workspace of the test's own, with `pnpm-workspace.yaml` (holding
 * `workspaceSettings`), the bundled package's folder `apps/bundled` and
 * `files`, and the notices written for `modules`, each a path from its
 * root unless it starts with a NUL character or a `/`. Gives the workspace's
 * root and the notices file's text, or what writing it failed with, with
 * whether the file is there after a failure.
 */
const notices = (
  files: Files,
  modules: (root: string) => ReadonlyArray<string>,
  workspaceSettings = "packages: []\n"
) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fileSystem.makeTempDirectoryScoped()
    const all: Files = { "pnpm-workspace.yaml": workspaceSettings, "apps/bundled/package.json": "{}", ...files }
    for (const [file, text] of Object.entries(all)) {
      yield* fileSystem.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
      yield* fileSystem.writeFileString(path.join(root, file), text)
    }
    const packageFolder = path.join(root, "apps/bundled")
    const written = path.join(packageFolder, noticesFileName)
    const result = yield* writeThirdPartyNotices({ packageFolder, modules: modules(root) }).pipe(Effect.result)
    const text = (yield* fileSystem.exists(written)) ? yield* fileSystem.readFileString(written) : undefined
    return { root, result, text }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/** What writing the notices failed with, and whether the file was left unwritten. */
const failure = (files: Files, modules: (root: string) => ReadonlyArray<string>, workspaceSettings?: string) =>
  Effect.map(notices(files, modules, workspaceSettings), ({ result, text }) => {
    assert.isTrue(result._tag === "Failure", "writing the notices succeeded")
    assert.isUndefined(text, "a notices file was written")
    return result._tag === "Failure" ? result.failure : undefined
  })

const rule = "=".repeat(80)

describe("writeThirdPartyNotices", () => {
  it.effect("writes each package once, by name, with its license and every license and notice file as it ships them", () =>
    Effect.gen(function*() {
      const { result, text } = yield* notices(
        {
          ...stored("b-lib", "1.0.0", "MIT", { LICENSE: "MIT License\n\nCopyright (c) B\n\n", "README.md": "# b\n" }),
          ...stored("b-lib", "1.0.0", "MIT", { "lib/more.js": "export {}\n" }),
          ...stored("@scope/a", "2.0.0", "Apache-2.0", {
            "LICENSE.md": "Apache License\n",
            "NOTICE.txt": "A notice\n"
          }),
          // The same package and version in a folder of npm's layout too.
          "node_modules/b-lib/package.json": manifest("b-lib", "1.0.0", "MIT"),
          "node_modules/b-lib/LICENSE": "MIT License\n\nCopyright (c) B\n"
        },
        (root) => [
          storedModule(root, "b-lib", "1.0.0"),
          storedModule(root, "b-lib", "1.0.0", "lib/more.js"),
          storedModule(root, "@scope/a", "2.0.0"),
          join(root, "node_modules/b-lib/index.js")
        ]
      )
      assert.strictEqual(result._tag, "Success")
      assert.strictEqual(
        text,
        [
          "Third-party notices",
          "",
          "This package bundles code from the npm packages below. Each is listed with",
          "the license it declares and its license and notice files as it ships them.",
          "",
          rule,
          "@scope/a 2.0.0",
          "License: Apache-2.0",
          "",
          "---- LICENSE.md ----",
          "",
          "Apache License",
          "",
          "---- NOTICE.txt ----",
          "",
          "A notice",
          "",
          rule,
          "b-lib 1.0.0",
          "License: MIT",
          "",
          "---- LICENSE ----",
          "",
          "MIT License",
          "",
          "Copyright (c) B",
          ""
        ].join("\n")
      )
    }))

  it.effect("lists each version of a package apart, in the order of their numbers", () =>
    Effect.gen(function*() {
      const versions = ["10.0.0", "9.1.0", "4.5.0"]
      const { text } = yield* notices(
        Object.assign(
          {},
          ...versions.map((version) => stored("entities", version, "BSD-2-Clause", { LICENSE: version }))
        ),
        (root) => versions.map((version) => storedModule(root, "entities", version))
      )
      const listed = text?.split("\n").filter((line) => line.startsWith("entities "))
      assert.deepStrictEqual(listed, ["entities 4.5.0", "entities 9.1.0", "entities 10.0.0"])
    }))

  it.effect("finds a package in npm's layout, nested under the package that depends on it", () =>
    Effect.gen(function*() {
      const { text } = yield* notices(
        {
          "node_modules/outer/package.json": manifest("outer", "1.0.0", "ISC"),
          "node_modules/outer/LICENSE": "ISC outer\n",
          "node_modules/outer/node_modules/@inner/lib/package.json": manifest("@inner/lib", "3.0.0", "BSD-3-Clause"),
          "node_modules/outer/node_modules/@inner/lib/COPYING": "BSD inner\n"
        },
        (root) => [
          join(root, "node_modules/outer/index.js"),
          join(root, "node_modules/outer/node_modules/@inner/lib/dist/deep/index.js")
        ]
      )
      assert.include(text, "@inner/lib 3.0.0\nLicense: BSD-3-Clause\n\n---- COPYING ----\n\nBSD inner\n")
      assert.include(text, "outer 1.0.0\nLicense: ISC\n\n---- LICENSE ----\n\nISC outer\n")
    }))

  it.effect("fails on a license off the list, a choice of two allowed ones included, and writes nothing", () =>
    Effect.gen(function*() {
      for (const license of ["GPL-3.0-only", "MIT OR Apache-2.0", "mit", "BSD"]) {
        const failed = yield* failure(
          {
            ...stored("ok", "1.0.0", "MIT", { LICENSE: "MIT\n" }),
            ...stored("bad", "1.0.0", license, { LICENSE: "?\n" })
          },
          (root) => [storedModule(root, "ok", "1.0.0"), storedModule(root, "bad", "1.0.0")]
        )
        assert.instanceOf(failed, LicenseNotAllowed)
        assert.deepInclude(failed, { packageName: "bad", version: "1.0.0", license })
      }
    }))

  it.effect("fails on a package that declares no license, ships no license file, or has no manifest", () =>
    Effect.gen(function*() {
      const cases: ReadonlyArray<readonly [Files, string]> = [
        [stored("silent", "1.0.0", undefined, { LICENSE: "MIT\n" }), "silent 1.0.0 declares no license"],
        [stored("silent", "1.0.0", "MIT", { "README.md": "MIT\n" }), "silent 1.0.0 ships no license file"],
        [
          { "node_modules/.pnpm/silent@1.0.0/node_modules/silent/index.js": "" },
          "cannot be read as a package's manifest"
        ]
      ]
      for (const [files, why] of cases) {
        const failed = yield* failure(files, (root) => [storedModule(root, "silent", "1.0.0")])
        assert.instanceOf(failed, NoticesProblem)
        assert.include(failed?.message, why)
      }
    }))

  it.effect("names the workspace's patch of a package, for the versions its selector covers", () =>
    Effect.gen(function*() {
      const { text } = yield* notices(
        {
          ...stored("patched", "1.2.0", "MIT", { LICENSE: "MIT\n" }),
          ...stored("patched", "2.0.0", "MIT", { LICENSE: "MIT\n" }),
          ...stored("@scope/always", "0.1.0", "MIT", { LICENSE: "MIT\n" })
        },
        (root) => [
          storedModule(root, "patched", "1.2.0"),
          storedModule(root, "patched", "2.0.0"),
          storedModule(root, "@scope/always", "0.1.0")
        ],
        [
          "packages: []",
          "patchedDependencies:",
          "  patched@^1.0.0: patches/patched@1.patch",
          "  \"@scope/always\": patches/@scope__always.patch",
          ""
        ].join("\n")
      )
      const modified = "Modified by the patch"
      assert.include(
        text,
        `patched 1.2.0\nLicense: MIT\n${modified} patches/patched@1.patch of the source this package`
      )
      assert.include(text, "patched 2.0.0\nLicense: MIT\n\n")
      assert.include(text, `@scope/always 0.1.0\nLicense: MIT\n${modified} patches/@scope__always.patch of`)
    }))

  it.effect("leaves out the workspace's own modules and the bundler's, and fails on a module from anywhere else", () =>
    Effect.gen(function*() {
      const { result, text } = yield* notices(
        {},
        (root) => [join(root, "packages/engine/src/Engine.ts"), "\0rolldown/runtime.js"]
      )
      assert.strictEqual(result._tag, "Success")
      assert.notInclude(text, rule)
      for (const module of ["/elsewhere/index.js", "relative/index.js", "rolldown:runtime"]) {
        const failed = yield* failure({}, () => [module])
        assert.instanceOf(failed, NoticesProblem)
        assert.include(failed?.message, `the module ${module} is neither in a package nor in the workspace`)
      }
    }))

  it.effect("fails, writing nothing, outside a pnpm workspace or when the workspace's patches are no mapping", () =>
    Effect.gen(function*() {
      const failed = yield* failure({}, () => [], "patchedDependencies:\n  - patches/a.patch\n")
      assert.include(failed?.message, "its patchedDependencies is no mapping of packages to patch files")
      const outside = yield* Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const folder = yield* fileSystem.makeTempDirectoryScoped()
        return yield* Effect.flip(writeThirdPartyNotices({ packageFolder: folder, modules: [] }))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
      assert.include(outside.message, "is in no pnpm workspace")
    }))
})

/** The manifest of the installed package at `folder`, as far as this test reads it. */
const manifestOf = (folder: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
    name: Schema.String,
    version: Schema.String,
    dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
  })))(readFileSync(join(folder, "package.json"), "utf8"))

/** The repository's root, whose `pnpm-workspace.yaml` names its patches. */
const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url))

/**
 * The folder of every package the xrio command needs when it runs, found as
 * Node finds them from `apps/xrio`: its dependencies, and theirs, the
 * workspace's packages included, through their own. Optional dependencies
 * are left out, as the workspace leaves pdf.js's canvas out, and so are
 * peers, which a package that uses them also declares or finds through its
 * dependent.
 */
const productionPackages = (): ReadonlyArray<string> => {
  const found = new Set<string>()
  const visit = (folder: string) => {
    const { dependencies = {} } = manifestOf(folder)
    for (const name of Object.keys(dependencies)) {
      let lookup = folder
      while (!existsSync(join(lookup, "node_modules", name))) {
        assert.notStrictEqual(dirname(lookup), lookup, `${name}, a dependency of ${folder}, is not installed`)
        lookup = dirname(lookup)
      }
      const dependency = realpathSync(join(lookup, "node_modules", name))
      if (found.has(dependency)) continue
      found.add(dependency)
      visit(dependency)
    }
  }
  visit(join(repositoryRoot, "apps/xrio"))
  return [...found].filter((folder) => folder.includes("/node_modules/"))
}

describe("the xrio command's dependencies", () => {
  it.effect("each has a license on the list and a license file, so a bundle of any of them gets its notice", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const root = yield* fileSystem.makeTempDirectoryScoped()
      // The repository's own settings, so that its patches are named, in a
      // workspace of the test's own, where the notices file is written.
      yield* fileSystem.copyFile(join(repositoryRoot, "pnpm-workspace.yaml"), join(root, "pnpm-workspace.yaml"))
      const folders = productionPackages()
      yield* writeThirdPartyNotices({
        packageFolder: root,
        modules: folders.map((folder) => join(folder, "package.json"))
      })
      const text = yield* fileSystem.readFileString(join(root, noticesFileName))
      // Each package's first line follows the rule above it.
      const listed = text.split(`${rule}\n`).slice(1).map((notice) => notice.split("\n")[0] ?? "")
      const expected = folders.map((folder) => {
        const { name, version } = manifestOf(folder)
        return `${name} ${version}`
      })
      assert.sameMembers(listed, [...new Set(expected)])
      // The packages the bundle is known to hold, so that a lookup that found
      // too few fails here too.
      for (const name of ["effect", "pdfjs-dist", "@photostructure/tz-lookup", "linkedom", "yaml"]) {
        assert.isTrue(listed.some((line) => line.startsWith(`${name} `)), `${name} is not listed`)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
