// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Blocked, HttpUrl } from "@xrio/contract"
import { ConfigProvider, Effect, Exit, Fiber, Layer, Metric, Schema, Scope } from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import * as Site from "../src/Site.ts"
import * as Telemetry from "../src/Telemetry.ts"
import { exportedAt, isolated, makeCollector } from "./Collector.ts"
import { stepWallClockBack } from "./WallClock.ts"

const url = Schema.decodeUnknownSync(HttpUrl)("https://shop.example.com/rivers")
const site = Site.of(url)

/** A Fetch's result, from the cache or not, as `Telemetry.timeFetch` reads it. */
const response = (cached: boolean) => ({ meta: { cached } })

/** How many Fetches of `url`'s Site with `outcome` were timed, and their milliseconds in all. */
const timed = (outcome: string) =>
  Metric.value(Metric.withAttributes(Telemetry.fetchDuration, { site, outcome })).pipe(
    Effect.map((state) => ({ count: state.count, sum: state.sum }))
  )

describe("Telemetry's metrics", () => {
  it.effect("counts each attempt by its Site, Mode and Verdict", () =>
    Effect.gen(function*() {
      yield* Telemetry.recordAttempt({ site, mode: "headless", verdict: "ok" })
      yield* Telemetry.recordAttempt({ site, mode: "headless", verdict: "ok" })
      yield* Telemetry.recordAttempt({ site, mode: "headless", verdict: "blocked" })
      yield* Telemetry.recordAttempt({ site, mode: "http", verdict: "ok" })
      const count = (mode: string, verdict: string) =>
        Metric.value(Metric.withAttributes(Telemetry.attempts, { site, mode, verdict })).pipe(
          Effect.map((state) => state.count)
        )
      assert.deepStrictEqual(
        [yield* count("headless", "ok"), yield* count("headless", "blocked"), yield* count("http", "ok")],
        [2, 1, 1]
      )
    }).pipe(isolated))

  it.effect("times a Fetch by its Site, as fetched, cached or its error's type", () =>
    Effect.gen(function*() {
      const run = <A, E extends { readonly _tag: string }>(
        fetch: Effect.Effect<A & ReturnType<typeof response>, E>,
        ms: number
      ) =>
        Effect.gen(function*() {
          const fiber = yield* fetch.pipe(Effect.delay(`${ms} millis`), Telemetry.timeFetch(url), Effect.forkChild)
          yield* TestClock.adjust(`${ms} millis`)
          return yield* Fiber.await(fiber)
        })
      yield* run(Effect.succeed(response(false)), 1_500)
      yield* run(Effect.succeed(response(true)), 20)
      yield* run(Effect.fail(new Blocked({ message: "refused", verdict: "blocked", status: 403, attempts: 1 })), 3_000)
      assert.deepStrictEqual(yield* timed("fetched"), { count: 1, sum: 1_500 })
      assert.deepStrictEqual(yield* timed("cached"), { count: 1, sum: 20 })
      assert.deepStrictEqual(yield* timed("Blocked"), { count: 1, sum: 3_000 })
    }).pipe(isolated))

  it.effect("times a Fetch on the monotonic clock, so that a step of the wall clock during it leaves its time", () =>
    Effect.gen(function*() {
      const fetch = Effect.gen(function*() {
        yield* TestClock.adjust("400 millis")
        yield* stepWallClockBack
        return response(false)
      })
      yield* fetch.pipe(Telemetry.timeFetch(url))
      assert.deepStrictEqual(yield* timed("fetched"), { count: 1, sum: 400 })
    }).pipe(isolated))

  it.effect("does not time a Fetch that is interrupted or dies, which has no outcome", () =>
    Effect.gen(function*() {
      const fiber = yield* Effect.never.pipe(
        Effect.as(response(false)),
        Telemetry.timeFetch(url),
        Effect.forkChild
      )
      yield* TestClock.adjust("1 second")
      yield* Fiber.interrupt(fiber)
      yield* Effect.exit(Effect.die("broken").pipe(Effect.as(response(false)), Telemetry.timeFetch(url)))
      // A metric is in the registry once it is first recorded.
      assert.notInclude((yield* Metric.snapshot).map((metric) => metric.id), "xrio.fetch.duration")
    }).pipe(isolated))

  it.effect("counts the browsers and Sessions of the pool up and down", () =>
    Effect.gen(function*() {
      yield* Telemetry.countBrowsers(1)
      yield* Telemetry.countBrowsers(1)
      yield* Telemetry.countBrowsers(-1)
      yield* Telemetry.countSessions(1)
      assert.strictEqual((yield* Metric.value(Telemetry.browsers)).value, 1)
      assert.strictEqual((yield* Metric.value(Telemetry.sessions)).value, 1)
    }).pipe(isolated))
})

/** A `fetch` that records each URL it is asked for, and answers with success without connecting anywhere. */
const recordingFetch = (sent: Array<string>): typeof globalThis.fetch => (input) => {
  sent.push(input instanceof Request ? input.url : String(input))
  return Promise.resolve(new Response("{}", { status: 200 }))
}

/** A trace, a warning and a metric, as the Engine makes them. */
const somethingToExport = Effect.gen(function*() {
  yield* Effect.logWarning("Something to report").pipe(Effect.withSpan("Telemetry.test"))
  yield* Telemetry.recordAttempt({ site, mode: "headless", verdict: "ok" })
})

/** Runs `effect` inside `layer`, then closes the layer, which sends what is left. */
const inside = <E, R>(layer: Layer.Layer<never, E, R>, effect: Effect.Effect<void>) =>
  Effect.gen(function*() {
    const scope = yield* Scope.make()
    const context = yield* Layer.buildWithScope(layer, scope)
    yield* effect.pipe(Effect.provide(context))
    yield* Scope.close(scope, Exit.void)
  })

describe("Telemetry's export", () => {
  it.live("sends nothing anywhere without a collector", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const send = (collector: HttpUrl | undefined) =>
        inside(Telemetry.layer(collector), somethingToExport).pipe(
          Effect.provideService(FetchHttpClient.Fetch, recordingFetch(sent))
        )
      yield* send(undefined)
      assert.deepStrictEqual(sent, [])
      // The same with a collector, which the stand-in for `fetch` sees.
      yield* send(Schema.decodeUnknownSync(HttpUrl)("http://collector.test:4318"))
      assert.includeMembers(sent, ["http://collector.test:4318/v1/traces", "http://collector.test:4318/v1/logs"])
    }).pipe(isolated))

  it.live("sends traces, metrics and logs to the collector's OTLP/HTTP receiver", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector
      const endpoint = Schema.decodeUnknownSync(HttpUrl)(collector.endpoint)
      yield* inside(Telemetry.layer(endpoint), somethingToExport)
      assert.sameMembers([...new Set(collector.received.map((sent) => sent.path))], [
        "/v1/traces",
        "/v1/metrics",
        "/v1/logs"
      ])
      const exported = (path: string) => exportedAt(collector.received, path)
      assert.include(exported("/v1/traces"), "\"name\":\"Telemetry.test\"")
      assert.include(exported("/v1/metrics"), "\"name\":\"xrio.attempts\"")
      assert.include(exported("/v1/logs"), "Something to report")
      assert.include(exported("/v1/traces"), "\"stringValue\":\"xrio\"")
    }).pipe(Effect.scoped, isolated))

  it.live("adds nothing from OpenTelemetry's own variables to what it sends, and is not stopped by them", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector
      const endpoint = Schema.decodeUnknownSync(HttpUrl)(collector.endpoint)
      const environment = (env: Record<string, string>) =>
        inside(Telemetry.layer(endpoint), somethingToExport).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))
        )
      yield* environment({
        OTEL_RESOURCE_ATTRIBUTES: "foreign.secret=OTELSECRET4821",
        OTEL_SERVICE_VERSION: "9.9.9-foreign"
      })
      // A value OpenTelemetry's reader cannot decode.
      yield* environment({ OTEL_RESOURCE_ATTRIBUTES: "foreign.value=%ZZ" })
      const everything = collector.received.map((sent) => sent.body).join("\n")
      assert.notInclude(everything, "OTELSECRET4821")
      assert.notInclude(everything, "9.9.9-foreign")
      assert.strictEqual(collector.received.filter((sent) => sent.path === "/v1/traces").length, 2)
    }).pipe(Effect.scoped, isolated))

  it.live("names each Layer to the collector as an instance of its own, so that two processes' counts add up", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector
      const endpoint = Schema.decodeUnknownSync(HttpUrl)(collector.endpoint)
      yield* inside(Telemetry.layer(endpoint), somethingToExport)
      yield* inside(Telemetry.layer(endpoint), somethingToExport)
      const instances = new Set(
        collector.received.flatMap((
          sent
        ) => [...sent.body.matchAll(/"service\.instance\.id","value":\{"stringValue":"([^"]+)"/g)])
          .map((match) => match[1])
      )
      assert.strictEqual(instances.size, 2)
    }).pipe(Effect.scoped, isolated))
})
