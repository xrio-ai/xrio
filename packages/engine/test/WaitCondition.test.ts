// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio/content"
import { Connection, type Page } from "@xrio/driver"
import { Clock, Effect, Queue, Schema, Stream } from "effect"
import * as WaitCondition from "../src/WaitCondition.ts"

const Command = Schema.fromJsonString(Schema.Struct({ id: Schema.Int, method: Schema.String }))

/**
 * A page of a stand-in browser that answers each read of its document at
 * once with `html`, and every other command with an empty result.
 */
const pageServing = (html: string) =>
  Effect.gen(function*() {
    const incoming = yield* Queue.unbounded<string>()
    const transport: Connection.Transport = {
      incoming: Stream.fromQueue(incoming),
      send: (message) =>
        Effect.gen(function*() {
          const { id, method } = Schema.decodeUnknownSync(Command)(message)
          const result = method === "DOM.getDocument"
            ? { root: { nodeId: 1 } }
            : method === "DOM.getOuterHTML"
            ? { outerHTML: html }
            : {}
          yield* Queue.offer(incoming, JSON.stringify({ id, result, sessionId: "S1" }))
        })
    }
    const connection = yield* Connection.make(transport)
    const page: Page.Page = { type: "page", targetId: "T1", cdpSessionId: "S1", ...connection.attached("S1") }
    return page
  })

describe("WaitCondition", () => {
  it.live("does not count text found by a check that ended after the deadline", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      // Large enough that reading its text takes far longer than the time given.
      const html = `<!DOCTYPE html><html><body>${"<p>The river runs to the sea.</p>".repeat(20_000)}</body></html>`
      const page = yield* pageServing(html)
      const watched = yield* WaitCondition.watch(page, { type: "text", text: "river" }, "https://a.test/", content)
      const startedAt = yield* Clock.currentTimeMillis
      assert.isFalse(yield* watched.until(startedAt + 5))
      // The same text, given the time to read it, holds.
      assert.isTrue(yield* watched.until((yield* Clock.currentTimeMillis) + 60_000))
    }).pipe(Effect.provide(Content.layer)))
})
