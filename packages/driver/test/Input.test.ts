// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as Connection from "../src/Connection.ts"
import * as Input from "../src/Input.ts"
import type * as Page from "../src/Page.ts"
import { makeFakeBrowser, type SentCommand } from "./FakeBrowser.ts"

const Pressed = Schema.Struct({ type: Schema.Literal("mousePressed"), x: Schema.Number, y: Schema.Number })
const isPressed = Schema.is(Pressed)

/** A query for the fake page's frame, whose selector is `iframe`. */
const isFrameQuery = Schema.is(Schema.Struct({ selector: Schema.Literal("iframe") }))

/**
 * Clicks an element of a fake page whose boxes are `quads`, in a viewport of
 * 800 by 600, and with `frame`, in a frame of the page whose content box is
 * that quad: where the mouse button was pressed, or the click's error.
 */
const clickOn = (quads: ReadonlyArray<ReadonlyArray<number>>, frame?: ReadonlyArray<number>) =>
  Effect.gen(function*() {
    const pressed: Array<{ readonly x: number; readonly y: number }> = []
    const answer = (command: SentCommand) => {
      switch (command.method) {
        case "DOM.getDocument":
          return { result: { root: { nodeId: 1 } } }
        // The frame's element is node 3, and its document node 4.
        case "DOM.querySelector":
          return { result: { nodeId: isFrameQuery(command.params) ? 3 : 2 } }
        case "DOM.describeNode":
          return { result: { node: { localName: "iframe", contentDocument: { backendNodeId: 9 } } } }
        case "DOM.pushNodesByBackendIdsToFrontend":
          return { result: { nodeIds: [4] } }
        case "DOM.getBoxModel":
          return { result: { model: { content: frame ?? [] } } }
        case "DOM.getContentQuads":
          return { result: { quads } }
        case "Page.getLayoutMetrics":
          return { result: { cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 } } }
        case "Input.dispatchMouseEvent":
          if (isPressed(command.params)) pressed.push({ x: command.params.x, y: command.params.y })
          return { result: {} }
        default:
          return { result: {} }
      }
    }
    const browser = yield* makeFakeBrowser(answer)
    const connection = yield* Connection.make(browser.transport)
    // The page's channel alone, which is all a click sends on.
    const page: Page.Page = { type: "page", targetId: "F1", cdpSessionId: "S1", ...connection.attached("S1") }
    const clicked = yield* Effect.result(
      Input.click(page, frame === undefined ? { selector: "a" } : { selector: "a", frame: "iframe" })
    )
    return { clicked, pressed }
  }).pipe(Effect.scoped)

describe("Input.click", () => {
  it.effect("presses at the center of a box wholly within the viewport", () =>
    Effect.gen(function*() {
      const { pressed } = yield* clickOn([[10, 20, 110, 20, 110, 60, 10, 60]])
      assert.deepStrictEqual(pressed, [{ x: 60, y: 40 }])
    }))

  it.effect("presses at the middle of the part of a box the viewport's edge cuts", () =>
    Effect.gen(function*() {
      const { pressed } = yield* clickOn([[-100, 20, 100, 20, 100, 60, -100, 60]])
      assert.deepStrictEqual(pressed, [{ x: 50, y: 40 }])
    }))

  it.effect("presses inside a turned box's visible part, not inside the rectangle around it", () =>
    Effect.gen(function*() {
      // A strip turned 45 degrees over the viewport's corner: every point of it has |x + y| <= 2.
      const { pressed: [point] } = yield* clickOn([[-101, 99, 99, -101, 101, -99, -99, 101]])
      assert.isDefined(point)
      const { x, y } = point ?? { x: -1, y: -1 }
      assert.isAtMost(Math.abs(x + y), 2)
      assert.isAtLeast(x, 0)
      assert.isAtLeast(y, 0)
    }))

  it.effect("presses on the first of its boxes with a part on screen, as on a link a line break wraps", () =>
    Effect.gen(function*() {
      const { pressed } = yield* clickOn([[900, 20, 1000, 20, 1000, 40, 900, 40], [0, 40, 60, 40, 60, 60, 0, 60]])
      assert.deepStrictEqual(pressed, [{ x: 30, y: 50 }])
    }))

  it.effect("fails, pressing nothing, for an element with no box on screen or one with no area", () =>
    Effect.gen(function*() {
      for (
        const quads of [
          [[900, 20, 1000, 20, 1000, 60, 900, 60]],
          [[-50, -50, -10, -50, -10, -10, -50, -10]],
          [[10, 20, 110, 20, 110, 20, 10, 20]]
        ]
      ) {
        const { clicked, pressed } = yield* clickOn(quads)
        assert.isTrue(clicked._tag === "Failure", JSON.stringify(quads))
        if (clicked._tag === "Failure") {
          assert.deepStrictEqual([clicked.failure._tag, clicked.failure.message], [
            "ElementUnavailable",
            "The element a has no part within the viewport to aim at"
          ])
        }
        assert.deepStrictEqual(pressed, [])
      }
    }))

  it.effect("presses within a frame's box, cut to it whichever way its corners turn, mirrored or turned", () =>
    Effect.gen(function*() {
      // The element runs from y 0 to 500; the frame shows its top 100 pixels, 200 wide.
      const element = [0, 0, 200, 0, 200, 500, 0, 500]
      const frames = [
        [0, 0, 200, 0, 200, 100, 0, 100],
        // The same box with its corners the other way round, as a frame mirrored by its transform gives.
        [200, 0, 0, 0, 0, 100, 200, 100]
      ]
      for (const frame of frames) {
        const { pressed } = yield* clickOn([element], frame)
        assert.deepStrictEqual(pressed, [{ x: 100, y: 50 }], JSON.stringify(frame))
      }
      // A frame turned 45 degrees about its top corner, a square on its point.
      const turned = [0, 0, 70.71, 70.71, 0, 141.42, -70.71, 70.71]
      // The point lies inside it, |x| + |y - 70.71| <= 70.71, and on the element's side of x = 0.
      const { pressed: [point] } = yield* clickOn([element], turned)
      const { x, y } = point ?? { x: -1, y: -1 }
      assert.isAtMost(Math.abs(x) + Math.abs(y - 70.71), 70.71 + 1e-6)
      assert.isAtLeast(x, 0)
      // An element in the turned frame's bounding rectangle, in its top right corner, but outside the frame
      // itself: cut to the rectangle, it would be pressed; cut to the frame, nothing of it shows.
      const outside = yield* clickOn([[40, 0, 70, 0, 70, 30, 40, 30]], turned)
      assert.deepStrictEqual(
        [
          outside.clicked._tag === "Failure" ? outside.clicked.failure.message : outside.clicked._tag,
          outside.pressed
        ],
        ["The element a in the frame iframe has no part within the viewport and the boxes of its frames to aim at", []]
      )
    }))

  it.effect("fails, pressing nothing, for an element in a frame whose box has no area", () =>
    Effect.gen(function*() {
      for (
        const frame of [
          // No height, as `height: 0` gives; no width; and no scale, as `transform: scale(0)` gives.
          [0, 0, 300, 0, 300, 0, 0, 0],
          [0, 0, 0, 0, 0, 100, 0, 100],
          [50, 50, 50, 50, 50, 50, 50, 50]
        ]
      ) {
        const { clicked, pressed } = yield* clickOn([[0, 0, 200, 0, 200, 500, 0, 500]], frame)
        assert.isTrue(clicked._tag === "Failure", JSON.stringify(frame))
        if (clicked._tag === "Failure") {
          assert.deepStrictEqual([clicked.failure._tag, clicked.failure.message], [
            "ElementUnavailable",
            "The element a in the frame iframe has no part within the viewport and the boxes of its frames to aim at"
          ])
        }
        assert.deepStrictEqual(pressed, [], JSON.stringify(frame))
      }
    }))
})
