// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { systemPath } from "@xrio/engine/test/Paths"
import { Duration, Effect, FileSystem } from "effect"
import { randomBytes } from "node:crypto"
import type { FileHandle } from "node:fs/promises"
import { join } from "node:path"
import { vi } from "vitest"
import * as EngineRecord from "../src/EngineRecord.ts"
import { engineRunning } from "../src/ExitCode.ts"
import * as Finder from "../src/Finder.ts"
import * as KeyFile from "../src/KeyFile.ts"
import * as PrivateFile from "../src/PrivateFile.ts"
import * as EngineRecordProcess from "./EngineRecordProcess.ts"
import { xrio } from "./Xrio.ts"

/**
 * How long each open waits before Node's own, while `slow` is set, unless
 * `opens.delay` is set, which then replaces it: a file system slow to answer.
 */
const openDelay = 500

const opens = vi.hoisted(() => {
  const counts = { slow: false, slowClose: false, closed: 0, opened: 0, delay: 0 }
  /** `handle`, counted as given, with its `close` counted once it has closed, after a wait while `slowClose` is set. */
  const counted = (handle: FileHandle, delay: number) => {
    counts.opened++
    const close = handle.close.bind(handle)
    handle.close = async () => {
      if (counts.slowClose) await new Promise((resolve) => setTimeout(resolve, delay))
      await close()
      counts.closed++
    }
    return handle
  }
  return Object.assign(counts, { counted })
})

// Node's `open`, made to wait `opens.delay`, or `openDelay` when that is 0, first while `opens.slow` is
// set, and each handle's `close` while `opens.slowClose` is, counting the handles it gives and those
// closed, so that a test can see a handle that came after its read ended be closed. The finder's, the
// record's and `xrio serve`'s cases below are here for this same mock, which reaches every read of the
// Engine's private files.
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      if (opens.slow) await new Promise((resolve) => setTimeout(resolve, opens.delay || openDelay))
      return opens.counted(await actual.open(...args), openDelay)
    }
  }
})

describe("PrivateFile.read, interrupted", () => {
  it.live(
    "ends with its caller's timeout while the open is still under way, and closes the handle that comes later",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const file = join(yield* fileSystem.makeTempDirectoryScoped(), "engine.json")
        yield* fileSystem.writeFileString(file, "{}", { mode: 0o600 })
        opens.slow = true
        opens.opened = 0
        opens.closed = 0
        const begun = Date.now()
        const read = yield* PrivateFile.read(file, 1_024).pipe(
          Effect.timeoutOrElse({ duration: Duration.millis(20), orElse: () => Effect.succeed("timed out" as const) })
        )
        const took = Date.now() - begun
        assert.strictEqual(read, "timed out")
        assert.isBelow(took, openDelay / 2)
        yield* Effect.sleep(Duration.millis(openDelay * 2))
        opens.slow = false
        assert.strictEqual(opens.opened, 1)
        assert.strictEqual(opens.closed, 1)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000
  )

  it.live("reads the file whole when nothing interrupts it, and closes its handle", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const file = join(yield* fileSystem.makeTempDirectoryScoped(), "engine.json")
      yield* fileSystem.writeFileString(file, "{}", { mode: 0o600 })
      opens.slow = true
      opens.opened = 0
      opens.closed = 0
      const found = yield* PrivateFile.read(file, 1_024)
      opens.slow = false
      assert.strictEqual(found?.kind, "File")
      assert.strictEqual(found?.kind === "File" ? found.bytes?.toString() : undefined, "{}")
      yield* Effect.sleep(Duration.millis(50))
      assert.strictEqual(opens.opened, 1)
      assert.strictEqual(opens.closed, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 10_000)

  it.live("ends without waiting for its handle's close, which comes later", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const file = join(yield* fileSystem.makeTempDirectoryScoped(), "engine.json")
      yield* fileSystem.writeFileString(file, "{}", { mode: 0o600 })
      opens.slowClose = true
      opens.opened = 0
      opens.closed = 0
      const begun = Date.now()
      const found = yield* PrivateFile.read(file, 1_024)
      const took = Date.now() - begun
      assert.strictEqual(found?.kind, "File")
      assert.isBelow(took, openDelay / 2)
      assert.strictEqual(opens.closed, 0)
      yield* Effect.sleep(Duration.millis(openDelay * 2))
      opens.slowClose = false
      assert.strictEqual(opens.opened, 1)
      assert.strictEqual(opens.closed, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 10_000)
})

describe("Finder.findOrStart, on a file system slow to open", () => {
  it.live(
    "ends its wait by its deadline when a look takes all the time left, not a look's pause later",
    () =>
      Effect.gen(function*() {
        const directory = yield* systemPath(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped())
        // An Engine of this process's own holds the state directory, with a record, so that each look reads the
        // record, whose open waits `openDelay`: longer than the whole wait.
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
        opens.slow = true
        const begun = Date.now()
        const refused = yield* Effect.flip(Finder.findOrStart(directory, { wait: Duration.millis(30) }))
        const took = Date.now() - begun
        assert.strictEqual(refused._tag, "EngineNotFound")
        // Before the fix, the finder paused `lookEvery`, 100 ms, after the look that took the last of the time.
        assert.isBelow(took, 30 + Duration.toMillis(Finder.lookEvery) - 10)
        yield* Effect.sleep(Duration.millis(openDelay * 2))
        opens.slow = false
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000
  )
})

describe("EngineRecord.holder, on a file system slow to open", () => {
  it.live(
    "gives up the record of an Engine found holding the lock once its read outlasts its wait, saying so",
    () =>
      Effect.gen(function*() {
        const directory = yield* systemPath(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped())
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
        opens.slow = true
        const begun = Date.now()
        const running = yield* EngineRecord.holder(directory, { nameWait: Duration.millis(50) })
        const took = Date.now() - begun
        assert.isBelow(took, openDelay / 2)
        assert.isUndefined(running?.record)
        assert.include(running?.unreadable?.reason ?? "", "it could not be read within 50ms")
        yield* Effect.sleep(Duration.millis(openDelay * 2))
        opens.slow = false
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000
  )
})

describe("xrio serve, refused, on a file system slow to open", () => {
  it.live(
    "refuses within one 3 s window from finding the lock held, its record's read and its look both, when the record's reads are slow",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
        yield* fileSystem.writeFileString(
          join(directory, KeyFile.fileName),
          `${randomBytes(32).toString("base64url")}\n`,
          { mode: 0o600 }
        )
        // Each open of the record or the key file waits 2 s: the refused start's read of the record takes 2 s of
        // its 3, and the look at the record's URL, which reads both again, has the 1 s left.
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            opens.slow = false
            opens.delay = 0
          })
        )
        opens.delay = 2_000
        opens.slow = true
        const begun = Date.now()
        const ran = yield* xrio(["serve"], { env: { XRIO_BROWSER_PATH: undefined, XRIO_STATE_DIRECTORY: directory } })
        const took = Date.now() - begun
        opens.slow = false
        assert.strictEqual(ran.code, engineRunning, ran.stderr)
        assert.include(ran.stderr, "was not found running at its record's URL yet")
        // Given 3 s of its own, the look would read the record and the key file, 2 s each, and end at 5 s.
        assert.isBelow(took, 4_000)
        yield* Effect.sleep(Duration.millis(2 * opens.delay))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000
  )
})

describe("Finder.findOrStart, on a file system slow to open, when the Engine it started fails", () => {
  it.live("says so as the Engine exits, without waiting for the look under way to end", () =>
    Effect.gen(function*() {
      const directory = yield* systemPath(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped())
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          opens.slow = false
          opens.delay = 0
        })
      )
      // The Engine started is a holder that takes the lock, writes its record and exits with 2 500 ms later,
      // while this process's look reads that record, whose open waits 5 s.
      opens.delay = 5_000
      opens.slow = true
      const begun = Date.now()
      const refused = yield* Effect.flip(
        Finder.findOrStart(directory, {
          xrio: [process.execPath, EngineRecordProcess.path, directory, "http://127.0.0.1:2", "500"],
          wait: Duration.seconds(15)
        })
      )
      const took = Date.now() - begun
      assert.strictEqual(refused._tag, "EngineNotFound")
      assert.include(
        refused._tag === "EngineNotFound" ? refused.reason : "",
        "exited with 2 before it was found running"
      )
      // Told once the look under way ended, it would have come 5 s after that look began.
      assert.isBelow(took, 4_000)
      // The handle of the open the look left comes 5 s after it began, and is closed then.
      yield* Effect.sleep(Duration.millis(opens.delay + 500))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 30_000)
})
