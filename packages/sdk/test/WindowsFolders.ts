// SPDX-License-Identifier: MIT
/**
 * What the SDK's tests on Windows need of a folder's access list: a folder
 * made private as the Engine makes its state directory, so that a key file
 * written in it takes a list the Engine and a client take as private; and
 * a grant a user would add, through Windows' own `icacls`, run from
 * Windows' system folder. `makePrivate` does nothing on any other system;
 * `icacls` is for Windows alone. The Engine's tests have a helper of their
 * own for `icacls`, which an MIT package's tests do not import.
 *
 * @module
 */
import { Effect } from "effect"
import { execFileSync } from "node:child_process"
import { win32 } from "node:path"

/** Whether these tests run on Windows. */
export const onWindows = process.platform === "win32"

/** The Users group, every account of the machine. */
export const users = "S-1-5-32-545"

/** Windows' own program `name`, from its system folder, run with `args`, giving what it prints. */
const system32 = (name: string, ...args: Array<string>) =>
  execFileSync(win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", name), args, {
    windowsHide: true,
    encoding: "utf8"
  })

/** Runs Windows' own `icacls` with `args`. */
export const icacls = (...args: Array<string>) => system32("icacls.exe", ...args)

/**
 * The security identifier of the account this process runs as, as `whoami`
 * prints it, the last field of its one line of comma-separated values.
 */
const thisAccount = Effect.flatMap(
  Effect.sync(() => /"(S-1-[0-9-]+)"\s*$/u.exec(system32("whoami.exe", "/user", "/fo", "csv", "/nh"))?.[1]),
  (account) => account === undefined ? Effect.die("whoami gave no security identifier") : Effect.succeed(account)
)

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
