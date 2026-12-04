// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Each package Xrio publishes carries its license's text in its `LICENSE`,
 * and a `NOTICE` that names the copyright holder, as the repository's own
 * `NOTICE` does. A package under the AGPL carries the repository's
 * `LICENSE`, word for word; one under the MIT License carries the MIT
 * License with the holder's copyright line, the same text in each. An npm
 * package's manifest packs its `NOTICE`, which npm leaves out unless the
 * manifest's `files` names it, though it never leaves out a `LICENSE`.
 *
 * The `xrio` package bundles the workspace's packages it depends on, so its
 * `NOTICE` carries the copyright line of each of their source files that
 * states a license other than its package's, as the Engine's tables
 * generated from Dawn's and Chromium's data do.
 *
 * That each packed file carries the two files is held by the checks of the
 * packed packages, `infra/packages/license-files.sh` and
 * `sdks/python/check.sh`.
 */
import { Schema } from "effect"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"
import { isCheckout, trackedFiles, withCheckout } from "./GitCheckout.ts"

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
  readonly license: "AGPL-3.0-only" | "MIT"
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

/** The license a source file's SPDX line, on its first line, states, if it has one there. */
const spdxLicense = (text: string): string | undefined =>
  /SPDX-License-Identifier: (\S+)/.exec(text.split("\n")[0] ?? "")?.[1]

/** The copyright line among the first lines of a source file's header, without its comment's marks. */
const copyrightOf = (text: string): string | undefined =>
  text.split("\n").slice(0, 5).map((line) => /^\W*(Copyright .*?)\s*$/.exec(line)?.[1]).find((line) =>
    line !== undefined
  )

/**
 * What the `NOTICE` of the package at `from`, in the checkout at `folder`,
 * lacks: for each source file under `src/` of a workspace package it
 * bundles that states a license other than its package's, a line naming the
 * file, unless the `NOTICE` holds the file's copyright line as a line of its
 * own.
 */
const bundledNoticeFaults = (folder: string, from: string): Array<string> => {
  const notice = new Set(readFileSync(join(folder, from, "NOTICE"), "utf8").split("\n"))
  const files = trackedFiles(folder)
  return bundledWorkspacePackages(folder, from).flatMap((packageFolder) => {
    const license = readManifest(join(folder, packageFolder)).license
    return files.filter((file) => file.startsWith(`${packageFolder}/src/`)).flatMap((file) => {
      const text = readFileSync(join(folder, file), "utf8")
      const stated = spdxLicense(text)
      if (stated === undefined || stated === license) return []
      const copyright = copyrightOf(text)
      if (copyright === undefined) return [`${file}: states ${stated}, but names no copyright holder`]
      return notice.has(copyright) ? [] : [`${file}: states ${stated}, but ${from}/NOTICE lacks "${copyright}"`]
    })
  })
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

  it("packs its NOTICE, which npm packs only when the manifest's files name it", () => {
    for (const { folder } of distributions.filter(({ manifest }) => manifest === "package.json")) {
      const { files } = readManifest(join(root, folder))
      assert.isTrue(files === undefined || files.includes("NOTICE"), `${folder}/package.json's files leave out NOTICE`)
    }
  })
})

/** A fixture's npm manifest, with `dependencies` as its development dependencies. */
const fixtureManifest = (name: string, license: string, dependencies: Record<string, string> = {}) =>
  JSON.stringify({ name, license, devDependencies: dependencies })

/** A fixture's source file under BSD-3-Clause, with `authors`' copyright line. */
const bsdSource = (authors: string) => `// SPDX-License-Identifier: BSD-3-Clause\n// Copyright ${authors}\n`

describe("the xrio package's NOTICE", () => {
  // Skipped only outside CI, where a copy may lack Git's data, as the license lines' test is.
  it.skipIf(!isCheckout(root) && process.env["GITHUB_ACTIONS"] !== "true")(
    "holds the copyright line of each bundled file under another project's license",
    () => {
      assert.deepStrictEqual(bundledNoticeFaults(root, "apps/xrio"), [])
    }
  )

  it("is found to lack a bundled file's copyright line, and only a bundled file's", () => {
    const tracked = {
      "apps/xrio/package.json": fixtureManifest("xrio", "AGPL-3.0-only", { engine: "workspace:*", effect: "catalog:" }),
      "apps/xrio/NOTICE": "Xrio\n\nCopyright 2022 Named Authors\n",
      "apps/xrio/src/main.ts": "// SPDX-License-Identifier: AGPL-3.0-only\n",
      "packages/engine/package.json": fixtureManifest("engine", "AGPL-3.0-only", { driver: "workspace:*" }),
      "packages/engine/src/named.ts": bsdSource("2022 Named Authors"),
      "packages/engine/src/unnamed.ts": bsdSource("2023 Unnamed Authors"),
      "packages/engine/src/holderless.ts": "// SPDX-License-Identifier: BSD-3-Clause\n",
      "packages/engine/scripts/script.ts": bsdSource("2024 Script Authors"),
      "packages/driver/package.json": fixtureManifest("driver", "MIT"),
      "packages/driver/src/own.ts": "// SPDX-License-Identifier: MIT\n",
      "packages/driver/src/deep.ts": bsdSource("2025 Deep Authors"),
      "packages/apart/package.json": fixtureManifest("apart", "AGPL-3.0-only"),
      "packages/apart/src/apart.ts": bsdSource("2026 Apart Authors")
    }
    assert.deepStrictEqual(withCheckout(tracked, {}, (folder) => bundledNoticeFaults(folder, "apps/xrio")).toSorted(), [
      "packages/driver/src/deep.ts: states BSD-3-Clause, but apps/xrio/NOTICE lacks \"Copyright 2025 Deep Authors\"",
      "packages/engine/src/holderless.ts: states BSD-3-Clause, but names no copyright holder",
      "packages/engine/src/unnamed.ts: states BSD-3-Clause, but apps/xrio/NOTICE lacks \"Copyright 2023 Unnamed Authors\""
    ])
  })
})
