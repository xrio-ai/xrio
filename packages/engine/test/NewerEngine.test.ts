// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { passesOf } from "./NewerEngine.ts"

describe("passesOf", () => {
  it.live("waits until as many spans of its name have ended, and counts no other", () =>
    Effect.gen(function*() {
      const passes = passesOf("Module.pass")
      const pass = Effect.void.pipe(Effect.withSpan("Module.pass"))
      // Two passes, the second after a moment on the machine's clock, and another span beside them.
      yield* Effect.forkChild(
        pass.pipe(
          Effect.andThen(Effect.withSpan(Effect.void, "Module.other")),
          Effect.andThen(Effect.sleep("50 millis")),
          Effect.andThen(pass),
          Effect.provide(passes.layer)
        )
      )
      yield* passes.ended(2)
      assert.strictEqual(passes.count(), 2)
    }))

  it.live("fails once its wait has passed with fewer passes ended, naming how many", () =>
    Effect.gen(function*() {
      const passes = passesOf("Module.pass")
      yield* Effect.void.pipe(Effect.withSpan("Module.pass"), Effect.provide(passes.layer))
      const exit = yield* Effect.exit(passes.ended(2, 100))
      assert.isTrue(Exit.isFailure(exit))
      assert.include(
        String(Exit.isFailure(exit) ? exit.cause : ""),
        "1 of 2 passes of Module.pass had ended within 0.1 s"
      )
    }))
})
