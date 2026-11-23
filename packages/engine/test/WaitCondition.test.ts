// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio/content"
import { Page } from "@xrio/driver"
import { Clock, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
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

/**
 * A wait for `#late` on a page of a stand-in browser whose document gains it
 * `appearsAt` milliseconds after the wait starts, and whose reads of its
 * document each take `takesMs(check)`, counting the wait's checks from 0, as
 * a read the page holds while it runs a long task takes until the task ends;
 * the watch's own read, on the blank document, takes no time. Waits until
 * `deadlineMs` after it starts, the clock moved on that far: whether `#late`
 * held by then, and how long after the start each check began.
 */
const waitForLate = (takesMs: (check: number) => number, deadlineMs: number, appearsAt = Infinity) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    const began: Array<number> = []
    let blank = true
    let startedAt = 0
    const { page } = yield* makeStandIn(({ method }) =>
      Effect.gen(function*() {
        const now = (yield* Clock.currentTimeMillis) - startedAt
        if (method === "DOM.querySelector") return { nodeId: now >= appearsAt ? 2 : 0 }
        if (method !== "DOM.getDocument") return {}
        if (blank) blank = false
        else {
          began.push(now)
          yield* Effect.sleep(takesMs(began.length - 1))
        }
        return { root: { nodeId: 1 } }
      })
    )
    const watched = yield* WaitCondition.watch(
      page,
      { type: "selector", selector: "#late", visible: false },
      "https://a.test/",
      content,
      Page.BodyBytes.make(100 * 1024 * 1024)
    )
    startedAt = yield* Clock.currentTimeMillis
    const waiting = yield* watched.until(startedAt + deadlineMs).pipe(Effect.forkChild)
    yield* TestClock.adjust(deadlineMs)
    return { held: yield* Fiber.join(waiting), began }
  }).pipe(Effect.provide(Content.layer))

describe("WaitCondition", () => {
  it.effect("checks again soon after a check the page held for less than a command's limit, not as long after", () =>
    Effect.gen(function*() {
      // The first check comes as the page starts a long task of 20 seconds, and the element 2 seconds after it ends.
      const { held, began } = yield* waitForLate((check) => check === 0 ? 20_000 : 0, 30_000, 22_000)
      assert.isTrue(held)
      assert.deepStrictEqual(began.slice(0, 2), [0, 20_100])
    }))

  it.effect("reads a page whose every check is slow as long apart as its checks take, from the second on", () =>
    Effect.gen(function*() {
      const { held, began } = yield* waitForLate(() => 1_000, 10_000)
      assert.isFalse(held)
      assert.deepStrictEqual(began, [0, 1_100, 3_100, 5_100, 7_100, 9_100])
    }))

  it.live("does not count text found by a check that ended after the deadline", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      // Large enough that reading its text takes far longer than the time given.
      const html = `<!DOCTYPE html><html><body>${"<p>The river runs to the sea.</p>".repeat(20_000)}</body></html>`
      const page = yield* pageServing(html)
      const watched = yield* WaitCondition.watch(
        page,
        { type: "text", text: "river" },
        "https://a.test/",
        content,
        Page.BodyBytes.make(100 * 1024 * 1024)
      )
      const startedAt = yield* Clock.currentTimeMillis
      assert.isFalse(yield* watched.until(startedAt + 5))
      // The same text, given the time to read it, holds.
      assert.isTrue(yield* watched.until((yield* Clock.currentTimeMillis) + 60_000))
    }).pipe(Effect.provide(Content.layer)))

  it.effect("fails a check of text on a page whose HTML is longer than it reads", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      // 128 KiB of HTML, past a bound of 64 KiB.
      const page = yield* pageServing(
        `<!DOCTYPE html><html><body><p>${"river ".repeat(128 * 1024 / 6)}</p></body></html>`
      )
      const watched = yield* WaitCondition.watch(
        page,
        { type: "text", text: "river" },
        "https://a.test/",
        content,
        Page.BodyBytes.make(64 * 1024)
      )
      const error = yield* Effect.flip(watched.until((yield* Clock.currentTimeMillis) + 60_000))
      assert.deepStrictEqual(error, new Page.HtmlTooLarge({ maxBytes: 64 * 1024 }))
    }).pipe(Effect.provide(Content.layer)))
})
