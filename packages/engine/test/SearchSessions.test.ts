// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Effect, Exit, Fiber, Latch, Option, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import { CountryCode } from "xrio-contract"
import * as SearchSessions from "../src/SearchSessions.ts"
import { withMonotonicTime } from "./WallClock.ts"

// The keeper of Search's Sessions, on a stand-in lender whose Sessions are
// numbers: when it prepares, readies, lends, keeps and renews them. The path
// through the Session Pool and a browser is in `Searcher.integration.test.ts`.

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
 * preparation never ends when `stallsFirst` is set; `keepable` says which
 * Sessions may be kept, every one unless given; and `once` runs as a
 * preparation has its Session, before it hands it over. It records what it
 * did.
 */
const keeper = Effect.fn("test.keeper")(function*(
  options: {
    gate?: Latch.Latch
    refreshGate?: Latch.Latch
    failing?: { on: boolean }
    stallsFirst?: boolean
    keepable?: (id: number) => boolean
    once?: () => void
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
          Effect.sync(() => {
            lent.closed.push(id)
          })
        )
        options.once?.()
        return id
      }),
    refresh: (id) =>
      Effect.andThen(
        options.refreshGate === undefined ? Effect.void : options.refreshGate.await,
        Effect.sync(() => {
          lent.refreshed.push(id)
        })
      ),
    keepable: (id) => options.keepable?.(id) ?? true
  }
  const made = yield* SearchSessions.make(lender)
  return { lent, take: made.take }
})

/** Lets the keeper's own fibers run, as its preparations and closes do once a Search is done. */
const settle = TestClock.adjust("1 millis")

/**
 * One Search on `backend` from `country` that takes its Session, when one is
 * ready, keeps it, gives it back unused, or neither, and gives it back: its
 * Session, or none.
 */
const searchWith = (
  take: SearchSessions.Take<number>,
  options: { readonly keep: boolean | "unused"; readonly country?: CountryCode },
  backend: "bing" | "duckduckgo" = "bing"
) =>
  Effect.scoped(Effect.gen(function*() {
    const found = yield* take(backend, options.country)
    if (Option.isSome(found)) {
      if (options.keep === "unused") yield* found.value.unused
      else if (options.keep) yield* found.value.keep
    }
    return Option.getOrUndefined(found)
  })).pipe(Effect.tap(() => settle))

/** The Session a Search took, by its number, and whether it was its first, or none. */
const tookOf = (taken: SearchSessions.Taken<number> | undefined) =>
  taken === undefined ? "none" : [taken.session, taken.first]

describe("SearchSessions", () => {
  it.effect("takes none for the first Search, preparing one ahead, which the next takes, and readies the same one after a Search keeps it", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      assert.strictEqual(tookOf(yield* searchWith(take, { keep: true })), "none")
      assert.deepStrictEqual(lent.prepared, [{ id: 1, country: undefined }])
      assert.deepStrictEqual(tookOf(yield* searchWith(take, { keep: true })), [1, true])
      assert.deepStrictEqual(tookOf(yield* searchWith(take, { keep: true })), [1, false])
      assert.deepStrictEqual(lent.prepared.map((each) => each.id), [1])
      // Readied after each Search that kept it, before the next took it.
      assert.deepStrictEqual(lent.refreshed, [1, 1])
      assert.deepStrictEqual(lent.closed, [])
    }))

  it.effect("renews a Session a Search does not keep: it is closed, and the next is prepared at once", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true })
      yield* searchWith(take, { keep: false })
      assert.deepStrictEqual(lent.closed, [1])
      // Prepared ahead, before any Search asks for it.
      assert.deepStrictEqual(lent.prepared.map((each) => each.id), [1, 2])
      assert.deepStrictEqual(tookOf(yield* searchWith(take, { keep: true })), [2, true])
    }))

  it.effect("renews a Session once it has served its Searches", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true })
      for (let search = 1; search <= SearchSessions.searchesPerSession; search++) {
        assert.strictEqual((yield* searchWith(take, { keep: true }))?.session, 1)
      }
      assert.deepStrictEqual(lent.closed, [1])
      assert.strictEqual((yield* searchWith(take, { keep: true }))?.session, 2)
    }))

  it.effect("renews after each Search a Session that may not be kept, as one of a browser other than Xrio Browser, though the Search keeps it", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper({ keepable: () => false })
      yield* searchWith(take, { keep: true })
      assert.deepStrictEqual(tookOf(yield* searchWith(take, { keep: true })), [1, true])
      assert.deepStrictEqual(tookOf(yield* searchWith(take, { keep: true })), [2, true])
      // Lent once each, never readied for another Search.
      assert.deepStrictEqual(lent.closed, [1, 2])
      assert.deepStrictEqual(lent.refreshed, [])
    }))

  it.effect("closes a Session whose time ends while it waits, and prepares none until a Search asks", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true })
      yield* TestClock.adjust(SearchSessions.keptForMs)
      assert.deepStrictEqual(lent.closed, [1])
      assert.strictEqual(lent.prepared.length, 1)
      // The Search that asks takes none, and has one prepared for the next.
      assert.strictEqual(tookOf(yield* searchWith(take, { keep: true })), "none")
      assert.strictEqual((yield* searchWith(take, { keep: true }))?.session, 2)
    }))

  it.effect("renews a Session whose time ends while a Search uses it, once that Search is done", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true })
      yield* Effect.scoped(Effect.gen(function*() {
        const taken = yield* take("bing", undefined)
        yield* TestClock.adjust(SearchSessions.keptForMs)
        // In use, it is not closed under its Search.
        assert.deepStrictEqual(lent.closed, [])
        if (Option.isSome(taken)) yield* taken.value.keep
      }))
      yield* settle
      assert.deepStrictEqual(lent.closed, [1])
      assert.deepStrictEqual(lent.prepared.map((each) => each.id), [1, 2])
    }))

  it.effect("closes the Session waiting for another country, and prepares one for the country asked, which that Search does not wait for", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true, country: france })
      yield* searchWith(take, { keep: true, country: france })
      assert.strictEqual(tookOf(yield* searchWith(take, { keep: true, country: germany })), "none")
      assert.deepStrictEqual(lent.prepared, [{ id: 1, country: france }, { id: 2, country: germany }])
      assert.deepStrictEqual(lent.closed, [1])
      assert.strictEqual((yield* searchWith(take, { keep: true, country: germany }))?.session, 2)
    }))

  it.effect("keeps a Session for each backend apart", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true }, "bing")
      yield* searchWith(take, { keep: true }, "duckduckgo")
      assert.strictEqual((yield* searchWith(take, { keep: true }, "bing"))?.session, 1)
      assert.strictEqual((yield* searchWith(take, { keep: true }, "duckduckgo"))?.session, 2)
      assert.strictEqual(lent.prepared.length, 2)
    }))

  it.effect("gives a second Search at once no Session while the first holds it, and prepares no other", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true })
      yield* Effect.scoped(Effect.gen(function*() {
        const one = yield* take("bing", undefined)
        assert.deepStrictEqual(tookOf(Option.getOrUndefined(one)), [1, true])
        assert.strictEqual(tookOf(yield* searchWith(take, { keep: true })), "none")
        if (Option.isSome(one)) yield* one.value.keep
      }))
      yield* settle
      assert.deepStrictEqual(lent.prepared.map((each) => each.id), [1])
      assert.deepStrictEqual(lent.closed, [])
      assert.deepStrictEqual(tookOf(yield* searchWith(take, { keep: true })), [1, false])
    }))

  it.effect("gives a Search no Session while one is still being prepared, without waiting, and the next Search takes it once ready", () =>
    Effect.gen(function*() {
      const gate = Latch.makeUnsafe(false)
      const { lent, take } = yield* keeper({ gate })
      assert.strictEqual(tookOf(yield* searchWith(take, { keep: true })), "none")
      // Still being prepared: none, at once, and no other prepared.
      assert.strictEqual(tookOf(yield* searchWith(take, { keep: true })), "none")
      yield* Latch.open(gate)
      yield* settle
      assert.deepStrictEqual(tookOf(yield* searchWith(take, { keep: true })), [1, true])
      assert.strictEqual(lent.prepared.length, 1)
    }))

  it.effect("prepares again for the Search after one whose Session could not be prepared", () =>
    Effect.gen(function*() {
      const failing = { on: true }
      const { lent, take } = yield* keeper({ failing })
      yield* searchWith(take, { keep: true })
      failing.on = false
      assert.strictEqual(tookOf(yield* searchWith(take, { keep: true })), "none")
      assert.strictEqual((yield* searchWith(take, { keep: true }))?.session, 1)
      assert.strictEqual(lent.prepared.length, 1)
    }))

  it.effect("closes a Session whose readying stalls past its time, and prepares none until a Search asks", () =>
    Effect.gen(function*() {
      const refreshGate = Latch.makeUnsafe(true)
      const { lent, take } = yield* keeper({ refreshGate })
      yield* searchWith(take, { keep: true })
      yield* TestClock.adjust(SearchSessions.keptForMs - 10)
      yield* Latch.close(refreshGate)
      // Kept just before its time ends; its readying never ends.
      yield* searchWith(take, { keep: true })
      assert.strictEqual(tookOf(yield* searchWith(take, { keep: true })), "none")
      yield* TestClock.adjust("10 millis")
      yield* settle
      assert.deepStrictEqual(lent.closed, [1])
      assert.strictEqual(lent.prepared.length, 1)
      // The next Search has a new one prepared, which the one after takes.
      yield* Latch.open(refreshGate)
      assert.strictEqual(tookOf(yield* searchWith(take, { keep: false })), "none")
      assert.strictEqual((yield* searchWith(take, { keep: false }))?.session, 2)
    }))

  it.effect("stops a first preparation that stalls past its Session's time, and prepares another for the Search after", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper({ stallsFirst: true })
      yield* searchWith(take, { keep: true })
      assert.strictEqual(tookOf(yield* searchWith(take, { keep: true })), "none")
      assert.strictEqual(lent.stalledStopped, 0)
      yield* TestClock.adjust(SearchSessions.keptForMs)
      yield* settle
      assert.strictEqual(lent.stalledStopped, 1)
      assert.strictEqual(tookOf(yield* searchWith(take, { keep: true })), "none")
      assert.deepStrictEqual(tookOf(yield* searchWith(take, { keep: true })), [1, true])
    }))

  it.effect("closes a Session its time stops once it is prepared and before the keeper holds it", () =>
    Effect.gen(function*() {
      // The Search's clock: once the stand-in has its Session, the next reading, the keeper's as it sets the
      // Session's own timer, stops the preparation there, as its time's end can.
      const base = yield* Clock.Clock
      let stopping = false
      const clock = withMonotonicTime(base, () => {
        if (stopping) {
          stopping = false
          Fiber.getCurrent()?.interruptUnsafe()
        }
        return base.monotonicTimeNanosUnsafe()
      })
      const { lent, take } = yield* keeper({
        once: () => {
          stopping = true
        }
      })
      // The first Search, which takes none and starts the preparation, in that clock.
      yield* Effect.scoped(take("bing", undefined)).pipe(Effect.provideService(Clock.Clock, clock))
      yield* settle
      assert.deepStrictEqual(lent.prepared.map((each) => each.id), [1])
      assert.deepStrictEqual(lent.closed, [1])
    }))

  it.effect("gives a Session a Search never used back as it was: not readied, not counted, and still first for the next", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true })
      // More Searches than a Session serves, none of which used it.
      for (let search = 0; search <= SearchSessions.searchesPerSession; search++) {
        assert.deepStrictEqual(tookOf(yield* searchWith(take, { keep: "unused" })), [1, true])
      }
      assert.deepStrictEqual(lent.prepared.map((each) => each.id), [1])
      assert.deepStrictEqual(lent.refreshed, [])
      assert.deepStrictEqual(lent.closed, [])
      // The first Search that uses it is its first, and it is kept as before.
      assert.deepStrictEqual(tookOf(yield* searchWith(take, { keep: true })), [1, true])
      assert.deepStrictEqual(lent.refreshed, [1])
      assert.isFalse((yield* searchWith(take, { keep: true }))?.first)
    }))

  it.effect("closes a Session given back unused once its time ended, and prepares none until a Search asks", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true })
      yield* Effect.scoped(Effect.gen(function*() {
        const taken = yield* take("bing", undefined)
        yield* TestClock.adjust(SearchSessions.keptForMs)
        if (Option.isSome(taken)) yield* taken.value.unused
      }))
      yield* settle
      assert.deepStrictEqual(lent.closed, [1])
      assert.strictEqual(lent.prepared.length, 1)
    }))

  it.effect("gives back a waiting Session a Search took, though the Search is stopped as it takes it", () =>
    Effect.gen(function*() {
      const { lent, take } = yield* keeper()
      yield* searchWith(take, { keep: true })
      // The Search is stopped at its first reading of the clock, as it takes
      // the Session, which then is no longer in its backend's place.
      const base = yield* Clock.Clock
      let readings = 0
      const stopping = withMonotonicTime(base, () => {
        readings++
        if (readings === 1) Fiber.getCurrent()?.interruptUnsafe()
        return base.monotonicTimeNanosUnsafe()
      })
      const stopped = yield* Effect.scoped(take("bing", undefined)).pipe(
        Effect.provideService(Clock.Clock, stopping),
        Effect.forkChild
      )
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(stopped)))
      yield* settle
      // Given back as a Session no Search kept: closed, and the next prepared.
      assert.deepStrictEqual(lent.closed, [1])
      assert.deepStrictEqual(lent.prepared.map((each) => each.id), [1, 2])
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
