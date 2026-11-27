// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Blocked, HttpUrl, type ResolvedMode, type Verdict } from "@xrio/contract"
import {
  ConfigProvider,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Metric,
  Redacted,
  References,
  Result,
  Schema,
  Scope
} from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import * as Site from "../src/Site.ts"
import * as Telemetry from "../src/Telemetry.ts"
import {
  exportedAt,
  exportedBySite,
  isolated,
  makeCollector,
  oneEach,
  pathsReceived,
  seriesBySite
} from "./Collector.ts"
import { stepWallClockBack } from "./WallClock.ts"

const url = Schema.decodeUnknownSync(HttpUrl)("https://shop.example.com/rivers")
const site = Site.of(url)

/** A Fetch's result, from the cache or not, as `Telemetry.timeFetch` reads it. */
const response = (cached: boolean) => ({ meta: { cached } })

/** How many Fetches of `url`'s Site with `outcome` were timed, and their milliseconds in all. */
const timed = (outcome: string) => Telemetry.fetchesTimed({ site, outcome })

describe("Telemetry's metrics", () => {
  it.effect("counts each attempt by its Site, Mode and Verdict", () =>
    Effect.gen(function*() {
      yield* Telemetry.recordAttempt({ site, mode: "headless", verdict: "ok" })
      yield* Telemetry.recordAttempt({ site, mode: "headless", verdict: "ok" })
      yield* Telemetry.recordAttempt({ site, mode: "headless", verdict: "blocked" })
      yield* Telemetry.recordAttempt({ site, mode: "http", verdict: "ok" })
      const count = (mode: ResolvedMode, verdict: Verdict) => Telemetry.attemptsCounted({ site, mode, verdict })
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

  it.effect("reads its own metric, not another of the same name", () =>
    Effect.gen(function*() {
      // A gauge of the same name, with another description, as another library could register.
      yield* Metric.update(Metric.gauge("xrio.pool.browsers", { description: "Another library's browsers" }), 99)
      // And a counter of the same name and description, another type.
      yield* Metric.update(
        Metric.counter("xrio.pool.browsers", { description: "The browsers the Session Pool runs" }),
        99
      )
      yield* Telemetry.countBrowsers(1)
      assert.strictEqual(yield* Telemetry.browsersRunning, 1)
    }).pipe(isolated))

  it.effect("counts the browsers and Sessions of the pool up and down", () =>
    Effect.gen(function*() {
      yield* Telemetry.countBrowsers(1)
      yield* Telemetry.countBrowsers(1)
      yield* Telemetry.countBrowsers(-1)
      yield* Telemetry.countSessions(1)
      assert.strictEqual(yield* Telemetry.browsersRunning, 1)
      assert.strictEqual(yield* Telemetry.sessionsOpen, 1)
    }).pipe(isolated))
})

/** The URLs of `count` pages, each at a Site of its own. */
const pagesOfSites = (count: number) =>
  Array.from({ length: count }, (_, n) => Schema.decodeUnknownSync(HttpUrl)(`https://www.site${n}.example/page`))

/** An attempt and a timed Fetch at each of `pages`, as a Fetch of each makes. */
const fetchEach = (pages: ReadonlyArray<HttpUrl>) =>
  Effect.forEach(pages, (page) =>
    Effect.andThen(
      Telemetry.recordAttempt({ site: Site.of(page), mode: "headless", verdict: "ok" }),
      Effect.succeed(response(false)).pipe(Telemetry.timeFetch(page))
    ), { discard: true })

/** How many series the registry holds of each metric, by `site`, and of all metrics. */
const sitesHeld = Effect.gen(function*() {
  return {
    attempts: yield* seriesBySite("xrio.attempts"),
    durations: yield* seriesBySite("xrio.fetch.duration"),
    series: (yield* Metric.snapshot).length
  }
})

/** The Telemetry Layer, with the bound `metricSites` and any `collector`. */
const bounded = (metricSites: number, collector?: Telemetry.CollectorUrl) =>
  Telemetry.layer({ collector, metricSites: Telemetry.MetricSites.make(metricSites) })

/** The attempts in headless Mode with Verdict `ok` the metrics hold for `named`, a Site or `otherSites`. */
const okAttemptsAt = (named: string) => Telemetry.attemptsCounted({ site: named, mode: "headless", verdict: "ok" })

describe("Telemetry's bound on Sites", () => {
  it.effect("names the first Sites up to the bound, and records every Site past it as one", () =>
    Effect.gen(function*() {
      const pages = pagesOfSites(12)
      yield* fetchEach(pages)
      // Again, in the other order: a Site named keeps its name, and one past the bound gets none.
      yield* fetchEach(pages.toReversed())
      const named = oneEach([...pages.slice(0, 3).map(Site.of), Telemetry.otherSites])
      const held = yield* sitesHeld
      // Each of the four keeps one series in each metric, and there are no others.
      assert.deepStrictEqual(held.attempts, named)
      assert.deepStrictEqual(held.durations, named)
      assert.strictEqual(held.series, 8)
      assert.deepStrictEqual([yield* okAttemptsAt(Site.of(pages[0]!)), yield* okAttemptsAt(Telemetry.otherSites)], [
        2,
        18
      ])
    }).pipe(Effect.provide(bounded(3)), isolated))

  it.effect("names no Site with a bound of 0", () =>
    Effect.gen(function*() {
      yield* fetchEach(pagesOfSites(5))
      const held = yield* sitesHeld
      assert.deepStrictEqual([held.attempts, held.durations], [
        oneEach([Telemetry.otherSites]),
        oneEach([Telemetry.otherSites])
      ])
    }).pipe(Effect.provide(bounded(0)), isolated))

  it.effect("names no Site, under a bound of 0, that was recorded outside the Layer before it", () =>
    Effect.gen(function*() {
      const [page] = pagesOfSites(1)
      // Recorded in the registry the code outside the Layer shares, which names the Site.
      yield* fetchEach([page!])
      const held = yield* fetchEach([page!]).pipe(Effect.andThen(sitesHeld), Effect.provide(bounded(0)))
      assert.deepStrictEqual(held.attempts, oneEach([Telemetry.otherSites]))
      assert.strictEqual(yield* okAttemptsAt(Site.of(page!)), 1)
    }).pipe(isolated))

  it.effect("names 100 Sites without a bound given, with the Layer or without it", () =>
    Effect.gen(function*() {
      const pages = pagesOfSites(150)
      for (const provided of [Effect.provide(Telemetry.layer()), <A, E, R>(effect: Effect.Effect<A, E, R>) => effect]) {
        const held = yield* fetchEach(pages).pipe(Effect.andThen(sitesHeld), provided, isolated)
        assert.strictEqual(Object.keys(held.attempts).length, Telemetry.defaultMetricSites + 1)
        assert.strictEqual(held.attempts[Telemetry.otherSites], 1)
      }
    }))

  it.live("keeps one series past the bound, and sends none of the attributes its caller's context gives, or an attempt's other fields", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const endpoint = Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      // Each Fetch in a context of its own that gives every metric a host, as a caller may for each request;
      // every metric is recorded there, the proxy's errors and the pool's gauges among them.
      const fetchedWithHosts = Effect.forEach(pagesOfSites(3), (page, n) => {
        // An attempt that holds a field beside its Site, Mode and Verdict, as one built elsewhere may.
        const attempt = { site: Site.of(page), mode: "http", verdict: "ok", host: `field${n}` } as const
        return Effect.all([
          fetchEach([page]),
          Telemetry.recordAttempt(attempt),
          Telemetry.recordProxyError("refused"),
          Telemetry.countBrowsers(1),
          Telemetry.countSessions(1)
        ]).pipe(Effect.provideService(Metric.CurrentMetricAttributes, { host: `host${n}.example` }))
      }, { discard: true })
      yield* inside(
        bounded(0, endpoint),
        Effect.gen(function*() {
          yield* fetchedWithHosts
          const held = yield* sitesHeld
          // Past the bound, one series of attempts for each Mode and one of times; one of each other metric.
          assert.deepStrictEqual(held.attempts, { [Telemetry.otherSites]: 2 })
          assert.deepStrictEqual(held.durations, oneEach([Telemetry.otherSites]))
          assert.strictEqual(held.series, 6)
        })
      )
      assert.deepStrictEqual(exportedBySite(collector.received, "xrio.attempts"), {
        [Telemetry.otherSites]: { series: 2, total: 6 }
      })
      assert.deepStrictEqual(exportedBySite(collector.received, "xrio.fetch.duration"), {
        [Telemetry.otherSites]: { series: 1, total: 3 }
      })
      const metrics = exportedAt(collector.received, "/v1/metrics")
      assert.notInclude(metrics, "\"key\":\"host\"")
      assert.notInclude(metrics, "field0")
    }).pipe(Effect.scoped, isolated))

  it.effect("times as other, in one series, a Fetch whose error type neither the contract nor the Engine names", () =>
    Effect.gen(function*() {
      const [page] = pagesOfSites(1)
      // Error types made for each Site, as a caller of the timing could make them.
      for (let n = 0; n < 8; n++) {
        yield* Effect.exit(Effect.fail({ _tag: `Refused-site${n}.example` }).pipe(Telemetry.timeFetch(page!)))
      }
      yield* Effect.exit(
        Effect.fail(new Blocked({ message: "refused", verdict: "blocked", status: 403, attempts: 1 })).pipe(
          Telemetry.timeFetch(page!)
        )
      )
      const outcomes = (yield* Metric.snapshot)
        .filter((metric) => metric.id === "xrio.fetch.duration")
        .map((metric) => metric.attributes?.["outcome"])
      assert.sameMembers(outcomes, ["other", "Blocked"])
      // A Batch's page held past its time, the Engine's own error, keeps its name.
      yield* Effect.exit(Effect.fail({ _tag: "SiteHeld" }).pipe(Telemetry.timeFetch(page!)))
      assert.strictEqual((yield* Telemetry.fetchesTimed({ site: Telemetry.otherSites, outcome: "SiteHeld" })).count, 1)
    }).pipe(Effect.provide(bounded(0)), isolated))

  it.live("adds no series, and sends no Site or attribute, when its metrics are read, by Site or in any context", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const endpoint = Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      const pages = pagesOfSites(8)
      yield* inside(
        bounded(0, endpoint),
        Effect.gen(function*() {
          yield* fetchEach(pages)
          // Read by each Site's own name, which the bound names none of.
          for (const page of pages) {
            assert.strictEqual(
              yield* Telemetry.attemptsCounted({ site: Site.of(page), mode: "headless", verdict: "ok" }),
              0
            )
            assert.strictEqual((yield* Telemetry.fetchesTimed({ site: Site.of(page), outcome: "fetched" })).count, 0)
          }
          assert.strictEqual(yield* okAttemptsAt(Telemetry.otherSites), 8)
          // Every metric read in contexts that give every metric a host of their own, as a caller's may.
          yield* Effect.forEach(pages, (page, n) =>
            Effect.all([
              Telemetry.browsersRunning,
              Telemetry.sessionsOpen,
              Telemetry.proxyErrorsCounted("refused"),
              Telemetry.attemptsCounted({ site: Site.of(page), mode: "headless", verdict: "ok" }),
              Telemetry.fetchesTimed({ site: Site.of(page), outcome: "fetched" })
            ]).pipe(Effect.provideService(Metric.CurrentMetricAttributes, { host: `host${n}.example` })), {
            discard: true
          })
          // A lookup with a field beside the ones a reader takes finds its series all the same.
          const attempt = { site: Telemetry.otherSites, mode: "headless", verdict: "ok", host: "field" } as const
          assert.strictEqual(yield* Telemetry.attemptsCounted(attempt), 8)
          const timedAt = { site: Telemetry.otherSites, outcome: "fetched", host: "field" } as const
          assert.strictEqual((yield* Telemetry.fetchesTimed(timedAt)).count, 8)
          const held = yield* sitesHeld
          assert.deepStrictEqual([held.attempts, held.durations], [
            oneEach([Telemetry.otherSites]),
            oneEach([Telemetry.otherSites])
          ])
          assert.strictEqual(held.series, 2)
        })
      )
      // The collector got the one series past the bound of each per-Site metric, and nothing of the reads.
      const sent = { [Telemetry.otherSites]: { series: 1, total: 8 } }
      assert.deepStrictEqual(exportedBySite(collector.received, "xrio.attempts"), sent)
      assert.deepStrictEqual(exportedBySite(collector.received, "xrio.fetch.duration"), sent)
      const metrics = exportedAt(collector.received, "/v1/metrics")
      for (const page of pages) assert.notInclude(metrics, Site.of(page))
      assert.notInclude(metrics, "host0.example")
    }).pipe(Effect.scoped, isolated))

  it.live("sends the collector the bound's Sites and the one series past them, however many Sites were fetched", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const endpoint = Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      const pages = pagesOfSites(40)
      yield* inside(bounded(5, endpoint), fetchEach(pages))
      // One series each, for the first five Sites one Fetch each, and for the 35 others one with all of theirs.
      const sent = Object.fromEntries([
        ...pages.slice(0, 5).map((page) => [Site.of(page), { series: 1, total: 1 }]),
        [Telemetry.otherSites, { series: 1, total: 35 }]
      ])
      assert.deepStrictEqual(exportedBySite(collector.received, "xrio.attempts"), sent)
      assert.deepStrictEqual(exportedBySite(collector.received, "xrio.fetch.duration"), sent)
    }).pipe(Effect.scoped, isolated))
})

/** A record whose one header throws, with a secret in its error, when it is read. */
const throwingRecord: object = Object.defineProperty({}, "Authorization", {
  enumerable: true,
  get: () => {
    throw new Error("COLLECTORSECRET7319")
  }
})

/** A Proxy over a record whose prototype, read, throws an error that holds a secret. */
const throwingProxy: object = new Proxy({}, {
  getPrototypeOf: () => {
    throw new Error("COLLECTORSECRET7319")
  }
})

/** A record with `Authorization`, and a header beside it that is not enumerable. */
const withHiddenHeader = () =>
  Object.defineProperty({ Authorization: "Bearer x" }, "X-Hidden", { value: "COLLECTORSECRET7319", enumerable: false })

/**
 * A record whose `Authorization` is not enumerable, beside a getter that
 * deletes itself, so that its entries, read, and its keys, read after them,
 * are as many and name different headers.
 */
const withVanishingGetter = () => {
  const headers = {}
  Object.defineProperty(headers, "Authorization", { value: "Bearer COLLECTORSECRET7319", configurable: true })
  Object.defineProperty(headers, "X-Team", {
    enumerable: true,
    configurable: true,
    get(this: Record<string, unknown>) {
      delete this["X-Team"]
      return "blue"
    }
  })
  return headers
}

/** A Proxy whose keys name a header it has no property for, so that a snapshot of its properties holds none. */
const keyOnly = () => new Proxy({}, { ownKeys: () => ["Authorization"], get: () => "Bearer COLLECTORSECRET7319" })

/** A record whose one header is a getter. */
const withGetter = () =>
  Object.defineProperty({}, "Authorization", { enumerable: true, get: () => "Bearer COLLECTORSECRET7319" })

/** A Proxy that is revoked, which throws whatever is asked of it. */
const revokedProxy = () => {
  const { proxy, revoke } = Proxy.revocable({}, {})
  revoke()
  return proxy
}

/** Options whose headers, read, throw an error that holds a secret. */
const throwingOptions: object = Object.defineProperty({}, "headers", {
  enumerable: true,
  get: () => {
    throw new Error("COLLECTORSECRET7319")
  }
})

/** `headers`, wiped, as a caller may have left them. */
const wiped = <A>(headers: Redacted.Redacted<A>) => {
  Redacted.wipeUnsafe(headers)
  return headers
}

/** `options` as a caller that never decoded them gives them, which the types would refuse. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const unchecked = (options: object) => options as unknown as Telemetry.TelemetryOptions

/** `value` as a record of headers, as a caller whose value the types would refuse gives it. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const asRecord = (value: unknown) => value as Readonly<Record<string, string>>

/** Every header name the refusal cases give, none of which a reason may hold. */
const headerNamesGiven = [
  "Upgrade",
  "User-Agent",
  "TE",
  "Proxy-Connection",
  "HTTP2-Settings",
  "Authorization",
  "X-Team",
  "Bad Name"
]

describe("Telemetry's options", () => {
  it.effect("refuses, as it is built, a collector, a bound or headers it cannot use, without naming them", () =>
    Effect.gen(function*() {
      const endpoint = Schema.decodeUnknownSync(Telemetry.CollectorUrl)("http://127.0.0.1:4318")
      for (
        const options of [
          { metricSites: Number.POSITIVE_INFINITY },
          { metricSites: 10_001 },
          { metricSites: 1.5 },
          { collector: endpoint, headers: Redacted.make({ Upgrade: "COLLECTORSECRET7319" }) },
          { collector: endpoint, headers: Redacted.make({ "User-Agent": "COLLECTORSECRET7319" }) },
          // Headers of a connection, which HTTP/2 refuses.
          { collector: endpoint, headers: Redacted.make({ TE: "COLLECTORSECRET7319" }) },
          { collector: endpoint, headers: Redacted.make({ "Proxy-Connection": "COLLECTORSECRET7319" }) },
          { collector: endpoint, headers: Redacted.make({ "HTTP2-Settings": "COLLECTORSECRET7319" }) },
          { collector: endpoint, headers: Redacted.make({ Authorization: "COLLECTORSECRET7319\n" }) },
          // A name that is no header's, beside a good one or alone, which a record of names would drop.
          { collector: endpoint, headers: Redacted.make({ "Authorization ": "Bearer COLLECTORSECRET7319" }) },
          {
            collector: endpoint,
            headers: Redacted.make({ "X-Team": "blue", "Bad Name": "COLLECTORSECRET7319" })
          },
          { collector: endpoint, headers: Redacted.make({ "": "COLLECTORSECRET7319" }) },
          // Two names that differ only in case, of which the exporter would send one.
          {
            collector: endpoint,
            headers: Redacted.make({ Authorization: "COLLECTORSECRET7319", authorization: "COLLECTORSECRET7319" })
          },
          // Headers not redacted, or no record of headers.
          { collector: endpoint, headers: { Authorization: "COLLECTORSECRET7319" } },
          { collector: endpoint, headers: Redacted.make(null) },
          // Objects whose entries are not their own keys, or are numbers, which would send no credentials.
          { collector: endpoint, headers: Redacted.make(new Map([["Authorization", "COLLECTORSECRET7319"]])) },
          { collector: endpoint, headers: Redacted.make(new Headers({ Authorization: "COLLECTORSECRET7319" })) },
          { collector: endpoint, headers: Redacted.make(["COLLECTORSECRET7319"]) },
          // Headers that can no longer be read, or whose reading throws an error that holds a secret.
          { collector: endpoint, headers: wiped(Redacted.make({ Authorization: "COLLECTORSECRET7319" })) },
          { collector: endpoint, headers: Redacted.make(throwingRecord) },
          // A record with a key that is not enumerable, or a symbol key, which a copy of its entries would drop.
          { collector: endpoint, headers: Redacted.make(withHiddenHeader()) },
          { collector: endpoint, headers: Redacted.make({ Authorization: "Bearer x", [Symbol("X-Team")]: "blue" }) },
          // A getter, whose reads may differ, and one that hides a header from one read but not another.
          { collector: endpoint, headers: Redacted.make(withGetter()) },
          { collector: endpoint, headers: Redacted.make(withVanishingGetter()) },
          // A Proxy whose keys name a header it has no property for.
          { collector: endpoint, headers: Redacted.make(keyOnly()) },
          // A Proxy whose trap throws an error that holds a secret, and one that is revoked.
          { collector: endpoint, headers: Redacted.make(throwingProxy) },
          { collector: endpoint, headers: Redacted.make(revokedProxy()) },
          // Options whose own reading throws.
          throwingOptions,
          { collector: "grpc://127.0.0.1:4317" },
          // A query or fragment, after which the exporters would put each signal's path.
          { collector: "https://collector.example.test/otlp?tenant=blue" },
          { collector: "https://collector.example.test/otlp#blue" },
          { collector: "http://user:COLLECTORSECRET7319@127.0.0.1:4318" }
        ]
      ) {
        const error = yield* Effect.flip(Layer.build(Telemetry.layer(unchecked(options)))).pipe(Effect.scoped)
        assert.strictEqual(error._tag, "InvalidTelemetryOptions")
        assert.notInclude(error.reason, "COLLECTORSECRET7319")
        for (const name of headerNamesGiven) assert.notInclude(error.reason, name)
      }
    }).pipe(isolated))

  it("makes headers only of names a header may have, in a plain record, and drops none it is given", () => {
    for (
      const headers of [
        { "Authorization ": "Bearer COLLECTORSECRET7319" },
        { "X-Team": "blue", "Bad Name": "x" },
        // A Map or a Headers, whose entries are not its own keys; an array, whose keys are numbers; a record
        // with a symbol key, a hidden one or a getter; a Proxy whose keys name a header it has no property for;
        // and a value that is not a string.
        new Map([["Authorization", "Bearer COLLECTORSECRET7319"]]),
        new Headers({ Authorization: "Bearer COLLECTORSECRET7319" }),
        ["Bearer COLLECTORSECRET7319"],
        { Authorization: "Bearer x", [Symbol("X-Team")]: "blue" },
        withHiddenHeader(),
        withGetter(),
        withVanishingGetter(),
        keyOnly(),
        { Authorization: 1 }
      ]
    ) {
      assert.throws(() => Telemetry.CollectorHeaders.make(asRecord(headers)))
      assert.isTrue(Result.isFailure(Schema.decodeUnknownResult(Telemetry.CollectorHeaders)(headers)))
    }
    // A record whose reading throws an error that holds a secret is refused as any other, without it.
    for (const headers of [throwingRecord, throwingProxy, revokedProxy()]) {
      const decoded = Schema.decodeUnknownResult(Telemetry.CollectorHeaders)(headers)
      assert.isTrue(Result.isFailure(decoded))
      assert.notInclude(String(Result.isFailure(decoded) ? decoded.failure : ""), "COLLECTORSECRET7319")
      const made = Result.try(() => Telemetry.CollectorHeaders.make(asRecord(headers)))
      assert.isTrue(Result.isFailure(made))
      assert.notInclude(String(Result.isFailure(made) ? made.failure : ""), "COLLECTORSECRET7319")
    }
    assert.deepStrictEqual(
      Object.keys(Telemetry.CollectorHeaders.make({ Authorization: "Bearer x", "X-Team": "blue" })),
      ["Authorization", "X-Team"]
    )
  })

  it.effect("builds from the options it checked, read once, even when they change after it is made", () =>
    Effect.gen(function*() {
      const options = { metricSites: Number.POSITIVE_INFINITY }
      const telemetry = Telemetry.layer(unchecked(options))
      options.metricSites = 0
      const held = yield* fetchEach(pagesOfSites(3)).pipe(Effect.andThen(sitesHeld), Effect.provide(telemetry))
      assert.deepStrictEqual(held.attempts, oneEach([Telemetry.otherSites]))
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
      const send = (collector: Telemetry.CollectorUrl | undefined) =>
        inside(Telemetry.layer({ collector }), somethingToExport).pipe(
          Effect.provideService(FetchHttpClient.Fetch, recordingFetch(sent))
        )
      yield* send(undefined)
      assert.deepStrictEqual(sent, [])
      // The same with a collector, which the stand-in for `fetch` sees.
      yield* send(Schema.decodeUnknownSync(Telemetry.CollectorUrl)("http://collector.test:4318"))
      assert.includeMembers(sent, ["http://collector.test:4318/v1/traces", "http://collector.test:4318/v1/logs"])
    }).pipe(isolated))

  it.live("sends traces, metrics and logs to the collector's OTLP/HTTP receiver", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const endpoint = Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      yield* inside(Telemetry.layer({ collector: endpoint }), somethingToExport)
      assert.sameMembers(pathsReceived(collector.received), [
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

  it.live("sends to the signals' paths under the collector's URL as the URL parser writes it", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      // `\` is `/` in an http URL, so this is the collector's `/otlp/`.
      const endpoint = Schema.decodeUnknownSync(Telemetry.CollectorUrl)(`${collector.endpoint}/otlp\\`)
      yield* inside(Telemetry.layer({ collector: endpoint }), somethingToExport)
      assert.sameMembers(pathsReceived(collector.received), [
        "/otlp/v1/traces",
        "/otlp/v1/metrics",
        "/otlp/v1/logs"
      ])
    }).pipe(Effect.scoped, isolated))

  it.live("adds nothing from OpenTelemetry's own variables to what it sends, and is not stopped by them", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const endpoint = Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      const environment = (env: Record<string, string>) =>
        inside(Telemetry.layer({ collector: endpoint }), somethingToExport).pipe(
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
      const collector = yield* makeCollector()
      const endpoint = Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      yield* inside(Telemetry.layer({ collector: endpoint }), somethingToExport)
      yield* inside(Telemetry.layer({ collector: endpoint }), somethingToExport)
      const instances = new Set(
        collector.received.flatMap((
          sent
        ) => [...sent.body.matchAll(/"service\.instance\.id","value":\{"stringValue":"([^"]+)"/g)])
          .map((match) => match[1])
      )
      assert.strictEqual(instances.size, 2)
    }).pipe(Effect.scoped, isolated))
})

const credentials = { name: "authorization", value: "Bearer COLLECTORSECRET7319" }
const credentialsGiven = { Authorization: credentials.value }

/** `values`, headers a collector asks for, checked and redacted, as the Layer takes them. */
const headers = (values: Readonly<Record<string, string>>) => Redacted.make(Telemetry.CollectorHeaders.make(values))

/** The warnings of unencrypted headers a Layer for `endpoint`, with `given` headers, logs as it is built and closed. */
const warningsFor = (endpoint: string, given: Readonly<Record<string, string>> = credentialsGiven) =>
  Effect.gen(function*() {
    const logged: Array<string> = []
    const capture = Logger.layer([Logger.map(Logger.formatJson, (line) => void logged.push(line))])
    yield* inside(
      Telemetry.layer({
        collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(endpoint),
        headers: headers(given)
      }),
      Effect.void
    ).pipe(Effect.provide(capture), Effect.provideService(FetchHttpClient.Fetch, recordingFetch([])))
    return logged.filter((line) => line.includes("unencrypted"))
  })

describe("Telemetry's credentials for a collector", () => {
  it.live("warns once, naming no header or value, when headers would go unencrypted to a collector off this machine", () =>
    Effect.gen(function*() {
      const warned = yield* warningsFor("http://collector.example.com:4318")
      assert.strictEqual(warned.length, 1)
      assert.include(warned[0], "collector.example.com:4318")
      assert.include(warned[0], "a proxy included, can read them")
      for (const secret of ["COLLECTORSECRET7319", "Authorization", "authorization"]) {
        assert.notInclude(warned[0], secret)
      }
      // Encrypted, on this machine, or with no headers to send: no warning.
      for (
        const quiet of [
          "https://collector.example.com:4318",
          "http://127.0.0.1:4318",
          "http://localhost:4318",
          "http://[::1]:4318",
          "http://localhost.:4318",
          "http://[::ffff:127.0.0.1]:4318"
        ]
      ) {
        assert.deepStrictEqual(yield* warningsFor(quiet), [], quiet)
      }
      assert.deepStrictEqual(yield* warningsFor("http://collector.example.com:4318", {}), [])
      // A mapped address off this machine warns too, so the match for mapped loopback is no wider.
      assert.strictEqual((yield* warningsFor("http://[::ffff:10.0.0.1]:4318")).length, 1)
    }).pipe(isolated))

  it.live("sends the headers it is given to a collector that refuses a request without them", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector({ requires: credentials })
      const endpoint = Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      yield* inside(Telemetry.layer({ collector: endpoint }), somethingToExport)
      assert.deepStrictEqual(collector.received, [])
      assert.isNotEmpty(collector.refused)
      yield* inside(
        Telemetry.layer({ collector: endpoint, headers: headers({ Authorization: credentials.value }) }),
        somethingToExport
      )
      assert.sameMembers(pathsReceived(collector.received), [
        "/v1/traces",
        "/v1/metrics",
        "/v1/logs"
      ])
    }).pipe(Effect.scoped, isolated))

  it.live("follows no redirect, so that its headers and what it sends reach only the collector named", () =>
    Effect.gen(function*() {
      const elsewhere = yield* makeCollector()
      const redirecting = yield* makeCollector({ redirectTo: elsewhere.endpoint })
      const endpoint = Schema.decodeUnknownSync(Telemetry.CollectorUrl)(redirecting.endpoint)
      yield* inside(
        Telemetry.layer({ collector: endpoint, headers: headers({ "X-Collector-Key": "COLLECTORSECRET7319" }) }),
        somethingToExport
      )
      assert.isNotEmpty(redirecting.refused)
      assert.strictEqual(redirecting.refused[0]?.headers["x-collector-key"], "COLLECTORSECRET7319")
      assert.deepStrictEqual(elsewhere.received, [])
    }).pipe(Effect.scoped, isolated))

  it.live("logs no header it sends when an export fails, whatever the header's name", () =>
    Effect.gen(function*() {
      const logged: Array<string> = []
      const capture = Logger.layer([Logger.map(Logger.formatJson, (line) => void logged.push(line))])
      const collector = yield* makeCollector({ requires: credentials })
      const endpoint = Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      yield* inside(
        Telemetry.layer({
          collector: endpoint,
          headers: headers({ Authorization: "Bearer WRONGSECRET5522", "X-Tenant-Token": "TENANTSECRET4410" })
        }),
        somethingToExport
      ).pipe(Effect.provide(capture), Effect.provideService(References.MinimumLogLevel, "Debug"))
      const everything = [...logged, ...collector.refused.map((sent) => sent.body)].join("\n")
      // The failures were logged, and the refused requests carried the headers.
      assert.include(everything, "Disabling exporter")
      assert.strictEqual(collector.refused[0]?.headers["x-tenant-token"], "TENANTSECRET4410")
      assert.notInclude(everything, "WRONGSECRET5522")
      assert.notInclude(everything, "TENANTSECRET4410")
    }).pipe(Effect.scoped, isolated))

  it.live("sends no header OpenTelemetry's own variable names", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const endpoint = Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      yield* inside(Telemetry.layer({ collector: endpoint }), somethingToExport).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { OTEL_EXPORTER_OTLP_HEADERS: "x-foreign=OTELSECRET1187" } })
        )
      )
      assert.isNotEmpty(collector.received)
      for (const sent of collector.received) assert.notProperty(sent.headers, "x-foreign")
    }).pipe(Effect.scoped, isolated))
})

/** An error whose message names what it was given, as one from the browser's protocol can. */
class StandInError extends Schema.TaggedError<StandInError>()("StandInError", { message: Schema.String }) {}

describe("Telemetry's export of URLs", () => {
  it.live("sends no URL's query, fragment, user name or password, whatever error, defect or log names it", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const endpoint = Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      const named = "https://reader:PASSWORDSECRET2207@shop.example.com/rivers?token=QUERYSECRET4821#FRAGMENTSECRET6630"
      yield* inside(
        Telemetry.layer({ collector: endpoint }),
        Effect.gen(function*() {
          yield* Effect.logWarning(`The page at ${named} went away`).pipe(Effect.annotateLogs({ page: named }))
          yield* Effect.exit(
            Effect.fail(new StandInError({ message: `Cannot navigate to ${named}.` })).pipe(
              Effect.withSpan("Telemetry.failed")
            )
          )
          yield* Effect.exit(Effect.die(new Error(`Lost ${named}`)).pipe(Effect.withSpan("Telemetry.died")))
        })
      )
      const traces = exportedAt(collector.received, "/v1/traces")
      const logs = exportedAt(collector.received, "/v1/logs")
      // Each field that held the URL was sent, and cleaned: the failed spans' statuses, their
      // exceptions' messages and stacks, and the log's body and annotation.
      const navigating = "Cannot navigate to https://shop.example.com/rivers"
      assert.include(traces, `"status":{"code":2,"message":"${navigating}"}`)
      assert.include(traces, `"status":{"code":2,"message":"Lost https://shop.example.com/rivers"}`)
      assert.include(traces, `{"key":"exception.message","value":{"stringValue":"${navigating}"}}`)
      assert.include(traces, `{"key":"exception.stacktrace","value":{"stringValue":"StandInError: ${navigating}`)
      assert.include(logs, `"body":{"stringValue":"The page at https://shop.example.com/rivers"}`)
      assert.include(logs, `{"key":"page","value":{"stringValue":"https://shop.example.com/rivers"}}`)
      const everything = collector.received.map((sent) => sent.body).join("\n")
      for (const secret of ["QUERYSECRET4821", "FRAGMENTSECRET6630", "PASSWORDSECRET2207", "reader:", "?token"]) {
        assert.notInclude(everything, secret)
      }
    }).pipe(Effect.scoped, isolated))
})
