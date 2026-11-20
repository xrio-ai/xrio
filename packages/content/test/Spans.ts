// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Tracer } from "effect"

/** The spans `effect` starts, in order, with whatever it gives. */
export const spansOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const spans: Array<Tracer.Span> = []
    const tracer = Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options)
        spans.push(span)
        return span
      }
    })
    const value = yield* effect.pipe(Effect.provideService(Tracer.Tracer, tracer))
    return { spans, value }
  })
