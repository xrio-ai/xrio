// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { withCheckout } from "./GitCheckout.ts"

/** The test of the packed command's check, which reads the repository's paths from Git's list of its files. */
const script = fileURLToPath(new URL("../infra/packages/test-check-command.sh", import.meta.url))

/** The script's own path in a copy of the repository at `root`, as its folder there holds it. */
const copiedInto = (root: string) => {
  mkdirSync(join(root, "infra", "packages"), { recursive: true })
  const copy = join(root, "infra", "packages", "test-check-command.sh")
  cpSync(script, copy)
  return copy
}

/** Runs the copy at `copy` with `GITHUB_ACTIONS` as `actions` says, none of this process's own. */
const run = (copy: string, actions: string | undefined) => {
  const { GITHUB_ACTIONS: _, ...others } = process.env
  return spawnSync("bash", [copy], {
    encoding: "utf8",
    env: actions === undefined ? others : { ...others, GITHUB_ACTIONS: actions }
  })
}

describe("test-check-command.sh outside a Git checkout", () => {
  it("says in one line that it did not run, and why, and passes, outside CI", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "copy-")))
    try {
      const ran = run(copiedInto(root), undefined)
      assert.strictEqual(ran.status, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        `skipped: ${root} is no Git checkout, whose list of files the check of the repository's paths reads; CI runs `
          + "this test in one\n"
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("runs in CI, where a copy that cannot be checked fails it", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "copy-")))
    try {
      const ran = run(copiedInto(root), "true")
      // Past the skip, it fails on the copy, which holds none of the scripts it sources.
      assert.notStrictEqual(ran.status, 0)
      assert.notInclude(ran.stdout, "skipped")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("runs in a checkout outside CI", () => {
    withCheckout({ "README.md": "" }, {}, (folder) => {
      const ran = run(copiedInto(folder), undefined)
      assert.notStrictEqual(ran.status, 0)
      assert.notInclude(ran.stdout, "skipped")
    })
  })
})
