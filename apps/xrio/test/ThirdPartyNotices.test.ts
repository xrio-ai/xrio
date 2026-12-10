// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Path, Result, Schema } from "effect"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, posix, resolve, sep, win32 } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseSync } from "rolldown/utils"
import {
  type AdaptedCode,
  adaptedCode,
  adaptedLeadingForms,
  type AdaptedMarker,
  adaptedMarkerForms,
  adaptedMarkersOf,
  commentsOf,
  embeddedPackages,
  type EmbeddedRecord,
  foldersFrom,
  LicenseNotAllowed,
  noticesFileName,
  NoticesProblem,
  packageFolderOf,
  packageNameOf,
  patchHeaderOf,
  patchSelectorOf,
  placeInTree,
  sourceLocationOf,
  sourceMapReferenceOf,
  sourceTrees,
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

/** What a test's workspace holds beside its files, and the record its notices are written from. */
interface Workspace {
  /** The text of its `pnpm-workspace.yaml`, with no package and no patch when not given. */
  readonly settings?: string
  /** The record for the workspace's root, or the repository's when not given. */
  readonly record?: (root: string) => EmbeddedRecord
}

/**
 * A workspace of the test's own, with `pnpm-workspace.yaml`, the bundled
 * package `apps/bundled`, under AGPL-3.0-only, and `files`, and the notices
 * written for the paths `modules` gives from the workspace's root, from the
 * record `workspace` gives. Gives the notices file's text, or nothing when
 * none was written, and what writing it gave.
 */
const notices = (
  files: Files,
  modules: (root: string) => ReadonlyArray<string>,
  { settings = "packages: []\n", record }: Workspace = {}
) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fileSystem.makeTempDirectoryScoped()
    const all: Files = {
      "pnpm-workspace.yaml": settings,
      "apps/bundled/package.json": manifest("bundled", "0.0.0", "AGPL-3.0-only"),
      ...files
    }
    for (const [file, text] of Object.entries(all)) {
      yield* fileSystem.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
      yield* fileSystem.writeFileString(path.join(root, file), text)
    }
    const packageFolder = path.join(root, "apps/bundled")
    const written = path.join(packageFolder, noticesFileName)
    const result = yield* writeThirdPartyNotices({
      packageFolder,
      modules: modules(root),
      ...(record === undefined ? {} : { record: record(root) })
    }).pipe(Effect.result)
    const text = (yield* fileSystem.exists(written)) ? yield* fileSystem.readFileString(written) : undefined
    return { result, text }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/** What writing the notices failed with, checking that it failed and wrote nothing. */
const failure = (files: Files, modules: (root: string) => ReadonlyArray<string>, workspace?: Workspace) =>
  Effect.map(notices(files, modules, workspace), ({ result, text }) => {
    assert.isTrue(result._tag === "Failure", "writing the notices succeeded")
    assert.isUndefined(text, "a notices file was written")
    return result._tag === "Failure" ? result.failure : undefined
  })

/** A package under Apache-2.0, with its license and `files`, as a host of embedded code. */
const host = (name: string, files: Files) => stored(name, "1.0.0", "Apache-2.0", { LICENSE: "Apache\n", ...files })

const rule = "=".repeat(80)

/** The first line of each package's notice, in the order the file lists them. */
const listedIn = (text: string | undefined) =>
  (text ?? "").split(`${rule}\n`).slice(1).map((notice) => notice.split("\n")[0] ?? "")

/** The copyright lines of `source`'s header, the comments it starts with. */
const headerCopyrightLines = (source: string): ReadonlyArray<string> =>
  (/^(?:\s*(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*))*/.exec(source)?.[0] ?? "").split("\n").flatMap((line) =>
    /Copyright .*/.exec(line) ?? []
  )

/**
 * The copyright lines of every comment of `code`, a file a compiler built,
 * which keeps its source's comments: read as the bundler's parser reads
 * JavaScript, so that a string or a regular expression holding `//` is none.
 */
const commentCopyrightLines = (code: string): ReadonlyArray<string> =>
  parseSync("built.js", code).comments.flatMap(({ value }) =>
    value.split("\n").flatMap((line) => /Copyright .*/.exec(line) ?? [])
  )

/**
 * A record of what the package `outer` 1.0.0 embeds, each under `license`:
 * the package `inner` 2.0.0, and the file `vendor/work.js` of its own tree,
 * whose texts it keeps in the workspace's `kept` folder.
 */
const outerRecord = (license: string) => (root: string): EmbeddedRecord => ({
  packages: [{ name: "inner", version: "2.0.0", license, host: "outer", hostVersion: "1.0.0" }],
  trees: [{
    host: "outer",
    hostVersion: "1.0.0",
    root: "webpack://outer/",
    own: ["./src/"],
    ownCopyright: [],
    embedded: { "./vendor/work.js": { name: "work", license, copyright: [], licenseText: "kept" } }
  }],
  adapted: [],
  keptFolder: join(root, "kept")
})

/** `outer`, whose module's map names `sources`, with `kept` as each text `outerRecord` keeps. */
const outerEmbedding = (sources: ReadonlyArray<string>, kept: string): Files => ({
  ...host("outer", {
    "main.js": "export {}\n//# sourceMappingURL=main.js.map\n",
    "main.js.map": JSON.stringify({ sources })
  }),
  "kept/inner@2.0.0/LICENSE": kept,
  "kept/outer@1.0.0/work/LICENSE": kept
})

/** `outerRecord`'s record under MIT, with `adapted` as its adapted code. */
const outerAdapted = (adapted: ReadonlyArray<AdaptedCode>) => (root: string): EmbeddedRecord => ({
  ...outerRecord("MIT")(root),
  adapted
})

/** `text` as a regular expression that matches it as written. */
const literalPattern = (text: string): string => text.replaceAll(/[.*+?^${}()|[\]\\/]/g, "\\$&")

/** `outerAdapted`'s record of `inner`'s code from `project`, which keeps `inner`'s text only as `outer` 0.9.0 embeds it. */
const innerKeptForAnotherOuter = (root: string): EmbeddedRecord => ({
  ...outerAdapted([fromProject("inner", projectNotice())])(root),
  packages: [{ name: "inner", version: "2.0.0", license: "MIT", host: "outer", hostVersion: "0.9.0" }]
})

/** The module of `outer` that `outerEmbedding` writes. */
const outerModules = (root: string) => [storedModule(root, "outer", "1.0.0", "main.js")]

/** A record of nothing but `adapted`, whose notices it keeps in the workspace's `kept/adapted` folder. */
const adaptedRecord = (adapted: ReadonlyArray<AdaptedCode>) => (root: string): EmbeddedRecord => ({
  packages: [],
  trees: [],
  adapted,
  keptFolder: join(root, "kept")
})

/** Where the fixtures' origin, `project`, is. */
const projectAddress = "https://example.com/origin/project"

/** The address `adaptedModule`'s marker gives, of a file of `project` at a commit. */
const projectCodeAddress = `${projectAddress}/blob/1234/src/x.js#L1-L9`

/** The words of `adaptedModule`'s attribution. */
const projectWords = `Adapted from ${projectCodeAddress}`

/** An entry for code `name`'s files hold from `project`, found by `projectWords`, with `notice`. */
const fromProject = (name: string, notice: AdaptedCode["notice"]): AdaptedCode => ({
  package: name,
  origin: "project",
  found: { _tag: "Marker", says: projectWords },
  notice
})

/** The notice `adaptedRecord` keeps for `project`, under `license`. */
const projectNotice = (license = "MIT"): AdaptedCode["notice"] => ({
  _tag: "Kept",
  license,
  kept: "project/LICENSE",
  takenFrom: `${projectAddress}/blob/1234/LICENSE`
})

/** The package `name` at `version`, under MIT, whose module `lib/borrowed.js` is `code`. */
const borrower = (name: string, version: string, code: string): Files =>
  stored(name, version, "MIT", { LICENSE: "MIT\n", "lib/borrowed.js": code })

/** The module `lib/borrowed.js` of each of `names` at 1.0.0, as `borrower` writes it. */
const borrowedModules = (...names: ReadonlyArray<string>) => (root: string) =>
  names.map((name) => storedModule(root, name, "1.0.0", "lib/borrowed.js"))

/** A module that says, on its second line, that its code was adapted from `project`, in `projectWords`. */
const adaptedModule = `'use strict'\n// ${projectWords}\nexport {}\n`

/** `lender` and `borrower` at 1.0.0, each with `adaptedModule`, and `kept` as the notice `adaptedRecord` keeps for `project`. */
const twoBorrowers = (kept: string): Files => ({
  ...borrower("lender", "1.0.0", adaptedModule),
  ...borrower("borrower", "1.0.0", adaptedModule),
  "kept/adapted/project/LICENSE": kept
})

/** `lender` 1.0.0, whose module `lib/borrowed.js` names a map that holds `content` as its one source's, with the notice `adaptedRecord` keeps for `project`. */
const mappedLender = (content: string): Files => ({
  ...borrower("lender", "1.0.0", "export {}\n//# sourceMappingURL=borrowed.js.map\n"),
  ...stored("lender", "1.0.0", "MIT", {
    LICENSE: "MIT\n",
    "lib/borrowed.js.map": JSON.stringify({ sources: ["../src/borrowed.ts"], sourcesContent: [content] })
  }),
  "kept/adapted/project/LICENSE": "Project's MIT\n"
})

/** `lender` 1.0.0, whose module `lib/borrowed.js` is `code`, with the notice `adaptedRecord` keeps for `project`. */
const lenderSaying = (code: string): Files => ({
  ...borrower("lender", "1.0.0", code),
  "kept/adapted/project/LICENSE": "Project's MIT\n"
})

/** `outer`, whose module's map names `sources` under `sourceRoot`, with the text `outerRecord` keeps for its work. */
const outerMapped = (sourceRoot: string | undefined, sources: ReadonlyArray<string>): Files => ({
  ...host("outer", {
    "main.js": "export {}\n//# sourceMappingURL=main.js.map\n",
    "main.js.map": JSON.stringify({ ...(sourceRoot === undefined ? {} : { sourceRoot }), sources })
  }),
  "kept/outer@1.0.0/work/LICENSE": "MIT, as kept\n"
})

/** `pieces`, as lines, joined by line feeds: none holds one, and one that would start as a diff is moved off it. */
const textOf = (pieces: ReadonlyArray<ReadonlyArray<string>>) =>
  pieces.map((line) => line.join("").replaceAll("\n", " ").replace(/^diff --git /u, "x$&")).join("\n")

describe("patchHeaderOf", () => {
  /** Lines of text that no diff starts, with what ends a line elsewhere, and a diff's start, among their pieces. */
  const lines = Schema.Array(
    Schema.Array(
      Schema.Union([Schema.String.check(Schema.isMaxLength(20)), Schema.Literals(["diff --git ", "\r", "\u2028", " "])])
    ).check(Schema.isMaxLength(6))
  ).check(Schema.isMaxLength(6))

  it.prop(
    "gives the text before the first line that starts a diff, trimmed, or nothing for none",
    [lines, lines],
    ([header, diff]) => {
      const before = textOf(header)
      const said = before.trim() === "" ? undefined : before.trim()
      assert.strictEqual(patchHeaderOf(`${before}\ndiff --git a/x b/x\n${textOf(diff)}`), said)
      assert.strictEqual(patchHeaderOf(before), said)
      assert.strictEqual(patchHeaderOf(`diff --git a/x b/x\n${before}`), undefined)
    }
  )
})

describe("writeThirdPartyNotices", () => {
  it.effect("writes each package once, by name, with its license and its license and notice files as it ships them", () =>
    Effect.gen(function*() {
      const mit = "MIT License\n\nCopyright (c) B\n"
      const { result, text } = yield* notices(
        {
          ...stored("b-lib", "1.0.0", "MIT", { LICENSE: mit, "README.md": "# b\n", "lib/more.js": "export {}\n" }),
          ...stored("@scope/a", "2.0.0", "Apache-2.0", {
            "LICENSE.md": "Apache License\n",
            "NOTICE.txt": "A notice\n"
          }),
          // The same version of b-lib, shipping the same files, in a folder of npm's layout too.
          "node_modules/b-lib/package.json": manifest("b-lib", "1.0.0", "MIT"),
          "node_modules/b-lib/LICENSE": mit,
          "node_modules/b-lib/README.md": "# b\n",
          "node_modules/b-lib/index.js": "export {}\n"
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
          "This package bundles code from the packages below, each under its own",
          "license. Each is listed with the license it declares and the license and",
          "notice files it ships, at its root and in each of its folders that bundled",
          "code comes from. Code that one of them embeds from another project is",
          "listed as embedded in it, with that project's license, and code that one",
          "of their own files says it adapted from another project is listed by",
          "that project, with its notice.",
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

  it.effect("passes on a package's collected notices and licenses by any conventional name, and no code", () =>
    Effect.gen(function*() {
      const { text } = yield* notices(
        stored("collected", "1.0.0", "MIT", {
          "LICENSE-MIT": "MIT text\n",
          "THIRD_PARTY_NOTICES.txt": "Their notices\n",
          "ThirdPartyNoticeText.md": "More notices\n",
          "license.js": "export const license = 1\n",
          "notices.json": "{}\n"
        }),
        (root) => [storedModule(root, "collected", "1.0.0")]
      )
      const files = (text ?? "").split("\n").filter((line) => line.startsWith("---- "))
      assert.deepStrictEqual(files, [
        "---- LICENSE-MIT ----",
        "---- THIRD_PARTY_NOTICES.txt ----",
        "---- ThirdPartyNoticeText.md ----"
      ])
      assert.include(text, "Their notices\n")
    }))

  it.effect("passes on a folder's own license only when bundled code comes from that folder or one inside it", () =>
    Effect.gen(function*() {
      const { text } = yield* notices(
        stored("data", "1.0.0", "Apache-2.0", {
          LICENSE: "Apache\n",
          "maps/LICENSE": "The maps' license\n",
          "maps/deep/table.js": "export {}\n",
          "fonts/LICENSE_FONTS": "The fonts' license\n",
          "fonts/font.js": "export {}\n"
        }),
        (root) => [storedModule(root, "data", "1.0.0", "maps/deep/table.js")]
      )
      assert.include(text, "---- LICENSE ----\n\nApache\n\n---- maps/LICENSE ----\n\nThe maps' license\n")
      assert.notInclude(text, "fonts")
    }))

  it.effect("reads a folder named as a license or a notice for the files directly in it, as REUSE's LICENSES", () =>
    Effect.gen(function*() {
      const { result, text } = yield* notices(
        {
          ...stored("reused", "1.0.0", "MIT", {
            LICENSE: "MIT\n",
            NOTICE: "A notice\n",
            "LICENSES/MIT.txt": "The MIT text\n",
            "LICENSES/deeper/Other.txt": "Not read\n"
          }),
          // A package that keeps its license text in LICENSES alone, as REUSE lays it out.
          ...stored("only-reuse", "1.0.0", "MIT", { "LICENSES/MIT.txt": "MIT, REUSE's\n" })
        },
        (root) => [storedModule(root, "reused", "1.0.0"), storedModule(root, "only-reuse", "1.0.0")]
      )
      assert.strictEqual(result._tag, "Success")
      const files = (text ?? "").split("\n").filter((line) => line.startsWith("---- "))
      assert.deepStrictEqual(files, [
        "---- LICENSES/MIT.txt ----",
        "---- LICENSE ----",
        "---- LICENSES/MIT.txt ----",
        "---- NOTICE ----"
      ])
      assert.notInclude(text, "Not read")
    }))

  it.effect("lists a package a dependency's build embeds, as its source map names it, with the text kept for that version", () =>
    Effect.gen(function*() {
      const kept = embeddedPackages.find((embedded) => embedded.name === "core-js")
      assert.isDefined(kept, "no text is kept for core-js")
      // As pdf.js's legacy builds name core-js and their own code.
      const map = JSON.stringify({
        version: 3,
        sources: ["webpack://pdf.js/./node_modules/core-js/internals/a.js", "webpack://pdf.js/./src/own.js", null],
        mappings: ""
      })
      /** The host of the kept text at `version`, whose module `build/main.js` ends in `comment`. */
      const embedding = (version: string, comment: string, files: Files = {}) => ({
        files: stored(kept.host, version, "Apache-2.0", {
          LICENSE: "Apache\n",
          "build/main.js": `export {}\n${comment}\n`,
          ...files
        }),
        modules: (root: string) => [storedModule(root, kept.host, version, "build/main.js")]
      })
      const listedHost = `${kept.host} ${kept.hostVersion}`
      const coreJs = `core-js ${kept.version}, embedded in ${listedHost}`
      const forms: ReadonlyArray<readonly [comment: string, files: Files]> = [
        ["//# sourceMappingURL=main.js.map", { "build/main.js.map": map }],
        // The map in the module's own comment, as rolldown writes it, with its charset.
        [`//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(map).toString("base64")}`, {}]
      ]
      for (const [comment, files] of forms) {
        const { files: all, modules } = embedding(kept.hostVersion, comment, files)
        const { result, text } = yield* notices(all, modules)
        assert.strictEqual(result._tag, "Success")
        assert.deepStrictEqual(listedIn(text), [coreJs, listedHost])
        assert.include(
          text,
          `${coreJs}\nLicense: MIT\n\n---- LICENSE ----\n\nCopyright (c) 2013–2025 Denis Pushkarev (zloirock.ru)\n`
        )
      }
      // A map the package does not ship, which cannot be read.
      const unmapped = yield* notices(
        host("unmapped", { "main.js": "export {}\n//# sourceMappingURL=main.js.map\n" }),
        (root) => [storedModule(root, "unmapped", "1.0.0", "main.js")]
      )
      assert.deepStrictEqual(listedIn(unmapped.text), ["unmapped 1.0.0"])
      // Another version of the host may embed another version, whose copyright
      // lines differ. Its map names core-js alone, since a file of the host's
      // own code fails at a version its tree is not named for.
      const otherVersion = embedding("0.0.1", "//# sourceMappingURL=main.js.map", {
        "build/main.js.map": JSON.stringify({ sources: ["webpack://pdf.js/./node_modules/core-js/internals/a.js"] })
      })
      const otherFailed = yield* failure(otherVersion.files, otherVersion.modules)
      assert.include(
        otherFailed?.message,
        `${kept.host} 0.0.1 embeds core-js, whose license text this repository keeps only as ${listedHost} embeds it`
      )
      // A map in a data URL that holds no JSON in base64, which cannot be read.
      const unreadable = embedding(
        kept.hostVersion,
        `//# sourceMappingURL=data:application/json,${encodeURIComponent(map)}`
      )
      const unreadableFailed = yield* failure(unreadable.files, unreadable.modules)
      assert.include(unreadableFailed?.message, "names its source map in a data URL that holds no JSON in base64")
      const failed = yield* failure(
        host("padded", {
          "main.js": "export {}\n//# sourceMappingURL=main.js.map\n",
          "main.js.map": JSON.stringify({ sources: ["../node_modules/@pad/left/index.js"] })
        }),
        (root) => [storedModule(root, "padded", "1.0.0", "main.js")]
      )
      assert.include(failed?.message, "padded 1.0.0 embeds @pad/left, whose license text this repository does not keep")
    }))

  it.effect("lists every package whose text is kept, embedded in its host at its version, with that text", () =>
    Effect.gen(function*() {
      assert.isNotEmpty(embeddedPackages)
      for (const kept of embeddedPackages) {
        const map = JSON.stringify({ sources: [`webpack://host/./node_modules/${kept.name}/index.js`] })
        const { result, text } = yield* notices(
          stored(kept.host, kept.hostVersion, "MIT", {
            LICENSE: "MIT\n",
            "main.js": "export {}\n//# sourceMappingURL=main.js.map\n",
            "main.js.map": map
          }),
          (root) => [storedModule(root, kept.host, kept.hostVersion, "main.js")]
        )
        assert.strictEqual(result._tag, "Success", `${kept.name} in ${kept.host}`)
        const notice = (text ?? "").split(`${rule}\n`).find((part) =>
          part.startsWith(`${kept.name} ${kept.version}, embedded in ${kept.host} ${kept.hostVersion}\n`)
        )
        assert.include(notice, `License: ${kept.license}\n\n---- LICENSE ----\n\n`)
        assert.match(notice ?? "", /---- LICENSE ----\n\n\S/, `${kept.name}'s kept text is empty`)
      }
    }))

  it.effect("lists a package a build names by a path outside the dependency's folder, and fails on one in no package", () =>
    Effect.gen(function*() {
      const kept = embeddedPackages.find((embedded) => embedded.name === "tldts-core")
      assert.isDefined(kept, "no text is kept for tldts-core")
      /** The host of the kept text, whose module `dist/cjs/index.js` has the source map `map` beside it. */
      const sibling = (map: object) => ({
        files: stored(kept.host, kept.hostVersion, "MIT", {
          LICENSE: "MIT\n",
          "dist/cjs/index.js": "export {}\n//# sourceMappingURL=index.js.map\n",
          "dist/cjs/index.js.map": JSON.stringify(map)
        }),
        modules: (root: string) => [storedModule(root, kept.host, kept.hostVersion, "dist/cjs/index.js")]
      })
      const embedded = `${kept.name} ${kept.version}, embedded in ${kept.host} ${kept.hostVersion}`
      const maps = [
        // As tldts's build of several packages names its sibling's sources and its own.
        { sources: [`../../../${kept.name}/src/domain.ts`, "../../src/suffix-trie.ts", "../../index.ts"] },
        // The same, under a sourceRoot.
        { sourceRoot: "../../..", sources: [`${kept.name}/src/domain.ts`, `${kept.host}/index.ts`] },
        // A query or a fragment that names the host's own package names no
        // file, and hides no package.
        {
          sources: [
            `../../../${kept.name}/src/domain.ts?input=/node_modules/${kept.host}/index.js`,
            `../../../${kept.name}/src/domain.ts#/node_modules/${kept.host}/index.js`
          ]
        }
      ]
      for (const map of maps) {
        const { files, modules } = sibling(map)
        const { result, text } = yield* notices(files, modules)
        assert.strictEqual(result._tag, "Success")
        assert.deepStrictEqual(listedIn(text), [`${kept.host} ${kept.hostVersion}`, embedded])
        assert.include(text, `${embedded}\nLicense: MIT\n\n---- LICENSE ----\n\nCopyright (c) 2017 Thomas Parisot`)
      }
      // A source above every node_modules folder, which no package holds.
      const strayed = sibling({ sources: ["../../../../../../../src/stray.ts"] })
      const failed = yield* failure(strayed.files, strayed.modules)
      assert.include(failed?.message, "names ../../../../../../../src/stray.ts, which is in no package")
    }))

  it.effect("lists another project's code that a dependency embeds from its own tree, with its license, and fails on a file no tree names", () =>
    Effect.gen(function*() {
      const tree = sourceTrees.find((candidate) => candidate.host === "pdfjs-dist")
      assert.isDefined(tree, "pdf.js's source tree is not named")
      const external = `${tree.root}./external/`
      /** The host at `version`, whose module `build/worker.mjs` has a map naming `sources` under `sourceRoot`, with `files`. */
      const embedding = (
        version: string,
        sources: ReadonlyArray<string>,
        { files = {}, sourceRoot }: { readonly files?: Files; readonly sourceRoot?: string } = {}
      ) => ({
        files: stored(tree.host, version, "Apache-2.0", {
          LICENSE: "Apache\n",
          "wasm/LICENSE_PDFJS_QCMS": "MIT License, as pdf.js.qcms gives it\n",
          "build/worker.mjs": "export {}\n//# sourceMappingURL=worker.mjs.map\n",
          "build/worker.mjs.map": JSON.stringify({ sourceRoot, sources }),
          ...files
        }),
        modules: (root: string) => [storedModule(root, tree.host, version, "build/worker.mjs")]
      })
      const workerSources = [
        `${external}qcms/qcms.js`,
        `${external}brotli/decode.js`,
        `${external}qcms/qcms_utils.js`,
        // pdf.js's own code, and webpack's runtime, which need no notice of their own.
        `${tree.root}./src/core/worker.js`,
        `${tree.root}webpack/bootstrap`
      ]
      const named = embedding(tree.hostVersion, workerSources)
      const { result, text } = yield* notices(named.files, named.modules)
      assert.strictEqual(result._tag, "Success")
      // The same map with its namespace moved into a sourceRoot that ends in
      // no slash, each source keeping the slash after it, as the source map
      // format reads to the same files.
      const namespace = tree.root.slice(0, -1)
      const rooted = embedding(tree.hostVersion, workerSources.map((source) => source.slice(namespace.length)), {
        sourceRoot: namespace
      })
      const rootedNotices = yield* notices(rooted.files, rooted.modules)
      assert.strictEqual(rootedNotices.result._tag, "Success")
      assert.strictEqual(rootedNotices.text, text)
      const listedHost = `${tree.host} ${tree.hostVersion}`
      const brotli = `brotli, embedded in ${listedHost} as external/brotli/decode.js`
      const qcms = `pdf.js.qcms, embedded in ${listedHost} as external/qcms/qcms.js`
      const qcmsUtils = `pdf.js, embedded in ${listedHost} as external/qcms/qcms_utils.js`
      assert.deepStrictEqual(listedIn(text), [brotli, qcmsUtils, qcms, listedHost])
      // Brotli's text, which pdf.js ships none of, whole, as this repository
      // keeps it, after the copyright line of the file's header. The kept text
      // is pdf.js 6.5.438's external/brotli/LICENSE_BROTLI, byte for byte: its
      // Git blob id is that file's at the tag.
      const brotliText = readFileSync(
        fileURLToPath(new URL("../scripts/embedded/pdfjs-dist@6.5.438/brotli/LICENSE", import.meta.url)),
        "utf8"
      )
      const blob = Buffer.from(brotliText)
      assert.strictEqual(
        createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${blob.length}\0`), blob])).digest("hex"),
        "0fe2422fa83ecbf70e2a7d6823ec3ce30baa9a97"
      )
      assert.include(
        text,
        `${brotli}\nLicense: MIT\nCopyright 2017 Google Inc. All Rights Reserved.\n\n---- brotli/LICENSE ----\n\n${brotliText.trimEnd()}\n`
      )
      // pdf.js's own file there, with its header's copyright line and pdf.js's license.
      assert.include(
        text,
        `${qcmsUtils}\nLicense: Apache-2.0\nCopyright 2025 Mozilla Foundation\n\n---- LICENSE ----\n\nApache\n`
      )
      // The glue's, as the host ships it.
      assert.include(
        text,
        `${qcms}\nLicense: MIT\n\n---- wasm/LICENSE_PDFJS_QCMS ----\n\nMIT License, as pdf.js.qcms gives it\n`
      )
      // The host's own, with the copyright lines of its own code's headers,
      // each one file's with that file.
      assert.include(
        text,
        [
          listedHost,
          "License: Apache-2.0",
          "Copyright 2012-2026 Mozilla Foundation",
          "Copyright 1996-2003 Glyph & Cog, LLC (src/core/flate_stream.js)",
          "Copyright 2014 Opera Software ASA (src/shared/murmurhash3.js)",
          "",
          "---- LICENSE ----",
          ""
        ].join("\n")
      )
      // A map that names the host's files under another namespace than its
      // tree's, as a later build may, or one of them beside the tree's: what
      // they are cannot be read, so the build fails rather than list none.
      const moved = (source: string) => `webpack:///${source.slice(tree.root.length)}`
      const movedCases = [
        [`${external}brotli/decode.js`, `${tree.root}./src/core/worker.js`].map(moved),
        [`${external}brotli/decode.js`, moved(`${external}qcms/qcms.js`)]
      ]
      for (const sources of movedCases) {
        const movedOut = embedding(tree.hostVersion, sources)
        const movedFailed = yield* failure(movedOut.files, movedOut.modules)
        assert.include(
          movedFailed?.message,
          `names ${
            sources.find((source) => !source.startsWith(tree.root))
          }, which is in no package and not under ${tree.root}, where sourceTrees names ${tree.host}'s files`
        )
      }
      // A file of pdf.js's tree outside its own code that the list does not
      // name, in its external folder or in any other, whose project and
      // license nothing says.
      for (const stray of [`${external}quickjs/quickjs-eval.js`, `${tree.root}./third_party/some-decoder.js`]) {
        const unnamed = embedding(tree.hostVersion, [stray])
        const unnamedFailed = yield* failure(unnamed.files, unnamed.modules)
        assert.include(
          unnamedFailed?.message,
          `names ${stray}, which is outside ${listedHost}'s own code and not named as another project's`
        )
      }
      // Another version of the host, whose files may be others, under other
      // licenses, and whose headers may name other holders: a file of its own
      // code, as one of another project's, is not read as the tree says.
      for (const source of [`${external}brotli/decode.js`, `${tree.root}./src/core/worker.js`]) {
        const otherVersion = embedding("0.0.1", [source])
        const otherFailed = yield* failure(otherVersion.files, otherVersion.modules)
        assert.include(
          otherFailed?.message,
          `names ${source}, which is in no package, and sourceTrees names ${tree.host}'s tree only as ${listedHost} has it: read the files of ${tree.host} 0.0.1 again`
        )
      }
      // A license text the host ships with no text in it.
      const blank = embedding(tree.hostVersion, [`${external}qcms/qcms.js`], {
        files: { "wasm/LICENSE_PDFJS_QCMS": " \n\t\n" }
      })
      const blankFailed = yield* failure(blank.files, blank.modules)
      assert.include(blankFailed?.message, `the license text of ${qcms}, `)
      assert.include(blankFailed?.message, `${sep}${join("wasm", "LICENSE_PDFJS_QCMS")}, holds no text`)
      // A license text the host is said to ship, and does not.
      const unshipped = embedding(tree.hostVersion, [`${external}jbig2/jbig2.js`])
      const unshippedFailed = yield* failure(unshipped.files, unshipped.modules)
      assert.include(unshippedFailed?.message, "LICENSE_PDFJS_JBIG2 cannot be read")
      // Another package whose map names a file by a URL in no package, as
      // pdf.js's maps do, or under a root of its own, as a build that names its
      // sources by where they are published does: no tree of its own says
      // whose code the file is, so the build fails rather than take it as the
      // package's own.
      const unnamedHosts = [
        { sources: [`${external}brotli/decode.js`] },
        { sourceRoot: "https://example.com/other/0123abc/src/", sources: ["index.ts"] }
      ]
      for (const map of unnamedHosts) {
        const elsewhere = yield* failure(
          host("other", {
            "main.js": "export {}\n//# sourceMappingURL=main.js.map\n",
            "main.js.map": JSON.stringify(map)
          }),
          (root) => [storedModule(root, "other", "1.0.0", "main.js")]
        )
        assert.instanceOf(elsewhere, NoticesProblem)
        assert.include(
          elsewhere?.message,
          `names ${map.sources[0]}${
            map.sourceRoot === undefined ? "" : ` under its sourceRoot ${map.sourceRoot}`
          }, which is in no package, and sourceTrees names no tree of other's, so whose it is cannot be told`
        )
      }
    }))

  it.effect("holds what a package embeds to the list of licenses, and its kept text to holding text, as the record keeps them", () =>
    Effect.gen(function*() {
      const inner = "webpack://outer/./node_modules/inner/index.js"
      const work = "webpack://outer/./vendor/work.js"
      const innerNotice = "inner 2.0.0, embedded in outer 1.0.0"
      const workNotice = "work, embedded in outer 1.0.0 as vendor/work.js"
      const { result, text } = yield* notices(
        outerEmbedding([inner, work, "webpack://outer/./src/main.js"], "MIT, as kept\n"),
        outerModules,
        { record: outerRecord("MIT") }
      )
      assert.strictEqual(result._tag, "Success")
      assert.deepStrictEqual(listedIn(text), [innerNotice, "outer 1.0.0", workNotice])
      assert.include(text, `${innerNotice}\nLicense: MIT\n\n---- LICENSE ----\n\nMIT, as kept\n`)
      assert.include(text, `${workNotice}\nLicense: MIT\n\n---- work/LICENSE ----\n\nMIT, as kept\n`)
      const cases: ReadonlyArray<readonly [source: string, named: string, kept: string]> = [
        [inner, innerNotice, "kept/inner@2.0.0/LICENSE"],
        [work, workNotice, "kept/outer@1.0.0/work/LICENSE"]
      ]
      for (const [source, named, kept] of cases) {
        const notAllowed = yield* failure(
          outerEmbedding([source], "GPL\n"),
          outerModules,
          { record: outerRecord("GPL-3.0-only") }
        )
        assert.instanceOf(notAllowed, LicenseNotAllowed)
        assert.deepInclude(notAllowed, { named, license: "GPL-3.0-only" })
        const blank = yield* failure(outerEmbedding([source], " \n\t\n"), outerModules, { record: outerRecord("MIT") })
        assert.instanceOf(blank, NoticesProblem)
        assert.include(blank?.message, `the license text of ${named}, `)
        assert.include(blank?.message, `${sep}${join(kept)}, holds no text`)
      }
    }))

  it.effect("fails on a file that says its code came from another project by a marker the record lacks, naming its file and line", () =>
    Effect.gen(function*() {
      // Each form, in any case, with its address on its line or the next, and its words.
      const marked = adaptedMarkerForms.flatMap((form): ReadonlyArray<readonly [code: string, words: string]> => [
        [`/*\n * ${form.toUpperCase()} ${projectAddress}/x.js\n */\n`, `${form.toUpperCase()} ${projectAddress}/x.js`],
        [`/*\n * Its code is ${form}\n * ${projectAddress}/x.js\n */\n`, `Its code is ${form} ${projectAddress}/x.js`]
      ])
      const records: ReadonlyArray<ReadonlyArray<AdaptedCode>> = [
        [],
        // Listed for another package only.
        [fromProject("borrower", projectNotice())],
        // Listed for this package by other words, as a release's marker that
        // names another commit or file of the project gives.
        [fromProject("lender", projectNotice())]
      ]
      for (const adapted of records) {
        for (const [code, words] of marked) {
          let module = ""
          const failed = yield* failure(borrower("lender", "1.0.0", code), (root) => {
            const modules = borrowedModules("lender")(root)
            module = modules[0] ?? ""
            return modules
          }, { record: adaptedRecord(adapted) })
          assert.instanceOf(failed, NoticesProblem)
          assert.include(failed?.message, `${module}, line 2, says its code is `)
          assert.include(
            failed?.message,
            ` ${projectAddress}/x.js, in the words "${words}", which adaptedCode lists for no origin of lender's: `
          )
        }
      }
    }))

  it.effect("lists a listed origin's notice once, naming each package and release whose files carry its marker", () =>
    Effect.gen(function*() {
      const heading = "project, adapted in borrower 0.9.0, lender 1.0.0, lender 2.0.0"
      const { result, text } = yield* notices(
        {
          ...borrower("lender", "1.0.0", adaptedModule),
          ...borrower("lender", "2.0.0", adaptedModule),
          ...borrower("borrower", "0.9.0", adaptedModule),
          // A second module of one release with the same marker.
          ...stored("lender", "2.0.0", "MIT", { LICENSE: "MIT\n", "lib/again.js": adaptedModule }),
          "kept/adapted/project/LICENSE": "Project's MIT\n"
        },
        (root) => [
          storedModule(root, "lender", "2.0.0", "lib/borrowed.js"),
          storedModule(root, "lender", "2.0.0", "lib/again.js"),
          storedModule(root, "lender", "1.0.0", "lib/borrowed.js"),
          storedModule(root, "borrower", "0.9.0", "lib/borrowed.js")
        ],
        {
          record: adaptedRecord([
            fromProject("lender", projectNotice()),
            fromProject("borrower", projectNotice())
          ])
        }
      )
      assert.strictEqual(result._tag, "Success")
      assert.deepStrictEqual(listedIn(text), ["borrower 0.9.0", "lender 1.0.0", "lender 2.0.0", heading])
      assert.include(
        text,
        `${heading}\nLicense: MIT\nIts notice, as taken from ${projectAddress}/blob/1234/LICENSE\n\n---- project/LICENSE ----\n\nProject's MIT\n`
      )
    }))

  it.effect("passes a listed origin that needs no notice, and writes nothing for it", () =>
    Effect.gen(function*() {
      const { result, text } = yield* notices(
        borrower("lender", "1.0.0", adaptedModule),
        (root) => [storedModule(root, "lender", "1.0.0", "lib/borrowed.js")],
        {
          record: adaptedRecord([
            fromProject("lender", { _tag: "None", reason: "the origin is lender's own repository" })
          ])
        }
      )
      assert.strictEqual(result._tag, "Success")
      assert.deepStrictEqual(listedIn(text), ["lender 1.0.0"])
    }))

  it.effect("reads the sources a bundled module's map holds for markers, as it reads the module", () =>
    Effect.gen(function*() {
      const listed = yield* notices(mappedLender(adaptedModule), borrowedModules("lender"), {
        record: adaptedRecord([fromProject("lender", projectNotice())])
      })
      assert.deepStrictEqual(listedIn(listed.text), ["lender 1.0.0", "project, adapted in lender 1.0.0"])
      let module = ""
      const failed = yield* failure(mappedLender(adaptedModule), (root) => {
        const modules = borrowedModules("lender")(root)
        module = modules[0] ?? ""
        return modules
      }, { record: adaptedRecord([]) })
      assert.instanceOf(failed, NoticesProblem)
      assert.include(
        failed?.message,
        `the source map of ${module} holds ../src/borrowed.ts, whose line 2 says its code is Adapted from ${projectCodeAddress}, in the words "${projectWords}", which adaptedCode lists for no origin of lender's`
      )
    }))

  it.effect("matches a marker in an embedded package's source, which the host's map holds, against that package's entries", () =>
    Effect.gen(function*() {
      const files: Files = {
        ...host("outer", {
          "main.js": "export {}\n//# sourceMappingURL=main.js.map\n",
          "main.js.map": JSON.stringify({
            sources: ["webpack://outer/./node_modules/inner/index.js"],
            sourcesContent: [adaptedModule]
          })
        }),
        "kept/inner@2.0.0/LICENSE": "MIT, as kept\n",
        "kept/adapted/project/LICENSE": "Project's MIT\n"
      }
      const embedded = yield* notices(files, outerModules, {
        record: outerAdapted([fromProject("inner", projectNotice())])
      })
      assert.deepStrictEqual(listedIn(embedded.text), [
        "inner 2.0.0, embedded in outer 1.0.0",
        "outer 1.0.0",
        "project, adapted in inner 2.0.0"
      ])
      const underHost = yield* failure(files, outerModules, {
        record: outerAdapted([fromProject("outer", projectNotice())])
      })
      assert.instanceOf(underHost, NoticesProblem)
      assert.include(
        underHost?.message,
        `holds webpack://outer/./node_modules/inner/index.js, whose line 2 says its code is Adapted from ${projectCodeAddress}, in the words "${projectWords}", which adaptedCode lists for no origin of inner's`
      )
    }))

  it.effect("fails on a marker whose words are not the list's whole, at a listed address: said otherwise, or saying more", () =>
    Effect.gen(function*() {
      const idea: AdaptedCode = {
        ...fromProject("lender", { _tag: "None", reason: "it names an idea" }),
        found: { _tag: "Marker", says: `Based on ${projectCodeAddress}` }
      }
      const ideaOnly = yield* notices(
        lenderSaying(`// Based on ${projectCodeAddress}\nexport {}\n`),
        borrowedModules("lender"),
        { record: adaptedRecord([idea]) }
      )
      assert.deepStrictEqual(listedIn(ideaOnly.text), ["lender 1.0.0"])
      for (
        const words of [
          `Copied from ${projectCodeAddress}`,
          `Based on ${projectCodeAddress} and includes code from that repository.`,
          `This implementation is based on ${projectCodeAddress}`,
          `based on ${projectCodeAddress}`
        ]
      ) {
        const other = yield* failure(lenderSaying(`// ${words}\nexport {}\n`), borrowedModules("lender"), {
          record: adaptedRecord([idea])
        })
        assert.instanceOf(other, NoticesProblem, words)
        assert.include(other?.message, `, line 1, says its code is `, words)
        assert.include(
          other?.message,
          ` ${projectCodeAddress}, in the words "${words}", which adaptedCode lists`,
          words
        )
      }
    }))

  it.effect("takes each address of a marker that names two origins by its words, and fails on it unlisted", () =>
    Effect.gen(function*() {
      const other = "https://example.com/another/origin"
      const words = `Adapted from ${projectCodeAddress} and ${other}/a.js`
      const files = {
        ...borrower("lender", "1.0.0", `// ${words}\nexport {}\n`),
        "kept/adapted/project/LICENSE": "Both\n"
      }
      // One attribution, whose notice is the one its entry keeps for both.
      const both: AdaptedCode = { ...fromProject("lender", projectNotice()), found: { _tag: "Marker", says: words } }
      const listed = yield* notices(files, borrowedModules("lender"), { record: adaptedRecord([both]) })
      assert.deepStrictEqual(listedIn(listed.text), ["lender 1.0.0", "project, adapted in lender 1.0.0"])
      const failed = yield* failure(files, borrowedModules("lender"), {
        record: adaptedRecord([fromProject("lender", projectNotice())])
      })
      assert.instanceOf(failed, NoticesProblem)
      assert.include(
        failed?.message,
        `, line 1, says its code is Adapted from ${projectCodeAddress}, in the words "${words}"`
      )
    }))

  it.effect("fails on two entries of one package with the same words, in either order, whatever their notices", () =>
    Effect.gen(function*() {
      const kept = fromProject("lender", projectNotice())
      const none = fromProject("lender", { _tag: "None", reason: "it names an idea" })
      const otherOrigin = { ...fromProject("lender", projectNotice()), origin: "another" }
      for (const adapted of [[kept, none], [none, kept], [kept, otherOrigin], [kept, kept]]) {
        const twice = yield* failure(lenderSaying(adaptedModule), borrowedModules("lender"), {
          record: adaptedRecord(adapted)
        })
        assert.instanceOf(twice, NoticesProblem)
        assert.strictEqual(
          twice?.message,
          `adaptedCode lists lender's code twice by the words "${projectWords}": keep one entry for them`
        )
      }
      // Two packages' entries with the same words are each their own.
      const two = yield* notices(twoBorrowers("Project's MIT\n"), borrowedModules("lender", "borrower"), {
        record: adaptedRecord([kept, fromProject("borrower", projectNotice())])
      })
      assert.strictEqual(two.result._tag, "Success")
    }))

  it.effect("fails on a marker of an embedded package whose text the record does not keep, as its notice would", () =>
    Effect.gen(function*() {
      const files: Files = {
        ...host("outer", {
          "main.js": "export {}\n//# sourceMappingURL=main.js.map\n",
          "main.js.map": JSON.stringify({
            sources: ["webpack://outer/./node_modules/inner/index.js"],
            sourcesContent: [adaptedModule]
          })
        }),
        "kept/adapted/project/LICENSE": "Project's MIT\n"
      }
      const unkept = yield* failure(files, outerModules, { record: innerKeptForAnotherOuter })
      assert.instanceOf(unkept, NoticesProblem)
      assert.strictEqual(
        unkept?.message,
        "outer 1.0.0 embeds inner, whose license text this repository keeps only as outer 0.9.0 embeds it: read which version of inner it embeds, and keep that version's text in embeddedPackages"
      )
    }))

  it.effect("fails, naming it, on a bundled file or a source its map holds that the parser cannot read", () =>
    Effect.gen(function*() {
      let module = ""
      const named = (root: string) => {
        const modules = borrowedModules("lender")(root)
        module = modules[0] ?? ""
        return modules
      }
      const record = { record: adaptedRecord([fromProject("lender", projectNotice())]) }
      const file = yield* failure(lenderSaying(`${adaptedModule}const = ;\n`), named, record)
      assert.instanceOf(file, NoticesProblem)
      assert.match(
        file?.message ?? "",
        new RegExp(
          `^${
            literalPattern(module)
          } cannot be read by the parser, so what its comments say of code from other projects cannot be told: .*Unexpected token`
        )
      )
      const source = yield* failure(mappedLender(`${adaptedModule}const = ;\n`), named, record)
      assert.instanceOf(source, NoticesProblem)
      assert.include(
        source?.message,
        `the source map of ${module} holds ../src/borrowed.ts, which cannot be read by the parser, so what its comments say of code from other projects cannot be told: `
      )
    }))

  it.effect("reads a source its map holds in the language of the path it resolves to, whatever its query or fragment", () =>
    Effect.gen(function*() {
      const typed = `const said: string = "x"\n// ${projectWords}\nexport {}\n`
      for (const suffix of ["?input=/node_modules/tldts/index.js", "#source", "?raw"]) {
        const files: Files = {
          ...borrower("lender", "1.0.0", "export {}\n//# sourceMappingURL=borrowed.js.map\n"),
          ...stored("lender", "1.0.0", "MIT", {
            LICENSE: "MIT\n",
            "lib/borrowed.js.map": JSON.stringify({ sources: [`../src/borrowed.ts${suffix}`], sourcesContent: [typed] })
          }),
          "kept/adapted/project/LICENSE": "Project's MIT\n"
        }
        const { result, text } = yield* notices(files, borrowedModules("lender"), {
          record: adaptedRecord([fromProject("lender", projectNotice())])
        })
        assert.strictEqual(result._tag, "Success", suffix)
        assert.deepStrictEqual(listedIn(text), ["lender 1.0.0", "project, adapted in lender 1.0.0"], suffix)
      }
    }))

  it.effect("lists an origin found by the file of a marker with no address only when that file is bundled, and still says its line whole", () =>
    Effect.gen(function*() {
      const record = adaptedRecord([{
        package: "lender",
        origin: "project",
        found: { _tag: "File", file: "lib/borrowed.js", says: "Copied from project 1.0, with changes" },
        notice: projectNotice()
      }])
      const said = lenderSaying("x()\n  // Copied from project 1.0, with changes  \nexport {}\n")
      const bundled = yield* notices(said, borrowedModules("lender"), { record })
      assert.deepStrictEqual(listedIn(bundled.text), ["lender 1.0.0", "project, adapted in lender 1.0.0"])
      const other = yield* notices(said, (root) => [storedModule(root, "lender", "1.0.0")], { record })
      assert.deepStrictEqual(listedIn(other.text), ["lender 1.0.0"])
      // A release whose file names another version or build of the project,
      // whose words start or end as the listed ones do, or says more on the line.
      for (const version of ["2.0", "1.0.1", "1.0-rc.1", "1.0+fork.1", "11.0"]) {
        for (
          const line of [
            `Copied from project ${version}, with changes`,
            `Copied from project 1.0, with changes; ${version}`
          ]
        ) {
          let module = ""
          const changed = yield* failure(lenderSaying(`// ${line}\nexport {}\n`), (root) => {
            const modules = borrowedModules("lender")(root)
            module = modules[0] ?? ""
            return modules
          }, { record })
          assert.instanceOf(changed, NoticesProblem, line)
          assert.strictEqual(
            changed?.message,
            `${module}, which adaptedCode names for project's code, no longer says "Copied from project 1.0, with changes": read it again, and list what it holds now in adaptedCode`
          )
        }
      }
    }))

  it.effect("holds an origin's notice to the list of licenses, to holding text, and to being one notice", () =>
    Effect.gen(function*() {
      const modules = borrowedModules("lender", "borrower")
      const notAllowed = yield* failure(twoBorrowers("GPL\n"), modules, {
        record: adaptedRecord([
          fromProject("lender", projectNotice("GPL-3.0-only")),
          fromProject("borrower", projectNotice("GPL-3.0-only"))
        ])
      })
      assert.instanceOf(notAllowed, LicenseNotAllowed)
      assert.deepInclude(notAllowed, {
        named: "project, adapted in borrower 1.0.0, lender 1.0.0",
        license: "GPL-3.0-only"
      })
      const blank = yield* failure(twoBorrowers(" \n\t\n"), modules, {
        record: adaptedRecord([fromProject("lender", projectNotice()), fromProject("borrower", projectNotice())])
      })
      assert.instanceOf(blank, NoticesProblem)
      assert.include(blank?.message, "the license text of project, adapted in borrower 1.0.0, lender 1.0.0, ")
      assert.include(blank?.message, `${sep}${join("kept", "adapted", "project", "LICENSE")}, holds no text`)
      const otherNotices: ReadonlyArray<AdaptedCode["notice"]> = [
        projectNotice("ISC"),
        { _tag: "None", reason: "the origin is borrower's own repository" }
      ]
      for (const other of otherNotices) {
        const twoNotices = yield* failure(twoBorrowers("Project's MIT\n"), modules, {
          record: adaptedRecord([fromProject("lender", projectNotice()), fromProject("borrower", other)])
        })
        assert.instanceOf(twoNotices, NoticesProblem)
        assert.strictEqual(twoNotices?.message, "adaptedCode gives project two different notices")
      }
    }))

  it.effect("reads a source named by a URL as the URL it resolves to, under its sourceRoot with or without a slash", () =>
    Effect.gen(function*() {
      const work = "work, embedded in outer 1.0.0 as vendor/work.js"
      // Its own code and the named file, under a root that ends in no slash,
      // as the source map format joins them, and through `..`; and under the
      // same root with a query or a fragment after it, which names no file.
      for (const sourceRoot of ["webpack://outer/src", "webpack://outer/src?build=1", "webpack://outer/src#top"]) {
        const resolved = yield* notices(
          outerMapped(sourceRoot, ["main.js", "../vendor/work.js"]),
          outerModules,
          { record: outerRecord("MIT") }
        )
        assert.strictEqual(resolved.result._tag, "Success", sourceRoot)
        assert.deepStrictEqual(listedIn(resolved.text), ["outer 1.0.0", work], sourceRoot)
      }
      // A source whose `..` leaves the folder of its own code, or a package's
      // folder, for a file the tree does not name; and one whose query names
      // the host's own package, which names no file.
      const strays = [
        ["webpack://outer/src/", "../vendor/decoder.ts"],
        [undefined, "webpack://outer/./src/../vendor/decoder.ts"],
        [undefined, "webpack://outer/./node_modules/inner/../../vendor/decoder.ts"],
        [undefined, "webpack://outer/vendor/decoder.js?input=/node_modules/outer/index.js"]
      ] as const
      for (const [sourceRoot, source] of strays) {
        const failed = yield* failure(outerMapped(sourceRoot, [source]), outerModules, { record: outerRecord("MIT") })
        assert.include(failed?.message, "which is outside outer 1.0.0's own code and not named as another project's")
      }
      // A URL the parser refuses, as one whose host opens a bracket it does not close.
      const unreadable = yield* failure(outerMapped(undefined, ["webpack://[x/a.js"]), outerModules, {
        record: outerRecord("MIT")
      })
      assert.include(unreadable?.message, "names webpack://[x/a.js, which cannot be read as a URL")
      // A file URL with a host, which names no file on a system without
      // network paths, and on Windows a network path in no package.
      const remote = yield* failure(outerMapped(undefined, ["file://elsewhere/src/a.js"]), outerModules, {
        record: outerRecord("MIT")
      })
      assert.include(
        remote?.message,
        process.platform === "win32"
          ? "names file://elsewhere/src/a.js, which is in no package"
          : "names file://elsewhere/src/a.js, which resolves to file://elsewhere/src/a.js, which names no file on this machine"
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
      assert.deepStrictEqual(listedIn(text), ["entities 4.5.0", "entities 9.1.0", "entities 10.0.0"])
    }))

  it.effect("lists two copies of one version apart when they ship different files, in either order", () =>
    Effect.gen(function*() {
      const files: Files = {
        ...stored("forked", "1.0.0", "MIT", { LICENSE: "MIT\n" }),
        "node_modules/forked/package.json": manifest("forked", "1.0.0", "MIT"),
        "node_modules/forked/LICENSE": "MIT\n",
        "node_modules/forked/NOTICE": "The fork's notice\n",
        "node_modules/forked/index.js": "export {}\n"
      }
      const both = [
        (root: string) => storedModule(root, "forked", "1.0.0"),
        (root: string) => join(root, "node_modules/forked/index.js")
      ]
      for (const order of [both, both.toReversed()]) {
        const { text } = yield* notices(files, (root) => order.map((module) => module(root)))
        assert.deepStrictEqual(listedIn(text), ["forked 1.0.0", "forked 1.0.0"])
        assert.include(text, "The fork's notice\n")
      }
    }))

  it.effect("finds a package in npm's layout, nested under the package that depends on it", () =>
    Effect.gen(function*() {
      const { text } = yield* notices(
        {
          "node_modules/outer/package.json": manifest("outer", "1.0.0", "ISC"),
          "node_modules/outer/LICENSE": "ISC outer\n",
          "node_modules/outer/index.js": "export {}\n",
          "node_modules/outer/node_modules/@inner/lib/index.js": "export {}\n",
          "node_modules/outer/node_modules/@inner/lib/package.json": manifest("@inner/lib", "3.0.0", "BSD-3-Clause"),
          "node_modules/outer/node_modules/@inner/lib/COPYING": "BSD inner\n"
        },
        (root) => [
          join(root, "node_modules/outer/index.js"),
          join(root, "node_modules/outer/node_modules/@inner/lib/index.js")
        ]
      )
      assert.include(text, "@inner/lib 3.0.0\nLicense: BSD-3-Clause\n\n---- COPYING ----\n\nBSD inner\n")
      assert.include(text, "outer 1.0.0\nLicense: ISC\n\n---- LICENSE ----\n\nISC outer\n")
    }))

  it.effect("lists a package of the workspace under another license than the bundle's, and leaves out its own", () =>
    Effect.gen(function*() {
      const { result, text } = yield* notices(
        {
          "package.json": manifest("workspace", "0.0.0"),
          "packages/contract/package.json": manifest("contract", "0.0.0", "MIT"),
          "packages/contract/LICENSE": "MIT, the contract's\n",
          "packages/contract/src/Contract.ts": "export {}\n",
          "packages/engine/src/Engine.ts": "export {}\n",
          "apps/bundled/src/main.ts": "export {}\n",
          "packages/engine/package.json": manifest("engine", "0.0.0", "AGPL-3.0-only"),
          "packages/engine/LICENSE": "AGPL\n"
        },
        (root) => [
          join(root, "packages/contract/src/Contract.ts"),
          join(root, "packages/engine/src/Engine.ts"),
          join(root, "apps/bundled/src/main.ts")
        ]
      )
      assert.strictEqual(result._tag, "Success")
      assert.deepStrictEqual(listedIn(text), ["contract 0.0.0"])
      assert.include(text, "contract 0.0.0\nLicense: MIT\n\n---- LICENSE ----\n\nMIT, the contract's\n")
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
        assert.deepInclude(failed, { named: "bad 1.0.0", license })
      }
    }))

  it.effect("fails on a package without a license, or a license file with text at its root, or a manifest", () =>
    Effect.gen(function*() {
      const noLicenseText = "silent 1.0.0 ships no license file with text at its root"
      const cases: ReadonlyArray<readonly [Files, string]> = [
        [stored("silent", "1.0.0", undefined, { LICENSE: "MIT\n" }), "silent 1.0.0 declares no license"],
        [stored("silent", "1.0.0", "MIT", { "README.md": "MIT\n" }), noLicenseText],
        // A notice is no license.
        [stored("silent", "1.0.0", "MIT", { NOTICE: "A notice\n" }), noLicenseText],
        [stored("silent", "1.0.0", "MIT", { LICENSE: " \n\n", NOTICE: "A notice\n" }), noLicenseText],
        // Nor is a notice in a folder of license texts.
        [stored("silent", "1.0.0", "MIT", { "LICENSES/NOTICE.txt": "A notice\n" }), noLicenseText],
        // A license in a folder inside the package is that folder's.
        [stored("silent", "1.0.0", "MIT", { "lib/LICENSE": "MIT\n" }), noLicenseText],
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

  it.effect("names the workspace's patch of a package as pnpm chooses it, whatever the order of the keys", () =>
    Effect.gen(function*() {
      const diff = "diff --git a/index.js b/index.js\n"
      const files: Files = Object.assign(
        {},
        ...["1.2.3", "1.5.0", "2.0.0"].map((version) => stored("lib", version, "MIT", { LICENSE: "MIT\n" })),
        stored("@scope/always", "0.1.0", "MIT", { LICENSE: "MIT\n" }),
        Object.fromEntries(["any", "range", "always"].map((name) => [`patches/${name}.patch`, diff])),
        // One that says what it is, and under which license, before its diff.
        { "patches/exact.patch": `A patch of lib.\nLicense: MIT, and AGPL-3.0-only for its new lines.\n\n${diff}` }
      )
      const keys = [
        "  lib: patches/any.patch",
        "  lib@1.2.3: patches/exact.patch",
        "  lib@^1.0.0: patches/range.patch",
        "  \"@scope/always@*\": patches/always.patch"
      ]
      for (const order of [keys, keys.toReversed()]) {
        const { text } = yield* notices(
          files,
          (root) => [
            storedModule(root, "lib", "1.2.3"),
            storedModule(root, "lib", "1.5.0"),
            storedModule(root, "lib", "2.0.0"),
            storedModule(root, "@scope/always", "0.1.0")
          ],
          { settings: ["packages: []", "patchedDependencies:", ...order, ""].join("\n") }
        )
        const patchOf = (listed: string) =>
          new RegExp(`${listed}\\nLicense: MIT\\nModified by the patch (\\S+) `).exec(text ?? "")?.[1]
        assert.strictEqual(patchOf("lib 1.2.3"), "patches/exact.patch")
        assert.strictEqual(patchOf("lib 1.5.0"), "patches/range.patch")
        assert.strictEqual(patchOf("lib 2.0.0"), "patches/any.patch")
        assert.strictEqual(patchOf("@scope/always 0.1.0"), "patches/always.patch")
        // Its notice says what the patch says of itself, and only that patch's.
        assert.include(
          text,
          "Modified by the patch patches/exact.patch of the source this package is built from\nThe patch says of "
            + "itself:\nA patch of lib.\nLicense: MIT, and AGPL-3.0-only for its new lines.\n"
        )
        assert.strictEqual(text?.split("The patch says of itself:").length, 2)
      }
      // Two ranges that hold one version, which pnpm refuses too.
      const failed = yield* failure(
        { ...files, "patches/a.patch": diff, "patches/b.patch": diff },
        (root) => [storedModule(root, "lib", "1.5.0")],
        { settings: "patchedDependencies:\n  lib@^1.0.0: patches/a.patch\n  lib@>=1.4.0: patches/b.patch\n" }
      )
      assert.include(failed?.message, "lib 1.5.0 is in more than one range the workspace patches")
      // A patch whose file is not there, which pnpm refuses too.
      const missing = yield* failure(
        files,
        (root) => [storedModule(root, "lib", "1.5.0")],
        { settings: "patchedDependencies:\n  lib: patches/gone.patch\n" }
      )
      assert.include(missing?.message, "the patch patches/gone.patch cannot be read")
    }))

  it.effect("leaves out the bundler's own modules, and fails on a module from anywhere else", () =>
    Effect.gen(function*() {
      const { result, text } = yield* notices({}, () => ["\0rolldown/runtime.js"])
      assert.strictEqual(result._tag, "Success")
      assert.deepStrictEqual(listedIn(text), [])
      for (const module of ["/elsewhere/index.js", "relative/index.js", "rolldown:runtime"]) {
        const failed = yield* failure({}, () => [module])
        assert.instanceOf(failed, NoticesProblem)
        assert.include(failed?.message, `the module ${module} is neither in a package nor in the workspace`)
      }
      const outsidePackages = yield* failure({}, (root) => [join(root, "loose.ts")])
      assert.include(outsidePackages?.message, "is in no package of the workspace")
    }))

  it.effect("fails, writing nothing, outside a pnpm workspace or when the workspace's patches are no mapping", () =>
    Effect.gen(function*() {
      const failed = yield* failure({}, () => [], { settings: "patchedDependencies:\n  - patches/a.patch\n" })
      assert.include(failed?.message, "its patchedDependencies is no mapping of packages to patch files")
      const outside = yield* Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const folder = yield* fileSystem.makeTempDirectoryScoped()
        return yield* Effect.flip(writeThirdPartyNotices({ packageFolder: folder, modules: [] }))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
      assert.include(outside.message, "is in no pnpm workspace")
    }))
})

/** A folder's name that is not `node_modules`, which holds no underscore. */
const Folder = Schema.String.check(Schema.isPattern(/^[a-z.+@][a-z0-9.+@-]{0,10}$/))
/** A package's name without its scope, and a scope, as npm allows them. */
const Name = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,10}$/))
const Scope = Schema.String.check(Schema.isPattern(/^@[a-z0-9][a-z0-9._-]{0,8}$/))
/** Folders above a package, which may hold `node_modules` folders of their own, as pnpm's store does. */
const Prefix = Schema.Array(Schema.Union([Folder, Schema.Literal("node_modules")])).check(Schema.isMaxLength(6))
/** A module's path inside its package, which holds no `node_modules` folder. */
const Inside = Schema.NonEmptyArray(Folder).check(Schema.isMaxLength(5))
const Version = Schema.String.check(
  Schema.isPattern(/^(?:0|[1-9][0-9]{0,2})\.(?:0|[1-9][0-9]{0,2})\.(?:0|[1-9][0-9]{0,2})$/)
)

describe("the copyright lines this test reads", () => {
  it("are those of a header that a compiler's prologue comes before, as in a CommonJS build", () => {
    const header = "/*\n * Copyright 2020 A Holder\n */\n"
    const commonJs =
      `"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\n${header}exports.a = 1;\n`
    assert.deepStrictEqual(headerCopyrightLines(commonJs), [])
    assert.deepStrictEqual(commentCopyrightLines(commonJs), ["Copyright 2020 A Holder"])
    assert.deepStrictEqual(commentCopyrightLines(`${header}// Copyright 2021 Another\nexport const a = 1\n`), [
      "Copyright 2020 A Holder",
      "Copyright 2021 Another"
    ])
  })

  it("are none of a string or a regular expression that holds what starts a comment", () => {
    const code = [
      "\"use strict\";",
      "const terms = \"See https://example.org for Copyright and Terms\";",
      "const quoted = '/* Copyright 2020 Not A Comment */';",
      "const pattern = /\\/\\/ Copyright 2020 Not A Comment either/;",
      "// Copyright 2022 The Only Holder",
      ""
    ].join("\n")
    assert.deepStrictEqual(commentCopyrightLines(code), ["Copyright 2022 The Only Holder"])
  })
})

/** A part of a path, or of a URL's path, `..` among them, that neither escapes. */
const Segment = Schema.String.check(Schema.isPattern(/^(?:\.\.|[a-z0-9_-]{1,8})$/))
const Segments = Schema.Array(Segment).check(Schema.isMaxLength(4))
const SomeSegments = Schema.NonEmptyArray(Segment).check(Schema.isMaxLength(4))
/** A file's name, which ends a source. */
const FileName = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,8}\.js$/))
/** A query or a fragment, of any text but whitespace. */
const Suffix = Schema.String.check(Schema.isPattern(/^[?#]\S{0,12}$/))
/** How a map gives its sourceRoot: as a URL, as a path from the map's folder, or as an absolute path. */
const RootForm = Schema.Literals(["url", "relative", "absolute"])
type RootForm = typeof RootForm.Type

/** A sourceRoot of the form `form`, of `segments`, with no `/` at its end. */
const rootOf = (form: RootForm, segments: ReadonlyArray<string>) =>
  form === "url" ? `webpack://bundle/${segments.join("/")}` : `${form === "absolute" ? "/" : ""}${segments.join("/")}`

/** What `source` under `sourceRoot` resolves to, from a map in `folder`: its URL, or that it cannot be read. */
const resolvedHref = (folder: URL, sourceRoot: string, source: string) => {
  const location = sourceLocationOf(folder, sourceRoot, source)
  return location._tag === "Url" ? location.resolved.href : location._tag
}

describe("sourceLocationOf and placeInTree", () => {
  const tree = sourceTrees.find((candidate) => candidate.host === "domutils")
  /** The folder of a map, which a source given by a path is read from. */
  const mapFolder = new URL("file:///project/node_modules/lib/dist/")
  it("place a source as the writer and the test of the dependencies both read it", () => {
    assert.isDefined(tree, "domutils's tree is not named")
    if (tree === undefined) return
    const commit = tree.root.slice(0, -1)
    /** Where `source` under `sourceRoot` lies in the tree. */
    const placed = (sourceRoot: string, source: string) => {
      const location = sourceLocationOf(mapFolder, sourceRoot, source)
      return location._tag === "Url" ? placeInTree(tree, location.resolved) : location
    }
    // The root as TypeScript writes it, with and without its last slash, and
    // with `./`, a query, a fragment, or a slash that starts the source.
    for (
      const [sourceRoot, source] of [
        [`${commit}/src/`, "stringify.ts"],
        [`${commit}/src`, "stringify.ts"],
        [`${commit}/`, "./src/stringify.ts"],
        [`${commit}/src/`, "stringify.ts?v=1#top"],
        ["", `${commit}/src/stringify.ts`]
      ] as const
    ) {
      assert.deepStrictEqual(placed(sourceRoot, source), { _tag: "Own", path: "src/stringify.ts" }, sourceRoot + source)
    }
    assert.deepStrictEqual(placed(`${commit}/src/`, "../vendor/decoder.ts"), { _tag: "Unplaced" })
    assert.deepStrictEqual(placed("https://example.com/", "src/stringify.ts"), { _tag: "Outside" })
    assert.deepStrictEqual(placed("", "../src/stringify.ts"), { _tag: "Outside" })
    assert.deepStrictEqual(placed("", "webpack://[x/a.js"), { _tag: "Unreadable" })
    assert.deepStrictEqual(placed("webpack://[x/", "a.js"), { _tag: "Unreadable" })
  })

  it("resolves a source by the URL rules, from its map's folder for a path", () => {
    const cases: ReadonlyArray<readonly [sourceRoot: string, source: string, resolved: string]> = [
      // A namespace in the root, each source keeping the slash after it, as
      // the namespace before each source.
      ["webpack://pdf.js", "/webpack/bootstrap", "webpack://pdf.js/webpack/bootstrap"],
      ["", "webpack://pdf.js/webpack/bootstrap", "webpack://pdf.js/webpack/bootstrap"],
      // A path, and a path's query, which names no file.
      ["", "../../tldts-core/src/domain.ts", "file:///project/node_modules/tldts-core/src/domain.ts"],
      [
        "",
        "../../tldts-core/src/domain.ts?input=/node_modules/lib/index.js",
        "file:///project/node_modules/tldts-core/src/domain.ts"
      ],
      ["../..", "tldts-core/src/domain.ts", "file:///project/node_modules/tldts-core/src/domain.ts"],
      ["/elsewhere", "src/a.ts", "file:///elsewhere/src/a.ts"],
      ["", "file:///elsewhere/src/a.ts#top", "file:///elsewhere/src/a.ts"]
    ]
    for (const [sourceRoot, source, resolved] of cases) {
      assert.strictEqual(resolvedHref(mapFolder, sourceRoot, source), resolved, `${source} under ${sourceRoot}`)
    }
  })

  it.prop(
    "resolves a source the same with a query or a fragment after it",
    [Segments, RootForm, Segments, Schema.Boolean, Segments, FileName, Suffix],
    ([folder, form, root, sourceIsUrl, inside, file, suffix]) => {
      const folderUrl = pathToFileURL(resolve("/", ...folder))
      const sourceRoot = rootOf(form, root)
      const source = `${sourceIsUrl ? "webpack://other/" : ""}${[...inside, file].join("/")}`
      const plain = resolvedHref(folderUrl, sourceRoot, source)
      assert.notStrictEqual(plain, "Unreadable")
      assert.strictEqual(resolvedHref(folderUrl, sourceRoot, `${source}${suffix}`), plain)
    }
  )

  it.prop(
    "resolves a source the same under a root with or without its last slash, and with a query or a fragment after it",
    [Segments, RootForm, SomeSegments, Segments, FileName, Suffix],
    ([folder, form, root, inside, file, suffix]) => {
      const folderUrl = pathToFileURL(resolve("/", ...folder))
      const sourceRoot = rootOf(form, root)
      const source = [...inside, file].join("/")
      const plain = resolvedHref(folderUrl, sourceRoot, source)
      assert.notStrictEqual(plain, "Unreadable")
      for (const variant of [`${sourceRoot}/`, `${sourceRoot}${suffix}`, `${sourceRoot}/${suffix}`]) {
        assert.strictEqual(resolvedHref(folderUrl, variant, source), plain, variant)
      }
    }
  )

  it.prop(
    "resolves a source given by a path to the file the path names, as the same file given by a file URL",
    [Segments, Schema.Literals(["none", "relative", "absolute"]), Segments, Schema.Boolean, Segments, FileName],
    ([folder, form, root, absolute, inside, file]) => {
      const folderPath = resolve("/", ...folder)
      const folderUrl = pathToFileURL(folderPath)
      const sourceRoot = form === "none" ? "" : rootOf(form, root)
      const source = `${absolute ? "/" : ""}${[...inside, file].join("/")}`
      const fileUrl = pathToFileURL(resolve(folderPath, sourceRoot, source)).href
      assert.strictEqual(resolvedHref(folderUrl, sourceRoot, source), fileUrl)
      assert.strictEqual(resolvedHref(folderUrl, sourceRoot, fileUrl), fileUrl)
    }
  )
})

/** A form of `adaptedMarkerForms`, by its place in the list. */
const FormAt = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: adaptedMarkerForms.length - 1 }))
/** A form of `adaptedLeadingForms`, by its place in the list. */
const LeadingFormAt = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: adaptedLeadingForms.length - 1 }))
/** How a form's letters are written. */
const LetterCase = Schema.Literals(["lower", "upper", "first"])
/** A web address, of URL characters, that ends in none of what `adaptedMarkersOf` drops from an address's end. */
const Address = Schema.String.check(
  Schema.isPattern(/^https?:\/\/[a-z0-9-]{1,10}\.[a-z]{2,4}(?:\/[A-Za-z0-9_~%.,;:=&?#+-]{0,8}[A-Za-z0-9_~%=&?#+-])?$/)
)
/** Words before a form, of letters that spell no form, and no address. */
const Before = Schema.String.check(Schema.isPattern(/^[xyz ]{0,16}$/))
/** What may end an address: a sentence's end, a closing bracket, a quote, an angle bracket or a backslash. */
const Ending = Schema.Literals(["", ". Then", ", then", ";", ":", ").", ")", "]", "\" +", "' +", "` +", ">", "\\n"])
/** How a comment is written: as `//` lines, as a block on one line, or as a block of ` * ` lines. */
const Written = Schema.Literals(["line", "block", "lines of a block"])
/** Text of comments, of letters that spell no form of `adaptedMarkerForms` and never end a block comment. */
const NoForm = Schema.String.check(Schema.isPattern(/^[xyz0-9 .:#]{0,40}$/))

/** `form`, written in `letters`. */
const written = (form: string, letters: typeof LetterCase.Type): string =>
  letters === "upper"
    ? form.toUpperCase()
    : letters === "first"
    ? `${form.slice(0, 1).toUpperCase()}${form.slice(1)}`
    : form

/** A comment that says `lines`, written as `as` says, on the lines after a first line of code. */
const commentSaying = (lines: ReadonlyArray<string>, as: typeof Written.Type): string =>
  `code\n${
    as === "line"
      ? lines.map((line) => `// ${line}\n`).join("")
      : as === "block"
      ? `/* ${lines.join("\n")} */\n`
      : `/**\n${lines.map((line) => ` * ${line}\n`).join("")} */\n`
  }`

/** The line the first line of `commentSaying` is on. */
const firstLineOf = (as: typeof Written.Type): number => as === "lines of a block" ? 3 : 2

/** The markers of `text`, read as a file named `file`, which the parser must read. */
const markersIn = (text: string, file = "module.js"): ReadonlyArray<AdaptedMarker> => {
  const comments = commentsOf(file, text)
  assert.isTrue(Result.isSuccess(comments), `the parser cannot read ${JSON.stringify(text)}`)
  return Result.isSuccess(comments) ? adaptedMarkersOf(comments.success) : []
}

/** The addresses of the markers of `text`. */
const addressesOf = (text: string, file?: string): ReadonlyArray<string> =>
  markersIn(text, file).map(({ address }) => address)

describe("adaptedMarkersOf", () => {
  it.prop(
    "reads a form in any letter case, in any comment, for the address after it on its line, ended as a sentence ends it, or by a quote, an angle bracket or a backslash",
    [Before, FormAt, LetterCase, Address, Ending, Written],
    ([before, at, letters, address, ending, as]) => {
      const form = written(adaptedMarkerForms[at] ?? "", letters)
      const words = `${before} ${form} ${address}${ending}`.trim()
      assert.deepStrictEqual(markersIn(commentSaying([`${before} ${form} ${address}${ending}`], as)), [
        { line: firstLineOf(as), form, address, words }
      ])
    }
  )

  it.prop(
    "reads a leading form as the first word of a comment, or of a line within one, in any letter case, for the address right after it",
    [LeadingFormAt, LetterCase, Address, Ending, Written],
    ([at, letters, address, ending, as]) => {
      const form = written(adaptedLeadingForms[at] ?? "", letters)
      const words = `${form} ${address}${ending}`
      assert.deepStrictEqual(markersIn(commentSaying([`${form} ${address}${ending}`], as)), [
        { line: firstLineOf(as), form, address, words }
      ])
      // As a comment after code on its line.
      assert.deepStrictEqual(markersIn(`code()  // ${form} ${address}${ending}\n`), [{ line: 1, form, address, words }])
    }
  )

  it.prop(
    "reads the comment's next line's address too after a line left open by its last address, and not after a full stop",
    [FormAt, Address, Address, Schema.Literals([" and", " or", ",", " &", " And"]), Written],
    ([at, first, second, open, as]) => {
      const form = adaptedMarkerForms[at] ?? ""
      assert.deepStrictEqual(addressesOf(commentSaying([`${form} ${first}${open}`, second], as)), [first, second])
      assert.deepStrictEqual(addressesOf(commentSaying([`${form} ${first}${open} it.`, second], as)), [first])
    }
  )

  it.prop(
    "reads the address on the comment's next line for a form with none after it on its own",
    [Before, FormAt, LetterCase, Address, Written],
    ([before, at, letters, address, as]) => {
      const form = written(adaptedMarkerForms[at] ?? "", letters)
      assert.deepStrictEqual(markersIn(commentSaying([`${before} ${form} it`, address], as)), [
        { line: firstLineOf(as), form, address, words: `${`${before} ${form} it`.trim()} ${address}` }
      ])
    }
  )

  it.prop("reads no marker in a comment with no form", [NoForm, Address, Written], ([text, address, as]) => {
    assert.deepStrictEqual(markersIn(commentSaying([`${text} ${address}`, address], as)), [])
  })

  it.prop(
    "gives no address holding whitespace, a quote, an angle bracket or a backslash, nor ending a sentence",
    [Schema.String.check(Schema.isMaxLength(80)), FormAt],
    ([noise, at]) => {
      // In a block comment, which no `*` of the noise can end.
      for (const address of addressesOf(`/* ${adaptedMarkerForms[at]} https://a.b/${noise.replaceAll("*", "")} */`)) {
        assert.notMatch(address, /[\s"'`<>\\]/)
        assert.notMatch(address, /[.,;:]$/)
      }
    }
  )

  it("takes the next line's address only where that line goes on with the comment and holds no form of its own", () => {
    assert.deepStrictEqual(markersIn(`// scored based on link density\nconst home = "${projectAddress}"\n`), [])
    assert.deepStrictEqual(markersIn(`// based on an algorithm\n// adapted from ${projectAddress}/a.js\n`), [
      { line: 2, form: "adapted from", address: `${projectAddress}/a.js`, words: `adapted from ${projectAddress}/a.js` }
    ])
    assert.deepStrictEqual(markersIn(`/* Original work by A.\n${projectAddress}\n*/\n`), [
      { line: 1, form: "Original work", address: projectAddress, words: `Original work by A. ${projectAddress}` }
    ])
    // Line comments with a line of code, or a blank line, between them are two comments.
    for (const between of ["x()\n", "\n"]) {
      assert.deepStrictEqual(markersIn(`// based on an algorithm\n${between}// ${projectAddress}/a.js\n`), [])
    }
  })

  it("drops a closing bracket the address does not open, and keeps one it does", () => {
    assert.deepStrictEqual(addressesOf(`// Adapted from it (${projectAddress}).`), [projectAddress])
    assert.deepStrictEqual(addressesOf(`// Based on https://en.wikipedia.org/wiki/A_(b)`), [
      "https://en.wikipedia.org/wiki/A_(b)"
    ])
  })

  it("gives each address of one form, and each form of a line its own", () => {
    assert.deepStrictEqual(addressesOf(`// adapted from ${projectAddress}/a.js and ${projectAddress}/b.js\n`), [
      `${projectAddress}/a.js`,
      `${projectAddress}/b.js`
    ])
    assert.deepStrictEqual(
      markersIn(`// based on an idea, adapted from ${projectAddress}/a.js\n`).map(({ form }) => form),
      ["adapted from"]
    )
  })

  it("reads no marker in a string, a template or a regular expression, whatever it holds", () => {
    for (
      const code of [
        `x("// based on an idea\\n// adapted from ${projectAddress}/a.js\\nvar y = 'https://other.example'")\n`,
        `const said = "/* Adapted from ${projectAddress}/a.js */"\n`,
        `const said = \`\n// Adapted from \${where} ${projectAddress}/a.js\n\`\n`,
        `const said = /\\/\\/ Adapted from https:\\/\\/example\\.com/\n`
      ]
    ) {
      assert.deepStrictEqual(markersIn(code), [], code)
    }
  })

  it("takes no source map's directive as the comment's next line", () => {
    for (const directive of ["//# sourceMappingURL=", "//@ sourceMappingURL=", "//# sourceURL="]) {
      assert.deepStrictEqual(
        markersIn(`// scored based on link density\n${directive}https://cdn.example/x.js.map\n`),
        []
      )
    }
  })

  it("reads the next line's addresses too where the line leaves its sentence open after its last one", () => {
    for (const open of [" and", " or", ",", " &"]) {
      assert.deepStrictEqual(
        addressesOf(`// Adapted from ${projectAddress}/a.js${open}\n// ${projectAddress}/b.js\n`),
        [
          `${projectAddress}/a.js`,
          `${projectAddress}/b.js`
        ]
      )
    }
    assert.deepStrictEqual(addressesOf(`// Adapted from ${projectAddress}/a.js.\n// ${projectAddress}/b.js\n`), [
      `${projectAddress}/a.js`
    ])
  })

  it("ends an attribution with its comment: no address after it on its line, nor the next line, is its", () => {
    assert.deepStrictEqual(markersIn(`/* Adapted from ${projectAddress}*/ const x = 1`), [
      { line: 1, form: "Adapted from", address: projectAddress, words: `Adapted from ${projectAddress}` }
    ])
    assert.deepStrictEqual(
      markersIn(`/* Adapted from ${projectAddress}/a.js */ const docs = "https://example.org/docs"\n`),
      [{
        line: 1,
        form: "Adapted from",
        address: `${projectAddress}/a.js`,
        words: `Adapted from ${projectAddress}/a.js`
      }]
    )
    assert.deepStrictEqual(markersIn(`/* Score based on link density. */\n// See https://example.org/docs\n`), [])
    assert.deepStrictEqual(markersIn(`/* Adapted from ${projectAddress}/a.js and */\n// https://example.org/docs\n`), [
      {
        line: 1,
        form: "Adapted from",
        address: `${projectAddress}/a.js`,
        words: `Adapted from ${projectAddress}/a.js and`
      }
    ])
    assert.deepStrictEqual(markersIn(`/* x */ y() // Adapted from ${projectAddress}`), [
      { line: 1, form: "Adapted from", address: projectAddress, words: `Adapted from ${projectAddress}` }
    ])
  })

  it("gives each of two comments on one line its own words", () => {
    const idea = `Based on Google Ink's sliding window input model (${projectAddress}/ink).`
    assert.deepStrictEqual(markersIn(`/* ${idea} */ /* Copied from ${projectAddress}/copied. */\nexport {}\n`), [
      { line: 1, form: "Based on", address: `${projectAddress}/ink`, words: idea },
      {
        line: 1,
        form: "Copied from",
        address: `${projectAddress}/copied`,
        words: `Copied from ${projectAddress}/copied.`
      }
    ])
  })

  it("reads a leading form only as the first word of a comment or of a line within one, right before an address", () => {
    for (const form of adaptedLeadingForms) {
      const first = `${form.slice(0, 1).toUpperCase()}${form.slice(1)}`
      const words = `${first} ${projectAddress}/a.js#L1`
      for (
        const [code, line] of [
          [`// ${words}\n`, 1],
          [`/* ${words} */\n`, 1],
          [`/**\n * ${words}\n */\n`, 2],
          [`x() // ${words}\n`, 1],
          [`x(); /* ${words} */\n`, 1]
        ] as const
      ) {
        assert.deepStrictEqual(
          markersIn(code),
          [{ line, form: first, address: `${projectAddress}/a.js#L1`, words }],
          code
        )
      }
    }
    for (
      const none of [
        `const from = "${projectAddress}"`,
        `x("From ${projectAddress}")`,
        `// read from ${projectAddress}`,
        `// From the spec, ${projectAddress}`
      ]
    ) {
      assert.deepStrictEqual(markersIn(none), [], none)
    }
  })

  it("reads no form inside a longer word, and no address that is not a web address", () => {
    assert.deepStrictEqual(markersIn(`// readapted fromage ${projectAddress}\n// Taken from ftp://a/b\n`), [])
  })

  it("counts a comment's lines as the file's, whatever comes before it, and reads TypeScript by its file's name", () => {
    assert.deepStrictEqual(
      markersIn(`const é = "ü𝔸"\n\n/*\n *\n * Adapted from ${projectAddress}\n */\n`).map(({ line }) => line),
      [5]
    )
    assert.deepStrictEqual(addressesOf(`const x: number = 1\n// Adapted from ${projectAddress}\n`, "a.ts"), [
      projectAddress
    ])
  })

  it("reads a JSON file, by its name, as having no comments", () => {
    assert.deepStrictEqual(
      commentsOf("package.json", `{"description": "Adapted from ${projectAddress}"}`),
      Result.succeed([])
    )
  })

  it("reads a file that is no module as CommonJS, as one with a return at its top", () => {
    assert.deepStrictEqual(
      addressesOf(`module.exports = {}\nif (process.env.X) return\n// Adapted from ${projectAddress}\n`, "index.js"),
      [projectAddress]
    )
  })

  it("gives the parser's errors for a file it reads neither as a module nor as CommonJS", () => {
    const comments = commentsOf("module.js", `// Adapted from ${projectAddress}\nconst = ;\n`)
    assert.isTrue(Result.isFailure(comments))
    assert.match(
      Result.isFailure(comments) ? comments.failure : "",
      /^as a module: .*Unexpected token.*; as CommonJS: .*Unexpected token/
    )
  })

  it("ends lines at each of JavaScript's line terminators, in a run of // comments, a block comment and the line count", () => {
    for (const terminator of ["\r", "\u2028", "\u2029", "\r\n"]) {
      const named = JSON.stringify(terminator)
      assert.deepStrictEqual(
        markersIn(`x()${terminator}// This function is adapted from${terminator}// ${projectAddress}/a.js\n`),
        [{
          line: 2,
          form: "adapted from",
          address: `${projectAddress}/a.js`,
          words: `This function is adapted from ${projectAddress}/a.js`
        }],
        named
      )
      assert.deepStrictEqual(
        markersIn(`x()${terminator}/*${terminator} * Adapted from${terminator} * ${projectAddress}/a.js */\n`),
        [{
          line: 3,
          form: "Adapted from",
          address: `${projectAddress}/a.js`,
          words: `Adapted from ${projectAddress}/a.js`
        }],
        named
      )
    }
  })
})

describe("packageFolderOf", () => {
  it.prop(
    "finds the package under the last node_modules folder, scoped or not, with either separator",
    [Prefix, Schema.Boolean, Scope, Name, Inside, Schema.Boolean],
    ([prefix, scoped, scope, name, inside, windows]) => {
      const separator = windows ? "\\" : "/"
      const start = windows ? "C:" : ""
      const folder = [start, ...prefix, "node_modules", ...(scoped ? [scope] : []), name].join(separator)
      const found = packageFolderOf([folder, ...inside].join(separator))
      assert.strictEqual(found, folder)
      assert.strictEqual(packageNameOf(found ?? ""), scoped ? `${scope}/${name}` : name)
    }
  )

  it.prop("finds none in a path with no node_modules folder, or with no file inside a package", [
    Inside,
    Scope
  ], ([inside, scope]) => {
    assert.isUndefined(packageFolderOf(`/${inside.join("/")}`))
    assert.isUndefined(packageFolderOf(`/${inside.join("/")}/node_modules/${scope}/index.js`))
    assert.isUndefined(packageFolderOf(`/${inside.join("/")}/node_modules/${inside[0]}`))
  })
})

/** A module's text before its comment, with no `=`, so with no `sourceMappingURL=` of its own. */
const ModuleText = Schema.String.check(Schema.isPattern(/^[^=]*$/))
/** The forms of the comment, a line's or a block's, `@` being the older one. */
const Comment = Schema.Literals(["//#", "//@", "/*#"])
type Comment = typeof Comment.Type
/** A source map's JSON, which may hold any text. */
const MapContent = Schema.Record(Schema.String, Schema.String)
/** Up to three parameters of a media type, as `charset=utf-8`. */
const Parameters = Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,8}=[a-z0-9-]{1,8}$/))).check(
  Schema.isMaxLength(3)
)
/** A media type other than JSON's, of a top-level type that holds no JSON's. */
const MediaType = Schema.String.check(Schema.isPattern(/^(?:text|image|font)\/[a-z]{1,8}$/))
/** A URL's scheme other than `data`. */
const Scheme = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9+.-]{0,8}$/))

/** `text` ending in a comment of the form `comment` that names `url`, after an earlier one that names another map. */
const withComment = (text: string, comment: Comment, url: string) =>
  `//# sourceMappingURL=earlier.js.map\n${text}\n${comment} sourceMappingURL=${url}${comment === "/*#" ? " */" : ""}\n`

describe("sourceMapReferenceOf", () => {
  it.prop(
    "reads the last comment's relative path as a file beside the module",
    [ModuleText, Comment, Inside],
    ([text, comment, inside]) => {
      const path = inside.join("/")
      assert.deepStrictEqual(sourceMapReferenceOf(withComment(text, comment, path)), { _tag: "File", path })
    }
  )

  it.prop(
    "reads a data URL of JSON in base64 as the map itself, whatever parameters its media type has",
    [ModuleText, Comment, MapContent, Parameters, Schema.Boolean],
    ([text, comment, content, parameters, upper]) => {
      const json = JSON.stringify(content)
      const mediaType = upper ? "APPLICATION/JSON" : "application/json"
      const url = `data:${mediaType}${parameters.map((parameter) => `;${parameter}`).join("")};base64,${
        Buffer.from(json).toString("base64")
      }`
      assert.deepStrictEqual(sourceMapReferenceOf(withComment(text, comment, url)), { _tag: "Inline", json })
    }
  )

  it.prop(
    "takes any other data URL as unreadable, JSON written without base64 or another media type in base64",
    [ModuleText, Comment, MapContent, Parameters, MediaType],
    ([text, comment, content, parameters, mediaType]) => {
      const json = JSON.stringify(content)
      const withParameters = parameters.map((parameter) => `;${parameter}`).join("")
      for (
        const url of [
          `data:application/json${withParameters},${encodeURIComponent(json)}`,
          `data:${mediaType}${withParameters};base64,${Buffer.from(json).toString("base64")}`
        ]
      ) {
        assert.deepStrictEqual(sourceMapReferenceOf(withComment(text, comment, url)), { _tag: "Unreadable", url })
      }
    }
  )

  it.prop(
    "finds nothing in a module that names no map, or names one by an absolute path or another scheme",
    [ModuleText, Comment, Inside, Scheme],
    ([text, comment, inside, scheme]) => {
      const path = inside.join("/")
      assert.isUndefined(sourceMapReferenceOf(text))
      assert.isUndefined(sourceMapReferenceOf(withComment(text, comment, `/${path}`)))
      if (scheme !== "data") assert.isUndefined(sourceMapReferenceOf(withComment(text, comment, `${scheme}://${path}`)))
    }
  )
})

describe("patchSelectorOf", () => {
  it.prop(
    "reads a name, scoped or not, with an exact version, a range, every version or none",
    [Schema.Boolean, Scope, Name, Version],
    ([scoped, scope, unscoped, version]) => {
      const name = scoped ? `${scope}/${unscoped}` : unscoped
      assert.deepStrictEqual(patchSelectorOf(`${name}@${version}`), { name, versions: "exact", version })
      assert.deepStrictEqual(patchSelectorOf(`${name}@^${version}`), {
        name,
        versions: "range",
        version: `^${version}`
      })
      assert.deepStrictEqual(patchSelectorOf(`${name}@*`), { name, versions: "all", version: "*" })
      assert.deepStrictEqual(patchSelectorOf(name), { name, versions: "all", version: "*" })
      assert.isUndefined(patchSelectorOf(`${name}@not a range`))
    }
  )
})

/** The manifest of the installed package at `folder`, as far as this test reads it. */
const manifestOf = (folder: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
    name: Schema.String,
    version: Schema.String,
    dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
  })))(readFileSync(join(folder, "package.json"), "utf8"))

/** The repository's root, whose `pnpm-workspace.yaml` names its patches. */
const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url))

/**
 * The packages `apps/xrio` declares that only its build and its tests use.
 * The command declares everything it needs as a development dependency, since
 * its build bundles them and the packed package declares none; so every other
 * one is a package the command runs, and one added later is read here without
 * a change to this list.
 */
const buildAndTestPackages = new Set([
  // The tests' runner, and its Effect API.
  "vitest",
  "@effect/vitest",
  // Types, which only the type check reads.
  "@types/node",
  "@types/semver",
  // The JSON Schema validator the tests check the settings' and the MCP
  // tools' schemas with.
  "ajv",
  // The bundler the build runs.
  "rolldown"
])

/**
 * The folder of every package the xrio command needs when it runs, found as
 * Node finds them from `apps/xrio`: its development dependencies but those
 * only its build and tests use, and their dependencies, the workspace's
 * packages included, through their own. Optional dependencies are left out,
 * as the workspace leaves pdf.js's canvas out, and so are peers, which a
 * package that uses them also declares or finds through its dependent.
 */
const productionPackages = (): ReadonlyArray<string> => {
  const command = join(repositoryRoot, "apps/xrio")
  const found = new Set<string>()
  const visit = (folder: string) => {
    const { dependencies = {}, devDependencies = {} } = manifestOf(folder)
    const names = folder === command
      ? Object.keys(devDependencies).filter((name) => !buildAndTestPackages.has(name))
      : Object.keys(dependencies)
    for (const name of names) {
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
  visit(command)
  return [...found].filter((folder) => folder.includes(`${sep}node_modules${sep}`))
}

/** A source map, as the case on real dependencies reads one. */
const SourceMap = Schema.fromJsonString(Schema.Struct({
  sourceRoot: Schema.optionalKey(Schema.NullOr(Schema.String)),
  sources: Schema.Array(Schema.NullOr(Schema.String)),
  sourcesContent: Schema.optionalKey(Schema.Array(Schema.NullOr(Schema.String)))
}))

/**
 * The sources of the map that `code`, the code file at `codeFile`, names,
 * none when it names none or a file that is not there: each as the map names
 * it, the URL it resolves to as the writer places it (`sourceLocationOf`),
 * and its content where the map holds it.
 */
const mapSourcesOf = (
  codeFile: string,
  code: string
): ReadonlyArray<{ readonly source: string | null; readonly resolved?: URL; readonly content?: string }> => {
  const reference = sourceMapReferenceOf(code)
  if (reference === undefined || reference._tag === "Unreadable") return []
  const mapFile = reference._tag === "Inline" ? codeFile : join(dirname(codeFile), reference.path)
  if (reference._tag === "File" && !existsSync(mapFile)) return []
  const map = Schema.decodeUnknownSync(SourceMap)(
    reference._tag === "Inline" ? reference.json : readFileSync(mapFile, "utf8")
  )
  const mapFolder = pathToFileURL(dirname(mapFile))
  return map.sources.map((source, index) => {
    const location = source === null ? undefined : sourceLocationOf(mapFolder, map.sourceRoot ?? "", source)
    const content = map.sourcesContent?.[index]
    return {
      source,
      ...(location?._tag === "Url" ? { resolved: location.resolved } : {}),
      ...(typeof content === "string" ? { content } : {})
    }
  })
}

/** The JavaScript files, `.js`, `.cjs` or `.mjs`, in the package at `folder`, by their full paths, without its own `node_modules`. */
const codeFilesIn = (folder: string): ReadonlyArray<string> =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const full = join(folder, entry.name)
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : codeFilesIn(full)
    return entry.isFile() && /\.[cm]?js$/.test(entry.name) ? [full] : []
  })

describe("foldersFrom", () => {
  it("names a module's folders with / on every system, so that a package's folders sort alike wherever it is packed", () => {
    // `\` sorts after `2`, and `/` before it: named with the system's separator, `maps\deep` would come after
    // `maps2` on Windows alone.
    for (
      const [system, path, root] of [["posix", posix, "/work/package"], ["win32", win32, "C:\\work\\package"]] as const
    ) {
      const folders = [path.join(root, "maps", "deep"), path.join(root, "maps2")].flatMap((folder) =>
        foldersFrom(path, root, folder)
      )
      assert.deepStrictEqual(
        [...new Set(folders)].filter((inside) => inside !== "").toSorted(),
        ["maps", "maps/deep", "maps2"],
        system
      )
    }
  })
})

describe("the xrio command's dependencies", () => {
  it.effect(
    "each has a license on the list and a license file, so a bundle of any of them gets its notice",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const root = yield* fileSystem.makeTempDirectoryScoped()
        // The repository's own settings and patches, so that its patches are
        // named, with what each says of itself, in a workspace of the test's
        // own, where the notices file is written.
        yield* fileSystem.copyFile(join(repositoryRoot, "pnpm-workspace.yaml"), join(root, "pnpm-workspace.yaml"))
        yield* fileSystem.copy(join(repositoryRoot, "patches"), join(root, "patches"))
        yield* fileSystem.writeFileString(join(root, "package.json"), manifest("bundled", "0.0.0", "AGPL-3.0-only"))
        const folders = productionPackages()
        // pdf.js's legacy builds, which the content package reads PDFs with,
        // embed core-js, at the version whose text is kept for them.
        const pdfjs = folders.find((folder) => manifestOf(folder).name === "pdfjs-dist") ?? ""
        const coreJs = embeddedPackages.find((embedded) =>
          embedded.name === "core-js" && embedded.host === "pdfjs-dist"
        )
        for (const file of ["pdf.mjs", "pdf.worker.mjs"]) {
          assert.include(readFileSync(join(pdfjs, "legacy/build", file), "utf8"), `version: '${coreJs?.version}'`)
        }
        // Every JavaScript file each of them ships, whichever a bundle holds, so
        // that each source map among them is read for the packages it embeds;
        // not the TypeScript some ship, as Effect's `src/`, which this case does
        // not read, nor
        // pdf.js's viewer, in its two builds, which the bundle does not hold,
        // since nothing imports it, and whose maps name packages it embeds at
        // versions its files do not record. The build's own call of the writer
        // runs over the modules the bundle really holds, so a viewer bundled one
        // day fails the build there.
        const viewer = ["web/pdf_viewer.mjs", "legacy/web/pdf_viewer.mjs"].map((file) => join(pdfjs, file))
        const codeFiles = folders.flatMap((folder) => codeFilesIn(folder)).filter((file) => !viewer.includes(file))
        assert.isAbove(codeFiles.length, 1000, "the dependencies' code files were not found")
        assert.lengthOf(viewer.filter((file) => existsSync(file)), 2, "pdf.js's viewer is not where it was")
        yield* writeThirdPartyNotices({
          packageFolder: root,
          modules: [...folders.map((folder) => join(folder, "package.json")), ...codeFiles]
        })
        const text = yield* fileSystem.readFileString(join(root, noticesFileName))
        const listed = listedIn(text)
        const installed = new Set(folders.map((folder) => {
          const { name, version } = manifestOf(folder)
          return `${name} ${version}`
        }))
        const embedded = embeddedPackages.flatMap((kept) =>
          installed.has(`${kept.host} ${kept.hostVersion}`)
            ? [`${kept.name} ${kept.version}, embedded in ${kept.host} ${kept.hostVersion}`]
            : []
        )
        // Every file each named tree embeds, so that a file named that no
        // build embeds fails here.
        const works = sourceTrees.flatMap((tree) =>
          installed.has(`${tree.host} ${tree.hostVersion}`)
            ? Object.entries(tree.embedded).map(([file, work]) =>
              `${work.name}, embedded in ${tree.host} ${tree.hostVersion} as ${file.replace(/^\.\//, "")}`
            )
            : []
        )
        // One notice for each origin of the adapted code that a kept notice is
        // for, naming the packages of its entries. That an entry's own marker is
        // still there is read below, since another entry of its package and
        // origin can keep the heading.
        const installedNames = new Set(folders.map((folder) => manifestOf(folder).name))
        const kept = adaptedCode.filter((entry) => entry.notice._tag === "Kept")
        const adapted = listed.filter((line) => kept.some(({ origin }) => line.startsWith(`${origin}, adapted in `)))
        assert.lengthOf(adapted, new Set(kept.map(({ origin }) => origin)).size)
        for (const entry of kept) {
          assert.isTrue(
            installedNames.has(entry.package) || embedded.some((line) => line.startsWith(`${entry.package} `)),
            `${entry.package}, which adaptedCode names, is neither installed nor embedded in an installed package`
          )
          const heading = adapted.find((line) => line.startsWith(`${entry.origin}, adapted in `)) ?? ""
          assert.match(
            heading.slice(`${entry.origin}, adapted in `.length),
            new RegExp(`(?:^|, )${literalPattern(entry.package)} `),
            `no file of ${entry.package} needs ${entry.origin}'s notice`
          )
        }
        assert.sameMembers(listed, [...installed, ...embedded, ...works, ...adapted])
        assert.includeMembers(embedded, [
          `core-js ${coreJs?.version}, embedded in pdfjs-dist ${manifestOf(pdfjs).version}`,
          "tldts-core 7.5.4, embedded in tldts 7.5.4"
        ])
        // pdf.js's worker, which the content package reads PDFs with, embeds
        // these from its external folder. Each notice holds the copyright lines
        // of the file's header, as the worker's map holds the file, and its
        // license: Brotli's MIT text, kept; the MIT text of pdf.js.qcms and the
        // BSD-2-Clause text of pdf.js.openjpeg, as pdfjs-dist ships them; and for
        // pdf.js.jbig2, pdf.js's own Apache-2.0 notice of it, which points to the
        // Apache-2.0 text that pdfjs-dist's LICENSE, in pdf.js's notices, holds.
        const pdfjsVersion = manifestOf(pdfjs).version
        const workerMap = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
          sources: Schema.Array(Schema.String),
          sourcesContent: Schema.Array(Schema.String)
        })))(readFileSync(join(pdfjs, "legacy/build/pdf.worker.mjs.map"), "utf8"))
        const noticeOf = (heading: string) =>
          text.split(`${rule}\n`).find((part) => part.startsWith(`${heading}\n`)) ?? ""
        const pdfjsWorks = [
          ["brotli", "external/brotli/decode.js", "by the Brotli Authors."],
          ["pdf.js.qcms", "external/qcms/qcms.js", "Permission is hereby granted, free of charge"],
          ["pdf.js", "external/qcms/qcms_utils.js", "TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION"],
          ["pdf.js.jbig2", "external/jbig2/jbig2.js", "Licensed under the Apache License, Version 2.0"],
          ["pdf.js.openjpeg", "external/openjpeg/openjpeg.js", "Copyright (c) 2024, Mozilla Foundation"]
        ] as const
        for (const [name, file, words] of pdfjsWorks) {
          const notice = noticeOf(`${name}, embedded in pdfjs-dist ${pdfjsVersion} as ${file}`)
          assert.include(notice, words, `${name}'s notice lacks its license`)
          const source = workerMap.sourcesContent[workerMap.sources.indexOf(`webpack://pdf.js/./${file}`)] ?? ""
          assert.isNotEmpty(source, `the worker's map holds no ${file}`)
          for (const line of headerCopyrightLines(source)) {
            assert.include(notice, `\n${line}\n`, `${file}'s ${line} is not kept`)
          }
        }
        assert.include(noticeOf(`pdfjs-dist ${pdfjsVersion}`), "Version 2.0, January 2004")
        // Each copyright line of the header of each file of a named tree's own
        // code, in every map of its host's code files the bundle may hold, which
        // the bundle drops with its comments, is in the host's notice: as the
        // header gives it, or with its file, or within the years a line of the
        // same holder spans. So a later version of the host whose files name
        // another holder, or a later year, fails here. A map that holds no
        // sources' content, as TypeScript writes for each file it builds, names
        // one source, whose comments are the built file's, since TypeScript keeps
        // them, though not always first: each copyright line of any comment of
        // the built file is read for it. Each tree's maps name at least as many
        // files of its own code as it is known to have, so that a lookup that
        // finds too few fails.
        const fewestOwnFiles: Readonly<Record<string, number>> = { "pdfjs-dist": 100, domutils: 10, entities: 10 }
        for (const tree of sourceTrees) {
          const hostFolder = folders.find((folder) =>
            manifestOf(folder).name === tree.host && manifestOf(folder).version === tree.hostVersion
          )
          assert.isDefined(hostFolder, `${tree.host} ${tree.hostVersion}, which sourceTrees names, is not installed`)
          const hostNotice = noticeOf(`${tree.host} ${tree.hostVersion}`).split("\n")
          // The lines between the notice's license and its files.
          const printed = hostNotice.slice(2, hostNotice.indexOf(""))
          const named = (line: string, file: string) =>
            printed.some((candidate) => {
              if (candidate === line || candidate === `${line} (${file})`) return true
              const span = /^Copyright (\d{4})-(\d{4}) (.+)$/.exec(candidate)
              const single = /^Copyright (\d{4}) (.+)$/.exec(line)
              if (span === null || single === null) return false
              const [, from = "", to = "", holder] = span
              const [, year = "", lineHolder] = single
              return lineHolder === holder && from <= year && year <= to
            })
          let ownFiles = 0
          for (const codeFile of codeFiles.filter((file) => file.startsWith(`${hostFolder}${sep}`))) {
            const code = readFileSync(codeFile, "utf8")
            const sources = mapSourcesOf(codeFile, code)
            for (const { source, resolved, content } of sources) {
              const place = resolved === undefined ? undefined : placeInTree(tree, resolved)
              if (place?._tag !== "Own") continue
              assert.isTrue(content !== undefined || sources.length === 1, `${codeFile}'s map holds no ${source}`)
              ownFiles += 1
              const lines = content === undefined ? commentCopyrightLines(code) : headerCopyrightLines(content)
              for (const line of lines) {
                assert.isTrue(named(line, place.path), `${tree.host}'s notice does not name ${line}, of ${place.path}`)
              }
            }
          }
          const fewest = fewestOwnFiles[tree.host]
          assert.isDefined(fewest, `no count of ${tree.host}'s own files is known`)
          assert.isAbove(ownFiles, fewest, `the maps of ${tree.host} name too few files of its own code`)
        }
        // Each entry found by a marker's words is said by a marker of its
        // package's, in a JavaScript file it ships or a source that file's map
        // holds, as the writer reads them, the viewer's included; and each
        // entry found by a file names a file its package ships, whose words the
        // writer's run above holds to the entry. So an entry no file needs any
        // longer fails here: a marker's words changed, or its file moved.
        const said = new Set<string>()
        const read = (owner: string, file: string, content: string) => {
          for (const { words } of markersIn(content, file)) said.add(JSON.stringify([owner, words]))
        }
        for (const folder of folders) {
          const owner = manifestOf(folder).name
          for (const codeFile of codeFilesIn(folder)) {
            const code = readFileSync(codeFile, "utf8")
            read(owner, codeFile, code)
            for (const { resolved, content } of mapSourcesOf(codeFile, code)) {
              if (content === undefined) continue
              // A source in a package's folder, as the writer places it, is that package's.
              const inPackage = resolved === undefined
                ? undefined
                : packageFolderOf(resolved.protocol === "file:" ? fileURLToPath(resolved) : resolved.pathname)
              read(inPackage === undefined ? owner : packageNameOf(inPackage), resolved?.pathname ?? codeFile, content)
            }
          }
        }
        for (const { package: name, origin, found } of adaptedCode) {
          if (found._tag === "Marker") {
            assert.isTrue(
              said.has(JSON.stringify([name, found.says])),
              `no marker of ${name}'s for ${origin} says "${found.says}"`
            )
          } else {
            assert.isTrue(
              folders.some((folder) => manifestOf(folder).name === name && existsSync(join(folder, found.file))),
              `${name} ships no ${found.file}, which adaptedCode names for ${origin}'s code`
            )
          }
        }
        // The packages the bundle is known to hold, so that a lookup that found
        // too few fails here too.
        for (const name of ["effect", "pdfjs-dist", "@photostructure/tz-lookup", "linkedom", "yaml"]) {
          assert.isTrue(listed.some((line) => line.startsWith(`${name} `)), `${name} is not listed`)
        }
        // It parses every JavaScript file the dependencies ship, and every
        // source their maps hold: 1,567 files and 1,649 sources of 44 packages
        // on 2026-12-10. Its time follows the machine's disk and CPU load: about
        // 3 s on an idle machine, 12 to 15 s alone on a busy one, and 30 to 33 s
        // beside the rest of the unit tests at a load average of 42 to 57 and on
        // a CI runner, past the 30 s it had. So it has the 120 s that the
        // slower test projects have.
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000
  )
})
