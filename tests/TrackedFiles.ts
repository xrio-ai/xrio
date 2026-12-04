// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { join } from "node:path"

/**
 * Whether `folder` is the top of a Git checkout. A copy of the repository
 * without Git's data, as a test run on another machine may make, has no list
 * of the files the repository holds.
 */
export const isCheckout = (folder: string): boolean => {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: folder, encoding: "utf8" })
  return top.status === 0 && realpathSync(top.stdout.trim()) === realpathSync(folder)
}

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
