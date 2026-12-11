// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Effect, Exit, Fiber, Latch, Result, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import { CountryCode } from "xrio-contract"
import * as SearchSessions from "../src/SearchSessions.ts"
import { withMonotonicTime } from "./WallClock.ts"

// The keeper of Search's Sessions, on a stand-in lender whose Sessions are
// numbers: when it prepares, readies, keeps and renews them. The path through
// the Session Pool and a browser is in `Searcher.integration.test.ts`.

const france = Schema.decodeSync(CountryCode)("FR")
const germany = Schema.decodeSync(CountryCode)("DE")

/**
 * What the stand-in lender did: each Session it prepared, with its country,
 * readied and closed, and how many preparations that never end were stopped.
 */
interface Lent {
  readonly prepared: Array<{ readonly id: number; readonly country: string | undefined }>
  readonly refreshed: Array<number>
  readonly closed: Array<number>
  stalledStopped: number
}

/**
 * A keeper on a stand-in lender whose Sessions are numbered from 1 as it
 * prepares them, each preparation waiting for `gate` and each readying for
 * `refreshGate` when given, or failing while `failing` is set; its first
 * preparation never ends when `stallsFirst` is set, and closing Session 1
 * takes `closeMs`, as a browser slow to close it does. It records what it
 * did.
 */
const keeper = Effect.fn("test.keeper")(function*(
  options: {
    gate?: Latch.Latch
    refreshGate?: Latch.Latch
    failing?: { on: boolean }
    stallsFirst?: boolean
    closeMs?: number
  } = {}
) {
  const lent: Lent = { prepared: [], refreshed: [], closed: [], stalledStopped: 0 }
  let preparations = 0
  const lender: SearchSessions.Lender<number, string> = {
    prepare: (country) =>
      Effect.gen(function*() {
        if (options.stallsFirst === true && preparations++ === 0) {
          return yield* Effect.never.pipe(Effect.onInterrupt(() =>
            Effect.sync(() => {
              lent.stalledStopped++
            })
          ))
        }
        if (options.gate !== undefined) yield* options.gate.await
        if (options.failing?.on === true) return yield* Effect.fail("the browser did not start")
        const id = lent.prepared.length + 1
        lent.prepared.push({ id, country })
        yield* Effect.addFinalizer(() =>
          Effect.andThen(
            Effect.sleep(id === 1 ? options.closeMs ?? 0 : 0),
            Effect.sync(() => {
              lent.closed.push(id)
            })
          )
        )
        return id
      }),
    refresh: (id) =>
      Effect.andThen(
        options.refreshGate === undefined ? Effect.void : options.refreshGate.await,
        Effect.sync(() => {
          lent.refreshed.push(id)
        })
      )
  }
  const made = yield* SearchSessions.make(lender)
  return { lent, take: made.take }
})

/** Lets the keeper's own fibers run, as its preparations and closes do once a Search is done. */
const settle = TestClock.adjust("1 millis")

/**
 * One Search on `backend` from `country` that takes its Session, keeps it,
 * gives it back unused, or neither, and gives it back: its Session.
 */
const searchWith = (
  take: SearchSessions.Take<number>,
  options: { readonly keep: boolean | "unused"; readonly country?: CountryCode },
  backend: "bing" | "duckduckgo" = "bing"
) =>
  Effect.scoped(Effect.gen(function*() {
    const taken = yield* take(backend, options.country, 5_000)
    if (options.keep === "unused") yield* taken.unused
    else if (options.keep) yield* taken.keep
    return taken
  })).pipe(Effect.tap(() => settle))

describe("SearchSessions", () => {
  it.effect("prepares a Session for the first Search, and readies the same one, cleared, for the next after a Search keeps it", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      const first = yield* searchWith(take, { keep: true })
      const second = yield* searchWith(take, { keep: true })
      assert.deepStrictEqual([first.session, first.first], [1, true])
      assert.deepStrictEqual([second.session, second.first], [1, false])
      assert.deepStrictEqual(lent.prepared, [{ id: 1, country: undefined }])
      // Readied after each Search that kept it, before the next took it.
      assert.deepStrictEqual(lent.refreshed, [1, 1])
      assert.deepStrictEqual(lent.closed, [])
    }))

  it.effect("renews a Session a Search does not keep: it is closed, and the next is prepared at once", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: false })
      assert.deepStrictEqual(lent.closed, [1])
      // Prepared ahead, before any Search asks for it.
      assert.deepStrictEqual(lent.prepared.map((each) => each.id), [1, 2])
      const next = yield* searchWith(take, { keep: true })
      assert.deepStrictEqual([next.session, next.first], [2, true])
      assert.deepStrictEqual(lent.prepared.map((each) => each.id), [1, 2])
    }))

  it.effect("renews a Session once it has served its Searches", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      for (let search = 1; search <= SearchSessions.searchesPerSession; search++) {
        assert.strictEqual((yield* searchWith(take, { keep: true })).session, 1)
      }
      assert.deepStrictEqual(lent.closed, [1])
      assert.strictEqual((yield* searchWith(take, { keep: true })).session, 2)
    }))

  it.effect("closes a Session whose time ends while it waits, and prepares none until a Search asks", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true })
      yield* TestClock.adjust(SearchSessions.keptForMs)
      assert.deepStrictEqual(lent.closed, [1])
      assert.strictEqual(lent.prepared.length, 1)
      assert.strictEqual((yield* searchWith(take, { keep: true })).session, 2)
    }))

  it.effect("renews a Session whose time ends while a Search uses it, once that Search is done", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true })
      yield* Effect.scoped(Effect.gen(function*() {
        const taken = yield* take("bing", undefined, 5_000)
        yield* TestClock.adjust(SearchSessions.keptForMs)
        // In use, it is not closed under its Search.
        assert.deepStrictEqual(lent.closed, [])
        yield* taken.keep
      }))
      yield* settle
      assert.deepStrictEqual(lent.closed, [1])
      assert.deepStrictEqual(lent.prepared.map((each) => each.id), [1, 2])
    }))

  it.effect("closes the Session waiting for another country, and prepares one for the country asked", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true, country: france })
      const taken = yield* searchWith(take, { keep: true, country: germany })
      assert.strictEqual(taken.session, 2)
      assert.deepStrictEqual(lent.prepared, [{ id: 1, country: france }, { id: 2, country: germany }])
      assert.deepStrictEqual(lent.closed, [1])
    }))

  it.effect("keeps a Session for each backend apart", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true }, "bing")
      yield* searchWith(take, { keep: true }, "duckduckgo")
      assert.strictEqual((yield* searchWith(take, { keep: true }, "bing")).session, 1)
      assert.strictEqual((yield* searchWith(take, { keep: true }, "duckduckgo")).session, 2)
      assert.strictEqual(lent.prepared.length, 2)
    }))

  it.effect("gives a second Search at once a Session of its own, and keeps one of the two after", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* Effect.scoped(Effect.gen(function*() {
        const one = yield* take("bing", undefined, 5_000)
        const two = yield* Effect.scoped(Effect.gen(function*() {
          const taken = yield* take("bing", undefined, 5_000)
          yield* taken.keep
          return taken
        }))
        yield* settle
        assert.notStrictEqual(one.session, two.session)
        yield* one.keep
      }))
      yield* settle
      // The one given back second finds the other waiting, and is closed.
      assert.deepStrictEqual(lent.closed, [1])
      assert.strictEqual((yield* searchWith(take, { keep: true })).session, 2)
    }))

  it.effect("fails a Search whose Session is not prepared in its time, and leaves that Session for the next", () =>
    Effect.gen(function*() {
      const gate = Latch.makeUnsafe(false)
      const { lent, take } = yield* keeper({ gate })
      const waiting = yield* Effect.scoped(take("bing", undefined, 1_000)).pipe(Effect.result, Effect.forkChild)
      yield* TestClock.adjust("1 second")
      const ended = yield* Fiber.await(waiting)
      assert.isTrue(Exit.isSuccess(ended) && Result.isFailure(ended.value))
      if (Exit.isSuccess(ended) && Result.isFailure(ended.value)) {
        assert.deepStrictEqual(ended.value.failure.reason, "it was not prepared in its time")
      }
      yield* Latch.open(gate)
      yield* settle
      assert.strictEqual((yield* searchWith(take, { keep: true })).session, 1)
      assert.strictEqual(lent.prepared.length, 1)
    }))

  it.effect("fails a Search whose Session cannot be prepared", () =>
    Effect.gen(function*() {
      const failing = { on: true }
      const { take } = yield* keeper({ failing })
      const ended = yield* Effect.result(Effect.scoped(take("bing", undefined, 5_000)))
      assert.isTrue(Result.isFailure(ended))
      if (Result.isFailure(ended)) assert.include(ended.failure.reason, "it could not be prepared")
      failing.on = false
      assert.strictEqual((yield* searchWith(take, { keep: true })).session, 1)
    }))

  it.effect("closes a Session whose time ends while it is readied, and prepares none until a Search asks", () =>
    Effect.gen(function*() {
      const refreshGate = Latch.makeUnsafe(true)
      const { lent, take } = yield* keeper({ refreshGate })
      yield* searchWith(take, { keep: true })
      // Kept by a Search that ends just before its time does; readied across it.
      yield* TestClock.adjust(SearchSessions.keptForMs - 10)
      yield* Latch.close(refreshGate)
      yield* searchWith(take, { keep: true })
      yield* TestClock.adjust("1 second")
      yield* Latch.open(refreshGate)
      yield* settle
      assert.deepStrictEqual(lent.closed, [1])
      assert.strictEqual(lent.prepared.length, 1)
    }))

  it.effect("renews a Session whose time ended while it was readied for a Search waiting for it", () =>
    Effect.gen(function*() {
      const refreshGate = Latch.makeUnsafe(true)
      const { lent, take } = yield* keeper({ refreshGate })
      yield* searchWith(take, { keep: true })
      yield* TestClock.adjust(SearchSessions.keptForMs - 10)
      yield* Latch.close(refreshGate)
      yield* searchWith(take, { keep: true })
      const waiting = yield* Effect.scoped(take("bing", undefined, 5_000)).pipe(Effect.forkChild)
      yield* TestClock.adjust("1 second")
      yield* Latch.open(refreshGate)
      const taken = yield* Fiber.join(waiting)
      // Not the Session past its time, but the one prepared in its place,
      // closed too once the Search that waited gave it back unkept.
      assert.strictEqual(taken.session, 2)
      yield* settle
      assert.deepStrictEqual(lent.closed, [1, 2])
    }))

  it.effect("closes a Session whose readying stalls past its time, and prepares none until a Search asks", () =>
    Effect.gen(function*() {
      const refreshGate = Latch.makeUnsafe(true)
      const { lent, take } = yield* keeper({ refreshGate })
      yield* searchWith(take, { keep: true })
      yield* TestClock.adjust(SearchSessions.keptForMs - 10)
      yield* Latch.close(refreshGate)
      // Its readying never ends.
      yield* searchWith(take, { keep: true })
      yield* TestClock.adjust("10 millis")
      yield* settle
      assert.deepStrictEqual(lent.closed, [1])
      assert.strictEqual(lent.prepared.length, 1)
      // The next Search takes a new one, which nothing readies.
      assert.strictEqual((yield* searchWith(take, { keep: false })).session, 2)
    }))

  it.effect("gives a Search waiting on a readying that stalls past its Session's time a new Session within its wait", () =>
    Effect.gen(function*() {
      const refreshGate = Latch.makeUnsafe(true)
      const { lent, take } = yield* keeper({ refreshGate })
      yield* searchWith(take, { keep: true })
      yield* TestClock.adjust(SearchSessions.keptForMs - 10)
      yield* Latch.close(refreshGate)
      yield* searchWith(take, { keep: true })
      const waiting = yield* Effect.scoped(take("bing", undefined, 1_000)).pipe(Effect.forkChild)
      yield* TestClock.adjust("10 millis")
      yield* settle
      const taken = yield* Fiber.join(waiting)
      assert.deepStrictEqual([taken.session, taken.first], [2, true])
      // The new one closed too, once the Search that waited gave it back unkept.
      assert.deepStrictEqual(lent.closed, [1, 2])
    }))

  it.effect("wakes a Search waiting on a readying its Session's time stops at once, though the browser is slow to close that Session, and keeps the readying out of its place", () =>
    Effect.gen(function*() {
      const refreshGate = Latch.makeUnsafe(true)
      const { lent, take } = yield* keeper({ refreshGate, closeMs: 5_000 })
      yield* searchWith(take, { keep: true })
      yield* TestClock.adjust(SearchSessions.keptForMs - 10)
      yield* Latch.close(refreshGate)
      // Kept just before its time ends; its readying never ends.
      yield* searchWith(take, { keep: true })
      // Two Searches, one after the other, each waiting at most a second, while Session 1 takes 5 seconds to close.
      for (const expected of [2, 3]) {
        const waiting = yield* Effect.scoped(take("bing", undefined, 1_000)).pipe(Effect.result, Effect.forkChild)
        yield* TestClock.adjust("1 second")
        const ended = yield* Fiber.await(waiting)
        assert.isTrue(Exit.isSuccess(ended) && Result.isSuccess(ended.value), String(expected))
        if (Exit.isSuccess(ended) && Result.isSuccess(ended.value)) {
          assert.deepStrictEqual([ended.value.success.session, ended.value.success.first], [expected, true])
        }
      }
      yield* TestClock.adjust("5 seconds")
      assert.include(lent.closed, 1)
    }))

  it.effect("stops a first preparation that stalls past its Session's time, and gives the next Search a new one", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper({ stallsFirst: true })
      const first = yield* Effect.scoped(take("bing", undefined, 1_000)).pipe(Effect.result, Effect.forkChild)
      yield* TestClock.adjust("1 second")
      const firstEnded = yield* Fiber.await(first)
      assert.isTrue(Exit.isSuccess(firstEnded) && Result.isFailure(firstEnded.value))
      // Left to the next Search, it stalls until its Session's time ends, which stops it.
      assert.strictEqual(lent.stalledStopped, 0)
      yield* TestClock.adjust(SearchSessions.keptForMs)
      yield* settle
      assert.strictEqual(lent.stalledStopped, 1)
      const next = yield* Effect.scoped(take("bing", undefined, 1_000)).pipe(Effect.result, Effect.forkChild)
      yield* TestClock.adjust("1 second")
      const nextEnded = yield* Fiber.await(next)
      assert.isTrue(Exit.isSuccess(nextEnded) && Result.isSuccess(nextEnded.value))
      if (Exit.isSuccess(nextEnded) && Result.isSuccess(nextEnded.value)) {
        assert.deepStrictEqual([nextEnded.value.success.session, nextEnded.value.success.first], [1, true])
      }
    }))

  it.effect("gives a Session a Search never used back as it was: not readied, not counted, and still first for the next", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      // More Searches than a Session serves, none of which used it.
      for (let search = 0; search <= SearchSessions.searchesPerSession; search++) {
        const taken = yield* searchWith(take, { keep: "unused" })
        assert.deepStrictEqual([taken.session, taken.first], [1, true])
      }
      assert.deepStrictEqual(lent.prepared.map((each) => each.id), [1])
      assert.deepStrictEqual(lent.refreshed, [])
      assert.deepStrictEqual(lent.closed, [])
      // The first Search that uses it is its first, and it is kept as before.
      const used = yield* searchWith(take, { keep: true })
      assert.deepStrictEqual([used.session, used.first], [1, true])
      assert.deepStrictEqual(lent.refreshed, [1])
      assert.isFalse((yield* searchWith(take, { keep: true })).first)
    }))

  it.effect("closes a Session given back unused once its time ended, and prepares none until a Search asks", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true })
      yield* Effect.scoped(Effect.gen(function*() {
        const taken = yield* take("bing", undefined, 5_000)
        yield* TestClock.adjust(SearchSessions.keptForMs)
        yield* taken.unused
      }))
      yield* settle
      assert.deepStrictEqual(lent.closed, [1])
      assert.strictEqual(lent.prepared.length, 1)
    }))

  it.effect("gives back a waiting Session a Search took, though the Search is stopped as it takes it", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true })
      // The Search is stopped at its first reading of the clock once it has
      // claimed the Session, which then is no longer in its backend's place.
      const base = yield* Clock.Clock
      let readings = 0
      const stopping = withMonotonicTime(base, () => {
        readings++
        if (readings === 2) Fiber.getCurrent()?.interruptUnsafe()
        return base.monotonicTimeNanosUnsafe()
      })
      const stopped = yield* Effect.scoped(take("bing", undefined, 5_000)).pipe(
        Effect.provideService(Clock.Clock, stopping),
        Effect.forkChild
      )
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(stopped)))
      yield* settle
      // Given back as a Session no Search kept: closed, and the next prepared.
      assert.deepStrictEqual(lent.closed, [1])
      assert.deepStrictEqual(lent.prepared.map((each) => each.id), [1, 2])
    }))

  it.effect("leaves the Session a Search stopped waiting for to the next Search", () =>
    Effect.gen(function*() {
      const gate = Latch.makeUnsafe(false)
      const { lent, take } = yield* keeper({ gate })
      const waiting = yield* Effect.scoped(take("bing", undefined, 5_000)).pipe(Effect.forkChild)
      yield* settle
      yield* Fiber.interrupt(waiting)
      yield* Latch.open(gate)
      yield* settle
      assert.strictEqual((yield* searchWith(take, { keep: true })).session, 1)
      assert.strictEqual(lent.prepared.length, 1)
      assert.deepStrictEqual(lent.closed, [])
    }))

  it.effect("closes every Session it holds as its scope closes", () =>
    Effect.gen(function*() {
      const scope = yield* Scope.make()
      const { lent, take } = yield* keeper().pipe(Scope.provide(scope))
      yield* searchWith(take, { keep: true }, "bing")
      yield* searchWith(take, { keep: true }, "duckduckgo")
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(lent.closed.toSorted((a, b) => a - b), [1, 2])
    }))
})
