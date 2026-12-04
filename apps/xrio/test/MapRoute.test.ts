// SPDX-License-Identifier: AGPL-3.0-only
import { assert, layer } from "@effect/vitest"
import { Telemetry } from "@xrio-dev/engine"
import { isolated, makeCollector } from "@xrio-dev/engine/test/Collector"
import { Effect, Layer, Schema } from "effect"
import { ErrorBody, MapResponse } from "xrio-contract"
import {
  actingSite,
  hangingFilesAsked,
  hangingSite,
  mappedSite,
  mappingEngine,
  pageRequestIds,
  refusedSite,
  unreachableSite
} from "./MappingEngine.ts"
import { decoder, jsonOf, requestOf, send, withHandler } from "./RestClient.ts"

const decodeError = decoder(ErrorBody)
const decodeMap = decoder(MapResponse)

/** A Map of `url` with `fields`. */
const mapOf = (url: string, fields: Readonly<Record<string, unknown>> = {}) =>
  send({ path: "/v1/map", body: { url, ...fields } })

layer(mappingEngine)("The REST API's Map", (it) => {
  it.effect("answers a Map with the URLs its sitemaps list and its pages link to, under its request's id", () =>
    Effect.gen(function*() {
      pageRequestIds.length = 0
      const answered = yield* mapOf(`${mappedSite}/`)
      assert.strictEqual(answered.status, 200)
      const { data, meta } = decodeMap(jsonOf(answered))
      // Each once, in the order of their text, with how each was found first; none that robots.txt disallows.
      assert.deepStrictEqual(
        data.urls.map(({ foundBy, foundIn, lastModified, url }) => [url, foundBy, foundIn, lastModified]),
        [
          [`${mappedSite}/`, "start", undefined, undefined],
          [`${mappedSite}/a`, "link", `${mappedSite}/`, "2026-11-30"],
          [`${mappedSite}/b`, "sitemap", `${mappedSite}/sitemap.xml`, undefined],
          [`${mappedSite}/d`, "link", `${mappedSite}/`, undefined]
        ]
      )
      assert.strictEqual(data.ended, "complete")
      assert.strictEqual(meta.sitemaps, 1)
      assert.isAbove(meta.pages, 0)
      assert.isNotEmpty(meta.requestId)
      // The Map's request id is its pages' Fetches', so that one trace holds them.
      assert.deepStrictEqual(new Set(pageRequestIds), new Set([meta.requestId]))
    }))

  it.effect("ends at its limit and says so", () =>
    Effect.gen(function*() {
      const answered = yield* mapOf(`${mappedSite}/`, { limit: 2 })
      assert.strictEqual(answered.status, 200)
      const { data } = decodeMap(jsonOf(answered))
      assert.strictEqual(data.ended, "limit")
      assert.lengthOf(data.urls, 2)
    }))

  it.effect("refuses a Map with a field it does not take, or no URL, with invalid_request, quoting no part of the request", () =>
    Effect.gen(function*() {
      for (
        const body of [
          { url: `${mappedSite}/rivers`, limt: 5 },
          { url: `${mappedSite}/`, "rivers of the north": 1 },
          { limit: 5, include: ["/rivers"] }
        ]
      ) {
        const answered = yield* send({ path: "/v1/map", body })
        const { error } = decodeError(jsonOf(answered))
        assert.deepStrictEqual([answered.status, error.type], [400, "invalid_request"])
        assert.isNotEmpty(error.requestId ?? "")
        assert.notInclude(error.message, "rivers")
      }
    }))

  it.effect("refuses a start URL on a private network with forbidden_target, before anything is read", () =>
    Effect.gen(function*() {
      for (const ignoreRobotsTxt of [false, true]) {
        const answered = yield* mapOf("http://10.0.0.1/rivers?token=secret", { ignoreRobotsTxt })
        const { error } = decodeError(jsonOf(answered))
        assert.deepStrictEqual([answered.status, error.type, error.retryable], [403, "forbidden_target", false])
        assert.notInclude(error.message, "secret")
      }
    }))

  it.effect("answers a start URL whose robots.txt cannot be read with navigation_failed, naming its origin alone", () =>
    Effect.gen(function*() {
      const answered = yield* mapOf(`${unreachableSite}/rivers?token=secret`)
      const { error } = decodeError(jsonOf(answered))
      assert.deepStrictEqual([answered.status, error.type, error.retryable], [502, "navigation_failed", true])
      // Written out, as the wire text a client matches on and the served document names.
      assert.deepStrictEqual(error.details, { reason: "ROBOTS_TXT_UNREACHABLE" })
      assert.include(error.message, unreachableSite)
      assert.notInclude(error.message, "rivers")
      assert.notInclude(error.message, "secret")
    }))

  it.effect("answers a refused start page with blocked, and an error it does not declare with internal", () =>
    Effect.gen(function*() {
      const refused = yield* mapOf(`${refusedSite}/`)
      assert.deepStrictEqual([refused.status, decodeError(jsonOf(refused)).error.type], [502, "blocked"])
      // An action's error, which a page a Map loads for its links never takes, is the Engine's own.
      const acting = yield* mapOf(`${actingSite}/`)
      assert.deepStrictEqual([acting.status, decodeError(jsonOf(acting)).error.type], [500, "internal"])
    }))

  it.effect("exports the spans and log lines of its Maps with no part of a URL's query, fragment or rules as given", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const telemetry = Telemetry.layer({
        collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      }).pipe(Layer.orDie)
      const secret = "MAPSECRET6640"
      // Disposing of the handler closes the telemetry it ran with, which sends what it holds.
      const statuses = yield* withHandler(async (handler) => {
        const answered: Array<number> = []
        for (
          const body of [
            { url: `${mappedSite}/?token=${secret}#${secret}`, include: [`/${secret}`], exclude: [`/x${secret}`] },
            { url: `${refusedSite}/?token=${secret}` },
            { url: `${unreachableSite}/?token=${secret}` },
            { url: `http://10.0.0.1/?token=${secret}` },
            { url: `${mappedSite}/?token=${secret}`, limt: 1 },
            { url: `${mappedSite}/`, [secret]: 1 }
          ]
        ) {
          answered.push((await handler(requestOf({ path: "/v1/map", body }))).status)
        }
        return answered
      }, telemetry)
      assert.deepStrictEqual(statuses, [200, 502, 502, 403, 400, 400])
      const spans = collector.received.filter((sent) => sent.path === "/v1/traces").map((sent) => sent.body).join("\n")
      assert.include(spans, "RestApi.map")
      assert.include(spans, "Mapper.map")
      const everything = collector.received.map((sent) => sent.body).join("\n")
      assert.notInclude(everything, secret)
    }).pipe(Effect.scoped, isolated))
})

// On the real clock, which a Map's time is measured by.
layer(mappingEngine, { excludeTestServices: true })("The REST API's Map, as its time passes", (it) => {
  it.effect("answers with no URLs and says its time ended when it ends while its start URL's robots.txt is read", () =>
    Effect.gen(function*() {
      pageRequestIds.length = 0
      hangingFilesAsked.length = 0
      const started = performance.now()
      const answered = yield* mapOf(`${hangingSite}/`, { timeoutMs: 1_000 })
      assert.isBelow(performance.now() - started, 3_000)
      assert.strictEqual(answered.status, 200)
      const { data, meta } = decodeMap(jsonOf(answered))
      assert.deepStrictEqual([data.urls, data.ended, meta.pages], [[], "timeout", 0])
      assert.deepStrictEqual(pageRequestIds, [])
      // Its time ended during that read, the first the Map asked for, and not before it began.
      assert.deepStrictEqual(hangingFilesAsked, [`${hangingSite}/robots.txt`])
    }))
})
