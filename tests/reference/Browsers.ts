// SPDX-License-Identifier: AGPL-3.0-only
import { Browser, BrowserContext, Connection, Page, PipeTransport } from "@xrio/driver"
import { Guard, Relay } from "@xrio/engine"
import { Duration, Effect, FileSystem, Layer, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { Fixture, RecordedRequest } from "./Fixture.ts"
import { executable, ReferenceSetupError } from "./Setup.ts"

/** What one browser showed the probe site: the readings its pages reported, and the requests they made. */
export interface Reading {
  readonly report: unknown
  readonly requests: ReadonlyArray<RecordedRequest>
}

/**
 * Fails unless every request of a reading came the way it should: through
 * the Relay for Xrio Browser, and straight from the browser for the
 * reference. A browser that sent some requests around the Relay would match
 * the reference, which goes direct, and leave the Relay unchecked.
 */
const checkRoute = (run: string, reading: Reading, relayed: boolean) => {
  const astray = reading.requests.filter((request) => request.relayed !== relayed)
  return astray.length === 0
    ? Effect.succeed(reading)
    : Effect.fail(
      new ReferenceSetupError({
        message: `${run} sent ${astray.map((request) => request.target).join(", ")} ${
          relayed ? "around the Relay" : "through this process"
        }`
      })
    )
}

/** The screen every browser has, as the Engine gives Xrio Browser's. */
const screen = { width: 1920, height: 1080 }

/**
 * The probe page's report for `run`, and once `openCritical` has opened the
 * critical-hints page, the browser has retried it, and its requests have
 * settled, every request the run made.
 */
const collect = Effect.fn("Browsers.collect")(function*<E, R>(
  fixture: Fixture,
  run: string,
  openCritical: Effect.Effect<unknown, E, R>
) {
  const report = yield* fixture.report(run)
  yield* openCritical
  yield* fixture.awaitRequests(run, "fresh-site/critical", 2)
  yield* fixture.settle(run)
  const missing = fixture.missing(run)
  if (missing.length > 0) {
    return yield* new ReferenceSetupError({ message: `${run} made no request to ${missing.join(", ")}` })
  }
  const reading: Reading = { report, requests: fixture.requests(run) }
  return reading
})

/**
 * Reads the probe site in Xrio Browser as the Engine runs it: started by the
 * driver with the Engine's options, in a Session presenting the machine,
 * whose requests go Direct through the Relay, and whose page the driver opens
 * and navigates.
 */
export const readXrio = Effect.fn("Browsers.readXrio")(function*(fixture: Fixture, run: string) {
  const executablePath = yield* executable("XRIO_BROWSER_PATH", "a build of Xrio Browser")
  const { connection } = yield* Browser.launch({
    executablePath,
    headless: true,
    screen,
    webRtcPolicy: "disable_non_proxied_udp",
    environment: Browser.environmentFrom(process.env)
  })
  const relay = yield* Relay.Relay
  const { proxyServer } = yield* relay.open({ _tag: "Direct" })
  const page = yield* Page.open(yield* BrowserContext.make(connection, { proxyServer }))
  fixture.begin(run)
  yield* Page.navigate(page, fixture.url(run), { maxWait: Duration.seconds(30) })
  const reading = yield* collect(
    fixture,
    run,
    Page.navigate(page, fixture.criticalUrl(run), { maxWait: Duration.seconds(30) })
  )
  return yield* checkRoute(run, reading, true)
}, (effect) =>
  effect.pipe(
    Effect.scoped,
    // The fixtures are on loopback, which the Relay's Guard otherwise refuses.
    Effect.provide(Relay.layer().pipe(Layer.provide(Guard.layer({ allow: ["127.0.0.1", "127.0.0.2", "localhost"] }))))
  ))

/**
 * How the reference runs: headful under Xvfb or headless, in its regular
 * profile or off the record, and with or without Chrome for Testing's own
 * information bar.
 */
export interface ReferenceMode {
  readonly headless: boolean
  readonly context: "regular" | "offTheRecord"
  /**
   * Hides Chrome for Testing's information bar, which takes content height in
   * its build alone, with `--test-type=gpu`, the only switch that hides it
   * (`chrome/browser/ui/startup/infobar_utils.cc`).
   */
  readonly withoutInfobar?: boolean
}

/**
 * An X server of its own for the headful reference, on the display it chose,
 * stopped when the scope closes.
 */
const startXvfb = Effect.fn("Browsers.startXvfb")(function*() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(
    ChildProcess.make("Xvfb", ["-displayfd", "3", "-screen", "0", "1920x1080x24", "-nolisten", "tcp", "-noreset"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      forceKillAfter: Duration.seconds(5),
      additionalFds: { fd3: { type: "output" } }
    })
  )
  const display = yield* handle.getOutputFd(3).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runHead,
    Effect.timeoutOrElse({
      duration: Duration.seconds(10),
      orElse: () => Effect.fail(new ReferenceSetupError({ message: "Xvfb did not start in ten seconds" }))
    })
  )
  if (display._tag === "None") return yield* new ReferenceSetupError({ message: "Xvfb exited without a display" })
  return `:${display.value.trim()}`
})

/**
 * The reference's launch: only what control needs, Chromium's feature
 * defaults as Xrio Browser's build has them, and Xrio Browser's screen and
 * window size.
 */
const referenceSwitches = (userDataDir: string, mode: ReferenceMode): ReadonlyArray<string> => [
  "--remote-debugging-pipe",
  `--user-data-dir=${userDataDir}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-field-trial-config",
  `--window-size=${screen.width},${screen.height}`,
  ...(mode.headless ? ["--headless", `--screen-info={${screen.width}x${screen.height}}`] : []),
  ...(mode.withoutInfobar === true ? ["--test-type=gpu"] : []),
  "about:blank"
]

/**
 * Reads the probe site in the reference browser, Chrome for Testing of the
 * same version, named by `XRIO_REFERENCE_PATH`. Its page opens by its address
 * alone, in a new window, with no DevTools domain attached to it.
 */
export const readReference = Effect.fn("Browsers.readReference")(function*(
  fixture: Fixture,
  run: string,
  mode: ReferenceMode
) {
  const executablePath = yield* executable("XRIO_REFERENCE_PATH", "Chrome for Testing of the same version")
  const fileSystem = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const display = mode.headless ? undefined : yield* startXvfb()
  const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-reference-" })
  const environment = Browser.environmentFrom({
    ...process.env,
    ...(display === undefined ? {} : { DISPLAY: display })
  })
  const handle = yield* spawner.spawn(
    ChildProcess.make(executablePath, referenceSwitches(userDataDir, mode), {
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
  const connection = yield* Connection.make(yield* PipeTransport.make(handle))
  yield* Effect.addFinalizer(() =>
    connection.send("Browser.close", {}, { timeout: Duration.seconds(5) }).pipe(
      Effect.ignore,
      Effect.andThen(connection.closed),
      Effect.timeout(Duration.seconds(5)),
      Effect.ignore
    )
  )
  yield* connection.send("Browser.getVersion", {}, { timeout: Duration.seconds(30) })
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
  return yield* checkRoute(run, yield* collect(fixture, run, open(fixture.criticalUrl(run))), false)
}, Effect.scoped)
