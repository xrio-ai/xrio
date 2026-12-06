// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Result } from "effect"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { release, tmpdir } from "node:os"
import { join, win32 } from "node:path"
import { setTimeout } from "node:timers/promises"
import {
  entriesAt,
  placeOf,
  reasonOf,
  recordedRelease,
  type Refusal,
  type Spelling,
  spellingsAt
} from "xrio-contract/test/Spellings"
import * as Storage from "../src/Storage.ts"
import * as WindowsPaths from "../src/WindowsPaths.ts"
import * as WindowsSecurity from "../src/WindowsSecurity.ts"
import { servedPipe } from "./ServedPipe.ts"

/**
 * On Windows, Storage holds the path of a state directory or a browser
 * directory, and of each part of it it reads, to how Windows reads it and
 * how Node opens it, before anything opens it: Node's `realpath` and
 * `readlink` open a path, and opening a pipe's name connects to whatever
 * process serves it. These cases hold each of Storage's ways in to that
 * rule, with a pipe of the test's own that no case may connect to, and the
 * contract's table of spellings to it through Windows' own functions.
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

/** Each path of `refusals` refused at each of Storage's ways in, by its path and with its reason. */
const refusedAtEachWayIn = (refusals: ReadonlyArray<readonly [string, string | undefined]>) =>
  Effect.gen(function*() {
    for (const [given, reason] of refusals) {
      assert.isDefined(reason, given)
      for (const [name, wayIn] of Object.entries(waysIn)) {
        const refused = yield* Effect.flip(wayIn(given))
        assert.strictEqual(refused.path, given, name)
        assert.strictEqual(refused.reason, reason, `${name}: ${given}`)
      }
    }
  })

/** What Node's own `realpath` gives for `path`: the path it resolves to, or the error it fails with. */
const resolvedByNode = (path: string) =>
  Effect.promise(() =>
    realpath(path).then(
      (resolved) => ({ resolved }),
      (error: NodeJS.ErrnoException) => ({ code: error.code, message: error.message })
    )
  )

describe.runIf(onWindows)(
  "Storage, on a path Windows does not read, or Node would not open, as on a drive or a share",
  () => {
    it.effect(
      "refuses a pipe named as the folder, in the pipe namespace and through this machine's share of pipes, at each way in, connecting to none",
      () =>
        Effect.gen(function*() {
          const pipe = `xrio-storage-${process.pid}-${Date.now()}`
          const served = yield* servedPipe(pipe)
          const place = placeOf(join(yield* folder, "norm"), pipe)
          // The table's two, refused by Windows' reading.
          const pipes = spellingsAt(place).filter(refusedAsFolder).filter((spelling) =>
            [`\\\\.\\pipe\\${pipe}`, `\\\\localhost\\pipe\\${pipe}`].includes(spelling.given)
          )
          assert.strictEqual(pipes.length, 2)
          yield* refusedAtEachWayIn(pipes.map((spelling) => [spelling.given, reasonOf(spelling)] as const))
          yield* connectionTime
          assert.strictEqual(served.connections(), 0)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "refuses a pipe reached by a .. in the extended form, which Windows reads as written on a drive or a share and Node out of it, at each way in, connecting to none",
      () =>
        Effect.gen(function*() {
          const pipe = `xrio-storage-up-${process.pid}-${Date.now()}`
          const served = yield* servedPipe(pipe)
          const place = placeOf(join(yield* folder, "norm"), pipe)
          const byNode = [
            `\\\\?\\${place.drive}\\..\\pipe\\${pipe}`,
            `\\\\?\\UNC\\localhost\\${place.shareName}\\..\\pipe\\${pipe}`
          ]
          // Refused in the words of the rule (`WindowsPaths.problemOf`), which name Node's own reading of the path.
          const reading = yield* WindowsSecurity.reading(place.base)
          const reasons = byNode.map((given) => [given, WindowsPaths.problemOf(given, reading)] as const)
          for (const [given, reason] of reasons) {
            assert.include(reason, `Node, which opens it, reads it as ${win32.toNamespacedPath(given)}`, given)
          }
          yield* refusedAtEachWayIn(reasons)
          yield* connectionTime
          assert.strictEqual(served.connections(), 0)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "refuses a missing folder under a name Windows reads as the null device, naming that part, before it is opened",
      () =>
        Effect.gen(function*() {
          const device = join(yield* folder, "NUL")
          const reason = reasonOf({ given: device, answer: "\\\\.\\NUL", refused: "noDisk" })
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
      "holds each spelling of the contract's table to the rule as a state directory, and reaches what Node reaches for one it takes, connecting to no pipe",
      () =>
        Effect.gen(function*() {
          const pipe = `xrio-storage-spellings-${process.pid}-${Date.now()}`
          const served = yield* servedPipe(pipe)
          const place = placeOf(join(yield* folder, "norm"), pipe)
          // Made by the extended form, which keeps every name as written.
          const entries = entriesAt(place)
          for (const made of entries.folders) mkdirSync(win32.toNamespacedPath(made))
          for (const [file, text] of entries.files) writeFileSync(win32.toNamespacedPath(file), text)
          const reading = yield* WindowsSecurity.reading(place.base)
          const spellings = spellingsAt(place)
          assert.strictEqual(spellings.length, 80)
          // A device's name is read as each release reads it, so its rows hold only on the release they were recorded on.
          const recordedHere = release() === recordedRelease
          for (const spelling of spellings) {
            const { given } = spelling
            if (spelling.byRelease === true && !recordedHere) continue
            const problem = WindowsPaths.problemOf(given, reading)
            if (refusedAsFolder(spelling)) assert.strictEqual(problem, reasonOf(spelling), given)
            const found = yield* Effect.result(Storage.findStateDirectory(given))
            if (problem !== undefined) {
              assert.isTrue(Result.isFailure(found), given)
              if (Result.isFailure(found)) {
                assert.strictEqual(found.failure.path, given, given)
                assert.strictEqual(found.failure.reason, problem, given)
              }
              continue
            }
            // Taken: the look reaches what Node's own realpath reaches. A folder found is given, or refused by its
            // resolved path, as one not private or no folder is; nothing there is none; and Node's failure is the look's.
            const reached = yield* resolvedByNode(given)
            if ("resolved" in reached) {
              if (Result.isSuccess(found)) assert.strictEqual(found.success, reached.resolved, given)
              else assert.strictEqual(found.failure.path, reached.resolved, `${given}: ${found.failure.reason}`)
            } else if (reached.code === "ENOENT") {
              assert.isTrue(Result.isSuccess(found) && found.success === undefined, given)
            } else {
              assert.isTrue(Result.isFailure(found), given)
              if (Result.isFailure(found)) {
                assert.strictEqual(found.failure.path, given, given)
                assert.strictEqual(found.failure.reason, reached.message, given)
              }
            }
          }
          yield* connectionTime
          assert.strictEqual(served.connections(), 0)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )
  }
)
