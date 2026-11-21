// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Logger } from "effect"
import { within } from "../src/TimeLimit.ts"

describe("within", () => {
  it.live("reads the moment the limit ran out, after the operation's first steps armed nothing", () =>
    Effect.gen(function*() {
      let stoppedAfterMs: number | undefined
      const error = yield* Effect.flip(within(
        200,
        (limit) =>
          Effect.gen(function*() {
            // Synchronous work before the first wait, as a Playbook's lookup is, which runs before the timer is armed.
            const until = performance.now() + 150
            while (performance.now() < until) { /* busy */ }
            const startedAfterMs = yield* limit.since
            return yield* Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  stoppedAfterMs = limit.ranOutAfterMs()! - startedAfterMs
                })
              )
            )
          }),
        () => Effect.fail("timed out" as const)
      ))
      assert.strictEqual(error, "timed out")
      // The step ran the whole limit after its start, though it started 150 ms into the stopwatch: the timer is
      // armed after the operation's first steps, as `Effect.timeoutOrElse` arms it.
      assert.isAtLeast(stoppedAfterMs!, 195)
    }))

  it.live("fails with orElse once the limit runs out, however long orElse takes", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(within(
        5,
        () => Effect.sleep("20 millis").pipe(Effect.as(1)),
        () => Effect.sleep("50 millis").pipe(Effect.andThen(Effect.fail("timed out" as const)))
      ))
      assert.strictEqual(error, "timed out")
    }))

  it.live("logs that the time ran out once the operation is stopped, before its cleanup's waits end", () =>
    Effect.gen(function*() {
      const lines: Array<string> = []
      const logger = Logger.make(({ message }) => {
        lines.push(String(Array.isArray(message) ? message[0] : message))
      })
      // A cleanup that waits, as the Engine's does on the browser to close a page and its Session.
      yield* Effect.flip(within(
        10,
        () =>
          Effect.never.pipe(
            Effect.ensuring(Effect.sleep("5 millis").pipe(Effect.andThen(Effect.sync(() => lines.push("cleanup")))))
          ),
        () => Effect.fail("timed out" as const)
      )).pipe(Effect.provide(Logger.layer([logger])))
      yield* Effect.sleep("30 millis")
      assert.deepStrictEqual(lines, ["The request's time ran out", "cleanup"])
    }))

  it.live("keeps the timeout when the logger fails, or when the operation ends as the line is logged", () =>
    Effect.gen(function*() {
      const throwing = Logger.make(() => {
        throw new Error("the sink broke")
      })
      const thrown = yield* Effect.flip(
        within(10, () => Effect.never, () => Effect.fail("timed out" as const)).pipe(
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
            () => Deferred.await(failing),
            () => Effect.fail("timed out" as const)
          ).pipe(Effect.provide(Logger.layer([failingLogger])))
        )
        assert.strictEqual(failed, "timed out")
      }
    }))

  it.live("lets the operation do nothing more once the time ran out, even when the logger releases it", () =>
    Effect.gen(function*() {
      const done: Array<string> = []
      const release = yield* Deferred.make<void>()
      const releasing = Logger.make(() => {
        Deferred.doneUnsafe(release, Exit.void)
      })
      const error = yield* Effect.flip(
        within(
          10,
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
      const done: Array<string> = []
      const gate = yield* Deferred.make<void>()
      const calling = yield* Effect.forkChild(
        within(
          10_000,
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
      const done: Array<string> = []
      const gate = yield* Deferred.make<void>()
      const calling = yield* Effect.forkChild(
        Effect.withFiber((caller) =>
          within(
            10_000,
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

  it.live("logs that the time ran out when the operation's cleanup ends at once as it is stopped", () =>
    Effect.gen(function*() {
      const lines: Array<string> = []
      const logger = Logger.make(({ message }) => {
        lines.push(String(Array.isArray(message) ? message[0] : message))
      })
      const error = yield* Effect.flip(within(
        10,
        () => Effect.never.pipe(Effect.ensuring(Effect.sync(() => lines.push("cleanup")))),
        () => Effect.fail("timed out" as const)
      )).pipe(Effect.provide(Logger.layer([logger])))
      assert.strictEqual(error, "timed out")
      assert.sameMembers(lines, ["The request's time ran out", "cleanup"])
    }))

  it.live("keeps the exit of an operation that ended just before its limit", () =>
    Effect.gen(function*() {
      const failed = yield* Effect.flip(within(
        60,
        () => Effect.sleep("40 millis").pipe(Effect.andThen(Effect.fail("its own" as const))),
        () => Effect.fail("timed out" as const)
      ))
      assert.strictEqual(failed, "its own")
    }))

  it.live("gives the operation's result in time, and no moment it ran out", () =>
    Effect.gen(function*() {
      let ranOut: number | undefined = -1
      const result = yield* within(1000, (limit) =>
        Effect.sync(() => {
          ranOut = limit.ranOutAfterMs()
          return 1
        }), () => Effect.fail("timed out" as const))
      assert.strictEqual(result, 1)
      assert.isUndefined(ranOut)
    }))
})
