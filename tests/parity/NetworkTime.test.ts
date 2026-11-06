// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, type Connection, Page } from "@xrio/driver"
import { Effect, Schema } from "effect"
import { X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { performance } from "node:perf_hooks"
import { openRegularPage } from "../RegularPage.ts"
import { launch } from "./Launch.ts"
import { concurrentTests } from "./Scheduling.ts"
import { listen } from "./Server.ts"
import { trustDirectory } from "./Trust.ts"

const key = readFileSync(new URL("./fixtures/network-time-key.pem", import.meta.url))
const validCertificate = readFileSync(new URL("./fixtures/network-time-valid.pem", import.meta.url))
const expiredCertificate = readFileSync(new URL("./fixtures/network-time-expired.pem", import.meta.url))

const clockDocument = `<!doctype html><pre id="report"></pre><script>
  const sample = () => ({date: Date.now(), constructed: new Date().getTime(),
    now: performance.now(), origin: performance.timeOrigin});
  const first = sample();
  setTimeout(() => document.querySelector('#report').setAttribute('data-result',
    JSON.stringify({first, second: sample()})), 150);
</script>`

const fixture = Effect.fn("NetworkTime.fixture")(function*() {
  const started = performance.now()
  const timeRequestMillis: Array<number> = []
  const validRequests: Array<string> = []
  const expiredRequests: Array<string> = []
  const http = createHttpServer((request, response) => {
    if (request.url?.startsWith("/time/1/current")) {
      timeRequestMillis.push(performance.now() - started)
      // A failed time reply keeps this fresh browser using the system clock.
      response.writeHead(503).end()
    } else {
      response.writeHead(200, { "content-type": "text/html" }).end(clockDocument)
    }
  })
  const valid = createHttpsServer({ key, cert: validCertificate }, (request, response) => {
    validRequests.push(request.url ?? "")
    response.writeHead(200, { "content-type": "text/html" }).end(clockDocument)
  })
  const expired = createHttpsServer({ key, cert: expiredCertificate }, (request, response) => {
    expiredRequests.push(request.url ?? "")
    response.writeHead(200).end("The expired certificate must prevent this body from loading")
  })
  const port = yield* listen(http)
  return {
    port,
    httpUrl: `http://127.0.0.1:${port}`,
    validUrl: `https://127.0.0.1:${yield* listen(valid)}/valid`,
    expiredUrl: `https://127.0.0.1:${yield* listen(expired)}/expired`,
    validRequests,
    expiredRequests,
    timeRequestMillis,
    timeRequests: () => timeRequestMillis.length
  }
})

const Sample = Schema.Struct({
  date: Schema.Finite,
  constructed: Schema.Finite,
  now: Schema.Finite,
  origin: Schema.Finite
})
const Report = Schema.Struct({
  first: Sample,
  second: Sample
})
const clocks = Effect.fn("NetworkTime.clocks")(function*(page: Page.Page, before: number) {
  // Callers wait for successful navigation to reach load before reading this
  // document; error-document transitions use Page.content instead.
  while (true) {
    const { root } = yield* page.send("DOM.getDocument", {})
    const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#report" })
    if (nodeId > 0) {
      const { attributes } = yield* page.send("DOM.getAttributes", { nodeId })
      const index = attributes.indexOf("data-result")
      const value = index < 0 ? undefined : attributes[index + 1]
      if (value !== undefined) {
        const report = yield* Schema.decodeEffect(Schema.fromJsonString(Report))(value)
        // Browser and fixture run on the same host and share its wall clock.
        const after = Date.now()
        for (const sample of [report.first, report.second]) {
          assert.isAtLeast(sample.date, before - 1000)
          assert.isAtMost(sample.date, after + 1000)
          assert.isAtMost(Math.abs(sample.date - sample.constructed), 1000)
          assert.isAtMost(Math.abs(sample.date - sample.origin - sample.now), 1000)
        }
        assert.isAbove(report.second.now, report.first.now)
        return
      }
    }
    yield* Effect.sleep("20 millis")
  }
}, Effect.timeout("10 seconds"))

const openPage = Effect.fn("NetworkTime.openPage")(
  function*(connection: Connection.Connection, regular: boolean, url: string) {
    if (regular) {
      const page = yield* openRegularPage(connection, url)
      assert.strictEqual(page.navigation.response?.status, 200)
      assert.isFalse(page.navigation.errorPage)
      return page
    }
    const page = yield* Page.open(yield* BrowserContext.make(connection))
    const navigation = yield* Page.navigate(page, url, { until: "load", maxWait: "10 seconds" })
    assert.strictEqual(navigation.response?.status, 200)
    assert.isFalse(navigation.errorPage)
    return page
  }
)

const dateError = Effect.fn("NetworkTime.dateError")(function*(page: Page.Page, url: string) {
  const navigation = yield* Page.navigate(page, url, { until: "load", maxWait: "10 seconds" }).pipe(
    Effect.catchTag("NavigationError", (error) => Effect.succeed(error))
  )
  assert.instanceOf(navigation, Page.NavigationError)
  assert.strictEqual(navigation.reason, "net::ERR_CERT_DATE_INVALID")
  while (true) {
    // Page.content already rereads a document replaced during navigation.
    const html = yield* Page.content(page)
    if (html.includes("class=\"error-code\"") && html.includes("ERR_CERT_DATE_INVALID")) {
      const { frameTree } = yield* page.send("Page.getFrameTree", {})
      assert.strictEqual(frameTree.frame.unreachableUrl, url)
      return
    }
    yield* Effect.sleep("20 millis")
  }
}, Effect.timeout("15 seconds"))

// Positive controls enable only time queries, retaining other request settings.
const queryingSettings = (onDemand: boolean = false): Browser.RequestSettings => ({
  ...Browser.requestSettings,
  disabledFeatures: Browser.requestSettings.disabledFeatures.filter((feature) =>
    feature !== "NetworkTimeServiceQuerying"
  ),
  enabledFeatures: [
    ...Browser.requestSettings.enabledFeatures,
    onDemand ? "NetworkTimeServiceQuerying:FetchBehavior/on-demand-only" : "NetworkTimeServiceQuerying"
  ]
})

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Network time", (it) => {
  // Quiet arms use the production setting; positive arms enable time queries.
  for (const querying of [false, true]) {
    for (const regular of [true, false]) {
      it.effect(`${querying ? "enabled" : "disabled"} queries retain HTTPS and date errors in ${regular ? "the regular profile" : "a Session"}`, () =>
        Effect.gen(function*() {
          const valid = new X509Certificate(validCertificate)
          assert.isAbove(Date.now(), Date.parse(valid.validFrom), "the system clock is within the fixture's validity")
          assert.isBelow(Date.now(), Date.parse(valid.validTo), "refresh the fixture before it expires")
          const site = yield* fixture()
          const connection = yield* launch(
            [
              `--host-resolver-rules=MAP clients2.google.com 127.0.0.1:${site.port}`
            ],
            undefined,
            // Real CA trust retains the date error that triggers a time query.
            { XDG_DATA_HOME: yield* trustDirectory() },
            // On-demand-only makes the date error the first query trigger.
            querying ? queryingSettings(true) : undefined
          )
          const before = Date.now()
          const page = yield* openPage(connection, regular, site.validUrl)
          yield* clocks(page, before)
          assert.strictEqual(site.timeRequests(), 0, "trusted HTTPS does not query time")
          yield* dateError(page, site.expiredUrl)
          assert.strictEqual(site.timeRequests(), querying ? 1 : 0, "date-error time requests")
          yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
          assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
          assert.include(site.validRequests, "/valid")
          assert.isEmpty(site.expiredRequests)
          assert.strictEqual(site.timeRequests(), querying ? 1 : 0, "shutdown time requests")
          yield* Effect.logInfo(
            JSON.stringify({
              querying,
              regular,
              dateErrorRequests: site.timeRequests(),
              timeRequestMillis: site.timeRequestMillis
            })
          )
        }))
    }

    it.effect(`${querying ? "enabled" : "disabled"} startup queries with native clocks in local pages`, () =>
      Effect.gen(function*() {
        const site = yield* fixture()
        const connection = yield* launch(
          [`--host-resolver-rules=MAP clients2.google.com 127.0.0.1:${site.port}`],
          undefined,
          {},
          querying ? queryingSettings() : undefined
        )
        // On 2026-10-07, startup reached the fixture at 115 ms in Xrio Browser
        // and 76 ms in same-version Chrome. Each phase retains a fifteen-second
        // window to cover startup and check ordinary local-page behavior.
        // The failed reply doubles the default one-hour backoff to two hours;
        // this finite control covers startup, not that later retry.
        // https://chromium.googlesource.com/chromium/src/+/refs/tags/156.0.8078.80/components/network_time/network_time_tracker.cc#578
        yield* Effect.sleep("15 seconds")
        assert.strictEqual(site.timeRequests(), querying ? 1 : 0, "idle time requests")
        for (const regular of [true, false]) {
          const before = Date.now()
          const page = yield* openPage(connection, regular, `${site.httpUrl}/${regular ? "regular" : "session"}`)
          yield* clocks(page, before)
        }
        yield* Effect.sleep("15 seconds")
        assert.strictEqual(site.timeRequests(), querying ? 1 : 0, "local-page time requests")
        yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
        assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
        assert.strictEqual(site.timeRequests(), querying ? 1 : 0, "shutdown time requests")
        yield* Effect.logInfo(
          JSON.stringify({ querying, startupRequests: site.timeRequests(), timeRequestMillis: site.timeRequestMillis })
        )
      }))
  }

  it.effect("the valid certificate is rejected without the scoped CA", () =>
    Effect.gen(function*() {
      const site = yield* fixture()
      const connection = yield* launch(
        [
          `--host-resolver-rules=MAP clients2.google.com 127.0.0.1:${site.port}`
        ],
        undefined,
        { XDG_DATA_HOME: yield* trustDirectory(false) },
        queryingSettings(true)
      )
      const page = yield* openRegularPage(connection, `${site.httpUrl}/blank`)
      const navigation = yield* Page.navigate(page, site.validUrl, { until: "load", maxWait: "10 seconds" }).pipe(
        Effect.catchTag("NavigationError", (error) => Effect.succeed(error))
      )
      assert.instanceOf(navigation, Page.NavigationError)
      assert.strictEqual(navigation.reason, "net::ERR_CERT_AUTHORITY_INVALID")
      yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
      assert.isEmpty(site.validRequests)
      assert.strictEqual(site.timeRequests(), 0)
    }))
})
