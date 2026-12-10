// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import { assert } from "@effect/vitest"
import { icacls } from "@xrio-dev/engine/test/Icacls"
import { Effect, FileSystem } from "effect"
import * as PrivateFile from "../src/PrivateFile.ts"

/** The Users group, by its security identifier: every ordinary account of a Windows machine is in it. */
const usersGroup = "S-1-5-32-545"

/** The permission bits of the entry at `path`, as `stat` gives them. */
export const modeOf = (path: string) =>
  Effect.map(Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.stat(path)), (info) => info.mode & 0o777)

/**
 * Who may do what with `file`, as this system keeps it: its mode; or on
 * Windows, where the mode says nothing of who may read, its access list,
 * with this user (`PrivateFile.windowsAccess`). A case that refuses a file
 * compares it before and after, to show the refusal left it as it was.
 */
export const accessOf = (file: string) =>
  Effect.gen(function*() {
    const windows = yield* PrivateFile.windowsAccess(file)
    return windows === undefined ? { mode: yield* modeOf(file) } : { windows }
  })

/**
 * That `file` is private to this user as the Engine keeps its files: mode
 * `0600`; or on Windows, where Node gives a mode that keeps no one out, an
 * access list that lets no other account read or change it
 * (`PrivateFile.accessProblem`), as a file takes from the private folder it
 * is made in.
 */
export const assertPrivateFile = (file: string) =>
  Effect.gen(function*() {
    const windows = yield* PrivateFile.windowsAccess(file)
    if (windows === undefined) assert.strictEqual(yield* modeOf(file), 0o600, file)
    else assert.isUndefined(PrivateFile.accessProblem({ windows }), file)
  })

/** What other users are let do with a file: read it, or change it. */
export type Loosened = "read" | "change"

/**
 * Lets other users `what` the file at `file`, as a user's own command
 * would: by its mode, `0644` or `0666`; or on Windows, where the mode says
 * nothing of who may read, by a grant to the Users group in its access list.
 */
export const letOthers = (file: string, what: Loosened) =>
  process.platform === "win32"
    ? Effect.sync(() => icacls(file, "/grant", `*${usersGroup}:(${what === "read" ? "R" : "M"})`))
    : Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.chmod(file, what === "read" ? 0o644 : 0o666))

/** The words a refusal of a file `letOthers` loosened so holds on this system. */
export const loosenedWords = (what: Loosened) =>
  process.platform === "win32"
    ? what === "read" ? "other users may read it" : "others may change it"
    : `mode ${what === "read" ? "0644" : "0666"}`
