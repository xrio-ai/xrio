// SPDX-License-Identifier: AGPL-3.0-only
import type { Connection } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"

/** What the GPU process reports of itself, in `SystemInfo.getInfo`. */
const GpuAttributes = Schema.Struct({ sandboxed: Schema.Boolean, glRenderer: Schema.String })

/** What the GPU process of the browser at `connection` reports of itself (`GpuAttributes`). */
export const gpuAttributes = Effect.fn("GpuProcess.gpuAttributes")(function*(connection: Connection.Connection) {
  const { gpu } = yield* connection.send("SystemInfo.getInfo", {})
  return yield* Schema.decodeUnknownEffect(GpuAttributes)(gpu.auxAttributes)
})
