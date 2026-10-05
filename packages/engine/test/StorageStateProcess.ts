// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { Effect } from "effect"
import * as StorageState from "../src/StorageState.ts"

const start = Effect.fn("StorageStateProcess.start")(function*() {
  if (process.argv[3] === "probe") {
    const result = yield* StorageState.make({ directory: process.argv[2] ?? "" }).pipe(Effect.result)
    const report = result._tag === "Failure" ? { errorTag: result.failure._tag } : { root: result.success.root }
    yield* Effect.sync(() => process.stdout.write(JSON.stringify(report) + "\n"))
    return yield* Effect.void
  }
  if (process.argv[3] === "migrate") {
    const opened = yield* StorageState.make({ directory: process.argv[2] ?? "", migration: "Version1" }).pipe(
      Effect.result
    )
    const report = opened._tag === "Failure"
      ? { errorTag: opened.failure._tag }
      : { root: opened.success.root, records: yield* opened.success.list() }
    yield* Effect.sync(() => process.stdout.write(JSON.stringify(report) + "\n"))
    return yield* Effect.void
  }
  const state = yield* StorageState.make({ directory: process.argv[2] ?? "" })
  if (process.argv[3] === "retire" || process.argv[3] === "discard") {
    const record = (yield* state.list())[0]
    if (record === undefined) {
      return yield* new StorageState.StorageStateUnavailable({ reason: "The fixture has no retained Run" })
    }
    const operation: Effect.Effect<
      { readonly outcome: "Discarded" } | { readonly browserStatus: number },
      StorageState.StorageStateError
    > = process.argv[3] === "discard"
      ? state.discard(record.runId, process.argv[4] ?? "").pipe(Effect.map(() => ({ outcome: "Discarded" as const })))
      : state.retire(record.runId, process.argv[4] ?? "").pipe(Effect.map((browserStatus) => ({ browserStatus })))
    const result = yield* operation.pipe(Effect.result)
    const report = result._tag === "Failure" ? { errorTag: result.failure._tag } : result.success
    yield* Effect.sync(() => process.stdout.write(JSON.stringify(report) + "\n"))
    return yield* Effect.void
  }
  const run = yield* state.reserve()
  yield* state.requestLaunch(run.runId)
  yield* Effect.sync(() => process.stdout.write(JSON.stringify({ ...run, phase: "LaunchRequested" }) + "\n"))
  return yield* Effect.forever(Effect.sleep("1 minute"))
})

NodeRuntime.runMain(Effect.scoped(start()))
