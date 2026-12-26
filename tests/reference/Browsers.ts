// SPDX-License-Identifier: AGPL-3.0-only
import { Browser, BrowserContext, Connection, Page, PipeTransport, Targets } from "@xrio-ai/driver"
import { Guard, Relay } from "@xrio-ai/engine"
import { Duration, Effect, FileSystem, Layer } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { detectorNames, summarize } from "./Detectors.ts"
import { fieldTrialSwitches } from "./FieldTrials.ts"
import type { Fixture, From, Network, ProxiedRequest, RecordedRequest } from "./Fixture.ts"
import type { Versions } from "./ReferenceVersion.ts"
import { executable, ReferenceSetupError } from "./Setup.ts"

/**
 * What one browser showed the probe site: the readings its pages reported,
 * the requests they made, its TLS, and what the upstream proxy received, if
 * it went through one.
 */
export interface Reading {
  /** The browser's version, as `Browser.getVersion` names its product, without the name. */
  readonly version: string
  readonly report: unknown
  readonly requests: ReadonlyArray<RecordedRequest>
  readonly network: Network
  readonly proxied: ReadonlyArray<ProxiedRequest>
  /** What the upstream proxy was asked for that was not the fixtures': evidence only. */
  readonly elsewhere: ReadonlyArray<string>
  /** What each fingerprinting library concluded, on a run that loads them, by library. */
  readonly detectors: Readonly<Record<string, unknown>>
}

/**
 * How a run reaches the fixtures: Direct, or through the recording upstream
 * proxy, which Xrio Browser's Relay goes to as a Proxy Source and the
 * reference is configured with.
 */
export type Route = "Direct" | "ProxySource"

/** The screen every browser has, as the Engine gives Xrio Browser's. */
export const screen = { width: 1920, height: 1080 }

/**
 * Fails unless everything of a reading came the way it should. Direct, the
 * fixtures hear from the Relay for Xrio Browser and from the browser for the
 * reference, and the upstream proxy hears nothing. Through the proxy, the
 * fixtures hear from the proxy alone, and the proxy hears from the Relay,
 * with its credentials, for Xrio Browser, and from the browser, with none,
 * for the reference. A browser that sent some requests around the Relay or
 * the proxy would match the reference and leave them unchecked.
 */
export const checkRoute = (run: string, reading: Reading, xrio: boolean, route: Route) => {
  const own: From = xrio ? "harness" : "browser"
  const toFixtures: From = route === "ProxySource" ? "proxy" : own
  const astray = [
    ...reading.requests.filter((request) => request.from !== toFixtures).map((request) =>
      `${request.target} from the ${request.from}`
    ),
    ...reading.network.hellos.filter((connection) => connection.from !== toFixtures).map((connection) =>
      `a TLS connection from the ${connection.from}`
    ),
    ...(route === "Direct"
      ? reading.proxied.map((request) => `${request.target} to the upstream proxy`)
      : reading.proxied.filter((request) => request.from !== own || request.credentials !== xrio).map((request) =>
        `${request.method} ${request.target} to the upstream proxy from the ${request.from} ${
          request.credentials ? "with" : "without"
        } credentials`
      ))
  ]
  return astray.length === 0
    ? Effect.succeed(reading)
    : Effect.fail(new ReferenceSetupError({ message: `${run} sent ${astray.join(", ")} the wrong way` }))
}

/**
 * The probe page's report for `run`, once it has reported, `open` has opened
 * the critical-hints page and the browser has retried it, then the HTTPS
 * page, then, on a run that loads them, `openLibrary` each fingerprinting
 * library's page until it posts, and the requests have settled. With what
 * each library concluded.
 */
const browse = Effect.fn("Browsers.browse")(function*<E, R, LibraryE, LibraryR>(
  fixture: Fixture,
  run: string,
  open: (url: string) => Effect.Effect<unknown, E, R>,
  openLibrary: ((url: string) => Effect.Effect<unknown, LibraryE, LibraryR>) | undefined
) {
  const report = yield* fixture.report(run)
  yield* open(fixture.criticalUrl(run))
  yield* fixture.awaitRequests(run, "fresh-site/critical", 2)
  yield* open(fixture.tlsUrl(run))
  yield* fixture.awaitRequests(run, "tls-site/tls", 1)
  // Each fingerprinting library in turn.
  const detectors: Record<string, unknown> = {}
  if (openLibrary !== undefined) {
    for (const name of detectorNames) {
      yield* openLibrary(fixture.detectorUrl(run, name))
      detectors[name] = summarize(name, yield* fixture.detector(run, name))
    }
  }
  yield* fixture.settle(run)
  return { report, detectors }
})

/**
 * What `run` showed, once its browser has closed and every TLS connection
 * with it, so that nothing can still add to it: a snapshot of its requests
 * and captures, checked. Fails if a request every run makes is missing, if a
 * capture could not be read, if a run through the proxy opened no tunnel, or
 * if anything came the wrong way.
 */
const finish = Effect.fn("Browsers.finish")(function*(
  fixture: Fixture,
  run: string,
  { report, version, detectors }: {
    readonly report: unknown
    readonly version: string
    readonly detectors: Readonly<Record<string, unknown>>
  },
  xrio: boolean,
  route: Route
) {
  yield* fixture.awaitClosed
  const missing = fixture.missing(run)
  if (missing.length > 0) {
    return yield* new ReferenceSetupError({ message: `${run} made no request to ${missing.join(", ")}` })
  }
  const captured = fixture.network(run)
  const network: Network = {
    hellos: [...captured.hellos],
    http2: [...captured.http2],
    abandoned: [...captured.abandoned]
  }
  // A capture that failed would compare equal to another failed one.
  const failed = [...network.hellos.map(({ hello }) => hello), ...network.http2.map(({ start }) => start)].flatMap((
    capture
  ) => "error" in capture ? [capture.error] : [])
  if (network.hellos.length === 0 || network.http2.length === 0 || failed.length > 0) {
    return yield* new ReferenceSetupError({
      message:
        `${run}'s TLS could not be read: ${network.hellos.length} ClientHellos, ${network.http2.length} HTTP/2 starts${
          failed.length === 0 ? "" : `, ${failed.join("; ")}`
        }`
    })
  }
  const proxied = [...fixture.proxied(run)]
  if (
    route === "ProxySource" && !proxied.some((request) => request.method === "CONNECT" && request.target === "tls-site")
  ) {
    return yield* new ReferenceSetupError({
      message: `${run} opened no tunnel to the HTTPS fixture through the upstream proxy`
    })
  }
  const reading: Reading = {
    version,
    report,
    requests: [...fixture.requests(run)],
    network,
    proxied,
    elsewhere: [...fixture.elsewhere(run)],
    detectors
  }
  return yield* checkRoute(run, reading, xrio, route)
})

/**
 * Starts a browser over its DevTools pipe with `switches`, and returns its
 * connection, which closes the browser when the scope closes, its version,
 * its process's ID, and an effect that waits for its exit code. `spawned`,
 * when given, runs with that ID as soon as the process exists, before the
 * browser has answered over its pipe, so that what watches the browser
 * sees it from its start.
 */
export const start = Effect.fn("Browsers.start")(function*<E = never, R = never>(
  executablePath: string,
  switches: ReadonlyArray<string>,
  environment: Readonly<Record<string, string>>,
  spawned?: (pid: number) => Effect.Effect<void, E, R>
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(
    ChildProcess.make(executablePath, switches, {
      env: environment,
      extendEnv: false,
      stdin: "ignore",
      stdout: "ignore",
      // Not a pipe: a browser whose stderr pipe fills up stops working.
      stderr: "ignore",
      forceKillAfter: Duration.seconds(5),
      additionalFds: {
        [`fd${PipeTransport.commandFd}`]: { type: "input" },
        [`fd${PipeTransport.eventFd}`]: { type: "output" }
      }
    })
  )
  if (spawned !== undefined) yield* spawned(handle.pid)
  const connection = yield* Connection.make(yield* PipeTransport.make(handle))
  yield* Effect.addFinalizer(() =>
    connection.send("Browser.close", {}, { timeout: Duration.seconds(5) }).pipe(
      Effect.ignore,
      Effect.andThen(connection.closed),
      Effect.timeout(Duration.seconds(5)),
      Effect.ignore
    )
  )
  const { product } = yield* connection.send("Browser.getVersion", {}, { timeout: Duration.seconds(30) })
  return { connection, version: product.replace(/^[^/]*\//, ""), pid: handle.pid, exitCode: handle.exitCode }
})

/**
 * A Session's Persona and its timezone and languages, for the running
 * browser's version, which every Persona must claim.
 */
export type PersonaFor = (browserVersion: string) => BrowserContext.SessionSettings

/**
 * One browser's run, logged as it starts and with how long it took, and
 * failed by name after two minutes: a run that hangs then names itself,
 * rather than running out the test's time with nothing to say where.
 */
const logged = <A, E, R>(run: string, effect: Effect.Effect<A, E, R>) =>
  Effect.logInfo(`${run} starts`).pipe(
    Effect.andThen(Effect.timed(effect)),
    Effect.tap(([duration]) => Effect.logInfo(`${run} read in ${Duration.format(duration)}`)),
    Effect.map(([, result]) => result),
    Effect.timeoutOrElse({
      duration: Duration.minutes(2),
      orElse: () => Effect.fail(new ReferenceSetupError({ message: `${run} took more than two minutes` }))
    })
  )

/** The switch by which a browser trusts the HTTPS fixture's certificate, and no other. */
const trustFixture = (fixture: Fixture) => `--ignore-certificate-errors-spki-list=${fixture.spkiPin}`

/**
 * Reads the probe site in Xrio Browser as the Engine runs it: started with
 * the driver's switches and request settings for the Engine's options, plus
 * the switch that trusts the HTTPS fixture, in a Session presenting the
 * machine, or made with `persona` through `Xrio.createSessionContext`, whose
 * requests go through the Relay on `route`, whose targets the driver follows
 * as the Engine does, and whose page the driver opens and navigates. On the
 * run that loads the fingerprinting libraries, each library's page opens in
 * a window of its own instead, as the reference opens it.
 */
export const readXrio = Effect.fn("Browsers.readXrio")(function*(
  fixture: Fixture,
  run: string,
  route: Route,
  persona?: PersonaFor
) {
  const report = yield* logged(run, Effect.scoped(browseXrio(fixture, run, route, persona)))
  return yield* finish(fixture, run, report, true, route)
}, (effect) =>
  effect.pipe(
    // The fixtures and the upstream proxy are on loopback, which the Relay's Guard otherwise refuses.
    Effect.provide(Relay.layer().pipe(Layer.provide(Guard.layer({ allow: ["127.0.0.1", "127.0.0.2", "localhost"] }))))
  ))

/** Xrio Browser's part of `readXrio`, until its browser closes with the scope. */
const browseXrio = Effect.fn("Browsers.browseXrio")(function*(
  fixture: Fixture,
  run: string,
  route: Route,
  persona: PersonaFor | undefined
) {
  const executablePath = yield* executable("XRIO_BROWSER_PATH", "a build of Xrio Browser")
  const fileSystem = yield* FileSystem.FileSystem
  const options: Browser.LaunchOptions = {
    executablePath,
    headless: true,
    screen,
    webRtcPolicy: "disable_non_proxied_udp",
    environment: Browser.environmentFrom(process.env)
  }
  const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-reference-xrio-" })
  yield* Browser.prepareUserDataDir(userDataDir)
  const { connection, version } = yield* start(executablePath, [
    trustFixture(fixture),
    ...Browser.requestSwitches(Browser.requestSettings),
    ...Browser.switches(options, userDataDir)
  ], options.environment)
  const relay = yield* Relay.Relay
  // A Proxy Source whose user name sets a sticky session, as every one must.
  const { proxyServer } = yield* relay.open(
    route === "Direct"
      ? { _tag: "Direct" }
      : { _tag: "ProxySource", url: fixture.proxyUrl.replace("http://", `http://user-session-${run}:secret@`) }
  )
  const browserContext = yield* BrowserContext.make(connection, {
    proxyServer,
    ...(persona === undefined ? {} : { session: persona(version) })
  })
  // Every target of the Session followed, as the Engine follows them.
  yield* (yield* Targets.make(connection)).follow(browserContext)
  const page = yield* Page.open(browserContext)
  fixture.begin(run)
  const navigate = (url: string) => Page.navigate(page, url, { maxWait: Duration.seconds(30) })
  yield* navigate(fixture.url(run))
  // The libraries run in a Session that presents the machine and goes Direct,
  // each page in a window of its own, as the reference opens them. A page's
  // navigation after its first, to the same origin too, gets a new widget,
  // which the browser sends its window's place and size only when it shows
  // it, at the commit, so the page's first scripts can read an outer window
  // of 0 by 0, in Chrome with a window too, and BotD calls a focused page
  // that does headless. A window opened with its page's address keeps the
  // widget it was shown with, so the page has its window from its first
  // script, and no library's verdict depends on which side won that race.
  const openWindow = (url: string) =>
    connection.send("Target.createTarget", { url, browserContextId: browserContext.id, newWindow: true })
  const read = yield* browse(
    fixture,
    run,
    navigate,
    route === "Direct" && persona === undefined ? openWindow : undefined
  )
  return { ...read, version }
})

/**
 * How the reference runs: headful under Xvfb or headless, in its regular
 * profile or off the record, on a route, and with or without Chrome for
 * Testing's own information bar.
 */
export interface ReferenceMode {
  readonly headless: boolean
  readonly context: "regular" | "offTheRecord"
  readonly route: Route
  /**
   * Hides Chrome for Testing's information bar, which takes content height in
   * its build alone, with `--test-type=gpu`, the only switch that hides it
   * (`chrome/browser/ui/startup/infobar_utils.cc`).
   */
  readonly withoutInfobar?: boolean
  /**
   * The languages the profile prefers, in order, as a person sets them in
   * Chrome's settings, which the profile's preferences hold before it starts;
   * Chrome's own default without them.
   */
  readonly languages?: ReadonlyArray<string>
}

/**
 * The reference's launch: only what control needs, Chromium's feature
 * defaults as Xrio Browser's build has them, except the field-trial state
 * Xrio Browser presents (`FieldTrials.ts`), and Xrio Browser's screen and
 * window size; then the caller's `more`, and a blank first page. The parity
 * harness and the Widevine reference case both launch Chrome for Testing
 * with these, so that the two compare with the same browser; what only the
 * probe site needs is `modeSwitches`.
 */
export const referenceSwitches = (
  userDataDir: string,
  more: ReadonlyArray<string> = []
): ReadonlyArray<string> => [
  "--remote-debugging-pipe",
  `--user-data-dir=${userDataDir}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-field-trial-config",
  ...fieldTrialSwitches,
  `--window-size=${screen.width},${screen.height}`,
  ...more,
  "about:blank"
]

/**
 * What the reference's launch adds for the probe site in `mode`: the switch
 * that trusts the HTTPS fixture, which Xrio Browser gets too, the upstream
 * proxy on the Proxy Source route, headless mode where `mode` asks for it,
 * with WebGL on SwiftShader on Linux as Xrio Browser's driver asks for it,
 * and the information bar hidden where it asks for that.
 */
const modeSwitches = (mode: ReferenceMode, fixture: Fixture): ReadonlyArray<string> => [
  trustFixture(fixture),
  // The proxy for every request, loopback included, which Chrome would otherwise send around it.
  ...(mode.route === "ProxySource" ? [`--proxy-server=${fixture.proxyUrl}`, "--proxy-bypass-list=<-loopback>"] : []),
  ...(mode.headless ? ["--headless", `--screen-info={${screen.width}x${screen.height}}`] : []),
  // From Chromium 159, headless Chrome on Linux turns the GPU off without a
  // GL switch, where it chose SwiftShader for WebGL before.
  ...(mode.headless && process.platform === "linux" ? ["--use-angle=swiftshader-webgl"] : []),
  ...(mode.withoutInfobar === true ? ["--test-type=gpu"] : [])
]

/**
 * Reads the probe site in the reference browser, Chrome for Testing of the
 * reference's version, named by `XRIO_REFERENCE_PATH`. Its pages open by their
 * address alone, each in a new window, with no DevTools domain attached.
 */
export const readReference = Effect.fn("Browsers.readReference")(function*(
  fixture: Fixture,
  run: string,
  mode: ReferenceMode
) {
  const report = yield* logged(run, Effect.scoped(browseReference(fixture, run, mode)))
  return yield* finish(fixture, run, report, false, mode.route)
})

/** The reference's part of `readReference`, until its browser closes with the scope. */
const browseReference = Effect.fn("Browsers.browseReference")(function*(
  fixture: Fixture,
  run: string,
  mode: ReferenceMode
) {
  const executablePath = yield* executable(
    "XRIO_REFERENCE_PATH",
    "Chrome for Testing of the reference's version (packages/engine/tools/chrome-for-testing-version.sh)"
  )
  const fileSystem = yield* FileSystem.FileSystem
  // Its user data directory and, beside it, the X server's cookie, as the driver keeps them for Xrio Browser.
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-reference-" })
  const userDataDir = `${directory}/user-data`
  yield* fileSystem.makeDirectory(userDataDir)
  const inherited = Browser.environmentFrom(process.env)
  // Headful on an X server of its own, as the driver starts one for Xrio Browser, with no switch for its graphics.
  const display = mode.headless ? undefined : yield* Browser.virtualDisplay(screen, directory, inherited)
  if (mode.languages !== undefined) {
    yield* fileSystem.makeDirectory(`${userDataDir}/Default`)
    yield* fileSystem.writeFileString(
      `${userDataDir}/Default/Preferences`,
      JSON.stringify({ intl: { accept_languages: mode.languages.join(",") } })
    )
  }
  const environment = { ...inherited, ...display?.environment }
  const { connection, version } = yield* start(
    executablePath,
    [...(display?.switches ?? []), ...referenceSwitches(userDataDir, modeSwitches(mode, fixture))],
    environment
  )
  // In a window of its own, as each Session's page is: new windows cascade
  // from the first one's position.
  const browserContextId = mode.context === "regular"
    ? undefined
    : (yield* connection.send("Target.createBrowserContext", {})).browserContextId
  const open = (url: string) =>
    connection.send(
      "Target.createTarget",
      browserContextId === undefined ? { url, newWindow: true } : { url, browserContextId }
    )
  fixture.begin(run)
  yield* open(fixture.url(run))
  // Only the references the libraries' flags are compared with: headful, and headless without the bar for the
  // host's and a person's flags. The others would only label differences.
  const compared = mode.context === "regular" && (!mode.headless || mode.withoutInfobar === true)
  const read = yield* browse(fixture, run, open, mode.route === "Direct" && compared ? open : undefined)
  return { ...read, version }
})

/**
 * Fails unless every reading of Xrio Browser, `xrio`, is the version
 * `versions` pins, and every reading of Chrome for Testing, `references`, the
 * reference's version for it (`ReferenceVersion.ts`): a browser of another
 * version differs everywhere, which compares nothing, and a build of Xrio
 * Browser left from an earlier version must not pass as one of the pinned.
 */
export const comparableVersions = Effect.fn("Browsers.comparableVersions")(function*(
  xrio: ReadonlyArray<readonly [run: string, reading: Reading]>,
  references: ReadonlyArray<readonly [run: string, reading: Reading]>,
  versions: Versions
) {
  const wrong = [
    ...xrio.filter(([, reading]) => reading.version !== versions.xrio).map(([run, reading]) =>
      `${run} is version ${reading.version}, not ${versions.xrio}, the version browser/chromium_version.txt pins`
    ),
    ...references.filter(([, reading]) => reading.version !== versions.reference).map(([run, reading]) =>
      `${run} is version ${reading.version}, not ${versions.reference}, the reference's version for ` +
      `${versions.xrio} (packages/engine/tools/chrome-for-testing-version.sh)`
    )
  ]
  if (wrong.length === 0) return versions
  return yield* new ReferenceSetupError({ message: `${wrong.join("; ")}: the harness compares nothing else` })
})
