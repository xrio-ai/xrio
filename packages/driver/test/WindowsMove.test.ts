// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as WindowsMove from "../src/WindowsMove.ts"

/**
 * How a move that never replaces asks Windows, and tells why Windows refused
 * it, with stand-ins for `MoveFileExW`: `node:ffi` gives no way to read
 * Windows' own error, so the move reads what is at the two paths after it,
 * by their extended form, which only Windows reads. The real move is held by
 * the CLI's key file cases and the sweep's.
 */

/** A new folder with a file at `from` where `present` says so, and one at `to`; removed when the scope closes. */
const paths = Effect.fn("paths")(function*(present: { readonly from: boolean; readonly to: boolean }) {
  return yield* Effect.acquireRelease(
    Effect.sync(() => {
      const folder = mkdtempSync(join(tmpdir(), "windows-move-"))
      const from = join(folder, "from")
      const to = join(folder, "to")
      if (present.from) writeFileSync(from, "moved")
      if (present.to) writeFileSync(to, "kept")
      return { folder, from, to }
    }),
    ({ folder }) => Effect.sync(() => rmSync(folder, { recursive: true, force: true }))
  )
})

/** A stand-in for `MoveFileExW` that answers `result` and records the bytes and flags it is given. */
const answering =
  (result: number, asked: Array<readonly [Buffer, Buffer, number]>): WindowsMove.MoveFunction => (from, to, flags) => {
    asked.push([Buffer.from(from), Buffer.from(to), flags])
    return result
  }

describe.runIf(process.platform === "win32")("WindowsMove on Windows", () => {
  it.effect("asks for no flags, each path in the extended form ended by a NUL, and succeeds where Windows moved it", () =>
    Effect.gen(function*() {
      const asked: Array<readonly [Buffer, Buffer, number]> = []
      // Never looked up: the move succeeds.
      yield* WindowsMove.moveWithoutReplacing(answering(1, asked), "C:\\fixture\\from", "C:\\fixture\\to")
      assert.deepStrictEqual(asked, [[
        Buffer.from("\\\\?\\C:\\fixture\\from\0", "utf16le"),
        Buffer.from("\\\\?\\C:\\fixture\\to\0", "utf16le"),
        0
      ]])
    }))

  it.effect("fails with AlreadyExists where an entry has the name it moves to", () =>
    Effect.gen(function*() {
      const { from, to } = yield* paths({ from: true, to: true })
      const failed = yield* Effect.flip(WindowsMove.moveWithoutReplacing(answering(0, []), from, to))
      assert.strictEqual(failed.reason._tag, "AlreadyExists")
    }).pipe(Effect.scoped))

  it.effect("fails with NotFound where what it moves is gone", () =>
    Effect.gen(function*() {
      const { from, to } = yield* paths({ from: false, to: false })
      const failed = yield* Effect.flip(WindowsMove.moveWithoutReplacing(answering(0, []), from, to))
      assert.strictEqual(failed.reason._tag, "NotFound")
    }).pipe(Effect.scoped))

  it.effect("fails with Unknown where Windows refused it otherwise, or the call threw", () =>
    Effect.gen(function*() {
      const { from, to } = yield* paths({ from: true, to: false })
      const refused = yield* Effect.flip(WindowsMove.moveWithoutReplacing(answering(0, []), from, to))
      assert.strictEqual(refused.reason._tag, "Unknown")
      const threw = yield* Effect.flip(
        WindowsMove.moveWithoutReplacing(
          () => {
            throw new Error("no such function")
          },
          from,
          to
        )
      )
      assert.strictEqual(threw.reason._tag, "Unknown")
    }).pipe(Effect.scoped))
})
