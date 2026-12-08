// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getDefaultHighWaterMark, PassThrough, Writable } from "node:stream"
import { vi } from "vitest"
import { endProcess, outputQueueBytes, workerOutput } from "../src/WorkerOutput.ts"

/** A file of the test's own, open for writing, and its path: closed and removed after the test. */
const file = Effect.acquireRelease(
  Effect.sync(() => {
    const folder = mkdtempSync(join(tmpdir(), "xrio-worker-output-"))
    const path = join(folder, "written")
    return { folder, path, fd: openSync(path, "w") }
  }),
  ({ fd, folder }) =>
    Effect.sync(() => {
      closeSync(fd)
      rmSync(folder, { recursive: true, force: true })
    })
)

describe("a stream written from a worker", () => {
  it("holds as many bytes as standard output's own stream before it says to wait", () => {
    assert.strictEqual(outputQueueBytes, getDefaultHighWaterMark(false))
  })

  it.live("says to wait past its bound in bytes, drains once its writes are done, and writes them in order", () =>
    Effect.gen(function*() {
      const { fd, path } = yield* file
      const output = workerOutput(fd)
      const half = outputQueueBytes / 2
      const chunks = ["a", "b", "c"].map((letter) => letter.repeat(half))
      // Below the bound, then at it and past it: as Node's own streams, `write` says to wait once it holds as many.
      assert.deepStrictEqual(chunks.map((chunk) => output.write(chunk)), [true, false, false])
      assert.strictEqual(output.writableLength, 3 * half)
      yield* Effect.callback<void>((resume) => {
        output.once("drain", () => resume(Effect.void))
      })
      assert.strictEqual(output.writableLength, 0)
      assert.strictEqual(readFileSync(path, "utf8"), chunks.join(""))
    }).pipe(Effect.scoped))

  it.live("fails a write the descriptor refuses, with the system's code", () =>
    Effect.gen(function*() {
      // A descriptor in Node's range that no process opens so high.
      const output = workerOutput(999_999)
      output.on("error", () => undefined)
      const failed = yield* Effect.callback<NodeJS.ErrnoException | null | undefined>((resume) => {
        output.write("x", (cause) => resume(Effect.succeed(cause)))
      })
      assert.strictEqual(failed?.code, "EBADF")
    }))
})

/** What the stand-in for `process.exit` throws, in place of the process's end. */
class Exited extends Error {}

/** The codes `process.exit` was called with while `run` ran, in place of the process's end. */
const exits = (run: () => void) => {
  const called: Array<number | string | null | undefined> = []
  const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
    called.push(code)
    throw new Exited()
  })
  try {
    run()
  } catch (cause) {
    if (!(cause instanceof Exited)) throw cause
  } finally {
    exit.mockRestore()
  }
  return called
}

describe("the end of a process whose output is written from a worker", () => {
  it("is process.exit for Node's own stream, and for a worker's that holds no write", () => {
    const idle = workerOutput(999_999)
    assert.deepStrictEqual(
      [exits(() => endProcess(130, new PassThrough())), exits(() => endProcess(0, idle))],
      [[130], [0]]
    )
  })

  it.skipIf(process.platform === "win32")("is process.exit off Windows, a write still held or not", () => {
    // A stream that never finishes a write, as one whose reader reads no more.
    const stuck = new Writable({ highWaterMark: 1, write: () => undefined })
    stuck.write("x")
    assert.deepStrictEqual(exits(() => endProcess(130, stuck)), [130])
  })
})
