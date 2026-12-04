// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

/**
 * Whether `folder` is the top of a Git checkout. A copy of the repository
 * without Git's data, as a test run on another machine may make, has no list
 * of the files the repository holds.
 */
const isCheckout = (folder: string): boolean => {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: folder, encoding: "utf8" })
  return top.status === 0 && realpathSync(top.stdout.trim()) === realpathSync(folder)
}

/**
 * Whether a test of the files the checkout at `folder` tracks skips: only
 * outside CI, where a copy may lack Git's data. In CI, a Git that cannot read
 * the checkout fails the test rather than skipping it.
 */
export const skipsOutsideCheckout = (folder: string): boolean =>
  !isCheckout(folder) && process.env["GITHUB_ACTIONS"] !== "true"

/**
 * The files Git tracks in the checkout at `folder`, by their paths from it.
 * Only tracked files: what is installed, built or written by a test while it
 * runs is not what the repository holds. A tracked file deleted from the
 * working tree is left out.
 */
export const trackedFiles = (folder: string): Array<string> =>
  execFileSync("git", ["ls-files", "-z"], { cwd: folder, encoding: "utf8" })
    .split("\0")
    .filter((file) => file !== "" && existsSync(join(folder, file)))

/** Files to write in a checkout: each file's text, by its path from the checkout's top. */
export type Files = Readonly<Record<string, string>>

/**
 * What `use` gives for a new Git checkout in a temporary folder, removed once
 * `use` returns or throws: `tracked` written and added, whatever ignore files
 * the machine's Git settings name, as a global one listing `dist/` would keep
 * a fixture under a `dist` folder out; then `untracked` written and not added.
 */
export const withCheckout = <A>(tracked: Files, untracked: Files, use: (folder: string) => A): A => {
  const folder = mkdtempSync(join(tmpdir(), "checkout-"))
  try {
    const write = (files: Files) => {
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(folder, file)), { recursive: true })
        writeFileSync(join(folder, file), text)
      }
    }
    execFileSync("git", ["init", "-q"], { cwd: folder })
    write(tracked)
    execFileSync("git", ["add", "--force", "."], { cwd: folder })
    write(untracked)
    return use(folder)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}
