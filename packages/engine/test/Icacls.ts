// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process"
import { win32 } from "node:path"

/** Windows' own `icacls`, in Windows' system folder. */
export const icaclsPath = win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe")

/**
 * Runs Windows' own `icacls` with `args`, from Windows' system folder, as a
 * user would, to give an entry an access list or an owner `xrio` did not
 * set; its output is not kept. For the tests of the Engine and `xrio` that
 * run on Windows; the TypeScript SDK's tests, which import nothing of the
 * Engine's, keep their own.
 */
export const icacls = (...args: Array<string>) =>
  execFileSync(icaclsPath, args, {
    windowsHide: true,
    stdio: "ignore"
  })
