// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { Page } from "@xrio/driver"
import type { BrowserContext, Connection } from "@xrio/driver"
import { Effect, Schema, Stream } from "effect"
import { evaluate } from "./Evaluate.ts"

const Compile = Schema.Struct({
  name: Schema.Literal("v8.compile"),
  args: Schema.Struct({
    data: Schema.Struct({
      url: Schema.String,
      consumedCacheSize: Schema.optionalKey(Schema.Natural),
      cacheRejected: Schema.optionalKey(Schema.Boolean)
    })
  })
})

/** Records actual generated-code consumption for one owned script in a newly opened target. */
export const compile = Effect.fn("CodeCache.compile")(function*(
  connection: Connection.Connection,
  context: BrowserContext.BrowserContext,
  origin: string
) {
  const events = yield* connection.listenAll(["Tracing.dataCollected", "Tracing.tracingComplete"])
  yield* connection.send("Tracing.start", { categories: "v8,devtools.timeline", options: "record-until-full" })
  // Each target is scoped separately, so a repeated operation cannot reuse
  // its previous document's live execution context.
  yield* Effect.scoped(Effect.gen(function*() {
    const page = yield* Page.open(context)
    const navigation = yield* Page.navigate(page, `${origin}/code`, { until: "load", maxWait: "10 seconds" })
    assert.strictEqual(navigation.response?.status, 200)
    assert.strictEqual(yield* evaluate(page, "window.compiledResult"), 8_128, "the script actually executed")
  }))
  yield* connection.send("Tracing.end", {})
  const result = yield* events.pipe(
    Stream.takeUntil((event) => event.method === "Tracing.tracingComplete"),
    Stream.runCollect,
    Effect.timeout("10 seconds")
  )
  const completed = result.at(-1)
  assert.isTrue(
    completed?.method === "Tracing.tracingComplete" && !completed.params.dataLossOccurred,
    "the complete compile trace has no data loss"
  )
  // One ordered subscription includes every data batch before completion.
  const observed = result.flatMap((event) => event.method === "Tracing.dataCollected" ? event.params.value : [])
  assert.isAtMost(observed.length, 50_000, "the bounded compile trace")
  const readings = observed.flatMap((event) => {
    const decoded = Schema.decodeUnknownOption(Compile)(event)
    return decoded._tag === "Some" && decoded.value.args.data.url === `${origin}/code.js`
      ? [decoded.value.args.data]
      : []
  })
  assert.isAbove(readings.length, 0, "the trace contains the owned script compilation")
  return readings
})
