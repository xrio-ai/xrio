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

// Report the start of the real worker's render, then hold it there so that
// the test can expire the Fetch before the worker can answer.
Tracer.nativeTracer.span = (options) => {
  if (article && options.name === "Content.renderPage" && entered !== undefined) {
    writeFileSync(entered, "")
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  }
  return span(options)
}
