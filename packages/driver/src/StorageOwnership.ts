// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"

/** Native storage admission or command completion is uncertain; retain the obligation. */
export class StorageOwnershipRetainedError extends Schema.TaggedError<StorageOwnershipRetainedError>()(
  "StorageOwnershipRetainedError",
  { reason: Schema.String, errno: Schema.optionalKey(Schema.Natural) }
) {}

/** A native storage command. Completion and acknowledgment have different meanings. */
export const Action = Schema.Literals([
  "initialize",
  "check-root",
  "create-run",
  "check-run",
  "check-completed-run",
  "remove-run",
  "acknowledge-run",
  "discard-run",
  "acknowledge-discard"
])

/** Canonical persisted Linux terminal wait status; it is not live writer authority. */
export const TerminalStatus = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 65_535 }),
  Schema.makeFilter((value) => value % 256 === 0 || (value < 256 && value % 128 >= 1 && value % 128 <= 64))
)
const Success = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literals(["initialized", "owned", "created", "acknowledged", "discarded", "discard-acknowledged"])
  }),
  Schema.Struct({ outcome: Schema.Literals(["completed", "removed"]), browserStatus: TerminalStatus })
])

/** A confirmed native result. Discard and acknowledgment carry no browser status. */
export type Result = typeof Success.Type

const Report = Schema.Union([
  Schema.Struct({
    event: Schema.Literal("storageOwnership"),
    outcome: Schema.Literals(["initialized", "owned", "created", "acknowledged", "discarded", "discard-acknowledged"]),
    errno: Schema.Literal(0)
  }),
  Schema.Struct({
    event: Schema.Literal("storageOwnership"),
    outcome: Schema.Literals(["completed", "removed"]),
    errno: Schema.Literal(0),
    browserStatus: TerminalStatus
  }),
  Schema.Struct({
    event: Schema.Literal("storageOwnership"),
    outcome: Schema.Literal("retained"),
    errno: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }))
  })
])
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Report), { onExcessProperty: "error" })
const expectedOutcome = {
  initialize: "initialized",
  "check-root": "owned",
  "create-run": "created",
  "check-run": "owned",
  "check-completed-run": "completed",
  "remove-run": "removed",
  "acknowledge-run": "acknowledged",
  "discard-run": "discarded",
  "acknowledge-discard": "discard-acknowledged"
} as const

/** Admit the bounded native command report together with its terminal helper status. */
export const confirm = Effect.fn("StorageOwnership.confirm")(function*(
  action: typeof Action.Type,
  output: Uint8Array,
  exitCode: number
) {
  if (output.length > 256 || output.length === 0 || output[output.length - 1] !== 10) {
    return yield* new StorageOwnershipRetainedError({ reason: "The storage report is missing, truncated or oversized" })
  }
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(output.subarray(0, -1)),
    catch: () => new StorageOwnershipRetainedError({ reason: "The storage report is not valid UTF-8" })
  })
  if (text.includes("\n")) {
    return yield* new StorageOwnershipRetainedError({ reason: "The storage command reported more than one frame" })
  }
  const report = yield* decode(text).pipe(
    Effect.mapError(() =>
      new StorageOwnershipRetainedError({ reason: "The storage report does not match its protocol" })
    )
  )
  if (report.outcome === "retained") {
    return yield* new StorageOwnershipRetainedError({
      reason: exitCode === 2
        ? "The native storage command retained its obligation"
        : "The retained report has an inconsistent helper status",
      ...(exitCode === 2 ? { errno: report.errno } : {})
    })
  }
  if (exitCode !== 0 || report.outcome !== expectedOutcome[action]) {
    return yield* new StorageOwnershipRetainedError({
      reason: "The storage report does not match the requested command or helper status"
    })
  }
  return report.outcome === "completed" || report.outcome === "removed"
    ? { outcome: report.outcome, browserStatus: report.browserStatus }
    : { outcome: report.outcome }
})
