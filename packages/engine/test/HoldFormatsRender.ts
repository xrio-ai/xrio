// SPDX-License-Identifier: AGPL-3.0-only
import { Schema, Tracer } from "effect"
import { writeFileSync } from "node:fs"

const entered = process.env["XRIO_TEST_FORMATS_ENTERED"]
const render = Schema.decodeUnknownOption(Schema.Tuple([
  Schema.Literal(0),
  Schema.TaggedStruct("Request", {
    tag: Schema.Literal("Render"),
    payload: Schema.Struct({ source: Schema.Struct({ url: Schema.String }) })
  })
]))
let article = false
process.prependListener("message", (message: unknown) => {
  const found = render(message)
  if (found._tag === "Some") article = found.value[1].payload.source.url.endsWith("/long")
})

const span = Tracer.nativeTracer.span.bind(Tracer.nativeTracer)
const parent = process.ppid
const parked = new Int32Array(new SharedArrayBuffer(4))

/** The IPC disconnect event cannot run while the worker is parked. */
const parentIsAlive = () => {
  if (process.ppid !== parent) return false
  try {
    // Signal zero checks whether the parent still exists without sending a signal.
    return process.kill(parent, 0)
  } catch {
    return false
  }
}

// Report the start of the real worker's render, then hold it there so that
// the test can expire the Fetch before the worker can answer.
Tracer.nativeTracer.span = (options) => {
  if (article && options.name === "Content.renderPage" && entered !== undefined) {
    writeFileSync(entered, "")
    const until = performance.now() + 60_000
    while (performance.now() < until) {
      if (!parentIsAlive()) process.exit(0)
      Atomics.wait(parked, 0, 0, 100)
    }
  }
  return span(options)
}
