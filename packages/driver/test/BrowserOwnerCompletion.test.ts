// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Schema, Stream } from "effect"
import { confirmCompletion } from "../src/BrowserOwner.ts"

const reports = (values: ReadonlyArray<object>) =>
  Stream.make(new TextEncoder().encode(values.map((value) => JSON.stringify(value) + "\n").join("")))

const ready = { event: "ready", browserPid: 9 }
const retiring = { event: "retiring" }
const completed = { event: "writersStopped", browserStatus: 9, faulted: false }
const stopped = [ready, retiring, completed]
const fault = { event: "error", operation: "waitChildren", errno: 5 }

describe("Browser owner completion admission", () => {
  it.effect("admits the complete sequence and successful owner separately from browser failure", () =>
    Effect.gen(function*() {
      const result = yield* confirmCompletion(reports(stopped), Effect.succeed(0))
      assert.deepStrictEqual(result, { browserPid: 9, browserStatus: 9 })
    }))

  it.effect.each([1, 2, 9])("rejects an unsuccessful terminal owner result %s", (exitCode) =>
    Effect.gen(function*() {
      const error = yield* confirmCompletion(reports(stopped), Effect.succeed(exitCode)).pipe(Effect.flip)
      assert.strictEqual(error._tag, "BrowserOwnerCompletionError")
      assert.include(error.reason, `exit ${exitCode}`)
    }))

  it.effect.each<readonly [string, ReadonlyArray<object>]>([
    ["completion before readiness", [completed, ready, retiring]],
    ["missing retirement", [ready, completed]],
    ["repeated readiness", [ready, ...stopped]],
    ["repeated retirement", [ready, retiring, retiring, completed]],
    ["repeated completion", [...stopped, completed]],
    ["reports after completion", [...stopped, retiring]],
    ["retirement before readiness", [retiring, ready, completed]]
  ])("rejects an invalid report sequence: %s", ([, values]) =>
    Effect.gen(function*() {
      const error = yield* confirmCompletion(reports(values), Effect.succeed(0)).pipe(Effect.flip)
      assert.strictEqual(error._tag, "BrowserOwnerCompletionError")
      assert.include(error.reason, "report sequence")
    }))

  it.effect.each<ReadonlyArray<object>>([
    [fault, ...stopped],
    [ready, retiring, fault, completed],
    [...stopped, fault],
    [ready, retiring, { ...completed, faulted: true }]
  ])("rejects faulted completion even if the helper exits zero %s", (values) =>
    Effect.gen(function*() {
      const error = yield* confirmCompletion(reports(values), Effect.succeed(0)).pipe(Effect.flip)
      assert.strictEqual(error._tag, "BrowserOwnerCompletionError")
      assert.include(error.reason, "fault")
    }))

  it.effect.each<ReadonlyArray<object>>([[], [ready], [ready, retiring]])(
    "rejects lost completion reports despite a zero owner exit %s",
    (values) =>
      Effect.gen(function*() {
        const error = yield* confirmCompletion(reports(values), Effect.succeed(0)).pipe(Effect.flip)
        assert.strictEqual(error._tag, "BrowserOwnerCompletionError")
        assert.include(error.reason, "did not report complete writer shutdown")
      })
  )

  it.effect("waits for the terminal owner after complete reports", () =>
    Effect.gen(function*() {
      const terminal = yield* Deferred.make<number>()
      const waiting = yield* Deferred.make<void>()
      const admitted = yield* Deferred.make<void>()
      const admission = yield* confirmCompletion(
        reports(stopped),
        Effect.andThen(Deferred.succeed(waiting, undefined), Deferred.await(terminal))
      ).pipe(Effect.tap(() => Deferred.succeed(admitted, undefined)), Effect.forkScoped)
      yield* Deferred.await(waiting)
      assert.isFalse(yield* Deferred.isDone(admitted))
      yield* Deferred.succeed(terminal, 0)
      assert.deepStrictEqual(yield* Fiber.join(admission), { browserPid: 9, browserStatus: 9 })
    }))

  it.effect.prop(
    "admits the same completion across arbitrary byte boundaries",
    [Schema.Array(Schema.Natural)],
    ([cuts]) =>
      Effect.gen(function*() {
        const input = new TextEncoder().encode(stopped.map((value) => JSON.stringify(value) + "\n").join(""))
        const points = [...new Set(cuts.map((cut) => cut % (input.length + 1)))].toSorted((a, b) => a - b)
        const chunks: Array<Uint8Array> = []
        let start = 0
        for (const end of [...points, input.length]) {
          chunks.push(input.slice(start, end))
          start = end
        }
        const result = yield* confirmCompletion(Stream.fromIterable(chunks), Effect.succeed(0))
        assert.deepStrictEqual(result, { browserPid: 9, browserStatus: 9 })
      })
  )
})
