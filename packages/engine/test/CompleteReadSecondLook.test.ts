// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Deferred, Duration, Effect, Exit, Scope } from "effect"
import { TestClock } from "effect/testing"
import { browserClockOf, LifecycleLog, type LookPage, type Probe, startLook } from "../src/CompleteReadSecondLook.ts"
import * as Monotonic from "../src/Monotonic.ts"

/** A second look started now, which the body's end leaves the page to at once, as it does before 500 ms. */
const lookingAgain = (page: LookPage, bodyEndedAt: Monotonic.Moment) =>
  Effect.tap(startLook(page, bodyEndedAt), (look) => look.leftToLook)

// The browser's monotonic clock, in seconds, when the Engine had the body in the stand-in below: the stand-in's
// clock, in milliseconds after the body's end, plus this.
const browserBodyEnd = 7_000

/**
 * A page whose commands answer after `answerMs(command, n)` for the `n`th
 * of that command, each recorded with when it was sent, in milliseconds
 * after the body's end: its metrics hold its nodes and the browser's
 * timestamp as it answers, its layout a content size, and its HTML a
 * paragraph.
 */
const standIn = Effect.fnUntraced(function*(
  { answerMs = () => 2 }: { readonly answerMs?: (command: string, n: number) => number } = {}
) {
  const bodyEndedAt = yield* Monotonic.nowExact
  const sent: Array<readonly [string, number]> = []
  const gone = yield* Deferred.make<void>()
  let ended = false
  const since = Effect.map(Monotonic.nowExact, (now) => now - bodyEndedAt)
  const command = <A>(name: string, answer: (ms: number) => A) =>
    Effect.gen(function*() {
      sent.push([name, yield* since])
      yield* Effect.sleep(Duration.millis(answerMs(name, sent.filter(([each]) => each === name).length)))
      return answer(yield* since)
    })
  const page: LookPage = {
    enable: command("enable", () => ({})),
    metrics: command("metrics", (ms) => ({
      metrics: [{ name: "Nodes", value: 100 + ms }, { name: "Timestamp", value: browserBodyEnd + ms / 1000 }]
    })),
    layoutMetrics: command("layout", () => ({ cssContentSize: { x: 0, y: 0, width: 1280, height: 2400 } })),
    html: command("html", () => "<p>Tides</p>"),
    ended: Deferred.await(gone),
    hasEnded: () => ended
  }
  const end = Effect.andThen(Effect.sync(() => (ended = true)), Deferred.succeed(gone, undefined))
  return { page, bodyEndedAt, sent, end }
})

describe("CompleteReadSecondLook", () => {
  it.effect("enables the page's metrics at once, probes at 100, 250 and 500 ms, and reads its HTML after the last", () =>
    Effect.gen(function*() {
      const { bodyEndedAt, page, sent } = yield* standIn()
      const look = yield* lookingAgain(page, bodyEndedAt)
      yield* TestClock.adjust(Duration.seconds(1))
      assert.deepStrictEqual(sent, [
        ["enable", 0],
        ["metrics", 100],
        ["layout", 100],
        ["metrics", 250],
        ["layout", 250],
        ["metrics", 500],
        ["layout", 500],
        ["html", 500]
      ])
      assert.strictEqual(yield* look.htmlRead, "<p>Tides</p>")
      assert.isTrue(yield* look.lookProbed)
      assert.deepStrictEqual(look.probes().map((probe) => probe.moment), [100, 250, 500])
      assert.deepStrictEqual(look.probes()[0], {
        moment: 100,
        metrics: { sentMs: 100, answeredMs: 102, answer: { Nodes: 202, Timestamp: browserBodyEnd + 0.102 } },
        layout: { sentMs: 100, answeredMs: 102, answer: { width: 1280, height: 2400 } }
      })
    }).pipe(Effect.scoped))

  it.effect("sends each probe at its moment, though the page answers the one before it late", () =>
    Effect.gen(function*() {
      // The first metrics answer 300 ms late, at 400 ms, after the moment of 250 ms and before that of 500 ms.
      const { bodyEndedAt, page, sent } = yield* standIn({
        answerMs: (command, n) => command === "metrics" && n === 1 ? 300 : 2
      })
      const look = yield* lookingAgain(page, bodyEndedAt)
      yield* TestClock.adjust(Duration.seconds(1))
      assert.deepStrictEqual(sent.filter(([command]) => command === "metrics").map(([, ms]) => ms), [100, 250, 500])
      // Each probe is given once both its commands have answered, in the order they answered.
      assert.deepStrictEqual(look.probes().map((probe) => [probe.moment, probe.metrics.answeredMs]), [
        [250, 252],
        [100, 400],
        [500, 502]
      ])
    }).pipe(Effect.scoped))

  it.effect("gives no HTML read and no last probe when the page has gone before 500 ms", () =>
    Effect.gen(function*() {
      const { bodyEndedAt, end, page, sent } = yield* standIn()
      const look = yield* lookingAgain(page, bodyEndedAt)
      yield* TestClock.adjust(Duration.millis(300))
      yield* end
      yield* TestClock.adjust(Duration.seconds(1))
      assert.isUndefined(yield* look.htmlRead)
      assert.isFalse(yield* look.lookProbed)
      assert.deepStrictEqual(look.probes().map((probe) => probe.moment), [100, 250])
      assert.notInclude(sent.map(([command]) => command), "html")
    }).pipe(Effect.scoped))

  it.effect("sends nothing more once its scope has closed, as once the page is returned or left to the browser", () =>
    Effect.gen(function*() {
      const { bodyEndedAt, page, sent } = yield* standIn()
      const scope = yield* Scope.make()
      const look = yield* lookingAgain(page, bodyEndedAt).pipe(Scope.provide(scope))
      yield* TestClock.adjust(Duration.millis(150))
      yield* Scope.close(scope, Exit.void)
      yield* TestClock.adjust(Duration.seconds(1))
      assert.deepStrictEqual(sent.map(([command]) => command), ["enable", "metrics", "layout"])
      assert.isUndefined(yield* look.htmlRead)
      assert.isFalse(yield* look.lookProbed)
    }))

  it.effect("sends each probe at its moment, though the page answers the enabling of its metrics late", () =>
    Effect.gen(function*() {
      const { bodyEndedAt, page, sent } = yield* standIn({ answerMs: (command) => command === "enable" ? 650 : 2 })
      const look = yield* lookingAgain(page, bodyEndedAt)
      yield* TestClock.adjust(Duration.seconds(1))
      assert.deepStrictEqual(sent.filter(([command]) => command !== "layout"), [
        ["enable", 0],
        ["metrics", 100],
        ["metrics", 250],
        ["metrics", 500],
        ["html", 500]
      ])
      assert.deepStrictEqual(look.probes().map((probe) => probe.moment), [100, 250, 500])
    }).pipe(Effect.scoped))

  it.effect("reads the page's HTML at 500 ms only when the body's end has left the page to it by then", () =>
    Effect.gen(function*() {
      // The body's end left the page at 300 ms, at 700 ms, after the read's moment, or never, as for a page it returned.
      for (const [leftAt, readAt] of [[300, 500], [700, undefined], [undefined, undefined]] as const) {
        const { bodyEndedAt, page, sent } = yield* standIn()
        const look = yield* startLook(page, bodyEndedAt)
        if (leftAt !== undefined) {
          yield* TestClock.adjust(Duration.millis(leftAt))
          yield* look.leftToLook
        }
        yield* TestClock.adjust(Duration.seconds(1))
        assert.deepStrictEqual(
          sent.filter(([command]) => command === "html"),
          readAt === undefined ? [] : [["html", readAt]],
          String(leftAt)
        )
        assert.strictEqual(yield* look.htmlRead, readAt === undefined ? undefined : "<p>Tides</p>")
        // The probe at 500 ms went out at its moment all the same.
        assert.isTrue(yield* look.lookProbed)
      }
    }).pipe(Effect.scoped))

  it.live("reads no HTML when the body's end left the page after 500 ms, though the Engine was busy until then", () =>
    Effect.gen(function*() {
      const clock = yield* Clock.Clock
      const { bodyEndedAt, page, sent } = yield* standIn()
      const look = yield* startLook(page, bodyEndedAt)
      // The Engine busy until 700 ms, which holds every moment's timer past its time, and the body's end leaving the
      // page to the second look as it ends, before the timer of 500 ms has run: the page was not left by then.
      yield* Effect.andThen(
        Effect.sync(() => {
          while (Monotonic.nowExactOf(clock) - bodyEndedAt < 700) {
            // Busy, as a long parse holds the Engine's thread.
          }
        }),
        look.leftToLook
      )
      assert.isUndefined(yield* look.htmlRead)
      assert.notInclude(sent.map(([command]) => command), "html")
      // The probe at 500 ms went out all the same, late.
      assert.isTrue(yield* look.lookProbed)
    }).pipe(Effect.scoped))

  it.effect("gives an HTML read that failed as none, and the last probe as answered", () =>
    Effect.gen(function*() {
      const { bodyEndedAt, page } = yield* standIn()
      const look = yield* lookingAgain({ ...page, html: Effect.fail("DOM.getOuterHTML failed") }, bodyEndedAt)
      yield* TestClock.adjust(Duration.seconds(1))
      assert.isUndefined(yield* look.htmlRead)
      assert.isTrue(yield* look.lookProbed)
    }).pipe(Effect.scoped))
})

/** A probe whose metrics were sent and answered at the times given, with the browser's timestamp `timestamp`. */
const probeOf = (moment: number, sentMs: number, answeredMs: number, timestamp?: number): Probe => ({
  moment,
  metrics: { sentMs, answeredMs, answer: timestamp === undefined ? { Nodes: 1 } : { Nodes: 1, Timestamp: timestamp } },
  layout: { sentMs, answeredMs, answer: { width: 1280, height: 2400 } }
})

describe("browserClockOf", () => {
  it("sets the browser's clock by the probe answered fastest, at the middle of its round trip", () => {
    // The 250 ms probe's round trip is the shortest: its timestamp, 7.2501 s, was taken about 250.5 ms after the body's
    // end, so the body's end was at 6,999.6 ms on the browser's clock.
    assert.strictEqual(
      browserClockOf([probeOf(100, 100, 140, 7.12), probeOf(250, 250, 251, 7.2501), probeOf(500, 500, 520, 7.51)]),
      6_999.6
    )
    assert.isUndefined(browserClockOf([probeOf(100, 100, 101)]))
    assert.isUndefined(browserClockOf([]))
  })
})

describe("LifecycleLog", () => {
  it("gives the first of each event of the main document's loader in the main frame, timed by the browser's clock", () => {
    const log = new LifecycleLog()
    const add = (name: string, frameId: string, loaderId: string, timestamp: number, receivedAt: number) =>
      log.add({ params: { name, frameId, loaderId, timestamp } }, receivedAt)
    const bodyEndedAt = 50_000
    // The page's earlier document, a frame's, then the main document's, twice for one name.
    add("DOMContentLoaded", "main", "earlier", 6.9, 49_900)
    add("DOMContentLoaded", "frame", "document", 7.05, 50_060)
    add("DOMContentLoaded", "main", "document", 7.0401, 50_045)
    add("load", "main", "document", 7.3, 50_310)
    add("load", "main", "document", 7.4, 50_410)
    const firsts = log.firsts({ frameId: "main", loaderId: "document", bodyEndedAt, bodyEndOnBrowserMs: 7_000 })
    assert.deepStrictEqual(firsts, {
      DOMContentLoaded: { atMs: 40.1, receivedMs: 45 },
      load: { atMs: 300, receivedMs: 310 }
    })
    // Without the browser's clock, an event has no time of its own.
    assert.deepStrictEqual(
      log.firsts({ frameId: "main", loaderId: "document", bodyEndedAt, bodyEndOnBrowserMs: undefined }).load,
      { receivedMs: 310 }
    )
  })
})
