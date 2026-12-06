// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Result } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { release, tmpdir } from "node:os"
import { join, win32 } from "node:path"
import { setTimeout } from "node:timers/promises"
import {
  placeOf,
  reasonOf,
  recordedRelease,
  type Refusal,
  type Spelling,
  spellingsAt
} from "xrio-contract/test/Spellings"
import * as Storage from "../src/Storage.ts"
import { servedPipe } from "./ServedPipe.ts"

/**
 * On Windows, Storage holds the path of a state directory or a browser
 * directory, and of each part of it it reads, to how Windows reads it before
 * anything opens it: Node's `realpath` and `readlink` open a path, and
 * opening a pipe's name connects to whatever process serves it. These cases
 * hold each of Storage's ways in to the folder's rule of the contract's table
 * of spellings, with a pipe of the test's own that no case may connect to.
 */

const onWindows = process.platform === "win32"

/** Storage's ways in that take a folder's path a user gives, each run to its end or its refusal. */
const waysIn = {
  findStateDirectory: (path: string) => Effect.asVoid(Storage.findStateDirectory(path)),
  findOwnFolder: (path: string) => Effect.asVoid(Storage.findOwnFolder(path)),
  openStateDirectory: (path: string) => Effect.asVoid(Storage.openStateDirectory(path)),
  systemPath: (path: string) => Effect.asVoid(Storage.systemPath(path))
}

/** Whether `spelling` is one the folder's rule refuses: all the read refuses but a separator at the end, which a folder may have. */
const refusedAsFolder = (spelling: Spelling): spelling is Spelling & Refusal =>
  "refused" in spelling && spelling.refused !== "separator"

/** A new folder, removed with all it holds when the scope closes, by the extended form, which reaches every name made. */
const folder = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "storage-windows-paths-"))),
  (made) => Effect.sync(() => rmSync(win32.toNamespacedPath(made), { recursive: true, force: true }))
)

/** Time for the pipe's server to take a connection any way in made. */
const connectionTime = Effect.promise(() => setTimeout(1_000))

describe.runIf(onWindows)("Storage, on a path Windows does not read as on a drive or a share", () => {
  it.effect(
    "refuses a pipe named as the folder, in the pipe namespace and through this machine's share of pipes, at each way in, connecting to none",
    () =>
      Effect.gen(function*() {
        const pipe = `xrio-storage-${process.pid}-${Date.now()}`
        const served = yield* servedPipe(pipe)
        const place = placeOf(join(yield* folder, "norm"), pipe)
        const pipes = spellingsAt(place).filter(refusedAsFolder).filter((spelling) =>
          [`\\\\.\\pipe\\${pipe}`, `\\\\localhost\\pipe\\${pipe}`].includes(spelling.given)
        )
        assert.strictEqual(pipes.length, 2)
        for (const spelling of pipes) {
          for (const [name, wayIn] of Object.entries(waysIn)) {
            const refused = yield* Effect.flip(wayIn(spelling.given))
            assert.strictEqual(refused.path, spelling.given, name)
            assert.strictEqual(refused.reason, reasonOf(spelling), `${name}: ${spelling.given}`)
          }
        }
        yield* connectionTime
        assert.strictEqual(served.connections(), 0)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect(
    "refuses a missing folder under a name Windows reads as the null device, naming that part, before it is opened",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        const device = join(parent, "NUL")
        const reason = `Windows reads it as \\\\.\\NUL, which names no drive and no share, as a pipe's or another `
          + "device's name does, and only a file or a folder on a drive or a share is read"
        for (
          const [name, wayIn] of Object.entries({
            openStateDirectory: waysIn.openStateDirectory,
            systemPath: waysIn.systemPath
          })
        ) {
          const refused = yield* Effect.flip(wayIn(join(device, "state")))
          assert.strictEqual(refused.path, device, name)
          assert.strictEqual(refused.reason, reason, name)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect(
    "holds each spelling of the contract's table to the folder's rule as a state directory, connecting to no pipe",
    () =>
      Effect.gen(function*() {
        const pipe = `xrio-storage-spellings-${process.pid}-${Date.now()}`
        const served = yield* servedPipe(pipe)
        const spellings = spellingsAt(placeOf(join(yield* folder, "norm"), pipe))
        assert.strictEqual(spellings.length, 80)
        const ruleReasons = spellings.filter(refusedAsFolder).map(reasonOf)
        // A device's name is read as each release reads it, so its rows hold only on the release they were recorded on.
        const recordedHere = release() === recordedRelease
        for (const spelling of spellings) {
          const { given } = spelling
          if (spelling.byRelease === true && !recordedHere) continue
          const found = yield* Effect.result(waysIn.findStateDirectory(given))
          if (refusedAsFolder(spelling)) {
            assert.isTrue(Result.isFailure(found), given)
            if (Result.isFailure(found)) {
              assert.strictEqual(found.failure.path, given, given)
              assert.strictEqual(found.failure.reason, reasonOf(spelling), given)
            }
            continue
          }
          // Not refused by the rule: whatever else the look finds of it, a folder missing or not one.
          if (Result.isFailure(found)) assert.notInclude(ruleReasons, found.failure.reason, given)
        }
        yield* connectionTime
        assert.strictEqual(served.connections(), 0)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
