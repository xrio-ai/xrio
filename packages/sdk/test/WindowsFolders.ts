// SPDX-License-Identifier: MIT
/**
 * What the SDK's tests on Windows need of a folder's access list: a folder
 * made private as the Engine makes its state directory, so that a key file
 * written in it takes a list the Engine and a client take as private; and
 * a grant a user would add, through Windows' own `icacls`, run from
 * Windows' system folder. Each does nothing on any other system.
 *
 * @module
 */
import { Effect } from "effect"
import { execFileSync } from "node:child_process"
import { win32 } from "node:path"
import * as KeyFile from "../src/KeyFile.ts"

/** Whether these tests run on Windows. */
export const onWindows = process.platform === "win32"

/** The Users group, every account of the machine. */
export const users = "S-1-5-32-545"

/** Runs Windows' own `icacls` with `args`; its output is not kept. */
export const icacls = (...args: Array<string>) =>
  execFileSync(win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe"), args, {
    windowsHide: true,
    stdio: "ignore"
  })

/** The security identifier of the account this process runs as, read as a client reads it, through `node:ffi`. */
const thisAccount = Effect.gen(function*() {
  const Windows = yield* Effect.promise(() => import("xrio-contract/windows"))
  const ffi = yield* Effect.promise((yield* KeyFile.FfiHost).load)
  return yield* Effect.orDie(
    Effect.flatMap(Windows.functionsOf("this process", ffi, "this Node has no node:ffi"), Windows.userWith)
  )
})

/**
 * Makes `folder` private as the Engine makes a state directory, on Windows:
 * its list taken from no folder above, and passing on to what it holds every
 * right to this user and the system, and to OWNER RIGHTS reading the list
 * alone. Elsewhere it does nothing, since a folder's mode is not what a key
 * file's read judges there.
 */
export const makePrivate = (folder: string) =>
  onWindows
    ? Effect.flatMap(thisAccount, (account) =>
      Effect.sync(() =>
        icacls(
          folder,
          "/inheritance:r",
          "/grant:r",
          `*${account}:(OI)(CI)F`,
          "*S-1-5-18:(OI)(CI)F",
          "*S-1-3-4:(OI)(CI)(RC)"
        )
      ))
    : Effect.void
