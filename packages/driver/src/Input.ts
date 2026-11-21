// SPDX-License-Identifier: AGPL-3.0-only
import { Duration, Effect, Option, Schema } from "effect"
import { randomBytes } from "node:crypto"
import type { CdpError } from "./Errors.ts"
import type { DOM, Input, Page as PageDomain } from "./generated/protocol.ts"
import * as IsolatedWorld from "./IsolatedWorld.ts"
import * as Page from "./Page.ts"
import * as ScrollWatch from "./ScrollWatch.ts"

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
 * How wide one of the screen's device pixels is, in CSS pixels, from the
 * page's content width in each, as the browser lays the page out: numbers
 * with their fractions, which a viewport's whole widths would lose at a
 * fractional scale, such as 1,251 device pixels for 1,000.8 CSS pixels.
 */
const pixelOf = ({ contentSize, cssContentSize }: PageDomain.GetLayoutMetricsResult) =>
  contentSize.width > 0 && cssContentSize.width > 0 ? cssContentSize.width / contentSize.width : 1

/** `point` on the grid of device pixels `pixel` CSS pixels wide, the nearest place a mouse can report. */
const onGrid = (point: Point, pixel: number): Point => ({
  x: Math.round(point.x / pixel) * pixel,
  y: Math.round(point.y / pixel) * pixel
})

/** How many device pixels from a box's center the search for a place on the grid inside it goes, each way. */
const gridSearch = 64

/**
 * The place on the grid of device pixels `pixel` wide nearest `center`
 * that `fits`, within `gridSearch` device pixels of it each way; or
 * undefined when none does. The places are tried in square rings around
 * the four nearest the center. A place on ring `k` is at least `k` device
 * pixels from the center, so once one that fits is no farther than the
 * next ring, no later ring can hold a nearer one.
 */
const nearestOnGrid = (center: Point, pixel: number, fits: (place: Point) => boolean): Point | undefined => {
  const column = Math.floor(center.x / pixel)
  const row = Math.floor(center.y / pixel)
  let best: { readonly place: Point; readonly distance: number } | undefined
  const reach = gridSearch * pixel
  const consider = (across: number, down: number) => {
    const place = { x: (column + across) * pixel, y: (row + down) * pixel }
    // Within the search's reach of the center itself, each way.
    if (Math.abs(place.x - center.x) > reach || Math.abs(place.y - center.y) > reach) return
    const distance = Math.hypot(place.x - center.x, place.y - center.y)
    if ((best === undefined || distance < best.distance) && fits(place)) best = { place, distance }
  }
  for (let ring = 0; ring <= gridSearch; ring++) {
    // The ring's edge alone, a square from -ring to ring + 1 each way: its top and bottom rows, then the rest of
    // its left and right columns.
    for (let across = -ring; across <= ring + 1; across++) {
      consider(across, -ring)
      consider(across, ring + 1)
    }
    for (let down = -ring + 1; down <= ring; down++) {
      consider(-ring, down)
      consider(ring + 1, down)
    }
    if (best !== undefined && best.distance <= (ring + 1) * pixel) break
  }
  return best?.place
}

/**
 * Whether `point` is inside `polygon`, a convex one, whichever way its
 * corners turn, and off its edges, where the box beside it can begin.
 */
const inside = (point: Point, polygon: ReadonlyArray<Point>) => {
  const turn = Math.sign(doubledSignedArea(polygon))
  return polygon.every((start, index) => {
    const end = polygon[(index + 1) % polygon.length] ?? start
    // A corner the cut repeated makes an edge of no length, which bounds nothing.
    if (start.x === end.x && start.y === end.y) return true
    return cross(start, end, point) * turn > 0
  })
}

/**
 * The box `corners` make, as the browser gives a box's corners, its top
 * left first and then round, when it is drawn upright, untransformed or
 * only moved or scaled; or undefined for one drawn turned or mirrored.
 */
const uprightBox = (corners: ReadonlyArray<Point>) => {
  const [topLeft, topRight, bottomRight, bottomLeft] = corners
  if (topLeft === undefined || topRight === undefined || bottomRight === undefined || bottomLeft === undefined) {
    return undefined
  }
  const upright = topLeft.y === topRight.y && topLeft.x < topRight.x && bottomLeft.x === topLeft.x &&
    bottomRight.x === topRight.x && bottomRight.y === bottomLeft.y && bottomLeft.y > topLeft.y
  return upright ? { left: topLeft.x, top: topLeft.y, right: topRight.x, bottom: bottomLeft.y } : undefined
}

/**
 * Whether `point` is inside the box `corners` make, as a box's hit test
 * takes it, which counts its left and top edges as its own and its right and
 * bottom ones as where the box beside it begins: on a box drawn upright,
 * from its left and top edges up to but not on its right and bottom ones; on
 * one drawn turned or mirrored, off its edges. Measured on Chrome 156, a
 * click on an upright box a pixel wide's left edge reached that box, and one
 * on a mirrored box's own left edge reached the page behind it.
 */
const takes = (point: Point, corners: ReadonlyArray<Point>) => {
  const box = uprightBox(corners)
  if (box === undefined) return inside(point, corners)
  return point.x >= box.left && point.x < box.right && point.y >= box.top && point.y < box.bottom
}

/**
 * A point inside the part of `quad`, the four corners of a box as the
 * browser lays it out, transforms and all, that lies within every one of
 * `regions`, convex polygons such as the viewport and the boxes of the
 * frames the element is in; or undefined when no part does. The quad is cut
 * to each region, and the corners of what is left averaged: a box's quad is
 * convex, and so is what is left, so their average is inside it. The point
 * is then the place on the grid of device pixels `pixel` wide nearest that
 * average that is inside the part and off its edges, where the box beside
 * it can begin; on a box with no such place, as one a device pixel wide,
 * on a box drawn upright, the nearest that it, the viewport and each frame
 * around it all take, as `takes` says, which may lie on its left or top
 * edge; and on a box with neither, as one smaller than a device pixel or one
 * drawn turned or mirrored, the average itself.
 */
const pointWithin = (
  quad: DOM.Quad,
  regions: ReadonlyArray<ReadonlyArray<Point>>,
  pixel: number
): Point | undefined => {
  const visible = regions.reduce(clippedTo, cornersOf(quad))
  if (visible.length < 3 || doubledSignedArea(visible) === 0) return undefined
  const center = {
    x: visible.reduce((sum, point) => sum + point.x, 0) / visible.length,
    y: visible.reduce((sum, point) => sum + point.y, 0) / visible.length
  }
  const corners = cornersOf(quad)
  const upright = uprightBox(corners) !== undefined
  return nearestOnGrid(center, pixel, (place) => inside(place, visible)) ??
    (upright
      ? nearestOnGrid(center, pixel, (place) => [corners, ...regions].every((each) => takes(place, each)))
      : undefined) ??
    center
}

/**
 * Where input aims on `element`, once `DOM.scrollIntoViewIfNeeded` has
 * scrolled it into view: inside the visible part of the first of its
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
    const metrics = yield* page.send("Page.getLayoutMetrics", {}, untilHandled)
    const { cssLayoutViewport: { clientWidth, clientHeight } } = metrics
    const pixel = pixelOf(metrics)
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
      const point = pointWithin(quad, [viewport, ...frames], pixel)
      if (point !== undefined) return point
    }
    return yield* new ElementUnavailable({
      message: `The element ${describe(element)} has no part ${
        owners.length === 0 ? "within the viewport" : "within the viewport and the boxes of its frames"
      } to aim at`
    })
  }))
})

/** The center of the page's viewport, on the grid of the screen's device pixels. */
const viewportCenter = Effect.fn("Input.viewportCenter")(function*(page: Page.Page) {
  const metrics = yield* page.send("Page.getLayoutMetrics", {}, untilHandled)
  const { cssLayoutViewport: { clientWidth, clientHeight } } = metrics
  return onGrid({ x: clientWidth / 2, y: clientHeight / 2 }, pixelOf(metrics))
})

/**
 * The force a mouse's button presses with, as the Input domain takes it. A
 * mouse reports none, which a page reads as a pressure of 0.5 while a button
 * is held; the Input domain takes a missing force as 0, which a page would
 * read as 0, so a press names a mouse's pressure itself.
 */
const mouseForce = 0.5

/** Moves the pointer to `point`, at once. */
const moveTo = Effect.fn("Input.moveTo")(function*(page: Page.Page, { x, y }: Point) {
  yield* page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, untilHandled)
})

/**
 * Clicks `element` with the left mouse button, as trusted input through the
 * Input domain: the pointer moves to a point inside the element's box,
 * scrolled into view first, its center when the whole box is on screen, on
 * the grid of the screen's device pixels, as a mouse reports its place, and
 * presses and releases there. The click lands on whatever the page shows at
 * that point, as a person's would, an element laid over the target included.
 * Fails with `ElementUnavailable` when no element matches, or the element has
 * no box on screen, and with `InvalidSelector` for a selector the browser
 * cannot read. Its commands wait as long as the page takes to answer them,
 * so the caller bounds the click. `dispatching` runs once the pointer is
 * over the element, just before the press goes to the page. No script runs
 * in the page.
 */
export const click = Effect.fn("Input.click")(function*(
  page: Page.Page,
  element: ElementSelector,
  dispatching: Effect.Effect<void> = Effect.void
) {
  const point = yield* pointOn(page, element)
  yield* moveTo(page, point)
  // The pointer over the element, the click itself now goes to the page.
  yield* dispatching
  yield* page.send("Input.dispatchMouseEvent", {
    ...point,
    type: "mousePressed",
    button: "left",
    buttons: 1,
    clickCount: 1,
    force: mouseForce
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

/**
 * Presses and releases `key`, with Shift held around it when it needs it;
 * `before` runs just before the key itself goes down, Shift already held.
 */
const press = Effect.fn("Input.press")(function*(page: Page.Page, key: Key, before: Effect.Effect<void>) {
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
  yield* before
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
 * handle it, so the caller bounds the typing. `dispatching` runs once, just
 * before the first character goes to the page, as a key or as text, after
 * any Shift that key needs. No script runs in the page.
 */
export const typeText = Effect.fn("Input.typeText")(function*(
  page: Page.Page,
  text: string,
  dispatching: Effect.Effect<void> = Effect.void
) {
  let dispatched = false
  const first = Effect.suspend(() => {
    if (dispatched) return Effect.void
    dispatched = true
    return dispatching
  })
  let uncommitted = ""
  const commit = Effect.suspend(() => {
    const committed = uncommitted
    uncommitted = ""
    return committed === ""
      ? Effect.void
      : Effect.andThen(first, page.send("Input.insertText", { text: committed }, untilHandled))
  })
  for (const character of text.replaceAll(/\r\n?/g, "\n")) {
    const key = usKeys.get(character)
    if (key === undefined) {
      uncommitted += character
      continue
    }
    yield* commit
    yield* press(page, key, first)
  }
  yield* commit
})

/**
 * How far one notch of a mouse wheel scrolls, in CSS pixels: from 1 to
 * 10,000, as on the operating system a page presents, such as 100 on
 * Windows, so that a scroll's notches can always be counted.
 */
export const WheelNotch = Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })).pipe(
  Schema.brand("WheelNotch")
)
export type WheelNotch = typeof WheelNotch.Type

/** How far one scroll goes along one axis, in CSS pixels: up to 100,000 either way, as a Fetch's action takes it. */
export const ScrollDistance = Schema.Number.check(Schema.isBetween({ minimum: -100_000, maximum: 100_000 })).pipe(
  Schema.brand("ScrollDistance")
)
export type ScrollDistance = typeof ScrollDistance.Type

/** How far to scroll, and where. */
export interface ScrollOptions {
  /** How far right; negative scrolls left. */
  readonly x: ScrollDistance
  /** How far down; negative scrolls up. */
  readonly y: ScrollDistance
  /** How far one notch of the wheel scrolls. */
  readonly notch: WheelNotch
  /**
   * The element the pointer is over as it scrolls, which scrolls the first
   * box under it that can scroll, the page's included; by default the
   * viewport's center.
   */
  readonly over?: ElementSelector
}

const decodeAnswer: (input: unknown) => Option.Option<ScrollWatch.Answer> = Schema.decodeUnknownOption(
  Schema.Literals(["go", "stop", "unseen", "lost"])
)

/** What the browser answers when the frame or context a world's read named has gone: the read was not made. */
const goneMessages: ReadonlySet<string> = new Set([
  "No frame for given id found",
  "Could not create isolated world",
  "Cannot find context with specified id",
  "Execution context was destroyed.",
  // As the world is made, when the page goes to another document then.
  "Inspected target navigated or closed"
])

/**
 * A read that could not be made, as `None`: the page's main frame kept
 * going to other documents while the world was made (`WorldUnavailable`),
 * went to another while the read was awaited (`DocumentLeft`), or the
 * browser answered that the frame or context it named has gone. Any other
 * failure still fails it, the world's code failing included.
 */
const unreadAsNone = <A, E extends { readonly _tag: string }>(
  read: Effect.Effect<
    Option.Option<A>,
    E | IsolatedWorld.DocumentLeft | IsolatedWorld.WorldUnavailable | CdpError
  >
) =>
  read.pipe(
    Effect.catchTag(["WorldUnavailable", "DocumentLeft"], () => Effect.succeedNone),
    Effect.catchIf(
      (error) =>
        error._tag === "CdpProtocolError" && "message" in error && typeof error.message === "string" &&
        goneMessages.has(error.message),
      () => Effect.succeedNone
    )
  )

/**
 * The distances of the wheel's notches that scroll `distance` along one
 * axis, each `notch` long, in its direction, the last cut short to the
 * distance; none for no distance. They number at most 100,000, as a
 * distance and a notch are bounded.
 */
const notchesOf = (distance: ScrollDistance, notch: WheelNotch): ReadonlyArray<number> => {
  const length = Math.abs(distance)
  const whole = Math.floor(length / notch)
  const rest = length - whole * notch
  return [...Array.from({ length: whole }, () => notch), ...(rest > 0 ? [rest] : [])].map((each) =>
    Math.sign(distance) * each
  )
}

/**
 * Scrolls with the mouse wheel, as trusted input through the Input domain:
 * the pointer moves over the element `over` names, scrolled into view first,
 * or the viewport's center, and the wheel turns there, one wheel event a
 * notch, `notch` pixels each, the last cut short, along `x` and then `y`.
 * The page reads each event at the pointer's place, one notch in its legacy
 * `wheelDelta`.
 *
 * A device's notches within a turn of the wheel keep to the box the first
 * took, so that a box at its end stops the scroll. Each of these notches is
 * a scroll of its own, which the browser gives to whatever box is first
 * under the pointer then. So `world`, the driver's world in the page's main
 * frame, watches where the boxes it can see have scrolled to, and after each
 * notch, once the page's next frame has its scroll, which moved, as
 * `scrollGoesOn` says: the wheel keeps to the box the first notch moved, and
 * stops at that box's end, without the notch that would go past it, or
 * when another box moves. One notch can so reach another box before the
 * wheel stops: one the page put under the pointer, or the box around one
 * whose end the world cannot see, as in a frame of another site or a closed
 * shadow root. Where no box moves, the wheel turns as asked, for a page that
 * scrolls on it itself. A read that
 * cannot be made, a watch lost with its document, as when the page goes to
 * another document, and a page that draws no frame, as a hidden one, end
 * the scroll, its other axis included; when the read is the first, one notch turns before it ends.
 * Fails with `EvaluationError` should the world's code fail.
 *
 * The browser answers a wheel event before its scroll reaches the page; the
 * read after each notch waits for the page's next frame, in the world, which
 * sends the page no event, so that what is read next is where the scroll
 * ended. Measured on Chrome 156, a read right after the last notch's answer
 * found the scroll ended 0 times in 20, and one after the page's next frame
 * 20 times in 20. Its commands wait as long as the page takes, and its
 * caller bounds them, as it bounds a click and typing. Fails as `click` does
 * for `over`. `dispatching` runs once, just before the first notch goes to
 * the page, as `click`'s runs before its press. No script runs in the page's
 * own world, with the one
 * exception the world's making has: its check reads a single global of a
 * random name, changing nothing, and can land in the page's own world only
 * if the page goes to another site at that moment.
 */
export const scroll = Effect.fn("Input.scroll")(
  function*(
    page: Page.Page,
    world: IsolatedWorld.IsolatedWorld,
    options: ScrollOptions,
    dispatching: Effect.Effect<void> = Effect.void
  ) {
    const point = options.over === undefined ? yield* viewportCenter(page) : yield* pointOn(page, options.over)
    yield* moveTo(page, point)
    // The pointer where it scrolls, the first notch is what goes to the page.
    let dispatched = false
    const turn = (axis: "x" | "y", delta: number) =>
      Effect.andThen(
        Effect.suspend(() => {
          if (dispatched) return Effect.void
          dispatched = true
          return dispatching
        }),
        page.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          ...point,
          deltaX: axis === "x" ? delta : 0,
          deltaY: axis === "y" ? delta : 0
        }, untilHandled)
      )
    const read = (expression: string) =>
      world.evaluate(expression, untilHandled).pipe(Effect.map(Option.flatMap(decodeAnswer)), unreadAsNone)
    for (const axis of ["x", "y"] as const) {
      const notches = notchesOf(options[axis], options.notch)
      if (notches.length === 0) continue
      const key = `_${randomBytes(8).toString("hex")}`
      if (Option.isNone(yield* read(ScrollWatch.watch(key, point)))) {
        // Unwatched, the box it scrolls is unknown, and a second could go on to another: one notch, and no more.
        yield* turn(axis, notches[0] ?? 0)
        return
      }
      for (const [index, delta] of notches.entries()) {
        yield* turn(axis, delta)
        const answer = yield* read(ScrollWatch.goesOn(key, point, axis, index === notches.length - 1))
        // A page that draws no frame, a watch lost with its document, or a read that cannot be made ends the
        // scroll, its other axis included.
        if (Option.isNone(answer) || answer.value === "unseen" || answer.value === "lost") return
        if (answer.value === "stop") break
      }
    }
  }
)
