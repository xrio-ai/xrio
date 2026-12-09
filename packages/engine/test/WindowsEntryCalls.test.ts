// SPDX-License-Identifier: AGPL-3.0-only
// The reads through a worker, with a stand-in for the worker's script
// (EntryCallsStandIn.ts), which reads no file, so that they run on every
// system; the worker's own reads on Windows are held by the key file's and
// the record's cases, and Storage's of a state directory, which read through
// it.
import { assert, describe, it } from "@effect/vitest"
import { Duration, Effect, Fiber } from "effect"
import { execFile } from "node:child_process"
import * as diagnosticsChannel from "node:diagnostics_channel"
import { fileURLToPath } from "node:url"
import type * as AccessList from "../src/AccessList.ts"
import * as WindowsEntryCalls from "../src/WindowsEntryCalls.ts"

const standIn = new URL("./EntryCallsStandIn.ts", import.meta.url)

/** Gives up on a read after `duration`, as a caller with a deadline does, giving "gave up" in its place. */
const giveUpAfter = (duration: Duration.Duration) => <A, E>(read: Effect.Effect<A, E>) =>
  read.pipe(Effect.timeoutOrElse({ duration, orElse: () => Effect.succeed("gave up" as const) }))

/** What a read with a deadline gave: its bytes as text, or "gave up". */
const textOf = (given: AccessList.ReadFile | undefined | "gave up") =>
  given === "gave up" ? given : given?.contents?.toString("utf8")

describe("WindowsEntryCalls.throughWorker", () => {
  it.live("gives what the worker read, its bytes as a Buffer, and fails with why where the worker could not read", () =>
    Effect.gen(function*() {
      const read = WindowsEntryCalls.throughWorker(standIn).read
      const found = yield* read("some bytes", 1_024)
      assert.isTrue(Buffer.isBuffer(found?.contents))
      assert.strictEqual(found?.contents?.toString("utf8"), "some bytes")
      assert.deepStrictEqual(found?.list, { entries: [], protected: true })
      const failed = yield* Effect.flip(read("fail", 1_024))
      assert.strictEqual(failed._tag, "AccessListUnavailable")
      assert.strictEqual(failed.reason, "a stand-in's failure")
    }))

  it.live("makes a folder through the same worker, giving whether it made it, and fails with why where it could not", () =>
    Effect.gen(function*() {
      const { makePrivateFolder } = WindowsEntryCalls.throughWorker(standIn)
      assert.isTrue(yield* makePrivateFolder("a folder"))
      const failed = yield* Effect.flip(makePrivateFolder("fail"))
      assert.strictEqual(failed.reason, "a stand-in's failure")
    }))

  it.live(
    "ends a make its caller gives up on by its time limit, and sends nothing more to the worker it holds",
    () =>
      Effect.gen(function*() {
        const calls = WindowsEntryCalls.throughWorker(standIn)
        const given = yield* calls.makePrivateFolder("hold:5000").pipe(giveUpAfter(Duration.millis(200)))
        assert.strictEqual(given, "gave up")
        const begun = Date.now()
        assert.strictEqual(
          textOf(yield* calls.read("another", 1_024).pipe(giveUpAfter(Duration.seconds(1)))),
          "another"
        )
        assert.isBelow(Date.now() - begun, 1_000)
      }),
    20_000
  )

  it.live("fails a read or a make whose answer is of the other kind, rather than read it as one it is not", () =>
    Effect.gen(function*() {
      const calls = WindowsEntryCalls.throughWorker(standIn)
      const read = yield* Effect.flip(calls.read("mismatch"))
      assert.strictEqual(
        read.reason,
        "the worker answered a request of the kind Make where one of the kind Read was asked"
      )
      const made = yield* Effect.flip(calls.makePrivateFolder("mismatch"))
      assert.strictEqual(
        made.reason,
        "the worker answered a request of the kind Read where one of the kind Make was asked"
      )
    }))

  it.live("asks the worker for no bytes where no limit is given, and gives the entry it read alone", () =>
    Effect.gen(function*() {
      const read = WindowsEntryCalls.throughWorker(standIn).read
      const found = yield* read("an entry")
      assert.strictEqual(found?.kind, "File")
      assert.isUndefined(found?.contents)
    }))

  it.live(
    "ends a read its caller gives up on by its time limit, while the worker is held in a synchronous call",
    () =>
      Effect.gen(function*() {
        const read = WindowsEntryCalls.throughWorker(standIn).read
        // The thread that asked goes on while the worker waits: a timer of its own fires meanwhile.
        let ticks = 0
        const timer = setInterval(() => ticks++, 10)
        yield* Effect.addFinalizer(() => Effect.sync(() => clearInterval(timer)))
        const begun = Date.now()
        const given = yield* read("hold:5000", 1_024).pipe(giveUpAfter(Duration.millis(200)))
        const took = Date.now() - begun
        assert.strictEqual(given, "gave up")
        assert.isBelow(took, 2_000)
        assert.isAbove(ticks, 0)
      }).pipe(Effect.scoped),
    20_000
  )

  it.live(
    "sends no read to a worker held in a read its caller gave up on: a read of another name is answered meanwhile",
    () =>
      Effect.gen(function*() {
        const read = WindowsEntryCalls.throughWorker(standIn).read
        assert.strictEqual(yield* read("hold:5000", 1_024).pipe(giveUpAfter(Duration.millis(100))), "gave up")
        const begun = Date.now()
        const next = yield* read("another", 1_024).pipe(giveUpAfter(Duration.seconds(1)))
        assert.strictEqual(textOf(next), "another")
        assert.isBelow(Date.now() - begun, 1_000)
      }),
    20_000
  )

  it.live(
    "asks no call of a worker that holds another: a read asked while one is held, its caller still waiting, is answered",
    () =>
      Effect.gen(function*() {
        const read = WindowsEntryCalls.throughWorker(standIn).read
        // Held for ten seconds, its caller waiting, and not yet given up on, as a request's read is before its limit.
        const held = yield* Effect.forkChild(read("hold:10000", 1_024))
        yield* Effect.sleep(Duration.millis(100))
        // Its deadline leaves room for a worker of its own to start, and ends well before the held read returns: a
        // read sent to the held worker would wait the ten seconds out.
        const next = yield* read("another", 1_024).pipe(giveUpAfter(Duration.seconds(5)))
        assert.strictEqual(textOf(next), "another")
        assert.isUndefined(held.pollUnsafe())
        // The held read is answered too, once its worker returns: the stand-in finds nothing at a held name.
        assert.isUndefined(yield* Fiber.join(held))
      }),
    30_000
  )

  it.live(
    "keeps no more than four workers alive, those held in reads given up on among them: a fifth read starts none and ends by its deadline",
    () =>
      Effect.gen(function*() {
        let started = 0
        const count = () => {
          started++
        }
        // Node publishes each worker it starts on this channel, from the thread that starts it.
        diagnosticsChannel.subscribe("worker_threads", count)
        yield* Effect.addFinalizer(() => Effect.sync(() => diagnosticsChannel.unsubscribe("worker_threads", count)))
        const read = WindowsEntryCalls.throughWorker(standIn).read
        for (let held = 0; held < 4; held++) {
          assert.strictEqual(yield* read("hold:3000", 1_024).pipe(giveUpAfter(Duration.millis(100))), "gave up")
        }
        assert.strictEqual(started, 4)
        // A name the stand-in answers at once: only a read no worker was started for goes unanswered.
        assert.strictEqual(yield* read("answered", 1_024).pipe(giveUpAfter(Duration.seconds(1))), "gave up")
        assert.strictEqual(started, 4)
        // Once a held call returns, its worker ends, and a read waits for no more than that.
        const after = yield* read("after", 1_024).pipe(giveUpAfter(Duration.seconds(10)))
        assert.strictEqual(textOf(after), "after")
      }).pipe(Effect.scoped),
    20_000
  )

  it.live(
    "gives a read that waited for one of four busy workers to the first of them that answers",
    () =>
      Effect.gen(function*() {
        const read = WindowsEntryCalls.throughWorker(standIn).read
        // Four reads, each held by a worker of its own, their callers still waiting: none is given up on, so no
        // worker is retired or ends.
        const held: Array<Fiber.Fiber<AccessList.ReadFile | undefined, AccessList.AccessListUnavailable>> = []
        for (let busy = 0; busy < 4; busy++) held.push(yield* Effect.forkChild(read("hold:1500", 1_024)))
        yield* Effect.sleep(Duration.millis(200))
        const fifth = yield* read("fifth", 1_024).pipe(giveUpAfter(Duration.seconds(3)))
        assert.strictEqual(textOf(fifth), "fifth")
        for (const fiber of held) assert.isUndefined(yield* Fiber.join(fiber))
      }),
    20_000
  )

  it.live("fails a read with why, and throws nothing, where Node cannot start the worker it needs", () =>
    Effect.gen(function*() {
      // Node starts no worker from a script that is not a file, and throws as the worker is made.
      const calls = WindowsEntryCalls.throughWorker(new URL("http://127.0.0.1/"))
      const failed = yield* Effect.flip(calls.read("a file", 1_024))
      assert.strictEqual(failed._tag, "AccessListUnavailable")
      assert.strictEqual(failed.path, "a file")
      assert.include(failed.reason, "the worker that asks Windows about it could not be started: ")
      const made = yield* Effect.flip(calls.makePrivateFolder("a folder"))
      assert.include(made.reason, "could not be started")
    }))

  it.live(
    "fails a read that waited for a worker where the one started for it as another ends cannot be, and throws nothing",
    () =>
      Effect.gen(function*() {
        // A script of its own, which the case makes one Node cannot start from once four workers are alive.
        const script = new URL(standIn)
        const read = WindowsEntryCalls.throughWorker(script).read
        for (let held = 0; held < 4; held++) {
          assert.strictEqual(yield* read("hold:1500", 1_024).pipe(giveUpAfter(Duration.millis(100))), "gave up")
        }
        const waiting = yield* Effect.forkChild(read("queued", 1_024))
        yield* Effect.sleep(Duration.millis(100))
        script.href = "http://127.0.0.1/"
        // A held worker answers, is ended, and the waiting read asks for a worker from its exit.
        const failed = yield* Effect.flip(Fiber.join(waiting)).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(10),
            orElse: () => Effect.die(new Error("the waiting read was never answered"))
          })
        )
        assert.strictEqual(failed.path, "queued")
        assert.include(failed.reason, "the worker that asks Windows about it could not be started: ")
      }),
    20_000
  )

  it.live("fails a read whose worker exits, saying so, and starts another worker for the next read", () =>
    Effect.gen(function*() {
      const read = WindowsEntryCalls.throughWorker(standIn).read
      const failed = yield* Effect.flip(read("exit", 1_024))
      assert.strictEqual(failed.path, "exit")
      assert.strictEqual(failed.reason, "the worker that asks Windows about it exited with 3")
      const next = yield* read("again", 1_024)
      assert.strictEqual(next?.contents?.toString("utf8"), "again")
    }))

  it.live("fails only the reads of a worker that throws, not one asked of the next worker before the first one's exit", () =>
    Effect.gen(function*() {
      const read = WindowsEntryCalls.throughWorker(standIn).read
      // Node gives the worker's error, which fails this read, and then its exit; the read asked at once in between
      // goes to the next worker.
      const failed = yield* Effect.flip(read("throw", 1_024))
      assert.include(failed.reason, "the worker that asks Windows about it failed: a stand-in's uncaught error")
      const next = yield* read("again", 1_024)
      assert.strictEqual(next?.contents?.toString("utf8"), "again")
    }))

  it.live(
    "lets its process end once no read waits, a read given up on while the worker waits in a call Node cuts short among them",
    () =>
      Effect.gen(function*() {
        const begun = Date.now()
        const output = yield* runOwnProcess(new URL("./EntryCallsEnds.ts", import.meta.url))
        // The worker holds the second read for a minute: a process that waited for it would end after that.
        assert.isBelow(Date.now() - begun, 20_000)
        assert.deepStrictEqual(output, ["answered", "gave up"])
      }),
    40_000
  )

  it.live("keeps its process running while a read waits for one of four workers to end", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* runOwnProcess(new URL("./EntryCallsQueued.ts", import.meta.url)), ["waited"])
    }), 40_000)
})

/** Runs the script at `script` as a Node process of its own, giving the lines it printed. */
const runOwnProcess = (script: URL) =>
  Effect.callback<ReadonlyArray<string>, Error>((resume) => {
    const child = execFile(
      process.execPath,
      [fileURLToPath(script)],
      { timeout: 30_000 },
      (error, stdout) => resume(error === null ? Effect.succeed(stdout.trim().split(/\r?\n/u)) : Effect.fail(error))
    )
    return Effect.sync(() => child.kill())
  })
