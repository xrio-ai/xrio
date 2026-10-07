// SPDX-License-Identifier: AGPL-3.0-only
import type { Persona } from "@xrio/contract"
import { Browser, BrowserContext, Page } from "@xrio/driver"
import { Effect, Schema } from "effect"
import { Report, serve, type Site } from "./Site.ts"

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

/** The probe page's address for a Session, unique to its Persona so that its requests are its own. */
const pageUrl = (site: Site, session?: BrowserContext.SessionSettings) =>
  `${site.url}?persona=${session?.persona.id ?? "none"}`

/**
 * The headers of a Session's request for `path` on the probe page's host: the
 * page itself, or one of its same-site subresources, such as `/worker.js`.
 */
export const requestHeaders = (site: Site, session: BrowserContext.SessionSettings, path = "/") => {
  const url = new URL(path, pageUrl(site, session))
  url.search = new URL(pageUrl(site, session)).search
  return site.headers.get(`${url.host}${url.pathname}${url.search}`)
}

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
  return yield* Schema.decodeUnknownEffect(Report)(evaluation.result.value)
}, Effect.scoped)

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
const readSessions = Effect.fn("Sessions.readSessions")(function*(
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
  devicePixelRatio: 1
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
    input: { maxTouchPoints: 0, pointer: "fine", hover: true }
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
      devicePixelRatio: 2
    },
    input: { maxTouchPoints: 5, pointer: "coarse", hover: false }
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

/** Every operating system the Persona schema allows on x86 and arm Windows and on macOS, at once. */
export const readOperatingSystemSessions = readSessions((version) => [
  windowsSession(version),
  macSession(version),
  windowsVariant(version, "acceptance-windows-32", "32", false),
  windowsVariant(version, "acceptance-windows-wow64", "64", true)
])
