// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Fiber } from "effect"
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as AccessList from "../src/AccessList.ts"
import { recordingStarts } from "./RecordingStarts.ts"
import * as WindowsCalls from "./WindowsCalls.ts"

const withFolder = <A, E>(use: (folder: string) => Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "windows-calls-"))),
    use,
    (folder) => Effect.sync(() => rmSync(folder, { recursive: true, force: true }))
  )

/** A name of an unpaired surrogate of UTF-16 and then `key`, as Windows holds it. */
const surrogate = [0xd800, ...Array.from("key", (character) => character.charCodeAt(0))]

describe.runIf(process.platform === "win32")("WindowsCalls on Windows", () => {
  // The Engine's tests change entries through these calls so that their setup starts no program: a first start of
  // Windows PowerShell, which they once started for it, took longer than a whole case may on a slow hosted runner.
  it.effect("sets a list, makes an unmarked folder, reads its marks, and makes and removes a file of a raw name, starting no program", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const identifier = yield* AccessList.user
        const set = join(parent, "set")
        mkdirSync(set)
        const { exit, started } = yield* recordingStarts(
          Effect.gen(function*() {
            yield* WindowsCalls.setList(set, AccessList.privateList(identifier))
            yield* WindowsCalls.makeUnmarkedFolder(join(parent, "unmarked"), AccessList.privateList(identifier))
            yield* WindowsCalls.marksOf(join(parent, "unmarked"))
            return yield* WindowsCalls.withFileNamed(parent, surrogate, Effect.sync(() => readdirSync(parent).length))
          })
        )
        assert.deepStrictEqual(started, [])
        assert.deepStrictEqual(exit._tag === "Success" ? exit.value : String(exit), 3)
        assert.deepStrictEqual(readdirSync(parent).toSorted(), ["set", "unmarked"])
      })
    ))

  it.effect("sets a list protected or not as its descriptor marks it, whatever its text gives before the list", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const identifier = yield* AccessList.user
        const entries = `(A;OICI;FA;;;${identifier})(A;OICI;FA;;;SY)`
        for (
          const [text, isProtected] of [
            [`D:PAI${entries}`, true],
            [`O:${identifier}D:PAI${entries}`, true],
            [`O:${identifier}G:SYD:PAI${entries}`, true],
            [`D:AI${entries}`, false],
            [`O:${identifier}D:AI${entries}`, false]
          ] as const
        ) {
          const folder = join(parent, `folder-${readdirSync(parent).length}`)
          mkdirSync(folder)
          yield* WindowsCalls.setList(folder, text)
          assert.strictEqual((yield* WindowsCalls.marksOf(folder)).protected, isProtected, text)
          assert.strictEqual((yield* AccessList.read(folder)).protected, isProtected, text)
        }
      })
    ))

  it.effect("refuses, changing nothing, a text that gives no list or a null one", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const folder = join(parent, "folder")
        mkdirSync(folder)
        const before = yield* AccessList.read(folder)
        for (
          const [text, reason] of [
            ["O:SY", "the text gives no access list"],
            ["D:NO_ACCESS_CONTROL", "the text gives a null access list"]
          ] as const
        ) {
          const refused = yield* Effect.flip(WindowsCalls.setList(folder, text))
          assert.strictEqual(refused.path, folder)
          assert.strictEqual(refused.reason, reason)
          assert.deepStrictEqual(yield* AccessList.read(folder), before, text)
        }
      })
    ))

  it.effect("makes a folder whose list is not marked as passed on automatically, where makePrivateFolder's is", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const identifier = yield* AccessList.user
        const unmarked = join(parent, "unmarked")
        const marked = join(parent, "marked")
        assert.isTrue(yield* WindowsCalls.makeUnmarkedFolder(unmarked, AccessList.privateList(identifier)))
        assert.isTrue(yield* AccessList.makePrivateFolder(marked))
        assert.deepStrictEqual(yield* WindowsCalls.marksOf(unmarked), { protected: true, autoInherited: false })
        assert.deepStrictEqual(yield* WindowsCalls.marksOf(marked), { protected: true, autoInherited: true })
        assert.deepStrictEqual(yield* AccessList.read(unmarked), yield* AccessList.read(marked))
      })
    ))

  it.effect("removes the file of a raw name however what it is made for ends", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        // What the folder held while the file was there, read by what it was made for, which then fails.
        let held: Array<string> = []
        const failed = yield* Effect.flip(
          WindowsCalls.withFileNamed(
            parent,
            surrogate,
            Effect.suspend(() => {
              held = readdirSync(parent)
              return Effect.fail("ended" as const)
            })
          )
        )
        assert.strictEqual(failed, "ended")
        assert.strictEqual(held.length, 1)
        assert.include(held[0], "\uFFFD")
        assert.deepStrictEqual(readdirSync(parent), [])
      })
    ))

  it.effect("removes the file of a raw name when interrupted once it is made, before what it is made for starts", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        // The making waits, once the file is there, until the interruption has been sent: one that reached the
        // fiber between the making and the removal's being set would leave the file, which no later removal of
        // Node's reaches by its name.
        const made = yield* Deferred.make<void>()
        const sent = yield* Deferred.make<void>()
        const using = yield* Effect.forkChild(
          WindowsCalls.withFileNamed(
            parent,
            surrogate,
            Effect.never,
            Effect.andThen(Deferred.succeed(made, undefined), Deferred.await(sent))
          )
        )
        yield* Deferred.await(made)
        assert.strictEqual(readdirSync(parent).length, 1)
        const interrupting = yield* Effect.forkChild(Fiber.interrupt(using))
        yield* Effect.yieldNow
        yield* Deferred.succeed(sent, undefined)
        yield* Fiber.join(interrupting)
        assert.deepStrictEqual(readdirSync(parent), [])
      })
    ))
})
