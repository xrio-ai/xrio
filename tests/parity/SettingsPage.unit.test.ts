// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Connection } from "@xrio-ai/driver"
import { type Answer, makeFakeBrowser, type SentCommand } from "@xrio-ai/driver/test/FakeBrowser"
import { Effect } from "effect"
import { callSettings } from "./SettingsPage.ts"

/** What a readiness read answers once the settings API is there. */
const ready = { result: { type: "boolean", value: true } }

/**
 * A browser that opens the settings page as target T1, answers the readiness
 * reads with `reads` in turn, then `true`, and the call with "called" only
 * once a read has answered `true`, refusing it before then. It counts the
 * readiness reads.
 */
const settingsBrowser = (reads: ReadonlyArray<Answer>) => {
  const left = [...reads]
  const state = { readinessReads: 0, ready: false }
  const browser = makeFakeBrowser((command: SentCommand): Answer | undefined => {
    switch (command.method) {
      case "Target.createTarget":
        return { result: { targetId: "T1" } }
      case "Target.attachToTarget":
        return { result: { sessionId: "S1" } }
      case "Target.closeTarget":
        return { result: { success: true } }
      case "Runtime.evaluate": {
        // The call waits for its promise; the readiness read does not.
        const params = command.params
        if (typeof params === "object" && params !== null && "awaitPromise" in params) {
          return state.ready
            ? { result: { result: { type: "string", value: "called" } } }
            : { error: { code: -32000, message: "the settings API is not there yet" } }
        }
        state.readinessReads++
        const answer = left.shift() ?? { result: ready }
        if ("result" in answer && JSON.stringify(answer.result) === JSON.stringify(ready)) state.ready = true
        return answer
      }
      default:
        return undefined
    }
  })
  return Effect.map(browser, (made) => ({ ...made, state }))
}
const destroyed: Answer = { error: { code: -32000, message: "Execution context was destroyed." } }

describe("callSettings", () => {
  // The target starts on about:blank, and a read the settings page's commit
  // cuts short is answered with this error.
  it.live("reads again when the settings page's commit replaces the document a read ran in", () =>
    Effect.gen(function*() {
      const browser = yield* settingsBrowser([destroyed, { result: { result: { type: "boolean", value: false } } }])
      const connection = yield* Connection.make(browser.transport)
      const value = yield* Effect.scoped(callSettings(connection, "chrome://settings/", "send", "call()"))
      assert.strictEqual(value, "called")
      assert.strictEqual(
        browser.state.readinessReads,
        3,
        "the destroyed read, the read before the API, and the one that finds it"
      )
    }))

  it.live("fails on any other error of the read", () =>
    Effect.gen(function*() {
      const browser = yield* settingsBrowser([{
        error: { code: -32000, message: "Cannot find context with specified id" }
      }])
      const connection = yield* Connection.make(browser.transport)
      const error = yield* Effect.flip(Effect.scoped(callSettings(connection, "chrome://settings/", "send", "call()")))
      assert.strictEqual(error._tag, "CdpProtocolError")
      assert.strictEqual(error.message, "Cannot find context with specified id")
    }))
})
