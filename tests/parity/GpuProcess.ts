// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import type { Connection } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"

/** What the GPU process reports of itself, in `SystemInfo.getInfo`. */
const GpuAttributes = Schema.Struct({ sandboxed: Schema.Boolean, glRenderer: Schema.String })

/** What the GPU process of the browser at `connection` reports of itself (`GpuAttributes`). */
export const gpuAttributes = Effect.fn("GpuProcess.gpuAttributes")(function*(connection: Connection.Connection) {
  const { gpu } = yield* connection.send("SystemInfo.getInfo", {})
  return yield* Schema.decodeUnknownEffect(GpuAttributes)(gpu.auxAttributes)
})

/** The status the browser at `connection` reports for the GPU feature `feature`, such as `gpu_compositing`. */
export const gpuFeatureStatus = Effect.fn("GpuProcess.gpuFeatureStatus")(
  function*(connection: Connection.Connection, feature: string) {
    const { gpu } = yield* connection.send("SystemInfo.getInfo", {})
    return yield* Schema.decodeUnknownEffect(Schema.String)(gpu.featureStatus?.[feature])
  }
)

/**
 * The process ID of the browser's one GPU process. A case that reads what the
 * GPU process keeps reads it before and after its pages, since a GPU process
 * started again in between would have kept nothing.
 */
export const gpuProcessId = Effect.fn("GpuProcess.gpuProcessId")(function*(connection: Connection.Connection) {
  const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {})
  const pids = processInfo.flatMap((process) => process.type === "GPU" ? [process.id] : [])
  assert.lengthOf(pids, 1, "the browser runs one GPU process")
  return pids[0] ?? 0
})
