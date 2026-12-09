// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as WindowsMove from "../src/WindowsMove.ts"

/**
 * How a move that never replaces tells why Windows refused it, with stand-ins
 * for `MoveFileExW`: `node:ffi` gives no way to read Windows' own error, so
 * the move reads what is at the two paths after it, by their extended form,
 * which only Windows reads. The real move is held by the CLI's key file cases
 * and the driver's sweep.
 */

/** A new folder with a file at `from` where `present` says so, and one at `to`; removed when the scope closes. */
const paths = (present: { readonly from: boolean; readonly to: boolean }) =>
  Effect.acquireRelease(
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

/** A stand-in for `MoveFileExW` that answers `result` and records the paths and flags it is given, as Windows reads them. */
const answering =
  (result: number, asked: Array<readonly [string, string, number]>): WindowsMove.MoveFunction => (from, to, flags) => {
    asked.push([from.toString("utf16le"), to.toString("utf16le"), flags])
    return result
  }

describe.runIf(process.platform === "win32")("WindowsMove on Windows", () => {
  it.effect("asks for no flags, each path in the extended form ended by a NUL, and succeeds where Windows moved it", () =>
    Effect.gen(function*() {
      const { from, to } = yield* paths({ from: true, to: false })
      const asked: Array<readonly [string, string, number]> = []
      yield* WindowsMove.moveWithoutReplacing(answering(1, asked), from, to)
      assert.deepStrictEqual(asked, [[`\\\\?\\${from}\0`, `\\\\?\\${to}\0`, 0]])
    }).pipe(Effect.scoped))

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
