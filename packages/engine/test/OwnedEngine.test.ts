// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as Engine from "../src/Engine.ts"

const options = {
  ownerPath: "/owner",
  browser: { executablePath: "/browser", headless: true, screen: { width: 1920, height: 1080 }, environment: {} },
  locationDatabase: "/location.mmdb",
  allow: []
}
const decode = Schema.decodeUnknownEffect(Engine.OwnedOptions, { onExcessProperty: "error" })

it.effect.prop(
  "admits string allow lists for the real Guard to validate",
  [Schema.Array(Schema.String)],
  ([allow]) =>
    Effect.gen(function*() {
      const result = yield* decode({ ...options, allow })
      assert.deepStrictEqual(result.allow, allow)
    })
)

it.effect.prop(
  "refuses numeric allow entries at the owned Engine boundary",
  [Schema.Int],
  ([entry]) =>
    Effect.gen(function*() {
      assert.strictEqual((yield* decode({ ...options, allow: [entry] }).pipe(Effect.result))._tag, "Failure")
    })
)

it.effect.prop(
  "refuses caller recovery policy fields for every supplied string",
  [Schema.String],
  ([policy]) =>
    Effect.gen(function*() {
      assert.strictEqual((yield* decode({ ...options, recoveryPolicy: policy }).pipe(Effect.result))._tag, "Failure")
    })
)

it.effect("refuses missing Engine settings and inherited Browser lifetime relaxations", () =>
  Effect.gen(function*() {
    const { allow, locationDatabase, ...lifetime } = options
    for (
      const input of [
        { ...lifetime, allow },
        { ...lifetime, locationDatabase },
        { ...options, browser: { ...options.browser, webRtcPolicy: "default" } },
        { ...options, browser: { ...options.browser, arguments: ["--no-sandbox"] } },
        { ...options, userDataDirectory: "/unowned" }
      ]
    ) {
      assert.strictEqual((yield* decode(input).pipe(Effect.result))._tag, "Failure")
    }
  }))
