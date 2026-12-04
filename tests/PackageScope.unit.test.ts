// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"
import { isCheckout, trackedFiles } from "./TrackedFiles.ts"

/** The repository's root, above this file's folder. */
const root = fileURLToPath(new URL("../", import.meta.url))

/**
 * The old scope, written so that this file does not hold it: the npm scope
 * `@xrio` with the slash that starts a package's name in it.
 */
const oldScope = ["@xrio", ""].join("/")

/**
 * The files Git tracks in the checkout at `folder` that hold the old scope,
 * by their paths from it.
 */
const holdingOldScope = (folder: string): Array<string> =>
  trackedFiles(folder).filter((file) => readFileSync(join(folder, file), "latin1").includes(oldScope))

describe("the workspace's package names", () => {
  // The npm scope `@xrio` is another's: a name of ours inside it could one day
  // resolve to a package of theirs. The packages that are published take
  // unscoped names, and those that are not, the scope `@xrio-dev`.
  // Skipped only outside CI, where a copy may lack Git's data: in CI, a Git
  // that cannot read the checkout fails the case rather than skipping it.
  it.skipIf(!isCheckout(root) && process.env["GITHUB_ACTIONS"] !== "true")(
    "leave the scope @xrio nowhere in the repository",
    () => {
      assert.deepStrictEqual(holdingOldScope(root), [])
    }
  )

  it("are found in any tracked file, one in a nested build folder's name included, and not in an untracked one", () => {
    const folder = mkdtempSync(join(tmpdir(), "package-scope-"))
    try {
      const write = (file: string, text: string) => {
        mkdirSync(dirname(join(folder, file)), { recursive: true })
        writeFileSync(join(folder, file), text)
      }
      execFileSync("git", ["init", "-q"], { cwd: folder })
      write("packages/sdk/test/fixtures/dist/consumer.mjs", `import { createClient } from "${oldScope}sdk"\n`)
      write("package.json", `{ "name": "xrio-sdk" }\n`)
      // Added whatever ignore files the machine's Git settings name, as a
      // global one listing `dist/` would keep the fixture out.
      execFileSync("git", ["add", "--force", "."], { cwd: folder })
      write("untracked.mjs", `import "${oldScope}engine"\n`)
      assert.deepStrictEqual(holdingOldScope(folder), ["packages/sdk/test/fixtures/dist/consumer.mjs"])
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
