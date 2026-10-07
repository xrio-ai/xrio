// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

/** What one scope reads about its browser. */
const ScopeReport = Schema.Struct({
  hardwareConcurrency: Schema.Number,
  deviceMemory: Schema.NullOr(Schema.Number),
  cpuPerformance: Schema.NullOr(Schema.Number),
  platform: Schema.String,
  userAgent: Schema.String,
  appVersion: Schema.String,
  userAgentData: Schema.NullOr(Schema.Struct({
    platform: Schema.String,
    mobile: Schema.Boolean,
    platformVersion: Schema.String,
    architecture: Schema.String,
    bitness: Schema.String,
    wow64: Schema.Boolean
  })),
  language: Schema.String,
  languages: Schema.Array(Schema.String),
  timeZone: Schema.String,
  locale: Schema.String,
  fonts: Schema.Struct({
    /** The families of `measuredFamilies` that change the width of text set in them. */
    measured: Schema.Array(Schema.String),
    /** The families of `loadedFamilies` that `local()` loads. */
    loaded: Schema.Array(Schema.String),
    /** The width of a test string in each generic family and each measured family alone. */
    widths: Schema.Record(Schema.String, Schema.Number)
  }),
  /** Only windows have a screen and pointer input; workers read null. */
  view: Schema.NullOr(Schema.Struct({
    width: Schema.Number,
    height: Schema.Number,
    availWidth: Schema.Number,
    availHeight: Schema.Number,
    colorDepth: Schema.Number,
    pixelDepth: Schema.Number,
    devicePixelRatio: Schema.Number,
    maxTouchPoints: Schema.Number,
    pointer: Schema.NullOr(Schema.String),
    hover: Schema.Boolean,
    availLeft: Schema.Number,
    availTop: Schema.Number,
    colorGamuts: Schema.Array(Schema.String),
    highDynamicRange: Schema.Boolean,
    screenX: Schema.Number,
    screenY: Schema.Number,
    outerWidth: Schema.Number,
    outerHeight: Schema.Number,
    innerWidth: Schema.Number,
    innerHeight: Schema.Number,
    colorScheme: Schema.String,
    reducedMotion: Schema.Boolean,
    reducedTransparency: Schema.Boolean,
    accentColor: Schema.String,
    deviceSizeMatches: Schema.Boolean,
    resolutionMatches: Schema.Boolean,
    colorBits: Schema.NullOr(Schema.Number),
    /** The fonts that elements, rather than a canvas, set text in. */
    fonts: Schema.Struct({
      measured: Schema.Array(Schema.String),
      /** As the canvas's widths, and the width of Japanese-tagged text in sans-serif. */
      widths: Schema.Record(Schema.String, Schema.Number)
    })
  }))
})

/** What every scope of one page reads: the page, a cross-site frame and three kinds of worker. */
export const Report = Schema.Struct({
  page: ScopeReport,
  frame: ScopeReport,
  worker: ScopeReport,
  sharedWorker: ScopeReport,
  serviceWorker: ScopeReport
})
export type Report = typeof Report.Type

/** The scopes a report covers, in the order a test reads them. */
export const scopes = ["page", "frame", "worker", "sharedWorker", "serviceWorker"] as const

/** The window scopes, the only ones with a screen and pointer input. */
export const windowScopes = ["page", "frame"] as const

/** A local site whose page reports what each of its scopes reads. */
export interface Site {
  /** The probe page, on 127.0.0.1. Its frame is on localhost, another site. */
  readonly url: string
  /** The raw request headers of each request, by host, path and query. */
  readonly headers: ReadonlyMap<string, ReadonlyArray<string>>
}

/** Reads a named header from Node's alternating raw header names and values. */
export const headerValue = (rawHeaders: ReadonlyArray<string> | undefined, name: string): string | undefined => {
  for (let index = 0; index < (rawHeaders?.length ?? 0); index += 2) {
    if (rawHeaders?.[index]?.toLowerCase() === name) return rawHeaders[index + 1]
  }
  return undefined
}

/**
 * Families a page finds by measuring text set in them: Windows' own, a few
 * from its Japanese and Korean packs, a few that Office installs, and fonts
 * of Linux and macOS hosts. "Segoe UI Light" and "Arial Bold" are faces, not
 * families: Chrome on Windows retries a name without a weight suffix such as
 * " light", but not " bold".
 */
export const measuredFamilies = [
  "Arial",
  "Arial Black",
  "Times New Roman",
  "Comic Sans MS",
  "Impact",
  "Segoe UI",
  "Segoe UI Light",
  "Arial Bold",
  "Calibri",
  "Cambria Math",
  "Consolas",
  "Bahnschrift",
  "Ink Free",
  "Yu Gothic",
  "Cascadia Code",
  "Meiryo",
  "MS Mincho",
  "Batang",
  "Gulim",
  "Century Gothic",
  "Book Antiqua",
  "Bookman Old Style",
  "DejaVu Sans",
  "Liberation Sans",
  "Noto Sans",
  "Helvetica Neue",
  "Menlo"
] as const

/**
 * Fonts a page finds by loading them with `local()`, which matches a face's
 * PostScript or full name: fonts whose regular face is named after their
 * family, two icon fonts, which have no letters to measure, two faces named
 * otherwise, one font of each other Windows language pack, many of which
 * have no Latin letters to measure, and fonts of Linux and macOS hosts.
 */
export const loadedFamilies = [
  "Arial",
  "ArialMT",
  "Arial Bold",
  "Times New Roman",
  "Segoe UI",
  "Calibri",
  "Consolas",
  "HoloLens MDL2 Assets",
  "Segoe Fluent Icons",
  "Meiryo",
  "MS Mincho",
  "Batang",
  "Gulim",
  "Century Gothic",
  "Book Antiqua",
  "Bookman Old Style",
  "Traditional Arabic",
  "Vrinda",
  "Euphemia",
  "Plantagenet Cherokee",
  "SimHei",
  "DFKai-SB",
  "Mangal",
  "Nyala",
  "Shruti",
  "Raavi",
  "David",
  "Tunga",
  "DaunPenh",
  "DokChampa",
  "Kartika",
  "Kalinga",
  "Verdana Pro",
  "Iskoola Pota",
  "Estrangelo Edessa",
  "Latha",
  "Gautami",
  "Leelawadee",
  "DejaVu Sans",
  "Liberation Sans",
  "Helvetica Neue",
  "Menlo"
] as const

/** The CSS generic families. */
const genericFamilies = ["serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "math"] as const

export class ProbeSiteError extends Schema.TaggedError<ProbeSiteError>()("ProbeSiteError", {
  message: Schema.String
}) {}

// Runs in every scope. Screen, window and pointer input exist only in
// windows. The accent color is read from CSS AccentColor, as #rrggbb. A
// family is found by measurement when text set in it, before a generic
// family, is wider or narrower than in the generic alone, for any of three.
const readScope = `const measuredFamilies = ${JSON.stringify(measuredFamilies)}
const loadedFamilies = ${JSON.stringify(loadedFamilies)}
const genericFamilies = ${JSON.stringify(genericFamilies)}
const fontSample = "mmmmmmmmmmlli WwQ@#0123456789"
const quoted = (family) => "\\"" + family + "\\""
// What text set in each probed family finds, given a function that measures
// text in a CSS font-family list.
function measureFamilies(width) {
  const bases = ["monospace", "sans-serif", "serif"]
  return {
    measured: measuredFamilies.filter((family) => bases.some((base) => width(quoted(family) + ", " + base) !== width(base))),
    widths: Object.fromEntries([
      ...genericFamilies.map((family) => [family, width(family)]),
      ...measuredFamilies.map((family) => [family, width(quoted(family))])
    ])
  }
}
async function readFonts() {
  const context = new OffscreenCanvas(1, 1).getContext("2d")
  const loads = await Promise.all(loadedFamilies.map((family) =>
    new FontFace("probe", "local(" + quoted(family) + ")").load().then(() => true, () => false)
  ))
  return {
    ...measureFamilies((family) => {
      context.font = "48px " + family
      return context.measureText(fontSample).width
    }),
    loaded: loadedFamilies.filter((_, index) => loads[index])
  }
}
function readElementFonts() {
  const element = document.createElement("span")
  element.textContent = fontSample
  element.style.cssText = "position: absolute; white-space: nowrap; font-size: 48px"
  document.documentElement.append(element)
  const width = (family, lang = "") => {
    element.lang = lang
    element.style.fontFamily = family
    return element.getBoundingClientRect().width
  }
  const fonts = measureFamilies(width)
  fonts.widths["ja sans-serif"] = width("sans-serif", "ja")
  element.remove()
  return fonts
}
function accentColor() {
  const probe = document.createElement("span")
  probe.style.color = "AccentColor"
  document.documentElement.append(probe)
  const channels = getComputedStyle(probe).color.match(/\\d+/g) ?? []
  probe.remove()
  return "#" + channels.slice(0, 3).map((channel) => Number(channel).toString(16).padStart(2, "0")).join("")
}
async function readScope() {
  const data = navigator.userAgentData
  const highEntropy = data
    ? await data.getHighEntropyValues(["platformVersion", "architecture", "bitness", "wow64"])
    : null
  const view = typeof window === "undefined" ? null : {
    width: screen.width,
    height: screen.height,
    availWidth: screen.availWidth,
    availHeight: screen.availHeight,
    colorDepth: screen.colorDepth,
    pixelDepth: screen.pixelDepth,
    devicePixelRatio,
    maxTouchPoints: navigator.maxTouchPoints,
    pointer: ["none", "coarse", "fine"].find((value) => matchMedia("(pointer: " + value + ")").matches) ?? null,
    hover: matchMedia("(hover: hover)").matches,
    availLeft: screen.availLeft,
    availTop: screen.availTop,
    colorGamuts: ["srgb", "p3", "rec2020"].filter((value) => matchMedia("(color-gamut: " + value + ")").matches),
    highDynamicRange: matchMedia("(dynamic-range: high)").matches,
    screenX,
    screenY,
    outerWidth,
    outerHeight,
    innerWidth,
    innerHeight,
    colorScheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    reducedTransparency: matchMedia("(prefers-reduced-transparency: reduce)").matches,
    accentColor: accentColor(),
    // Media queries must agree with the screen getters.
    deviceSizeMatches: matchMedia("(device-width: " + screen.width + "px) and (device-height: " + screen.height + "px)").matches,
    resolutionMatches: matchMedia("(resolution: " + devicePixelRatio + "dppx)").matches,
    colorBits: [8, 10, 12, 6, 5].find((bits) => matchMedia("(color: " + bits + ")").matches) ?? null,
    fonts: readElementFonts()
  }
  return {
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory ?? null,
    cpuPerformance: navigator.cpuPerformance ?? null,
    platform: navigator.platform,
    userAgent: navigator.userAgent,
    appVersion: navigator.appVersion,
    userAgentData: data ? {
      platform: data.platform,
      mobile: data.mobile,
      platformVersion: highEntropy.platformVersion,
      architecture: highEntropy.architecture,
      bitness: highEntropy.bitness,
      wow64: highEntropy.wow64
    } : null,
    language: navigator.language,
    languages: [...navigator.languages],
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    locale: Intl.NumberFormat().resolvedOptions().locale,
    fonts: await readFonts(),
    view
  }
}`

// The page's window.report resolves to what every scope read.
const page = (port: number) =>
  `<!DOCTYPE html>
<title>probe</title>
<body>
<script>
${readScope}
window.report = (async () => {
  const fromFrame = new Promise((resolve) => addEventListener("message", (event) => resolve(event.data)))
  // Each Session's requests carry its page's query, so their headers are its own.
  const worker = new Worker("/worker.js" + location.search)
  const fromWorker = new Promise((resolve) => { worker.onmessage = (event) => resolve(event.data) })
  const shared = new SharedWorker("/shared.js" + location.search)
  const fromSharedWorker = new Promise((resolve) => { shared.port.onmessage = (event) => resolve(event.data) })
  shared.port.start()
  const fromServiceWorker = new Promise((resolve) => {
    navigator.serviceWorker.onmessage = (event) => resolve(event.data)
  })
  await navigator.serviceWorker.register("/service.js" + location.search)
  const registration = await navigator.serviceWorker.ready
  registration.active.postMessage("read")
  const frame = document.createElement("iframe")
  frame.src = "http://localhost:${port}/frame" + location.search
  document.body.append(frame)
  // A request from the document itself, which carries the Client Hints the
  // page asked for; Chrome does not send them for worker scripts.
  await fetch("/hints" + location.search)
  return {
    page: await readScope(),
    frame: await fromFrame,
    worker: await fromWorker,
    sharedWorker: await fromSharedWorker,
    serviceWorker: await fromServiceWorker
  }
})()
</script>`

const files = (port: number): Readonly<Record<string, { readonly type: string; readonly body: string }>> => ({
  "/": { type: "text/html", body: page(port) },
  "/hints": { type: "text/plain", body: "" },
  // Where a Session goes after the probe page, so that a navigation, which
  // the browser sends rather than the page, carries the Client Hints too.
  "/next": { type: "text/plain", body: "" },
  // A page taller than its window, so a vertical scrollbar takes width from
  // the visual viewport, and a short page without one.
  "/scroll": {
    type: "text/html",
    body: `<!DOCTYPE html><body style="margin:0"><div style="height:5000px"></div><script>window.report = {
  innerWidth, innerHeight, viewportWidth: visualViewport.width, viewportHeight: visualViewport.height
}</script>`
  },
  "/plain": {
    type: "text/html",
    body: `<!DOCTYPE html><body style="margin:0"><script>window.report = {
  innerWidth, innerHeight, viewportWidth: visualViewport.width, viewportHeight: visualViewport.height
}</script>`
  },
  // A page that declares the text-scale meta tag, which changes the screen
  // and window sizes Chrome reports to it by the device's text scale.
  "/text-scale": {
    type: "text/html",
    body: `<!DOCTYPE html><meta name="text-scale" content="scale"><script>window.report = {
  width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight,
  screenX, screenY, outerWidth, outerHeight
}</script>`
  },
  "/frame": {
    type: "text/html",
    body: `<!DOCTYPE html><script>${readScope}\nreadScope().then((report) => parent.postMessage(report, "*"))</script>`
  },
  "/worker.js": { type: "text/javascript", body: `${readScope}\nreadScope().then((report) => postMessage(report))` },
  "/shared.js": {
    type: "text/javascript",
    body: `${readScope}\nonconnect = (event) => { readScope().then((report) => event.ports[0].postMessage(report)) }`
  },
  "/service.js": {
    type: "text/javascript",
    body: `${readScope}
addEventListener("message", (event) => {
  event.waitUntil(readScope().then((report) => event.source.postMessage(report)))
})`
  }
})

/**
 * The page asks for the Client Hints a page only gets by asking, so that its
 * later requests, its fetch of `/hints` and the navigation to `/next`, carry
 * them.
 */
const acceptClientHints = [
  "Sec-CH-UA-Platform-Version",
  "Sec-CH-UA-Arch",
  "Sec-CH-UA-Bitness",
  "Sec-CH-UA-WoW64",
  "Sec-CH-Prefers-Color-Scheme",
  "Sec-CH-Prefers-Reduced-Motion",
  "Sec-CH-Prefers-Reduced-Transparency",
  "Sec-CH-DPR",
  "Sec-CH-Viewport-Width",
  "Sec-CH-Viewport-Height"
].join(", ")

/**
 * Serves the probe site on a free loopback port while the scope is open. The
 * page and its frame are on two hosts, 127.0.0.1 and localhost, so the frame
 * is cross-site and runs in a renderer of its own.
 */
export const serve = Effect.fn("Site.serve")(function*() {
  const headers = new Map<string, ReadonlyArray<string>>()
  let port = 0
  const handle = (request: IncomingMessage, response: ServerResponse) => {
    const path = request.url ?? "/"
    headers.set(`${request.headers.host ?? ""}${path}`, request.rawHeaders)
    const pathname = new URL(path, "http://probe").pathname
    const file = files(port)[pathname]
    if (file === undefined) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, {
      "content-type": file.type,
      "cache-control": "no-store",
      ...(pathname === "/" ? { "accept-ch": acceptClientHints } : {})
    }).end(file.body)
  }
  const server = yield* Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>, ProbeSiteError>((resume) => {
      const started = createServer(handle)
      started.once("error", (error) => resume(Effect.fail(new ProbeSiteError({ message: error.message }))))
      started.listen(0, "127.0.0.1", () => resume(Effect.succeed(started)))
    }),
    (started) =>
      Effect.callback<void>((resume) => {
        started.close(() => resume(Effect.void))
      })
  )
  const address = server.address()
  if (address === null || typeof address === "string") {
    return yield* new ProbeSiteError({ message: "The probe site has no port" })
  }
  port = address.port
  const site: Site = { url: `http://127.0.0.1:${port}/`, headers }
  return site
})

/** What a page that declares the text-scale meta tag reads of its screen and window. */
export const TextScaledReport = Schema.Struct({
  width: Schema.Number,
  height: Schema.Number,
  availWidth: Schema.Number,
  availHeight: Schema.Number,
  screenX: Schema.Number,
  screenY: Schema.Number,
  outerWidth: Schema.Number,
  outerHeight: Schema.Number
})

/** What a page reads of its inner size and its visual viewport. */
export const ViewportReport = Schema.Struct({
  innerWidth: Schema.Number,
  innerHeight: Schema.Number,
  viewportWidth: Schema.Number,
  viewportHeight: Schema.Number
})

/** What a page reads of its window and inner size, in and out of fullscreen. */
export const GeometryReport = Schema.Struct({
  screenX: Schema.Number,
  screenY: Schema.Number,
  outerWidth: Schema.Number,
  outerHeight: Schema.Number,
  innerWidth: Schema.Number,
  innerHeight: Schema.Number
})
