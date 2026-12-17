// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Scheduler, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import * as Monotonic from "../src/Monotonic.ts"
import * as Politeness from "../src/Politeness.ts"
import { Site } from "../src/Site.ts"
import { hour, withWallTime } from "./WallClock.ts"

const shop = Site.make("shop.test")

const news = Site.make("news.test")

// Far past any test's end, for requests that may wait as long as they need.
const never = Monotonic.at(Number.MAX_SAFE_INTEGER)

/** The politeness limits with `settings`, the defaults for the rest. */
const limits = (settings: Politeness.SiteLimitsSettings = {}) => Politeness.make(settings)

/** The politeness limits with `settings`, honoring `Retry-After`, the defaults for the rest. */
const honoring = (settings: Politeness.SiteLimitsSettings = {}) => limits({ honorRetryAfter: true, ...settings })

/** Start times from the first one's. */
const relative = (starts: ReadonlyArray<number>) => starts.map((start) => start - (starts[0] ?? 0))

/**
 * One of `site`'s requests, in a place in flight unless `place` says it is
 * beside them, and kept to the interval unless `interval` exempts it: when
 * its turn came, after which it stays in flight for `loadMs` and the site
 * answers with `answer`, if any.
 */
const request = (
  politeness: Politeness.Politeness["Service"],
  site: Site,
  options: {
    readonly loadMs?: number
    readonly answer?: Politeness.Answer
    readonly deadline?: Monotonic.Moment
    readonly place?: Politeness.Place
    readonly interval?: Politeness.Interval
  } = {}
) =>
  Effect.scoped(Effect.gen(function*() {
    const turn = yield* politeness.turn(site, options.deadline ?? never, options.place, options.interval)
    yield* turn.start
    const startedAt = yield* Clock.currentTimeMillis
    if (options.loadMs !== undefined) yield* Effect.sleep(Duration.millis(options.loadMs))
    if (options.answer !== undefined) yield* turn.answered(options.answer)
    return startedAt
  }))

const responded = (status: number, retryAfter?: string): Politeness.Responded => ({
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
const turnAfterFails = (politeness: Politeness.Politeness["Service"], deadline: Monotonic.Moment) =>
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
      const politeness = yield* honoring()
      const inSeconds = yield* inTurn(politeness, 2, () => responded(429, "30"))
      assert.deepStrictEqual(inSeconds, [0, 30_000])
      const now = yield* Clock.currentTimeMillis
      const at = new Date(Math.ceil((now + 90_000) / 1_000) * 1_000)
      const onDate = yield* inTurn(politeness, 2, () => responded(503, at.toUTCString()))
      assert.deepStrictEqual(onDate.map((start) => start - now), [0, at.getTime() - now])
    }))

  it.effect("holds a Site by the backoff alone for a 429 or a 503 with Retry-After by default", () =>
    Effect.gen(function*() {
      // No interval, so that only the backoff, of a second doubled for the second error, spaces the starts.
      const politeness = yield* limits({ intervalMs: 0 })
      const statuses = [429, 503]
      const starts = yield* inTurn(politeness, 3, (index) => responded(statuses[index] ?? 200, "600"))
      assert.deepStrictEqual(relative(starts), [0, 1_000, 3_000])
    }))

  it.effect("honors a Retry-After of any length when the settings say to", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring()
      assert.deepStrictEqual(yield* inTurn(politeness, 2, () => responded(429, "86400")), [0, 86_400_000])
    }))

  it.effect("holds a Site no later than the latest time a date can hold, and says so", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring()
      yield* request(politeness, shop, { answer: responded(429, "9000000000000") })
      const error = yield* Effect.flip(request(politeness, shop, { deadline: Monotonic.at(60_000) }))
      assert.strictEqual(error.reason, "its errors or its Retry-After hold it until +275760-09-13T00:00:00.000Z")
      // And the hold ends then, as reported: a queue that may wait until then waits it out.
      assert.deepStrictEqual(
        yield* politeness.holds(8_640_000_000_000_000),
        new Map([[shop, Monotonic.at(8_640_000_000_000_000)]])
      )
    }))

  it.effect("honors a Retry-After up to the longest the settings allow", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring({ maxRetryAfterMs: 120_000 })
      assert.deepStrictEqual(yield* inTurn(politeness, 2, () => responded(429, "86400")), [0, 120_000])
    }))

  it.effect("refuses a longest Retry-After given without honoring Retry-After", () =>
    Effect.gen(function*() {
      for (const settings of [{ maxRetryAfterMs: 120_000 }, { honorRetryAfter: false, maxRetryAfterMs: 0 }]) {
        const error = yield* Effect.flip(limits(settings))
        assert.strictEqual(error._tag, "InvalidSiteLimits")
        assert.include(error.reason, "maxRetryAfterMs applies only with honorRetryAfter: true")
      }
    }))

  it.effect("reads Retry-After only with a 429 or a 503", () =>
    Effect.gen(function*() {
      // A 302's asks how long to wait before following it; a 200's asks nothing; a 500's and a 502's are errors,
      // held by the backoff alone. No interval, so that the backoff is the only other wait.
      for (const [status, held] of [[302, 0], [200, 0], [500, 1_000], [502, 1_000]] as const) {
        const politeness = yield* honoring({ intervalMs: 0 })
        const starts = yield* inTurn(politeness, 2, () => responded(status, "60"))
        assert.deepStrictEqual(relative(starts), [0, held], String(status))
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
      assert.strictEqual(yield* request(politeness, shop, { deadline: Monotonic.at(1) }), 0)
    }))

  it.effect("takes no place in flight for a turn beside the places, which still keeps to the interval and the holds", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ maxInFlight: 1, intervalMs: 1_000, backoffMs: 5_000 })
      const fiber = yield* Effect.forkChild(Effect.all([
        // A page, which holds the Site's one place for 10 seconds.
        request(politeness, shop, { loadMs: 10_000 }),
        // Beside it, once the interval has passed; its 503 holds the Site for 5 seconds from 1,500 ms.
        Effect.andThen(
          Effect.sleep("100 millis"),
          request(politeness, shop, { place: "Beside", loadMs: 500, answer: responded(503) })
        ),
        // Beside it too, once that hold has ended.
        Effect.andThen(Effect.sleep("2 seconds"), request(politeness, shop, { place: "Beside" })),
        // In the one place, one after the other from the page's end: neither read beside gave back a place.
        Effect.andThen(Effect.sleep("200 millis"), request(politeness, shop, { loadMs: 5_000 })),
        Effect.andThen(Effect.sleep("300 millis"), request(politeness, shop, { loadMs: 5_000 }))
      ], { concurrency: "unbounded" }))
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* Fiber.join(fiber), [0, 1_000, 6_500, 10_000, 15_000])
    }))

  it.effect("starts a request exempt from the interval at once, and still spaces the requests after it from its start", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ intervalMs: 1_000 })
      const fiber = yield* Effect.forkChild(Effect.all([
        request(politeness, shop, { loadMs: 100 }),
        // As a Search Backend's next page in the Session it keeps, right after the one before.
        Effect.andThen(Effect.sleep("200 millis"), request(politeness, shop, { interval: "Exempt", loadMs: 100 })),
        Effect.andThen(Effect.sleep("300 millis"), request(politeness, shop))
      ], { concurrency: "unbounded" }))
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* Fiber.join(fiber), [0, 200, 1_200])
    }))

  it.effect("keeps a request exempt from the interval to it while another of its Site's requests is in flight", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ intervalMs: 1_000 })
      const fiber = yield* Effect.forkChild(Effect.all([
        // As another Search's page in a Fresh Session, in flight for 500 ms.
        request(politeness, shop, { loadMs: 500 }),
        // As a Search Backend's page in the Session it keeps, asked for while that page is in flight: it waits.
        Effect.andThen(Effect.sleep("200 millis"), request(politeness, shop, { interval: "Exempt", loadMs: 100 })),
        // Exempt again with nothing in flight, it starts at once, before the interval after the one before.
        Effect.andThen(Effect.sleep("1500 millis"), request(politeness, shop, { interval: "Exempt" }))
      ], { concurrency: "unbounded" }))
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* Fiber.join(fiber), [0, 1_000, 1_500])
    }))

  it.effect("gives a place to the request that waited for it before one that asks as it opens, which keeps the interval", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ maxInFlight: 1, intervalMs: 300 })
      const deadline = Monotonic.after(yield* Monotonic.now, 900)
      const fiber = yield* Effect.forkChild(Effect.all([
        // A page in the Site's one place for 400 ms, and, as its place opens, another, exempt, as the kept Session's.
        Effect.andThen(
          request(politeness, shop, { loadMs: 400 }),
          request(politeness, shop, { interval: "Exempt", loadMs: 800 })
        ),
        // Waiting for that place since 50 ms, until 900 ms at most.
        Effect.andThen(Effect.sleep("50 millis"), request(politeness, shop, { deadline, loadMs: 100 }))
      ], { concurrency: "unbounded" }))
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* Fiber.join(fiber), [700, 400])
    }))

  it.effect("keeps the interval for a request exempt from it that overlapped another, though it took a place at once", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ maxInFlight: 2, intervalMs: 1_000 })
      const fiber = yield* Effect.forkChild(Effect.all([
        // As a page read without a browser, in flight for 200 ms.
        request(politeness, shop, { interval: "Exempt", loadMs: 200 }),
        // As the kept Session's page of another Search, which takes the second place at 50 ms and starts at 250 ms.
        Effect.andThen(
          Effect.sleep("50 millis"),
          Effect.scoped(Effect.gen(function*() {
            const turn = yield* politeness.turn(shop, never, "InFlight", "Exempt")
            yield* Effect.sleep("200 millis")
            yield* turn.start
            return yield* Clock.currentTimeMillis
          }))
        )
      ], { concurrency: "unbounded" }))
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* Fiber.join(fiber), [0, 1_000])
    }))

  it.effect("starts exempt a request that asks once the overlapping requests before it have ended", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ intervalMs: 1_000 })
      const fiber = yield* Effect.forkChild(Effect.all([
        request(politeness, shop, { loadMs: 100 }),
        // Overlapping the first, it keeps the interval.
        Effect.andThen(Effect.sleep("50 millis"), request(politeness, shop, { interval: "Exempt", loadMs: 100 })),
        // Asked once both have ended, it follows them, and is exempt.
        Effect.andThen(Effect.sleep("1200 millis"), request(politeness, shop, { interval: "Exempt" }))
      ], { concurrency: "unbounded" }))
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* Fiber.join(fiber), [0, 1_000, 1_200])
    }))

  it.effect("keeps a request exempt from the interval to its Site's places in flight and its holds", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ maxInFlight: 1, intervalMs: 1_000, backoffMs: 5_000 })
      const fiber = yield* Effect.forkChild(Effect.all([
        // A page that holds the Site's one place for 2 seconds.
        request(politeness, shop, { loadMs: 2_000 }),
        // Exempt, it waits for that place, then holds it for a second, and its 503 holds the Site until 8 seconds.
        Effect.andThen(
          Effect.sleep("100 millis"),
          request(politeness, shop, { interval: "Exempt", loadMs: 1_000, answer: responded(503) })
        ),
        // Exempt too, it waits for the place and then for the hold.
        Effect.andThen(Effect.sleep("200 millis"), request(politeness, shop, { interval: "Exempt" }))
      ], { concurrency: "unbounded" }))
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* Fiber.join(fiber), [0, 2_000, 8_000])
    }))

  it.effect("counts every answer a turn is told, as when its page replaces itself", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring({ intervalMs: 0 })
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

  it.effect("is told once of an answer two readers read, however the first is stopped once it has begun", () =>
    Effect.gen(function*() {
      // The first reader is stopped after each number of its steps, as its
      // fiber yields after every one, and a second then reads the same
      // answer, as when a response's headers and its hold are read apart and
      // the second to end the race stops the first. An answer claimed is
      // told, and told once: one error, a backoff of a second, not two.
      for (let steps = 0; steps < 20; steps++) {
        const politeness = yield* limits({ intervalMs: 0, backoffMs: 1_000, maxBackoffMs: 60_000 })
        yield* Effect.scoped(Effect.gen(function*() {
          const turn = yield* politeness.turn(shop, never)
          yield* turn.start
          const answer = Politeness.answeredOnce(turn)
          const first = yield* Effect.forkChild(
            answer(responded(503)).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
            { startImmediately: true }
          )
          for (let step = 0; step < steps; step++) yield* Effect.yieldNow
          yield* Fiber.interrupt(first)
          yield* answer(responded(503))
        }))
        const now = yield* Monotonic.now
        const heldUntil = (yield* politeness.holds(60_000)).get(shop)
        assert.strictEqual(heldUntil === undefined ? undefined : heldUntil - now, 1_000, `stopped after ${steps} steps`)
      }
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
      const politeness = yield* honoring({ intervalMs: 0 })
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
      const held = yield* Effect.forkChild(Effect.flip(request(politeness, shop, { deadline: Monotonic.at(5_000) })))
      yield* TestClock.adjust("5 seconds")
      const error = yield* Fiber.join(held)
      assert.deepStrictEqual([error._tag, error.site, error.reason], [
        "NoTurnInTime",
        "shop.test",
        "its request in flight did not end in time"
      ])
      // The Site's limits kept it from its turn.
      assert.isTrue(error.bySiteLimits)
      // Its place freed, the Site goes on.
      const next = yield* Effect.forkChild(request(politeness, shop))
      yield* TestClock.adjust("1 minute")
      assert.strictEqual(yield* Fiber.join(next), 60_000)
    }))

  it.effect("fails at once a request whose Site is held past its deadline", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring()
      yield* request(politeness, shop, { answer: responded(429, "600") })
      const error = yield* Effect.flip(request(politeness, shop, { deadline: Monotonic.at(60_000) }))
      assert.deepStrictEqual([error._tag, error.reason, error.heldUntil], [
        "NoTurnInTime",
        "its errors or its Retry-After hold it until 1970-01-01T00:10:00.000Z",
        600_000
      ])
      assert.isTrue(error.bySiteLimits)
    }))

  it.effect("says until when a hold that came after its place was taken keeps a request from its start", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring({ intervalMs: 0 })
      const waiting = yield* politeness.turn(shop, Monotonic.at(60_000))
      yield* request(politeness, shop, { answer: responded(503, "120") })
      const error = yield* Effect.flip(waiting.start)
      assert.strictEqual(error.heldUntil, 120_000)
    }).pipe(Effect.scoped))

  it.effect("starts no request at its deadline, and says when none was asked for in time", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      yield* request(politeness, shop)
      const atDeadline = yield* Effect.forkChild(
        Effect.flip(request(politeness, shop, { deadline: Monotonic.at(1_000) }))
      )
      yield* TestClock.adjust("1 second")
      const interval = yield* Fiber.join(atDeadline)
      assert.deepStrictEqual([interval.reason, interval.bySiteLimits], ["its requests start 1000 ms apart", true])
      // Its deadline had come as it asked, which no limit of the Site's made: as when the work before its start, such
      // as opening its page, took its time.
      const late = yield* Effect.flip(request(politeness, news, { deadline: Monotonic.at(1_000) }))
      assert.deepStrictEqual([late.reason, late.bySiteLimits], ["no time was left for the request", false])
    }))

  it.effect("tells a request that cannot have a turn before any wait for one", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring()
      yield* politeness.checkHold(shop, Monotonic.at(1))
      yield* request(politeness, shop, { answer: responded(503, "60") })
      yield* politeness.checkHold(shop, Monotonic.at(60_001))
      const error = yield* Effect.flip(politeness.checkHold(shop, Monotonic.at(60_000)))
      assert.strictEqual(error.reason, "its errors or its Retry-After hold it until 1970-01-01T00:01:00.000Z")
    }))

  it.effect("fails as the Site's hold a request whose place did not come in time while a hold came", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring({ maxInFlight: 1, intervalMs: 0 })
      // A request that keeps the Site's one place, and is answered with a 429 at 10 seconds.
      const scope = yield* Scope.make()
      const inFlight = yield* politeness.turn(shop, never).pipe(Scope.provide(scope))
      yield* inFlight.start
      const waiting = yield* Effect.forkChild(Effect.flip(Effect.scoped(politeness.turn(shop, Monotonic.at(30_000)))))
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
      const error = yield* Effect.flip(request(politeness, shop, { deadline: Monotonic.at(5_000) }))
      assert.deepStrictEqual([error._tag, error.reason], ["NoTurnInTime", "its requests start 10000 ms apart"])
      // No hold kept it from its turn, but the Site's limits did.
      assert.isUndefined(error.heldUntil)
      assert.isTrue(error.bySiteLimits)
    }))

  it.effect("gives the Sites held now whose holds end within a wait, with when each ends", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring()
      assert.deepStrictEqual(yield* politeness.holds(never), new Map())
      yield* request(politeness, shop, { answer: responded(429, "30") })
      yield* request(politeness, news, { answer: responded(429, "300") })
      assert.deepStrictEqual(
        yield* politeness.holds(never),
        new Map([[shop, Monotonic.at(30_000)], [news, Monotonic.at(300_000)]])
      )
      // A hold that ends just as the wait does is within it.
      assert.deepStrictEqual(yield* politeness.holds(30_000), new Map([[shop, Monotonic.at(30_000)]]))
      assert.deepStrictEqual(yield* politeness.holds(29_999), new Map())
      yield* TestClock.adjust("30 seconds")
      assert.deepStrictEqual(yield* politeness.holds(never), new Map([[news, Monotonic.at(300_000)]]))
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
      const politeness = yield* honoring()
      yield* request(politeness, shop, { answer: responded(503, "60") })
      const { error, prepared } = yield* turnAfterFails(politeness, Monotonic.at(60_000))
      assert.deepStrictEqual([error._tag, prepared], ["NoTurnInTime", false])
    }))

  it.effect("fails a request at its deadline before preparing anything for it", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      // As when closing an attempt used up the time left before the next.
      yield* TestClock.adjust("10 seconds")
      const { error, prepared } = yield* turnAfterFails(politeness, Monotonic.at(10_000))
      assert.deepStrictEqual([error._tag, error.reason, prepared], [
        "NoTurnInTime",
        "no time was left for the request",
        false
      ])
    }))

  it.effect("fails a request at its deadline, whose Site is held past it, with the hold, before preparing anything", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring()
      // Held from 0 for 60 seconds.
      yield* request(politeness, shop, { answer: responded(503, "60") })
      yield* TestClock.adjust("10 seconds")
      const { error, prepared } = yield* turnAfterFails(politeness, Monotonic.at(10_000))
      // The hold's error, which names when it ends, so that a Batch hands
      // its page back rather than failing it.
      assert.deepStrictEqual([error._tag, error.heldUntil, prepared], ["NoTurnInTime", 60_000, false])
    }))

  it.effect("fails a turn at its deadline, whose Site is held past it, with the hold", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring()
      // Held from 0 for 60 seconds, as by another request's answer while this
      // one prepared what it needs.
      yield* request(politeness, shop, { answer: responded(503, "60") })
      yield* TestClock.adjust("10 seconds")
      const error = yield* Effect.flip(Effect.scoped(politeness.turn(shop, Monotonic.at(10_000))))
      // The hold's error, which names when it ends, so that a Batch hands
      // its page back rather than failing it.
      assert.deepStrictEqual([error._tag, error.heldUntil], ["NoTurnInTime", 60_000])
    }))

  it.effect("takes no Site for held that was never held, when the clock steps back", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      // The Site is first entered at 20 seconds, and answers without an error.
      yield* TestClock.setTime(20_000)
      yield* request(politeness, shop)
      // A clock corrected back, to before that moment but past the deadline.
      yield* TestClock.setTime(19_999)
      const error = yield* Effect.flip(politeness.checkHold(shop, Monotonic.at(10_000)))
      assert.deepStrictEqual([error.reason, error.heldUntil], ["no time was left for the request", undefined])
    }))

  it.effect("fails a turn whose place came at its deadline with a hold that came meanwhile", () =>
    Effect.gen(function*() {
      // One place, and starts two minutes apart, so that the interval, not
      // the hold, is the next start.
      const politeness = yield* honoring({ maxInFlight: 1, intervalMs: 120_000 })
      // A request that keeps the place for 10 seconds, then gets a 503 that
      // holds the Site for a minute, and leaves.
      const first = yield* Effect.forkChild(request(politeness, shop, { loadMs: 10_000, answer: responded(503, "60") }))
      yield* TestClock.adjust("1 milli")
      const second = yield* Effect.forkChild(Effect.flip(request(politeness, shop, { deadline: Monotonic.at(10_000) })))
      yield* TestClock.adjust("10 seconds")
      yield* Fiber.join(first)
      const error = yield* Fiber.join(second)
      assert.deepStrictEqual([error.reason, error.heldUntil], [
        "its errors or its Retry-After hold it until 1970-01-01T00:01:10.000Z",
        70_000
      ])
    }))

  it.effect("fails a request for no time left once its Site's hold has ended, before preparing anything", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring()
      // Held from 0 until 60 seconds, the moment the request asks.
      yield* request(politeness, shop, { answer: responded(503, "60") })
      yield* TestClock.adjust("60 seconds")
      const { error, prepared } = yield* turnAfterFails(politeness, Monotonic.at(10_000))
      assert.deepStrictEqual([error.reason, error.heldUntil, prepared], [
        "no time was left for the request",
        undefined,
        false
      ])
    }))

  it.effect("starts a request at once with the wall clock before the epoch, which moves no start", () =>
    Effect.gen(function*() {
      const politeness = yield* limits()
      // The wall clock alone goes back: the deadline is on the monotonic one.
      yield* TestClock.setTime(-20_000)
      assert.strictEqual(yield* request(politeness, shop, { deadline: Monotonic.at(10_000) }), -20_000)
    }))

  it.effect("fails a turn whose place did not come by the moment its Site's hold ended for the place, not the hold", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring({ maxInFlight: 1, intervalMs: 0 })
      // A request that keeps the one place for a minute, and gets a 503 at
      // 10 seconds that holds the Site until 60 seconds.
      const scope = yield* Scope.make()
      const first = yield* politeness.turn(shop, never).pipe(Scope.provide(scope))
      yield* first.start
      // A second request, already waiting for the place when the 503 comes,
      // whose place has not come by its deadline, the moment the hold ends.
      const second = yield* Effect.forkChild(Effect.flip(Effect.scoped(politeness.turn(shop, Monotonic.at(60_000)))))
      yield* TestClock.adjust("10 seconds")
      yield* first.answered(responded(503, "50"))
      yield* TestClock.adjust("50 seconds")
      const error = yield* Fiber.join(second)
      assert.deepStrictEqual([error.reason, error.heldUntil], ["its request in flight did not end in time", undefined])
      yield* Scope.close(scope, Exit.void)
    }))

  it.effect("reports a hold recorded as a turn reaches its deadline", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring({ maxInFlight: 1, intervalMs: 120_000 })
      const first = yield* politeness.turn(shop, never)
      yield* first.start
      yield* TestClock.setTime(9_999)
      // The waiting turn's clock stops before its third reading, while the
      // deadline comes and a 503 holds the Site, as another fiber could do
      // between two readings, and then goes on.
      const clock = yield* TestClock.testClockWith(Effect.succeed)
      const atThirdRead = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      let reads = 0
      // The monotonic clock, which the limits count deadlines on.
      const read = () => {
        reads++
        return clock.monotonicTimeNanosUnsafe()
      }
      const waiting = yield* Effect.forkChild(
        Effect.flip(Effect.scoped(politeness.turn(shop, Monotonic.at(10_000)))).pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            monotonicTimeNanosUnsafe: read,
            monotonicTimeNanos: Effect.suspend(() =>
              reads === 2
                ? Deferred.succeed(atThirdRead, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.map(read)
                )
                : Effect.sync(read)
            )
          })
        )
      )
      yield* Deferred.await(atThirdRead)
      yield* TestClock.setTime(10_000)
      yield* first.answered(responded(503, "60"))
      yield* Deferred.succeed(resume, undefined)
      assert.strictEqual((yield* Fiber.join(waiting)).heldUntil, 70_000)
    }))

  it.effect("reports a hold extended as a turn's wait for its place ends", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring({ maxInFlight: 1, intervalMs: 0 })
      // A first request keeps the one place. A second waits for it until 60
      // seconds, and a 503 at 1 second holds the Site until 61 seconds.
      const first = yield* politeness.turn(shop, never)
      yield* first.start
      // A 503 at 60 seconds, from a fiber the test clock wakes before the
      // waiting turn's timer, which it set later for the same moment: the
      // hold is extended to 120 seconds as the turn's wait ends, and the turn,
      // which reads the hold and the clock in one step after its wait,
      // reports the hold as it is then.
      const extending = yield* Effect.forkChild(
        Effect.andThen(Effect.sleep("60 seconds"), first.answered(responded(503, "60")))
      )
      const waiting = yield* Effect.forkChild(Effect.flip(Effect.scoped(politeness.turn(shop, Monotonic.at(60_000)))))
      yield* TestClock.adjust("1 second")
      yield* first.answered(responded(503, "60"))
      yield* TestClock.adjust("59 seconds")
      yield* Fiber.join(extending)
      assert.strictEqual((yield* Fiber.join(waiting)).heldUntil, 120_000)
    }))

  it.effect("fails a start at its deadline with a hold that came after its place, not the interval", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring({ intervalMs: 120_000 })
      // A first request starts at 0, so that the next may start at 120 seconds.
      const first = yield* politeness.turn(shop, never)
      yield* first.start
      // A second takes its place just before its deadline, and then a 503 to
      // the first holds the Site until 70 seconds.
      yield* TestClock.setTime(9_999)
      const second = yield* politeness.turn(shop, Monotonic.at(10_000))
      yield* TestClock.setTime(10_000)
      yield* first.answered(responded(503, "60"))
      // The hold, which a Batch hands its page back for, over the deadline and
      // the interval.
      const error = yield* Effect.flip(second.start)
      assert.deepStrictEqual([error.reason, error.heldUntil], [
        "its errors or its Retry-After hold it until 1970-01-01T00:01:10.000Z",
        70_000
      ])
    }).pipe(Effect.scoped))

  it.effect("fails a start the interval and a hold both keep past its deadline with the hold", () =>
    Effect.gen(function*() {
      for (const [retryAfter, heldUntil] of [["60", 60_000], ["150", 150_000]] as const) {
        const politeness = yield* honoring({ intervalMs: 120_000 })
        const first = yield* politeness.turn(shop, never)
        yield* first.start
        const second = yield* politeness.turn(shop, Monotonic.at(10_000))
        // Held until before the interval's end, and until after it.
        yield* first.answered(responded(503, retryAfter))
        assert.strictEqual((yield* Effect.flip(second.start)).heldUntil, heldUntil, retryAfter)
      }
    }).pipe(Effect.scoped))

  it.effect("fails a start for the interval when a hold ends before its deadline", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring({ intervalMs: 120_000 })
      const first = yield* politeness.turn(shop, never)
      yield* first.start
      const second = yield* politeness.turn(shop, Monotonic.at(10_000))
      // Held until 5 seconds, which alone would let the request start in time.
      yield* first.answered(responded(503, "5"))
      const error = yield* Effect.flip(second.start)
      assert.deepStrictEqual([error.reason, error.heldUntil], ["its requests start 120000 ms apart", undefined])
    }).pipe(Effect.scoped))

  // A 503 at 9,999 holds the Site for `backoffMs`.
  for (
    const [backoffMs, outcome, reason, heldUntil] of [
      [
        60_000,
        "with a hold that lasts past it",
        "its errors or its Retry-After hold it until 1970-01-01T00:01:09.999Z",
        69_999
      ],
      [1, "for no time left once its hold has ended", "no time was left for the request", undefined]
    ] as const
  ) {
    it.effect(`fails a start at its deadline ${outcome}`, () =>
      Effect.gen(function*() {
        const politeness = yield* limits({ intervalMs: 0, backoffMs })
        const first = yield* politeness.turn(shop, never)
        yield* first.start
        yield* TestClock.setTime(9_999)
        const second = yield* politeness.turn(shop, Monotonic.at(10_000))
        yield* first.answered(responded(503))
        yield* TestClock.setTime(10_000)
        const error = yield* Effect.flip(second.start)
        assert.deepStrictEqual([error.reason, error.heldUntil], [reason, heldUntil])
      }).pipe(Effect.scoped))
  }

  it.effect("fails a start at its deadline for no time left, though the interval would keep it too", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ intervalMs: 120_000 })
      const first = yield* politeness.turn(shop, never)
      yield* first.start
      yield* TestClock.setTime(9_999)
      const second = yield* politeness.turn(shop, Monotonic.at(10_000))
      yield* TestClock.setTime(10_000)
      const error = yield* Effect.flip(second.start)
      assert.deepStrictEqual([error.reason, error.heldUntil], ["no time was left for the request", undefined])
    }).pipe(Effect.scoped))

  it.effect("tells a turn whose place came just before its deadline of a hold that came after, at the deadline", () =>
    Effect.gen(function*() {
      // Starts two minutes apart, which the check leaves to the start.
      const politeness = yield* honoring({ intervalMs: 120_000 })
      const first = yield* politeness.turn(shop, never)
      yield* first.start
      // A second takes its place just before its deadline; nothing the check weighs keeps it yet.
      yield* TestClock.setTime(9_999)
      const second = yield* politeness.turn(shop, Monotonic.at(10_000))
      yield* second.checkHold
      // At the deadline, a 503 to the first holds the Site until 70 seconds.
      yield* TestClock.setTime(10_000)
      yield* first.answered(responded(503, "60"))
      const error = yield* Effect.flip(second.checkHold)
      assert.deepStrictEqual([error.reason, error.heldUntil], [
        "its errors or its Retry-After hold it until 1970-01-01T00:01:10.000Z",
        70_000
      ])
    }).pipe(Effect.scoped))

  it.effect("tells a turn at its deadline that no time is left once its Site's hold has ended", () =>
    Effect.gen(function*() {
      const politeness = yield* limits({ intervalMs: 0, backoffMs: 1 })
      const first = yield* politeness.turn(shop, never)
      yield* first.start
      yield* TestClock.setTime(9_999)
      const second = yield* politeness.turn(shop, Monotonic.at(10_000))
      // A 503 at 9,999 holds the Site until 10,000, its deadline, and no later.
      yield* first.answered(responded(503))
      yield* TestClock.setTime(10_000)
      const error = yield* Effect.flip(second.checkHold)
      assert.deepStrictEqual([error.reason, error.heldUntil], ["no time was left for the request", undefined])
    }).pipe(Effect.scoped))

  it.effect("gives back at once the place of a turn its Site's hold fails", () =>
    Effect.gen(function*() {
      const politeness = yield* honoring({ maxInFlight: 1, intervalMs: 0 })
      // A first request keeps the one place, and a second, due at 2 seconds,
      // waits for it, in a scope this test keeps open.
      const firstScope = yield* Scope.make()
      const first = yield* politeness.turn(shop, never).pipe(Scope.provide(firstScope))
      yield* first.start
      const secondScope = yield* Scope.make()
      const second = yield* Effect.forkChild(
        Effect.flip(politeness.turn(shop, Monotonic.at(2_000)).pipe(Scope.provide(secondScope)))
      )
      // At 1 second a 503 holds the Site until 3 seconds, and the first leaves.
      yield* TestClock.adjust("1 second")
      yield* first.answered(responded(503, "2"))
      yield* Scope.close(firstScope, Exit.void)
      // The second takes the place, and its Site's hold fails it.
      assert.strictEqual((yield* Fiber.join(second)).heldUntil, 3_000)
      // A third, at 3 seconds, has the place, though the second's scope is open.
      yield* TestClock.adjust("2 seconds")
      const third = yield* Effect.forkChild(Effect.exit(Effect.scoped(politeness.turn(shop, Monotonic.at(4_000)))))
      yield* TestClock.adjust("1 second")
      assert.isTrue(Exit.isSuccess(yield* Fiber.join(third)))
      yield* Scope.close(secondScope, Exit.void)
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

/**
 * The test clock, but for its wall time, which steps by `stepMs` each time
 * `step` is called, as a time sync or a wake from sleep can; its monotonic
 * time and its sleeps stay the test clock's, which a step of its own wall
 * time would move. `on` runs an effect on it; the test's own adjustments of
 * the test clock run outside it.
 */
const steppingOf = (stepMs: number) =>
  Effect.map(TestClock.testClockWith(Effect.succeed), (testClock) => {
    let offset = 0
    const stepped = withWallTime(testClock, () => testClock.currentTimeMillisUnsafe() + offset)
    return {
      step: () => {
        offset += stepMs
      },
      on: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, Clock.Clock, stepped)
    }
  })

/** Whether `fiber` has ended, once the fibers the test clock woke have run. */
const ended = <A, E>(fiber: Fiber.Fiber<A, E>) => Effect.map(Effect.yieldNow, () => fiber.pollUnsafe() !== undefined)

describe("Politeness, when the wall clock steps", () => {
  for (const [direction, stepMs] of [["back", -hour], ["forward", hour]] as const) {
    it.effect(`starts a Site's next request at its interval though the wall clock steps ${direction}`, () =>
      Effect.gen(function*() {
        const { on, step } = yield* steppingOf(stepMs)
        const politeness = yield* limits({ intervalMs: 1_000 })
        yield* on(request(politeness, shop))
        step()
        const next = yield* Effect.forkChild(on(request(politeness, shop)))
        yield* TestClock.adjust("999 millis")
        assert.isFalse(yield* ended(next))
        yield* TestClock.adjust("1 millis")
        assert.isTrue(yield* ended(next))
      }))

    // A minute's hold, by the backoff alone, or by a `Retry-After` over a backoff of a second, so that only the
    // header can hold the Site that long: of 60 seconds, or a date a minute on, read after the wall clock has
    // stepped, against the wall clock it then reads. Each hold is then stepped through once more, as it lasts.
    for (
      const [hold, backoffMs, stepFirst, answer] of [
        ["the backoff after a 500", 60_000, false, responded(500)],
        ["a Retry-After of 60 seconds", 1_000, false, responded(503, "60")],
        [
          "a Retry-After date a minute on, read after the step",
          1_000,
          true,
          responded(503, stepMs > 0 ? "Thu, 01 Jan 1970 01:01:00 GMT" : "Wed, 31 Dec 1969 23:01:00 GMT")
        ]
      ] as const
    ) {
      it.effect(`holds a Site for ${hold} though the wall clock steps ${direction}`, () =>
        Effect.gen(function*() {
          const { on, step } = yield* steppingOf(stepMs)
          const politeness = yield* honoring({ intervalMs: 0, backoffMs })
          if (stepFirst) step()
          yield* on(request(politeness, shop, { answer }))
          step()
          const next = yield* Effect.forkChild(on(request(politeness, shop)))
          yield* TestClock.adjust("59999 millis")
          assert.isFalse(yield* ended(next))
          yield* TestClock.adjust("1 millis")
          assert.isTrue(yield* ended(next))
        }))
    }

    it.effect(`reports a hold as a moment of the wall clock as it reads, and as its time left, after it steps ${direction}`, () =>
      Effect.gen(function*() {
        const { on, step } = yield* steppingOf(stepMs)
        const politeness = yield* limits({ intervalMs: 0, backoffMs: 60_000 })
        yield* on(request(politeness, shop, { answer: responded(500) }))
        yield* TestClock.adjust("10 seconds")
        step()
        // 50 seconds of the hold left: reported after the wall clock's reading now, and as its time left, which
        // the queue of Batch pages is given as when it ends on the monotonic clock.
        const now = yield* Monotonic.now
        const error = yield* Effect.flip(on(politeness.checkHold(shop, Monotonic.after(now, 1_000))))
        const wallNow = yield* on(Clock.currentTimeMillis)
        assert.deepStrictEqual([error.heldUntil, error.heldForMs], [wallNow + 50_000, 50_000])
        assert.deepStrictEqual(yield* on(politeness.holds(60_000)), new Map([[shop, Monotonic.after(now, 50_000)]]))
      }))

    it.effect(`holds a Site no later than the latest time a date can hold, and reports its end, though the wall clock steps ${direction}`, () =>
      Effect.gen(function*() {
        const { on, step } = yield* steppingOf(stepMs)
        const latest = 8_640_000_000_000_000
        const politeness = yield* honoring()
        // The hold comes after a step, so that the two clocks read apart, and is capped against the wall clock.
        step()
        const wallAtAnswer = yield* on(Clock.currentTimeMillis)
        const nowAtAnswer = yield* Monotonic.now
        yield* on(request(politeness, shop, { answer: responded(429, "9000000000000") }))
        const end = Monotonic.after(nowAtAnswer, latest - wallAtAnswer)
        assert.deepStrictEqual(yield* on(politeness.holds(latest - wallAtAnswer)), new Map([[shop, end]]))
        // Another step as it lasts: the end is reported as the wall clock now reads it, past the latest date
        // after a step forward, with the time left that the queue's end gives.
        step()
        const error = yield* Effect.flip(on(politeness.checkHold(shop, Monotonic.after(yield* Monotonic.now, 1_000))))
        const wallNow = yield* on(Clock.currentTimeMillis)
        assert.deepStrictEqual([error.heldUntil, error.heldForMs], [
          wallNow + end - (yield* Monotonic.now),
          end - (yield* Monotonic.now)
        ])
        assert.strictEqual(
          error.reason,
          stepMs > 0
            ? "its errors or its Retry-After hold it past +275760-09-13T00:00:00.000Z, the latest date"
            : "its errors or its Retry-After hold it until +275760-09-12T23:00:00.000Z"
        )
      }))

    it.effect(`keeps a Site's errors in a row as long as the longest backoff though the wall clock steps ${direction}`, () =>
      Effect.gen(function*() {
        const { on, step } = yield* steppingOf(stepMs)
        // A 500 holds the Site for a second, its next one in a row for two.
        const politeness = yield* limits({ intervalMs: 0, backoffMs: 1_000, maxBackoffMs: 60_000 })
        yield* on(request(politeness, shop, { answer: responded(500) }))
        yield* TestClock.adjust("2 seconds")
        step()
        yield* on(request(politeness, shop, { answer: responded(500) }))
        const next = yield* Effect.forkChild(on(request(politeness, shop)))
        yield* TestClock.adjust("1999 millis")
        assert.isFalse(yield* ended(next))
        yield* TestClock.adjust("1 millis")
        assert.isTrue(yield* ended(next))
      }))
  }
})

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

/** The text a test keeps of `answer`: `<status>`, or `<status> after <Retry-After>`. */
const toldAs = (answer: Politeness.Responded) =>
  `${answer.status}${answer.retryAfter === undefined ? "" : ` after ${answer.retryAfter}`}`

/** The tracker of a turn that records what it is told, as `toldAs` writes it, or `none`. */
const recording = () => {
  const told: Array<string> = []
  const answers = Politeness.documentAnswers({
    answered: (answer) =>
      Effect.sync(() =>
        void told.push(
          answer._tag === "NoResponse" ? "none" : toldAs(answer)
        )
      )
  })
  return { answers, told }
}

/**
 * Each way to interleave `lists`, keeping each list's own order: the orders
 * in which the readers' reports of one document can come.
 */
const interleavings = <A>(lists: ReadonlyArray<ReadonlyArray<A>>): ReadonlyArray<ReadonlyArray<A>> =>
  lists.every((list) => list.length === 0)
    ? [[]]
    // Each list's first item first, then each way to interleave what is left.
    : lists.flatMap((list, index) =>
      list.slice(0, 1).flatMap((first) =>
        interleavings(lists.map((other, at) => at === index ? other.slice(1) : other)).map((order) =>
          [first].concat(order)
        )
      )
    )

/** The hold of `shop` in `politeness`, from now, in milliseconds, if any that ends within an hour. */
const holdOfShop = (politeness: Politeness.Politeness["Service"]) =>
  Effect.gen(function*() {
    const now = yield* Monotonic.now
    const heldUntil = (yield* politeness.holds(3_600_000)).get(shop)
    return heldUntil === undefined ? undefined : heldUntil - now
  })

/**
 * One reader's report of a response of the document `L1` to a tracker: by a
 * name that reads in an assertion, and whether the report tells the response.
 */
interface Report {
  readonly name: string
  readonly tells: boolean
  readonly report: (answers: Politeness.DocumentAnswers) => Effect.Effect<void>
}

/** The network's report of a response, by its `sentBefore`, which tells an error alone. */
const networkOf = (sentBefore: number, answer: Politeness.Responded): Report => ({
  name: `network ${sentBefore} ${answer.status}`,
  tells: answer.status >= 400,
  report: (a) => a.fromNetwork("L1", sentBefore, answer)
})
/** A body read of a response. */
const bodyOf = (sentBefore: number, answer: Politeness.Responded): Report => ({
  name: `body ${sentBefore} ${answer.status}`,
  tells: true,
  report: (a) => a.fromBody("L1", sentBefore, answer)
})
/** The page's report of its response. */
const pageOf = (sentBefore: number, answer: Politeness.Responded): Report => ({
  name: `page ${sentBefore} ${answer.status}`,
  tells: true,
  report: (a) => a.fromPage("L1", sentBefore, answer)
})

/** Each subset of `reports`, the empty one included. */
const subsets = <A>(reports: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> =>
  reports.reduce<ReadonlyArray<ReadonlyArray<A>>>(
    (sets, report) => sets.concat(sets.map((set) => set.concat([report]))),
    [[]]
  )

describe("documentAnswers", () => {
  it.effect("tells each response once, from whichever of its readers reports it first, in any order", () =>
    Effect.gen(function*() {
      // A document's responses, in the order its request was sent for them,
      // each with the reports that come of it and those that may, and what is
      // told of it once, if a report that tells it comes.
      const documents: ReadonlyArray<
        readonly [string, ReadonlyArray<readonly [ReadonlyArray<Report>, ReadonlyArray<Report>, string]>]
      > = [
        ...[responded(503), responded(429, "600"), responded(200)].map((answer) =>
          [
            `a redirect, then a ${answer.status}`,
            [
              [[networkOf(0, responded(302))], [], "302"],
              [[networkOf(1, answer)], [bodyOf(1, answer), pageOf(1, answer)], toldAs(answer)]
            ]
          ] as const
        ),
        [
          // Chrome reports no headers of the response to a request it sent again for a client hint.
          "a 429 that asks for a critical hint, read as a PDF too, then a 429 with a Retry-After",
          [
            [[networkOf(0, responded(429))], [bodyOf(0, responded(429))], "429"],
            [[], [bodyOf(1, responded(429, "600")), pageOf(1, responded(429, "600"))], "429 after 600"]
          ]
        ],
        [
          "two 503s of one request",
          [
            [[networkOf(0, responded(503))], [bodyOf(0, responded(503))], "503"],
            [[networkOf(1, responded(503))], [pageOf(1, responded(503))], "503"]
          ]
        ]
      ]
      for (const [document, responses] of documents) {
        // Each response's reports that come, those it must have and each subset
        // of the others, with what is told of it.
        const cases = responses.reduce<ReadonlyArray<readonly [ReadonlyArray<Report>, ReadonlyArray<string>]>>(
          (sofar, [must, may, told]) =>
            sofar.flatMap(([reports, expected]) =>
              subsets(may).map((some) => {
                const comes = must.concat(some)
                return [reports.concat(comes), comes.some(({ tells }) => tells) ? expected.concat([told]) : expected]
              })
            ),
          [[[], []]]
        )
        for (const [reports, expected] of cases) {
          for (const order of interleavings(reports.map((report) => [report]))) {
            const { answers, told } = recording()
            for (const { report } of order) yield* report(answers)
            assert.deepStrictEqual(
              told.toSorted(),
              expected.toSorted(),
              `${document}: ${order.map(({ name }) => name).join(", ")}`
            )
          }
        }
      }
    }))

  it.effect("tells each document's responses apart from another's", () =>
    Effect.gen(function*() {
      const { answers, told } = recording()
      yield* answers.fromNetwork("L1", 0, responded(429))
      yield* answers.fromNetwork("L2", 0, responded(503))
      yield* answers.fromPage("L2", 0, responded(503))
      yield* answers.fromPage("L1", 0, responded(429))
      yield* answers.fromBody("L2", 0, responded(503))
      assert.deepStrictEqual(told, ["429", "503"])
    }))

  it.effect("says the site answered once a response is told, or its body read, or the page got it", () =>
    Effect.gen(function*() {
      const network = recording()
      yield* network.answers.fromNetwork("L1", 0, responded(302))
      assert.isFalse(network.answers.answered())
      yield* network.answers.fromNetwork("L1", 1, responded(503))
      assert.isTrue(network.answers.answered())
      const read = recording()
      yield* read.answers.fromBody("L1", 0, responded(200))
      assert.isTrue(read.answers.answered())
      const page = recording()
      yield* page.answers.fromPage("L1", 0, responded(200))
      assert.isTrue(page.answers.answered())
    }))

  it.effect("holds the Site once for one 503 three readers read, and twice for two 503s of one request", () =>
    Effect.gen(function*() {
      const once = yield* limits({ intervalMs: 0, backoffMs: 1_000, maxBackoffMs: 60_000 })
      yield* Effect.scoped(Effect.gen(function*() {
        const turn = yield* once.turn(shop, never)
        yield* turn.start
        const answers = Politeness.documentAnswers(turn)
        yield* answers.fromNetwork("L1", 0, responded(503))
        yield* answers.fromBody("L1", 0, responded(503))
        yield* answers.fromPage("L1", 0, responded(503))
      }))
      assert.strictEqual(yield* holdOfShop(once), 1_000)
      // Two errors in a row: a backoff that doubles, from the second.
      const twice = yield* limits({ intervalMs: 0, backoffMs: 1_000, maxBackoffMs: 60_000 })
      yield* Effect.scoped(Effect.gen(function*() {
        const turn = yield* twice.turn(shop, never)
        yield* turn.start
        const answers = Politeness.documentAnswers(turn)
        yield* answers.fromNetwork("L1", 0, responded(503))
        yield* answers.fromPage("L1", 1, responded(503))
      }))
      assert.strictEqual(yield* holdOfShop(twice), 2_000)
    }))

  it.effect("holds the Site by the Retry-After of a response thrown away whose headers come after the page's response", () =>
    Effect.gen(function*() {
      // A 429 that asks for a critical client hint, whose headers come after
      // the page's 200 to the request sent again for it.
      const politeness = yield* honoring({ intervalMs: 0 })
      yield* Effect.scoped(Effect.gen(function*() {
        const turn = yield* politeness.turn(shop, never)
        yield* turn.start
        const answers = Politeness.documentAnswers(turn)
        yield* answers.fromPage("L1", 1, responded(200))
        yield* answers.fromNetwork("L1", 0, responded(429, "600"))
      }))
      assert.strictEqual(yield* holdOfShop(politeness), 600_000)
    }))

  it.effect("holds the Site once for one 503 whose body is read before the network's reports of the redirect before it", () =>
    Effect.gen(function*() {
      // A 302, then a 503 held as a PDF, whose body read comes before the
      // network's report of the 302, and before its own.
      const politeness = yield* limits({ intervalMs: 0, backoffMs: 1_000, maxBackoffMs: 60_000 })
      yield* Effect.scoped(Effect.gen(function*() {
        const turn = yield* politeness.turn(shop, never)
        yield* turn.start
        const answers = Politeness.documentAnswers(turn)
        yield* answers.fromBody("L1", 1, responded(503))
        yield* answers.fromNetwork("L1", 0, responded(302))
        yield* answers.fromNetwork("L1", 1, responded(503))
      }))
      assert.strictEqual(yield* holdOfShop(politeness), 1_000)
    }))

  it.effect("is told once of an error the network and the page read, however the first is stopped once it has begun", () =>
    Effect.gen(function*() {
      // As in `answeredOnce`'s test: the network's reader is stopped after each
      // number of its steps, and the page then reads the same answer. An answer
      // claimed is told, and told once: one error, a backoff of a second.
      for (let steps = 0; steps < 20; steps++) {
        const politeness = yield* limits({ intervalMs: 0, backoffMs: 1_000, maxBackoffMs: 60_000 })
        yield* Effect.scoped(Effect.gen(function*() {
          const turn = yield* politeness.turn(shop, never)
          yield* turn.start
          const answers = Politeness.documentAnswers(turn)
          const first = yield* Effect.forkChild(
            answers.fromNetwork("L1", 0, responded(503)).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
            { startImmediately: true }
          )
          for (let step = 0; step < steps; step++) yield* Effect.yieldNow
          yield* Fiber.interrupt(first)
          yield* answers.fromPage("L1", 0, responded(503))
        }))
        assert.strictEqual(yield* holdOfShop(politeness), 1_000, `stopped after ${steps} steps`)
      }
    }))
})
