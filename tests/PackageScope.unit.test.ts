// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"

/** The repository's root, above this file's folder. */
const root = fileURLToPath(new URL("../", import.meta.url))

/**
 * Folders that hold what is installed or built, never what the repository
 * holds: each is one `.gitignore` names. A build made before a rename can
 * still hold an old name there.
 */
const outside = new Set([
  ".git",
  "node_modules",
  "dist",
  ".tsbuild",
  "coverage",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".hypothesis"
])

/**
 * Every file under `folder`, by its path from the repository's root. A
 * symbolic link is not followed, since the links a checkout holds, as its
 * agents' rules, lead outside the repository, and neither is a `.env` file,
 * which `.gitignore` keeps out.
 */
const filesIn = (folder: string): ReadonlyArray<string> =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) return outside.has(entry.name) ? [] : filesIn(path)
    return entry.isFile() && !(entry.name.startsWith(".env") && entry.name !== ".env.example")
      ? [relative(root, path)]
      : []
  })

describe("the workspace's package names", () => {
  // The npm scope `@xrio` is another's: a name of ours inside it could one day
  // resolve to a package of theirs. The packages that are published take
  // unscoped names, and those that are not, the scope `@xrio-dev`.
  it("leave the scope @xrio nowhere in the repository", () => {
    const files = filesIn(root)
    assert.includeMembers(files, [
      "pnpm-lock.yaml",
      join(".changeset", "config.json"),
      join("apps", "xrio", "package.json")
    ])
    const holding = files.filter((file) => /@xrio\//.test(readFileSync(join(root, file), "latin1")))
    assert.deepStrictEqual(holding, [])
  })
})
