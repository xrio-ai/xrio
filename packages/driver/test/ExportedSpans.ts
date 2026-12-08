// SPDX-License-Identifier: AGPL-3.0-only
/** The spans an effect starts, read for the text an OTLP exporter sends of them. */
import { Cause, Effect, Tracer } from "effect"

/**
 * `effect` run with a tracer that keeps every span it starts, and the text
 * Effect's OTLP exporter sends of each once ended: its name, its attributes,
 * and, where it failed, each error's message and its stack with its causes',
 * as the exporter writes them (`Cause.prettyErrors` with
 * `includeCauseInStack`). With what `effect` gave, as an `Exit`, and the
 * names of the spans that failed.
 */
export const exportedSpans = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const spans: Array<Tracer.Span> = []
    const tracer = Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options)
        spans.push(span)
        return span
      }
    })
    const exit = yield* effect.pipe(Effect.withTracer(tracer), Effect.exit)
    const failed: Array<string> = []
    const texts: Array<string> = []
    for (const span of spans) {
      const errors = span.status._tag === "Ended" && span.status.exit._tag === "Failure"
        ? Cause.prettyErrors(span.status.exit.cause, { includeCauseInStack: true })
        : []
      if (errors.length > 0) failed.push(span.name)
      texts.push(span.name, JSON.stringify([...span.attributes]))
      for (const error of errors) texts.push(error.message, error.stack ?? "")
    }
    return { exit, failed, texts: texts.join("\n") }
  })
