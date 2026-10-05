// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as NodeBrowserOwner from "../src/NodeBrowserOwner.ts"

const options: typeof NodeBrowserOwner.LaunchOptions.Type = {
  ownerPath: "/nonexistent/xrio_browser_owner",
  executablePath: "/nonexistent/chrome",
  arguments: [],
  environment: {}
}

const ownedRun = { rootId: "0".repeat(32), rootPath: "/private/root", runId: "f".repeat(32) }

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
  { name: "unknown launch property", input: { ...options, unrecognized: true } },
  ...["", "f".repeat(31), "f".repeat(33), "A".repeat(32), "0".repeat(31) + "\0"].flatMap((identity) =>
    ["rootId", "runId"].map((field) => ({
      name: `invalid owned ${field} ${JSON.stringify(identity)}`,
      input: { ...options, ownedRun: { ...ownedRun, [field]: identity } }
    }))
  ),
  ...[
    "",
    "/",
    "relative/root",
    "/private//root",
    "/private/./root",
    "/private/../root",
    "/private/root/",
    "/private/\0root",
    "/" + "a".repeat(4096),
    "/" + "é".repeat(2048)
  ]
    .map((rootPath) => ({
      name: `invalid owned root path ${JSON.stringify(rootPath)}`,
      input: { ...options, ownedRun: { ...ownedRun, rootPath } }
    })),
  {
    name: "owned identity final line terminator",
    input: { ...options, ownedRun: { ...ownedRun, rootId: "0".repeat(32) + "\n" } }
  },
  { name: "unknown owned Run property", input: { ...options, ownedRun: { ...ownedRun, unrecognized: true } } }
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

it.effect.prop(
  "admits only canonical owned identities before attempting native spawn",
  [Schema.String],
  ([identity]) =>
    Effect.scoped(Effect.gen(function*() {
      for (const field of ["rootId", "runId"]) {
        const error = yield* Effect.flip(
          NodeBrowserOwner.launch({ ...options, ownedRun: { ...ownedRun, [field]: identity } })
        )
        assert.strictEqual(error._tag, "BrowserOwnerLaunchError")
        assert.strictEqual(
          error.message,
          /^[0-9a-f]{32}$/.test(identity)
            ? process.platform === "linux"
              ? "Could not spawn the native owner"
              : "The native browser owner requires Linux"
            : "Invalid native owner launch configuration"
        )
      }
    }))
)

it.effect.prop(
  "validates assembled absolute Root paths before spawn",
  [Schema.Array(Schema.String)],
  ([components]) =>
    Effect.scoped(Effect.gen(function*() {
      const rootPath = "/" + components.join("/")
      const parts = rootPath.slice(1).split("/")
      const valid = !rootPath.includes("\0") && Buffer.byteLength(rootPath, "utf8") <= 4_096 &&
        parts.every((value) => value !== "" && value !== "." && value !== "..")
      const error = yield* Effect.flip(NodeBrowserOwner.launch({ ...options, ownedRun: { ...ownedRun, rootPath } }))
      assert.strictEqual(error._tag, "BrowserOwnerLaunchError")
      assert.strictEqual(
        error.message,
        valid
          ? process.platform === "linux"
            ? "Could not spawn the native owner"
            : "The native browser owner requires Linux"
          : "Invalid native owner launch configuration"
      )
    }))
)
