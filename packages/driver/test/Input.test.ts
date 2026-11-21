// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as Connection from "../src/Connection.ts"
import * as Input from "../src/Input.ts"
import * as IsolatedWorld from "../src/IsolatedWorld.ts"
import type * as Page from "../src/Page.ts"
import { makeFakeBrowser, type SentCommand } from "./FakeBrowser.ts"

const Pressed = Schema.Struct({ type: Schema.Literal("mousePressed"), x: Schema.Number, y: Schema.Number })
const isPressed = Schema.is(Pressed)

/** A query for the fake page's frame, whose selector is `iframe`. */
const isFrameQuery = Schema.is(Schema.Struct({ selector: Schema.Literal("iframe") }))

/**
 * Clicks an element of a fake page whose boxes are `quads`, in a viewport of
 * 800 by 600, and with `frame`, in a frame of the page whose content box is
 * that quad: where the mouse button was pressed, or the click's error. The
 * page's content is `devicePixels` device pixels wide for its 800 CSS
 * pixels, so that a device pixel is 800 over that wide.
 */
const clickOn = (
  quads: ReadonlyArray<ReadonlyArray<number>>,
  frame?: ReadonlyArray<number>,
  scale: { readonly devicePixels: number; readonly cssPixels: number } = { devicePixels: 800, cssPixels: 800 }
) =>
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
          return {
            result: {
              cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: Math.round(scale.cssPixels), clientHeight: 600 },
              // The viewport's widths are whole numbers, the content's keep their fractions.
              layoutViewport: { pageX: 0, pageY: 0, clientWidth: Math.round(scale.devicePixels), clientHeight: 600 },
              contentSize: { x: 0, y: 0, width: scale.devicePixels, height: 600 },
              cssContentSize: { x: 0, y: 0, width: scale.cssPixels, height: 600 }
            }
          }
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

  it.effect("presses on a device pixel, but inside a box a pixel wide, not on the edge the box beside it starts at", () =>
    Effect.gen(function*() {
      // The center, 60.5, is as near 60 as 61 on the grid of device pixels; the lower, well inside.
      assert.deepStrictEqual((yield* clickOn([[10, 20, 111, 20, 111, 60, 10, 60]])).pressed, [{ x: 60, y: 40 }])
      // A box a pixel wide has no place on the grid inside it: its left edge, which its own hit test takes, not
      // its right, where the next box can begin.
      assert.deepStrictEqual((yield* clickOn([[10, 20, 11, 20, 11, 60, 10, 60]])).pressed, [{ x: 10, y: 40 }])
      // A thin strip along x = 3y + 1, its center (11.5, 3.5): none of the four places nearest the center is in
      // it, and the nearest that is, (10, 3), lies on the next ring out.
      assert.deepStrictEqual((yield* clickOn([[8.3, 2.5, 8.7, 2.5, 14.7, 4.5, 14.3, 4.5]])).pressed, [{ x: 10, y: 3 }])
      // A box whose only grid line is its right edge, or its bottom one, where the box beside it begins, and one
      // at the viewport's right edge: the center, as on a box smaller than a device pixel.
      assert.deepStrictEqual((yield* clickOn([[10.75, 20, 11, 20, 11, 60, 10.75, 60]])).pressed, [{ x: 10.875, y: 40 }])
      assert.deepStrictEqual((yield* clickOn([[10, 10.25, 60, 10.25, 60, 11, 10, 11]])).pressed, [{ x: 35, y: 10.625 }])
      // A thin strip rising 3 pixels in 1,000, whose one place on the grid inside it, (165, 10), lies past the
      // search's 64 device pixels from its center: the center.
      assert.deepStrictEqual(
        (yield* clickOn([[30.25, 9.59565, 170.25, 10.01565, 170.25, 10.01585, 30.25, 9.59585]])).pressed,
        [{ x: 100.25, y: 9.80575 }]
      )
      // At a scale of 1.25, a device pixel is 0.8 CSS pixels: 1,251 device pixels for 1,000.8 CSS pixels, read
      // from the content's widths with their fractions. The viewport's whole widths, 1,251 for 1,001, would make
      // it 0.80016, and put the center (400.03, 40.1) at 400.08 rather than 400.
      const [scaled] = (yield* clickOn([[390.03, 30.1, 410.03, 30.1, 410.03, 50.1, 390.03, 50.1]], undefined, {
        devicePixels: 1_251,
        cssPixels: 1_000.8
      })).pressed
      assert.approximately(scaled?.x ?? 0, 400, 1e-9)
      assert.approximately(scaled?.y ?? 0, 40, 1e-9)
      // Half past the viewport's right edge, half a pixel tall: (800, 10) lies on its top edge, but on the viewport's
      // right one, where nothing of the page is: the center of the part on screen.
      assert.deepStrictEqual((yield* clickOn([[799.5, 10, 800.5, 10, 800.5, 10.5, 799.5, 10.5]])).pressed, [{
        x: 799.75,
        y: 10.25
      }])
      assert.deepStrictEqual((yield* clickOn([[799.25, 20, 800, 20, 800, 60, 799.25, 60]])).pressed, [{
        x: 799.625,
        y: 40
      }])
      // Cut by the viewport's left edge through a corner, which the cut then repeats: a place on the grid all the same.
      assert.deepStrictEqual((yield* clickOn([[-2, 4, 0, 2, 5, 7, 3, 9]])).pressed, [{ x: 2, y: 5 }])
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

describe("Input.ScrollDistance", () => {
  it("takes up to 100,000 pixels either way, and nothing else, so that a scroll's notches can be counted", () => {
    assert.strictEqual(Input.ScrollDistance.make(-100_000), -100_000)
    for (const distance of [100_001, -100_001, Number.MAX_SAFE_INTEGER, Number.POSITIVE_INFINITY, Number.NaN]) {
      assert.isFalse(Schema.is(Input.ScrollDistance)(distance), String(distance))
    }
  })
})

describe("Input.WheelNotch", () => {
  it("takes a notch of 1 to 10,000 pixels, and nothing else, so that its notches can always be counted", () => {
    assert.strictEqual(Input.WheelNotch.make(120), 120)
    for (const notch of [0, Number.MIN_VALUE, 0.5, -100, 10_001, Number.POSITIVE_INFINITY, Number.NaN]) {
      assert.isFalse(Schema.is(Input.WheelNotch)(notch), String(notch))
    }
  })
})

/** A command's parameters, as an object of any fields. */
const Params = Schema.Record(Schema.String, Schema.Unknown)

/**
 * Scrolls a fake page 600 pixels down in notches of 120, over the viewport's
 * center, the page's isolated world answering each run of the driver's code
 * with what `answers` gives in turn, after the watch's first read: the
 * wheel events sent, and how the scroll ended.
 */
const scrollOnFakeWorld = (
  answers: ReadonlyArray<
    { readonly value: "go" | "stop" | "unseen" | "lost" } | { readonly threw: string } | { readonly error: string }
  >,
  x = 0,
  setupError?: string
) =>
  Effect.gen(function*() {
    let wheels = 0
    let reads = 0
    const answer = (command: SentCommand) => {
      const params = Schema.decodeUnknownSync(Params)(command.params)
      switch (command.method) {
        case "Page.getLayoutMetrics":
          return {
            result: {
              cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
              layoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
              contentSize: { x: 0, y: 0, width: 800, height: 600 },
              cssContentSize: { x: 0, y: 0, width: 800, height: 600 }
            }
          }
        case "Page.createIsolatedWorld":
          return { result: { executionContextId: 1 } }
        // The world's check finds its global object, or the browser answers `setupError`.
        case "Runtime.evaluate":
          return setupError === undefined
            ? { result: { result: { type: "object", objectId: "G1" } } }
            : { error: { code: -32000, message: setupError } }
        case "Runtime.callFunctionOn": {
          // The world's own setup, its console and then its runner, and then each run of the driver's code through
          // the runner: the watch, then a read a notch.
          if (params["awaitPromise"] !== true) {
            // The runner, asked to describe what was thrown: nothing more.
            if (String(params["objectId"]).startsWith("W")) {
              return { result: { result: { type: "string", value: "{}" } } }
            }
            if (String(params["functionDeclaration"]).includes("asText")) {
              return { result: { result: { type: "function", objectId: "W1" } } }
            }
            return { result: { result: { type: "undefined" } } }
          }
          const next = reads === 0 ? { value: "go" } : answers[reads - 1] ?? { value: "go" }
          reads += 1
          if ("error" in next) return { error: { code: -32000, message: next.error } }
          return "threw" in next
            ? {
              result: {
                result: { type: "object" },
                exceptionDetails: {
                  exceptionId: 1,
                  text: "Uncaught",
                  lineNumber: 0,
                  columnNumber: 0,
                  exception: { type: "string", value: next.threw }
                }
              }
            }
            : { result: { result: { type: "string", value: JSON.stringify(next.value) } } }
        }
        case "Input.dispatchMouseEvent":
          if (params["type"] === "mouseWheel") wheels += 1
          return { result: {} }
        default:
          return { result: {} }
      }
    }
    const browser = yield* makeFakeBrowser(answer)
    const connection = yield* Connection.make(browser.transport)
    const page: Page.Page = { type: "page", targetId: "F1", cdpSessionId: "S1", ...connection.attached("S1") }
    const world = yield* IsolatedWorld.make(page, { closesWithPage: true })
    const ended = yield* Effect.result(Input.scroll(page, world, {
      x: Input.ScrollDistance.make(x),
      y: Input.ScrollDistance.make(600),
      notch: Input.WheelNotch.make(120)
    }))
    return { wheels, ended }
  }).pipe(Effect.scoped)

describe("Input.scroll", () => {
  it.effect("ends an axis when the read stops the wheel, and the whole scroll when the page drew no frame", () =>
    Effect.gen(function*() {
      const all = yield* scrollOnFakeWorld([])
      assert.strictEqual(all.wheels, 5)
      // Its box at its end after the first notch: that axis ends, and the next has its own notches.
      const stopped = yield* scrollOnFakeWorld([{ value: "stop" }], 600)
      assert.strictEqual(stopped.wheels, 1 + 5)
      assert.strictEqual(stopped.ended._tag, "Success")
      // No frame drawn after the first notch: the scroll ends, the axis after it too.
      const unseen = yield* scrollOnFakeWorld([{ value: "unseen" }], 600)
      assert.strictEqual(unseen.wheels, 1)
      assert.strictEqual(unseen.ended._tag, "Success")
      // The watch lost with its document, as the first notch took the page to another: the same.
      const lost = yield* scrollOnFakeWorld([{ value: "lost" }], 600)
      assert.strictEqual(lost.wheels, 1)
    }))

  it.effect("ends the whole scroll when the page goes to another document as a read is awaited, or the world is made", () =>
    Effect.gen(function*() {
      // The read after the first notch, its document left as it was awaited: the scroll ends, the axis after it too.
      const left = yield* scrollOnFakeWorld([{ error: "Inspected target navigated or closed" }], 600)
      assert.strictEqual(left.wheels, 1)
      assert.strictEqual(left.ended._tag, "Success")
      // The world's making, as the page goes: the watch cannot be read, so one notch, and no more.
      const unmade = yield* scrollOnFakeWorld([], 600, "Inspected target navigated or closed")
      assert.strictEqual(unmade.wheels, 1)
      assert.strictEqual(unmade.ended._tag, "Success")
    }))

  it.effect("fails with the world's error, and turns no more notches, when the driver's code in the world fails", () =>
    Effect.gen(function*() {
      const { wheels, ended } = yield* scrollOnFakeWorld([{ threw: "boom" }])
      assert.strictEqual(wheels, 1)
      assert.isTrue(ended._tag === "Failure" && ended.failure._tag === "EvaluationError")
    }))
})
