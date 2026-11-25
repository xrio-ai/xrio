// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Option, Random, Scheduler, Schema } from "effect"
import { TestClock } from "effect/testing"
import * as Connection from "../src/Connection.ts"
import * as Humanize from "../src/Humanize.ts"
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
      Input.click(
        yield* Input.makeHand(page, { humanize: false }),
        frame === undefined ? { selector: "a" } : { selector: "a", frame: "iframe" }
      )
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
    const ended = yield* Effect.result(Input.scroll(yield* Input.makeHand(page, { humanize: false }), world, {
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

/** A command the fake page received, with when, in milliseconds from the first. */
interface Received {
  readonly at: number
  readonly method: string
  readonly params: Record<string, unknown>
}

/** How `onFakePage`'s page answers, beyond its defaults. */
interface FakePageOptions {
  /** The box of the element each `DOM.getContentQuads` asks for in turn, the last kept for the rest. */
  readonly quads?: ReadonlyArray<ReadonlyArray<number>>
  /** The node each `DOM.querySelector` finds in turn, the last kept for the rest: by default 2. */
  readonly nodes?: ReadonlyArray<number>
  /** What each read of a scroll's watch answers after the first, by its place: by default `go`. */
  readonly answer?: (read: number) => "go" | "stop" | "unseen" | "lost"
  /**
   * What the world's read of whether a scroll's element is in view answers once the wheel has stopped, `gone` for
   * the world's context gone with its document: by default `some`, as for the element, wholly in the viewport.
   */
  readonly shown?: "some" | "none" | "unseen" | "gone"
  /** How long the page holds its answer to the first key's press, in milliseconds: by default it answers at once. */
  readonly slowKeyMs?: number
  /** Until when the page holds its answer to the first key's press: by default it answers at once. */
  readonly keyHeldUntil?: Effect.Effect<void>
  /** Told of every command the page receives. */
  readonly seen?: (method: string, params: Record<string, unknown>) => void
  /** The browser's refusal of each `DOM.scrollIntoViewIfNeeded` after the first; by default, none. */
  readonly restoreError?: string
  /** How many of the first `DOM.resolveNode`s the browser refuses, as when a read of the document ended the id. */
  readonly resolveRefusals?: number
  /**
   * How long the first key's press takes to reach the page, in milliseconds, which then answers it at once: by
   * default it reaches it at once.
   */
  readonly lateKeyMs?: number
  /**
   * Which of the pointer's moves, counting from 1, takes how long to reach the page, in milliseconds, which then
   * answers it at once: by default each reaches it at once.
   */
  readonly lateMove?: { readonly nth: number; readonly ms: number }
  /**
   * What the world's hit test answers at each point, with how many moves of the pointer the page has received: by
   * default `on` everywhere.
   */
  readonly hit?: (x: number, y: number, moves: number) => "on" | "off" | "unread" | "gone"
  /** How many of the screen's device pixels make one CSS pixel: by default 1. */
  readonly scale?: number
  /** The commands the page refuses, as the browser refuses a command it cannot carry out. */
  readonly refused?: (method: string, params: Record<string, unknown>) => boolean
  /** The message of each refusal of `refused`: by default `Refused by the test`. */
  readonly refusal?: string
  /** The first command, by what it asks, that the page refuses once it has received it and `when` has ended. */
  readonly refusedLater?: {
    readonly which: (method: string, params: Record<string, unknown>) => boolean
    readonly when: Effect.Effect<void>
  }
  /** The commands, by what they ask, the page refuses the first time it receives one. */
  readonly refusedFirst?: (method: string, params: Record<string, unknown>) => boolean
  /** The commands, by what they ask, the page never answers. */
  readonly unansweredIf?: (method: string, params: Record<string, unknown>) => boolean
  /** The commands the page never answers. */
  readonly unanswered?: ReadonlySet<string>
  /**
   * The first command, by what it asks, whose answer the page holds until `until` has ended, `reached` done once
   * the page holds it.
   */
  readonly heldAnswer?: {
    readonly which: (method: string, params: Record<string, unknown>) => boolean
    readonly until: Effect.Effect<void>
    readonly reached?: Deferred.Deferred<void>
  }
  /** The commands, by what they ask, the page refuses, each once it has received it and `when` has ended. */
  readonly refusedFrom?: {
    readonly which: (method: string, params: Record<string, unknown>) => boolean
    readonly when: Effect.Effect<void>
  }
}

/**
 * Runs `input` with a hand on a fake page whose one element's box is
 * `[300, 200]` to `[500, 240]`, in a viewport of 800 by 600 whose CSS pixel
 * is one device pixel, with an isolated world whose every read of a
 * scroll's watch answers that the wheel goes on, as `options` changes them;
 * the hand made and the input run with draws seeded with `seed`: the input
 * commands it received, in order, each with when, on Effect's monotonic
 * clock, the real one unless the test turns a clock of its own.
 */
const onFakePage = (
  humanize: boolean,
  input: (hand: Input.Hand, world: IsolatedWorld.IsolatedWorld) => Effect.Effect<void, unknown>,
  seed: string,
  options: FakePageOptions = {}
) =>
  Effect.gen(function*() {
    const received: Array<Received> = []
    // Effect's monotonic clock, which a test can turn, and when it stood as the page opened.
    const clock = yield* Clock.Clock
    const now = () => Number(clock.monotonicTimeNanosUnsafe()) / 1_000_000
    const start = now()
    let quadsAsked = 0
    let nodesAsked = 0
    let reads = 0
    let intoViews = 0
    let resolves = 0
    // The command the page refuses later, once it has received it.
    let refusing: SentCommand | undefined
    // Whether the page has refused the command `refusedFirst` names.
    let refusedOnce = false
    // The commands `refusedFrom` names that wait for its `when`, and whether it has ended.
    const refusals = { waiting: [] as Array<SentCommand>, now: false }
    let moves = 0
    // The first key's press, held until the page answers it.
    let heldKey: SentCommand | undefined
    const held = () => heldKey
    // The command whose answer the page holds, as `heldAnswer` says, with that answer.
    let holdingAnswer: { readonly command: SentCommand; readonly answer: unknown } | undefined
    const answerNow = (command: SentCommand) => {
      const params = Schema.decodeUnknownSync(Params)(command.params)
      options.seen?.(command.method, params)
      const moved = command.method === "Input.dispatchMouseEvent" && params["type"] === "mouseMoved"
      if (moved) moves += 1
      // A press or a move that reaches the page late is taken as it reaches it.
      const lateKey = options.lateKeyMs !== undefined && heldKey === undefined &&
        command.method === "Input.dispatchKeyEvent" && params["type"] === "keyDown"
      const lateMove = options.lateMove !== undefined && heldKey === undefined && moved &&
        moves === options.lateMove.nth
      if (command.method.startsWith("Input.") && !lateKey && !lateMove) {
        received.push({ at: now() - start, method: command.method, params })
      }
      if (lateMove) {
        heldKey = command
        return undefined
      }
      if (options.unanswered?.has(command.method) === true) return undefined
      if (options.unansweredIf?.(command.method, params) === true) return undefined
      if (refusing === undefined && options.refusedLater?.which(command.method, params) === true) {
        refusing = command
        return undefined
      }
      if (options.refusedFrom?.which(command.method, params) === true) {
        if (refusals.now) return { error: { code: -32000, message: "Refused by the test" } }
        refusals.waiting.push(command)
        return undefined
      }
      if (!refusedOnce && options.refusedFirst?.(command.method, params) === true) {
        refusedOnce = true
        return { error: { code: -32000, message: "Refused by the test" } }
      }
      if (options.refused?.(command.method, params) === true) {
        return { error: { code: -32000, message: options.refusal ?? "Refused by the test" } }
      }
      switch (command.method) {
        case "DOM.getDocument":
          return { result: { root: { nodeId: 1 } } }
        case "DOM.querySelector": {
          const nodes = options.nodes ?? [2]
          return { result: { nodeId: nodes[Math.min(nodesAsked++, nodes.length - 1)] ?? 2 } }
        }
        case "DOM.getContentQuads": {
          const quads = options.quads ?? [[300, 200, 500, 200, 500, 240, 300, 240]]
          return { result: { quads: [quads[Math.min(quadsAsked++, quads.length - 1)] ?? []] } }
        }
        case "Page.getLayoutMetrics":
          return {
            result: {
              cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
              layoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
              contentSize: { x: 0, y: 0, width: 800 * (options.scale ?? 1), height: 600 * (options.scale ?? 1) },
              cssContentSize: { x: 0, y: 0, width: 800, height: 600 }
            }
          }
        // Each node's reference in its document's script context, named after its id.
        case "DOM.resolveNode": {
          resolves += 1
          if (resolves <= (options.resolveRefusals ?? 0)) {
            return { error: { code: -32000, message: "Could not find node with given id" } }
          }
          return {
            result: { object: { type: "object", subtype: "node", objectId: `node-${String(params["nodeId"])}` } }
          }
        }
        case "DOM.scrollIntoViewIfNeeded":
          intoViews += 1
          return intoViews > 1 && options.restoreError !== undefined
            ? { error: { code: -32000, message: options.restoreError } }
            : { result: {} }
        case "Input.dispatchKeyEvent":
          if (
            (options.slowKeyMs !== undefined || options.lateKeyMs !== undefined ||
              options.keyHeldUntil !== undefined) &&
            heldKey === undefined &&
            params["type"] === "keyDown"
          ) {
            heldKey = command
            return undefined
          }
          return { result: {} }
        case "Page.createIsolatedWorld":
          return { result: { executionContextId: 1 } }
        case "Runtime.evaluate":
          return { result: { result: { type: "object", objectId: "G1" } } }
        case "Runtime.callFunctionOn": {
          // The world's own setup, its console and then its runner; then each read: a landing's hit test, as `hit`
          // answers, the read of whether a scroll's element is in view, as `shown` answers, or the watch, then
          // `answer`'s; and a hold's check of the world's global after a refusal, answered below as found.
          const declaration = String(params["functionDeclaration"])
          if (declaration.includes("return \"unread\"")) {
            // The node, by its handle, and then the point's two numbers.
            const [x, y] = Array.isArray(params["arguments"])
              ? params["arguments"].flatMap((argument: unknown) =>
                typeof argument === "object" && argument !== null && "value" in argument ? [Number(argument.value)] : []
              )
              : []
            const value = options.hit?.(x ?? NaN, y ?? NaN, moves) ?? "on"
            // The world's context gone with its document, as after a navigation.
            if (value === "gone") return { error: { code: -32000, message: "Cannot find context with specified id" } }
            return { result: { result: { type: "string", value } } }
          }
          // The read, once the wheel has stopped, of whether the scroll's element is in view.
          if (declaration.includes("IntersectionObserver")) {
            const value = options.shown ?? "some"
            if (value === "gone") return { error: { code: -32000, message: "Cannot find context with specified id" } }
            return { result: { result: { type: "string", value } } }
          }
          if (params["awaitPromise"] === true) {
            const value = reads === 0 ? "go" : options.answer?.(reads) ?? "go"
            reads += 1
            return { result: { result: { type: "string", value: JSON.stringify(value) } } }
          }
          if (String(params["functionDeclaration"]).includes("asText")) {
            return { result: { result: { type: "function", objectId: "W1" } } }
          }
          return { result: { result: { type: "undefined" } } }
        }
        default:
          return { result: {} }
      }
    }
    const answer = (command: SentCommand) => {
      const reply = answerNow(command)
      if (
        holdingAnswer === undefined && reply !== undefined &&
        options.heldAnswer?.which(command.method, Schema.decodeUnknownSync(Params)(command.params)) === true
      ) {
        holdingAnswer = { command, answer: reply }
        return undefined
      }
      return reply
    }
    const browser = yield* makeFakeBrowser(answer)
    const holdMs = options.slowKeyMs ?? options.lateKeyMs ?? options.lateMove?.ms
    const holding = options.keyHeldUntil ?? (holdMs === undefined ? undefined : Effect.sleep(Duration.millis(holdMs)))
    if (holding !== undefined) {
      yield* Effect.gen(function*() {
        let pending = held()
        while (pending === undefined) {
          yield* Effect.sleep("5 millis")
          pending = held()
        }
        yield* holding
        if (options.lateKeyMs !== undefined || options.lateMove !== undefined) {
          const params = Schema.decodeUnknownSync(Params)(pending.params)
          received.push({ at: now() - start, method: pending.method, params })
        }
        yield* browser.reply({ id: pending.id, result: {}, sessionId: pending.sessionId })
      }).pipe(Effect.forkScoped)
    }
    const heldAnswer = options.heldAnswer
    if (heldAnswer !== undefined) {
      yield* Effect.gen(function*() {
        let kept = holdingAnswer
        while (kept === undefined) {
          yield* Effect.sleep("1 millis")
          kept = holdingAnswer
        }
        if (heldAnswer.reached !== undefined) yield* Deferred.succeed(heldAnswer.reached, undefined)
        yield* heldAnswer.until
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the answer the page would have sent at once
        const reply = kept.answer as { readonly result: unknown }
        yield* browser.reply({ id: kept.command.id, ...reply, sessionId: kept.command.sessionId })
      }).pipe(Effect.forkScoped)
    }
    const refusedFrom = options.refusedFrom
    if (refusedFrom !== undefined) {
      yield* Effect.gen(function*() {
        yield* refusedFrom.when
        refusals.now = true
        for (const command of refusals.waiting.splice(0)) {
          yield* browser.reply({
            id: command.id,
            error: { code: -32000, message: "Refused by the test" },
            sessionId: command.sessionId
          })
        }
      }).pipe(Effect.forkScoped)
    }
    const refusedLater = options.refusedLater
    if (refusedLater !== undefined) {
      yield* Effect.gen(function*() {
        let command = refusing
        while (command === undefined) {
          yield* Effect.sleep("1 millis")
          command = refusing
        }
        yield* refusedLater.when
        yield* browser.reply({
          id: command.id,
          error: { code: -32000, message: "Refused by the test" },
          sessionId: command.sessionId
        })
      }).pipe(Effect.forkScoped)
    }
    const connection = yield* Connection.make(browser.transport)
    const page: Page.Page = { type: "page", targetId: "F1", cdpSessionId: "S1", ...connection.attached("S1") }
    const world = yield* IsolatedWorld.make(page, { closesWithPage: true })
    yield* Effect.gen(function*() {
      yield* input(yield* Input.makeHand(page, humanize ? { humanize, world } : { humanize }), world)
    }).pipe(Random.withSeed(seed))
    return received
  }).pipe(Effect.scoped)

/** The gaps between each of `times` and the next. */
const gapsOf = (times: ReadonlyArray<number>) => times.slice(1).map((time, index) => time - (times[index] ?? 0))

/**
 * A text of `length` of `character`, `a` unless given, the first `first` if given, read through an iterator that
 * counts what it has handed out, with what it has handed out so far.
 */
const counted = (length: number, character = "a", first = character) => {
  let read = 0
  const text = Object.assign(new String(first + character.repeat(length - 1)), {
    *[Symbol.iterator]() {
      for (let at = 0; at < length; at++) {
        read += 1
        yield at === 0 ? first : character
      }
    }
  })
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a string whose reading the test can count
  return { text: text as unknown as string, read: () => read }
}

/**
 * What the page has received of `input`, cut short once the release `refused` names has reached it, which the page
 * refuses once the input has been cut short; waited for until `settled` holds of it, or 2 s.
 */
const refusedAfter = (
  input: (hand: Input.Hand) => Effect.Effect<void, unknown>,
  refused: (method: string, params: Record<string, unknown>) => boolean,
  settled: (events: ReadonlyArray<string>) => boolean
) => {
  const events: Array<string> = []
  const state = { reached: false }
  return Effect.gen(function*() {
    const cut = yield* Deferred.make<void>()
    yield* onFakePage(
      false,
      (hand) =>
        Effect.gen(function*() {
          const running = yield* Effect.forkChild(input(hand))
          while (!state.reached) yield* Effect.sleep("1 millis")
          yield* Fiber.interrupt(running)
          yield* Deferred.succeed(cut, undefined)
          for (let waited = 0; waited < 400 && !settled(events); waited++) yield* Effect.sleep("5 millis")
        }),
      "refused later",
      {
        refusedLater: { which: refused, when: Deferred.await(cut) },
        seen: (method, params) => {
          if (method.startsWith("Input.dispatch") && params["type"] !== "mouseMoved") {
            events.push(
              [params["type"], params["code"], params["modifiers"] ?? 0].filter((part) => part !== undefined)
                .map(String).join(" ")
            )
          }
          if (refused(method, params)) state.reached = true
        }
      }
    )
    return events
  })
}

/**
 * The input commands the page has received of typing `A`, with Humanize or without as `humanize` says, cut short
 * once the key event `cutAt` names has reached it, each key event by its type, code and modifiers and every other by
 * its method and type, on a page as `options` say, given an effect that ends once the typing has been cut short and
 * the commands so far; waited for until `settled` holds of them, or 2 s; and then of `after`, run with the same hand
 * and the commands so far.
 */
const keyEventsCutShort = (
  humanize: boolean,
  cutAt: (method: string, params: Record<string, unknown>) => boolean,
  options: (cut: Effect.Effect<void>, events: ReadonlyArray<string>) => FakePageOptions,
  settled: (events: ReadonlyArray<string>) => boolean = (events) => events.includes("keyUp ShiftLeft 0"),
  after: (
    hand: Input.Hand,
    events: ReadonlyArray<string>,
    world: IsolatedWorld.IsolatedWorld
  ) => Effect.Effect<void, unknown> = () => Effect.void
) => {
  const events: Array<string> = []
  const state = { reached: false }
  return Effect.gen(function*() {
    const cut = yield* Deferred.make<void>()
    yield* onFakePage(
      humanize,
      (hand, world) =>
        Effect.gen(function*() {
          const running = yield* Effect.forkChild(Input.typeText(hand, "A"))
          while (!state.reached) yield* Effect.sleep("1 millis")
          yield* Fiber.interrupt(running)
          yield* Deferred.succeed(cut, undefined)
          yield* until(() => settled(events))
          yield* after(hand, events, world)
        }),
      "cut short",
      {
        ...options(Deferred.await(cut), events),
        seen: (method, params) => {
          if (method === "Input.dispatchKeyEvent") {
            events.push(
              `${String(params["type"])} ${String(params["code"])} ${JSON.stringify(params["modifiers"] ?? 0)}`
            )
          } else if (method.startsWith("Input.")) {
            events.push(`${method} ${String(params["type"])}`)
          }
          if (cutAt(method, params)) state.reached = true
        }
      }
    )
    return events
  })
}

/** Waits until `done` holds, or 2 s. */
const until = (done: () => boolean) =>
  Effect.gen(function*() {
    for (let waited = 0; waited < 400 && !done(); waited++) yield* Effect.sleep("5 millis")
  })

/** Whether `events` hold Shift's release. */
const shiftReleased = (events: ReadonlyArray<string>) => events.includes("keyUp ShiftLeft 0")

/** Whether `events` hold two releases of A with Shift's modifier. */
const twoReleasesOfA = (events: ReadonlyArray<string>) =>
  events.filter((event) => event === "keyUp KeyA 8").length === 2

/** Whether a command the page received is B's press. */
const keyDownOfB = (method: string, params: Record<string, unknown>) =>
  method === "Input.dispatchKeyEvent" && params["type"] === "keyDown" && params["code"] === "KeyB"

/** Whether a command the page received is a move of the pointer. */
const pointerMove = (method: string, params: Record<string, unknown>) =>
  method === "Input.dispatchMouseEvent" && params["type"] === "mouseMoved"

/** A click on the element `a`. */
const clickOnA = (hand: Input.Hand) => Input.click(hand, { selector: "a" })

/** Whether a command the page received is A's key event of `type`. */
const keyEventOfA = (type: string) => (method: string, params: Record<string, unknown>) =>
  method === "Input.dispatchKeyEvent" && params["type"] === type && params["code"] === "KeyA"

/** The least gap between two keys' presses, whatever the typist's pace. */
const keyGapFloor = Humanize.keyGap(Humanize.typistGaps.min).min

/** Lets every fiber that can run take its turns, as the fake browser's answers do once a command arrives. */
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 200 }))

const MouseEvent = Schema.Struct({ type: Schema.String, x: Schema.Number, y: Schema.Number })
const mouse = (command: Received) => Schema.decodeUnknownSync(MouseEvent)(command.params)

/** The distance down of each wheel event among `received`. */
const wheels = (received: ReadonlyArray<Received>) =>
  received.filter(({ params }) => params["type"] === "mouseWheel").map(({ params }) => params["deltaY"])

/** A scroll of `y` pixels down, in notches of `notch`. */
const down = (y: number, notch: number) => ({
  x: Input.ScrollDistance.make(0),
  y: Input.ScrollDistance.make(y),
  notch: Input.WheelNotch.make(notch)
})

/**
 * The nodes a scroll of 240 pixels over the element `a`, at once, brings into
 * view, by their ids or their references, on a fake page whose selector
 * finds node 2, its reference `node-2`, and then node 9, as `options` say:
 * its watch's reads answering as `answer` says, the world's read of whether
 * the element is in view as `shown` says, and the browser refusing the
 * restore as `restoreError` says, and the commands of `refused` as `refusal`
 * says; and whether the scroll succeeded.
 */
const nodesIntoView = (
  options: Pick<FakePageOptions, "answer" | "shown" | "restoreError" | "refused" | "refusal"> = {}
) =>
  Effect.gen(function*() {
    const nodes: Array<unknown> = []
    const groups: Array<unknown> = []
    const released: Array<unknown> = []
    const ended = yield* Effect.result(onFakePage(
      false,
      (hand, world) =>
        Input.scroll(hand, world, { ...down(240, 120), over: { selector: "a" } }).pipe(
          // Until the releases, which go in fibers of their own, have reached the page, or 2 s.
          Effect.ensuring(until(() => groups.length > 0 && new Set(released).size >= new Set(groups).size))
        ),
      "over",
      {
        nodes: [2, 9],
        ...options,
        seen: (method, params) => {
          if (method === "DOM.scrollIntoViewIfNeeded") {
            nodes.push(params["nodeId"] ?? `object ${String(params["objectId"])}`)
          }
          if (method === "DOM.resolveNode") groups.push(params["objectGroup"])
          if (method === "Runtime.releaseObjectGroup") released.push(params["objectGroup"])
        }
      }
    ))
    // The references let go of once the scroll has ended, however it ended, by the groups they were made in: the
    // reference to bring the node back by, and the node held in the world for its read, in a group of its own however
    // many times it is asked for.
    const made = [...new Set(groups)]
    assert.lengthOf(made, 2)
    assert.sameMembers([...new Set(released)], made)
    return { nodes, succeeded: ended._tag === "Success" }
  })

describe("Input with Humanize", () => {
  it.live("moves the pointer along a path to a point near the element's center, and holds the button", () =>
    Effect.gen(function*() {
      for (const seed of ["one", "two", "three"]) {
        const received = yield* onFakePage(true, (hand) => Input.click(hand, { selector: "a" }), seed)
        const events = received.map(mouse)
        const pressAt = events.findIndex(({ type }) => type === "mousePressed")
        const moves = events.slice(0, pressAt)
        // An entry point, then moves along the way: how many depends on the machine's pace on this clock, which
        // the test on a clock of its own counts.
        assert.isAtLeast(moves.length, 2, seed)
        assert.isTrue(moves.every(({ type }) => type === "mouseMoved"), seed)
        const pressed = events[pressAt] ?? { x: -1, y: -1 }
        assert.deepStrictEqual(moves.at(-1), { type: "mouseMoved", x: pressed.x, y: pressed.y }, seed)
        assert.isTrue(pressed.x >= 300 && pressed.x <= 500 && pressed.y >= 200 && pressed.y <= 240, seed)
        assert.strictEqual(received[pressAt]?.params["force"], 0.5)
        assert.deepStrictEqual(events.slice(pressAt + 1).map(({ type }) => type), ["mouseReleased"], seed)
        // Each place on whole device pixels, as a mouse reports it, the press's included.
        assert.isTrue(events.every(({ x, y }) => Number.isInteger(x) && Number.isInteger(y)), seed)
        // Held at least the hold's least, as the page receives the press and the release, which a slow machine only
        // lengthens.
        const held = (received[pressAt + 1]?.at ?? 0) - (received[pressAt]?.at ?? 0)
        assert.isAtLeast(held, Humanize.buttonHeld.min, seed)
      }
    }))

  it.effect("starts the next move from where the last click left the pointer, to a second target", () =>
    Effect.gen(function*() {
      const clicking = yield* onFakePage(
        true,
        (hand) =>
          Effect.gen(function*() {
            yield* Input.click(hand, { selector: "a" })
            yield* Input.click(hand, { selector: "b" })
          }),
        "again",
        { quads: [[300, 200, 500, 200, 500, 240, 300, 240], [600, 500, 700, 500, 700, 540, 600, 540]] }
      ).pipe(
        Effect.forkScoped
      )
      // On a clock the test turns, a report at a time, so that no stall skips the path's first steps.
      for (let turned = 0; turned < 2_000 && clicking.pollUnsafe() === undefined; turned++) {
        yield* TestClock.adjust(Duration.millis(Humanize.reportMs))
      }
      const events = (yield* Fiber.join(clicking)).map(mouse)
      const firstPress = events[events.findIndex(({ type }) => type === "mousePressed")] ?? { x: -1, y: -1 }
      const firstRelease = events.findIndex(({ type }) => type === "mouseReleased")
      const secondPress = events[events.findLastIndex(({ type }) => type === "mousePressed")] ?? { x: -1, y: -1 }
      // No jump in from elsewhere: the first move after the first click is a step from where it pressed.
      const next = events[firstRelease + 1] ?? { x: -1, y: -1 }
      assert.isBelow(Math.hypot(next.x - firstPress.x, next.y - firstPress.y), 30)
      assert.isTrue(secondPress.x >= 600 && secondPress.x <= 700 && secondPress.y >= 500 && secondPress.y <= 540)
    }))

  it.live("lands only where the world's hit test finds the target, as on a target the page clips to a strip", () =>
    Effect.gen(function*() {
      for (const seed of ["clipped-1", "clipped-2", "clipped-3", "clipped-4", "clipped-5"]) {
        // The element's box is 300 to 500 across, but the page clips it to the strip from 395 to 405, as with
        // `clip-path: inset(0 95px)`, and a press about it reaches what lies under it.
        const received = yield* onFakePage(true, (hand) => Input.click(hand, { selector: "a" }), seed, {
          hit: (x) => x >= 395 && x <= 405 ? "on" : "off"
        })
        const pressed = received.map(mouse).find(({ type }) => type === "mousePressed")
        assert.isTrue(
          pressed !== undefined && pressed.x >= 395 && pressed.x <= 405,
          `${seed}: ${JSON.stringify(pressed)}`
        )
      }
    }))

  it.live("tests the very point each press is sent at, on a screen of two device pixels a CSS pixel", () =>
    Effect.gen(function*() {
      for (const seed of ["scaled-1", "scaled-2", "scaled-3", "scaled-4", "scaled-5"]) {
        // The page shows the target only from 374.75 to 425.25 across, edges a whole number would round across.
        const asked: Array<{ readonly x: number; readonly y: number; readonly answer: "on" | "off" }> = []
        const received = yield* onFakePage(true, (hand) => Input.click(hand, { selector: "a" }), seed, {
          scale: 2,
          hit: (x, y) => {
            const answer = x >= 374.75 && x <= 425.25 ? "on" : "off"
            asked.push({ x, y, answer })
            return answer
          }
        })
        const pressed = received.map(mouse).find(({ type }) => type === "mousePressed")
        // Pressed at a point the hit test answered on, or at the target's own point.
        const passed = asked.some(({ x, y, answer }) => answer === "on" && x === pressed?.x && y === pressed.y)
        assert.isTrue(passed || (pressed?.x === 400 && pressed.y === 220), `${seed}: ${JSON.stringify(pressed)}`)
      }
    }))

  it.live(
    "goes on to the target's own point when the page lays something over the landing as the pointer comes",
    () =>
      Effect.gen(function*() {
        let wentOn = 0
        for (const seed of Array.from({ length: 10 }, (_, index) => `covered-${index}`)) {
          // Once the pointer has moved, the page covers the element's left part, short of its own point at 400.
          const received = yield* onFakePage(true, (hand) => Input.click(hand, { selector: "a" }), seed, {
            hit: (x, _, moves) => moves > 0 && x < 380 ? "off" : "on"
          })
          const events = received.map(mouse)
          const pressed = events.find(({ type }) => type === "mousePressed")
          // Pressed where the last test found the element, or at its own point, never under the cover.
          assert.isTrue(pressed !== undefined && pressed.x >= 380, `${seed}: ${JSON.stringify(pressed)}`)
          if (pressed?.x === 400 && pressed.y === 220) wentOn += 1
        }
        // Some landings were under the cover once the pointer came, and their clicks went on to the element's own point.
        assert.isAbove(wentOn, 0)
      }),
    30_000
  )

  it.effect("reads a long text a stroke at a time, so that its first key goes, or its typing can be cut short, before the rest is read", () =>
    Effect.gen(function*() {
      // Without Humanize: the first key goes after a stroke or two of the text are read.
      const unpaced = counted(5_000_000)
      const first = { readAtKey: -1 }
      yield* onFakePage(
        false,
        // Cut short once its first key has gone.
        (hand) =>
          Effect.gen(function*() {
            const typing = yield* Effect.forkChild(Input.typeText(hand, unpaced.text))
            while (first.readAtKey < 0) yield* Effect.yieldNow
            yield* Fiber.interrupt(typing)
          }),
        "long",
        {
          seen: (method, params) => {
            if (method === "Input.dispatchKeyEvent" && params["type"] === "keyDown" && first.readAtKey < 0) {
              first.readAtKey = unpaced.read()
            }
          }
        }
      )
      assert.isAbove(first.readAtKey, 0)
      assert.isBelow(first.readAtKey, 10)
      // With it, cut short as it works out its schedule, before it has read the whole text.
      const paced = counted(5_000_000)
      const typing = yield* onFakePage(true, (hand) => Input.typeText(hand, paced.text), "long paced").pipe(
        Effect.forkScoped
      )
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }))
      yield* Fiber.interrupt(typing)
      assert.isBelow(paced.read(), 5_000_000)
      // A run of five million characters with no key, committed whole: cut short as it is read, with Humanize and
      // without, before any of it is committed.
      // One `é` and then emoji too, whose run is never a round number of code units long.
      for (
        const [humanize, unkeyed] of [
          [false, counted(5_000_000, "é")],
          [true, counted(5_000_000, "é")],
          [false, counted(5_000_000, "😀", "é")],
          [true, counted(5_000_000, "😀", "é")]
        ] as const
      ) {
        const commits: Array<unknown> = []
        const committing = yield* onFakePage(humanize, (hand) => Input.typeText(hand, unkeyed.text), "unkeyed", {
          seen: (method, params) => {
            if (method === "Input.insertText") commits.push(params)
          }
        }).pipe(Effect.forkScoped)
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }))
        yield* Fiber.interrupt(committing)
        assert.isBelow(unkeyed.read(), 5_000_000, String(humanize))
        assert.deepStrictEqual(commits, [], String(humanize))
      }
    }))

  it.live("lets go of a key the browser refused to release, and of Shift, and sends no release on its way twice", () =>
    Effect.gen(function*() {
      // Typing A without Humanize, the browser refusing A's release: the typing fails, and Shift comes up; then typing
      // b on the same page.
      const keys: Array<string> = []
      const later: Array<unknown> = []
      const typing = yield* Effect.result(
        onFakePage(
          false,
          (hand) =>
            Input.typeText(hand, "A").pipe(
              // Until the release, which goes in a fiber of its own, has reached the page, or 2 s.
              Effect.ensuring(until(() => keys.includes("keyUp ShiftLeft"))),
              Effect.ensuring(Effect.gen(function*() {
                const sent = keys.length
                const exit = yield* Effect.exit(Input.typeText(hand, "b"))
                later.push(
                  Exit.isFailure(exit) ?
                    String(
                      Exit.findErrorOption(exit).pipe(
                        Option.map((error) =>
                          typeof error === "object" && error !== null && "_tag" in error ? error._tag : error
                        ),
                        Option.getOrUndefined
                      )
                    ) :
                    "typed",
                  keys.length - sent
                )
              }))
            ),
          "refused",
          {
            refused: (method, params) =>
              method === "Input.dispatchKeyEvent" && params["type"] === "keyUp" && params["code"] === "KeyA",
            seen: (method, params) => {
              if (method === "Input.dispatchKeyEvent") keys.push(`${String(params["type"])} ${String(params["code"])}`)
            }
          }
        )
      )
      assert.strictEqual(typing._tag, "Failure")
      // A's release, which the browser refused, so that A is still down, sent again, refused again, so that no
      // more input goes to the page, and then Shift's.
      assert.deepStrictEqual(keys, [
        "rawKeyDown ShiftLeft",
        "keyDown KeyA",
        "keyUp KeyA",
        "keyUp KeyA",
        "keyUp ShiftLeft"
      ])
      // The page, stuck, takes no more input.
      assert.deepStrictEqual(later, ["InputStuck", 0])
      // A click without Humanize cut short while the browser holds its answer to the release it was handed: that
      // release is the only one.
      const releases: Array<unknown> = []
      yield* onFakePage(
        false,
        (hand) =>
          Effect.gen(function*() {
            const clicking = yield* Effect.forkChild(Input.click(hand, { selector: "a" }))
            while (releases.length === 0) yield* Effect.yieldNow
            yield* Fiber.interrupt(clicking)
            yield* Effect.sleep("20 millis")
          }),
        "released once",
        {
          unansweredIf: (method, params) => method === "Input.dispatchMouseEvent" && params["type"] === "mouseReleased",
          seen: (method, params) => {
            if (method === "Input.dispatchMouseEvent" && params["type"] === "mouseReleased") releases.push(params)
          }
        }
      )
      assert.lengthOf(releases, 1)
    }))

  it.live("lets go of what the transport took, and only that, when input is cut short just before a handoff", () =>
    Effect.gen(function*() {
      // The live clock, but for its next read of the time once armed, which waits until the input has been cut short:
      // the connection's read just before it hands a command to the transport, so that the command is held there.
      const live = yield* Clock.Clock
      // Whether the next read is to hold, whether one is holding, and when it may go on.
      const hold = { armed: false, holding: false, go: yield* Deferred.make<void>() }
      const holdingClock: Clock.Clock = {
        currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
        currentTimeMillis: Effect.suspend(() => {
          if (!hold.armed) return live.currentTimeMillis
          hold.armed = false
          hold.holding = true
          return Effect.andThen(Deferred.await(hold.go), live.currentTimeMillis)
        }),
        currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
        currentTimeNanos: live.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: live.monotonicTimeNanos,
        sleep: (duration) => live.sleep(duration)
      }
      // What `input` sends, cut short once the command after the one `arming` names is held before the transport,
      // waited for until `settled` holds of what the page has received, or 2 s, as the cleanup goes in a fiber of its
      // own.
      const heldAfter = (
        humanize: boolean,
        input: (hand: Input.Hand) => Effect.Effect<void, unknown>,
        arming: (method: string, params: Record<string, unknown>) => boolean,
        settled: (events: ReadonlyArray<string>) => boolean
      ) => {
        hold.armed = false
        hold.holding = false
        const events: Array<string> = []
        return onFakePage(
          humanize,
          (hand) =>
            Effect.gen(function*() {
              hold.go = yield* Deferred.make<void>()
              const running = yield* Effect.forkChild(
                input(hand).pipe(Effect.provideService(Clock.Clock, holdingClock))
              )
              while (!hold.holding) yield* Effect.yieldNow
              yield* Fiber.interrupt(running)
              // What was held goes on, as a command the input's cutting short does not cut short.
              yield* Deferred.succeed(hold.go, undefined)
              for (let waited = 0; waited < 400 && !settled(events); waited++) yield* Effect.sleep("5 millis")
            }),
          "handoff",
          {
            seen: (method, params) => {
              if (method.startsWith("Input.dispatch")) {
                events.push(
                  [params["type"], params["code"], params["modifiers"] ?? 0].filter((part) => part !== undefined)
                    .map(String).join(" ")
                )
              }
              if (arming(method, params)) hold.armed = true
            }
          }
        ).pipe(Effect.as(events))
      }
      // A click held before its release: the release goes once, as the cleanup's.
      const click = yield* heldAfter(
        false,
        (hand) => Input.click(hand, { selector: "a" }),
        (method, params) => method === "Input.dispatchMouseEvent" && params["type"] === "mousePressed",
        (events) => events.includes("mouseReleased 0")
      )
      assert.deepStrictEqual(click.filter((event) => event.startsWith("mouse") && !event.startsWith("mouseMoved")), [
        "mousePressed 0",
        "mouseReleased 0"
      ])
      // Typing A without Humanize, held before A's release: A comes up with Shift's modifier, then Shift.
      const unpaced = yield* heldAfter(
        false,
        (hand) => Input.typeText(hand, "A"),
        keyEventOfA("keyDown"),
        (events) => events.includes("keyUp ShiftLeft 0")
      )
      assert.deepStrictEqual(unpaced.slice(-2), ["keyUp KeyA 8", "keyUp ShiftLeft 0"], JSON.stringify(unpaced))
      // Typing a with Humanize, held before a's release: a comes up.
      const paced = yield* heldAfter(
        true,
        (hand) => Input.typeText(hand, "a"),
        keyEventOfA("keyDown"),
        (events) => events.includes("keyUp KeyA 0")
      )
      assert.deepStrictEqual(paced.filter((event) => event.includes("KeyA")), ["keyDown KeyA 0", "keyUp KeyA 0"])
      // Typing A, with Humanize and without, held before A's press, once Shift is down: Shift comes up, and A, which
      // never went, does not.
      for (const humanize of [false, true]) {
        const beforeA = yield* heldAfter(
          humanize,
          (hand) => Input.typeText(hand, "A"),
          (method, params) =>
            method === "Input.dispatchKeyEvent" && params["type"] === "rawKeyDown" && params["code"] === "ShiftLeft",
          (events) => events.includes("keyUp ShiftLeft 0")
        )
        assert.deepStrictEqual(beforeA, ["rawKeyDown ShiftLeft 8", "keyUp ShiftLeft 0"], `${humanize}`)
      }
    }))

  it.effect("lets go of nothing when a click is cut short before the transport took its press", () =>
    Effect.gen(function*() {
      // The test's clock, but for its next read of the time once armed, which never answers: the connection's read
      // just before it hands the press to the transport.
      const turned = yield* Clock.Clock
      const hold = { armed: false, holding: false }
      const holdingClock: Clock.Clock = {
        currentTimeMillisUnsafe: () => turned.currentTimeMillisUnsafe(),
        currentTimeMillis: Effect.suspend(() => {
          if (!hold.armed) return turned.currentTimeMillis
          hold.armed = false
          hold.holding = true
          return Effect.never
        }),
        currentTimeNanosUnsafe: () => turned.currentTimeNanosUnsafe(),
        currentTimeNanos: turned.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => turned.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: turned.monotonicTimeNanos,
        sleep: (duration) => turned.sleep(duration)
      }
      const releases: Array<unknown> = []
      yield* onFakePage(
        false,
        (hand) =>
          Effect.gen(function*() {
            const running = yield* Effect.forkChild(
              Input.click(hand, { selector: "a" }).pipe(Effect.provideService(Clock.Clock, holdingClock))
            )
            while (!hold.holding) yield* Effect.yieldNow
            yield* Fiber.interrupt(running)
            // Every fiber the cleanup could have started, given its turns on a scheduler the test drives.
            yield* Effect.yieldNow.pipe(Effect.repeat({ times: 500 }))
          }),
        "unpressed",
        {
          seen: (method, params) => {
            if (method === "Input.dispatchMouseEvent" && params["type"] === "mouseMoved") hold.armed = true
            if (method === "Input.dispatchMouseEvent" && params["type"] === "mouseReleased") releases.push(params)
          }
        }
      )
      assert.deepStrictEqual(releases, [])
    }))

  it.live("sends a release again that the browser refuses once the input was cut short while it was on its way", () =>
    Effect.gen(function*() {
      const click = yield* refusedAfter(
        (hand) => Input.click(hand, { selector: "a" }),
        (method, params) => method === "Input.dispatchMouseEvent" && params["type"] === "mouseReleased",
        (events) => events.filter((event) => event === "mouseReleased 0").length === 2
      )
      // The release, refused, and then sent again.
      assert.deepStrictEqual(click, ["mousePressed 0", "mouseReleased 0", "mouseReleased 0"])
      const typing = yield* refusedAfter(
        (hand) => Input.typeText(hand, "A"),
        keyEventOfA("keyUp"),
        (events) => events.includes("keyUp ShiftLeft 0")
      )
      // A's release, refused, sent again with Shift's modifier, and then Shift's.
      assert.deepStrictEqual(typing, [
        "rawKeyDown ShiftLeft 8",
        "keyDown KeyA 8",
        "keyUp KeyA 8",
        "keyUp KeyA 8",
        "keyUp ShiftLeft 0"
      ])
    }))

  it.live("lets go of Shift once typing is cut short while the browser never answers a key's release", () =>
    Effect.gen(function*() {
      for (const humanize of [false, true]) {
        const events = yield* keyEventsCutShort(humanize, keyEventOfA("keyUp"), () => ({
          unansweredIf: keyEventOfA("keyUp")
        }))
        // A's release, which the browser never answers, waited for no longer than a release is given, then Shift's.
        assert.deepStrictEqual(
          events,
          ["rawKeyDown ShiftLeft 8", "keyDown KeyA 8", "keyUp KeyA 8", "keyUp ShiftLeft 0"],
          String(humanize)
        )
      }
    }))

  it.live("sends a release of the cleanup's own again that the browser refuses", () =>
    Effect.gen(function*() {
      // Cut short while the browser holds its answer to A's press, so that the cleanup sends A's release, refused once.
      for (const humanize of [false, true]) {
        const events = yield* keyEventsCutShort(humanize, keyEventOfA("keyDown"), (cut) => ({
          keyHeldUntil: cut,
          refusedFirst: keyEventOfA("keyUp")
        }))
        assert.deepStrictEqual(events, [
          "rawKeyDown ShiftLeft 8",
          "keyDown KeyA 8",
          "keyUp KeyA 8",
          "keyUp KeyA 8",
          "keyUp ShiftLeft 0"
        ], String(humanize))
      }
    }))

  it.live("sends a release again that the browser refuses after the cleanup has let go of Shift", () =>
    Effect.gen(function*() {
      for (const humanize of [false, true]) {
        // A's release on its way as the typing is cut short, refused once Shift has come up, 500 ms later.
        const onItsWay = yield* keyEventsCutShort(humanize, keyEventOfA("keyUp"), (cut, events) => ({
          refusedLater: { which: keyEventOfA("keyUp"), when: Effect.andThen(cut, until(() => shiftReleased(events))) }
        }), twoReleasesOfA)
        assert.deepStrictEqual(onItsWay, [
          "rawKeyDown ShiftLeft 8",
          "keyDown KeyA 8",
          "keyUp KeyA 8",
          "keyUp ShiftLeft 0",
          "keyUp KeyA 8"
        ], String(humanize))
        // The cleanup's own release of A, refused once Shift has come up, 500 ms after the typing was cut short.
        const ofTheCleanup = yield* keyEventsCutShort(humanize, keyEventOfA("keyDown"), (cut, events) => ({
          keyHeldUntil: cut,
          refusedLater: { which: keyEventOfA("keyUp"), when: Effect.andThen(cut, until(() => shiftReleased(events))) }
        }), twoReleasesOfA)
        assert.deepStrictEqual(ofTheCleanup, [
          "rawKeyDown ShiftLeft 8",
          "keyDown KeyA 8",
          "keyUp KeyA 8",
          "keyUp ShiftLeft 0",
          "keyUp KeyA 8"
        ], String(humanize))
      }
    }))

  it.live("sends no more input to a page whose key the browser refused to release twice", () =>
    Effect.gen(function*() {
      for (const humanize of [false, true]) {
        const later: Array<unknown> = []
        const events = yield* keyEventsCutShort(
          humanize,
          keyEventOfA("keyDown"),
          (cut) => ({ keyHeldUntil: cut, refused: keyEventOfA("keyUp") }),
          (received) => received.includes("keyUp ShiftLeft 0"),
          (hand, sofar, world) =>
            Effect.gen(function*() {
              const sent = sofar.length
              later.push(yield* Effect.flip(Input.typeText(hand, "b")))
              later.push(yield* Effect.flip(Input.click(hand, { selector: "a" })))
              later.push(yield* Effect.flip(Input.scroll(hand, world, down(240, 120))))
              later.push(sofar.length - sent)
            })
        )
        assert.deepStrictEqual(events, [
          "rawKeyDown ShiftLeft 8",
          "keyDown KeyA 8",
          "keyUp KeyA 8",
          "keyUp KeyA 8",
          "keyUp ShiftLeft 0"
        ], String(humanize))
        assert.deepStrictEqual(
          later.map((value) => typeof value === "object" && value !== null && "_tag" in value ? value._tag : value),
          ["InputStuck", "InputStuck", "InputStuck", 0],
          String(humanize)
        )
      }
    }))

  it.live("sends no more presses from input under way once the page has been marked stuck", () =>
    Effect.gen(function*() {
      // Each input, and the command of its whose answer the page holds until the page is stuck.
      const cases: ReadonlyArray<
        readonly [
          string,
          (hand: Input.Hand, world: IsolatedWorld.IsolatedWorld) => Effect.Effect<void, unknown>,
          (method: string, params: Record<string, unknown>) => boolean
        ]
      > = [
        ["a click, before its pointer moves", clickOnA, (method) => method === "DOM.getDocument"],
        ["a click, once its pointer has moved", clickOnA, pointerMove],
        ["typing `bc`", (hand) => Input.typeText(hand, "bc"), keyDownOfB],
        ["typing `bé`", (hand) => Input.typeText(hand, "bé"), keyDownOfB],
        ["typing `bC`", (hand) => Input.typeText(hand, "bC"), keyDownOfB],
        [
          "a scroll, once its pointer has moved",
          (hand, world) => Input.scroll(hand, world, down(240, 120)),
          pointerMove
        ]
      ]
      for (const humanize of [false, true]) {
        for (const [name, later, holds] of cases) {
          // Typing `A` cut short while the page holds its answer to `A`'s press; then the input starts, and once the
          // page holds the answer `holds` names, it refuses both of the cleanup's releases of `A`; once input on the
          // page fails as stuck, it answers.
          const reached = yield* Deferred.make<void>()
          const stuck = yield* Deferred.make<void>()
          const outcome: Array<unknown> = []
          yield* keyEventsCutShort(
            humanize,
            keyEventOfA("keyDown"),
            (cut) => ({
              keyHeldUntil: cut,
              refusedFrom: { which: keyEventOfA("keyUp"), when: Deferred.await(reached) },
              heldAnswer: { which: holds, until: Deferred.await(stuck), reached }
            }),
            () => true,
            (hand, sofar, world) =>
              Effect.gen(function*() {
                const running = yield* Effect.forkChild(Effect.flip(later(hand, world)))
                // Until input on the page fails as stuck, or 2 s.
                for (let waited = 0; waited < 400; waited++) {
                  if (Exit.isFailure(yield* Effect.exit(Input.typeText(hand, "")))) break
                  yield* Effect.sleep("5 millis")
                }
                const before = sofar.length
                yield* Deferred.succeed(stuck, undefined)
                const failed = yield* Fiber.join(running)
                const typing = name.startsWith("typing")
                // A key the input had pressed comes up, in the cleanup's fiber when the input fails.
                if (typing) yield* until(() => sofar.slice(before).includes("keyUp KeyB 0"))
                const after = sofar.slice(before)
                outcome.push(typeof failed === "object" && failed !== null && "_tag" in failed ? failed._tag : failed)
                // Only releases once the page is stuck.
                outcome.push(
                  after.filter((event) =>
                    !event.startsWith("keyUp") && event !== "Input.dispatchMouseEvent mouseReleased"
                  )
                )
                outcome.push(!typing || after.includes("keyUp KeyB 0"))
              })
          )
          assert.deepStrictEqual(outcome, ["InputStuck", [], true], `${name} ${String(humanize)}`)
        }
      }
    }))

  it.live("sends no text held just before the transport once the page has been marked stuck meanwhile", () =>
    Effect.gen(function*() {
      // The live clock, but for its first read in the typing of `é`: the connection's, just before it hands the text
      // to the transport, held until the test lets it go on.
      const live = yield* Clock.Clock
      const hold = { armed: true, holding: yield* Deferred.make<void>(), go: yield* Deferred.make<void>() }
      const holdingClock: Clock.Clock = {
        currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
        currentTimeMillis: Effect.suspend(() => {
          if (!hold.armed) return live.currentTimeMillis
          hold.armed = false
          return Deferred.succeed(hold.holding, undefined).pipe(
            Effect.andThen(Deferred.await(hold.go)),
            Effect.andThen(live.currentTimeMillis)
          )
        }),
        currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
        currentTimeNanos: live.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: live.monotonicTimeNanos,
        sleep: (duration) => live.sleep(duration)
      }
      const outcome: Array<unknown> = []
      // Typing `A` cut short while the page holds its answer to `A`'s press; then typing `é`, held at that read, and
      // the page refusing both of the cleanup's releases of `A` once it is held; once the page is stuck, it goes on.
      yield* keyEventsCutShort(
        false,
        keyEventOfA("keyDown"),
        (cut) => ({
          keyHeldUntil: cut,
          refusedFrom: { which: keyEventOfA("keyUp"), when: Deferred.await(hold.holding) }
        }),
        () => true,
        (hand, sofar) =>
          Effect.gen(function*() {
            const typing = yield* Effect.forkChild(
              Effect.flip(Input.typeText(hand, "é").pipe(Effect.provideService(Clock.Clock, holdingClock)))
            )
            // Until input on the page fails as stuck, or 2 s.
            for (let waited = 0; waited < 400; waited++) {
              if (Exit.isFailure(yield* Effect.exit(Input.typeText(hand, "")))) break
              yield* Effect.sleep("5 millis")
            }
            const before = sofar.length
            yield* Deferred.succeed(hold.go, undefined)
            const failed = yield* Fiber.join(typing)
            outcome.push(typeof failed === "object" && failed !== null && "_tag" in failed ? failed._tag : failed)
            outcome.push(sofar.slice(before))
          })
      )
      assert.deepStrictEqual(outcome, ["InputStuck", []])
    }))

  it.effect(
    "sends no release again that the browser took, whenever the input is cut short after its answer",
    () =>
      Effect.gen(function*() {
        // Typing `A`, one step per turn, cut short at each of 80 turns after the page has received A's release, which it
        // takes; every release of A after that refused. On the test's clock, moved on past any wait the cleanup, in a
        // fiber of its own, could make, and every fiber given its turns, before the releases are counted.
        for (let turns = 0; turns < 80; turns++) {
          const state = { releases: 0 }
          const later: Array<boolean> = []
          yield* onFakePage(
            false,
            (hand) =>
              Effect.gen(function*() {
                const running = yield* Effect.forkChild(
                  Input.typeText(hand, "A").pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
                )
                while (state.releases === 0) yield* Effect.yieldNow
                for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow
                yield* Fiber.interrupt(running)
                yield* settle
                yield* TestClock.adjust("1 minute")
                yield* settle
                const typing = yield* Effect.forkChild(Effect.exit(Input.typeText(hand, "b")))
                yield* settle
                yield* TestClock.adjust("1 minute")
                yield* settle
                later.push(Exit.isSuccess(yield* Fiber.join(typing)))
              }),
            "taken, then cut short",
            {
              refused: (method, params) => keyEventOfA("keyUp")(method, params) && state.releases > 1,
              seen: (method, params) => {
                if (keyEventOfA("keyUp")(method, params)) state.releases += 1
              }
            }
          )
          // A's release once, and the page takes input after.
          assert.deepStrictEqual([state.releases, later], [1, [true]], String(turns))
        }
      }),
    120_000
  )

  it.live(
    "counts the refusal of a release the typing was cut short as it started, whenever that was",
    () =>
      Effect.gen(function*() {
        for (let turns = 0; turns < 80; turns++) {
          // Typing `A`, one step per turn, cut short at each of 80 turns after the page has received A's press; the page
          // refuses A's first two releases and never answers a third.
          const events: Array<string> = []
          const state = { reached: false, releasesOfA: 0 }
          const later: Array<unknown> = []
          yield* onFakePage(
            false,
            (hand) =>
              Effect.gen(function*() {
                const running = yield* Effect.forkChild(
                  Input.typeText(hand, "A").pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
                )
                while (!state.reached) yield* Effect.yieldNow
                for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow
                yield* Fiber.interrupt(running)
                yield* until(() => events.includes("keyUp ShiftLeft 0"))
                const exit = yield* Effect.exit(Input.typeText(hand, "b"))
                later.push(
                  Exit.isFailure(exit)
                    ? Option.getOrUndefined(
                      Exit.findErrorOption(exit).pipe(
                        Option.map((error) =>
                          typeof error === "object" && error !== null && "_tag" in error ? error._tag : error
                        )
                      )
                    )
                    : "typed"
                )
              }),
            "refused twice, cut short as it started",
            {
              unansweredIf: (method, params) => keyEventOfA("keyUp")(method, params) && state.releasesOfA > 2,
              refused: keyEventOfA("keyUp"),
              seen: (method, params) => {
                if (method === "Input.dispatchKeyEvent") {
                  events.push(
                    `${String(params["type"])} ${String(params["code"])} ${JSON.stringify(params["modifiers"] ?? 0)}`
                  )
                }
                if (keyEventOfA("keyDown")(method, params)) state.reached = true
                if (keyEventOfA("keyUp")(method, params)) state.releasesOfA += 1
              }
            }
          )
          // A's release twice, both refused, then Shift's; the page, stuck, takes no more input.
          assert.deepStrictEqual(
            [state.releasesOfA, events.includes("keyUp ShiftLeft 0"), later],
            [2, true, ["InputStuck"]],
            String(turns)
          )
        }
      }),
    120_000
  )

  it.live(
    "sends a release the browser refused once again whenever the typing is cut short after the refusal",
    () =>
      Effect.gen(function*() {
        for (const humanize of [false, true]) {
          // Cut short at each of 80 turns after the page has received A's release, which it refuses once.
          for (let turns = 0; turns < 80; turns++) {
            const events: Array<string> = []
            const state = { reached: false }
            const outcome: Array<unknown> = []
            yield* onFakePage(
              humanize,
              (hand) =>
                Effect.gen(function*() {
                  // The typing yields at every step, so that it can be cut short between any two.
                  const running = yield* Effect.forkChild(
                    Input.typeText(hand, "A").pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
                  )
                  while (!state.reached) yield* Effect.yieldNow
                  for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow
                  yield* Fiber.interrupt(running)
                  yield* until(() => events.includes("keyUp ShiftLeft 0"))
                  outcome.push(Exit.isSuccess(yield* Effect.exit(Input.typeText(hand, ""))))
                }),
              "refused once, then cut short",
              {
                refusedFirst: keyEventOfA("keyUp"),
                seen: (method, params) => {
                  if (method === "Input.dispatchKeyEvent") {
                    events.push(
                      `${String(params["type"])} ${String(params["code"])} ${JSON.stringify(params["modifiers"] ?? 0)}`
                    )
                  }
                  if (keyEventOfA("keyUp")(method, params)) state.reached = true
                }
              }
            )
            // A's release, refused, sent once more and taken, then Shift's; the page takes more input.
            assert.deepStrictEqual(
              [events, outcome],
              [["rawKeyDown ShiftLeft 8", "keyDown KeyA 8", "keyUp KeyA 8", "keyUp KeyA 8", "keyUp ShiftLeft 0"], [
                true
              ]],
              `${String(humanize)} ${String(turns)}`
            )
          }
        }
      }),
    120_000
  )

  it.live("presses the target's own point when the document goes before the landing's last test", () =>
    Effect.gen(function*() {
      // The document gone at the first landing drawn: no more draws, whose tests could read another document.
      for (const seed of ["gone-early-1", "gone-early-2", "gone-early-3"]) {
        let tests = 0
        const received = yield* onFakePage(true, (hand) => Input.click(hand, { selector: "a" }), seed, {
          hit: () => {
            tests += 1
            return tests === 2 ? "gone" : "on"
          }
        })
        const pressed = received.map(mouse).find(({ type }) => type === "mousePressed")
        assert.deepStrictEqual([pressed?.x, pressed?.y], [400, 220], seed)
      }
      for (const seed of ["gone-1", "gone-2", "gone-3"]) {
        // Once the pointer has moved, the world's context has gone with the document the target was in.
        const received = yield* onFakePage(true, (hand) => Input.click(hand, { selector: "a" }), seed, {
          hit: (_x, _y, moves) => moves > 0 ? "gone" : "on"
        })
        const pressed = received.map(mouse).find(({ type }) => type === "mousePressed")
        assert.deepStrictEqual([pressed?.x, pressed?.y], [400, 220], seed)
      }
    }))

  it.effect("lets go of the button and the keys held when a click or typing is cut short", () =>
    Effect.gen(function*() {
      // Whether the page has received the click's press, and A's press with Shift.
      let pressedSeen = false
      let aDown = false
      const click = yield* onFakePage(
        true,
        (hand) =>
          Effect.gen(function*() {
            const running = yield* Effect.forkChild(Input.click(hand, { selector: "a" }))
            for (let turned = 0; turned < 5_000; turned++) {
              yield* TestClock.adjust("1 millis")
              if (pressedSeen) break
            }
            yield* Fiber.interrupt(running)
            yield* settle
          }),
        "cut short",
        {
          seen: (method, params) => {
            if (method === "Input.dispatchMouseEvent" && params["type"] === "mousePressed") pressedSeen = true
          }
        }
      )
      const clicks = click.map(mouse).map(({ type }) => type).filter((type) => type !== "mouseMoved")
      assert.deepStrictEqual(clicks, ["mousePressed", "mouseReleased"])
      const typing = yield* onFakePage(
        true,
        (hand) =>
          Effect.gen(function*() {
            const running = yield* Effect.forkChild(Input.typeText(hand, "Ab"))
            for (let turned = 0; turned < 5_000; turned++) {
              yield* TestClock.adjust("1 millis")
              if (aDown) break
            }
            yield* Fiber.interrupt(running)
            yield* settle
          }),
        "cut short",
        {
          seen: (method, params) => {
            if (method === "Input.dispatchKeyEvent" && params["type"] === "keyDown" && params["code"] === "KeyA") {
              aDown = true
            }
          }
        }
      )
      const keys = typing.map(({ params }) =>
        `${String(params["type"])} ${String(params["code"])} ${String(params["modifiers"])}`
      )
      // After A went down with Shift, A comes up with Shift's modifier, then Shift, and b never goes down.
      assert.deepStrictEqual(keys.slice(-2), ["keyUp KeyA 8", "keyUp ShiftLeft 0"], JSON.stringify(keys))
      // No press of b at all, whatever its modifiers.
      assert.isFalse(keys.some((key) => key.split(" ").slice(0, 2).join(" ") === "keyDown KeyB"), JSON.stringify(keys))
    }))

  it.live("keeps the button's hold, each key's gap and each notch's pause after a timer wakes early", () =>
    Effect.gen(function*() {
      // The live clock, but for the first sleep after each press, key event and notch reaches the page, which wakes at
      // once.
      const live = yield* Clock.Clock
      let early = false
      const waking: Clock.Clock = {
        currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
        currentTimeMillis: live.currentTimeMillis,
        currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
        currentTimeNanos: live.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: live.monotonicTimeNanos,
        sleep: (duration) => {
          if (!early || !Number.isFinite(Duration.toMillis(duration))) return live.sleep(duration)
          early = false
          return Effect.void
        }
      }
      const received = yield* onFakePage(
        true,
        (hand, world) =>
          Effect.gen(function*() {
            yield* Input.click(hand, { selector: "a" })
            yield* Input.typeText(hand, "abc")
            yield* Input.scroll(hand, world, down(200, 100))
          }).pipe(Effect.provideService(Clock.Clock, waking)),
        "early",
        {
          seen: (method, params) => {
            if (
              (method === "Input.dispatchMouseEvent" &&
                (params["type"] === "mousePressed" || params["type"] === "mouseWheel")) ||
              method === "Input.dispatchKeyEvent"
            ) {
              early = true
            }
          }
        }
      )
      const timesOf = (type: string) => received.filter(({ params }) => params["type"] === type).map(({ at }) => at)
      const [pressed] = timesOf("mousePressed")
      const [released] = timesOf("mouseReleased")
      const downs = timesOf("keyDown")
      const notches = timesOf("mouseWheel")
      // Each, as the page receives the commands, at least its least, whichever timer woke early.
      assert.deepStrictEqual({
        hold: (released ?? 0) - (pressed ?? 0) >= Humanize.buttonHeld.min,
        keys: downs.length === 3 && gapsOf(downs).every((gap) => gap >= keyGapFloor),
        notches: notches.length === 2 && gapsOf(notches).every((gap) => gap >= Humanize.notchGap.min)
      }, { hold: true, keys: true, notches: true })
    }))

  it.effect("sends a path's moves at the mouse's rate, on a clock the test turns, and none twice at one place", () =>
    Effect.gen(function*() {
      const clicking = yield* onFakePage(true, (hand) => Input.click(hand, { selector: "a" }), "clocked").pipe(
        Effect.forkScoped
      )
      for (let turned = 0; turned < 1_000 && clicking.pollUnsafe() === undefined; turned++) {
        yield* TestClock.adjust(Duration.millis(Humanize.reportMs))
      }
      const events = (yield* Fiber.join(clicking)).map(mouse)
      const moves = events.slice(0, events.findIndex(({ type }) => type === "mousePressed"))
      assert.isAtLeast(moves.length, 5)
      for (const [index, move] of moves.entries()) {
        const before = moves[index - 1]
        assert.isFalse(before !== undefined && before.x === move.x && before.y === move.y, JSON.stringify(move))
      }
    }))

  it.effect("keeps a mouse's report interval between moves after a timer wakes late or early, or a move arrives late", () =>
    Effect.gen(function*() {
      for (const [offset, lateMove] of [[7, undefined], [-3, undefined], [0, { nth: 20, ms: 7 }]] as const) {
        // The test's clock, but for one sleep of the path's, the thirtieth, which wakes 7 ms late, or 3 ms early,
        // mid-path; the clock as it is in the third case.
        const turned = yield* Clock.Clock
        let sleeps = 0
        const odd: Clock.Clock = {
          currentTimeMillisUnsafe: () => turned.currentTimeMillisUnsafe(),
          currentTimeMillis: turned.currentTimeMillis,
          currentTimeNanosUnsafe: () => turned.currentTimeNanosUnsafe(),
          currentTimeNanos: turned.currentTimeNanos,
          monotonicTimeNanosUnsafe: () => turned.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: turned.monotonicTimeNanos,
          sleep: (duration) => {
            const ms = Duration.toMillis(duration)
            if (!Number.isFinite(ms)) return turned.sleep(duration)
            sleeps += 1
            return turned.sleep(Duration.millis(sleeps === 30 ? ms + offset : ms))
          }
        }
        const clicking = yield* onFakePage(
          true,
          (hand) => Input.click(hand, { selector: "a" }).pipe(Effect.provideService(Clock.Clock, odd)),
          "late report",
          // A small target in the far corner, which the pointer travels to fast enough to cross a pixel in 1 ms; and in
          // the third case, its twentieth move reaching the page 7 ms late.
          {
            quads: [[770, 570, 790, 570, 790, 590, 770, 590]],
            ...(lateMove === undefined ? {} : { lateMove })
          }
        ).pipe(Effect.forkScoped)
        // The test's clock moved on once, as far as the click can take, which runs each of its sleeps in turn.
        yield* TestClock.adjust("5 seconds")
        const received = yield* Fiber.join(clicking)
        const pressAt = received.findIndex(({ params }) => params["type"] === "mousePressed")
        // The moves along the path, after the one that puts the pointer where it enters the page.
        const times = received.slice(1, pressAt).map(({ at }) => at)
        assert.isAtLeast(times.length, 5)
        for (const [index, at] of times.slice(1).entries()) {
          assert.isAtLeast(at - (times[index] ?? 0), Humanize.reportMs, `${offset}: ${JSON.stringify(times)}`)
        }
      }
    }))

  it.live("turns the wheel of a scroll with no element at the viewport's center, with Humanize or without", () =>
    Effect.gen(function*() {
      // So that, on a page of two panes, the wheel reaches the pane at the center, whatever the draws.
      for (const humanize of [false, true]) {
        for (const seed of ["center-1", "center-2", "center-3", "center-4", "center-5"]) {
          const received = yield* onFakePage(
            humanize,
            (hand, world) => Input.scroll(hand, world, down(240, 120)),
            seed
          )
          const turns = received.filter(({ params }) => params["type"] === "mouseWheel").map(mouse)
          assert.isAtLeast(turns.length, 1, seed)
          for (const { x, y } of turns) assert.deepStrictEqual([x, y], [400, 300], `${String(humanize)} ${seed}`)
        }
      }
    }))

  it.live("types at a typist's varying pace, Shift down only around the keys that need it", () =>
    Effect.gen(function*() {
      const received = yield* onFakePage(true, (hand) => Input.typeText(hand, "Hi, WORLD é."), "typing")
      const KeyEvent = Schema.Struct({
        type: Schema.String,
        key: Schema.optionalKey(Schema.String),
        modifiers: Schema.Number
      })
      let shift = false
      let shiftDownAt = 0
      const downs: Array<number> = []
      for (const command of received) {
        if (command.method === "Input.insertText") {
          assert.strictEqual(command.params["text"], "é")
          assert.isFalse(shift, "no Shift around a committed run")
          continue
        }
        const event = Schema.decodeUnknownSync(KeyEvent)(command.params)
        if (event.key === "Shift") {
          shift = event.type === "rawKeyDown"
          if (shift) shiftDownAt = command.at
          continue
        }
        assert.strictEqual(event.modifiers, shift ? 8 : 0, JSON.stringify(event))
        if (event.type === "keyDown") {
          downs.push(command.at)
          // Shift is down for every capital, and up for every other key; it goes down well before its key.
          assert.strictEqual(shift, /^[A-Z]$/.test(event.key ?? ""), event.key)
          if (shift) assert.isAtLeast(command.at - shiftDownAt, Humanize.shiftBefore.min, event.key)
        }
      }
      assert.isFalse(shift)
      // Each key typed once, in order, with its text.
      const typed = received.filter(({ params }) => params["type"] === "keyDown").map(({ params }) => params["text"])
      assert.deepStrictEqual(typed.join(""), "Hi, WORLD .")
      // Gaps between keys going down: never under the typist's floor, which a slow machine only lengthens, and not all
      // alike.
      const gaps = gapsOf(downs)
      for (const gap of gaps) assert.isAtLeast(gap, keyGapFloor)
      assert.isAbove(new Set(gaps).size, 3)
    }))

  it.live("presses a physical key again only once it is up, Shift held as its keys need", () =>
    Effect.gen(function*() {
      for (
        const [text, seed] of [["aa", "overlap-3"], ["Aa", "overlap-9"], ["aaAa", "spec-0"], ["aAaA", "four"]] as const
      ) {
        const received = yield* onFakePage(true, (hand) => Input.typeText(hand, text), seed)
        const held = new Set<string>()
        let shift = false
        for (const { params } of received) {
          const code = String(params["code"])
          if (code === "ShiftLeft") {
            shift = params["type"] === "rawKeyDown"
            continue
          }
          if (params["type"] === "keyDown") {
            assert.isFalse(held.has(code), `${text} ${seed}: ${code} down while it is down`)
            held.add(code)
            // Shift is down for the capitals, and up for the rest.
            assert.strictEqual(shift, params["text"] === "A", `${text} ${seed}`)
          } else if (params["type"] === "keyUp") {
            held.delete(code)
          }
        }
        assert.strictEqual(held.size, 0)
      }
    }))

  it.live("holds Shift until its keys are up, and presses it only once the keys before them are up", () =>
    Effect.gen(function*() {
      for (
        const [text, seed] of [
          ["Ab", "shift-3"],
          ["Abc", "shift-3"],
          ["ABc", "shift-7"],
          ["aB", "transition-0"],
          ["bC", "transition-0"]
        ] as const
      ) {
        const received = yield* onFakePage(true, (hand) => Input.typeText(hand, text), seed)
        const keys = received.map(({ params }) => ({
          type: String(params["type"]),
          code: String(params["code"]),
          modifiers: Number(params["modifiers"])
        }))
        const shiftDown = keys.findIndex(({ type, code }) => type === "rawKeyDown" && code === "ShiftLeft")
        const shiftUp = keys.findIndex(({ type, code }) => type === "keyUp" && code === "ShiftLeft")
        for (const [index, key] of keys.entries()) {
          if (key.code === "ShiftLeft") continue
          const capital = text.split("").some((character) =>
            character !== character.toLowerCase() && `Key${character}` === key.code
          )
          // A capital's press and release come while Shift is down, with its modifier; every other key's before
          // Shift goes down or after it is up, without it.
          const whileShifted = index > shiftDown && index < shiftUp
          assert.strictEqual(whileShifted, capital, `${text} ${seed}: ${key.type} ${key.code}`)
          assert.strictEqual(key.modifiers, capital ? 8 : 0, `${text} ${seed}: ${key.type} ${key.code}`)
        }
      }
    }))

  it.live("keeps the gaps between keys after the timer before one woke late, rather than send the rest at once", () =>
    Effect.gen(function*() {
      // The live clock, but for the one sleep after b comes up, before c goes down, which wakes 1.2 s late.
      const live = yield* Clock.Clock
      let oversleep = false
      const late: Clock.Clock = {
        currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
        currentTimeMillis: live.currentTimeMillis,
        currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
        currentTimeNanos: live.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: live.monotonicTimeNanos,
        sleep: (duration) => {
          // A command's own timeout, which waits without end here, is no sleep of the typing's.
          if (!oversleep || !Number.isFinite(Duration.toMillis(duration))) return live.sleep(duration)
          oversleep = false
          return live.sleep(Duration.millis(Duration.toMillis(duration) + 1_200))
        }
      }
      const received = yield* onFakePage(
        true,
        (hand) => Input.typeText(hand, "abcd").pipe(Effect.provideService(Clock.Clock, late)),
        "late-wake",
        {
          seen: (method, params) => {
            if (method === "Input.dispatchKeyEvent" && params["type"] === "keyUp" && params["code"] === "KeyB") {
              oversleep = true
            }
          }
        }
      )
      const keys = received.map(({ at, params }) => ({
        at,
        type: String(params["type"]),
        code: String(params["code"])
      }))
      // c goes down right after b comes up, so that the late sleep is the one before c.
      const bUp = keys.findIndex(({ type, code }) => type === "keyUp" && code === "KeyB")
      assert.deepStrictEqual(keys[bUp + 1], { ...keys[bUp + 1], type: "keyDown", code: "KeyC" })
      const downAt = (code: string) => keys.find((key) => key.type === "keyDown" && key.code === code)?.at ?? 0
      // c went once the timer woke; d keeps its gap after it, never under the gaps' floor.
      assert.isAtLeast(downAt("KeyC") - downAt("KeyB"), 1_150)
      assert.isAtLeast(downAt("KeyD") - downAt("KeyC"), 60)
    }))

  it.effect("keeps the typing's pace when the system's clock is set back an hour as it types", () =>
    Effect.gen(function*() {
      // The test's clock, which it turns, but for its wall time, set back an hour once the first key has gone down.
      const turned = yield* Clock.Clock
      let back = 0
      // Each sleep's length, none of which is of no time, as one that wakes at once moves no test clock.
      const sleeps: Array<number> = []
      const stepped: Clock.Clock = {
        currentTimeMillisUnsafe: () => turned.currentTimeMillisUnsafe() - back,
        currentTimeMillis: Effect.sync(() => turned.currentTimeMillisUnsafe() - back),
        currentTimeNanosUnsafe: () => turned.currentTimeNanosUnsafe() - BigInt(back) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => turned.currentTimeNanosUnsafe() - BigInt(back) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => turned.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: turned.monotonicTimeNanos,
        sleep: (duration) => {
          const ms = Duration.toMillis(duration)
          if (Number.isFinite(ms)) sleeps.push(ms)
          return turned.sleep(duration)
        }
      }
      const typing = yield* onFakePage(
        true,
        (hand) => Input.typeText(hand, "abc").pipe(Effect.provideService(Clock.Clock, stepped)),
        "stepped",
        {
          seen: (method, params) => {
            if (method === "Input.dispatchKeyEvent" && params["type"] === "keyDown") back = 3_600_000
          }
        }
      ).pipe(Effect.forkScoped)
      // Turned 5 ms at a time, for up to 5 s.
      for (let step = 0; step < 1_000 && typing.pollUnsafe() === undefined; step++) {
        yield* TestClock.adjust("5 millis")
      }
      assert.isDefined(typing.pollUnsafe(), "the typing ended")
      const downs = (yield* Fiber.join(typing)).filter(({ params }) => params["type"] === "keyDown").map(({ at }) => at)
      assert.lengthOf(downs, 3)
      for (const [index, at] of downs.slice(1).entries()) assert.isAtLeast(at - (downs[index] ?? 0), keyGapFloor)
      assert.isBelow((downs[2] ?? 0) - (downs[0] ?? 0), 2_000)
      assert.isNotEmpty(sleeps)
      for (const ms of sleeps) assert.isAbove(ms, 0)
    }))

  it.live("keeps the gaps between keys after the page answers one slowly, rather than send the rest at once", () =>
    Effect.gen(function*() {
      const received = yield* onFakePage(true, (hand) => Input.typeText(hand, "abc"), "slow", { slowKeyMs: 1_200 })
      const downs = received.filter(({ params }) => params["type"] === "keyDown").map(({ at }) => at)
      assert.lengthOf(downs, 3)
      // The first answered 1.2 s late, so the second goes as soon as it can; the third keeps its gap after it.
      assert.isAtLeast((downs[1] ?? 0) - (downs[0] ?? 0), 1_150)
      assert.isAtLeast((downs[2] ?? 0) - (downs[1] ?? 0), keyGapFloor)
    }))

  it.live("keeps the gaps between keys as the page reads them when a key reaches it late", () =>
    Effect.gen(function*() {
      for (const seed of ["delivery-1", "delivery-2", "delivery-3"]) {
        const received = yield* onFakePage(true, (hand) => Input.typeText(hand, "abc"), seed, { lateKeyMs: 260 })
        const downs = received.filter(({ params }) => params["type"] === "keyDown").map(({ at, params }) => ({
          at,
          code: params["code"]
        }))
        assert.deepStrictEqual(downs.map(({ code }) => code), ["KeyA", "KeyB", "KeyC"], seed)
        // a reached the page 260 ms late, and was answered as it did; b keeps its gap after it, as does c after b.
        for (const [index, { at }] of downs.slice(1).entries()) {
          assert.isAtLeast(at - (downs[index]?.at ?? 0), keyGapFloor, seed)
        }
      }
    }))

  it.live("brings the node it scrolled over back into view by its reference, which outlasts a read of the document", () =>
    Effect.gen(function*() {
      // Into view to aim, by its id; then, the world finding none of it in view after the wheel, back by its
      // reference, which the next read of the document leaves good where its id would not, and not another node the
      // selector finds later.
      assert.deepStrictEqual(yield* nodesIntoView({ shown: "none" }), { nodes: [2, "object node-2"], succeeded: true })
      // A watch that ended early, as one whose time ran out in the same document: the node is still brought back.
      assert.deepStrictEqual(yield* nodesIntoView({ shown: "none", answer: () => "lost" }), {
        nodes: [2, "object node-2"],
        succeeded: true
      })
      // A node of a document the page has left, whose script context has gone, as in another renderer, or one taken
      // out of its document: left alone, and the scroll succeeds.
      for (const gone of ["Cannot find context with specified id", "Node is detached from document"]) {
        assert.deepStrictEqual(yield* nodesIntoView({ shown: "none", restoreError: gone }), {
          nodes: [2, "object node-2"],
          succeeded: true
        })
      }
      // Any other refusal fails the scroll.
      assert.deepStrictEqual(yield* nodesIntoView({ shown: "none", restoreError: "Internal error" }), {
        nodes: [2, "object node-2"],
        succeeded: false
      })
    }))

  it.live("brings nothing back while any of the node it scrolled over is in view, or when that cannot be told", () =>
    Effect.gen(function*() {
      // Some of it in view, a page that drew no frame, and a world whose context has gone with its document.
      for (const shown of ["some", "unseen", "gone"] as const) {
        assert.deepStrictEqual(yield* nodesIntoView({ shown }), { nodes: [2], succeeded: true }, shown)
      }
      // A node the world could not hold, its context gone with its document, which it does not read.
      assert.deepStrictEqual(
        yield* nodesIntoView({
          shown: "none",
          refused: (method, params) => method === "DOM.resolveNode" && params["executionContextId"] !== undefined,
          refusal: "Cannot find context with specified id"
        }),
        { nodes: [2], succeeded: true }
      )
    }))

  it.live("aims again when the world refuses to hold the node it scrolls over, as for an id a read of the document ended", () =>
    Effect.gen(function*() {
      const intoView: Array<unknown> = []
      const received = yield* onFakePage(
        false,
        (hand, world) => Input.scroll(hand, world, { ...down(240, 120), over: { selector: "a" } }),
        "hold refused",
        {
          nodes: [2, 9],
          shown: "none",
          refusedFirst: (method, params) => method === "DOM.resolveNode" && params["executionContextId"] !== undefined,
          seen: (method, params) => {
            if (method === "DOM.scrollIntoViewIfNeeded") intoView.push(params["nodeId"] ?? params["objectId"])
          }
        }
      )
      // The aim read again, on the node the selector finds then, which the world holds and reads, and so brings back.
      assert.deepStrictEqual(intoView, [2, 9, "node-9"])
      assert.deepStrictEqual(wheels(received), [120, 120])
    }))

  it.effect("brings nothing back, and ends the scroll, once the read of its element has taken a second", () =>
    Effect.gen(function*() {
      // On the test's clock, which the test turns: the read never answered, as by a renderer too busy to run it.
      const intoView: Array<unknown> = []
      const scrolling = yield* onFakePage(
        false,
        (hand, world) => Input.scroll(hand, world, { ...down(240, 120), over: { selector: "a" } }),
        "unanswered read",
        {
          unansweredIf: (method, params) =>
            method === "Runtime.callFunctionOn" &&
            String(params["functionDeclaration"]).includes("IntersectionObserver"),
          seen: (method, params) => {
            if (method === "DOM.scrollIntoViewIfNeeded") intoView.push(params["nodeId"] ?? params["objectId"])
          }
        }
      ).pipe(Effect.forkScoped)
      yield* settle
      // Waiting all but the bound's last millisecond, and then ended with it.
      yield* TestClock.adjust("999 millis")
      yield* settle
      assert.isUndefined(scrolling.pollUnsafe(), "the scroll waits for the read until its second is up")
      yield* TestClock.adjust("1 millis")
      yield* settle
      const ended = scrolling.pollUnsafe()
      assert.isTrue(ended !== undefined && Exit.isSuccess(ended), `the scroll ended: ${String(ended)}`)
      assert.deepStrictEqual(intoView, [2])
    }))

  it.effect("ends a scroll over an element without waiting for the browser to let go of its reference", () =>
    Effect.gen(function*() {
      // On the test's clock, which does not move, so that the release's 500 ms never pass.
      const released: Array<unknown> = []
      const scrolling = yield* onFakePage(
        false,
        (hand, world) =>
          Input.scroll(hand, world, { ...down(240, 120), over: { selector: "a" } }).pipe(Effect.andThen(settle)),
        "held release",
        {
          unanswered: new Set(["Runtime.releaseObject", "Runtime.releaseObjectGroup"]),
          seen: (method, params) => {
            if (method === "Runtime.releaseObjectGroup") released.push(params["objectGroup"])
          }
        }
      ).pipe(Effect.forkScoped)
      for (let turn = 0; turn < 10_000 && scrolling.pollUnsafe() === undefined; turn++) yield* Effect.yieldNow
      const ended = scrolling.pollUnsafe()
      assert.isTrue(
        ended !== undefined && Exit.isSuccess(ended),
        `the scroll succeeded with its release unanswered: ${String(ended)}`
      )
      // The reference to bring the node back by, and the node held in the world for its read.
      assert.lengthOf(released, 2)
    }))

  it.effect("lets go of its reference to the element when it ends before the browser has said what the reference is", () =>
    Effect.gen(function*() {
      const groups: Array<unknown> = []
      const released: Array<unknown> = []
      yield* onFakePage(
        false,
        (hand, world) =>
          Effect.gen(function*() {
            const scrolling = yield* Effect.forkChild(
              Input.scroll(hand, world, { ...down(240, 120), over: { selector: "a" } })
            )
            // Cut short once the resolve has gone, unanswered.
            while (groups.length === 0 && scrolling.pollUnsafe() === undefined) yield* Effect.yieldNow
            yield* Fiber.interrupt(scrolling)
            yield* settle
          }),
        "held resolve",
        {
          unanswered: new Set(["DOM.resolveNode"]),
          seen: (method, params) => {
            if (method === "DOM.resolveNode") groups.push(params["objectGroup"])
            if (method === "Runtime.releaseObjectGroup") released.push(params["objectGroup"])
          }
        }
      )
      assert.lengthOf(groups, 1)
      assert.deepStrictEqual(released, groups)
    }))

  it.live("aims again when a read of the document ends the node's id before its reference is read", () =>
    Effect.gen(function*() {
      const received = yield* onFakePage(
        false,
        (hand, world) => Input.scroll(hand, world, { ...down(240, 120), over: { selector: "a" } }),
        "refused",
        { resolveRefusals: 1 }
      )
      assert.deepStrictEqual(wheels(received), [120, 120])
    }))

  it.live("keeps the wheel's turns to five notches when an axis ends early", () =>
    Effect.gen(function*() {
      for (const seed of ["wheel-axis-33", "wheel-axis-1", "wheel-axis-2"]) {
        // Seven notches across, which the watch stops after the third, and then five down.
        const received = yield* onFakePage(
          true,
          (hand, world) =>
            Input.scroll(hand, world, {
              x: Input.ScrollDistance.make(700),
              y: Input.ScrollDistance.make(500),
              notch: Input.WheelNotch.make(100)
            }),
          seed,
          { answer: (read) => read === 3 ? "stop" : "go" }
        )
        const times = received.filter(({ params }) => params["type"] === "mouseWheel").map(({ at }) => at)
        assert.lengthOf(times, 8, seed)
        // A turn's notches come less than the least pause between turns apart: never more than five in a row.
        let inTurn = 1
        for (const [index, at] of times.slice(1).entries()) {
          inTurn = at - (times[index] ?? 0) < Humanize.burstGap.min ? inTurn + 1 : 1
          assert.isAtMost(inTurn, Humanize.burstNotches, `${seed}: ${JSON.stringify(times)}`)
        }
      }
    }))

  it.live("pauses as the wheel goes from one axis to the other, as between two notches", () =>
    Effect.gen(function*() {
      for (const seed of ["axes-1", "axes-2", "axes-3"]) {
        const received = yield* onFakePage(true, (hand, world) =>
          Input.scroll(hand, world, {
            x: Input.ScrollDistance.make(100),
            y: Input.ScrollDistance.make(100),
            notch: Input.WheelNotch.make(100)
          }), seed)
        const turns = received.filter(({ params }) => params["type"] === "mouseWheel")
        assert.deepStrictEqual(turns.map(({ params }) => [params["deltaX"], params["deltaY"]]), [[100, 0], [0, 100]])
        const [first, second] = turns.map(({ at }) => at)
        assert.isAtLeast((second ?? 0) - (first ?? 0), Humanize.notchGap.min, seed)
      }
    }))

  it.live("turns the wheel whole notches, the nearest number, in turns of the finger", () =>
    Effect.gen(function*() {
      const long = yield* onFakePage(true, (hand, world) => Input.scroll(hand, world, down(1_049, 100)), "wheel")
      assert.deepStrictEqual(wheels(long), Array.from({ length: 10 }, () => 100))
      const short = yield* onFakePage(true, (hand, world) => Input.scroll(hand, world, down(-20, 120)), "short")
      assert.deepStrictEqual(wheels(short), [-120])
      // Without Humanize, the distance itself, the last notch cut short.
      const exact = yield* onFakePage(false, (hand, world) => Input.scroll(hand, world, down(1_049, 100)), "exact")
      assert.deepStrictEqual(wheels(exact), [...Array.from({ length: 10 }, () => 100), 49])
      // Pauses between notches, each at least what the finger takes within a turn.
      const times = long.filter(({ params }) => params["type"] === "mouseWheel").map(({ at }) => at)
      const gaps = gapsOf(times)
      assert.isTrue(gaps.every((gap) => gap >= Humanize.notchGap.min), JSON.stringify(gaps))
      // No move after the wheel: the hand stays where it turned it.
      assert.strictEqual(long.at(-1)?.params["type"], "mouseWheel")
    }))
})
