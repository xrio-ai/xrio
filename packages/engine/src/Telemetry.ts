// SPDX-License-Identifier: AGPL-3.0-only
import { errorInfo, HttpUrl, type Meta, type ResolvedMode, type Verdict } from "@xrio/contract"
import { Cause, ConfigProvider, Duration, Effect, Exit, Layer, Metric, Option, Redacted, Result, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { Otlp } from "effect/observability"
import { randomUUID } from "node:crypto"
import * as ExportClient from "./ExportClient.ts"
import * as Site from "./Site.ts"
import * as Stopwatch from "./Stopwatch.ts"
import * as TelemetryExport from "./TelemetryExport.ts"

// The Engine's metrics. Recording or reading one is a step too small for a
// span of its own, so the functions here that do are not traced. None is
// exported: reading a metric by attributes no series has, or in a context
// that gives every metric attributes of its own, adds that series, outside
// the fixed set the bound keeps, and names what the attributes hold. So each
// is read through a function here that reads the registry's snapshot.

// Attempts to load a page, by `site`, `mode` and `verdict` (`recordAttempt`).
const attempts = Metric.counter("xrio.attempts", {
  description: "Attempts to load a page, by Site, Mode and Verdict",
  incremental: true
})

// How long Fetches take, in milliseconds, from their start to their result or
// error, by `site` and `outcome`: `fetched` for a page loaded live, `cached`
// for one the cache gave, and otherwise the error's type, one of the
// contract's or `SiteHeld`, or `other` for any other. Read through
// `fetchesTimed`, as `attempts` is through `attemptsCounted`.
const fetchDuration = Metric.timer("xrio.fetch.duration", {
  description: "How long Fetches take, by Site and outcome",
  // From a cached result to the longest time a Fetch may be given.
  boundaries: [10, 50, 100, 250, 500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000, 120_000, 300_000]
})

// The browsers the Session Pool runs (`countBrowsers`).
const browsers = Metric.gauge("xrio.pool.browsers", {
  description: "The browsers the Session Pool runs"
})

// The Sessions open in the Session Pool (`countSessions`).
const sessions = Metric.gauge("xrio.pool.sessions", {
  description: "The Sessions open in the Session Pool"
})

/**
 * How a Proxy Source failed a connection the Relay asked it for, counted
 * only when the failure can only be the source's own: it could not be
 * reached, as when its host's name does not resolve; it refused its
 * credentials; or it refused on its own, with an HTTP client error other
 * than 404 or one of SOCKS5's replies for its own rules and abilities,
 * closed the connection or answered what its protocol does not allow. An
 * answer that can report the site, such as an HTTP server error or a 404,
 * or SOCKS5's "host unreachable" or "general SOCKS server failure", and a
 * setup that takes too long, which can be the site's slowness, are not
 * counted.
 */
export const ProxyErrorReason = Schema.Literals(["unreachable", "credentials", "refused"])
export type ProxyErrorReason = typeof ProxyErrorReason.Type

// Connections a Proxy Source failed, by `reason` (`recordProxyError`).
const proxyErrors = Metric.counter("xrio.proxy.errors", {
  description: "Connections a Proxy Source failed, by reason",
  incremental: true
})

/**
 * How many Sites the metrics name, each with series of its own: from 0,
 * which names none, to 10,000, a ceiling so that no number given makes the
 * bound none at all; at it, `xrio.attempts` alone can hold 210,021 series.
 * Branded, so that a number reaches `layer` only once it is checked.
 */
export const MetricSites = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 })).pipe(
  Schema.brand("MetricSites")
)
export type MetricSites = typeof MetricSites.Type

/**
 * How many Sites the metrics name by default: enough for an Engine that
 * works on a set of Sites to see each one's own success rate and times, few
 * enough that its series stay a small, fixed number however many Sites it
 * fetches.
 */
export const defaultMetricSites = MetricSites.make(100)

/**
 * The `site` the metrics give every Site past {@link MetricSites}. A host
 * holds no space, so no Site can be named this.
 */
export const otherSites = "(other Sites)"

/** The Sites a metric registry names, and the bound it names them to. */
interface NamedSites {
  readonly bound: MetricSites
  readonly named: Set<Site.Site>
}

// Kept by registry, which holds their series for as long as it lives, so that
// the bound goes with the series it bounds, no context can give another, and
// a new registry, as each test has, names Sites from none again.
const namedSites = new WeakMap<Metric.MetricRegistry, NamedSites>()

/** A metric registry of its own, whose metrics name at most `bound` Sites. */
const boundedRegistry = (bound: MetricSites): Metric.MetricRegistry => {
  const registry: Metric.MetricRegistry = new Map()
  namedSites.set(registry, { bound, named: new Set() })
  return registry
}

/**
 * The `site` the metrics record `site` by: itself while fewer Sites than the
 * registry's bound are named, or once it is one of them, and otherwise
 * {@link otherSites}. A registry `layer` did not make, such as Effect's
 * default one, names {@link defaultMetricSites}. The first Sites recorded
 * keep their names for the registry's life, so that a Site's series never
 * ends and starts again, as it would if a later Site took its place.
 */
const seriesSite = (site: Site.Site) =>
  Effect.gen(function*() {
    const registry = yield* Metric.MetricRegistry
    let sites = namedSites.get(registry)
    if (sites === undefined) {
      sites = { bound: defaultMetricSites, named: new Set() }
      namedSites.set(registry, sites)
    }
    if (sites.named.has(site)) return site
    if (sites.named.size >= sites.bound) return otherSites
    sites.named.add(site)
    return site
  })

/**
 * `update`, a metric's update, with none of the attributes its caller's
 * context gives every metric (`Metric.CurrentMetricAttributes`), so that a
 * series holds only the attributes recorded here: one a caller set for each
 * request, such as a host, would otherwise make a series of each value, past
 * the bound on Sites, and send the value too.
 */
const withOwnAttributesOnly = <A>(update: Effect.Effect<A>): Effect.Effect<A> =>
  Effect.provideService(update, Metric.CurrentMetricAttributes, {})

/**
 * Counts an attempt that ended with `verdict` in `mode` at `site` in the
 * metric `xrio.attempts`: one for each attempt that teaches its Site's
 * Playbook, as `Fetcher.verdictOf` tells, a Site past the bound counted as
 * {@link otherSites}. A Site's success rate in a Mode is its attempts with
 * Verdict `ok` over all of its attempts in that Mode.
 */
export const recordAttempt = (
  attempt: { readonly site: Site.Site; readonly mode: ResolvedMode; readonly verdict: Verdict }
) =>
  Effect.flatMap(
    seriesSite(attempt.site),
    // Its Site, Mode and Verdict alone, so that any other field an attempt holds adds no attribute.
    (site) =>
      withOwnAttributesOnly(
        Metric.update(Metric.withAttributes(attempts, { site, mode: attempt.mode, verdict: attempt.verdict }), 1)
      )
  )

/**
 * The series of `metric` the registry holds that was recorded with
 * `wanted`, those attributes and the metric's own, such as a timer's unit,
 * and no other; nothing when none was. Read from the registry's snapshot,
 * so that reading adds no series.
 */
const heldSeries = (
  metric: {
    readonly id: string
    readonly type: Metric.Metric.Type
    readonly description: string | undefined
    readonly attributes: Metric.Metric.AttributeSet | undefined
  },
  wanted: Readonly<Record<string, string>>
) =>
  Effect.map(Metric.snapshot, (metrics) => {
    const expected: Readonly<Record<string, unknown>> = { ...metric.attributes, ...wanted }
    // By the whole of a series' identity, as the registry keys it: another metric of the same name, but of
    // another type or description, is another series.
    return metrics.find((held) => {
      const attributes = Object.entries(held.attributes ?? {})
      return held.id === metric.id && held.type === metric.type && held.description === metric.description &&
        attributes.length === Object.keys(expected).length &&
        attributes.every(([key, value]) => expected[key] === value)
    })
  })

/**
 * How many attempts the metrics count for `series`, its `site`, a Site or
 * {@link otherSites}, `mode` and `verdict`: 0 for one never counted. Read
 * by those fields alone, adding no series.
 */
export const attemptsCounted = (
  series: { readonly site: string; readonly mode: ResolvedMode; readonly verdict: Verdict }
) =>
  Effect.map(
    heldSeries(attempts, { site: series.site, mode: series.mode, verdict: series.verdict }),
    (held) => held?.type === "Counter" ? Number(held.state.count) : 0
  )

/**
 * How many Fetches the metrics time for `series`, its `site`, a Site or
 * {@link otherSites}, and `outcome`, as `timeFetch` names them, and their
 * milliseconds in all: none and 0 for one never timed. Read by those fields
 * alone, adding no series.
 */
export const fetchesTimed = (series: { readonly site: string; readonly outcome: string }) =>
  Effect.map(
    heldSeries(fetchDuration, { site: series.site, outcome: series.outcome }),
    (held) => held?.type === "Histogram" ? { count: held.state.count, sum: held.state.sum } : { count: 0, sum: 0 }
  )

/** How many connections the metrics count a Proxy Source failed for `reason`, adding no series. */
export const proxyErrorsCounted = (reason: ProxyErrorReason) =>
  Effect.map(heldSeries(proxyErrors, { reason }), (held) => held?.type === "Counter" ? Number(held.state.count) : 0)

/** The value of a gauge of the pool's, adding no series. */
const gaugeValue = (gauge: Metric.Gauge<number>) =>
  Effect.map(heldSeries(gauge, {}), (held) => held?.type === "Gauge" ? Number(held.state.value) : 0)

/** How many browsers the metrics count the Session Pool runs, adding no series. */
export const browsersRunning = gaugeValue(browsers)

/** How many Sessions the metrics count open in the Session Pool, adding no series. */
export const sessionsOpen = gaugeValue(sessions)

/**
 * Counts a connection the Proxy Source failed for `reason`, a
 * {@link ProxyErrorReason}, in the metric `xrio.proxy.errors`.
 */
export const recordProxyError = (reason: ProxyErrorReason) =>
  withOwnAttributesOnly(Metric.update(Metric.withAttributes(proxyErrors, { reason }), 1))

/**
 * Changes, by `change`, 1 or -1, the browsers the Session Pool runs, in the
 * gauge `xrio.pool.browsers`. They are the ones new Sessions go to, the
 * headless one and, from the first headed Session, the headed one, and those
 * that close once their Sessions end.
 */
export const countBrowsers = (change: 1 | -1) => withOwnAttributesOnly(Metric.modify(browsers, change))

/**
 * Changes, by `change`, 1 or -1, the Sessions open in the Session Pool, each
 * a BrowserContext of its own, in the gauge `xrio.pool.sessions`.
 */
export const countSessions = (change: 1 | -1) => withOwnAttributesOnly(Metric.modify(sessions, change))

/**
 * The outcome a Fetch that failed with an error of type `tag` is timed by:
 * each of the contract's error types its own, and the Engine's own
 * `SiteHeld`, a Batch's page held past its time; and `other` for any other,
 * as a type a caller made for each Site could be, so that the outcomes, and
 * the series they make, are a fixed set. `SiteHeld` is named as text, since
 * the Fetcher that makes it imports this module.
 */
const outcomeOf = (tag: string) => Object.hasOwn(errorInfo, tag) || tag === "SiteHeld" ? tag : "other"

/**
 * Times `fetch`, a Fetch of `url`, into the metric `xrio.fetch.duration`, by
 * its Site and its outcome: `fetched`, `cached`, its error's type, one of the
 * contract's or `SiteHeld`, or `other`. A Fetch that is interrupted, as when
 * its Batch is cancelled, or that dies has no outcome and is not timed.
 */
export const timeFetch =
  (url: HttpUrl) =>
  <A extends { readonly meta: Pick<Meta, "cached"> }, E extends { readonly _tag: string }, R>(
    fetch: Effect.Effect<A, E, R>
  ): Effect.Effect<A, E, R> =>
    Effect.flatMap(Stopwatch.start, (elapsed) =>
      Effect.onExit(fetch, (exit) => {
        const outcome = Exit.isSuccess(exit)
          ? exit.value.meta.cached ? "cached" : "fetched"
          : Option.getOrUndefined(Option.map(Cause.findErrorOption(exit.cause), (error) => outcomeOf(error._tag)))
        if (outcome === undefined) return Effect.void
        return Effect.flatMap(
          Effect.zip(elapsed, seriesSite(Site.of(url))),
          ([ms, site]) =>
            withOwnAttributesOnly(
              Metric.update(Metric.withAttributes(fetchDuration, { site, outcome }), Duration.millis(ms))
            )
        )
      }))

/**
 * The header names, in lowercase, that the collector's headers cannot hold,
 * since the export could not send them as given:
 * - `content-type` and `content-length`, which the exporter sets for its
 *   JSON; `content-encoding`, which would misname what it sends; and
 *   `user-agent`, to which it adds its own name. From Effect's exporter.
 * - `host` and `connection`, which `fetch` replaces, and `sec-fetch-mode`,
 *   which it sets; `expect`, `keep-alive`, `transfer-encoding` and
 *   `upgrade`, which make it refuse the request, so that every export would
 *   fail; `proxy-authorization`, which it refuses through a proxy and which
 *   is a proxy's, not the collector's; and `__proto__`, which it drops from a
 *   record of headers. Measured with Node 26's `fetch` against a local
 *   server.
 * - `proxy-connection` and `te`, which HTTP/2 refuses as headers of a
 *   connection, as it does `connection`, `keep-alive`, `transfer-encoding`
 *   and `upgrade` (RFC 9113, section 8.2.2); `te` it allows only as
 *   `trailers`, a value no collector needs. And `http2-settings`, the header
 *   of HTTP/1.1's upgrade to HTTP/2, which Node's HTTP/2 refuses with them.
 *   So every export to an HTTP/2 collector would fail.
 */
export const unsendableHeaderNames: ReadonlyArray<string> = [
  "__proto__",
  "connection",
  "content-encoding",
  "content-length",
  "content-type",
  "expect",
  "host",
  "http2-settings",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "sec-fetch-mode",
  "te",
  "transfer-encoding",
  "upgrade",
  "user-agent"
]

/**
 * A header's name, as HTTP's token grammar allows it, that the export can
 * send as given: none of {@link unsendableHeaderNames}.
 */
export const HeaderName = Schema.String.check(
  Schema.isPattern(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/),
  Schema.makeFilter((name) => !unsendableHeaderNames.includes(name.toLowerCase()))
)

/**
 * A header's value, of the characters HTTP allows in one: visible ASCII,
 * spaces, tabs and the bytes 0x80 to 0xFF, which `fetch` sends as Latin-1.
 */
export const HeaderValue = Schema.String.check(Schema.isPattern(/^[\t\x20-\x7e\x80-\xff]*$/))

const isHeaderName = Schema.is(HeaderName)
const isHeaderValue = Schema.is(HeaderValue)

/**
 * The entries of `value` when it is a plain record: its prototype `Object`'s
 * or none, and every key its own enumerable string holding a value, each
 * read once with its descriptor, so that a copy of its entries holds
 * all it has. Not a `Map` or a `Headers`, whose entries are not its keys,
 * and not an array, whose keys are numbers, even one with no prototype,
 * whose `length` is a key that is not enumerable. Not a record with a
 * getter, which would run a caller's code at each read and could give one
 * read a key that another does not. It can throw, through a Proxy's trap.
 */
const plainEntries = (value: unknown): ReadonlyArray<readonly [string, unknown]> | undefined => {
  if (typeof value !== "object" || value === null) return undefined
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return undefined
  // Each key's own descriptor, read once: a Proxy's keys may name one it has no descriptor for, which a snapshot
  // of descriptors would leave out.
  const entries: Array<readonly [string, unknown]> = []
  for (const key of Reflect.ownKeys(value)) {
    const property = Reflect.getOwnPropertyDescriptor(value, key)
    if (typeof key !== "string" || property === undefined || property.enumerable !== true || !("value" in property)) {
      return undefined
    }
    entries.push([key, property.value])
  }
  return entries
}

/**
 * Whether `value` is a plain record of headers, as {@link plainEntries}
 * reads one, each a {@link HeaderName} with a {@link HeaderValue}, and no
 * two names that differ only in case. A record whose reading throws is not,
 * and what it threw, which may hold a secret, is dropped.
 */
const isCollectorHeaders = (value: unknown): value is Readonly<Record<string, string>> => {
  const entries = Result.getOrUndefined(Result.try(() => plainEntries(value)))
  if (entries === undefined) return false
  const names = new Set(entries.map(([name]) => name.toLowerCase()))
  return names.size === entries.length
    && entries.every(([name, header]) => isHeaderName(name) && typeof header === "string" && isHeaderValue(header))
}

/**
 * Headers to send the collector with every export, such as the
 * `Authorization` a hosted one needs: each a {@link HeaderName} with a
 * {@link HeaderValue}, which `fetch` can send, and no two with names that
 * differ only in case, since HTTP's header names are the same in any case
 * and the exporter would send one of them alone. Branded, so that headers
 * reach `layer` only once they are checked: one `fetch` refuses would fail
 * every export. Only a plain record is taken, all of whose keys are its own
 * enumerable strings holding values, not getters: not a `Map` or a
 * `Headers`, whose entries are not its keys, and not an array. It is
 * declared, not made with `Schema.Record`, which drops a key its key schema
 * refuses and reads an object of any kind by its own keys, which would drop
 * headers it was given without a word and give a collector no credentials.
 */
export const CollectorHeaders = Schema.declare(isCollectorHeaders, {
  expected: "headers a collector can be sent, of distinct names, as a plain record"
}).pipe(Schema.brand("CollectorHeaders"))
export type CollectorHeaders = typeof CollectorHeaders.Type

/**
 * `layer` was given options it cannot use: a collector that is not a
 * {@link CollectorUrl}, a number of Sites outside {@link MetricSites},
 * headers that are not a redacted record of {@link CollectorHeaders}, or
 * options that cannot be read. The reason names neither a header nor its
 * value, which may be a secret.
 */
export class InvalidTelemetryOptions extends Schema.TaggedError<InvalidTelemetryOptions>()("InvalidTelemetryOptions", {
  reason: Schema.String
}) {}

/**
 * A collector's OTLP/HTTP receiver: an http or https URL without
 * credentials, as `HttpUrl` is, and without a query or fragment, since the
 * exporters add each signal's path, such as `/v1/traces`, to the URL's end,
 * which would put it in the query or the fragment and send the request
 * elsewhere. A URL starts a query only at `?` and a fragment only at `#`, so
 * its text is checked. Branded, so that a URL reaches `layer` only once it is
 * checked.
 */
export const CollectorUrl = HttpUrl.check(
  Schema.makeFilter((url) =>
    url.includes("?") || url.includes("#") ? "Expected a URL without a query or fragment" : undefined
  )
).pipe(Schema.brand("CollectorUrl"))
export type CollectorUrl = typeof CollectorUrl.Type

/** Where and how `layer` sends what the Engine records. */
export interface TelemetryOptions {
  /**
   * The collector whose OTLP/HTTP receiver is at this URL, such as
   * `http://127.0.0.1:4318`; without it, no traces, metrics or logs are exported.
   */
  readonly collector?: CollectorUrl | undefined
  /** Headers each request to the collector carries, and no other request does. */
  readonly headers?: Redacted.Redacted<CollectorHeaders> | undefined
  /** How many Sites the metrics name ({@link MetricSites}): {@link defaultMetricSites} without it. */
  readonly metricSites?: MetricSites | undefined
}

/**
 * The HTTP client the exporters of one Layer send with: the platform's
 * `fetch`, set to follow no redirect, so that what is sent, and the headers
 * sent with it, reach only the collector the user named, and to give a
 * redirect back as the answer it is, which the client tells as a refusal
 * (`redirect: "manual"`, not `"error"`, which would hide its status); and
 * bounded (`ExportClient`), so that a collector that does not take the exports, or
 * does not answer, holds at most a few batches of each signal, for a
 * bounded time. Made for each Layer, since one Layer is built once for a
 * memo map, and every build that shares the map shares it, so that two
 * Layers' collectors share no bound.
 */
const exportClient = () =>
  Layer.effect(HttpClient.HttpClient, Effect.flatMap(HttpClient.HttpClient, ExportClient.bounded)).pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" }))
  )

/**
 * Sends the traces, metrics and logs of everything it is provided to, over
 * OTLP/HTTP with JSON and the platform's `fetch`, to the collector whose
 * OTLP/HTTP receiver is at `collector`, such as `http://127.0.0.1:4318`:
 * traces to its `/v1/traces`, metrics to `/v1/metrics` and logs to
 * `/v1/logs`, each request with `headers`. The logs are those that pass the
 * minimum log level. Closing the Layer sends what is left, the metrics' last
 * values included, for at most a few seconds for each, and nothing of a
 * signal paused after a refusal, as below. No redirect is followed, so the
 * host a collector's redirect names gets nothing; a redirect is an answer the
 * collector will not change, as below.
 * While a collector does not take the exports, or takes them slowly, the
 * Engine holds at most two of each signal at once, each for a bounded time,
 * and what it records past that is dropped, the last export at the close
 * included. The client's drops are told as warnings, naming the signal and
 * no collector or header: at most one a minute saying that drops of a signal
 * began, each followed by one line when its exports are sent again; for
 * drops no warning told, a line when its exports are sent again, at most one
 * a minute; and a last line at the stop (`ExportClient`). An answer the
 * collector will not change, such as a 401, a 501 or a redirect, is passed
 * on, and the exporter then starts no new export for a minute. Of the
 * traces and logs, it drops what it has buffered then and what is recorded
 * meanwhile. The metrics are read from their registry at each export: their
 * counters and histograms, which are cumulative, keep their totals for the
 * first export after that minute, and a stop before then sends none, since
 * the exporter makes no last export at the close until it has started that
 * one; of a gauge, only its value at that export is sent. Those drops, and
 * the metrics' skipped last export, are the exporter's: Effect logs the
 * pause, once, at `Debug`, and none of the drops, so the client tells the
 * refusal as a warning, naming the status and the signal and no collector
 * or header: once when it begins or its status changes, and once when the
 * collector takes an export of the signal again.
 *
 * Every text it sends, whatever made it, a browser's error or a defect
 * included, names each URL it finds in it without its user name and
 * password, its query and its fragment; and an attribute whose key names a
 * URL's query or fragment alone is sent as a mark, and one that names a URL,
 * a target or a path cut as a request's target is (`TelemetryExport` says
 * which URLs it finds, and which it cannot).
 *
 * Each Layer built names itself to the collector as service `xrio` with an
 * instance id of its own, a random UUID, since the metrics count from 0 in
 * each process, and without it one `xrio` command's counts would replace
 * another's instead of adding to them.
 *
 * Without a collector, no traces, metrics or logs are exported: they go only
 * to the collector the caller names in `collector`. The OpenTelemetry
 * environment variables, such as `OTEL_EXPORTER_OTLP_ENDPOINT`,
 * `OTEL_EXPORTER_OTLP_HEADERS` or `OTEL_RESOURCE_ATTRIBUTES`, are not read: the exporters get an empty
 * configuration of their own, since another program's settings would
 * otherwise send Xrio's data, or its credentials, to its collector, add its
 * values to what Xrio sends, or stop Xrio with a value it cannot read.
 *
 * With a collector or without one, the metrics recorded inside it go to a
 * metric registry of the Layer's own, which its exporter reads, and name at
 * most `metricSites` Sites, a bound kept with that registry, so that the
 * series they hold in memory, and send, stay a fixed number however many
 * Sites the Engine fetches. The registry is its own so that every series it
 * holds was recorded under its bound: in a registry shared with code outside
 * it, a Site named there would stay named, and be sent, whatever the bound.
 *
 * With headers and an `http:` collector off this machine, it logs a warning
 * as it is built, naming the collector's host and no header or value.
 *
 * It checks its collector, bound and headers, and that its options can be
 * read, as it is built, as the types alone do not for a caller whose values
 * were never decoded, reading each once and building from what it checked,
 * and fails with {@link InvalidTelemetryOptions} for one it cannot use.
 */
export const layer = (options: TelemetryOptions = {}): Layer.Layer<never, InvalidTelemetryOptions> =>
  Layer.unwrap(checkOptions(options).pipe(Effect.tap(warnOfUnencryptedHeaders), Effect.map(built)))

/**
 * Whether `collector` is on this machine, by a loopback address or
 * `localhost`, where nothing on the network sees what is sent to it, unless
 * the process sends its requests through a proxy. The hostname is read as the
 * URL parser writes it: IPv4 in dotted decimal, and an IPv4-mapped IPv6
 * address in hexadecimal, so `[::ffff:127.0.0.1]` is `[::ffff:7f00:1]`.
 */
const onThisMachine = (collector: HttpUrl) => {
  // A name with the DNS root's dot, `localhost.`, is the same name.
  const hostname = new URL(collector).hostname.replace(/\.$/, "")
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname) ||
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(hostname)
}

/**
 * Warns, once as the Layer is built, that the headers will cross the
 * network unencrypted when the collector is an `http:` one off this machine,
 * where anything on the way to it, a proxy included, can read them. It names
 * no header and no value. Over `https:` a proxy only tunnels.
 */
const warnOfUnencryptedHeaders = ({ collector, headers }: CheckedOptions) =>
  collector !== undefined && headers !== undefined && Object.keys(headers).length > 0 &&
    new URL(collector).protocol === "http:" && !onThisMachine(collector)
    ? Effect.logWarning(
      "The collector's headers will cross the network unencrypted, where anything on the way to it, a proxy included, can read them: give an https URL for a collector off this machine"
    ).pipe(Effect.annotateLogs({ collector: new URL(collector).host }))
    : Effect.void

/** The options `layer` builds from, each checked. */
interface CheckedOptions {
  readonly collector: CollectorUrl | undefined
  readonly headers: CollectorHeaders | undefined
  readonly metricSites: MetricSites
}

/** The options as read, once, before any is checked. */
interface ReadOptions {
  readonly collector: unknown
  readonly metricSites: unknown
  /** The headers' entries, `undefined` without headers, `"unreadable"` for headers that are not a plain redacted record. */
  readonly entries: ReadonlyArray<readonly [string, unknown]> | "unreadable" | undefined
}

/**
 * The entries of `headers`, read once, when they are a redacted plain
 * record as {@link plainEntries} reads one, and `"unreadable"` when they are
 * not. It can throw, for a wiped value or through a caller's getter or Proxy
 * trap, so it runs only inside `readOptions`' guard.
 */
const entriesOf = (headers: unknown): ReadonlyArray<readonly [string, unknown]> | "unreadable" =>
  Redacted.isRedacted(headers) ? plainEntries(Redacted.value(headers)) ?? "unreadable" : "unreadable"

/**
 * `options`, each read once. Reading them can run a caller's code, a getter
 * or a Proxy's trap among it, and that code can throw an error that holds a
 * secret, so every read is in one guard, and a throw is dropped for a fixed
 * reason.
 */
const readOptions = (options: TelemetryOptions): Result.Result<ReadOptions, unknown> =>
  Result.try(() => {
    const { collector, headers, metricSites } = options
    return { collector, metricSites, entries: headers === undefined ? undefined : entriesOf(headers) }
  })

/**
 * `options`, each read once and checked, or why one cannot be used, naming
 * no header and no value.
 */
const checkOptions = (options: TelemetryOptions) =>
  Effect.suspend((): Effect.Effect<CheckedOptions, InvalidTelemetryOptions> => {
    const refuse = (reason: string) => Effect.fail(new InvalidTelemetryOptions({ reason }))
    const unreadable = "the options cannot be read, or the headers in them are not a redacted record that can be read"
    const read = readOptions(options)
    if (Result.isFailure(read)) return refuse(unreadable)
    const { collector, entries, metricSites } = read.success
    if (collector !== undefined && !Schema.is(CollectorUrl)(collector)) {
      return refuse("the collector is not an http or https URL without credentials, a query or a fragment")
    }
    if (metricSites !== undefined && !Schema.is(MetricSites)(metricSites)) {
      return refuse("metricSites is not a whole number from 0 to 10,000")
    }
    const checked = { collector, metricSites: metricSites ?? defaultMetricSites }
    if (entries === undefined) return Effect.succeed({ ...checked, headers: undefined })
    if (entries === "unreadable") return refuse(unreadable)
    const unsendable = "a header to send the collector cannot be sent, or two have names that differ only in case"
    // Decoded from the copy read once, so that what is checked is what is sent.
    return Schema.decodeUnknownEffect(CollectorHeaders)(Object.fromEntries(entries)).pipe(
      Effect.mapError(() => new InvalidTelemetryOptions({ reason: unsendable })),
      Effect.map((decoded) => ({ ...checked, headers: decoded }))
    )
  })

const built = ({ collector, headers, metricSites }: CheckedOptions): Layer.Layer<never> => {
  const metrics = Layer.sync(Metric.MetricRegistry, () => boundedRegistry(metricSites))
  if (collector === undefined) return metrics
  const exporters = Layer.unwrap(Effect.sync(() =>
    Otlp.layer({
      // The exporters join each signal's path to this text, and `fetch` parses only the result, so it is
      // given as the URL parser writes it: `https://x.test/otlp\` as given would send to `/otlp//v1/traces`.
      baseUrl: new URL(collector).href,
      resource: { serviceName: "xrio", attributes: { "service.instance.id": randomUUID() } },
      ...(headers === undefined ? {} : { headers })
    })
  )).pipe(
    // Every string it sends is cleaned of a URL's secrets as it leaves (`TelemetryExport`).
    Layer.provide([TelemetryExport.serialization, exportClient(), ConfigProvider.layer(ConfigProvider.fromUnknown({}))])
  )
  return Layer.provideMerge(exporters, metrics)
}
