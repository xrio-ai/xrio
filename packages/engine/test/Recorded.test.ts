// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { recorded, together } from "../src/Recorded.ts"

describe("recorded", () => {
  it.effect("records the end of a run that succeeded, failed or was stopped", () =>
    Effect.gen(function*() {
      const records: Array<string> = []
      const start = Effect.sync(() => records.push("start"))
      const end = (exit: Exit.Exit<unknown, unknown>) =>
        Effect.sync(() =>
          records.push(Exit.isSuccess(exit) ? "succeeded" : Exit.hasInterrupts(exit) ? "stopped" : "failed")
        )
      assert.strictEqual(yield* recorded(start, Effect.succeed(1), end), 1)
      yield* Effect.flip(recorded(start, Effect.fail("no"), end))
      const running = yield* Effect.forkChild(recorded(start, Effect.never, end))
      yield* Effect.yieldNow
      yield* Fiber.interrupt(running)
      assert.deepStrictEqual(records, ["start", "succeeded", "start", "failed", "start", "stopped"])
    }))

  it.effect("records the end of a run stopped while its start is recorded", () =>
    Effect.gen(function*() {
      const records: Array<string> = []
      const starting = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      // A start that is stopped as it records: it waits, and is interrupted meanwhile. Were the start and the end's
      // installing not one step, the run would stop between them and record no end.
      const start = Effect.gen(function*() {
        records.push("start")
        yield* Deferred.succeed(starting, undefined)
        yield* Deferred.await(resume)
      })
      const end = (exit: Exit.Exit<unknown, unknown>) =>
        Effect.sync(() => records.push(Exit.hasInterrupts(exit) ? "stopped" : "ended"))
      const running = yield* Effect.forkChild(recorded(start, Effect.never, end))
      yield* Deferred.await(starting)
      const stopping = yield* Effect.forkChild(Fiber.interrupt(running))
      yield* Effect.yieldNow
      yield* Deferred.succeed(resume, undefined)
      yield* Fiber.join(stopping)
      assert.deepStrictEqual(records, ["start", "stopped"])
    }))

  it.effect("runs a record and its mark together, though stopped between them", () =>
    Effect.gen(function*() {
      const records: Array<string> = []
      const recording = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      // A record that is stopped as it is made: it waits, and is interrupted meanwhile. Were the two not one step,
      // the stop would land before the mark.
      const record = Effect.gen(function*() {
        records.push("record")
        yield* Deferred.succeed(recording, undefined)
        yield* Deferred.await(resume)
      })
      const mark = Effect.sync(() => records.push("mark"))
      const running = yield* Effect.forkChild(Effect.andThen(together(record, mark), Effect.never))
      yield* Deferred.await(recording)
      const stopping = yield* Effect.forkChild(Fiber.interrupt(running))
      yield* Effect.yieldNow
      yield* Deferred.succeed(resume, undefined)
      yield* Fiber.join(stopping)
      assert.deepStrictEqual(records, ["record", "mark"])
    }))
})
