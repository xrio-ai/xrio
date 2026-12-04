// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The workspace's packages are read in one place,
 * `infra/packages/Workspace.ts`, which the checks under `lint/`, these tests
 * and the checks of the packed packages all read, so that no two of them
 * can come to find other packages with neither failing; and that place
 * finds the packages pnpm finds.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { assert, describe, it } from "vitest"
import { root, workspace } from "../infra/packages/Workspace.ts"
import { skipsOutsideCheckout, trackedFiles, withCheckout } from "./GitCheckout.ts"

/** A string, quoted or a template, that ends with the workspace's file's name, as a path to it does. */
const namesWorkspaceFile = /["'`][^"'`\n]*\bpnpm-workspace\.yaml["'`]/u

/** Whether a line is a comment's: it starts with `//`, `/*` or the `*` of a block comment's line. */
const isCommentLine = (line: string): boolean => /^\s*(?:\/\/|\/\*|\*)/u.test(line)

/**
 * The files of the checkout at `folder` that read the workspace's file,
 * `pnpm-workspace.yaml`, as far as a file's text shows it: each tracked
 * TypeScript or JavaScript file outside a `test` folder with a line, not a
 * comment's, that names it in a string, by its name alone or at the end of a
 * path. A package's own tests name it in fixtures and in the messages they
 * check, and read no package from it.
 */
const workspaceReaders = (folder: string): ReadonlyArray<string> =>
  trackedFiles(folder)
    .filter((file) => /\.[cm]?[jt]s$/u.test(file) && !file.split("/").includes("test"))
    .filter((file) =>
      readFileSync(join(folder, file), "utf8")
        .split("\n")
        .some((line) => !isCommentLine(line) && namesWorkspaceFile.test(line))
    )
    .toSorted()

describe("the workspace's packages", () => {
  it("are the packages pnpm finds, but for the workspace's root", () => {
    const listed: ReadonlyArray<{ readonly path: string }> = JSON.parse(
      execFileSync("pnpm", ["--recursive", "list", "--depth", "-1", "--json"], { cwd: root, encoding: "utf8" })
    )
    const found = listed.map(({ path }) => relative(root, path).split("\\").join("/")).filter((folder) => folder !== "")
    // The command's package, the contract and the tests' folder at least, so that two empty lists do not agree.
    assert.includeMembers(found, ["apps/xrio", "packages/contract", "tests"])
    assert.deepStrictEqual(workspace().map(({ folder }) => folder).toSorted(), found.toSorted())
  })

  it.skipIf(skipsOutsideCheckout(root))("are read in one place, and the workspace's file nowhere else", () => {
    assert.deepStrictEqual(workspaceReaders(root), [
      // The notices' build reads the file's patchedDependencies, and no package, inside the command's build.
      "apps/xrio/scripts/ThirdPartyNotices.ts",
      "infra/packages/Workspace.ts",
      // The notices' test and this one, whose fixtures name it; the notices' test reads it through the reader.
      "tests/Notices.unit.test.ts",
      "tests/Workspace.unit.test.ts"
    ])
  })

  it("are found to be read elsewhere by a file that names the workspace's file in a string", () => {
    const tracked = {
      "infra/packages/Workspace.ts": "readFileSync(join(root, \"pnpm-workspace.yaml\"))\n",
      "lint/Second.ts": "readFileSync(join(root, 'pnpm-workspace.yaml'))\n",
      "tests/Third.unit.test.ts": "readFileSync(new URL(\"pnpm-workspace.yaml\", root))\n",
      "tools/fourth.mjs": "readFileSync(\"pnpm-workspace.yaml\")\n",
      // By a path that ends with it, relative or built.
      "lint/Fifth.ts": "readFileSync(new URL(\"../pnpm-workspace.yaml\", import.meta.url))\n",
      "lint/Sixth.ts": "readFileSync(`${root}/pnpm-workspace.yaml`)\n",
      // A package's own test, which names it in a fixture.
      "packages/engine/test/Fixture.test.ts": "const files = { \"pnpm-workspace.yaml\": \"\" }\n",
      // Named in comments, and in a file of another language.
      "lint/Commented.ts": "// as \"pnpm-workspace.yaml\" lists them\n/**\n * reads `pnpm-workspace.yaml`\n */\n",
      // Another file, whose name holds it and does not end with it.
      "lint/Other.ts": "readFileSync(\"other-pnpm-workspace.yaml.bak\")\n",
      "infra/read.sh": "cat \"pnpm-workspace.yaml\"\n"
    }
    assert.deepStrictEqual(withCheckout(tracked, {}, workspaceReaders), [
      "infra/packages/Workspace.ts",
      "lint/Fifth.ts",
      "lint/Second.ts",
      "lint/Sixth.ts",
      "tests/Third.unit.test.ts",
      "tools/fourth.mjs"
    ])
  })
})
