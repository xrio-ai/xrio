// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Content } from "@xrio-ai/content"
import {
  Browser,
  BrowserContext,
  type CdpError,
  type CdpTimeout,
  type Connection,
  Page,
  type Protocol
} from "@xrio-ai/driver"
import { visibilityPage, VisibilityReport, visibilityReportPath } from "@xrio-ai/driver/test/VisibilityPage"
import {
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  References,
  Schedule,
  Schema,
  Scope,
  Stream
} from "effect"
import { CountryCode } from "xrio-contract"
import { personaLibraryFolder } from "../src/Files.ts"
import * as Guard from "../src/Guard.ts"
import * as LocationDatabase from "../src/LocationDatabase.ts"
import * as PersonaLibrary from "../src/PersonaLibrary.ts"
import { type Host, machineWarning } from "../src/PersonaSelection.ts"
import * as Relay from "../src/Relay.ts"
import * as SessionPool from "../src/SessionPool.ts"
import * as Stopwatch from "../src/Stopwatch.ts"
import { browserDirectory, browsersToCompare, browserWith, headedOutOfSight, isXrioBrowser } from "./Browsers.ts"
import { folderForWrapper } from "./BuildFolder.ts"
import { pinnedLibrary } from "./Library.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { macosOnLinux } from "./OsRefusals.ts"
import { deviceOf, headerOf, identityOf, requestsFor } from "./RequestIdentity.ts"
import {
  eventually,
  makeFakeProxy,
  makeHttpSite,
  makeStalledSite,
  makeTextSite,
  makeTlsTextSite,
  type Received
} from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]
// A browser that presents the machine: the reference browser, or, where none is named, the browser under test,
// which presents the machine on macOS and Windows.
const machineBrowser = process.env["XRIO_REFERENCE_PATH"] ?? executablePath

const countryCode = Schema.decodeSync(CountryCode)

const machine = SessionPool.machineOs
const maxWait = "10 seconds"

// The timezone a page's scripts see, and its offset on 1 January.
const timezonePage = `<!DOCTYPE html><p id="timezone"></p><script>
document.getElementById("timezone").textContent =
  Intl.DateTimeFormat().resolvedOptions().timeZone + " " + new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset()
</script>`

// The processors and memory a page's scripts see.
const hardwarePage = `<!DOCTYPE html><p id="hardware"></p><script>
document.getElementById("hardware").textContent = navigator.hardwareConcurrency + " " + navigator.deviceMemory
</script>`

// The GPU WebGL names, which a Persona gives as its device's and the machine
// as its own.
const rendererPage = `<!DOCTYPE html><p id="renderer"></p><script>
const gl = document.createElement("canvas").getContext("webgl")
const info = gl && gl.getExtension("WEBGL_debug_renderer_info")
document.getElementById("renderer").textContent = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : ""
</script>`

// What a script sees of its Session: its timezone and offset on 1 January,
// locale, languages, user agent and client hints.
const reading = `const read = () => [
  Intl.DateTimeFormat().resolvedOptions().timeZone + " " + new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset(),
  Intl.DateTimeFormat().resolvedOptions().locale,
  navigator.languages.join(","),
  navigator.userAgent,
  JSON.stringify(navigator.userAgentData)
]
`

// A page whose `readScopes()` reads the page, a frame and a pop-up from
// another site, and each kind of worker. localhost is another site than
// 127.0.0.1, so its frames and pop-ups have a renderer of their own.
// `readingProgress()` says whether `readScopes()` was called, and names the
// scopes that have not answered its latest call, for a test whose wait for it
// ran out.
const scopesPage = `<!DOCTYPE html><script>${reading}
const answer = (source) => new Promise((resolve) => addEventListener("message", function answered(event) {
  if (event.source !== source()) return
  removeEventListener("message", answered)
  resolve(event.data)
}))
let called = false
const unanswered = new Set()
window.readingProgress = () => ({ called, unanswered: [...unanswered] })
const tracked = (name, answering) => {
  unanswered.add(name)
  return answering.then((reading) => {
    unanswered.delete(name)
    return reading
  })
}
window.readScopes = async () => {
  called = true
  const otherSite = location.origin.replace("127.0.0.1", "localhost")
  const frame = document.createElement("iframe")
  const frameRead = answer(() => frame.contentWindow)
  frame.src = otherSite + "/scopes-frame"
  document.body.append(frame)
  const popup = open(otherSite + "/scopes-popup")
  const popupRead = answer(() => popup).finally(() => popup.close())
  const dedicatedWorker = new Promise((resolve) => {
    new Worker("/scopes-dedicated.js").onmessage = (event) => resolve(event.data)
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
  const [frameReading, popupReading, dedicated, shared, service] = await Promise.all([
    tracked("frame", frameRead),
    tracked("popup", popupRead),
    tracked("dedicatedWorker", dedicatedWorker),
    tracked("sharedWorker", sharedWorker),
    tracked("serviceWorker", serviceWorker)
  ])
  return { page: read(), frame: frameReading, popup: popupReading, dedicatedWorker: dedicated, sharedWorker: shared, serviceWorker: service }
}
</script><body>`

const script = (body: string) => ({ status: 200, body: `${reading}${body}`, type: "text/javascript" })

// A page that reports its timezone, as `/lifecycle-report` requests, each
// time it changes, checked every millisecond, every 10 milliseconds anyway,
// and when the page is hidden, frozen and unloaded; and in each report
// whether it has been frozen, so that its unload report alone says so.
const lifecyclePage = `<!DOCTYPE html><script>${reading}
let froze = false
addEventListener("freeze", () => { froze = true }, { capture: true })
const report = (when) =>
  navigator.sendBeacon("/lifecycle-report?" + new URLSearchParams({ when, zone: read()[0], froze: String(froze) }))
let reported = ""
setInterval(() => { if (read()[0] !== reported) { reported = read()[0]; report("change") } }, 1)
setInterval(() => report("beat"), 10)
for (const type of ["visibilitychange", "freeze", "pagehide"]) addEventListener(type, () => report(type), { capture: true })
</script>`

/** What `/lifecycle` pages reported to the site, each as when, in which timezone and whether frozen by then. */
const lifecycleReports = (received: ReadonlyArray<{ readonly line: string }>) =>
  received.flatMap(({ line }) => {
    const target = line.split(" ")[1] ?? ""
    if (!target.startsWith("/lifecycle-report?")) return []
    const report = new URLSearchParams(target.slice("/lifecycle-report?".length))
    return [{ when: report.get("when"), zone: report.get("zone"), froze: report.get("froze") === "true" }]
  })

/** The fields of each report `/visibility` pages sent the site, not yet decoded. */
const visibilityReports = (received: ReadonlyArray<{ readonly line: string }>) =>
  received.flatMap(({ line }) => {
    const target = line.split(" ")[1] ?? ""
    return target.startsWith(`${visibilityReportPath}?`)
      ? [Object.fromEntries(new URLSearchParams(target.slice(visibilityReportPath.length + 1)))]
      : []
  })

// A local IP echo endpoint, and pages that show their timezone and hardware.
const site = makeTextSite({
  "/trace": { status: 200, body: "h=127.0.0.1\nip=93.184.216.34\nloc=de\n" },
  "/broken": { status: 500, body: "failed" },
  // An answer that loads at once, then keeps its page busy for four seconds, so that reading it waits.
  "/trace-busy": {
    status: 200,
    body: `<!DOCTYPE html><p>ip=93.184.216.34</p><script>
addEventListener("load", () => setTimeout(() => { const end = Date.now() + 4000; while (Date.now() < end); }))
</script>`,
    type: "text/html"
  },
  "/trace-with-cookie": { status: 200, body: "ip=93.184.216.34\n", headers: { "set-cookie": "seen=1; Max-Age=3600" } },
  "/timezone": { status: 200, body: timezonePage, type: "text/html" },
  "/hardware": { status: 200, body: hardwarePage, type: "text/html" },
  "/renderer": { status: 200, body: rendererPage, type: "text/html" },
  "/scopes": { status: 200, body: scopesPage, type: "text/html" },
  "/lifecycle": { status: 200, body: lifecyclePage, type: "text/html" },
  "/visibility": { status: 200, body: visibilityPage, type: "text/html" },
  "/scopes-frame": {
    status: 200,
    body: `<!DOCTYPE html><script>${reading}parent.postMessage(read(), "*")</script>`,
    type: "text/html"
  },
  "/scopes-popup": {
    status: 200,
    body: `<!DOCTYPE html><script>${reading}opener.postMessage(read(), "*")</script>`,
    type: "text/html"
  },
  // A frame from localhost, another site, which the page's load waits for.
  "/framed": {
    status: 200,
    body: `<!DOCTYPE html><p id="marker">Parent</p><script>
const frame = document.createElement("iframe")
frame.src = location.origin.replace("127.0.0.1", "localhost") + "/framed-frame"
document.body.append(frame)
</script>`,
    type: "text/html"
  },
  "/framed-frame": { status: 200, body: "<!DOCTYPE html><p id=\"marker\">Frame</p>", type: "text/html" },
  "/scopes-dedicated.js": script("postMessage(read())"),
  "/scopes-shared.js": script("onconnect = (event) => event.ports[0].postMessage(read())"),
  "/scopes-service.js": script("onmessage = (event) => event.ports[0].postMessage(read())")
})

const Reading = Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String, Schema.String])
const Scopes = Schema.Struct({
  page: Reading,
  frame: Reading,
  popup: Reading,
  dedicatedWorker: Reading,
  sharedWorker: Reading,
  serviceWorker: Reading
})

const ReadingProgress = Schema.Struct({ called: Schema.Boolean, unanswered: Schema.Array(Schema.String) })

/** What a command to the page failed with, for a test's message: its tag, and its message or reason when it has one. */
const describedFailure = (error: CdpError) =>
  error._tag === "CdpProtocolError"
    ? `${error._tag}: ${error.message}`
    : error._tag === "CdpConnectionClosed"
    ? `${error._tag}: ${error.reason}`
    : error._tag

/**
 * Fails, once the wait for the `/scopes` page's reading has run out, saying
 * what the page says of the reading when it is then asked: the scopes still
 * pending; that every scope had answered but the reading had not come back;
 * or that the reading had not begun. When the ask itself gets no account, it
 * says why: no answer within its own wait, the command's failure, the page's
 * exception, or an answer that is no account of the reading.
 */
const failWithReadingProgress = (page: Page.Page, timedOut: CdpTimeout) =>
  Effect.gen(function*() {
    const asked = yield* Effect.result(
      page.send("Runtime.evaluate", { expression: "readingProgress()", returnByValue: true }, {
        timeout: Duration.seconds(2)
      })
    )
    const waitEnded = `once the wait of ${timedOut.timeoutMs} ms had run out`
    if (asked._tag === "Failure") {
      return assert.fail(
        asked.failure._tag === "CdpTimeout"
          ? `${waitEnded}, the page answered nothing in ${asked.failure.timeoutMs} ms, not even what it had of the reading`
          : `${waitEnded}, asking the page what it had of the reading failed with ${describedFailure(asked.failure)}`
      )
    }
    const { exceptionDetails, result } = asked.success
    if (exceptionDetails !== undefined) {
      return assert.fail(
        `${waitEnded}, the page threw when asked what it had of the reading: ${
          exceptionDetails.exception?.description ?? exceptionDetails.text
        }`
      )
    }
    const said = Schema.decodeUnknownOption(ReadingProgress)(result.value)
    if (Option.isNone(said)) {
      return assert.fail(
        `${waitEnded}, the page answered with no account of the reading: ${
          result.unserializableValue ?? JSON.stringify(result.value)
        }`
      )
    }
    const whenAsked = `when the page was asked, ${waitEnded}`
    return assert.fail(
      !said.value.called
        ? `the reading had not begun ${whenAsked}`
        : said.value.unanswered.length === 0
        ? `every scope had answered ${whenAsked}, but the reading had not come back`
        : `${said.value.unanswered.join(", ")} still had not answered ${whenAsked}`
    )
  })

/**
 * What a Session shows in every scope of the `/scopes` page. Only the test
 * runs script in the page; the gesture lets it open a pop-up. Its reading
 * takes well under a second, even on a machine kept 99% busy by test suites
 * starting beside it; once in CI it took the whole wait, which said nothing
 * of which scope never answered. So when the wait runs out, the case fails
 * saying what the page then says of the reading (`failWithReadingProgress`).
 */
const scopesShown = (session: SessionPool.Session, origin: string) =>
  Effect.gen(function*() {
    const page = yield* session.openPage
    yield* Page.navigate(page, `${origin}/scopes`, { maxWait })
    const evaluation = yield* page.send("Runtime.evaluate", {
      expression: "readScopes()",
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    }, { timeout: Duration.seconds(15) }).pipe(
      Effect.catchTag("CdpTimeout", (timedOut) => failWithReadingProgress(page, timedOut))
    )
    assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
    return yield* Schema.decodeUnknownEffect(Scopes)(evaluation.result.value)
  })

/**
 * A Session Pool on the browser under test. Its Guard opens loopback, where
 * local sites stand in for the echo endpoint and for sites, and its location
 * database places 93.184.216.0/24 in Berlin.
 */
const makePool = (
  options: Omit<SessionPool.SessionPoolOptions, "browser">,
  browserPath = executablePath ?? "",
  environment = Browser.environmentFrom(process.env)
) =>
  Effect.gen(function*() {
    const berlin = {
      city: { names: { en: "Berlin" } },
      country: { iso_code: "DE" },
      location: { latitude: 52.5244, longitude: 13.4105 }
    }
    const path = yield* temporaryFile(maxMindDb([["93.184.216.0/24", berlin]]))
    return yield* SessionPool.make({
      browser: {
        executablePath: browserPath,
        screen: { width: 1920, height: 1080 },
        environment
      },
      ...options
    }).pipe(
      Effect.provide(Layer.mergeAll(
        // Its own UDP sockets on the loopback, so that nothing listens on the machine's network.
        Relay.layer({ udpAddresses: { v4: "127.0.0.1", v6: "::1" } }).pipe(
          Layer.provide(Guard.layer({ allow: ["127.0.0.1", "localhost"] }))
        ),
        LocationDatabase.layer(path),
        Content.layer
      ))
    )
  })

// An IP echo endpoint that places the exit in Berlin, and a page beside it
// for a Session's first page, so that its request is never the check's.
const inBerlinAnswers = {
  "/trace": { status: 200, body: "ip=93.184.216.34\n" },
  "/page": { status: 200, body: "<!DOCTYPE html><p>A page</p>", type: "text/html" }
}

/**
 * A Session Pool whose Proxy Source is a stand-in proxy whose first
 * `brokenExits` exits are broken, through which an IP echo endpoint over
 * HTTPS answers with 93.184.216.34, the browser trusting the endpoint's
 * certificate, on `browserPath`, the browser under test by default. The
 * endpoint's site also serves a page, `/page`, and what it received is
 * `received.berlin`.
 */
const poolWithBrokenExits = (brokenExits: number, browserPath = executablePath ?? "") =>
  Effect.gen(function*() {
    const echo = yield* makeTlsTextSite(inBerlinAnswers)
    const proxy = yield* makeFakeProxy({
      tunnels: { [`127.0.0.1:${echo.port}`]: echo.port },
      failingExits: Array.from({ length: brokenExits }, () => "broken" as const)
    })
    const browser = yield* browserWith(browserPath, [`--ignore-certificate-errors-spki-list=${echo.pin}`])
    const pool = yield* makePool({
      echoEndpoint: `${echo.origin}/trace`,
      proxySource: { url: `http://user-session-abc123:secret@127.0.0.1:${proxy.port}` }
    }, browser)
    return { pool, proxy: { ...proxy, endpoint: echo.origin }, received: { berlin: echo.received, unitedStates: [] } }
  })

/**
 * Where an exit of `poolWithExits` takes the check: to an IP echo endpoint
 * that places it in the United States; to a plain-HTTP server, which answers
 * the check's TLS handshake with a 400, as a broken exit does; or to a server
 * that never answers, so that the check runs out of its time.
 */
type ExitTo = "US" | "broken" | "silent"

/**
 * A Session Pool on `browserPath`, the browser under test by default, whose
 * Proxy Source is a stand-in proxy with the user name `user`, by default one
 * that asks for Germany, whose first exits take the check where `exits` says,
 * and whose later exits reach an IP echo endpoint over HTTPS that answers
 * with 93.184.216.34, in Berlin, the browser trusting both endpoints'
 * certificates, and whose site also serves a page, `/page`. Only the servers
 * `exits` names are started. Its Personas are drawn for `host`, this machine
 * if not given.
 */
const poolWithExits = (
  exits: ReadonlyArray<ExitTo>,
  { browserPath = executablePath ?? "", user = "user-country-de-session-abc123", host }: {
    readonly browserPath?: string
    readonly user?: string
    readonly host?: Host
  } = {}
) =>
  Effect.gen(function*() {
    const inBerlin = yield* makeTlsTextSite(inBerlinAnswers)
    const inUnitedStates = exits.includes("US")
      ? yield* makeTlsTextSite({ "/trace": { status: 200, body: "ip=8.8.8.8\nloc=US\n" } })
      : undefined
    const ports: Record<ExitTo, number | undefined> = {
      US: inUnitedStates?.port,
      broken: exits.includes("broken") ? (yield* makeHttpSite()).port : undefined,
      silent: exits.includes("silent") ? (yield* makeFakeProxy("silent")).port : undefined
    }
    const endpoint = `127.0.0.1:${inBerlin.port}`
    const proxy = yield* makeFakeProxy({
      tunnels: { [endpoint]: inBerlin.port },
      exitTunnels: exits.map((exit) => ({ [endpoint]: ports[exit] ?? inBerlin.port }))
    })
    const pins = [inBerlin.pin, ...(inUnitedStates === undefined ? [] : [inUnitedStates.pin])]
    const browser = yield* browserWith(browserPath, [`--ignore-certificate-errors-spki-list=${pins.join(",")}`])
    const pool = yield* makePool({
      echoEndpoint: `${inBerlin.origin}/trace`,
      proxySource: { url: `http://${user}:secret@127.0.0.1:${proxy.port}` },
      ...(host === undefined ? {} : { host })
    }, browser)
    return {
      pool,
      proxy: { ...proxy, endpoint: inBerlin.origin },
      // What each endpoint received, the requests of the checks that reached it among them.
      received: { berlin: inBerlin.received, unitedStates: inUnitedStates?.received ?? [] }
    }
  })

/** What a pool helper gives: the pool, where its echo endpoint's site is, and what each endpoint received. */
interface PoolWithEndpoints {
  readonly pool: Effect.Success<ReturnType<typeof makePool>>
  readonly proxy: { readonly endpoint: string }
  readonly received: { readonly berlin: ReadonlyArray<Received>; readonly unitedStates: ReadonlyArray<Received> }
}

/**
 * Checks that `check` shows the device of the Session's first page, and its
 * languages: `languages` when the Session presents a Persona and they are
 * given, and otherwise the first page's own. A Session that presents the
 * machine shows the browser's own in both.
 */
const assertCheckShows = (
  pool: PoolWithEndpoints["pool"],
  check: Received,
  firstPage: Received,
  languages?: string
) =>
  assert.deepStrictEqual(identityOf(check), {
    device: deviceOf(firstPage),
    languages: pool.presentsPersonas && languages !== undefined ? languages : headerOf(firstPage, "accept-language")
  })

/**
 * Every line `effect` logged, at any level, Debug and Trace included, as its level, message and annotations written
 * out.
 */
const withLogs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const logs: Array<string> = []
    const logger = Logger.make((options) => {
      logs.push(JSON.stringify({
        level: options.logLevel,
        message: String(options.message),
        annotations: options.fiber.getRef(References.CurrentLogAnnotations)
      }))
    })
    // Every level, Debug and Trace included, which a run can log with its level set to all.
    const value = yield* effect.pipe(
      Effect.provide(Logger.layer([logger])),
      Effect.provideService(References.MinimumLogLevel, "All")
    )
    return { value, logs }
  })

/**
 * What the IP echo endpoint received from a Session of `made`'s pool as
 * `fresh(options)` prepared it: the requests of its checks, on each exit it
 * tried whose check reached an endpoint, and then the request of its own
 * first page, a page on the site of the endpoint of the exit it kept, with
 * every line logged from the pool's start through the Session's preparing.
 */
const checksAndFirstPage = <E, R>(made: Effect.Effect<PoolWithEndpoints, E, R>, options: SessionPool.FreshOptions) =>
  Effect.gen(function*() {
    // Logged from the pool's start, which reads its Proxy Source, through the Session's preparing.
    const { value: { pool, proxy, received }, logs: started } = yield* withLogs(made)
    const { value: session, logs: prepared } = yield* withLogs(pool.fresh(options))
    const logs = [...started, ...prepared]
    const checks = [...requestsFor(received.unitedStates, "/trace"), ...requestsFor(received.berlin, "/trace")]
    const page = yield* session.openPage
    yield* Page.navigate(page, `${proxy.endpoint}/page`, { maxWait })
    const firstPages = requestsFor(received.berlin, "/page")
    assert.lengthOf(firstPages, 1, "the endpoint's site received the Session's first page")
    return { pool, logs, checks, firstPage: firstPages[0] ?? { line: "", headers: [] } }
  })

/**
 * The browser `pool`'s next Session shares, reached through a Session with no
 * check, with the targets it holds now, so that a page the next Session's
 * check opens is the one page that comes since.
 */
const sharedBrowser = (pool: Effect.Success<ReturnType<typeof makePool>>) =>
  Effect.gen(function*() {
    const { connection } = (yield* pool.fresh({ checkMaxWait: Duration.zero })).browserContext
    const pagesBefore = new Set(
      (yield* connection.send("Target.getTargets")).targetInfos.map((target) => target.targetId)
    )
    return { connection, pagesBefore }
  })

/** What `effect` gives, with the warnings it logged, and each one's reason. */
const withWarnings = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const warnings: Array<string> = []
    const reasons: Array<{ readonly message: string; readonly reason: unknown }> = []
    const logger = Logger.make((options) => {
      if (options.logLevel !== "Warn") return
      const message = String(options.message)
      warnings.push(message)
      reasons.push({ message, reason: options.fiber.getRef(References.CurrentLogAnnotations)["reason"] })
    })
    const value = yield* effect.pipe(Effect.provide(Logger.layer([logger])))
    return { value, warnings, reasons }
  })

/**
 * What `session` and `proxy` have counted once neither count has changed
 * between two readings 50 milliseconds apart, within two seconds; or else
 * a failure that gives the last reading.
 */
const settled = (session: SessionPool.Session, proxy: { readonly exchanged: () => number }) =>
  Effect.suspend(() => {
    let last = { counted: -1, exchanged: -1 }
    return Effect.gen(function*() {
      while (true) {
        const now = { counted: yield* session.transferred, exchanged: proxy.exchanged() }
        if (now.counted === last.counted && now.exchanged === last.exchanged) return now
        last = now
        yield* Effect.sleep("50 millis")
      }
    }).pipe(Effect.timeoutOrElse({
      duration: "2 seconds",
      orElse: () => Effect.fail(`still changing after 2 seconds: ${last.counted} of ${last.exchanged}`)
    }))
  })

/**
 * Checks that `session` counts what `proxy` carried for it, its closed exit's
 * included, once nothing is in flight: no more than the proxy exchanged, and
 * short of it by no more than the proxy sent on any one connection of
 * `closedExit`. An answer still on its way as that exit's route closed, such
 * as to a request the browser made as its check ended, reaches no reader in
 * the Relay.
 */
const assertCountedWith = (
  session: SessionPool.Session,
  proxy: Effect.Success<ReturnType<typeof makeFakeProxy>>,
  closedExit: string | undefined
) =>
  Effect.gen(function*() {
    const { counted, exchanged } = yield* settled(session, proxy)
    const shortfall = exchanged - counted
    const mostSentOnOneConnection = Math.max(...proxy.carried(closedExit).map(({ sent }) => sent))
    assert.isAtLeast(shortfall, 0, `${counted} of ${exchanged}`)
    assert.isAtMost(shortfall, mostSentOnOneConnection, `${counted} of ${exchanged}`)
  })

/** The header with which the Relay passes `user` and the password on to the Proxy Source. */
const credentials = (user: string) => `Proxy-Authorization: Basic ${Buffer.from(`${user}:secret`).toString("base64")}`

/** The timezone and offset `page` shows. */
const timezoneIn = (page: Page.Page, origin: string) =>
  Effect.gen(function*() {
    yield* Page.navigate(page, `${origin}/timezone`, { maxWait })
    return /<p id="timezone">([^<]*)<\/p>/.exec(yield* Page.content(page))?.[1]
  })

/** The timezone and offset a Session's page shows. */
const timezoneShown = (session: SessionPool.Session, origin: string) =>
  Effect.flatMap(session.openPage, (page) => timezoneIn(page, origin))

/**
 * Makes a Session's context with `settings`, whose timezone Xrio Browser
 * refuses, through `connection` recording each Session command it sends:
 * the warnings given, the commands sent, and the timezone the Session's page
 * shows beside the one a plain BrowserContext's page shows.
 */
const withRefusedTimezone = (
  connection: Connection.Connection,
  origin: string,
  settings: BrowserContext.SessionSettings | BrowserContext.MachineSessionSettings
) =>
  Effect.gen(function*() {
    const sent: Array<unknown> = []
    const recording: Connection.Connection = {
      ...connection,
      send: (method, ...args) => {
        if (method === "Xrio.createSessionContext") sent.push(args[0])
        return connection.send(method, ...args)
      }
    }
    const warnings: Array<string> = []
    const browserContext = yield* SessionPool.makeSessionContext(
      recording,
      undefined,
      settings,
      (message, reason) => Effect.sync(() => warnings.push(`${message}: ${reason}`))
    )
    const shown = yield* Effect.flatMap(Page.open(browserContext), (page) => timezoneIn(page, origin))
    const plain = yield* BrowserContext.make(connection)
    const own = yield* Effect.flatMap(Page.open(plain), (page) => timezoneIn(page, origin))
    return { warnings, sent, shown, own }
  })

/** The command line of the browser on `connection`, an argument each, read from Linux's `/proc`. */
const commandLineOf = (connection: Connection.Connection) =>
  Effect.gen(function*() {
    const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {})
    const browser = processInfo.find(({ type }) => type === "browser")
    assert.isDefined(browser, "the browser lists its own process")
    const commandLine = yield* (yield* FileSystem.FileSystem).readFileString(`/proc/${browser?.id}/cmdline`)
    return commandLine.split("\0")
  })

/** Crash the browser and require its directory to disappear before the Engine closes. */
const crashBrowser = (connection: Connection.Connection, directory: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    yield* connection.send("Browser.crash").pipe(Effect.ignore)
    yield* connection.closed
    yield* fileSystem.exists(directory).pipe(
      Effect.filterOrFail((exists) => !exists, () => "crashed browser's directory remains"),
      Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 })
    )
  })

layer(NodeServices.layer, { excludeTestServices: true })("SessionPool with a browser", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "removes a crashed browser's data while the Engine lives and serves new Sessions",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { origin } = yield* site
        const owner = yield* Scope.fork(yield* Scope.Scope)
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` }).pipe(Scope.provide(owner))
        let session = yield* pool.fresh({ os: machine })
        for (let crash = 0; crash < 2; crash++) {
          const { connection } = session.browserContext
          const userDataDir = yield* browserDirectory(connection)
          // Also exercise recursive removal in browsers without on-disk Session storage.
          const storage = path.join(userDataDir, "Xrio Sessions", session.browserContext.id)
          yield* fileSystem.makeDirectory(storage, { recursive: true })
          yield* fileSystem.writeFileString(path.join(storage, "crash-test"), "Session data")
          yield* crashBrowser(connection, userDataDir)
          assert.strictEqual((yield* Effect.flip(session.openPage))._tag, "CdpConnectionClosed")
          const replacements = yield* Effect.all(
            [pool.fresh({ os: machine }), pool.fresh({ os: machine }), pool.fresh({ os: machine })],
            { concurrency: "unbounded" }
          )
          for (const replacement of replacements) {
            assert.notStrictEqual(replacement.browserContext.connection, connection)
            assert.strictEqual(replacement.browserContext.connection, replacements[0]?.browserContext.connection)
            assert.strictEqual(yield* timezoneShown(replacement, origin), "Europe/Berlin -60")
          }
          session = replacements[0]
        }
        const lastDirectory = yield* browserDirectory(session.browserContext.connection)
        yield* Scope.close(owner, Exit.void)
        assert.isFalse(yield* fileSystem.exists(lastDirectory))
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "reports a failed replacement launch and lets the next Session try again",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { origin } = yield* site
        const wrapper = path.join(yield* folderForWrapper(executablePath ?? ""), "browser")
        const wrapperScript = `#!/bin/sh\nexec '${(executablePath ?? "").replaceAll("'", "'\\''")}' "$@"\n`
        const writeWrapper = fileSystem.writeFileString(wrapper, wrapperScript).pipe(
          Effect.andThen(fileSystem.chmod(wrapper, 0o755))
        )
        yield* writeWrapper
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` }, wrapper)
        const { connection } = (yield* pool.fresh({ os: machine })).browserContext
        const directory = yield* browserDirectory(connection)
        yield* fileSystem.remove(wrapper)
        yield* crashBrowser(connection, directory)
        const failure = yield* Effect.flip(pool.fresh({ os: machine }))
        assert.strictEqual(failure._tag, "BrowserNotStarted")
        if (failure._tag === "BrowserNotStarted") {
          assert.include(failure.reason, "Could not start a browser for the Session")
        }
        yield* writeWrapper
        const replacement = yield* pool.fresh({ os: machine })
        assert.strictEqual(yield* timezoneShown(replacement, origin), "Europe/Berlin -60")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "prepares a Fresh Session: its Exit IP, where that is, and its timezone in every page",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        const session = yield* pool.fresh()
        const germany = countryCode("DE")
        assert.deepStrictEqual(session.exitIp, { address: "93.184.216.34", country: germany })
        assert.deepStrictEqual(session.location, { country: germany, city: "Berlin", timezone: "Europe/Berlin" })
        assert.strictEqual(yield* timezoneShown(session, origin), "Europe/Berlin -60")
        assert.isAbove(yield* session.transferred, 0)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "keeps every page of Sessions open at once in one launch visible, with its animation frames, though their windows overlap",
    () =>
      Effect.gen(function*() {
        const { origin, received } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        const sessions = yield* Effect.all(
          [pool.fresh({ os: machine }), pool.fresh({ os: machine }), pool.fresh({ os: machine })],
          { concurrency: "unbounded" }
        )
        for (const session of sessions) {
          assert.strictEqual(session.browserContext.connection, sessions[0]?.browserContext.connection)
        }
        // Each page's window opens where the one before it did.
        const pages = yield* Effect.forEach(sessions, (session) => session.openPage)
        yield* Effect.forEach(
          pages,
          (page, index) => Page.navigate(page, `${origin}/visibility#${index}`, { maxWait }),
          { concurrency: "unbounded" }
        )
        yield* eventually(() => visibilityReports(received).length === pages.length, maxWait)
        const decoded = yield* Effect.forEach(
          visibilityReports(received),
          (fields) => Schema.decodeUnknownEffect(VisibilityReport)(fields)
        )
        const reports = decoded.toSorted((a, b) => a.page.localeCompare(b.page))
        assert.deepStrictEqual(
          reports.map(({ hidden, page }) => ({ page, hidden })),
          pages.map((_, index) => ({ page: String(index), hidden: "false" }))
        )
        for (const { frames, page } of reports) assert.isAbove(frames, 0, `page ${page}'s animation frames`)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "gives what a Session uses as it begins preparing, so that one stopped while preparing is counted",
    () =>
      Effect.gen(function*() {
        // An echo endpoint that never answers holds the Session in its Exit IP's check.
        const stalled = yield* makeStalledSite("x")
        const pool = yield* makePool({ echoEndpoint: stalled.origin })
        const given: Array<SessionPool.SessionUsage> = []
        const preparing = yield* Effect.forkChild(Effect.scoped(pool.fresh({
          checkMaxWait: Duration.minutes(1),
          countUsage: (usage) => Effect.sync(() => given.push(usage))
        })))
        yield* eventually(() => stalled.requests() === 1)
        yield* Fiber.interrupt(preparing)
        const [usage, ...others] = given
        assert.strictEqual(others.length, 0)
        // The check's request went through its route, and its time counts until the Session closed.
        assert.isAbove(usage === undefined ? 0 : yield* usage.transferred, 0)
        const closedAfter = usage === undefined ? 0 : yield* usage.browserMs
        assert.isAbove(closedAfter, 0)
        yield* Effect.sleep("50 millis")
        assert.strictEqual(usage === undefined ? -1 : yield* usage.browserMs, closedAfter)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "counts a Session's browser time from when it began preparing until it closed",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        // Started once the browser has, so that only the Session's own time is between.
        yield* Effect.scoped(pool.fresh())
        const scope = yield* Scope.make()
        // Timed on the clock the Session's browser time is read on, which a
        // step of the system's clock leaves as it was. It starts before the
        // Session's and is read after it, so it is never the shorter.
        const asking = yield* Stopwatch.start
        const session = yield* pool.fresh().pipe(Scope.provide(scope))
        const ready = yield* session.browserMs
        // Its Exit IP's check took a page of its own, within the time it was asked for.
        assert.isAbove(ready, 0)
        assert.isAtMost(ready, yield* asking)
        // Timed on the clock the Session's browser time is read on: a timer
        // can end a little early by that clock, since it is due at its start
        // in whole milliseconds plus its length. The Session's two readings
        // come before and after the sleep's, and two readings rounded down are
        // never closer than the time between them rounded down, so its browser
        // time grows by at least the sleep's.
        const sleeping = yield* Stopwatch.start
        yield* Effect.sleep("200 millis")
        const slept = yield* sleeping
        assert.isAtLeast(yield* session.browserMs, ready + slept)
        yield* Scope.close(scope, Exit.void)
        const closed = yield* session.browserMs
        yield* Effect.sleep("200 millis")
        assert.strictEqual(yield* session.browserMs, closed)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "tells Xrio Browser apart, and presents a Windows Persona in it on Linux and the machine in any other browser",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        const session = yield* pool.fresh()
        const xrioBrowser = yield* isXrioBrowser(session.browserContext.connection)
        const personas = process.platform === "linux" && xrioBrowser
        assert.strictEqual(pool.xrioBrowser, xrioBrowser)
        assert.strictEqual(pool.presentsPersonas, personas)
        assert.strictEqual(session.os, personas ? "windows" : machine)
        // Named by the library ID of a Windows device, or by none for the machine.
        const drawn = (yield* pinnedLibrary).entries.find((entry) => entry.device.id === session.personaId)
        assert.strictEqual(session.personaId !== undefined, personas)
        assert.strictEqual(drawn?.device.operatingSystem.name, personas ? "windows" : undefined)
        assert.strictEqual(yield* timezoneShown(session, origin), "Europe/Berlin -60")
        // In a page opened without the Session Pool too: the timezone is the whole BrowserContext's.
        const page = yield* Page.open(session.browserContext)
        assert.strictEqual(yield* timezoneIn(page, origin), "Europe/Berlin -60")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "presents the machine's own operating system with a library device in Xrio Browser on Linux, else as the machine, and refuses one it cannot present",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        const session = yield* pool.fresh({ os: machine })
        assert.strictEqual(session.os, machine)
        // In Xrio Browser on Linux, a Linux request gets one of the library's
        // Linux devices, whose GPU WebGL names; elsewhere, the machine's own.
        const linuxDevices = (yield* pinnedLibrary).entries
          .map((entry) => entry.device)
          .filter((device) => device.operatingSystem.name === "linux")
        const gpuPage = yield* session.openPage
        yield* Page.navigate(gpuPage, `${origin}/renderer`, { maxWait })
        const renderer = /<p id="renderer">([^<]*)<\/p>/.exec(yield* Page.content(gpuPage))?.[1] ?? ""
        const shown = linuxDevices.find((device) => renderer.includes(device.graphics.gpu.description))
        assert.strictEqual(shown !== undefined, pool.presentsPersonas && machine === "linux", renderer)
        // The Session names the device it presents by its library ID, and none for the machine.
        const drawn = linuxDevices.find((device) => device.id === session.personaId)
        assert.strictEqual(session.personaId === undefined, shown === undefined, renderer)
        // Compared by GPU, since two devices may share one.
        assert.strictEqual(drawn?.graphics.gpu.description, shown?.graphics.gpu.description, renderer)
        // The Session's timezone, for its whole BrowserContext and no other.
        assert.strictEqual(yield* timezoneShown(session, origin), "Europe/Berlin -60")
        const page = yield* Page.open(session.browserContext)
        assert.strictEqual(yield* timezoneIn(page, origin), "Europe/Berlin -60")
        const own = yield* Effect.flatMap(
          Page.open(yield* BrowserContext.make(session.browserContext.connection)),
          (p) => timezoneIn(p, origin)
        )
        assert.notStrictEqual(own, "Europe/Berlin -60")
        // No Linux machine presents macOS, and Linux is no other machine's own.
        const unavailable = machine === "linux" ? "macos" : "linux"
        const error = yield* Effect.flip(pool.fresh({ os: unavailable }))
        assert.deepStrictEqual([error._tag, error._tag === "OsUnavailable" ? error.os : ""], [
          "OsUnavailable",
          unavailable
        ])
        if (machine === "linux") assert.strictEqual(error._tag === "OsUnavailable" ? error.reason : "", macosOnLinux)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "shows a Session's timezone, and the same locale, languages and user agent, in every page, frame and worker",
    () =>
      Effect.gen(function*() {
        const { origin, received } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        // One of the machine's own operating system, and then one that asks
        // for no operating system. In Xrio Browser on Linux, a Linux and a
        // Windows Persona, whose timezone the browser sets itself; elsewhere,
        // two that present the machine, the second while the driver follows
        // the first's targets.
        for (const os of [machine, undefined] as const) {
          received.length = 0
          const session = yield* pool.fresh(os === undefined ? {} : { os })
          const scopes = yield* scopesShown(session, origin)
          assert.strictEqual(scopes.page[0], "Europe/Berlin -60", session.os)
          for (const [scope, shown] of Object.entries(scopes)) {
            assert.deepStrictEqual(shown, scopes.page, `${session.os}: ${scope}`)
          }
          // And the same Accept-Language on the request of each.
          const scopePaths = [
            "/scopes",
            "/scopes-frame",
            "/scopes-popup",
            "/scopes-dedicated.js",
            "/scopes-shared.js",
            "/scopes-service.js"
          ]
          const languages = scopePaths.map((path) =>
            received.find((request) => request.line.startsWith(`GET ${path} `))?.headers.find((header) =>
              header.toLowerCase().startsWith("accept-language:")
            )
          )
          assert.isDefined(languages[0], session.os)
          assert.deepStrictEqual(languages, scopePaths.map(() => languages[0]), session.os)
        }
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "freezes a Session's page before it closes only when its timezone is given through DevTools",
    () =>
      Effect.gen(function*() {
        const { origin, received } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        // In Xrio Browser, a Session whose timezone the browser sets itself,
        // with a Persona on Linux and without one elsewhere; in any other
        // browser, the machine, whose timezone DevTools gives.
        const session = yield* pool.fresh()
        received.length = 0
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* session.openPage
          yield* Page.navigate(page, `${origin}/lifecycle`, { until: "load", maxWait })
          yield* Effect.sleep("300 millis")
        }))
        // The page's unload report, which says whether it was frozen first.
        // The whole integration project's load on a Mac delayed it to 473 ms
        // after the close, so it is waited for, for at most `maxWait`, and only
        // a report found by a reading made within that time counts. Each
        // reading records when it was made, on a monotonic clock, against one
        // deadline: a thread too busy to run the poll on time can run it after
        // the deadline, and a report that reading finds came too late.
        const deadline = performance.now() + Duration.toMillis(maxWait)
        const { at, report } = yield* Effect.sync(() => ({
          report: lifecycleReports(received).find(({ when }) => when === "pagehide"),
          at: performance.now()
        })).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("10 millis"),
            until: (looked) => looked.report !== undefined || looked.at > deadline
          })
        )
        assert.isTrue(report !== undefined && at <= deadline, `${session.os}: no pagehide report within ${maxWait}`)
        assert.strictEqual(report?.froze, !pool.xrioBrowser, session.os)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "shows only a Session's timezone in its page as its Fetch closes it, though its renderer is too busy to unload it in time",
    () =>
      Effect.gen(function*() {
        const { origin, received } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        const session = yield* pool.fresh()
        received.length = 0
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* session.openPage
          yield* Page.navigate(page, `${origin}/lifecycle`, { until: "load", maxWait })
          yield* Effect.sleep("300 millis")
          // Busy for twice as long as the browser waits for a page's unload
          // handlers, from just before its close, which waits for the page to
          // say so: the browser closes the page, and ends its attachments,
          // before its renderer has run any of them.
          yield* page.send("Runtime.evaluate", {
            expression: `setTimeout(() => {
              navigator.sendBeacon("/busy")
              const end = Date.now() + 1000
              while (Date.now() < end);
            })`
          })
          yield* eventually(() => received.some(({ line }) => line.startsWith("POST /busy ")), maxWait)
        }))
        // Time for the renderer to run what it still has to once free.
        yield* Effect.sleep("1500 millis")
        const zones = [...new Set(lifecycleReports(received).map((report) => report.zone))]
        assert.deepStrictEqual(zones, ["Europe/Berlin -60"], session.os)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "sees the machine as the browser does: no more threads, and the same memory bucket",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        // The browser itself, as the Session Pool launches it, so that this
        // runs on a machine no device fits: every Session draws a Persona in
        // Xrio Browser on Linux.
        const { connection } = yield* Browser.launch({
          executablePath: executablePath ?? "",
          headless: true,
          screen: { width: 1920, height: 1080 },
          webRtcPolicy: "disable_non_proxied_udp",
          environment: Browser.environmentFrom(process.env)
        })
        // A BrowserContext without a Persona shows the machine's own values.
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        yield* Page.navigate(page, `${origin}/hardware`, { maxWait })
        const shown = /<p id="hardware">([^<]*)<\/p>/.exec(yield* Page.content(page))?.[1]
        const [threads, memory] = (shown ?? "").split(" ").map(Number)
        assert.isAtMost(SessionPool.host.threads, threads ?? 0)
        assert.strictEqual(SessionPool.host.memory, memory)
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform !== "linux")(
    "keeps a Session's Persona when Xrio Browser refuses its timezone, on the browser's own timezone",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        const { connection } = (yield* pool.fresh()).browserContext
        if (!(yield* isXrioBrowser(connection))) return
        const device = yield* PersonaLibrary.anyDevice(personaLibraryFolder)
        const persona = PersonaLibrary.complete(device, "en-US", "light", { unloadBucket: 0, unloadRolloutPercent: 80 })
        assert.isDefined(persona)
        const settings = { persona, timezone: "Mars/Olympus", languages: ["en-US", "en"] }
        const { own, sent, shown, warnings } = yield* withRefusedTimezone(connection, origin, settings)
        assert.lengthOf(warnings, 1)
        assert.include(warnings[0], "timezone")
        // Retried with the same Persona and languages, without the refused timezone.
        assert.deepStrictEqual(sent, [settings, { persona, languages: ["en-US", "en"] }])
        assert.strictEqual(shown, own)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "keeps a Session that presents the machine as Xrio Browser makes one when it refuses its timezone, on the browser's own timezone",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        const { connection } = (yield* pool.fresh()).browserContext
        if (!(yield* isXrioBrowser(connection))) return
        const settings = { timezone: "Mars/Olympus" }
        const { own, sent, shown, warnings } = yield* withRefusedTimezone(connection, origin, settings)
        assert.lengthOf(warnings, 1)
        assert.include(warnings[0], "timezone")
        // Retried by the Session's own command, still with no Persona, without the refused timezone.
        assert.deepStrictEqual(sent, [settings, {}])
        assert.strictEqual(shown, own)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "follows every target of a Session, and hands them out: the document of a frame from another site is read there",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        // A Session given no timezone, which only the Session Pool's own
        // following follows, in any browser and whatever it presents.
        const pool = yield* makePool({ echoEndpoint: `${origin}/broken` })
        const session = yield* pool.fresh()
        assert.isUndefined(session.location.timezone)
        const page = yield* session.openPage
        yield* Page.navigate(page, `${origin}/framed`, { until: "load", maxWait })
        const targets = yield* session.targets
        assert.deepStrictEqual(
          targets.map((target) => [target.type, target.targetId === page.targetId, target.parentId === page.targetId]),
          [["page", true, false], ["iframe", false, true]]
        )
        const frame = targets[1]!
        const { root } = yield* frame.send("DOM.getDocument", { depth: 0 })
        const { outerHTML } = yield* frame.send("DOM.getOuterHTML", { nodeId: root.nodeId })
        assert.include(outerHTML, "<p id=\"marker\">Frame</p>")
      })
  )

  it.effect.skipIf(machineBrowser === undefined)(
    "keeps what a Session that presents the machine showed of its exit: its country, and a later Session's in its place",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` }, machineBrowser)
        // Xrio Browser on Linux, where the run names no reference browser, presents a Persona's device.
        if (pool.presentsPersonas) return
        assert.isUndefined(yield* pool.lastExit)
        yield* pool.fresh()
        const exit = yield* pool.lastExit
        assert.strictEqual(exit?.country, "DE")
        yield* pool.fresh()
        assert.isAbove((yield* pool.lastExit)?.at ?? 0, exit?.at ?? 0)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "keeps what a Session with a Persona's device showed of its exit: its country",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        if (!pool.presentsPersonas) return
        const session = yield* pool.fresh()
        assert.isDefined(session.personaId)
        const seen = yield* pool.lastExit
        assert.strictEqual(seen?.country, countryCode("DE"))
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "hands out a Session whose Exit IP cannot be learned, on the browser's own timezone",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/broken` })
        const session = yield* pool.fresh()
        assert.isUndefined(session.exitIp)
        assert.isUndefined(yield* pool.lastExit)
        assert.deepStrictEqual(session.location, { country: undefined, city: undefined, timezone: undefined })
        // The browser was started with this process's environment, TZ included.
        const own = `${Intl.DateTimeFormat().resolvedOptions().timeZone} ${
          new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset()
        }`
        assert.strictEqual(yield* timezoneShown(session, origin), own)
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform !== "linux")(
    "lets a Direct Session's WebRTC gather UDP through the Relay, its host candidate behind a .local name, with or without time for its check",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        for (const checkMaxWait of [undefined, Duration.zero]) {
          const session = yield* pool.fresh(checkMaxWait === undefined ? {} : { checkMaxWait })
          if (!(yield* isXrioBrowser(session.browserContext.connection))) return
          const page = yield* session.openPage
          const { result } = yield* page.send("Runtime.evaluate", {
            expression: `(async () => {
            const peer = new RTCPeerConnection()
            peer.createDataChannel("udp")
            const candidates = []
            peer.onicecandidate = (event) => { if (event.candidate) candidates.push(event.candidate.candidate) }
            const gathered = new Promise((resolve) => peer.addEventListener("icegatheringstatechange", () => {
              if (peer.iceGatheringState === "complete") resolve()
            }))
            await peer.setLocalDescription(await peer.createOffer())
            await Promise.race([gathered, new Promise((resolve) => setTimeout(resolve, 5000))])
            peer.close()
            return candidates
          })()`,
            awaitPromise: true,
            returnByValue: true
          })
          // The Route carries UDP, so the Engine said so: without it, the policy leaves no candidate.
          const candidates = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.String))(result.value)
          assert.lengthOf(candidates, 1, JSON.stringify(candidates))
          assert.match(
            candidates[0] ?? "",
            / udp \d+ [0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.local \d+ typ host /
          )
        }
      })
  )

  it.effect.skipIf(executablePath === undefined || !headedOutOfSight)(
    "prepares a headed Session in a headed browser beside the headless one, with its Persona in Xrio Browser",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        assert.isTrue(pool.headedOutOfSight)
        const headless = yield* pool.fresh()
        const headed = yield* pool.fresh({ headed: true })
        const again = yield* pool.fresh({ headed: true })
        const headlessBrowser = headless.browserContext.connection
        const headedBrowser = headed.browserContext.connection
        // Two browsers, and every headed Session in the one with windows, on its own X server.
        assert.notStrictEqual(headedBrowser, headlessBrowser)
        assert.strictEqual(again.browserContext.connection, headedBrowser)
        assert.include(yield* commandLineOf(headlessBrowser), "--headless")
        const headedSwitches = yield* commandLineOf(headedBrowser)
        assert.notInclude(headedSwitches, "--headless")
        assert.include(headedSwitches, "--ozone-platform=x11")
        // Prepared as a headless Session is: its Exit IP, its timezone and, in Xrio Browser, its Persona.
        assert.deepStrictEqual(headed.location, headless.location)
        assert.strictEqual(yield* timezoneShown(headed, origin), "Europe/Berlin -60")
        // Its pages show its device's GPU, as a headless Session's do.
        const drawn = (yield* pinnedLibrary).entries.find((entry) => entry.device.id === headed.personaId)
        assert.strictEqual(headed.os, pool.presentsPersonas ? "windows" : machine)
        assert.strictEqual(drawn?.device.operatingSystem.name, pool.presentsPersonas ? "windows" : undefined)
        if (drawn !== undefined) {
          const gpuPage = yield* headed.openPage
          yield* Page.navigate(gpuPage, `${origin}/renderer`, { maxWait })
          const renderer = /<p id="renderer">([^<]*)<\/p>/.exec(yield* Page.content(gpuPage))?.[1] ?? ""
          assert.include(renderer, drawn.device.graphics.gpu.description)
        }
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform !== "linux")(
    "refuses a headed Session on Linux without Xvfb on the browser's PATH, before any browser starts for it",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        // The browser starts by its own path, and finds no Xvfb in an empty directory.
        const empty = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` }, executablePath, {
          ...Browser.environmentFrom(process.env),
          PATH: empty
        })
        assert.isFalse(pool.headedOutOfSight)
        const refused = yield* Effect.flip(Effect.scoped(pool.fresh({ headed: true })))
        assert.strictEqual(refused._tag, "HeadedUnavailable")
        // A headless Session still starts.
        assert.strictEqual(yield* timezoneShown(yield* pool.fresh(), origin), "Europe/Berlin -60")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "bounds the whole check of its Exit IP by its time, reading the answer included",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace-busy` })
        // The answer loads within the second, and can be read only after it.
        const session = yield* pool.fresh({ checkMaxWait: "1 second" })
        assert.isUndefined(session.exitIp)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "asks a route about UDP within its check's time, and takes a source that has not answered to carry none",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        // It answers nothing: neither the check nor the question about UDP.
        const proxy = yield* makeFakeProxy("silent")
        const pool = yield* makePool({
          echoEndpoint: `${origin}/trace`,
          proxySource: { url: `http://user-session-abc123:secret@127.0.0.1:${proxy.port}` }
        })
        const started = yield* Clock.currentTimeMillis
        const session = yield* pool.fresh({ checkMaxWait: "1 second" })
        // Well within the 30 seconds the Relay gives a source to answer, the
        // browser's launch included.
        assert.isBelow((yield* Clock.currentTimeMillis) - started, 20_000)
        assert.isUndefined(session.exitIp)
        assert.isTrue(
          proxy.received.some((received) => received.line.startsWith("GET /.well-known/masque/udp/127.0.0.1/443/ ")),
          "The source was not asked whether it carries UDP"
        )
        if (!(yield* isXrioBrowser(session.browserContext.connection))) return
        const page = yield* session.openPage
        const { result } = yield* page.send("Runtime.evaluate", {
          expression: `(async () => {
            const peer = new RTCPeerConnection()
            peer.createDataChannel("udp")
            const candidates = []
            peer.onicecandidate = (event) => { if (event.candidate) candidates.push(event.candidate.candidate) }
            await peer.setLocalDescription(await peer.createOffer())
            await new Promise((resolve) => setTimeout(resolve, 2000))
            peer.close()
            return candidates
          })()`,
          awaitPromise: true,
          returnByValue: true
        })
        // The policy as it is: no candidate.
        assert.deepStrictEqual(result.value, [])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "makes no check of an Exit IP that opening its route left no time for",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        const { value: session, reasons } = yield* withWarnings(pool.fresh({ checkMaxWait: Duration.zero }))
        assert.isUndefined(session.exitIp)
        // A check that was made would have run out of its time instead.
        assert.deepStrictEqual(
          reasons.filter(({ message }) => message.startsWith("The Session's Exit IP could not be learned")),
          [{
            message: "The Session's Exit IP could not be learned, so it keeps the browser's own timezone",
            reason: "no time was left for the check"
          }]
        )
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "goes on without an Exit IP when the check's page goes away while the browser holds its read",
    () =>
      Effect.gen(function*() {
        const { origin, received } = yield* site
        // An answer that loads at once, then keeps its page busy for four seconds, which the read of its text waits
        // for: a command the page's target leaves unanswered when it goes away.
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace-busy` })
        const { connection, pagesBefore } = yield* sharedBrowser(pool)
        const askedFor = () => received.filter(({ line }) => line.startsWith("GET /trace-busy ")).length
        const askedBefore = askedFor()
        const asked = () => askedFor() > askedBefore
        const checking = yield* Effect.forkChild(withWarnings(pool.fresh({ checkMaxWait: "20 seconds" })))
        yield* eventually(asked, Duration.seconds(10))
        // Well within the four seconds, once the page has loaded and its read is held.
        yield* Effect.sleep("1 second")
        // The check's page: the one page that came since. Detached, it is gone for the driver.
        const { targetInfos } = yield* connection.send("Target.getTargets")
        const checks = targetInfos.filter((target) => target.type === "page" && !pagesBefore.has(target.targetId))
        assert.lengthOf(checks, 1)
        yield* connection.send("Target.detachFromTarget", { targetId: checks[0]?.targetId ?? "" })
        const { value: session, reasons } = yield* Fiber.join(checking)
        assert.isUndefined(session.exitIp)
        assert.deepStrictEqual(
          reasons.filter(({ message }) => message.startsWith("The Session's Exit IP could not be learned")),
          [{
            message: "The Session's Exit IP could not be learned, so it keeps the browser's own timezone",
            reason: "the check's page went away"
          }]
        )
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "ends the check at once, and goes on without an Exit IP, when the check's page closes while its load is waited for",
    () =>
      Effect.gen(function*() {
        // An answer that shows its page, then never ends, so that the check waits for its load.
        const endpoint = yield* makeStalledSite(`h=${"a".repeat(4096)}\n`)
        const pool = yield* makePool({ echoEndpoint: endpoint.origin })
        const { connection, pagesBefore } = yield* sharedBrowser(pool)
        // Followed from before the check starts, so that no change of its page is missed.
        const changes = yield* connection.listen("Target.targetInfoChanged")
        // Far past what the case allows, so that a check that runs to its time fails the case.
        const checking = yield* Effect.forkChild(withWarnings(pool.fresh({ checkMaxWait: "60 seconds" })))
        const isNewPage = (target: Protocol.Target.TargetInfo) =>
          target.type === "page" && !pagesBefore.has(target.targetId)
        // Closed once `Target.targetInfoChanged` gives the page the endpoint's address, which the browser sends
        // only after it has answered the check's navigation: the check then waits for that answer, if the driver
        // has not taken it yet, or for the load, and either wait ends when the page goes. `Target.getTargets` lists
        // the address as the page's before the browser has answered the navigation, and a close that reaches the
        // browser just before that answer can leave the page open, so that the check waits for a load that never
        // comes.
        const changed = yield* changes.pipe(
          Stream.filter(({ targetInfo }) => isNewPage(targetInfo) && targetInfo.url === endpoint.origin),
          Stream.runHead,
          Effect.timeout(Duration.seconds(10 * timeScale))
        )
        assert(Option.isSome(changed), "The browser reported no page at the endpoint's address")
        const { targetId } = changed.value.targetInfo
        // The check's page is the one page that came since.
        const { targetInfos } = yield* connection.send("Target.getTargets")
        assert.deepStrictEqual(targetInfos.filter(isNewPage).map((target) => target.targetId), [targetId])
        const [elapsed, { value: session, reasons }] = yield* Effect.timed(
          Effect.andThen(
            connection.send("Target.closeTarget", { targetId }),
            Fiber.join(checking)
          )
        )
        assert.isBelow(Duration.toMillis(elapsed), 5_000 * timeScale)
        assert.isUndefined(session.exitIp)
        assert.deepStrictEqual(
          reasons.filter(({ message }) => message.startsWith("The Session's Exit IP could not be learned")),
          [{
            message: "The Session's Exit IP could not be learned, so it keeps the browser's own timezone",
            reason: "the check's page went away"
          }]
        )
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "starts a Session without what the check of its Exit IP left behind",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace-with-cookie` })
        const { browserContext, exitIp } = yield* pool.fresh()
        assert.strictEqual(exitIp?.address, "93.184.216.34")
        const { cookies } = yield* browserContext.connection.send("Storage.getCookies", {
          browserContextId: browserContext.id
        })
        assert.deepStrictEqual(cookies, [])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "discards a Session, its BrowserContext included, with its scope",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const pool = yield* makePool({ echoEndpoint: `${origin}/trace` })
        const { browserContext } = yield* Effect.scoped(pool.fresh())
        const { browserContextIds } = yield* browserContext.connection.send("Target.getBrowserContexts")
        assert.notInclude(browserContextIds, browserContext.id)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "gives each Session its own -session- value at the proxy, in the country asked for or the proxy's own",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const proxy = yield* makeFakeProxy()
        const pool = yield* makePool({
          echoEndpoint: `${origin}/trace`,
          proxySource: { url: `http://user-country-us-session-abc123:secret@127.0.0.1:${proxy.port}` }
        })
        const asked = yield* pool.fresh({ country: countryCode("DE") })
        const unasked = yield* pool.fresh()
        assert.notStrictEqual(asked.id, unasked.id)
        const sent = proxy.received.flatMap((received) => received.headers)
        assert.include(sent, credentials(`user-country-de-session-${asked.id}`))
        assert.include(sent, credentials(`user-country-us-session-${unasked.id}`))
        // The stand-in proxy answers every request with the same text, which holds no address.
        assert.isUndefined(asked.exitIp)
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "takes another exit when the check's TLS cannot get through the first, counting what the first carried",
    () =>
      Effect.gen(function*() {
        const { pool, proxy } = yield* poolWithBrokenExits(1)
        const session = yield* pool.fresh()
        assert.strictEqual(session.exitIp?.address, "93.184.216.34")
        const exits = proxy.exits()
        assert.strictEqual(exits.length, 2)
        assert.strictEqual(exits[1], credentials(`user-session-${session.id}`))
        yield* assertCountedWith(session, proxy, exits[0])
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "hands out a Session without an Exit IP on the last exit it may try",
    () =>
      Effect.gen(function*() {
        const { pool, proxy } = yield* poolWithBrokenExits(SessionPool.exitsPerSession + 1)
        const session = yield* pool.fresh()
        assert.isUndefined(session.exitIp)
        const exits = proxy.exits()
        assert.strictEqual(exits.length, SessionPool.exitsPerSession)
        assert.strictEqual(exits.at(-1), credentials(`user-session-${session.id}`))
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "replaces an exit in another country than asked for before the Session uses it, counting what it carried",
    () =>
      Effect.gen(function*() {
        const { pool, proxy } = yield* poolWithExits(["US"])
        const { value: session, warnings } = yield* withWarnings(pool.fresh({ country: countryCode("DE") }))
        assert.strictEqual(session.exitIp?.address, "93.184.216.34")
        assert.strictEqual(session.exitCountry, "DE")
        const exits = proxy.exits()
        assert.strictEqual(exits.length, 2)
        assert.strictEqual(exits[1], credentials(`user-country-de-session-${session.id}`))
        assert.include(warnings, "The Session's Exit IP is in another country than asked for, so it takes another exit")
        assert.notInclude(warnings, "The Session's Exit IP is in another country than asked for")
        yield* assertCountedWith(session, proxy, exits[0])
        // Its pages leave from the exit it kept, which reaches the endpoint in
        // Berlin, and the closed exit carries nothing more.
        const closedCarried = proxy.exchanged(exits[0])
        const page = yield* session.openPage
        yield* Page.navigate(page, `${proxy.endpoint}/trace`, { maxWait })
        assert.include(yield* Page.content(page), "ip=93.184.216.34")
        assert.strictEqual(proxy.exchanged(exits[0]), closedCarried)
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "hands out a Session still in another country on the last exit it may try, with a warning",
    () =>
      Effect.gen(function*() {
        const { pool, proxy } = yield* poolWithExits(
          Array.from({ length: SessionPool.exitsPerSession + 1 }, () => "US" as const)
        )
        const { value: session, warnings } = yield* withWarnings(pool.fresh({ country: countryCode("DE") }))
        assert.strictEqual(session.exitCountry, "US")
        const exits = proxy.exits()
        assert.strictEqual(exits.length, SessionPool.exitsPerSession)
        assert.strictEqual(exits.at(-1), credentials(`user-country-de-session-${session.id}`))
        assert.strictEqual(warnings.at(-1), "The Session's Exit IP is in another country than asked for")
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "keeps an exit in another country over one whose check learns no Exit IP in the check's time",
    () =>
      Effect.gen(function*() {
        const { pool, proxy } = yield* poolWithExits(["US", "silent"])
        // Long enough for the first exit's check, also under ASan, and short
        // enough that, with the margin below, the bound stays under the
        // check's default 20 seconds.
        const checkMs = 4_000 * timeScale
        const preparing = yield* Stopwatch.start
        const session = yield* pool.fresh({ country: countryCode("DE"), checkMaxWait: Duration.millis(checkMs) })
        // Within the check's time, and what preparing the Session takes
        // after its last check.
        assert.isBelow(yield* preparing, checkMs + 2_000 * timeScale)
        assert.deepStrictEqual([session.exitIp?.address, session.exitCountry], ["8.8.8.8", "US"])
        const exits = proxy.exits()
        assert.strictEqual(exits.length, 2)
        assert.strictEqual(exits[0], credentials(`user-country-de-session-${session.id}`))
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "goes on past an exit whose check learns no Exit IP to one in the country asked for",
    () =>
      Effect.gen(function*() {
        const { pool, proxy } = yield* poolWithExits(["US", "broken"])
        const { value: session, warnings } = yield* withWarnings(pool.fresh({ country: countryCode("DE") }))
        assert.deepStrictEqual([session.exitIp?.address, session.exitCountry], ["93.184.216.34", "DE"])
        const exits = proxy.exits()
        assert.strictEqual(exits.length, SessionPool.exitsPerSession)
        assert.strictEqual(exits.at(-1), credentials(`user-country-de-session-${session.id}`))
        assert.include(
          warnings,
          "The Session's next exit learned no Exit IP, so it closes that one instead of the one in another country"
        )
        assert.notInclude(warnings, "The Session's Exit IP is in another country than asked for")
      })
  )

  for (const browserPath of browsersToCompare) {
    const browserName = browserPath === executablePath ? "the browser under test" : "the reference browser"
    // The reference browser presents the machine; the browser under test, a Persona where it is Xrio Browser on Linux.
    const presentsAsExpected = (pool: PoolWithEndpoints["pool"]) => {
      if (browserPath !== executablePath) assert.isFalse(pool.presentsPersonas, "the reference browser")
    }

    it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
      `shows the IP echo endpoint, on each exit, its pages' device, with a Persona in the languages of the country asked for, in ${browserName}`,
      () =>
        Effect.gen(function*() {
          // The Proxy Source's own country is another, which the country asked for overrides.
          const { pool, checks, firstPage } = yield* checksAndFirstPage(
            poolWithExits(["US"], { browserPath, user: "user-country-us-session-abc123" }),
            { country: countryCode("DE") }
          )
          presentsAsExpected(pool)
          assert.strictEqual(checks.length, 2, "one check on the exit in another country, one on the exit kept")
          // German, as the first page in Berlin has it.
          for (const check of checks) assertCheckShows(pool, check, firstPage)
          if (pool.presentsPersonas) assert.match(headerOf(firstPage, "accept-language"), /^de-DE,/)
        })
    )

    it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
      `shows the IP echo endpoint its pages' device on the exit that replaces one its check could not get through, in ${browserName}`,
      () =>
        Effect.gen(function*() {
          const { pool, checks, firstPage } = yield* checksAndFirstPage(poolWithBrokenExits(1, browserPath), {})
          presentsAsExpected(pool)
          // The broken exit's check reached no endpoint; the next one's did.
          assert.strictEqual(checks.length, 1)
          for (const check of checks) assertCheckShows(pool, check, firstPage, "en-US,en;q=0.9")
        })
    )

    it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
      `shows the IP echo endpoint its pages' device, with a Persona in the languages of the Proxy Source's own country, in ${browserName}`,
      () =>
        Effect.gen(function*() {
          // As written, and percent-encoded, its value or its flag's dashes, which the Relay decodes for the proxy.
          const users = [
            "user-country-de-session-abc123",
            "user-country-%64%65-session-abc123",
            "user%2Dcountry%2Dde-session-abc123"
          ]
          for (const user of users) {
            const { pool, checks, firstPage } = yield* checksAndFirstPage(poolWithExits([], { browserPath, user }), {})
            presentsAsExpected(pool)
            assert.strictEqual(checks.length, 1, user)
            for (const check of checks) assertCheckShows(pool, check, firstPage)
            if (pool.presentsPersonas) assert.match(headerOf(firstPage, "accept-language"), /^de-DE,/, user)
          }
        })
    )

    it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
      `shows the IP echo endpoint its pages' device, with a Persona in US English when no country is known, in ${browserName}`,
      () =>
        Effect.gen(function*() {
          // A -country- that is no code; and one inside the -session- value, which the Session's own name
          // replaces, so that the proxy is asked for no country.
          for (const user of ["user-country-anywhere-session-abc123", "user-session-abc123%2Dcountry%2Dde"]) {
            const { pool, logs, checks, firstPage } = yield* checksAndFirstPage(
              poolWithExits([], { browserPath, user }),
              {}
            )
            presentsAsExpected(pool)
            assert.strictEqual(checks.length, 1, user)
            for (const check of checks) assertCheckShows(pool, check, firstPage, "en-US,en;q=0.9")
            // Its pages have the languages of its Exit IP's place.
            if (pool.presentsPersonas) assert.match(headerOf(firstPage, "accept-language"), /^de-DE,/, user)
            // No line logged, its annotations included, quotes the word the first user name gives as its country.
            for (const line of logs) assert.notInclude(line, "anywhere")
          }
        })
    )
  }

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "refuses a Session no device fits before it opens an exit",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const proxy = yield* makeFakeProxy()
        const pool = yield* makePool({
          echoEndpoint: `${origin}/trace`,
          proxySource: { url: `http://user-session-abc123:secret@127.0.0.1:${proxy.port}` },
          host: { threads: 1, architecture: "x86", memory: 2 }
        })
        if (!pool.presentsPersonas) return
        const error = yield* Effect.flip(pool.fresh())
        assert.strictEqual(error._tag, "PersonaUnavailable")
        assert.match(error._tag === "PersonaUnavailable" ? error.reason : "", /^no device in the Persona library fits/)
        assert.deepStrictEqual(proxy.received, [])
        assert.strictEqual(proxy.accepted(), 0, "no connection reached the stand-in proxy")
      })
  )

  // The library's smallest Windows device has 8 threads, and its smallest Linux one 4.
  const tooSmallForWindows: Host = { threads: 4, architecture: "x86", memory: 16 }

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "presents Linux, with a warning as its browser starts, on a machine too small for every Windows device",
    () =>
      Effect.gen(function*() {
        const { value: { pool }, logs } = yield* withLogs(poolWithExits([], { host: tooSmallForWindows }))
        if (!pool.presentsPersonas) return
        const session = yield* pool.fresh()
        assert.strictEqual(session.os, "linux")
        const linux = (yield* pinnedLibrary).entries.filter((entry) => entry.device.operatingSystem.name === "linux")
        assert.include(linux.map((entry) => entry.device.id), session.personaId)
        const warning = machineWarning((yield* pinnedLibrary).entries, tooSmallForWindows)
        assert.match(warning ?? "", /^Sessions present Linux rather than Windows/)
        const LoggedLine = Schema.fromJsonString(Schema.Struct({ level: Schema.String, message: Schema.String }))
        const warned = logs
          .map((line) => Schema.decodeUnknownSync(LoggedLine)(line))
          .filter((logged) => logged.level === "Warn" && logged.message === warning)
        assert.lengthOf(warned, 1, "once, as the pool's one browser started")
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "refuses Windows asked for on a machine too small for every Windows device, before anything starts for it",
    () =>
      Effect.gen(function*() {
        const { pool, received } = yield* poolWithExits([], { host: tooSmallForWindows })
        if (!pool.presentsPersonas) return
        const refused = new SessionPool.OsUnavailable({
          os: "windows",
          reason: "no Windows device in the Persona library fits this machine's 4 CPU threads, and Windows needs at " +
            "least 8 CPU threads and more than 6 GiB of memory"
        })
        assert.deepStrictEqual(yield* Effect.flip(pool.refuseOs("windows")), refused)
        assert.deepStrictEqual(yield* Effect.flip(pool.fresh({ os: "windows" })), refused)
        assert.deepStrictEqual(received.berlin, [], "no check reached the IP echo endpoint")
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "presents Windows, with no warning, on a machine with 8 threads and memory 8",
    () =>
      Effect.gen(function*() {
        const host: Host = { threads: 8, architecture: "x86", memory: 8 }
        const { value: { pool }, logs } = yield* withLogs(poolWithExits([], { host }))
        if (!pool.presentsPersonas) return
        assert.strictEqual((yield* pool.fresh()).os, "windows")
        assert.isFalse(logs.some((line) => line.includes("Sessions present Linux")))
        assert.isFalse(logs.some((line) => line.includes("No Session can start")))
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "logs, at info, a Session's exit country and what it presents, but not its name, its Exit IP or the proxy's user",
    () =>
      Effect.gen(function*() {
        const { pool } = yield* poolWithExits(["US"])
        const { value: session, logs } = yield* withLogs(pool.fresh())
        const LoggedLine = Schema.fromJsonString(Schema.Struct({
          level: Schema.String,
          message: Schema.String,
          annotations: Schema.Record(Schema.String, Schema.Unknown)
        }))
        const started = logs
          .map((line) => Schema.decodeUnknownSync(LoggedLine)(line))
          .filter((line) => line.message === "A Session started")
        assert.lengthOf(started, 1)
        assert.strictEqual(started[0]?.level, "Info")
        assert.deepStrictEqual(started[0]?.annotations, {
          exitCountry: "US",
          os: session.os,
          device: session.personaId ?? "the machine"
        })
        // The Session's name is the proxy session in its user name.
        const line = JSON.stringify(started[0])
        for (const secret of [session.id, "8.8.8.8", "user-country", "secret"]) assert.notInclude(line, secret)
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "gives the Session when a logger fails on its start's line, which is only a record",
    () =>
      Effect.gen(function*() {
        const { pool } = yield* poolWithExits(["US"])
        const failing = Logger.make((options) => {
          if (String(options.message) === "A Session started") throw new Error("the log's sink failed")
        })
        const session = yield* pool.fresh().pipe(Effect.provide(Logger.layer([failing])))
        assert.strictEqual(session.exitCountry, "US")
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform === "win32")(
    "keeps an exit in any country when the Session asks for none",
    () =>
      Effect.gen(function*() {
        const { pool, proxy } = yield* poolWithExits(["US"])
        const session = yield* pool.fresh()
        assert.strictEqual(session.exitCountry, "US")
        assert.deepStrictEqual(proxy.exits(), [credentials(`user-country-de-session-${session.id}`)])
      })
  )
})
