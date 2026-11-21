// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { FetchRequest, HttpUrl } from "@xrio/contract"
import { Browser } from "@xrio/driver"
import { Context, Duration, Effect, Fiber, FileSystem, Layer, Metric, Schedule, Schema } from "effect"
import * as Engine from "../src/Engine.ts"
import * as Fetcher from "../src/Fetcher.ts"
import type { ProxySource } from "../src/SessionPool.ts"
import * as Telemetry from "../src/Telemetry.ts"
import { page } from "./BlockSite.ts"
import { browserWith } from "./Browsers.ts"
import { exportedAt, isolated, makeCollector } from "./Collector.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { makeFakeProxy, makeStalledSite, makeTextSite, makeTlsTextSite, unusedPort } from "./Servers.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

const paragraph = "The river runs from the mountains to the sea, past farms, towns and old stone bridges. "
  .repeat(6)
const article = page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`)
const html = (status: number, body: string, headers: Readonly<Record<string, string>> = {}) => ({
  status,
  type: "text/html",
  body,
  headers
})
const echo = { status: 200, body: "ip=93.184.216.34\n" }
const berlin = {
  city: { names: { en: "Berlin" } },
  country: { iso_code: "DE" },
  location: { latitude: 52.5244, longitude: 13.4105 }
}

/**
 * The Fetcher of an Engine on `browser`, the browser under test unless
 * given, with the IP echo endpoint `echoEndpoint`, through `proxySource` or
 * else Direct, whose Guard opens loopback, where local sites stand in for
 * the web, and which keeps its state in a new directory, until the scope
 * closes.
 */
const fetcherOf = (options: {
  readonly echoEndpoint: string
  readonly browser?: string
  readonly proxySource?: ProxySource
}) =>
  Effect.gen(function*() {
    const engine = yield* Layer.build(Engine.layer({
      browser: {
        executablePath: options.browser ?? executablePath ?? "",
        screen: { width: 1920, height: 1080 },
        environment: Browser.environmentFrom(process.env)
      },
      locationDatabase: yield* temporaryFile(maxMindDb([["93.184.216.0/24", berlin]])),
      stateDirectory: yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(),
      echoEndpoint: options.echoEndpoint,
      ...(options.proxySource === undefined ? {} : { proxySource: options.proxySource }),
      allow: ["127.0.0.1"],
      // No request in auto probes http, so that each loads in headless, as these tests read it.
      playbooks: { probeShare: 0 }
    }))
    return Context.get(engine, Fetcher.Fetcher)
  })

const request = (url: string, fields: Readonly<Record<string, unknown>> = {}) =>
  Schema.decodeUnknownEffect(FetchRequest)({ url, formats: ["markdown"], timeoutMs: 30_000, ...fields })

/** Waits, for up to ten seconds, until the gauge `metric` reads `value`. */
const reads = (metric: Metric.Gauge<number>, value: number) =>
  Metric.value(metric).pipe(
    Effect.repeat({ until: (state) => state.value === value, schedule: Schedule.spaced("20 millis") }),
    Effect.timeout(Duration.seconds(10)),
    Effect.orDie
  )

// Every local site is one Site: its host, an IP address.
const localSite = "127.0.0.1"

/** The attempts at the local site in `mode` that ended with `verdict`. */
const attempts = (mode: string, verdict: string) =>
  Metric.value(Metric.withAttributes(Telemetry.attempts, { site: localSite, mode, verdict })).pipe(
    Effect.map((state) => state.count)
  )

/** The Fetches of the local site timed with `outcome`. */
const timed = (outcome: string) =>
  Metric.value(Metric.withAttributes(Telemetry.fetchDuration, { site: localSite, outcome })).pipe(
    Effect.map((state) => state.count)
  )

describe.skipIf(executablePath === undefined)("Telemetry of the Engine", () => {
  it.live("records each attempt by Site, Mode and Verdict, each Fetch's time, and the pool's browsers and Sessions", () =>
    Effect.gen(function*() {
      const site = yield* makeTextSite({
        "/trace": echo,
        "/article": html(200, article),
        "/refused": html(403, page("<h1>Access denied</h1><p>You may not see this page.</p>"))
      })
      const fetcher = yield* fetcherOf({ echoEndpoint: `${site.origin}/trace` })
      yield* fetcher.fetch(yield* request(`${site.origin}/article`))
      yield* fetcher.fetch(yield* request(`${site.origin}/article`, { mode: "http" }))
      // In http Mode, since a refusal in a browser Mode waits to see whether it replaces itself.
      const refused = yield* Effect.flip(fetcher.fetch(yield* request(`${site.origin}/refused`, { mode: "http" })))
      assert.strictEqual(refused._tag, "Blocked")

      // Each attempt the Retry Rules make is counted: the refusal's four, each in a new Session.
      assert.deepStrictEqual(
        [yield* attempts("headless", "ok"), yield* attempts("http", "ok"), yield* attempts("http", "blocked")],
        [1, 1, 4]
      )
      assert.deepStrictEqual([yield* timed("fetched"), yield* timed("Blocked")], [2, 1])
      assert.strictEqual((yield* Metric.value(Telemetry.browsers)).value, 1)
      yield* reads(Telemetry.sessions, 0)

      // A Session is open while its page loads, and no longer once its Fetch ends.
      const stalled = yield* makeStalledSite("Loading")
      const loading = yield* fetcher.fetch(yield* request(stalled.origin)).pipe(Effect.forkChild)
      yield* reads(Telemetry.sessions, 1)
      yield* Fiber.interrupt(loading)
      yield* reads(Telemetry.sessions, 0)
    }).pipe(Effect.scoped, isolated, Effect.provide(NodeServices.layer)))

  it.live(
    "sends a Fetch's spans, metrics and logs to the collector, without its page, cookies, query or proxy credentials",
    () =>
      Effect.gen(function*() {
        const collector = yield* makeCollector
        const echoSite = yield* makeTlsTextSite({ "/trace": echo })
        const secretPath = "/article?token=QUERYSECRET4821"
        // Its image is at a host the proxy refuses on its own, which the Relay counts as the proxy's error.
        const httpsSite = yield* makeTlsTextSite({
          [secretPath]: html(
            200,
            page(
              `<article><h1>PAGECONTENT7713</h1><p>${paragraph}</p><img src="https://127.0.0.1:${unusedPort}/a.png"></article>`
            ),
            { "set-cookie": "session=COOKIESECRET9917; Path=/" }
          )
        })
        // The first exit fails the page after its Exit IP check, so that the
        // Fetch logs a warning as it loads the page again in a new Session.
        const proxy = yield* makeFakeProxy({
          tunnels: {
            [`127.0.0.1:${echoSite.port}`]: echoSite.port,
            [`127.0.0.1:${httpsSite.port}`]: httpsSite.port
          },
          refusal: 403,
          failingExits: ["breaking"]
        })
        const requestId = "telemetry-request-1"
        yield* Effect.gen(function*() {
          const fetcher = yield* fetcherOf({
            browser: yield* browserWith(executablePath ?? "", [
              `--ignore-certificate-errors-spki-list=${echoSite.pin},${httpsSite.pin}`
            ]),
            echoEndpoint: `${echoSite.origin}/trace`,
            proxySource: { url: `http://uname7319-session-abc123:pw5521secret@127.0.0.1:${proxy.port}` }
          })
          const fetched = yield* fetcher.fetch(yield* request(`${httpsSite.origin}${secretPath}`), { requestId })
          assert.include(fetched.data.markdown, "PAGECONTENT7713")
        }).pipe(
          Effect.scoped,
          Effect.provide(Telemetry.layer(Schema.decodeUnknownSync(HttpUrl)(collector.endpoint)))
        )

        const exported = (path: string) => exportedAt(collector.received, path)
        const traces = exported("/v1/traces")
        assert.include(traces, "\"name\":\"Fetcher.fetch\"")
        assert.include(traces, `{"key":"fetch.requestId","value":{"stringValue":"${requestId}"}}`)
        const metrics = exported("/v1/metrics")
        for (
          const name of [
            "xrio.attempts",
            "xrio.fetch.duration",
            "xrio.pool.browsers",
            "xrio.pool.sessions",
            "xrio.proxy.errors"
          ]
        ) {
          assert.include(metrics, `"name":"${name}"`)
        }
        assert.include(metrics, `{"key":"reason","value":{"stringValue":"refused"}}`)
        const logs = exported("/v1/logs")
        assert.include(logs, "The attempt's page was not ok, so the Retry Rules try again")
        assert.include(logs, `{"key":"requestId","value":{"stringValue":"${requestId}"}}`)

        // Everything sent, searched for what must never leave the machine.
        const everything = collector.received.map((sent) => sent.body).join("\n")
        for (
          const secret of [
            "QUERYSECRET4821",
            "?token",
            "COOKIESECRET9917",
            "PAGECONTENT7713",
            "uname7319",
            "pw5521secret"
          ]
        ) {
          assert.notInclude(everything, secret)
        }
        assert.notInclude(everything, paragraph.trim())
      }).pipe(Effect.scoped, isolated, Effect.provide(NodeServices.layer))
  )

  it.live("sends nothing of a refused page or its Screenshot to the collector, which its Blocked error alone carries", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector
      const site = yield* makeTextSite({
        "/trace": echo,
        "/refused": html(403, page("<h1>Access denied</h1><p>You may not see this page.</p>"))
      })
      const refused = yield* Effect.gen(function*() {
        const fetcher = yield* fetcherOf({ echoEndpoint: `${site.origin}/trace` })
        // One attempt, which the Retry Rules do not act on.
        const asked = { screenshot: {}, blockedPage: true, retryRules: { blocked: [] } }
        return yield* Effect.flip(fetcher.fetch(yield* request(`${site.origin}/refused`, asked)))
      }).pipe(Effect.scoped, Effect.provide(Telemetry.layer(Schema.decodeUnknownSync(HttpUrl)(collector.endpoint))))
      const refusedPage = refused._tag === "Blocked" ? refused.page : undefined
      assert.include(refusedPage?.markdown ?? "", "You may not see this page")
      const data = refusedPage?.screenshot?.data ?? ""
      assert.isAbove(data.length, 1_000)
      const traces = exportedAt(collector.received, "/v1/traces")
      assert.include(traces, "\"stringValue\":\"Blocked\"")
      // Any stretch of the image's base64 would be the image, or part of it.
      const everything = collector.received.map((sent) => sent.body).join("\n")
      assert.notInclude(everything, data.slice(100, 164))
      assert.notInclude(everything, "You may not see this page")
    }).pipe(Effect.scoped, isolated, Effect.provide(NodeServices.layer)))
})
