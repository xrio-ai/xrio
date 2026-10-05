// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as StorageOwnership from "../src/StorageOwnership.ts"

it.effect("admits a successful native root initialization", () =>
  Effect.gen(function*() {
    const output = new TextEncoder().encode(
      "{\"event\":\"storageOwnership\",\"outcome\":\"initialized\",\"errno\":0}\n"
    )
    assert.deepStrictEqual(yield* StorageOwnership.confirm("initialize", output, 0), { outcome: "initialized" })
  }))

const frame = (report: object) => new TextEncoder().encode(JSON.stringify(report) + "\n")
const initialized = { event: "storageOwnership", outcome: "initialized", errno: 0 }
const removed = { event: "storageOwnership", outcome: "removed", errno: 0, browserStatus: 9 }

it.effect.each<readonly [typeof StorageOwnership.Action.Type, object, object]>([
  ["check-root", { ...initialized, outcome: "owned" }, { outcome: "owned" }],
  ["create-run", { ...initialized, outcome: "created" }, { outcome: "created" }],
  ["check-run", { ...initialized, outcome: "owned" }, { outcome: "owned" }],
  ["check-completed-run", { ...removed, outcome: "completed" }, { outcome: "completed", browserStatus: 9 }]
])("admits the matching outcome for %s", ([action, report, expected]) =>
  Effect.gen(function*() {
    assert.deepStrictEqual(yield* StorageOwnership.confirm(action, frame(report), 0), expected)
  }))

it.effect.each<readonly [string, Uint8Array, number]>([
  ["missing frame", new Uint8Array(), 0],
  ["missing newline", frame(initialized).subarray(0, -1), 0],
  [
    "multiple frames",
    new TextEncoder().encode(JSON.stringify(initialized) + "\n" + JSON.stringify(initialized) + "\n"),
    0
  ],
  ["invalid UTF-8", Uint8Array.from([0xff, 10]), 0],
  ["oversized frame", new TextEncoder().encode(" ".repeat(256) + JSON.stringify(initialized) + "\n"), 0],
  ["wrong event", frame({ ...initialized, event: "writersStopped" }), 0],
  ["extra property", frame({ ...initialized, path: "/private/root" }), 0],
  ["wrong command outcome", frame({ ...initialized, outcome: "owned" }), 0],
  ["success with failure exit", frame(initialized), 2],
  ["retained with zero exit", frame({ ...initialized, outcome: "retained", errno: 13 }), 0],
  ["retained with unexpected exit", frame({ ...initialized, outcome: "retained", errno: 13 }), 7],
  ["retained without errno", frame({ event: "storageOwnership", outcome: "retained" }), 2],
  ["retained zero errno", frame({ ...initialized, outcome: "retained" }), 2],
  ["success with errno", frame({ ...initialized, errno: 13 }), 0],
  ["unexpected browser status", frame({ ...initialized, browserStatus: 9 }), 0]
])("retains uncertain or invalid command output: %s", ([, report, exitCode]) =>
  Effect.gen(function*() {
    const error = yield* StorageOwnership.confirm("initialize", report, exitCode).pipe(Effect.flip)
    assert.strictEqual(error._tag, "StorageOwnershipRetainedError")
    assert.strictEqual(error.errno, undefined)
  }))

it.effect.each([undefined, -1, 1.5, 65, 127, 128, 193, 255, 257, 65_536])(
  "rejects a missing or nonterminal persisted wait status %s",
  (browserStatus) =>
    Effect.gen(function*() {
      const error = yield* StorageOwnership.confirm("remove-run", frame({ ...removed, browserStatus }), 0).pipe(
        Effect.flip
      )
      assert.strictEqual(error._tag, "StorageOwnershipRetainedError")
    })
)

it.effect.prop("admits every ordinary Linux exit status from the independent wait-status contract", [
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
], ([exitCode]) =>
  Effect.gen(function*() {
    const browserStatus = exitCode * 256
    assert.deepStrictEqual(yield* StorageOwnership.confirm("remove-run", frame({ ...removed, browserStatus }), 0), {
      outcome: "removed",
      browserStatus
    })
  }))

it.effect.prop("admits every Linux termination signal, with and without the core flag", [
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
  Schema.Boolean
], ([signal, core]) =>
  Effect.gen(function*() {
    const browserStatus = signal + (core ? 128 : 0)
    assert.deepStrictEqual(yield* StorageOwnership.confirm("remove-run", frame({ ...removed, browserStatus }), 0), {
      outcome: "removed",
      browserStatus
    })
  }))

it.effect.prop(
  "does not accept arbitrary status integers as completion",
  [Schema.Int],
  ([browserStatus]) =>
    Effect.gen(function*() {
      const exited = new Set(Array.from({ length: 256 }, (_, code) => code * 256))
      const signaled = new Set(
        Array.from({ length: 64 }, (_, index) => index + 1).flatMap((signal) => [signal, signal + 128])
      )
      const result = yield* StorageOwnership.confirm("remove-run", frame({ ...removed, browserStatus }), 0).pipe(
        Effect.result
      )
      assert.strictEqual(result._tag, exited.has(browserStatus) || signaled.has(browserStatus) ? "Success" : "Failure")
    })
)

it.effect("keeps persisted browser failure separate from successful checked removal", () =>
  Effect.gen(function*() {
    const output = new TextEncoder().encode(
      "{\"event\":\"storageOwnership\",\"outcome\":\"removed\",\"errno\":0,\"browserStatus\":9}\n"
    )
    assert.deepStrictEqual(yield* StorageOwnership.confirm("remove-run", output, 0), {
      outcome: "removed",
      browserStatus: 9
    })
  }))

it.effect("admits status-free acknowledgment without claiming past writer completion", () =>
  Effect.gen(function*() {
    const output = new TextEncoder().encode(
      "{\"event\":\"storageOwnership\",\"outcome\":\"acknowledged\",\"errno\":0}\n"
    )
    assert.deepStrictEqual(yield* StorageOwnership.confirm("acknowledge-run", output, 0), { outcome: "acknowledged" })
  }))

it.effect("returns the native retained errno only with the matching failure exit", () =>
  Effect.gen(function*() {
    const output = new TextEncoder().encode("{\"event\":\"storageOwnership\",\"outcome\":\"retained\",\"errno\":13}\n")
    const error = yield* StorageOwnership.confirm("create-run", output, 2).pipe(Effect.flip)
    assert.strictEqual(error._tag, "StorageOwnershipRetainedError")
    assert.strictEqual(error.errno, 13)
  }))

it.effect.each(
  [
    ["discard-run", "discarded"],
    ["acknowledge-discard", "discard-acknowledged"]
  ] as const
)("admits status-free unstarted result for %s", ([actionText, outcome]) =>
  Effect.gen(function*() {
    const action = yield* Schema.decodeUnknownEffect(StorageOwnership.Action)(actionText)
    assert.deepStrictEqual(yield* StorageOwnership.confirm(action, frame({ ...initialized, outcome }), 0), { outcome })
    const error = yield* StorageOwnership.confirm(action, frame({ ...initialized, outcome, browserStatus: 0 }), 0).pipe(
      Effect.flip
    )
    assert.strictEqual(error._tag, "StorageOwnershipRetainedError")
  }))

it.effect.prop(
  "unstarted commands refuse every supplied browser status",
  [Schema.Int],
  ([browserStatus]) =>
    Effect.gen(function*() {
      for (
        const [action, outcome] of [["discard-run", "discarded"], [
          "acknowledge-discard",
          "discard-acknowledged"
        ]] as const
      ) {
        const error = yield* StorageOwnership.confirm(action, frame({ ...initialized, outcome, browserStatus }), 0)
          .pipe(Effect.flip)
        assert.strictEqual(error._tag, "StorageOwnershipRetainedError")
      }
    })
)

it.effect.each(
  [
    ["discard-run", "removed"],
    ["discard-run", "discard-acknowledged"],
    ["acknowledge-discard", "acknowledged"],
    ["acknowledge-run", "discard-acknowledged"]
  ] as const
)("rejects mismatched proof-family result for %s: %s", ([action, outcome]) =>
  Effect.gen(function*() {
    const error = yield* StorageOwnership.confirm(action, frame({ ...initialized, outcome }), 0).pipe(Effect.flip)
    assert.strictEqual(error._tag, "StorageOwnershipRetainedError")
  }))
