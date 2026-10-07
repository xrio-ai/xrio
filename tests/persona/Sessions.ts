// SPDX-License-Identifier: AGPL-3.0-only
import type { Persona } from "@xrio/contract"
import { Browser, BrowserContext, Page } from "@xrio/driver"
import { Effect, Schema } from "effect"
import { GeometryReport, Report, serve, type Site, TextScaledReport, ViewportReport } from "./Site.ts"

/**
 * The acceptance tests cannot run because no build of Xrio Browser is named,
 * or a probe page failed instead of reporting what its scopes read.
 */
class AcceptanceError extends Schema.TaggedError<AcceptanceError>()("AcceptanceError", {
  message: Schema.String
}) {}

/**
 * Starts the browser as the Engine does, through the driver. It is the build
 * of Xrio Browser named by `XRIO_BROWSER_PATH`; without one the tests fail
 * rather than skip, since a run that checked nothing must not pass.
 */
export const launch = Effect.fn("Sessions.launch")(function*() {
  const executablePath = process.env["XRIO_BROWSER_PATH"]
  if (executablePath === undefined) {
    return yield* new AcceptanceError({
      message: "Name a build of Xrio Browser in XRIO_BROWSER_PATH: the acceptance tests check what it applies"
    })
  }
  return yield* Browser.launch({
    executablePath,
    headless: true,
    screen: { width: 1920, height: 1080 },
    webRtcPolicy: "default",
    environment: Browser.environmentFrom(process.env)
  })
})

/** The address of `path` on the probe site for a Session, unique to its Persona so that its requests are its own. */
const pageUrl = (site: Site, session?: BrowserContext.SessionSettings, path = "/") =>
  `${new URL(path, site.url).href}?persona=${session?.persona.id ?? "none"}`

/**
 * The headers of a Session's request for `path` on the probe page's host: the
 * page itself, one of its same-site subresources, such as `/worker.js`, or
 * the page it went to next.
 */
export const requestHeaders = (site: Site, session: BrowserContext.SessionSettings, path = "/") => {
  const url = new URL(pageUrl(site, session, path))
  return site.headers.get(`${url.host}${url.pathname}${url.search}`)
}

/**
 * The requests that carry the Client Hints the probe page asked for: its
 * fetch, whose hints the page's renderer adds, and the navigation after it,
 * whose hints the browser adds.
 */
export const hintedRequests = ["/hints", "/next"] as const

/**
 * Opens the probe page in a new BrowserContext, created with `session` when
 * given, and returns what each of the page's scopes read.
 */
export const read = Effect.fn("Sessions.read")(function*(
  browser: Browser.Browser,
  site: Site,
  session?: BrowserContext.SessionSettings
) {
  const context = yield* BrowserContext.make(browser.connection, session === undefined ? {} : { session })
  const page = yield* Page.open(context)
  yield* Page.navigate(page, pageUrl(site, session), { maxWait: "30 seconds" })
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression: "window.report",
    awaitPromise: true,
    returnByValue: true
  })
  if (evaluation.exceptionDetails !== undefined) {
    return yield* new AcceptanceError({
      message: `The probe page failed: ${evaluation.exceptionDetails.exception?.description ?? "no description"}`
    })
  }
  const report = yield* Schema.decodeUnknownEffect(Report)(evaluation.result.value)
  yield* Page.navigate(page, pageUrl(site, session, "/next"), { maxWait: "30 seconds" })
  return report
}, Effect.scoped)

/** Reads, in a Session's new BrowserContext, the page that declares the text-scale meta tag. */
export const readTextScaled = Effect.fn("Sessions.readTextScaled")(function*(
  browser: Browser.Browser,
  site: Site,
  session: BrowserContext.SessionSettings
) {
  const context = yield* BrowserContext.make(browser.connection, { session })
  const page = yield* Page.open(context)
  yield* Page.navigate(page, new URL(`/text-scale?persona=${session.persona.id}`, site.url).href, {
    maxWait: "30 seconds"
  })
  const evaluation = yield* page.send("Runtime.evaluate", { expression: "window.report", returnByValue: true })
  return yield* Schema.decodeUnknownEffect(TextScaledReport)(evaluation.result.value)
}, Effect.scoped)

/** Reads, in a Session's new BrowserContext, the inner size and visual viewport of a short page and a tall one. */
export const readViewports = Effect.fn("Sessions.readViewports")(function*(
  browser: Browser.Browser,
  site: Site,
  session: BrowserContext.SessionSettings
) {
  const page = yield* Page.open(yield* BrowserContext.make(browser.connection, { session }))
  const readPage = Effect.fn("Sessions.readViewport")(function*(path: string) {
    yield* Page.navigate(page, new URL(`${path}?persona=${session.persona.id}`, site.url).href, {
      maxWait: "30 seconds"
    })
    const evaluation = yield* page.send("Runtime.evaluate", { expression: "window.report", returnByValue: true })
    return yield* Schema.decodeUnknownEffect(ViewportReport)(evaluation.result.value)
  })
  return { short: yield* readPage("/plain"), tall: yield* readPage("/scroll") }
}, Effect.scoped)

const geometry = "({ screenX, screenY, outerWidth, outerHeight, innerWidth, innerHeight })"

/**
 * Reads a Session's window and page sizes, then again in fullscreen, then
 * again after leaving it. Fullscreen needs a user gesture, which the
 * evaluation carries.
 */
export const readFullscreen = Effect.fn("Sessions.readFullscreen")(function*(
  browser: Browser.Browser,
  site: Site,
  session: BrowserContext.SessionSettings
) {
  const page = yield* Page.open(yield* BrowserContext.make(browser.connection, { session }))
  yield* Page.navigate(page, new URL(`/plain?persona=${session.persona.id}`, site.url).href, { maxWait: "30 seconds" })
  const evaluate = Effect.fn("Sessions.evaluateGeometry")(function*(before: string) {
    const evaluation = yield* page.send("Runtime.evaluate", {
      expression:
        `(async () => { ${before}; await new Promise((resolve) => setTimeout(resolve, 500)); return ${geometry} })()`,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    })
    if (evaluation.exceptionDetails !== undefined) {
      return yield* new AcceptanceError({
        message: `Fullscreen failed: ${evaluation.exceptionDetails.exception?.description ?? "no description"}`
      })
    }
    return yield* Schema.decodeUnknownEffect(GeometryReport)(evaluation.result.value)
  })
  const windowed = yield* evaluate("")
  const fullscreen = yield* evaluate("await document.documentElement.requestFullscreen()")
  const restored = yield* evaluate("await document.exitFullscreen()")
  return { windowed, fullscreen, restored }
}, Effect.scoped)

/** A Session with its Persona changed by `change`, under its own id. */
const variant = (
  session: BrowserContext.SessionSettings,
  id: string,
  change: (persona: Persona) => Persona
): BrowserContext.SessionSettings => ({ ...session, persona: { ...change(session.persona), id } })

/** The four-part version of the running browser, which every Persona must claim. */
export const runningVersion = (browser: Browser.Browser) => browser.version.product.replace(/^[^/]*\//, "")

/** What several Sessions' probe pages read, with the site that served them. */
interface SessionsRead {
  readonly site: Site
  /** The running browser's four-part version. */
  readonly version: string
  readonly results: ReadonlyArray<{ readonly session: BrowserContext.SessionSettings; readonly report: Report }>
}

/**
 * Starts the browser and the probe site, and reads the Sessions that
 * `sessionsFor` returns for the running browser's version, all at once, as
 * the Engine runs them, so that a value that leaks from one Session into
 * another shows.
 */
export const readSessions = Effect.fn("Sessions.readSessions")(function*(
  sessionsFor: (browserVersion: string) => ReadonlyArray<BrowserContext.SessionSettings>
) {
  const browser = yield* launch()
  const site = yield* serve()
  const version = runningVersion(browser)
  const sessions = sessionsFor(version)
  const reports = yield* Effect.forEach(sessions, (session) => read(browser, site, session), {
    concurrency: "unbounded"
  })
  const sessionsRead: SessionsRead = {
    site,
    version,
    results: sessions.map((session, index) => ({ session, report: reports[index]! }))
  }
  return sessionsRead
})

/** Reads a Windows Session and a Mac Session at once. Every value of one differs from the other's. */
export const readBothSessions = readSessions((version) => [windowsSession(version), macSession(version)])

const display: Persona["display"] = {
  width: 1920,
  height: 1080,
  availableWidth: 1920,
  availableHeight: 1032,
  colorDepth: 24,
  pixelDepth: 24,
  devicePixelRatio: 1,
  availableLeft: 0,
  availableTop: 0,
  colorGamut: "srgb",
  highDynamicRange: false
}

/** A Windows desktop, Berlin. Every value differs from the Mac Session's. */
export const windowsSession = (browserVersion: string): BrowserContext.SessionSettings => ({
  persona: {
    schemaVersion: 1,
    id: "acceptance-windows",
    browserVersion,
    operatingSystem: { name: "windows", platformVersion: "19.0.0", architecture: "x86", bitness: "64", wow64: false },
    hardware: { concurrency: 8, deviceMemory: 8, cpuPerformance: 2 },
    display,
    input: { maxTouchPoints: 0, pointer: "fine", hover: true },
    window: { state: "maximized", bookmarksBar: false },
    preferences: { colorScheme: "light", reducedMotion: false, reducedTransparency: false, accentColor: "#0078d4" },
    fonts: { packs: [], extraFamilies: [] }
  },
  timezone: "Europe/Berlin",
  languages: ["de-DE", "de", "en"]
})

/**
 * A Mac, New York. Every value differs from the Windows Session's, which is
 * why its pointer is a touch screen's: the values are chosen to tell the
 * Sessions apart, not to be a likely device.
 */
const macSession = (browserVersion: string): BrowserContext.SessionSettings => ({
  persona: {
    schemaVersion: 1,
    id: "acceptance-mac",
    browserVersion,
    operatingSystem: { name: "macos", platformVersion: "15.5.0", architecture: "arm", bitness: "64", wow64: false },
    hardware: { concurrency: 10, deviceMemory: 16, cpuPerformance: 3 },
    display: {
      width: 1512,
      height: 982,
      availableWidth: 1512,
      availableHeight: 944,
      colorDepth: 30,
      pixelDepth: 30,
      devicePixelRatio: 2,
      availableLeft: 0,
      availableTop: 25,
      colorGamut: "p3",
      highDynamicRange: true
    },
    input: { maxTouchPoints: 5, pointer: "coarse", hover: false },
    window: { state: "normal", bookmarksBar: true, screenX: 120, screenY: 60, outerWidth: 1280, outerHeight: 860 },
    preferences: { colorScheme: "dark", reducedMotion: true, reducedTransparency: true, accentColor: "#bf5af2" },
    fonts: { packs: [], extraFamilies: ["Bookman Old Style"] }
  },
  timezone: "America/New_York",
  languages: ["en-US", "en"]
})

/**
 * The Windows Session's operating system with a 32-bit browser, on 32-bit
 * Windows or under WOW64 on 64-bit Windows, for the Client Hints that report
 * them.
 */
const windowsVariant = (
  browserVersion: string,
  id: string,
  bitness: "32" | "64",
  wow64: boolean
): BrowserContext.SessionSettings => {
  const session = windowsSession(browserVersion)
  const operatingSystem: Persona["operatingSystem"] = bitness === "32"
    ? { name: "windows", platformVersion: "10.0.0", architecture: "x86", bitness: "32", wow64: false }
    : { name: "windows", platformVersion: "15.0.0", architecture: "x86", bitness: "64", wow64 }
  return { ...session, persona: { ...session.persona, id, operatingSystem } }
}

/**
 * Screens and windows that differ in every value the display and window
 * surfaces hold: maximized Windows windows above a bottom taskbar, beside a
 * left taskbar, below a top one, on a wide-gamut screen, on an HDR screen,
 * on a 1920x1080 panel at 125% display scale with no text scale, and with
 * the bookmarks bar; normal Windows windows without the bar, and with it on
 * the same panel with 125% text size too; and the Mac's normal window below
 * its menu bar.
 */
export const screenSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => {
  const windows = windowsSession(version)
  return [
    windows,
    variant(windows, "acceptance-windows-left-taskbar", (persona) => ({
      ...persona,
      display: { ...persona.display, availableLeft: 62, availableWidth: 1858, availableHeight: 1080 }
    })),
    variant(windows, "acceptance-windows-top-taskbar", (persona) => ({
      ...persona,
      display: { ...persona.display, availableTop: 48, availableHeight: 1032 }
    })),
    variant(windows, "acceptance-windows-wide-gamut", (persona) => ({
      ...persona,
      display: { ...persona.display, colorGamut: "p3" }
    })),
    variant(windows, "acceptance-windows-hdr", (persona) => ({
      ...persona,
      display: { ...persona.display, colorGamut: "rec2020", highDynamicRange: true, colorDepth: 30, pixelDepth: 30 }
    })),
    variant(windows, "acceptance-windows-scaled", (persona) => ({
      ...persona,
      display: {
        ...persona.display,
        width: 1536,
        height: 864,
        availableWidth: 1536,
        availableHeight: 816,
        devicePixelRatio: 1.25
      }
    })),
    variant(windows, "acceptance-windows-maximized-bookmarks", (persona) => ({
      ...persona,
      window: { state: "maximized", bookmarksBar: true }
    })),
    variant(windows, "acceptance-windows-normal-plain", (persona) => ({
      ...persona,
      window: { state: "normal", bookmarksBar: false, screenX: 200, screenY: 100, outerWidth: 1400, outerHeight: 900 }
    })),
    variant(windows, "acceptance-windows-normal", (persona) => ({
      ...persona,
      display: {
        ...persona.display,
        width: 1536,
        height: 864,
        availableWidth: 1536,
        availableHeight: 832,
        devicePixelRatio: 1.25,
        textScale: 1.25
      },
      window: { state: "normal", bookmarksBar: true, screenX: 96, screenY: 48, outerWidth: 1024, outerHeight: 688 }
    })),
    macSession(version)
  ]
}

/**
 * Each preference changed alone from the Windows Session, beside the Mac's,
 * so that no preference can stand in for another.
 */
export const preferenceSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => {
  const windows = windowsSession(version)
  const preferring = (id: string, preferences: Partial<BrowserContext.SessionSettings["persona"]["preferences"]>) =>
    variant(windows, id, (persona) => ({ ...persona, preferences: { ...persona.preferences, ...preferences } }))
  return [
    windows,
    preferring("acceptance-windows-dark", { colorScheme: "dark" }),
    preferring("acceptance-windows-motion", { reducedMotion: true }),
    preferring("acceptance-windows-transparency", { reducedTransparency: true }),
    preferring("acceptance-windows-accent", { accentColor: "#e81123" }),
    macSession(version)
  ]
}

/** Every Windows language font pack a Persona can hold. */
const fontPacks: Persona["fonts"]["packs"] = [
  "arabic",
  "bangla",
  "canadianAboriginal",
  "cherokee",
  "chineseSimplified",
  "chineseTraditional",
  "devanagari",
  "ethiopic",
  "gujarati",
  "gurmukhi",
  "hebrew",
  "japanese",
  "kannada",
  "khmer",
  "korean",
  "lao",
  "malayalam",
  "odia",
  "panEuropean",
  "sinhala",
  "syriac",
  "tamil",
  "telugu",
  "thai"
]

/**
 * Fonts changed one at a time from the Windows Session, which is Windows 11
 * with no pack or other font: Windows 10, the Japanese pack, sets of packs,
 * and two fonts Office installs; and the Mac, with one font Office installs.
 */
export const fontSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => {
  const windows = windowsSession(version)
  return [
    windows,
    variant(windows, "acceptance-windows-10", (persona) => ({
      ...persona,
      operatingSystem: { name: "windows", platformVersion: "10.0.0", architecture: "x86", bitness: "64", wow64: false }
    })),
    variant(windows, "acceptance-windows-japanese", (persona) => ({
      ...persona,
      fonts: { ...persona.fonts, packs: ["japanese"] }
    })),
    // Each pack is in a different set of these five Sessions, those of the
    // binary digits of its position plus one, so a pack that brought
    // another pack's fonts would show.
    ...Array.from({ length: 5 }, (_, digit) =>
      variant(windows, `acceptance-windows-packs-${digit + 1}`, (persona) => ({
        ...persona,
        fonts: { ...persona.fonts, packs: fontPacks.filter((_pack, index) => ((index + 1) >> digit) % 2 === 1) }
      }))),
    variant(windows, "acceptance-windows-office", (persona) => ({
      ...persona,
      fonts: { ...persona.fonts, extraFamilies: ["Century Gothic", "Book Antiqua"] }
    })),
    macSession(version)
  ]
}

/** Every operating system the Persona schema allows on x86 and arm Windows and on macOS, at once. */
export const readOperatingSystemSessions = readSessions((version) => [
  windowsSession(version),
  macSession(version),
  windowsVariant(version, "acceptance-windows-32", "32", false),
  windowsVariant(version, "acceptance-windows-wow64", "64", true)
])
