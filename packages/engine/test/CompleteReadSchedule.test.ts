// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Duration, Effect, Exit, Fiber, Scope } from "effect"
import { TestClock } from "effect/testing"
import { type SchedulePage, SnapshotTooLarge, startSchedule } from "../src/CompleteReadSchedule.ts"
import * as Monotonic from "../src/Monotonic.ts"

/**
 * A page whose DOM read takes `readMs(n)` for its `n`th read, and its
 * snapshot `snapshotMs`, then fails as `snapshotFailure(n)` gives, if it
 * gives a failure, with `pending` documents, scripts and fetches until
 * `endRequests` is run, which ends them all. Each read's start is recorded,
 * in milliseconds after the body's end.
 */
const standIn = Effect.fnUntraced(function*(
  { pending = 0, readMs = () => 10, snapshotFailure = () => undefined, snapshotMs = 5 }: {
    readonly pending?: number
    readonly readMs?: (read: number) => number
    readonly snapshotFailure?: (read: number) => SnapshotTooLarge | { readonly _tag: string } | undefined
    readonly snapshotMs?: number
  } = {}
) {
  const bodyEndedAt = yield* Monotonic.nowExact
  const starts: Array<number> = []
  const listeners: Array<() => void> = []
  const gone = yield* Deferred.make<void>()
  let left = pending
  let ended = false
  const page: SchedulePage = {
    html: Effect.gen(function*() {
      starts.push((yield* Monotonic.nowExact) - bodyEndedAt)
      yield* Effect.sleep(Duration.millis(readMs(starts.length)))
      return `<p>read ${starts.length}</p>`
    }),
    snapshot: Effect.andThen(Effect.sleep(Duration.millis(snapshotMs)), () => {
      const failure = snapshotFailure(starts.length)
      return failure === undefined ? Effect.void : Effect.fail(failure)
    }),
    pending: () => left,
    onRequestEnd: (listener) => void listeners.push(listener),
    ended: Deferred.await(gone),
    hasEnded: () => ended
  }
  const endRequests = Effect.sync(() => {
    left = 0
    for (const listener of listeners) listener()
  })
  const end = Effect.andThen(Effect.sync(() => (ended = true)), Deferred.succeed(gone, undefined))
  return { page, bodyEndedAt, starts, endRequests, end }
})

describe("CompleteReadSchedule", () => {
  it.effect("reads at each moment, one after another, and gives the scored reads as they end", () =>
    Effect.gen(function*() {
      const { page, bodyEndedAt, starts } = yield* standIn()
      const schedule = yield* startSchedule(page, bodyEndedAt)
      yield* TestClock.adjust(Duration.seconds(3))
      assert.deepStrictEqual(starts, [0, 250, 500, 1_000, 2_000])
      assert.deepStrictEqual(yield* schedule.at(1_000), {
        moment: 1_000,
        startedMs: 1_000,
        endedMs: 1_015,
        html: "<p>read 4</p>"
      })
      assert.strictEqual((yield* schedule.at(2_000))?.endedMs, 2_015)
    }).pipe(Effect.scoped))

  it.effect("starts a read late when the one before it overran its moment", () =>
    Effect.gen(function*() {
      const { page, bodyEndedAt, starts } = yield* standIn({ readMs: (read) => read === 2 ? 900 : 10 })
      const schedule = yield* startSchedule(page, bodyEndedAt)
      yield* TestClock.adjust(Duration.seconds(3))
      // The 250 ms read ends at 1,155 ms: the 500 ms read starts then, and the 1,000 ms read after it.
      assert.deepStrictEqual(starts, [0, 250, 1_155, 1_170, 2_000])
      assert.deepStrictEqual(yield* schedule.at(1_000), {
        moment: 1_000,
        startedMs: 1_170,
        endedMs: 1_185,
        html: "<p>read 4</p>"
      })
    }).pipe(Effect.scoped))

  it.effect("gives no HTML at a moment whose snapshot's answer was too long, and the HTML at one whose snapshot failed otherwise", () =>
    Effect.gen(function*() {
      const { page, bodyEndedAt, starts } = yield* standIn({
        snapshotFailure: (read) =>
          read === 4
            ? new SnapshotTooLarge({ maxBytes: 65_536 })
            : read === 5
            ? { _tag: "CdpTimeout" }
            : undefined
      })
      const schedule = yield* startSchedule(page, bodyEndedAt)
      yield* TestClock.adjust(Duration.seconds(3))
      // Each read on its moment all the same, as the schedule was measured on.
      assert.deepStrictEqual(starts, [0, 250, 500, 1_000, 2_000])
      assert.deepStrictEqual(yield* schedule.at(1_000), {
        moment: 1_000,
        startedMs: 1_000,
        endedMs: 1_015,
        html: undefined
      })
      assert.strictEqual((yield* schedule.at(2_000))?.html, "<p>read 5</p>")
    }).pipe(Effect.scoped))

  it.effect("reads once more when nothing is pending any more after the 1,000 ms read", () =>
    Effect.gen(function*() {
      const { page, bodyEndedAt, starts, endRequests } = yield* standIn({ pending: 2 })
      yield* startSchedule(page, bodyEndedAt)
      yield* TestClock.adjust(Duration.millis(1_400))
      yield* endRequests
      yield* TestClock.adjust(Duration.seconds(2))
      assert.deepStrictEqual(starts, [0, 250, 500, 1_000, 1_400, 2_000])
    }).pipe(Effect.scoped))

  it.effect("takes no extra read near a moment, nor one that could run into the next", () =>
    Effect.gen(function*() {
      for (const [at, readMs] of [[1_900, 10], [1_700, 120]] as const) {
        const { page, bodyEndedAt, starts, endRequests } = yield* standIn({ pending: 1, readMs: () => readMs })
        yield* startSchedule(page, bodyEndedAt)
        yield* TestClock.adjust(Duration.millis(at))
        yield* endRequests
        yield* TestClock.adjust(Duration.seconds(2))
        assert.strictEqual(starts.length, 5, `${at}`)
      }
    }).pipe(Effect.scoped))

  it.effect("takes no extra read when nothing was pending as the 1,000 ms read ended", () =>
    Effect.gen(function*() {
      const { page, bodyEndedAt, starts, endRequests } = yield* standIn()
      yield* startSchedule(page, bodyEndedAt)
      yield* TestClock.adjust(Duration.millis(1_400))
      yield* endRequests
      yield* TestClock.adjust(Duration.seconds(2))
      assert.strictEqual(starts.length, 5)
    }).pipe(Effect.scoped))

  it.effect("gives no scored read once the page has gone", () =>
    Effect.gen(function*() {
      const { page, bodyEndedAt, starts, end } = yield* standIn()
      const schedule = yield* startSchedule(page, bodyEndedAt)
      yield* TestClock.adjust(Duration.millis(1_500))
      yield* end
      yield* TestClock.adjust(Duration.seconds(2))
      assert.isDefined(yield* schedule.at(1_000))
      assert.isUndefined(yield* schedule.at(2_000))
      assert.strictEqual(starts.length, 4)
    }).pipe(Effect.scoped))

  it.effect("stops with its scope, and gives no read it had not taken", () =>
    Effect.gen(function*() {
      const { page, bodyEndedAt, starts } = yield* standIn()
      const scope = yield* Scope.make()
      const schedule = yield* startSchedule(page, bodyEndedAt).pipe(Scope.provide(scope))
      yield* TestClock.adjust(Duration.millis(600))
      const waiting = yield* Effect.forkChild(schedule.at(1_000))
      yield* Scope.close(scope, Exit.void)
      yield* TestClock.adjust(Duration.seconds(3))
      assert.isUndefined(yield* Fiber.join(waiting))
      assert.strictEqual(starts.length, 3)
    }))
})
