// SPDX-License-Identifier: AGPL-3.0-only
// The reads through a worker, with a stand-in for the worker's script
// (FileReaderStandIn.ts), which reads no file, so that they run on every
// system; the worker's own reads on Windows are held by the key file's and
// the record's cases, which read through it.
import { assert, describe, it } from "@effect/vitest"
import { Duration, Effect } from "effect"
import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import * as WindowsFileReads from "../src/WindowsFileReads.ts"

const standIn = new URL("./FileReaderStandIn.ts", import.meta.url)

describe("WindowsFileReads.throughWorker", () => {
  it.live("gives what the worker read, its bytes as a Buffer, and fails with why where the worker could not read", () =>
    Effect.gen(function*() {
      const read = WindowsFileReads.throughWorker(standIn)
      const found = yield* read("some bytes", 1_024)
      assert.isTrue(Buffer.isBuffer(found?.contents))
      assert.strictEqual(found?.contents?.toString("utf8"), "some bytes")
      assert.deepStrictEqual(found?.list, { entries: [], protected: true })
      const failed = yield* Effect.flip(read("fail", 1_024))
      assert.strictEqual(failed._tag, "AccessListUnavailable")
      assert.strictEqual(failed.reason, "a stand-in's failure")
    }))

  it.live(
    "ends a read its caller gives up on by its time limit, while the worker is held in a synchronous call",
    () =>
      Effect.gen(function*() {
        const read = WindowsFileReads.throughWorker(standIn)
        // The thread that asked goes on while the worker waits: a timer of its own fires meanwhile.
        let ticks = 0
        const timer = setInterval(() => ticks++, 10)
        yield* Effect.addFinalizer(() => Effect.sync(() => clearInterval(timer)))
        const begun = Date.now()
        const given = yield* read("hold:5000", 1_024).pipe(
          Effect.timeoutOrElse({ duration: Duration.millis(200), orElse: () => Effect.succeed("gave up" as const) })
        )
        const took = Date.now() - begun
        assert.strictEqual(given, "gave up")
        assert.isBelow(took, 2_000)
        assert.isAbove(ticks, 0)
        // The worker answers the next read once it has finished the one it holds.
        const next = yield* read("after", 1_024)
        assert.strictEqual(next?.contents?.toString("utf8"), "after")
      }).pipe(Effect.scoped),
    20_000
  )

  it.live("fails a read whose worker exits, saying so, and starts another worker for the next read", () =>
    Effect.gen(function*() {
      const read = WindowsFileReads.throughWorker(standIn)
      const failed = yield* Effect.flip(read("exit", 1_024))
      assert.strictEqual(failed.path, "exit")
      assert.strictEqual(failed.reason, "the worker that reads it exited with 3")
      const next = yield* read("again", 1_024)
      assert.strictEqual(next?.contents?.toString("utf8"), "again")
    }))

  it.live("fails only the reads of a worker that throws, not one asked of the next worker before the first one's exit", () =>
    Effect.gen(function*() {
      const read = WindowsFileReads.throughWorker(standIn)
      // Node gives the worker's error, which fails this read, and then its exit; the read asked at once in between
      // goes to the next worker.
      const failed = yield* Effect.flip(read("throw", 1_024))
      assert.include(failed.reason, "the worker that reads it failed: a stand-in's uncaught error")
      const next = yield* read("again", 1_024)
      assert.strictEqual(next?.contents?.toString("utf8"), "again")
    }))

  it.live(
    "lets its process end once no read waits, a read given up on while the worker waits in a call Node cuts short among them",
    () =>
      Effect.gen(function*() {
        const begun = Date.now()
        const output = yield* Effect.callback<string, Error>((resume) => {
          const child = execFile(
            process.execPath,
            [fileURLToPath(new URL("./FileReaderEnds.ts", import.meta.url))],
            { timeout: 30_000 },
            (error, stdout) => resume(error === null ? Effect.succeed(stdout) : Effect.fail(error))
          )
          return Effect.sync(() => child.kill())
        })
        // The worker holds the second read for a minute: a process that waited for it would end after that.
        assert.isBelow(Date.now() - begun, 20_000)
        assert.deepStrictEqual(output.trim().split(/\r?\n/u), ["answered", "gave up"])
      }),
    40_000
  )
})
