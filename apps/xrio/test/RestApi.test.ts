// SPDX-License-Identifier: AGPL-3.0-only
import { assert, layer } from "@effect/vitest"
import {
  BatchEventResponse,
  BatchResponse,
  ErrorBody,
  FetchUrlsResponse,
  HealthResponse,
  maxBatchUrls,
  maxQuotedKeyLength,
  maxRequestBodyBytes,
  openApiPath,
  RestApi
} from "@xrio/contract"
import { type Batcher, type Fetcher, Telemetry } from "@xrio/engine"
import { isolated, makeCollector } from "@xrio/engine/test/Collector"
import { Effect, Layer, Redacted, Schema } from "effect"
import { HttpRouter } from "effect/http"
import { OpenApi } from "effect/http-api"
import * as Server from "../src/Server.ts"
import { idleEngine, idleEngineWith } from "./IdleEngine.ts"
import { decoder, jsonOf, key, requestOf, send, serverEvents, withHandler } from "./RestClient.ts"

const decodeError = decoder(ErrorBody)
const decodeBatch = decoder(BatchResponse)

/** The error an answer gives, with its status. */
const refusalOf = (path: string, body: unknown, headers?: Readonly<Record<string, string>>) =>
  Effect.map(send({ path, body, ...(headers === undefined ? {} : { headers }) }), (answered) => ({
    status: answered.status,
    error: decodeError(jsonOf(answered)).error
  }))

/** The spans a collector received, as OTLP/HTTP's JSON writes them: each with its name, attributes and status. */
const exportedSpans = (received: ReadonlyArray<{ readonly path: string; readonly body: string }>) =>
  received.filter((sent) => sent.path === "/v1/traces").flatMap((sent) =>
    decodeTraces(JSON.parse(sent.body)).resourceSpans.flatMap((resource) =>
      resource.scopeSpans.flatMap((scope) => scope.spans)
    )
  )

const decodeTraces = Schema.decodeUnknownSync(Schema.Struct({
  resourceSpans: Schema.Array(Schema.Struct({
    scopeSpans: Schema.Array(Schema.Struct({
      spans: Schema.Array(Schema.Struct({
        name: Schema.String,
        attributes: Schema.Array(
          Schema.Struct({ key: Schema.String, value: Schema.Struct({ stringValue: Schema.optional(Schema.String) }) })
        ),
        status: Schema.Struct({ code: Schema.Number, message: Schema.optional(Schema.String) })
      }))
    }))
  }))
}))

/** A Batch of one URL as JSON of `length` characters, padded with the spaces JSON allows between its tokens. */
const batchBodyOf = (length: number) => {
  const json = JSON.stringify({ urls: ["https://example.com/"], mode: "auto" })
  return `${json.slice(0, -1)}${" ".repeat(length - json.length)}}`
}

layer(idleEngine)("The REST API", (it) => {
  it.effect("answers its health as a result, with a meta of its request's id alone", () =>
    Effect.gen(function*() {
      const answered = yield* send({ path: "/v1/health" })
      assert.strictEqual(answered.status, 200)
      const health = decoder(HealthResponse)(jsonOf(answered))
      assert.deepStrictEqual(health.data, { status: "ok" })
      assert.isNotEmpty(health.meta.requestId)
    }))

  it.effect("refuses a Fetch with a field it does not take, nested ones included, with invalid_request naming it", () =>
    Effect.gen(function*() {
      for (
        const [body, field] of [
          [{ url: "https://example.com/", timeout: 30_000 }, `["timeout"]`],
          [
            { url: "https://example.com/", waitFor: { type: "selector", selector: "main", visibel: true } },
            `["waitFor"]["visibel"]`
          ],
          [
            { urls: ["https://example.com/"], actions: [{ type: "click", selector: "#more", button: "right" }] },
            `["actions"][0]["button"]`
          ],
          [{ urls: ["https://example.com/"], url: "https://example.com/" }, `["url"]`]
        ] as const
      ) {
        const refused = yield* refusalOf("/v1/fetch", body)
        assert.strictEqual(refused.status, 400)
        assert.strictEqual(refused.error.type, "invalid_request")
        assert.include(refused.error.message, field)
        assert.isNotEmpty(refused.error.requestId ?? "")
      }
    }))

  it.effect("quotes a long unknown key cut, as the contract's decoders do, naming only the request's own problem", () =>
    Effect.gen(function*() {
      const long = "k".repeat(1_000)
      for (const body of [{ url: "https://example.com/", [long]: 1 }, { urls: ["https://example.com/"], [long]: 1 }]) {
        const refused = yield* refusalOf("/v1/fetch", body)
        assert.strictEqual(
          refused.error.message,
          `Expected no excess property\n  at ["${"k".repeat(maxQuotedKeyLength)}" [cut: 744 more characters left out]]`
        )
      }
      // A Fetch of one URL is refused for its own field alone, with nothing of a Fetch of several.
      assert.strictEqual(
        (yield* refusalOf("/v1/fetch", { url: "https://example.com/", timeout: 1 })).error.message,
        `Expected no excess property\n  at ["timeout"]`
      )
    }))

  it.effect("exports the span of a Fetch refused for a field named as a URL, and nothing of the URL's secrets", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const named = "https://reader:PASSWORDSECRET5521@shop.example/rivers?token=QUERYSECRET7310#FRAGMENTSECRET9046"
      const telemetry = Telemetry.layer({
        collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      }).pipe(
        Layer.orDie
      )
      // Disposing of the handler closes the telemetry it ran with, which sends what it holds.
      const answered = yield* withHandler(async (handler) => {
        const response = await handler(
          requestOf({ path: "/v1/fetch", body: { url: "https://example.com/", [named]: 1 } })
        )
        return { status: response.status, body: await response.json() }
      }, telemetry)
      assert.deepStrictEqual([answered.status, decodeError(answered.body).error.type], [400, "invalid_request"])
      // The operation's span, the one of the request the answer names, failed with the refusal: the loop below
      // checks that nothing sent holds a secret.
      const requestId = decodeError(answered.body).error.requestId
      const span = exportedSpans(collector.received).find((exported) =>
        exported.name === "RestApi.fetch"
        && exported.attributes.some((attribute) =>
          attribute.key === "request.id" && attribute.value.stringValue === requestId
        )
      )
      assert.strictEqual(span?.status.code, 2)
      assert.isTrue(span?.status.message?.startsWith("Expected no excess property"), span?.status.message)
      const everything = collector.received.map((sent) => sent.body).join("\n")
      for (const secret of ["QUERYSECRET7310", "FRAGMENTSECRET9046", "PASSWORDSECRET5521", "?token"]) {
        assert.notInclude(everything, secret)
        assert.notInclude(JSON.stringify(answered.body), secret)
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("refuses a Batch with a field it does not take, or a Screenshot, with invalid_request naming it", () =>
    Effect.gen(function*() {
      for (
        const [body, field] of [
          [{ urls: ["https://example.com/"], retryRules: { tries: 2 } }, `["retryRules"]["tries"]`],
          [{ urls: ["https://example.com/"], screenshot: {} }, `["screenshot"]`]
        ] as const
      ) {
        const refused = yield* refusalOf("/v1/batch", body)
        assert.strictEqual(refused.status, 400)
        assert.strictEqual(refused.error.type, "invalid_request")
        assert.include(refused.error.message, field)
      }
    }))

  it.effect("refuses a body that is no JSON, or no request, with invalid_request", () =>
    Effect.gen(function*() {
      for (const [path, body] of [["/v1/fetch", "{"], ["/v1/fetch", "[]"], ["/v1/batch", "null"]] as const) {
        const refused = yield* refusalOf(path, body)
        assert.deepStrictEqual([refused.status, refused.error.type], [400, "invalid_request"], `${path} ${body}`)
      }
      const tooMany = yield* refusalOf("/v1/batch", {
        urls: Array.from({ length: maxBatchUrls + 1 }, (_, index) => `https://example.com/${index}`)
      })
      assert.deepStrictEqual([tooMany.status, tooMany.error.type], [400, "invalid_request"])
    }))

  it.effect("refuses a body longer than the REST API reads with invalid_request, and reads one at the bound", () =>
    Effect.gen(function*() {
      const refused = yield* refusalOf("/v1/batch", batchBodyOf(maxRequestBodyBytes + 1))
      assert.deepStrictEqual([refused.status, refused.error.type], [400, "invalid_request"])
      assert.include(refused.error.message, "longer than")
      const taken = yield* send({ path: "/v1/batch", body: batchBodyOf(maxRequestBodyBytes) })
      assert.strictEqual(taken.status, 202)
    }))

  it.effect("refuses a body of a type other than JSON with invalid_request, and takes JSON's type with its parameters", () =>
    Effect.gen(function*() {
      const body = JSON.stringify({ url: "http://10.0.0.1/" })
      for (const type of ["text/plain", "application/x-www-form-urlencoded", "application/jsonx"]) {
        const refused = yield* refusalOf("/v1/fetch", body, { "content-type": type })
        assert.deepStrictEqual([refused.status, refused.error.type], [400, "invalid_request"], type)
      }
      // Without the key, it is refused for that first, so that a client without it learns nothing of the rest.
      for (
        const sent of [
          { headers: { "content-type": "text/plain" } },
          { body: batchBodyOf(maxRequestBodyBytes + 1) },
          { body: { url: "https://example.com/", visibel: true } }
        ]
      ) {
        const answered = yield* send({ path: "/v1/fetch", body, authorization: null, ...sent })
        assert.strictEqual(answered.status, 401)
      }
      // Read as JSON, this one is refused for what it asks.
      const read = yield* refusalOf("/v1/fetch", body, { "content-type": "Application/JSON; charset=utf-8" })
      assert.deepStrictEqual([read.status, read.error.type], [403, "forbidden_target"])
    }))

  it.effect("reads no type of a request that has no body, as the health request", () =>
    Effect.gen(function*() {
      const answered = yield* send({ path: "/v1/health", headers: { "content-type": "text/plain" } })
      assert.strictEqual(answered.status, 200)
    }))

  it.effect("refuses a Last-Event-ID that is no number with invalid_request", () =>
    Effect.gen(function*() {
      const submitted = decodeBatch(
        jsonOf(yield* send({ path: "/v1/batch", body: { urls: ["https://example.com/"] } }))
      )
      const answered = yield* send({
        path: `/v1/jobs/${submitted.data.id}/events`,
        headers: { "last-event-id": "seven" }
      })
      assert.deepStrictEqual([answered.status, decodeError(jsonOf(answered)).error.type], [400, "invalid_request"])
    }))

  it.effect("takes a header it does not name, as a transport's, and refuses the request for what it is", () =>
    Effect.gen(function*() {
      const refused = yield* refusalOf("/v1/fetch", { url: "http://10.0.0.1/" }, {
        "x-request-id": "from a proxy",
        "x-forwarded-for": "192.0.2.1"
      })
      assert.deepStrictEqual([refused.status, refused.error.type], [403, "forbidden_target"])
    }))

  it.effect("refuses with forbidden_target a Fetch of a private, loopback, link-local or cloud metadata address", () =>
    Effect.gen(function*() {
      for (
        const url of [
          "http://10.0.0.1/",
          "http://192.168.1.1/admin",
          "http://127.0.0.1:8080/",
          "http://[::1]/",
          "http://169.254.169.254/latest/meta-data/",
          "http://[fe80::1]/"
        ]
      ) {
        const refused = yield* refusalOf("/v1/fetch", { url })
        assert.deepStrictEqual([refused.status, refused.error.type], [403, "forbidden_target"], url)
        // Refused before any attempt began, so it carries no meta.
        assert.isUndefined(decodeError(jsonOf(yield* send({ path: "/v1/fetch", body: { url } }))).meta)
      }
    }))

  it.effect("answers a Fetch of several URLs with each page's error, a result whose meta is its request's id alone", () =>
    Effect.gen(function*() {
      const answered = yield* send({
        path: "/v1/fetch",
        body: { urls: ["http://10.0.0.1/", "http://169.254.169.254/"] }
      })
      assert.strictEqual(answered.status, 200)
      const { data, meta } = decoder(FetchUrlsResponse)(jsonOf(answered))
      assert.deepStrictEqual(
        data.pages.map((page) => page.status === "failed" ? [page.url, page.error.type] : [page.url, page.status]),
        [["http://10.0.0.1/", "forbidden_target"], ["http://169.254.169.254/", "forbidden_target"]]
      )
      assert.deepStrictEqual(Object.keys(meta), ["requestId"])
      // Each page has an id of its own, apart from the request's.
      assert.notInclude(data.pages.map((page) => page.status === "failed" ? page.error.requestId : ""), meta.requestId)
    }))

  it.effect("refuses a Fetch of several URLs whose pages share an option no page can take, as a whole", () =>
    Effect.gen(function*() {
      const refused = yield* refusalOf("/v1/fetch", {
        urls: ["https://example.com/", "https://example.org/"],
        mode: "http",
        waitFor: { type: "networkQuiet" }
      })
      assert.deepStrictEqual([refused.status, refused.error.type], [400, "invalid_request"])
    }))

  it.effect("submits a Batch, reads it, cancels it and follows its events to its end", () =>
    Effect.gen(function*() {
      const submitted = yield* send({
        path: "/v1/batch",
        body: { urls: ["https://example.com/", "https://example.org/"] }
      })
      assert.strictEqual(submitted.status, 202)
      const batch = decodeBatch(jsonOf(submitted))
      // The job queue runs no page here, so both wait.
      assert.deepStrictEqual([batch.data.status, batch.data.pages.total, batch.data.pages.queued], ["running", 2, 2])
      assert.deepStrictEqual(Object.keys(batch.meta), ["requestId"])

      const read = yield* send({ path: `/v1/jobs/${batch.data.id}` })
      assert.strictEqual(read.status, 200)
      const readBatch = decodeBatch(jsonOf(read))
      assert.strictEqual(readBatch.data.id, batch.data.id)
      assert.notStrictEqual(readBatch.meta.requestId, batch.meta.requestId)

      const cancelled = yield* send({ path: `/v1/jobs/${batch.data.id}`, method: "DELETE" })
      assert.strictEqual(cancelled.status, 200)
      assert.deepStrictEqual(
        [decodeBatch(jsonOf(cancelled)).data.status, decodeBatch(jsonOf(cancelled)).data.pages.cancelled],
        ["cancelled", 2]
      )

      // Recorded, the Batch's end is read at once, and the stream ends with it.
      const events = yield* send({ path: `/v1/jobs/${batch.data.id}/events` })
      assert.strictEqual(events.status, 200)
      assert.include(events.headers.get("content-type") ?? "", "text/event-stream")
      const [ended, ...more] = serverEvents(events.text)
      assert.deepStrictEqual([ended?.id, ended?.event, more], ["1", "batchEnded", []])
      // Each event's data is a result as every other, the event in data and the following request's id in meta.
      const { data, meta } = decoder(BatchEventResponse)(ended?.data)
      assert.deepStrictEqual(data, { type: "batchEnded", sequence: 1, status: "cancelled" })
      assert.notInclude([batch.meta.requestId, readBatch.meta.requestId], meta.requestId)
      // A follower that saw it gets nothing after it.
      const resumed = yield* send({ path: `/v1/jobs/${batch.data.id}/events`, headers: { "last-event-id": "1" } })
      assert.strictEqual(resumed.status, 200)
      assert.include(resumed.headers.get("content-type") ?? "", "text/event-stream")
      assert.deepStrictEqual(serverEvents(resumed.text), [])
    }))

  it.effect("answers not_found for a job there is not, on each of its routes", () =>
    Effect.gen(function*() {
      for (
        const [path, method] of [["/v1/jobs/none", "GET"], ["/v1/jobs/none/events", "GET"], [
          "/v1/jobs/none",
          "DELETE"
        ]] as const
      ) {
        const answered = yield* send({ path, method })
        assert.strictEqual(answered.status, 404, `${method} ${path}`)
        assert.strictEqual(decodeError(jsonOf(answered)).error.type, "not_found")
      }
    }))

  it.effect("serves no route its OpenAPI document leaves out, and leaves out none it serves", () =>
    Effect.gen(function*() {
      const services = yield* Effect.context<Fetcher.Fetcher | Batcher.Batcher>()
      const added: Array<string> = []
      const recording = Effect.map(HttpRouter.make, (router): HttpRouter.HttpRouter => ({
        ...router,
        add: (method, path, handler, options) => {
          added.push(`${method} ${path}`)
          return router.add(method, path, handler, options)
        },
        addAll: (routes) => {
          for (const route of routes) added.push(`${route.method} ${route.path}`)
          return router.addAll(routes)
        }
      }))
      yield* Layer.build(
        Server.routes(Redacted.make(key)).pipe(
          Layer.provide(Layer.effect(HttpRouter.HttpRouter, recording)),
          Layer.provide(Layer.succeedContext(services))
        )
      )
      const documented = Object.entries(OpenApi.fromApi(RestApi).paths).flatMap(([path, item]) =>
        Object.keys(item).map((method) => `${method.toUpperCase()} ${path.replaceAll(/\{(\w+)\}/g, ":$1")}`)
      )
      // Beside the operations, the document itself among them: the answer for every path the Engine does not serve.
      assert.sameMembers(added, [...documented, "* /*"])
      assert.include(documented, `GET ${openApiPath}`)
    }).pipe(Effect.scoped))

  it.effect("serves the OpenAPI document of the REST API, made from the definitions it decodes with", () =>
    Effect.gen(function*() {
      const answered = yield* send({ path: openApiPath })
      assert.strictEqual(answered.status, 200)
      assert.deepStrictEqual(jsonOf(answered), OpenApi.fromApi(RestApi))
      // As every route, it needs the key.
      assert.strictEqual((yield* send({ path: openApiPath, authorization: null })).status, 401)
    }))
})

layer(idleEngineWith({ minFreeBytes: Number.MAX_SAFE_INTEGER }))(
  "The REST API on a disk with too little room",
  (it) => {
    it.effect("answers a Batch the Engine cannot keep with internal, in the contract's shape, with its request's id", () =>
      Effect.gen(function*() {
        const refused = yield* refusalOf("/v1/batch", { urls: ["https://example.com/"] })
        assert.deepStrictEqual([refused.status, refused.error.type, refused.error.retryable], [500, "internal", false])
        assert.isNotEmpty(refused.error.requestId ?? "")
      }))
  }
)

layer(idleEngineWith({ keepEndedForMs: 0 }))("The REST API keeping no ended job", (it) => {
  it.effect("answers a cancel with the Batch as cancelled, though reading it after finds nothing", () =>
    Effect.gen(function*() {
      const submitted = decodeBatch(
        jsonOf(yield* send({ path: "/v1/batch", body: { urls: ["https://example.com/"] } }))
      )
      const cancelled = yield* send({ path: `/v1/jobs/${submitted.data.id}`, method: "DELETE" })
      assert.strictEqual(cancelled.status, 200)
      assert.deepStrictEqual(
        [decodeBatch(jsonOf(cancelled)).data.status, decodeBatch(jsonOf(cancelled)).data.pages.cancelled],
        ["cancelled", 1]
      )
      assert.strictEqual((yield* send({ path: `/v1/jobs/${submitted.data.id}` })).status, 404)
    }))
})
