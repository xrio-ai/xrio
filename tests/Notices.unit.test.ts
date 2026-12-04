// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Each package Xrio publishes carries its license's text in its `LICENSE`,
 * and a `NOTICE` that names the copyright holder, as the repository's own
 * `NOTICE` does. A package under the AGPL carries the repository's
 * `LICENSE`, word for word; one under the MIT License carries the MIT
 * License with the holder's copyright line, the same text in each. An npm
 * package's manifest packs its `NOTICE`: a manifest whose `files` lists what
 * it packs, as the contract's and the SDK's do, packs a `NOTICE` only when it
 * names it, though npm never leaves out a `LICENSE`.
 *
 * The `xrio` package bundles the workspace's packages it depends on, so its
 * `NOTICE` names the file of its bundled npm packages' notices and carries,
 * for each of their source files that states a license other than its
 * package's, as the Engine's tables generated from Dawn's and Chromium's
 * data do, a part titled with the name of the work the file is from, which
 * holds the file's copyright line and that license's whole text as the
 * repository holds it, and which its head lists by that name.
 *
 * That the packed contract, TypeScript SDK and Python SDK carry the two files
 * is held by the checks of the packed packages,
 * `infra/packages/license-files.sh` and `sdks/python/check.sh`; the `xrio`
 * package is not packed by a check yet.
 */
import { Schema } from "effect"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  isInterfaceDeclaration,
  isModuleDeclaration,
  isTypeAliasDeclaration,
  ModifierFlags,
  type Statement
} from "typescript/unstable/ast"
import { createVirtualFileSystem } from "typescript/unstable/fs"
import { API } from "typescript/unstable/sync"
import { assert, describe, it } from "vitest"
import { skipsOutsideCheckout, trackedFiles, withCheckout } from "./GitCheckout.ts"
import { type OwnLicense, sourceLicense } from "./LicenseLines.ts"

/** The repository's root, above this file's folder. */
const root = fileURLToPath(new URL("../", import.meta.url))

/**
 * The copyright holder that each `NOTICE`, and each MIT package's `LICENSE`,
 * names. A change of holder changes all of them, and this, at once.
 */
const holder = "Xrio"

/** The copyright line of each `NOTICE` and each MIT package's `LICENSE`. */
const copyrightLine = `Copyright (c) 2026 ${holder}`

/** A package Xrio publishes: its folder, the license it declares, and the manifest that declares it. */
interface Distribution {
  readonly folder: string
  readonly license: OwnLicense
  readonly manifest: "package.json" | "pyproject.toml"
}

/** The packages Xrio publishes: the `xrio` command's, the contract, and the two SDKs. */
const distributions: ReadonlyArray<Distribution> = [
  { folder: "apps/xrio", license: "AGPL-3.0-only", manifest: "package.json" },
  { folder: "packages/contract", license: "MIT", manifest: "package.json" },
  { folder: "packages/sdk", license: "MIT", manifest: "package.json" },
  { folder: "sdks/python", license: "MIT", manifest: "pyproject.toml" }
]

/** The folders of the packages Xrio publishes under `license`. */
const foldersUnder = (license: Distribution["license"]): ReadonlyArray<string> =>
  distributions.filter((distribution) => distribution.license === license).map(({ folder }) => folder)

/** What these tests read of an npm package's manifest. */
const Manifest = Schema.fromJsonString(Schema.Struct({
  name: Schema.String,
  license: Schema.optional(Schema.String),
  files: Schema.optional(Schema.Array(Schema.String)),
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String))
}))

const readManifest = (folder: string) =>
  Schema.decodeUnknownSync(Manifest)(readFileSync(join(folder, "package.json"), "utf8"))

/** The license a manifest declares: `license` in an npm package's, and `license = "..."` in a Python project's. */
const declaredLicense = (distribution: Distribution): string | undefined => {
  const folder = join(root, distribution.folder)
  return distribution.manifest === "package.json"
    ? readManifest(folder).license
    : /^license = "(.*)"$/m.exec(readFileSync(join(folder, "pyproject.toml"), "utf8"))?.[1]
}

const read = (file: string) => readFileSync(join(root, file), "utf8")

/** What a `NOTICE`'s first two lines must say: what it is the notice of, naming Xrio first, then the copyright line. */
const noticeHeadFaults = (file: string): Array<string> => {
  const [title = "", copyright] = read(file).split("\n")
  return [
    ...(title.startsWith("Xrio") ? [] : [`${file} starts with "${title}", which does not name Xrio first`]),
    ...(copyright === copyrightLine ? [] : [`${file}'s second line is "${copyright}", not "${copyrightLine}"`])
  ]
}

/**
 * The folders of the workspace's packages that the package at `from`
 * bundles, in the checkout at `folder`: itself, and each package of the
 * workspace it depends on, as its dependencies or development dependencies
 * name it by a `workspace:` range, and so on, each by its path from the
 * checkout's root. The bundle may hold less of each; none is left out.
 */
const bundledWorkspacePackages = (folder: string, from: string): ReadonlyArray<string> => {
  const byName = new Map(
    trackedFiles(folder)
      .filter((file) => /^(?:apps|packages)\/[^/]+\/package\.json$/.test(file))
      .map((file) => [readManifest(join(folder, dirname(file))).name, dirname(file)] as const)
  )
  const reached = new Set([from])
  for (const packageFolder of reached) {
    const { dependencies = {}, devDependencies = {} } = readManifest(join(folder, packageFolder))
    for (const [name, range] of [...Object.entries(dependencies), ...Object.entries(devDependencies)]) {
      const found = byName.get(name)
      if (range.startsWith("workspace:") && found !== undefined) reached.add(found)
    }
  }
  return [...reached]
}

/** The copyright line among the first lines of a source file's header, without its comment's marks. */
const copyrightOf = (text: string): string | undefined =>
  text.split("\n").slice(0, 5).map((line) => /^\W*(Copyright .*?)\s*$/.exec(line)?.[1]).find((line) =>
    line !== undefined
  )

const oneSpaced = (text: string) => text.replace(/\s+/g, " ").trim()

/** A license's text with its copyright lines left out, read with every run of white space as one space. */
const licenseBody = (text: string) =>
  oneSpaced(text.split("\n").filter((line) => !/^\W*Copyright\b/.test(line)).join("\n"))

/** A `NOTICE`'s parts, each between two lines of `=`, the first being its head. */
const noticeParts = (text: string): ReadonlyArray<string> => text.split(/^=+$/m)

/** A part's title: its first line that is not blank. */
const titleOf = (part: string): string => part.split("\n").find((line) => line.trim() !== "")?.trim() ?? ""

/** A part's text after its title. */
const bodyOf = (part: string): string => {
  const lines = part.split("\n")
  return lines.slice(lines.findIndex((line) => line.trim() !== "") + 1).join("\n")
}

/**
 * The work a bundled file under another project's license is from, which
 * the part of the `NOTICE` that holds its license is titled with and the
 * head lists, and where the repository holds that license's text: the file,
 * and how the text is read from it.
 */
interface LicenseTextSource {
  readonly work: string
  readonly file: string
  readonly read: (text: string) => string
}

/** Dawn's `gpu_info.json` holds its license in its `_comment`, a line to each entry. */
const DawnTable = Schema.fromJsonString(Schema.Struct({ _comment: Schema.Array(Schema.String) }))

/**
 * The work each file the `xrio` package bundles under another project's
 * license is from, and where the repository holds its license's text, by
 * the file's path from the root: Dawn's in the table the Engine's table of
 * GPU architectures is generated from, and Chromium's in the part of the
 * repository's `NOTICE` that holds it.
 */
const licenseTextSources: ReadonlyMap<string, LicenseTextSource> = new Map([
  ["packages/engine/src/generated/gpuArchitectures.ts", {
    work: "Dawn's GPU table",
    file: "packages/engine/dawn/gpu_info.json",
    // oxlint-disable-next-line no-underscore-dangle -- the field's name is Dawn's own, in its gpu_info.json.
    read: (text) => Schema.decodeUnknownSync(DawnTable)(text)._comment.join("\n")
  }],
  ["packages/engine/src/generated/chromeLocales.ts", {
    work: "Chromium's locale data",
    file: "NOTICE",
    read: (text) => bodyOf(noticeParts(text).find((part) => titleOf(part).startsWith("Chromium's license")) ?? "")
  }]
])

/** The file the `xrio` package's build writes with each bundled npm package's notice, which its `NOTICE` names. */
const thirdPartyNotices = "THIRD_PARTY_NOTICES.txt"

/** Whether a top-level statement declares types alone: an interface, a type alias, or a namespace or module under `declare`, exported or not. */
const isTypeDeclaration = (statement: Statement): boolean =>
  isInterfaceDeclaration(statement) || isTypeAliasDeclaration(statement) ||
  (isModuleDeclaration(statement) && (statement.modifierFlags & ModifierFlags.Ambient) !== 0)

/**
 * Whether a TypeScript file declares types alone: each of its top-level
 * statements, as the TypeScript compiler's own parser reads the file, is a
 * type declaration (`isTypeDeclaration`). TypeScript erases such a file from
 * every module that imports it, so no bundle holds it, as none holds the
 * driver's types of the DevTools protocol. A file the parser gives no tree
 * for is not.
 */
const declaresTypesAlone = (text: string): boolean => {
  const file = "/types-alone/file.ts"
  const api = new API({ cwd: dirname(file), fs: createVirtualFileSystem({ [file]: text }) })
  try {
    const source = api.updateSnapshot({ openFiles: [file] }).getDefaultProjectForFile(file)?.program.getSourceFile(file)
    return source !== undefined && source.statements.every(isTypeDeclaration)
  } finally {
    api.close()
  }
}

/**
 * What the `NOTICE` of the package at `from`, in the checkout at `folder`,
 * lacks. Its head, before its first line of `=`, names `thirdPartyNotices`.
 * And for each source file under `src/` of a workspace package it bundles
 * that states a license other than its package's, but for one that declares
 * types alone, a part of the `NOTICE` holds the file's copyright line as a
 * line of its own and the whole text of that license as the repository holds
 * it, its copyright lines left out and its white space read as single
 * spaces; that part is titled with the name of the work the file is from;
 * and the head lists that name, in an entry that starts with `- `, the name
 * and a colon (`sources`, by the file's path, gives the name and the text).
 */
const bundledNoticeFaults = (
  folder: string,
  from: string,
  sources: ReadonlyMap<string, LicenseTextSource> = licenseTextSources
): Array<string> => {
  const parts = noticeParts(readFileSync(join(folder, from, "NOTICE"), "utf8"))
  const head = (parts[0] ?? "").split("\n")
  const files = trackedFiles(folder)
  const headFaults = head.some((line) => line.includes(thirdPartyNotices))
    ? []
    : [`${from}/NOTICE: its head does not name ${thirdPartyNotices}`]
  return headFaults.concat(
    bundledWorkspacePackages(folder, from).flatMap((packageFolder) => {
      const license = readManifest(join(folder, packageFolder)).license
      return files.filter((file) => file.startsWith(`${packageFolder}/src/`)).flatMap((file) => {
        const text = readFileSync(join(folder, file), "utf8")
        const stated = sourceLicense(file, text)
        if (stated === undefined || stated === license || declaresTypesAlone(text)) return []
        const copyright = copyrightOf(text)
        if (copyright === undefined) return [`${file}: states ${stated}, but names no copyright holder`]
        const part = parts.slice(1).find((lines) => lines.split("\n").includes(copyright))
        if (part === undefined) return [`${file}: states ${stated}, but ${from}/NOTICE has no part with "${copyright}"`]
        const source = sources.get(file)
        if (source === undefined) {
          return [`${file}: states ${stated}, but the test does not know its work or where its license's text is`]
        }
        const title = titleOf(part)
        const named = title === source.work
          ? []
          : [`${file}: the part of ${from}/NOTICE with "${copyright}" is titled "${title}", not "${source.work}"`]
        const listed = head.some((line) => /^- ([^:]*):/.exec(line)?.[1] === source.work)
          ? []
          : [`${file}: the head of ${from}/NOTICE does not list "${source.work}"`]
        const body = licenseBody(source.read(readFileSync(join(folder, source.file), "utf8")))
        const whole = body !== "" && oneSpaced(part).includes(body)
          ? []
          : [`${file}: the part of ${from}/NOTICE titled "${title}" lacks the text of ${source.file}`]
        return [...named, ...listed, ...whole]
      })
    })
  )
}

describe("each package Xrio publishes", () => {
  it("declares the license it is listed with", () => {
    for (const distribution of distributions) {
      assert.strictEqual(declaredLicense(distribution), distribution.license, distribution.folder)
    }
  })

  it("carries its license's text in its LICENSE", () => {
    for (const folder of foldersUnder("AGPL-3.0-only")) {
      assert.strictEqual(read(`${folder}/LICENSE`), read("LICENSE"), `${folder}/LICENSE is not the repository's`)
    }
    const mit = foldersUnder("MIT").map((folder) => read(`${folder}/LICENSE`))
    for (const text of mit) {
      assert.isTrue(
        text.startsWith(`MIT License\n\n${copyrightLine}\n\nPermission is hereby granted, free of charge,`),
        `an MIT package's LICENSE starts otherwise: ${text.slice(0, 80)}`
      )
      assert.strictEqual(text, mit[0])
    }
  })

  it("carries a NOTICE that names the holder, as the repository does", () => {
    const notices = ["NOTICE", ...distributions.map(({ folder }) => `${folder}/NOTICE`)]
    assert.deepStrictEqual(notices.flatMap(noticeHeadFaults), [])
  })

  it("packs its NOTICE, which a manifest whose files list what it packs packs only when it names it", () => {
    for (const { folder } of distributions.filter(({ manifest }) => manifest === "package.json")) {
      const { files } = readManifest(join(root, folder))
      assert.isTrue(files === undefined || files.includes("NOTICE"), `${folder}/package.json's files leave out NOTICE`)
    }
  })
})

/** A fixture's npm manifest. */
const fixtureManifest = (
  name: string,
  license: string,
  depending: { readonly dependencies?: Record<string, string>; readonly devDependencies?: Record<string, string> } = {}
) => JSON.stringify({ name, license, ...depending })

/** The header of a fixture's source file under BSD-3-Clause, with `authors`' copyright line. */
const bsdHeader = (authors: string) => `// SPDX-License-Identifier: BSD-3-Clause\n// Copyright ${authors}\n`

/** A fixture's source file under BSD-3-Clause, with `authors`' copyright line, which holds code. */
const bsdSource = (authors: string) => `${bsdHeader(authors)}export const value = 1\n`

describe("the xrio package's NOTICE", () => {
  it.skipIf(skipsOutsideCheckout(root))(
    "holds the copyright line, the license text and an entry of each bundled file under another project's license",
    () => {
      assert.deepStrictEqual(bundledNoticeFaults(root, "apps/xrio"), [])
    }
  )

  it("is found to lack a bundled file's copyright line, license text or entry, and only a bundled file's", () => {
    const rule = "=".repeat(80)
    const license = "Redistribution is permitted\nso long as this notice stays.\nNo warranty."
    const tracked = {
      "apps/xrio/package.json": fixtureManifest("xrio", "AGPL-3.0-only", {
        devDependencies: { engine: "workspace:*", effect: "catalog:" }
      }),
      "apps/xrio/NOTICE": [
        "Xrio",
        "- Named code: under its license below.",
        "- Textless code: under its license below.",
        // An entry that names the license, not the work.
        "- BSD-3-Clause license: under its license below.",
        rule,
        "Named code",
        "Copyright 2022 Named Authors",
        // The same text, wrapped otherwise.
        license.replaceAll("\n", " "),
        rule,
        "Textless code",
        "Copyright 2021 Textless Authors",
        // The text with a sentence left out.
        "Redistribution is permitted\nNo warranty.",
        rule,
        "Unlisted code",
        "Copyright 2020 Unlisted Authors",
        license,
        rule,
        "Sourceless code",
        "Copyright 2019 Sourceless Authors",
        rule,
        // A part titled with the license, not the work.
        "BSD-3-Clause license",
        "Copyright 2013 Retitled Authors",
        license
      ].join("\n"),
      "licenses/text.txt": `Copyright 2000 Some Authors\n${license}\n`,
      "apps/xrio/src/main.ts": "#!/usr/bin/env node\n// SPDX-License-Identifier: AGPL-3.0-only\n",
      "packages/engine/package.json": fixtureManifest("engine", "AGPL-3.0-only", {
        dependencies: { driver: "workspace:*" }
      }),
      "packages/engine/src/named.ts": bsdSource("2022 Named Authors"),
      "packages/engine/src/textless.ts": bsdSource("2021 Textless Authors"),
      "packages/engine/src/unlisted.ts": bsdSource("2020 Unlisted Authors"),
      "packages/engine/src/sourceless.ts": bsdSource("2019 Sourceless Authors"),
      "packages/engine/src/retitled.ts": bsdSource("2013 Retitled Authors"),
      "packages/engine/src/block.ts":
        "/**\n * SPDX-License-Identifier: BSD-3-Clause\n * Copyright 2018 Block Authors\n */\nexport const a = 1\n",
      "packages/engine/src/shebang.ts": `#!/usr/bin/env node\n${bsdSource("2017 Shebang Authors")}`,
      "packages/engine/src/types.ts": `${
        bsdHeader("2016 Types Authors")
      }/** Types. */\nexport declare namespace A {\n  type B = string\n}\nexport interface C {\n  readonly d: A.B\n}\n`,
      "packages/engine/src/typed-value.ts": `${
        bsdHeader("2015 Value Authors")
      }export interface C {}\nexport const c = 1\n`,
      // A value after a comment on the same line, and a value statement indented.
      "packages/engine/src/commented-value.ts": `${
        bsdHeader("2014 Commented Authors")
      }/** Locale aliases. */ export const localeAliases = { idi: "en-US" }\n`,
      "packages/engine/src/indented-value.ts": `${
        bsdHeader("2012 Indented Authors")
      }export interface C {}\n  export const c = 1\n`,
      "packages/engine/src/unnamed.ts": bsdSource("2023 Unnamed Authors"),
      "packages/engine/src/holderless.ts": "// SPDX-License-Identifier: BSD-3-Clause\nexport const value = 1\n",
      "packages/engine/scripts/script.ts": bsdSource("2024 Script Authors"),
      "packages/driver/package.json": fixtureManifest("driver", "MIT"),
      "packages/driver/src/own.ts": "// SPDX-License-Identifier: MIT\n",
      "packages/driver/src/deep.ts": bsdSource("2025 Deep Authors"),
      "packages/apart/package.json": fixtureManifest("apart", "AGPL-3.0-only"),
      "packages/apart/src/apart.ts": bsdSource("2026 Apart Authors")
    }
    const works = {
      named: "Named code",
      textless: "Textless code",
      unlisted: "Unlisted code",
      retitled: "Retitled code"
    }
    const sources = new Map(
      Object.entries(works).map(([name, work]) =>
        [`packages/engine/src/${name}.ts`, { work, file: "licenses/text.txt", read: (whole: string) => whole }] as const
      )
    )
    const faults = withCheckout(tracked, {}, (folder) => bundledNoticeFaults(folder, "apps/xrio", sources))
    assert.deepStrictEqual(faults.toSorted(), [
      "apps/xrio/NOTICE: its head does not name THIRD_PARTY_NOTICES.txt",
      "packages/driver/src/deep.ts: states BSD-3-Clause, but apps/xrio/NOTICE has no part with \"Copyright 2025 Deep Authors\"",
      "packages/engine/src/block.ts: states BSD-3-Clause, but apps/xrio/NOTICE has no part with \"Copyright 2018 Block Authors\"",
      "packages/engine/src/commented-value.ts: states BSD-3-Clause, but apps/xrio/NOTICE has no part with \"Copyright 2014 Commented Authors\"",
      "packages/engine/src/holderless.ts: states BSD-3-Clause, but names no copyright holder",
      "packages/engine/src/indented-value.ts: states BSD-3-Clause, but apps/xrio/NOTICE has no part with \"Copyright 2012 Indented Authors\"",
      "packages/engine/src/retitled.ts: the head of apps/xrio/NOTICE does not list \"Retitled code\"",
      "packages/engine/src/retitled.ts: the part of apps/xrio/NOTICE with \"Copyright 2013 Retitled Authors\" is titled \"BSD-3-Clause license\", not \"Retitled code\"",
      "packages/engine/src/shebang.ts: states BSD-3-Clause, but apps/xrio/NOTICE has no part with \"Copyright 2017 Shebang Authors\"",
      "packages/engine/src/sourceless.ts: states BSD-3-Clause, but the test does not know its work or where its license's text is",
      "packages/engine/src/textless.ts: the part of apps/xrio/NOTICE titled \"Textless code\" lacks the text of licenses/text.txt",
      "packages/engine/src/typed-value.ts: states BSD-3-Clause, but apps/xrio/NOTICE has no part with \"Copyright 2015 Value Authors\"",
      "packages/engine/src/unlisted.ts: the head of apps/xrio/NOTICE does not list \"Unlisted code\"",
      "packages/engine/src/unnamed.ts: states BSD-3-Clause, but apps/xrio/NOTICE has no part with \"Copyright 2023 Unnamed Authors\""
    ])
  })
})
