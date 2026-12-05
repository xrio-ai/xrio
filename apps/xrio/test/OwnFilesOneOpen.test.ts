// SPDX-License-Identifier: AGPL-3.0-only
// On Windows, each small file of `xrio`'s own is read through one handle on
// the entry at its name, which gives its list with its bytes. These cases
// change the name in the gap a reader that opened the name twice had, by
// wrapping Node's own `lstat` and `open` of the plain path, which such a
// reader called before reading the name and the one-handle reader does not.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { SessionPool, Storage } from "@xrio-dev/engine"
import { systemPath } from "@xrio-dev/engine/test/Paths"
import { Effect, Exit, FileSystem, Option } from "effect"
import { execFileSync } from "node:child_process"
import { renameSync, symlinkSync, writeFileSync } from "node:fs"
import { win32 } from "node:path"
import { vi } from "vitest"
import * as BrowserBuilds from "../src/BrowserBuilds.ts"
import * as OwnFiles from "../src/OwnFiles.ts"

/** What a case wants run just before Node's `lstat` or `open` of a path, and whether it ran. */
interface Hook {
  readonly path: string
  readonly run: () => void
}

/** The hooks this file's cases set, and the one runner of a hook, which `vi.mock`'s factory, hoisted, can reach. */
const hooks = vi.hoisted(() => {
  const state = {
    beforeLstat: undefined as Hook | undefined,
    beforeOpen: undefined as Hook | undefined,
    ran: false,
    /** Runs `hook` once, where `path` is its path, as the call it stands before is made. */
    before: (hook: Hook | undefined, path: unknown) => {
      if (hook !== undefined && path === hook.path && !state.ran) {
        state.ran = true
        hook.run()
      }
    }
  }
  return state
})

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>()
  return {
    ...actual,
    lstat: (...args: Parameters<typeof actual.lstat>) => {
      hooks.before(hooks.beforeLstat, args[0])
      return actual.lstat(...args)
    },
    open: (...args: Parameters<typeof actual.open>) => {
      hooks.before(hooks.beforeOpen, args[0])
      return actual.open(...args)
    }
  }
})

/** Runs Windows' own `icacls` with `args`, as a user would, to give an entry a list `xrio` did not set. */
const icacls = (...args: Array<string>) =>
  execFileSync(win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe"), args, {
    windowsHide: true,
    stdio: "ignore"
  })

describe.runIf(process.platform === "win32")("xrio's own small files on Windows, read through one open", () => {
  it.effect("uses no default file put in place between a look at its name and its read, unjudged", () =>
    Effect.gen(function*() {
      const releaseRuns = yield* SessionPool.runnableBuilds()
      const library = Option.getOrThrow(yield* SessionPool.personaLibraryVersion())
      const defaultFile = BrowserBuilds.currentName(releaseRuns) ?? assert.fail("this release is made for no version")
      const fileSystem = yield* FileSystem.FileSystem
      const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      const directory = win32.join(parent, "browsers")
      yield* Storage.openStateDirectory(directory, { refuseShared: true })
      const file = win32.join(directory, defaultFile)
      // There is no default file. Just before a read through Node's `lstat` of its name, one with a grant of its own to
      // Users is put there, as a reader that judged the name first and then read it afresh would find it.
      hooks.ran = false
      hooks.beforeLstat = {
        path: file,
        run: () => {
          writeFileSync(file, JSON.stringify({ version: library, executable: "chrome" }))
          icacls(file, "/grant", "*S-1-5-32-545:(R)")
        }
      }
      const found = yield* Effect.exit(BrowserBuilds.current(directory, releaseRuns))
      hooks.beforeLstat = undefined
      // The one open finds nothing at the name. Its one `lstat` comes after that, of the extended path, `\\?\` before
      // it, which the wrap does not match, and only tells an entry gone from one still there, which it would refuse,
      // not read: none is the default. Where a reader made an `lstat` of the plain path before reading the name, the
      // file put there was read with no judgment of its list.
      assert.isFalse(hooks.ran)
      assert.isTrue(Exit.isSuccess(found) && Option.isNone(found.value), String(found))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("takes no file through a link to the very same file put at its name between a look and an open", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      const file = win32.join(folder, "current.json")
      const aside = win32.join(folder, "aside.json")
      writeFileSync(file, "{}")
      // Just before a read through Node's `open` of its name, the file is moved aside in the folder and a link to it,
      // the very same file, put at its name, which an open by the name follows.
      hooks.ran = false
      hooks.beforeOpen = {
        path: file,
        run: () => {
          renameSync(file, aside)
          symlinkSync(aside, file, "file")
        }
      }
      const read = yield* Effect.exit(OwnFiles.readOwn(file))
      hooks.beforeOpen = undefined
      // The one open reads the file at the name as itself and calls no Node `open` of it, so the name is never made a
      // link: its text is read. Where a reader opened the name by Node's `open`, it read the file through the link.
      assert.isFalse(hooks.ran)
      assert.isTrue(Exit.isSuccess(read) && Option.getOrUndefined(read.value) === "{}", String(read))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
