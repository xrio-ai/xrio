// SPDX-License-Identifier: AGPL-3.0-only
import { assert, layer } from "@effect/vitest"
import { Browser } from "@xrio-ai/driver"
import { Batcher, Crawler, type Fetcher, JobQueue, Jobs, Storage, Telemetry } from "@xrio-ai/engine"
import { isolated, makeCollector } from "@xrio-ai/engine/test/Collector"
import { crawlWebhooks } from "@xrio-ai/engine/test/CrawlWebhooks"
import { macosOnLinux } from "@xrio-ai/engine/test/OsRefusals"
import { Context, Effect, Layer, Redacted, Schema, Stream } from "effect"
import { Base64Url } from "effect/encoding"
import { HttpRouter } from "effect/http"
import { OpenApi } from "effect/http-api"
import {
  batchCursor,
  BatchPartResponse,
  BatchRequest,
  BatchResponse,
  CrawlResponse,
  ErrorBody,
  type FetchResponse,
  FetchUrlsResponse,
  HealthResponse,
  HttpUrl,
  JobEventResponse,
  JobId,
  JobPartResponse,
  JobResponse,
  maxBatchPartBytes,
  maxBatchUrls,
  maxFetchUrls,
  maxQuotedKeyLength,
  maxRequestBodyBytes,
  openApiPath,
  RestApi
} from "xrio-contract"
import * as Mcp from "../src/Mcp.ts"
import * as Server from "../src/Server.ts"
import { headedToLaunch, idleEngine, idleEngineWith, sandboxRefusedWhenHeaded } from "./IdleEngine.ts"
import { decoder, jsonOf, key, partsOf, requestOf, send, sendAndCut, serverEvents, withHandler } from "./RestClient.ts"

/** The type every JSON answer the Engine sends its clients is sent with, written out rather than read from the server. */
const utf8Json = "application/json; charset=utf-8"

const decodeError = decoder(ErrorBody)
const decodeBatch = decoder(BatchResponse)
const decodeCrawl = decoder(CrawlResponse)
const decodeJob = decoder(JobResponse)

/** The error an answer gives, with its status. */
const refusalOf = (path: string, body: unknown, headers?: Readonly<Record<string, string>>) =>
  Effect.map(send({ path, body, ...(headers === undefined ? {} : { headers }) }), (answered) => ({
    status: answered.status,
    error: decodeError(jsonOf(answered)).error
  }))

const decodePages = decoder(BatchPartResponse)

/** The id of a Batch of `count` URLs, submitted through the REST API. */
const submitOf = (count: number) =>
  Effect.map(
    send({
      path: "/v1/batch",
      body: { urls: Array.from({ length: count }, (_, index) => `https://site${index}.example/`) }
    }),
    (answered) => decodeBatch(jsonOf(answered)).data.id
  )

/** The error a read of `batch`'s part after `cursor` gives, with its status. */
const refusalOfPart = (batch: string, cursor: string) =>
  refusalOf(`/v1/jobs/${batch}/pages?cursor=${encodeURIComponent(cursor)}`, undefined)

/** A page's result of `markdown`, as a Fetch that loaded it returns it. */
const loadedAs = (url: string, markdown: string): FetchResponse => ({
  data: { url, markdown },
  meta: {
    requestId: `request of ${url}`,
    status: 200,
    verdict: "ok",
    mode: "http",
    session: { id: "session-1", os: "windows" },
    cached: false,
    attempts: 1,
    timingsMs: { total: 100 },
    cost: { bytes: markdown.length, browserMs: 0 }
  }
})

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

  it.effect("exports the spans and log lines of a Crawl submitted and of one refused, with nothing of its URL's query or its rules", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const telemetry = Telemetry.layer({
        collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      }).pipe(Layer.orDie)
      const url = "https://shop.example/rivers?token=QUERYSECRET7310#FRAGMENTSECRET9046"
      const rules = { include: ["/INCLUDESECRET4482/*"], exclude: ["/EXCLUDESECRET6175"] }
      // Disposing of the handler closes the telemetry it ran with, which sends what it holds.
      const answered = yield* withHandler(async (handler) => {
        const submit = async (body: unknown) => {
          const response = await handler(requestOf({ path: "/v1/crawl", body }))
          return { status: response.status, body: await response.json() }
        }
        // One queued, which the job queue here runs no page of, and one its limit refuses, after its rules are read.
        return [await submit({ url, ...rules }), await submit({ url, ...rules, limit: 10_001 })]
      }, telemetry)
      assert.deepStrictEqual(answered.map(({ status }) => status), [202, 400])
      const spans = exportedSpans(collector.received).map((exported) => exported.name)
      assert.include(spans, "RestApi.crawl.submit")
      assert.include(spans, "Crawler.submitAndRead")
      const everything = collector.received.map((sent) => sent.body).join("\n")
      for (
        const secret of ["QUERYSECRET7310", "FRAGMENTSECRET9046", "?token", "INCLUDESECRET4482", "EXCLUDESECRET6175"]
      ) {
        assert.notInclude(everything, secret)
        assert.notInclude(JSON.stringify(answered[1]?.body), secret)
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

  it.effect("refuses a Fetch of several URLs whose pages share a country no Session can leave from, as a whole", () =>
    Effect.gen(function*() {
      // The Engine has no Proxy Source, so no Session can leave from a country. Each URL is one the Guard refuses
      // too, which a page refuses on its own: the request's refusal comes first, as `xrio fetch` gives it.
      const refused = yield* refusalOf("/v1/fetch", { urls: ["http://10.0.0.1/", "http://10.0.0.2/"], country: "US" })
      assert.deepStrictEqual([refused.status, refused.error.type, refused.error.message], [
        400,
        "invalid_request",
        "Cannot fetch from US: without a Proxy Source, Sessions leave from this machine"
      ])
    }))

  it.effect.skipIf(process.platform === "win32")(
    "refuses a Fetch of several URLs whose pages share an OS the Engine's browser cannot present, as a whole",
    () =>
      Effect.gen(function*() {
        // The stand-in browser is not Xrio Browser: it presents this machine alone. On Windows, Windows is this
        // machine's own.
        const os = yield* refusalOf("/v1/fetch", {
          urls: ["http://10.0.0.1/", "http://10.0.0.2/"],
          persona: { os: "windows" }
        })
        assert.deepStrictEqual([os.status, os.error.type], [400, "invalid_request"])
        assert.match(os.error.message, /^Cannot present windows: /)
      })
  )

  it.effect("refuses a Fetch of several URLs whose pages share a referer the Engine's browser cannot send, as a whole", () =>
    Effect.gen(function*() {
      // The stand-in browser is not Xrio Browser, on every machine: it sends no referer as a link's visit would.
      const referer = yield* refusalOf("/v1/fetch", {
        urls: ["http://10.0.0.1/", "http://10.0.0.2/"],
        referer: "https://example.com/"
      })
      assert.deepStrictEqual([referer.status, referer.error.type, referer.error.message], [
        400,
        "invalid_request",
        "A referer needs Xrio Browser: this browser would send it as no visit from a link does"
      ])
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
      const { data, meta } = decoder(JobEventResponse)(ended?.data)
      assert.deepStrictEqual(data, { type: "batchEnded", sequence: 1, status: "cancelled" })
      assert.notInclude([batch.meta.requestId, readBatch.meta.requestId], meta.requestId)
      // A follower that saw it, or names an event past it, gets the end again under its own id, and nothing else: a
      // stream of an ended Batch ends with it unless it fails, so a client tells it from a connection that was cut.
      for (const lastSeen of ["1", "2", String(Number.MAX_SAFE_INTEGER)]) {
        const resumed = yield* send({
          path: `/v1/jobs/${batch.data.id}/events`,
          headers: { "last-event-id": lastSeen }
        })
        assert.strictEqual(resumed.status, 200)
        assert.include(resumed.headers.get("content-type") ?? "", "text/event-stream")
        const again = serverEvents(resumed.text)
        assert.deepStrictEqual(again.map(({ event, id }) => [id, event]), [["1", "batchEnded"]], lastSeen)
        assert.deepStrictEqual(
          decoder(JobEventResponse)(again[0]?.data).data,
          { type: "batchEnded", sequence: 1, status: "cancelled" },
          lastSeen
        )
      }
    }))

  it.effect("submits a Crawl, reads it and its pages, cancels it and follows its events to its jobEnded, on the job routes", () =>
    Effect.gen(function*() {
      const submitted = yield* send({ path: "/v1/crawl", body: { url: "https://example.com/start", limit: 20 } })
      assert.strictEqual(submitted.status, 202)
      const crawl = decodeCrawl(jsonOf(submitted))
      // Queued as its start URL's page alone, which the job queue here runs no page of.
      assert.deepStrictEqual(
        [crawl.data.kind, crawl.data.status, crawl.data.limit, crawl.data.pages.total, crawl.data.pages.queued],
        ["crawl", "running", 20, 1, 1]
      )
      assert.deepStrictEqual(Object.keys(crawl.meta), ["requestId"])
      const path = `/v1/jobs/${crawl.data.id}`

      // The routes a Batch is read through give it as a Crawl, its kind named.
      const read = decodeJob(jsonOf(yield* send({ path })))
      assert.deepStrictEqual([read.data.kind, read.data.id], ["crawl", crawl.data.id])
      const pages = yield* send({ path: `${path}/pages` })
      // Streamed, and sent as JSON with its charset, as every JSON answer the Engine sends its clients.
      assert.strictEqual(pages.headers.get("content-type"), utf8Json)
      const part = decoder(JobPartResponse)(jsonOf(pages))
      assert.deepStrictEqual(part.data, {
        kind: "crawl",
        pages: [{ url: HttpUrl.make("https://example.com/start"), status: "queued", depth: 0 }]
      })

      const cancelled = yield* send({ path, method: "DELETE" })
      assert.strictEqual(cancelled.status, 200)
      const ended = decodeJob(jsonOf(cancelled)).data
      assert.deepStrictEqual(
        [ended.kind, ended.status, ended.kind === "crawl" ? ended.pages.cancelled : undefined],
        ["crawl", "cancelled", 1]
      )

      // A Crawl ends with jobEnded, which names its kind, and a follow at or past it is given that end again.
      for (const headers of [{}, { "last-event-id": "1" }, { "last-event-id": "5" }]) {
        const events = serverEvents((yield* send({ path: `${path}/events`, headers })).text)
        assert.deepStrictEqual(events.map(({ event, id }) => [id, event]), [["1", "jobEnded"]])
        assert.deepStrictEqual(decoder(JobEventResponse)(events[0]?.data).data, {
          type: "jobEnded",
          kind: "crawl",
          sequence: 1,
          status: "cancelled"
        })
      }
    }))

  it.effect("refuses a Crawl with a field it does not take, a Screenshot or rules it cannot follow, quoting none of its text", () =>
    Effect.gen(function*() {
      const url = "https://example.com/start?q=secret"
      for (
        const [body, words] of [
          [{ url, limt: 5 }, "a field the contract does not know"],
          [{ url, screenshot: {} }, "Screenshot"],
          [{ url, limit: 10_001 }, "10000"],
          [{ url: `https://example.com/${"a".repeat(8_000)}?q=secret` }, "longer than 8000"]
        ] as const
      ) {
        const { error, status } = yield* refusalOf("/v1/crawl", body)
        assert.deepStrictEqual([status, error.type], [400, "invalid_request"], JSON.stringify(body).slice(0, 80))
        assert.include(error.message, words)
        assert.notInclude(error.message, "secret")
      }
    }))

  it.effect("cuts a stream of a Batch that has not ended with no batchEnded, and gives the end to a follow after it", () =>
    Effect.gen(function*() {
      // The stand-in Engine runs no page, so the Batch stays queued until it is cancelled.
      const batch = decodeBatch(jsonOf(yield* send({ path: "/v1/batch", body: { urls: ["https://example.com/"] } })))
      const path = `/v1/jobs/${batch.data.id}/events`
      // A connection cut while the Batch runs has neither batchEnded nor failed: that is how a client tells a cut.
      const cut = yield* sendAndCut({ path }, 300)
      assert.strictEqual(cut.status, 200)
      // The client cut it while a read still waited: the stream was open, not ended.
      assert.isTrue(cut.cutWhileOpen)
      assert.deepStrictEqual(
        serverEvents(cut.text).filter(({ event }) => event === "batchEnded" || event === "failed"),
        []
      )
      yield* send({ path: `/v1/jobs/${batch.data.id}`, method: "DELETE" })
      // Followed again once it has ended, the stream ends with its end.
      const followed = serverEvents((yield* send({ path })).text)
      assert.deepStrictEqual(followed.map(({ event, id }) => [id, event]).at(-1), ["1", "batchEnded"])
    }))

  it.effect("reads a Batch of more pages than one part holds to its end, each page once, in order", () =>
    Effect.gen(function*() {
      const urls = Array.from({ length: 2 * maxFetchUrls + 3 }, (_, index) => `https://site${index}.example/`)
      const batch = decodeBatch(jsonOf(yield* send({ path: "/v1/batch", body: { urls } })))
      const parts = yield* partsOf(send, batch.data.id)
      assert.deepStrictEqual(parts.map(({ data }) => data.pages.length), [maxFetchUrls, maxFetchUrls, 3])
      assert.deepStrictEqual(
        parts.flatMap(({ data }) => data.pages.map((page) => [page.url, page.status])),
        urls.map((url) => [url, "queued"])
      )
      // Each part is a result of its own request.
      assert.strictEqual(new Set(parts.map(({ meta }) => meta.requestId)).size, parts.length)
      // A cancelled Batch's pages read as cancelled, in the same parts.
      yield* send({ path: `/v1/jobs/${batch.data.id}`, method: "DELETE" })
      const cancelled = yield* partsOf(send, batch.data.id)
      assert.deepStrictEqual(cancelled.map(({ data }) => data.pages.length), [maxFetchUrls, maxFetchUrls, 3])
      assert.deepStrictEqual(
        cancelled.flatMap(({ data }) => data.pages.map((page) => page.status)),
        urls.map(() => "cancelled")
      )
    }))

  it.effect("refuses with invalid_request a cursor that is malformed, past the last page or another Batch's", () =>
    Effect.gen(function*() {
      // More pages than one part holds, so that another Batch's first next, at position 9, is a position this one
      // has a page after, and only the cursor's Batch can refuse it.
      const batch = yield* submitOf(maxFetchUrls + 3)
      const other = yield* submitOf(2 * maxFetchUrls)
      const otherNext = decodePages(jsonOf(yield* send({ path: `/v1/jobs/${other}/pages` }))).data.next
      assert.deepStrictEqual(otherNext, batchCursor(JobId.make(other), maxFetchUrls - 1))
      const notACursor = "The cursor is not one a part of a Batch's pages gives"
      const pastTheLast = "The cursor names this Batch's last page or a later one, after which no part follows"
      const cases = [
        ["not base64url", "not a cursor!", undefined],
        ["empty", "", undefined],
        ["padded", `${batchCursor(JobId.make(batch), 0)}=`, undefined],
        ["changed by a client", Base64Url.encode(`00.${batch}`), notACursor],
        ["at the last page", batchCursor(JobId.make(batch), maxFetchUrls + 2), pastTheLast],
        ["far past it", batchCursor(JobId.make(batch), maxBatchUrls - 2), pastTheLast],
        [
          "of another Batch, at a position this one has",
          otherNext ?? "",
          "The cursor is one of another Batch's, so it names no part of this one"
        ]
      ] as const
      for (const [name, cursor, message] of cases) {
        const { error, status } = yield* refusalOfPart(batch, cursor)
        assert.deepStrictEqual([status, error.type], [400, "invalid_request"], name)
        if (message !== undefined) assert.strictEqual(error.message, message, name)
        assert.notInclude(error.message, batch, name)
      }
      // Its own cursor at that position reads the part after it.
      const own = yield* send({
        path: `/v1/jobs/${batch}/pages?cursor=${batchCursor(JobId.make(batch), maxFetchUrls - 1)}`
      })
      assert.strictEqual(own.status, 200)
      assert.deepStrictEqual(decodePages(jsonOf(own)).data.pages.map((page) => page.url), [
        `https://site${maxFetchUrls}.example/`,
        `https://site${maxFetchUrls + 1}.example/`,
        `https://site${maxFetchUrls + 2}.example/`
      ])
    }))

  it.effect("refuses with invalid_request a query parameter other than cursor, so that a misspelled one is no loop", () =>
    Effect.gen(function*() {
      const batch = yield* submitOf(maxFetchUrls + 3)
      const next = decodePages(jsonOf(yield* send({ path: `/v1/jobs/${batch}/pages` }))).data.next ?? ""
      for (const query of [`curser=${next}`, `cursor=${next}&after=3`, "limit=5"]) {
        const { error, status } = yield* refusalOf(`/v1/jobs/${batch}/pages?${query}`, undefined)
        assert.deepStrictEqual([status, error.type], [400, "invalid_request"], query)
      }
    }))

  it.effect("reads one part at a time, so that reads side by side do not each hold a part's pages at once", () =>
    Effect.gen(function*() {
      const real = yield* Jobs.Jobs
      const batch = yield* submitOf(3)
      // The Engine's own reader of jobs, which the job routes read through, but that its first read of a part waits
      // for `release`, and reads in flight are counted.
      let inFlight = 0
      let most = 0
      let reads = 0
      const { promise: released, resolve: release } = Promise.withResolvers<void>()
      const counting = Jobs.Jobs.of({
        ...real,
        pages: (id, options) =>
          Effect.gen(function*() {
            inFlight++
            most = Math.max(most, inFlight)
            if (reads++ === 0) yield* Effect.promise(() => released)
            return yield* real.pages(id, options)
          }).pipe(Effect.ensuring(Effect.sync(() => inFlight--)))
      })
      const statuses = yield* withHandler(async (handler) => {
        const answers = [1, 2, 3].map(() => handler(requestOf({ path: `/v1/jobs/${batch}/pages` })))
        // Long enough for the other two to begin, were nothing to hold them.
        await new Promise((resolve) => setTimeout(resolve, 200))
        release()
        return (await Promise.all(answers)).map((answered) => answered.status)
      }).pipe(Effect.provideService(Jobs.Jobs, counting))
      assert.deepStrictEqual([statuses, reads, most], [[200, 200, 200], 3, 1])
    }))

  it.effect("refuses with invalid_request a cursor not in the Engine's form, for a job there is not as for one there is", () =>
    Effect.gen(function*() {
      // A cursor is checked before the job is looked for, so a job that has expired, or never was, refuses it too.
      const batch = yield* submitOf(2)
      for (const job of [batch, "expired-or-never-submitted"]) {
        const { error, status } = yield* refusalOfPart(job, "a")
        assert.deepStrictEqual([status, error.type], [400, "invalid_request"], job)
      }
    }))

  it.effect("answers not_found for a job there is not, on each of its routes", () =>
    Effect.gen(function*() {
      for (
        const [path, method] of [
          ["/v1/jobs/none", "GET"],
          ["/v1/jobs/none/events", "GET"],
          ["/v1/jobs/none/pages", "GET"],
          [`/v1/jobs/none/pages?cursor=${batchCursor(JobId.make("none"), 0)}`, "GET"],
          ["/v1/jobs/none", "DELETE"]
        ] as const
      ) {
        const answered = yield* send({ path, method })
        assert.strictEqual(answered.status, 404, `${method} ${path}`)
        assert.strictEqual(decodeError(jsonOf(answered)).error.type, "not_found")
      }
    }))

  it.effect("serves no route its OpenAPI document leaves out, and leaves out none it serves, but the MCP server's", () =>
    Effect.gen(function*() {
      const services = yield* Effect.context<Fetcher.Fetcher | Batcher.Batcher | Crawler.Crawler | Jobs.Jobs>()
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
        Server.routes({ key: Redacted.make(key) }).pipe(
          Layer.provide(Layer.effect(HttpRouter.HttpRouter, recording)),
          Layer.provide(Layer.succeedContext(services))
        )
      )
      const documented = Object.entries(OpenApi.fromApi(RestApi).paths).flatMap(([path, item]) =>
        Object.keys(item).map((method) => `${method.toUpperCase()} ${path.replaceAll(/\{(\w+)\}/g, ":$1")}`)
      )
      // The MCP server's routes, at its path alone, speak the Model Context Protocol, which the document of the REST
      // API does not describe.
      const mcp = added.filter((route) => route.endsWith(` ${Mcp.path}`))
      assert.include(mcp, `POST ${Mcp.path}`)
      // The operations alone, the document itself among them: a request no route serves is answered `not_found`
      // by the key's check around the router, so that a HEAD of a GET's path finds that GET (`Server.routes`).
      assert.sameMembers(added.filter((route) => !mcp.includes(route)), documented)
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

const headedForRest = headedToLaunch()

layer(headedForRest.engine)("The REST API with a headed browser to launch", (it) => {
  it.effect.skipIf(process.platform !== "linux")(
    "refuses a Fetch of macOS on Linux, with why, before a Session is made or a browser launched for it",
    () =>
      headedForRest.launchesNothing(Effect.gen(function*() {
        // Of several, URLs the Guard refuses each on its own page: the request's refusal comes first.
        for (const mode of ["headed", "auto"]) {
          for (
            const body of [
              { url: "https://example.com/", mode, persona: { os: "macos" } },
              { urls: ["http://10.0.0.1/", "http://10.0.0.2/"], mode, persona: { os: "macos" } }
            ]
          ) {
            const refused = yield* refusalOf("/v1/fetch", body)
            assert.deepStrictEqual([refused.status, refused.error.type, refused.error.message], [
              400,
              "invalid_request",
              `Cannot present macos: ${macosOnLinux}`
            ])
          }
        }
      }))
  )
})

layer(sandboxRefusedWhenHeaded)("The REST API on a host whose browser's sandbox cannot start", (it) => {
  it.effect.skipIf(process.platform !== "linux")(
    "answers a Fetch whose browser could not start with why and what prints the profile, and no path",
    () =>
      Effect.gen(function*() {
        const refused = yield* refusalOf("/v1/fetch", { url: "http://127.0.0.1:9/", mode: "headed" })
        assert.deepStrictEqual([refused.status, refused.error.type, refused.error.message], [
          500,
          "internal",
          `The browser: Could not start a browser for the Session: ${Browser.userNamespacesRestricted}`
        ])
      })
  )
})

// A browser whose `PATH` holds no Xvfb, so that no headed Session can start on Linux, whatever the machine has.
layer(idleEngineWith({ browserEnvironment: { PATH: "/nonexistent/xrio-test-path" } }))(
  "The REST API with no Xvfb for the browser",
  (it) => {
    it.effect.skipIf(process.platform !== "linux")(
      "refuses a Fetch of several URLs in headed Mode as a whole",
      () =>
        Effect.gen(function*() {
          const refused = yield* refusalOf("/v1/fetch", {
            urls: ["http://10.0.0.1/", "http://10.0.0.2/"],
            mode: "headed"
          })
          assert.deepStrictEqual([refused.status, refused.error.type], [400, "invalid_request"])
          assert.match(refused.error.message, /^Cannot fetch in headed Mode: .*Xvfb/)
        })
    )

    it.effect.skipIf(process.platform !== "linux")(
      "refuses a Fetch of several URLs in headed Mode and an OS it cannot present for headed Mode, as xrio fetch does",
      () =>
        Effect.gen(function*() {
          // On Linux, xrio fetch refuses headed Mode before its browser starts, and no OS but macOS until it has:
          // the REST API, which knows both, gives the same one first.
          const refused = yield* refusalOf("/v1/fetch", {
            urls: ["http://10.0.0.1/", "http://10.0.0.2/"],
            mode: "headed",
            persona: { os: "windows" }
          })
          assert.deepStrictEqual([refused.status, refused.error.type], [400, "invalid_request"])
          assert.match(refused.error.message, /^Cannot fetch in headed Mode: .*Xvfb/)
        })
    )

    it.effect.skipIf(process.platform !== "linux")(
      "refuses a Fetch in headed Mode of macOS with why no Linux machine presents it, as xrio fetch does",
      () =>
        Effect.gen(function*() {
          // macOS on Linux is refused with the request's own options, before headed Mode, as xrio fetch refuses it.
          for (
            const body of [
              { url: "https://example.com/", mode: "headed", persona: { os: "macos" } },
              { urls: ["http://10.0.0.1/", "http://10.0.0.2/"], mode: "headed", persona: { os: "macos" } }
            ]
          ) {
            const refused = yield* refusalOf("/v1/fetch", body)
            assert.deepStrictEqual([refused.status, refused.error.type, refused.error.message], [
              400,
              "invalid_request",
              `Cannot present macos: ${macosOnLinux}`
            ])
          }
        })
    )
  }
)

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

/**
 * A Batch of `urls` with every page ended, on a Batcher of its own over
 * `storage`, whose pages each load the Markdown `markdownOf` gives for their
 * URL, and the reader of jobs the job routes read it through, on the same
 * queue. Both are built fresh: without that, building their layers would give
 * back the Engine's own, whose queue runs no page.
 */
const endedBatchOf = (
  storage: Storage.Storage["Service"],
  urls: ReadonlyArray<string>,
  markdownOf: (url: string) => string
) =>
  Effect.gen(function*() {
    const { batcher, jobs } = yield* Jobs.layer.pipe(
      Layer.provideMerge(Layer.merge(Batcher.layer, Crawler.layer)),
      Layer.provide(crawlWebhooks),
      Layer.provide(JobQueue.layer({
        handlers: [
          JobQueue.handle(Batcher.kind, (request) => Effect.sync(() => loadedAs(request.url, markdownOf(request.url))))
        ],
        concurrency: 1
      })),
      Layer.provide(Layer.succeed(Storage.Storage, storage)),
      Layer.fresh,
      Layer.build,
      Effect.map((context) => ({
        batcher: Context.get(context, Batcher.Batcher),
        jobs: Context.get(context, Jobs.Jobs)
      }))
    )
    const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls, mode: "http" }))
    yield* Stream.runDrain(batcher.events(batch)).pipe(Effect.timeout("60 seconds"))
    return { jobs, batch }
  })

// On the live clock, on which a job queue runs its pages as an Engine's does: the test services' clock never moves.
layer(idleEngine, { excludeTestServices: true })("The REST API reading a Batch of large pages", (it) => {
  it.effect(
    "gives alone, in a part of its own, a page kept before Batches bounded a page's result, and goes on after it",
    () =>
      Effect.gen(function*() {
        const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        const urls = ["https://site0.example/", "https://site1.example/"]
        const { jobs, batch } = yield* endedBatchOf(storage, urls, () => "x")
        // The first page's result as one kept before the bound would be: 135,000,000 characters of Markdown, past
        // what any part may take, written by SQLite so that the test holds no copy of it.
        yield* storage.sql`UPDATE job_items
        SET outcome = json_set(outcome, '$.result.data.markdown', printf('%.*c', 135000000, 'x'))
        WHERE job_id = ${batch} AND position = 0`
        const parts = yield* partsOf(send, batch).pipe(Effect.provideService(Jobs.Jobs, jobs))
        assert.deepStrictEqual(parts.map(({ data }) => data.pages.map((page) => page.url)), [[urls[0]], [urls[1]]])
        assert.isAbove(parts[0]?.bytes ?? 0, maxBatchPartBytes)
      }).pipe(Effect.scoped),
    { timeout: 180_000 }
  )
  it.effect(
    "answers with fewer pages to a part when they are large, each answer within its bound, measured",
    () =>
      Effect.gen(function*() {
        // The first page about as large as one may be kept, about 100.7 MB of Markdown three bytes a character; two of
        // about 60 MB, two bytes a character; and two small ones.
        const urls = Array.from({ length: 5 }, (_, index) => `https://site${index}.example/`)
        const markdownOf = (url: string) =>
          url === urls[0] ? "€".repeat(33_554_432) : url === urls[1] || url === urls[2] ? "é".repeat(30_000_000) : "x"
        const storage = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        const { jobs, batch } = yield* endedBatchOf(storage, urls, markdownOf)
        const parts = yield* partsOf(send, batch).pipe(Effect.provideService(Jobs.Jobs, jobs))
        for (const part of parts) {
          assert.deepStrictEqual(
            part.data.pages.map((page) => page.status),
            part.data.pages.map(() => "succeeded")
          )
        }
        const sizes = parts.map((part) => ({ pages: part.data.pages.length, bytes: part.bytes }))
        // The largest page alone, since the next would take the answer past its bound; the rest together.
        assert.deepStrictEqual(sizes.map(({ pages }) => pages), [1, 4])
        for (const { bytes } of sizes) assert.isAtMost(bytes, maxBatchPartBytes)
        assert.isAbove(sizes[0]?.bytes ?? 0, 100_000_000)
        assert.isAbove(sizes[1]?.bytes ?? 0, 120_000_000)
      }).pipe(Effect.scoped),
    { timeout: 180_000 }
  )
})
