// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as Connection from "../src/Connection.ts"
import * as Input from "../src/Input.ts"
import type * as Page from "../src/Page.ts"
import { makeFakeBrowser, type SentCommand } from "./FakeBrowser.ts"

const Pressed = Schema.Struct({ type: Schema.Literal("mousePressed"), x: Schema.Number, y: Schema.Number })
const isPressed = Schema.is(Pressed)

/**
 * Clicks an element of a fake page whose boxes are `quads`, in a viewport of
 * 800 by 600: where the mouse button was pressed, or the click's error.
 */
const clickOn = (quads: ReadonlyArray<ReadonlyArray<number>>) =>
  Effect.gen(function*() {
    const pressed: Array<{ readonly x: number; readonly y: number }> = []
    const answer = (command: SentCommand) => {
      switch (command.method) {
        case "DOM.getDocument":
          return { result: { root: { nodeId: 1 } } }
        case "DOM.querySelector":
          return { result: { nodeId: 2 } }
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
    const clicked = yield* Effect.result(Input.click(page, { selector: "a" }))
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
})
