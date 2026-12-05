// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Duration, Effect, Fiber, Ref } from "effect"
import { TestClock } from "effect/testing"
import { asFindings, poll, scopedPolling, unchangedAfter, untilUnchanged } from "./Poll.ts"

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
  it.live("keeps reading while the scope of what it runs closes, and gives each poll's readings by its name", () =>
    Effect.gen(function*() {
      let closing = false
      const { used, readings } = yield* scopedPolling(
        {
          closing: (subject: string) => Effect.sync(() => closing ? [`${subject} read while it closed`] : []),
          never: () => Effect.succeed<ReadonlyArray<string>>([])
        },
        (startPolls) =>
          Effect.gen(function*() {
            // A resource that takes a while to close, as a browser does.
            yield* Effect.acquireRelease(
              Effect.void,
              () =>
                Effect.sync(() => {
                  closing = true
                }).pipe(Effect.andThen(Effect.sleep("600 millis")))
            )
            yield* startPolls("the browser")
            return "used"
          })
      )
      assert.strictEqual(used, "used")
      assert.deepStrictEqual(readings, {
        closing: { found: ["the browser read while it closed"], failed: [] },
        never: { found: [], failed: [] }
      })
    }))

  it.effect("gives a poll that was never started as a reading that failed, so a check of what stays absent fails", () =>
    Effect.gen(function*() {
      const { readings } = yield* scopedPolling(
        { listening: (pid: number) => Effect.succeed<ReadonlyArray<string>>([`${pid} on 0.0.0.0:5353`]) },
        () => Effect.void
      )
      assert.deepStrictEqual(asFindings(readings.listening), ["could not read: the poll listening was never started"])
    }))
})

describe("unchangedAfter", () => {
  it("keeps when the reading was first read while it stays the same", () => {
    assert.deepStrictEqual(unchangedAfter({ reading: "eth0: 3", since: 1000 }, "eth0: 3", 4000), {
      reading: "eth0: 3",
      since: 1000
    })
  })

  it("starts again from the moment the reading changed", () => {
    assert.deepStrictEqual(unchangedAfter({ reading: "eth0: 3", since: 1000 }, "eth0: 4", 4000), {
      reading: "eth0: 4",
      since: 4000
    })
  })
})

describe("untilUnchanged", () => {
  it.effect("is true once the reading has stayed the same for the quiet time, counted from its last change", () =>
    Effect.gen(function*() {
      // Changes at each reading for the first two seconds, then stays.
      const reading = Effect.map(Clock.currentTimeMillis, (now) => String(Math.min(now, 2000)))
      const settled = yield* Effect.forkChild(untilUnchanged(reading, Duration.seconds(3), Duration.seconds(15)))
      yield* TestClock.adjust("4900 millis")
      assert.isUndefined(settled.pollUnsafe(), "settled before three seconds had passed since the last change")
      yield* TestClock.adjust("100 millis")
      assert.isTrue(yield* Fiber.join(settled))
    }))

  it.effect("is false once the bound has passed with the reading still changing", () =>
    Effect.gen(function*() {
      const reading = Effect.map(Clock.currentTimeMillis, String)
      const settled = yield* Effect.forkChild(untilUnchanged(reading, Duration.seconds(3), Duration.seconds(15)))
      yield* TestClock.adjust("15 seconds")
      assert.isFalse(yield* Fiber.join(settled))
    }))
})
