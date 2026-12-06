// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Duration, Effect, Exit, Option, Scope } from "effect"
import * as EngineRecordProcess from "./EngineRecordProcess.ts"

describe("EngineRecordProcess.spawned", () => {
  it.live(
    "ends a process that never prints, once a limit has cut off the wait for its first line and the scope closes",
    () =>
      Effect.gen(function*() {
        const scope = yield* Scope.make()
        const { child, firstLine } = yield* EngineRecordProcess.spawned(["-e", "setInterval(() => {}, 1_000)"]).pipe(
          Scope.provide(scope)
        )
        // Waited for in the start itself, as `start` once did, the line would hold this limit off for good.
        const line = yield* Deferred.await(firstLine).pipe(Effect.timeoutOption(Duration.millis(100)))
        assert.isTrue(Option.isNone(line))
        yield* Scope.close(scope, Exit.void)
        yield* EngineRecordProcess.exited(child).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(20),
            orElse: () => Effect.sync(() => assert.fail("the process's end: not within 20 s"))
          })
        )
        assert.strictEqual(child.signalCode, "SIGKILL")
      }),
    60_000
  )
})
