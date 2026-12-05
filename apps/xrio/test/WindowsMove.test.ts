// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as WindowsMove from "../src/WindowsMove.ts"

/**
 * A file moved to a name in the same folder only where nothing has that
 * name yet, on Windows, where the move is Windows' own: what it leaves at the
 * two paths, and how it tells a name already taken from a file gone, which
 * it reads from those paths after a move that failed.
 */

/** A new folder, removed when the scope closes. */
const folder = Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.makeTempDirectoryScoped())

describe.runIf(process.platform === "win32")("WindowsMove on Windows", () => {
  it.effect("moves a file to a name nothing has, leaving it under that name alone", () =>
    Effect.gen(function*() {
      const parent = yield* folder
      const from = join(parent, "engine.key.partial")
      const to = join(parent, "engine.key")
      writeFileSync(from, "mine")
      yield* WindowsMove.moveWithoutReplacing(from, to)
      assert.strictEqual(readFileSync(to, "utf8"), "mine")
      assert.isFalse(existsSync(from))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("fails with AlreadyExists where the name is taken, leaving both files as they were", () =>
    Effect.gen(function*() {
      const parent = yield* folder
      const from = join(parent, "engine.key.partial")
      const to = join(parent, "engine.key")
      writeFileSync(from, "mine")
      writeFileSync(to, "theirs")
      const failed = yield* Effect.flip(WindowsMove.moveWithoutReplacing(from, to))
      assert.strictEqual(failed.reason._tag, "AlreadyExists")
      assert.strictEqual(readFileSync(to, "utf8"), "theirs")
      assert.strictEqual(readFileSync(from, "utf8"), "mine")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("fails with NotFound where the file to move is gone, making nothing", () =>
    Effect.gen(function*() {
      const parent = yield* folder
      const from = join(parent, "engine.key.partial")
      const to = join(parent, "engine.key")
      const failed = yield* Effect.flip(WindowsMove.moveWithoutReplacing(from, to))
      assert.strictEqual(failed.reason._tag, "NotFound")
      assert.isFalse(existsSync(to))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
