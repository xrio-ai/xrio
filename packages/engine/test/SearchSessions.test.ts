// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Effect, Exit, Fiber, Latch, Option, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import { CountryCode } from "xrio-contract"
import * as SearchSessions from "../src/SearchSessions.ts"
import { withMonotonicTime } from "./WallClock.ts"

// The keeper of Search's Sessions, on a stand-in lender whose Sessions are
// numbers: when a Search makes, readies, keeps and renews them. The path
// through the Session Pool and a browser is in `Searcher.integration.test.ts`.

const france = Schema.decodeSync(CountryCode)("FR")
const germany = Schema.decodeSync(CountryCode)("DE")

/**
 * What the stand-in lender did: each Session it prepared, with its country,
 * readied and closed, how many preparations that never end were stopped, and
 * what each Search's `count` was given.
 */
interface Lent {
  readonly prepared: Array<{ readonly id: number; readonly country: string | undefined }>
  readonly refreshed: Array<number>
  readonly closed: Array<number>
  readonly counted: Array<string>
  stopped: number
}

/** What a Search's `count` is given in these tests: a line naming the use, kept in `Lent.counted`. */
type Count = (line: string) => void

/**
 * A keeper on a stand-in lender whose Sessions are numbered from 1 as it
 * prepares them, each preparation waiting for `gate` and each readying for
 * `refreshGate` when given, or failing while `failing` is set; a preparation
 * or readying that waits is counted as stopped when it is; `keepable` says
 * which Sessions may be kept, every one unless given. It records what it
 * did.
 */
const keeper = Effect.fn("test.keeper")(function*(
  options: {
    gate?: Latch.Latch
    refreshGate?: Latch.Latch
    failing?: { on: boolean }
    keepable?: (id: number) => boolean
  } = {}
) {
  const lent: Lent = { prepared: [], refreshed: [], closed: [], counted: [], stopped: 0 }
  const stoppable = <A>(effect: Effect.Effect<A>) =>
    effect.pipe(Effect.onInterrupt(() =>
      Effect.sync(() => {
        lent.stopped++
      })
    ))
  const lender: SearchSessions.Lender<number, string, Count> = {
    prepare: (country, _backend, count) =>
      Effect.gen(function*() {
        if (options.gate !== undefined) yield* stoppable(options.gate.await)
        if (options.failing?.on === true) return yield* Effect.fail("the browser did not start")
        const id = lent.prepared.length + 1
        lent.prepared.push({ id, country })
        count(`prepared ${id}`)
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            lent.closed.push(id)
          })
        )
        return id
      }),
    refresh: (id, _backend, count) =>
      Effect.gen(function*() {
        if (options.refreshGate !== undefined) yield* stoppable(options.refreshGate.await)
        lent.refreshed.push(id)
        count(`readied ${id}`)
      }),
    keepable: (id) => options.keepable?.(id) ?? true
  }
  const made = yield* SearchSessions.make(lender)
  return { lent, take: made.take, count: (line: string) => lent.counted.push(line) }
})

/** Lets the keeper's own fibers run, as its closes do once a Search is done. */
const settle = TestClock.adjust("1 millis")

/**
 * One Search on `backend` from `country` that takes its Session, readies it
 * unless `ready` is false, and keeps it, gives it back unused, or neither,
 * and gives it back: the Session it used, "none" when none was lent, or
 * "not readied".
 */
const searchWith = (
  kept: { readonly take: SearchSessions.Take<number, string, Count>; readonly count: Count },
  options: { readonly keep: boolean | "unused"; readonly country?: CountryCode; readonly ready?: boolean },
  backend: "bing" | "duckduckgo" = "bing"
) =>
  Effect.scoped(Effect.gen(function*() {
    const found = yield* kept.take(backend, options.country)
    if (Option.isNone(found)) return "none" as const
    const session = options.ready === false ? "not readied" as const : yield* found.value.ready(kept.count)
    if (options.keep === "unused") yield* found.value.unused
    else if (options.keep) yield* found.value.keep
    return session
  })).pipe(Effect.tap(() => settle))

describe("SearchSessions", () => {
  it.effect("has the first Search make its Session in its own path, keeps it, and clears it for each Search after", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      const { lent } = kept
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
      assert.deepStrictEqual(lent.prepared, [{ id: 1, country: undefined }])
      // Readied by each Search that took it after the one that made it, before it used it.
      assert.deepStrictEqual(lent.refreshed, [1, 1])
      assert.deepStrictEqual(lent.counted, ["prepared 1", "readied 1", "readied 1"])
      assert.deepStrictEqual(lent.closed, [])
    }))

  it.effect("prepares nothing but in a Search's own path: none ahead, and none after a Search", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(kept.lent.prepared, [])
      yield* searchWith(kept, { keep: false })
      yield* TestClock.adjust("1 minute")
      // Closed after the Search that did not keep it, and nothing prepared in its place.
      assert.deepStrictEqual(kept.lent.closed, [1])
      assert.deepStrictEqual(kept.lent.prepared.map((each) => each.id), [1])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
    }))

  it.effect("closes a Session once it has served its Searches, and the next Search makes another", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      for (let search = 1; search <= SearchSessions.searchesPerSession; search++) {
        assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
      }
      assert.deepStrictEqual(kept.lent.closed, [1])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
    }))

  it.effect("closes after its Search a Session that may not be kept, as one of a browser other than Xrio Browser, though the Search keeps it", () =>
    Effect.gen(function*() {
      const kept = yield* keeper({ keepable: () => false })
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
      assert.deepStrictEqual(kept.lent.closed, [1, 2])
      assert.deepStrictEqual(kept.lent.refreshed, [])
    }))

  it.effect("closes a Session whose time ends while it waits, and the next Search makes another", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: true })
      yield* TestClock.adjust(SearchSessions.keptForMs)
      assert.deepStrictEqual(kept.lent.closed, [1])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
    }))

  it.effect("closes a Session whose time ends while a Search uses it, once that Search is done", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: true })
      yield* Effect.scoped(Effect.gen(function*() {
        const taken = yield* kept.take("bing", undefined)
        if (Option.isSome(taken)) yield* taken.value.ready(kept.count)
        yield* TestClock.adjust(SearchSessions.keptForMs)
        // In use, it is not closed under its Search.
        assert.deepStrictEqual(kept.lent.closed, [])
        if (Option.isSome(taken)) yield* taken.value.keep
      }))
      yield* settle
      assert.deepStrictEqual(kept.lent.closed, [1])
      assert.deepStrictEqual(kept.lent.prepared.map((each) => each.id), [1])
    }))

  it.effect("closes the Session it holds for another country, and the Search for this one makes its own", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: true, country: france })
      assert.strictEqual(yield* searchWith(kept, { keep: true, country: germany }), 2)
      assert.deepStrictEqual(kept.lent.prepared, [{ id: 1, country: france }, { id: 2, country: germany }])
      assert.deepStrictEqual(kept.lent.closed, [1])
    }))

  it.effect("keeps a Session for each backend apart", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: true }, "bing")
      yield* searchWith(kept, { keep: true }, "duckduckgo")
      assert.strictEqual(yield* searchWith(kept, { keep: true }, "bing"), 1)
      assert.strictEqual(yield* searchWith(kept, { keep: true }, "duckduckgo"), 2)
      assert.strictEqual(kept.lent.prepared.length, 2)
    }))

  it.effect("lends a second Search at once no Session while the first holds it, and makes no other", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: true })
      yield* Effect.scoped(Effect.gen(function*() {
        const one = yield* kept.take("bing", undefined)
        assert.strictEqual(yield* searchWith(kept, { keep: true }), "none")
        if (Option.isSome(one)) {
          assert.strictEqual(yield* one.value.ready(kept.count), 1)
          yield* one.value.keep
        }
      }))
      yield* settle
      assert.deepStrictEqual(kept.lent.prepared.map((each) => each.id), [1])
      assert.deepStrictEqual(kept.lent.closed, [])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
    }))

  it.effect("lends no Session to a second Search while the first is still making it, and keeps the one made", () =>
    Effect.gen(function*() {
      const gate = Latch.makeUnsafe(false)
      const kept = yield* keeper({ gate })
      const first = yield* searchWith(kept, { keep: true }).pipe(Effect.forkChild)
      yield* settle
      assert.strictEqual(yield* searchWith(kept, { keep: true }), "none")
      yield* Latch.open(gate)
      assert.strictEqual(yield* Fiber.join(first), 1)
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
      assert.strictEqual(kept.lent.prepared.length, 1)
    }))

  it.effect("gives back as it was a held Session a Search never readied, and makes nothing for one that holds none", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      assert.strictEqual(yield* searchWith(kept, { keep: true, ready: false }), "not readied")
      assert.deepStrictEqual(kept.lent.prepared, [])
      yield* searchWith(kept, { keep: true })
      assert.strictEqual(yield* searchWith(kept, { keep: false, ready: false }), "not readied")
      assert.deepStrictEqual(kept.lent.refreshed, [])
      assert.deepStrictEqual(kept.lent.closed, [])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
    }))

  it.effect("keeps a Session a Search readied but never used, without counting it among the Searches it serves", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: true })
      // More Searches than a Session serves, none of which used it.
      for (let search = 0; search <= SearchSessions.searchesPerSession; search++) {
        assert.strictEqual(yield* searchWith(kept, { keep: "unused" }), 1)
      }
      assert.deepStrictEqual(kept.lent.closed, [])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
    }))

  it.effect("closes a Session a Search readied but never used once its time ended", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: true })
      yield* Effect.scoped(Effect.gen(function*() {
        const taken = yield* kept.take("bing", undefined)
        if (Option.isSome(taken)) yield* taken.value.ready(kept.count)
        yield* TestClock.adjust(SearchSessions.keptForMs)
        if (Option.isSome(taken)) yield* taken.value.unused
      }))
      yield* settle
      assert.deepStrictEqual(kept.lent.closed, [1])
    }))

  it.effect("fails a Search whose Session cannot be made, and the next Search makes it", () =>
    Effect.gen(function*() {
      const failing = { on: true }
      const kept = yield* keeper({ failing })
      const failed = yield* Effect.result(searchWith(kept, { keep: true }))
      assert.deepStrictEqual(failed._tag, "Failure")
      failing.on = false
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
    }))

  it.effect("stops the making of a Session its Search stops waiting for, and the next Search makes another", () =>
    Effect.gen(function*() {
      const gate = Latch.makeUnsafe(false)
      const kept = yield* keeper({ gate })
      const waiting = yield* searchWith(kept, { keep: true }).pipe(Effect.forkChild)
      yield* settle
      yield* Fiber.interrupt(waiting)
      yield* settle
      assert.strictEqual(kept.lent.stopped, 1)
      assert.deepStrictEqual(kept.lent.prepared, [])
      yield* Latch.open(gate)
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
    }))

  it.effect("closes a held Session whose readying its Search stops waiting for, and the next Search makes another", () =>
    Effect.gen(function*() {
      const refreshGate = Latch.makeUnsafe(true)
      const kept = yield* keeper({ refreshGate })
      yield* searchWith(kept, { keep: true })
      yield* Latch.close(refreshGate)
      const waiting = yield* searchWith(kept, { keep: true }).pipe(Effect.forkChild)
      yield* settle
      yield* Fiber.interrupt(waiting)
      yield* settle
      assert.strictEqual(kept.lent.stopped, 1)
      assert.deepStrictEqual(kept.lent.closed, [1])
      yield* Latch.open(refreshGate)
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
    }))

  it.effect("closes a Session made after its Search gave it back, and the next Search makes another", () =>
    Effect.gen(function*() {
      const gate = Latch.makeUnsafe(false)
      const kept = yield* keeper({ gate })
      // The Search asks for its Session, then is done before it comes, without waiting for it.
      yield* Effect.scoped(Effect.gen(function*() {
        const taken = yield* kept.take("bing", undefined)
        if (Option.isSome(taken)) yield* Effect.forkDetach(taken.value.ready(kept.count))
        yield* settle
      }))
      yield* settle
      // Its making was stopped, so that what it makes is closed.
      assert.strictEqual(kept.lent.stopped, 1)
      yield* Latch.open(gate)
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
      assert.deepStrictEqual(kept.lent.closed, [])
    }))

  it.effect("closes a Session its making is stopped on once it is prepared, before the keeper holds it", () =>
    Effect.gen(function*() {
      // The keeper's first reading of the clock once the stand-in has its Session, as it sets that Session's own
      // timer, stops the making there.
      const base = yield* Clock.Clock
      let readings = 0
      const kept = yield* keeper()
      const clock = withMonotonicTime(base, () => {
        if (kept.lent.prepared.length > 0 && readings++ === 0) Fiber.getCurrent()?.interruptUnsafe()
        return base.monotonicTimeNanosUnsafe()
      })
      const stopped = yield* Effect.result(
        searchWith(kept, { keep: true }).pipe(
          Effect.provideService(Clock.Clock, clock),
          Effect.catchCause(() => Effect.fail("stopped"))
        )
      )
      assert.strictEqual(stopped._tag, "Failure")
      yield* settle
      assert.deepStrictEqual(kept.lent.prepared.map((each) => each.id), [1])
      assert.deepStrictEqual(kept.lent.closed, [1])
    }))

  it.effect("gives back a held Session a Search took, though the Search is stopped as it takes it", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: true })
      // The Search is stopped at its first reading of the clock, as it takes the Session.
      const base = yield* Clock.Clock
      let readings = 0
      const stopping = withMonotonicTime(base, () => {
        readings++
        if (readings === 1) Fiber.getCurrent()?.interruptUnsafe()
        return base.monotonicTimeNanosUnsafe()
      })
      const stopped = yield* Effect.scoped(kept.take("bing", undefined)).pipe(
        Effect.provideService(Clock.Clock, stopping),
        Effect.forkChild
      )
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(stopped)))
      yield* settle
      // Given back as it was: never readied, so held for the next Search.
      assert.deepStrictEqual(kept.lent.closed, [])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
    }))

  it.effect("closes every Session it holds as its scope closes", () =>
    Effect.gen(function*() {
      const scope = yield* Scope.make()
      const kept = yield* keeper().pipe(Scope.provide(scope))
      yield* searchWith(kept, { keep: true }, "bing")
      yield* searchWith(kept, { keep: true }, "duckduckgo")
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(kept.lent.closed.toSorted((a, b) => a - b), [1, 2])
    }))
})
