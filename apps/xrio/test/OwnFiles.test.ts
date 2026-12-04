// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Duration, Effect, FileSystem } from "effect"
import { vi } from "vitest"
import { joinedAsWritten } from "../src/Folders.ts"
import * as OwnFiles from "../src/OwnFiles.ts"

/** How the system closes the files this file's tests open, as this file makes it. */
const closing = vi.hoisted(() => ({
  /** The path whose next close fails, after the file is closed, as a full quota over a network can make it. */
  failsFor: undefined as string | undefined,
  /** How many closes failed so. */
  failed: 0
}))

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      if (args[0] !== closing.failsFor) return handle
      closing.failsFor = undefined
      const close = handle.close.bind(handle)
      // Node gives each handle its own `close`, so it is replaced on this one alone.
      handle.close = async () => {
        await close()
        closing.failed += 1
        throw Object.assign(new Error("EIO: i/o error, close"), { code: "EIO" })
      }
      return handle
    }
  }
})

layer(NodeServices.layer, { excludeTestServices: true })("OwnFiles", (it) => {
  it.effect("writes the bytes to a new file only this user can read, and refuses a file already there", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const file = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), OwnFiles.scratchName("record"))
      yield* OwnFiles.writeSynced(file, new TextEncoder().encode("held\n"))
      assert.strictEqual(yield* fileSystem.readFileString(file), "held\n")
      assert.strictEqual((yield* fileSystem.stat(file)).mode & 0o777, 0o600)
      const again = yield* Effect.flip(OwnFiles.writeSynced(file, new TextEncoder().encode("other\n")))
      assert.include(again.message, `${file} could not be written`)
      assert.strictEqual(yield* fileSystem.readFileString(file), "held\n")
    }))

  it.effect("fails, as a write does, where the file cannot be closed, so that its caller goes on as for a failed write", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const file = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), OwnFiles.scratchName("record"))
      closing.failsFor = file
      // A failure the caller's handling sees: neither a success nor a defect.
      const failedBefore = closing.failed
      const failure = yield* Effect.flip(OwnFiles.writeSynced(file, new TextEncoder().encode("held\n")))
      assert.strictEqual(closing.failed, failedBefore + 1)
      assert.strictEqual(failure._tag, "OwnFileProblem")
      assert.strictEqual(failure.message, `${file} could not be written: EIO: i/o error, close`)
    }))

  it.effect("takes no lock whose file cannot be closed: it fails, runs nothing, and leaves no lock behind", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      const lock = joinedAsWritten(folder, ".lock")
      const holding = (publish: Effect.Effect<string>) =>
        OwnFiles.whileLocked(folder, ".lock", Duration.seconds(1), "another holder is busy", publish)
      closing.failsFor = lock
      const failedBefore = closing.failed
      let published = false
      // A failure the install's, the select's and the fetch's handling sees: neither a success nor a defect.
      const failure = yield* Effect.flip(holding(Effect.sync(() => {
        published = true
        return "published"
      })))
      assert.strictEqual(closing.failed, failedBefore + 1)
      assert.strictEqual(failure._tag, "OwnFileProblem")
      assert.strictEqual(failure.message, `${lock} could not be made: EIO: i/o error, close`)
      assert.isFalse(published)
      assert.isFalse(yield* fileSystem.exists(lock))
      // So the next holder takes it at once.
      assert.strictEqual(yield* holding(Effect.succeed("published")), "published")
    }))
})
