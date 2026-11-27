// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Metric, Schema } from "effect"
import { createServer, type IncomingHttpHeaders } from "node:http"
import type { Socket } from "node:net"
import { listen } from "./Servers.ts"

/** One request a stand-in collector received: its path, such as `/v1/traces`, its headers and its body. */
export interface Export {
  readonly path: string
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

/** How a stand-in collector answers. */
export interface CollectorOptions {
  /**
   * A header, by its name in lowercase, and the value every request must
   * carry in it, as a hosted collector asks for its credentials: a request
   * without them is refused with 401, and not kept.
   */
  readonly requires?: { readonly name: string; readonly value: string }
  /** Where to send every request instead, with a 307: the collector keeps none. */
  readonly redirectTo?: string
}

/**
 * A stand-in OpenTelemetry collector: an OTLP/HTTP receiver at 127.0.0.1,
 * at `endpoint`, which keeps each request it accepts in `received` and
 * answers it with success, and every request it refuses in `refused`, until
 * the scope closes.
 */
export const makeCollector = (options: CollectorOptions = {}) =>
  Effect.gen(function*() {
    const received: Array<Export> = []
    const refused: Array<Export> = []
    const connections = new Set<Socket>()
    const server = createServer((req, res) => {
      let body = ""
      req.setEncoding("utf8")
      req.on("data", (chunk: string) => {
        body += chunk
      })
      req.on("end", () => {
        const sent = { path: req.url ?? "", headers: req.headers, body }
        if (options.redirectTo !== undefined) {
          refused.push(sent)
          res.writeHead(307, { location: `${options.redirectTo}${sent.path}` })
          res.end()
        } else if (options.requires !== undefined && req.headers[options.requires.name] !== options.requires.value) {
          refused.push(sent)
          res.writeHead(401, { "content-type": "application/json" })
          res.end("{}")
        } else {
          received.push(sent)
          res.writeHead(200, { "content-type": "application/json" })
          res.end("{}")
        }
      })
    })
    const port = yield* listen(server, connections)
    return { endpoint: `http://127.0.0.1:${port}`, received, refused }
  })

/** The bodies `received` holds for `path`, each parsed as JSON, as one JSON text to search. */
export const exportedAt = (received: ReadonlyArray<Export>, path: string): string =>
  JSON.stringify(received.filter((sent) => sent.path === path).map((sent): unknown => JSON.parse(sent.body)))

/** `effect` with a metric registry of its own, so that no other test's metrics count. */
export const isolated = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, Metric.MetricRegistry, new Map())

/**
 * How many series the metric registry holds of the metric `id`, by the value
 * of their `site`, a Site or `Telemetry.otherSites`.
 */
export const seriesBySite = (id: string) =>
  Effect.map(Metric.snapshot, (metrics) => {
    const series: Record<string, number> = {}
    for (const metric of metrics.filter((held) => held.id === id)) {
      const site = String(metric.attributes?.["site"])
      series[site] = (series[site] ?? 0) + 1
    }
    return series
  })

/** One series for each of `sites`, by `site`, as {@link seriesBySite} counts them. */
export const oneEach = (sites: ReadonlyArray<string>) => Object.fromEntries(sites.map((value) => [value, 1]))

// The parts of an OTLP/HTTP JSON export of metrics that these tests read.
const DataPoint = Schema.Struct({
  attributes: Schema.Array(
    Schema.Struct({ key: Schema.String, value: Schema.Struct({ stringValue: Schema.optional(Schema.String) }) })
  ),
  asInt: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  asDouble: Schema.optional(Schema.Number),
  count: Schema.optional(Schema.Union([Schema.String, Schema.Number]))
})
const Points = Schema.optional(Schema.Struct({ dataPoints: Schema.Array(DataPoint) }))
const MetricsExport = Schema.Struct({
  resourceMetrics: Schema.Array(Schema.Struct({
    scopeMetrics: Schema.Array(Schema.Struct({
      metrics: Schema.Array(Schema.Struct({ name: Schema.String, sum: Points, gauge: Points, histogram: Points }))
    }))
  }))
})

/**
 * The series of the metric `name` in the last export of metrics `received`
 * holds, which carries each one's value since its Telemetry Layer was
 * built, by the value of their `site`: how many series, and their values,
 * a counter's count or a histogram's number of values, added up.
 */
export const exportedBySite = (received: ReadonlyArray<Export>, name: string) => {
  const last = received.filter((sent) => sent.path === "/v1/metrics").at(-1)
  const exported = last === undefined
    ? { resourceMetrics: [] }
    : Schema.decodeUnknownSync(MetricsExport)(JSON.parse(last.body))
  const bySite: Record<string, { series: number; total: number }> = {}
  for (const resource of exported.resourceMetrics) {
    for (const scope of resource.scopeMetrics) {
      for (const metric of scope.metrics.filter((sent) => sent.name === name)) {
        const points = [metric.sum, metric.gauge, metric.histogram].flatMap((kind) => kind?.dataPoints ?? [])
        for (const point of points) {
          const site = String(point.attributes.find((attribute) => attribute.key === "site")?.value.stringValue)
          const value = Number(point.asInt ?? point.asDouble ?? point.count ?? 0)
          const known = bySite[site] ?? { series: 0, total: 0 }
          bySite[site] = { series: known.series + 1, total: known.total + value }
        }
      }
    }
  }
  return bySite
}

/** The paths `received` were sent to, each once. */
export const pathsReceived = (received: ReadonlyArray<Export>) => [...new Set(received.map((sent) => sent.path))]
