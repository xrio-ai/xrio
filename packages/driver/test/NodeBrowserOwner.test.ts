// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import * as NodeBrowserOwner from "../src/NodeBrowserOwner.ts"

const options: typeof NodeBrowserOwner.LaunchOptions.Type = {
  ownerPath: "/nonexistent/xrio_browser_owner",
  executablePath: "/nonexistent/chrome",
  arguments: [],
  environment: {}
}

const invalid = [
  { name: "relative owner path", input: { ...options, ownerPath: "xrio_browser_owner" } },
  { name: "relative browser path", input: { ...options, executablePath: "chrome" } },
  { name: "NUL argument", input: { ...options, arguments: ["\0"] } },
  { name: "empty environment key", input: { ...options, environment: { "": "value" } } },
  { name: "equals sign in environment key", input: { ...options, environment: { "BAD=NAME": "value" } } },
  { name: "NUL environment value", input: { ...options, environment: { LANG: "\0" } } },
  ...[0, -1, 1.5, Infinity, NaN, 3_600_001].map((readyTimeoutMillis) => ({
    name: `invalid ready wait ${readyTimeoutMillis}`,
    input: { ...options, readyTimeoutMillis }
  })),
  { name: "unknown launch property", input: { ...options, unrecognized: true } }
]

for (const { name, input } of invalid) {
  it.effect(`rejects ${name} before spawning`, () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(NodeBrowserOwner.launch(input))
      assert.strictEqual(error._tag, "BrowserOwnerLaunchError")
      assert.strictEqual(error.message, "Invalid native owner launch configuration")
    }))
}

it.live("reports unsupported hosts or a missing native executable as typed launch failure", () =>
  Effect.gen(function*() {
    const error = yield* Effect.flip(NodeBrowserOwner.launch(options))
    assert.strictEqual(error._tag, "BrowserOwnerLaunchError")
    assert.strictEqual(
      error.message,
      process.platform === "linux" ? "Could not spawn the native owner" : "The native browser owner requires Linux"
    )
  }))
