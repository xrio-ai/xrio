// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it, layer } from "@effect/vitest"
import { exportedAt, isolated, makeCollector } from "@xrio-ai/engine/test/Collector"
import { unusedPort } from "@xrio-ai/engine/test/Servers"
import { Effect, Layer, Schema } from "effect"
import type { IncomingMessage, ServerResponse } from "node:http"
import {
  Blocked,
  errorInfo,
  ForbiddenTarget,
  Internal,
  InvalidRequest,
  maxSearchQueryLength,
  NavigationFailed,
  SearchResponse,
  Timeout,
  toErrorBody,
  Unauthorized,
  type XrioError
} from "xrio-contract"
import { exitCodes, usageError } from "../src/ExitCode.ts"
import { queryOf } from "../src/SearchCommand.ts"
import { namings } from "./BackendNames.ts"
import { withoutShellProxies } from "./Proxies.ts"
import { key, listenerEngine, listening } from "./RestClient.ts"
import { refusedQuery, searchingEngine } from "./SearchingEngine.ts"
import { standIn } from "./StandInEngine.ts"
import { pressed, scriptedTerminal, typed, xrio } from "./Xrio.ts"

// The client is given its key, but a proxy of the shell's could still carry its requests elsewhere.
withoutShellProxies()

/** Answers with `status` and `body` as JSON. */
const answering = (status: number, body: unknown) => (_request: IncomingMessage, response: ServerResponse) => {
  response.writeHead(status, { "content-type": "application/json" })
  response.end(JSON.stringify(body))
}

/** A Search's answer as the Engine's REST API gives it, with every field a result and the page's extras may have. */
const searched = Schema.encodeSync(SearchResponse)(
  Schema.decodeUnknownSync(SearchResponse)({
    data: {
      results: [
        {
          position: 1,
          url: "https://example.com/rivers/nile",
          title: "The Nile",
          displayedUrl: "example.com > rivers",
          siteName: "Example",
          snippet: "The longest river in Africa.",
          date: "Mar 3, 2025",
          sitelinks: [{ title: "Sources", url: "https://example.com/rivers/nile/sources" }]
        },
        { position: 2, url: "https://example.org/amazon", title: "The Amazon" }
      ],
      answerBox: "The Nile, at about 6,650 km",
      peopleAlsoAsk: ["Which river is the longest?"],
      relatedSearches: ["longest rivers in Asia"]
    },
    meta: {
      requestId: "the Engine's request",
      backend: "duckduckgo",
      pages: [{ status: 200, verdict: "ok", mode: "headless", session: { id: "s1", os: "windows" }, attempts: 1 }],
      timingsMs: { total: 900 },
      cost: { bytes: 1000, browserMs: 800 }
    }
  })
)

/** What `xrio search` writes of `searched` without `--json`. */
const searchedLines = [
  "2 results from duckduckgo",
  "",
  "Answer: The Nile, at about 6,650 km",
  "",
  "1. The Nile",
  "   https://example.com/rivers/nile",
  "   Mar 3, 2025 · The longest river in Africa.",
  "   - Sources: https://example.com/rivers/nile/sources",
  "",
  "2. The Amazon",
  "   https://example.org/amazon",
  "",
  "People also ask:",
  "- Which river is the longest?",
  "",
  "Related searches:",
  "- longest rivers in Asia",
  ""
].join("\n")

/** The line of `xrio search`'s help that describes `--backend`, without its indent and the space before the text. */
const backendHelpLine = (help: string) =>
  (help.split("\n").find((line) => line.trim().startsWith("--backend ")) ?? "").trim().replace(/ {2,}/u, " ")

describe("xrio search", () => {
  it.effect("writes the results, the answer and the page's extras, naming the backend that answered, or the envelope with --json", () =>
    Effect.gen(function*() {
      const engine = yield* standIn(answering(200, searched))
      const ran = yield* xrio(["search", "longest", "river"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, searchedLines)
      assert.strictEqual(ran.stderr, "")
      const json = yield* xrio(["search", "longest river", "--json"], { engine: { url: engine.url, key } })
      assert.strictEqual(json.code, 0, json.stderr)
      assert.deepStrictEqual(JSON.parse(json.stdout), searched)
    }))

  it.effect("sends the contract's JSON: the words as one query, the time's default filled in and no limit, and each flag as its field", () =>
    Effect.gen(function*() {
      const engine = yield* standIn(answering(200, searched))
      const plain = yield* xrio(["search", "longest", "river"], { engine: { url: engine.url, key } })
      assert.strictEqual(plain.code, 0, plain.stderr)
      const every = yield* xrio([
        "search",
        "longest river",
        "--limit",
        "5",
        "--country",
        "us",
        "--language",
        "pt-BR",
        "--backend",
        "bing",
        "--timeout",
        "30"
      ], { engine: { url: engine.url, key } })
      assert.strictEqual(every.code, 0, every.stderr)
      assert.deepStrictEqual(engine.taken.map(({ method, path }) => [method, path]), [
        ["POST", "/v1/search"],
        ["POST", "/v1/search"]
      ])
      assert.deepStrictEqual(engine.taken.map(({ body }) => body), [
        { query: "longest river", timeoutMs: 60_000 },
        { query: "longest river", limit: 5, country: "US", language: "pt-BR", backend: "bing", timeoutMs: 30_000 }
      ])
    }))

  it.effect("refuses what the contract refuses before reaching any Engine, quoting none of the query", () =>
    Effect.gen(function*() {
      // Nothing answers at the URL, so a refusal with code 2 came before any request.
      const engine = { url: `http://127.0.0.1:${unusedPort}`, key }
      const cases: ReadonlyArray<readonly [ReadonlyArray<string>, RegExp]> = [
        [["search", " \t "], /at \["query"\]/u],
        [["search", "QUERYSECRET4417".padEnd(513, "x")], /at \["query"\]/u],
        // As long as the system lets an argument be, read only as far as the contract's refusal by length needs.
        [["search", "QUERYSECRET4417".padEnd(131_000, "x")], /at \["query"\]/u],
        // Each word within the bound, and the query past it only once they are joined.
        [["search", "QUERYSECRET4417".padEnd(300, "x"), "y".repeat(300)], /at \["query"\]/u],
        // A letter whose upper case is two letters, as German's sharp s, is no country, and is not made one.
        [["search", "QUERYSECRET4417", "--country", "\u00df"], /at \["country"\]/u],
        [["search", "QUERYSECRET4417", "--language", "english"], /at \["language"\]/u],
        [["search", "QUERYSECRET4417", "--country", "USA"], /at \["country"\]/u]
      ]
      for (const [args, field] of cases) {
        const ran = yield* xrio(args, { engine })
        assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
        assert.strictEqual(ran.stdout, "")
        assert.match(ran.stderr, /^xrio: invalid_request: /u)
        assert.match(ran.stderr, field)
        assert.notInclude(ran.stderr, "QUERYSECRET4417")
      }
      // Out of the contract's bounds, as the parser reads them: a limit, and a timeout in seconds.
      for (const flag of [["--limit", "0"], ["--limit", "51"], ["--timeout", "0"], ["--timeout", "291"]]) {
        const ran = yield* xrio(["search", "rivers", ...flag], { engine })
        assert.strictEqual(ran.code, usageError, `${flag.join(" ")}: ${ran.stderr}`)
        assert.strictEqual(ran.stdout, "")
      }
      // google as any other name the contract does not list, in the same words.
      const [google, another] = [
        yield* xrio(["search", "rivers", "--backend", "google"], { engine }),
        yield* xrio(["search", "rivers", "--backend", "altavista"], { engine })
      ]
      assert.deepStrictEqual([google.code, google.stdout], [usageError, ""], google.stderr)
      assert.strictEqual(google.stderr.replace("google", "altavista"), another.stderr)
      for (const accepted of [["--limit", "1"], ["--limit", "50"], ["--timeout", "1"], ["--timeout", "290"]]) {
        // Read and sent: the Engine's absence, not the flag, ends it.
        const ran = yield* xrio(["search", "rivers", ...accepted], { engine })
        assert.strictEqual(ran.code, 3, `${accepted.join(" ")}: ${ran.stderr}`)
      }
    }))

  it.effect("quotes none of the command line's values in the parser's refusals, a query read as a flag among them", () =>
    Effect.gen(function*() {
      const engine = { url: `http://127.0.0.1:${unusedPort}`, key }
      // An exact phrase, in quotes, with a backslash: characters a hint written as JSON writes otherwise.
      const phrase = `${String.fromCharCode(34)}QUERYSECRET8812 rivers${String.fromCharCode(92)}${
        String.fromCharCode(34)
      }`
      for (
        const { args, hint } of [
          { args: ["search", "--private QUERYSECRET8812 phrase"] },
          { args: ["search", "-QUERYSECRET8812"] },
          { args: ["search", "--limit", "QUERYSECRET8812", "rivers"] },
          { args: ["search", "--no-json=QUERYSECRET8812", "rivers"] },
          { args: ["--log-level", "debug", "search", "--QUERYSECRET8812"] },
          // A word of the query before the command's name, which the parser takes for an unknown subcommand.
          { args: ["QUERYSECRET8812", "search", "rivers"] },
          { args: ["search", "--limit", phrase, "maps"] },
          { args: ["search", `--no-json=${phrase}`, "maps"] },
          // A value of a letter, which the hint's own words hold: the hint says where to read what the flag takes,
          // and holds none of the value's text.
          {
            args: ["search", "--limit", "a", "maps"],
            hint: `Invalid value for flag --limit: "(not shown)". Expected: what xrio search --help gives for --limit`
          }
        ]
      ) {
        const ran = yield* xrio(args, { engine })
        assert.strictEqual(ran.code, usageError, ran.stderr)
        assert.strictEqual(ran.stdout, "")
        assert.include(ran.stderr, "(not shown)", args.join(" "))
        assert.notInclude(ran.stderr, "QUERYSECRET8812", args.join(" "))
        if (hint !== undefined) assert.include(ran.stderr, hint, args.join(" "))
      }
      // One of Effect's own flags that starts the wizard and a value it reads as that flag's, before the command's
      // name: refused before the parser reads it, as the wizard's previews would repeat the words before the name.
      const wizard = yield* xrio(["--no-wizard", "true", "search", "--private QUERYSECRET8812 phrase"], { engine })
      assert.strictEqual(wizard.code, usageError, wizard.stderr)
      assert.include(wizard.stderr, "takes no other word than the command's name")
      assert.notInclude(wizard.stderr, "QUERYSECRET8812")
      // Another command's refusal still names what it refused, cut of a URL's secrets alone.
      const fetched = yield* xrio(["fetch", "--private-flag", "https://example.com/"], { engine })
      assert.strictEqual(fetched.code, usageError, fetched.stderr)
      assert.include(fetched.stderr, "--private-flag")
    }))

  it.effect("shows no word of a query typed at the wizard's prompt in its previews of the command line", () =>
    Effect.gen(function*() {
      const prompts: Array<string> = []
      const ran = yield* xrio(["search", "--wizard"], {
        terminal: yield* scriptedTerminal((shown) => {
          prompts.push(shown)
          // How many words the query is typed as, asked before the words themselves, whose prompt also names the
          // query: one, its default.
          if (shown.includes(" count ")) return [pressed("enter")]
          // Each optional flag left unset, and the question whether to run the command quit.
          if (shown.includes("Set ")) return [pressed("n", "n")]
          // The query's own prompt: its words typed as one, then the end of the line.
          if (/query/iu.test(shown)) return typed("QUERYSECRET3390 rivers")
          return undefined
        })
      })
      // One prompt for the query, as a count of one asks; the query typed at the count prompt asked for thousands.
      const asked = prompts.filter((shown) => /query/iu.test(shown) && !shown.includes(" count "))
      assert.lengthOf(asked, 1, prompts.join("\n---\n"))
      assert.include(ran.stderr, "Command ready", prompts.join("\n---\n"))
      assert.include(ran.stderr, "<redacted>")
      assert.notInclude(ran.stdout + ran.stderr, "QUERYSECRET3390")
    }))

  it.effect("writes a results page's text on one line each, so that none starts a line of its own or acts on the terminal", () =>
    Effect.gen(function*() {
      const forged = {
        ...searched,
        data: {
          results: [{
            position: 1,
            url: "https://example.com/?q=a\\b",
            title: "Rivers\n\n2. Forged\u001b[31m",
            snippet: "Line\u2028Break \u202Eright",
            sitelinks: [{ title: "Back\\slash, \\u2028 as text", url: "https://example.com/a?q=\\" }]
          }],
          peopleAlsoAsk: ["Why\r?"],
          relatedSearches: []
        }
      }
      const engine = yield* standIn(answering(200, forged))
      const ran = yield* xrio(["search", "rivers"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        [
          "1 result from duckduckgo",
          "",
          "1. Rivers\\u000a\\u000a2. Forged\\u001b[31m",
          // A URL as the parser writes it, its backslash kept one, so that it leads where the result does.
          "   https://example.com/?q=a\\b",
          "   Line\\u2028Break \\u202eright",
          // A backslash kept one before an `s`, and doubled before a `u`, where the text of an escape follows it.
          "   - Back\\slash, \\\\u2028 as text: https://example.com/a?q=\\",
          "",
          "People also ask:",
          "- Why\\u000d?",
          ""
        ].join("\n")
      )
    }))

  it.effect("reads a newer Engine's answer openly: a backend or a field it does not know is written as given or left out", () =>
    Effect.gen(function*() {
      const newer = {
        data: {
          results: [{
            position: 1,
            url: "https://example.com/",
            title: "Rivers",
            thumbnail: "https://example.com/t.png"
          }],
          peopleAlsoAsk: [],
          relatedSearches: [],
          videos: [{ title: "A river" }]
        },
        meta: { ...searched.meta, backend: "newsearch" }
      }
      const engine = yield* standIn(answering(200, newer))
      const ran = yield* xrio(["search", "rivers"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, "1 result from newsearch\n\n1. Rivers\n   https://example.com/\n")
      const json = yield* xrio(["search", "rivers", "--json"], { engine: { url: engine.url, key } })
      assert.strictEqual(json.code, 0, json.stderr)
      const written = JSON.parse(json.stdout)
      assert.strictEqual(written.meta.backend, "newsearch")
      assert.deepStrictEqual(written.data, {
        results: [{ position: 1, url: "https://example.com/", title: "Rivers" }],
        peopleAlsoAsk: [],
        relatedSearches: []
      })
    }))

  it.effect("says when the search found nothing", () =>
    Effect.gen(function*() {
      const none = { ...searched, data: { results: [], peopleAlsoAsk: [], relatedSearches: ["rivers"] } }
      const engine = yield* standIn(answering(200, none))
      const ran = yield* xrio(["search", "rivers"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, "No results from duckduckgo\n\nRelated searches:\n- rivers\n")
    }))

  it.effect("names the corrected spelling the results are for, under the line that counts them, on a line of its own", () =>
    Effect.gen(function*() {
      const corrected = {
        ...searched,
        data: { results: [], peopleAlsoAsk: [], relatedSearches: [], correctedQuery: "longest river\nforged line" }
      }
      const engine = yield* standIn(answering(200, corrected))
      const ran = yield* xrio(["search", "longets", "river"], { engine: { url: engine.url, key } })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(
        ran.stdout,
        "No results from duckduckgo\nResults for the corrected spelling: longest river\\u000aforged line\n"
      )
    }))

  it.effect("exits with each error type's own code a Search can end with, the error written under the Engine's id", () =>
    Effect.gen(function*() {
      const errors: ReadonlyArray<XrioError> = [
        new InvalidRequest({ message: "invalid" }),
        new Unauthorized({ message: "no key" }),
        new ForbiddenTarget({ message: "private", url: "http://10.0.0.1/" }),
        new Blocked({ message: "refused", verdict: "captcha", status: 200, attempts: 3 }),
        new NavigationFailed({ message: "no page", reason: "ERR_CONNECTION_REFUSED" }),
        new Timeout({ message: "late", timeoutMs: 1_000 }),
        new Internal({ message: "inside" })
      ]
      for (const error of errors) {
        const { status, type } = errorInfo[error._tag]
        const engine = yield* standIn(answering(status, toErrorBody(error, "the Engine's request")))
        const ran = yield* xrio(["search", "rivers"], { engine: { url: engine.url, key } })
        assert.strictEqual(ran.code, exitCodes[type], `${type}: ${ran.stderr}`)
        assert.strictEqual(ran.stdout, "", type)
        assert.match(ran.stderr, new RegExp(`^xrio: ${type}: `), type)
        const json = yield* xrio(["search", "rivers", "--json"], { engine: { url: engine.url, key } })
        assert.strictEqual(json.code, exitCodes[type], type)
        const body = JSON.parse(json.stdout)
        assert.deepStrictEqual([body.error.type, body.error.requestId], [type, "the Engine's request"])
      }
    }))

  it.effect("exports its client span with the route alone, and no word of the query", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const engine = yield* standIn(answering(200, searched))
      const ran = yield* xrio([
        "search",
        "QUERYSECRET5821",
        "QUERYSECRET7741?token=QUERYSECRET6630",
        "--log-level",
        "debug"
      ], {
        engine: { url: engine.url, key },
        env: { XRIO_OTLP_ENDPOINT: collector.endpoint }
      })
      assert.strictEqual(ran.code, 0, ran.stderr)
      // The query went to the Engine in the request's body, and the span names the route the body went to.
      assert.deepInclude(engine.taken[0]?.body, { query: "QUERYSECRET5821 QUERYSECRET7741?token=QUERYSECRET6630" })
      const traces = exportedAt(collector.received, "/v1/traces")
      assert.include(traces, `{"key":"url.path","value":{"stringValue":"/v1/search"}}`)
      const everything = collector.received.map((sent) => sent.body).join("\n")
      for (const secret of ["QUERYSECRET5821", "QUERYSECRET7741", "QUERYSECRET6630", key]) {
        assert.notInclude(everything, secret)
        assert.notInclude(ran.stderr, secret)
      }
    }).pipe(isolated))

  it.effect("names every backend in its help and none as the Engine's own", () =>
    Effect.gen(function*() {
      const help = yield* xrio(["search", "--help"])
      assert.strictEqual(help.code, 0, help.stderr)
      assert.strictEqual(
        backendHelpLine(help.stdout),
        "--backend choice The Search Backend to search with, and no other; without it, the one --search-backend names, "
          + "and no other, or else the Engine's own, in which case a Search its site refuses, whose results page "
          + "cannot be read or, fetched once more, is not taken as an answer to the query, as one with too few results "
          + "for a first page or with results about something else, or whose results page the site's limits, as a "
          + "refusal's Retry-After or the Engine's own interval between its requests, hold past the time it has left, "
          + "is tried once more on another backend; where that other backend's first results page is read without a "
          + "browser, it is also asked for beside the first, but for a query whose results page on the first shows a "
          + "part only a browser's page holds, and in full, whatever the query, once half the Search's time has passed "
          + "without an answer; the first backend to answer with results about the query answers, or else one with "
          + "results about something else; before half that time, the other answers while the first still loads only "
          + "with as many results as the Search wants; once, of the Searches that name none, start on the first and "
          + "end while it is not held, the other has answered two in a row with results, in time, the first having "
          + "ended without an answer the Searcher takes about the query, but for an end on a page the site's limits "
          + "held past the time left that the site had not refused first, or not having ended yet once its page read "
          + "without a browser had been asked of its site, such Searches start on the other for ten minutes, the first "
          + "then asked beside it as the other is asked beside the first otherwise, but for a query whose first "
          + "results page either backend reads only in a browser, and one that ends there without results, but for an "
          + "error of the Engine's own, is tried once more on the first while it has time left (choices: bing, "
          + "duckduckgo)"
      )
      // Each named in the lists of --backend and --search-backend, and nowhere else.
      assert.deepStrictEqual(namings(help.stdout), [2, 2, 0])
    }))

  layer(listening.pipe(Layer.provideMerge(searchingEngine)), { excludeTestServices: true })("of an Engine", (it) => {
    it.effect("searches through the Engine's REST API, and exits as blocked when the site refuses the results page", () =>
      Effect.gen(function*() {
        const options = yield* listenerEngine
        const ran = yield* xrio(["search", "long", "rivers", "--backend", "bing", "--limit", "2"], options)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.strictEqual(
          ran.stdout,
          [
            "2 results from bing",
            "",
            "1. River 1",
            "   https://example.com/rivers/1",
            "",
            "2. River 2",
            "   https://example.com/rivers/2",
            "",
            "Related searches:",
            "- long rivers",
            ""
          ].join("\n")
        )
        const refused = yield* xrio(["search", refusedQuery, "--backend", "bing"], options)
        assert.strictEqual(refused.code, exitCodes.blocked, refused.stderr)
        assert.strictEqual(refused.stdout, "")
        assert.match(refused.stderr, /^xrio: blocked: /u)
      }))
  })
})

describe("xrio search's reading of its command line", () => {
  it("reads a query's words no further than its bound, the space between two words counted", () => {
    const bound = 2 * maxSearchQueryLength + 1
    // A first word one short of the bound less a space: the space and one letter of the next word fill it.
    assert.strictEqual(queryOf(["a".repeat(bound - 2), "bb"]), `${"a".repeat(bound - 2)} b`)
    // A first word that leaves room for the space alone: the space is still added, so the query is long enough to be
    // refused, and no letter of the next word is read.
    assert.strictEqual(queryOf(["a".repeat(bound - 1), "bb"]), `${"a".repeat(bound - 1)} `)
    // A first word at the bound: nothing of the next is read.
    assert.strictEqual(queryOf(["a".repeat(bound), "bb"]), "a".repeat(bound))
    assert.strictEqual(queryOf(["a".repeat(bound + 5)]).length, bound)
    assert.strictEqual(queryOf(["longest", "river"]), "longest river")
  })
})
