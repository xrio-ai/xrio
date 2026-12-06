// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { createContext, runInContext } from "node:vm"
import * as ScrollWatch from "../src/ScrollWatch.ts"

/** A box of the fake page: where it has scrolled to, how far its content runs, and the node it is in. */
interface Box {
  localName: string
  nodeType: number
  parentNode: object | null
  ownerDocument: FakeDocument
  scrollTop: number
  scrollLeft: number
  scrollHeight: number
  clientHeight: number
  scrollWidth: number
  clientWidth: number
  namespaceURI?: string
  contentDocument?: FakeDocument
  contentWindow?: object
  shadowRoot?: FakeRoot
}

/** An open shadow root of the fake page, with the boxes in it, which hears its own `scroll` events. */
interface FakeRoot extends Listening {
  nodeType: number
  host: Box
  boxes: Array<Box>
}

const html = "http://www.w3.org/1999/xhtml"

/** What the world hears a `scroll` event as. */
interface Heard {
  readonly isTrusted: boolean
  readonly target: object | null
  /** When the browser made it, for a wheel event. */
  readonly timeStamp?: number
}

/** The fake page's window, through which its viewport scrolls. */
interface FakeWindow extends Listening {
  document: FakeDocument | null
  frameElement: object | null
  scrollY: number
  scrollX: number
}

/** What hears `scroll` and `wheel` events, each in a set of its own: a fake document or shadow root. */
interface Listening {
  listeners: Set<(event: Heard) => void>
  wheelListeners: Set<(event: Heard) => void>
  addEventListener: (type: string, listener: (event: Heard) => void) => void
  removeEventListener: (type: string, listener: (event: Heard) => void) => void
}

const makeListening = (): Listening => {
  const listeners = new Set<(event: Heard) => void>()
  const wheelListeners = new Set<(event: Heard) => void>()
  const of = (type: string) => type === "wheel" ? wheelListeners : listeners
  return {
    listeners,
    wheelListeners,
    addEventListener: (type, listener) => of(type).add(listener),
    removeEventListener: (type, listener) => of(type).delete(listener)
  }
}

interface FakeDocument extends Listening {
  nodeType: number
  parentNode: null
  scrollingElement: Box | null
  documentElement: Box | null
  defaultView: FakeWindow
  boxes: Array<object>
  hit: Box | null
}

/**
 * The page's nodes as the world reads them, through its prototypes' getters
 * and methods: a node's own properties, or those of the record `real` keeps
 * for it, as for a form whose fields' names stand in for its own.
 */
const real = new WeakMap<object, object>()
/** The fake documents, by themselves, for the methods of the world's `Document`. */
const documents = new WeakMap<object, FakeDocument>()
/** The boxes of each fake shadow root, for the methods of the world's `DocumentFragment`. */
const fragments = new WeakMap<object, ReadonlyArray<Box>>()

/**
 * A type of the world, as the watch uses one, for its prototype alone: with
 * a getter on it for each of `names`, and the methods `methods`.
 */
const type = (names: ReadonlyArray<string>, methods: Record<string, (node: object) => unknown> = {}) => {
  const prototype = {}
  for (const name of names) {
    Object.defineProperty(prototype, name, {
      get(this: object) {
        const value: unknown = Reflect.get(real.get(this) ?? this, name)
        return value === undefined ? null : value
      }
    })
  }
  for (const [name, run] of Object.entries(methods)) {
    Object.defineProperty(prototype, name, {
      value(this: object) {
        return run(this)
      }
    })
  }
  return { prototype }
}

/** A frame's type, whose getter of its document refuses an element of another namespace, as a browser's does. */
function frameType() {
  const prototype = {}
  Object.defineProperty(prototype, "contentDocument", {
    get(this: object) {
      const fields = real.get(this) ?? this
      if (Reflect.get(fields, "namespaceURI") !== html) throw new TypeError("Illegal invocation")
      const value: unknown = Reflect.get(fields, "contentDocument")
      return value ?? null
    }
  })
  Object.defineProperty(prototype, "contentWindow", {
    get(this: object) {
      const value: unknown = Reflect.get(real.get(this) ?? this, "contentWindow")
      return value ?? null
    }
  })
  return { prototype }
}

const boxesOf = (node: object) => {
  const page = documents.get(node)
  return page === undefined ? [] : page.boxes.filter((each) => each !== page.scrollingElement)
}
const types = {
  Node: type(["parentNode", "nodeType", "ownerDocument"]),
  Element: type([
    "scrollTop",
    "scrollLeft",
    "scrollHeight",
    "scrollWidth",
    "clientHeight",
    "clientWidth",
    "localName",
    "namespaceURI",
    "shadowRoot",
    "assignedSlot"
  ]),
  ShadowRoot: type(["host"], { elementFromPoint: () => null }),
  HTMLIFrameElement: frameType(),
  HTMLFrameElement: frameType(),
  HTMLObjectElement: frameType(),
  // Every box but the viewport, as the document's elements; and the element at the point.
  Document: type(["scrollingElement", "documentElement", "defaultView"], {
    querySelectorAll: boxesOf,
    elementFromPoint: (node) => documents.get(node)?.hit ?? null
  }),
  DocumentFragment: type([], { querySelectorAll: (node) => fragments.get(node) ?? [] })
}

const makeWindow = (): FakeWindow => ({
  ...makeListening(),
  document: null,
  frameElement: null,
  scrollY: 0,
  scrollX: 0
})

/** What a window of another origin does when the world reads or uses what it may not. */
const refuse = () => {
  throw new Error("SecurityError")
}

/** An open shadow root on `host`, holding `boxes`. */
const attachRoot = (host: Box, boxes: Array<Box>) => {
  const root: FakeRoot = { ...makeListening(), nodeType: 11, host, boxes }
  fragments.set(root, boxes)
  host.shadowRoot = root
  return root
}

/** Fires `scroll` at `target`, as the browser does when it scrolls, to a document's or a root's listeners. */
const fire = (at: Listening, target: object, isTrusted = true) => {
  for (const listener of at.listeners) listener({ isTrusted, target })
}

/**
 * Fires a notch's `wheel` event, which the browser made at `made`, at the
 * listeners of `at`, a window, as when the page has the notch.
 */
const wheel = (at: Listening, made: number, isTrusted = true) => {
  for (const listener of at.wheelListeners) listener({ isTrusted, target: at, timeStamp: made })
}

/**
 * A fake page: its viewport, with 1,000 pixels to scroll, holding `outer`,
 * 400 to scroll, holding `inner`, 600, holding the element at the point;
 * and `aside`, a box with 500 to scroll that does not hold it.
 */
const makePage = () => {
  const page: FakeDocument = {
    ...makeListening(),
    nodeType: 9,
    parentNode: null,
    scrollingElement: null,
    documentElement: null,
    defaultView: makeWindow(),
    boxes: [],
    hit: null
  }
  const box = (localName: string, parent: Box | FakeDocument, height: number): Box => ({
    localName,
    nodeType: 1,
    parentNode: parent,
    ownerDocument: page,
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: height,
    clientHeight: 100,
    scrollWidth: 100,
    clientWidth: 100
  })
  const viewport = box("html", page, 1_100)
  const outer = box("div", viewport, 500)
  const inner = box("div", outer, 700)
  const target = box("p", inner, 100)
  const aside = box("div", viewport, 600)
  page.scrollingElement = viewport
  page.documentElement = viewport
  page.defaultView.document = page
  documents.set(page, page)
  page.boxes = [viewport, outer, inner, target, aside]
  page.hit = target
  return { page, view: page.defaultView, viewport, outer, inner, target, aside }
}

/**
 * A frame of HTML's namespace, `localName`, in `viewport`, at the point, that
 * holds a document the world can read: its viewport, with nothing to scroll,
 * holding `inside`, a box with 120 pixels to scroll.
 */
const addFrame = (page: FakeDocument, viewport: Box, localName: string) => {
  const frameView = makeWindow()
  const framed: FakeDocument = {
    ...makeListening(),
    nodeType: 9,
    parentNode: null,
    scrollingElement: null,
    documentElement: null,
    defaultView: frameView,
    boxes: [],
    hit: null
  }
  const frameRoot: Box = { ...viewport, ownerDocument: framed, parentNode: framed, scrollHeight: 100 }
  const inside: Box = { ...viewport, ownerDocument: framed, parentNode: frameRoot, scrollHeight: 220 }
  framed.scrollingElement = frameRoot
  framed.documentElement = frameRoot
  framed.boxes = [frameRoot, inside]
  frameView.document = framed
  documents.set(framed, framed)
  const element: Box = {
    ...viewport,
    localName,
    namespaceURI: html,
    parentNode: viewport,
    scrollHeight: 100,
    contentDocument: framed
  }
  frameView.frameElement = element
  page.boxes.push(element)
  page.hit = element
  return { element, framed, inside }
}

/**
 * Runs the world's code on `page`, with frames drawn as `frames` says: at
 * once, after `onFrame` changes the page as the frame does, or never, so
 * that the half-second timer comes first. Its value. Each frame began a
 * millisecond after the clock's time as it is asked for, once
 * `drawn.beforeFrame` has run, as a page that draws late, and before
 * `onFrame` runs; `drawn` counts them, or, with its `on` cleared, stops
 * them. A half second is up after 30 frames, or as soon as frames stop, and
 * no frame comes after it; `drawn.beforeBound` runs just before it is up,
 * as a navigation the page commits then, or a long task that holds its
 * timer. With `notches` at `heard`, the page has each run's notch before
 * the run begins, its wheel event fired at `page`'s window, made half a
 * millisecond after the clock's time and heard on it; at `unheard`, a case
 * fires them itself. Its `idle` runs the world's other timers that are
 * still set, as when their time has come, and its `clock` is the time the
 * world reads, from 0: `now`, the page's own clock, and `wall`, the
 * system's, which can be set either way.
 */
const makeWorld = (
  page: FakeDocument,
  frames: "drawn" | "none",
  onFrame: () => void = () => undefined,
  notches: "heard" | "unheard" = "heard"
) => {
  const timers = new Map<number, () => void>()
  const halfSeconds = new Map<number, { readonly callback: () => void; frames: number }>()
  const drawn = { count: 0, on: true, beforeFrame: unchanged, beforeBound: unchanged }
  let next = 0
  const clock = { now: 0, wall: 0 }
  const context = createContext({
    Date: { now: () => clock.wall },
    performance: { now: () => clock.now },
    ...types,
    document: page,
    window: page.defaultView,
    requestAnimationFrame: (callback: (began: number) => void) => {
      if (frames !== "drawn") return
      // A page that stops drawing: its half second comes, and no frame.
      if (!drawn.on) {
        for (const [id, timer] of halfSeconds) {
          halfSeconds.delete(id)
          drawn.beforeBound()
          timer.callback()
        }
        return
      }
      // A half second is up after 30 frames of 60 a second, and comes before the frame that would have followed.
      for (const [id, timer] of halfSeconds) {
        timer.frames -= 1
        if (timer.frames > 0) continue
        halfSeconds.delete(id)
        drawn.beforeBound()
        timer.callback()
        return
      }
      drawn.beforeFrame()
      const began = clock.now + 1
      drawn.count += 1
      onFrame()
      callback(began)
    },
    setTimeout: (callback: () => void, ms: number) => {
      if (ms === 500 && frames === "none") {
        callback()
        return 0
      }
      next += 1
      if (ms === 500) halfSeconds.set(next, { callback, frames: 30 })
      else timers.set(next, callback)
      return next
    },
    clearTimeout: (id: number) => {
      timers.delete(id)
      halfSeconds.delete(id)
    }
  })
  const run = (expression: string) =>
    Effect.promise(() => {
      // Made after the last read ended, and heard before the next frame began.
      if (notches === "heard") wheel(page.defaultView, clock.now + 0.5)
      return Promise.resolve(runInContext(expression, context) as unknown)
    })
  const idle = () => {
    const due = [...timers.values()]
    timers.clear()
    for (const callback of due) callback()
  }
  return Object.assign(run, { idle, clock, drawn })
}

const point = { x: 50, y: 50 }

/** A frame that changes nothing on the page. */
const unchanged = () => {}

describe("ScrollWatch", () => {
  it.effect("keeps to the box the first notch moved, and stops at its end without a notch past it", () =>
    Effect.gen(function*() {
      const { page, inner } = makePage()
      const run = makeWorld(page, "drawn")
      assert.strictEqual(yield* run(ScrollWatch.watch("k", point)), "go")
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      inner.scrollTop = 480
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // 600 is its end: less than a pixel is left, so no notch goes on to the box around it.
      inner.scrollTop = 599.5
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("stops when a box other than the first notch's moves, as the box around it", () =>
    Effect.gen(function*() {
      const { page, inner, outer } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      outer.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("leaves out a box that does not hold the element at the point, and moves along the other axis", () =>
    Effect.gen(function*() {
      const { page, inner, outer, aside } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      inner.scrollTop = 120
      aside.scrollTop = 1
      outer.scrollLeft = 1
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
    }))

  it.effect("turns on while the first notches move nothing, and stops once something moves", () =>
    Effect.gen(function*() {
      const { page, view } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The viewport, which a page in quirks mode may scroll with no scrolling element, read through its window.
      view.scrollY = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("counts a box that came after the watch and scrolled from 0, as one the page put under the pointer", () =>
    Effect.gen(function*() {
      const { page, viewport } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      const put: Box = { ...viewport, localName: "div", parentNode: viewport, scrollTop: 120, scrollHeight: 700 }
      page.boxes.push(put)
      page.hit = { ...put, localName: "p", parentNode: put, scrollTop: 0, scrollHeight: 100 }
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("reads the element at the point once the frame has come, not before it", () =>
    Effect.gen(function*() {
      const { page, inner, aside } = makePage()
      const target = page.hit
      // An overlay, in the aside, is at the point until the frame takes it away.
      page.hit = { ...aside, localName: "p", parentNode: aside }
      const run = makeWorld(page, "drawn", () => {
        page.hit = target
      })
      yield* run(ScrollWatch.watch("k", point))
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The first notch's box was seen, so the second notch, which moves it again, goes on: read before the
      // frame, the overlay's place would have hidden the first, and the second would seem to move another box.
      inner.scrollTop = 240
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
    }))

  it.effect("counts the element at the point as it was before the notch too, so that boxes swapping in front stop it", () =>
    Effect.gen(function*() {
      const { page, inner, aside } = makePage()
      const target = page.hit
      const overlay: Box = { ...aside, localName: "p", parentNode: aside }
      // Each frame swaps which of the two is in front, at the point.
      const run = makeWorld(page, "drawn", () => {
        page.hit = page.hit === target ? overlay : target
      })
      yield* run(ScrollWatch.watch("k", point))
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The next notch went to the aside, in front when it came: another box moved.
      aside.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("counts the boxes that held the element before the notch, though the page moves it into another", () =>
    Effect.gen(function*() {
      const { page, inner, aside } = makePage()
      const target = page.hit
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      // The first notch scrolls the inner box, and the page moves the element at the point into the aside.
      inner.scrollTop = 120
      if (target !== null) target.parentNode = aside
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The next notch scrolls the aside, which held the element at that read, and the page passes the element
      // on again, to a third box: another box moved, though it no longer holds the element.
      const third: Box = { ...aside, scrollTop: 0 }
      page.boxes.push(third)
      aside.scrollTop = 120
      if (target !== null) target.parentNode = third
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("stops when a box that held the element has gone, as one the page swaps for another at its end", () =>
    Effect.gen(function*() {
      const { page, inner } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      // The first notch takes the inner box to its end, and the page swaps it for another, scrolled to 0.
      inner.scrollTop = 600
      const swapped: Box = { ...inner, scrollTop: 0 }
      page.boxes.splice(page.boxes.indexOf(inner), 1, swapped)
      if (page.hit !== null) page.hit.parentNode = swapped
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("takes no box for a viewport but a window it met, as a form with a field named document is not", () =>
    Effect.gen(function*() {
      const { page, inner, aside } = makePage()
      // A form names its fields as its own properties: this one has a field named "document".
      const form: Box & { readonly document: object } = { ...aside, localName: "form", document: {} }
      page.boxes.push(form)
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      inner.scrollTop = 120
      form.scrollTop = 1
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
    }))

  it.effect("reads a node through the world's own getters, as a form with fields named for them does not change", () =>
    Effect.gen(function*() {
      const { page, viewport, target } = makePage()
      // The form that holds the element at the point, 600 pixels to scroll, as the world's getters read it; as
      // its own properties, its fields, named for what the watch reads.
      const field = {}
      const form = {
        scrollTop: field,
        scrollHeight: field,
        clientHeight: field,
        ownerDocument: field,
        parentNode: field,
        nodeType: field,
        localName: field
      }
      const fields: Box = { ...viewport, localName: "form", parentNode: viewport, scrollHeight: 700 }
      real.set(form, fields)
      page.boxes.push(form)
      target.parentNode = form
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      fields.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // At its end, as its getters tell, though its fields tell nothing.
      fields.scrollTop = 600
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("stops at its box's end, or past it, as for a box whose content grew shorter", () =>
    Effect.gen(function*() {
      const { page, inner } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      inner.scrollTop = 500
      inner.scrollHeight = 550
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("counts a box the browser fired scroll at that stands where it stood, as one the page put back", () =>
    Effect.gen(function*() {
      const { page, inner, outer } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      inner.scrollTop = 120
      // A page's own event, which the browser did not fire, counts for nothing.
      fire(page, outer, false)
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The next notch scrolls the box around, which the page puts back before the frame: the browser fired at it.
      inner.scrollTop = 240
      fire(page, outer)
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
      // The listener goes with the watch.
      assert.strictEqual(page.listeners.size, 0)
    }))

  it.effect("counts a box the browser fired scroll at that the page put back along the axis and moved along the other", () =>
    Effect.gen(function*() {
      const { page, inner, outer } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The next notch scrolls the box around down, which the page puts back, and moves sideways a pixel.
      inner.scrollTop = 240
      outer.scrollLeft = 1
      fire(page, outer)
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("stops when nothing has moved yet and other boxes hold the element at the point, as the page swapped them", () =>
    Effect.gen(function*() {
      const { page, aside } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      // The first notch's box put itself back, and its event was kept from the world; then the page put another
      // box in front, at the point.
      page.hit = { ...aside, localName: "p", parentNode: aside, scrollHeight: 100 }
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("listens in an open shadow root a read meets after the watch began, until the watch ends", () =>
    Effect.gen(function*() {
      const { page, inner, aside } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      inner.scrollTop = 120
      const root = attachRoot(aside, [{ ...aside, parentNode: aside, scrollTop: 0 }])
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(root.listeners.size, 1)
      // For wheel events, on the window alone, the first on an event's path, and not in the shadow root.
      assert.strictEqual(root.wheelListeners.size, 0)
      assert.strictEqual(page.wheelListeners.size, 0)
      assert.strictEqual(page.defaultView.wheelListeners.size, 1)
      inner.scrollTop = 240
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", true)), "go")
      assert.strictEqual(root.listeners.size, 0)
      assert.strictEqual(page.defaultView.wheelListeners.size, 0)
    }))

  it.effect("reads no document of an element named for a frame of another namespace, as an SVG one", () =>
    Effect.gen(function*() {
      const { page, inner, viewport } = makePage()
      page.boxes.push({
        ...viewport,
        localName: "iframe",
        namespaceURI: "http://www.w3.org/2000/svg",
        parentNode: viewport
      })
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
    }))

  it.effect("watches the document of an object element, as a frame, and keeps to a box in it to its end", () =>
    Effect.gen(function*() {
      const { page, viewport } = makePage()
      const { inside } = addFrame(page, viewport, "object")
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      // 120 pixels, the box's end: no notch goes on to the object's page.
      inside.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("stops after a first notch that moves nothing over a frame it can read, whose boxes all count", () =>
    Effect.gen(function*() {
      const { page, viewport } = makePage()
      const { framed } = addFrame(page, viewport, "iframe")
      // A second box in the frame, which the page may put in front of the first and keep the events of.
      framed.boxes.push({ ...viewport, ownerDocument: framed, parentNode: framed.documentElement, scrollHeight: 220 })
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("ends its listener in a frame beside the scroll that has gone to another origin since", () =>
    Effect.gen(function*() {
      const { page, viewport, inner, target } = makePage()
      const { element, framed } = addFrame(page, viewport, "iframe")
      // The frame is beside the scroll, not under the pointer.
      page.hit = target
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      assert.strictEqual(framed.listeners.size, 1)
      assert.strictEqual(framed.defaultView.wheelListeners.size, 1)
      // The frame goes to another origin: its document can no longer be read, nor its window used.
      delete element.contentDocument
      const view = framed.defaultView
      Object.defineProperty(view, "document", { get: refuse })
      Object.assign(view, { addEventListener: refuse, removeEventListener: refuse })
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", true)), "go")
      assert.strictEqual(framed.listeners.size, 0)
    }))

  it.effect("stops when the frame's viewport at the point shows another document, as after a refresh", () =>
    Effect.gen(function*() {
      const { page, viewport } = makePage()
      const { element, framed } = addFrame(page, viewport, "iframe")
      // The frame's own page has 600 pixels to scroll, which its viewport, read through its window, takes, and no
      // box of its own.
      const view = framed.defaultView
      if (framed.scrollingElement !== null) framed.scrollingElement.scrollHeight = 700
      framed.boxes = framed.boxes.filter((each) => each === framed.scrollingElement)
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      view.scrollY = 120
      if (framed.scrollingElement !== null) framed.scrollingElement.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      view.scrollY = 240
      if (framed.scrollingElement !== null) framed.scrollingElement.scrollTop = 240
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The frame refreshes to a document of its own, as tall, and the next notch scrolls that to 120: the same
      // window, whose offset seems to have moved up.
      const next: FakeDocument = { ...framed, ...makeListening(), boxes: [] }
      const nextRoot: Box = { ...viewport, ownerDocument: next, parentNode: next, scrollHeight: 700 }
      next.scrollingElement = nextRoot
      next.documentElement = nextRoot
      next.boxes = [nextRoot]
      documents.set(next, next)
      view.document = next
      element.contentDocument = next
      view.scrollY = 120
      nextRoot.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("ends a watch the driver left, and its listener, when the next begins", () =>
    Effect.gen(function*() {
      const { page } = makePage()
      const run = makeWorld(page, "drawn")
      // A scroll whose notch failed leaves its watch.
      yield* run(ScrollWatch.watch("left", point))
      yield* run(ScrollWatch.watch("k", point))
      assert.strictEqual(page.listeners.size, 1)
      assert.strictEqual(yield* run(ScrollWatch.goesOn("left", point, "y", false)), "lost")
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", true)), "go")
      assert.strictEqual(page.listeners.size, 0)
    }))

  it.effect("ends a watch no read has come for within its time, and its listener, as one a failed notch left", () =>
    Effect.gen(function*() {
      const { page } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(page.listeners.size, 1)
      run.idle()
      assert.strictEqual(page.listeners.size, 0)
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "lost")
    }))

  it.effect("ends a watch whose first notch failed, with no read, once its time has come", () =>
    Effect.gen(function*() {
      const { page } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      assert.strictEqual(page.listeners.size, 1)
      run.idle()
      assert.strictEqual(page.listeners.size, 0)
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "lost")
    }))

  it.effect("finds a watch gone at a read its time has passed before, though its timer has not run", () =>
    Effect.gen(function*() {
      const { page, inner } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      inner.scrollTop = 120
      run.clock.now = 30_001
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "lost")
      assert.strictEqual(page.listeners.size, 0)
    }))

  it.effect("stops a viewport with no scrolling element, as in quirks mode, after the notch that moved it", () =>
    Effect.gen(function*() {
      const { page, view, viewport } = makePage()
      // Its root and its body both scroll, so the DOM gives no scrolling element, and no range for its viewport,
      // though the root's own lengths give it 1,000 pixels of room, as any estimate from them would count.
      page.scrollingElement = null
      page.hit = viewport
      viewport.namespaceURI = "http://www.w3.org/1999/xhtml"
      assert.strictEqual(viewport.scrollHeight - viewport.clientHeight, 1_000)
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      view.scrollY = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("measures a watch's time on the page's own clock, whichever way the system's is set", () =>
    Effect.gen(function*() {
      const { page, inner } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      // The system's clock set a minute on: 100 milliseconds have passed, and the wheel goes on.
      run.clock.now = 100
      run.clock.wall = 60_100
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // Set two minutes back: 30 seconds have passed since that read, and the watch has gone.
      run.clock.now = 30_101
      run.clock.wall = -59_900
      inner.scrollTop = 240
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "lost")
    }))

  it.effect("answers unseen when the page draws no frame within half a second, and forgets the watch", () =>
    Effect.gen(function*() {
      const { page, inner } = makePage()
      const run = makeWorld(page, "none")
      yield* run(ScrollWatch.watch("k", point))
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "unseen")
      // Forgotten, in the same world.
      assert.isFalse(yield* run(`globalThis.scrollWatches.has("k")`))
    }))

  it.effect("calls a box stopped only by a frame that began after the page had the notch, not one that began before", () =>
    Effect.gen(function*() {
      const { page, view, inner } = makePage()
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      yield* run(ScrollWatch.watch("k", point))
      wheel(view, 0.5)
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The second notch's wheel event comes during a frame that began before it, whose callbacks run after it with
      // the box as it was; the frame after has the notch's scroll.
      let frame = 0
      onFrame = () => {
        frame += 1
        if (frame === 1) {
          run.clock.now = 10
          wheel(view, 9)
        } else {
          inner.scrollTop = 240
        }
      }
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(frame, 2)
    }))

  it.effect("stops when a frame that began after the page had the notch shows the box where it was", () =>
    Effect.gen(function*() {
      const { page, inner } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The page had the second notch before the frame began, and the box did not move, as for a page that took
      // the wheel for itself: one frame, and no more.
      const before = run.drawn.count
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
      assert.strictEqual(run.drawn.count - before, 1)
    }))

  it.effect("takes a move as its notch's at once, and that notch's late wheel event as no later notch's", () =>
    Effect.gen(function*() {
      const { page, view, inner } = makePage()
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      yield* run(ScrollWatch.watch("k", point))
      wheel(view, 0.5)
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The second notch's scroll is drawn before the page has its wheel event, made at 1.5: the move is enough, in
      // one frame. The read ends at 2.
      run.clock.now = 2
      inner.scrollTop = 240
      const before = run.drawn.count
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(run.drawn.count - before, 1)
      // That event comes at 3, after the read; the third notch's frame begins after it, at 4, and before the third's
      // own, which the browser made at 19 and the page has at 20; the frame after has its scroll.
      run.clock.now = 3
      wheel(view, 1.5)
      let frame = 0
      onFrame = () => {
        frame += 1
        if (frame === 1) {
          run.clock.now = 20
          wheel(view, 19)
        } else {
          inner.scrollTop = 360
        }
      }
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(frame, 2)
    }))

  it.effect("takes the last notch's late wheel event along one axis as no notch's along the next", () =>
    Effect.gen(function*() {
      const { page, view, inner } = makePage()
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      // The one notch to the right moves the box, drawn before the page has its wheel event, made at 0.5.
      inner.scrollWidth = 1_000
      yield* run(ScrollWatch.watch("x", point))
      inner.scrollLeft = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("x", point, "x", true)), "go")
      // The watch down begins at 2; that event comes at 3, before the first notch down, whose frame begins at 4 and
      // shows the box where it was, and whose own event the page has at 20; the frame after has its scroll.
      run.clock.now = 2
      yield* run(ScrollWatch.watch("y", point))
      run.clock.now = 3
      wheel(view, 0.5)
      let frame = 0
      onFrame = () => {
        frame += 1
        if (frame === 1) {
          run.clock.now = 20
          wheel(view, 19)
        } else {
          inner.scrollTop = 120
        }
      }
      assert.strictEqual(yield* run(ScrollWatch.goesOn("y", point, "y", false)), "go")
      assert.strictEqual(frame, 2)
    }))

  it.effect("counts no untrusted wheel event as the page having the notch", () =>
    Effect.gen(function*() {
      const { page, view, inner } = makePage()
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      yield* run(ScrollWatch.watch("k", point))
      wheel(view, 0.5)
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The page's own script dispatches a wheel event before the notch's comes.
      wheel(view, 0.5, false)
      let frame = 0
      onFrame = () => {
        frame += 1
        if (frame === 1) {
          run.clock.now = 10
          wheel(view, 9)
        } else {
          inner.scrollTop = 240
        }
      }
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(frame, 2)
    }))

  it.effect("waits for the notch over an object that shows an image itself, whose wheel events it hears", () =>
    Effect.gen(function*() {
      const { page, view, viewport } = makePage()
      // An object element with no document of its own and no window: the wheel's events target it, in the page.
      page.hit = { ...viewport, localName: "object", namespaceURI: html, parentNode: viewport, scrollHeight: 100 }
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      yield* run(ScrollWatch.watch("k", point))
      // The page scrolls, its viewport read through its window and its range through its scrolling element.
      const scrollPage = (to: number) => {
        view.scrollY = to
        viewport.scrollTop = to
      }
      wheel(view, 0.5)
      scrollPage(120)
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      let frame = 0
      onFrame = () => {
        frame += 1
        if (frame === 1) {
          run.clock.now = 10
          wheel(view, 9)
        } else {
          scrollPage(240)
        }
      }
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(frame, 2)
    }))

  it.effect("judges a notch it hears no event of, though frames come, by the frame after its first", () =>
    Effect.gen(function*() {
      const { page, view, inner } = makePage()
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      yield* run(ScrollWatch.watch("k", point))
      wheel(view, 0.5)
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // No wheel event for the second notch, frame after frame, 16 ms apart, and the box where it was: the page had
      // the notch where the world cannot hear, and its second frame judges it.
      onFrame = () => {
        run.clock.now += 16
      }
      const before = run.drawn.count
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
      assert.strictEqual(run.drawn.count - before, 2)
      assert.isFalse(yield* run(`globalThis.scrollWatches.has("k")`))
      assert.strictEqual(view.wheelListeners.size, 0)
    }))

  it.effect("waits for a frame after a wheel event that comes in the second frame", () =>
    Effect.gen(function*() {
      const { page, view, inner } = makePage()
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      yield* run(ScrollWatch.watch("k", point))
      wheel(view, 0.5)
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The second notch's event comes during its second frame, which began before it; the third has its scroll.
      let frame = 0
      onFrame = () => {
        frame += 1
        run.clock.now += 16
        if (frame === 2) wheel(view, run.clock.now - 1)
        if (frame === 3) inner.scrollTop = 240
      }
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(frame, 3)
    }))

  it.effect("judges a notch the world hears by a frame after it, though the notch before went unheard", () =>
    Effect.gen(function*() {
      // A page whose own listener keeps the first notch's wheel event from every other and lets the next through,
      // which scrolls a box. It draws a frame every 16 ms.
      const { page, view, inner } = makePage()
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      onFrame = () => {
        run.clock.now += 16
      }
      yield* run(ScrollWatch.watch("k", point))
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The second notch's event comes during its first frame, which began before it; the next frame has its scroll,
      // the first move, which stops the wheel as it stops it over a page that scrolled on the wheel itself.
      let frame = 0
      onFrame = () => {
        frame += 1
        run.clock.now += 16
        if (frame === 1) wheel(view, run.clock.now - 1)
        else inner.scrollTop = 120
      }
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
      assert.strictEqual(frame, 2)
    }))

  it.effect("turns on where it hears no notch and nothing moves, each notch taking one frame more", () =>
    Effect.gen(function*() {
      // A page whose own listener keeps the wheel's events from every other: no box moves, and none is heard. It
      // draws a frame every 16 ms.
      const { page } = makePage()
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      onFrame = () => {
        run.clock.now += 16
      }
      yield* run(ScrollWatch.watch("k", point))
      // Each notch's second frame finds nothing moved, and the wheel turns on.
      const before = run.drawn.count
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", true)), "go")
      assert.strictEqual(run.drawn.count - before, 6)
    }))

  it.effect("ends the axis over a frame it can read whose notch it does not hear, as a frame of another site in it takes", () =>
    Effect.gen(function*() {
      const { page, viewport } = makePage()
      addFrame(page, viewport, "iframe")
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      onFrame = () => {
        run.clock.now += 16
      }
      // The notch goes into a frame of another site inside the frame at the point, which scrolls where the world
      // cannot see: nothing it sees moves, and it hears no wheel event. The second frame judges the notch as over a
      // frame it can read, whose boxes all count: the axis ends, and not the scroll.
      yield* run(ScrollWatch.watch("k", point))
      const before = run.drawn.count
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "x", false)), "stop")
      assert.strictEqual(run.drawn.count - before, 2)
    }))

  it.effect("answers unseen for a notch the page has only after half a second, never judged by a frame before it", () =>
    Effect.gen(function*() {
      const { page, view, inner } = makePage()
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      yield* run(ScrollWatch.watch("k", point))
      wheel(view, 0.5)
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // A long task of the page's holds its frames and the second notch's event: the event comes 510 ms into the
      // read, and its handler moves the box before the next frame's callback, which is not taken.
      let frame = 0
      onFrame = () => {
        frame += 1
        if (frame === 2) {
          run.clock.now = 510
          wheel(view, 505)
          inner.scrollTop = 240
        }
      }
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "unseen")
      assert.strictEqual(frame, 2)
    }))

  it.effect("answers unseen when frames stop well before half a second and it hears no notch", () =>
    Effect.gen(function*() {
      const { page, view, inner } = makePage()
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      yield* run(ScrollWatch.watch("k", point))
      wheel(view, 0.5)
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // One frame, 16 ms into the read, and then a long task: no frame within the last 100 ms of the half second.
      onFrame = () => {
        run.clock.now += 16
        run.drawn.on = false
      }
      run.drawn.beforeBound = () => {
        run.clock.now = 500
      }
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "unseen")
    }))

  it.effect("answers unseen when the read at the half second comes late after a recent frame, as a long task delays it", () =>
    Effect.gen(function*() {
      // The page's last frame begins at 449 ms, and a long task holds the half second's timer until 650 ms, while
      // the notch's scroll is still to come, or after the page's own listener had the notch and moved the box.
      for (const moves of [false, true]) {
        const { page, view, inner } = makePage()
        let onFrame = unchanged
        const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
        yield* run(ScrollWatch.watch("k", point))
        wheel(view, 0.5)
        inner.scrollTop = 120
        assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
        run.drawn.beforeFrame = () => {
          run.clock.now = 448
        }
        onFrame = () => {
          run.drawn.on = false
        }
        run.drawn.beforeBound = () => {
          run.clock.now = 650
          if (moves) inner.scrollTop = 240
        }
        assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "unseen", String(moves))
      }
    }))

  it.effect("judges a notch it does not hear by the page read afresh at the half second, a frame gone to another origin since", () =>
    Effect.gen(function*() {
      const { page, viewport, view, inner, target } = makePage()
      const { element, framed } = addFrame(page, viewport, "iframe")
      // The frame is beside the scroll, not under the pointer.
      page.hit = target
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      yield* run(ScrollWatch.watch("k", point))
      wheel(view, 0.5)
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // No event for the second notch, whose one frame, a slow page's, begins at 449 ms, the last before the half
      // second; after it, and before the half second is up, the frame goes to another origin, whose document
      // cannot be read nor its window used.
      run.drawn.beforeFrame = () => {
        run.clock.now = 448
      }
      onFrame = () => {
        run.drawn.on = false
      }
      const frameView = framed.defaultView
      run.drawn.beforeBound = () => {
        run.clock.now = 500
        delete element.contentDocument
        Object.defineProperty(frameView, "document", { get: refuse })
        Object.defineProperty(frameView, "frameElement", { get: refuse })
        Object.assign(frameView, { addEventListener: refuse, removeEventListener: refuse })
      }
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("answers unseen when no frame comes after the notch it heard, within half a second", () =>
    Effect.gen(function*() {
      const { page, view, inner } = makePage()
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      yield* run(ScrollWatch.watch("k", point))
      wheel(view, 0.5)
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The page has the second notch during a frame that began before it, then draws no more.
      onFrame = () => {
        run.clock.now = 10
        wheel(view, 9)
        run.drawn.on = false
      }
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "unseen")
      assert.isFalse(yield* run(`globalThis.scrollWatches.has("k")`))
    }))

  it.effect("reads a frame gone to another origin between two frames of one read as gone, and listens where it can", () =>
    Effect.gen(function*() {
      const { page, viewport, view, inner, target } = makePage()
      const { element, framed } = addFrame(page, viewport, "iframe")
      // The frame is beside the scroll, not under the pointer.
      page.hit = target
      let onFrame = unchanged
      const run = makeWorld(page, "drawn", () => onFrame(), "unheard")
      yield* run(ScrollWatch.watch("k", point))
      wheel(view, 0.5)
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The second notch's first frame began before the page had it; before the next, the frame goes to another
      // origin, whose document cannot be read nor its window used, and the box moves.
      const frameView = framed.defaultView
      let frame = 0
      onFrame = () => {
        frame += 1
        if (frame === 1) {
          run.clock.now = 10
          wheel(view, 9)
        } else {
          delete element.contentDocument
          Object.defineProperty(frameView, "document", { get: refuse })
          Object.assign(frameView, { addEventListener: refuse, removeEventListener: refuse })
          inner.scrollTop = 240
        }
      }
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(frame, 2)
    }))

  it.effect("listens again on a frame's window once it shows another document, whose window holds no listener", () =>
    Effect.gen(function*() {
      const { page, viewport, inner, target } = makePage()
      const { element, framed } = addFrame(page, viewport, "iframe")
      page.hit = target
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      const frameView = framed.defaultView
      assert.strictEqual(frameView.wheelListeners.size, 1)
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      // The frame goes to a document of its own site: the same window object, with none of the old listeners.
      const next: FakeDocument = { ...framed, ...makeListening(), boxes: [] }
      const nextRoot: Box = { ...viewport, ownerDocument: next, parentNode: next, scrollHeight: 100 }
      next.scrollingElement = nextRoot
      next.documentElement = nextRoot
      next.boxes = [nextRoot]
      documents.set(next, next)
      frameView.document = next
      element.contentDocument = next
      frameView.wheelListeners.clear()
      inner.scrollTop = 240
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(frameView.wheelListeners.size, 1)
    }))

  it.effect("reads the frame that came over a frame it cannot read, where it hears no wheel event", () =>
    Effect.gen(function*() {
      const { page, viewport, view } = makePage()
      const { element } = addFrame(page, viewport, "iframe")
      // A frame of another site: its document cannot be read, and the notches go into it.
      delete element.contentDocument
      element.contentWindow = {}
      const run = makeWorld(page, "drawn", unchanged, "unheard")
      yield* run(ScrollWatch.watch("k", point))
      // The frame's own box takes the notches, which the world cannot see: one frame each, and the wheel turns on.
      const before = run.drawn.count
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "go")
      assert.strictEqual(run.drawn.count - before, 2)
      // At the frame's end, a notch reaches the page, and the wheel stops.
      view.scrollY = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "stop")
    }))

  it.effect("forgets the watch at the axis's last notch", () =>
    Effect.gen(function*() {
      const { page, inner } = makePage()
      const run = makeWorld(page, "drawn")
      yield* run(ScrollWatch.watch("k", point))
      inner.scrollTop = 120
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", true)), "go")
      assert.isFalse(yield* run(`globalThis.scrollWatches.has("k")`))
      // A read after it, as in a world made again in a new document, finds the watch lost.
      assert.strictEqual(yield* run(ScrollWatch.goesOn("k", point, "y", false)), "lost")
    }))
})

/**
 * Runs `ScrollWatch.shown` on a target in a world of its own whose
 * intersection observer, once it observes, notes the target with
 * `intersection`, the part of its box in view, or notes nothing for none;
 * and whose timer runs at once: its answer, with whether each observer it
 * made was let go of and whether the timer was cleared.
 */
const shownWith = (intersection: { readonly width: number; readonly height: number } | undefined) =>
  Effect.promise(async () => {
    const target = {}
    const observers: Array<{ disconnected: boolean }> = []
    const timers = { pending: new Set<number>(), set: 0, cleared: 0 }
    class IntersectionObserver {
      disconnected = false
      readonly noted: (entries: ReadonlyArray<unknown>) => void
      constructor(noted: (entries: ReadonlyArray<unknown>) => void) {
        this.noted = noted
        observers.push(this)
      }
      observe(observed: unknown) {
        if (observed === target && intersection !== undefined) {
          this.noted([{ intersectionRect: intersection }])
        }
      }
      disconnect() {
        this.disconnected = true
      }
    }
    const context = createContext({
      IntersectionObserver,
      // A timer whose time has come by the time the observer has observed, as on a page that draws no frame, unless
      // it was cleared by then.
      setTimeout: (run: () => void) => {
        const id = ++timers.set
        timers.pending.add(id)
        queueMicrotask(() => {
          if (timers.pending.delete(id)) run()
        })
        return id
      },
      clearTimeout: (id: number) => {
        if (timers.pending.delete(id)) timers.cleared += 1
      }
    })
    const read: (node: object) => Promise<unknown> = runInContext(
      `(node) => (${ScrollWatch.shown}).call(node)`,
      context
    )
    const answer = await read(target)
    return { answer, disconnected: observers.map(({ disconnected }) => disconnected), cleared: timers.cleared }
  })

describe("ScrollWatch.shown", () => {
  it.effect("answers some for a part in view with an area, and none for one with no area, as at an edge", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* shownWith({ width: 300, height: 20 }), {
        answer: "some",
        disconnected: [true],
        cleared: 1
      })
      // Touching the viewport's edge, or a box's: a part with no height, or no width.
      for (const edge of [{ width: 300, height: 0 }, { width: 0, height: 20 }, { width: 0, height: 0 }]) {
        assert.deepStrictEqual(yield* shownWith(edge), { answer: "none", disconnected: [true], cleared: 1 })
      }
    }))

  it.effect("answers unseen when the observer notes nothing within its time, and lets the observer go", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* shownWith(undefined), { answer: "unseen", disconnected: [true], cleared: 0 })
    }))
})
