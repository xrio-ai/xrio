// SPDX-License-Identifier: AGPL-3.0-only
import { StorageOwnership } from "@xrio/driver"
import * as NodeBrowserOwner from "@xrio/driver/NodeBrowserOwner"
import * as NodeStorageOwnership from "@xrio/driver/NodeStorageOwnership"
import { Effect, Schema } from "effect"
import * as StorageState from "./StorageState.ts"

/** Native helper configuration; the state service supplies every storage path. */
export const Options = Schema.Struct({ ownerPath: NodeBrowserOwner.LaunchOptions.fields.ownerPath })

/** Invalid recovery configuration was refused before native admission. */
export class StorageRecoveryConfigurationError extends Schema.TaggedError<StorageRecoveryConfigurationError>()(
  "StorageRecoveryConfigurationError",
  { reason: Schema.String }
) {}

/** Per-Run recovery observation; journal absence supplies no historic browser status. */
export const Outcome = Schema.Union([
  Schema.TaggedStruct("Resolved", {
    run: NodeBrowserOwner.OwnedRun,
    browserStatus: StorageOwnership.TerminalStatus
  }),
  Schema.TaggedStruct("Discarded", { run: NodeBrowserOwner.OwnedRun }),
  Schema.TaggedStruct("Retained", {
    record: StorageState.Record,
    errorTag: Schema.Literals([
      "UnstartedRun",
      "StorageStateUnavailable",
      "StorageOwnershipRetainedError",
      "StorageOwnershipConfigurationError"
    ])
  }),
  Schema.TaggedStruct("ResolvedElsewhere", { run: NodeBrowserOwner.OwnedRun })
])

/** Recovery configuration, state admission or native Root admission failed. */
export type StorageRecoveryError =
  | StorageRecoveryConfigurationError
  | StorageState.StorageStateUnavailable
  | StorageOwnership.StorageOwnershipRetainedError
  | NodeStorageOwnership.StorageOwnershipConfigurationError

/**
 * Recover a snapshot of this state owner's obligations before new allocations.
 * Pending state requires the existing native Root. Each failure remains a
 * visible retained record and does not prevent independent Runs from recovering.
 * Native completion or positive unstarted admission supplies the authority;
 * missing receipts do not establish either outcome.
 */
export const run: (
  input: typeof Options.Type
) => Effect.Effect<ReadonlyArray<typeof Outcome.Type>, StorageRecoveryError, StorageState.StorageState> = Effect.fn(
  "StorageRecovery.run"
)(function*(input: typeof Options.Type) {
  const options = yield* Schema.decodeUnknownEffect(Options, { onExcessProperty: "error" })(input).pipe(
    Effect.mapError(() => new StorageRecoveryConfigurationError({ reason: "Invalid storage recovery configuration" }))
  )
  if (process.platform !== "linux") {
    return yield* new StorageRecoveryConfigurationError({ reason: "Native storage recovery requires Linux" })
  }
  const state = yield* StorageState.StorageState
  const records = yield* state.list()
  // A missing Root beside unresolved allocation cannot be replaced with an
  // empty one. With no obligations, initialization still admits existing data.
  yield* NodeStorageOwnership.execute({
    ownerPath: options.ownerPath,
    request: { ...state.root, action: records.length === 0 ? "initialize" : "check-root" }
  }).pipe(state.withNativeAdmission)
  const outcomes: Array<typeof Outcome.Type> = []
  for (const record of records) {
    const ownedRun = { rootId: record.rootId, rootPath: record.rootPath, runId: record.runId }
    const discard = state.discard(record.runId, options.ownerPath).pipe(
      Effect.map(() => ({ _tag: "Discarded" as const, run: ownedRun }))
    )
    const operation: Effect.Effect<typeof Outcome.Type, StorageState.StorageStateError> =
      record.phase === "Reserved" || record.phase === "DiscardRecorded"
        ? discard
        : state.retire(record.runId, options.ownerPath).pipe(
          Effect.map((browserStatus) => ({ _tag: "Resolved" as const, run: ownedRun, browserStatus })),
          Effect.catchTag("StorageOwnershipRetainedError", (failure) =>
            Effect.gen(function*() {
              // A failed native removal may be an unstarted launch intent. A
              // committed removal must keep its own acknowledgment family.
              const current = yield* state.get(record.runId)
              if (record.phase === "LaunchRequested" && current?.phase === "LaunchRequested") {
                return yield* discard
              }
              return yield* Effect.fail(failure)
            }))
        )
    const recovered = yield* operation.pipe(Effect.result)
    if (recovered._tag === "Success") {
      outcomes.push(recovered.success)
    } else {
      const retained = yield* state.get(record.runId)
      // Another cooperating operation can resolve a snapshot entry. Absence
      // reports journal progress only; it cannot reconstruct native history.
      outcomes.push(
        retained === undefined
          ? { _tag: "ResolvedElsewhere", run: ownedRun }
          : { _tag: "Retained", record: retained, errorTag: recovered.failure._tag }
      )
    }
  }
  return yield* Schema.decodeUnknownEffect(Schema.Array(Outcome).check(Schema.isMaxLength(10_000)), {
    onExcessProperty: "error"
  })(outcomes).pipe(
    Effect.mapError(() =>
      new StorageState.StorageStateUnavailable({ reason: "Storage recovery outcomes could not be admitted" })
    )
  )
})
