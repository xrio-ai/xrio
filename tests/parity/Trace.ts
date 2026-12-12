// SPDX-License-Identifier: AGPL-3.0-only
import type { Connection } from "@xrio-dev/driver"
import { Effect, Option, Schema, Stream } from "effect"
import { hostedWindows } from "./Scheduling.ts"

class TraceError extends Schema.TaggedError<TraceError>()("TraceError", {
  message: Schema.String
}) {}

const Trace = Schema.Struct({ traceEvents: Schema.Array(Schema.Unknown) })

const Mark = Schema.Struct({ cat: Schema.Literal("blink.user_timing"), name: Schema.String, pid: Schema.Int })

/**
 * The processes in which a page made the user timing mark `name`, from the
 * events of a trace of `blink.user_timing`: the renderers that ran the page.
 */
export const markProcesses = (events: ReadonlyArray<unknown>, name: string): ReadonlyArray<number> => [
  ...new Set(events.flatMap((event) => {
    const mark = Schema.decodeUnknownOption(Mark)(event)
    return Option.isSome(mark) && mark.value.name === name ? [mark.value.pid] : []
  }))
]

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
  // On a hosted Windows runner a trace's end ran past 20 seconds while another
  // file's browser ran beside it.
  const complete = Option.getOrUndefined(
    yield* Stream.runHead(completed).pipe(Effect.timeout(hostedWindows ? "60 seconds" : "20 seconds"))
  )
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
