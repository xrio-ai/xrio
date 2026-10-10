// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, FileSystem, Schema } from "effect"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { openRegularPage } from "../RegularPage.ts"
import { eligibilitySettings, launch } from "./Launch.ts"
import { concurrentTests } from "./Scheduling.ts"
import { listen } from "./Server.ts"
import { trustDirectory } from "./Trust.ts"

const NetLog = Schema.fromJsonString(Schema.Struct({
  constants: Schema.Struct({
    logEventTypes: Schema.Record(Schema.String, Schema.Number),
    logSourceType: Schema.Record(Schema.String, Schema.Number),
    logEventPhase: Schema.Record(Schema.String, Schema.Number),
    timeTickOffset: Schema.Union([Schema.Number, Schema.String])
  }),
  events: Schema.Array(Schema.Struct({
    type: Schema.Number,
    phase: Schema.Number,
    time: Schema.String,
    source: Schema.Struct({ id: Schema.Number, type: Schema.Number }),
    params: Schema.optional(Schema.Unknown)
  }))
}))

const Resolver = Schema.Struct({ host: Schema.String, is_speculative: Schema.Boolean })
const Request = Schema.Struct({ url: Schema.String })

const capture = Effect.fn("SearchPreconnect.capture")(function*(disabled: boolean) {
  const fileSystem = yield* FileSystem.FileSystem
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-search-preconnect-" })
  const logPath = `${directory}/netlog.json`
  const search = createHttpsServer({
    key: readFileSync(new URL("./fixtures/network-time-key.pem", import.meta.url)),
    cert: readFileSync(new URL("./fixtures/network-time-valid.pem", import.meta.url))
  }, (request, response) => {
    if (request.url?.startsWith("/ListAccounts")) {
      response.writeHead(200, { "content-type": "text/plain" }).end("")
    } else if (request.url?.startsWith("/async/folae")) {
      response.writeHead(200, { "content-type": "application/x-protobuf" }).end(Buffer.from([8, 0]))
    } else {
      response.writeHead(404).end()
    }
  })
  const port = yield* listen(search)
  const origin = `https://127.0.0.1:${port}`
  // Retain the independent eligibility loader witness in this fixture.
  const requestSettings = eligibilitySettings()
  const connection = yield* launch(
    [
      `--log-net-log=${logPath}`,
      `--google-base-url=${origin}/`,
      `--gaia-url=${origin}/`,
      `--google-url=${origin}/`,
      "--ignore-google-port-numbers",
      // The preconnector constructs base SearchTermsData, which lacks the
      // UI-thread base-URL override. Route its native destination locally too.
      // https://chromium.googlesource.com/chromium/src/+/b510e9d7cd3a2fbd78d0ddc42234103206c5f78d/chrome/browser/navigation_predictor/search_engine_preconnector.cc#354
      // https://chromium.googlesource.com/chromium/src/+/b510e9d7cd3a2fbd78d0ddc42234103206c5f78d/components/search_engines/search_terms_data.cc#109
      `--host-resolver-rules=MAP www.google.com 127.0.0.1:${port}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost`
    ],
    undefined,
    { XDG_DATA_HOME: yield* trustDirectory() },
    {
      ...requestSettings,
      disabledFeatures: disabled
        ? requestSettings.disabledFeatures
        : requestSettings.disabledFeatures.filter((feature) => feature !== "PreconnectToSearch")
    }
  )
  return {
    connection,
    origin,
    read: Effect.fn("SearchPreconnect.read")(function*() {
      // A browser that exited early must not satisfy a quiet-window check.
      yield* connection.send("Browser.getVersion")
      const closeTime = Date.now()
      yield* connection.send("Browser.close").pipe(Effect.ignore)
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
      const log = yield* Schema.decodeEffect(NetLog)(yield* fileSystem.readFileString(logPath))
      const timeOffset = Number(log.constants.timeTickOffset)
      assert.isTrue(Number.isSafeInteger(timeOffset))
      return { log, closeTime, timeOffset }
    })
  }
})

const resolvers = Effect.fn("SearchPreconnect.resolvers")(
  function*(log: typeof NetLog.Type, origin: string, beforeEvent: number = log.events.length) {
    assert.isNumber(log.constants.logEventTypes.HOST_RESOLVER_MANAGER_REQUEST)
    assert.isNumber(log.constants.logSourceType.NETWORK_SERVICE_HOST_RESOLVER)
    assert.isNumber(log.constants.logEventPhase.PHASE_BEGIN)
    const selected: Array<{ id: number; time: string }> = []
    for (const event of log.events.slice(0, beforeEvent)) {
      if (
        event.type !== log.constants.logEventTypes.HOST_RESOLVER_MANAGER_REQUEST ||
        event.phase !== log.constants.logEventPhase.PHASE_BEGIN ||
        event.source.type !== log.constants.logSourceType.NETWORK_SERVICE_HOST_RESOLVER
      ) continue
      const params = yield* Schema.decodeUnknownEffect(Resolver)(event.params)
      if (params.host === origin && params.is_speculative) {
        assert.isTrue(Number.isSafeInteger(Number(event.time)))
        selected.push({ id: event.source.id, time: event.time })
      }
    }
    return selected
  }
)

const requestJobs = Effect.fn("SearchPreconnect.requestJobs")(function*(log: typeof NetLog.Type) {
  assert.isNumber(log.constants.logEventTypes.URL_REQUEST_START_JOB)
  assert.isNumber(log.constants.logEventPhase.PHASE_BEGIN)
  const jobs: Array<{ index: number; url: string }> = []
  for (const [index, event] of log.events.entries()) {
    if (
      event.type !== log.constants.logEventTypes.URL_REQUEST_START_JOB ||
      event.phase !== log.constants.logEventPhase.PHASE_BEGIN
    ) continue
    const params = yield* Schema.decodeUnknownEffect(Request)(event.params)
    jobs.push({ index, url: params.url })
  }
  return jobs
})

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Search preconnect", (it) => {
  // These arms check the driver's PreconnectToSearch entry while retaining
  // the native search and independent eligibility positive controls.
  // The selected resolver stage does not require a successful TLS handshake;
  // the fixture certificate does not cover the mapped native hostname.
  for (const disabled of [false, true]) {
    // Navigation can trigger the foreground path, so retain both launch phases.
    for (const localPage of [false, true]) {
      it.effect(
        `${disabled ? "disabled" : "default"} search preconnect during ${localPage ? "a local page" : "idle"}`,
        () =>
          Effect.gen(function*() {
            const requests: Array<string> = []
            let pageUrl: string | undefined
            if (localPage) {
              const server = createServer((request, response) => {
                requests.push(request.url ?? "")
                response.writeHead(200, { "content-type": "text/html" }).end(
                  "<!doctype html><title>Local page</title><link rel=\"icon\" href=\"data:,\">"
                )
              })
              pageUrl = `http://127.0.0.1:${yield* listen(server)}/ordinary`
            }
            const recording = yield* capture(disabled)
            if (pageUrl !== undefined) {
              const page = yield* openRegularPage(recording.connection, pageUrl)
              assert.strictEqual(page.navigation.response?.status, 200)
            }
            // Outlasts the five-second initial delay and 30-second retry cap.
            yield* Effect.sleep("70 seconds")
            const { log, closeTime, timeOffset } = yield* recording.read()
            if (localPage) assert.deepStrictEqual(requests, ["/ordinary"])
            const selected = yield* resolvers(log, recording.origin)
            if (disabled) assert.isEmpty(selected)
            else {
              // NetLog's capture offset maps native ticks to this host's wall clock.
              // Leave a margin so a close-adjacent event cannot supply the control.
              assert.isNotEmpty(
                selected.filter((event) => Number(event.time) + timeOffset < closeTime - 1000),
                "matched native speculative resolver control before shutdown"
              )
            }
            const jobs = yield* requestJobs(log)
            assert.isNotEmpty(
              jobs.filter((job) => job.url.startsWith(`${recording.origin}/async/folae`)),
              "separate eligibility networking remains observable"
            )
            yield* Effect.logInfo(JSON.stringify({ disabled, localPage, requests, closeTime, timeOffset, selected }))
          }),
        { timeout: 180_000 }
      )
    }

    it.effect(`${disabled ? "disabled" : "default"} search preconnect preserves native page demand`, () =>
      Effect.gen(function*() {
        const demandRequests: Array<string> = []
        let demandConnections = 0
        const demand = createServer((request, response) => {
          demandRequests.push(request.url ?? "")
          response.writeHead(200, { "access-control-allow-origin": "*" }).end("page-demand")
        })
        demand.on("connection", () => {
          demandConnections += 1
        })
        const demandUrl = `http://127.0.0.1:${yield* listen(demand)}`
        const navigationRequests: Array<string> = []
        const navigation = createServer((request, response) => {
          navigationRequests.push(request.url ?? "")
          response.writeHead(200, { "content-type": "text/html" }).end(
            "<!doctype html><title>Ordinary fixture</title><link rel=\"icon\" href=\"data:,\">"
          )
        })
        const navigationUrl = `http://127.0.0.1:${yield* listen(navigation)}/ordinary`
        const pageServer = createServer((_request, response) => {
          response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
            <link rel="icon" href="data:,"><link rel="preconnect" href="${demandUrl}" crossorigin>
            <button id="fetch" style="width:120px;height:50px">Fetch</button><pre id="result"></pre><script>
              document.querySelector('#fetch').onclick = async event => {
                const result = document.querySelector('#result');
                result.setAttribute('data-trusted', String(event.isTrusted));
                try {
                  const response = await fetch('${demandUrl}/requested');
                  result.setAttribute('data-result', await response.text());
                } catch (error) {
                  result.setAttribute('data-result', error.name);
                }
              };
            </script>`)
        })
        const pageUrl = `http://127.0.0.1:${yield* listen(pageServer)}/page`
        const recording = yield* capture(disabled)
        // Put startup work before the actual fixture-page request boundary.
        yield* Effect.sleep("12 seconds")
        const page = yield* openRegularPage(recording.connection, pageUrl)
        assert.strictEqual(page.navigation.response?.status, 200)
        const acceptedConnections = () => demandConnections
        yield* Effect.gen(function*() {
          while (acceptedConnections() === 0) yield* Effect.sleep("20 millis")
        }).pipe(Effect.timeout("5 seconds"))
        // A native HTML hint prepares a socket without fetching its origin.
        assert.isEmpty(demandRequests)
        const { root } = yield* page.send("DOM.getDocument", {})
        const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fetch" })
        yield* page.send("DOM.scrollIntoViewIfNeeded", { nodeId })
        const { model } = yield* page.send("DOM.getBoxModel", { nodeId })
        const x = (model.content[0]! + model.content[2]!) / 2
        const y = (model.content[1]! + model.content[5]!) / 2
        yield* page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 })
        yield* page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 })
        const { nodeId: resultNode } = yield* page.send("DOM.querySelector", {
          nodeId: root.nodeId,
          selector: "#result"
        })
        const result = yield* Effect.gen(function*() {
          while (true) {
            const { attributes } = yield* page.send("DOM.getAttributes", { nodeId: resultNode })
            const index = attributes.indexOf("data-result")
            if (index >= 0) {
              const trusted = attributes.indexOf("data-trusted")
              assert.strictEqual(attributes[trusted + 1], "true")
              return attributes[index + 1]
            }
            yield* Effect.sleep("20 millis")
          }
        }).pipe(Effect.timeout("5 seconds"))
        assert.strictEqual(result, "page-demand")
        assert.deepStrictEqual(demandRequests, ["/requested"])
        const ordinary = yield* openRegularPage(recording.connection, navigationUrl)
        assert.strictEqual(ordinary.navigation.response?.status, 200)
        assert.deepStrictEqual(navigationRequests, ["/ordinary"])
        const { log } = yield* recording.read()
        const jobs = yield* requestJobs(log)
        const firstPageJob = jobs.find((job) => job.url === pageUrl)
        assert.isDefined(firstPageJob, "actual fixture request bounds startup and target creation")
        const startupResolvers = yield* resolvers(log, recording.origin, firstPageJob.index)
        if (disabled) {
          assert.isEmpty(yield* resolvers(log, recording.origin), "no selected resolver during page demand or shutdown")
        } else assert.isNotEmpty(startupResolvers, "native search resolver control before page demand")
        yield* Effect.logInfo(
          JSON.stringify({ disabled, demandRequests, result, startupResolvers })
        )
      }))
  }
})
