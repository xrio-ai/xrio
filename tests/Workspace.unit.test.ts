// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The workspace's packages are read in one place,
 * `infra/packages/Workspace.ts`, which the checks under `lint/`, these tests
 * and the checks of the packed packages all read, so that no two of them
 * can come to find other packages with neither failing; and that place
 * finds the packages pnpm finds.
 *
 * Where the workspace's file is read is found from each file's text by
 * pattern: a string or a template that names the file. It runs nothing, and
 * holds the forms the repository's files use and those its cases below name;
 * where a line cannot tell, it is taken for a read. A name built at run time
 * from parts is not seen, and it does not count the reads of a file it
 * lists: a second read added to a listed file is for that file's reviewer to
 * see.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { assert, describe, it } from "vitest"
import { root, workspace } from "../infra/packages/Workspace.ts"
import { skipsOutsideCheckout, trackedFiles, withCheckout } from "./GitCheckout.ts"

/**
 * A string, quoted or a template, that is the workspace's file's name or a
 * path that ends with it, `/pnpm-workspace.yaml`; not a string inside
 * another, whose quote is escaped, nor an object's key, which a fixture's
 * files are written by. A template is read to its closing backtick, so that
 * quotes in an interpolation before the name do not end it.
 */
const namesWorkspaceFile =
  /(?<!\\)(?:(["'])(?:[^"'`\n]*\/)?pnpm-workspace\.yaml\1|`(?:[^`\n]*\/)?pnpm-workspace\.yaml`)(?!:)/u

/** Whether a line is a comment's: it starts with `//`, `/*` or the `*` of a block comment's line. */
const isCommentLine = (line: string): boolean => /^\s*(?:\/\/|\/\*|\*)/u.test(line)

/**
 * The files of the checkout at `folder` that read the workspace's file,
 * `pnpm-workspace.yaml`, as far as a file's text shows it: each tracked
 * TypeScript or JavaScript file outside a `test` folder with a line, not a
 * comment's, that names it in a string (`namesWorkspaceFile`). A package's
 * own tests name it in fixtures and in the messages they check, and read no
 * package from it.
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

/** The workspace's file's name, built from its parts, so that this file's fixtures do not name it themselves. */
const fileName = ["pnpm-workspace", "yaml"].join(".")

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
      // The notices' build reads the file's patchedDependencies, and no package. It is part of the command's
      // build, whose project compiles only apps/xrio/scripts and the packages it references, so it cannot
      // import the reader under infra/. It stands here whole: a second read added to it is not counted.
      "apps/xrio/scripts/ThirdPartyNotices.ts",
      "infra/packages/Workspace.ts"
    ])
  })

  it("are found to be read elsewhere by a file that names the workspace's file in a string", () => {
    const tracked = {
      "infra/packages/Workspace.ts": `readFileSync(join(root, "${fileName}"))\n`,
      "lint/Second.ts": `readFileSync(join(root, '${fileName}'))\n`,
      "tests/Third.unit.test.ts": `readFileSync(new URL("${fileName}", root))\n`,
      "tools/fourth.mjs": `readFileSync("${fileName}")\n`,
      // By a path that ends with it, relative or built.
      "lint/Fifth.ts": `readFileSync(new URL("../${fileName}", import.meta.url))\n`,
      "lint/Sixth.ts": `readFileSync(\`\${root}/${fileName}\`)\n`,
      // A template whose interpolation holds quotes.
      "lint/Seventh.ts": `readFileSync(\`\${join(import.meta.dirname, "..")}/${fileName}\`, "utf8")\n`,
      // A fixture's file of that name, written by its key, and a read beside it.
      "tests/Keyed.unit.test.ts": `const files = { "${fileName}": "packages: []" }\n`,
      "tests/KeyedAndRead.unit.test.ts":
        `const files = { "${fileName}": "packages: []" }\nreadFileSync(join(folder, "${fileName}"), "utf8")\n`,
      // As a choice's value, which a colon follows after a space.
      "lint/Chosen.ts": `const file = given ? "${fileName}" : "other.yaml"\n`,
      // Inside another string, as a fixture's text.
      "lint/Quoted.ts": `const text = "readFileSync(\\"${fileName}\\")"\n`,
      // A package's own test, which names it in a fixture.
      "packages/engine/test/Fixture.test.ts": `readFileSync("${fileName}")\n`,
      // Named in comments, and in a file of another language.
      "lint/Commented.ts": `// as "${fileName}" lists them\n/**\n * reads \`${fileName}\`\n */\n`,
      // Other files, whose names end with it or hold it.
      "lint/Prefixed.ts": `readFileSync("fixtures/invalid-${fileName}")\n`,
      "lint/Other.ts": `readFileSync("${fileName}.bak")\n`,
      "infra/read.sh": `cat "${fileName}"\n`
    }
    assert.deepStrictEqual(withCheckout(tracked, {}, workspaceReaders), [
      "infra/packages/Workspace.ts",
      "lint/Chosen.ts",
      "lint/Fifth.ts",
      "lint/Second.ts",
      "lint/Seventh.ts",
      "lint/Sixth.ts",
      "tests/KeyedAndRead.unit.test.ts",
      "tests/Third.unit.test.ts",
      "tools/fourth.mjs"
    ])
  })
})
