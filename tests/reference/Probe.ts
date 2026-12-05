// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The probe pages and scripts the parity harness serves. One reading
 * function runs in every scope: the page, a same-site and a cross-site frame,
 * and dedicated, shared and service workers. Each scope sends its reading
 * back by messages and the page posts them all to the fixture server, so the
 * harness reads nothing through DevTools. The function is source text, since
 * it runs in the browsers, and adds no global of its own. Fonts, graphics,
 * media and sound are read by the Persona acceptance tests' own code, so the
 * two read the same values.
 */
import { readMedia, readScope, readSound } from "../persona/Site.ts"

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

// Permissions a page may query, each answered with its state or the name of
// the error that refused it.
const permissionNames = [
  "accelerometer",
  "background-fetch",
  "background-sync",
  "camera",
  "captured-surface-control",
  "clipboard-read",
  "clipboard-write",
  "display-capture",
  "fullscreen",
  "geolocation",
  "gyroscope",
  "idle-detection",
  "keyboard-lock",
  "local-fonts",
  "local-network-access",
  "magnetometer",
  "microphone",
  "midi",
  "nfc",
  "notifications",
  "payment-handler",
  "periodic-background-sync",
  "persistent-storage",
  "pointer-lock",
  "push",
  "screen-wake-lock",
  "speaker-selection",
  "storage-access",
  "system-wake-lock",
  "top-level-storage-access",
  "web-app-installation",
  "window-management"
]

// Key systems a page may ask for, Widevine and Clear Key among them, each
// answered with the configuration it grants, as one JSON value, or the name
// of the error that refused it.
const keySystemNames = [
  "com.widevine.alpha",
  "org.w3.clearkey",
  "com.microsoft.playready",
  "com.microsoft.playready.recommendation",
  "com.apple.fps"
]

// CSS a window may support, recent or behind flags, so that features turned
// on or off show.
const cssFeatures = [
  "anchor-name: --a",
  "position-area: top",
  "field-sizing: content",
  "text-wrap: pretty",
  "interpolate-size: allow-keywords",
  "reading-flow: grid-order",
  "corner-shape: squircle",
  "view-transition-class: a",
  "scroll-marker-group: after",
  "scroll-target-group: auto",
  "timeline-scope: --a",
  "animation-timeline: scroll()",
  "overlay: auto",
  "transition-behavior: allow-discrete",
  "font-size-adjust: from-font",
  "text-box: trim-both cap alphabetic",
  "dynamic-range-limit: standard",
  "color: contrast-color(red)",
  "color: color-mix(in srgb, red, blue)",
  "width: calc-size(auto, size)",
  "width: calc(sibling-index() * 1px)",
  "width: if(media(width > 1px): 1px)",
  "width: progress(1px from 0px to 2px)",
  "selector(:has(a))",
  "selector(::scroll-button(*))",
  "selector(:open)",
  "selector(::picker(select))",
  "selector(:state(a))",
  "selector(::details-content)",
  "selector(:heading)"
]

/**
 * What getUserMedia answers, as source text: a function of a scope's media
 * devices, constraints and a bound in milliseconds, which resolves to the
 * name of the error it rejects with, to "allowed", or to "pending" once the
 * bound passes without an answer, as when a headful window waits for a person
 * to allow a device.
 */
export const askUserMedia = `(mediaDevices, constraints, bound) =>
  Promise.race([
    mediaDevices.getUserMedia(constraints).then((stream) => {
      stream.getTracks().forEach((track) => track.stop())
      return "allowed"
    }, (error) => error.name),
    new Promise((resolve) => setTimeout(() => resolve("pending"), bound))
  ])`

/**
 * What a call gives within a bound, as source text: a function of the call,
 * a function that starts it, and a bound in milliseconds. It resolves to the
 * call's answer as a string, or "created" for an object, to the name and
 * message of the error it rejects with, to the same after "threw" when the
 * call throws instead, or to "pending" once the bound passes without one.
 */
export const answerWithin = `(start, bound) => {
  const describe = (error) => error.name + ": " + error.message
  let answer
  try {
    answer = Promise.resolve(start())
  } catch (error) {
    return Promise.resolve("threw " + describe(error))
  }
  return Promise.race([
    answer.then((value) => typeof value === "object" && value !== null ? "created" : String(value), describe),
    new Promise((resolve) => setTimeout(() => resolve("pending"), bound))
  ])
}`

/**
 * What an interface of the on-device model answers, as source text: a
 * function of the interface, such as `LanguageModel` or `Summarizer`, and a
 * bound in milliseconds. It asks for the model's availability and for a
 * session, with no user activation, each read as `answerWithin` reads a
 * call, as when a browser waits for a model manifest it cannot download.
 */
export const askOnDeviceModel = `(model, bound) => {
  const within = (start) => (${answerWithin})(start, bound)
  return Promise.all([within(() => model.availability()), within(() => model.create())])
    .then(([availability, create]) => ({ availability, create }))
}`

/**
 * A battery's state as the probe compares it, as source text: a function of a
 * battery manager. Whether it charges is kept, and its measurements, which a
 * host on battery changes between one browser's run and the next, are kept
 * as their kinds: a level of 1 or partial, and each time 0, Infinity or an
 * estimate. A host on mains power reads 1, 0 and Infinity, as every browser
 * reports without a battery.
 */
export const batteryState = `(battery) => {
  const time = (value) => value === 0 ? 0 : value === Infinity ? "Infinity" : "estimate"
  return {
    charging: battery.charging,
    level: battery.level === 1 ? 1 : "partial",
    chargingTime: time(battery.chargingTime),
    dischargingTime: time(battery.dischargingTime)
  }
}`

/**
 * How long the fastest of 20 batches of 100 calls of `access` takes, each
 * call given its index in turn, by `now`, a clock in milliseconds: the host's
 * load slows some batches, while none goes faster than the cost of each call.
 */
export const fastestBatch = `(access, now) => {
  let least = Infinity
  for (let batch = 0; batch < 20; batch++) {
    const started = now()
    for (let index = batch * 100; index < batch * 100 + 100; index++) access(index)
    least = Math.min(least, now() - started)
  }
  return least
}`

// The public half of a P-256 key pair made once for the probe, whose private
// half was never kept: a push subscription needs an application server's key,
// and none is ever used.
const applicationServerKey = "BAza77Fs56m3GqYqlyBILTSUyYV-23EUPZGTkI1vVeJTtRLcK8hxF3D2lYASXdWz2kNWCqTDgmK_JGHDuI4_oXw"

/** The sizes of the cacheable responses the probe loads twice, in MiB. */
const cacheSizes = [1, 4, 8, 16, 32]

/**
 * What the profile shows a page, which an off-the-record one shows
 * differently:
 * - what a notification permission request answers, and whether at once,
 *   within half a second, or after a delay, asked first, while the origin's
 *   permission is fresh; or "pending" after five seconds without an answer;
 * - its storage quota and persistence;
 * - what a push subscription attempt answers within five seconds;
 * - which sizes of a cacheable response its HTTP cache keeps, each loaded
 *   twice and kept when the second load is the first's response, by the
 *   number the fixture gave it;
 * - how many bytes of usage 5 MiB of random bytes add in Cache Storage, and
 *   in 20 IndexedDB values, which compare exactly, since the same browser
 *   and host account for them the same way each time;
 * - whether the fastest of 20 batches of 100 synchronous OPFS writes of
 *   4 KiB takes less than 5 ms, in a dedicated worker, and the fastest of as
 *   many batches of reads less than 1 ms (`fastestBatch`). Measured on the
 *   build server, a regular profile's fastest batches, on disk, took at most
 *   2.0 ms for writes and 0.1 for reads, even beside a build with every CPU
 *   busy; an off-the-record one's, kept in memory, at least 7.8 and 3.9,
 *   since each access crosses to the browser process, and load only slows
 *   them. The fastest batch is slowed only if the host slows all twenty,
 *   where any one slowed a whole run: there, beside other work, 2000 writes
 *   took up to 190 ms, and a flush, which waits for the disk, up to 105;
 * - the platforms the page's `beforeinstallprompt` event offered, which a
 *   regular profile fires for the page and its manifest soon after it loads,
 *   or "never" five seconds after the other profile readings finish.
 */
const readProfile = (run: string) =>
  `async () => {
  const bounded = (promise) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve("pending"), 5000))])
  const asked = performance.now()
  const permission = await bounded(Notification.requestPermission())
  const notification = {
    answer: permission,
    when: permission === "pending" ? "pending" : performance.now() - asked < 500 ? "at once" : "after a delay"
  }
  const estimate = await navigator.storage.estimate()
  const registration = await navigator.serviceWorker.ready
  const push = await Promise.race([
    registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: ${
    JSON.stringify(applicationServerKey)
  } })
      .then((subscription) => subscription.unsubscribe().then(() => "subscribed"), (error) => error.name),
    new Promise((resolve) => setTimeout(() => resolve("pending"), 5000))
  ])
  const cache = {}
  for (const size of ${JSON.stringify(cacheSizes)}) {
    const load = async () => {
      const response = await fetch("/cache/" + size + "?run=${run}")
      await response.arrayBuffer()
      return response.headers.get("x-serial")
    }
    cache[size + " MiB"] = (await load()) === (await load())
  }
  const random = (size) => {
    const bytes = new Uint8Array(size)
    for (let at = 0; at < size; at += 65536) crypto.getRandomValues(bytes.subarray(at, at + 65536))
    return bytes
  }
  const usage = async () => (await navigator.storage.estimate()).usage
  const beforeCache = await usage()
  await (await caches.open("probe")).put("/cached-entry", new Response(random(5 * 1024 * 1024)))
  const afterCache = await usage()
  const database = await new Promise((resolve, reject) => {
    const opening = indexedDB.open("probe", 1)
    opening.onupgradeneeded = () => opening.result.createObjectStore("values")
    opening.onsuccess = () => resolve(opening.result)
    opening.onerror = () => reject(opening.error)
  })
  await new Promise((resolve, reject) => {
    const transaction = database.transaction("values", "readwrite")
    for (let index = 0; index < 20; index++) transaction.objectStore("values").put(random(256 * 1024), index)
    transaction.oncomplete = resolve
    transaction.onerror = () => reject(transaction.error)
  })
  database.close()
  const storage = { cacheStorage: afterCache - beforeCache, indexedDb: (await usage()) - afterCache }
  const file = await (await navigator.storage.getDirectory()).getFileHandle("probe", { create: true })
  const opfs = await new Promise((resolve, reject) => {
    const worker = new Worker(URL.createObjectURL(new Blob([\`onmessage = async (event) => {
      const handle = await event.data.createSyncAccessHandle()
      const block = new Uint8Array(4096).fill(1)
      const fastest = ${fastestBatch}
      const clock = () => performance.now()
      const writes = fastest((index) => handle.write(block, { at: index * 4096 }), clock)
      const reads = fastest((index) => handle.read(block, { at: index * 4096 }), clock)
      handle.close()
      postMessage({ writesWithin5ms: writes < 5, readsWithin1ms: reads < 1 })
    }\`])))
    worker.onmessage = (event) => resolve(event.data)
    worker.onerror = (event) => reject(new Error(event.message))
    worker.postMessage(file)
  })
  const installPrompt = await Promise.race([offered, new Promise((resolve) => setTimeout(() => resolve("never"), 5000))])
  return {
    notification,
    quota: estimate.quota,
    persisted: await navigator.storage.persisted(),
    push,
    cache,
    storage,
    opfs,
    installPrompt
  }
}`

/**
 * The largest n up to 2^20 at which `attempt(n)` runs, by doubling and then
 * halving, where it fails as running out of stack does: with a RangeError, or
 * a SyntaxError, which V8 raises for a regular expression that runs out. Any
 * other error is thrown on.
 */
export const deepest = `(attempt) => {
  const fits = (n) => {
    try {
      attempt(n)
      return true
    } catch (error) {
      // By name, which holds for an error of another realm too.
      if (error !== null && typeof error === "object" && ["RangeError", "SyntaxError"].includes(error.name)) return false
      throw error
    }
  }
  let low = 0
  let high = 1
  while (high <= 1048576 && fits(high)) {
    low = high
    high *= 2
  }
  if (high > 1048576) return low
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2)
    if (fits(middle)) low = middle
    else high = middle
  }
  return low
}`

/**
 * How deeply a script can nest each of these before the browser runs out of
 * stack: code of several shapes in V8's parser, groups in a regular
 * expression, and objects that structuredClone copies. A page reads them
 * without any permission, and they follow how the browser was compiled,
 * since every level is a native call whose frame the compiler sized, so a
 * build optimized otherwise than Chrome reads otherwise. JavaScript's own
 * recursion is left out: its depth moves by thousands from one try to the
 * next in the same browser, with the tier the JIT has a function at.
 */
export const readLimits = `() => {
  const deepest = ${deepest}
  const tick = String.fromCharCode(96)
  const parses = (make) => deepest((n) => new Function(make(n)))
  const nested = (n) => {
    let value = {}
    for (let i = 0; i < n; i++) value = { a: value }
    return value
  }
  return {
    array: parses((n) => "return " + "[".repeat(n) + "]".repeat(n)),
    parentheses: parses((n) => "return " + "(".repeat(n) + "1" + ")".repeat(n)),
    object: parses((n) => "return " + "{a:".repeat(n) + "1" + "}".repeat(n)),
    functionBodies: parses((n) => "function f(){".repeat(n) + "}".repeat(n)),
    template: parses((n) => "return " + (tick + "$" + "{").repeat(n) + "1" + ("}" + tick).repeat(n)),
    unary: parses((n) => "return " + "!".repeat(n) + "1"),
    arrayInParentheses: parses((n) => "return " + "[(".repeat(n) + "1" + ")]".repeat(n)),
    regexpGroups: deepest((n) => new RegExp("(?:".repeat(n) + "a" + ")".repeat(n)).test("a")),
    structuredClone: deepest((n) => structuredClone(nested(n)))
  }
}`

/** The reading function, as source text: an async function that returns what its scope sees. */
const read = `async () => {
  ${readScope}
  ${readSound}
  ${readMedia}
  // A window's sound, started first and collected last. Its voices are read
  // once they stop changing for a second, or after three seconds, which a
  // host without a speech service waits out in every window.
  const sound = typeof document === "undefined" ? null : readSound(false, 3000)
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
  const inWindow = typeof document !== "undefined"
  const permissions = {}
  for (const name of n.permissions ? ${JSON.stringify(permissionNames)} : []) {
    try {
      permissions[name] = (await n.permissions.query(name === "push" ? { name, userVisibleOnly: true } : { name })).state
    } catch (error) {
      permissions[name] = error.name
    }
  }
  const features = inWindow
    ? Object.fromEntries(${JSON.stringify(cssFeatures)}.map((feature) => [feature, CSS.supports(feature)]))
    : null
  const keySystems = {}
  for (const keySystem of typeof n.requestMediaKeySystemAccess === "function" ? ${
  JSON.stringify(keySystemNames)
} : []) {
    try {
      const access = await n.requestMediaKeySystemAccess(keySystem, [{
        initDataTypes: ["cenc"],
        audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"' }],
        videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }]
      }])
      keySystems[keySystem] = "granted " + JSON.stringify(access.getConfiguration())
    } catch (error) {
      keySystems[keySystem] = error.name
    }
  }
  // What getUserMedia answers for audio and for video, asked within five
  // seconds in each window, the cross-site frame included, to which the page
  // delegates no device.
  const askUserMedia = ${askUserMedia}
  const userMedia = inWindow
    ? { audio: await askUserMedia(n.mediaDevices, { audio: true }, 5000), video: await askUserMedia(n.mediaDevices, { video: true }, 5000) }
    : null
  // What the on-device model answers within five seconds, in each window,
  // through two of the interfaces that share it, asked together.
  const askOnDeviceModel = ${askOnDeviceModel}
  const onDeviceModel = inWindow
    ? Object.fromEntries(await Promise.all([["languageModel", g.LanguageModel], ["summarizer", g.Summarizer]].map(
      async ([name, model]) => [name, typeof model === "function" ? await askOnDeviceModel(model, 5000) : null]
    )))
    : null
  const battery = typeof n.getBattery === "function" ? await n.getBattery() : null
  const surfaceOf = (width, height) =>
    inWindow ? Object.assign(document.createElement("canvas"), { width, height }) : new OffscreenCanvas(width, height)
  // A canvas with text in two families, an emoji, a gradient and a blend,
  // and a WebGL triangle shaded by position, each as a hash of its pixels.
  const render = {}
  {
    const context = surfaceOf(280, 60).getContext("2d")
    context.fillStyle = "#f60"
    context.fillRect(125, 1, 62, 20)
    context.fillStyle = "#069"
    context.font = "15px sans-serif"
    context.fillText("Xrio parity, \\u00e9 \\u{1F600}", 2, 15)
    context.fillStyle = "rgba(102, 204, 0, 0.7)"
    context.font = "18px serif"
    context.fillText("Cwm fjordbank glyphs vext quiz", 4, 45)
    const gradient = context.createRadialGradient(240, 30, 2, 240, 30, 28)
    gradient.addColorStop(0, "#ff0")
    gradient.addColorStop(1, "#00f")
    context.fillStyle = gradient
    context.beginPath()
    context.arc(240, 30, 28, 0, Math.PI * 2)
    context.fill()
    context.globalCompositeOperation = "multiply"
    context.fillStyle = "#f2f"
    context.fillRect(200, 10, 60, 40)
    render.canvas = await hash(context.getImageData(0, 0, 280, 60).data)
  }
  {
    const gl = surfaceOf(64, 64).getContext("webgl", { preserveDrawingBuffer: true })
    render.webgl = null
    if (gl) {
      const shader = (kind, source) => {
        const compiled = gl.createShader(kind)
        gl.shaderSource(compiled, source)
        gl.compileShader(compiled)
        return compiled
      }
      const program = gl.createProgram()
      gl.attachShader(program, shader(gl.VERTEX_SHADER, "attribute vec2 p;varying vec2 v;void main(){v=p;gl_Position=vec4(p,0.,1.);}"))
      gl.attachShader(program, shader(gl.FRAGMENT_SHADER, "precision highp float;varying vec2 v;void main(){gl_FragColor=vec4(sin(v.x*7.),cos(v.y*5.),fract(v.x*v.y*3.),1.);}"))
      gl.linkProgram(program)
      gl.useProgram(program)
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.9, -0.8, 0.85, -0.6, 0.1, 0.95]), gl.STATIC_DRAW)
      const position = gl.getAttribLocation(program, "p")
      gl.enableVertexAttribArray(position)
      gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0)
      gl.clearColor(0.1, 0.2, 0.3, 1)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      const pixels = new Uint8Array(64 * 64 * 4)
      gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
      render.webgl = await hash(pixels)
      gl.getExtension("WEBGL_lose_context")?.loseContext()
    }
  }
  // The first element of an XSLT result, which Chromium's default precedes
  // with a warning banner and Chrome's stable configuration does not.
  const xsltFirst = () => {
    const parser = new DOMParser()
    const processor = new XSLTProcessor()
    processor.importStylesheet(parser.parseFromString(
      '<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"><xsl:output method="html"/>' +
        '<xsl:template match="/"><html><body><p>result</p></body></html></xsl:template></xsl:stylesheet>',
      "application/xml"
    ))
    return processor.transformToDocument(parser.parseFromString("<root/>", "application/xml")).body?.firstElementChild
      ?.localName ?? null
  }
  const values = {
    fonts: await readFonts(),
    elementFonts: inWindow ? readElementFonts() : null,
    graphics: { webgl: readWebGl("webgl"), webgl2: readWebGl("webgl2"), webgpu: await readWebGpu() },
    accentColor: inWindow ? accentColor() : null,
    render,
    media: await readMedia(false),
    userMedia,
    onDeviceModel,
    // Encrypted Media Extensions exist only in windows.
    keySystems: typeof n.requestMediaKeySystemAccess === "function" ? keySystems : null,
    // The settled voices, without how many there were at first and how many
    // changes brought them, which depend on how fast the speech service starts.
    sound: await (sound && sound.then(({ voices, ...rest }) => ({ ...rest, voices: voices.list }))),
    permissions: n.permissions ? permissions : null,
    notification: typeof Notification === "function" ? Notification.permission : null,
    features,
    battery: battery ? (${batteryState})(battery) : null,
    connection: n.connection ? { saveData: n.connection.saveData, type: n.connection.type ?? null } : null,
    // Whether the page's origin may run unload handlers, and an XSLT result.
    unload: inWindow && document.featurePolicy ? document.featurePolicy.allowsFeature("unload") : null,
    xslt: typeof XSLTProcessor === "function" ? xsltFirst() : null,
    limits: (${readLimits})()
  }
  return { identity, surface, locale, native, stack, geometry, values }
}`

// Waits for the document to finish loading, so that its geometry is settled.
const loaded =
  `new Promise((resolve) => document.readyState === "complete" ? resolve() : addEventListener("load", () => resolve(), { once: true }))`

/**
 * Adds a frame of `url` to the page, and resolves with the first message the
 * frame posts. The frame is laid out before it loads, by reading its
 * rectangle: a frame's document takes its element's size as it commits only
 * if the element is laid out by then, and its subresource requests send that
 * size as client hints, so a document that commits before the page's next
 * layout, which load decides, would send 0.
 */
export const addFrame = `(url) => new Promise((resolve) => {
  const element = document.createElement("iframe")
  const listener = (event) => {
    if (event.source !== element.contentWindow) return
    removeEventListener("message", listener)
    resolve(event.data)
  }
  addEventListener("message", listener)
  document.body.append(element)
  element.getBoundingClientRect()
  element.src = url
})`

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
<link rel="manifest" href="/manifest.json?run=${run}">
<script src="/script.js?run=${run}"></script>
</head><body><p>Probe</p><img src="/image.svg?run=${run}" alt="">
<script>
// Listened for from the start: the browser fires it once, after the page loads.
const offered = new Promise((resolve) => {
  addEventListener("beforeinstallprompt", (event) => resolve(event.platforms.join(", ")), { once: true })
});
(async () => {
  const read = ${read}
  await ${loaded}
  const results = { main: await read() }
  const frame = ${addFrame}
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
  results.profile = await (${readProfile(run)})()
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
