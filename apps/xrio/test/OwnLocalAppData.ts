// SPDX-License-Identifier: AGPL-3.0-only
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * On Windows, gives the case a `LOCALAPPDATA` of its own, with its `Temp`
 * folder, and puts the one there before back once it has finished: each
 * browser launch makes its directory in `LOCALAPPDATA`'s `Temp` folder and
 * sweeps the ones abandoned there, which on a developer's machine could be a
 * real Session's. Elsewhere, nothing. Given to `beforeEach`.
 */
export const ownLocalAppData = ({ onTestFinished }: { readonly onTestFinished: (end: () => void) => void }) => {
  if (process.platform !== "win32") return
  const previous = process.env["LOCALAPPDATA"]
  const own = mkdtempSync(join(tmpdir(), "xrio-local-"))
  mkdirSync(join(own, "Temp"))
  process.env["LOCALAPPDATA"] = own
  onTestFinished(() => {
    if (previous === undefined) delete process.env["LOCALAPPDATA"]
    else process.env["LOCALAPPDATA"] = previous
    rmSync(own, { recursive: true, force: true })
  })
}
