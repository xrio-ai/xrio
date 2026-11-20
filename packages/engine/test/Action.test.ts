// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio/content"
import { type Action as ActionRequest } from "@xrio/contract"
import { Page } from "@xrio/driver"
import { Clock, Effect, Schema } from "effect"
import * as Action from "../src/Action.ts"
import { type Emit, makeStandIn, type Received } from "./StandIn.ts"

const Released = Schema.Struct({ type: Schema.Literal("mouseReleased") })
const isReleased = Schema.is(Released)

/** The page's frame, as `Page.getFrameTree` gives it, at each of its two documents. */
const first = { id: "F1", loaderId: "L1", url: "https://a.test/" }
const second = { id: "F1", loaderId: "L2", url: "https://a.test/next" }

/** The answers of a stand-in page whose element `a` has a box wholly on screen. */
const elementAnswers: Readonly<Record<string, object>> = {
  "DOM.getDocument": { root: { nodeId: 1 } },
  "DOM.querySelector": { nodeId: 2 },
  "DOM.getContentQuads": { quads: [[10, 10, 50, 10, 50, 30, 10, 30]] },
  "Page.getLayoutMetrics": { cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 } }
}

/** The browser's reports of a document of the page that has loaded and gone quiet. */
const loadedAndQuiet = (emit: Emit, document: typeof first) =>
  Effect.gen(function*() {
    yield* emit("Network.responseReceived", {
      requestId: document.loaderId,
      loaderId: document.loaderId,
      timestamp: 1,
      type: "Document",
      response: { url: document.url, status: 200 },
      hasExtraInfo: false,
      frameId: document.id
    })
    for (const name of ["load", "networkAlmostIdle"]) {
      yield* emit("Page.lifecycleEvent", { frameId: document.id, loaderId: document.loaderId, name, timestamp: 1 })
    }
  })

/** What the page does when a click on it is released. */
type AfterClick = "commits" | "neverCommits"

/**
 * A stand-in page at its first document, loaded and quiet, as the browser
 * reports it once the page's document is first read. A click on it takes it to
 * another document: one that `commits` as the click is released, and loads
 * and goes quiet, or one that `neverCommits`, which the page asks for and
 * the browser never answers for, holding every read of the frame. Either
 * way, the browser never answers whether the new document is active.
 */
const clickedPage = (afterClick: AfterClick) =>
  Effect.gen(function*() {
    let clicked = false
    let reported = false
    const answer = (command: Received, emit: Emit) =>
      Effect.gen(function*() {
        if (command.method === "Page.getNavigationHistory") return undefined
        if (command.method === "Page.getFrameTree") {
          if (!reported) {
            reported = true
            yield* loadedAndQuiet(emit, first)
          }
          if (clicked && afterClick === "neverCommits") return undefined
          return { frameTree: { frame: clicked ? second : first } }
        }
        if (command.method === "Input.dispatchMouseEvent" && isReleased(command.params)) {
          clicked = true
          if (afterClick === "neverCommits") {
            yield* emit("Page.frameRequestedNavigation", {
              frameId: "F1",
              reason: "anchorClick",
              url: second.url,
              disposition: "currentTab"
            })
          } else {
            yield* emit("Page.frameNavigated", { frame: second, type: "Navigation" })
            yield* loadedAndQuiet(emit, second)
          }
        }
        return elementAnswers[command.method] ?? {}
      })
    const { page } = yield* makeStandIn(answer)
    return page
  })

/**
 * When a stand-in page's renderer crashes: when the test says; as a click on
 * it is released; as a second click is released, the first having taken it
 * to its second document; or this long after it is first read.
 */
type CrashAt = "whenTold" | "release" | "secondRelease" | number

/**
 * A stand-in page at its first document, loaded and quiet, whose renderer
 * crashes `at` the moment given, or through `crash`. A crashed renderer
 * answers nothing, so a click's release is never answered once it has
 * crashed. The browser reports the crash at once.
 */
const crashingPage = (at: CrashAt) =>
  Effect.gen(function*() {
    let crashed = false
    const crash = (emit: Emit) =>
      Effect.andThen(
        Effect.sync(() => {
          crashed = true
        }),
        emit("Inspector.targetCrashed", {})
      )
    let reported = false
    let releases = 0
    let emitted: Emit | undefined
    const answer = (command: Received, emit: Emit) =>
      Effect.gen(function*() {
        emitted = emit
        if (command.method === "Page.getFrameTree") {
          if (!reported) {
            reported = true
            yield* loadedAndQuiet(emit, first)
            if (typeof at === "number") yield* crash(emit).pipe(Effect.delay(at), Effect.forkDetach)
          }
          return { frameTree: { frame: at === "secondRelease" && releases > 0 ? second : first } }
        }
        if (command.method === "Input.dispatchMouseEvent" && isReleased(command.params)) {
          releases++
          if (at === "release" || (at === "secondRelease" && releases === 2)) yield* crash(emit)
          if (at === "secondRelease" && releases === 1) {
            yield* emit("Page.frameNavigated", { frame: second, type: "Navigation" })
            yield* loadedAndQuiet(emit, second)
          }
          if (crashed) return undefined
        }
        return elementAnswers[command.method] ?? {}
      })
    const { page } = yield* makeStandIn(answer)
    // The page has been read, by the snapshot, before a test tells it to crash.
    return { page, crash: Effect.suspend(() => emitted === undefined ? Effect.void : crash(emitted)) }
  })

/** Prepares `actions` on the page, its document read through the driver's snapshot of it. */
const prepared = (page: Page.Page, actions: ReadonlyArray<ActionRequest>) =>
  Effect.gen(function*() {
    const snapshot = yield* Page.observeDocument(page)
    return yield* Action.prepare(page, snapshot, actions, first.url, yield* Content.Content)
  })

const click: ActionRequest = { type: "click", selector: "a" }

describe("Action", () => {
  it.live("ends a click that took the page to a loaded document by the deadline, however late the browser answers for it", () =>
    Effect.gen(function*() {
      const page = yield* clickedPage("commits")
      const actions = yield* prepared(page, [click])
      const startedAt = yield* Clock.currentTimeMillis
      // It ends, settled on the new document, rather than with its timeout.
      yield* actions.run(startedAt + 500, Effect.void)
      // Not the two seconds the wait for an active page takes on its own.
      assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, 1_000)
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("ends with the click's own timeout when the navigation it started never commits, alone or before another", () =>
    Effect.gen(function*() {
      for (const actions of [[click], [click, click]]) {
        const page = yield* clickedPage("neverCommits")
        const run = yield* prepared(page, actions)
        const startedAt = yield* Clock.currentTimeMillis
        const error = yield* Effect.flip(run.run(startedAt + 500, Effect.void))
        assert.deepStrictEqual(
          [error._tag, error._tag === "ActionOutOfTime" ? error.action : ""],
          ["ActionOutOfTime", "actions[0], a click on a"],
          `${actions.length} actions`
        )
        assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, 1_000)
      }
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("ends with PageCrashed as soon as the renderer crashes, during a click's input or a wait", () =>
    Effect.gen(function*() {
      const cases: ReadonlyArray<readonly [string, ReadonlyArray<ActionRequest>, CrashAt]> = [
        ["a click", [click], "release"],
        ["a wait", [{ type: "wait", for: { type: "time", ms: 2_000 } }], 100]
      ]
      for (const [name, actions, at] of cases) {
        const { page } = yield* crashingPage(at)
        const run = yield* prepared(page, actions)
        const startedAt = yield* Clock.currentTimeMillis
        const error = yield* Effect.flip(run.run(startedAt + 3_000, Effect.void))
        assert.deepStrictEqual(
          [error._tag, error._tag === "PageCrashed" ? error.url : ""],
          ["PageCrashed", first.url],
          name
        )
        // Not the deadline's three seconds, which a crashed renderer's silence would otherwise take.
        assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, 1_000, name)
      }
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("ends with PageCrashed, before any input's bookkeeping, when the renderer crashed before the actions run", () =>
    Effect.gen(function*() {
      // A click, and a wait longer than the time left, which would end at once for want of it.
      const cases: ReadonlyArray<readonly [string, ReadonlyArray<ActionRequest>]> = [
        ["a click", [click]],
        ["a wait", [{ type: "wait", for: { type: "time", ms: 5_000 } }]]
      ]
      for (const [name, actions] of cases) {
        const { crash, page } = yield* crashingPage("whenTold")
        const run = yield* prepared(page, actions)
        yield* crash
        // The browser's report of the crash reaches the watch.
        yield* Effect.sleep("50 millis")
        let inputBegun = false
        const error = yield* Effect.flip(
          run.run(
            (yield* Clock.currentTimeMillis) + 1_000,
            Effect.sync(() => {
              inputBegun = true
            })
          )
        )
        assert.deepStrictEqual([error._tag, inputBegun], ["PageCrashed", false], name)
      }
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("ends with PageCrashed when the renderer crashes as input begins, though the deadline passes before the step", () =>
    Effect.gen(function*() {
      const { crash, page } = yield* crashingPage("whenTold")
      const run = yield* prepared(page, [click])
      const deadline = (yield* Clock.currentTimeMillis) + 500
      // The crash comes after the check before the step, and the deadline passes before the step begins.
      const error = yield* Effect.flip(
        run.run(deadline, Effect.andThen(crash, Effect.sleep("700 millis")))
      )
      assert.strictEqual(error._tag, "PageCrashed")
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("names the document the page was at when it crashed, after an earlier click took it on", () =>
    Effect.gen(function*() {
      const { page } = yield* crashingPage("secondRelease")
      const run = yield* prepared(page, [click, click])
      const error = yield* Effect.flip(run.run((yield* Clock.currentTimeMillis) + 3_000, Effect.void))
      assert.deepStrictEqual([error._tag, error._tag === "PageCrashed" ? error.url : ""], ["PageCrashed", second.url])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))
})
