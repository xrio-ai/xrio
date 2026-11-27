// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { HttpUrl, Timeout, toErrorBody } from "@xrio/contract"
import { Effect, Exit, Schema, Sink, Stdio } from "effect"
import { writePages } from "../src/Output.ts"

describe("writePages", () => {
  it.effect("writes the pages' JSON as it is, and its line break after it, not joined to it", () =>
    Effect.gen(function*() {
      const chunks: Array<string> = []
      const collect = () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.sync(() => chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)))
        )
      const failed = toErrorBody(new Timeout({ message: "late", timeoutMs: 1_000 }), "request of a")
      const written = yield* Effect.exit(
        writePages({
          data: { pages: [{ url: Schema.decodeSync(HttpUrl)("https://a.test/"), status: "failed", ...failed }] },
          meta: { requestId: "request of all" }
        }).pipe(Effect.provide(Stdio.layerTest({ stdout: collect, stderr: collect })))
      )
      // It ends with the failed page's code, once the JSON is written.
      assert.isTrue(Exit.isFailure(written))
      // Joined, a JSON as long as one string holds would pass it by the line break.
      assert.deepStrictEqual(chunks.slice(1), ["\n"])
      assert.deepStrictEqual(JSON.parse(chunks[0] ?? ""), {
        data: { pages: [{ url: "https://a.test/", status: "failed", ...failed }] },
        meta: { requestId: "request of all" }
      })
    }))
})
