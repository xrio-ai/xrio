// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The code a scroll runs in the driver's isolated world in the page's main
 * frame, which shares the page's DOM, runs nothing in the page's own world
 * but the one check of its making, as `IsolatedWorld` says, and cannot be
 * reached by the page, to watch where the wheel's notches go.
 *
 * A device's notches within a turn of the wheel keep to the box the first
 * took, so that a box at its end stops the scroll. Each notch the Input
 * domain sends is a scroll of its own, which the browser gives to whatever
 * box is first under the pointer then. So the world watches which boxes
 * move: the box the first notch moved is the scroll's box, and the wheel
 * keeps to it.
 *
 * Each read of the wheel is an expression, for `IsolatedWorld.evaluate`,
 * whose value is one of `Answer`. Once the wheel has stopped, `shown` reads
 * whether the element the scroll aimed at is still in view.
 */

/** A point in the page's viewport, in CSS pixels. */
export interface Point {
  readonly x: number
  readonly y: number
}

/**
 * What the read after a notch answers: `go`, the next notch may turn;
 * `stop`, the scroll's box is at its end or another box moved, so the axis
 * ends; `unseen`, the page drew no frame within half a second, as a hidden
 * one, or none after the notch the world heard, so where the notch went
 * cannot be seen; `lost`, the world no longer holds the watch, as one made
 * again in a new document.
 * Either of the last two ends the scroll.
 */
export type Answer = "go" | "stop" | "unseen" | "lost"

/**
 * How long a watch waits for its next read before it ends itself and its
 * listeners, as one a failed notch left does. A read that comes later, as
 * after a notch the page took that long to answer, finds it gone, whether
 * or not its timer has run yet.
 */
const idleMs = 30_000

/**
 * The functions both reads share.
 *
 * Every property of the page's nodes is read through the getters and
 * methods of the world's own prototypes, which the page cannot reach, never
 * through the node itself: a form names its fields as its own properties,
 * so that a field named `scrollHeight` or `ownerDocument` would stand in for
 * the form's.
 *
 * `scrollBoxes` gives every box the world can see that can scroll, with
 * where it has scrolled to: each element whose content runs past its box,
 * in the page's document, in the documents of the frames the world can
 * read, those whose document the page can read, `iframe`, `frame` and
 * `object` elements of HTML's namespace, and in open shadow roots;
 * and each of those documents' viewports, which it reads through its
 * window, `scrollY` and `scrollX`, since a page in quirks mode can scroll
 * its viewport with no scrolling element. Only a window it met is a
 * viewport. What it cannot see, as a frame of another origin, one sandboxed
 * without `allow-same-origin`, an `embed`'s document, whose DOM gives no
 * document but an SVG one, or a closed shadow root, it leaves out.
 *
 * `relevant` tells whether a box is one the wheel at `x`, `y` can scroll,
 * the element at the point being `hit`, `hitAt`'s: the page's viewport, or
 * a box of the page's document that holds the element at the point, across
 * open shadow roots and slots; or any box of a frame that is the element at
 * the point, whose own points the world does not map. A wheel scrolls only
 * the element under the pointer or a box it is laid out in, which holds it,
 * so a box elsewhere, as a carousel that moves on its own, or one behind the
 * element, does not count. A box inside the frame at the pointer that
 * scrolls itself can so stop the wheel early.
 *
 * `listen` has the world hear each `scroll` event the browser fires in the
 * documents and open shadow roots it has met, the latter on their own as
 * the event does not leave a shadow root, in a listener of its own, which
 * the page's script does not see, so that a box that moved counts even if
 * the page put it back where it was before the frame was drawn. Each read
 * listens on those it met since. It listens on each document itself, not
 * its window, so that a frame gone to another origin since, whose window the
 * world may no longer use, leaves the document it listened on to end the
 * listener on. A page's own listener that comes first and stops the event
 * can keep it from the world, which the reads allow for where they can. A
 * page whose own script puts a box back, keeps its `scroll` events from
 * other listeners, or scrolls or restyles a box as a notch comes can steer
 * the watch all the same, as the contract says: the world sees only what
 * the page shows it.
 *
 * `listen` also has the world hear each trusted `wheel` event on the
 * windows of those documents, the first place on the event's path, and note
 * the time the browser made it and the time it came, so that a read can
 * tell a frame that began after the page had its notch. A page's own
 * listener on its window that comes first and keeps the event from the
 * others hides the notch from the world, as `goesOn` allows for. The
 * listener is passive, as the
 * `scroll` one is, so it never holds a scroll back, and the page's script
 * sees neither: the page's own listeners hear the same events as before,
 * and nothing new is readable by the page. The browser hands each notch's
 * wheel event to the page's main thread for it, as it does for a page's own
 * listener, which a page with none of its own could at most time.
 */
const shared = (point: Point) =>
  `const { x, y } = ${JSON.stringify(point)}
  const getter = (type, name) => {
    const found = Object.getOwnPropertyDescriptor(type.prototype, name).get
    return (object) => found.call(object)
  }
  const method = (type, name) => {
    const found = type.prototype[name]
    return (object, ...rest) => found.call(object, ...rest)
  }
  const scrollTop = getter(Element, "scrollTop")
  const scrollLeft = getter(Element, "scrollLeft")
  const scrollHeight = getter(Element, "scrollHeight")
  const scrollWidth = getter(Element, "scrollWidth")
  const clientHeight = getter(Element, "clientHeight")
  const clientWidth = getter(Element, "clientWidth")
  const localName = getter(Element, "localName")
  const namespaceURI = getter(Element, "namespaceURI")
  const shadowRoot = getter(Element, "shadowRoot")
  const assignedSlot = getter(Element, "assignedSlot")
  const parentNode = getter(Node, "parentNode")
  const nodeType = getter(Node, "nodeType")
  const ownerDocument = getter(Node, "ownerDocument")
  const host = getter(ShadowRoot, "host")
  const iframeDocument = getter(HTMLIFrameElement, "contentDocument")
  const frameDocument = getter(HTMLFrameElement, "contentDocument")
  const objectDocument = getter(HTMLObjectElement, "contentDocument")
  const objectWindow = getter(HTMLObjectElement, "contentWindow")
  const scrollingElement = getter(Document, "scrollingElement")
  const defaultView = getter(Document, "defaultView")
  const documentQuery = method(Document, "querySelectorAll")
  const fragmentQuery = method(DocumentFragment, "querySelectorAll")
  const documentHit = method(Document, "elementFromPoint")
  const shadowHit = method(ShadowRoot, "elementFromPoint")
  // The document of a frame of HTML's namespace, as another's of the same name has no such getter; or null.
  const contentOf = (element) => {
    if (namespaceURI(element) !== "http://www.w3.org/1999/xhtml") return null
    const name = localName(element)
    return name === "iframe"
      ? iframeDocument(element)
      : name === "frame"
      ? frameDocument(element)
      : name === "object"
      ? objectDocument(element)
      : null
  }
  // A viewport is its window, each one the read meets kept here, so that nothing else passes for one; any other
  // box is its element.
  const viewports = new Set([window])
  const roots = new Set()
  const offsets = (box) => viewports.has(box) ? [box.scrollY, box.scrollX] : [scrollTop(box), scrollLeft(box)]
  // Each sample meets the viewports and shadow roots afresh, so that a frame gone to another origin since an earlier
  // sample of the same read leaves no window the world may no longer use.
  const scrollBoxes = () => {
    viewports.clear()
    viewports.add(window)
    roots.clear()
    const boxes = [window]
    const visit = (root) => {
      const whole = nodeType(root) === 9
      const viewport = whole ? scrollingElement(root) : null
      for (const element of whole ? documentQuery(root, "*") : fragmentQuery(root, "*")) {
        if (
          element !== viewport &&
          (scrollHeight(element) > clientHeight(element) || scrollWidth(element) > clientWidth(element))
        ) boxes.push(element)
        const inside = shadowRoot(element)
        if (inside !== null) {
          roots.add(inside)
          visit(inside)
        }
        const content = contentOf(element)
        if (content !== null) {
          const view = defaultView(content)
          viewports.add(view)
          boxes.push(view)
          visit(content)
        }
      }
    }
    visit(document)
    // A viewport with the document it shows, which a frame's window keeps across its documents.
    return [...new Set(boxes)].map((box) => [box, ...offsets(box), viewports.has(box) ? box.document : null])
  }
  // Whether the element at the point is a frame the world can read, inside which it cannot tell the boxes under
  // the point from the others.
  const overFrame = (hit) => hit !== null && contentOf(hit) !== null
  // Whether the element at the point may hold a document the world cannot read, into which the wheel's events go,
  // where the world does not hear them: a frame of another site, or sandboxed; an \`object\` that holds one, unlike
  // one that shows an image itself; and an \`embed\`, of which the DOM does not say whether it holds one.
  const deafAt = (hit) => {
    if (hit === null || namespaceURI(hit) !== "http://www.w3.org/1999/xhtml" || contentOf(hit) !== null) return false
    const name = localName(hit)
    if (name === "object") return objectWindow(hit) !== null
    return name === "iframe" || name === "frame" || name === "fencedframe" || name === "embed"
  }
  // The element at the point in the page's document, into its open shadow roots; a frame there is the element.
  const hitAt = () => {
    let element = documentHit(document, x, y)
    while (element !== null && shadowRoot(element) !== null) {
      const inner = shadowHit(shadowRoot(element), x, y)
      if (inner === null || inner === element) break
      element = inner
    }
    return element
  }
  // Whether \`node\` is \`box\` or in it, across shadow roots and slots.
  const holds = (box, node) => {
    for (let current = node; current !== null;) {
      if (current === box) return true
      const slot = nodeType(current) === 1 ? assignedSlot(current) : null
      current = slot ?? parentNode(current)
      if (current !== null && nodeType(current) === 11) current = host(current)
    }
    return false
  }
  // The element of the page's document that \`node\`, a node of a frame's document, is in.
  const inPage = (node) => {
    let current = node
    while (current !== null && ownerDocument(current) !== document) {
      current = defaultView(ownerDocument(current)).frameElement
    }
    return current
  }
  // Whether \`box\` can take the wheel when the element at the point is \`hit\`.
  const relevant = (box, hit) => {
    if (box === window) return true
    // A box of a frame's document, or its viewport, stands for the frame's element in the page's document.
    const standing = inPage(viewports.has(box) ? box.frameElement : box)
    return standing !== null && hit !== null && holds(standing, hit)
  }
  // The boxes of \`entries\` that hold the element at the point now, which a notch the page then moves it from
  // still scrolls.
  const holding = (entries, hit) => entries.filter(([box]) => relevant(box, hit)).map(([box]) => box)
  // Where a box stands along the axis, and how far it can scroll that way, both read from one element: an
  // element's from itself, and a viewport's from its document's scrolling element, whose offsets are its
  // viewport's. A viewport with no scrolling element, as in quirks mode when its root and its body both scroll,
  // has no range the DOM gives: undefined.
  const extentOf = (box, vertical) => {
    const own = viewports.has(box) ? scrollingElement(box.document) : box
    if (own === null) return undefined
    return vertical
      ? [scrollTop(own), scrollHeight(own) - clientHeight(own)]
      : [scrollLeft(own), scrollWidth(own) - clientWidth(own)]
  }
  // Has \`kept.scrolled\` gather each box the browser fires \`scroll\` at, a viewport as its window, in the
  // documents of the viewports and in the shadow roots met so far that it does not yet listen in; and has
  // \`kept.notched\` gather each trusted wheel event the viewports' windows hear, first on the event's path, with
  // the time the browser made it and the time it came. A frame keeps its window across its documents, but a new
  // document's window holds none of the old one's listeners, so each window is listened on again once it shows
  // another document.
  const listen = (kept) => {
    if (kept.heard === undefined) {
      kept.heard = (event) => {
        if (!event.isTrusted || event.target === null) return
        kept.scrolled.add(nodeType(event.target) === 9 ? defaultView(event.target) : event.target)
      }
      kept.notched = []
      kept.wheeled = (event) => {
        if (!event.isTrusted) return
        // An event's \`timeStamp\` is on the clock of the window it is fired at, a frame's own, which began when the
        // frame's document did: it is moved onto this world's clock, the main frame's, by the two time origins.
        let made = event.timeStamp
        try {
          made += event.currentTarget.performance.timeOrigin - performance.timeOrigin
        } catch {
          // Should the window's time origin not be readable, the time stays on its own clock, which began later than
          // the main frame's, so the notch's event can be taken as an earlier notch's and the notch left unjudged.
        }
        kept.notched.push([made, performance.now()])
      }
      kept.scrollListened = new Set()
      kept.wheelListened = new Map()
      kept.stop = () => {
        for (const each of kept.scrollListened) {
          try {
            each.removeEventListener("scroll", kept.heard, { capture: true })
          } catch {
            // Gone with a document the world can no longer use, and its listener with it.
          }
        }
        for (const each of kept.wheelListened.keys()) {
          try {
            each.removeEventListener("wheel", kept.wheeled, { capture: true })
          } catch {
            // A window gone to another origin, whose listener went with the document it showed.
          }
        }
      }
    }
    for (const each of [...[...viewports].map((view) => view.document), ...roots]) {
      if (kept.scrollListened.has(each)) continue
      kept.scrollListened.add(each)
      each.addEventListener("scroll", kept.heard, { capture: true, passive: true })
    }
    for (const each of viewports) {
      if (kept.wheelListened.get(each) === each.document) continue
      kept.wheelListened.set(each, each.document)
      each.addEventListener("wheel", kept.wheeled, { capture: true, passive: true })
    }
  }
  // The world's watches, by key: a watch the driver left, as one whose notch failed, ends with the next.
  const watches = (globalThis.scrollWatches ??= new Map())
  const forget = (name) => {
    const kept = watches.get(name)
    if (kept === undefined) return
    watches.delete(name)
    clearTimeout(kept.idle)
    kept.stop()
  }
  // Ends the watch \`name\` should no read come for it within ${idleMs / 1_000} seconds, as when a notch failed.
  // The wheel events heard so far are each of a notch sent before this read ended, as is any heard later that the
  // browser made before then.
  const expire = (kept, name) => {
    clearTimeout(kept.idle)
    kept.readAt = performance.now()
    kept.notched = []
    kept.idle = setTimeout(() => forget(name), ${idleMs})
  }`

/**
 * The read before an axis's notches: where each box the world can see has
 * scrolled to, kept as the world's watch `key`, with a listener for their
 * `scroll` events. It ends any other watch the world holds, as one the
 * driver left when a notch failed, and its listener. Its value is `go`.
 */
export const watch = (key: string, point: Point) =>
  `(() => {
  ${shared(point)}
  const watched = scrollBoxes()
  const hit = hitAt()
  const kept = {
    watched,
    holding: holding(watched, hit),
    overFrame: overFrame(hit),
    deaf: deafAt(hit),
    box: undefined,
    first: true,
    scrolled: new Set()
  }
  listen(kept)
  for (const name of [...watches.keys()]) forget(name)
  watches.set(${JSON.stringify(key)}, kept)
  expire(kept, ${JSON.stringify(key)})
  return "go"
})()`

/**
 * The read after each notch along `axis`, once a frame of the page's has
 * the notch's scroll. The browser answers a wheel event before its scroll
 * reaches the page, and the page's next frame may have begun before the
 * page had the notch, its callbacks running after the notch's wheel event
 * with the boxes still where they were. So the read takes the first frame
 * in which a box `relevant` counts has moved, the notch's own evidence
 * whenever the frame began, or that began after the page had the notch's
 * wheel event, as the world heard it in a listener of its own, wherever the
 * point is. The notch's event is the first trusted one the browser made
 * after the last read, or the watch, ended, since the driver sends a notch
 * only then: one made before is an earlier notch's that came late, along
 * this axis or the last. A notch with no move and no wheel event heard by
 * its first frame is not judged, as where a page's own listener on its
 * window comes first and keeps the event from the world's, or the element
 * at the point is a frame the world cannot read inside one it can: the read
 * answers `go`, unless one of the ends below that needs no notch holds, and
 * the watch keeps what it knew before the notch, where the boxes were, the
 * scroll's box and whether a first notch has been judged. Only its clock
 * moves on, so that the notch's event, should it come late, is no later
 * notch's, and where it listens, so that a window the read met without the
 * world's listener, as a frame's new document, is heard. Its move, should it
 * show, is judged by the next read against where the boxes were. So no box
 * is called stopped before the page had the notch. What it costs: where a
 * notch's event comes after its first frame, its move is judged one read
 * late, so a box the notch took to its end lets one notch more go past it,
 * to the box around it, and each such read in a row one more. The wheel
 * never turns more notches than its caller asked, so at worst the scroll
 * goes as asked, without the stop at the box's end. Where an element that
 * may hold a document the world cannot read, as a frame of another site or
 * an `embed`, was at the point at the last read and is there now, the
 * notch's wheel event went into that document, where the world does not
 * hear it, so the read takes the frame that came, which can have begun
 * before the page had the notch: there a box can be called stopped a notch
 * early.
 *
 * Only boxes `relevant` counts: one that has scrolled along the scroll's
 * axis, the only one a notch moves, since the last read, or one that has
 * come since and scrolled from 0, as one the page put under the pointer and
 * the notch scrolled; or one the browser fired `scroll` at, whichever way
 * it moved, as one the page put back. A box counts when it held the
 * element at the point at the last read, before the notch, or holds it now,
 * so that a page that moves that element, or swaps what is under the
 * pointer, as the frame comes cannot hide the box that moved.
 *
 * - The box the first notch moved is the scroll's box, as the box a device's
 *   first notch takes is the one its later notches keep to. The wheel turns
 *   while that box, and only that box, moved with the notch and has room
 *   left: room counted from its extent the way it moved, its offsets
 *   running from 0 up, or, for a box seen below 0, from 0 down, a viewport's
 *   through its document's scrolling element. At its end, past it, or less
 *   than a pixel short of it, the wheel stops, without the notch that would
 *   go past. A viewport with no scrolling element, whose range the DOM does
 *   not give, stops it at the notch that moved it. It stops too when another box moved, and when
 *   a box that held the element at the point has gone, as one the page
 *   replaced, or a frame's viewport there now shows another document, as
 *   after a refresh, whose offsets are not the old one's.
 * - When the first notch moved no box, as for a page that scrolls on the
 *   wheel itself, or a box the world cannot see, the wheel turns while none
 *   moves and the boxes that hold the element at the point stay the same,
 *   and stops once one moves or they change: a box the page put back and
 *   kept the event of from the world, then put another under the pointer,
 *   leaves where the notch went unknown. Over a frame the world can read,
 *   whose boxes all count, so that one coming under the pointer changes
 *   nothing it can see, it stops after that first notch.
 * - The half second, on the page's own clock from the read's start, bounds
 *   all of the read's frames together. When it is up, the read answers
 *   `unseen` and calls no box stopped: the page drew no frame within it, as
 *   a hidden one, or the world heard the notch and no frame came after it in
 *   time, as when a long task of the page's held its frames, and with them
 *   the notch's scroll.
 *
 * Each read starts the watch again from where the boxes are. It forgets the
 * watch, and its listener, when it ends the axis, and when `last`, the
 * axis's last notch, has come. A world that no longer holds the watch, as
 * one made again in a new document, answers `lost`.
 */
export const goesOn = (key: string, point: Point, axis: "x" | "y", last: boolean) =>
  `(async () => {
  ${shared(point)}
  const name = ${JSON.stringify(key)}
  const vertical = ${String(axis === "y")}
  // Half a second for all of the read's frames together, on the page's clock: a frame, with the time it began, or
  // false once that is up, though its timer has not run yet, as when the frame's callbacks run after it, a page's
  // own among them, which may have moved a box for a notch it had only then.
  const started = performance.now()
  let timer
  const bound = new Promise((done) => { timer = setTimeout(() => done(false), 500) })
  const frame = () =>
    Promise.race([new Promise((done) => requestAnimationFrame((began) => done(began))), bound]).then((began) =>
      began !== false && performance.now() - started <= 500 ? began : false
    )
  let began = await frame()
  const kept = watches.get(name)
  if (kept === undefined) {
    clearTimeout(timer)
    return "lost"
  }
  // Its time passed before this read, though its timer, which runs only when the page lets it, has not: on the
  // page's own clock, which the system's clock being set does not move.
  if (performance.now() - kept.readAt >= ${idleMs}) {
    clearTimeout(timer)
    forget(name)
    return "lost"
  }
  const known = new Map(kept.watched.map(([box, top, left, shows]) => [box, [top, left, shows]]))
  const held = new Set(kept.holding)
  // The element at the point and where each box is, read once a frame has come; the viewports whose frames have
  // gone to another document since, where a notch went is unknown; and the boxes that count as moved.
  const readFrame = () => {
    const hit = hitAt()
    const now = scrollBoxes()
    const replaced = new Set(
      now.filter(([box, , , shows]) => known.has(box) && known.get(box)[2] !== shows).map(([box]) => box)
    )
    const moved = now.filter(([box, top, left]) => {
      const [wasTop, wasLeft] = replaced.has(box) ? [0, 0] : known.get(box) ?? [0, 0]
      const along = vertical ? top !== wasTop : left !== wasLeft
      // Fired at, whichever way it now stands: the page may have put it back, or put one offset back and moved
      // the other.
      return (along || kept.scrolled.has(box)) && (held.has(box) || relevant(box, hit))
    }).map(([box]) => box)
    return { hit, now, replaced, moved }
  }
  // When the page had the notch's wheel event: the first the browser made after the last read ended, since the
  // driver sends a notch only then; one made before is a notch's before it, which came late. Both times are on this
  // world's clock, the main frame's, onto which the listener moves an event's time.
  const heardAt = () => kept.notched.find(([made]) => made > kept.readAt)?.[1]
  let reading
  // Whether the read leaves the notch unjudged: no move, and no wheel event heard, by its first frame.
  let unjudged = false
  for (;;) {
    if (began === false) {
      clearTimeout(timer)
      // No frame within the half second, as on a hidden page, or a notch the world heard with no frame after it in
      // time, never judged by one that began before it.
      forget(name)
      return "unseen"
    }
    reading = readFrame()
    // The frame holds the notch's scroll once a box has moved with it, or once the frame began after the page had
    // the notch's wheel event: a frame that began before has the boxes as they were, though its callbacks run after
    // it. A notch the world heard is waited out wherever the point is. With no move and no event, where an element
    // that may hold a document the world cannot read was at the point at the last read and is there now, the notch
    // went into it, where the world does not hear it, and the frame that came is all it has; anywhere else the notch
    // is left unjudged, its move, should it show later, judged by the next read.
    if (reading.moved.length > 0) break
    const had = heardAt()
    if (had === undefined) {
      unjudged = !(kept.deaf && deafAt(reading.hit))
      break
    }
    if (began > had) break
    began = await frame()
  }
  clearTimeout(timer)
  const { hit, now, replaced, moved } = reading
  const box = kept.first && moved.length === 1 ? moved[0] : kept.box
  let going = unjudged || (box === undefined ? moved.length === 0 : moved.length === 1 && moved[0] === box)
  // A box that held the element at the point and has gone, as one the page replaced, leaves where its notch went
  // unknown: the wheel stops.
  const present = new Set(now.map(([each]) => each).filter((each) => !replaced.has(each)))
  if (kept.holding.some((each) => !present.has(each))) going = false
  const holdingNow = holding(now, hit)
  const framed = overFrame(hit)
  if (box === undefined) {
    // Nothing moved yet, and other boxes hold the element at the point than did; or a frame the world can read
    // was or is there, inside which the boxes under the point cannot be told from the others.
    const same = holdingNow.length === held.size && holdingNow.every((each) => held.has(each))
    if (!same || kept.overFrame || framed) going = false
  }
  if (going && box !== undefined && !unjudged) {
    const [wasTop, wasLeft] = known.get(box) ?? [0, 0]
    const was = vertical ? wasTop : wasLeft
    const [nowTop, nowLeft] = offsets(box)
    const toward = Math.sign((vertical ? nowTop : nowLeft) - was)
    const extent = extentOf(box, vertical)
    if (extent === undefined) {
      // Where it ends cannot be read: the notch that moved it is its last.
      going = false
    } else {
      const [at, most] = extent
      const end = toward > 0 ? (was < 0 || at <= 0 ? 0 : most) : (at < 0 || was < 0 ? -most : 0)
      // At the end, past it, or less than a pixel short of it.
      if (toward !== 0 && (toward > 0 ? at >= end - 1 : at <= end + 1)) going = false
    }
  }
  if (!going || ${String(last)}) {
    forget(name)
    return going ? "go" : "stop"
  }
  // An unjudged notch changes nothing the watch knows, where the boxes were, the scroll's box and whether a first
  // notch has been judged, but its clock, so that its wheel event, should it come late, is no later notch's, and
  // where it listens, so that a window the read met without its listener, as a frame's new document, is heard.
  if (unjudged) {
    listen(kept)
    expire(kept, name)
    return "go"
  }
  kept.watched = now
  kept.holding = holdingNow
  kept.overFrame = framed
  kept.deaf = deafAt(hit)
  listen(kept)
  kept.box = box
  kept.first = false
  kept.scrolled = new Set()
  expire(kept, name)
  return "go"
})()`

/**
 * What the read of a scroll's element answers once the wheel has stopped:
 * `some`, part of the element is in view; `none`, none of it is; `unseen`,
 * the page drew no frame within half a second, as a hidden one, so that what
 * it shows cannot be seen.
 */
export type Shown = "some" | "none" | "unseen"

/**
 * The read, once the wheel has stopped, of whether any part of the element a
 * scroll aimed at is in view: a function, for `IsolatedWorld.callOn` on the
 * very node the scroll aimed at, whose value is one of `Shown`. The browser's
 * own intersection observer, the world's, which the page cannot reach,
 * measures at the page's next frame the part of the element's box within the
 * viewport and within each box and frame that clips it, a box the wheel has
 * scrolled included. Some of it is in view when that part has an area: an
 * element that only touches the viewport's edge, or a box's, shows nothing.
 * The observer measures the element by the upright box around it as drawn,
 * so a turned element can count as in view where only that box reaches.
 * The observer notes the element once and is let go of.
 */
export const shown = `function () {
  const target = this
  return new Promise((done) => {
    let timer
    const observer = new IntersectionObserver((entries) => {
      const { width, height } = entries[entries.length - 1].intersectionRect
      finish(width > 0 && height > 0 ? "some" : "none")
    })
    const finish = (answer) => {
      clearTimeout(timer)
      observer.disconnect()
      done(answer)
    }
    timer = setTimeout(() => finish("unseen"), 500)
    observer.observe(target)
  })
}`
