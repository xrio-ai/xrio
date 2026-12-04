// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { createHash, X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { openRegularPage } from "../RegularPage.ts"
import { openSessionPage } from "../SessionPage.ts"
import { browserEventBound, chromiumTime, closeBrowser, launchWithPreferences } from "./Launch.ts"
import { crossSite, listen } from "./Server.ts"

/** A tenth of a second of silent 16-bit mono PCM, as a WAV file. */
const silence = (() => {
  const bytes = 8820
  const wav = Buffer.alloc(44 + bytes)
  wav.write("RIFF", 0)
  wav.writeUInt32LE(36 + bytes, 4)
  wav.write("WAVEfmt ", 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(44_100, 24)
  wav.writeUInt32LE(88_200, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write("data", 36)
  wav.writeUInt32LE(bytes, 40)
  return wav
})()

/**
 * The shortest of five runs of a loop over a float array, in milliseconds.
 * V8's optimizing compilers make it about twenty times as fast.
 */
const loop = `() => {
  const values = new Float64Array(1024);
  const times = [];
  for (let run = 0; run < 5; run++) {
    const start = performance.now();
    for (let pass = 0; pass < 3000; pass++) {
      for (let index = 0; index < values.length; index++) values[index] = values[index] * 0.5 + index;
    }
    times.push(performance.now() - start);
  }
  return Math.min(...times);
}`

/** What the page's script reports, its cross-site frame's readings included. */
const Report = Schema.Struct({
  /** The page's own cookie, read back after it set it. */
  cookie: Schema.String,
  /** Whether `window.open()` without a gesture opened a window. */
  popup: Schema.Boolean,
  /** How unmuted `play()` without a gesture settled: "played" or the error's name. */
  play: Schema.String,
  /** Whether `navigator.storage.persist()` made storage persistent; it refuses when cookies are blocked. */
  persist: Schema.Boolean,
  /** Whether `WebAssembly` exists, which it does only with V8's JIT. */
  webAssembly: Schema.Boolean,
  /** A cookie without `SameSite` the frame set, read back. */
  frameCookie: Schema.String,
  /** The frame's loop, in milliseconds. */
  frameLoop: Schema.Number
})
type Report = typeof Report.Type

/** What the fixture saw of one load: the paths it served for it, and the page's report if its script ran. */
interface Load {
  readonly paths: ReadonlyArray<string>
  readonly report: Report | undefined
}

/**
 * Serves `/?run=<name>`: a page with an image, a noscript image, and a frame
 * on another site, `localhost`. Its script sets a cookie, plays sound without
 * a gesture, asks for persistent storage, opens a pop-up without a gesture,
 * and reports with its frame's readings. `load(run)` waits up to the suite's
 * `browserEventBound` for the report or the noscript image, whichever the
 * page sends.
 */
const siteFixture = Effect.fn("SessionSiteSettings.siteFixture")(function*() {
  const paths = new Map<string, Array<string>>()
  const reports = new Map<string, string>()
  const server = createServer()
  const url = `http://127.0.0.1:${yield* listen(server)}/`
  const frameOrigin = new URL(crossSite(url)).origin
  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    const requested = new URL(request.url ?? "/", url)
    const run = requested.searchParams.get("run") ?? ""
    paths.set(run, [...paths.get(run) ?? [], requested.pathname])
    const html = (body: string) =>
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(body)
    if (requested.pathname === "/") {
      html(`<!doctype html>
        <noscript><img src="/noscript.png?run=${run}"></noscript>
        <img src="/image.png?run=${run}">
        <iframe src="${frameOrigin}/frame?run=${run}"></iframe>
        <script>
          const fromFrame = new Promise(resolve => addEventListener('message', event => resolve(event.data)));
          (async () => {
            document.cookie = 'first=1; path=/';
            const play = await new Audio('/silence.wav?run=${run}').play().then(() => 'played', error => error.name);
            const persist = await navigator.storage.persist().catch(() => false);
            // Last: a pop-up that opens hides the page, whose media would then wait.
            const popup = window.open('/popup?run=${run}') !== null;
            const report = {
              cookie: document.cookie, popup, play, persist,
              webAssembly: typeof WebAssembly === 'object', ...await fromFrame
            };
            fetch('/report?run=${run}&data=' + encodeURIComponent(JSON.stringify(report)));
          })();
        </script>`)
    } else if (requested.pathname === "/frame") {
      html(`<!doctype html><script>
        document.cookie = 'legacy=1; path=/';
        parent.postMessage({ frameCookie: document.cookie, frameLoop: (${loop})() }, '*');
      </script>`)
    } else if (requested.pathname === "/report") {
      reports.set(run, requested.searchParams.get("data") ?? "")
      response.writeHead(204).end()
    } else if (requested.pathname === "/silence.wav") {
      response.writeHead(200, { "content-type": "audio/wav" }).end(silence)
    } else if (requested.pathname.endsWith(".png")) {
      response.writeHead(200, { "content-type": "image/png" }).end(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
          "base64"
        )
      )
    } else {
      response.writeHead(204).end()
    }
  })
  const load = Effect.fn("SessionSiteSettings.load")(function*(run: string) {
    while (!reports.has(run) && !(paths.get(run) ?? []).includes("/noscript.png")) {
      yield* Effect.sleep("20 millis")
    }
    const data = reports.get(run)
    const loaded: Load = {
      paths: paths.get(run) ?? [],
      report: data === undefined ? undefined : yield* Schema.decodeEffect(Schema.fromJsonString(Report))(data)
    }
    return loaded
  }, Effect.timeout(browserEventBound))
  return { url, origin: new URL(url).origin, frameOrigin, load }
})

type SiteFixture = Effect.Success<ReturnType<typeof siteFixture>>

/**
 * Starts a browser whose regular profile holds what `preferences` returns for
 * the fixture, and returns what the fixture saw of the page in a regular page
 * and in a Session's page.
 */
const readSite = Effect.fn("SessionSiteSettings.readSite")(
  function*(preferences: (served: SiteFixture) => unknown) {
    const served = yield* siteFixture()
    const connection = yield* launchWithPreferences(preferences(served))
    yield* openRegularPage(connection, `${served.url}?run=regular`)
    const regular = yield* served.load("regular")
    yield* openSessionPage(connection, `${served.url}?run=session`)
    const session = yield* served.load("session")
    yield* closeBrowser(connection)
    return { regular, session }
  },
  Effect.scoped
)

/**
 * Everything a load showed but the frame's loop time: whether the page's image
 * and its noscript image were requested, and its report's readings, which a
 * page whose scripts are blocked never sends.
 */
const reading = ({ paths, report }: Load) => ({
  image: paths.includes("/image.png"),
  noscript: paths.includes("/noscript.png"),
  ...(report === undefined ? {} : {
    cookie: report.cookie,
    popup: report.popup,
    play: report.play,
    persist: report.persist,
    webAssembly: report.webAssembly,
    frameCookie: report.frameCookie
  })
})

/** What a blank profile's Session page shows: the reading each case requires of a seeded profile's Session. */
const blank = {
  image: true,
  noscript: false,
  cookie: "first=1",
  popup: false,
  play: "NotAllowedError",
  persist: false,
  webAssembly: true,
  frameCookie: ""
}

const reported = (load: Load): Report => {
  assert.isDefined(load.report, "the page's script reported")
  return load.report
}

/** Per-site entries for `pattern`, as Chromium keeps an entry in the regular profile's preferences. */
const site = (pattern: string, preferences: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(
    Object.entries(preferences).map(([preference, setting]) => [preference, { [pattern]: { setting } }])
  )

/** A regular profile's preferences: `preferences`, with `exceptions` as its per-site entries. */
const seeded = (
  exceptions: Readonly<Record<string, unknown>>,
  preferences: Readonly<Record<string, unknown>> = {}
) => ({
  ...preferences,
  profile: { content_settings: { exceptions } }
})

/** Engagement as high as Chromium scores it, earned today. */
const highEngagement = {
  rawScore: 100,
  pointsAddedToday: 0,
  lastEngagementTime: chromiumTime(),
  lastShortcutLaunchTime: 0
}

const certificate = readFileSync(new URL("./fixtures/loopback-test-only.pem", import.meta.url))

/** Chromium's key for a decision on the fixture's certificate: the error's number, then the chain's SHA-256. */
const certificateDecision = `-202${createHash("sha256").update(new X509Certificate(certificate).raw).digest("base64")}`

layer(NodeServices.layer, { excludeTestServices: true })("Session site settings", (it) => {
  it.effect(
    "a regular profile's per-site cookie, image, pop-up and sound rules and legacy cookie access stay out of Sessions",
    () =>
      Effect.gen(function*() {
        const { regular, session } = yield* readSite((served) =>
          seeded({
            ...site(`${served.origin},*`, { cookies: 2, images: 2, popups: 1, sound: 1 }),
            // Read for a cookie's domain, any scheme and port.
            ...site(`${new URL(served.frameOrigin).hostname},*`, { legacy_cookie_access: 1 })
          })
        )
        assert.deepInclude(reading(regular), {
          image: false,
          cookie: "",
          popup: true,
          play: "played",
          frameCookie: "legacy=1"
        })
        assert.deepEqual(reading(session), blank)
      })
  )

  it.effect("a regular profile's per-site script block stays out of Sessions", () =>
    Effect.gen(function*() {
      const { regular, session } = yield* readSite((served) => seeded(site(`${served.origin},*`, { javascript: 2 })))
      assert.deepEqual(reading(regular), { image: true, noscript: true }, "no script reports")
      assert.deepEqual(reading(session), blank)
    }))

  it.effect("a regular profile's per-site JIT and optimizer blocks stay out of Sessions", () =>
    Effect.gen(function*() {
      // Both are read for a site, which has no port: the page's JIT and the
      // frame's optimizing compilers.
      const { regular, session } = yield* readSite((served) =>
        seeded({
          ...site(`${new URL(served.origin).hostname},*`, { javascript_jit: 2 }),
          ...site(`${new URL(served.frameOrigin).hostname},*`, { javascript_optimizer: 2 })
        })
      )
      assert.isFalse(reported(regular).webAssembly, "the regular profile runs the page without a JIT")
      // The regular profile's frame runs without its optimizing compilers:
      // measured at about 50 milliseconds, where a blank profile's takes 1 to 3.
      const optimized = 4 * reported(session).frameLoop < reported(regular).frameLoop
      assert.deepEqual({ ...reading(session), optimized }, { ...blank, optimized: true })
    }))

  it.effect("a regular profile's site engagement stays out of Sessions", () =>
    Effect.gen(function*() {
      const { regular, session } = yield* readSite((served) =>
        seeded(site(`${served.origin},*`, { site_engagement: highEngagement }))
      )
      assert.isTrue(reported(regular).persist, "the regular profile grants an engaged site persistent storage")
      assert.deepEqual(reading(session), blank)
    }))

  it.effect("a regular profile's media engagement stays out of Sessions", () =>
    Effect.gen(function*() {
      const { regular, session } = yield* readSite((served) =>
        seeded(
          site(`${served.origin},*`, {
            media_engagement: {
              visits: 20,
              mediaPlaybacks: 20,
              lastMediaPlaybackTime: chromiumTime(),
              hasHighScore: true
            }
          }),
          // Chromium clears media engagement recorded under an older schema.
          { media: { engagement: { schema_version: 5 } } }
        )
      )
      assert.strictEqual(reported(regular).play, "played", "the regular profile lets an engaged site play")
      assert.deepEqual(reading(session), blank)
    }))

  it.effect("a regular profile's ignored important site stays out of a Session that earns engagement", () =>
    Effect.gen(function*() {
      const served = yield* siteFixture()
      const connection = yield* launchWithPreferences(seeded(site(`${served.origin},*`, {
        site_engagement: highEngagement,
        // Ignored three times, which keeps the site from counting as
        // important however engaged it is.
        important_site_info: { NumTimesIgnored: 3, TimeLastIgnored: Date.now() / 1000 }
      })))
      yield* openRegularPage(connection, `${served.url}?run=regular`)
      assert.isFalse(reported(yield* served.load("regular")).persist, "the regular profile ignores the site")
      // Each typed navigation adds to the Session's own engagement, which grants
      // persistent storage by the ninth load of a blank profile's Session.
      const page = yield* openSessionPage(connection, `${served.url}?run=session-1`)
      let loads = 1
      while (!reported(yield* served.load(`session-${loads}`)).persist && loads < 15) {
        loads += 1
        yield* Page.navigate(page, `${served.url}?run=session-${loads}`, { until: "load", maxWait: browserEventBound })
      }
      assert.isTrue(reported(yield* served.load(`session-${loads}`)).persist, "the Session's own engagement counts")
      yield* closeBrowser(connection)
    }))

  it.effect("a regular profile's certificate error decisions stay out of Sessions", () =>
    Effect.gen(function*() {
      const requested: Array<string> = []
      const server = createHttpsServer({ key: certificate, cert: certificate }, (request, response) => {
        requested.push(request.url ?? "")
        response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end("<!doctype html>")
      })
      const port = yield* listen(server)
      // Decisions are kept per host, under HTTPS's default port.
      const connection = yield* launchWithPreferences(seeded(site("https://127.0.0.1:443,*", {
        ssl_cert_decisions: {
          cert_exceptions_map: { [certificateDecision]: 1 },
          decision_expiration_time: String(chromiumTime(7 * 24 * 60 * 60 * 1000)),
          version: 1
        }
      })))
      // How each navigation ended: "committed", or the browser's network error.
      const regular = yield* openRegularPage(connection, `https://127.0.0.1:${port}/regular`).pipe(
        Effect.as("committed"),
        Effect.catchTag("NavigationError", (error) => Effect.succeed(error.reason))
      )
      const session = yield* openSessionPage(connection, `https://127.0.0.1:${port}/session`).pipe(
        Effect.as("committed"),
        Effect.catchTag("NavigationError", (error) => Effect.succeed(error.reason))
      )
      yield* closeBrowser(connection)
      assert.deepEqual({ regular, session }, { regular: "committed", session: "net::ERR_CERT_AUTHORITY_INVALID" })
      assert.include(requested, "/regular")
      assert.notInclude(requested, "/session", "a Session asks nothing over the untrusted connection")
    }))
})
