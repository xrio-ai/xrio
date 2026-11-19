// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Metric } from "effect"
import { createServer } from "node:http"
import type { Socket } from "node:net"
import { listen } from "./Servers.ts"

/** One request a stand-in collector received: its path, such as `/v1/traces`, and its body. */
export interface Export {
  readonly path: string
  readonly body: string
}

/**
 * A stand-in OpenTelemetry collector: an OTLP/HTTP receiver at 127.0.0.1,
 * at `endpoint`, which keeps each request it receives in `received` and
 * answers it with success, until the scope closes.
 */
export const makeCollector = Effect.gen(function*() {
  const received: Array<Export> = []
  const connections = new Set<Socket>()
  const server = createServer((req, res) => {
    let body = ""
    req.setEncoding("utf8")
    req.on("data", (chunk: string) => {
      body += chunk
    })
    req.on("end", () => {
      received.push({ path: req.url ?? "", body })
      res.writeHead(200, { "content-type": "application/json" })
      res.end("{}")
    })
  })
  const port = yield* listen(server, connections)
  return { endpoint: `http://127.0.0.1:${port}`, received }
})

/** The bodies `received` holds for `path`, each parsed as JSON, as one JSON text to search. */
export const exportedAt = (received: ReadonlyArray<Export>, path: string): string =>
  JSON.stringify(received.filter((sent) => sent.path === path).map((sent): unknown => JSON.parse(sent.body)))

/** `effect` with a metric registry of its own, so that no other test's metrics count. */
export const isolated = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, Metric.MetricRegistry, new Map())
