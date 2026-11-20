// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio/content"
import { Clock, Effect } from "effect"
import * as WaitCondition from "../src/WaitCondition.ts"
import { makeStandIn } from "./StandIn.ts"

/**
 * A page of a stand-in browser that answers each read of its document at
 * once with `html`, and every other command with an empty result.
 */
const pageServing = (html: string) =>
  makeStandIn(({ method }) =>
    Effect.succeed(
      method === "DOM.getDocument" ? { root: { nodeId: 1 } } : method === "DOM.getOuterHTML" ? { outerHTML: html } : {}
    )
  ).pipe(Effect.map(({ page }) => page))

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
