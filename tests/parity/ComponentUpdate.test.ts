// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser } from "@xrio-ai/driver"
import { Duration, Effect, FileSystem, Schema } from "effect"
import { createHash, X509Certificate } from "node:crypto"
import { readFileSync, statfsSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { createServer } from "node:https"
import { connect } from "node:net"
import { createSecureContext } from "node:tls"
import { imageOnlyPdf } from "../ImageOnlyPdf.ts"
import { answerWithin } from "../reference/Probe.ts"
import { openRegularPage } from "../RegularPage.ts"
import { browserEventBound, browserExitBound, closeBrowser, launch, type Launched, launchScreen } from "./Launch.ts"
import { concurrentTests } from "./Scheduling.ts"
import { listen } from "./Server.ts"

const manifestIdentifier = "ceofaddefefcbblgcgnibnonglccbfja"
/** The ScreenAI library's component, which Chrome's PDF viewer asks for to read text in images. */
const screenAiIdentifier = "mfhmdacoffpmifoibamicehhklffanao"
/** Widevine's component, whose module only a user supplies. */
const widevineIdentifier = "oimompecagnajdejgnnjijobebaeigek"
/** The subresource filter's rules, a component every browser registers at startup. */
const subresourceFilterIdentifier = "gcmjkmgdlgnkkcocmoeiminaijmmjnii"
const UpdateRequest = Schema.fromJsonString(Schema.Struct({
  request: Schema.Struct({ apps: Schema.Array(Schema.Struct({ appid: Schema.String, version: Schema.String })) })
}))
// This certificate and key belong only to the loopback fixture. The override
// trusts this exact public key, leaving other certificate checks intact.
// The key protects nothing and is safe to publish.
const certificate = readFileSync(new URL("./fixtures/loopback-test-only.pem", import.meta.url))
const fixturePublicKey = new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" })
const fixturePublicKeyHash = createHash("sha256").update(fixturePublicKey).digest("base64")

/**
 * The host of Chromium's default update server, whose URL is
 * `https://update.googleapis.com/service/update2/json`, with an `http://`
 * fallback. The fixture stands in for it on both, since a mapped host keeps
 * the fixture's port whatever the scheme.
 */
const googleUpdateHost = "update.googleapis.com"
const googleUpdatePath = "/service/update2/json"

/**
 * Chrome waits for the on-device model's manifest only with more than 5 GiB
 * free where its components go, in the user data directory; with less, it
 * answers "unavailable" whatever its update server does.
 */
const modelRetainBytes = 5 * 1024 ** 3

/**
 * A user data directory, prepared as the driver prepares one, on the working
 * directory's disk, which must have more room than the model needs: a case
 * that reads the model's answer as the update server's doing would otherwise
 * read the disk's.
 */
const profileWithRoom = Effect.fn("ComponentUpdate.profileWithRoom")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const directory = yield* fileSystem.makeTempDirectoryScoped({
    prefix: "xrio-parity-model-room-",
    directory: process.cwd()
  })
  yield* Browser.prepareUserDataDir(directory)
  const disk = yield* Effect.sync(() => statfsSync(directory))
  const free = disk.bavail * disk.bsize
  assert.isAbove(free, modelRetainBytes, `the profile's disk has room for the model: ${free} bytes free`)
  return directory
})

/**
 * How long a case watches the fixture after a page's call, and waits for the
 * call's answer: in Chrome, each call it makes asks the update server at once.
 */
const observation = "15 seconds"

/** A page of the fixture's, opened in the regular profile. */
type FixturePage = Effect.Success<ReturnType<typeof openRegularPage>>

/**
 * What `expression` gives in `page` within `bound`, read as the parity
 * harness's probe reads a call (`answerWithin`).
 */
const settle = Effect.fn("ComponentUpdate.settle")(function*(
  page: FixturePage,
  expression: string,
  userGesture: boolean,
  bound: Duration.Input
) {
  const reading = yield* page.send(
    "Runtime.evaluate",
    {
      expression: `(${answerWithin})(() => ${expression}, ${Duration.toMillis(bound)})`,
      awaitPromise: true,
      returnByValue: true,
      userGesture
    },
    // The page's own bound gives the answer, so the call outlasts it.
    { timeout: Duration.toMillis(bound) + Duration.toMillis(browserEventBound) }
  )
  return yield* Schema.decodeUnknownEffect(Schema.String)(reading.result.value)
})

/** What Chrome refuses a model session with on a machine short of disk, measured in Chrome. */
const lowDiskRefusal =
  "NotSupportedError: The model was available but there was not an execution config available for the feature."

/** What Chrome refuses a model session with while its On-Device AI setting is off. */
const settingOffRefusal = "NotSupportedError: The feature flag gating model execution was disabled."

/** The page interfaces that rest on the on-device model. */
const modelInterfaces = ["LanguageModel", "Summarizer", "Writer", "Rewriter", "Proofreader"] as const

/** The runtime features of the interfaces a page has only through an origin trial. */
const trialModelFeatures = ["AIWriterAPI", "AIRewriterAPI", "AIProofreadingAPI"] as const

/** What a fixture counts when the updater has made no contact with it. */
const noContact = { requests: 0, googleConnections: 0, failedHandshakes: 0 }

/**
 * The driver's request settings with Chrome's On-Device AI setting on, as
 * Google Chrome Stable has it by default. Since Chromium 159 the setting is off
 * by default in every other build, Chrome for Testing and Xrio Browser among
 * them, and while it is off no page's call reaches the model's manifest or its
 * update server, so a case about that path would pass with no patch at all.
 */
const onDeviceAiSettings: Browser.RequestSettings = {
  ...Browser.requestSettings,
  enabledFeatures: [...Browser.requestSettings.enabledFeatures, "OnDeviceAiDefaultEnabled"]
}

/** As `onDeviceAiSettings`, with on-device speech recognition's use of the model turned on. */
const speechSettings: Browser.RequestSettings = {
  ...onDeviceAiSettings,
  enabledFeatures: [...onDeviceAiSettings.enabledFeatures, "OnDeviceWebSpeechGeminiNano"]
}

/**
 * The driver's switch against component updates. Since Chromium 159 it also
 * fails every on-demand update before any request and starts no scheduled
 * check, so a case about what the updater asks for, or what the patches keep
 * it from asking, starts the browser without it, as a user starts it.
 */
const componentUpdateSwitch = "--disable-component-update"

/**
 * Starts the browser as the parity launcher does, with `switches`, a profile
 * at `userDataDir` or a new one, and `settings`, but without the driver's
 * switch against component updates, so that the updater works as in Chrome.
 */
const launchUpdating = (
  switches: ReadonlyArray<string>,
  userDataDir?: string,
  settings: Browser.RequestSettings = onDeviceAiSettings
) => launch(switches, userDataDir, {}, settings, undefined, true, undefined, [componentUpdateSwitch])

/** Reads `found` every 100 ms until it gives a value, for as long as `browserEventBound`. */
const until = Effect.fn("ComponentUpdate.until")(function*<A, E, R>(found: Effect.Effect<A | undefined, E, R>) {
  while (true) {
    const value = yield* found
    if (value !== undefined) return value
    yield* Effect.sleep("100 millis")
  }
}, Effect.timeout(browserEventBound))

const serve = Effect.fn("ComponentUpdate.serve")(function*() {
  const started = performance.now()
  const requests: Array<{ body: string; elapsedMs: number }> = []
  let pageRequests = 0
  let googleConnections = 0
  let failedHandshakes = 0
  let failedPageHandshakes = 0
  const context = createSecureContext({ key: certificate, cert: certificate })
  // Every request the update server's stand-in reads is the updater's, on
  // whatever path, and `requestsFor` fails on one that is not an update
  // request rather than pass it over.
  const respondAsUpdateServer = (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Array<Buffer> = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      requests.push({ body: Buffer.concat(chunks).toString(), elapsedMs: performance.now() - started })
      // Counting the real request requires no fabricated signed update reply.
      response.writeHead(503).end()
    })
  }
  const respondAsPages = (request: IncomingMessage, response: ServerResponse) => {
    pageRequests++
    if (request.url === "/speech") {
      response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><script>
        window.report={exposed:typeof SpeechRecognition==='function',started:false};
        window.speechResult=new Promise(resolve=>{
          try {
            const recognition=window.recognition=new SpeechRecognition();
            recognition.quality='conversation';
            recognition.processLocally=true;
            recognition.onerror=event=>{window.report.error=event.error;resolve(window.report);};
            recognition.start();
            window.report.started=true;
          } catch(error) { window.report.error=error.name;resolve(window.report); }
        });
      </script>`)
    } else if (request.url === "/availability") {
      response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><script>
        window.started=typeof LanguageModel==='function'&&typeof Summarizer==='function';
        window.completed=false;
        window.report=(async()=>({
          prompt:await LanguageModel.availability(),
          summarizer:await Summarizer.availability()
        }))().finally(()=>window.completed=true);
      </script>`)
    } else if (request.url === "/pdf") {
      // The page asks the viewer as a scripting embedder does: the first
      // message makes the page the viewer's embedder, and the viewer holds it
      // until the document has loaded; then it selects all and reads the text.
      // The three seconds between give text recognition, in a browser that
      // has the library, time to add the image's word to the page's text,
      // which a browser without it never does; they bound nothing.
      response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
        <embed id="pdf" src="/image.pdf" type="application/pdf" width="600" height="800">
        <script>
        window.pdfText=new Promise(resolve=>{
          const viewer=document.getElementById('pdf');
          let replies=0;
          addEventListener('message',message=>{
            if (message.data?.type!=='getSelectedTextReply') return;
            if (++replies===1) {
              setTimeout(()=>{viewer.postMessage({type:'selectAll'});viewer.postMessage({type:'getSelectedText'});},3000);
            } else resolve(message.data.selectedText);
          });
          viewer.postMessage({type:'getSelectedText'});
        });
      </script>`)
    } else if (request.url === "/image.pdf") {
      response.writeHead(200, { "content-type": "application/pdf" }).end(imageOnlyPdf())
    } else {
      response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Local page</title>")
    }
  }
  // The update server's stand-in, Google's or the user's own, has a server of
  // its own, apart from the pages', so that a contact counted is one that
  // asked for the update server. The browser's own connections to a page,
  // whole or cut short, as when a change of its certificate settings at its
  // start refreshes its socket pools, reach the pages' server alone.
  const updateServer = createServer({
    key: certificate,
    cert: certificate,
    // Counted by the name the browser asks for, before it judges the
    // certificate: a build that sends to Google's name may refuse this one.
    SNICallback: (name, done) => {
      if (name === googleUpdateHost) googleConnections++
      done(null, context)
    }
  }, respondAsUpdateServer)
  // The updater's plain HTTP fallback to Google's host reaches this TLS
  // server too, and fails here.
  updateServer.on("tlsClientError", () => failedHandshakes++)
  const pageServer = createServer({ key: certificate, cert: certificate }, respondAsPages)
  pageServer.on("tlsClientError", () => failedPageHandshakes++)
  const port = yield* listen(updateServer)
  const pagePort = yield* listen(pageServer)
  // Every updater request must match the pinned protocol. Unexpected bodies
  // intentionally fail instead of becoming false silence.
  const readUpdateRequests = Effect.fn("ComponentUpdate.updateRequests")(() =>
    Effect.forEach(requests, (request) =>
      Schema.decodeEffect(UpdateRequest)(request.body).pipe(
        Effect.map((payload) => ({ elapsedMs: request.elapsedMs, apps: payload.request.apps }))
      ))
  )
  const readRequestsFor = Effect.fn("ComponentUpdate.requestsFor")(function*(identifier: string) {
    return (yield* readUpdateRequests()).flatMap((request) =>
      request.apps
        .filter((app) => app.appid === identifier)
        .map((app) => ({ elapsedMs: request.elapsedMs, version: app.version }))
    )
  })
  const readManifestRequests = () => readRequestsFor(manifestIdentifier)
  const readAskedComponents = Effect.fn("ComponentUpdate.askedComponents")(function*() {
    return new Set((yield* readUpdateRequests()).flatMap((request) => request.apps.map((app) => app.appid)))
  })
  const trust = `--ignore-certificate-errors-spki-list=${fixturePublicKeyHash}`
  // The browser connects directly, whatever proxy the system names, since the
  // rules that map names to the fixture apply to no proxied request.
  const direct = "--no-proxy-server"
  // Google's update server's name reaches the fixture and every other name
  // nothing: the first rule that matches a name applies.
  const googleAlone = (...componentOptions: ReadonlyArray<string>) => [
    `--host-resolver-rules=MAP ${googleUpdateHost} 127.0.0.1:${port}, MAP * ~NOTFOUND`,
    direct,
    trust,
    `--component-updater=${componentOptions.join(",")}`
  ]
  const updaterContacts = () => ({ requests: requests.length, googleConnections, failedHandshakes })
  const ownServer = (...options: ReadonlyArray<string>) => [
    `--component-updater=${[`url-source=https://127.0.0.1:${port}/update`, ...options].join(",")}`,
    trust
  ]
  return {
    url: `https://127.0.0.1:${pagePort}/`,
    pagePort,
    /** Names the fixture as the user's own update server. */
    switches: ownServer(),
    /**
     * Names the fixture as the user's own update server, whose first
     * scheduled check comes 10 seconds after the first component registers
     * instead of a minute.
     */
    fastSwitches: ownServer("fast-update"),
    /** Puts the fixture in the place of Google's update server, by its name, and names it as the user's own. */
    googleAsOwnServer: [
      `--host-resolver-rules=MAP ${googleUpdateHost} 127.0.0.1:${port}`,
      trust,
      `--component-updater=url-source=https://${googleUpdateHost}${googleUpdatePath}`
    ],
    /**
     * Puts the fixture in the place of Google's update server, by its name,
     * and no other name reaches anything, for a browser started without the
     * driver's settings against background requests; its first scheduled
     * check comes 10 seconds after the first component registers instead of
     * a minute.
     */
    googleAloneFast: googleAlone("fast-update"),
    /** As `googleAloneFast`, with the fixture named as the user's own update server. */
    googleAloneAsOwnServerFast: googleAlone(`url-source=https://${googleUpdateHost}${googleUpdatePath}`, "fast-update"),
    /** Puts the fixture in the place of Google's update server, by its name. */
    googleSwitches: [`--host-resolver-rules=MAP ${googleUpdateHost} 127.0.0.1:${port}`, direct, trust],
    /**
     * What the updater sent the fixture: the requests it read, the
     * connections that named Google's host, whether or not the browser took
     * the certificate, and the handshakes that failed, as its plain HTTP
     * fallback's do.
     */
    updaterContacts,
    firstContact: () =>
      until(Effect.sync(() => {
        const contacts = updaterContacts()
        return contacts.requests + contacts.googleConnections + contacts.failedHandshakes > 0 ? contacts : undefined
      })),
    manifestRequests: readManifestRequests,
    /** Each request that asked for the component `identifier`, with when it came and the version it named. */
    requestsFor: readRequestsFor,
    /** Every component any request asked for. */
    askedComponents: readAskedComponents,
    firstManifestRequest: () => until(readManifestRequests().pipe(Effect.map((received) => received[0]))),
    pageRequests: () => pageRequests,
    /** The handshakes with the pages' server that failed, none of them the updater's. */
    failedPageHandshakes: () => failedPageHandshakes
  }
})

/**
 * Whether a switch of the driver's is one a browser needs to be controlled
 * at all: its pipe, its user data directory, headless mode and the page it
 * opens.
 */
const controlSwitch = (argument: string) =>
  argument === "--remote-debugging-pipe" || argument.startsWith("--user-data-dir=") || argument === "--headless" ||
  argument === "about:blank"

/**
 * Starts the browser as a user starts it, with `switches` for the fixture and
 * the driver's switches for its control alone: on a user data directory of
 * its own that the driver has not prepared, with none of the driver's
 * request settings.
 */
const launchAsUser = Effect.fn("ComponentUpdate.launchAsUser")(function*(switches: ReadonlyArray<string>) {
  const fileSystem = yield* FileSystem.FileSystem
  const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-as-user-" })
  // The driver's switches as `launch` gives them, which it refuses to leave
  // out when they differ from its own.
  const driverSwitches = Browser.switches({
    executablePath: "",
    headless: true,
    screen: launchScreen,
    webRtcPolicy: "default",
    environment: {}
  }, userDataDir)
  return yield* launch(
    switches,
    userDataDir,
    {},
    { disabledFeatures: [], enabledFeatures: [], sync: true },
    undefined,
    true,
    undefined,
    driverSwitches.filter((argument) => !controlSwitch(argument))
  )
})

/**
 * What `read` gives in the fixture's page at `path`, in the browser at
 * `executablePath`, launched as the Engine launches, with Google's update
 * server in a fixture's place, `switches` beside, the profile on a disk with
 * room for the on-device model when `roomForModel` is set, and `settings`,
 * the driver's by default.
 */
const inBrowser = Effect.fn("ComponentUpdate.inBrowser")(function*<A, E, R>(
  executablePath: string | undefined,
  path: string,
  read: (page: FixturePage) => Effect.Effect<A, E, R>,
  options: {
    readonly switches?: ReadonlyArray<string>
    readonly roomForModel?: boolean
    readonly settings?: Browser.RequestSettings
  } = {}
) {
  assert.isDefined(executablePath, "the browser is named")
  const fixture = yield* serve()
  const browser = yield* launch(
    [...fixture.googleSwitches, ...(options.switches ?? [])],
    options.roomForModel === true ? yield* profileWithRoom() : undefined,
    {},
    options.settings ?? Browser.requestSettings,
    executablePath
  )
  const result = yield* read(yield* openRegularPage(browser, `${fixture.url}${path}`))
  yield* closeBrowser(browser)
  return result
}, Effect.scoped)

/**
 * `read`'s reading of Xrio Browser, and of Chrome for Testing where CI names
 * it: its parity job does, and its DCHECK job, which runs these cases on the
 * DCHECK build, does not. `expected` gives a case's expected readings in the
 * same shape.
 */
const inBothBrowsers = Effect.fn("ComponentUpdate.inBothBrowsers")(function*<A, E, R>(
  read: (executablePath: string | undefined) => Effect.Effect<A, E, R>
) {
  const reference = process.env["XRIO_REFERENCE_PATH"]
  return {
    readings: {
      xrio: yield* read(process.env["XRIO_BROWSER_PATH"]),
      ...(reference === undefined ? {} : { chromeForTesting: yield* read(reference) })
    },
    expected: <B>(xrio: B, chromeForTesting: B) => ({ xrio, ...(reference === undefined ? {} : { chromeForTesting }) })
  }
})

/**
 * What each interface of the on-device model answers in the browser at
 * `executablePath`, launched with `settings`, with a profile on a disk with
 * room and the runtime features that stand in for the origin trial of
 * `Writer`, `Rewriter` and `Proofreader`. The calls are asked together, so
 * that those that wait cost one bound.
 */
const askModels = (settings: Browser.RequestSettings) => (executablePath: string | undefined) =>
  inBrowser(
    executablePath,
    "",
    (page) =>
      Effect.all(
        Object.fromEntries(modelInterfaces.map((model) => [
          model,
          Effect.all({
            availability: settle(page, `${model}.availability()`, false, browserEventBound),
            create: settle(page, `${model}.create()`, true, browserEventBound)
          }, { concurrency: "unbounded" })
        ])),
        { concurrency: "unbounded" }
      ),
    { switches: [`--enable-blink-features=${trialModelFeatures.join(",")}`], roomForModel: true, settings }
  )

/**
 * The text the `/pdf` page reads of its image-only PDF, which the viewer
 * gives only once it has loaded the document.
 */
const readPdf = Effect.fn("ComponentUpdate.readPdf")(function*(page: FixturePage) {
  const reading = yield* page.send(
    "Runtime.evaluate",
    { expression: "window.pdfText", awaitPromise: true, returnByValue: true },
    { timeout: Duration.toMillis(browserEventBound) }
  )
  return yield* Schema.decodeUnknownEffect(Schema.String)(reading.result.value)
})

/**
 * Opens the page that asks for the on-device model in `browser`, which names
 * the fixture as its update server, and checks that the browser asks for the
 * missing manifest and still exits cleanly after it. Off Windows, it also
 * reads the page's `window.completed` as false once, just before the close is
 * asked for.
 */
const demandsManifest = Effect.fn("ComponentUpdate.demandsManifest")(function*(
  browser: Launched,
  fixture: Effect.Success<ReturnType<typeof serve>>
) {
  const page = yield* openRegularPage(browser, `${fixture.url}availability`)
  const reading = yield* page.send("Runtime.evaluate", { expression: "window.started", returnByValue: true })
  assert.strictEqual(reading.result.value, true, "both page AI interfaces are exposed")
  yield* fixture.firstManifestRequest()
  // On hosted Windows runners the page's check read as settled when read after
  // the manifest request, whose 503 the fixture sends at once; when it settled
  // was not read. The request is what this control needs.
  if (process.platform !== "win32") {
    const completion = yield* page.send("Runtime.evaluate", { expression: "window.completed", returnByValue: true })
    assert.strictEqual(completion.result.value, false, "without a manifest, availability is still pending")
  }
  // Off Windows, the unsigned error response leaves initialization pending,
  // and closing here also checks that its callbacks do not keep the browser
  // alive.
  yield* closeBrowser(browser)
})

/**
 * Opens a connection to `port` and closes it partway through a TLS
 * handshake: the start of a ClientHello, a record that announces more than it
 * holds, as a browser's preconnect cut short leaves it.
 */
const cutShortHandshake = Effect.fn("ComponentUpdate.cutShortHandshake")((port: number) =>
  Effect.callback<void>((resume) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.end(Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01, 0x00, 0x01, 0xfc, 0x03, 0x03]))
    })
    // The server may answer the cut with a reset; the close that follows ends the wait.
    socket.on("error", () => undefined)
    socket.once("close", () => resume(Effect.void))
    return Effect.sync(() => socket.destroy())
  })
)

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Component update", (it) => {
  it.effect("a handshake with the pages' server cut short is not counted as the updater's", () =>
    Effect.gen(function*() {
      const fixture = yield* serve()
      yield* cutShortHandshake(fixture.pagePort)
      yield* until(Effect.sync(() => fixture.failedPageHandshakes() > 0 ? true : undefined))
      assert.deepEqual(fixture.updaterContacts(), noContact)
    }))
  it.effect("an empty browser does not request the AI manifest before any page uses AI", () =>
    Effect.gen(function*() {
      const fixture = yield* serve()
      const connection = yield* launchUpdating(fixture.switches)
      // The unchanged build sent requests at 148 ms and 60,126 ms after fixture
      // startup. Observe past its one-minute timer so removing only the first
      // check cannot pass. The demand control also verifies the HTTPS override.
      yield* Effect.sleep("65 seconds")
      yield* connection.send("Target.createTarget", { url: fixture.url })
      yield* Effect.sleep("15 seconds")
      assert.isAbove(fixture.pageRequests(), 0, "the local page reached its server")
      assert.deepEqual(yield* fixture.manifestRequests(), [], "manifest request times in ms after the fixture started")
      yield* connection.send("Browser.close").pipe(Effect.ignore)
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
      // Keep this check meaningful when run alone: the same updater fixture
      // must accept a real demand request, after checking shutdown before use.
      // On a disk with room, the user's own server keeps Chromium's behavior.
      const demand = yield* launchUpdating(fixture.switches, yield* profileWithRoom())
      yield* demandsManifest(demand, fixture)
    }), { timeout: 180_000 })
  it.effect(
    "with no server of the user's own, the on-device model is unavailable at once on a disk with room",
    () =>
      Effect.gen(function*() {
        // As the Engine launches them, with Chrome's On-Device AI setting off,
        // as it is by default since Chromium 159 in every build but Google
        // Chrome Stable, both browsers refuse every interface at once.
        const settingOff = yield* inBothBrowsers(askModels(Browser.requestSettings))
        const offAnswer = { availability: "unavailable", create: settingOffRefusal }
        const allOff = Object.fromEntries(modelInterfaces.map((model) => [model, offAnswer]))
        assert.deepEqual(settingOff.readings, settingOff.expected(allOff, allOff), "with the setting off")
        // With the setting on, as in Chrome Stable: Chrome on such a disk waits
        // for a manifest it cannot download; a browser that can never install
        // the model answers as one without the disk for it. Chrome for Testing
        // reports unlimited disk, so it waits.
        const answers = yield* inBothBrowsers(askModels(onDeviceAiSettings))
        // `Proofreader`'s session is refused by its feature's own check first,
        // since its runtime feature stands in for the trial on the page's side
        // alone; that message is this build's, measured, and not Chrome's.
        const proofreaderRefusal = "NotSupportedError: Model execution for this feature was not enabled."
        assert.deepEqual(
          answers.readings,
          answers.expected(
            Object.fromEntries(modelInterfaces.map((model) => [model, {
              availability: "unavailable",
              create: model === "Proofreader" ? proofreaderRefusal : lowDiskRefusal
            }])),
            Object.fromEntries(modelInterfaces.map((model) => [model, { availability: "pending", create: "pending" }]))
          ),
          "with the setting on"
        )
      }),
    { timeout: 240_000 }
  )
  it.effect(
    "with no server of the user's own, nothing a page asks for reaches Google's update server",
    () =>
      Effect.gen(function*() {
        // Each in a browser of its own, so that a contact is the call's, with
        // the updater working as in Chrome and the On-Device AI setting on, so
        // that the patch alone keeps each call from Google's server. The
        // model's answer is Chrome's on a machine short of disk; the others are
        // Chrome's when Google's update server cannot be reached, measured in
        // Chrome for each.
        const calls = [
          { expression: "LanguageModel.availability()", userGesture: false, answer: "unavailable" },
          {
            expression: "SpeechRecognition.available({ langs: ['en-US'], processLocally: true })",
            userGesture: false,
            answer: "downloadable"
          },
          {
            expression: "SpeechRecognition.install({ langs: ['en-US'], processLocally: true })",
            userGesture: true,
            answer: "false"
          },
          {
            expression: "Translator.availability({ sourceLanguage: 'en', targetLanguage: 'es' })",
            userGesture: false,
            answer: "downloadable"
          },
          {
            expression: "Translator.create({ sourceLanguage: 'en', targetLanguage: 'es' })",
            userGesture: true,
            answer: "pending"
          }
        ]
        const readings = yield* Effect.forEach(calls, (call) =>
          Effect.scoped(Effect.gen(function*() {
            const fixture = yield* serve()
            const browser = yield* launchUpdating(fixture.googleSwitches)
            const page = yield* openRegularPage(browser, fixture.url)
            const asked = performance.now()
            const answer = yield* settle(page, call.expression, call.userGesture, observation)
            // A call that answers at once is still watched for the whole time.
            yield* Effect.sleep(Math.max(0, Duration.toMillis(observation) - (performance.now() - asked)))
            const contacts = fixture.updaterContacts()
            yield* closeBrowser(browser)
            return [call.expression, { answer, contacts }] as const
          })))
        assert.deepEqual(
          Object.fromEntries(readings),
          Object.fromEntries(calls.map((call) => [call.expression, { answer: call.answer, contacts: noContact }])),
          // Each call's contacts, which the comparison's summary leaves out.
          JSON.stringify(readings)
        )
        // The control: named as the user's own server, the same host is
        // reached, so the silence above is not the mapping's.
        const fixture = yield* serve()
        const named = yield* launchUpdating(fixture.googleAsOwnServer)
        yield* openRegularPage(named, `${fixture.url}availability`)
        yield* fixture.firstContact()
      }),
    { timeout: 240_000 }
  )
  it.effect(
    "with no server of the user's own, a browser started without the Engine's switch makes no scheduled check",
    () =>
      Effect.gen(function*() {
        // As a user starts it, the browser registers its components at
        // startup, and the scheduler checks them all a minute later.
        const fixture = yield* serve()
        const browser = yield* launch(
          fixture.googleSwitches,
          undefined,
          {},
          Browser.requestSettings,
          undefined,
          true,
          undefined,
          [
            "--disable-component-update"
          ]
        )
        yield* Effect.sleep("65 seconds")
        assert.deepEqual(fixture.updaterContacts(), noContact)
        yield* closeBrowser(browser)
        // The control: the user's own server, on the same host, is checked.
        const named = yield* launch(
          fixture.googleAsOwnServer,
          undefined,
          {},
          Browser.requestSettings,
          undefined,
          true,
          undefined,
          ["--disable-component-update"]
        )
        yield* Effect.sleep("65 seconds")
        assert.isAbove(fixture.updaterContacts().googleConnections, 0, "the scheduled check reached the user's server")
        yield* closeBrowser(named)
      }),
    { timeout: 240_000 }
  )
  it.effect("a server the user named is never asked for Widevine", () =>
    Effect.gen(function*() {
      // With no server of the user's own, the browser started as a user
      // starts it asks Google's update server nothing, Widevine's module
      // included, by the fast schedule's first check, 10 seconds after the
      // first component registers.
      const silent = yield* serve()
      const unnamed = yield* launchAsUser(silent.googleAloneFast)
      yield* Effect.sleep("20 seconds")
      assert.deepEqual(silent.updaterContacts(), noContact)
      yield* closeBrowser(unnamed)
      // With Google's update server named as the user's own, that check asks
      // for every component registered at startup, the subresource filter's
      // rules among them, and Widevine's without the patch that leaves it
      // unregistered, whose answer could have the module downloaded.
      const fixture = yield* serve()
      const named = yield* launchAsUser(fixture.googleAloneAsOwnServerFast)
      const asked = yield* until(
        fixture.askedComponents().pipe(Effect.map((ids) => ids.has(subresourceFilterIdentifier) ? ids : undefined))
      )
      assert.notInclude([...asked], widevineIdentifier, `the components the check asked for: ${[...asked].join(", ")}`)
      yield* closeBrowser(named)
    }), { timeout: 180_000 })
  it.effect("an installed manifest still resolves page AI availability", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-model-cache-" })
      const installDirectory = `${userDataDir}/OptimizationGuideModelsManifest/1.0.0.0`
      yield* fileSystem.makeDirectory(installDirectory, { recursive: true })
      yield* fileSystem.writeFileString(`${installDirectory}/manifest.json`, JSON.stringify({ version: "1.0.0.0" }))
      // An empty protobuf is a valid default manifest with no model assets.
      // The real installer must discover it, rather than an override delegate.
      yield* fileSystem.writeFile(`${installDirectory}/manifest.binarypb`, new Uint8Array())
      const fixture = yield* serve()
      const connection = yield* launchUpdating(fixture.switches, userDataDir)
      const page = yield* openRegularPage(connection, `${fixture.url}availability`)
      const reading = yield* page.send("Runtime.evaluate", {
        expression: "window.report",
        awaitPromise: true,
        returnByValue: true
      }).pipe(Effect.timeout("20 seconds"))
      assert.isUndefined(reading.exceptionDetails)
      const report = yield* Schema.decodeUnknownEffect(Schema.Struct({
        prompt: Schema.String,
        summarizer: Schema.String
      }))(reading.result.value)
      assert.deepEqual(report, { prompt: "unavailable", summarizer: "unavailable" })
      const first = yield* fixture.firstManifestRequest()
      assert.strictEqual(first.version, "1.0.0.0", "the real installer retained the selected cached version")
      yield* connection.send("Browser.close").pipe(Effect.ignore)
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
    }))
  it.effect("configured speech recognition can request a missing manifest synchronously", () =>
    Effect.gen(function*() {
      // Leaving lang unassigned skips the asynchronous availability preflight.
      // Removing only the synchronous hook made this wait run out without a
      // manifest request; the full patch reaches the fixture.
      const fixture = yield* serve()
      const connection = yield* launchUpdating(fixture.switches, undefined, speechSettings)
      // Observe beyond the unchanged build's 148 ms startup request before
      // invoking speech, so feature enablement alone cannot satisfy demand.
      yield* Effect.sleep("2 seconds")
      assert.deepEqual(yield* fixture.manifestRequests(), [], "enabling speech alone did not request a manifest")
      const page = yield* openRegularPage(connection, `${fixture.url}speech`)
      const reading = yield* page.send("Runtime.evaluate", { expression: "window.report", returnByValue: true })
      const report = yield* Schema.decodeUnknownEffect(Schema.Struct({
        exposed: Schema.Boolean,
        started: Schema.Boolean,
        error: Schema.optional(Schema.String)
      }))(reading.result.value)
      assert.isTrue(report.exposed)
      assert.isTrue(report.started, report.error)
      yield* fixture.firstManifestRequest()
      const result = yield* page.send("Runtime.evaluate", {
        expression: "window.speechResult",
        awaitPromise: true,
        returnByValue: true
      }).pipe(Effect.timeout(browserEventBound))
      const speech = yield* Schema.decodeUnknownEffect(Schema.Struct({ error: Schema.String }))(result.result.value)
      assert.strictEqual(speech.error, "language-not-supported", "no usable local model is installed")
      yield* connection.send("Browser.close").pipe(Effect.ignore)
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
    }))
  it.effect(
    "an image-only PDF asks no update server for ScreenAI, not even the user's own",
    () =>
      Effect.gen(function*() {
        // Chrome's PDF viewer asks for the ScreenAI library to read the text in
        // a page that holds only images, as it loads the document, and the
        // next scheduled check asks the update server for every component
        // registered by then. With the user's own server named, the model's
        // manifest, which the availability page registers, is checked on
        // demand and again by that scheduled check, which shows the check ran.
        const fixture = yield* serve()
        const browser = yield* launchUpdating(fixture.fastSwitches, yield* profileWithRoom())
        // The viewer answers the page only once it has loaded the document.
        assert.strictEqual(yield* readPdf(yield* openRegularPage(browser, `${fixture.url}pdf`)), "")
        yield* openRegularPage(browser, `${fixture.url}availability`)
        // The fast schedule's first check comes 10 seconds after the first
        // component registers: the library, on the build before this change,
        // and the manifest, with nothing else registered, on this one.
        yield* until(
          fixture.manifestRequests().pipe(Effect.map((received) => received.length >= 2 ? received : undefined))
        )
        assert.deepEqual(yield* fixture.requestsFor(screenAiIdentifier), [], "ScreenAI's requests")
        yield* closeBrowser(browser)
      }),
    { timeout: 120_000 }
  )
  it.effect(
    "a page reads an image-only PDF's text as in Chrome for Testing when Google's update server cannot be reached",
    () =>
      Effect.gen(function*() {
        // Chrome finds the text in such a page only with the ScreenAI library,
        // which it cannot download here; Xrio Browser never downloads it.
        const texts = yield* inBothBrowsers((executablePath) => inBrowser(executablePath, "pdf", readPdf))
        assert.deepEqual(texts.readings, texts.expected("", ""))
      }),
    { timeout: 120_000 }
  )
  it.effect("with no server of the user's own, local speech recognition asks Google's update server for nothing", () =>
    Effect.gen(function*() {
      // The case above, with Google's server in the fixture's place: with the
      // feature on, starting local speech recognition asks for the model's
      // manifest synchronously, and Chrome reports the language unsupported.
      const fixture = yield* serve()
      const browser = yield* launchUpdating(fixture.googleSwitches, undefined, speechSettings)
      const page = yield* openRegularPage(browser, `${fixture.url}speech`)
      const result = yield* page.send("Runtime.evaluate", {
        expression: "window.speechResult",
        awaitPromise: true,
        returnByValue: true
      }).pipe(Effect.timeout(browserEventBound))
      const speech = yield* Schema.decodeUnknownEffect(Schema.Struct({
        started: Schema.Boolean,
        error: Schema.String
      }))(result.result.value)
      yield* Effect.sleep(observation)
      assert.deepEqual(
        { speech, contacts: fixture.updaterContacts() },
        {
          speech: { started: true, error: "language-not-supported" },
          contacts: noContact
        }
      )
      yield* closeBrowser(browser)
    }))
})
