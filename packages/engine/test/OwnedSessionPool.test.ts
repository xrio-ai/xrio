// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import { CountryCode } from "@xrio/contract"
import { Effect, Schema } from "effect"
import * as SessionPool from "../src/SessionPool.ts"

const options = {
  ownerPath: "/owner",
  browser: { executablePath: "/browser", headless: true, screen: { width: 1920, height: 1080 }, environment: {} }
}
const decode = Schema.decodeUnknownEffect(SessionPool.OwnedOptions, { onExcessProperty: "error" })
const decodeFresh = Schema.decodeUnknownEffect(SessionPool.OwnedFreshOptions, { onExcessProperty: "error" })

it.effect.prop(
  "admits only bounded integer owned Fresh Exit IP waits",
  [Schema.Int],
  ([timeout]) =>
    Effect.gen(function*() {
      const result = yield* decodeFresh({ ...options, checkMaxWaitMillis: timeout }).pipe(Effect.result)
      assert.strictEqual(result._tag, timeout >= 1 && timeout <= 300_000 ? "Success" : "Failure")
    })
)

it.effect("admits both owned Fresh wait bounds and omission with a validated country", () =>
  Effect.gen(function*() {
    const country = yield* Schema.decodeEffect(CountryCode)("DE")
    assert.deepStrictEqual(yield* decodeFresh({ ...options, country }), { ...options, country })
    for (const checkMaxWaitMillis of [1, 300_000]) {
      const input = { ...options, country, checkMaxWaitMillis }
      assert.deepStrictEqual(yield* decodeFresh(input), input)
    }
    for (const checkMaxWaitMillis of [0, 300_001, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "50"]) {
      assert.strictEqual((yield* decodeFresh({ ...options, checkMaxWaitMillis }).pipe(Effect.result))._tag, "Failure")
    }
  }))

it.effect("refuses malformed owned Fresh countries and caller launch or duration fields", () =>
  Effect.gen(function*() {
    for (const country of ["", "de", "DEU", 42, null]) {
      assert.strictEqual((yield* decodeFresh({ ...options, country }).pipe(Effect.result))._tag, "Failure")
    }
    for (
      const input of [
        { ...options, browser: { ...options.browser, webRtcPolicy: "default" } },
        { ...options, browser: { ...options.browser, arguments: ["--proxy-bypass-list=*"] } },
        { ...options, userDataDirectory: "/unowned" },
        { ...options, checkMaxWait: "50 millis" },
        { ...options, proxySource: { url: "http://proxy.example", password: "unexpected" } }
      ]
    ) {
      assert.strictEqual((yield* decodeFresh(input).pipe(Effect.result))._tag, "Failure")
    }
  }))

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
