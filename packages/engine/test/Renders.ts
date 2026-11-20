// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Option, Tracer } from "effect"

/** Whether `span` runs inside a span named `name`. */
const within = (span: Tracer.Span, name: string): boolean => {
  for (let parent = span.parent; Option.isSome(parent);) {
    const above = parent.value
    if (above._tag !== "Span") return false
    if (above.name === name) return true
    parent = above.parent
  }
  return false
}

/**
 * What `effect` gives, with, for each render of a page it makes, in order,
 * whether the render parsed the page itself rather than taking the parse its
 * Verdict was read from, as the render's span records it. A Session's check
 * of its Exit IP renders the echo endpoint's page, which has no Verdict, so
 * its renders are left out.
 */
export const pageRendersOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const renders: Array<Tracer.Span> = []
    const tracer = Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options)
        if (options.name === "Content.render") renders.push(span)
        return span
      }
    })
    const value = yield* effect.pipe(Effect.provideService(Tracer.Tracer, tracer))
    const parsedAgain = renders.filter((span) => !within(span, "ExitIp.check"))
      .map((span) => span.attributes.get("content.parsed"))
    return { value, parsedAgain }
  })
