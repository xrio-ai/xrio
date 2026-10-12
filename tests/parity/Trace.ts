// SPDX-License-Identifier: AGPL-3.0-only
import type { Connection } from "@xrio/driver"
import { Effect, Option, Schema, Stream } from "effect"

class TraceError extends Schema.TaggedError<TraceError>()("TraceError", {
  message: Schema.String
}) {}

const Trace = Schema.Struct({ traceEvents: Schema.Array(Schema.Unknown) })

/**
 * Traces `categories`, in every process of the browser, while `run` runs,
 * and returns what `run` returned with the trace's events. Fails when the
 * trace lost data, so that an event the browser dropped never reads as one
 * that did not happen.
 */
export const traceDuring = Effect.fn("Trace.traceDuring")(function*<A, E, R>(
  connection: Connection.Connection,
  categories: ReadonlyArray<string>,
  run: Effect.Effect<A, E, R>
) {
  const completed = yield* connection.listen("Tracing.tracingComplete")
  yield* connection.send("Tracing.start", {
    traceConfig: { includedCategories: [...categories], excludedCategories: ["*"], traceBufferSizeInKb: 16384 },
    transferMode: "ReturnAsStream",
    streamFormat: "json",
    streamCompression: "none"
  })
  const result = yield* run
  yield* connection.send("Tracing.end")
  const complete = Option.getOrUndefined(yield* Stream.runHead(completed).pipe(Effect.timeout("20 seconds")))
  if (complete?.stream === undefined) return yield* new TraceError({ message: "No trace stream" })
  if (complete.dataLossOccurred) return yield* new TraceError({ message: "The trace lost data" })
  let json = ""
  while (true) {
    const chunk = yield* connection.send("IO.read", { handle: complete.stream, size: 1_048_576 })
    json += chunk.base64Encoded ? Buffer.from(chunk.data, "base64").toString("utf8") : chunk.data
    if (chunk.eof) break
  }
  yield* connection.send("IO.close", { handle: complete.stream })
  const trace = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Trace))(json)
  return { result, events: trace.traceEvents }
})
