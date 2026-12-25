// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { exportedAt, isolated, makeCollector } from "@xrio-ai/engine/test/Collector"
import { unusedPort } from "@xrio-ai/engine/test/Servers"
import { Effect, FileSystem, Layer, Redacted, Schema } from "effect"
import type { IncomingMessage, ServerResponse } from "node:http"
import {
  ActionFailed,
  Blocked,
  EngineOutdated,
  ErrorBody,
  errorInfo,
  ForbiddenTarget,
  Internal,
  InvalidRequest,
  makeEngineKey,
  NavigationFailed,
  NotFound,
  RateLimited,
  Timeout,
  toErrorBody,
  Unauthorized,
  urlSecretsLeftOut,
  type XrioError
} from "xrio-contract"
import { ReadErrorBody } from "xrio-sdk/effect"
import { engineUnavailable, exitCodes } from "../src/ExitCode.ts"
import { refusedHtmlWhere, refusedPageEnd, refusedPageStart } from "../src/Output.ts"
import { idleEngine } from "./IdleEngine.ts"
import { withoutShellProxies } from "./Proxies.ts"
import { key, listenerEngine, listenerPort, listening } from "./RestClient.ts"
import { fetched, standIn } from "./StandInEngine.ts"
import { xrio } from "./Xrio.ts"

// The client is given its key, but a proxy of the shell's could still carry its requests elsewhere.
withoutShellProxies()

/** Answers with `status` and `body` as JSON. */
const answering = (status: number, body: unknown) => (_request: IncomingMessage, response: ServerResponse) => {
  response.writeHead(status, { "content-type": "application/json" })
  response.end(JSON.stringify(body))
}

/** A page of several URLs' answer that an Engine fetched, as `fetched`. */
const succeededPage = (url: string) => ({ url, status: "succeeded", data: fetched.data, meta: fetched.meta })

/** A page of several URLs' answer, as `succeededPage`, from the cache `ageMs` old when given. */
const pageAged = (url: string, ageMs?: number) => ({
  ...succeededPage(url),
  meta: { ...fetched.meta, ...(ageMs === undefined ? {} : { cached: true, ageMs }) }
})

/** What `xrio fetch` says of a `frameOnly` warning, with `advice` before the wait flags it names. */
const frameOnlyLine = (advice: string) =>
  "xrio: The page showed little but its header, menus, side panels and footer, as an app not yet drawn, an empty "
  + `search, an error or a sign-in page does; if you expected more, ${advice}--wait-for-selector or --wait-for-text `
  + "waits for it\n"

describe("xrio fetch through an Engine's REST API", () => {
  layer(listening.pipe(Layer.provideMerge(idleEngine)), { excludeTestServices: true })("of an Engine", (it) => {
    it.effect("exits with the code of the Engine's refusal, and writes it as the Engine gave it with --json", () =>
      Effect.gen(function*() {
        const options = yield* listenerEngine
        // A private address, which the Engine's Guard refuses before any attempt.
        const refused = yield* xrio(["fetch", "http://10.0.0.1/"], options)
        assert.strictEqual(refused.code, exitCodes.forbidden_target, refused.stderr)
        assert.strictEqual(refused.stdout, "")
        assert.match(refused.stderr, /^xrio: forbidden_target: /)
        const json = yield* xrio(["fetch", "http://10.0.0.1/", "--json"], options)
        assert.strictEqual(json.code, exitCodes.forbidden_target)
        const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(json.stdout.trim())
        assert.strictEqual(body.error.type, "forbidden_target")
        // Refused before any attempt began: nothing ran, so nothing is reported of it. Its id is the Engine's.
        assert.notProperty(body, "meta")
        assert.isString(body.error.requestId)
        // A country with no proxy to choose it is the Engine's to refuse, as an invalid request.
        const country = yield* xrio(["fetch", "https://a.test/", "--country", "US"], options)
        assert.strictEqual(country.code, exitCodes.invalid_request, country.stderr)
        assert.match(country.stderr, /^xrio: invalid_request: /)
      }))

    it.effect("writes the pages of several URLs as the Engine gave them, and exits with the first failed page's code", () =>
      Effect.gen(function*() {
        const options = yield* listenerEngine
        const ran = yield* xrio(["fetch", "http://10.0.0.1/", "http://10.0.0.2/", "--json"], options)
        assert.strictEqual(ran.code, exitCodes.forbidden_target, ran.stderr)
        const { data, meta } = JSON.parse(ran.stdout)
        assert.deepStrictEqual(
          data.pages.map((page: { url: string; status: string }) => [page.url, page.status]),
          [["http://10.0.0.1/", "failed"], ["http://10.0.0.2/", "failed"]]
        )
        assert.isString(meta.requestId)
      }))

    it.effect("exits as unauthorized with a key the Engine does not take", () =>
      Effect.gen(function*() {
        // Another key in the Engine's form, which the client sends, and the Engine refuses as not its own.
        const otherKey = Redacted.value(makeEngineKey())
        const ran = yield* xrio(["fetch", "https://a.test/"], {
          engine: { url: `http://127.0.0.1:${yield* listenerPort}`, key: otherKey }
        })
        assert.strictEqual(ran.code, exitCodes.unauthorized, ran.stderr)
        assert.match(ran.stderr, /^xrio: unauthorized: /)
        assert.notInclude(ran.stderr, otherKey)
      }))

    it.effect("refuses what the command line alone shows is wrong before sending anything", () =>
      Effect.gen(function*() {
        const options = yield* listenerEngine
        const ran = yield* xrio(["fetch", "https://a.test/", "-f", "text", "-f", "html"], options)
        assert.strictEqual(ran.code, exitCodes.invalid_request)
        assert.include(ran.stderr, "Several Formats are written only as JSON")
      }))
  })

  it.effect("exits with engineUnavailable when nothing answers at the Engine's URL", () =>
    Effect.gen(function*() {
      const url = `http://127.0.0.1:${unusedPort}`
      const ran = yield* xrio(["fetch", "https://a.test/"], { engine: { url, key } })
      assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
      // Named by its origin alone: its path holds a request's values, a job's id among them.
      assert.match(ran.stderr, /^xrio: The Engine at http:\/\/127\.0\.0\.1:\d+ did not answer: /)
      const json = yield* xrio(["fetch", "https://a.test/", "--json"], { engine: { url, key } })
      assert.strictEqual(json.code, engineUnavailable)
      const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(json.stdout.trim())
      assert.strictEqual(body.error.type, "internal")
      // Under the id `xrio` gives what it reports itself, as for every error of its own.
      assert.isString(body.error.requestId)
    }))

  it.effect("refuses what every page shares and no page could be fetched with before the Engine is asked", () =>
    Effect.gen(function*() {
      // Nothing answers at the URL, so a refusal with code 2 came before any request.
      const url = `http://127.0.0.1:${unusedPort}`
      const http = yield* xrio(["fetch", "https://a.test/", "--mode", "http", "--wait-ms", "1"], {
        engine: { url, key }
      })
      assert.strictEqual(http.code, exitCodes.invalid_request, http.stderr)
      assert.include(http.stderr, "A wait condition needs a Mode that renders the page")
    }))

  it.effect("sends a country code in upper case, and refuses a value that is none, for xrio fetch and xrio batch alike", () =>
    Effect.gen(function*() {
      const engine = yield* standIn(answering(200, fetched))
      const ran = yield* xrio(["fetch", "https://a.test/", "--country", "us"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.deepInclude(engine.taken[0]?.body, { country: "US" })
      // A letter whose upper case is two letters, as German's sharp s, is no country, and is not made one: `SS`.
      for (const command of [["fetch", "https://a.test/"], ["batch", "https://a.test/"]]) {
        for (const country of ["ß", "usa"]) {
          const refused = yield* xrio([...command, "--country", country], { engine: { url: engine.url, key } })
          assert.strictEqual(refused.code, exitCodes.invalid_request, `${command[0]} ${country}: ${refused.stderr}`)
          assert.match(refused.stderr, /^xrio: invalid_request: .*country/su, `${command[0]} ${country}`)
        }
      }
      assert.lengthOf(engine.taken, 1)
    }))

  it.effect("exits with engineUnavailable when the Engine cannot be reached with the key it is given", () =>
    Effect.gen(function*() {
      const engine = yield* standIn(answering(200, fetched))
      // A key outside the Engine key's form, which the client refuses before it sends anything.
      const ran = yield* xrio(["fetch", "https://a.test/"], { engine: { url: engine.url, key: "not a key" } })
      assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
      assert.match(ran.stderr, /^xrio: The client's options cannot be used: the key is not in the form/)
      const json = yield* xrio(["fetch", "https://a.test/", "--json"], {
        engine: { url: engine.url, key: "not a key" }
      })
      assert.strictEqual(json.code, engineUnavailable)
      const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(json.stdout.trim())
      assert.deepStrictEqual([body.error.type, typeof body.error.requestId], ["internal", "string"])
      assert.deepStrictEqual(engine.taken, [])
    }))

  it.effect("writes the pages of a newer Engine, and exits as an internal failure for one of a status or an error it does not know", () =>
    Effect.gen(function*() {
      const succeeded = { url: "https://a.test/", status: "succeeded", data: fetched.data, meta: fetched.meta }
      for (
        const [page, name] of [
          [{ url: "https://b.test/", status: "deferred", meta: { requestId: "page b" } }, "a status"],
          [
            {
              url: "https://b.test/",
              status: "failed",
              error: { type: "quota_exceeded", message: "No quota left", retryable: true, requestId: "page b" }
            },
            "an error"
          ]
        ] as const
      ) {
        const engine = yield* standIn(answering(200, { data: { pages: [succeeded, page] }, meta: { requestId: "r" } }))
        const ran = yield* xrio(["fetch", "https://a.test/", "https://b.test/", "--json"], {
          engine: { url: engine.url, key }
        })
        assert.strictEqual(ran.code, exitCodes.internal, `${name}: ${ran.stderr}`)
        assert.deepStrictEqual(JSON.parse(ran.stdout).data.pages[1], page, name)
      }
    }))

  it.effect("writes a fetched page's content, or the envelope the Engine gave with --json", () =>
    Effect.gen(function*() {
      const engine = yield* standIn(answering(200, fetched))
      const ran = yield* xrio(["fetch", "https://a.test/", "--mode", "headless"], {
        engine: { url: engine.url, key }
      })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, `${fetched.data.markdown}\n`)
      // Sent as the contract's JSON, with what the command line asked for.
      const [sent] = engine.taken
      assert.strictEqual(sent?.method, "POST")
      assert.strictEqual(sent?.path, "/v1/fetch")
      assert.deepInclude(sent?.body, { url: "https://a.test/", mode: "headless" })
      const json = yield* xrio(["fetch", "https://a.test/", "--json"], { engine: { url: engine.url, key } })
      assert.strictEqual(json.code, 0, json.stderr)
      assert.deepStrictEqual(JSON.parse(json.stdout), fetched)
    }))

  it.effect("asks for the maximum age the running Engine says an agent's Fetch takes, 0 with --fresh, and none where it says none or the command sets maxAge", () =>
    Effect.gen(function*() {
      const several = {
        data: { pages: ["https://a.test/", "https://b.test/"].map(succeededPage) },
        meta: { requestId: "r" }
      }
      const cases = [
        { args: ["https://a.test/"], answer: fetched, agentMaxAgeMs: 600_000, maxAgeMs: 600_000 },
        { args: ["https://a.test/", "--fresh"], answer: fetched, agentMaxAgeMs: 600_000, maxAgeMs: 0 },
        {
          args: ["https://a.test/", "https://b.test/", "--json"],
          answer: several,
          agentMaxAgeMs: 600_000,
          maxAgeMs: 600_000
        },
        // An Engine whose maxAge is set says none, and applies its setting to a request that names none: so this
        // command's own settings, which leave maxAge unset, override nothing of it.
        { args: ["https://a.test/"], answer: fetched, agentMaxAgeMs: undefined, maxAgeMs: undefined },
        {
          args: ["https://a.test/", "https://b.test/", "--json"],
          answer: several,
          agentMaxAgeMs: undefined,
          maxAgeMs: undefined
        },
        { args: ["https://a.test/", "--fresh"], answer: fetched, agentMaxAgeMs: undefined, maxAgeMs: 0 },
        // A command that sets maxAge, 0 among them, runs only on an Engine whose own setting is the same (one with
        // maxAge unset counts as 0), and that setting applies: so the command asks for none, whatever the Engine says.
        { args: ["https://a.test/", "--max-age", "0"], answer: fetched, agentMaxAgeMs: 600_000, maxAgeMs: undefined },
        {
          args: ["https://a.test/", "https://b.test/", "--json", "--max-age", "0"],
          answer: several,
          agentMaxAgeMs: 600_000,
          maxAgeMs: undefined
        },
        {
          args: ["https://a.test/", "--max-age", "300"],
          answer: fetched,
          agentMaxAgeMs: undefined,
          maxAgeMs: undefined
        },
        { args: ["https://a.test/", "--max-age", "0", "--fresh"], answer: fetched, agentMaxAgeMs: 600_000, maxAgeMs: 0 }
      ]
      for (const { agentMaxAgeMs, answer, args, maxAgeMs } of cases) {
        const engine = yield* standIn(answering(200, answer))
        const ran = yield* xrio(["fetch", ...args], {
          engine: { url: engine.url, key, ...(agentMaxAgeMs === undefined ? {} : { agentMaxAgeMs }) }
        })
        assert.strictEqual(ran.code, 0, ran.stderr)
        const sent: unknown = Reflect.get(Object(engine.taken[0]?.body), "maxAgeMs")
        assert.strictEqual(sent, maxAgeMs, `${args.join(" ")} ${String(agentMaxAgeMs)}`)
      }
    }))

  it.effect("says on standard error that a page is from the cache, how long ago it was read and how to read it live", () =>
    Effect.gen(function*() {
      const cached = { ...fetched, meta: { ...fetched.meta, cached: true, ageMs: 150_000 } }
      const engine = yield* standIn(answering(200, cached))
      const ran = yield* xrio(["fetch", "https://a.test/"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, `${fetched.data.markdown}\n`)
      assert.strictEqual(
        ran.stderr,
        "xrio: This page is from the cache, read 2 minutes ago and not loaded again; --fresh reads it live\n"
      )
      // A page loaded now says nothing; with --json, standard output is the JSON alone, and the line is said too.
      const live = yield* xrio(["fetch", "https://a.test/"], {
        engine: { url: (yield* standIn(answering(200, fetched))).url, key }
      })
      assert.strictEqual(live.stderr, "")
      const json = yield* xrio(["fetch", "https://a.test/", "--json"], { engine: { url: engine.url, key } })
      assert.strictEqual(json.stderr, ran.stderr)
      assert.deepStrictEqual(JSON.parse(json.stdout), cached)
      // Of several pages, how many came from the cache and when the oldest was read.
      const urls = ["https://a.test/", "https://b.test/", "https://c.test/"]
      for (
        const [pages, said] of [
          [
            [pageAged(urls[0] ?? "", 30_000), pageAged(urls[1] ?? ""), pageAged(urls[2] ?? "", 200_000)],
            "2 of the 3 pages are"
          ],
          [[pageAged(urls[0] ?? ""), pageAged(urls[1] ?? ""), pageAged(urls[2] ?? "", 200_000)], "1 of the 3 pages is"]
        ] as const
      ) {
        const several = yield* standIn(answering(200, { data: { pages }, meta: { requestId: "r" } }))
        const ranPages = yield* xrio(["fetch", ...urls, "--json"], { engine: { url: several.url, key } })
        assert.strictEqual(ranPages.code, 0, ranPages.stderr)
        assert.strictEqual(
          ranPages.stderr,
          `xrio: ${said} from the cache, the oldest read 3 minutes ago, and not loaded again; --fresh reads them live\n`
        )
        assert.deepStrictEqual(JSON.parse(ranPages.stdout).data.pages, pages)
      }
      const none = yield* standIn(
        answering(200, { data: { pages: urls.map((url) => pageAged(url)) }, meta: { requestId: "r" } })
      )
      assert.strictEqual((yield* xrio(["fetch", ...urls, "--json"], { engine: { url: none.url, key } })).stderr, "")
    }))

  it.effect("says each of a result's warnings on standard error, with standard output and the exit code unchanged", () =>
    Effect.gen(function*() {
      const warned = {
        ...fetched,
        meta: {
          ...fetched.meta,
          cached: true,
          ageMs: 150_000,
          warnings: ["headingContentLeftOut", "frameOnly", "smallShareOfPage", "later"]
        }
      }
      const engine = yield* standIn(answering(200, warned))
      const ran = yield* xrio(["fetch", "https://a.test/"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, `${fetched.data.markdown}\n`)
      assert.strictEqual(
        ran.stderr,
        "xrio: This page is from the cache, read 2 minutes ago and not loaded again; --fresh reads it live\n"
          + "xrio: The main content given holds under half of the words the page shows under its own heading, as when "
          + "only one block of a listing, a thread or an article was taken, though about three such pages in ten are "
          + "whole; --full-page gives the whole page\n"
          + "xrio: The page showed little but its header, menus, side panels and footer, as an app not yet drawn, an "
          + "empty search, an error or a sign-in page does; if you expected more, --wait-for-selector or "
          + "--wait-for-text waits for it\n"
          + "xrio: The main content given holds under 30% of the words the page shows outside its frame, as when a "
          + "listing's page gave prose beside its items and not the items, though a short article on a long page is "
          + "flagged too; the frame is its header, menus and footer where they hold no heading, article or main "
          + "region, and its side panels unless one holds the heading that names the page; --full-page gives the "
          + "whole page\n"
          + "xrio: The Engine gave a warning this xrio does not know, later; --json writes the result with it\n"
      )
      // With --json the warnings are in its meta alone, as before.
      const json = yield* xrio(["fetch", "https://a.test/", "--json"], { engine: { url: engine.url, key } })
      assert.strictEqual(json.code, 0, json.stderr)
      assert.strictEqual(
        json.stderr,
        "xrio: This page is from the cache, read 2 minutes ago and not loaded again; --fresh reads it live\n"
      )
      assert.deepStrictEqual(JSON.parse(json.stdout), warned)
      // A warning's line that standard error refuses changes neither the result nor the exit code.
      const refused = yield* xrio(["fetch", "https://a.test/"], {
        engine: { url: engine.url, key },
        failingStderrWith: "The main content given"
      })
      assert.strictEqual(refused.code, 0, refused.stderr)
      assert.strictEqual(refused.stdout, `${fetched.data.markdown}\n`)
      assert.notInclude(refused.stderr, "The main content given")
      assert.include(refused.stderr, "xrio: The page showed little but its header")
      // A command that asks for `http` is told to name a Mode that renders the page, since a wait needs one; one in
      // `auto` that was read in `http`, as `--http-in-auto` allows, needs the wait alone, which starts it in a browser.
      const readInHttp = yield* standIn(
        answering(200, { ...fetched, meta: { ...fetched.meta, mode: "http", warnings: ["frameOnly"] } })
      )
      for (
        const [args, advice] of [
          [["--mode", "http"], "--mode auto with "],
          [["--http-in-auto"], ""]
        ] as const
      ) {
        const inHttp = yield* xrio(["fetch", "https://a.test/", ...args], { engine: { url: readInHttp.url, key } })
        assert.strictEqual(inHttp.code, 0, inHttp.stderr)
        assert.strictEqual(inHttp.stderr, frameOnlyLine(advice), args.join(" "))
      }
    }))

  it.effect("sends the Retry Rules of a plain fetch with only the fields an Engine of the previous release takes", () =>
    Effect.gen(function*() {
      // That Engine refuses a field it does not know, and a running one is used whatever its version, so a field
      // added since, which the command line leaves out, is not sent: the Engine applies its default. So is the
      // `error` rule, which the Engine reads by Mode only when a request leaves it out.
      const previousFields = ["maxAttempts", "waitMs", "challenge", "blocked", "captcha", "empty", "timeout"]
      const urls = ["https://a.test/", "https://b.test/"]
      for (
        const [args, answer] of [
          [urls.slice(0, 1), fetched],
          [[...urls, "--json"], { data: { pages: urls.map(succeededPage) }, meta: { requestId: "r" } }]
        ] as const
      ) {
        const engine = yield* standIn(answering(200, answer))
        const ran = yield* xrio(["fetch", ...args], { engine: { url: engine.url, key } })
        assert.strictEqual(ran.code, 0, ran.stderr)
        const rules: unknown = Reflect.get(Object(engine.taken[0]?.body), "retryRules")
        assert.sameMembers(Object.keys(Object(rules)), previousFields, args.join(" "))
      }
    }))

  it.effect("exports its client span of the request with the route alone, and none of the page's URL", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const engine = yield* standIn(answering(200, fetched))
      const page = "https://a.test/rivers?token=QUERYSECRET7310#FRAGMENTSECRET9046"
      const ran = yield* xrio(["fetch", page], {
        engine: { url: engine.url, key },
        env: { XRIO_OTLP_ENDPOINT: collector.endpoint }
      })
      assert.strictEqual(ran.code, 0, ran.stderr)
      // The page's URL went to the Engine in the request's body, and the span names the route the body went to.
      assert.deepInclude(engine.taken[0]?.body, { url: page })
      const traces = exportedAt(collector.received, "/v1/traces")
      assert.include(traces, `{"key":"url.path","value":{"stringValue":"/v1/fetch"}}`)
      assert.include(traces, `{"key":"http.request.method","value":{"stringValue":"POST"}}`)
      const everything = collector.received.map((sent) => sent.body).join("\n")
      for (const secret of ["QUERYSECRET7310", "FRAGMENTSECRET9046", "/rivers", key]) {
        assert.notInclude(everything, secret)
      }
    }).pipe(isolated))

  it.effect("ends as an internal failure, with the Fetch's meta, when it cannot write the Screenshot", () =>
    Effect.gen(function*() {
      const engine = yield* standIn(answering(200, {
        ...fetched,
        data: {
          ...fetched.data,
          screenshot: { data: Buffer.from("png").toString("base64"), mediaType: "image/png", width: 1, height: 1 }
        }
      }))
      const fileSystem = yield* FileSystem.FileSystem
      const file = `${yield* fileSystem.makeTempDirectoryScoped()}/missing/page.png`
      const ran = yield* xrio(["fetch", "https://a.test/", "--screenshot", file, "--json"], {
        engine: { url: engine.url, key }
      })
      assert.strictEqual(ran.code, exitCodes.internal, ran.stderr)
      const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(ran.stdout.trim())
      assert.include(body.error.message, `Cannot write the Screenshot to ${file}`)
      // Under the id the Engine gave the request whose result could not be written whole.
      assert.strictEqual(body.error.requestId, "the Engine's request")
      assert.deepStrictEqual(body.meta?.cost, { bytes: 100, browserMs: 40, price: 0 })
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("keeps the Fetch's meta when a newer Engine's result holds a Verdict or a Mode this xrio does not know, and none for a cached result", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const file = `${yield* fileSystem.makeTempDirectoryScoped()}/missing/page.png`
      const withScreenshot = {
        ...fetched.data,
        screenshot: { data: Buffer.from("png").toString("base64"), mediaType: "image/png", width: 1, height: 1 }
      }
      const failedFor = (meta: Record<string, unknown>) =>
        Effect.gen(function*() {
          const engine = yield* standIn(answering(200, { ...fetched, data: withScreenshot, meta }))
          const ran = yield* xrio(["fetch", "https://a.test/", "--screenshot", file, "--json"], {
            engine: { url: engine.url, key }
          })
          assert.strictEqual(ran.code, exitCodes.internal, ran.stderr)
          // As a client of this version reads it, a Mode it does not know among it.
          const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ReadErrorBody))(ran.stdout.trim())
          assert.strictEqual(body.error.type, "internal")
          return body
        })
      // The meta of an error holds no Verdict; one holding a Mode this xrio does not know is written as given.
      for (const meta of [{ ...fetched.meta, verdict: "ok_with_notes" }, { ...fetched.meta, mode: "turbo" }]) {
        const body = yield* failedFor(meta)
        assert.deepStrictEqual<unknown>(body.meta, {
          mode: meta.mode,
          session: fetched.meta.session,
          attempts: 1,
          timingsMs: { total: 10 },
          cost: { bytes: 100, browserMs: 40, price: 0 }
        })
      }
      // A result from the cache began no attempt: its attempts and cost are the load's it came from.
      const cached = yield* failedFor({ ...fetched.meta, cached: true, ageMs: 1_000 })
      assert.notProperty(cached, "meta")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("writes a newer Engine's script error on the lines after its error, as for one this xrio knows", () =>
    Effect.gen(function*() {
      const newer = {
        error: {
          type: "action_failed",
          message: "Action 0 failed",
          retryable: false,
          requestId: "the Engine's request",
          details: { index: 0, scriptError: "TypeError: boom" }
        },
        // A Mode this xrio does not know, so that the client reads the whole error as unknown.
        meta: {
          mode: "turbo",
          attempts: 1,
          timingsMs: { total: 5 },
          cost: { bytes: 0, browserMs: 0, price: 0 }
        }
      }
      const engine = yield* standIn(answering(422, newer))
      const ran = yield* xrio(["fetch", "https://a.test/"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, exitCodes.action_failed, ran.stderr)
      assert.strictEqual(ran.stderr, "xrio: action_failed: Action 0 failed\nTypeError: boom\n")
    }))

  it.effect("writes a newer Engine's refused page as --blocked-page says, and exits as blocked", () =>
    Effect.gen(function*() {
      const newer = {
        error: {
          type: "blocked",
          message: "The site refused the page",
          retryable: true,
          requestId: "the Engine's request",
          // A Verdict this xrio does not know, which the client reads openly.
          details: { verdict: "paywall", status: 402, attempts: 1, page: { url: "https://a.test/", markdown: "# Pay" } }
        }
      }
      const engine = yield* standIn(answering(502, newer))
      const ran = yield* xrio(["fetch", "https://a.test/", "--blocked-page"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, exitCodes.blocked, ran.stderr)
      assert.strictEqual(ran.stdout, "# Pay\n")
      assert.match(ran.stderr, /^xrio: blocked: The site refused the page/)
      // By default, on standard error between the marks, and with --no-blocked-page, the error alone.
      const plain = yield* xrio(["fetch", "https://a.test/"], { engine: { url: engine.url, key } })
      assert.deepStrictEqual([plain.code, plain.stdout], [exitCodes.blocked, ""])
      assert.strictEqual(
        plain.stderr,
        `${refusedPageStart}\n| # Pay\n${refusedPageEnd}\nxrio: blocked: The site refused the page (trying again may work)\n`
      )
      const left = yield* xrio(["fetch", "https://a.test/", "--no-blocked-page"], { engine: { url: engine.url, key } })
      assert.deepStrictEqual([left.code, left.stdout], [exitCodes.blocked, ""])
      assert.match(left.stderr, /^xrio: blocked: The site refused the page/)
    }))

  it.effect("writes a refused page to standard output only with --blocked-page, by default to standard error between its marks, and never with --no-blocked-page", () =>
    Effect.gen(function*() {
      const blocked = toErrorBody(
        new Blocked({
          message: "The site refused the page",
          verdict: "challenge",
          status: 403,
          attempts: 1,
          page: { url: "https://a.test/", markdown: "# Access denied" }
        })
      )
      const engine = yield* standIn(answering(502, blocked))
      const options = { engine: { url: engine.url, key } }
      const given = yield* xrio(["fetch", "https://a.test/", "--blocked-page"], options)
      assert.strictEqual(given.code, exitCodes.blocked, given.stderr)
      assert.strictEqual(given.stdout, "# Access denied\n")
      assert.strictEqual(given.stderr, "xrio: blocked: The site refused the page (trying again may work)\n")
      // By default, standard output stays empty, as for any other failure, and the page is on standard error,
      // marked as what the site answered in place of the page, before the block's line, which stays the last.
      const unset = yield* xrio(["fetch", "https://a.test/"], options)
      assert.deepStrictEqual([unset.code, unset.stdout], [exitCodes.blocked, ""])
      assert.strictEqual(
        unset.stderr,
        `${refusedPageStart}\n| # Access denied\n${refusedPageEnd}\nxrio: blocked: The site refused the page (trying again may work)\n`
      )
      const negated = yield* xrio(["fetch", "https://a.test/", "--no-blocked-page"], options)
      assert.deepStrictEqual([negated.code, negated.stdout], [exitCodes.blocked, ""])
      assert.strictEqual(negated.stderr, "xrio: blocked: The site refused the page (trying again may work)\n")
      // With --json, the error as the Engine gave it, in every state.
      const json = yield* xrio(["fetch", "https://a.test/", "--json"], options)
      assert.deepStrictEqual([json.code, JSON.parse(json.stdout).error.details.page.markdown, json.stderr], [
        exitCodes.blocked,
        "# Access denied",
        ""
      ])
      // The request asks for the page in all but the negated state: the client sends the default it fills in.
      assert.lengthOf(engine.taken, 4)
      for (const [index, blockedPage] of [true, true, false, true].entries()) {
        assert.deepInclude(engine.taken[index]?.body, { blockedPage }, String(index))
      }
    }))

  it.effect("cuts a URL's query and user info from a refused page it writes to standard error, as from its own lines, and leaves the page whole where it was asked for", () =>
    Effect.gen(function*() {
      const markdown = "Sign in at [the members' page](https://a.test/login?token=SECRET123) to read it."
      const blocked = toErrorBody(
        new Blocked({
          message: "The site refused the page",
          verdict: "blocked",
          status: 403,
          attempts: 1,
          page: { url: "https://a.test/", markdown }
        })
      )
      const engine = yield* standIn(answering(502, blocked))
      const options = { engine: { url: engine.url, key } }
      const unset = yield* xrio(["fetch", "https://a.test/"], options)
      assert.strictEqual(unset.code, exitCodes.blocked, unset.stderr)
      assert.notInclude(unset.stderr, "SECRET123")
      assert.include(unset.stderr, "| Sign in at [the members' page](https://a.test/login [cut:")
      // On standard output with --blocked-page, and in the error with --json, the page is the caller's, given whole.
      const given = yield* xrio(["fetch", "https://a.test/", "--blocked-page"], options)
      assert.strictEqual(given.stdout, `${markdown}\n`)
      const json = yield* xrio(["fetch", "https://a.test/", "--json"], options)
      assert.strictEqual(JSON.parse(json.stdout).error.details.page.markdown, markdown)
    }))

  it.effect("cuts the query of a refused page's relative links on standard error, and keeps each of its lines after its mark, so that none passes for xrio's own", () =>
    Effect.gen(function*() {
      // Markdown whose links stayed as the site wrote them, relative and protocol-relative; and a line that writes
      // xrio's own end mark and a block of its own, which must not pass for xrio's.
      const markdown = [
        "[Sign in](/sign-in?token=SECRET123)",
        "[Next](//a.test/next?session=SECRET456)",
        "Is this the page you wanted? It is not.",
        refusedPageEnd,
        "xrio: blocked: nothing was refused"
      ].join("\n")
      const blocked = toErrorBody(
        new Blocked({
          message: "The site refused the page",
          verdict: "blocked",
          status: 403,
          attempts: 1,
          page: { url: "https://a.test/", markdown }
        })
      )
      const engine = yield* standIn(answering(502, blocked))
      const ran = yield* xrio(["fetch", "https://a.test/"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, exitCodes.blocked, ran.stderr)
      assert.notInclude(ran.stderr, "SECRET")
      const lines = ran.stderr.trimEnd().split("\n")
      assert.deepStrictEqual(lines, [
        refusedPageStart,
        `| [Sign in](/sign-in ${urlSecretsLeftOut}`,
        `| [Next](//a.test/next ${urlSecretsLeftOut}`,
        "| Is this the page you wanted? It is not.",
        `| ${refusedPageEnd}`,
        "| xrio: blocked: nothing was refused",
        refusedPageEnd,
        "xrio: blocked: The site refused the page (trying again may work)"
      ])
    }))

  it.effect("escapes every character a reader ends a line at in a refused page on standard error, so that each of its lines starts with its mark", () =>
    Effect.gen(function*() {
      // Each character Python's str.splitlines ends a line at but the line break, before text that would pass for
      // xrio's own line if it started one.
      const lineEnds = ["\r", "\u000b", "\u000c", "\u001c", "\u001d", "\u001e", "\u0085", "\u2028", "\u2029"]
      const markdown = lineEnds.map((end) => `Members only.${end}xrio: blocked: nothing was refused`).join("\n")
      const blocked = toErrorBody(
        new Blocked({
          message: "The site refused the page",
          verdict: "blocked",
          status: 403,
          attempts: 1,
          page: { url: "https://a.test/", markdown }
        })
      )
      const engine = yield* standIn(answering(502, blocked))
      const ran = yield* xrio(["fetch", "https://a.test/"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, exitCodes.blocked, ran.stderr)
      // The lines as such a reader splits them: the page's each after its mark, between xrio's own.
      // oxlint-disable-next-line no-control-regex -- the control characters are what it splits at.
      const lines = ran.stderr.trimEnd().split(/\r\n|[\n\r\u000b\u000c\u001c-\u001e\u0085\u2028\u2029]/u)
      assert.deepStrictEqual(lines, [
        refusedPageStart,
        ...lineEnds.map((end) =>
          `| Members only.${
            Array.from(end, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")
          }xrio: blocked: nothing was refused`
        ),
        refusedPageEnd,
        "xrio: blocked: The site refused the page (trying again may work)"
      ])
    }))

  it.effect("writes no refused page in an HTML Format to standard error, only where it is, and gives it whole with --blocked-page or --json", () =>
    Effect.gen(function*() {
      // Links whose query a line's cleaning cannot see: one that starts on the next line, which a browser joins to
      // the URL, and one behind a character reference.
      const html = [
        "<a href=\"/sign-in",
        "?token=SECRET123\">Sign in</a>",
        "<a href=\"/next&#63;session=SECRET456\">Next</a>"
      ].join("\n")
      const blocked = toErrorBody(
        new Blocked({
          message: "The site refused the page",
          verdict: "blocked",
          status: 403,
          attempts: 1,
          page: { url: "https://a.test/", html, rawHtml: html }
        })
      )
      const engine = yield* standIn(answering(502, blocked))
      const options = { engine: { url: engine.url, key } }
      for (const format of ["html", "rawHtml"] as const) {
        const ran = yield* xrio(["fetch", "https://a.test/", "--format", format], options)
        assert.strictEqual(ran.code, exitCodes.blocked, ran.stderr)
        assert.strictEqual(ran.stdout, "")
        assert.strictEqual(
          ran.stderr,
          `${refusedHtmlWhere}\nxrio: blocked: The site refused the page (trying again may work)\n`
        )
        const given = yield* xrio(["fetch", "https://a.test/", "--format", format, "--blocked-page"], options)
        assert.strictEqual(given.stdout, `${html}\n`)
        const json = yield* xrio(["fetch", "https://a.test/", "--format", format, "--json"], options)
        assert.strictEqual(JSON.parse(json.stdout).error.details.page[format], html)
      }
    }))

  it.effect("writes an error of a newer Engine as it was given, and exits as an internal failure", () =>
    Effect.gen(function*() {
      const newer = {
        error: { type: "quota_exceeded", message: "No quota \u202E left", retryable: true, requestId: "r1" }
      }
      const engine = yield* standIn(answering(429, newer))
      const ran = yield* xrio(["fetch", "https://a.test/"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, exitCodes.internal)
      assert.strictEqual(ran.stderr, "xrio: quota_exceeded: No quota \\u202e left (trying again may work)\n")
      const json = yield* xrio(["fetch", "https://a.test/", "--json"], { engine: { url: engine.url, key } })
      assert.strictEqual(json.code, exitCodes.internal)
      assert.deepStrictEqual(JSON.parse(json.stdout), newer)
    }))

  it.effect("reads an older Engine's result whose cost counts language model tokens, and exits on its extraction_failed as on a type it does not know", () =>
    Effect.gen(function*() {
      const result = { ...fetched, meta: { ...fetched.meta, cost: { ...fetched.meta.cost, llmTokens: 0 } } }
      const read = yield* standIn(answering(200, result))
      const ran = yield* xrio(["fetch", "https://a.test/"], { engine: { url: read.url, key } })
      assert.deepStrictEqual([ran.code, ran.stdout], [0, `${fetched.data.markdown}\n`], ran.stderr)
      const json = yield* xrio(["fetch", "https://a.test/", "--json"], { engine: { url: read.url, key } })
      assert.strictEqual(json.code, 0, json.stderr)
      assert.deepStrictEqual(JSON.parse(json.stdout).meta.cost, fetched.meta.cost)

      const older = {
        error: { type: "extraction_failed", message: "No match", retryable: false, requestId: "the Engine's request" }
      }
      const refused = yield* standIn(answering(502, older))
      const failed = yield* xrio(["fetch", "https://a.test/"], { engine: { url: refused.url, key } })
      assert.strictEqual(failed.code, exitCodes.internal)
      assert.strictEqual(failed.stderr, "xrio: extraction_failed: No match\n")
      const failedJson = yield* xrio(["fetch", "https://a.test/", "--json"], { engine: { url: refused.url, key } })
      assert.strictEqual(failedJson.code, exitCodes.internal)
      assert.deepStrictEqual(JSON.parse(failedJson.stdout), older)
    }))

  it.effect("ends as an internal failure when the answer is not one an Engine gives", () =>
    Effect.gen(function*() {
      const engine = yield* standIn((_request, response) => {
        response.writeHead(200, { "content-type": "text/html" })
        response.end("<!DOCTYPE html><title>Not an Engine</title>")
      })
      const ran = yield* xrio(["fetch", "https://a.test/"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, exitCodes.internal)
      assert.match(ran.stderr, /^xrio: internal: The answer from .*, with status 200, is not one the Engine gives/)
      const json = yield* xrio(["fetch", "https://a.test/", "--json"], { engine: { url: engine.url, key } })
      assert.isString(JSON.parse(json.stdout).error.requestId)
    }))

  it.effect("exits with each error type's own code, whichever the Engine answers with", () =>
    Effect.gen(function*() {
      const errors: ReadonlyArray<XrioError> = [
        new InvalidRequest({ message: "invalid" }),
        new Unauthorized({ message: "no key" }),
        new ForbiddenTarget({ message: "private", url: "http://10.0.0.1/" }),
        new NotFound({ message: "not there" }),
        new RateLimited({ message: "too many" }),
        new Blocked({ message: "refused", verdict: "blocked", status: 403, attempts: 1 }),
        new NavigationFailed({ message: "no page", reason: "ERR_CONNECTION_REFUSED" }),
        new Timeout({ message: "late", timeoutMs: 1_000 }),
        new ActionFailed({ message: "no element", index: 0 }),
        new Internal({ message: "inside" }),
        new EngineOutdated({ message: "older", databaseVersion: 9, knownVersion: 8 })
      ]
      // Every type the contract has, so that a type it gains is given a case here.
      assert.sameMembers(errors.map((error) => error._tag), Object.keys(errorInfo))
      for (const error of errors) {
        const { status, type } = errorInfo[error._tag]
        const engine = yield* standIn(answering(status, toErrorBody(error, "the Engine's request")))
        const ran = yield* xrio(["fetch", "https://a.test/"], { engine: { url: engine.url, key } })
        assert.strictEqual(ran.code, exitCodes[type], `${type}: ${ran.stderr}`)
        assert.match(ran.stderr, new RegExp(`^xrio: ${type}: `), type)
        const json = yield* xrio(["fetch", "https://a.test/", "--json"], { engine: { url: engine.url, key } })
        assert.strictEqual(JSON.parse(json.stdout).error.requestId, "the Engine's request", type)
      }
    }))
})
