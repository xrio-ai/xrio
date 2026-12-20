// SPDX-License-Identifier: AGPL-3.0-only
import { assert, layer } from "@effect/vitest"
import { Fetcher } from "@xrio-ai/engine"
import { Array as Arr, Effect, Layer, Redacted, Schema } from "effect"
import type { FetchResponse } from "xrio-contract"
import { agentMaxAgeMs } from "../src/Remembered.ts"
import { idleEngine } from "./IdleEngine.ts"
import { openSession, textsOf } from "./McpClient.ts"
import { key, requestOf, withHandler } from "./RestClient.ts"

/** The result of a page at `url` as a Fetch that loaded it gives it. */
const loaded = (url: string): FetchResponse => ({
  data: { url, markdown: `# ${url}` },
  meta: {
    requestId: `request of ${url}`,
    status: 200,
    verdict: "ok",
    mode: "http",
    session: { id: "session-1", os: "windows" },
    cached: false,
    attempts: 1,
    timingsMs: { total: 100 },
    cost: { bytes: 10, browserMs: 0 }
  }
})

/** What a caller sends the Engine in these tests: a call of the fetch tool, or a request to the REST API. */
type Sent =
  | { readonly tool: Readonly<Record<string, unknown>> }
  | { readonly rest: Readonly<Record<string, unknown>> }

/**
 * The maximum age each of `sent` reached the Fetcher with, in order, through
 * the routes of an Engine whose fetch tool takes `fetchMaxAgeMs` when a call
 * gives none. The Fetcher is the Engine's own but for `fetch` and
 * `fetchUrls`, which record the request and answer each page as loaded: a
 * stand-in through the Fetcher's interface, whose cache, and what it never
 * keeps, the Engine's own tests of the cache cover with the real one.
 */
const maxAgesSent = (fetchMaxAgeMs: number | undefined, sent: ReadonlyArray<Sent>) =>
  Effect.gen(function*() {
    const fetcher = yield* Fetcher.Fetcher
    const maxAges: Array<number | undefined> = []
    const recording = Fetcher.Fetcher.of({
      ...fetcher,
      fetch: (request) =>
        Effect.sync(() => {
          maxAges.push(request.maxAgeMs)
          return loaded(request.url)
        }),
      fetchUrls: (request) =>
        Effect.sync(() => {
          maxAges.push(request.maxAgeMs)
          const pages = Arr.map(request.urls, (url) => ({ url, status: "succeeded" as const, ...loaded(url) }))
          return { data: { pages }, meta: { requestId: "request of the pages" } }
        })
    })
    const access = { key: Redacted.make(key), ...(fetchMaxAgeMs === undefined ? {} : { agentMaxAgeMs: fetchMaxAgeMs }) }
    yield* withHandler(
      async (handler) => {
        const session = await openSession(handler)
        for (const each of sent) {
          if ("tool" in each) {
            const result = await session.callTool("fetch", each.tool)
            assert.notInclude(textsOf(result)[0] ?? "", "- Error:")
          } else {
            const response = await handler(requestOf({ path: "/v1/fetch", body: each.rest }))
            assert.strictEqual(response.status, 200)
          }
        }
      },
      Layer.empty,
      access
    ).pipe(Effect.provideService(Fetcher.Fetcher, recording))
    return maxAges
  })

const url = "https://example.com/"

const ToolsListed = Schema.Struct({
  result: Schema.Struct({
    tools: Schema.Array(Schema.Struct({
      name: Schema.String,
      description: Schema.String,
      inputSchema: Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Struct({})) })
    }))
  })
})

/** The fetch tool, and the batch and crawl tools, as `tools/list` gives them, from an Engine whose fetch tool takes `fetchMaxAgeMs` by default. */
const fetchToolListed = (fetchMaxAgeMs: number | undefined) =>
  withHandler(
    async (handler) => {
      const session = await openSession(handler)
      const { result } = Schema.decodeUnknownSync(ToolsListed)(await session.request("tools/list", {}))
      return {
        fetch: result.tools.find((tool) => tool.name === "fetch"),
        jobs: result.tools.filter((tool) => tool.name === "batch" || tool.name === "crawl")
      }
    },
    Layer.empty,
    { key: Redacted.make(key), ...(fetchMaxAgeMs === undefined ? {} : { agentMaxAgeMs: fetchMaxAgeMs }) }
  )

/**
 * What `GET /v1/engine` says of the maximum age an agent's Fetch takes, from
 * an Engine whose routes are given `maxAgeMs` for it.
 */
const described = (maxAgeMs: number | undefined) =>
  withHandler(
    async (handler) => {
      const response = await handler(requestOf({ path: "/v1/engine" }))
      assert.strictEqual(response.status, 200)
      return Reflect.get(Object(Reflect.get(Object(await response.json()), "data")), "agentMaxAgeMs")
    },
    Layer.empty,
    { key: Redacted.make(key), ...(maxAgeMs === undefined ? {} : { agentMaxAgeMs: maxAgeMs }) }
  )

const MaxAgeField = Schema.Struct({ maxAgeMs: Schema.Struct({ description: Schema.String }) })

layer(idleEngine)("The MCP server's fetch tool, with an agent's default maximum age", (it) => {
  it.effect("asks for a result up to that old when a call gives none, keeps a caller's own, 0 included, and leaves the REST API's", () =>
    Effect.gen(function*() {
      const maxAges = yield* maxAgesSent(agentMaxAgeMs, [
        { tool: { url } },
        { tool: { url, maxAgeMs: 0 } },
        { tool: { url, maxAgeMs: 5_000 } },
        { tool: { urls: [url, "https://example.org/"] } },
        { tool: { urls: [url], maxAgeMs: 0 } },
        // The REST API's request, which takes the Engine's own setting: through the same routes, it gives none.
        { rest: { url } },
        { rest: { urls: [url] } },
        { rest: { url, maxAgeMs: 0 } }
      ])
      assert.deepStrictEqual(maxAges, [600_000, 0, 5_000, 600_000, 0, undefined, undefined, 0])
    }))

  it.effect("leaves a call that gives none to the Engine's own setting where the server takes no default, as where maxAge is set", () =>
    Effect.gen(function*() {
      const maxAges = yield* maxAgesSent(undefined, [{ tool: { url } }, { tool: { url, maxAgeMs: 0 } }])
      assert.deepStrictEqual(maxAges, [undefined, 0])
    }))

  it.effect("says in its description and its maxAgeMs field how old a result it takes by default, and how to read a page fresh", () =>
    Effect.gen(function*() {
      const { fetch: tool, jobs } = yield* fetchToolListed(agentMaxAgeMs)
      assert.include(
        tool?.description,
        "Without maxAgeMs, a page read in the last 10 minutes with the same options is given as it was read then, "
          + "not loaded again. Such a page's header says so, and how long ago it was read; the page may have changed "
          + "since, and a read that came back with little in it is given again as it was. Give \"maxAgeMs\": 0 for a "
          + "fresh read. A fresh read whose Verdict is ok is remembered in place of the earlier read, so a later call "
          + "without maxAgeMs gives the fresh one; one that is blocked, fails or is empty leaves the earlier read as it was."
      )
      const field = Schema.decodeUnknownSync(MaxAgeField)(tool?.inputSchema.properties)
      assert.strictEqual(
        field.maxAgeMs.description,
        "How old, in milliseconds, a cached result may be; 0 for a live load, whose ok result replaces one cached for the "
          + "same request. Without it, 600000 (10 minutes)"
      )
      // Where the server's own setting decides, the description and the field say so instead.
      const { fetch: settled } = yield* fetchToolListed(undefined)
      assert.include(
        settled?.description,
        "Without maxAgeMs, the server's own setting says how old a page taken from the cache may be."
      )
      assert.notInclude(settled?.description, "10 minutes")
      assert.include(
        Schema.decodeUnknownSync(MaxAgeField)(settled?.inputSchema.properties).maxAgeMs.description,
        "Without it, the Engine's own setting, 0 unless changed"
      )
      // A Batch's and a Crawl's pages keep the server's own setting, and their tools say so.
      assert.lengthOf(jobs, 2)
      for (const job of jobs) {
        assert.notInclude(job.description, "as fetch would fetch it")
        assert.include(job.description, "each with the options fetch takes but screenshot, though without maxAgeMs")
      }
    }))
  it.effect("gives the default in GET /v1/engine's description, for xrio fetch to ask the same, and none where the server takes none", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* described(agentMaxAgeMs), 600_000)
      assert.isUndefined(yield* described(undefined))
    }))
})
