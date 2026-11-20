// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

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
 * Reports, as `/report?from=<from>&zone=<timezone>&when=<event>`, the timezone
 * of the document it runs in: every millisecond while it changes, every 10
 * milliseconds anyway, and when the document is hidden and unloaded.
 */
const reportTimezone = (from: string) => `
const report = (when) =>
  navigator.sendBeacon("/report?" + new URLSearchParams({ from: ${JSON.stringify(from)}, zone: readTimezone(), when }))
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
 * `resize` event and each other size it reads on any frame after, so that a
 * test can tell whether anything changed what the page's scripts read.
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
const changed = (what) => { document.getElementById("resized").textContent += what + ";" }
document.getElementById("viewport").textContent = first
addEventListener("resize", () => changed("resize " + size()))
const watch = () => { if (size() !== first) changed(size()); requestAnimationFrame(watch) }
requestAnimationFrame(watch)
</script>`

/**
 * A page 3,000 CSS pixels tall that writes in `#heard` each event it gets of
 * its window's and its `visualViewport`'s size, with the sizes it then
 * reads, and each `change` of its media queries, with what the query then
 * matches, so that a test can tell what drawing it fired at the page. One
 * query, of the reduced motion the page prefers, is of nothing a size
 * changes. Two frames after it loads, by when the events of its own first
 * layout have reached it, it writes in `#settled` the same sizes and what
 * each query matches. It runs a frame loop, which keeps a whole-page
 * capture from laying it out for a frame at one pixel by one, as a still
 * page now and then is, which would add events of that size.
 */
const listens = `<style>body { margin: 0 } p { position: absolute; top: 0; margin: 0 }</style>
<div style="height: 3000px"></div><p id="heard"></p><p id="settled"></p>
<script>
const queries = ["(max-width: 10px)", "(orientation: portrait)", "(prefers-reduced-motion: reduce)"]
const lists = queries.map((query) => matchMedia(query))
const sizes = () => [innerWidth, innerHeight, devicePixelRatio, visualViewport.width, visualViewport.height].join(" ")
const heard = (what) => { document.getElementById("heard").textContent += what + ";" }
addEventListener("resize", () => heard("resize " + sizes()))
visualViewport.addEventListener("resize", () => heard("visualViewport resize " + sizes()))
for (const list of lists) list.addEventListener("change", () => heard("change " + list.media + " " + list.matches))
addEventListener("load", () => requestAnimationFrame(() => requestAnimationFrame(() => {
  document.getElementById("settled").textContent = [sizes(), ...lists.map((list) => list.media + " " + list.matches)].join(";")
})))
const frame = () => requestAnimationFrame(frame)
frame()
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

/** What the test server records: the URLs asked of it as a proxy, and the target of every request. */
interface Records {
  readonly proxied: Array<string>
  readonly received: Array<string>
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
 * there too.
 */
const input =
  `<style>body { margin: 0 } button, input, a { display: block; margin: 4px } iframe { height: 60px }</style>
<pre id="log" style="position: fixed; top: 0; right: 0; width: 400px; height: 300px; overflow: hidden; margin: 0"></pre>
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
const box = document.getElementById("box")
box.addEventListener("scroll", () => logInput("scrolled box " + box.scrollTop))
const wide = document.getElementById("wide")
wide.addEventListener("scroll", () => logInput("scrolled wide " + wide.scrollLeft))
const other = document.createElement("iframe")
other.id = "other"
other.src = otherSite + "/input-frame"
document.body.append(other)
</script>`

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
  switch (target) {
    case "/":
      return send(response, 200, "<p id=\"marker\">Home</p>")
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
      const created = createServer(route({ proxied, received }))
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
