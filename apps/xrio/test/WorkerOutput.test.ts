// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber } from "effect"
import { spawn } from "node:child_process"
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getDefaultHighWaterMark, PassThrough, Writable } from "node:stream"
import { vi } from "vitest"
import {
  diagnosticOutput,
  endProcess,
  outputQueueBytes,
  standardErrorHeldBytes,
  standardErrorWrite,
  workerOutput
} from "../src/WorkerOutput.ts"
import * as IdleOutputProcess from "./IdleOutputProcess.ts"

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

  it.live("keeps no process alive while it is idle, written to or not", () =>
    Effect.gen(function*() {
      // Two such streams, standard output's and standard error's, never written to: the process has nothing left to do.
      const code = yield* Effect.promise(() =>
        new Promise<number | null | "still running">((resolve) => {
          const child = spawn(process.execPath, [IdleOutputProcess.path], { stdio: "ignore" })
          const timer = setTimeout(() => {
            child.kill("SIGKILL")
            resolve("still running")
          }, 10_000)
          child.once("exit", (exited) => {
            clearTimeout(timer)
            resolve(exited)
          })
        })
      )
      assert.strictEqual(code, 0)
    }), { timeout: 20_000 })
})

/**
 * A stream that holds each write until it is let go, as standard error's
 * worker stream whose reader reads no more, with what it was given, which
 * says to wait past `highWaterMark`.
 */
const holding = (highWaterMark: number = outputQueueBytes) => {
  const given: Array<string> = []
  const waiting: Array<() => void> = []
  const stream = new Writable({
    highWaterMark,
    write: (chunk: Buffer, _encoding, done) => {
      given.push(chunk.toString())
      waiting.push(() => done())
    }
  })
  const letGo = () => {
    for (const done of waiting.splice(0)) done()
  }
  return { stream, given, letGo }
}

describe("standard error's write through a worker's stream", () => {
  it("lets no more than its bound wait, at 16 times the bound of a stream, past where a writer that waits stops", () => {
    assert.strictEqual(standardErrorHeldBytes, 16 * outputQueueBytes)
  })

  it.live("answers as the stream does, so that a writer that waits waits, and hands on each drain", () =>
    Effect.gen(function*() {
      const { stream, letGo } = holding()
      let drains = 0
      const write = standardErrorWrite(stream, () => void (drains += 1))
      const half = "e".repeat(outputQueueBytes / 2)
      // As Node's own standard error answers on Linux and macOS: wait, once it holds as much as a stream does.
      assert.deepStrictEqual([write(half), write(half)], [true, false])
      while (stream.writableLength > 0) {
        letGo()
        yield* Effect.yieldNow
      }
      yield* Effect.sleep(1)
      assert.strictEqual(drains, 1)
    }))

  it.live("lets go of what comes past its bound in bytes, says how many once drained, and goes on", () =>
    Effect.gen(function*() {
      const { stream, given, letGo } = holding(100)
      const write = standardErrorWrite(stream, () => undefined, 100)
      const lines = Array.from({ length: 5 }, (_, at) => `${at} ${"e".repeat(40)}\n`)
      const answers = lines.map((line) => write(line))
      // The third line finds 2 × 43 bytes held, under 100; the fourth and fifth find 129, and are let go.
      assert.deepStrictEqual(given, lines.slice(0, 1))
      assert.strictEqual(stream.writableLength, 3 * lines[0]!.length)
      assert.deepStrictEqual(answers.slice(3), [true, true])
      while (stream.writableLength > 0) {
        letGo()
        yield* Effect.yieldNow
      }
      yield* Effect.sleep(1)
      letGo()
      assert.deepStrictEqual(given, [
        ...lines.slice(0, 3),
        "xrio: 2 writes to standard error went unwritten while it was not read\n"
      ])
      write("after\n")
      assert.strictEqual(given.at(-1), "after\n")
    }))

  it.live("holds the stream's failure, unthrown, and gives it to every later write", () =>
    Effect.gen(function*() {
      const failing = new Writable({ write: (_chunk, _encoding, done) => done(new Error("write EPIPE")) })
      const write = standardErrorWrite(failing, () => undefined)
      const first = yield* Effect.callback<Error | null | undefined>((resume) => {
        write("first\n", (cause) => resume(Effect.succeed(cause)))
      })
      // The stream's `error` event, which Node emits after the write's callback, is heard, and ends nothing.
      yield* Effect.sleep(10)
      const later = yield* Effect.callback<Error | null | undefined>((resume) => {
        write("later\n", "utf8", (cause) => resume(Effect.succeed(cause)))
      })
      assert.deepStrictEqual([first?.message, later?.message], ["write EPIPE", "write EPIPE"])
    }))
})

describe("xrio's own lines on standard error through a worker's stream", () => {
  it.live("are kept where log lines are let go, against the same full stream", () =>
    Effect.gen(function*() {
      const { stream, given, letGo } = holding(100)
      const logged = standardErrorWrite(stream, () => undefined, 100)
      const own = diagnosticOutput(stream, 60_000).stream
      // The stream holds past the bound: a log line now is let go, and a line of `xrio`'s own is not.
      for (const line of ["0 filled\n", "1 filled\n", `2 ${"e".repeat(100)}\n`]) logged(line)
      logged("dropped\n")
      const written = Effect.callback<Error | null | undefined>((resume) => {
        own.write("own\n", (cause) => resume(Effect.succeed(cause)))
      })
      const fiber = yield* Effect.forkChild(written)
      while (!given.includes("own\n")) {
        letGo()
        yield* Effect.sleep(1)
      }
      letGo()
      assert.isUndefined((yield* Fiber.join(fiber)) ?? undefined)
      assert.notInclude(given, "dropped\n")
    }))

  it.live("waits for each line's write, and is told of its failure", () =>
    Effect.gen(function*() {
      const failing = new Writable({ write: (_chunk, _encoding, done) => done(new Error("write EPIPE")) })
      failing.on("error", () => undefined)
      const own = diagnosticOutput(failing, 60_000).stream
      const failed = yield* Effect.callback<Error | null | undefined>((resume) => {
        own.write("own\n", (cause) => resume(Effect.succeed(cause)))
      })
      assert.strictEqual(failed?.message, "write EPIPE")
    }))

  it.live("goes on past its wait while the stream still holds the line, as for a reader that reads no more", () =>
    Effect.gen(function*() {
      const { stream } = holding()
      stream.write("held\n")
      const own = diagnosticOutput(stream, 20).stream
      const ended = yield* Effect.callback<Error | null | undefined>((resume) => {
        own.write("own\n", (cause) => resume(Effect.succeed(cause)))
      })
      assert.isUndefined(ended ?? undefined)
      assert.strictEqual(stream.writableLength, "held\nown\n".length)
    }))

  it.live("writes a line's text and its line break as one chunk, with no log line between them", () =>
    Effect.gen(function*() {
      const { stream, given, letGo } = holding()
      const logged = standardErrorWrite(stream, () => undefined)
      const own = diagnosticOutput(stream, 60_000)
      // As `Output` writes a line: its text, then its line break apart; a log line written between them.
      const text = yield* Effect.callback<Error | null | undefined>((resume) => {
        own.stream.write("xrio: starting", (cause) => resume(Effect.succeed(cause)))
      })
      logged("{\"message\":\"logged\"}\n")
      const fiber = yield* Effect.forkChild(Effect.callback<Error | null | undefined>((resume) => {
        own.stream.write("\n", (cause) => resume(Effect.succeed(cause)))
      }))
      while (!given.includes("xrio: starting\n")) {
        letGo()
        yield* Effect.sleep(1)
      }
      letGo()
      yield* Fiber.join(fiber)
      assert.isUndefined(text ?? undefined)
      assert.deepStrictEqual(given, ["{\"message\":\"logged\"}\n", "xrio: starting\n"])
    }))

  it.live("writes a line's text whose line break never came, at the end", () =>
    Effect.gen(function*() {
      const { stream, given, letGo } = holding()
      const own = diagnosticOutput(stream, 60_000)
      yield* Effect.callback<void>((resume) => {
        own.stream.write("unfinished", () => resume(Effect.void))
      })
      assert.deepStrictEqual(given, [])
      own.flush()
      letGo()
      assert.deepStrictEqual(given, ["unfinished"])
    }))

  it.live("holds a failure that comes once its writer has stopped listening, and ends nothing", () =>
    Effect.gen(function*() {
      // A stream that fails each write a little later, as once the reader closes standard error.
      const failing = new Writable({
        write: (_chunk, _encoding, done) => void setTimeout(() => done(new Error("write EPIPE")), 20)
      })
      failing.on("error", () => undefined)
      const own = diagnosticOutput(failing, 60_000)
      // The writer gives up on its write at once, as one that is stopped, and no longer hears the stream.
      own.stream.write("own\n")
      yield* Effect.sleep(50)
      assert.isTrue(own.failed())
    }))

  it.live("holds a failure that comes once its wait has run out, as during the end's own wait", () =>
    Effect.gen(function*() {
      let fail: ((error: Error) => void) | undefined
      const later = new Writable({
        write: (_chunk, _encoding, done) => {
          fail = done
        }
      })
      later.on("error", () => undefined)
      const own = diagnosticOutput(later, 20)
      const ended = yield* Effect.callback<Error | null | undefined>((resume) => {
        own.stream.write("refused\n", (cause) => resume(Effect.succeed(cause)))
      })
      assert.isUndefined(ended ?? undefined)
      assert.isFalse(own.failed())
      fail?.(new Error("write EPIPE"))
      assert.isTrue(own.failed())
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

  it.skipIf(process.platform === "win32")("is process.exit off Windows for a stream that still holds a write", () => {
    // A stream that never finishes a write, as one whose reader reads no more.
    const stuck = new Writable({ highWaterMark: 1, write: () => undefined })
    stuck.write("x")
    assert.deepStrictEqual(exits(() => endProcess(130, stuck)), [130])
  })
})
