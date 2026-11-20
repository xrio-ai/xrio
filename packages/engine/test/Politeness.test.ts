// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Scheduler, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import * as Politeness from "../src/Politeness.ts"
import { Site } from "../src/Site.ts"

const shop = Site.make("shop.test")

const news = Site.make("news.test")

// Far past any test's end, for requests that may wait as long as they need.
const never = Number.MAX_SAFE_INTEGER

/** The politeness limits with `settings`, the defaults for the rest. */
const limits = (settings: Politeness.SiteLimitsSettings = {}) => Politeness.make(settings)

/** Start times from the first one's. */
const relative = (starts: ReadonlyArray<number>) => starts.map((start) => start - (starts[0] ?? 0))

/**
 * One of `site`'s requests: when its turn came, after which it stays in
 * flight for `loadMs` and the site answers with `answer`, if any.
 */
const request = (
  politeness: Politeness.Politeness["Service"],
  site: Site,
  options: { readonly loadMs?: number; readonly answer?: Politeness.Answer; readonly deadline?: number } = {}
) =>
  Effect.scoped(Effect.gen(function*() {
    const turn = yield* politeness.turn(site, options.deadline ?? never)
    yield* turn.start
    const startedAt = yield* Clock.currentTimeMillis
    if (options.loadMs !== undefined) yield* Effect.sleep(Duration.millis(options.loadMs))
    if (options.answer !== undefined) yield* turn.answered(options.answer)
    return startedAt
  }))

const responded = (status: number, retryAfter?: string): Politeness.Answer => ({
  _tag: "Responded",
  status,
  retryAfter
})

/** When each of `count` requests made one after another started, each answered with `answer(index)`. */
const inTurn = (
  politeness: Politeness.Politeness["Service"],
  count: number,
  answer: (index: number) => Politeness.Answer
) =>
  Effect.gen(function*() {
    const fiber = yield* Effect.forkChild(Effect.forEach(
      Array.from({ length: count }, (_, index) => index),
      (index) => request(politeness, shop, { answer: answer(index) })
    ))
    yield* TestClock.adjust("2 days")
    return yield* Fiber.join(fiber)
  })

/**
 * `turnAfter` for `shop` with `deadline`, whose preparation records that it
 * ran: how it failed, and whether anything was prepared.
 */
const turnAfterFails = (politeness: Politeness.Politeness["Service"], deadline: number) =>
  Effect.gen(function*() {
    let prepared = false
    const error = yield* Effect.flip(
      Effect.scoped(Politeness.turnAfter(politeness, shop, deadline, Effect.sync(() => prepared = true)))
    )
    return { error, prepared }
  })

describe("Politeness", () => {
  it.effect("by default starts a Site's requests a second apart, two at most in flight, and holds no other Site", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      let inFlight = 0
      let mostInFlight = 0
      // A page that loads for 3 seconds.
      const page = (site: Site) =>
        Effect.scoped(Effect.gen(function*() {
          yield* (yield* politeness.turn(site, never)).start
          const startedAt = yield* Clock.currentTimeMillis
          inFlight++
          mostInFlight = Math.max(mostInFlight, inFlight)
          yield* Effect.sleep("3 seconds")
          inFlight--
          return startedAt
        }))
      const shopPages = yield* Effect.forkChild(Effect.all(Array.from({ length: 5 }, () => page(shop)), {
        concurrency: "unbounded"
      }))
      const newsPage = yield* Effect.forkChild(Effect.scoped(Effect.gen(function*() {
        yield* (yield* politeness.turn(news, never)).start
        return yield* Clock.currentTimeMillis
      })))
      yield* TestClock.adjust("1 minute")
      // The third waits for the first to end, the fourth for the second, the fifth for the third.
      assert.deepStrictEqual(yield* Fiber.join(shopPages), [0, 1_000, 3_000, 4_000, 6_000])
      assert.strictEqual(mostInFlight, 2)
      assert.strictEqual(yield* Fiber.join(newsPage), 0)
    }))

  it.effect("takes its limits from the settings", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ maxInFlight: 3, intervalMs: 250 })
      const pages = yield* Effect.forkChild(Effect.all(
        Array.from({ length: 4 }, () => request(politeness, shop, { loadMs: 2_000 })),
        { concurrency: "unbounded" }
      ))
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* Fiber.join(pages), [0, 250, 500, 2_000])
    }))

  it.effect("holds a Site's next request until the time a 429 or a 503 asks for with Retry-After", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      const inSeconds = yield* inTurn(politeness, 2, () => responded(429, "30"))
      assert.deepStrictEqual(inSeconds, [0, 30_000])
      const now = yield* Clock.currentTimeMillis
      const at = new Date(Math.ceil((now + 90_000) / 1_000) * 1_000)
      const onDate = yield* inTurn(politeness, 2, () => responded(503, at.toUTCString()))
      assert.deepStrictEqual(onDate.map((start) => start - now), [0, at.getTime() - now])
    }))

  it.effect("honors a Retry-After of any length by default", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      assert.deepStrictEqual(yield* inTurn(politeness, 2, () => responded(429, "86400")), [0, 86_400_000])
    }))

  it.effect("holds a Site no later than the latest time a date can hold, and says so", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      yield* request(politeness, shop, { answer: responded(429, "9000000000000") })
      const error = yield* Effect.flip(request(politeness, shop, { deadline: 60_000 }))
      assert.strictEqual(error.reason, "its errors or its Retry-After hold it until +275760-09-13T00:00:00.000Z")
    }))

  it.effect("honors a Retry-After up to the longest the settings allow", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ maxRetryAfterMs: 120_000 })
      assert.deepStrictEqual(yield* inTurn(politeness, 2, () => responded(429, "86400")), [0, 120_000])
    }))

  it.effect("reads Retry-After only with a 429 or a 503", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      // A 302's asks how long to wait before following it; a 200's asks nothing.
      for (const status of [302, 200]) {
        const starts = yield* inTurn(politeness, 2, () => responded(status, "60"))
        assert.deepStrictEqual(relative(starts), [0, 1_000], String(status))
      }
    }))

  it.effect("backs off on errors in a row, doubling each hold up to the longest, until an answer that is no error", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ maxBackoffMs: 8_000 })
      const answers = [500, 503, 429, 502, 500, 500, 404, 500]
      const starts = yield* inTurn(
        politeness,
        answers.length + 1,
        (index) => responded(answers[index] ?? 200)
      )
      // Holds of 1, 2, 4 and 8 seconds, and no longer; after the 404, no
      // error, the next start waits a second, as any does, and so does the
      // one after the next 500, the first error in a new row.
      assert.deepStrictEqual(starts, [0, 1_000, 3_000, 7_000, 15_000, 23_000, 31_000, 32_000, 33_000])
    }))

  it.effect("holds a Site no longer with a backoff of 0 however many errors come in a row", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ intervalMs: 0, backoffMs: 0 })
      // No request waits, so the clock stays at 0.
      const starts = yield* Effect.forEach(
        Array.from({ length: 1_100 }),
        () => request(politeness, shop, { answer: responded(503) })
      )
      assert.deepStrictEqual(new Set(starts), new Set([0]))
      assert.strictEqual(yield* request(politeness, shop, { deadline: 1 }), 0)
    }))

  it.effect("counts every answer a turn is told, as when its page replaces itself", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ intervalMs: 0 })
      yield* Effect.scoped(Effect.gen(function*() {
        const turn = yield* politeness.turn(shop, never)
        yield* turn.start
        yield* turn.answered(responded(503, "1"))
        yield* turn.answered(responded(429, "30"))
      }))
      const next = yield* Effect.forkChild(request(politeness, shop))
      yield* TestClock.adjust("1 minute")
      assert.strictEqual(yield* Fiber.join(next), 30_000)
    }))

  it.effect("spaces the starts, not the places", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      const [first, second] = yield* Effect.all([politeness.turn(shop, never), politeness.turn(shop, never)])
      // The place taken second starts first; the other waits the interval from it.
      yield* second.start
      const firstStart = yield* Effect.forkChild(Effect.andThen(first.start, Clock.currentTimeMillis))
      yield* TestClock.adjust("1 minute")
      assert.strictEqual(yield* Fiber.join(firstStart), 1_000)
    }).pipe(Effect.scoped))

  it.effect("spaces two starts asked for at once, wherever the scheduler switches between them", () =>
    Effect.gen(function*() {
      // The scheduler lets another fiber run after a fiber's 2,048th
      // operation, set below so that a change of Effect's default cannot
      // move it out of the sweep. Two starts, each after the same number of
      // steps, for every number around it, so that the switch falls at each
      // point of the starts in turn; on code that checks and takes a start
      // in separate steps, both start at once at 2,031 steps.
      for (let steps = 1_950; steps < 2_100; steps++) {
        const politeness = yield* limits()
        const [first, second] = yield* Effect.all([politeness.turn(shop, never), politeness.turn(shop, never)])
        const startAfterSteps = (turn: Politeness.Turn) =>
          Effect.forEach(Array.from({ length: steps }), () => Effect.void, { discard: true }).pipe(
            Effect.andThen(turn.start),
            Effect.andThen(Clock.currentTimeMillis)
          )
        const now = yield* Clock.currentTimeMillis
        const starts = yield* Effect.forkChild(
          Effect.all([startAfterSteps(first), startAfterSteps(second)], { concurrency: "unbounded" }).pipe(
            Effect.provideService(Scheduler.MaxOpsBeforeYield, 2_048)
          )
        )
        yield* TestClock.adjust("1 minute")
        const [one, other] = yield* Fiber.join(starts)
        assert.strictEqual(Math.abs(one - other), 1_000, `after ${steps} steps, from ${now}`)
      }
    }).pipe(Effect.scoped))

  it.effect("holds a start for an error that came after its place was taken", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ intervalMs: 0 })
      const waiting = yield* politeness.turn(shop, never)
      yield* request(politeness, shop, { answer: responded(429, "30") })
      const started = yield* Effect.forkChild(Effect.andThen(waiting.start, Clock.currentTimeMillis))
      yield* TestClock.adjust("1 minute")
      assert.strictEqual(yield* Fiber.join(started), 30_000)
    }).pipe(Effect.scoped))

  it.effect("counts a request that got no answer as an error", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ intervalMs: 0 })
      const starts = yield* inTurn(politeness, 3, () => ({ _tag: "NoResponse" }))
      assert.deepStrictEqual(starts, [0, 1_000, 3_000])
    }))

  it.effect("forgets a Site's errors in a row once it has been quiet for the longest backoff", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ maxBackoffMs: 4_000 })
      yield* inTurn(politeness, 3, () => responded(500))
      yield* TestClock.adjust("2 minutes")
      const starts = yield* inTurn(politeness, 2, () => responded(500))
      assert.deepStrictEqual(relative(starts), [0, 1_000])
    }))

  it.effect("fails a request that no place in flight frees for by its deadline", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ maxInFlight: 1 })
      yield* Effect.forkChild(request(politeness, shop, { loadMs: 60_000 }))
      const held = yield* Effect.forkChild(Effect.flip(request(politeness, shop, { deadline: 5_000 })))
      yield* TestClock.adjust("5 seconds")
      const error = yield* Fiber.join(held)
      assert.deepStrictEqual([error._tag, error.site, error.reason], [
        "NoTurnInTime",
        "shop.test",
        "its request in flight did not end in time"
      ])
      // Its place freed, the Site goes on.
      const next = yield* Effect.forkChild(request(politeness, shop))
      yield* TestClock.adjust("1 minute")
      assert.strictEqual(yield* Fiber.join(next), 60_000)
    }))

  it.effect("fails at once a request whose Site is held past its deadline", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      yield* request(politeness, shop, { answer: responded(429, "600") })
      const error = yield* Effect.flip(request(politeness, shop, { deadline: 60_000 }))
      assert.deepStrictEqual([error._tag, error.reason, error.heldUntil], [
        "NoTurnInTime",
        "its errors or its Retry-After hold it until 1970-01-01T00:10:00.000Z",
        600_000
      ])
    }))

  it.effect("says until when a hold that came after its place was taken keeps a request from its start", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ intervalMs: 0 })
      const waiting = yield* politeness.turn(shop, 60_000)
      yield* request(politeness, shop, { answer: responded(503, "120") })
      const error = yield* Effect.flip(waiting.start)
      assert.strictEqual(error.heldUntil, 120_000)
    }).pipe(Effect.scoped))

  it.effect("starts no request at its deadline, and says when none was asked for in time", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      yield* request(politeness, shop)
      const atDeadline = yield* Effect.forkChild(Effect.flip(request(politeness, shop, { deadline: 1_000 })))
      yield* TestClock.adjust("1 second")
      assert.strictEqual((yield* Fiber.join(atDeadline)).reason, "its requests start 1000 ms apart")
      const late = yield* Effect.flip(request(politeness, news, { deadline: 1_000 }))
      assert.strictEqual(late.reason, "no time was left for the request")
    }))

  it.effect("tells a request that cannot have a turn before any wait for one", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      yield* politeness.checkHold(shop, 1)
      yield* request(politeness, shop, { answer: responded(503, "60") })
      yield* politeness.checkHold(shop, 60_001)
      const error = yield* Effect.flip(politeness.checkHold(shop, 60_000))
      assert.strictEqual(error.reason, "its errors or its Retry-After hold it until 1970-01-01T00:01:00.000Z")
    }))

  it.effect("fails as the Site's hold a request whose place did not come in time while a hold came", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ maxInFlight: 1, intervalMs: 0 })
      // A request that keeps the Site's one place, and is answered with a 429 at 10 seconds.
      const scope = yield* Scope.make()
      const inFlight = yield* politeness.turn(shop, never).pipe(Scope.provide(scope))
      yield* inFlight.start
      const waiting = yield* Effect.forkChild(Effect.flip(Effect.scoped(politeness.turn(shop, 30_000))))
      yield* TestClock.adjust("10 seconds")
      yield* inFlight.answered(responded(429, "60"))
      yield* TestClock.adjust("20 seconds")
      const error = yield* Fiber.join(waiting)
      assert.deepStrictEqual([error.reason, error.heldUntil], [
        "its errors or its Retry-After hold it until 1970-01-01T00:01:10.000Z",
        70_000
      ])
      yield* Scope.close(scope, Exit.void)
    }))

  it.effect("fails a request that the interval would start past its deadline", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ intervalMs: 10_000 })
      yield* request(politeness, shop)
      const error = yield* Effect.flip(request(politeness, shop, { deadline: 5_000 }))
      assert.deepStrictEqual([error._tag, error.reason], ["NoTurnInTime", "its requests start 10000 ms apart"])
      // No hold kept it from its turn.
      assert.isUndefined(error.heldUntil)
    }))

  it.effect("gives the Sites held now whose holds end within a wait, with when each ends", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      assert.deepStrictEqual(yield* politeness.holds(never), new Map())
      yield* request(politeness, shop, { answer: responded(429, "30") })
      yield* request(politeness, news, { answer: responded(429, "300") })
      assert.deepStrictEqual(yield* politeness.holds(never), new Map([[shop, 30_000], [news, 300_000]]))
      // A hold that ends just as the wait does is within it.
      assert.deepStrictEqual(yield* politeness.holds(30_000), new Map([[shop, 30_000]]))
      assert.deepStrictEqual(yield* politeness.holds(29_999), new Map())
      yield* TestClock.adjust("30 seconds")
      assert.deepStrictEqual(yield* politeness.holds(never), new Map([[news, 300_000]]))
    }))

  it.effect("keeps a turn taken after preparing until everything prepared is released", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ maxInFlight: 1, intervalMs: 0 })
      const released = yield* Deferred.make<void>()
      // A resource, such as a Session, whose release takes until `released`.
      const prepare = Effect.acquireRelease(Effect.void, () => Deferred.await(released))
      const scope = yield* Scope.make()
      yield* Politeness.turnAfter(politeness, shop, never, prepare).pipe(Scope.provide(scope))
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      const next = yield* Effect.forkChild(request(politeness, shop))
      yield* TestClock.adjust("1 minute")
      assert.isUndefined(next.pollUnsafe())
      yield* Deferred.succeed(released, undefined)
      yield* Fiber.join(closing)
      assert.strictEqual(yield* Fiber.join(next), 60_000)
    }))

  it.effect("fails a request whose Site is held past its deadline before preparing anything for it", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      yield* request(politeness, shop, { answer: responded(503, "60") })
      const { error, prepared } = yield* turnAfterFails(politeness, 60_000)
      assert.deepStrictEqual([error._tag, prepared], ["NoTurnInTime", false])
    }))

  it.effect("fails a request at its deadline before preparing anything for it", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      // As when closing an attempt used up the time left before the next.
      yield* TestClock.adjust("10 seconds")
      const { error, prepared } = yield* turnAfterFails(politeness, 10_000)
      assert.deepStrictEqual([error._tag, error.reason, prepared], [
        "NoTurnInTime",
        "no time was left for the request",
        false
      ])
    }))

  it.effect("fails a request at its deadline, whose Site is held past it, with the hold, before preparing anything", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      // Held from 0 for 60 seconds.
      yield* request(politeness, shop, { answer: responded(503, "60") })
      yield* TestClock.adjust("10 seconds")
      const { error, prepared } = yield* turnAfterFails(politeness, 10_000)
      // The hold's error, which names when it ends, so that a Batch hands
      // its page back rather than failing it.
      assert.deepStrictEqual([error._tag, error.heldUntil, prepared], ["NoTurnInTime", 60_000, false])
    }))

  it.effect("refuses settings it cannot use", () =>
    Effect.gen(function*() {
      for (const settings of [{ maxInFlight: 0 }, { intervalMs: -1 }, { backoffMs: 0.5 }]) {
        const error = yield* Effect.flip(Politeness.make(settings))
        assert.strictEqual(error._tag, "InvalidSiteLimits", JSON.stringify(settings))
      }
    }))
})

// Whole seconds from the epoch to the end of 2099.
const Seconds = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_102_444_800 }))
const year = 365 * 24 * 60 * 60
const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const twoDigits = (value: number) => String(value).padStart(2, "0")
const clock = (at: Date) =>
  `${twoDigits(at.getUTCHours())}:${twoDigits(at.getUTCMinutes())}:${twoDigits(at.getUTCSeconds())}`

/** A date as RFC 850 writes it, such as `Sunday, 06-Nov-94 08:49:37 GMT`. */
const rfc850 = (at: Date) =>
  `${weekdays[at.getUTCDay()]}, ${twoDigits(at.getUTCDate())}-${monthNames[at.getUTCMonth()]}-${
    twoDigits(at.getUTCFullYear() % 100)
  } ${clock(at)} GMT`

/** A date as C's asctime writes it, such as `Sun Nov  6 08:49:37 1994`. */
const asctime = (at: Date) =>
  `${weekdays[at.getUTCDay()]?.slice(0, 3)} ${monthNames[at.getUTCMonth()]} ${
    String(at.getUTCDate()).padStart(2, " ")
  } ${clock(at)} ${at.getUTCFullYear()}`

describe("retryAfterOf", () => {
  it.prop(
    "reads a number of seconds",
    [Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000_000 })), Schema.Literals(["", " "])],
    ([seconds, space]) => {
      assert.strictEqual(Politeness.retryAfterOf(`${space}${seconds}${space}`, 1_000), seconds * 1_000)
    }
  )

  it.prop(
    "reads a date in HTTP's preferred format as the time until it, or none once it has passed",
    [Seconds, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_102_444_800_000 }))],
    ([seconds, now]) => {
      const at = new Date(seconds * 1_000)
      assert.strictEqual(Politeness.retryAfterOf(at.toUTCString(), now), Math.max(0, at.getTime() - now))
    }
  )

  it.prop(
    "reads a date in the obsolete RFC 850 format, its two-digit year the latest no more than 50 years ahead",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_102_444_800 })),
      Schema.Int.check(Schema.isBetween({ minimum: -49 * year, maximum: 49 * year }))
    ],
    ([nowSeconds, offset]) => {
      const now = nowSeconds * 1_000
      const at = new Date(now + offset * 1_000)
      assert.strictEqual(Politeness.retryAfterOf(rfc850(at), now), Math.max(0, at.getTime() - now))
    }
  )

  it.prop(
    "reads a date in the obsolete asctime format, which names no zone, as GMT",
    [Seconds],
    ([seconds]) => {
      const at = new Date(seconds * 1_000)
      assert.strictEqual(Politeness.retryAfterOf(asctime(at), 0), at.getTime())
    }
  )

  it("reads a leap second as the next minute's first, and a two-digit year from where it is read", () => {
    assert.strictEqual(
      Politeness.retryAfterOf("Wed, 31 Dec 2025 23:59:60 GMT", 0),
      Date.UTC(2026, 0, 1)
    )
    assert.strictEqual(Politeness.retryAfterOf("Thursday, 01-Jan-70 00:00:30 GMT", 0), 30_000)
    // More than 50 years ahead by the date, though not by the year: the past one.
    assert.strictEqual(Politeness.retryAfterOf("Thursday, 31-Dec-76 00:00:00 GMT", Date.UTC(2026, 10, 19, 12)), 0)
    // In the next century, when that is no more than 50 years ahead.
    assert.strictEqual(
      Politeness.retryAfterOf("Saturday, 01-Jan-01 00:00:00 GMT", Date.UTC(2060, 0, 1)),
      Date.UTC(2101, 0, 1) - Date.UTC(2060, 0, 1)
    )
    assert.strictEqual(
      Politeness.retryAfterOf("Sunday, 06-Nov-94 08:49:37 GMT", 0),
      Date.UTC(1994, 10, 6, 8, 49, 37)
    )
  })

  it("reads nothing from anything else", () => {
    for (
      const value of [
        "",
        "-5",
        "1.5",
        "5s",
        "soon",
        // Out of range, in no zone or another, or in another case.
        "Thu, 31 Feb 2026 08:49:37 GMT",
        "Sat, 29 Feb 2025 08:49:37 GMT",
        "Sun, 06 Nov 1994 24:49:37 GMT",
        "Sun, 06 Nov 1994 08:60:37 GMT",
        "Sun, 06 Nov 1994 08:49:61 GMT",
        "Sun, 06 Nov 1994 08:49:37 UTC",
        "Sun, 06 Nov 1994 08:49:37",
        "Sunday, 06-Nov-1994 08:49:37 GMT",
        "Sun Nov 6 08:49:37 1994",
        "sun, 06 nov 1994 08:49:37 gmt"
      ]
    ) {
      assert.isUndefined(Politeness.retryAfterOf(value, 0), value)
    }
  })
})
