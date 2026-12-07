// SPDX-License-Identifier: AGPL-3.0-only
import { assert, layer } from "@effect/vitest"
import { Telemetry } from "@xrio-dev/engine"
import { isolated, makeCollector } from "@xrio-dev/engine/test/Collector"
import { Effect, Layer, Schema } from "effect"
import { ErrorBody, httpUrlRule, openApiPath, SearchBackendName, SearchResponse } from "xrio-contract"
import { backendNames } from "./BackendNames.ts"
import { decoder, jsonOf, requestOf, send, withHandler } from "./RestClient.ts"
import {
  actingQuery,
  oversizedMeta,
  oversizedQuery,
  pageRequestIds,
  refusedQuery,
  searchingEngine,
  unreadableQuery
} from "./SearchingEngine.ts"

const decodeError = decoder(ErrorBody)
const decodeSearch = decoder(SearchResponse)

/** Whether `text` holds any of `backendNames`, in any letter case, inside a word too. */
const namesABackend = (text: string) => backendNames.some((name) => text.toLowerCase().includes(name))

/** A place in the document, as the property names that lead to it, written as one text. */
const placeOf = (at: ReadonlyArray<string>) => at.join(" > ")

/**
 * The two places the document lists the Search Backends, each as the
 * contract's list of them, in its order: the request's `backend` and the
 * answer's `meta.backend`.
 */
const listPlaces = [
  placeOf(["components", "schemas", "SearchRequestEncoded", "properties", "backend", "enum"]),
  placeOf([
    "paths",
    "/v1/search",
    "post",
    "responses",
    "200",
    "content",
    "application/json",
    "schema",
    "properties",
    "meta",
    "properties",
    "backend",
    "enum"
  ])
]

/**
 * The places of the description of a Fetch's `referer`, the one text of the
 * document beside those lists that `namesABackend` finds: in its one clause
 * on the results page a Fetch arrives from without a referer, which names
 * where a Fetch comes from and no Search Backend.
 */
const refererPlaces = ["FetchRequestEncoded", "FetchUrlsRequestEncoded", "BatchRequestEncoded", "CrawlRequestEncoded"]
  .map((request) => placeOf(["components", "schemas", request, "properties", "referer", "description"]))

/**
 * A Fetch's `referer` description, word for word as the contract writes it,
 * written here apart from the contract, so that a sentence added to it there
 * or in the document, as one on what a Search takes by default, which needs
 * no backend's name to say so, fails the test.
 */
const refererDescription =
  `The page the Fetch arrives from, as a link on it opened, ${httpUrlRule}. Only Xrio Browser arrives that way, so with another browser a referer named here is refused with invalid_request: a Fetch of several URLs as a whole, before any page starts; a Fetch of one URL, or each page of a Batch, the Batch being accepted first, once the Guard lets the page through. Without one, the Fetch arrives from Google's results in Xrio Browser, but for a second attempt after a first the site refused as blocked, which arrives from no page, and with no referer in another; with null, from no page`

/**
 * Every text of the JSON value `value`, each property's name and each
 * string, beside its place, but for the contract's list of the Search
 * Backends at a place of `listPlaces`, whose places are given in `lists`.
 * A list of them anywhere else is read as texts, as any other array is.
 */
const textsOf = (
  value: unknown,
  at: ReadonlyArray<string> = [],
  found: { texts: Array<{ readonly text: string; readonly place: string }>; lists: Array<string> } = {
    texts: [],
    lists: []
  }
) => {
  const place = placeOf(at)
  if (typeof value === "string") found.texts.push({ text: value, place })
  else if (
    listPlaces.includes(place) && Array.isArray(value)
    && JSON.stringify(value) === JSON.stringify(SearchBackendName.literals)
  ) found.lists.push(place)
  else if (Array.isArray(value)) { for (const item of value) textsOf(item, at, found) }
  else if (typeof value === "object" && value !== null) {
    for (const [name, held] of Object.entries(value)) {
      found.texts.push({ text: name, place })
      textsOf(held, [...at, name], found)
    }
  }
  return found
}

/** A Search of `query` on the backend whose pages `fetchPage` writes, with `fields`. */
const searchOf = (query: string, fields: Readonly<Record<string, unknown>> = {}) =>
  send({ path: "/v1/search", body: { query, backend: "bing", ...fields } })

layer(searchingEngine)("The REST API's Search", (it) => {
  it.effect("answers a Search with the results its pages list, naming the backend that answered, under its request's id", () =>
    Effect.gen(function*() {
      pageRequestIds.length = 0
      const answered = yield* searchOf("rivers", { limit: 2 })
      assert.strictEqual(answered.status, 200)
      const { data, meta } = decodeSearch(jsonOf(answered))
      assert.deepStrictEqual(data.results.map((result) => [result.position, result.url]), [
        [1, "https://example.com/rivers/1"],
        [2, "https://example.com/rivers/2"]
      ])
      assert.deepStrictEqual(data.relatedSearches, ["long rivers"])
      assert.strictEqual(meta.backend, "bing")
      assert.strictEqual(meta.pages.length, 1)
      // The Search's request id is its pages' Fetches', so that one trace holds them.
      assert.isNotEmpty(meta.requestId)
      assert.deepStrictEqual(pageRequestIds, [meta.requestId])
    }))

  it.effect("refuses a Search with a field it does not take with invalid_request, quoting no part of the request", () =>
    Effect.gen(function*() {
      for (const body of [{ query: "rivers", limt: 5 }, { query: "rivers", "rivers of the north": 1 }, { limit: 5 }]) {
        const answered = yield* send({ path: "/v1/search", body })
        const { error } = decodeError(jsonOf(answered))
        assert.deepStrictEqual([answered.status, error.type], [400, "invalid_request"])
        assert.isNotEmpty(error.requestId ?? "")
        assert.notInclude(error.message, "rivers")
      }
    }))

  it.effect("answers a refused results page with blocked, and one it cannot read with internal, naming no URL", () =>
    Effect.gen(function*() {
      const refused = yield* searchOf(refusedQuery)
      const blocked = decodeError(jsonOf(refused)).error
      assert.deepStrictEqual([refused.status, blocked.type], [502, "blocked"])
      assert.strictEqual(blocked.message, "The site refused the results page")
      const unreadable = yield* searchOf(unreadableQuery)
      const internal = decodeError(jsonOf(unreadable)).error
      assert.deepStrictEqual([unreadable.status, internal.type], [500, "internal"])
      assert.match(internal.message, /^The results page could not be read: /u)
      // An error the route does not declare, as one of an action the backend asked for, is internal too.
      const acting = yield* searchOf(actingQuery)
      assert.deepStrictEqual([acting.status, decodeError(jsonOf(acting)).error.type], [500, "internal"])
      for (const answered of [refused, unreadable, acting]) assert.notInclude(answered.text, "rivers")
    }))

  it.effect("answers a results page the Fetch refused to read with internal, saying what its Fetch cost", () =>
    Effect.gen(function*() {
      const oversized = yield* searchOf(oversizedQuery)
      const { error, meta } = decodeError(jsonOf(oversized))
      assert.deepStrictEqual([oversized.status, error.type, error.retryable], [500, "internal", false])
      assert.strictEqual(
        error.message,
        "The results page could not be read: it sent a body larger than 10 MiB, the most the Engine reads of one response"
      )
      assert.deepStrictEqual(meta, oversizedMeta)
      assert.notInclude(oversized.text, "rivers")
    }))

  it.effect("refuses a Search on google as on any name the contract does not list, in the same words", () =>
    Effect.gen(function*() {
      const [google, another] = [
        yield* searchOf("rivers", { backend: "google" }),
        yield* searchOf("rivers", {
          backend: "altavista"
        })
      ]
      const refusal = decodeError(jsonOf(google)).error
      assert.deepStrictEqual([google.status, refusal.type], [400, "invalid_request"])
      assert.strictEqual(refusal.message, decodeError(jsonOf(another)).error.message)
    }))

  it.effect("exports the spans and log lines of its Searches with no part of their query", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const telemetry = Telemetry.layer({
        collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint)
      }).pipe(Layer.orDie)
      const secret = "QUERYSECRET6610"
      // Disposing of the handler closes the telemetry it ran with, which sends what it holds.
      const statuses = yield* withHandler(async (handler) => {
        const answered: Array<number> = []
        for (
          const body of [
            { query: `rivers ${secret}`, backend: "bing" },
            { query: `${refusedQuery} ${secret}`, backend: "bing" },
            { query: `rivers ${secret}`, backend: "bing", limt: 1 },
            { query: `rivers ${secret}`, backend: "bing", [secret]: 1 }
          ]
        ) {
          answered.push((await handler(requestOf({ path: "/v1/search", body }))).status)
        }
        return answered
      }, telemetry)
      assert.deepStrictEqual(statuses, [200, 502, 400, 400])
      const spans = collector.received.filter((sent) => sent.path === "/v1/traces").map((sent) => sent.body).join("\n")
      assert.include(spans, "RestApi.search")
      assert.include(spans, "Searcher.search")
      const everything = collector.received.map((sent) => sent.body).join("\n")
      assert.notInclude(everything, secret)
      assert.notInclude(everything, "rivers")
    }).pipe(Effect.scoped, isolated))

  it.effect("serves a document that names the Search Backends only in the contract's two lists of them, and none as the default", () =>
    Effect.gen(function*() {
      const answered = yield* send({ path: openApiPath })
      assert.strictEqual(answered.status, 200)
      const { lists, texts } = textsOf(jsonOf(answered))
      // The request's and the answer's lists of backends, each the contract's, in its order, at its own place.
      assert.sameMembers(lists, listPlaces)
      // Every other text of the whole document that `namesABackend` finds is a Fetch's referer's description, at its
      // own place, and is that description word for word: so no description, title, name or default anywhere else,
      // and no sentence added to that description, says which backend a Search takes when nothing names one, or
      // offers google as one.
      for (const { place, text } of texts.filter((each) => namesABackend(each.text))) {
        assert.include(refererPlaces, place, text)
        assert.strictEqual(text, refererDescription, place)
      }
      // The description at each of its places, whatever it names.
      for (const place of refererPlaces) {
        assert.deepStrictEqual(texts.filter((each) => each.place === place).map((each) => each.text), [
          refererDescription
        ])
      }
    }))
})
