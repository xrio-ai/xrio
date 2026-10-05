// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as SessionPool from "../src/SessionPool.ts"

const options = {
  ownerPath: "/owner",
  browser: { executablePath: "/browser", headless: true, screen: { width: 1920, height: 1080 }, environment: {} }
}
const decode = Schema.decodeUnknownEffect(SessionPool.OwnedOptions, { onExcessProperty: "error" })
it.effect.prop(
  "admits only bounded integer owned Session Pool waits",
  [Schema.Int],
  ([timeout]) =>
    Effect.gen(function*() {
      const result = yield* decode({ ...options, retirementTimeoutMillis: timeout }).pipe(Effect.result)
      assert.strictEqual(result._tag, timeout >= 1 && timeout <= 60_000 ? "Success" : "Failure")
    })
)
it.effect.prop(
  "admits only positive integer owned Browser screen sizes",
  [Schema.Int],
  ([width]) =>
    Effect.gen(function*() {
      const result = yield* decode({ ...options, browser: { ...options.browser, screen: { width, height: 1080 } } })
        .pipe(Effect.result)
      assert.strictEqual(result._tag, width > 0 ? "Success" : "Failure")
    })
)
it.effect.prop(
  "refuses caller WebRTC policy fields at the owned Session Pool boundary",
  [Schema.String],
  ([policy]) =>
    Effect.gen(function*() {
      const result = yield* decode({ ...options, browser: { ...options.browser, webRtcPolicy: policy } }).pipe(
        Effect.result
      )
      assert.strictEqual(result._tag, "Failure")
    })
)
it.effect("refuses caller payload and launch arguments while admitting source settings", () =>
  Effect.gen(function*() {
    for (
      const input of [
        { ...options, userDataDirectory: "/unowned" },
        { ...options, browser: { ...options.browser, arguments: ["--user-data-dir=/unowned"] } },
        { ...options, proxySource: { url: "http://proxy.example", password: "unexpected" } }
      ]
    ) {
      assert.strictEqual((yield* decode(input).pipe(Effect.result))._tag, "Failure")
    }
    const configured = {
      ...options,
      proxySource: { url: "http://user-session-1:secret@proxy.example" },
      echoEndpoint: "http://echo.example"
    }
    assert.deepStrictEqual(yield* decode(configured), configured)
  }))
