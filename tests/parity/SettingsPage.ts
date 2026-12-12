// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import type { Connection } from "@xrio-dev/driver"
import { type Duration, Effect } from "effect"
import { browserEventBound } from "./Launch.ts"

/**
 * Opens the browser's own settings page `url` in the regular profile, waits
 * for its private settings API `api` (such as `settingsPrivate`), and returns
 * what `call`, a script that uses it, resolves to. The page changes the
 * regular profile as a person's settings do, through the same code. Its
 * target closes with the scope. It fails once `bound` has passed.
 */
export const callSettings = Effect.fn("SettingsPage.callSettings")(
  function*(
    connection: Connection.Connection,
    url: string,
    api: string,
    call: string,
    bound: Duration.Input = browserEventBound
  ) {
    return yield* Effect.gen(function*() {
      const { targetId } = yield* Effect.acquireRelease(
        connection.send("Target.createTarget", { url }),
        (created) => connection.send("Target.closeTarget", { targetId: created.targetId }).pipe(Effect.ignore)
      )
      const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId, flatten: true })
      const page = connection.attached(sessionId)
      while (true) {
        const { result } = yield* page.send("Runtime.evaluate", {
          expression: `typeof chrome === "object" && chrome.${api} !== undefined`,
          returnByValue: true
        })
        if (result.value === true) break
        yield* Effect.sleep("50 millis")
      }
      const { result, exceptionDetails } = yield* page.send("Runtime.evaluate", {
        expression: call,
        awaitPromise: true,
        returnByValue: true
      }, { timeout: bound })
      assert.isUndefined(exceptionDetails, exceptionDetails?.exception?.description)
      return result.value
    }).pipe(Effect.timeout(bound))
  }
)
