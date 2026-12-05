// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Deferred, Duration, Effect, Exit, Fiber, FileSystem, Option } from "effect"
import { vi } from "vitest"
import { joinedAsWritten } from "../src/Folders.ts"
import * as OwnFiles from "../src/OwnFiles.ts"

/** How the system opens, writes and closes the files this file's tests open, as this file makes it. */
const files = vi.hoisted(() => ({
  /** The path whose next file fails to close, after it is closed, as a full quota over a network can make it. */
  closeFailsFor: undefined as string | undefined,
  /** The path whose next file fails to be written, as a full disk makes it. */
  writeFailsFor: undefined as string | undefined,
  /** The path whose next open waits until `released`, having called `reached`. */
  heldOpen: undefined as { path: string; reached: () => void; released: Promise<void> } | undefined,
  /** How many closes failed so. */
  failedCloses: 0
}))

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const held = files.heldOpen
      if (held !== undefined && args[0] === held.path) {
        files.heldOpen = undefined
        held.reached()
        await held.released
      }
      const handle = await actual.open(...args)
      // Node gives each handle its own methods, so they are replaced on this one alone.
      if (args[0] === files.writeFailsFor) {
        files.writeFailsFor = undefined
        handle.writeFile = () =>
          Promise.reject(Object.assign(new Error("ENOSPC: no space left on device, write"), {
            code: "ENOSPC"
          }))
      }
      if (args[0] === files.closeFailsFor) {
        files.closeFailsFor = undefined
        const close = handle.close.bind(handle)
        handle.close = async () => {
          await close()
          files.failedCloses += 1
          throw Object.assign(new Error("EIO: i/o error, close"), { code: "EIO" })
        }
      }
      return handle
    }
  }
})

layer(NodeServices.layer, { excludeTestServices: true })("OwnFiles", (it) => {
  it.effect("writes the bytes to a new file, of mode 0600 where the system keeps modes, and refuses a file already there", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const file = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), OwnFiles.scratchName("record"))
      yield* OwnFiles.writeSynced(file, new TextEncoder().encode("held\n"))
      assert.strictEqual(yield* fileSystem.readFileString(file), "held\n")
      // Windows keeps no such mode for a file: Node reads 0666 for any file not marked read-only, whatever mode it was
      // made with, and who may read it there is its access list's to say, which this case does not read. There the
      // case holds the bytes and the refusal alone.
      if (process.platform !== "win32") assert.strictEqual((yield* fileSystem.stat(file)).mode & 0o777, 0o600)
      const again = yield* Effect.flip(OwnFiles.writeSynced(file, new TextEncoder().encode("other\n")))
      assert.include(again.message, `${file} could not be written`)
      assert.strictEqual(yield* fileSystem.readFileString(file), "held\n")
    }))

  it.effect("fails, as a write does, where the file cannot be closed, so that its caller goes on as for a failed write", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const file = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), OwnFiles.scratchName("record"))
      files.closeFailsFor = file
      // A failure the caller's handling sees: neither a success nor a defect.
      const failedBefore = files.failedCloses
      const failure = yield* Effect.flip(OwnFiles.writeSynced(file, new TextEncoder().encode("held\n")))
      assert.strictEqual(files.failedCloses, failedBefore + 1)
      assert.strictEqual(failure._tag, "OwnFileProblem")
      assert.strictEqual(failure.message, `${file} could not be written: EIO: i/o error, close`)
    }))

  it.effect("gives the write's failure, not the close's that follows it, where both fail", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const file = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), OwnFiles.scratchName("record"))
      files.writeFailsFor = file
      files.closeFailsFor = file
      const failedBefore = files.failedCloses
      const failure = yield* Effect.flip(OwnFiles.writeSynced(file, new TextEncoder().encode("held\n")))
      assert.strictEqual(files.failedCloses, failedBefore + 1)
      assert.strictEqual(failure.message, `${file} could not be written: ENOSPC: no space left on device, write`)
    }))

  it.effect("waits, when stopped, until its file is written and closed, so that a removal after it finds the file", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const file = joinedAsWritten(yield* fileSystem.makeTempDirectoryScoped(), OwnFiles.scratchName("record"))
      const opening = yield* Deferred.make<void>()
      const { promise: released, resolve: release } = Promise.withResolvers<void>()
      files.heldOpen = { path: file, reached: () => Deferred.doneUnsafe(opening, Exit.void), released }
      const writing = yield* Effect.forkChild(OwnFiles.writeSynced(file, new TextEncoder().encode("held\n")))
      yield* Deferred.await(opening)
      // Stopped while the system opens its file, as a stop of `xrio browser update` can.
      const stopped = yield* Deferred.make<void>()
      yield* Effect.forkChild(Effect.andThen(Fiber.interrupt(writing), Deferred.succeed(stopped, undefined)))
      yield* Effect.sleep(Duration.millis(50))
      assert.isFalse(yield* Deferred.isDone(stopped))
      release()
      yield* Deferred.await(stopped)
      assert.strictEqual(yield* fileSystem.readFileString(file), "held\n")
    }))

  it.effect.skipIf(process.platform !== "win32")(
    "refuses, on Windows, a file another entry was put in the place of between its read and its open",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const folder = yield* fileSystem.makeTempDirectoryScoped()
        const file = joinedAsWritten(folder, "current.json")
        yield* fileSystem.writeFileString(file, "{}")
        const other = joinedAsWritten(folder, "other.json")
        yield* fileSystem.writeFileString(other, "[]")
        const opening = yield* Deferred.make<void>()
        const { promise: released, resolve: release } = Promise.withResolvers<void>()
        files.heldOpen = { path: file, reached: () => Deferred.doneUnsafe(opening, Exit.void), released }
        const reading = yield* Effect.forkChild(Effect.flip(OwnFiles.readOwn(file)))
        yield* Deferred.await(opening)
        // Read as itself already, the entry at the name is now another file, put in its place by a rename.
        yield* fileSystem.rename(other, file)
        release()
        const refused = yield* Fiber.join(reading)
        assert.strictEqual(refused.message, "another entry was put in its place as it was opened")
        // Left as it is, the file read again is taken.
        assert.deepStrictEqual(yield* OwnFiles.readOwn(file), Option.some("[]"))
      })
  )

  it.effect("takes no lock whose file cannot be closed: it fails, runs nothing, and leaves no lock behind", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      const lock = joinedAsWritten(folder, ".lock")
      const holding = (publish: Effect.Effect<string>) =>
        OwnFiles.whileLocked(folder, ".lock", Duration.seconds(1), "another holder is busy", publish)
      files.closeFailsFor = lock
      const failedBefore = files.failedCloses
      let published = false
      // A failure the install's, the select's and the fetch's handling sees: neither a success nor a defect.
      const failure = yield* Effect.flip(holding(Effect.sync(() => {
        published = true
        return "published"
      })))
      assert.strictEqual(files.failedCloses, failedBefore + 1)
      assert.strictEqual(failure._tag, "OwnFileProblem")
      assert.strictEqual(failure.message, `${lock} could not be made: EIO: i/o error, close`)
      assert.isFalse(published)
      assert.isFalse(yield* fileSystem.exists(lock))
      // So the next holder takes it at once.
      assert.strictEqual(yield* holding(Effect.succeed("published")), "published")
    }))
})
