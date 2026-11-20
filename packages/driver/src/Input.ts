// SPDX-License-Identifier: AGPL-3.0-only
import { Duration, Effect, Schema } from "effect"
import type { DOM, Input } from "./generated/protocol.ts"
import * as Page from "./Page.ts"

/**
 * Which element input is aimed at: the first one `selector` matches in the
 * page's document, or, with `frame`, in the document of the first frame
 * `frame` matches there. `frame` is a selector too, or a list of them,
 * outermost first, for a frame within a frame: each is read in the document
 * of the frame before it. Elements in shadow roots are not searched.
 */
export interface ElementSelector {
  readonly selector: string
  readonly frame?: string | ReadonlyArray<string>
}

/** The selectors of the frames `element` is in, outermost first. */
const framesOf = (element: ElementSelector): ReadonlyArray<string> =>
  element.frame === undefined ? [] : typeof element.frame === "string" ? [element.frame] : element.frame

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

/**
 * The element as a message names it, such as `#buy` or `#buy in the frame
 * #shop, then #cart` for a frame within a frame.
 */
export const describe = (element: ElementSelector): string => {
  const frames = framesOf(element)
  return frames.length === 0 ? element.selector : `${element.selector} in the frame ${frames.join(", then ")}`
}

/**
 * Fails with `InvalidSelector` should the browser be unable to read one of
 * `element`'s selectors. Read against the page's current document, which,
 * before the page is navigated, is its blank one, so that nothing is asked
 * for.
 */
export const checkSelectors = Effect.fn("Input.checkSelectors")(
  function*(page: Page.Page, element: ElementSelector) {
    const { root } = yield* page.send("DOM.getDocument", { depth: 0 })
    for (const frame of framesOf(element)) yield* Page.querySelector(page, root.nodeId, frame)
    yield* Page.querySelector(page, root.nodeId, element.selector)
  }
)

/**
 * The first frame `frame` matches in the document `root`, its element and
 * its document. The DOM domain reaches the document of a frame the page's
 * own renderer process holds, as one of the page's own site usually is. A
 * frame of another site has a process of its own, and so has a sandboxed
 * frame without `allow-same-origin`, of any site.
 */
const frameDocument = Effect.fn("Input.frameDocument")(function*(page: Page.Page, root: DOM.NodeId, frame: string) {
  const owner = yield* Page.querySelector(page, root, frame, untilHandled)
  if (owner === 0) return yield* new ElementUnavailable({ message: `No frame matches ${frame}` })
  const { node } = yield* page.send("DOM.describeNode", { nodeId: owner }, untilHandled)
  // The local name, lowercase in an HTML document and an XHTML one alike, where the node's name is uppercase in HTML alone.
  if (node.localName !== "iframe" && node.localName !== "frame") {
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
  return { owner, document: nodeId }
})

/**
 * The element `element` names, in the page's current document, with the
 * elements of the frames it is in, outermost first.
 */
const locate = Effect.fn("Input.locate")(function*(page: Page.Page, element: ElementSelector) {
  const { root } = yield* page.send("DOM.getDocument", { depth: 0 }, untilHandled)
  let within = root.nodeId
  const owners: Array<DOM.NodeId> = []
  for (const frame of framesOf(element)) {
    const { owner, document } = yield* frameDocument(page, within, frame)
    owners.push(owner)
    within = document
  }
  const nodeId = yield* Page.querySelector(page, within, element.selector, untilHandled)
  if (nodeId === 0) return yield* new ElementUnavailable({ message: `No element matches ${describe(element)}` })
  return { nodeId, owners }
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
 * The cross product of the vectors from `origin` to `a` and to `b`, whose
 * sign tells which side of the line from `origin` to `a` the point `b` is on.
 */
const cross = (origin: Point, a: Point, b: Point) =>
  (a.x - origin.x) * (b.y - origin.y) - (a.y - origin.y) * (b.x - origin.x)

/**
 * Twice the area of `polygon`, by the shoelace formula, its sign telling
 * which way its corners turn; 0 for a polygon with no area.
 */
const doubledSignedArea = (polygon: ReadonlyArray<Point>) =>
  polygon.reduce((sum, point, index) => {
    const next = polygon[(index + 1) % polygon.length] ?? point
    return sum + point.x * next.y - next.x * point.y
  }, 0)

/**
 * `polygon` cut to `region`, a convex polygon, one edge of it at a time,
 * whichever way its corners turn: what is left of a convex polygon is convex.
 * A region with no area, as a frame of no height, width or scale has, keeps
 * nothing, since nothing in it shows.
 */
const clippedTo = (polygon: ReadonlyArray<Point>, region: ReadonlyArray<Point>): ReadonlyArray<Point> => {
  const turn = Math.sign(doubledSignedArea(region))
  if (turn === 0) return []
  return region.reduce<ReadonlyArray<Point>>((kept, start, index) => {
    const end = region[(index + 1) % region.length] ?? start
    const inside = (point: Point) => cross(start, end, point) * turn >= 0
    // Where the edge of `kept` from `from` to `to` crosses the line through `start` and `end`.
    const crossing = (from: Point, to: Point): Point => {
      const t = cross(start, end, from) / (cross(start, end, from) - cross(start, end, to))
      return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }
    }
    return kept.flatMap((point, at) => {
      const previous = kept.at(at - 1) ?? point
      if (inside(point)) return inside(previous) ? [point] : [crossing(previous, point), point]
      return inside(previous) ? [crossing(previous, point)] : []
    })
  }, polygon)
}

/** The four corners of `quad`, as the browser gives them, eight numbers in a row. */
const cornersOf = (quad: DOM.Quad): ReadonlyArray<Point> =>
  [0, 2, 4, 6].map((index): Point => ({ x: quad[index] ?? 0, y: quad[index + 1] ?? 0 }))

/**
 * A point inside the part of `quad`, the four corners of a box as the
 * browser lays it out, transforms and all, that lies within every one of
 * `regions`, convex polygons such as the viewport and the boxes of the
 * frames the element is in; or undefined when no part does. The quad is cut
 * to each region, and the corners of what is left averaged: a box's quad is
 * convex, and so is what is left, so their average is inside it.
 */
const pointWithin = (quad: DOM.Quad, regions: ReadonlyArray<ReadonlyArray<Point>>): Point | undefined => {
  const visible = regions.reduce(clippedTo, cornersOf(quad))
  if (visible.length < 3 || doubledSignedArea(visible) === 0) return undefined
  return {
    x: visible.reduce((sum, point) => sum + point.x, 0) / visible.length,
    y: visible.reduce((sum, point) => sum + point.y, 0) / visible.length
  }
}

/**
 * The point input aims at on `element`, once `DOM.scrollIntoViewIfNeeded`
 * has scrolled it into view: inside the visible part of the first of its
 * boxes with a part within the viewport and within the content box of every
 * frame it is in, as `pointWithin` finds it, since a frame shows nothing of
 * its document past its own box. An element has a box for each line it
 * wraps across, as a link can. A frame's element is reached at its place in
 * the page's viewport. Read again, up to twice, should a navigation replace
 * the document between two commands.
 */
const pointOn = Effect.fn("Input.pointOn")(function*(page: Page.Page, element: ElementSelector) {
  return yield* Page.onCurrentDocument(Effect.gen(function*() {
    const { nodeId, owners } = yield* locate(page, element)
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
    const viewport: ReadonlyArray<Point> = [
      { x: 0, y: 0 },
      { x: clientWidth, y: 0 },
      { x: clientWidth, y: clientHeight },
      { x: 0, y: clientHeight }
    ]
    const frames = yield* Effect.forEach(
      owners,
      (owner) =>
        page.send("DOM.getBoxModel", { nodeId: owner }, untilHandled).pipe(
          Effect.map(({ model }) => cornersOf(model.content)),
          Effect.catchIf((error) => error._tag === "CdpProtocolError" && error.message === Page.noBoxModel, noBox)
        )
    )
    for (const quad of quads) {
      const point = pointWithin(quad, [viewport, ...frames])
      if (point !== undefined) return point
    }
    return yield* new ElementUnavailable({
      message: `The element ${describe(element)} has no part ${
        owners.length === 0 ? "within the viewport" : "within the viewport and the boxes of its frames"
      } to aim at`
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
