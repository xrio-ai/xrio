// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { createGzip, gzipSync } from "node:zlib"

const html = (body: string) => `<!DOCTYPE html><html><head><title>Test</title></head><body>${body}</body></html>`

const send = (response: ServerResponse, status: number, body: string, headers: Record<string, string> = {}) => {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers })
  response.end(html(body))
}

// The timezone a script sees, and its offset on 1 January.
const readTimezone = `const readTimezone = () =>
  Intl.DateTimeFormat().resolvedOptions().timeZone + " " + new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset()
`

/**
 * Watches every lookup of a global it can: it tries to put a proxy, which
 * would see a lookup of any name, as the prototype of its global and of each
 * object in its prototype chain, and defines a getter for the name
 * `watchedName` on each that takes one, which sees a lookup of that name.
 * Writes, every 20 milliseconds, which proxies and getters took and what was
 * recorded in `#watched`, and counts its checks.
 */
const watchLookups = `const recorded = []
const chain = []
for (let object = window; object !== null; object = Object.getPrototypeOf(object)) chain.push(object)
const proxied = chain.map((object) => {
  const watcher = new Proxy(Object.create(Object.getPrototypeOf(object)), {
    has(target, key) { recorded.push("has " + String(key)); return Reflect.has(target, key) },
    get(target, key, receiver) { recorded.push("get " + String(key)); return Reflect.get(target, key, receiver) }
  })
  try {
    Object.setPrototypeOf(object, watcher)
    return true
  } catch {
    return false
  }
})
const getters = chain.map((object) => {
  try {
    Object.defineProperty(object, "watchedName", { configurable: true, get() { recorded.push("get watchedName") } })
    return true
  } catch {
    return false
  }
})
setInterval(() => {
  document.getElementById("watched").textContent = JSON.stringify({ chain: chain.length, proxied, getters, recorded })
  document.body.dataset.checks = String(Number(document.body.dataset.checks ?? 0) + 1)
}, 20)
`

/**
 * Reports, as `/report?from=<from>&host=<the document's host>&zone=<timezone>&when=<event>`,
 * the timezone of the document it runs in: every millisecond while it
 * changes, every 10 milliseconds anyway, and on the document's
 * `visibilitychange` and `pagehide` events.
 */
const reportTimezone = (from: string) => `
const report = (when) =>
  navigator.sendBeacon(
    "/report?" + new URLSearchParams({ from: ${JSON.stringify(from)}, host: location.host, zone: readTimezone(), when })
  )
let reported = ""
setInterval(() => {
  if (readTimezone() !== reported) { reported = readTimezone(); report("change") }
}, 1)
setInterval(() => report("beat"), 10)
addEventListener("visibilitychange", () => report("visibilitychange"))
addEventListener("pagehide", () => report("pagehide"))
`

/** A worker's script, which reads its timezone. */
const sendWorker = (response: ServerResponse, script: string) => {
  response.writeHead(200, { "content-type": "text/javascript" })
  response.end(`${readTimezone}${script}`)
}

/**
 * The origin of the page's other site, as `otherSite`: localhost and
 * 127.0.0.1 are two sites, so a frame of the other has a renderer of its own.
 */
const otherSite = `const otherSite = location.hostname === "localhost"
  ? location.origin.replace("localhost", "127.0.0.1")
  : location.origin.replace("127.0.0.1", "localhost")
`

/**
 * The page of `/scopes`. `readScopes()` reads the timezone in the page, in a
 * frame and a pop-up from another site and in each kind of worker.
 * `readSibling(change)` adds two frames of one other site, which share its
 * renderer process, removes the first or sends it to the origin `change`, and
 * reads the second's timezone before and after, and the first's once moved.
 */
const scopes = `${readTimezone}
const fromFrame = (frame) => new Promise((resolve) => addEventListener("message", function answered(event) {
  if (event.source !== frame.contentWindow) return
  removeEventListener("message", answered)
  resolve(event.data)
}))
${otherSite}
// The pop-up's site, a third, gives it a renderer apart from theirs. The browser itself resolves *.localhost.
const popupSite = location.origin.replace(location.hostname, "popup.localhost")
const addFrame = async () => {
  const frame = document.createElement("iframe")
  const read = fromFrame(frame)
  frame.src = otherSite + "/scopes-frame"
  document.body.append(frame)
  return { frame, timezone: await read }
}
window.readScopes = async () => {
  const popup = open(popupSite + "/scopes-popup")
  const popupRead = new Promise((resolve) => addEventListener("message", function answered(event) {
    if (event.source !== popup) return
    removeEventListener("message", answered)
    popup.close()
    resolve(event.data)
  }))
  const dedicatedWorker = new Promise((resolve) => {
    const worker = new Worker("/scopes-dedicated.js")
    worker.onmessage = (event) => resolve(event.data)
  })
  const sharedWorker = new Promise((resolve) => {
    const worker = new SharedWorker("/scopes-shared.js")
    worker.port.onmessage = (event) => resolve(event.data)
    worker.port.start()
  })
  const serviceWorker = navigator.serviceWorker.register("/scopes-service.js").then(async () => {
    const registration = await navigator.serviceWorker.ready
    const channel = new MessageChannel()
    const read = new Promise((resolve) => { channel.port1.onmessage = (event) => resolve(event.data) })
    registration.active.postMessage("read", [channel.port2])
    return read
  })
  const [frame, popupTimezone, dedicated, shared, service] =
    await Promise.all([addFrame(), popupRead, dedicatedWorker, sharedWorker, serviceWorker])
  return {
    page: readTimezone(),
    frame: frame.timezone,
    popup: popupTimezone,
    dedicatedWorker: dedicated,
    sharedWorker: shared,
    serviceWorker: service
  }
}
window.readSibling = async (change) => {
  const first = await addFrame()
  const second = await addFrame()
  let moved = null
  if (change === "remove") {
    first.frame.remove()
  } else {
    const arrived = fromFrame(first.frame)
    first.frame.src = change + "/scopes-frame"
    moved = await arrived
  }
  await new Promise((resolve) => setTimeout(resolve, 500))
  const read = fromFrame(second.frame)
  second.frame.contentWindow.postMessage("read", "*")
  return { before: second.timezone, after: await read, moved }
}
`

/**
 * A page exactly `height` CSS pixels tall, and `width` wide when given,
 * that writes in `#viewport` the size of its viewport, its width without a
 * scroll bar and its device pixel ratio as it loads, and in `#resized` each
 * `resize` event and each other size it reads on any frame after, each led by
 * the number of frames the page had run when it came, so that a test can tell
 * whether anything changed what the page's scripts read, and in which frame.
 */
const tall = (height: number, width?: number) =>
  measured(
    `<div style="height: ${height}px;${
      width === undefined ? "" : ` width: ${width}px;`
    } background: linear-gradient(#fff, #000)"></div>`
  )

/**
 * A page whose content is `content`, with no margin, that writes what `tall`
 * says it writes.
 */
const measured = (content: string) =>
  `<style>body { margin: 0 } p { position: absolute; top: 0; margin: 0 }</style>
${content}
<p id="viewport"></p><p id="resized"></p>
<script>
const size = () => [innerWidth, innerHeight, document.documentElement.clientWidth, devicePixelRatio].join(" ")
const first = size()
let framesRun = 0
const changed = (what) => { document.getElementById("resized").textContent += framesRun + " " + what + ";" }
document.getElementById("viewport").textContent = first
addEventListener("resize", () => changed("resize " + size()))
const watch = () => { framesRun++; if (size() !== first) changed(size()); requestAnimationFrame(watch) }
requestAnimationFrame(watch)
</script>`

/**
 * A page 3,000 CSS pixels tall that writes in `#heard` each event it gets of
 * its window's and its `visualViewport`'s size, with the sizes it then
 * reads, and each `change` of its media queries, with what the query then
 * matches, each led by the number of frames the page had run when it came,
 * so that a test can tell what drawing it fired at the page, and in which
 * frame. One query, of the reduced motion the page prefers, is of nothing a
 * size changes. Two frames after it loads, by when the events of its own
 * first layout have reached it, it writes in `#settled` the same sizes and
 * what each query matches. It runs a frame loop, which keeps a whole-page
 * capture from laying it out at one pixel by one for a frame as a still
 * page now and then is. It is laid out at that size only where a frame or
 * more of its own run between the browser's two steps, a view of one pixel
 * by one and then its own, as on a loaded machine, and then hears each
 * event twice, as `Page.screenshot` says.
 */
const listens = `<style>body { margin: 0 } p { position: absolute; top: 0; margin: 0 }</style>
<div style="height: 3000px"></div><p id="heard"></p><p id="settled"></p>
<script>
const queries = ["(max-width: 10px)", "(orientation: portrait)", "(prefers-reduced-motion: reduce)"]
const lists = queries.map((query) => matchMedia(query))
const sizes = () => [innerWidth, innerHeight, devicePixelRatio, visualViewport.width, visualViewport.height].join(" ")
let framesRun = 0
const heard = (what) => { document.getElementById("heard").textContent += framesRun + " " + what + ";" }
addEventListener("resize", () => heard("resize " + sizes()))
visualViewport.addEventListener("resize", () => heard("visualViewport resize " + sizes()))
for (const list of lists) list.addEventListener("change", () => heard("change " + list.media + " " + list.matches))
addEventListener("load", () => requestAnimationFrame(() => requestAnimationFrame(() => {
  document.getElementById("settled").textContent = [sizes(), ...lists.map((list) => list.media + " " + list.matches)].join(";")
})))
const frame = () => { framesRun++; requestAnimationFrame(frame) }
requestAnimationFrame(frame)
</script>`

/**
 * The page of `/stores`, which stores what a site would in its Session: a
 * cookie, local storage, an IndexedDB blob, Cache Storage and, in the HTTP
 * cache, `/cached`. Its title says when it has.
 */
const stores = `<script>
(async () => {
  document.cookie = "stored=1; max-age=3600"
  localStorage.setItem("stored", "x".repeat(100000))
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open("stored", 1)
    request.onupgradeneeded = () => request.result.createObjectStore("stored")
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  await new Promise((resolve, reject) => {
    const transaction = database.transaction("stored", "readwrite")
    transaction.objectStore("stored").put(new Blob([new Uint8Array(256 * 1024)]), "blob")
    transaction.oncomplete = resolve
    transaction.onerror = () => reject(transaction.error)
  })
  await (await caches.open("stored")).put("/stored", new Response("x".repeat(100000)))
  await (await fetch("/cached")).arrayBuffer()
  document.title = "Stored"
})()
</script>`

/**
 * The parts of `/streamed-slowly`'s body, and of `/streamed-slowly-gzipped`'s
 * before compression: each different, and long enough to come as chunks of
 * its own, 100 ms apart.
 */
export const streamedParts: ReadonlyArray<string> = Array.from(
  { length: 5 },
  (_, part) =>
    `${part === 0 ? "<!DOCTYPE html><title>Streamed</title>" : ""}<p>Part ${part}: ${
      "Lorem ipsum ".repeat(1500 + part)
    }</p>`
)

/**
 * Writes `parts` to `write` one at a time, 100 ms apart, and calls `end`
 * after the last, so that a body comes in chunks over half a second.
 */
const writeSlowly = (parts: ReadonlyArray<string>, write: (part: string) => void, end: () => void) => {
  const next = (part: number) => {
    if (part === parts.length) return end()
    write(parts[part] ?? "")
    setTimeout(() => next(part + 1), 100)
  }
  next(0)
}

/** What the test server records: the URLs asked of it as a proxy, and the target of every request. */
interface Records {
  readonly proxied: Array<string>
  readonly received: Array<string>
  /** Whether the page the leaving frame goes to has loaded, and the requests waiting for it to. */
  readonly leaving: { landed: boolean; readonly waiting: Array<() => void> }
}

/**
 * Elements each shown or hidden in one way, named for what a visibility check
 * should find of them.
 */
const visibility = `<style>div { height: 20px }</style>
<div id="shown">Shown</div>
<div id="away" style="position: absolute; left: -10000px">Outside the viewport</div>
<div id="transparent" style="opacity: 0">Transparent</div>
<div id="covered">Covered</div>
<div style="position: absolute; top: 0; left: 0; width: 100%; height: 400px; background: white"></div>
<div id="shown-in-hidden" style="visibility: hidden"><div id="visible-again" style="visibility: visible">Shown</div></div>
<div id="none" style="display: none">Not displayed</div>
<div style="display: none"><div id="in-none">Not displayed</div></div>
<div id="hidden" style="visibility: hidden">Hidden</div>
<div style="visibility: hidden"><div id="in-hidden">Hidden</div></div>
<div id="collapsed" style="visibility: collapse">Collapsed</div>
<div id="empty" style="height: 0"></div>`

/**
 * Elements of the class `mark`, each drawn, or not, in one way: their sizes
 * within the viewport are what `drawnSizes` should find. `#below` lies under
 * the first screen, and `#top` scrolls away when the page goes to `#below`.
 */
const drawn = `<style>body { margin: 0; height: 5000px } .mark { position: absolute; left: 0 }</style>
<div class="mark" id="top" style="top: 0; width: 300px; height: 120px"></div>
<div class="mark" id="full" style="position: fixed; top: 0; width: 100%; height: 100%"></div>
<div class="mark" id="partly" style="top: 200px; left: -100px; width: 300px; height: 100px"></div>
<div class="mark" id="covered" style="top: 400px; width: 250px; height: 90px"></div>
<div style="position: absolute; top: 380px; left: 0; width: 400px; height: 200px; background: white"></div>
<div class="mark" id="hidden" style="top: 600px; width: 300px; height: 100px; visibility: hidden"></div>
<div class="mark" id="none" style="top: 600px; width: 300px; height: 100px; display: none"></div>
<div class="mark" id="flat" style="top: 600px; width: 300px; height: 0"></div>
<div class="mark" id="transparent" style="top: 700px; width: 300px; height: 100px; opacity: 0"></div>
<div style="position: absolute; top: 700px; left: 0; opacity: 0"><div class="mark" id="in-transparent" style="width: 300px; height: 100px"></div></div>
<div class="mark" id="below" style="top: 3000px; width: 320px; height: 140px"></div>`

/**
 * A page for input: elements to click, type into and scroll, a frame of its
 * own site, a sandboxed one and one of the other site, and links and a
 * button that navigate. It logs each input event it sees, with its target,
 * whether it is trusted and its key, to a box laid over the page's right
 * edge, which takes no room from the rest; its frame of the same site logs
 * there too. A second log, which the page does not show, notes what a page
 * reads of the pointer: each press's pressure, and for each move and each
 * turn of the wheel, its place in the viewport and how far the screen's
 * origin is from the viewport's, and a wheel's distances.
 */
const input =
  `<style>body { margin: 0 } button, input, a { display: block; margin: 4px } iframe { height: 60px }</style>
<pre id="log" style="position: fixed; top: 0; right: 0; width: 400px; height: 300px; overflow: hidden; margin: 0"></pre>
<pre id="pointer" style="display: none"></pre>
<pre id="key-times" style="display: none"></pre>
<pre id="untrusted" style="display: none"></pre>
<div id="thin" style="position: absolute; left: 600px; top: 10px; width: 1px; height: 40px"></div>
<div id="thin-mirrored" style="position: absolute; left: 620px; top: 10px; width: 1px; height: 40px; transform: scaleX(-1)"></div>
<div id="box" style="width: 200px; height: 100px; overflow: auto"><div style="height: 2000px">Box</div></div>
<div id="wide" style="width: 200px; height: 50px; overflow: auto"><div style="width: 3000px; height: 10px"></div></div>
<button id="button">Button</button>
<input id="field">
<button id="undisplayed" style="display: none">Not displayed</button>
<a id="link" href="/input-next">Next</a>
<a id="no-content" href="/no-content">No content</a>
<a id="anchor" href="#far">Anchor</a>
<a id="attachment" href="/download">Attachment</a>
<a id="download" href="/download" download>Download</a>
<button id="back" onclick="history.back()">Back</button>
<form action="/input-next"><input id="search" name="q"></form>
<iframe id="frame" src="/input-frame"></iframe>
<iframe id="sandboxed" sandbox src="/input-frame"></iframe>
<div style="height: 3000px"></div>
<button id="far">Far</button>
<script>${otherSite}
window.logInput = (line) => { document.getElementById("log").textContent += line + "\\n" }
for (const type of ["mousedown", "mouseup", "click", "keydown", "keypress", "input", "keyup", "wheel"]) {
  addEventListener(type, (event) => logInput([type, event.target.id, event.isTrusted, event.key, event.code, event.keyCode, event.target.value].join(" ")), true)
}
window.logPointer = (line) => { document.getElementById("pointer").textContent += line + "\\n" }
const place = (event) => [event.clientX, event.clientY, event.screenX - event.clientX, event.screenY - event.clientY]
addEventListener("pointerdown", (event) => logPointer(["pointerdown", event.pressure].join(" ")), true)
// Each pointer, press, release, key or wheel event the page reads as untrusted, by its type.
for (const type of ["pointermove", "pointerdown", "pointerup", "mousedown", "mouseup", "keydown", "keyup", "wheel"]) {
  addEventListener(type, (event) => {
    if (!event.isTrusted) document.getElementById("untrusted").textContent += type + "\\n"
  }, true)
}
// Each key's press with when it came, in whole milliseconds of the page's clock.
addEventListener("keydown", (event) => {
  document.getElementById("key-times").textContent += [event.code, Math.round(event.timeStamp)].join(" ") + "\\n"
}, true)
addEventListener("pointermove", (event) => logPointer(["pointermove", ...place(event)].join(" ")), true)
addEventListener("wheel", (event) => logPointer(["wheel", ...place(event), event.deltaX, event.deltaY, event.wheelDeltaX, event.wheelDeltaY].join(" ")), true)
const box = document.getElementById("box")
box.addEventListener("scroll", () => logInput("scrolled box " + box.scrollTop))
const wide = document.getElementById("wide")
wide.addEventListener("scroll", () => logInput("scrolled wide " + wide.scrollLeft))
const other = document.createElement("iframe")
other.id = "other"
other.src = otherSite + "/input-frame"
document.body.append(other)
</script>`

/**
 * A log of a page's own frames and of the wheel's notches on its box with
 * the id `box`, kept apart from the page's other log, which cases read whole:
 * the time each frame of the page's frame loop ran, and the time the browser
 * made each trusted wheel event the box or a box in it takes, its
 * `timeStamp`, since the page may run its listener only with its next frame;
 * both on the page's clock. By it a case tells a scroll that stopped because
 * the page drew no frame in time from one that stopped early with its frame
 * in time.
 */
const framesAndNotches = (box: string) =>
  `<pre id="timing" hidden></pre>
<script>
{
  const timing = document.getElementById("timing")
  const note = (what, time) => timing.append(what + " " + time + "\\n")
  requestAnimationFrame(function drawn() {
    note("frame", performance.now())
    requestAnimationFrame(drawn)
  })
  document.getElementById(${JSON.stringify(box)}).addEventListener("wheel", (event) => {
    if (event.isTrusted) note("notch", event.timeStamp)
  }, { passive: true })
}
</script>`

/**
 * A page of boxes to scroll: a box in a box, each with 200 pixels to scroll;
 * a box with 50 whose scroll goes no further at its end
 * (`overscroll-behavior: contain`); a frame of the page's own site and one
 * of the other site, each with 200 pixels to scroll; a box laid out from its
 * bottom (`column-reverse`), with 300 pixels to scroll up; and a box that
 * scrolls sideways, whose second half is a box that scrolls 100 pixels down.
 * The page itself scrolls below them all. It logs where each box, its own
 * frame and the page have scrolled to, and times its frames and the notches
 * on the outer box, as `framesAndNotches` says.
 */
const inputScrolling = `<style>body { margin: 0 } div { overflow: auto }</style>
<pre id="log" style="position: fixed; top: 0; right: 0; width: 400px; height: 300px; overflow: hidden; margin: 0"></pre>
<div id="outer" style="width: 300px; height: 200px"><div style="height: 400px; overflow: visible">
<div id="inner" style="width: 200px; height: 100px"><div style="height: 300px; overflow: visible">Inner</div></div>
</div></div>
<div id="contained" style="width: 300px; height: 100px; overscroll-behavior: contain"><div style="height: 150px; overflow: visible"></div></div>
<iframe id="own-frame" src="/input-scroll-frame" style="display: block; width: 300px; height: 100px; border: 0"></iframe>
<iframe id="other-frame" style="display: block; width: 300px; height: 100px; border: 0"></iframe>
<div id="reversed" style="width: 300px; height: 100px; display: flex; flex-direction: column-reverse"><div style="height: 400px; flex: none; overflow: visible"></div></div>
<div id="sideways" style="width: 300px; height: 100px; overflow-y: hidden; display: flex"><div style="width: 300px; flex: none; overflow: visible"></div>
<div id="upright" style="width: 300px; height: 100px; flex: none"><div style="height: 200px; overflow: visible"></div></div></div>
<div style="height: 3000px; overflow: visible"></div>
<script>${otherSite}
document.getElementById("other-frame").src = otherSite + "/input-scroll-frame"
// The frame of the other site cannot reach the log, so it tells where it has scrolled to in a message.
addEventListener("message", (event) => { if (typeof event.data === "string") log(event.data) })
window.log = (line) => { document.getElementById("log").textContent += line + "\\n" }
for (const id of ["outer", "inner", "contained", "reversed", "sideways", "upright"]) {
  const box = document.getElementById(id)
  box.addEventListener("scroll", () => log("scrolled " + id + " " + box.scrollTop + " " + box.scrollLeft))
}
addEventListener("scroll", () => log("scrolled page " + scrollY))
</script>
${framesAndNotches("outer")}`

/**
 * A second page of boxes to scroll, beside one another so that each is in
 * view: a box with 600 pixels to scroll whose content shrinks to 120 at its
 * first turn of the wheel; a box with a box in it, 100 pixels down, that
 * comes under the pointer once the first has scrolled 120; a box laid out
 * from the right (`vertical-rl` and `rtl`), with 500 pixels to scroll left;
 * a box whose flow runs up (`vertical-lr` and `row-reverse`), with 300
 * pixels to scroll up; a transformed box with 40 pixels to scroll and a
 * fixed element in it, which it holds; a box drawn only when on screen
 * (`content-visibility: auto`) with 40 pixels to scroll and a fixed
 * element in it, which it holds too, each fixed element wholly in view at
 * either end of its box, so that the scroll's box is the only one that
 * moves and nothing is brought back; an element whose closed shadow root
 * holds a box with 120 pixels to scroll; a frame of the page's own site
 * drawn at half its size, whose document is a box with 120 pixels to scroll
 * in a page with 200; a frame holding a box with 600 pixels to scroll
 * beside one that scrolls itself down all the while; a frame that scrolls
 * itself down all the while; a box with nothing to scroll that, at its
 * first turn of the wheel, puts one with 600 pixels to scroll under the
 * pointer; a box with 400 pixels to scroll beside one that scrolls itself
 * sideways all the while, as a carousel does; a form with 120 pixels to
 * scroll and fields named for a box's properties, which it names as its
 * own; two boxes, one over the other, each with 120 pixels to scroll, that
 * put themselves back at 0 once they scroll, the first then going behind
 * the second; two more, that the page's own listener on the window, before
 * any other, puts back, moves a pixel sideways and keeps the event of; an
 * object element holding the frame's document with a box of 120 pixels to
 * scroll; a frame of the page's own site holding a pair like the second;
 * a box with 1,200 pixels to scroll, whose first turn of the wheel sends a
 * frame of the page's own site beside it to the other site, and whose second
 * waits until that site's page has loaded, telling the wait's status; a
 * frame whose document goes to another at the first turn of the wheel; a
 * frame whose document, in quirks mode, has no scrolling element; one whose
 * root is zoomed to half; and an element of SVG's namespace named `iframe`. The page itself
 * scrolls below them. It logs where each box, the frames and the page have
 * scrolled to, and each turn of the wheel on the pairs, with the box it came
 * to; and times its frames and the notches on the box that swaps, as
 * `framesAndNotches` says.
 */
const inputScrollingMore = `<style>body { margin: 0; display: flex; flex-wrap: wrap } body > * { margin: 4px }
.box { width: 300px; height: 100px; overflow: auto }</style>
<pre id="log" style="position: fixed; bottom: 0; right: 0; width: 400px; height: 200px; overflow: hidden; margin: 0"></pre>
<div class="box" id="shrinking"><div id="shrinking-content" style="height: 700px"></div></div>
<div class="box" id="nest-outer"><div style="height: 100px"></div>
<div class="box" id="nest-inner"><div style="height: 300px"></div></div><div style="height: 300px"></div></div>
<div class="box" id="vrl" style="writing-mode: vertical-rl; direction: rtl"><div style="width: 800px; height: 10px"></div></div>
<div class="box" id="vlr" style="writing-mode: vertical-lr; display: flex; flex-direction: row-reverse">
<div style="height: 400px; width: 10px; flex: none"></div></div>
<div class="box" id="transformed" style="transform: translateZ(0)"><div style="height: 140px"></div>
<div id="pinned" style="position: fixed; top: 40px; left: 0; width: 200px; height: 60px"></div></div>
<div class="box" id="skipped" style="content-visibility: auto"><div style="height: 140px"></div>
<div id="pinned-skipped" style="position: fixed; top: 40px; left: 0; width: 200px; height: 60px"></div></div>
<div id="closed-host" style="display: block; width: 300px; height: 100px"></div>
<div id="swapping" style="width: 300px; height: 100px; position: relative"></div>
<div class="box" id="long"><div style="height: 500px"></div></div>
<form class="box" id="named"><input type="hidden" name="scrollHeight"><input type="hidden" name="scrollTop">
<input type="hidden" name="clientHeight"><input type="hidden" name="ownerDocument"><input type="hidden" name="parentNode">
<input type="hidden" name="nodeType"><input type="hidden" name="localName"><div style="height: 220px"></div></form>
<div id="reset-pair" style="width: 300px; height: 100px; position: relative">
<div class="box" id="reset-a" style="position: absolute; inset: 0; z-index: 2"><div style="height: 220px"></div></div>
<div class="box" id="reset-b" style="position: absolute; inset: 0; z-index: 1"><div style="height: 220px"></div></div></div>
<div id="hiding-pair" style="width: 300px; height: 100px; position: relative">
<div class="box" id="hiding-a" style="position: absolute; inset: 0; z-index: 2"><div style="height: 220px; width: 400px"></div></div>
<div class="box" id="hiding-b" style="position: absolute; inset: 0; z-index: 1"><div style="height: 220px; width: 400px"></div></div></div>
<object id="object-frame" data="/input-boxed-object" type="text/html" style="width: 300px; height: 100px"></object>
<iframe id="hiding-frame" src="/input-hiding-frame" style="width: 300px; height: 100px; border: 0"></iframe>
<div class="box" id="leaving"><div style="height: 1300px"></div></div>
<iframe id="leaving-frame" src="/input-next" style="width: 300px; height: 100px; border: 0"></iframe>
<iframe id="refreshing-frame" src="/input-refreshing" style="width: 300px; height: 100px; border: 0"></iframe>
<iframe id="zoomed-frame" src="/input-quirks-zoomed" style="width: 300px; height: 100px; border: 0"></iframe>
<iframe id="zoomed-standard-frame" src="/input-zoomed-standard" style="width: 300px; height: 100px; border: 0"></iframe>
<div class="box" id="ticker"><div style="width: 100000px; height: 10px"></div></div>
<iframe id="paired-frame" src="/input-paired-frame" style="width: 300px; height: 100px; border: 0"></iframe>
<iframe id="ticker-frame" src="/input-ticking-frame" style="width: 300px; height: 100px; border: 0"></iframe>
<iframe id="scaled-frame" src="/input-boxed-frame" style="width: 300px; height: 100px; border: 0; transform: scale(0.5); transform-origin: 0 0"></iframe>
<div style="width: 100%; height: 3000px"></div>
<script>
window.log = (line) => { document.getElementById("log").textContent += line + "\\n" }
const closed = document.getElementById("closed-host").attachShadow({ mode: "closed" })
closed.innerHTML = '<div id="hidden-box" style="width: 300px; height: 100px; overflow: auto"><div style="height: 220px"></div></div>'
const hidden = closed.getElementById("hidden-box")
hidden.addEventListener("scroll", () => log("scrolled hidden " + hidden.scrollTop + " " + hidden.scrollLeft))
const swapping = document.getElementById("swapping")
swapping.addEventListener("wheel", () => {
  swapping.innerHTML = '<div id="swapped" class="box" style="position: absolute; inset: 0"><div style="height: 700px"></div></div>'
  const swapped = document.getElementById("swapped")
  swapped.addEventListener("scroll", () => log("scrolled swapped " + swapped.scrollTop + " " + swapped.scrollLeft))
}, { once: true })
const ticker = document.getElementById("ticker")
setInterval(() => { ticker.scrollLeft += 1 }, 5)
for (const id of ["shrinking", "nest-outer", "nest-inner", "vrl", "vlr", "transformed", "skipped", "long", "leaving"]) {
  const box = document.getElementById(id)
  box.addEventListener("scroll", () => log("scrolled " + id + " " + box.scrollTop + " " + box.scrollLeft))
}
document.getElementById("shrinking").addEventListener("wheel", () => {
  document.getElementById("shrinking-content").style.height = "220px"
}, { once: true })
// A form names its fields as its own properties, so its own offsets are read through Element's getters.
const named = document.getElementById("named")
const offset = (name) => Object.getOwnPropertyDescriptor(Element.prototype, name).get.call(named)
named.addEventListener("scroll", () => log("scrolled named " + offset("scrollTop") + " " + offset("scrollLeft")))
// Each box of the pair puts itself back at 0 once it scrolls; the first then goes behind the second.
const resetA = document.getElementById("reset-a")
const resetB = document.getElementById("reset-b")
resetA.addEventListener("scroll", () => {
  if (resetA.scrollTop === 0) return
  resetA.scrollTop = 0
  resetA.style.zIndex = "0"
})
resetB.addEventListener("scroll", () => {
  if (resetB.scrollTop !== 0) resetB.scrollTop = 0
})
document.getElementById("reset-pair").addEventListener("wheel", (event) => log("wheel " + event.target.closest(".box").id))
// The page's own listener, before any other, puts each box of the second pair back at the top once it scrolls,
// moves it a pixel sideways, and keeps the event from every other listener; the first then goes behind.
addEventListener("scroll", (event) => {
  const box = event.target
  if (box.id !== "hiding-a" && box.id !== "hiding-b") return
  event.stopImmediatePropagation()
  if (box.scrollTop === 0) return
  box.scrollTop = 0
  box.scrollLeft += 1
  if (box.id === "hiding-a") box.style.zIndex = "0"
}, { capture: true })
document.getElementById("hiding-pair").addEventListener("wheel", (event) => log("wheel " + event.target.closest(".box").id))
// The box's first turn of the wheel sends the frame beside it to the other site, telling once it has come. The
// second waits, in a request the server answers once that site's page has loaded, so that the frame has gone
// before the scroll's other notches.
${otherSite}
const leavingFrame = document.getElementById("leaving-frame")
let leaving = "here"
document.getElementById("leaving").addEventListener("wheel", () => {
  if (leaving === "here") {
    leaving = "going"
    leavingFrame.addEventListener("load", () => log("left"), { once: true })
    leavingFrame.src = otherSite + "/input-left"
  } else if (leaving === "going") {
    leaving = "gone"
    const waiting = new XMLHttpRequest()
    waiting.open("GET", "/input-left-wait", false)
    waiting.send()
    log("waited " + waiting.status)
  }
}, { passive: false })
// An element of SVG's namespace named as a frame is, which is no frame.
document.body.append(document.createElementNS("http://www.w3.org/2000/svg", "iframe"))
addEventListener("scroll", () => log("scrolled page " + scrollY))
</script>
${framesAndNotches("swapping")}`

/**
 * A frame holding, side by side, a box with 600 pixels to scroll, under its
 * middle, and a box that scrolls itself down a pixel every 5 milliseconds,
 * telling its parent where the first has scrolled to.
 */
const inputPairedFrame = `<style>body { margin: 0; display: flex } div { height: 100px; overflow: auto }</style>
<div id="paired" style="width: 200px"><div style="height: 700px"></div></div>
<div id="paired-ticker" style="width: 100px"><div style="height: 100000px"></div></div>
<script>
const paired = document.getElementById("paired")
paired.addEventListener("scroll", () => parent.log("scrolled paired " + paired.scrollTop))
const ticker = document.getElementById("paired-ticker")
setInterval(() => { ticker.scrollTop += 1 }, 5)
</script>`

/** A frame whose document scrolls itself down a pixel every 5 milliseconds, all the while. */
const inputTickingFrame = `<style>body { margin: 0 }</style><div style="height: 100000px"></div>
<script>setInterval(() => scrollBy(0, 1), 5)</script>`

/**
 * A frame whose document is a box with 120 pixels to scroll, filling its
 * viewport, in a page with 200 more, telling its parent where the box has
 * scrolled to.
 */
const inputBoxedFrame = `<style>body { margin: 0 }</style>
<div id="framed" style="height: 100px; overflow: auto"><div style="height: 220px"></div></div><div style="height: 200px"></div>
<script>
const framed = document.getElementById("framed")
framed.addEventListener("scroll", () => parent.log("scrolled framed " + framed.scrollTop))
addEventListener("scroll", () => parent.log("scrolled frame " + scrollY))
</script>`

/**
 * A frame holding two boxes, one over the other, each with 120 pixels to
 * scroll, that its own listener on its window, before any other, puts back
 * at the top, moves a pixel sideways and keeps the event of, the first then
 * going behind the second; telling its parent of each turn of the wheel,
 * with the box it came to.
 */
const inputHidingFrame = `<style>body { margin: 0 } div { position: absolute; inset: 0; overflow: auto }</style>
<div id="a" style="z-index: 2"><p style="height: 220px; width: 400px; margin: 0"></p></div>
<div id="b" style="z-index: 1"><p style="height: 220px; width: 400px; margin: 0"></p></div>
<script>
addEventListener("scroll", (event) => {
  const box = event.target
  if (box.id !== "a" && box.id !== "b") return
  event.stopImmediatePropagation()
  if (box.scrollTop === 0) return
  box.scrollTop = 0
  box.scrollLeft += 1
  if (box.id === "a") box.style.zIndex = "0"
}, { capture: true })
addEventListener("wheel", (event) => parent.log("wheel framed-" + event.target.closest("div").id))
</script>`

/**
 * A frame's document with 2,900 pixels to scroll, whose first turn of the
 * wheel sends it to `inputRefreshed`, as a refresh does; until that comes,
 * each later turn holds the page a second, so that it comes between two of
 * the scroll's notches. It tells its parent of each turn of the wheel.
 */
const inputRefreshing = `<style>body { margin: 0 }</style><div style="height: 3000px"></div><script>
let going = false
addEventListener("wheel", () => {
  parent.log("wheel refreshing")
  if (!going) {
    going = true
    location.replace("/input-refreshed")
    return
  }
  const until = performance.now() + 1000
  while (performance.now() < until) {}
}, { passive: false })
</script>`

/**
 * The document `inputRefreshing` goes to, as tall, telling its parent of
 * each turn of the wheel and where it has scrolled to, and then, in
 * `inputRefreshedCame`, that it has come. The server sends the last half a
 * second after the rest.
 */
const inputRefreshed = `<style>body { margin: 0 }</style><div style="height: 3000px"></div><script>
addEventListener("wheel", () => parent.log("wheel refreshed"))
addEventListener("scroll", () => parent.log("scrolled refreshed " + scrollY))
</script>`

/** The end of `inputRefreshed`'s document, which tells its parent the document has come. */
const inputRefreshedCame = `<script>parent.log("refreshed")</script>`

/**
 * A page whose frame, 60 pixels down, holds a document that goes to another
 * at its first turn of the wheel and, unlike `inputRefreshing`'s, does not
 * hold the page at the turns after. A notch of the page leaves part of the
 * frame in view, so that the scroll's closing step leaves the page where the
 * notch took it. The server sends the new document's headers 150
 * milliseconds after it is asked for and its body a second and a half after
 * them, so that the frame shows the new document, with no box, while the
 * wheel turns on. The page tells where it has scrolled to, and each turn of
 * the wheel the frame's first document gets.
 */
const inputUnboxed = `<style>body { margin: 0 }</style>
<pre id="log" style="position: fixed; bottom: 0; right: 0; width: 400px; height: 200px; overflow: hidden; margin: 0"></pre>
<div style="height: 60px"></div>
<iframe id="unboxed-frame" src="/input-unboxed-first" style="width: 300px; height: 100px; border: 0"></iframe>
<div style="height: 3000px"></div>
<script>
window.log = (line) => { document.getElementById("log").textContent += line + "\\n" }
addEventListener("scroll", () => log("scrolled page " + scrollY))
</script>`

/** The unboxed frame's first document, which goes to the next at its first turn of the wheel. */
const inputUnboxedFirst = `<style>body { margin: 0 }</style><div style="height: 3000px"></div><script>
let going = false
addEventListener("wheel", () => {
  parent.log("wheel unboxed")
  if (going) return
  going = true
  location.replace("/input-unboxed-next")
}, { passive: false })
</script>`

/**
 * A frame's document in quirks mode whose root and body both scroll, so
 * that it has no scrolling element, and whose root, zoomed ten times, holds
 * content past it: its viewport has 262 pixels to scroll, three notches,
 * though no range of it can be read. It tells its parent its scrolling
 * element and mode, and where it has scrolled to.
 */
const inputQuirksZoomed = `<html style="overflow: auto; height: 10px; zoom: 10; border-top: 0.6px solid transparent">
<body style="overflow: auto; margin: 0"><div style="height: 35.6px"></div>
<script>
// Told at the first scroll, once the parent can be told.
addEventListener("scroll", () => {
  parent.log("zoomed scrolling element " + (document.scrollingElement?.localName ?? "none") + " " + document.compatMode)
}, { once: true })
addEventListener("scroll", () => parent.log("scrolled zoomed " + scrollY))
</script></body></html>`

/**
 * A frame's document in standards mode whose root is zoomed to half, with
 * 440 pixels of its own content, 220 in the page: its viewport has 120 to
 * scroll. It tells its parent where it has scrolled to, as its window reads
 * it and as its root does.
 */
const inputZoomedStandard = `<html style="zoom: 0.5"><body style="margin: 0"><div style="height: 440px"></div>
<script>
addEventListener("scroll", () => {
  parent.log("scrolled zoomed-standard " + scrollY + " " + document.documentElement.scrollTop)
})
</script></body></html>`

/** The frames of `inputScrolling`: 200 pixels to scroll, each telling its parent, when it can reach it. */
const inputScrollFrame = `<style>body { margin: 0 }</style><div style="height: 300px"></div><script>
addEventListener("scroll", () => {
  try { parent.log("scrolled frame " + scrollY) } catch { parent.postMessage("scrolled other-frame " + scrollY, "*") }
})
</script>`

/**
 * A page whose own listener on its window, the first on a wheel event's
 * path, takes every wheel event for itself, as a canvas that zooms on the
 * wheel does: it cancels the scroll, keeps the event from every other
 * listener, the driver's among them, and logs it. Nothing on the page
 * scrolls.
 */
const inputWheelKept = `<style>body { margin: 0; overflow: hidden }</style>
<div id="kept" style="width: 300px; height: 100px"></div>
<pre id="log"></pre>
<script>
addEventListener("wheel", (event) => {
  event.preventDefault()
  event.stopImmediatePropagation()
  document.getElementById("log").textContent += "kept " + event.deltaY + "\\n"
}, { capture: true, passive: false })
</script>`

/**
 * A page holding a frame of its own site, `#nested-outer`, which does not
 * scroll and is filled by a frame of the other site, whose document can
 * scroll 700 pixels each way and tells the page where it has scrolled to.
 */
const inputNested = `<style>body { margin: 0; overflow: hidden }</style>
<iframe id="nested-outer" src="/input-nested-outer" style="display: block; width: 300px; height: 200px; border: 0"></iframe>
<pre id="log"></pre>
<script>
addEventListener("message", (event) => {
  if (typeof event.data === "string") document.getElementById("log").textContent += event.data + "\\n"
})
</script>`

/** The frame of `inputNested` of the page's own site, filled by the frame of the other site. */
const inputNestedOuter = `<style>html, body { margin: 0; overflow: hidden }</style>
<iframe id="nested-inner" style="display: block; width: 300px; height: 200px; border: 0"></iframe>
<script>${otherSite}
document.getElementById("nested-inner").src = otherSite + "/input-nested-inner"
</script>`

/** The frame of `inputNestedOuter` of the other site, which tells the top page where it has scrolled to. */
const inputNestedInner = `<style>body { margin: 0 }</style><div style="width: 1000px; height: 900px"></div>
<script>addEventListener("scroll", () => top.postMessage("scrolled nested " + scrollX + " " + scrollY, "*"))</script>`

/** The frame of `input`, which logs to its parent when it can reach it. */
const inputFrame =
  `<button id="inner">Inner</button><input id="inner-field"><a id="inner-link" href="/input-next">Next</a>
<script>
for (const type of ["click", "keydown", "input"]) {
  addEventListener(type, (event) => {
    try {
      parent.logInput(["frame", type, event.target.id, event.isTrusted, event.key, event.target.value].join(" "))
    } catch {}
  }, true)
}
</script>`

/**
 * A page for input in frames, which logs as `input` does: at its top, a
 * frame shorter than the button it holds, over a button of the page's own,
 * and below it a frame of its own site that holds another.
 */
const inputFrames = `<style>body { margin: 0 } iframe { display: block; border: 0 }</style>
<pre id="log" style="position: fixed; top: 0; right: 0; width: 400px; height: 300px; overflow: hidden; margin: 0"></pre>
<iframe id="short" src="/input-tall" style="width: 300px; height: 100px"></iframe>
<button id="below" style="display: block; width: 300px; height: 300px">Below</button>
<iframe id="outer" src="/input-outer" style="width: 400px; height: 200px"></iframe>
<script>
window.logInput = (line) => { document.getElementById("log").textContent += line + "\\n" }
addEventListener("click", (event) => logInput(["click", event.target.id, event.isTrusted].join(" ")), true)
</script>`

/** A frame whose button is far taller than the frame, which logs to its parent. */
const inputTall = `<style>body { margin: 0 }</style>
<button id="tall" style="display: block; width: 200px; height: 500px">Tall</button>
<script>addEventListener("click", (event) => parent.logInput(["tall frame click", event.target.id, event.isTrusted].join(" ")), true)</script>`

/** A frame that holds `inputFrame`, and passes on what it logs to its parent. */
const inputOuter = `<script>window.logInput = (line) => parent.logInput(line)</script>
<iframe id="nested" src="/input-frame" style="height: 80px"></iframe>`

/** `input`'s frame in an XHTML page, whose element names are lowercase. */
const inputXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>XHTML</title></head><body>
<pre id="log"></pre>
<iframe id="frame" src="/input-frame"></iframe>
<script>window.logInput = function (line) { document.getElementById("log").textContent += line + "\\n" }</script>
</body></html>`

/** The pages every integration test can use. */
/** A page that shows only a frame as large as the viewport, whose address `source`, a script's expression, gives. */
const fillingFrame = (source: string) =>
  `<iframe id="filling" style="position: fixed; inset: 0; width: 100%; height: 100%; border: 0"></iframe>` +
  `<script>document.getElementById("filling").src = ${source}</script>`

const route = (records: Records) => (request: IncomingMessage, response: ServerResponse) => {
  const target = request.url ?? "/"
  records.received.push(target)
  // A browser sends a proxy the absolute URL it wants.
  if (target.startsWith("http://")) {
    records.proxied.push(target)
    return send(response, 200, `<p id="marker">Via the proxy: ${target}</p>`)
  }
  // Redirects to the URL the rest of the path names, encoded as a component.
  if (target.startsWith("/redirect-to/")) {
    response.writeHead(302, { location: decodeURIComponent(target.slice("/redirect-to/".length)) })
    return response.end()
  }
  // A body of as many bytes as the path's number: `/sized/` with a
  // `Content-Length`, `/chunked/` without one, `/gzipped/` compressed with
  // gzip, whose `Content-Length` is the compressed length.
  const sized = /^\/(sized|chunked|gzipped)\/(\d+)$/.exec(target)
  if (sized !== null) {
    const body = Buffer.alloc(Number(sized[2]), "a")
    const plain = { "content-type": "text/plain; charset=utf-8" }
    if (sized[1] === "sized") response.writeHead(200, { ...plain, "content-length": body.length })
    if (sized[1] === "chunked") response.writeHead(200, plain)
    if (sized[1] === "gzipped") {
      const compressed = gzipSync(body)
      response.writeHead(200, {
        ...plain,
        "content-encoding": "gzip",
        "content-length": compressed.length,
        "set-cookie": "gzipped=1; Path=/; HttpOnly"
      })
      return response.end(compressed)
    }
    return response.end(body)
  }
  switch (target) {
    case "/":
      return send(response, 200, "<p id=\"marker\">Home</p>")
    // A page as small as the home page with a body of its own, for a test that loads both.
    case "/elsewhere":
      return send(response, 200, "<p id=\"marker\">Elsewhere</p>")
    case "/declared-large":
      // Headers that give a gigabyte's length, and then no body: one the reader refuses by its length alone.
      // A type the browser does not sniff, which it would wait for the body's first bytes to do.
      response.writeHead(200, { "content-type": "application/pdf", "content-length": 1024 * 1024 * 1024 })
      response.flushHeaders()
      return
    case "/stores":
      return send(response, 200, stores)
    case "/tall":
      return send(response, 200, tall(3_000))
    case "/very-tall":
      return send(response, 200, tall(40_000))
    case "/listens":
      return send(response, 200, listens)
    case "/very-wide":
      return send(response, 200, tall(40_000, 10_000))
    // As tall as twice its width, so taller where it is laid out wider.
    case "/twice-as-tall":
      return send(response, 200, measured("<main style=\"display: block; aspect-ratio: 1 / 2\"></main>"))
    // The same, below a line as wide as the whole viewport, scroll bar
    // included, so that the page overflows its width where a scroll bar takes room.
    case "/twice-as-tall-and-wide":
      return send(
        response,
        200,
        measured(
          "<div style=\"width: 100vw; height: 1px\"></div><main style=\"display: block; aspect-ratio: 1 / 2\"></main>"
        )
      )
    case "/visibility":
      return send(response, 200, visibility)
    case "/drawn":
      return send(response, 200, drawn)
    case "/input":
      return send(response, 200, input)
    case "/input-frame":
      return send(response, 200, inputFrame)
    // A page that shows only a frame as large as the viewport: of its own site, or, named by its script, of another,
    // localhost beside 127.0.0.1, which the browser runs in a process of its own.
    case "/filling-frame-shell":
      return send(response, 200, fillingFrame("\"/filling-frame\""))
    case "/filling-frame-elsewhere":
      return send(
        response,
        200,
        fillingFrame("location.origin.replace(\"127.0.0.1\", \"localhost\") + \"/filling-frame\"")
      )
    case "/filling-frame":
      return send(response, 403, "<p id=\"marker\">The frame's own document</p>")
    case "/filling-frame-next":
      return send(response, 404, "<p id=\"marker\">The frame's next document</p>")
    case "/filling-frame-article":
      return send(response, 200, "<h1>The article the shell held</h1>")
    case "/input-scrolling":
      return send(response, 200, inputScrolling)
    case "/input-scrolling-more":
      return send(response, 200, inputScrollingMore)
    case "/input-paired-frame":
      return send(response, 200, inputPairedFrame)
    case "/input-ticking-frame":
      return send(response, 200, inputTickingFrame)
    case "/input-boxed-frame":
      return send(response, 200, inputBoxedFrame)
    case "/input-wheel-kept":
      return send(response, 200, inputWheelKept)
    case "/input-nested":
      return send(response, 200, inputNested)
    case "/input-nested-outer":
      return send(response, 200, inputNestedOuter)
    case "/input-nested-inner":
      return send(response, 200, inputNestedInner)
    case "/input-left":
      // The other site's page the leaving frame goes to, which tells the server once it has loaded.
      return send(response, 200, `<p>Left</p><script>onload = () => fetch("/input-left-landed")</script>`)
    case "/input-left-landed":
      records.leaving.landed = true
      for (const resume of records.leaving.waiting.splice(0)) resume()
      response.writeHead(204)
      return response.end()
    case "/input-left-wait": {
      // Answered once the leaving frame's page has loaded, or after 10 seconds.
      const answer = () => {
        if (response.writableEnded) return
        response.writeHead(records.leaving.landed ? 204 : 504)
        response.end()
      }
      if (records.leaving.landed) return answer()
      records.leaving.waiting.push(answer)
      setTimeout(answer, 10_000).unref()
      return
    }
    case "/input-zoomed-standard":
      return send(response, 200, inputZoomedStandard)
    case "/input-quirks-zoomed":
      // As it is, with no doctype, so that it is in quirks mode.
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      return response.end(inputQuirksZoomed)
    case "/input-out-of-view-gone":
      // The same, its element taking itself out of the document at the first turn of the wheel.
      return send(
        response,
        200,
        `<style>body { margin: 0 }</style><p id="target" style="margin: 20px 0 0; height: 16px">Target</p><div style="height: 5000px"></div><script>addEventListener("wheel", () => document.getElementById("target").remove(), { once: true })</script>`
      )
    case "/input-clipped":
      // A button 200 by 40, below a page's height of room, clipped to the strip 10 wide in its middle, which logs
      // what each click reaches.
      return send(
        response,
        200,
        `<style>body { margin: 0 }</style><div style="height: 1500px"></div><button id="clipped" style="display: block; margin-left: 300px; width: 200px; height: 40px; clip-path: inset(0 95px)">Clipped</button><div style="height: 1500px"></div><pre id="clicks"></pre><script>addEventListener("click", (event) => { document.getElementById("clicks").textContent += event.target.id + " " + event.isTrusted + "\\n" }, true)</script>`
      )
    case "/input-labelled":
      // A button 200 by 40 whose center shows its label, 60 by 16, which logs what each click reaches.
      return send(
        response,
        200,
        `<style>body { margin: 0 }</style><button id="labelled" style="display: flex; align-items: center; justify-content: center; margin: 200px 0 0 300px; width: 200px; height: 40px; padding: 0"><span id="label" style="display: block; width: 60px; height: 16px">Label</span></button><pre id="clicks"></pre><script>addEventListener("click", (event) => { document.getElementById("clicks").textContent += event.target.id + " " + event.isTrusted + "\\n" }, true)</script>`
      )
    case "/input-covered-on-hover":
      // A button 200 by 40 in a box that, once the pointer is over it, lays a cover over the button's left 80 pixels,
      // short of its center; which logs what each click reaches.
      return send(
        response,
        200,
        `<style>body { margin: 0 } #wrap { position: relative; margin: 200px 0 0 300px; width: 200px; height: 40px } #cover { display: none; position: absolute; left: 0; top: 0; width: 80px; height: 40px; background: gray } #wrap:hover #cover { display: block }</style><div id="wrap"><button id="covered" style="width: 200px; height: 40px">Covered</button><div id="cover"></div></div><pre id="clicks"></pre><script>addEventListener("click", (event) => { document.getElementById("clicks").textContent += event.target.id + " " + event.isTrusted + "\\n" }, true)</script>`
      )
    case "/input-second-on-hover":
      // A button of the class "pick" in a box. Once the pointer is in the box, another button shows over the first's
      // left 80 pixels and takes the class, which makes it the first in the document's order that the class matches.
      // Logs what each click reaches.
      return send(
        response,
        200,
        `<style>body { margin: 0 } #wrap { position: relative; margin: 200px 0 0 300px; width: 200px; height: 40px } #shown-on-hover { display: none; position: absolute; left: 0; top: 0; width: 80px; height: 40px }</style><div id="wrap"><button id="shown-on-hover">Over</button><button class="pick" id="shown" style="width: 200px; height: 40px">Shown</button></div><pre id="clicks"></pre><script>addEventListener("click", (event) => { document.getElementById("clicks").textContent += event.target.id + " " + event.isTrusted + "\\n" }, true)
const over = document.getElementById("shown-on-hover")
document.getElementById("wrap").addEventListener("mouseenter", () => { over.style.display = "block"; over.classList.add("pick") })
document.getElementById("wrap").addEventListener("mouseleave", () => { over.style.display = "none"; over.classList.remove("pick") })</script>`
      )
    case "/input-scroll-box":
      // A box 60 by 100 that scrolls, with a scroll bar 20 wide, drawn as the page styles it so that it is drawn even
      // where the platform's would lie over the content, holding text taller than it; which logs what each click
      // reaches.
      return send(
        response,
        200,
        `<style>body { margin: 0 } #scrolling::-webkit-scrollbar { width: 20px } #scrolling::-webkit-scrollbar-thumb { background: gray }</style><div id="scrolling" style="margin: 200px 0 0 300px; width: 60px; height: 100px; overflow-y: scroll"><div id="scrolling-content" style="height: 400px">Scrolling</div></div><pre id="clicks"></pre><script>addEventListener("click", (event) => { document.getElementById("clicks").textContent += event.target.id + " " + event.isTrusted + "\\n" }, true)</script>`
      )
    case "/input-mirrored-frame":
      // A frame of the same site 300 wide, drawn mirrored, holding a button from 20 to 220 across, off the frame's
      // middle, clipped to the strip 40 wide in its own middle: a point the mirror does not map lands 60 off it.
      return send(
        response,
        200,
        `<style>body { margin: 0 }</style><iframe id="mirrored" src="/input-mirrored-inner" style="display: block; transform: scaleX(-1); margin: 200px 0 0 300px; width: 300px; height: 100px; border: 0"></iframe><pre id="clicks"></pre>`
      )
    case "/input-mirrored-inner":
      // The mirrored frame's page, which logs what each click reaches in its parent's log.
      return send(
        response,
        200,
        `<style>body { margin: 0 }</style><button id="inner" style="display: block; margin-left: 20px; width: 200px; height: 40px; clip-path: inset(0 80px)">Inner</button><script>addEventListener("click", (event) => { parent.document.getElementById("clicks").textContent += event.target.id + " " + event.isTrusted + "\\n" }, true)</script>`
      )
    case "/input-picked-twice":
      // Two elements of the class "pick": a box 200 by 80, first in the document's order, and a button 200 by 40 in
      // it, 20 below its top.
      return send(
        response,
        200,
        `<style>body { margin: 0 }</style><div class="pick" style="margin: 200px 0 0 300px; width: 200px; height: 80px; padding-top: 20px; box-sizing: border-box"><button class="pick" style="display: block; width: 200px; height: 40px">Picked</button></div>`
      )
    case "/input-frame-in-shadow":
      // An element 200 by 40 whose open shadow root draws it, with a frame of the same site laid over its left 80
      // pixels inside the root; which logs what each click reaches.
      return send(
        response,
        200,
        `<style>body { margin: 0 }</style><div id="shadow-host" style="position: relative; margin: 200px 0 0 300px; width: 200px; height: 40px"></div><pre id="clicks"></pre><script>addEventListener("click", (event) => { document.getElementById("clicks").textContent += event.target.id + " " + event.isTrusted + "\\n" }, true)
const root = document.getElementById("shadow-host").attachShadow({ mode: "open" })
root.innerHTML = '<div style="width: 200px; height: 40px; background: silver"></div><iframe src="/input-frame" style="position: absolute; left: 0; top: 0; width: 80px; height: 40px; border: 0"></iframe>'</script>`
      )
    case "/input-scaled-scroll-box":
      // A box 100 by 200 that scrolls, with a scroll bar 40 wide, drawn at half its size, holding text taller than
      // it; which logs what each click reaches.
      return send(
        response,
        200,
        `<style>body { margin: 0 } #scaled::-webkit-scrollbar { width: 40px } #scaled::-webkit-scrollbar-thumb { background: gray }</style><div id="scaled" style="margin: 200px 0 0 300px; width: 100px; height: 200px; overflow-y: scroll; transform: scale(0.5); transform-origin: 0 0"><div id="scaled-content" style="height: 800px">Scaled</div></div><pre id="clicks"></pre><script>addEventListener("click", (event) => { document.getElementById("clicks").textContent += event.target.id + " " + event.isTrusted + "\\n" }, true)</script>`
      )
    case "/input-turned-scroll-box":
      // A box 200 by 60 that scrolls across, with a scroll bar 20 tall, drawn turned half round, so that its bar is
      // at its top; which logs what each click reaches.
      return send(
        response,
        200,
        `<style>body { margin: 0 } #turned::-webkit-scrollbar { height: 20px } #turned::-webkit-scrollbar-thumb { background: gray }</style><div id="turned" style="margin: 200px 0 0 300px; width: 200px; height: 60px; overflow-x: scroll; transform: rotate(180deg)"><div id="turned-content" style="width: 800px; height: 30px">Turned</div></div><pre id="clicks"></pre><script>addEventListener("click", (event) => { document.getElementById("clicks").textContent += event.target.id + " " + event.isTrusted + "\\n" }, true)</script>`
      )
    case "/input-pathed-scroll-box":
      // The same box, turned half round by a motion path rather than a transform, its center at 400 by 230; which
      // logs what each click reaches.
      return send(
        response,
        200,
        `<style>body { margin: 0 } #pathed::-webkit-scrollbar { height: 20px } #pathed::-webkit-scrollbar-thumb { background: gray }</style><div id="pathed" style="position: absolute; left: 0; top: 0; width: 200px; height: 60px; overflow-x: scroll; offset-path: path('M 400 230 L 401 230'); offset-rotate: 180deg"><div id="pathed-content" style="width: 800px; height: 30px">Pathed</div></div><pre id="clicks"></pre><script>addEventListener("click", (event) => { document.getElementById("clicks").textContent += event.target.id + " " + event.isTrusted + "\\n" }, true)</script>`
      )
    case "/input-bordered-frame":
      // A frame of the same site, 80 wide inside a left border 120 wide, so that its center is on the border, where a
      // press is the frame element's own; which logs what each click reaches.
      return send(
        response,
        200,
        `<style>body { margin: 0 }</style><iframe id="bordered" src="/input-frame" style="display: block; margin: 200px 0 0 300px; width: 80px; height: 40px; border: 0; border-left: 120px solid gray"></iframe><pre id="clicks"></pre><script>addEventListener("click", (event) => { document.getElementById("clicks").textContent += event.target.id + " " + event.isTrusted + "\\n" }, true)</script>`
      )
    case "/input-frame-over":
      // A button 200 by 40 with a frame of the same site laid over its left 80 pixels, which logs what each click
      // reaches.
      return send(
        response,
        200,
        `<style>body { margin: 0 }</style><div style="position: relative; margin: 200px 0 0 300px; width: 200px; height: 40px"><button id="under-frame" style="width: 200px; height: 40px">Under</button><iframe src="/input-frame" style="position: absolute; left: 0; top: 0; width: 80px; height: 40px; border: 0"></iframe></div><pre id="clicks"></pre><script>addEventListener("click", (event) => { document.getElementById("clicks").textContent += event.target.id + " " + event.isTrusted + "\\n" }, true)</script>`
      )
    case "/input-out-of-view":
      // An element 16 pixels tall, 20 below the top of a page 5,000 tall.
      return send(
        response,
        200,
        `<style>body { margin: 0 }</style><p id="target" style="margin: 20px 0 0; height: 16px">Target</p><div style="height: 5000px"></div>`
      )
    case "/input-taller-than-view":
      // An element 1,200 pixels tall, taller than the viewport, at the top of a page 5,000 tall.
      return send(
        response,
        200,
        `<style>body { margin: 0 }</style><div id="tall" style="height: 1200px"></div><div style="height: 3800px"></div>`
      )
    case "/input-turned":
      // A square 100 wide turned 45 degrees, its center 45 left of the page and 300 down, at the top of a page 5,000
      // tall: once the page has scrolled 345, its center is 45 above and 45 left of the viewport's corner, so that
      // none of the square is in view, though the upright box around it reaches about 25 pixels into view each way.
      return send(
        response,
        200,
        `<style>body { margin: 0 }</style><div id="turned" style="position: absolute; left: -95px; top: 250px; width: 100px; height: 100px; transform: rotate(45deg); background: gray"></div><div style="height: 5000px"></div>`
      )
    case "/input-boxed":
      // Two boxes 300 by 100 that scroll, each holding an element 20 below its top, above 500 pixels: one 60 tall, the
      // other 20.
      return send(
        response,
        200,
        `<style>body { margin: 0 } .box { width: 300px; height: 100px; overflow: auto } .box > div { margin-top: 20px }</style><div class="box" id="partly-box"><div id="partly" style="height: 60px"></div><div style="height: 500px"></div></div><div class="box" id="short-box"><div id="short" style="height: 20px"></div><div style="height: 500px"></div></div>`
      )
    case "/input-framed-tall":
      // A frame of the page's own site 300 tall, whose document holds an element 600 tall at its top.
      return send(
        response,
        200,
        `<style>body { margin: 0 }</style><iframe id="framed-tall" src="/input-framed-tall-inner" style="width: 400px; height: 300px; border: 0"></iframe>`
      )
    case "/input-framed-tall-inner":
      return send(
        response,
        200,
        `<style>body { margin: 0 }</style><div id="tall" style="height: 600px"></div><div style="height: 3000px"></div>`
      )
    case "/input-refreshing":
      return send(response, 200, inputRefreshing)
    case "/input-refreshed": {
      // Its content and its listeners, for the wheel and for its scroll, at once, so that they are in place before
      // the document has a box and log any notch it takes; and the line telling the document has come half a second
      // later, so that the scroll ends before that line on a fast machine as on a slow one.
      const whole = html(inputRefreshed + inputRefreshedCame)
      const came = whole.indexOf(inputRefreshedCame)
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      response.write(whole.slice(0, came))
      setTimeout(() => {
        if (!response.destroyed) response.end(whole.slice(came))
      }, 500)
      return
    }
    case "/input-unboxed":
      return send(response, 200, inputUnboxed)
    case "/input-unboxed-first":
      return send(response, 200, inputUnboxedFirst)
    case "/input-unboxed-next":
      // Its headers after 150 milliseconds, while the wheel turns on the first document, and its body a second and a
      // half later, so that the frame shows a document with no box in the meantime.
      setTimeout(() => {
        if (response.destroyed) return
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        response.flushHeaders()
        setTimeout(() => {
          if (!response.destroyed) response.end(html(`<div style="height: 3000px"></div>`))
        }, 1_500)
      }, 150)
      return
    case "/input-hiding-frame":
      return send(response, 200, inputHidingFrame)
    case "/input-boxed-object":
      // The same, in an object element, telling its parent under other names.
      return send(
        response,
        200,
        inputBoxedFrame.replaceAll("scrolled framed ", "scrolled objected ").replaceAll(
          "scrolled frame ",
          "scrolled object "
        )
      )
    case "/input-scroll-frame":
      return send(response, 200, inputScrollFrame)
    case "/input-frames":
      return send(response, 200, inputFrames)
    case "/input-tall":
      return send(response, 200, inputTall)
    case "/input-outer":
      return send(response, 200, inputOuter)
    case "/input-xhtml":
      response.writeHead(200, { "content-type": "application/xhtml+xml; charset=utf-8" })
      return response.end(inputXhtml)
    case "/input-next":
    case "/input-next?q=rivers":
      return send(response, 200, "<p id=\"marker\">Next</p>")
    case "/no-content":
      response.writeHead(204)
      return response.end()
    case "/cached":
      response.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "max-age=3600" })
      return response.end(Buffer.alloc(2 * 1024 * 1024))
    case "/held":
      // A page that asks for more once it renders: its subresources, and the favicon the browser asks for itself.
      return send(
        response,
        200,
        `<link rel="stylesheet" href="/held-style.css"><p id="marker">Held</p><img src="/held-image.png"><script src="/held-script.js"></script>`,
        { "set-cookie": "held=3; Path=/" }
      )
    case "/held-choices":
      // A page of choices, which Chrome shows rather than follow its `Location`.
      return send(response, 300, "<p id=\"marker\">Choices</p><img src=\"/held-image.png\">", { location: "/" })
    case "/held-slow-body":
      // Headers at once, and the rest of the body past the connection's usual 30-second limit on a command.
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      response.write("<p id=\"marker\">Slow")
      setTimeout(() => response.end(" body</p>"), 31_000)
      return
    case "/plain-text":
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" })
      return response.end("Plain words, as sent")
    case "/slow-bytes":
      // A file's first kilobyte at once, and the rest past a command's usual 30-second limit.
      response.writeHead(200, { "content-type": "application/octet-stream" })
      response.write(Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), Buffer.alloc(1020)]))
      setTimeout(() => response.end(Buffer.alloc(1024)), 31_000)
      return
    case "/plain-attachment":
      response.writeHead(200, { "content-type": "text/plain", "content-disposition": "attachment; filename=a.txt" })
      return response.end("Words to save")
    case "/held-hop-1":
      response.writeHead(302, { location: "/held-hop-2", "set-cookie": "first=1; Path=/" })
      return response.end()
    case "/held-hop-2":
      response.writeHead(301, { location: "/held", "set-cookie": "second=2; Path=/" })
      return response.end()
    case "/missing":
      return send(response, 404, "<p id=\"marker\">Not found</p>")
    case "/streamed-slowly":
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      return writeSlowly(streamedParts, (part) => response.write(part), () => response.end())
    case "/streamed-slowly-gzipped": {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-encoding": "gzip" })
      const gzip = createGzip()
      gzip.pipe(response)
      // Flushed after each part, so that each goes out compressed as it is written.
      return writeSlowly(streamedParts, (part) => {
        gzip.write(part)
        gzip.flush()
      }, () => gzip.end())
    }
    case "/streamed-latin":
      // A body in Windows-1252, whose bytes are not its text's UTF-8.
      response.writeHead(200, { "content-type": "text/html; charset=windows-1252" })
      return response.end(Buffer.from("<!DOCTYPE html><title>Latin</title><p>Caf\xe9</p>", "latin1"))
    case "/streamed-framed":
      // A frame whose document ends long before the page's own.
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      response.write("<!DOCTYPE html><title>Framed</title><iframe src=\"/streamed-frame\"></iframe>")
      setTimeout(() => response.end("<p>After the frame</p>"), 500)
      return
    case "/streamed-frame":
      return send(response, 200, "<p>The frame</p>")
    case "/redirect":
      response.writeHead(302, { location: "/" })
      return response.end()
    case "/script-redirect":
      return send(response, 200, "<script>location.replace(\"/final\")</script>")
    case "/final":
      return send(response, 200, "<p id=\"marker\">Final</p>")
    case "/empty-403":
      response.writeHead(403)
      return response.end()
    case "/reset":
      // Refuses the request it has read by resetting the connection, as a site may.
      request.socket.resetAndDestroy()
      return
    case "/download":
      response.writeHead(200, { "content-type": "text/csv", "content-disposition": "attachment; filename=data.csv" })
      return response.end("a,b\n1,2\n")
    case "/script-download":
      return send(
        response,
        200,
        `<script>
const link = document.createElement("a")
link.href = URL.createObjectURL(new Blob(["download data"], { type: "text/plain" }))
link.download = "data.txt"
link.click()
</script>`
      )
    case "/never-loads":
      // The image never arrives, so the page never fires its load event.
      return send(response, 200, "<p id=\"marker\">Loading</p><img src=\"/hang\">")
    case "/hang":
      return
    case "/busy":
      // Asks for /busy-started, waiting for its answer, which never comes,
      // so the renderer's main thread never takes another command.
      return send(
        response,
        200,
        `<script>
const request = new XMLHttpRequest()
request.open("GET", "/busy-started", false)
request.send()
</script>`
      )
    case "/busy-started":
      return
    case "/scopes":
      return send(response, 200, `<script>${scopes}</script>`)
    case "/small.pdf": {
      // A PDF of one blank page, which a browser shows in its own viewer.
      const pdf = [
        "%PDF-1.4",
        "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj",
        "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj",
        "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj",
        "trailer<</Root 1 0 R>>",
        "%%EOF",
        ""
      ].join("\n")
      response.writeHead(200, { "content-type": "application/pdf", "content-length": Buffer.byteLength(pdf) })
      return response.end(pdf)
    }
    case "/first-script":
      // Keeps the timezone its first script saw, which a set-up made before it ran shows.
      return send(response, 200, `<script>${readTimezone}window.firstSeen = readTimezone()</script>`)
    case "/scopes-frame":
      // Answers its timezone when it loads, and again when asked.
      return send(
        response,
        200,
        `<script>${readTimezone}
const answer = () => parent.postMessage(readTimezone(), "*")
answer()
addEventListener("message", answer)
</script>`
      )
    case "/scopes-popup":
      return send(response, 200, `<script>${readTimezone}opener.postMessage(readTimezone(), "*")</script>`)
    case "/scopes-dedicated.js":
      return sendWorker(response, "postMessage(readTimezone())")
    case "/scopes-shared.js":
      return sendWorker(response, "onconnect = (event) => event.ports[0].postMessage(readTimezone())")
    case "/shared-reader.js":
      // A shared worker that answers each message on a port with its own id and its timezone as it reads it then.
      return sendWorker(
        response,
        `const id = crypto.randomUUID()
onconnect = (event) => {
  const port = event.ports[0]
  port.onmessage = () => port.postMessage({ id, zone: readTimezone() })
}`
      )
    case "/shared-reader-page":
      // `readShared()` asks the shared worker for its id and timezone, over this page's port to it.
      return send(
        response,
        200,
        `<script>const worker = new SharedWorker("/shared-reader.js")
window.readShared = () => new Promise((resolve) => {
  worker.port.onmessage = (event) => resolve(event.data)
  worker.port.postMessage("read")
})</script>`
      )
    case "/scopes-service.js":
      return sendWorker(response, "onmessage = (event) => event.ports[0].postMessage(readTimezone())")
    case "/reporting":
      // Reports its timezone, and a frame of the other site reports its own,
      // as `/report` requests. `addReportingFrame(site)` adds another such
      // frame, of `site`, such as a third site, in a process of its own.
      return send(
        response,
        200,
        `<script>${readTimezone}${reportTimezone("page")}${otherSite}
window.addReportingFrame = (site) => {
  const frame = document.createElement("iframe")
  frame.src = site + "/reporting-frame"
  document.body.append(frame)
}
addReportingFrame(otherSite)
</script>`
      )
    case "/reporting-frame":
      return send(response, 200, `<script>${readTimezone}${reportTimezone("frame")}</script>`)
    case "/held-frame-page":
      // A frame of the other site, whose script tells the server it ran.
      return send(
        response,
        200,
        `<script>${otherSite}
const frame = document.createElement("iframe")
frame.src = otherSite + "/held-frame"
document.body.append(frame)
</script>`
      )
    case "/held-frame":
      return send(response, 200, "<script>navigator.sendBeacon(\"/frame-ran\")</script>")
    case "/nested-worker":
      // `readNested()` starts a dedicated worker that starts one of its own, and reads the second's timezone.
      return send(
        response,
        200,
        `<script>window.readNested = () => new Promise((resolve) => {
  const outer = new Worker("/nested-outer.js")
  outer.onmessage = (event) => resolve(event.data)
})</script>`
      )
    case "/nested-outer.js":
      return sendWorker(response, "new Worker(\"/nested-inner.js\").onmessage = (event) => postMessage(event.data)")
    case "/nested-inner.js":
      return sendWorker(response, "postMessage(readTimezone())")
    case "/world":
      // Writes, every 20 milliseconds, each global the page did not have
      // when it loaded and each method of its console that changed, and counts its
      // checks, so that a test can wait for one made after its own work.
      return send(
        response,
        200,
        `<p id="marker">World</p><pre id="new-globals"></pre><iframe src="/world-frame"></iframe>
<script>
const known = new Set(Object.getOwnPropertyNames(window))
const methods = Object.fromEntries(Object.entries(console).filter(([, value]) => typeof value === "function"))
setInterval(() => {
  const added = Object.getOwnPropertyNames(window).filter((name) => !known.has(name))
  const changed = Object.keys(methods).filter((name) => console[name] !== methods[name])
  document.getElementById("new-globals").textContent = JSON.stringify([...added, ...changed.map((name) => "console." + name)])
  document.body.dataset.checks = String(Number(document.body.dataset.checks ?? 0) + 1)
}, 20)
</script>`
      )
    case "/world-watch":
      // A page and a frame of its own that each watch the lookups of their globals.
      return send(
        response,
        200,
        `<pre id="watched"></pre><iframe src="/world-watch-frame"></iframe>
<script>${watchLookups}</script>`
      )
    case "/world-watch-frame":
      return send(response, 200, `<pre id="watched"></pre><script>${watchLookups}</script>`)
    case "/dialogs":
      // Asks a confirm of its own, and has a frame of the other site ask one, each answer written here.
      return send(
        response,
        200,
        `<p id="answers"></p><script>${otherSite}
const answers = document.getElementById("answers")
addEventListener("message", (event) => { answers.textContent += " frame " + event.data })
answers.textContent = "page " + confirm("Go on?")
const frame = document.createElement("iframe")
frame.src = otherSite + "/dialogs-frame"
document.body.append(frame)
</script>`
      )
    case "/timed-alert":
      // How long its alert holds it, in milliseconds, as it reads its clock around it.
      return send(
        response,
        200,
        `<p id="held"></p><script>const start = performance.now(); alert("Wait"); document.getElementById("held").textContent = String(Math.round(performance.now() - start))</script>`
      )
    case "/dialogs-frame":
      return send(response, 200, `<script>parent.postMessage(String(confirm("Go on?")), "*")</script>`)
    case "/leaving":
      // Asks before the page is left, which a browser asks only once the page has had a person's input.
      return send(
        response,
        200,
        `<p id="marker">Leaving</p><script>addEventListener("beforeunload", (event) => { event.preventDefault(); event.returnValue = "" })</script>`
      )
    case "/world-frame":
      return send(response, 200, "<p id=\"marker\">Frame</p>")
    case "/other-site-frame":
      // `/world-frame` of the other site, which the page's load waits for.
      return send(
        response,
        200,
        `<p id="marker">Parent</p><script>${otherSite}
const frame = document.createElement("iframe")
frame.src = otherSite + "/world-frame"
document.body.append(frame)
</script>`
      )
    case "/shadow":
      // Web components with an open and a closed shadow root, next to
      // elements whose controls live in the browser's own shadow roots.
      return send(
        response,
        200,
        `<x-card><span slot="title">Open title</span><p>Open body</p></x-card>
<x-secret></x-secret>
<video controls></video><input value="typed">
<script>
customElements.define("x-card", class extends HTMLElement {
  constructor() {
    super()
    this.attachShadow({ mode: "open" }).innerHTML = "<h2><slot name=title></slot></h2><div><slot></slot></div>"
  }
})
customElements.define("x-secret", class extends HTMLElement {
  constructor() {
    super()
    this.attachShadow({ mode: "closed" }).innerHTML = "<p>Closed text</p>"
  }
})
</script>`
      )
    default:
      return send(response, 404, "")
  }
}

/**
 * A local web server for integration tests, on a free port until the scope
 * closes. It also acts as a plain HTTP proxy, recording in `proxied` every
 * URL requested through it. `received` records the target of every request.
 */
export const makeTestServer = Effect.gen(function*() {
  const proxied: Array<string> = []
  const received: Array<string> = []
  const server = yield* Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>>((resume) => {
      const created = createServer(route({ proxied, received, leaving: { landed: false, waiting: [] } }))
      created.listen(0, "127.0.0.1", () => resume(Effect.succeed(created)))
    }),
    (running) =>
      Effect.callback<void>((resume) => {
        running.closeAllConnections()
        running.close(() => resume(Effect.void))
      })
  )
  const address = server.address()
  if (address === null || typeof address === "string") return yield* Effect.die("The test server has no port")
  return { origin: `http://127.0.0.1:${address.port}`, proxied, received }
})

/**
 * A loopback port that nothing listens on. A port that was free a moment ago
 * can be given to the next listener that asks for any free port, a test's own
 * site among them, and then leads somewhere. The system gives listeners and
 * connections that ask for any port one from a range above 1023 by default,
 * and no test listens on this one, so it leads nowhere. Chrome allows it.
 */
export const unusedPort = 2
