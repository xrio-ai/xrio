// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as StorageRecovery from "../src/StorageRecovery.ts"
import * as StorageState from "../src/StorageState.ts"

const temporaryState = Effect.fn("StorageRecoveryTest.temporaryState")(() =>
  Effect.acquireRelease(
    Effect.promise(async () => realpath(await mkdtemp(join(tmpdir(), "xrio-recovery-")))),
    (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true }))
  )
)
const extra = { ownerPath: "/owner", rootPath: "/unowned" }
describe.skipIf(process.getuid === undefined)("storage recovery admission", () => {
  it.effect.each([
    { ownerPath: "owner" },
    { ownerPath: "/owner\0" },
    extra
  ])("refuses invalid options before native admission %#", (options) =>
    Effect.scoped(Effect.gen(function*() {
      const state = yield* StorageState.make({ directory: yield* temporaryState() })
      const run = yield* state.reserve()
      const error = yield* StorageRecovery.run(options).pipe(
        Effect.provideService(StorageState.StorageState, state),
        Effect.flip
      )
      assert.strictEqual(error._tag, "StorageRecoveryConfigurationError")
      assert.deepStrictEqual(yield* state.list(), [{ ...run, phase: "Reserved" }])
    })))
})

const run = {
  rootId: "0123456789abcdef0123456789abcdef",
  rootPath: "/private/browser-storage-0123456789abcdef0123456789abcdef",
  runId: "fedcba9876543210fedcba9876543210"
}
const decode = Schema.decodeUnknownEffect(StorageRecovery.Outcome, { onExcessProperty: "error" })

it.effect.skipIf(process.platform === "linux" || process.getuid === undefined)(
  "refuses unsupported recovery hosts",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const state = yield* StorageState.make({ directory: yield* temporaryState() })
      const error = yield* StorageRecovery.run({ ownerPath: "/owner" }).pipe(
        Effect.provideService(StorageState.StorageState, state),
        Effect.flip
      )
      assert.strictEqual(error._tag, "StorageRecoveryConfigurationError")
      assert.deepStrictEqual(yield* state.list(), [])
    }))
)

it.effect("keeps resolved status separate from state-only resolution", () =>
  Effect.gen(function*() {
    assert.deepStrictEqual(yield* decode({ _tag: "Resolved", run, browserStatus: 9 }), {
      _tag: "Resolved",
      run,
      browserStatus: 9
    })
    assert.deepStrictEqual(yield* decode({ _tag: "ResolvedElsewhere", run }), { _tag: "ResolvedElsewhere", run })
    assert.strictEqual(
      (yield* decode({ _tag: "ResolvedElsewhere", run, browserStatus: 0 }).pipe(Effect.result))._tag,
      "Failure"
    )
  }))
it.effect("reports a positively observed discard without a browser status", () =>
  Effect.gen(function*() {
    assert.deepStrictEqual(yield* decode({ _tag: "Discarded", run }), { _tag: "Discarded", run })
    assert.strictEqual(
      (yield* decode({ _tag: "Discarded", run, browserStatus: 0 }).pipe(Effect.result))._tag,
      "Failure"
    )
  }))
it.effect("admits only declared retained error tags", () =>
  Effect.gen(function*() {
    for (
      const errorTag of [
        "UnstartedRun",
        "StorageStateUnavailable",
        "StorageOwnershipRetainedError",
        "StorageOwnershipConfigurationError"
      ]
    ) {
      assert.strictEqual(
        (yield* decode({ _tag: "Retained", record: { ...run, phase: "Reserved" }, errorTag }).pipe(Effect.result))._tag,
        "Success"
      )
    }
  }))
it.effect("rejects ambiguous or extra recovery fields", () =>
  Effect.gen(function*() {
    for (
      const value of [
        { _tag: "Resolved", run },
        { _tag: "Resolved", run, browserStatus: 0, path: "/unowned" },
        { _tag: "Resolved", run: { ...run, phase: "LaunchRequested" }, browserStatus: 0 },
        { _tag: "Retained", record: { ...run, phase: "Reserved", browserStatus: 0 }, errorTag: "UnstartedRun" },
        { _tag: "Retained", record: { ...run, phase: "Reserved" } },
        { _tag: "Retained", record: { ...run, phase: "Reserved" }, errorTag: "UnstartedRun", reason: "private payload" }
      ]
    ) assert.strictEqual((yield* decode(value).pipe(Effect.result))._tag, "Failure")
  }))
it.effect.prop("validates nested observed terminal status", [Schema.Int], ([browserStatus]) =>
  Effect.gen(function*() {
    const ordinary = new Set(Array.from({ length: 256 }, (_, code) => code * 256))
    const signaled = new Set(
      Array.from({ length: 64 }, (_, index) => index + 1).flatMap((signal) => [signal, signal + 128])
    )
    const result = yield* decode({ _tag: "Resolved", run, browserStatus }).pipe(Effect.result)
    assert.strictEqual(result._tag, ordinary.has(browserStatus) || signaled.has(browserStatus) ? "Success" : "Failure")
  }))
it.effect.prop(
  "validates the retained phase without inventing status",
  [Schema.String],
  ([phase]) =>
    Effect.gen(function*() {
      const record = phase === "RemovalRecorded" ? { ...run, phase, browserStatus: 0 } : { ...run, phase }
      const result = yield* decode({ _tag: "Retained", record, errorTag: "StorageStateUnavailable" }).pipe(
        Effect.result
      )
      assert.strictEqual(
        result._tag,
        ["Reserved", "LaunchRequested", "RemovalRecorded", "DiscardRecorded"].includes(phase) ? "Success" : "Failure"
      )
    })
)
it.effect.prop(
  "validates retained error tags without accepting payload strings",
  [Schema.String],
  ([errorTag]) =>
    Effect.gen(function*() {
      const result = yield* decode({ _tag: "Retained", record: { ...run, phase: "Reserved" }, errorTag }).pipe(
        Effect.result
      )
      assert.strictEqual(
        result._tag,
        [
            "UnstartedRun",
            "StorageStateUnavailable",
            "StorageOwnershipRetainedError",
            "StorageOwnershipConfigurationError"
          ].includes(errorTag)
          ? "Success"
          : "Failure"
      )
    })
)
it.effect.prop(
  "admits only absolute NUL-free recovery executables",
  [Schema.String],
  ([ownerPath]) =>
    Effect.gen(function*() {
      const result = yield* Schema.decodeUnknownEffect(StorageRecovery.Options, { onExcessProperty: "error" })({
        ownerPath
      }).pipe(Effect.result)
      assert.strictEqual(result._tag, ownerPath.startsWith("/") && !ownerPath.includes("\0") ? "Success" : "Failure")
    })
)
