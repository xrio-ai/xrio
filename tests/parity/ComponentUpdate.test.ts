// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser } from "@xrio-dev/driver"
import { Effect, FileSystem, Schema } from "effect"
import { createHash, X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:https"
import { openRegularPage } from "../RegularPage.ts"
import { browserEventBound, browserExitBound, launch } from "./Launch.ts"
import { concurrentTests } from "./Scheduling.ts"

const manifestIdentifier = "ceofaddefefcbblgcgnibnonglccbfja"
const UpdateRequest = Schema.fromJsonString(Schema.Struct({
  request: Schema.Struct({ apps: Schema.Array(Schema.Struct({ appid: Schema.String, version: Schema.String })) })
}))
// This certificate and key belong only to the loopback fixture. The override
// trusts this exact public key, leaving other certificate checks intact.
// The key protects nothing and is safe to publish.
const certificate = readFileSync(new URL("./fixtures/loopback-test-only.pem", import.meta.url))
const fixturePublicKey = new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" })
const fixturePublicKeyHash = createHash("sha256").update(fixturePublicKey).digest("base64")

const serve = Effect.fn("ComponentUpdate.serve")(function*() {
  const started = performance.now()
  const requests: Array<{ body: string; elapsedMs: number }> = []
  let pageRequests = 0
  const server = createServer({ key: certificate, cert: certificate }, (request, response) => {
    if (request.url?.startsWith("/update") === true) {
      const chunks: Array<Buffer> = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        requests.push({ body: Buffer.concat(chunks).toString(), elapsedMs: performance.now() - started })
        // Counting the real request requires no fabricated signed update reply.
        response.writeHead(503).end()
      })
    } else if (request.url === "/speech") {
      pageRequests++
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
      pageRequests++
      response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><script>
        window.started=typeof LanguageModel==='function'&&typeof Summarizer==='function';
        window.completed=false;
        window.report=(async()=>({
          prompt:await LanguageModel.availability(),
          summarizer:await Summarizer.availability()
        }))().finally(()=>window.completed=true);
      </script>`)
    } else {
      pageRequests++
      response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Local page</title>")
    }
  })
  const port = yield* Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        resume(address === null || typeof address === "string" ? Effect.die("no port") : Effect.succeed(address.port))
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections()
        server.close(() => resume(Effect.void))
      })
  )
  const readManifestRequests = Effect.fn("ComponentUpdate.manifestRequests")(function*() {
    const receivedManifests: Array<{ elapsedMs: number; version: string }> = []
    for (const received of requests) {
      // Every updater request must match the pinned protocol. Unexpected
      // bodies intentionally fail instead of becoming false silence.
      const payload = yield* Schema.decodeEffect(UpdateRequest)(received.body)
      for (const app of payload.request.apps) {
        if (app.appid === manifestIdentifier) {
          receivedManifests.push({ elapsedMs: received.elapsedMs, version: app.version })
        }
      }
    }
    return receivedManifests
  })
  return {
    url: `https://127.0.0.1:${port}/`,
    switches: [
      `--component-updater=url-source=https://127.0.0.1:${port}/update`,
      `--ignore-certificate-errors-spki-list=${fixturePublicKeyHash}`
    ],
    manifestRequests: readManifestRequests,
    firstManifestRequest: Effect.fn("ComponentUpdate.firstManifestRequest")(function*() {
      while (true) {
        const first = (yield* readManifestRequests())[0]
        if (first !== undefined) return first
        yield* Effect.sleep("100 millis")
      }
    }, Effect.timeout(browserEventBound)),
    pageRequests: () => pageRequests
  }
})

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Component update", (it) => {
  it.effect("an empty browser does not request the AI manifest before any page uses AI", () =>
    Effect.gen(function*() {
      const fixture = yield* serve()
      const connection = yield* launch(fixture.switches)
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
      const demandConnection = yield* launch(fixture.switches)
      yield* openRegularPage(demandConnection, `${fixture.url}availability`)
      yield* fixture.firstManifestRequest()
    }), { timeout: 180_000 })
  it.effect("page AI availability still requests a missing manifest", () =>
    Effect.gen(function*() {
      const fixture = yield* serve()
      const connection = yield* launch(fixture.switches)
      const page = yield* openRegularPage(connection, `${fixture.url}availability`)
      const reading = yield* page.send("Runtime.evaluate", { expression: "window.started", returnByValue: true })
      assert.strictEqual(reading.result.value, true, "both page AI interfaces are exposed")
      yield* fixture.firstManifestRequest()
      const completion = yield* page.send("Runtime.evaluate", { expression: "window.completed", returnByValue: true })
      assert.strictEqual(completion.result.value, false, "without a manifest, availability is still pending")
      // The unsigned error response leaves initialization pending. Closing
      // here also checks that its callbacks do not keep the browser alive.
      yield* connection.send("Browser.close").pipe(Effect.ignore)
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
    }))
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
      const connection = yield* launch(fixture.switches, userDataDir)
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
      const connection = yield* launch(fixture.switches, undefined, {}, {
        ...Browser.requestSettings,
        enabledFeatures: [...Browser.requestSettings.enabledFeatures, "OnDeviceWebSpeechGeminiNano"]
      })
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
})
