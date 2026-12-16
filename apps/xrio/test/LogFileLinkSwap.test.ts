// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { openedStateDirectory } from "@xrio-ai/engine/test/Paths"
import { Effect, Layer, Logger, References } from "effect"
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { vi } from "vitest"
import * as LogFile from "../src/LogFile.ts"

/**
 * In a folder others can write, the entry at the log's path can be swapped
 * for a link between the look at it and its open. The swap is made here as
 * the look ends, on its own file, since Node gives no hook between the two
 * otherwise; the open must then refuse the link itself.
 */
const swap = vi.hoisted(() => ({
  /** While set, the look at `path` that comes after `looksBefore` more looks swaps it for a link to `target`. */
  at: undefined as { readonly path: string; readonly target: string; looksBefore: number } | undefined
}))

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>()
  return {
    ...actual,
    // The swap is made whether the look found a file or nothing, as after a rotation: either way the open that
    // follows meets the link.
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      try {
        return await actual.lstat(...args)
      } finally {
        const at = swap.at
        if (at !== undefined && String(args[0]) === at.path) {
          if (at.looksBefore > 0) {
            at.looksBefore--
          } else {
            swap.at = undefined
            await actual.rm(at.path, { force: true })
            await actual.symlink(at.target, at.path)
          }
        }
      }
    }
  }
})

/** The log's only logger, before the file's: one that keeps each message in `messages`. */
const collecting = (messages: Array<unknown>) => Logger.layer([Logger.make(({ message }) => messages.push(message))])

describe("LogFile, its path swapped for a link as it is opened", () => {
  // Links need a privilege on Windows, where the open has no flag that refuses one, and the path is looked at alone.
  it.live.skipIf(process.platform === "win32")(
    "writes nothing through a link swapped in after the look, as the file opens or after a rotation, and warns once",
    () =>
      Effect.gen(function*() {
        const directory = yield* openedStateDirectory
        const target = join(directory, "another file")
        const file = join(directory, LogFile.fileName)
        // The first look, as the Engine starts, and the look after a rotation, which two long lines make.
        for (const looksBefore of [0, 1]) {
          writeFileSync(target, "kept\n", { mode: 0o644 })
          rmSync(file, { force: true })
          writeFileSync(file, "")
          swap.at = { path: file, target, looksBefore }
          const others: Array<unknown> = []
          yield* Effect.forEach(["a", "b"], (word) => Effect.logWarning(word.repeat(300))).pipe(
            Effect.provide(Layer.provide(LogFile.layer(file, 400), collecting(others))),
            Effect.provideService(References.MinimumLogLevel, "Warn")
          )
          assert.isUndefined(swap.at, `the swap was made at look ${looksBefore}`)
          assert.strictEqual(readFileSync(target, "utf8"), "kept\n")
          assert.strictEqual(statSync(target).mode & 0o777, 0o644)
          const warnings = others.filter((message) => String(message).includes("The log file cannot be written"))
          assert.strictEqual(warnings.length, 1, String(others))
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000
  )
})
