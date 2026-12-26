// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio-ai/content"
import { Page } from "@xrio-ai/driver"
import { Clock, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import * as Monotonic from "../src/Monotonic.ts"
import * as WaitCondition from "../src/WaitCondition.ts"
import { makeStandIn, Refusal } from "./StandIn.ts"
import { hour, withWallTime } from "./WallClock.ts"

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
 * held by then, and how long after the start each check began. With
 * `stepAt`, the wait's wall clock steps an hour back as that check begins,
 * its monotonic time going on.
 */
const waitForLate = (
  takesMs: (check: number) => number,
  deadlineMs: number,
  { appearsAt = Infinity, stepAt }: { readonly appearsAt?: number; readonly stepAt?: number } = {}
) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    const testClock = yield* TestClock.testClockWith(Effect.succeed)
    let offset = 0
    const wall = withWallTime(testClock, () => testClock.currentTimeMillisUnsafe() + offset)
    const began: Array<number> = []
    let blank = true
    let startedAt = Monotonic.at(0)
    const { page } = yield* makeStandIn(({ method }) =>
      Effect.gen(function*() {
        const now = (yield* Monotonic.now) - startedAt
        if (method === "DOM.querySelector") return { nodeId: now >= appearsAt ? 2 : 0 }
        if (method !== "DOM.getDocument") return {}
        if (blank) blank = false
        else {
          began.push(now)
          if (began.length - 1 === stepAt) offset = -hour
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
    startedAt = yield* Monotonic.now
    const waiting = yield* watched.until(Monotonic.after(startedAt, deadlineMs)).pipe(
      Effect.provideService(Clock.Clock, wall),
      Effect.forkChild
    )
    yield* TestClock.adjust(deadlineMs)
    return { held: yield* Fiber.join(waiting), began }
  }).pipe(Effect.provide(Content.layer))

/**
 * A wait until `deadlineMs` for `#late` to be visible, on a page of a
 * stand-in browser that replaces each check's first match before its box is
 * read, the one in its place staying hidden: so each check is made again
 * once, at once, and the box read in the try made again takes
 * `madeAgainTakesMs`. Whether the wait held, how many matches the page
 * replaced, and what the wait then says the page took away.
 */
const waitOnReplacingPage = (madeAgainTakesMs: number, deadlineMs: number) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    let next = 2
    let waiting = false
    const replaced = new Set<unknown>()
    const gone = new Refusal("Could not find node with given id")
    const { page } = yield* makeStandIn(({ method, params }) =>
      Effect.gen(function*() {
        const nodeId = typeof params === "object" && params !== null && "nodeId" in params ? params.nodeId : 0
        switch (method) {
          case "DOM.getDocument":
            return { root: { nodeId: 1 } }
          case "DOM.querySelector":
            return { nodeId: next++ }
          case "DOM.getBoxModel":
            if (typeof nodeId === "number" && nodeId % 2 === 0) {
              replaced.add(nodeId)
              return gone
            }
            // The watch's own check, which no clock moves on for, takes no time.
            if (waiting) yield* Effect.sleep(madeAgainTakesMs)
            return { model: { width: 0, height: 0 } }
          case "DOM.describeNode":
            return replaced.has(nodeId) ? gone : { node: {} }
          case "DOM.getNodesForSubtreeByStyle":
            return { nodeIds: [] }
          default:
            return {}
        }
      })
    )
    const watched = yield* WaitCondition.watch(
      page,
      { type: "selector", selector: "#late", visible: true },
      "https://a.test/",
      content,
      Page.BodyBytes.make(100 * 1024 * 1024)
    )
    waiting = true
    // Begun as the clock moves on, so that the clock waits for each check's commands, which pass through the
    // connection's fibers, before it moves on again, rather than moving past them and cutting the check short.
    const wait = yield* Effect.sleep(1).pipe(
      Effect.andThen(Monotonic.now),
      Effect.flatMap((startedAt) => watched.until(Monotonic.after(startedAt, deadlineMs))),
      Effect.forkChild
    )
    yield* TestClock.adjust(1 + deadlineMs)
    const held = yield* Fiber.join(wait)
    return { held, replaced: replaced.size, taken: watched.taken() }
  }).pipe(Effect.provide(Content.layer))

describe("WaitCondition", () => {
  it.effect("checks again soon after a check the page held for less than a command's limit, not as long after", () =>
    Effect.gen(function*() {
      // The first check comes as the page starts a long task of 20 seconds, and the element 2 seconds after it ends.
      const { held, began } = yield* waitForLate((check) => check === 0 ? 20_000 : 0, 30_000, { appearsAt: 22_000 })
      assert.isTrue(held)
      assert.deepStrictEqual(began.slice(0, 2), [0, 20_100])
    }))

  it.effect("reads a page whose every check is slow as long apart as its checks take, from the second on", () =>
    Effect.gen(function*() {
      const { held, began } = yield* waitForLate(() => 1_000, 10_000)
      assert.isFalse(held)
      assert.deepStrictEqual(began, [0, 1_100, 3_100, 5_100, 7_100, 9_100])
    }))

  it.effect("reads a page whose every check is slow as long apart as its checks take, though the wall clock steps back during one", () =>
    Effect.gen(function*() {
      // A check's time, measured across the step on the wall clock, would come out below 0, and the pause after it
      // the shortest.
      const { began } = yield* waitForLate(() => 1_000, 10_000, { stepAt: 1 })
      assert.deepStrictEqual(began.slice(0, 3), [0, 1_100, 3_100])
    }))

  it.effect("describes a wait by its selector or text without a URL's query, fragment or user info", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      const page = yield* pageServing("<!DOCTYPE html><html><body></body></html>")
      const watched = yield* WaitCondition.watch(
        page,
        { type: "text", text: "Open https://reader:PASSWORD7740@shop.example/p?token=QUERY8812 now" },
        "https://a.test/",
        content,
        Page.BodyBytes.make(100 * 1024 * 1024)
      )
      assert.include(watched.description, "https://shop.example/p")
      assert.notInclude(watched.description, "QUERY8812")
      assert.notInclude(watched.description, "PASSWORD7740")
      // A text is no selector, so a relative URL's fragment in it goes too, with no `/` or `:` before it.
      const relative = yield* WaitCondition.watch(
        page,
        { type: "text", text: "page.html#FRAGMENT5521" },
        "https://a.test/",
        content,
        Page.BodyBytes.make(100 * 1024 * 1024)
      )
      assert.include(relative.description, "page.html")
      assert.notInclude(relative.description, "FRAGMENT5521")
      const selected = yield* WaitCondition.watch(
        page,
        {
          type: "selector",
          selector: "a[href='https://reader:PASSWORD7740@shop.example/p?token=QUERY8812']",
          visible: false
        },
        "https://a.test/",
        content,
        Page.BodyBytes.make(100 * 1024 * 1024)
      )
      assert.include(selected.description, "a[href='https://shop.example/p")
      assert.notInclude(selected.description, "QUERY8812")
      assert.notInclude(selected.description, "PASSWORD7740")
    }).pipe(Effect.provide(Content.layer)))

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
      const startedAt = yield* Monotonic.now
      assert.isFalse(yield* watched.until(Monotonic.after(startedAt, 5)))
      // The same text, given the time to read it, holds.
      assert.isTrue(yield* watched.until(Monotonic.after(yield* Monotonic.now, 60_000)))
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
      const error = yield* Effect.flip(watched.until(Monotonic.after(yield* Monotonic.now, 60_000)))
      assert.deepStrictEqual(error, new Page.HtmlTooLarge({ maxBytes: 64 * 1024 }))
    }).pipe(Effect.provide(Content.layer)))

  it.effect("gives no reason of what the page took away when each check, made again for it, ended before the wait did", () =>
    Effect.gen(function*() {
      // Each check takes no time on the test clock: the last begins and ends 900 ms into the wait, and the pause after
      // it ends at the deadline, which leaves no time to begin another.
      const { held, replaced, taken } = yield* waitOnReplacingPage(0, 1_000)
      assert.isFalse(held)
      assert.isAbove(replaced, 5)
      assert.isUndefined(taken)
    }))

  it.effect("gives what the page took away from the check made again for it that the deadline cut short", () =>
    Effect.gen(function*() {
      // Checks begin 150 ms apart, at 0 to 900; the one at 900 is made again at once, and the deadline cuts it short.
      const { held, replaced, taken } = yield* waitOnReplacingPage(50, 920)
      assert.isFalse(held)
      assert.isAbove(replaced, 5)
      assert.strictEqual(taken, "element")
    }))
})
