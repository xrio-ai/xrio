// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import { Effect, Option, Schema } from "effect"
import * as NodeStorageOwnership from "../src/NodeStorageOwnership.ts"

const root = { rootId: "0".repeat(32), rootPath: "/private/root" }

for (const rootPath of ["/" + "a".repeat(4096), "/" + "é".repeat(2048)]) {
  for (
    const request of [
      { ...root, rootPath, action: "initialize" as const },
      { ...root, rootPath, action: "create-run" as const, runId: "f".repeat(32) }
    ]
  ) {
    it.effect(`rejects an over-bound ${request.action} Root before execution (${rootPath.length} characters)`, () =>
      Effect.gen(function*() {
        const error = yield* NodeStorageOwnership.execute({ ownerPath: "/nonexistent/helper", request }).pipe(
          Effect.flip
        )
        assert.strictEqual(error._tag, "StorageOwnershipConfigurationError")
      }))
  }
}

for (const rootPath of ["/" + "a".repeat(4095), "/" + "é".repeat(2047) + "a"]) {
  it.effect(`admits a Root at the native byte bound (${rootPath.length} characters)`, () =>
    Effect.gen(function*() {
      const result = yield* Schema.decodeUnknownEffect(NodeStorageOwnership.CommandOptions)({
        ownerPath: "/nonexistent/helper",
        request: { ...root, rootPath, action: "initialize" }
      })
      assert.strictEqual(result.request.rootPath, rootPath)
    }))
}

it.effect("rejects malformed command configuration before starting any native command", () =>
  Effect.gen(function*() {
    const input = {
      ownerPath: "/nonexistent/xrio_browser_owner",
      request: { ...root, action: "initialize" as const, runId: "f".repeat(32) }
    }
    const error = yield* NodeStorageOwnership.execute(input).pipe(Effect.flip)
    assert.strictEqual(error._tag, "StorageOwnershipConfigurationError")
  }))

const options = {
  ownerPath: "/nonexistent/xrio_browser_owner",
  request: { ...root, action: "create-run" as const, runId: "f".repeat(32) }
}
const invalid = [
  { name: "relative helper", input: { ...options, ownerPath: "helper" } },
  { name: "NUL helper", input: { ...options, ownerPath: "/helper\0" } },
  { name: "unknown configuration field", input: { ...options, unknown: true } },
  { name: "unknown request field", input: { ...options, request: { ...options.request, unknown: true } } },
  { name: "unknown action", input: { ...options, request: { ...options.request, action: "sweep" } } },
  { name: "missing Run", input: { ...options, request: { ...root, action: "create-run" } } },
  ...[
    "",
    "/",
    "relative/root",
    "/private//root",
    "/private/./root",
    "/private/../root",
    "/private/root/",
    "/private/\0root"
  ]
    .map((rootPath) => ({
      name: `Root path ${JSON.stringify(rootPath)}`,
      input: { ...options, request: { ...options.request, rootPath } }
    })),
  ...["", "0".repeat(31), "0".repeat(33), "A".repeat(32), "0".repeat(32) + "\n", "0".repeat(31) + "\0"]
    .flatMap((identity) =>
      ["rootId", "runId"].map((field) => ({
        name: `${field} ${JSON.stringify(identity)}`,
        input: { ...options, request: { ...options.request, [field]: identity } }
      }))
    ),
  ...[0, -1, 1.5, NaN, Infinity, 60_001].map((timeoutMillis) => ({
    name: `timeout ${timeoutMillis}`,
    input: { ...options, timeoutMillis }
  }))
]

for (const { name, input } of invalid) {
  it.effect(`rejects ${name} at the command configuration seam`, () =>
    Effect.gen(function*() {
      const result = yield* Schema.decodeUnknownEffect(NodeStorageOwnership.CommandOptions, {
        onExcessProperty: "error"
      })(input).pipe(Effect.result)
      assert.strictEqual(result._tag, "Failure")
    }))
}

it.effect.prop(
  "validates generated native request identities",
  [Schema.String],
  ([identity]) =>
    Effect.sync(() => {
      const valid = identity.length === 32 &&
        identity.split("").every((character) => "0123456789abcdef".includes(character))
      const decode = Schema.decodeUnknownOption(NodeStorageOwnership.CommandOptions, { onExcessProperty: "error" })
      for (const field of ["rootId", "runId"]) {
        assert.strictEqual(
          Option.isSome(decode({ ...options, request: { ...options.request, [field]: identity } })),
          valid
        )
      }
    })
)

it.live("retains a valid command when the native helper cannot be executed", () =>
  Effect.gen(function*() {
    const error = yield* NodeStorageOwnership.execute({
      ownerPath: "/nonexistent/xrio_browser_owner",
      request: { ...root, action: "initialize" }
    }).pipe(Effect.flip)
    assert.strictEqual(error._tag, "StorageOwnershipRetainedError")
    assert.strictEqual(
      error.reason,
      process.platform === "linux"
        ? "The native storage command failed or was interrupted; retain its obligation"
        : "The native storage commands require Linux"
    )
  }))

it.effect.each(["discard-run", "acknowledge-discard"])(
  "validates exact unstarted command configuration for %s",
  (action) =>
    Effect.gen(function*() {
      const input = { ...options, request: { ...options.request, action } }
      const decoded = yield* Schema.decodeUnknownEffect(NodeStorageOwnership.CommandOptions)(input)
      assert.strictEqual(decoded.request.action, action)
      for (const request of [{ ...root, action }, { ...input.request, browserStatus: 0 }]) {
        const error = yield* Schema.decodeUnknownEffect(NodeStorageOwnership.CommandOptions, {
          onExcessProperty: "error"
        })({ ...input, request }).pipe(Effect.flip)
        assert.strictEqual(error._tag, "SchemaError")
      }
    })
)
