// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Telemetry } from "@xrio-dev/engine"
import { isolated, makeCollector } from "@xrio-dev/engine/test/Collector"
import { Effect, Layer, Logger, Redacted, Schema } from "effect"
import { OpenApi } from "effect/http-api"
import { request } from "node:http"
import { BatchResponse, makeEngineKey, RestApi } from "xrio-contract"
import { idleEngine } from "./IdleEngine.ts"
import { answerTo } from "./RawHttp.ts"
import { key, listenerPort, listening, requestOf, withHandler } from "./RestClient.ts"

/** A user name, a password and a token, as a caller might write each into a URL, which nothing exported may hold. */
const userName = "USERNAMESECRET4417"
const password = "PASSWORDSECRET5521"
const token = "QUERYSECRET7310"

/**
 * A path parameter's value as a caller might paste a URL into it, a user
 * name, a password and a token in it, percent-encoded.
 */
const secretValue = encodeURIComponent(`https://${userName}:${password}@shop.example/p?token=${token}`)

/** What nothing exported may hold: each secret in the secret value, and in every target these tests send with one. */
const secrets = [userName, password, token]

/**
 * Every line logged, as JSON, kept in `lines`, by the loggers `layer` gives:
 * the test's alone, or beside those already given, as the telemetry's, when
 * it is provided over them with `besideOthers`.
 */
const keptLines = (options: { readonly besideOthers?: boolean } = {}) => {
  const lines: Array<string> = []
  const layer = Logger.layer([Logger.map(Logger.formatJson, (line) => void lines.push(line))], {
    mergeWithExisting: options.besideOthers ?? false
  })
  return { lines, layer }
}

/**
 * Each operation of the REST API that takes a path parameter, as its OpenAPI
 * document gives it: its method, its route as the router names it and as
 * the document writes it, and a path with each parameter given
 * `secretValue`. Read from the contract, so that an operation added later is
 * held to the same test.
 */
const withParameters = Object.entries(OpenApi.fromApi(RestApi).paths).flatMap(([path, item]) =>
  path.includes("{")
    ? Object.keys(item).map((method) => ({
      method: method.toUpperCase(),
      template: path,
      route: path.replaceAll(/\{(\w+)\}/g, ":$1"),
      sent: path.replaceAll(/\{\w+\}/g, secretValue)
    }))
    : []
)

const decodeBatch = Schema.decodeUnknownSync(BatchResponse)

/** An attribute as OTLP/HTTP's JSON writes one: its key, and its value as text, a whole number or a boolean. */
const Attribute = Schema.Struct({
  key: Schema.String,
  value: Schema.Struct({
    stringValue: Schema.optional(Schema.String),
    intValue: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
    boolValue: Schema.optional(Schema.Boolean)
  })
})

const decodeTraces = Schema.decodeUnknownSync(Schema.Struct({
  resourceSpans: Schema.Array(Schema.Struct({
    scopeSpans: Schema.Array(Schema.Struct({
      spans: Schema.Array(Schema.Struct({
        name: Schema.String,
        kind: Schema.Number,
        traceId: Schema.String,
        spanId: Schema.String,
        parentSpanId: Schema.optional(Schema.String),
        endTimeUnixNano: Schema.String,
        attributes: Schema.Array(Attribute),
        status: Schema.Struct({ code: Schema.Number, message: Schema.optional(Schema.String) })
      }))
    }))
  }))
}))

const decodeLogs = Schema.decodeUnknownSync(Schema.Struct({
  resourceLogs: Schema.Array(Schema.Struct({
    scopeLogs: Schema.Array(Schema.Struct({
      logRecords: Schema.Array(Schema.Struct({
        body: Schema.Struct({ stringValue: Schema.optional(Schema.String) }),
        spanId: Schema.optional(Schema.String),
        attributes: Schema.Array(Attribute)
      }))
    }))
  }))
}))

/** The value of the attribute `name` among `attributes`, as text. */
const valueOf = (attributes: ReadonlyArray<typeof Attribute.Type>, name: string) => {
  const value = attributes.find((attribute) => attribute.key === name)?.value
  return value === undefined ? undefined : value.stringValue ?? String(value.intValue ?? value.boolValue)
}

/** The server spans and log lines a collector received. */
const exported = (received: ReadonlyArray<{ readonly path: string; readonly body: string }>) => ({
  spans: received.filter((sent) => sent.path === "/v1/traces").flatMap((sent) =>
    decodeTraces(JSON.parse(sent.body)).resourceSpans.flatMap((resource) =>
      resource.scopeSpans.flatMap((scope) => scope.spans)
    )
  ).filter((span) => span.kind === 2),
  logs: received.filter((sent) => sent.path === "/v1/logs").flatMap((sent) =>
    decodeLogs(JSON.parse(sent.body)).resourceLogs.flatMap((resource) =>
      resource.scopeLogs.flatMap((scope) => scope.logRecords)
    )
  ),
  text: received.map((sent) => sent.body).join("\n")
})

/** A collector of the test's own, and the Engine's telemetry that sends to it. */
const collected = Effect.gen(function*() {
  const collector = yield* makeCollector()
  const telemetry = Telemetry.layer({
    collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
  }).pipe(Layer.orDie)
  return { collector, telemetry }
})

/**
 * Asserts that what was exported holds, for each request of
 * `withParameters`, answered with the status in `answered`, a server span
 * of its method and route, its template as `url.path`, `origin` and its
 * template as `url.full`, and that status; and a log line under that span with its
 * method, route and status. Nothing exported holds any of the secrets.
 */
const assertEachRequest = (
  received: ReadonlyArray<{ readonly path: string; readonly body: string }>,
  answered: ReadonlyArray<number>,
  origin: string
) => {
  const { logs, spans, text } = exported(received)
  withParameters.forEach(({ method, route, template }, index) => {
    const where = `${method} ${route}`
    const span = spans.find((found) =>
      valueOf(found.attributes, "http.route") === route && valueOf(found.attributes, "http.request.method") === method
    )
    assert.isDefined(span, where)
    if (span === undefined) return
    assert.strictEqual(valueOf(span.attributes, "http.response.status_code"), String(answered[index]), where)
    assert.strictEqual(valueOf(span.attributes, "url.path"), template, where)
    assert.strictEqual(valueOf(span.attributes, "url.full"), `${origin}${template}`, where)
    const line = logs.find((log) => log.spanId === span.spanId)
    assert.strictEqual(line?.body.stringValue, "Sent HTTP response", where)
    assert.deepStrictEqual(
      ["http.method", "http.route", "http.status"].map((name) => valueOf(line?.attributes ?? [], name)),
      [method, route, String(answered[index])],
      where
    )
  })
  assert.notInclude(text, "\"http.url\"")
  for (const secret of secrets) assert.notInclude(text, secret)
}

describe("The Engine's server span", () => {
  it("is held to every operation with a path parameter, read from the contract", () => {
    assert.includeDeepMembers(withParameters.map(({ method, route }) => `${method} ${route}`), [
      "GET /v1/jobs/:id",
      "DELETE /v1/jobs/:id",
      "GET /v1/jobs/:id/pages",
      "GET /v1/jobs/:id/events"
    ])
  })

  it.effect("records each request's route and status, and no path parameter's value, through the handler", () =>
    Effect.gen(function*() {
      const { collector, telemetry } = yield* collected
      // Disposing of the handler closes the telemetry it ran with, which sends what it holds.
      const answered = yield* withHandler(async (handler) => {
        const statuses: Array<number> = []
        for (const { method, sent } of withParameters) {
          const response = await handler(requestOf({ path: sent, method }))
          await response.text()
          statuses.push(response.status)
        }
        return statuses
      }, telemetry)
      // `requestOf` sends to http://127.0.0.1, which the handler takes whole.
      assertEachRequest(collector.received, answered, "http://127.0.0.1")
    }).pipe(Effect.provide(idleEngine), Effect.scoped, isolated))

  it.effect("records each request's route and status, and no path parameter's value, through the listener", () =>
    Effect.gen(function*() {
      const { collector, telemetry } = yield* collected
      const { answered, listenedOn } = yield* Effect.gen(function*() {
        const port = yield* listenerPort
        const statuses: Array<number> = []
        for (const { method, sent } of withParameters) {
          yield* Effect.promise(async () => {
            const response = await fetch(`http://127.0.0.1:${port}${sent}`, {
              method,
              headers: { authorization: `Bearer ${key}` }
            })
            await response.text()
            statuses.push(response.status)
          })
        }
        return { answered: statuses, listenedOn: port }
      }).pipe(Effect.provide(Layer.provideMerge(listening, Layer.merge(idleEngine, telemetry))), Effect.scoped)
      assertEachRequest(collector.received, answered, `http://127.0.0.1:${listenedOn}`)
    }).pipe(Effect.scoped, isolated))

  it.live("joins the caller's trace, ends once a stream ends, and gives 499 to a request its client left", () =>
    Effect.gen(function*() {
      const { collector, telemetry } = yield* collected
      const traceId = "4bf92f3577b34da6a3ce929d0e0e4736"
      const callerSpan = "00f067aa0ba902b7"
      const left = yield* Effect.gen(function*() {
        const port = yield* listenerPort
        const headers = { authorization: `Bearer ${key}`, traceparent: `00-${traceId}-${callerSpan}-01` }
        return yield* Effect.promise(async () => {
          /**
           * Sends a `GET` of `path`, leaves it once 300 ms have passed, whether
           * or not its answer had begun, and gives the time it left, in
           * nanoseconds since the epoch.
           */
          const leave = async (path: string) => {
            const controller = new AbortController()
            const sent = fetch(`http://127.0.0.1:${port}${path}`, { headers, signal: controller.signal })
              .then((response) => response.body?.cancel(), () => undefined)
            await new Promise((resolve) => setTimeout(resolve, 300))
            controller.abort()
            await sent
            return BigInt(Date.now()) * 1_000_000n
          }
          // A Batch whose pages this Engine never runs, so that its events stream until it is cancelled.
          const submitted = await fetch(`http://127.0.0.1:${port}/v1/batch`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ urls: ["https://example.com/"] })
          })
          const { data } = decodeBatch(await submitted.json())
          const streamLeftAt = await leave(`/v1/jobs/${data.id}/events`)
          // A Fetch whose body comes only in part before its client goes, so that it is left before any answer.
          await new Promise<void>((resolve) => {
            const sent = request(`http://127.0.0.1:${port}/v1/fetch`, {
              method: "POST",
              headers: { ...headers, "content-type": "application/json", "content-length": "1000" }
            })
            sent.on("error", () => resolve())
            sent.on("close", () => resolve())
            sent.write("{")
            setTimeout(() => sent.destroy(), 300)
          })
          await new Promise((resolve) => setTimeout(resolve, 300))
          return streamLeftAt
        })
      }).pipe(Effect.provide(Layer.provideMerge(listening, Layer.merge(idleEngine, telemetry))), Effect.scoped)
      const { logs, spans } = exported(collector.received)
      const route = (name: string) => spans.find((span) => valueOf(span.attributes, "http.route") === name)

      const submit = route("/v1/batch")
      assert.strictEqual(submit?.traceId, traceId)
      assert.strictEqual(submit?.parentSpanId, callerSpan)

      // A stream's span ends with the stream, once its client left, not as its answer began, and is no failure.
      const follow = route("/v1/jobs/:id/events")
      assert.isTrue(BigInt(follow?.endTimeUnixNano ?? "0") >= left - 50_000_000n)
      assert.strictEqual(follow?.status.code, 0)
      assert.strictEqual(valueOf(follow?.attributes ?? [], "effect.fiber.interrupted"), "true")

      // A Fetch its client left before it answered gets the status a client that left gets, as Effect gives it.
      const fetched = route("/v1/fetch")
      assert.strictEqual(valueOf(fetched?.attributes ?? [], "http.response.status_code"), "499")
      // An interrupted span, as Effect's own was: no failure, and no answer in an exception.
      assert.strictEqual(fetched?.status.code, 0)
      assert.strictEqual(valueOf(fetched?.attributes ?? [], "effect.fiber.interrupted"), "true")
      const line = logs.find((log) => log.spanId === fetched?.spanId)
      assert.strictEqual(valueOf(line?.attributes ?? [], "http.status"), "499")
    }).pipe(Effect.scoped, isolated))

  it.effect("starts a trace of its own for a request without the key, whatever trace it names or span it runs in", () =>
    Effect.gen(function*() {
      const { collector, telemetry } = yield* collected
      // A trace each request names, by each header Effect reads one from, with and without the key.
      const noKey = { trace: "1a2b3c4d5e6f708192a3b4c5d6e7f801", span: "1a2b3c4d5e6f7081" }
      const wrongKey = { trace: "2a2b3c4d5e6f708192a3b4c5d6e7f802", span: "2a2b3c4d5e6f7082" }
      const inB3 = { trace: "3a2b3c4d5e6f708192a3b4c5d6e7f803", span: "3a2b3c4d5e6f7083" }
      const inB3Headers = { trace: "4a2b3c4d5e6f708192a3b4c5d6e7f804", span: "4a2b3c4d5e6f7084" }
      const withKey = { trace: "5a2b3c4d5e6f708192a3b4c5d6e7f805", span: "5a2b3c4d5e6f7085" }
      const refusedNamed = [noKey, wrongKey, inB3, inB3Headers]
      const sent: ReadonlyArray<Readonly<Record<string, string>>> = [
        { traceparent: `00-${noKey.trace}-${noKey.span}-01` },
        { authorization: "Bearer not-the-key", traceparent: `00-${wrongKey.trace}-${wrongKey.span}-01` },
        { b3: `${inB3.trace}-${inB3.span}-1` },
        { "x-b3-traceid": inB3Headers.trace, "x-b3-spanid": inB3Headers.span, "x-b3-sampled": "1" },
        { authorization: `Bearer ${key}`, traceparent: `00-${withKey.trace}-${withKey.span}-01` }
      ]
      // The listener runs inside a span, as an Engine run in one would, which Effect takes for a parent unless told not to.
      const { answered, around } = yield* Effect.gen(function*() {
        const port = yield* listenerPort
        const span = yield* Effect.currentSpan
        const statuses = yield* Effect.promise(() =>
          Promise.all(sent.map(async (headers) => {
            const response = await fetch(`http://127.0.0.1:${port}/v1/health`, { headers })
            await response.text()
            return response.status
          }))
        )
        return { answered: statuses, around: span.traceId }
      }).pipe(
        Effect.provide(Layer.provideMerge(listening, Layer.merge(idleEngine, telemetry))),
        Effect.scoped,
        Effect.withSpan("test.around")
      )
      assert.deepStrictEqual(answered, [401, 401, 401, 401, 200])
      const { spans, text } = exported(collector.received)

      // Each request without the key has a root span, of a trace neither a request nor the span around it named.
      const refused = spans.filter((span) => valueOf(span.attributes, "http.response.status_code") === "401")
      assert.strictEqual(refused.length, refusedNamed.length)
      for (const span of refused) {
        assert.notInclude([...refusedNamed, withKey].map(({ trace }) => trace), span.traceId)
        assert.notStrictEqual(span.traceId, around)
        assert.isUndefined(span.parentSpanId)
      }
      // Nothing exported, a log line's trace included, holds a trace or span a request without the key named.
      for (const { trace, span } of refusedNamed) {
        assert.notInclude(text, trace)
        assert.notInclude(text, span)
      }

      // The request with the key joins the trace it names.
      const joined = spans.find((span) => valueOf(span.attributes, "http.response.status_code") === "200")
      assert.strictEqual(joined?.traceId, withKey.trace)
      assert.strictEqual(joined?.parentSpanId, withKey.span)
    }).pipe(Effect.scoped, isolated))

  it.effect("records a HEAD under its GET's route, and a request no route serves with no route", () =>
    Effect.gen(function*() {
      const { collector, telemetry } = yield* collected
      yield* withHandler(async (handler) => {
        for (const sent of [{ path: "/v1/health", method: "HEAD" }, { path: "/v1/nowhere", method: "POST" }]) {
          const response = await handler(requestOf(sent))
          await response.text()
        }
      }, telemetry)
      const { logs, spans } = exported(collector.received)
      const byMethod = (method: string) =>
        spans.find((span) => valueOf(span.attributes, "http.request.method") === method)
      const head = byMethod("HEAD")
      const unserved = byMethod("POST")
      assert.isDefined(head, "the HEAD's span")
      assert.isDefined(unserved, "the POST's span")
      assert.strictEqual(valueOf(head?.attributes ?? [], "http.route"), "/v1/health")
      assert.strictEqual(valueOf(head?.attributes ?? [], "http.response.status_code"), "200")
      assert.isUndefined(valueOf(unserved?.attributes ?? [], "http.route"))
      assert.isUndefined(valueOf(unserved?.attributes ?? [], "url.path"))
      assert.strictEqual(valueOf(unserved?.attributes ?? [], "http.response.status_code"), "404")
      // Each answer's log line holds its method and status, and the route only where one was found.
      const lineOf = (span: typeof head) => logs.find((log) => log.spanId === span?.spanId)?.attributes ?? []
      assert.deepStrictEqual(
        ["http.method", "http.route", "http.status"].map((name) => valueOf(lineOf(head), name)),
        ["HEAD", "/v1/health", "200"]
      )
      assert.deepStrictEqual(
        ["http.method", "http.route", "http.status"].map((name) => valueOf(lineOf(unserved), name)),
        ["POST", undefined, "404"]
      )
    }).pipe(Effect.provide(idleEngine), Effect.scoped, isolated))

  it.effect("joins the trace a request with the server's key names, and starts its own for one with no key", () =>
    Effect.gen(function*() {
      const { collector, telemetry } = yield* collected
      const serverKey = Redacted.value(makeEngineKey())
      const access = { key: Redacted.make(key), serverKey: Redacted.make(serverKey) }
      const withServerKey = { trace: "6a2b3c4d5e6f708192a3b4c5d6e7f806", span: "6a2b3c4d5e6f7086" }
      const withNone = { trace: "7a2b3c4d5e6f708192a3b4c5d6e7f807", span: "7a2b3c4d5e6f7087" }
      const answered = yield* withHandler(
        async (handler) => {
          const statuses: Array<number> = []
          for (
            const [authorization, named] of [[`Bearer ${serverKey}`, withServerKey], [null, withNone]] as const
          ) {
            const response = await handler(requestOf({
              path: "/v1/health",
              authorization,
              headers: { traceparent: `00-${named.trace}-${named.span}-01` }
            }))
            await response.text()
            statuses.push(response.status)
          }
          return statuses
        },
        telemetry,
        access
      )
      assert.deepStrictEqual(answered, [200, 401])
      const { spans, text } = exported(collector.received)
      const joined = spans.find((span) => valueOf(span.attributes, "http.response.status_code") === "200")
      assert.strictEqual(joined?.traceId, withServerKey.trace)
      assert.strictEqual(joined?.parentSpanId, withServerKey.span)
      const refused = spans.find((span) => valueOf(span.attributes, "http.response.status_code") === "401")
      assert.isDefined(refused, "the refused request's span")
      assert.isUndefined(refused?.parentSpanId)
      assert.notInclude(text, withNone.trace)
      assert.notInclude(text, serverKey)
    }).pipe(Effect.provide(idleEngine), Effect.scoped, isolated))

  it.effect("with the key off, joins the trace a request it admits names, and starts its own for one with an Origin", () =>
    Effect.gen(function*() {
      const { collector, telemetry } = yield* collected
      const admitted = { trace: "8a2b3c4d5e6f708192a3b4c5d6e7f808", span: "8a2b3c4d5e6f7088" }
      const fromPage = { trace: "9a2b3c4d5e6f708192a3b4c5d6e7f809", span: "9a2b3c4d5e6f7089" }
      const answered = yield* withHandler(
        async (handler) => {
          const statuses: Array<number> = []
          for (const [origin, named] of [[undefined, admitted], ["https://page.example", fromPage]] as const) {
            const response = await handler(requestOf({
              path: "/v1/health",
              authorization: null,
              headers: {
                traceparent: `00-${named.trace}-${named.span}-01`,
                ...(origin === undefined ? {} : { origin })
              }
            }))
            await response.text()
            statuses.push(response.status)
          }
          return statuses
        },
        telemetry,
        { key: Redacted.make(key), authentication: "off" }
      )
      assert.deepStrictEqual(answered, [200, 400])
      const { spans, text } = exported(collector.received)
      const joined = spans.find((span) => valueOf(span.attributes, "http.response.status_code") === "200")
      assert.strictEqual(joined?.traceId, admitted.trace)
      assert.strictEqual(joined?.parentSpanId, admitted.span)
      const refused = spans.find((span) => valueOf(span.attributes, "http.response.status_code") === "400")
      assert.isDefined(refused, "the refused request's span")
      assert.isUndefined(refused?.parentSpanId)
      assert.notInclude(text, fromPage.trace)
    }).pipe(Effect.provide(idleEngine), Effect.scoped, isolated))

  it.effect("writes each answer's log line with its route and no URL, with no collector", () =>
    Effect.gen(function*() {
      const { lines, layer: logged } = keptLines()
      const answered = yield* withHandler(async (handler) => {
        const statuses: Array<number> = []
        for (const { method, sent } of withParameters) {
          const response = await handler(requestOf({ path: sent, method }))
          await response.text()
          statuses.push(response.status)
        }
        return statuses
      }, logged)
      withParameters.forEach(({ method, route }, index) => {
        const line = lines.find((entry) =>
          entry.includes("Sent HTTP response") && entry.includes(`"http.route":"${route}"`)
          && entry.includes(`"http.method":"${method}"`)
        )
        assert.isDefined(line, `${method} ${route}`)
        assert.include(line ?? "", `"http.status":${answered[index]}`, `${method} ${route}`)
      })
      const everything = lines.join("\n")
      assert.notInclude(everything, "http.url")
      for (const secret of secrets) assert.notInclude(everything, secret)
    }).pipe(Effect.provide(idleEngine)))

  it.effect("writes nothing of a refused target's user info or query, to its log or its collector", () =>
    Effect.gen(function*() {
      const { collector, telemetry } = yield* collected
      // The test's own logger beside the telemetry's, which exports each line to the collector.
      const { lines, layer: logged } = keptLines({ besideOthers: true })
      const userInfo = `${userName}:${password}@`
      const answered = yield* Effect.gen(function*() {
        const port = yield* listenerPort
        const targets = [
          // In absolute form, which the Engine refuses with the key.
          `http://${userInfo}127.0.0.1:${port}/v1/health?token=${token}`,
          // A path whose start reads as a URL's authority would, which the Engine serves nothing at.
          `//${userInfo}example.test/v1/health?token=${token}`
        ]
        const statusLines: Array<string> = []
        for (const target of targets) {
          for (const authorization of [`Authorization: Bearer ${key}\r\n`, ""]) {
            const answer = yield* answerTo(
              "127.0.0.1",
              port,
              `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n${authorization}\r\n`
            )
            statusLines.push(answer.statusLine)
          }
        }
        return statusLines
      }).pipe(
        Effect.provide(
          Layer.provideMerge(listening, Layer.merge(idleEngine, Layer.provideMerge(logged, telemetry)))
        ),
        Effect.scoped
      )
      assert.deepStrictEqual(answered, [
        "HTTP/1.1 400 Bad Request",
        "HTTP/1.1 401 Unauthorized",
        "HTTP/1.1 404 Not Found",
        "HTTP/1.1 401 Unauthorized"
      ])
      const statuses = ["400", "401", "401", "404"]
      const { logs, spans, text } = exported(collector.received)

      // Each answer has its span and its log line, kept and exported, with its method and its status.
      assert.sameMembers(spans.map((span) => valueOf(span.attributes, "http.response.status_code")), statuses)
      assert.isTrue(spans.every((span) => valueOf(span.attributes, "http.request.method") === "GET"))
      const sent = logs.filter((log) => log.body.stringValue === "Sent HTTP response")
      assert.sameMembers(sent.map((log) => valueOf(log.attributes, "http.status")), statuses)
      assert.isTrue(sent.every((log) => valueOf(log.attributes, "http.method") === "GET"))
      const kept = lines.filter((line) => line.includes("Sent HTTP response"))
      assert.sameMembers(kept.map((line) => /"http\.status":(\d+)/.exec(line)?.[1]), statuses)
      assert.isTrue(kept.every((line) => line.includes(`"http.method":"GET"`)))

      // A route a line names is a route's pattern, never the path the target wrote.
      const everything = `${lines.join("\n")}\n${text}`
      for (const secret of secrets) assert.notInclude(everything, secret)
      assert.notInclude(everything, "example.test")
    }).pipe(Effect.scoped, isolated))

  it.effect("records no origin for a request that names none, as an HTTP/1.0 one may, rather than make one up", () =>
    Effect.gen(function*() {
      const { collector, telemetry } = yield* collected
      const answer = yield* Effect.gen(function*() {
        const port = yield* listenerPort
        return yield* answerTo("127.0.0.1", port, `GET /v1/health HTTP/1.0\r\nAuthorization: Bearer ${key}\r\n\r\n`)
      }).pipe(Effect.provide(Layer.provideMerge(listening, Layer.merge(idleEngine, telemetry))), Effect.scoped)
      assert.match(answer.statusLine, /^HTTP\/1\.[01] 200 /)
      const span = exported(collector.received).spans.find((found) =>
        valueOf(found.attributes, "http.route") === "/v1/health"
      )
      assert.isDefined(span, "the request's server span")
      assert.strictEqual(valueOf(span?.attributes ?? [], "url.path"), "/v1/health")
      assert.isUndefined(valueOf(span?.attributes ?? [], "url.full"))
    }).pipe(Effect.scoped, isolated))
})
