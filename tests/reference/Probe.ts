// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The probe pages and scripts the parity harness serves. One reading
 * function runs in every scope: the page, a same-site and a cross-site frame,
 * and dedicated, shared and service workers. Each scope sends its reading
 * back by messages and the page posts them all to the fixture server, so the
 * harness reads nothing through DevTools. The function is source text, since
 * it runs in the browsers, and adds no global of its own.
 */

// The constructors whose prototypes' own property names make up the API
// surface, where they exist in a scope.
const constructors = [
  "AudioContext",
  "CSSStyleDeclaration",
  "Document",
  "DedicatedWorkerGlobalScope",
  "Element",
  "GPU",
  "GPUAdapter",
  "HTMLCanvasElement",
  "HTMLElement",
  "HTMLIFrameElement",
  "MediaDevices",
  "Navigator",
  "NavigatorUAData",
  "Notification",
  "OfflineAudioContext",
  "Performance",
  "Permissions",
  "PushManager",
  "RTCPeerConnection",
  "Screen",
  "ServiceWorkerContainer",
  "ServiceWorkerGlobalScope",
  "SharedWorkerGlobalScope",
  "Storage",
  "StorageManager",
  "WebGL2RenderingContext",
  "WebGLRenderingContext",
  "Window",
  "WorkerGlobalScope",
  "WorkerNavigator"
]

// Media queries a page answers from its device and preferences.
const queries = [
  "(pointer: fine)",
  "(pointer: coarse)",
  "(pointer: none)",
  "(any-pointer: fine)",
  "(any-pointer: coarse)",
  "(hover: hover)",
  "(any-hover: hover)",
  "(prefers-color-scheme: dark)",
  "(prefers-reduced-motion: reduce)",
  "(prefers-reduced-transparency: reduce)",
  "(prefers-contrast: more)",
  "(forced-colors: active)",
  "(inverted-colors: inverted)",
  "(monochrome)",
  "(color-gamut: srgb)",
  "(color-gamut: p3)",
  "(color-gamut: rec2020)",
  "(dynamic-range: high)",
  "(video-dynamic-range: high)",
  "(display-mode: browser)",
  "(display-mode: fullscreen)",
  "(orientation: landscape)",
  "(scripting: enabled)",
  "(update: fast)"
]

// The user agent client hints a page may ask for at high entropy.
const hints = [
  "architecture",
  "bitness",
  "brands",
  "formFactors",
  "fullVersionList",
  "mobile",
  "model",
  "platform",
  "platformVersion",
  "uaFullVersion",
  "wow64"
]

/** The reading function, as source text: an async function that returns what its scope sees. */
const read = `async () => {
  const g = globalThis
  const n = g.navigator
  const names = (list) => list.filter((name) => !/^\\d+$/.test(name)).sort()
  const constructors = ${JSON.stringify(constructors)}
  const surface = {
    global: names(Object.getOwnPropertyNames(g)),
    prototypes: Object.fromEntries(
      constructors
        .filter((name) => typeof g[name] === "function" && g[name].prototype)
        .map((name) => [name, names(Object.getOwnPropertyNames(g[name].prototype))])
    ),
    chrome: typeof g.chrome === "object" && g.chrome !== null ? names(Object.getOwnPropertyNames(g.chrome)) : null
  }
  const uaData = n.userAgentData
  const identity = {
    userAgent: n.userAgent,
    appVersion: n.appVersion,
    appName: n.appName,
    appCodeName: n.appCodeName,
    platform: n.platform,
    product: n.product,
    vendor: n.vendor ?? null,
    productSub: n.productSub ?? null,
    vendorSub: n.vendorSub ?? null,
    language: n.language,
    languages: [...n.languages],
    onLine: n.onLine,
    hardwareConcurrency: n.hardwareConcurrency,
    deviceMemory: n.deviceMemory ?? null,
    webdriver: n.webdriver ?? null,
    maxTouchPoints: n.maxTouchPoints ?? null,
    pdfViewerEnabled: n.pdfViewerEnabled ?? null,
    cookieEnabled: n.cookieEnabled ?? null,
    doNotTrack: n.doNotTrack ?? null,
    plugins: n.plugins
      ? [...n.plugins].map((plugin) => [plugin.name, plugin.filename, plugin.description, [...plugin].map((t) => t.type)])
      : null,
    mimeTypes: n.mimeTypes ? [...n.mimeTypes].map((type) => [type.type, type.suffixes]) : null,
    userAgentData: uaData
      ? {
        brands: uaData.brands,
        mobile: uaData.mobile,
        platform: uaData.platform,
        high: await uaData.getHighEntropyValues(${JSON.stringify(hints)})
      }
      : null
  }
  const noon = new Date(Date.UTC(2026, 0, 1, 12))
  const locale = {
    dateTimeFormat: Intl.DateTimeFormat().resolvedOptions(),
    numberFormat: Intl.NumberFormat().resolvedOptions(),
    collator: Intl.Collator().resolvedOptions(),
    pluralRules: new Intl.PluralRules().resolvedOptions(),
    offsets: [Date.UTC(2026, 0, 1), Date.UTC(2026, 6, 1)].map((time) => new Date(time).getTimezoneOffset()),
    dateString: noon.toString(),
    localeString: noon.toLocaleString(),
    number: (1234567.891).toLocaleString()
  }
  const native = {}
  const functions = {
    fetch: g.fetch,
    setTimeout: g.setTimeout,
    toString: Function.prototype.toString,
    getHighEntropyValues: uaData && uaData.getHighEntropyValues,
    query: n.permissions && n.permissions.query,
    matchMedia: g.matchMedia,
    getContext: g.HTMLCanvasElement && g.HTMLCanvasElement.prototype.getContext
  }
  for (const [name, fn] of Object.entries(functions)) {
    native[name] = typeof fn === "function" ? Function.prototype.toString.call(fn) : null
  }
  const navigatorPrototype = Object.getPrototypeOf(n)
  for (const name of ["userAgent", "platform", "webdriver", "languages", "hardwareConcurrency", "deviceMemory"]) {
    const descriptor = Object.getOwnPropertyDescriptor(navigatorPrototype, name)
    native["get " + name] = descriptor && descriptor.get ? Function.prototype.toString.call(descriptor.get) : null
  }
  let stack = null
  try {
    null.x
  } catch (error) {
    stack = String(error.stack).split("\\n").slice(0, 3).map((line) => line.replace(/\\(?https?:\\/\\/[^\\s)]+\\)?/g, "LOCATION"))
  }
  const geometry = typeof g.matchMedia === "function"
    ? {
      screen: {
        width: g.screen.width,
        height: g.screen.height,
        availWidth: g.screen.availWidth,
        availHeight: g.screen.availHeight,
        availLeft: g.screen.availLeft ?? null,
        availTop: g.screen.availTop ?? null,
        colorDepth: g.screen.colorDepth,
        pixelDepth: g.screen.pixelDepth,
        orientation: g.screen.orientation ? [g.screen.orientation.type, g.screen.orientation.angle] : null,
        isExtended: g.screen.isExtended ?? null
      },
      window: {
        innerWidth: g.innerWidth,
        innerHeight: g.innerHeight,
        outerWidth: g.outerWidth,
        outerHeight: g.outerHeight,
        screenX: g.screenX,
        screenY: g.screenY,
        devicePixelRatio: g.devicePixelRatio,
        visualViewport: g.visualViewport
          ? [g.visualViewport.width, g.visualViewport.height, g.visualViewport.scale]
          : null
      },
      media: Object.fromEntries(${JSON.stringify(queries)}.map((query) => [query, g.matchMedia(query).matches]))
    }
    : null
  return { identity, surface, locale, native, stack, geometry }
}`

// Waits for the document to finish loading, so that its geometry is settled.
const loaded =
  `new Promise((resolve) => document.readyState === "complete" ? resolve() : addEventListener("load", () => resolve(), { once: true }))`

/**
 * The probe page for the run `run`. It reads the page itself, then each
 * frame and worker in turn; it then makes a `fetch`, an XHR and a WebSocket
 * connection, for their request headers; and last posts every reading to
 * `/report`, or the error that stopped it. Its style sheet loads a web font.
 */
export const page = (run: string) =>
  `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Probe</title>
<link rel="stylesheet" href="/style.css?run=${run}">
<script src="/script.js?run=${run}"></script>
</head><body><p>Probe</p><img src="/image.svg?run=${run}" alt="">
<script>
(async () => {
  const read = ${read}
  await ${loaded}
  const results = { main: await read() }
  const frame = (url) => new Promise((resolve) => {
    const element = document.createElement("iframe")
    const listener = (event) => {
      if (event.source !== element.contentWindow) return
      removeEventListener("message", listener)
      resolve(event.data)
    }
    addEventListener("message", listener)
    element.src = url
    document.body.append(element)
  })
  results.sameSiteFrame = await frame("/frame?run=${run}")
  results.crossSiteFrame = await frame("http://localhost:" + location.port + "/frame?run=${run}")
  results.dedicatedWorker = await new Promise((resolve) => {
    const worker = new Worker("/worker.js?run=${run}")
    worker.onmessage = (event) => resolve(event.data)
  })
  results.sharedWorker = await new Promise((resolve) => {
    const worker = new SharedWorker("/shared.js?run=${run}")
    worker.port.onmessage = (event) => resolve(event.data)
    worker.port.start()
  })
  results.serviceWorker = await (async () => {
    await navigator.serviceWorker.register("/sw.js?run=${run}")
    const registration = await navigator.serviceWorker.ready
    return new Promise((resolve) => {
      navigator.serviceWorker.addEventListener("message", (event) => resolve(event.data), { once: true })
      registration.active.postMessage("read")
    })
  })()
  await fetch("/fetch?run=${run}")
  await new Promise((resolve) => {
    const request = new XMLHttpRequest()
    request.onloadend = resolve
    request.open("GET", "/xhr?run=${run}")
    request.send()
  })
  await new Promise((resolve) => {
    const socket = new WebSocket("ws://" + location.host + "/socket?run=${run}")
    socket.onopen = () => socket.close()
    socket.onclose = resolve
  })
  return results
})().then(
  (results) => fetch("/report?run=${run}", { method: "POST", body: JSON.stringify({ results }) }),
  (error) => fetch("/report?run=${run}", { method: "POST", body: JSON.stringify({ error: String(error && error.stack || error) }) })
)
</script></body></html>`

// Waits, for up to two seconds, until a frame knows its size: a cross-site
// frame renders in a process of its own, which learns its size from the page
// a moment after it loads.
const sized = `(async () => {
  for (let tries = 0; tries < 120 && innerWidth === 0; tries++) {
    await new Promise((resolve) => requestAnimationFrame(resolve))
  }
})()`

/**
 * A frame that loads the page's subresources, reads itself once it knows its
 * size, makes a `fetch` and an XHR, and sends the reading to the page. The
 * cross-site frame's requests carry no client hints, which the page has not
 * delegated to it.
 */
export const frame = (run: string) =>
  `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Frame</title>
<link rel="stylesheet" href="/style.css?run=${run}">
<script src="/script.js?run=${run}"></script>
</head><body><p>Frame</p><img src="/image.svg?run=${run}" alt=""><script>
(async () => {
  const read = ${read}
  await ${loaded}
  await ${sized}
  const reading = await read()
  await fetch("/fetch?run=${run}")
  await new Promise((resolve) => {
    const request = new XMLHttpRequest()
    request.onloadend = resolve
    request.open("GET", "/xhr?run=${run}")
    request.send()
  })
  parent.postMessage(reading, "*")
})()
</script></body></html>`

/** A page whose response asks for critical client hints, for its request headers alone. */
export const critical =
  `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Critical</title></head><body></body></html>`

/** A dedicated worker that reads itself and sends the reading to the page. */
export const dedicatedWorker = `(async () => {
  const read = ${read}
  postMessage(await read())
})()`

/** A shared worker that reads itself for each page that connects. */
export const sharedWorker = `(() => {
  const read = ${read}
  addEventListener("connect", (event) => {
    const port = event.ports[0]
    read().then((reading) => port.postMessage(reading))
  })
})()`

/** A service worker that reads itself when a page asks. */
export const serviceWorker = `(() => {
  const read = ${read}
  addEventListener("message", (event) => {
    read().then((reading) => event.source.postMessage(reading))
  })
})()`
