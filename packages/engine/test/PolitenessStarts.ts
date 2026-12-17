// SPDX-License-Identifier: AGPL-3.0-only
import { Layer, Tracer } from "effect"

/**
 * When each request took its start among its Site's requests, as its
 * `Politeness.start` span ends, on `performance.now()`'s clock: `starts`,
 * filled by `tracer`, which `layer` gives an Engine's fibers. The browser takes
 * its own time to send a request once it has started, on macOS up to about
 * 200 ms for a page's first navigation, so arrivals at a site alone can come
 * closer than the interval between starts.
 */
export const recordStarts = () => {
  const starts: Array<number> = []
  const tracer = Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options)
      if (options.name !== "Politeness.start") return span
      const end = span.end.bind(span)
      span.end = (endTime, exit) => {
        starts.push(performance.now())
        end(endTime, exit)
      }
      return span
    }
  })
  return { starts, tracer, layer: Layer.succeed(Tracer.Tracer, tracer) }
}

/**
 * The shortest time between two of `starts` in a row, in their order. Under an
 * interval of a second, no two come closer than about 990 ms, as a span ends a
 * moment after the start it times.
 */
export const closestOf = (starts: ReadonlyArray<number>) =>
  Math.min(...starts.slice(1).map((start, index) => start - (starts[index] ?? Number.NEGATIVE_INFINITY)))
