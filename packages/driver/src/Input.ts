// SPDX-License-Identifier: AGPL-3.0-only
import { Duration, Effect, Exit, Fiber, Option, Predicate, Random, Ref, Schema, Scope } from "effect"
import { randomBytes } from "node:crypto"
import { withoutSecrets as callerText } from "./CallerText.ts"
import type { SendOptions } from "./Connection.ts"
import type { CdpError } from "./Errors.ts"
import type { DOM, Input, Page as PageDomain } from "./generated/protocol.ts"
import { nowMs, sleepUntil } from "./HandClock.ts"
import * as HitTest from "./HitTest.ts"
import * as Humanize from "./Humanize.ts"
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
 * than a command's usual 30 seconds. So the caller bounds them. The one
 * exception among the commands the action waits for is a scroll's read of
 * whether its element is in view, which `shownTimeout` bounds.
 */
const untilHandled = { timeout: Duration.infinity }

/** The element input is aimed at is not there, or has no part on screen to aim at. */
export class ElementUnavailable extends Schema.TaggedError<ElementUnavailable>()("ElementUnavailable", {
  message: Schema.String
}) {}

/**
 * Earlier input on the page left a button or a key down, whose release the
 * browser refused twice, so no more input goes to it: the page has read a
 * press with no release, and what it would read next is not what the input
 * says.
 */
export class InputStuck extends Schema.TaggedError<InputStuck>()("InputStuck", {
  message: Schema.String
}) {}

/**
 * The element as a message names it, such as `#buy` or `#buy in the frame
 * #shop, then #cart` for a frame within a frame, each selector as
 * `CallerText.withoutSecrets` gives it, as a caller's text a message holds
 * always is, since it can name a URL.
 */
export const describe = (element: ElementSelector): string => {
  const frames = framesOf(element).map(callerText)
  const selector = callerText(element.selector)
  return frames.length === 0 ? selector : `${selector} in the frame ${frames.join(", then ")}`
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
  if (owner === 0) return yield* new ElementUnavailable({ message: `No frame matches ${callerText(frame)}` })
  const { node } = yield* page.send("DOM.describeNode", { nodeId: owner }, untilHandled)
  // The local name, lowercase in an HTML document and an XHTML one alike, where the node's name is uppercase in HTML alone.
  if (node.localName !== "iframe" && node.localName !== "frame") {
    return yield* new ElementUnavailable({ message: `The element ${callerText(frame)} is no frame` })
  }
  if (node.contentDocument === undefined) {
    return yield* new ElementUnavailable({
      message: `The frame ${
        callerText(frame)
      } runs in a process of its own, as a frame of another site or a sandboxed one does, which input does not reach`
    })
  }
  const { nodeIds: [nodeId] } = yield* page.send("DOM.pushNodesByBackendIdsToFrontend", {
    backendNodeIds: [node.contentDocument.backendNodeId]
  }, untilHandled)
  // The browser names a node it cannot reach with 0.
  if (nodeId === undefined || nodeId === 0) {
    return yield* new ElementUnavailable({ message: `The frame ${callerText(frame)} holds no document` })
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

/**
 * Runs an action's `read` on the page's current document, again up to twice
 * should the browser refuse one of its commands, as it does when a
 * navigation between them has replaced the document they name. A selector it
 * cannot read is refused every time, so it is not tried again.
 */
const onCurrentDocument = <A, E extends { readonly _tag: string }>(read: Effect.Effect<A, E>) =>
  read.pipe(Effect.retry({ times: 2, while: (error) => error._tag === "CdpProtocolError" }))

/** A point in the viewport, in CSS pixels from its top left corner, as the Input domain takes one. */
type Point = Humanize.Point

// What the browser answers for an element it renders no box for.
const noLayoutObject = "Node does not have a layout object"
// What it answers, for a node named by a reference of a document's script context, when that context has gone with
// its document, of the same site or another, in a renderer of its own, when the node has been taken out of its
// document, and when it renders no box for it, as measured in Chrome 156.
const nodeGoneMessages: ReadonlySet<string> = new Set([
  "Cannot find context with specified id",
  "Node is detached from document",
  noLayoutObject
])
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

/** Where input aims on an element: the visible part of its box, and a point inside it. */
interface Aim {
  /** The part of the box on screen, a convex polygon. */
  readonly visible: ReadonlyArray<Point>
  /** The point input aims at, inside it, on the grid of the screen's device pixels, as `aimWithin` finds it. */
  readonly center: Point
  /** How wide one of those device pixels is, in CSS pixels. */
  readonly pixel: number
}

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
 * The part of `quad`, the four corners of a box as the browser lays it out,
 * transforms and all, that lies within every one of `regions`, convex
 * polygons such as the viewport and the boxes of the frames the element is
 * in, and a point inside it; or undefined when no part does. The quad is cut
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
const aimWithin = (
  quad: DOM.Quad,
  regions: ReadonlyArray<ReadonlyArray<Point>>,
  pixel: number
): Aim | undefined => {
  const visible = regions.reduce(clippedTo, cornersOf(quad))
  if (visible.length < 3 || doubledSignedArea(visible) === 0) return undefined
  const center = {
    x: visible.reduce((sum, point) => sum + point.x, 0) / visible.length,
    y: visible.reduce((sum, point) => sum + point.y, 0) / visible.length
  }
  const corners = cornersOf(quad)
  const upright = uprightBox(corners) !== undefined
  const point = nearestOnGrid(center, pixel, (place) => inside(place, visible)) ??
    (upright
      ? nearestOnGrid(center, pixel, (place) => [corners, ...regions].every((each) => takes(place, each)))
      : undefined) ??
    center
  return { visible, center: point, pixel }
}

/** An aim, with the node it was read on, as `aimOnce` gives it. */
type AimedAt = Aim & {
  readonly nodeId: DOM.NodeId
  /** The node held in the hand's world for its hit tests, as `holdAimed` holds it, should it be held. */
  readonly held?: IsolatedWorld.HeldNode
}

const decodeHit: (input: unknown) => Option.Option<HitTest.Answer> = Schema.decodeUnknownOption(
  Schema.Literals(["on", "off", "unread"])
)

/**
 * `aim`, `element`'s, with its node held in the hand's world, as
 * `IsolatedWorld.holdNode` holds it, until `scope` closes, for a
 * Humanized hand and an element of the main frame: read right after the
 * aim, by the aim's own node id, within the same retry, so that the hit
 * tests read the very node the aim did, and none once its document has
 * gone. Not held when the hold cannot be made, so that the click is the one
 * without Humanize.
 */
const holdAimed = Effect.fn("Input.holdAimed")(
  function*(hand: Hand, element: ElementSelector, aim: AimedAt, scope: Scope.Scope) {
    if (!hand.humanize || framesOf(element).length > 0) return aim
    const held = yield* hand.world.holdNode(aim.nodeId, untilHandled).pipe(Effect.option, Scope.provide(scope))
    const heldAim: AimedAt = Option.isSome(held) ? { ...aim, held: held.value } : aim
    return heldAim
  }
)

/**
 * Whether a press at `point` reaches the element `aim` was read on, as the
 * world's hit test, `HitTest.landsOn`, finds it on the node `aim` holds:
 * `on` or `off`, the hit test's `unread` counting as `off`; or `lost` when
 * the hit test could not be made, as for a node gone with its document, or
 * one not held, as an element in a frame, which is not read, so that the
 * click tests no more and is the one without Humanize.
 */
const reaches = Effect.fn("Input.reaches")(
  function*(world: IsolatedWorld.IsolatedWorld, aim: AimedAt, point: Point) {
    if (aim.held === undefined) return "lost" as const
    const answer = yield* world.callOn(aim.held, HitTest.landsOn, [point.x, point.y], untilHandled).pipe(
      Effect.map(Option.flatMap(decodeHit)),
      Effect.option
    )
    if (Option.isNone(answer) || Option.isNone(answer.value)) return "lost" as const
    return answer.value.value === "on" ? "on" as const : "off" as const
  }
)

/** How many landings `landOn` draws before it takes the aim's own point. */
const landingDraws = 5

/**
 * Where a person's input lands on `aim`, `element`'s: a point about its
 * center, as `Humanize.landingOn` draws it, then the place on the grid of
 * the screen's device pixels nearest it, within `gridSearch` device pixels
 * of it, that is inside the part on screen and off its edges, as a mouse
 * reports its place, which is the very point the press is sent at. A press
 * there must reach the element, as `reaches` finds: a target's box includes
 * what the page clips off, with `clip-path` or an ancestor's `overflow`,
 * where a press reaches what lies under it. Drawn again, up to
 * `landingDraws` times, and otherwise the aim's own point, which a click
 * without Humanize presses. The first test is of that point: should a press
 * there not reach the element, as where the page lays something over it,
 * the input lands there too.
 */
const landOn = Effect.fn("Input.landOn")(
  function*(world: IsolatedWorld.IsolatedWorld, aim: AimedAt) {
    if ((yield* reaches(world, aim, aim.center)) !== "on") return aim.center
    for (let drawn = 0; drawn < landingDraws; drawn++) {
      const landing = nearestOnGrid(
        yield* Humanize.landingOn(aim.visible, aim.center),
        aim.pixel,
        (place) => inside(place, aim.visible)
      )
      if (landing === undefined) continue
      const reached = yield* reaches(world, aim, landing)
      if (reached === "on") return landing
      // A test that could not be made, as with the node's document gone: no more draws, whose tests could only read
      // another document's node of the same number.
      if (reached === "lost") return aim.center
    }
    return aim.center
  }
)

/**
 * Moves the pointer onto the element `aim` was read on, where the hand
 * presses or turns the wheel: to the aim's own point without Humanize, and
 * with it to where `landOn` lands, the target as wide as the shorter side
 * of the box around its part on screen. Once the pointer is there, the
 * landing is tested again, as the page can change what it shows as the
 * pointer comes, as on hover; should a press there no longer reach the
 * element, the pointer goes on to the aim's own point. So a Humanized press
 * goes either where the hit test last found the element, or where a press
 * without Humanize goes. The point it ends at.
 */
const moveOnto = Effect.fn("Input.moveOnto")(function*(hand: Hand, aim: AimedAt) {
  const width = widthOf(aim.visible)
  if (!hand.humanize) {
    yield* moveTo(hand, { point: aim.center, width, pixel: aim.pixel })
    return aim.center
  }
  const { world } = hand
  const landing = yield* landOn(world, aim)
  yield* moveTo(hand, { point: landing, width, pixel: aim.pixel })
  if (landing === aim.center || (yield* reaches(world, aim, landing)) === "on") return landing
  yield* moveTo(hand, { point: aim.center, width, pixel: aim.pixel })
  return aim.center
})

/** The shorter side of the box around `polygon`, how wide a target it is to point at. */
const widthOf = (polygon: ReadonlyArray<Point>) => {
  const xs = polygon.map((point) => point.x)
  const ys = polygon.map((point) => point.y)
  return Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys))
}

/**
 * Where input aims on `element`, once `DOM.scrollIntoViewIfNeeded` has
 * scrolled it into view: the visible part of the first of its boxes with a
 * part within the viewport and within the content box of every frame it is
 * in, as `aimWithin` finds it, since a frame shows nothing of its document
 * past its own box. An element has a box for each line it wraps across, as
 * a link can. A frame's element is reached at its place in the page's
 * viewport. Read once: its callers read it again, up to twice, should a
 * navigation replace the document between two commands.
 */
const aimOnce = Effect.fn("Input.aimOnce")(function*(page: Page.Page, element: ElementSelector) {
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
    const aim = aimWithin(quad, [viewport, ...frames], pixel)
    if (aim !== undefined) return { ...aim, nodeId }
  }
  return yield* new ElementUnavailable({
    message: `The element ${describe(element)} has no part ${
      owners.length === 0 ? "within the viewport" : "within the viewport and the boxes of its frames"
    } to aim at`
  })
})

/**
 * Where a scroll aims on `element`, as `aimOnce` says, with what it needs
 * to bring the very node back into view afterward: a reference to the node
 * from `DOM.resolveNode`, which, named no context, makes it in the main
 * world of the node's frame, the page's own, as the browser's wrapper of
 * the node, with no script run, holding the node until it is released. It
 * names the node through every read of the document, as its node id does
 * not, and names nothing once that world's context has gone with its
 * document, in another renderer included, as a backend id might not. Both
 * read again together, up to twice, should a navigation replace the
 * document, or a read of it end the node's id, between two commands. The
 * reference is made in `objectGroup`, which `releaseAimed` lets go of. The
 * node is also held in `world`, the scroll's, as `IsolatedWorld.holdNode`
 * holds it, until the calling scope closes, for the read of whether the
 * wheel leaves it in view, `ScrollWatch.shown`; read in the same retry, by
 * the aim's own node id, and not held when the world cannot be reached, as
 * `unreadAsNone` says. Any other refusal of the hold, as for an id a read of
 * the document ended, reads both again, as for the reference.
 */
const aimScroll = Effect.fn("Input.aimScroll")(
  function*(hand: Hand, world: IsolatedWorld.IsolatedWorld, element: ElementSelector, objectGroup: string) {
    const { page } = hand
    const scope = yield* Effect.scope
    return yield* onCurrentDocument(Effect.gen(function*() {
      const read = yield* aimOnce(page, element)
      const { object } = yield* page.send("DOM.resolveNode", { nodeId: read.nodeId, objectGroup }, untilHandled)
      // Held in the hand's world for the landing's hit tests, as `holdAimed` says.
      const aim = yield* holdAimed(hand, element, read, scope)
      // A hold the world cannot make, as `unreadAsNone` says, is none; a refusal, as for an id a read of the document
      // ended, aims again.
      const shownNode = yield* world.holdNode(read.nodeId, untilHandled).pipe(
        Effect.map(Option.some),
        unreadAsNone,
        Scope.provide(scope)
      )
      return { aim, element, objectId: object.objectId, shownNode }
    }))
  }
)

const decodeShown: (input: unknown) => Option.Option<ScrollWatch.Shown> = Schema.decodeUnknownOption(
  Schema.Literals(["some", "none", "unseen"])
)

/**
 * The longest the read of whether a scroll's element is in view may take, on
 * the driver's clock: the world's own half a second for the page's next frame,
 * and as long again for the answer, so that a renderer too busy to run the
 * world's timer leaves the scroll done, with nothing brought back, rather than
 * holding it to its caller's bound.
 */
const shownTimeout = "1 second"

/**
 * Whether the wheel has left none of the element `shownNode` holds in view, as
 * the world's read, `ScrollWatch.shown`, finds it once the wheel has
 * stopped. False when that cannot be told: for a node not held, a read that
 * cannot be made, as `unreadAsNone` says, a page that drew no frame, and a
 * read that takes longer than `shownTimeout`. Fails with `EvaluationError`
 * should the world's code fail.
 */
const leftOutOfView = Effect.fn("Input.leftOutOfView")(
  function*(world: IsolatedWorld.IsolatedWorld, shownNode: Option.Option<IsolatedWorld.HeldNode>) {
    if (Option.isNone(shownNode)) return false
    const answer = yield* world.callOn(shownNode.value, ScrollWatch.shown, [], { timeout: shownTimeout }).pipe(
      Effect.map(Option.flatMap(decodeShown)),
      unreadAsNone,
      Effect.catchTag("CdpTimeout", () => Effect.succeedNone)
    )
    return Option.contains(answer, "none")
  }
)

/**
 * Asks the browser to let go of every reference `aimScroll` made in
 * `objectGroup`, one whose answer has not come included, as the browser
 * handles a target's commands in the order they come; in a fiber of its
 * own, so that the scroll, and its caller's bound, wait for none of it. A
 * page that has gone has let go of them itself.
 */
const releaseAimed = Effect.fn("Input.releaseAimed")(function*(page: Page.Page, objectGroup: string) {
  yield* Effect.forkDetach(
    Effect.ignore(page.send("Runtime.releaseObjectGroup", { objectGroup }, { timeout: releaseTimeout }))
  )
})

/** The longest the browser is given to let go of a scroll's references to its element. */
const releaseTimeout = "500 millis"

/** The page's viewport: its size, in CSS pixels, and how wide one of the screen's device pixels is in them. */
const viewportOf = Effect.fn("Input.viewportOf")(function*(page: Page.Page) {
  const metrics = yield* page.send("Page.getLayoutMetrics", {}, untilHandled)
  const { cssLayoutViewport: { clientWidth, clientHeight } } = metrics
  return { width: clientWidth, height: clientHeight, pixel: pixelOf(metrics) }
})

/**
 * A point of the page's viewport, on the grid of the screen's device
 * pixels: its center with no `share`, and otherwise drawn evenly from its
 * middle, `share` of its width and of its height about its center.
 */
const pointInViewport = Effect.fn("Input.pointInViewport")(function*(
  { width, height, pixel }: Effect.Success<ReturnType<typeof viewportOf>>,
  share: number
) {
  const along = (length: number) =>
    share === 0
      ? Effect.succeed(length / 2)
      : Effect.map(Humanize.between((1 - share) / 2, (1 + share) / 2), (at) => length * at)
  return onGrid({ x: yield* along(width), y: yield* along(height) }, pixel)
})

/**
 * The force a mouse's button presses with, as the Input domain takes it. A
 * mouse reports none, which a page reads as a pressure of 0.5 while a button
 * is held; the Input domain takes a missing force as 0, which a page would
 * read as 0, so a press names a mouse's pressure itself.
 */
const mouseForce = 0.5

/**
 * What sends a page's input: a mouse and a keyboard, and the person's hand
 * on them, which keeps where it left the pointer, from one action to the
 * next. Made by `makeHand`.
 */
export type Hand =
  & HandBase
  & (
    | {
      /** It moves at a person's pace (Humanize). */
      readonly humanize: true
      /** The driver's world in the page's main frame, which tests where it lands. */
      readonly world: IsolatedWorld.IsolatedWorld
    }
    | {
      /** It moves at once. */
      readonly humanize: false
    }
  )

/** What every hand has. */
interface HandBase {
  readonly page: Page.Page
  /** Where it left the pointer, once it has moved it. */
  readonly pointer: Ref.Ref<Point | undefined>
  /** Its typist's median gap between one key going down and the next, in milliseconds. */
  readonly typistGapMs: number
}

/**
 * How `makeHand` makes a hand: with Humanize, with the driver's world in the
 * page's main frame, which tests where it lands, as `moveOnto` says.
 */
export type HandOptions =
  | { readonly humanize: false }
  | { readonly humanize: true; readonly world: IsolatedWorld.IsolatedWorld }

/**
 * The hand that sends `page`'s input: with `humanize`, at a person's pace,
 * as `click`, `typeText` and `scroll` say, its typist's median gap between keys
 * drawn for it within `Humanize.typistGaps`; without, at once. It has not
 * moved the pointer yet. Its draws come from Effect's `Random`, which a test
 * can seed.
 */
export const makeHand = Effect.fn("Input.makeHand")(
  function*(page: Page.Page, options: HandOptions) {
    const base: HandBase = {
      page,
      pointer: yield* Ref.make<Point | undefined>(undefined),
      typistGapMs: yield* Humanize.between(Humanize.typistGaps.min, Humanize.typistGaps.max)
    }
    const made: Hand = options.humanize
      ? { ...base, humanize: true, world: options.world }
      : { ...base, humanize: false }
    return made
  }
)

/** Moves the pointer to `point` in one move, and keeps where it is. */
const moveOnce = Effect.fn("Input.moveOnce")(function*(hand: Hand, point: Point) {
  yield* unlessStuck(
    hand.page,
    (options) => hand.page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point }, options),
    untilHandled
  )
  yield* Ref.set(hand.pointer, point)
})

/**
 * Where the pointer goes: to `point`, on a target `width` pixels across, on
 * a screen whose device pixel is `pixel` CSS pixels wide.
 */
interface Destination {
  readonly point: Point
  readonly width: number
  readonly pixel: number
}

/**
 * Moves the pointer to `destination`'s point: at once without Humanize.
 * With it, from where the hand left the pointer, or before its first move
 * from where the pointer enters the page, anywhere in the viewport's middle
 * four fifths; along `Humanize.pathFrom`'s path, in `Humanize.travelMs`'s
 * time. One move is sent `Humanize.reportMs` after the page answered the
 * last, which it does once it has handled it, or as soon after as a late
 * timer wakes, each to where the path is at that moment, on the grid of the
 * screen's device pixels, so that the page reads no two closer than a
 * mouse's reports, and the time the move takes is the hand's, whatever the
 * page's pace. A place where the pointer already is sends nothing, and the
 * path is read again a report later.
 */
const moveTo = Effect.fn("Input.moveTo")(function*(hand: Hand, destination: Destination) {
  const { point, width, pixel } = destination
  if (!hand.humanize) {
    yield* moveOnce(hand, point)
    return
  }
  const known = yield* Ref.get(hand.pointer)
  const from = known ?? (yield* pointInViewport(yield* viewportOf(hand.page), 0.8))
  if (known === undefined) yield* moveOnce(hand, from)
  const distance = Math.hypot(point.x - from.x, point.y - from.y)
  if (distance === 0) return
  const takesMs = yield* Humanize.travelMs(distance, width)
  const at = yield* Humanize.pathFrom(from, point)
  const start = yield* nowMs
  // When the path was last read, or the page last answered a move, so that the page reads no two moves closer than
  // a mouse's reports, however late one reached it.
  let reportedAt = start
  let progress = 0
  while (progress < 1) {
    yield* sleepUntil(reportedAt + Humanize.reportMs)
    reportedAt = yield* nowMs
    progress = Math.min(1, (reportedAt - start) / takesMs)
    // Each place on the path on the grid of the screen's device pixels, as a mouse reports its place.
    const next = progress === 1 ? point : onGrid(at(progress), pixel)
    const last = yield* Ref.get(hand.pointer)
    if (last === undefined || last.x !== next.x || last.y !== next.y) {
      yield* moveOnce(hand, next)
      reportedAt = yield* nowMs
    }
  }
})

/**
 * Clicks `element` with the left mouse button, as trusted input through the
 * Input domain: the pointer moves to a point inside the element's box,
 * scrolled into view first, and presses and releases there, the press with
 * a mouse's force. Without Humanize, the pointer jumps to the box's center
 * when the whole box is on screen, and otherwise to the middle of the part
 * that is, on the grid of the screen's device pixels, as a mouse reports its
 * place, and the button comes up at once. With it, the pointer travels
 * there as `moveTo` says, to a point about that one, on that grid and
 * inside the part, which the world's hit test finds a press there would
 * reach the element at, as `moveOnto` says, and otherwise to that one; and
 * the button is held for `Humanize.buttonHeld`. So a Humanized press goes
 * where the hit test found the element, or where a press without Humanize
 * goes, but for what the page changes between the last test and the press.
 * An element the world does not read, one in a frame, takes the press
 * without Humanize. The click lands on whatever the page shows at its
 * point, as a person's would, an element laid over the target included.
 *
 * Fails with `ElementUnavailable` when no element matches, or the element
 * has no box on screen, with `InvalidSelector` for a selector the browser
 * cannot read, and with `InputStuck` once other input left the page with a
 * button or a key down, as `stuckPages` says, whether before the click or
 * while it runs: it then sends no more presses or moves. Its commands wait
 * as long as the page takes to answer them, so the caller bounds the click.
 * `dispatching` runs once the pointer is over the element, just before the
 * press goes to the page. No script runs in the page's own
 * world; with Humanize, the landing is tested in the hand's world, with the
 * one exception that world's making has, as `scroll` says.
 */
export const click = Effect.fn("Input.click")(function*(
  hand: Hand,
  element: ElementSelector,
  dispatching: Effect.Effect<void> = Effect.void
) {
  yield* unstuck(hand.page)
  yield* Effect.scoped(clickHeld(hand, element, dispatching))
})

/** `click`, with its aim's node held, as `holdAimed` holds it, until the calling scope closes. */
const clickHeld = Effect.fn("Input.clickHeld")(function*(
  hand: Hand,
  element: ElementSelector,
  dispatching: Effect.Effect<void>
) {
  const scope = yield* Effect.scope
  const aim = yield* onCurrentDocument(Effect.gen(function*() {
    return yield* holdAimed(hand, element, yield* aimOnce(hand.page, element), scope)
  }))
  const point = yield* moveOnto(hand, aim)
  const release: Input.DispatchMouseEventParams = {
    ...point,
    type: "mouseReleased",
    button: "left",
    buttons: 0,
    clickCount: 1
  }
  // The button, held as `makeHeld` says, so that the page is not left with it down.
  const held = makeHeld(hand.page)
  yield* Effect.gen(function*() {
    // The pointer over the element, the click itself now goes to the page.
    yield* dispatching
    yield* unlessStuck(hand.page, (options) =>
      hand.page.send("Input.dispatchMouseEvent", {
        ...point,
        type: "mousePressed",
        button: "left",
        buttons: 1,
        clickCount: 1,
        force: mouseForce
      }, options), held.pressing("button", release))
    if (hand.humanize) yield* Humanize.pause(Humanize.buttonHeld)
    yield* held.release("button", (options) => hand.page.send("Input.dispatchMouseEvent", release, options))
  }).pipe(Effect.onExit(held.letGoOf))
})

/** Whether `release` is the mouse's, which names a button, and not a key's. */
const isMouseEvent = (
  release: Input.DispatchMouseEventParams | Input.DispatchKeyEventParams
): release is Input.DispatchMouseEventParams => "button" in release

/** Sends `release`, waiting as long as the page takes to answer it. */
const sendRelease = (page: Page.Page, release: Input.DispatchMouseEventParams | Input.DispatchKeyEventParams) =>
  isMouseEvent(release)
    ? page.send("Input.dispatchMouseEvent", release, untilHandled)
    : page.send("Input.dispatchKeyEvent", release, untilHandled)

/** Whether `answer` is the browser's refusal of the command. */
const refusal = (answer: Effect.Effect<unknown, CdpError>) =>
  answer.pipe(
    Effect.as(false),
    Effect.catch((error) => Effect.succeed(error._tag === "CdpProtocolError"))
  )

/**
 * The pages input left a button or a key down on that the browser refused
 * to release twice, by the page their hand was made with: no more input
 * goes to them, as `InputStuck` says.
 */
const stuckPages = new WeakSet<Page.Page>()

/** Fails with `InputStuck` should input have left `page` with a button or a key down, as `stuckPages` says. */
const unstuck = (page: Page.Page) =>
  stuckPages.has(page)
    ? Effect.fail(
      new InputStuck({
        message: "Earlier input left a button or a key down on this page, which the browser refused to release"
      })
    )
    : Effect.void

/**
 * Sends what `send` sends, a press, a move, a wheel's turn or text, with
 * `options`, unless input left the page stuck, as `stuckPages` says: checked
 * in the step the transport takes it in, so that none goes once the page is
 * marked, even from input already under way. Fails with `InputStuck` then.
 * A release goes without it, so that what input holds can still come up.
 */
const unlessStuck = Effect.fn("Input.unlessStuck")(function*<A, E>(
  page: Page.Page,
  send: (options: SendOptions) => Effect.Effect<A, E>,
  options: SendOptions
) {
  return yield* send({ ...options, sendIf: () => !stuckPages.has(page) }).pipe(
    Effect.catchIf(
      (error) =>
        Predicate.isTagged(error, "CdpTimeout") && "sent" in error && error.sent === false && stuckPages.has(page),
      () => unstuck(page)
    )
  )
})

/**
 * A release the cleanup sends, or awaits as it is on its way, with how it
 * goes again, and whether the browser has refused it once already.
 */
interface Release {
  readonly sending: Fiber.Fiber<unknown, CdpError> | undefined
  readonly again: Effect.Effect<unknown, CdpError>
  readonly refused: boolean
}

/**
 * What input holds down, each by its name with its release: held once the
 * transport has taken its press for the browser, as `pressing`'s `onSent`
 * says, and up once the browser has answered its release, which `release`
 * sends. A press cut short before the transport took it holds nothing, so
 * that no release is sent without its press. A release goes in a fiber of
 * its own, which the input waits for, so that cutting the input short does
 * not cut short a release already started, whose answer is still read.
 * Should the input fail or be cut short, `letGoOf` lets go of what it still
 * holds, apart from the caller, as `letGoOfAll` says, each marked should the
 * browser have refused it already: the releases on their
 * way first, then the button, then the keys, each with Shift's modifier
 * while Shift is held, and Shift, named `shift`, last.
 */
const makeHeld = (page: Page.Page) => {
  const held = new Map<string, Input.DispatchMouseEventParams | Input.DispatchKeyEventParams>()
  // Each release started and not yet answered, by its name.
  const releasing = new Map<string, Fiber.Fiber<unknown, CdpError>>()
  // The names whose release the browser has refused.
  const refused = new Set<string>()
  return {
    /** The send options of `name`'s press, which mark it held, with `release`, once the transport has taken it. */
    pressing: (name: string, release: Input.DispatchMouseEventParams | Input.DispatchKeyEventParams): SendOptions => ({
      ...untilHandled,
      onSent: Effect.sync(() => {
        held.set(name, release)
      })
    }),
    /** Sends `name`'s release with `send`, in a fiber of its own, and waits for its answer. */
    release: Effect.fn("Input.release")(function*(
      name: string,
      send: (options: SendOptions) => Effect.Effect<unknown, CdpError>
    ) {
      // Started and kept as on its way in one step that cutting the input short cannot split.
      const sending = yield* Effect.uninterruptible(
        Effect.tap(Effect.forkDetach(send(untilHandled)), (fiber) =>
          Effect.sync(() => {
            releasing.set(name, fiber)
          }))
      )
      // Answered, the release is no longer on its way, and what it let go of is no longer held, or its refusal is kept,
      // all in one step that the input's being cut short cannot split; only being cut short before the answer leaves
      // the release on its way.
      yield* Fiber.join(sending).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.hasInterrupts(exit)) return
            releasing.delete(name)
            if (Exit.isSuccess(exit)) held.delete(name)
            const error = Exit.findErrorOption(exit)
            if (Option.isSome(error) && error.value._tag === "CdpProtocolError") refused.add(name)
          })
        )
      )
    }),
    letGoOf: <A, E>(exit: Exit.Exit<A, E>) => {
      if (Exit.isSuccess(exit)) return Effect.void
      const shiftHeld = held.has("shift")
      const releases = [...held].map(([name, release]) => {
        const given = isMouseEvent(release) || name === "shift"
          ? release
          : { ...release, modifiers: shiftHeld ? shiftModifier : 0 }
        return {
          name,
          mouse: isMouseEvent(given),
          sending: releasing.get(name),
          again: sendRelease(page, given),
          refused: refused.has(name)
        }
      })
      const shift = releases.filter(({ name }) => name === "shift")
      const others = releases.filter(({ name }) => name !== "shift")
      const ordered = [
        ...others.filter(({ sending }) => sending !== undefined),
        ...others.filter(({ sending, mouse }) => sending === undefined && mouse),
        ...others.filter(({ sending, mouse }) => sending === undefined && !mouse),
        ...shift
      ]
      return Effect.asVoid(Effect.forkDetach(letGoOfAll(page, ordered)))
    }
  }
}

/**
 * Lets go of `releases` in their order, each sent unless already on its
 * way, and watched as `watchRelease` says however long its answer takes;
 * the next goes once the browser has answered, or after `releaseTimeout`,
 * as a release the browser never answers keeps no other down.
 */
const letGoOfAll = Effect.fn("Input.letGoOfAll")(function*(page: Page.Page, releases: ReadonlyArray<Release>) {
  for (const { sending, again, refused } of releases) {
    const first = sending ?? (yield* Effect.forkDetach(again))
    const watching = yield* Effect.forkDetach(watchRelease(page, first, again, refused))
    yield* Effect.ignore(Fiber.await(watching).pipe(Effect.timeoutOption(releaseTimeout)))
  }
})

/**
 * Waits for the answer to the release `sending` sends, however long it
 * takes: should the browser refuse it, which it then has not carried out,
 * the release goes once more, `again`, unless the browser had refused it
 * already, `refusedBefore`; and should the browser refuse it a second
 * time, no more input goes to the page, as `stuckPages` says. A release the
 * browser never answers is taken as carried out.
 */
const watchRelease = Effect.fn("Input.watchRelease")(function*(
  page: Page.Page,
  sending: Fiber.Fiber<unknown, CdpError>,
  again: Effect.Effect<unknown, CdpError>,
  refusedBefore: boolean
) {
  if (!(yield* refusal(Fiber.join(sending)))) return
  if (refusedBefore || (yield* refusal(again))) stuckPages.add(page)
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
 * Presses and releases `key` at once, with Shift held around it when it
 * needs it; `before` runs just before the key itself goes down, Shift
 * already held.
 */
const press = Effect.fn("Input.press")(function*(page: Page.Page, key: Key, before: Effect.Effect<void>) {
  const modifiers = key.shift ? shiftModifier : 0
  // What is down, held as `makeHeld` says, so that the page is not left with a key down.
  const held = makeHeld(page)
  const shiftUp: Input.DispatchKeyEventParams = { ...shiftKey, type: "keyUp", modifiers: 0 }
  yield* Effect.gen(function*() {
    if (key.shift) {
      yield* unlessStuck(
        page,
        (options) => page.send("Input.dispatchKeyEvent", { ...shiftKey, type: "rawKeyDown", modifiers }, options),
        held.pressing("shift", shiftUp)
      )
    }
    yield* before
    yield* unlessStuck(
      page,
      (options) => page.send("Input.dispatchKeyEvent", keyDown(key, modifiers), options),
      held.pressing(key.code, keyUp(key, 0))
    )
    yield* held.release(key.code, (options) => page.send("Input.dispatchKeyEvent", keyUp(key, modifiers), options))
    if (key.shift) {
      yield* held.release("shift", (options) => page.send("Input.dispatchKeyEvent", shiftUp, options))
    }
  }).pipe(Effect.onExit(held.letGoOf))
})

/** `key`'s release, with the modifiers held as it comes up. */
const keyUp = (key: Key, modifiers: number): Input.DispatchKeyEventParams => ({
  type: "keyUp",
  key: key.key,
  code: key.code,
  windowsVirtualKeyCode: key.keyCode,
  modifiers
})

/**
 * `key`'s press. A key that types sends its text with its press, which the
 * page reads as `keypress` and `input`.
 */
const keyDown = (key: Key, modifiers: number): Input.DispatchKeyEventParams =>
  key.text === undefined
    ? { ...keyUp(key, modifiers), type: "rawKeyDown" }
    : { ...keyUp(key, modifiers), ...key.text, type: "keyDown" }

/** One step of typing: a key of the US layout, or a run of characters it has no key for, committed whole. */
type Stroke = { readonly key: Key } | { readonly commit: string }

/** A mark `strokesIn` gives as it reads a long run with no key, where the typing gives its caller a turn. */
interface Reading {
  readonly reading: true
}

/**
 * The strokes that type `text`, a line break `\n`, `\r\n` or `\r` being one
 * press of Enter, one at a time as they are read, so that typing sends its
 * first key, or works out its first time, before reading the rest of the
 * text. A long run of characters with no key, still committed whole, gives
 * a `Reading` mark every thousand characters, where the caller gives its own
 * caller a turn.
 */
function* strokesIn(text: string): Generator<Stroke | Reading> {
  // A run of characters with no key, committed whole once a key or the text's end comes, and how many characters
  // of it have been read since the last mark.
  let commit = ""
  let sinceMark = 0
  // Whether the last character was a carriage return, which a line feed after it joins as one line break.
  let afterReturn = false
  for (const read of text) {
    if (read === "\n" && afterReturn) {
      afterReturn = false
      continue
    }
    afterReturn = read === "\r"
    const character = afterReturn ? "\n" : read
    const key = usKeys.get(character)
    if (key === undefined) {
      commit += character
      // A long run, still to be committed whole: a mark every thousand characters read, whatever their width.
      sinceMark += 1
      if (sinceMark === 1_000) {
        sinceMark = 0
        yield { reading: true }
      }
      continue
    }
    if (commit !== "") yield { commit }
    commit = ""
    sinceMark = 0
    yield { key }
  }
  if (commit !== "") yield { commit }
}

/** A command of typing at a person's pace, at its time from the typing's start, in milliseconds. */
interface Timed {
  readonly at: number
  readonly command:
    | { readonly key: Input.DispatchKeyEventParams }
    | { readonly shift: "down" | "up" }
    | { readonly commit: string }
}

/**
 * When each command of typing `strokes` comes, at a typist's pace: each
 * stroke `Humanize.keyGap` after the last, a key held `Humanize.keyHeld`, so
 * that the next can go down before it is up, though a physical key goes
 * down again only once it is up, and Shift down
 * `Humanize.shiftBefore` before the first of a run of keys that need it and
 * up `Humanize.shiftAfter` after the last of them is up, the next key that
 * does not need it going down only after, and going down itself only once
 * the keys before them that do not need it are up, so that every key types what it
 * should and comes up with the modifiers it went down with. In order of time.
 * The strokes are read one at a time, and the typing's caller can cut the
 * work short between any two, however long the text.
 */
const timeline = Effect.fn("Input.timeline")(function*(strokes: Iterable<Stroke | Reading>, typistGapMs: number) {
  const timed: Array<Timed> = []
  // Each command in its place by time, after those of the same time, from the end, where nearly every one goes.
  const push = (...commands: ReadonlyArray<Timed>) => {
    for (const command of commands) {
      let at = timed.length
      while (at > 0 && (timed[at - 1]?.at ?? 0) > command.at) at--
      timed.splice(at, 0, command)
    }
  }
  let index = -1
  // When Shift is to come up, while it is down.
  let shiftUpAt: number | undefined
  // When each physical key last comes up, so that it goes down again only after.
  const upAtOf = new Map<string, number>()
  // When the last key that needs no Shift comes up, so that Shift goes down only after it.
  let unshiftedUpAt = -1
  let downAt = 0
  for (const stroke of strokes) {
    if ("reading" in stroke) {
      yield* Effect.yieldNow
      continue
    }
    index += 1
    // A turn for the typing's caller, which can cut it short here, every thousand strokes.
    if (index % 1_000 === 999) yield* Effect.yieldNow
    const lastDownAt = downAt
    if (index > 0) downAt += yield* Humanize.draw(Humanize.keyGap(typistGapMs))
    const lastUpAt = "key" in stroke ? upAtOf.get(stroke.key.code) : undefined
    if (lastUpAt !== undefined && downAt <= lastUpAt) downAt = lastUpAt + 1
    const shifted = "key" in stroke && stroke.key.shift
    if (shiftUpAt !== undefined && !shifted) {
      // Shift comes up once its keys are up, and what comes next only after it.
      if (downAt <= shiftUpAt) downAt = shiftUpAt + 1
      push({ at: shiftUpAt, command: { shift: "up" } })
      shiftUpAt = undefined
    }
    if ("commit" in stroke) {
      push({ at: downAt, command: { commit: stroke.commit } })
      continue
    }
    if (shifted && shiftUpAt === undefined) {
      const before = yield* Humanize.draw(Humanize.shiftBefore)
      // The keys before it that need no Shift up first, so that none comes up with its modifier.
      if (downAt - before <= unshiftedUpAt) downAt = unshiftedUpAt + 1 + before
      // Typing that starts with Shift starts with it, and its first key comes after.
      if (index === 0) downAt = before
      push({ at: Math.max(index === 0 ? 0 : lastDownAt + 1, downAt - before), command: { shift: "down" } })
    }
    const upAt = downAt + (yield* Humanize.draw(Humanize.keyHeld))
    upAtOf.set(stroke.key.code, upAt)
    if (!shifted) unshiftedUpAt = Math.max(unshiftedUpAt, upAt)
    if (shifted) shiftUpAt = Math.max(shiftUpAt ?? 0, upAt + (yield* Humanize.draw(Humanize.shiftAfter)))
    push({ at: downAt, command: { key: keyDown(stroke.key, 0) } }, {
      at: upAt,
      command: { key: keyUp(stroke.key, 0) }
    })
  }
  if (shiftUpAt !== undefined) push({ at: shiftUpAt, command: { shift: "up" } })
  // Earliest first; commands of the same time in the order they were made.
  return timed
})

/**
 * Sends each of `timed` at its time from now, or, when the page answered the
 * one before after this one's time, as far after that answer as it was after
 * the one before, the rest then keeping their gaps after it, so that a slow
 * answer delays the typing rather than run its keys together. The page
 * answers a command once it has handled it, so this keeps each gap as the
 * page reads it, however late a command reached it. So does a timer that
 * woke late, for the commands after it.
 */
const sendTimed = Effect.fn("Input.sendTimed")(function*(
  page: Page.Page,
  timed: ReadonlyArray<Timed>,
  first: Effect.Effect<void>
) {
  const start = yield* nowMs
  // How far the schedule has slipped behind its times, from the page's slow answers.
  let slip = 0
  let shiftDown = false
  // The keys down, each by its code, and Shift, held as `makeHeld` says, so that the page is not left with a key down.
  const held = makeHeld(page)
  yield* Effect.gen(function*() {
    for (const { at, command } of timed) {
      yield* sleepUntil(start + at + slip)
      // Late, as when the timer woke late: the rest keep their gaps after this.
      const late = (yield* nowMs) - start - (at + slip)
      if (late > 0) slip += late
      // Its name among what is held, and whether it is a release.
      const name = "shift" in command
        ? "shift"
        : "key" in command
        ? command.key.code ?? command.key.key ?? ""
        : undefined
      const releasing = "shift" in command ? command.shift === "up" : "key" in command && command.key.type === "keyUp"
      // What its press is let go of with, should the typing fail or be cut short once the transport has taken it.
      const release: Input.DispatchKeyEventParams | undefined = name === undefined || releasing
        ? undefined
        : "key" in command
        ? (({ text: _text, unmodifiedText: _unmodified, ...up }) => ({ ...up, type: "keyUp" as const }))(command.key)
        : { ...shiftKey, type: "keyUp", modifiers: 0 }
      if (name !== undefined && releasing) {
        yield* held.release(name, (options) => sendTimedCommand(page, command, shiftDown, options))
      } else {
        // Before a key or text, not Shift, as `typeText`'s `dispatching` says.
        if (!("shift" in command)) yield* first
        yield* unlessStuck(
          page,
          (options) => sendTimedCommand(page, command, shiftDown, options),
          name === undefined
            ? untilHandled
            : held.pressing(name, release ?? { ...shiftKey, type: "keyUp", modifiers: 0 })
        )
      }
      if ("shift" in command) shiftDown = command.shift === "down"
      // Answered after its time, as when it reached the page late: the rest keep their gaps after the answer.
      const answeredLate = (yield* nowMs) - start - (at + slip)
      if (answeredLate > 0) slip += answeredLate
    }
  }).pipe(Effect.onExit(held.letGoOf))
})

/** Sends `command`, with Shift down as `shiftDown` says before it, as `options` say. */
const sendTimedCommand = Effect.fn("Input.sendTimedCommand")(
  function*(page: Page.Page, command: Timed["command"], shiftDown: boolean, options: SendOptions) {
    if ("commit" in command) {
      yield* page.send("Input.insertText", { text: command.commit }, options)
    } else if ("shift" in command) {
      const down = command.shift === "down"
      yield* page.send("Input.dispatchKeyEvent", {
        ...shiftKey,
        type: down ? "rawKeyDown" : "keyUp",
        modifiers: down ? shiftModifier : 0
      }, options)
    } else {
      yield* page.send("Input.dispatchKeyEvent", {
        ...command.key,
        modifiers: shiftDown ? shiftModifier : 0
      }, options)
    }
  }
)

/**
 * Types `text` into whatever has the keyboard's focus, as trusted input
 * through the Input domain: each character the US layout has a key for as a
 * press and release of that key, Shift included, a line break as Enter and a
 * tab as Tab. A line break is `\n`, `\r\n` or `\r`, each one press of Enter.
 * A run of characters it has no key for, such as `é` or an emoji, is
 * committed whole, as an input method commits text: the page reads an
 * `input` event, with no key's. Without Humanize, each key goes down and up
 * at once, one after another. With it, at the hand's typist's pace, as
 * `timeline` says. Each key waits as long as the page takes to handle it,
 * so the caller bounds the typing. Fails with `InputStuck`, sending
 * nothing, as `click` does. `dispatching` runs once, just before the first
 * character goes to the page, as a key or as text, after any Shift that key
 * needs. No script runs in the page.
 */
export const typeText = Effect.fn("Input.typeText")(function*(
  hand: Hand,
  text: string,
  dispatching: Effect.Effect<void> = Effect.void
) {
  yield* unstuck(hand.page)
  let dispatched = false
  const first = Effect.suspend(() => {
    if (dispatched) return Effect.void
    dispatched = true
    return dispatching
  })
  if (hand.humanize) {
    yield* sendTimed(hand.page, yield* timeline(strokesIn(text), hand.typistGapMs), first)
    return
  }
  for (const stroke of strokesIn(text)) {
    // A turn for the caller, which can cut the typing short here, as a long run of characters with no key is read.
    if ("reading" in stroke) {
      yield* Effect.yieldNow
      continue
    }
    yield* "commit" in stroke
      ? Effect.andThen(
        first,
        unlessStuck(
          hand.page,
          (options) => hand.page.send("Input.insertText", { text: stroke.commit }, options),
          untilHandled
        )
      )
      : press(hand.page, stroke.key, first)
  }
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
   * viewport's center, with Humanize or without.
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
const unreadAsNone = <A, E extends { readonly _tag: string }, R>(
  read: Effect.Effect<
    Option.Option<A>,
    E | IsolatedWorld.DocumentLeft | IsolatedWorld.WorldUnavailable | CdpError,
    R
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
 * axis, in its direction, each `notch` long: with `whole`, the nearest whole
 * number of notches, at least one; otherwise as many as fit, and the last
 * cut short to the distance. None for no distance. They number at most
 * 100,000, as a distance and a notch are bounded.
 */
const notchesOf = (distance: ScrollDistance, notch: WheelNotch, whole: boolean): ReadonlyArray<number> => {
  const length = Math.abs(distance)
  if (length === 0) return []
  const count = whole ? Math.max(1, Math.round(length / notch)) : Math.floor(length / notch)
  const rest = whole ? 0 : length - count * notch
  return [...Array.from({ length: count }, () => notch), ...(rest > 0 ? [rest] : [])].map((each) =>
    Math.sign(distance) * each
  )
}

/**
 * The pause before each of `count` notches: none before the first, and
 * `Humanize.notchGap` within a turn of the finger, of 1 to
 * `Humanize.burstNotches` notches, and `Humanize.burstGap` between turns.
 */
const notchPauses = Effect.fn("Input.notchPauses")(function*(count: number) {
  const pauses: Array<number> = []
  let leftInTurn = 0
  for (let notch = 0; notch < count; notch++) {
    const newTurn = leftInTurn === 0
    if (newTurn) leftInTurn = yield* Random.nextIntBetween(1, Humanize.burstNotches)
    leftInTurn -= 1
    pauses.push(notch === 0 ? 0 : yield* Humanize.draw(newTurn ? Humanize.burstGap : Humanize.notchGap))
  }
  return pauses
})

/**
 * Scrolls with the mouse wheel, as trusted input through the Input domain:
 * the pointer moves over the element `over` names, scrolled into view
 * first, as for `click`, or over the viewport's center, and the wheel turns
 * there, one wheel event a notch, `notch` pixels each, along `x` and then
 * `y`. The page reads each event at the pointer's place, one notch in its
 * legacy `wheelDelta`. Without Humanize, the notches come at once, and the
 * last is cut short, so that the page scrolls `x` and `y`. With it, the
 * pointer travels as for a click, to the viewport's center without `over`,
 * as to a target a third of its shorter side across, and the wheel turns
 * whole notches, the nearest number to the distance, at least one, in turns
 * of the finger through both axes' notches, as `notchPauses` says, so that
 * the wheel pauses as it goes from one axis to the other. A scroll over an
 * element scrolls nothing back while any part of the element is in view,
 * within the viewport and each box and frame that clips it; should the
 * wheel have left none of it in view, it is brought back into view, as for
 * a click, unless it has gone with its document, been taken out of the
 * document, or renders no box. Where it cannot be told whether any of the
 * element is in view, as when the page draws no frame within half a second
 * once the wheel has stopped or does not answer within a second, nothing is
 * brought back. An element drawn turned is measured by the upright box
 * around it, which can reach into view where the element does not. The
 * world reads it, as `ScrollWatch.shown` says, on the node it holds from the
 * aim, as `aimScroll` says, within `shownTimeout`; a node it could not hold,
 * or a read that cannot be made, as with a document the page has left
 * since, brings nothing back either.
 *
 * A device's notches within a turn of the wheel keep to the box the first
 * took, so that a box at its end stops the scroll. Each of these notches is
 * a scroll of its own, which the browser gives to whatever box is first
 * under the pointer then. So `world`, the driver's world in the page's main
 * frame, watches where the boxes it can see have scrolled to, and after each
 * notch, once a frame of the page's has its scroll, which moved, as
 * `ScrollWatch.goesOn` says: the wheel keeps to the box the first notch
 * moved, and stops at that box's end, without the notch that would go past
 * it, or when another box moves. One notch can so reach another box before
 * the wheel stops: one the page put under the pointer, or the box around one
 * whose end the world cannot see, as in a closed shadow root. Over an
 * element that may hold a document the world cannot read, as a frame of
 * another site, the notches asked go to that document while it takes them,
 * and past its end to the box around it, which the wheel then keeps to as
 * the scroll's box, where no notch had chosen one, to that box's end or the
 * notches asked. Where no box moves, the wheel turns as asked, for a page
 * that scrolls on it itself. A read that cannot be made, a watch lost with
 * its document, as when the page goes to another document, and a page that
 * draws no frame within half a second, as a hidden one, or none after a
 * notch the world heard, end the scroll, its other axis included; when the
 * read is the first, one notch turns before it ends.
 * Fails with `EvaluationError` should the world's code fail.
 *
 * The browser answers a wheel event before its scroll reaches the page; the
 * read after each notch waits, in the world, which sends the page no event,
 * for the first frame in which a box moved or that began after the page had
 * the notch's wheel event, so that what is read next is where the scroll
 * ended, but for a last notch left unjudged, as below, whose move can still
 * be to come when the scroll returns. Measured on Chrome 156, a read right
 * after the last notch's answer found the scroll ended 0 times in 20; the
 * page's next frame, though, can have begun before the page had the notch,
 * and then still shows the boxes where they were. Where no box moves, as
 * over a page already at its end, each notch so waits one frame longer than
 * a read of the next frame alone: 10 notches took 500 to 518 ms, against 349
 * to 351 ms that way, on Linux at 60 frames a second; a notch that moves a
 * box takes no longer. A notch with no move and no wheel event heard by its
 * first frame, as when a page's own listener keeps the wheel's event from
 * the world's, is not judged: the wheel turns on, and its move, should it
 * show, is judged by the next read, as `ScrollWatch.goesOn` says. Where a
 * notch's event comes after its first frame, a box the notch took to its end
 * so lets one notch more go past it, to the box around it, and each such
 * read in a row one more; the wheel never turns more notches than asked, so
 * at worst the scroll goes as asked, without the stop at the box's end. Over
 * an element that may hold a document the world cannot read, where the world
 * hears none of the notches and sees nothing move, the wheel so turns on,
 * where a read of the next frame alone would stop at the first notch that
 * moves a box outside it. Its commands wait as long as the page takes, but
 * for the read of whether its element is in view, as `shownTimeout` says,
 * and its caller bounds them, as it bounds a click and typing. Fails as
 * `click` does for `over`, and with `InputStuck` as it does. `dispatching`
 * runs once, just before the first notch goes to the page, as `click`'s runs
 * before its press. No script runs in the page's own world, with the one
 * exception the world's making has: its check reads a single global of a
 * random name, changing nothing, and can land in the page's own world only
 * if the page goes to another site at that moment. Over an element, the
 * browser also holds a reference to it in the page's own world, as
 * `aimScroll` says, which runs nothing there, until it handles the release
 * the scroll sends as it ends.
 */
export const scroll = Effect.fn("Input.scroll")(
  function*(
    hand: Hand,
    world: IsolatedWorld.IsolatedWorld,
    options: ScrollOptions,
    dispatching: Effect.Effect<void> = Effect.void
  ) {
    const { page } = hand
    const { over } = options
    yield* unstuck(page)
    if (over === undefined) {
      yield* scrollAimed(hand, world, options, undefined, dispatching)
      return
    }
    // The references to the element, let go of however the scroll ends, as soon as one can have been asked for.
    const objectGroup = `_${randomBytes(8).toString("hex")}`
    yield* Effect.gen(function*() {
      yield* scrollAimed(hand, world, options, yield* aimScroll(hand, world, over, objectGroup), dispatching)
    }).pipe(Effect.scoped, Effect.ensuring(releaseAimed(page, objectGroup)))
  }
)

/**
 * Where a scroll with no element turns the wheel: at the viewport's center,
 * with Humanize or without, as the contract says, so that the wheel's events
 * go to the same point either way, as on a page of two panes, where a point
 * off center could be over the other pane. Which boxes they scroll, each way,
 * is as the contract says. With Humanize the pointer travels there as to a
 * target a third of the viewport's shorter side across. The viewport is read
 * once.
 */
const overViewport = Effect.fn("Input.overViewport")(function*(page: Page.Page) {
  const viewport = yield* viewportOf(page)
  const destination: Destination = {
    point: yield* pointInViewport(viewport, 0),
    width: Math.min(viewport.width, viewport.height) / 3,
    pixel: viewport.pixel
  }
  return destination
})

/** The rest of `scroll`, once it has aimed at its element, should it have one, as `aimScroll` says. */
const scrollAimed = Effect.fn("Input.scrollAimed")(
  function*(
    hand: Hand,
    world: IsolatedWorld.IsolatedWorld,
    options: ScrollOptions,
    aimed: Effect.Success<ReturnType<typeof aimScroll>> | undefined,
    dispatching: Effect.Effect<void>
  ) {
    const { page, humanize } = hand
    // Where the wheel turns: over the element, as `moveOnto` moves there, or over the viewport.
    let point: Point
    if (aimed === undefined) {
      const destination = yield* overViewport(page)
      yield* moveTo(hand, destination)
      point = destination.point
    } else {
      point = yield* moveOnto(hand, aimed.aim)
    }
    // The pointer where it scrolls, the first notch is what goes to the page.
    let dispatched = false
    const first = Effect.suspend(() => {
      if (dispatched) return Effect.void
      dispatched = true
      return dispatching
    })
    const turn = (axis: "x" | "y", delta: number) =>
      Effect.andThen(
        first,
        unlessStuck(page, (sendOptions) =>
          page.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            ...point,
            deltaX: axis === "x" ? delta : 0,
            deltaY: axis === "y" ? delta : 0
          }, sendOptions), untilHandled)
      )
    const read = (expression: string) =>
      world.evaluate(expression, untilHandled).pipe(Effect.map(Option.flatMap(decodeAnswer)), unreadAsNone)
    const notches = {
      x: notchesOf(options.x, options.notch, humanize),
      y: notchesOf(options.y, options.notch, humanize)
    }
    // One schedule of pauses through the notches of both axes, taken a notch at a time as each is sent, so that the
    // wheel pauses as it goes from one axis to the other, and its turns keep their length when an axis ends early;
    // none without Humanize.
    const pauses = humanize ? yield* notchPauses(notches.x.length + notches.y.length) : []
    let sent = 0
    const turnAfterPause = Effect.fn("Input.turnAfterPause")(function*(axis: "x" | "y", delta: number) {
      const pause = pauses[sent] ?? 0
      if (pause > 0) yield* sleepUntil((yield* nowMs) + pause)
      sent += 1
      yield* turn(axis, delta)
    })
    // The wheel's turns, which end the scroll early wherever a read says so.
    yield* Effect.gen(function*() {
      for (const axis of ["x", "y"] as const) {
        const axisNotches = notches[axis]
        if (axisNotches.length === 0) continue
        const key = `_${randomBytes(8).toString("hex")}`
        if (Option.isNone(yield* read(ScrollWatch.watch(key, point)))) {
          // Unwatched, the box it scrolls is unknown, and a second could go on to another: one notch, and no more.
          yield* turnAfterPause(axis, axisNotches[0] ?? 0)
          return
        }
        for (const [index, delta] of axisNotches.entries()) {
          yield* turnAfterPause(axis, delta)
          const answer = yield* read(ScrollWatch.goesOn(key, point, axis, index === axisNotches.length - 1))
          // A page that draws no frame in time, or none after the notch, a watch lost with its document, or a read
          // that cannot be made ends the scroll, its other axis included.
          if (Option.isNone(answer) || answer.value === "unseen" || answer.value === "lost") return
          if (answer.value === "stop") break
        }
      }
    })
    // A scroll over an element scrolls nothing back while any part of the element is in view; one the wheel left none
    // of in view is brought back as for a click: the very node it aimed at, by its reference, not another the
    // selector matches now. A node of a document the page has left, one taken out of its document, and one with no
    // box are left.
    if (aimed?.objectId !== undefined && (yield* leftOutOfView(world, aimed.shownNode))) {
      yield* page.send("DOM.scrollIntoViewIfNeeded", { objectId: aimed.objectId }, untilHandled).pipe(
        Effect.catchIf(
          (error) => error._tag === "CdpProtocolError" && nodeGoneMessages.has(error.message),
          () => Effect.void
        )
      )
    }
  }
)
