// SPDX-License-Identifier: AGPL-3.0-only
import type { HttpUrl, Meta, ResolvedMode, Verdict } from "@xrio/contract"
import { Cause, ConfigProvider, Duration, Effect, Exit, Layer, Metric, Option, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { Otlp } from "effect/observability"
import { randomUUID } from "node:crypto"
import * as Site from "./Site.ts"
import * as Stopwatch from "./Stopwatch.ts"

// The Engine's metrics. Recording one is a step too small for a span of its
// own, so the functions that record them are not traced.

/**
 * Attempts to load a page, by `site`, `mode` and `verdict`: one for each
 * attempt that teaches its Site's Playbook, as `Fetcher.verdictOf` tells.
 * A Site's success rate in a Mode is its attempts with Verdict `ok` over
 * all of its attempts in that Mode.
 */
export const attempts = Metric.counter("xrio.attempts", {
  description: "Attempts to load a page, by Site, Mode and Verdict",
  incremental: true
})

/**
 * How long Fetches take, in milliseconds, from their start to their result
 * or error, by `site` and `outcome`: `fetched` for a page loaded live,
 * `cached` for one the cache gave, and otherwise the error, such as
 * `Blocked` or `Timeout`.
 */
export const fetchDuration = Metric.timer("xrio.fetch.duration", {
  description: "How long Fetches take, by Site and outcome",
  // From a cached result to the longest time a Fetch may be given.
  boundaries: [10, 50, 100, 250, 500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000, 120_000, 300_000]
})

/**
 * The browsers the Session Pool runs: the ones new Sessions go to, the
 * headless one and, from the first headed Session, the headed one, and
 * those that close once their Sessions end.
 */
export const browsers = Metric.gauge("xrio.pool.browsers", {
  description: "The browsers the Session Pool runs"
})

/** The Sessions open in the Session Pool's browsers, each a BrowserContext of its own. */
export const sessions = Metric.gauge("xrio.pool.sessions", {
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

/** Connections a Proxy Source failed, by `reason`, a {@link ProxyErrorReason}. */
export const proxyErrors = Metric.counter("xrio.proxy.errors", {
  description: "Connections a Proxy Source failed, by reason",
  incremental: true
})

/** Counts an attempt that ended with `verdict` in `mode` at `site`. */
export const recordAttempt = (
  attempt: { readonly site: Site.Site; readonly mode: ResolvedMode; readonly verdict: Verdict }
) => Metric.update(Metric.withAttributes(attempts, attempt), 1)

/** Counts a connection the Proxy Source failed for `reason`. */
export const recordProxyError = (reason: ProxyErrorReason) =>
  Metric.update(Metric.withAttributes(proxyErrors, { reason }), 1)

/** Changes the browsers the Session Pool runs by `change`, 1 or -1. */
export const countBrowsers = (change: 1 | -1) => Metric.modify(browsers, change)

/** Changes the Sessions open in the Session Pool by `change`, 1 or -1. */
export const countSessions = (change: 1 | -1) => Metric.modify(sessions, change)

/**
 * Times `fetch`, a Fetch of `url`, into {@link fetchDuration}. A Fetch that
 * is interrupted, as when its Batch is cancelled, or that dies has no outcome
 * and is not timed.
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
          : Option.getOrUndefined(Cause.findErrorOption(exit.cause))?._tag
        if (outcome === undefined) return Effect.void
        return Effect.flatMap(elapsed, (ms) =>
          Metric.update(
            Metric.withAttributes(fetchDuration, { site: Site.of(url), outcome }),
            Duration.millis(ms)
          ))
      }))

/**
 * Sends the traces, metrics and logs of everything it is provided to, over
 * OTLP/HTTP with JSON and the platform's `fetch`, to the collector whose
 * OTLP/HTTP receiver is at `collector`, such as `http://127.0.0.1:4318`:
 * traces to its `/v1/traces`, metrics to `/v1/metrics` and logs to
 * `/v1/logs`. The logs are those that pass the minimum log level. Closing
 * the Layer sends what is left, the metrics' last values included, for at
 * most a few seconds for each.
 *
 * Each Layer built names itself to the collector as service `xrio` with an
 * instance id of its own, a random UUID, since the metrics count from 0 in
 * each process, and without it one `xrio` command's counts would replace
 * another's instead of adding to them.
 *
 * Without a collector it does nothing, and sends nothing anywhere: Xrio
 * reports to no one but a collector its user names. The OpenTelemetry
 * environment variables, such as `OTEL_EXPORTER_OTLP_ENDPOINT` or
 * `OTEL_RESOURCE_ATTRIBUTES`, are not read: the exporters get an empty
 * configuration of their own, since another program's settings would
 * otherwise send Xrio's data to its collector, add its values to what Xrio
 * sends, or stop Xrio with a value it cannot read.
 */
export const layer = (collector: HttpUrl | undefined): Layer.Layer<never> =>
  collector === undefined
    ? Layer.empty
    : Layer.unwrap(Effect.sync(() =>
      Otlp.layerJson({
        baseUrl: collector,
        resource: { serviceName: "xrio", attributes: { "service.instance.id": randomUUID() } }
      })
    )).pipe(Layer.provide([FetchHttpClient.layer, ConfigProvider.layer(ConfigProvider.fromUnknown({}))]))
