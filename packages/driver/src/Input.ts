// SPDX-License-Identifier: AGPL-3.0-only
import { Duration, Effect, Schema } from "effect"
import type { DOM, Input } from "./generated/protocol.ts"
import * as Page from "./Page.ts"

/**
 * Which element input is aimed at: the first one `selector` matches in the
 * page's document, or, with `frame`, a selector too, in the document of the
 * first frame `frame` matches there. Elements in shadow roots are not
 * searched.
 */
export interface ElementSelector {
  readonly selector: string
  readonly frame?: string
}

/**
 * How long each command of a click, typing or a scroll may wait for the page:
 * as long as it takes. The browser answers an input event once the page has
 * handled it, and a command that reads the page waits while the page runs a
 * long task, or while a navigation is under way, any of which can take longer
 * than a command's usual 30 seconds. So the caller bounds them.
 */
const untilHandled = { timeout: Duration.infinity }

/** The element input is aimed at is not there, or has no part on screen to aim at. */
export class ElementUnavailable extends Schema.TaggedError<ElementUnavailable>()("ElementUnavailable", {
  message: Schema.String
}) {}

/** The element as a message names it. */
const describe = (element: ElementSelector) =>
  element.frame === undefined ? element.selector : `${element.selector} in the frame ${element.frame}`

/**
 * Fails with `InvalidSelector` should the browser be unable to read one of
 * `element`'s selectors. Read against the page's current document, which,
 * before the page is navigated, is its blank one, so that nothing is asked
 * for.
 */
export const checkSelectors = Effect.fn("Input.checkSelectors")(
  function*(page: Page.Page, element: ElementSelector) {
    const { root } = yield* page.send("DOM.getDocument", { depth: 0 })
    if (element.frame !== undefined) yield* Page.querySelector(page, root.nodeId, element.frame)
    yield* Page.querySelector(page, root.nodeId, element.selector)
  }
)

/**
 * The document of the first frame `frame` matches in the document `root`.
 * The DOM domain reaches the document of a frame the page's own renderer
 * process holds, as one of the page's own site usually is. A frame of
 * another site has a process of its own, and so has a sandboxed frame
 * without `allow-same-origin`, of any site.
 */
const frameDocument = Effect.fn("Input.frameDocument")(function*(page: Page.Page, root: DOM.NodeId, frame: string) {
  const owner = yield* Page.querySelector(page, root, frame, untilHandled)
  if (owner === 0) return yield* new ElementUnavailable({ message: `No frame matches ${frame}` })
  const { node } = yield* page.send("DOM.describeNode", { nodeId: owner }, untilHandled)
  if (node.nodeName !== "IFRAME" && node.nodeName !== "FRAME") {
    return yield* new ElementUnavailable({ message: `The element ${frame} is no frame` })
  }
  if (node.contentDocument === undefined) {
    return yield* new ElementUnavailable({
      message:
        `The frame ${frame} runs in a process of its own, as a frame of another site or a sandboxed one does, which input does not reach`
    })
  }
  const { nodeIds: [nodeId] } = yield* page.send("DOM.pushNodesByBackendIdsToFrontend", {
    backendNodeIds: [node.contentDocument.backendNodeId]
  }, untilHandled)
  // The browser names a node it cannot reach with 0.
  if (nodeId === undefined || nodeId === 0) {
    return yield* new ElementUnavailable({ message: `The frame ${frame} holds no document` })
  }
  return nodeId
})

/** The element `element` names, in the page's current document. */
const locate = Effect.fn("Input.locate")(function*(page: Page.Page, element: ElementSelector) {
  const { root } = yield* page.send("DOM.getDocument", { depth: 0 }, untilHandled)
  const within = element.frame === undefined ? root.nodeId : yield* frameDocument(page, root.nodeId, element.frame)
  const nodeId = yield* Page.querySelector(page, within, element.selector, untilHandled)
  if (nodeId === 0) return yield* new ElementUnavailable({ message: `No element matches ${describe(element)}` })
  return nodeId
})

/** A point in the viewport, in CSS pixels from its top left corner, as the Input domain takes one. */
interface Point {
  readonly x: number
  readonly y: number
}

// What the browser answers for an element it renders no box for.
const noLayoutObject = "Node does not have a layout object"
const noContentQuads = "Could not compute content quads."

/**
 * `polygon` cut to the side of a line where `inside` holds, with `cross`
 * giving the point where an edge from a point inside to one outside, or back,
 * meets the line.
 */
const clipped = (
  polygon: ReadonlyArray<Point>,
  inside: (point: Point) => boolean,
  cross: (from: Point, to: Point) => Point
): Array<Point> =>
  polygon.flatMap((point, index) => {
    const previous = polygon.at(index - 1) ?? point
    if (inside(point)) return inside(previous) ? [point] : [cross(previous, point), point]
    return inside(previous) ? [cross(previous, point)] : []
  })

/** The point where the edge from `from` to `to` meets the vertical line at `x`. */
const atX = (x: number) => (from: Point, to: Point): Point => ({
  x,
  y: from.y + (to.y - from.y) * (x - from.x) / (to.x - from.x)
})

/** The point where the edge from `from` to `to` meets the horizontal line at `y`. */
const atY = (y: number) => (from: Point, to: Point): Point => ({
  x: from.x + (to.x - from.x) * (y - from.y) / (to.y - from.y),
  y
})

/** Twice the area of `polygon`, by the shoelace formula, whatever its winding. */
const doubledArea = (polygon: ReadonlyArray<Point>) =>
  Math.abs(polygon.reduce((sum, point, index) => {
    const next = polygon[(index + 1) % polygon.length] ?? point
    return sum + point.x * next.y - next.x * point.y
  }, 0))

/**
 * A point inside the part of `quad`, the four corners of a box as the
 * browser lays it out, transforms and all, that lies within a viewport of
 * `width` by `height`; or undefined when no part does. The quad is cut to the
 * viewport, and the corners of what is left averaged: a box's quad is
 * convex, and so is what is left, so their average is inside it.
 */
const pointWithin = (quad: DOM.Quad, width: number, height: number): Point | undefined => {
  const corners = [0, 2, 4, 6].map((index): Point => ({ x: quad[index] ?? 0, y: quad[index + 1] ?? 0 }))
  // Each edge of the viewport: the side of it that is inside, and where an edge of the polygon crosses it.
  const edges: ReadonlyArray<readonly [(point: Point) => boolean, (from: Point, to: Point) => Point]> = [
    [(point) => point.x >= 0, atX(0)],
    [(point) => point.x <= width, atX(width)],
    [(point) => point.y >= 0, atY(0)],
    [(point) => point.y <= height, atY(height)]
  ]
  const visible = edges.reduce((polygon, [inside, cross]) => clipped(polygon, inside, cross), corners)
  if (visible.length < 3 || doubledArea(visible) === 0) return undefined
  return {
    x: visible.reduce((sum, point) => sum + point.x, 0) / visible.length,
    y: visible.reduce((sum, point) => sum + point.y, 0) / visible.length
  }
}

/**
 * The point input aims at on `element`, once `DOM.scrollIntoViewIfNeeded`
 * has scrolled it into view: inside the visible part of the first of its
 * boxes with a part within the viewport, as `pointWithin` finds it. An
 * element has a box for each line it wraps across, as a link can. A frame's
 * element is reached at its place in the page's viewport. Read again, up to
 * twice, should a navigation replace the document between two commands.
 */
const pointOn = Effect.fn("Input.pointOn")(function*(page: Page.Page, element: ElementSelector) {
  return yield* Page.onCurrentDocument(Effect.gen(function*() {
    const nodeId = yield* locate(page, element)
    const noBox = () =>
      Effect.fail(
        new ElementUnavailable({ message: `The element ${describe(element)} has no box: it is not rendered` })
      )
    yield* page.send("DOM.scrollIntoViewIfNeeded", { nodeId }, untilHandled).pipe(
      Effect.catchIf((error) => error._tag === "CdpProtocolError" && error.message === noLayoutObject, noBox)
    )
    const { quads } = yield* page.send("DOM.getContentQuads", { nodeId }, untilHandled).pipe(
      Effect.catchIf((error) => error._tag === "CdpProtocolError" && error.message === noContentQuads, noBox)
    )
    const { cssLayoutViewport: { clientWidth, clientHeight } } = yield* page.send(
      "Page.getLayoutMetrics",
      {},
      untilHandled
    )
    for (const quad of quads) {
      const point = pointWithin(quad, clientWidth, clientHeight)
      if (point !== undefined) return point
    }
    return yield* new ElementUnavailable({
      message: `The element ${describe(element)} has no part within the viewport to aim at`
    })
  }))
})

/** The center of the page's viewport. */
const viewportCenter = Effect.fn("Input.viewportCenter")(function*(page: Page.Page) {
  const { cssLayoutViewport: { clientWidth, clientHeight } } = yield* page.send(
    "Page.getLayoutMetrics",
    {},
    untilHandled
  )
  const center: Point = { x: clientWidth / 2, y: clientHeight / 2 }
  return center
})

/** Moves the pointer to `point`, at once. */
const moveTo = Effect.fn("Input.moveTo")(function*(page: Page.Page, { x, y }: Point) {
  yield* page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, untilHandled)
})

/**
 * Clicks `element` with the left mouse button, as trusted input through the
 * Input domain: the pointer moves to a point inside the element's box,
 * scrolled into view first, its center when the whole box is on screen, and
 * presses and releases there. The click lands on whatever the page shows at
 * that point, as a person's would, an element laid over the target included.
 * Fails with `ElementUnavailable` when no element matches, or the element has
 * no box on screen, and with `InvalidSelector` for a selector the browser
 * cannot read. Its commands wait as long as the page takes to answer them,
 * so the caller bounds the click. No script runs in the page.
 */
export const click = Effect.fn("Input.click")(function*(page: Page.Page, element: ElementSelector) {
  const point = yield* pointOn(page, element)
  yield* moveTo(page, point)
  yield* page.send("Input.dispatchMouseEvent", {
    ...point,
    type: "mousePressed",
    button: "left",
    buttons: 1,
    clickCount: 1
  }, untilHandled)
  yield* page.send("Input.dispatchMouseEvent", {
    ...point,
    type: "mouseReleased",
    button: "left",
    buttons: 0,
    clickCount: 1
  }, untilHandled)
})

/** A key of the US layout, which every Persona presents, as keyboard events name it. */
interface Key {
  readonly key: string
  readonly code: string
  /** Its Windows virtual-key code, which is the event's `keyCode`. */
  readonly keyCode: number
  readonly shift: boolean
  /** What it types, with `unmodifiedText` what it types without Shift; nothing for a key such as Tab. */
  readonly text?: { readonly text: string; readonly unmodifiedText: string }
}

/**
 * The US layout's keys that type a character, each with its character and,
 * when it has one, its character with Shift; then its `code` and its
 * virtual-key code.
 */
const characterKeys: ReadonlyArray<readonly [string, string | undefined, string, number]> = [
  ..."abcdefghijklmnopqrstuvwxyz".split("").map((letter) => {
    const upper = letter.toUpperCase()
    return [letter, upper, `Key${upper}`, upper.charCodeAt(0)] as const
  }),
  ..."0123456789".split("").map((digit, index) => [digit, ")!@#$%^&*("[index], `Digit${digit}`, 48 + index] as const),
  [" ", undefined, "Space", 32],
  ["-", "_", "Minus", 189],
  ["=", "+", "Equal", 187],
  ["[", "{", "BracketLeft", 219],
  ["]", "}", "BracketRight", 221],
  ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186],
  ["'", "\"", "Quote", 222],
  [",", "<", "Comma", 188],
  [".", ">", "Period", 190],
  ["/", "?", "Slash", 191],
  ["`", "~", "Backquote", 192]
]

/**
 * The key that types each character on the US layout, Shift included, and
 * the keys a line break and a tab name: Enter, which types a carriage return
 * as Chrome's Enter does, and Tab, which types nothing.
 */
const usKeys = new Map<string, Key>([
  ["\n", { key: "Enter", code: "Enter", keyCode: 13, shift: false, text: { text: "\r", unmodifiedText: "\r" } }],
  ["\t", { key: "Tab", code: "Tab", keyCode: 9, shift: false }]
])
for (const [character, shifted, code, keyCode] of characterKeys) {
  usKeys.set(character, {
    key: character,
    code,
    keyCode,
    shift: false,
    text: { text: character, unmodifiedText: character }
  })
  if (shifted !== undefined) {
    usKeys.set(shifted, {
      key: shifted,
      code,
      keyCode,
      shift: true,
      text: { text: shifted, unmodifiedText: character }
    })
  }
}

/** The Input domain's flag for Shift held. */
const shiftModifier = 8

/** The left Shift key, as keyboard events name it. */
const shiftKey = { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16, location: 1 } as const

/** Presses and releases `key`, with Shift held around it when it needs it. */
const press = Effect.fn("Input.press")(function*(page: Page.Page, key: Key) {
  const modifiers = key.shift ? shiftModifier : 0
  const keyUp: Input.DispatchKeyEventParams = {
    type: "keyUp",
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.keyCode,
    modifiers
  }
  if (key.shift) {
    yield* page.send("Input.dispatchKeyEvent", { ...shiftKey, type: "rawKeyDown", modifiers }, untilHandled)
  }
  // A key that types sends its text with its press, which the page reads as `keypress` and `input`.
  yield* page.send(
    "Input.dispatchKeyEvent",
    key.text === undefined ? { ...keyUp, type: "rawKeyDown" } : { ...keyUp, ...key.text, type: "keyDown" },
    untilHandled
  )
  yield* page.send("Input.dispatchKeyEvent", keyUp, untilHandled)
  if (key.shift) yield* page.send("Input.dispatchKeyEvent", { ...shiftKey, type: "keyUp", modifiers: 0 }, untilHandled)
})

/**
 * Types `text` into whatever has the keyboard's focus, as trusted input
 * through the Input domain: each character the US layout has a key for as a
 * press and release of that key, Shift included, a line break as Enter and a
 * tab as Tab. A line break is `\n`, `\r\n` or `\r`, each one press of Enter.
 * A run of characters it has no key for, such as `é` or an emoji, is
 * committed whole, as an input method commits text: the page reads an
 * `input` event, with no key's. Each key waits as long as the page takes to
 * handle it, so the caller bounds the typing. No script runs in the page.
 */
export const typeText = Effect.fn("Input.typeText")(function*(page: Page.Page, text: string) {
  let uncommitted = ""
  const commit = Effect.suspend(() => {
    const committed = uncommitted
    uncommitted = ""
    return committed === "" ? Effect.void : page.send("Input.insertText", { text: committed }, untilHandled)
  })
  for (const character of text.replaceAll(/\r\n?/g, "\n")) {
    const key = usKeys.get(character)
    if (key === undefined) {
      uncommitted += character
      continue
    }
    yield* commit
    yield* press(page, key)
  }
  yield* commit
})

/**
 * How fast a scroll moves, in CSS pixels a second: about a mouse wheel's
 * notch, 100 pixels, every 50 milliseconds.
 */
const scrollSpeed = 2_000

/** How far to scroll, and where. */
export interface ScrollOptions {
  /** How far right, in CSS pixels; negative scrolls left. */
  readonly x: number
  /** How far down, in CSS pixels; negative scrolls up. */
  readonly y: number
  /**
   * The element the pointer is over as it scrolls, which scrolls the first
   * box under it that can scroll, the page's included; by default the
   * viewport's center.
   */
  readonly over?: ElementSelector
}

/**
 * Scrolls with the mouse wheel, as trusted input through the Input domain:
 * the pointer moves over the element `over` names, scrolled into view first,
 * or the viewport's center, and the wheel turns in steps, 2,000 pixels a
 * second, until it has gone `x` and `y`. The browser answers once the scroll
 * has reached the page, so that what is read next is where it ended; that
 * takes as long as the distance needs, and its caller bounds it, as it bounds
 * a click and typing. A box that reaches its end stops there.
 * Fails as `click` does for `over`. No script runs in the page.
 */
export const scroll = Effect.fn("Input.scroll")(function*(page: Page.Page, options: ScrollOptions) {
  const point = options.over === undefined ? yield* viewportCenter(page) : yield* pointOn(page, options.over)
  yield* moveTo(page, point)
  yield* page.send("Input.synthesizeScrollGesture", {
    ...point,
    // The gesture's distances are how far the content moves, against the scroll.
    xDistance: -options.x,
    yDistance: -options.y,
    speed: scrollSpeed,
    gestureSourceType: "mouse"
  }, untilHandled)
})
