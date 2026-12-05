// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Ref } from "effect"
import { TestClock } from "effect/testing"
import { asFindings, poll, scopedPolling } from "./Poll.ts"

describe("poll", () => {
  it.effect("keeps a reading that failed apart from what was found, so it is no control's evidence", () =>
    Effect.gen(function*() {
      const polled = yield* poll(Effect.fail("the process's files could not be read"))
      yield* TestClock.adjust("1 second")
      const readings = yield* polled.stop
      assert.deepStrictEqual(readings.found, [])
      assert.isTrue(readings.failed.some((reason) => reason.includes("the process's files could not be read")))
    }).pipe(Effect.scoped))

  it.effect("keeps what each reading found, and a later failure apart from it", () =>
    Effect.gen(function*() {
      const reads = yield* Ref.make(0)
      const polled = yield* poll(
        Ref.getAndUpdate(reads, (count) => count + 1).pipe(
          Effect.flatMap((count) => count === 0 ? Effect.succeed(["0.0.0.0:5353"]) : Effect.fail("gone"))
        )
      )
      yield* TestClock.adjust("1 second")
      const readings = yield* polled.stop
      assert.deepStrictEqual(readings.found, ["0.0.0.0:5353"])
      assert.isTrue(readings.failed.some((reason) => reason.includes("gone")))
    }).pipe(Effect.scoped))

  it.effect("gives the readings so far before it stops", () =>
    Effect.gen(function*() {
      const polled = yield* poll(Effect.succeed(["224.0.0.251"]))
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual((yield* polled.seen).found, ["224.0.0.251"])
    }).pipe(Effect.scoped))
})

describe("asFindings", () => {
  it("counts a reading that failed, so a check that something stays absent fails on it", () => {
    assert.deepStrictEqual(asFindings({ found: [], failed: ["no access"] }), ["could not read: no access"])
  })

  it("gives what was found as it is", () => {
    assert.deepStrictEqual(asFindings({ found: ["0.0.0.0:5353"], failed: [] }), ["0.0.0.0:5353"])
  })
})

describe("scopedPolling", () => {
  it.live("keeps reading while the scope of what it runs closes, and gives those readings", () =>
    Effect.gen(function*() {
      let closing = false
      const { used, readings } = yield* scopedPolling((pollAcross) =>
        Effect.gen(function*() {
          // A resource that takes a while to close, as a browser does.
          yield* Effect.acquireRelease(
            Effect.void,
            () =>
              Effect.sync(() => {
                closing = true
              }).pipe(Effect.andThen(Effect.sleep("600 millis")))
          )
          yield* pollAcross(Effect.sync(() => closing ? ["read while it closed"] : []))
          return "used"
        })
      )
      assert.strictEqual(used, "used")
      assert.deepStrictEqual(readings, [{ found: ["read while it closed"], failed: [] }])
    }))
})
