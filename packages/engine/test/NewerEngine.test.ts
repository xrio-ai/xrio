// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit } from "effect"
import { passesOf } from "./NewerEngine.ts"

describe("passesOf", () => {
  it.live("counts a pass once it has ended, and no span of another name", () =>
    Effect.gen(function*() {
      const passes = passesOf("Module.pass")
      const begun = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      // A pass that ends at once, then one held open until the case lets it go.
      yield* Effect.forkChild(
        Effect.void.pipe(
          Effect.withSpan("Module.pass"),
          Effect.andThen(
            Deferred.succeed(begun, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.withSpan("Module.pass")
            )
          ),
          Effect.provide(passes.layer)
        )
      )
      yield* Deferred.await(begun)
      // Another span ends while the second pass is open: neither is counted.
      yield* Effect.void.pipe(Effect.withSpan("Module.other"), Effect.provide(passes.layer))
      assert.strictEqual(passes.count(), 1)
      yield* Deferred.succeed(release, undefined)
      yield* passes.ended(2)
      assert.strictEqual(passes.count(), 2)
    }))

  it.live("fails once its wait has passed with fewer passes ended, naming how many", () =>
    Effect.gen(function*() {
      const passes = passesOf("Module.pass")
      yield* Effect.void.pipe(
        Effect.withSpan("Module.pass"),
        Effect.andThen(Effect.withSpan(Effect.void, "Module.other")),
        Effect.provide(passes.layer)
      )
      const exit = yield* Effect.exit(passes.ended(2, 100))
      assert.isTrue(Exit.isFailure(exit))
      assert.include(
        String(Exit.isFailure(exit) ? exit.cause : ""),
        "1 of 2 passes of Module.pass had ended within 0.1 s"
      )
    }))
})
