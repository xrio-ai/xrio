// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import type { Connection } from "@xrio-ai/driver"
import { Effect } from "effect"
import { browserEventBound } from "./Launch.ts"

/** Chromium's answer to an evaluation whose document was replaced while it ran. */
const contextDestroyed = "Execution context was destroyed."

/**
 * Opens the browser's own settings page `url` in the regular profile, waits
 * for its private settings API `api` (such as `settingsPrivate`), and returns
 * what `call`, a script that uses it, resolves to. The page changes the
 * regular profile as a person's settings do, through the same code. Its
 * target closes with the scope.
 */
export const callSettings = Effect.fn("SettingsPage.callSettings")(
  function*(connection: Connection.Connection, url: string, api: string, call: string) {
    const { targetId } = yield* Effect.acquireRelease(
      connection.send("Target.createTarget", { url }),
      (created) => connection.send("Target.closeTarget", { targetId: created.targetId }).pipe(Effect.ignore)
    )
    const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId, flatten: true })
    const page = connection.attached(sessionId)
    while (true) {
      const ready = yield* page.send("Runtime.evaluate", {
        expression: `typeof chrome === "object" && chrome.${api} !== undefined`,
        returnByValue: true
      }).pipe(
        Effect.map(({ result }) => result.value === true),
        // The target starts on about:blank, and the settings page's commit
        // replaces that document: a read the commit cuts short is answered
        // with this error, and the page is not ready yet.
        Effect.catchIf(
          (error) => error._tag === "CdpProtocolError" && error.message === contextDestroyed,
          () => Effect.succeed(false)
        )
      )
      if (ready) break
      yield* Effect.sleep("50 millis")
    }
    const { result, exceptionDetails } = yield* page.send("Runtime.evaluate", {
      expression: call,
      awaitPromise: true,
      returnByValue: true
    })
    assert.isUndefined(exceptionDetails, exceptionDetails?.exception?.description)
    return result.value
  },
  Effect.timeout(browserEventBound)
)
