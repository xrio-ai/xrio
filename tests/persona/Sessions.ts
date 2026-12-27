// SPDX-License-Identifier: AGPL-3.0-only
import { Browser, BrowserContext, Page } from "@xrio-ai/driver"
import { type Duration, Effect, Schema } from "effect"
import { randomUUID } from "node:crypto"
import type { Persona, PersonaDisplay, PersonaLinuxDesktop } from "xrio-contract"
import { implemented } from "./implemented.ts"
import { type MeasuredWindow, measuredWindows } from "./Measured.ts"
import { laptopPhysicalMemory } from "./MeasuredLinux.ts"
import {
  GeometryReport,
  KeyboardReport,
  MediaReport,
  Report,
  ScreenDetailsReport,
  serve,
  type Site,
  SoundReport,
  SystemColorsReport,
  TextScaledReport,
  ViewportReport,
  WebAuthnReport
} from "./Site.ts"

/**
 * The acceptance tests cannot run because no build of Xrio Browser is named,
 * or a probe page failed instead of reporting what its scopes read.
 */
class AcceptanceError extends Schema.TaggedError<AcceptanceError>()("AcceptanceError", {
  message: Schema.String
}) {}

/** Reads the permissioned native screen list, current screen and extended-screen status. */
export const readScreenDetails = Effect.fn("Sessions.readScreenDetails")(function*(page: Page.Page) {
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression: `(async () => {
      const details = await getScreenDetails();
      const read = screen => ({
        width: screen.width, height: screen.height,
        availableWidth: screen.availWidth, availableHeight: screen.availHeight,
        availableLeft: screen.availLeft, availableTop: screen.availTop,
        colorDepth: screen.colorDepth, pixelDepth: screen.pixelDepth,
        devicePixelRatio: screen.devicePixelRatio, left: screen.left, top: screen.top,
        label: screen.label, internal: screen.isInternal, primary: screen.isPrimary
      });
      return {extended: screen.isExtended, screens: details.screens.map(read), current: read(details.currentScreen)};
    })()`,
    awaitPromise: true,
    returnByValue: true
  })
  if (evaluation.exceptionDetails !== undefined) {
    return yield* new AcceptanceError({
      message: `Reading screen details failed: ${
        evaluation.exceptionDetails.exception?.description ?? evaluation.exceptionDetails.text
      }`
    })
  }
  return yield* Schema.decodeUnknownEffect(ScreenDetailsReport)(evaluation.result.value)
})

/**
 * What a host lacks for the fixtures, from the processors and memory bucket
 * its browser reports without a Persona, or undefined when it has enough. The
 * browser presents a Persona only within those, and the fixtures claim up to
 * 10 processors and 16 GiB.
 */
export const hostShortfall = (processors: number, memoryBucket: number): string | undefined =>
  processors >= 10 && memoryBucket >= 16
    ? undefined
    : "The acceptance tests need a host with at least 10 processors and memory bucket 16, which their fixture " +
      `devices claim; this one has ${processors} processors and memory bucket ${memoryBucket}`

/** What the browser reports for its host: its processors and memory bucket. */
const HostReport = Schema.Tuple([Schema.Int, Schema.Number])

/**
 * The processors and memory bucket the browser reports for its host, in a
 * BrowserContext without a Persona, on a page of the probe site, since only a
 * secure context such as loopback reports memory.
 */
const hostOf = Effect.fn("Sessions.hostOf")(function*(browser: Browser.Browser) {
  const site = yield* serve()
  const page = yield* Page.open(yield* BrowserContext.make(browser.connection))
  yield* Page.navigate(page, new URL("/plain", site.url).href, { maxWait: "10 seconds" })
  const { result, exceptionDetails } = yield* page.send("Runtime.evaluate", {
    expression: "[navigator.hardwareConcurrency, navigator.deviceMemory]",
    returnByValue: true
  })
  if (exceptionDetails !== undefined) {
    return yield* new AcceptanceError({ message: `Reading the host failed: ${exceptionDetails.text}` })
  }
  const [processors, memoryBucket] = yield* Schema.decodeUnknownEffect(HostReport)(result.value).pipe(
    Effect.mapError(() =>
      new AcceptanceError({ message: `The browser reported no processors and memory: ${JSON.stringify(result.value)}` })
    )
  )
  return { processors, memoryBucket }
}, Effect.scoped)

/**
 * Starts the browser through the driver, as the Engine does, but with Chrome's
 * default WebRTC policy, which the Engine replaces. It is the build
 * of Xrio Browser named by `XRIO_BROWSER_PATH`; without one, or on a host
 * smaller than the fixtures need, the tests fail rather than skip, since a run
 * that checked nothing must not pass. With `XRIO_BROWSER_LOG_DIR`, each
 * browser's stderr goes to a `persona-*.log` file of its own there, which CI
 * checks for native assertions (`infra/ci-runner/check-browser-logs.sh`).
 * Headless unless asked otherwise; with windows, on Linux, it runs on an X
 * server of its own, as the driver starts one.
 */
export const launch = Effect.fn("Sessions.launch")(function*(headless: boolean = true) {
  const executablePath = process.env["XRIO_BROWSER_PATH"]
  const logDirectory = process.env["XRIO_BROWSER_LOG_DIR"]
  if (executablePath === undefined) {
    return yield* new AcceptanceError({
      message: "Name a build of Xrio Browser in XRIO_BROWSER_PATH: the acceptance tests check what it applies"
    })
  }
  const browser = yield* Browser.launch({
    executablePath,
    headless,
    screen: { width: 1920, height: 1080 },
    webRtcPolicy: "default",
    environment: Browser.environmentFrom(process.env),
    ...(logDirectory === undefined ? {} : { stderrFile: `${logDirectory}/persona-${randomUUID()}.log` })
  })
  const host = yield* hostOf(browser)
  const shortfall = hostShortfall(host.processors, host.memoryBucket)
  if (shortfall !== undefined) return yield* new AcceptanceError({ message: shortfall })
  return browser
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
 * The headers of a Session's request for `path` on its probe page's
 * cross-site frame's host, localhost: the frame itself, `/frame`, and its
 * fetch of `/hints`, which carry the Client Hints the page delegates to it.
 */
export const frameRequestHeaders = (site: Site, session: BrowserContext.SessionSettings, path = "/frame") => {
  const url = new URL(pageUrl(site, session, path))
  return site.headers.get(`localhost:${url.port}${url.pathname}${url.search}`)
}

/**
 * The requests that carry the Client Hints the probe page asked for: its
 * fetch, whose hints the page's renderer adds, and the navigation after it,
 * whose hints the browser adds.
 */
export const hintedRequests = ["/hints", "/next"] as const

/** Reads a probe in a new BrowserContext; the caller owns its scope and any later navigation. */
const readReport = Effect.fn("Sessions.readReport")(function*<A>(
  browser: Browser.Browser,
  site: Site,
  session: BrowserContext.SessionSettings | undefined,
  probe: {
    readonly path: string
    readonly name: string
    readonly schema: Schema.Codec<A>
    readonly expression?: string
    readonly userGesture?: boolean
    /** How long the page's report may take; the driver's default for a command otherwise. */
    readonly timeout?: Duration.Input
  }
) {
  const { path, name, schema, expression = "window.report", userGesture, timeout } = probe
  const context = yield* BrowserContext.make(browser.connection, session === undefined ? {} : { session })
  const page = yield* Page.open(context)
  yield* Page.navigate(page, pageUrl(site, session, path), { maxWait: "30 seconds" })
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    ...(userGesture === undefined ? {} : { userGesture })
  }, timeout === undefined ? undefined : { timeout })
  if (evaluation.exceptionDetails !== undefined) {
    return yield* new AcceptanceError({
      message: `The ${name} page failed: ${evaluation.exceptionDetails.exception?.description ?? "no description"}`
    })
  }
  const report = yield* Schema.decodeUnknownEffect(schema)(evaluation.result.value)
  return { page, report }
})

/**
 * Opens the probe page in a new BrowserContext, created with `session` when
 * given, and returns what each of the page's scopes read.
 */
export const read = Effect.fn("Sessions.read")(function*(
  browser: Browser.Browser,
  site: Site,
  session?: BrowserContext.SessionSettings
) {
  const { page, report } = yield* readReport(browser, site, session, {
    path: "/",
    name: "probe",
    schema: Report
  })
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

/**
 * Reads, in a Session's new BrowserContext, what the sound page and its
 * cross-site frame report. The page runs with a user gesture, which lets its
 * audio contexts run.
 */
export const readSound = Effect.fn("Sessions.readSound")(function*(
  browser: Browser.Browser,
  site: Site,
  session: BrowserContext.SessionSettings
) {
  const { report } = yield* readReport(browser, site, session, {
    path: "/sound",
    name: "sound",
    schema: SoundReport,
    expression: "window.readSoundAll()",
    userGesture: true
  })
  return report
}, Effect.scoped)

/** Reads, in a Session's new BrowserContext, the media page, its cross-site frame and its worker. */
export const readMedia = Effect.fn("Sessions.readMedia")(function*(
  browser: Browser.Browser,
  site: Site,
  session: BrowserContext.SessionSettings
) {
  const { report } = yield* readReport(browser, site, session, {
    path: "/media",
    name: "media",
    schema: MediaReport
  })
  return report
}, Effect.scoped)

/**
 * Reads, in a new BrowserContext, created with `session` when given, the
 * system colors page, its cross-site frame and its worker.
 */
export const readSystemColors = Effect.fn("Sessions.readSystemColors")(function*(
  browser: Browser.Browser,
  site: Site,
  session?: BrowserContext.SessionSettings
) {
  const { report } = yield* readReport(browser, site, session, {
    path: "/system-colors",
    name: "system colors",
    schema: SystemColorsReport
  })
  return report
}, Effect.scoped)

/**
 * Reads, in a new BrowserContext, created with `session` when given, what
 * the WebAuthn page and its cross-site frame read of WebAuthn's client
 * capabilities, given `timeout` to answer.
 */
export const readWebAuthn = Effect.fn("Sessions.readWebAuthn")(function*(
  browser: Browser.Browser,
  site: Site,
  session: BrowserContext.SessionSettings | undefined,
  timeout: Duration.Input
) {
  const { report } = yield* readReport(browser, site, session, {
    path: "/webauthn",
    name: "WebAuthn",
    schema: WebAuthnReport,
    timeout
  })
  return report
}, Effect.scoped)

/**
 * Reads, in a Session's new BrowserContext, what the keyboard page and its
 * cross-site frame read of the keyboard layout map: the probe page's two
 * windows' readings of it, without the probe's other surfaces, whose
 * renderers' memory would bound how many Sessions an ASan run reads at once.
 */
export const readKeyboard = Effect.fn("Sessions.readKeyboard")(function*(
  browser: Browser.Browser,
  site: Site,
  session: BrowserContext.SessionSettings
) {
  const { report } = yield* readReport(browser, site, session, {
    path: "/keyboard",
    name: "keyboard",
    schema: KeyboardReport
  })
  return report
}, Effect.scoped)

/** A Session with its Persona changed by `change`, under its own id. */
const variant = (
  session: BrowserContext.SessionSettings,
  id: string,
  change: (persona: Persona) => Persona
): BrowserContext.SessionSettings => ({ ...session, persona: { ...change(session.persona), id } })

/** The four-part version of the running browser, which every Persona must claim. */
export const runningVersion = (browser: Browser.Browser) => browser.version.product.replace(/^[^/]*\//, "")

/** What a Session's page read, beside the Session; a probe page's report unless another is named. */
export interface SessionRead<A = Report> {
  readonly session: BrowserContext.SessionSettings
  readonly report: A
}

/** What several Sessions read, each beside its Session, with the site that served them. */
interface SessionsRead<A> {
  readonly site: Site
  /** The running browser's four-part version. */
  readonly version: string
  readonly results: ReadonlyArray<SessionRead<A>>
}

/**
 * Starts the browser, headless unless asked otherwise, and the probe site,
 * and reads each Session that `sessionsFor` returns for the running browser's
 * version with `reader`, all at once, as the Engine runs them, so that a
 * value that leaks from one Session into another shows.
 */
export const readEachSession = Effect.fn("Sessions.readEachSession")(function*<A, E, R>(
  sessionsFor: (browserVersion: string) => ReadonlyArray<BrowserContext.SessionSettings>,
  reader: (browser: Browser.Browser, site: Site, session: BrowserContext.SessionSettings) => Effect.Effect<A, E, R>,
  headless: boolean = true
) {
  const browser = yield* launch(headless)
  const site = yield* serve()
  const version = runningVersion(browser)
  const results = yield* Effect.forEach(
    sessionsFor(version),
    (session) => Effect.map(reader(browser, site, session), (report) => ({ session, report })),
    { concurrency: "unbounded" }
  )
  const sessionsRead: SessionsRead<A> = { site, version, results }
  return sessionsRead
})

/** Reads the probe page of each Session that `sessionsFor` returns, as `readEachSession` does. */
export const readSessions = (
  sessionsFor: (browserVersion: string) => ReadonlyArray<BrowserContext.SessionSettings>,
  headless: boolean = true
) => readEachSession(sessionsFor, read, headless)

/** Reads two Windows Sessions with distinct locale, hardware and input at once. */
export const readBothSessions = readSessions((version) => [windowsSession(version), otherWindowsSession(version)])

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

const windows10: Persona["operatingSystem"] = {
  name: "windows",
  platformVersion: "10.0.0",
  architecture: "x86",
  bitness: "64",
  wow64: false
}

/** A Windows desktop in Berlin, with hardware, input and locale distinct from a second Windows device. */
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
    preferences: { colorScheme: "light", reducedMotion: false, reducedTransparency: false },
    fonts: { packs: [], extraFamilies: [] },
    // The Intel GPU measured on a Windows 11 laptop. Its optional WebGPU
    // features are Chrome 156's there, which read the base features, WGSL
    // features and limits in Measured.ts as Chrome 154 had.
    graphics: {
      gpu: { vendorId: 0x8086, deviceId: 0x4688, description: "Intel(R) UHD Graphics" },
      webgl: { maxSamples: 8 },
      webgpu: {
        subgroupMinSize: 8,
        subgroupMaxSize: 16,
        optionalFeatures: [
          "timestamp-query",
          "shader-f16",
          "subgroups",
          "subgroup-size-control",
          "bgra8unorm-storage",
          "texture-formats-tier2",
          "texture-compression-unaligned"
        ]
      }
    },
    // The audio device and voices measured on the same laptop.
    audio: {
      sampleRate: 48000,
      maxChannelCount: 2,
      periodFrames: 480,
      outputLatencyMs: { interactive: 48, balanced: 40, playback: 48 }
    },
    speech: {
      voices: [
        { name: "Microsoft David - English (United States)", lang: "en-US" },
        { name: "Microsoft Mark - English (United States)", lang: "en-US" },
        { name: "Microsoft Zira - English (United States)", lang: "en-US" }
      ]
    },
    // The media devices and hardware decoders of the same laptop, which has no hardware encoder.
    fieldTrials: { unloadBucket: 2, unloadRolloutPercent: 80 },
    mediaDevices: { audioInput: true, videoInput: true, audioOutput: true },
    media: {
      videoDecoders: [
        { profile: "h264", maxResolution: "4096x4096", portrait: false },
        { profile: "vp9Profile0", maxResolution: "16384x16384", portrait: false },
        { profile: "vp9Profile2", maxResolution: "16384x16384", portrait: false },
        { profile: "av1Main", maxResolution: "16384x16384", portrait: false },
        { profile: "hevcMain", maxResolution: "16384x16384", portrait: false },
        { profile: "hevcMain10", maxResolution: "16384x16384", portrait: false },
        { profile: "hevcRangeExtensions", maxResolution: "16384x16384", portrait: false }
      ],
      videoEncoders: []
    }
  },
  timezone: "Europe/Berlin",
  languages: ["de-DE", "de", "en"]
})

/**
 * A macOS Persona in New York, kept for refusal checks until its operating
 * system is fully delivered. Its SDR display tests operating-system admission
 * independently of the deferred HDR capability. This is not a library device.
 */
export const refusedMacSession = (browserVersion: string): BrowserContext.SessionSettings => ({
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
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 2,
      availableLeft: 0,
      availableTop: 25,
      colorGamut: "p3",
      highDynamicRange: false
    },
    input: { maxTouchPoints: 5, pointer: "coarse", hover: false },
    window: { state: "normal", bookmarksBar: true, x: 240, y: 120, width: 2560, height: 1720 },
    preferences: { colorScheme: "dark", reducedMotion: true, reducedTransparency: true },
    fonts: { packs: [], extraFamilies: ["Bookman Old Style"] },
    // An Intel Mac's GPU, without subgroups.
    graphics: {
      gpu: { vendorId: 0x8086, deviceId: 0x3ea5, description: "Intel(R) Iris(TM) Plus Graphics 655" },
      webgl: { maxSamples: 4 },
      webgpu: { subgroupMinSize: 0, subgroupMaxSize: 0, optionalFeatures: ["timestamp-query"] }
    },
    audio: {
      sampleRate: 44100,
      maxChannelCount: 2,
      periodFrames: 512,
      outputLatencyMs: { interactive: 14, balanced: 14, playback: 22 }
    },
    speech: {
      voices: [{ name: "Samantha", lang: "en-US" }, { name: "Daniel", lang: "en-GB" }]
    },
    fieldTrials: { unloadBucket: 0, unloadRolloutPercent: 100 },
    mediaDevices: { audioInput: true, videoInput: false, audioOutput: true },
    media: {
      videoDecoders: [{ profile: "h264", maxResolution: "1920x1088", portrait: false }],
      videoEncoders: [{ profile: "h264High", maxWidth: 4096, maxHeight: 2304, maxFramerate: 60 }]
    }
  },
  timezone: "America/New_York",
  languages: ["en-US", "en"]
})

/** A 1920x1080 Windows panel at 125% scale, with a 48-DIP taskbar. */
const scaledWindowsSession = (version: string): BrowserContext.SessionSettings =>
  variant(windowsSession(version), "acceptance-windows-scaled", (persona) => ({
    ...persona,
    display: {
      ...persona.display,
      width: 1536,
      height: 864,
      availableWidth: 1536,
      availableHeight: 816,
      devicePixelRatio: 1.25
    }
  }))

/** A second supported device separates hardware, input and locale values between Sessions. */
const otherWindowsSession = (browserVersion: string): BrowserContext.SessionSettings => {
  const session = scaledWindowsSession(browserVersion)
  return {
    ...session,
    persona: {
      ...session.persona,
      id: "acceptance-windows-other",
      hardware: { concurrency: 10, deviceMemory: 16, cpuPerformance: 3 },
      input: { maxTouchPoints: 5, pointer: "coarse", hover: false }
    },
    timezone: "America/New_York",
    languages: ["en-US", "en"]
  }
}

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
 * SDR screens with independent dimensions, work areas, gamut and scale:
 * Windows taskbars at the bottom, left and top, P3 and Rec.2020 displays,
 * a 1920x1080 panel at 125% display scale.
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
    variant(windows, "acceptance-windows-rec2020", (persona) => ({
      ...persona,
      display: { ...persona.display, colorGamut: "rec2020" }
    })),
    scaledWindowsSession(version)
  ]
}

/**
 * Screens named and built in as Chrome reports them on such devices, the
 * label and the built-in flag each varying apart from the other: a Windows
 * desktop's monitor by the name in its EDID; a Windows laptop's panel, which
 * gives none and is built in; a laptop's panel under Wayland, which GNOME
 * names and Chrome counts as not built in, and under X11, which Chrome names
 * and counts as built in; a laptop under Wayland with its lid closed, on a
 * monitor, which GNOME names by its maker and size; and the Windows desktop
 * stating neither, whose screen is headless Chrome's unnamed, external one.
 */
export const screenIdentitySessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => [
  withScreenIdentity(windowsSession(version), "acceptance-windows-monitor", { label: "DELL P2419H" }),
  withScreenIdentity(scaledWindowsSession(version), "acceptance-windows-panel", { label: "", isInternal: true }),
  withScreenIdentity(linuxSession(version), "acceptance-linux-panel", { label: "Built-in display" }),
  withScreenIdentity(linuxMintSession(version), "acceptance-linux-mint-panel", {
    label: "Built-in display",
    isInternal: true
  }),
  withScreenIdentity(linuxDebianSession(version), "acceptance-linux-debian-monitor", { label: "Dell Inc. 24\"" }),
  windowsSession(version)
]

/** The Session with its screen's label and built-in flag as `identity` states them. */
const withScreenIdentity = (
  session: BrowserContext.SessionSettings,
  id: string,
  identity: Pick<PersonaDisplay, "label" | "isInternal">
) => variant(session, id, (persona) => ({ ...persona, display: { ...persona.display, ...identity } }))

/** HDR Windows variants beside the SDR Windows Session they differ from. */
export const hdrScreenSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => [
  windowsSession(version),
  ...[windowsSession(version), scaledWindowsSession(version)].map((session) =>
    variant(session, `${session.persona.id}-hdr`, (persona) => ({
      ...persona,
      display: { ...persona.display, colorGamut: "p3", highDynamicRange: true, colorDepth: 30, pixelDepth: 30 }
    }))
  )
]

/**
 * A Windows Session using captured geometry with an SDR display, assuming
 * color depth does not change window geometry. This SDR configuration was not
 * itself captured. Non-default text size remains a separate acceptance case.
 * Native GetClientAreaInsets and CalculateTopContainerLayout use frame state,
 * DPI and view sizes rather than screen color depth.
 */
export const measuredWindowSession = (
  browserVersion: string,
  measured: MeasuredWindow,
  textScale?: number
): BrowserContext.SessionSettings =>
  variant(
    windowsSession(browserVersion),
    textScale === undefined ? measured.id : `${measured.id}-text-scale`,
    (persona) => ({
      ...persona,
      display: {
        ...measured.display,
        colorDepth: 24,
        pixelDepth: 24,
        highDynamicRange: false,
        ...(textScale === undefined ? {} : { textScale })
      },
      window: measured.window
    })
  )

/** Every measured Windows window. */
export const windowSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> =>
  measuredWindows.map((measured) => measuredWindowSession(version, measured))

/**
 * Each preference changed alone from the Windows Session,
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
    preferring("acceptance-windows-transparency", { reducedTransparency: true })
  ]
}

/**
 * The Windows Session, which prefers a light color scheme, beside one that
 * prefers dark and one on Windows 10.
 */
export const systemColorSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => {
  const windows = windowsSession(version)
  return [
    windows,
    variant(windows, "acceptance-windows-dark", (persona) => ({
      ...persona,
      preferences: { ...persona.preferences, colorScheme: "dark" }
    })),
    variant(windows, "acceptance-windows-10", (persona) => ({
      ...persona,
      operatingSystem: windows10
    }))
  ]
}

/**
 * Windows Sessions whose installations have different `unload` groups: two
 * buckets at 80%, one of which leaves the frame's host, localhost, out of the
 * rollout, and one at 100%.
 */
export const fieldTrialSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => {
  const windows = windowsSession(version)
  const grouped = (id: string, unloadBucket: number, unloadRolloutPercent: number) =>
    variant(windows, id, (persona) => ({ ...persona, fieldTrials: { unloadBucket, unloadRolloutPercent } }))
  return [
    grouped("acceptance-windows-unload-2-80", 2, 80),
    grouped("acceptance-windows-unload-0-80", 0, 80),
    grouped("acceptance-windows-unload-2-100", 2, 100)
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
 * and two fonts Office installs.
 */
export const fontSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => {
  const windows = windowsSession(version)
  return [
    windows,
    variant(windows, "acceptance-windows-10", (persona) => ({
      ...persona,
      operatingSystem: windows10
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
    }))
  ]
}

/** Windows on ARM with a Qualcomm Adreno X1-85 GPU. */
const windowsArmSession = (version: string): BrowserContext.SessionSettings =>
  variant(windowsSession(version), "acceptance-windows-qualcomm", (persona) => ({
    ...persona,
    operatingSystem: { name: "windows", platformVersion: "19.0.0", architecture: "arm", bitness: "64", wow64: false },
    graphics: {
      gpu: { vendorId: 0x4d4f4351, deviceId: 0x36334330, description: "Qualcomm(R) Adreno(TM) X1-85 GPU" },
      webgl: { maxSamples: 4 },
      webgpu: {
        subgroupMinSize: 64,
        subgroupMaxSize: 128,
        optionalFeatures: ["timestamp-query", "shader-f16", "subgroups", "subgroup-size-control"]
      }
    }
  }))

/**
 * GPUs that differ from the Windows Session's Intel in every value the
 * graphics surface holds: an NVIDIA laptop GPU, an older Intel GPU without
 * subgroups or the common optional features, an AMD GPU without a WebGPU
 * adapter, and a Qualcomm GPU on Windows on ARM.
 */
export const graphicsSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => {
  const windows = windowsSession(version)
  return [
    windows,
    // The same laptop's NVIDIA GPU, whose identity and subgroup sizes it
    // takes, with `texture-compression-unaligned` as Chrome 156 read it there.
    // Its other values differ from the Intel Session's on purpose: Chrome read
    // `maxSamples` 8 and `texture-formats-tier2` on this GPU too.
    variant(windows, "acceptance-windows-nvidia", (persona) => ({
      ...persona,
      graphics: {
        gpu: { vendorId: 0x10de, deviceId: 0x2860, description: "NVIDIA GeForce RTX 4070 Laptop GPU" },
        webgl: { maxSamples: 16 },
        webgpu: {
          subgroupMinSize: 32,
          subgroupMaxSize: 32,
          optionalFeatures: [
            "timestamp-query",
            "shader-f16",
            "subgroups",
            "subgroup-size-control",
            "bgra8unorm-storage",
            "texture-compression-unaligned"
          ]
        }
      }
    })),
    variant(windows, "acceptance-windows-intel-gen-9", (persona) => ({
      ...persona,
      graphics: {
        gpu: { vendorId: 0x8086, deviceId: 0x5917, description: "Intel(R) UHD Graphics 620" },
        webgl: { maxSamples: 4 },
        webgpu: {
          subgroupMinSize: 0,
          subgroupMaxSize: 0,
          optionalFeatures: ["bgra8unorm-storage", "texture-formats-tier2"]
        }
      }
    })),
    variant(windows, "acceptance-windows-amd", (persona) => ({
      ...persona,
      graphics: {
        gpu: { vendorId: 0x1002, deviceId: 0x73ff, description: "AMD  Radeon RX 6600" },
        webgl: { maxSamples: 8 },
        webgpu: null
      }
    })),
    windowsArmSession(version)
  ]
}

/**
 * Output devices that differ from the Windows Session's measured one: a
 * 44.1 kHz surround device, a 96 kHz device, a device whose period does not
 * divide 20 ms, and one with a longer period than 20 ms.
 */
export const audioSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => {
  const windows = windowsSession(version)
  const sounding = (id: string, audio: Persona["audio"]) => variant(windows, id, (persona) => ({ ...persona, audio }))
  return [
    windows,
    sounding("acceptance-windows-surround", {
      sampleRate: 44100,
      maxChannelCount: 6,
      periodFrames: 441,
      outputLatencyMs: { interactive: 30, balanced: 23, playback: 39 }
    }),
    sounding("acceptance-windows-96k", {
      sampleRate: 96000,
      maxChannelCount: 2,
      periodFrames: 960,
      outputLatencyMs: { interactive: 14, balanced: 14, playback: 22 }
    }),
    sounding("acceptance-windows-512", {
      sampleRate: 48000,
      maxChannelCount: 2,
      periodFrames: 512,
      outputLatencyMs: { interactive: 45, balanced: 37, playback: 61 }
    }),
    sounding("acceptance-windows-long-period", {
      sampleRate: 48000,
      maxChannelCount: 2,
      periodFrames: 1056,
      outputLatencyMs: { interactive: 57, balanced: 57, playback: 65 }
    })
  ]
}

/**
 * Voices that differ from the Windows Session's measured ones: the same
 * voices with another default, German voices before an English one, and no
 * voice of the device's own.
 */
export const speechSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => {
  const windows = windowsSession(version)
  const speaking = (id: string, voices: Persona["speech"]["voices"]) =>
    variant(windows, id, (persona) => ({ ...persona, speech: { voices } }))
  return [
    windows,
    speaking("acceptance-windows-zira-default", [
      { name: "Microsoft Zira - English (United States)", lang: "en-US" },
      { name: "Microsoft David - English (United States)", lang: "en-US" },
      { name: "Microsoft Mark - English (United States)", lang: "en-US" }
    ]),
    speaking("acceptance-windows-german", [
      { name: "Microsoft Hedda - German (Germany)", lang: "de-DE" },
      { name: "Microsoft Katja - German (Germany)", lang: "de-DE" },
      { name: "Microsoft Stefan - German (Germany)", lang: "de-DE" },
      { name: "Microsoft David - English (United States)", lang: "en-US" }
    ]),
    // A name beyond ASCII, which every scope must list exactly as written.
    speaking("acceptance-windows-norwegian", [
      { name: "Microsoft Jon - Norwegian (Bokmål)", lang: "nb-NO" },
      { name: "Microsoft David - English (United States)", lang: "en-US" }
    ]),
    speaking("acceptance-windows-no-voices", [])
  ]
}

/**
 * Devices and codecs that differ from the Windows Session's measured ones: a
 * desktop with speakers only, hardware encoders and smaller decoders with a
 * portrait flip; the same decoders without it; AV1 decoders of every profile
 * with VP8, VP9 and AV1 encoders; an H.264 encoder with two ranges, 1080p
 * at 60 and 4K at 30; NVIDIA's and Qualcomm's decoders, whose
 * smallest frames are larger; one with no media device and only Chrome's
 * H.264 fallback; Windows 10 and Windows 11 21H2, without xHE-AAC, and 22H2,
 * with it.
 */
export const mediaSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => {
  const windows = windowsSession(version)
  return [
    windows,
    variant(windows, "acceptance-windows-desktop-media", (persona) => ({
      ...persona,
      mediaDevices: { audioInput: false, videoInput: false, audioOutput: true },
      media: {
        videoDecoders: [
          { profile: "h264", maxResolution: "4096x2304", portrait: true },
          { profile: "vp9Profile0", maxResolution: "8192x8192", portrait: false },
          { profile: "vp9Profile2", maxResolution: "8192x8192", portrait: false },
          { profile: "hevcMain", maxResolution: "8192x4352", portrait: true }
        ],
        videoEncoders: [
          { profile: "h264Baseline", maxWidth: 4096, maxHeight: 4096, maxFramerate: 60 },
          { profile: "h264Main", maxWidth: 4096, maxHeight: 4096, maxFramerate: 60 },
          { profile: "h264High", maxWidth: 4096, maxHeight: 4096, maxFramerate: 60 },
          { profile: "hevcMain", maxWidth: 4096, maxHeight: 2304, maxFramerate: 30 }
        ]
      }
    })),
    variant(windows, "acceptance-windows-portrait-off", (persona) => ({
      ...persona,
      media: {
        videoDecoders: [
          { profile: "h264", maxResolution: "4096x2304", portrait: false },
          { profile: "hevcMain", maxResolution: "8192x4352", portrait: false }
        ],
        videoEncoders: []
      }
    })),
    variant(windows, "acceptance-windows-av1-media", (persona) => ({
      ...persona,
      media: {
        videoDecoders: [
          { profile: "h264", maxResolution: "4096x4096", portrait: false },
          { profile: "av1Main", maxResolution: "8192x8192", portrait: false },
          { profile: "av1High", maxResolution: "8192x8192", portrait: false },
          { profile: "av1Professional", maxResolution: "8192x8192", portrait: false }
        ],
        videoEncoders: [
          { profile: "vp8", maxWidth: 1920, maxHeight: 1080, maxFramerate: 30 },
          { profile: "vp9Profile0", maxWidth: 3840, maxHeight: 2160, maxFramerate: 60 },
          { profile: "av1Main", maxWidth: 8192, maxHeight: 8192, maxFramerate: 30 }
        ]
      }
    })),
    variant(windows, "acceptance-windows-encoder-ranges", (persona) => ({
      ...persona,
      media: {
        ...persona.media,
        videoEncoders: [
          { profile: "h264High", maxWidth: 1920, maxHeight: 1080, maxFramerate: 60 },
          { profile: "h264High", maxWidth: 3840, maxHeight: 2160, maxFramerate: 30 }
        ]
      }
    })),
    variant(windows, "acceptance-windows-nvidia-media", (persona) => ({
      ...persona,
      graphics: {
        ...persona.graphics,
        gpu: { vendorId: 0x10de, deviceId: 0x2860, description: "NVIDIA GeForce RTX 4070 Laptop GPU" }
      },
      media: {
        videoDecoders: [
          { profile: "h264", maxResolution: "4096x4096", portrait: false },
          { profile: "vp9Profile0", maxResolution: "8192x8192", portrait: false },
          { profile: "av1Main", maxResolution: "8192x8192", portrait: false },
          { profile: "hevcMain", maxResolution: "8192x8192", portrait: false }
        ],
        videoEncoders: []
      }
    })),
    variant(windows, "acceptance-windows-qualcomm-media", (persona) => ({
      ...persona,
      operatingSystem: { name: "windows", platformVersion: "19.0.0", architecture: "arm", bitness: "64", wow64: false },
      graphics: {
        ...persona.graphics,
        gpu: { vendorId: 0x4d4f4351, deviceId: 0x36334330, description: "Qualcomm(R) Adreno(TM) X1-85 GPU" }
      },
      media: {
        videoDecoders: [
          { profile: "h264", maxResolution: "4096x2304", portrait: true },
          { profile: "vp9Profile0", maxResolution: "8192x8192", portrait: false },
          { profile: "av1Main", maxResolution: "8192x8192", portrait: false },
          { profile: "hevcMain", maxResolution: "8192x8192", portrait: false }
        ],
        videoEncoders: []
      }
    })),
    variant(windows, "acceptance-windows-11-21h2", (persona) => ({
      ...persona,
      operatingSystem: { name: "windows", platformVersion: "14.0.0", architecture: "x86", bitness: "64", wow64: false }
    })),
    variant(windows, "acceptance-windows-11-22h2", (persona) => ({
      ...persona,
      operatingSystem: { name: "windows", platformVersion: "15.0.0", architecture: "x86", bitness: "64", wow64: false }
    })),
    variant(windows, "acceptance-windows-no-media", (persona) => ({
      ...persona,
      mediaDevices: { audioInput: false, videoInput: false, audioOutput: false },
      media: { videoDecoders: [{ profile: "h264", maxResolution: "1920x1088", portrait: false }], videoEncoders: [] }
    })),
    variant(windows, "acceptance-windows-10-media", (persona) => ({
      ...persona,
      operatingSystem: windows10
    }))
  ]
}

/** Supported Windows identities with distinct release, architecture and bitness settings. */
export const operatingSystemSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => [
  windowsSession(version),
  windowsArmSession(version),
  windowsVariant(version, "acceptance-windows-32", "32", false),
  windowsVariant(version, "acceptance-windows-wow64", "64", true)
]

/** Reads the supported Windows identities at once. */
export const readOperatingSystemSessions = readSessions(operatingSystemSessionsFor)

/**
 * The Ubuntu 26.04 laptop the Linux values were measured on, as a Persona in
 * New York: GNOME on Wayland with the Yaru theme, Intel Ice Lake graphics,
 * its 1080p panel at 125% and its first window as Chrome opens it. It reports
 * no memory of its own, so it keeps the representative amount, as the
 * Windows fixtures do; `linuxMemorySession` reports the laptop's.
 */
const linuxSession = (browserVersion: string): BrowserContext.SessionSettings => ({
  persona: {
    schemaVersion: 1,
    id: "acceptance-linux",
    browserVersion,
    operatingSystem: { name: "linux", platformVersion: "", architecture: "x86", bitness: "64", wow64: false },
    hardware: { concurrency: 8, deviceMemory: 8, cpuPerformance: 3 },
    display: {
      width: 1536,
      height: 864,
      availableWidth: 1536,
      availableHeight: 864,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 1.25,
      availableLeft: 0,
      availableTop: 0,
      colorGamut: "srgb",
      highDynamicRange: false
    },
    input: { maxTouchPoints: 0, pointer: "fine", hover: true },
    window: { state: "normal", bookmarksBar: false, x: 0, y: 0, width: 1050, height: 844 },
    preferences: { colorScheme: "light", reducedMotion: false, reducedTransparency: false },
    fonts: { packs: [], extraFamilies: [] },
    graphics: {
      gpu: { vendorId: 0x8086, deviceId: 0x8a56, description: "Mesa Intel(R) UHD Graphics (ICL GT1)" },
      webgl: { maxSamples: 16 },
      webgpu: null
    },
    audio: {
      sampleRate: 48000,
      maxChannelCount: 2,
      periodFrames: 512,
      outputLatencyMs: { interactive: 40, balanced: 48, playback: 80 }
    },
    speech: { voices: [] },
    fieldTrials: { unloadBucket: 2, unloadRolloutPercent: 80 },
    mediaDevices: { audioInput: true, videoInput: true, audioOutput: true },
    media: { videoDecoders: [], videoEncoders: [] },
    linuxDesktop: {
      displayServer: "wayland",
      fontSet: "ubuntu-26.04",
      systemUiFamily: "Ubuntu Sans",
      frame: { width: 24, height: 112 },
      selection: { background: "#f9ccbc", foreground: "#000000" },
      keyboardLayout: "us"
    }
  },
  timezone: "America/New_York",
  languages: ["en-US", "en"]
})

/**
 * An X11 desktop in Berlin: KDE Plasma's panel, window, frame and Breeze
 * colors, and the NVIDIA GPU, as measured on the Plasma machine, where
 * Chrome draws `system-ui` in Plasma's interface font, Noto Sans. It shares
 * the laptop's fonts, Ubuntu 26.04's, and its keyboard layout, and has a
 * desktop's speakers alone. It reports no memory of its own, so it keeps the
 * representative amount.
 */
const linuxX11Session = (browserVersion: string): BrowserContext.SessionSettings => {
  const { persona } = linuxSession(browserVersion)
  return {
    persona: {
      ...persona,
      id: "acceptance-linux-x11",
      hardware: { concurrency: 10, deviceMemory: 16, cpuPerformance: 4 },
      display: {
        ...persona.display,
        width: 1920,
        height: 1080,
        availableWidth: 1920,
        availableHeight: 1036,
        devicePixelRatio: 1
      },
      window: { state: "normal", bookmarksBar: false, x: 10, y: 10, width: 945, height: 1016 },
      graphics: {
        gpu: { vendorId: 0x10de, deviceId: 0x2803, description: "NVIDIA GeForce RTX 4060 Ti/PCIe/SSE2" },
        webgl: { maxSamples: 8 },
        webgpu: null
      },
      fieldTrials: { unloadBucket: 0, unloadRolloutPercent: 80 },
      mediaDevices: { audioInput: false, videoInput: false, audioOutput: true },
      linuxDesktop: {
        displayServer: "x11",
        fontSet: "ubuntu-26.04",
        systemUiFamily: "Noto Sans",
        frame: { width: 32, height: 129 },
        selection: { background: "#3daee9", foreground: "#ffffff" },
        keyboardLayout: "us"
      }
    },
    timezone: "Europe/Berlin",
    languages: ["de-DE", "de", "en"]
  }
}

/** The X11 desktop with the laptop's Intel GPU, which X11 draws through desktop OpenGL. */
const linuxIntelX11Session = (browserVersion: string): BrowserContext.SessionSettings =>
  variant(linuxX11Session(browserVersion), "acceptance-linux-intel-x11", (persona) => ({
    ...persona,
    graphics: linuxSession(browserVersion).persona.graphics
  }))

/**
 * A laptop with Ubuntu 24.04's GNOME 46 on Wayland in Chicago, at 1080p and
 * 100%: Ubuntu 24.04's fonts and the same Yaru theme as the 26.04 laptop,
 * with a GPU whose values were measured under Wayland, the 26.04 laptop's.
 */
const linuxUbuntu2404Session = (browserVersion: string): BrowserContext.SessionSettings => {
  const { persona } = linuxSession(browserVersion)
  return {
    persona: {
      ...persona,
      id: "acceptance-linux-ubuntu-24.04",
      hardware: { concurrency: 8, deviceMemory: 16, cpuPerformance: 3 },
      display: {
        ...persona.display,
        width: 1920,
        height: 1080,
        availableWidth: 1920,
        availableHeight: 1080,
        devicePixelRatio: 1
      },
      window: { state: "normal", bookmarksBar: false, x: 0, y: 0, width: 945, height: 1060 },
      fieldTrials: { unloadBucket: 5, unloadRolloutPercent: 80 },
      linuxDesktop: {
        displayServer: "wayland",
        fontSet: "ubuntu-24.04",
        systemUiFamily: "Ubuntu Sans",
        frame: { width: 20, height: 110 },
        selection: { background: "#f9ccbc", foreground: "#000000" },
        keyboardLayout: "us"
      }
    },
    timezone: "America/Chicago",
    languages: ["en-US", "en"]
  }
}

/**
 * A desktop with Ubuntu 24.04's GNOME 46 on Xorg in London: GNOME's top bar
 * and Ubuntu's dock, Chrome's window inside them, and Yaru's selection as
 * Chrome takes it under X11, with the NVIDIA GPU measured under X11.
 */
const linuxUbuntu2404XorgSession = (browserVersion: string): BrowserContext.SessionSettings => {
  const { persona } = linuxX11Session(browserVersion)
  return {
    persona: {
      ...persona,
      id: "acceptance-linux-ubuntu-24.04-xorg",
      hardware: { concurrency: 8, deviceMemory: 16, cpuPerformance: 3 },
      display: {
        ...persona.display,
        availableWidth: 1854,
        availableHeight: 1048,
        availableLeft: 66,
        availableTop: 32
      },
      window: { state: "normal", bookmarksBar: false, x: 76, y: 42, width: 912, height: 1028 },
      linuxDesktop: {
        displayServer: "x11",
        fontSet: "ubuntu-24.04",
        systemUiFamily: "Ubuntu Sans",
        frame: { width: 44, height: 131 },
        selection: { background: "#e95420", foreground: "#ffffff" },
        keyboardLayout: "us"
      }
    },
    timezone: "Europe/London",
    languages: ["en-GB", "en"]
  }
}

/**
 * A budget laptop with Linux Mint 22.3's Cinnamon in Madrid, at 1366x768:
 * Cinnamon's bottom panel, Mint's fonts, Cinnamon's interface font, Ubuntu,
 * and its Mint-Y-Aqua theme, with an Intel GPU measured under X11, the 26.04
 * laptop's under XWayland, and a laptop's microphone and camera.
 */
const linuxMintSession = (browserVersion: string): BrowserContext.SessionSettings => {
  const { persona } = linuxX11Session(browserVersion)
  const laptop = linuxSession(browserVersion).persona
  return {
    persona: {
      ...persona,
      id: "acceptance-linux-mint",
      hardware: { concurrency: 4, deviceMemory: 8, cpuPerformance: 2 },
      display: {
        ...persona.display,
        width: 1366,
        height: 768,
        availableWidth: 1366,
        availableHeight: 728
      },
      window: { state: "normal", bookmarksBar: false, x: 10, y: 10, width: 1050, height: 708 },
      graphics: laptop.graphics,
      fieldTrials: { unloadBucket: 7, unloadRolloutPercent: 80 },
      mediaDevices: laptop.mediaDevices,
      linuxDesktop: {
        displayServer: "x11",
        fontSet: "mint-22.3",
        systemUiFamily: "Ubuntu",
        frame: { width: 44, height: 131 },
        selection: { background: "#1f9ede", foreground: "#ffffff" },
        keyboardLayout: "us"
      }
    },
    timezone: "Europe/Madrid",
    languages: ["es-ES", "es", "en"]
  }
}

/**
 * A laptop with Debian 13's GNOME 48 on Wayland in Paris: Debian's fonts less
 * Symbola, GNOME's interface font, Cantarell, and the Adwaita theme, with the
 * 26.04 laptop's Ice Lake GPU, the only Intel GPU measured under Wayland, its
 * 8 threads, and a laptop's microphone and camera.
 */
const linuxDebianSession = (browserVersion: string): BrowserContext.SessionSettings => {
  const { persona } = linuxUbuntu2404Session(browserVersion)
  return {
    persona: {
      ...persona,
      id: "acceptance-linux-debian",
      hardware: { concurrency: 8, deviceMemory: 8, cpuPerformance: 3 },
      fieldTrials: { unloadBucket: 9, unloadRolloutPercent: 80 },
      linuxDesktop: {
        displayServer: "wayland",
        fontSet: "debian-13-gnome",
        systemUiFamily: "Cantarell",
        frame: { width: 24, height: 112 },
        selection: { background: "#c2daf7", foreground: "#000000" },
        keyboardLayout: "us"
      }
    },
    timezone: "Europe/Paris",
    languages: ["fr-FR", "fr", "en"]
  }
}

/** The laptop on Wayland, and X11 desktops with NVIDIA's and Intel's GPUs, all with Ubuntu 26.04's fonts. */
const ubuntu2604SessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => [
  linuxSession(version),
  linuxX11Session(version),
  linuxIntelX11Session(version)
]

/**
 * The four desktops above, each with its own distribution's font set:
 * Ubuntu 24.04's, Linux Mint 22.3's and Debian 13's, which the browser
 * presents once `linuxFontSets` is implemented; until then it refuses their
 * Personas.
 */
const linuxFontSetSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => [
  linuxUbuntu2404Session(version),
  linuxUbuntu2404XorgSession(version),
  linuxMintSession(version),
  linuxDebianSession(version)
]

/**
 * A Session with its window maximized, as a person's Chrome reopens a window
 * they left maximized, and under Wayland the compositor's work area that
 * window fills.
 */
const maximized = (
  session: BrowserContext.SessionSettings,
  waylandWorkArea?: PersonaLinuxDesktop["waylandWorkArea"]
): BrowserContext.SessionSettings =>
  variant(session, `${session.persona.id}-maximized`, (persona) => ({
    ...persona,
    window: { state: "maximized", bookmarksBar: false },
    linuxDesktop: { ...persona.linuxDesktop!, ...(waylandWorkArea === undefined ? {} : { waylandWorkArea }) }
  }))

/**
 * The laptop and the four desktops above maximized: GNOME Shell keeps
 * Ubuntu's top bar and dock and Debian 13's top bar from the window, and
 * under X11 the window fills the work area the display reports.
 */
const linuxMaximizedSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => [
  maximized(linuxSession(version), { width: 1469, height: 832 }),
  maximized(linuxUbuntu2404Session(version), { width: 1854, height: 1048 }),
  maximized(linuxUbuntu2404XorgSession(version)),
  maximized(linuxMintSession(version)),
  maximized(linuxDebianSession(version), { width: 1920, height: 1048 })
]

/**
 * The Linux Sessions: those with Ubuntu 26.04's fonts, once their font sets
 * are presented the four others, and once a maximized window is presented
 * the laptop and those four maximized.
 */
export const linuxSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => [
  ...ubuntu2604SessionsFor(version),
  ...(implemented.has("linuxFontSets") ? linuxFontSetSessionsFor(version) : []),
  ...(implemented.has("linuxFontSets") && implemented.has("linuxMaximizedWindow")
    ? linuxMaximizedSessionsFor(version)
    : [])
]

/** The laptop reporting its own memory, 8 GB, which the operating system gives as 7,278,104,576 bytes. */
const linuxMemorySession = (browserVersion: string): BrowserContext.SessionSettings =>
  variant(linuxSession(browserVersion), "acceptance-linux-memory", (persona) => ({
    ...persona,
    hardware: { ...persona.hardware, physicalMemory: laptopPhysicalMemory }
  }))

/** The Linux Sessions, and the laptop reporting its memory, which only the hardware surface applies. */
export const linuxHardwareSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => [
  ...linuxSessionsFor(version),
  linuxMemorySession(version)
]

/** Every Linux Session modeled on a measured desktop, whether or not the browser presents its font set or window yet. */
export const measuredLinuxSessionsFor = (version: string): ReadonlyArray<BrowserContext.SessionSettings> => [
  ...ubuntu2604SessionsFor(version),
  linuxMemorySession(version),
  ...linuxFontSetSessionsFor(version),
  ...linuxMaximizedSessionsFor(version)
]

/** Reads the Linux Sessions at once. */
export const readLinuxSessions = readSessions(linuxSessionsFor)
