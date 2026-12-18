// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Logger, Option, References, Scope } from "effect"
import { TestClock } from "effect/testing"
import * as Monotonic from "../src/Monotonic.ts"
import { until, within } from "../src/TimeLimit.ts"

/** The thread's next turn, after its timers and callbacks then due. */
const nextTurn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))

/** Holds the thread for `ms`, so that a timer due meanwhile has not fired as it ends, and gives "loaded". */
const busyFor = (ms: number) =>
  Effect.sync(() => {
    const endsAt = performance.now() + ms
    while (performance.now() < endsAt) { /* busy */ }
    return "loaded" as const
  })

/**
 * A clock whose time moves only when the test moves it, and whose timers
 * wake only as `advance` moves it past them, so that the test, and not the
 * machine's load, sets the order of an operation's steps and its timer.
 * `hold` moves the time on and wakes nothing, as a thread held that long
 * does, and `waiting` waits until as many timers as it is given wait, and
 * `waitingTurns` the same, in turns of the thread. With
 * `heldAfterFirstTimer`, the time moves on that far just as the first timer
 * is armed, waking nothing, as a thread held then does, and with
 * `heldInTheTurnAfterFirstTimer`, in the thread's next turn after it.
 */
const handSetClock = (heldAfterFirstTimer = 0, heldInTheTurnAfterFirstTimer = 0) => {
  let now = 0n
  let armed = 0
  let wakes = 0
  const timers = new Set<{ readonly at: bigint; readonly wake: () => void }>()
  const read = () => now
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => Number(now / 1_000_000n),
    currentTimeMillis: Effect.sync(() => Number(now / 1_000_000n)),
    currentTimeNanosUnsafe: read,
    currentTimeNanos: Effect.sync(read),
    monotonicTimeNanosUnsafe: read,
    monotonicTimeNanos: Effect.sync(read),
    sleep: (duration) =>
      Effect.callback<void>((resume) => {
        const timer = {
          at: now + BigInt(Math.round(Duration.toMillis(duration) * 1_000_000)),
          wake: () => resume(Effect.void)
        }
        timers.add(timer)
        if (armed++ === 0) {
          now += BigInt(heldAfterFirstTimer * 1_000_000)
          if (heldInTheTurnAfterFirstTimer > 0) {
            setImmediate(() => {
              now += BigInt(heldInTheTurnAfterFirstTimer * 1_000_000)
            })
          }
        }
        return Effect.sync(() => void timers.delete(timer))
      })
  }
  const hold = (ms: number) => {
    now += BigInt(ms * 1_000_000)
  }
  const advance = (ms: number) =>
    Effect.sync(() => {
      hold(ms)
      // A Set may lose the entry being visited.
      for (const timer of timers) {
        if (timer.at <= now) {
          timers.delete(timer)
          wakes++
          timer.wake()
        }
      }
    })
  // Once `count` timers wait, so that time moved after is time they see pass.
  const waiting = (count: number): Effect.Effect<void> =>
    Effect.suspend(() => timers.size >= count ? Effect.void : Effect.andThen(Effect.yieldNow, waiting(count)))
  // The same, in turns of the thread, for fibers that yield at every step.
  const waitingTurns = (count: number): Effect.Effect<void> =>
    Effect.suspend(() => timers.size >= count ? Effect.void : Effect.andThen(nextTurn, waitingTurns(count)))
  return { clock, hold, advance, waiting, waitingTurns, wakes: () => wakes }
}

/** An exit's value or error, compared as it is, without the trace the exit carries. */
const outcomeOf = <A, E>(exit: Exit.Exit<A, E>): A | E | string =>
  Exit.isSuccess(exit) ? exit.value : Option.getOrElse(Exit.findErrorOption(exit), () => String(exit.cause))

/**
 * The hand-set clock, whose next reading, once `wakeOnNextRead` is called,
 * moves the time on `heldMs` after it is read, and wakes the timers then
 * due in the thread's next turn, as Node wakes a timer. `wokenSince` says
 * whether a timer has woken since `wakeOnNextRead`.
 */
const wakesAfterARead = (heldMs: number) => {
  const { clock: base, hold, advance, waiting, wakes } = handSetClock()
  let wakeOnRead = false
  let woken = false
  const read = () => {
    const now = base.monotonicTimeNanosUnsafe()
    if (wakeOnRead) {
      wakeOnRead = false
      hold(heldMs)
      setImmediate(() => {
        const before = wakes()
        Effect.runSync(advance(0))
        if (wakes() > before) woken = true
      })
    }
    return now
  }
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe(),
    currentTimeMillis: base.currentTimeMillis,
    currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
    currentTimeNanos: base.currentTimeNanos,
    monotonicTimeNanosUnsafe: read,
    monotonicTimeNanos: Effect.sync(read),
    sleep: (duration) => base.sleep(duration)
  }
  const wakeOnNextRead = () => {
    wakeOnRead = true
    woken = false
  }
  return { clock, hold, waiting, wakeOnNextRead, wokenSince: () => woken }
}

/**
 * Runs, in a limit of 10 ms, an operation whose last step comes `endsAtMs`
 * into it and whose next reading of the clock, the one that judges its exit,
 * wakes the limit's timer in the thread's next turn, `heldMs` later. A fiber
 * yields to the others after so many steps: the operation's last step comes
 * at each place in that count in turn, for counts of 1 to 8 steps, so that
 * in some of them the timer wakes between the reading and the exit's
 * delivery. Gives each placement's outcome, the `afterMs` of each line it
 * logged, whether the timer woke before the exit was delivered, and how many
 * times `ranOut` ran.
 */
const placedAgainstTheTimer = (endsAtMs: number, heldMs: number) =>
  Effect.gen(function*() {
    const placements: Array<{
      readonly label: string
      readonly outcome: string
      readonly afterMs: ReadonlyArray<unknown>
      readonly wokenBeforeDelivery: boolean
      readonly ranOuts: number
    }> = []
    for (let stepsBeforeYield = 1; stepsBeforeYield <= 8; stepsBeforeYield++) {
      for (let steps = 0; steps <= 2 * stepsBeforeYield; steps++) {
        const owner = yield* Effect.scope
        const { clock, hold, waiting, wakeOnNextRead, wokenSince } = wakesAfterARead(heldMs)
        const afterMs: Array<unknown> = []
        const logger = Logger.make(({ fiber }) => {
          afterMs.push(fiber.getRef(References.CurrentLogAnnotations)["afterMs"])
        })
        let wokenBeforeDelivery = false
        let ranOuts = 0
        const loaded = yield* Deferred.make<void>()
        let work: Effect.Effect<void> = Effect.sync(() => {
          hold(endsAtMs)
          wakeOnNextRead()
        })
        for (let step = 0; step < steps; step++) work = Effect.andThen(work, Effect.void)
        const calling = yield* within(
          10,
          owner,
          () => Deferred.await(loaded).pipe(Effect.andThen(work), Effect.as("loaded" as const)),
          () => Effect.fail("timed out" as const),
          () => void ranOuts++
        ).pipe(
          Effect.ensuring(Effect.sync(() => {
            wokenBeforeDelivery = wokenSince()
          })),
          Effect.exit,
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(Clock.Clock, clock),
          Effect.provideService(References.MaxOpsBeforeYield, stepsBeforeYield),
          Effect.forkChild
        )
        // The timer armed, so that the reading wakes it rather than arming it late.
        yield* waiting(1)
        yield* Deferred.succeed(loaded, undefined)
        const exit = yield* Fiber.join(calling)
        // The timer, should it wake once the caller is answered, wakes now.
        for (let turn = 0; turn < 3; turn++) yield* nextTurn
        placements.push({
          label: `${stepsBeforeYield} ${steps}`,
          outcome: outcomeOf(exit),
          afterMs,
          wokenBeforeDelivery,
          ranOuts
        })
      }
    }
    return placements
  })

/** An operation that signals `started` as it starts, then waits for ever, its cleanup `cleanup`. */
const startsThenWaits = (started: Deferred.Deferred<void>, cleanup: Effect.Effect<void>) =>
  Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never), Effect.ensuring(cleanup))

describe("within", () => {
  // On the hand-set clock, so that the machine's load, which once held a hosted Windows runner's thread past the
  // timer's moment, cannot move the moment the limit runs out.
  it.effect("counts the operation's first steps, up to the first that waits, against its limit", () =>
    Effect.gen(function*() {
      const { clock, hold, advance, waiting } = handSetClock()
      const owner = yield* Effect.scope
      const loaded = yield* Deferred.make<void>()
      let ranOutAfterMs: number | undefined
      const calling = yield* within(
        200,
        owner,
        (limit) =>
          Effect.gen(function*() {
            // Synchronous work before the first wait, as a Playbook's lookup is: the thread held 150 ms, waking no
            // timer.
            yield* Effect.sync(() => hold(150))
            yield* Deferred.succeed(loaded, undefined)
            return yield* Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  ranOutAfterMs = limit.ranOutAfterMs()
                })
              )
            )
          }),
        () => Effect.fail("timed out" as const)
      ).pipe(Effect.flip, Effect.provideService(Clock.Clock, clock), Effect.forkChild)
      yield* Deferred.await(loaded)
      yield* waiting(1)
      // The limit runs out 200 ms after the call, the 150 ms of first steps included, and not 200 ms after them.
      yield* advance(49)
      for (let i = 0; i < 5; i++) yield* Effect.yieldNow
      assert.isUndefined(calling.pollUnsafe())
      yield* advance(1)
      for (let i = 0; i < 5; i++) yield* Effect.yieldNow
      assert.isDefined(calling.pollUnsafe())
      assert.strictEqual(yield* Fiber.join(calling), "timed out")
      assert.strictEqual(ranOutAfterMs, 200)
    }))

  it.effect("holds an operation to a deadline, what is left of it read as it starts, however long the caller was held", () =>
    Effect.gen(function*() {
      const owner = yield* Scope.make()
      const deadline = Monotonic.after(yield* Monotonic.now, 1_000)
      // The caller is held 350 ms between its reading of the clock and the call.
      yield* TestClock.adjust("350 millis")
      const calling = yield* until(deadline, owner, () => Effect.never, () => Effect.fail("timed out" as const)).pipe(
        Effect.flip,
        Effect.zip(Monotonic.now),
        Effect.forkChild
      )
      yield* TestClock.adjust("1 second")
      const [error, endedAt] = yield* Fiber.join(calling)
      assert.strictEqual(error, "timed out")
      assert.strictEqual(endedAt, deadline)
      yield* Scope.close(owner, Exit.void)
    }))

  it.effect("logs a deadline's limit in whole milliseconds, and as none when the deadline had passed as it started", () =>
    Effect.gen(function*() {
      const limits: Array<unknown> = []
      const logger = Logger.make(({ fiber }) => {
        limits.push(fiber.getRef(References.CurrentLogAnnotations)["limitMs"])
      })
      const owner = yield* Scope.make()
      // The caller is held between its reading of the clock and the call: 349.6 ms of 1,000, leaving 650.4, and then
      // 1,200 ms, past the deadline.
      for (const held of ["349600 micros", "1200 millis"] as const) {
        const deadline = Monotonic.after(yield* Monotonic.now, 1_000)
        yield* TestClock.adjust(held)
        const calling = yield* until(deadline, owner, () => Effect.never, () => Effect.fail("timed out" as const)).pipe(
          Effect.flip,
          Effect.provide(Logger.layer([logger])),
          Effect.forkChild
        )
        yield* TestClock.adjust("2 seconds")
        assert.strictEqual(yield* Fiber.join(calling), "timed out")
      }
      assert.deepStrictEqual(limits, [650, 0])
      yield* Scope.close(owner, Exit.void)
    }))

  it.effect("answers once the limit runs out, while the operation's cleanup goes on in its owner, which waits for it", () =>
    Effect.gen(function*() {
      const { clock, advance } = handSetClock()
      const owner = yield* Scope.make()
      const done: Array<string> = []
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      // A cleanup that waits, as closing a page and its Session can, held here until the gate opens.
      const calling = yield* within(
        10,
        owner,
        () =>
          startsThenWaits(started, Deferred.await(gate).pipe(Effect.andThen(Effect.sync(() => done.push("cleanup"))))),
        () => Effect.fail("timed out" as const)
      ).pipe(Effect.flip, Effect.provideService(Clock.Clock, clock), Effect.forkChild)
      yield* Deferred.await(started)
      yield* advance(10)
      assert.strictEqual(yield* Fiber.join(calling), "timed out")
      assert.deepStrictEqual(done, [])
      // The owner's close waits for the cleanup.
      const closing = yield* Effect.forkChild(Scope.close(owner, Exit.void))
      for (let i = 0; i < 5; i++) yield* Effect.yieldNow
      assert.isUndefined(closing.pollUnsafe())
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(closing)
      assert.deepStrictEqual(done, ["cleanup"])
    }))

  it.effect("leaves the cleanup to its owner for a caller stopped once the time has run out, as orElse gives the result", () =>
    Effect.gen(function*() {
      const { clock, advance } = handSetClock()
      const owner = yield* Scope.make()
      const done: Array<string> = []
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const answering = yield* Deferred.make<void>()
      const calling = yield* within(
        10,
        owner,
        () =>
          startsThenWaits(started, Deferred.await(gate).pipe(Effect.andThen(Effect.sync(() => done.push("cleanup"))))),
        // The result is being made when the caller is stopped.
        () => Deferred.succeed(answering, undefined).pipe(Effect.andThen(Effect.never))
      ).pipe(Effect.provideService(Clock.Clock, clock), Effect.forkChild)
      yield* Deferred.await(started)
      yield* advance(10)
      yield* Deferred.await(answering)
      yield* Fiber.interrupt(calling)
      // The caller ended without waiting for the cleanup, which its owner still holds.
      assert.deepStrictEqual(done, [])
      yield* Deferred.succeed(gate, undefined)
      yield* Scope.close(owner, Exit.void)
      assert.deepStrictEqual(done, ["cleanup"])
    }))

  it.effect("runs out only once its limit has passed on the monotonic clock, though a timer wakes early", () =>
    Effect.gen(function*() {
      const owner = yield* Effect.scope
      const base = yield* Clock.Clock
      // A clock whose timers wake a millisecond before the time they are given, as Node's can, rounding it, but
      // never at once, as no Node timer does.
      const early: Clock.Clock = {
        currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe(),
        currentTimeMillis: base.currentTimeMillis,
        currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
        currentTimeNanos: base.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: base.monotonicTimeNanos,
        sleep: (duration) => base.sleep(Duration.millis(Math.max(1, Duration.toMillis(duration) - 1)))
      }
      const calling = yield* within(10, owner, () => Effect.never, () => Effect.fail("timed out" as const)).pipe(
        Effect.flip,
        Effect.provideService(Clock.Clock, early),
        Effect.forkChild
      )
      yield* TestClock.adjust("9 millis")
      assert.isUndefined(calling.pollUnsafe())
      yield* TestClock.adjust("1 millis")
      assert.strictEqual(yield* Fiber.join(calling), "timed out")
    }))

  it.effect("leaves the cleanup to its owner for a caller stopped as the timer logs that the time ran out", () =>
    Effect.gen(function*() {
      const { clock, advance } = handSetClock()
      const owner = yield* Scope.make()
      const done: Array<string> = []
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const calling = yield* Effect.forkChild(Effect.withFiber((caller) =>
        within(
          10,
          owner,
          () =>
            startsThenWaits(
              started,
              Deferred.await(gate).pipe(Effect.andThen(Effect.sync(() => done.push("cleanup"))))
            ),
          () => Effect.fail("timed out" as const)
        ).pipe(
          // The caller is stopped from outside as the line is logged.
          Effect.provide(Logger.layer([Logger.make(() => caller.interruptUnsafe())])),
          Effect.provideService(Clock.Clock, clock)
        )
      ))
      yield* Deferred.await(started)
      yield* advance(10)
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(calling)))
      // The caller ended without waiting for the cleanup, which its owner still holds.
      assert.deepStrictEqual(done, [])
      yield* Deferred.succeed(gate, undefined)
      yield* Scope.close(owner, Exit.void)
      assert.deepStrictEqual(done, ["cleanup"])
    }))

  it.effect("waits for the cleanup of a caller stopped past its limit, as long as the timer has not fired", () =>
    Effect.gen(function*() {
      // The thread is held past the limit, so that the timer, due meanwhile, has not fired as the caller is stopped
      // from outside: after a wait, and in the operation's first steps, before any wait.
      for (const waitsFirst of [true, false]) {
        const { clock, hold, advance, waiting: timersWaiting } = handSetClock()
        const owner = yield* Scope.make()
        const done: Array<string> = []
        const waiting = yield* Deferred.make<void>()
        const cleaning = yield* Deferred.make<void>()
        const gate = yield* Deferred.make<void>()
        const calling = yield* Effect.forkChild(Effect.withFiber((caller) =>
          within(
            10,
            owner,
            () =>
              (waitsFirst
                ? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.sleep("5 millis")))
                : Effect.void).pipe(
                  Effect.andThen(Effect.sync(() => {
                    hold(waitsFirst ? 6 : 11)
                    caller.interruptUnsafe()
                  })),
                  Effect.andThen(Effect.never),
                  Effect.ensuring(
                    Deferred.succeed(cleaning, undefined).pipe(
                      Effect.andThen(Deferred.await(gate)),
                      Effect.andThen(Effect.sync(() => done.push("cleanup")))
                    )
                  )
                ),
            () => Effect.fail("timed out" as const)
          ).pipe(Effect.provideService(Clock.Clock, clock))
        ))
        if (waitsFirst) {
          yield* Deferred.await(waiting)
          // The limit's timer and the operation's own.
          yield* timersWaiting(2)
          yield* advance(5)
        }
        // Stopped from outside at 11 ms of a limit of 10, before the timer, which no step woke, fired: the caller
        // waits for the cleanup.
        yield* Deferred.await(cleaning)
        for (let i = 0; i < 5; i++) yield* Effect.yieldNow
        assert.isUndefined(calling.pollUnsafe(), String(waitsFirst))
        yield* Deferred.succeed(gate, undefined)
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(calling)), String(waitsFirst))
        assert.deepStrictEqual(done, ["cleanup"], String(waitsFirst))
        yield* Scope.close(owner, Exit.void)
      }
    }))

  it.effect("waits for the cleanup when the caller is stopped in the operation's first steps, though they outlast the limit", () =>
    Effect.gen(function*() {
      const { clock, hold } = handSetClock()
      const owner = yield* Scope.make()
      const done: Array<string> = []
      const gate = yield* Deferred.make<void>()
      const cleaning = yield* Deferred.make<void>()
      const calling = yield* Effect.forkChild(Effect.withFiber((caller) =>
        within(
          10,
          owner,
          () =>
            // The caller is stopped 1 ms into the limit, and the first steps then hold the thread past it.
            Effect.sync(() => {
              hold(1)
              caller.interruptUnsafe()
              hold(29)
            }).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Deferred.succeed(cleaning, undefined).pipe(
                  Effect.andThen(Deferred.await(gate)),
                  Effect.andThen(Effect.sync(() => done.push("cleanup")))
                )
              )
            ),
          () => Effect.fail("timed out" as const)
        ).pipe(Effect.provideService(Clock.Clock, clock))
      ))
      // Once the cleanup has begun, the caller, stopped while the operation had its time, still waits for it.
      yield* Deferred.await(cleaning)
      for (let i = 0; i < 5; i++) yield* Effect.yieldNow
      assert.isUndefined(calling.pollUnsafe())
      yield* Deferred.succeed(gate, undefined)
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(calling)))
      assert.deepStrictEqual(done, ["cleanup"])
      yield* Scope.close(owner, Exit.void)
    }))

  it.effect("waits for the cleanup of a caller stopped as the operation starts, though the scheduler yields at every step", () =>
    Effect.gen(function*() {
      const { clock, hold } = handSetClock()
      const owner = yield* Scope.make()
      const done: Array<string> = []
      const gate = yield* Deferred.make<void>()
      const cleaning = yield* Deferred.make<void>()
      const calling = yield* Effect.forkChild(Effect.withFiber((caller) =>
        within(
          10,
          owner,
          () =>
            // The caller is stopped 1 ms into the limit, and the first steps then hold the thread past it.
            Effect.sync(() => {
              hold(1)
              caller.interruptUnsafe()
              hold(29)
            }).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Deferred.succeed(cleaning, undefined).pipe(
                  Effect.andThen(Deferred.await(gate)),
                  Effect.andThen(Effect.sync(() => done.push("cleanup")))
                )
              )
            ),
          () => Effect.fail("timed out" as const)
        ).pipe(
          Effect.provideService(Clock.Clock, clock),
          // A yield after every step, so that one comes between the operation's fork and the race too.
          Effect.provideService(References.MaxOpsBeforeYield, 1)
        )
      ))
      yield* Deferred.await(cleaning)
      for (let i = 0; i < 5; i++) yield* Effect.yieldNow
      assert.isUndefined(calling.pollUnsafe())
      yield* Deferred.succeed(gate, undefined)
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(calling)))
      assert.deepStrictEqual(done, ["cleanup"])
      yield* Scope.close(owner, Exit.void)
    }))

  it.effect("keeps an exit made within its limit, though the timer wakes between the reading that judges it and its delivery", () =>
    Effect.gen(function*() {
      // Judged at 9 ms of 10, the timer woken at 10.
      const placements = yield* placedAgainstTheTimer(9, 1)
      for (const { label, outcome, afterMs, ranOuts } of placements) {
        assert.strictEqual(outcome, "loaded", label)
        assert.deepStrictEqual(afterMs, [], label)
        assert.strictEqual(ranOuts, 0, label)
      }
      assert.isTrue(placements.some(({ wokenBeforeDelivery }) => wokenBeforeDelivery))
    }))

  it.effect("logs an exit made past its limit at its own moment, though the timer wakes before it is delivered", () =>
    Effect.gen(function*() {
      // Judged at 11 ms of 10, the timer woken at 31.
      const placements = yield* placedAgainstTheTimer(11, 20)
      for (const { label, outcome, afterMs, ranOuts } of placements) {
        assert.strictEqual(outcome, "timed out", label)
        assert.deepStrictEqual(afterMs, [11], label)
        // Once, whichever of the exit's judgment and the timer's step comes first.
        assert.strictEqual(ranOuts, 1, label)
      }
      assert.isTrue(placements.some(({ wokenBeforeDelivery }) => wokenBeforeDelivery))
    }))

  it.effect("answers as its limit runs out while the cleanup of fibers the operation left running goes on", () =>
    Effect.gen(function*() {
      const { clock, hold, advance, waiting } = handSetClock()
      const owner = yield* Scope.make()
      const loaded = yield* Deferred.make<void>()
      const childStarted = yield* Deferred.make<void>()
      const cleaning = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const calling = yield* within(
        10,
        owner,
        () =>
          Effect.gen(function*() {
            // A fiber the operation starts and leaves running, whose cleanup waits for the gate.
            yield* Effect.forkChild(
              Deferred.succeed(childStarted, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(gate))))
              )
            )
            yield* Deferred.await(childStarted)
            yield* Deferred.await(loaded)
            hold(9)
            return "loaded" as const
          }),
        () => Effect.fail("timed out" as const)
      ).pipe(Effect.exit, Effect.provideService(Clock.Clock, clock), Effect.forkChild)
      yield* waiting(1)
      yield* Deferred.succeed(loaded, undefined)
      // The operation has returned, at 9 ms, and the fiber it left running is being stopped.
      yield* Deferred.await(cleaning)
      yield* advance(1)
      for (let i = 0; i < 100 && calling.pollUnsafe() === undefined; i++) yield* Effect.yieldNow
      const answered = calling.pollUnsafe()
      assert.isDefined(answered)
      assert.strictEqual(Exit.isSuccess(answered) ? outcomeOf(answered.value) : String(answered), "timed out")
      // The owner's close waits for that cleanup.
      const closing = yield* Effect.forkChild(Scope.close(owner, Exit.void))
      for (let i = 0; i < 5; i++) yield* Effect.yieldNow
      assert.isUndefined(closing.pollUnsafe())
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(closing)
    }))

  it.effect("does nothing of an operation that starts with none of its limit left", () =>
    Effect.gen(function*() {
      const owner = yield* Effect.scope
      // The thread is held 20 ms just as the limit's timer is armed, before the operation starts and before the
      // timer, now due, can fire.
      const { clock, advance } = handSetClock(20)
      let ran = false
      const calling = yield* within(10, owner, () =>
        Effect.sync(() => {
          ran = true
        }).pipe(Effect.andThen(Effect.never)), () => Effect.fail("timed out" as const)).pipe(
          Effect.flip,
          Effect.provideService(Clock.Clock, clock),
          Effect.forkChild
        )
      for (let i = 0; i < 5; i++) yield* Effect.yieldNow
      // The timer, due since the thread was held, fires once it can.
      yield* advance(0)
      assert.strictEqual(yield* Fiber.join(calling), "timed out")
      assert.isFalse(ran)
    }))

  it.effect("does nothing of an operation whose fiber starts with none of its limit left, however the scheduler turns", () =>
    Effect.gen(function*() {
      // The thread is held 20 ms in the turn after the limit's timer is armed, as another task's callback can hold
      // it, wherever the operation's fiber then is on its way to its first step.
      for (let stepsBeforeYield = 1; stepsBeforeYield <= 8; stepsBeforeYield++) {
        const owner = yield* Effect.scope
        const { clock, advance, waitingTurns } = handSetClock(0, 20)
        let startedAtMs: number | undefined
        const calling = yield* within(
          10,
          owner,
          ({ since }) =>
            since.pipe(
              Effect.map((ms) => {
                startedAtMs = ms
              }),
              Effect.andThen(Effect.never)
            ),
          () => Effect.fail("timed out" as const)
        ).pipe(
          Effect.flip,
          Effect.provideService(Clock.Clock, clock),
          Effect.provideService(References.MaxOpsBeforeYield, stepsBeforeYield),
          Effect.forkChild
        )
        yield* waitingTurns(1)
        // A few turns of the thread, the one that holds it among them, before the timer, now due, fires.
        for (let turn = 0; turn < 3; turn++) yield* nextTurn
        yield* advance(0)
        assert.strictEqual(yield* Fiber.join(calling), "timed out", `${stepsBeforeYield}`)
        if (startedAtMs !== undefined) assert.isBelow(startedAtMs, 10, `${stepsBeforeYield}`)
      }
    }))

  it.effect("lets the operation do nothing more once its timer has fired, though the logger releases it and the scheduler yields at every few steps", () =>
    Effect.gen(function*() {
      for (let stepsBeforeYield = 1; stepsBeforeYield <= 8; stepsBeforeYield++) {
        const owner = yield* Effect.scope
        const { clock, advance, waitingTurns } = handSetClock()
        const done: Array<string> = []
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const releasing = Logger.make(() => {
          Deferred.doneUnsafe(release, Exit.void)
        })
        const calling = yield* within(
          10,
          owner,
          () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(Effect.sync(() => done.push("late work"))),
              Effect.andThen(Effect.fail("refused" as const))
            ),
          () => Effect.fail("timed out" as const)
        ).pipe(
          Effect.flip,
          Effect.provide(Logger.layer([releasing])),
          Effect.provideService(Clock.Clock, clock),
          Effect.provideService(References.MaxOpsBeforeYield, stepsBeforeYield),
          Effect.forkChild
        )
        yield* Deferred.await(started)
        yield* waitingTurns(1)
        yield* advance(10)
        assert.strictEqual(yield* Fiber.join(calling), "timed out", `${stepsBeforeYield}`)
        for (let turn = 0; turn < 3; turn++) yield* nextTurn
        assert.deepStrictEqual(done, [], `${stepsBeforeYield}`)
      }
    }))

  it.effect("answers as its limit runs out while the owner's close, begun within it, waits for the operation's cleanup", () =>
    Effect.gen(function*() {
      const { clock, hold, advance, waitingTurns } = handSetClock()
      const owner = yield* Scope.make()
      const started = yield* Deferred.make<void>()
      const cleaning = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const calling = yield* within(
        10,
        owner,
        () =>
          startsThenWaits(started, Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(gate)))),
        () => Effect.fail("timed out" as const)
      ).pipe(Effect.exit, Effect.provideService(Clock.Clock, clock), Effect.forkChild)
      yield* Deferred.await(started)
      yield* waitingTurns(1)
      // The Engine stops at 9 ms: its close of the owner stops the operation, whose cleanup waits for the gate.
      hold(9)
      const closing = yield* Effect.forkChild(Scope.close(owner, Exit.void))
      yield* Deferred.await(cleaning)
      yield* advance(1)
      for (let turn = 0; turn < 10 && calling.pollUnsafe() === undefined; turn++) yield* nextTurn
      const answered = calling.pollUnsafe()
      assert.isDefined(answered)
      assert.strictEqual(Exit.isSuccess(answered) ? outcomeOf(answered.value) : String(answered), "timed out")
      assert.isUndefined(closing.pollUnsafe())
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(closing)
    }))

  it.effect("logs the timer's own moment when stopping the operation ends it at once", () =>
    Effect.gen(function*() {
      for (let stepsBeforeYield = 1; stepsBeforeYield <= 8; stepsBeforeYield++) {
        const owner = yield* Effect.scope
        const { clock, hold, advance, waitingTurns } = handSetClock()
        const afterMs: Array<unknown> = []
        const logger = Logger.make(({ fiber }) => {
          afterMs.push(fiber.getRef(References.CurrentLogAnnotations)["afterMs"])
        })
        const started = yield* Deferred.make<void>()
        let ranOutAfterMs: number | undefined
        const calling = yield* within(
          10,
          owner,
          (limit) =>
            // A cleanup that holds the thread 21 ms as the operation is stopped, before its exit.
            startsThenWaits(
              started,
              Effect.sync(() => {
                ranOutAfterMs = limit.ranOutAfterMs()
                hold(21)
              })
            ),
          () => Effect.fail("timed out" as const)
        ).pipe(
          Effect.flip,
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(Clock.Clock, clock),
          Effect.provideService(References.MaxOpsBeforeYield, stepsBeforeYield),
          Effect.forkChild
        )
        yield* Deferred.await(started)
        yield* waitingTurns(1)
        yield* advance(10)
        assert.strictEqual(yield* Fiber.join(calling), "timed out", `${stepsBeforeYield}`)
        for (let turn = 0; turn < 3; turn++) yield* nextTurn
        assert.strictEqual(ranOutAfterMs, 10, `${stepsBeforeYield}`)
        assert.deepStrictEqual(afterMs, [10], `${stepsBeforeYield}`)
      }
    }))

  it.effect("runs ranOut in the timer's step, before the operation's cleanup, and once for an exit judged past the limit", () =>
    Effect.gen(function*() {
      // The timer fires: ranOut reads the state as it was then, not as the cleanup leaves it.
      {
        const owner = yield* Effect.scope
        const { clock, advance, waiting } = handSetClock()
        let state = "loading"
        const read: Array<string> = []
        const started = yield* Deferred.make<void>()
        const calling = yield* within(
          10,
          owner,
          () => startsThenWaits(started, Effect.sync(() => void (state = "cleaned up"))),
          () => Effect.fail("timed out" as const),
          () => void read.push(state)
        ).pipe(Effect.flip, Effect.provideService(Clock.Clock, clock), Effect.forkChild)
        yield* Deferred.await(started)
        yield* waiting(1)
        yield* advance(10)
        assert.strictEqual(yield* Fiber.join(calling), "timed out")
        assert.deepStrictEqual(read, ["loading"])
      }
      // An exit made past the limit, before the timer could fire, whose judgment wakes the timer, now due, so
      // that the timer's step runs before the exit is delivered: ranOut runs once, as the exit is judged.
      {
        const owner = yield* Effect.scope
        const { clock, hold, advance, waiting } = handSetClock()
        let runs = 0
        const loaded = yield* Deferred.make<void>()
        const calling = yield* within(
          10,
          owner,
          () => Deferred.await(loaded).pipe(Effect.andThen(Effect.sync(() => hold(11)))),
          () => Effect.fail("timed out" as const),
          () => {
            runs++
            if (runs === 1) Effect.runSync(advance(0))
          }
        ).pipe(Effect.flip, Effect.provideService(Clock.Clock, clock), Effect.forkChild)
        yield* waiting(1)
        yield* Deferred.succeed(loaded, undefined)
        assert.strictEqual(yield* Fiber.join(calling), "timed out")
        for (let turn = 0; turn < 3; turn++) yield* nextTurn
        assert.strictEqual(runs, 1)
      }
      // An exit made past the limit, before the timer could fire: ranOut runs once, as the exit is judged.
      {
        const owner = yield* Effect.scope
        const { clock, hold, advance, waiting } = handSetClock()
        let runs = 0
        const loaded = yield* Deferred.make<void>()
        const calling = yield* within(
          10,
          owner,
          () => Deferred.await(loaded).pipe(Effect.andThen(Effect.sync(() => hold(11)))),
          () => Effect.fail("timed out" as const),
          () => void runs++
        ).pipe(Effect.flip, Effect.provideService(Clock.Clock, clock), Effect.forkChild)
        yield* waiting(1)
        yield* Deferred.succeed(loaded, undefined)
        const ended = yield* Fiber.join(calling)
        // The timer, due since, wakes and finds the exit judged.
        yield* advance(0)
        assert.strictEqual(ended, "timed out")
        assert.strictEqual(runs, 1)
      }
    }))

  it.live("fails with orElse once the limit runs out, however long orElse takes", () =>
    Effect.gen(function*() {
      const owner = yield* Effect.scope
      const error = yield* Effect.flip(within(
        5,
        owner,
        () => Effect.sleep("20 millis").pipe(Effect.as(1)),
        () => Effect.sleep("50 millis").pipe(Effect.andThen(Effect.fail("timed out" as const)))
      ))
      assert.strictEqual(error, "timed out")
    }))

  it.effect("logs that the time ran out once the operation is stopped, before its cleanup's waits end", () =>
    Effect.gen(function*() {
      const { clock, advance, waiting } = handSetClock()
      const owner = yield* Effect.scope
      const lines: Array<string> = []
      const logger = Logger.make(({ message }) => {
        lines.push(String(Array.isArray(message) ? message[0] : message))
      })
      const started = yield* Deferred.make<void>()
      const cleaning = yield* Deferred.make<void>()
      const cleaned = yield* Deferred.make<void>()
      // A cleanup that waits, as the Engine's does on the browser to close a page and its Session.
      const calling = yield* within(
        10,
        owner,
        () =>
          startsThenWaits(
            started,
            Deferred.succeed(cleaning, undefined).pipe(
              Effect.andThen(Effect.sleep("5 millis")),
              Effect.andThen(Effect.sync(() => lines.push("cleanup"))),
              Effect.andThen(Deferred.succeed(cleaned, undefined))
            )
          ),
        () => Effect.fail("timed out" as const)
      ).pipe(
        Effect.flip,
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(Clock.Clock, clock),
        Effect.forkChild
      )
      yield* Deferred.await(started)
      yield* advance(10)
      assert.strictEqual(yield* Fiber.join(calling), "timed out")
      yield* Deferred.await(cleaning)
      yield* waiting(1)
      yield* advance(5)
      yield* Deferred.await(cleaned)
      assert.deepStrictEqual(lines, ["The request's time ran out", "cleanup"])
    }))

  it.live("keeps the timeout when the logger fails, or when the operation ends as the line is logged", () =>
    Effect.gen(function*() {
      const owner = yield* Effect.scope
      const throwing = Logger.make(() => {
        throw new Error("the sink broke")
      })
      const thrown = yield* Effect.flip(
        within(10, owner, () => Effect.never, () => Effect.fail("timed out" as const)).pipe(
          Effect.provide(Logger.layer([throwing]))
        )
      )
      assert.strictEqual(thrown, "timed out")
      // A logger that lets the operation end as it receives the line.
      const release = yield* Deferred.make<void>()
      const releasing = Logger.make(() => {
        Deferred.doneUnsafe(release, Exit.void)
      })
      const released = yield* Effect.flip(
        within(
          10,
          owner,
          () => Deferred.await(release).pipe(Effect.as(1)),
          () => Effect.fail("timed out" as const)
        ).pipe(Effect.provide(Logger.layer([releasing])))
      )
      assert.strictEqual(released, "timed out")
      // Or fails, or dies, as it receives the line.
      for (const ending of [Exit.fail("blocked" as const), Exit.die(new Error("broken"))]) {
        const failing = yield* Deferred.make<never, "blocked">()
        const failingLogger = Logger.make(() => {
          Deferred.doneUnsafe(failing, ending)
        })
        const failed = yield* Effect.flip(
          within(
            10,
            owner,
            () => Deferred.await(failing),
            () => Effect.fail("timed out" as const)
          ).pipe(Effect.provide(Logger.layer([failingLogger])))
        )
        assert.strictEqual(failed, "timed out")
      }
    }))

  it.live("lets the operation do nothing more once the time ran out, even when the logger releases it", () =>
    Effect.gen(function*() {
      const owner = yield* Effect.scope
      const done: Array<string> = []
      const release = yield* Deferred.make<void>()
      const releasing = Logger.make(() => {
        Deferred.doneUnsafe(release, Exit.void)
      })
      const error = yield* Effect.flip(
        within(
          10,
          owner,
          () => Deferred.await(release).pipe(Effect.andThen(Effect.sync(() => done.push("late work")))),
          () => Effect.fail("timed out" as const)
        ).pipe(Effect.provide(Logger.layer([releasing])))
      )
      yield* Effect.sleep("20 millis")
      assert.strictEqual(error, "timed out")
      assert.deepStrictEqual(done, [])
    }))

  it.live("stops the operation, and awaits its cleanup, before the caller's own cleanup when stopped from outside", () =>
    Effect.gen(function*() {
      const owner = yield* Effect.scope
      const done: Array<string> = []
      const gate = yield* Deferred.make<void>()
      const calling = yield* Effect.forkChild(
        within(
          10_000,
          owner,
          () =>
            Deferred.await(gate).pipe(
              Effect.andThen(Effect.sync(() => done.push("late work"))),
              Effect.ensuring(Effect.sync(() => done.push("cleanup")))
            ),
          () => Effect.fail("timed out" as const)
        ).pipe(
          // The caller's cleanup, which would release the operation were it still running.
          Effect.onInterrupt(() =>
            Deferred.succeed(gate, undefined).pipe(Effect.andThen(Effect.sync(() => done.push("caller"))))
          )
        )
      )
      yield* Effect.sleep("20 millis")
      yield* Fiber.interrupt(calling)
      yield* Effect.sleep("20 millis")
      assert.deepStrictEqual(done, ["cleanup", "caller"])
    }))

  it.live("stops the operation when the caller is stopped during the operation's first steps", () =>
    Effect.gen(function*() {
      const owner = yield* Effect.scope
      const done: Array<string> = []
      const gate = yield* Deferred.make<void>()
      const calling = yield* Effect.forkChild(
        Effect.withFiber((caller) =>
          within(
            10_000,
            owner,
            () =>
              // Its first step, run as it is started, stops the caller, as an abort from a logger there would.
              Effect.sync(() => caller.interruptUnsafe()).pipe(
                Effect.andThen(Deferred.await(gate)),
                Effect.andThen(Effect.sync(() => done.push("late work")))
              ),
            () => Effect.fail("timed out" as const)
          )
        ).pipe(
          Effect.onInterrupt(() =>
            Deferred.succeed(gate, undefined).pipe(Effect.andThen(Effect.sync(() => done.push("caller"))))
          )
        )
      )
      yield* Fiber.await(calling)
      yield* Effect.sleep("20 millis")
      assert.deepStrictEqual(done, ["caller"])
    }))

  it.effect("logs that the time ran out when the operation's cleanup ends at once as it is stopped", () =>
    Effect.gen(function*() {
      const { clock, advance } = handSetClock()
      const owner = yield* Effect.scope
      const lines: Array<string> = []
      const logger = Logger.make(({ message }) => {
        lines.push(String(Array.isArray(message) ? message[0] : message))
      })
      const started = yield* Deferred.make<void>()
      const cleaned = yield* Deferred.make<void>()
      const calling = yield* within(
        10,
        owner,
        () =>
          startsThenWaits(
            started,
            Effect.sync(() => void lines.push("cleanup")).pipe(Effect.andThen(Deferred.succeed(cleaned, undefined)))
          ),
        () => Effect.fail("timed out" as const)
      ).pipe(
        Effect.flip,
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(Clock.Clock, clock),
        Effect.forkChild
      )
      yield* Deferred.await(started)
      yield* advance(10)
      assert.strictEqual(yield* Fiber.join(calling), "timed out")
      // The cleanup goes on in the owner, after the answer or before it.
      yield* Deferred.await(cleaned)
      assert.sameMembers(lines, ["The request's time ran out", "cleanup"])
    }))

  it.live("gives orElse's result for an operation that ended past its limit, before the timer could fire", () =>
    Effect.gen(function*() {
      const owner = yield* Effect.scope
      for (
        const late of [
          // After a wait, as a page's read is.
          Effect.sleep("5 millis").pipe(Effect.andThen(busyFor(30))),
          // In the operation's first steps.
          busyFor(30)
        ]
      ) {
        const ended = yield* within(10, owner, () => late, () => Effect.fail("timed out" as const)).pipe(Effect.flip)
        assert.strictEqual(ended, "timed out")
      }
    }))

  // This case and the next run on the hand-set clock. On the machine's, in a run on a hosted Windows runner, the
  // limit's own line put the end of this case's 40 ms sleep, or its timer, at 322 ms of its 300 ms limit, and the
  // case at 476 ms: a thread held that long, whose exit `within` rightly counts as the limit's.
  it.effect("keeps the exit of an operation that ended before its limit, a failure included", () =>
    Effect.gen(function*() {
      const { clock, advance, waiting } = handSetClock()
      const owner = yield* Effect.scope
      const calling = yield* within(
        300,
        owner,
        () => Effect.sleep("40 millis").pipe(Effect.andThen(Effect.fail("its own" as const))),
        () => Effect.fail("timed out" as const)
      ).pipe(Effect.flip, Effect.provideService(Clock.Clock, clock), Effect.forkChild)
      // The limit's timer and the operation's sleep.
      yield* waiting(2)
      yield* advance(40)
      assert.strictEqual(yield* Fiber.join(calling), "its own")
    }))

  it.effect("gives the operation's result in time, and no moment it ran out", () =>
    Effect.gen(function*() {
      const { clock } = handSetClock()
      const owner = yield* Effect.scope
      let ranOut: number | undefined = -1
      const result = yield* within(1000, owner, (limit) =>
        Effect.sync(() => {
          ranOut = limit.ranOutAfterMs()
          return 1
        }), () => Effect.fail("timed out" as const)).pipe(Effect.provideService(Clock.Clock, clock))
      assert.strictEqual(result, 1)
      assert.isUndefined(ranOut)
    }))
})
