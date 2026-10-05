// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Schema, Stream } from "effect"
import { readReports, type Report } from "../src/BrowserOwner.ts"

const encoder = new TextEncoder()
const read = (chunks: ReadonlyArray<Uint8Array>) =>
  Effect.gen(function*() {
    const reports: Array<Report> = []
    yield* readReports(Stream.fromIterable(chunks), (report) => Effect.sync(() => reports.push(report)))
    return reports
  })

describe("Browser owner reports", () => {
  it.effect("reads the native ready, retirement and writer completion sequence", () =>
    Effect.gen(function*() {
      const input = encoder.encode(
        "{\"event\":\"ready\",\"browserPid\":9}\n{\"event\":\"retiring\"}\n"
          + "{\"event\":\"writersStopped\",\"browserStatus\":0,\"faulted\":false}\n"
      )
      assert.deepStrictEqual(yield* read([input]), [
        { event: "ready", browserPid: 9 },
        { event: "retiring" },
        { event: "writersStopped", browserStatus: 0, faulted: false }
      ])
    }))

  it.effect.each([
    ["an unknown event", "{\"event\":\"complete\"}\n"],
    ["an unknown property", "{\"event\":\"retiring\",\"ignored\":true}\n"],
    ["a missing PID", "{\"event\":\"ready\"}\n"],
    ["an invalid PID", "{\"event\":\"ready\",\"browserPid\":0}\n"],
    ["a missing fault result", "{\"event\":\"writersStopped\",\"browserStatus\":0}\n"],
    ["a negative status", "{\"event\":\"writersStopped\",\"browserStatus\":-1,\"faulted\":false}\n"],
    ["an empty frame", "\n"],
    ["a truncated frame", "{\"event\":\"retiring\"}"],
    ["an oversized frame", "x".repeat(1_025) + "\n"]
  ])("rejects %s", ([, input]) =>
    Effect.gen(function*() {
      assert.isTrue(Exit.isFailure(yield* Effect.exit(read([encoder.encode(input)]))))
    }))

  it.effect.prop(
    "accepts the same report across arbitrary byte chunk boundaries",
    [Schema.Array(Schema.Natural)],
    ([cuts]) =>
      Effect.gen(function*() {
        const bytes = encoder.encode("{\"event\":\"ready\",\"browserPid\":9}\n")
        const points = [...new Set(cuts.map((cut) => cut % (bytes.length + 1)))].toSorted((a, b) => a - b)
        const chunks: Array<Uint8Array> = []
        let start = 0
        for (const end of [...points, bytes.length]) {
          chunks.push(bytes.slice(start, end))
          start = end
        }
        assert.deepStrictEqual(yield* read(chunks), [{ event: "ready", browserPid: 9 }])
      })
  )

  it.effect("rejects malformed UTF-8 before interpreting the frame", () =>
    Effect.gen(function*() {
      const bytes = Uint8Array.from([0xC0, 0xAF, 10])
      const result = yield* Effect.exit(read([bytes]))
      assert.isTrue(Exit.isFailure(result))
    }))
})
