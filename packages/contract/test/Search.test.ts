// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Cause, Effect, Exit, Schema, Tracer } from "effect"
import {
  argumentsJsonSchema,
  decodeSearchRequest,
  FetchRequest,
  maxSearchLimit,
  maxSearchQueryLength,
  SearchBackendName,
  SearchRequest,
  SearchResponse
} from "../src/index.ts"

/**
 * The message of the `InvalidRequest` a request is refused with, and the
 * failure as Effect renders it, its message and stack, which is what a span
 * that ends with the failure records of it.
 */
const refusalWhole = (input: unknown) =>
  Effect.gen(function*() {
    const exit = yield* Effect.exit(decodeSearchRequest(input))
    if (Exit.isSuccess(exit)) return assert.fail("Expected the request to be refused")
    const error = Cause.squash(exit.cause)
    assert.instanceOf(error, Error)
    assert.strictEqual(Reflect.get(error, "_tag"), "InvalidRequest")
    return { message: error.message, rendered: Cause.pretty(exit.cause) }
  })

const refusal = (input: unknown) => Effect.map(refusalWhole(input), ({ message }) => message)

/**
 * What the span of a refused request's decoding ends with, as an exporter of
 * spans reads it: the failure as Effect renders it, which becomes the span's
 * status, and each error's message and stack, which become its exception
 * events.
 */
const decodeSpanText = (input: unknown) =>
  Effect.gen(function*() {
    const ended: Array<Exit.Exit<unknown, unknown>> = []
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options)
        const end = span.end.bind(span)
        span.end = (time, exit) => {
          if (span.name === "SearchRequest.decode") ended.push(exit)
          end(time, exit)
        }
        return span
      }
    })
    yield* Effect.exit(decodeSearchRequest(input)).pipe(Effect.withTracer(tracer))
    const [exit] = ended
    if (exit === undefined || Exit.isSuccess(exit)) return assert.fail("Expected the decoding's span to end refused")
    return [
      Cause.pretty(exit.cause),
      ...Cause.prettyErrors(exit.cause).flatMap((error) => [error.message, error.stack ?? ""])
    ].join("\n")
  })

/** The query's field in the request's JSON Schema. */
const queryInDocument = Schema.decodeUnknownSync(
  Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))
)(argumentsJsonSchema(SearchRequest)["properties"])["query"] ?? {}

/** The `timeoutMs` field in the JSON Schema of the request `schema`. */
const timeoutOf = (schema: Schema.Top) =>
  Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)))(
    argumentsJsonSchema(schema)["properties"]
  )["timeoutMs"] ?? {}

/** What a refusal writes in place of a field's name the contract does not know. */
const unknownField = "[a field the contract does not know]"

/** A character of two UTF-16 code units, one code point. */
const globe = String.fromCodePoint(0x1f30d)

describe("SearchRequest", () => {
  it.effect("fills in the time's default, and none for the limit, the backend, the country or the language", () =>
    Effect.gen(function*() {
      const request = yield* decodeSearchRequest({ query: "coffee grinders" })
      assert.strictEqual(request.query, "coffee grinders")
      assert.strictEqual(request.timeoutMs, 60_000)
      // No limit, so that the Search reads its first results page alone, rather than one of 10 that pages.
      assert.isFalse("limit" in request)
      assert.isUndefined(request.backend)
      assert.isUndefined(request.country)
      assert.isUndefined(request.language)
      // A decoded request always has its time, so its type says so: this does
      // not compile if it is typed as possibly missing.
      const filled: { readonly timeoutMs: number } = request
      assert.strictEqual(filled.timeoutMs, 60_000)
    }))

  it("fills in the same default when constructed in code, and no limit", () => {
    const request = new SearchRequest({ query: "coffee grinders" })
    assert.strictEqual(request.timeoutMs, 60_000)
    assert.isFalse("limit" in request)
    assert.isFalse("backend" in request)
  })

  it.effect("keeps explicit values", () =>
    Effect.gen(function*() {
      const request = yield* decodeSearchRequest({
        query: "café near me",
        limit: 50,
        country: "BR",
        language: "pt-BR",
        backend: "duckduckgo",
        timeoutMs: 1_000
      })
      assert.deepStrictEqual(
        [request.query, request.limit, request.country, request.language, request.backend, request.timeoutMs],
        ["café near me", 50, "BR", "pt-BR", "duckduckgo", 1_000]
      )
    }))

  it.effect.each(SearchBackendName.literals)(
    "takes the backend %s",
    (backend) =>
      Effect.gen(function*() {
        assert.strictEqual((yield* decodeSearchRequest({ query: "q", backend })).backend, backend)
      })
  )

  it("names two backends, bing and duckduckgo", () => {
    assert.deepStrictEqual(SearchBackendName.literals, ["bing", "duckduckgo"])
  })

  it.effect("refuses google as it refuses any name it does not list, in the same words", () =>
    Effect.gen(function*() {
      assert.strictEqual(
        yield* refusal({ query: "q", backend: "google" }),
        yield* refusal({ query: "q", backend: "altavista" })
      )
    }))

  it.effect("takes a query of the greatest length, each code point counted once", () =>
    Effect.gen(function*() {
      for (const query of ["q".repeat(maxSearchQueryLength), globe.repeat(maxSearchQueryLength)]) {
        assert.strictEqual((yield* decodeSearchRequest({ query })).query, query)
      }
    }))

  it.effect.each([
    ["no query", {}],
    ["an empty query", { query: "" }],
    ["a query of white space alone", { query: " \t\n " }],
    ["a query longer than the greatest length", { query: "q".repeat(maxSearchQueryLength + 1) }],
    ["a query of more code points than the greatest length", { query: globe.repeat(maxSearchQueryLength + 1) }],
    ["a query with half of a character", { query: JSON.parse(`"coffee \\ud800"`) }],
    ["a query with the other half of one", { query: JSON.parse(`"\\udc00 coffee"`) }],
    ["a query of a no-break space and an ideographic space", { query: "\u00a0\u3000" }],
    ["a query that is no text", { query: 42 }],
    ["a limit of 0", { query: "q", limit: 0 }],
    ["a limit past the most", { query: "q", limit: maxSearchLimit + 1 }],
    ["a fractional limit", { query: "q", limit: 1.5 }],
    ["a timeout too short", { query: "q", timeoutMs: 999 }],
    ["a timeout too long", { query: "q", timeoutMs: 290_001 }],
    ["a backend the Engine has not", { query: "q", backend: "altavista" }],
    ["a backend's name in another case", { query: "q", backend: "Bing" }],
    ["a country in lower case", { query: "q", country: "us" }],
    ["a language in upper case", { query: "q", language: "EN" }],
    ["a language with an underscore", { query: "q", language: "en_US" }],
    ["a language's name", { query: "q", language: "english" }],
    ["a language with a region in lower case", { query: "q", language: "pt-br" }],
    ["a null backend", { query: "q", backend: null }]
  ])("refuses %s", ([, input]) => Effect.asVoid(refusal(input)))

  it.effect("refuses a field it does not take, and says so without its name", () =>
    Effect.gen(function*() {
      const message = yield* refusal({ query: "q", limt: 5 })
      assert.include(message, unknownField)
      assert.notInclude(message, "limt")
      assert.notInclude(message, "fields the contract does not know")
    }))

  it.effect("says how many fields it does not take a request holds, when it holds more than one", () =>
    Effect.gen(function*() {
      const message = yield* refusal({ query: "q", limt: 5, lang: "en", backned: "x" })
      assert.include(message, "The request holds 3 fields the contract does not know")
      for (const key of ["limt", "lang", "backned"]) assert.notInclude(message, key)
    }))

  it.effect("names a field a Search takes, whatever the query holds", () =>
    Effect.gen(function*() {
      assert.include(yield* refusal({ query: "country music", country: "us" }), `["country"]`)
      assert.include(yield* refusal({ query: "jquery \ud800" }), `["query"]`)
    }))

  it.effect("names no field it does not take whose name, with the path around it, is the query", () =>
    Effect.gen(function*() {
      // The message writes a key as `at ["<key>"]`, so this key would make the query of it.
      const query = `at ["7z`
      const { message, rendered } = yield* refusalWhole({ query, "7z-field": true })
      assert.notInclude(message, query)
      assert.notInclude(rendered, query)
    }))

  it.effect("ends the decoding's span with no part of the query, for a field whose name holds it in any form", () =>
    Effect.gen(function*() {
      for (
        const [query, key] of [[`at ["7z`, "7z-field"], ["private search phrase", "PRIVATE SEARCH PHRASE"]] as const
      ) {
        const exported = yield* decodeSpanText({ query, [key]: true })
        assert.notInclude(exported.toLowerCase(), query.toLowerCase())
        assert.notInclude(exported, key)
        assert.include(exported, unknownField)
      }
    }))

  it.effect.each([maxSearchQueryLength + 1, 2 * maxSearchQueryLength + 1])(
    "names no field it does not take beside a query of %i characters, past the greatest length",
    (length) =>
      Effect.gen(function*() {
        // "limt" shares nothing with the query.
        const message = yield* refusal({ query: "q".repeat(length), limt: 1 })
        assert.include(message, unknownField)
        assert.notInclude(message, "limt")
      })
  )

  it.effect.each(
    [
      ["the query", "private search phrase", "private search phrase"],
      ["the query and more", "private search phrase", "x private search phrase y"],
      ["a part of the query", "private search phrase", "phrase"],
      ["the query past where a URL's secrets could start", "private search phrase", "a/private search phrase"],
      ["the query in upper case", "private search phrase", "PRIVATE SEARCH PHRASE"],
      ["the query a character at a time", "private search phrase", "p.r.i.v.a.t.e s.e.a.r.c.h p.h.r.a.s.e"],
      ["the query backward", "private search phrase", "esarhp hcraes etavirp"],
      // The key holds a line break, which JSON escapes as a backslash and an n: the query's own text.
      ["the query as JSON escapes it", "private\\nsearch phrase", "private\nsearch phrase"]
    ] as const
  )(
    "names no field whose name holds %s, in the message or the failure as rendered",
    ([, query, key]) =>
      Effect.gen(function*() {
        const { message, rendered } = yield* refusalWhole({ query, [key]: true })
        assert.include(message, unknownField)
        for (const text of [key, JSON.stringify(key).slice(1, -1), "phrase", "PHRASE", "p.h.r", "esarhp"]) {
          assert.notInclude(message, text)
          assert.notInclude(rendered, text)
        }
      })
  )

  it.effect("quotes none of the query in a refusal", () =>
    Effect.gen(function*() {
      const secret = "account 4417 1234 5678 9113"
      for (
        const input of [
          { query: secret.padEnd(maxSearchQueryLength + 1, "x") },
          { query: secret, limit: 0 },
          { query: secret, other: true }
        ]
      ) {
        assert.notInclude(yield* refusal(input), "4417")
      }
    }))

  it.effect("holds a query to its greatest length before it is read for anything else", () =>
    Effect.gen(function*() {
      // White space alone, and too long: the length's message, not the white space's, which a check
      // run after the length's would give.
      const message = yield* refusal({ query: " ".repeat(maxSearchQueryLength + 1) })
      assert.include(message, `at most ${maxSearchQueryLength} characters`)
      assert.notInclude(message, "white space")
    }))

  it("gives the backend and the limit in the JSON Schema with no default, the backend's names in alphabetical order", () => {
    const schema = argumentsJsonSchema(SearchRequest)
    const properties = Schema.decodeUnknownSync(
      Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))
    )(schema["properties"])
    const backend = properties["backend"]
    assert.isDefined(backend)
    assert.isFalse("default" in (backend ?? {}))
    const names = Schema.decodeUnknownSync(Schema.Array(Schema.String))(backend?.["enum"])
    assert.deepStrictEqual(names, names.toSorted())
    assert.deepStrictEqual(schema["required"], ["query"])
    // Without a limit, a Search returns its first results page's results, which no default value can say.
    assert.isDefined(properties["limit"])
    assert.isFalse("default" in (properties["limit"] ?? {}))
    assert.include(
      String(properties["limit"]?.["description"]),
      "Without it, the first results page's results, at most 10"
    )
    assert.strictEqual(properties["timeoutMs"]?.["default"], 60_000)
  })

  it("gives timeoutMs in the JSON Schema a Fetch's bounds and default, with a description of its own", () => {
    const { description: searchDescription, ...search } = timeoutOf(SearchRequest)
    const { description: fetchDescription, ...fetch } = timeoutOf(FetchRequest)
    assert.deepStrictEqual(search, { type: "integer", minimum: 1_000, maximum: 290_000, default: 60_000 })
    assert.deepStrictEqual(search, fetch)
    assert.include(searchDescription, "Search")
    assert.notStrictEqual(searchDescription, fetchDescription)
    // The bound and why it is under five minutes, after the Search's own words, as every request's field says.
    assert.isTrue(
      String(searchDescription).endsWith(
        ". At most 290 seconds, under the five minutes that an HTTP client, as Node's, may wait for an answer's headers, so that an answer made at the deadline still arrives"
      )
    )
  })

  it("gives the query's bounds in the JSON Schema as the decoder holds them", () => {
    // JSON Schema counts a string's length in code points, as the decoder does.
    assert.strictEqual(queryInDocument["maxLength"], maxSearchQueryLength)
    assert.strictEqual(queryInDocument["minLength"], 1)
    assert.isString(queryInDocument["pattern"])
  })

  it.effect.each([
    " ",
    "\t",
    "\n",
    "\u00a0",
    "\u2028",
    "\u3000",
    "\ufeff",
    "x",
    "\u00a0x",
    globe,
    `x${globe}x`,
    "\ud83c",
    "\udf0d",
    "x\ud83c",
    "\udf0dx",
    "\udf0d\ud83c",
    "\ud83c "
  ])(
    "reads a query of %j as the document's pattern does, by code units and by code points, but for half of a character, which the decoder alone refuses",
    (query) =>
      Effect.gen(function*() {
        const taken = Exit.isSuccess(yield* Effect.exit(decodeSearchRequest({ query })))
        const pattern = Schema.decodeUnknownSync(Schema.String)(queryInDocument["pattern"])
        const byPattern = [new RegExp(pattern).test(query), new RegExp(pattern, "u").test(query)]
        if (query.isWellFormed()) assert.deepStrictEqual(byPattern, [taken, taken])
        // The document leaves it to the decoder, so that it says nothing the decoder does not hold.
        else assert.isFalse(taken)
      })
  )
})

const pageMeta = {
  status: 200,
  verdict: "ok",
  mode: "headless",
  session: { id: "session-1", os: "windows", exitCountry: "US" },
  attempts: 1
}

const response = {
  data: {
    results: [
      {
        position: 1,
        url: "https://example.com/grinders",
        title: "Coffee grinders",
        displayedUrl: "example.com › grinders",
        siteName: "Example",
        snippet: "Burr and blade grinders compared.",
        date: "Nov 3, 2026",
        sitelinks: [{ title: "Burr grinders", url: "https://example.com/grinders/burr" }]
      },
      { position: 2, url: "https://example.org/", title: "Another" }
    ],
    answerBox: "A coffee grinder grinds roasted beans.",
    peopleAlsoAsk: ["Which grinder is best?"],
    relatedSearches: ["burr grinder"]
  },
  meta: {
    requestId: "request-1",
    backend: "bing",
    pages: [pageMeta],
    timingsMs: { total: 1_234.5 },
    cost: { bytes: 2_048, browserMs: 900 }
  }
}

const decodeResponse = Schema.decodeUnknownEffect(SearchResponse)

/**
 * The host a reader that splits a URL by RFC 3986 reads: its authority, by
 * the expression of the RFC's appendix B, after its last `@` and before its
 * port, in lower case; none when it has no authority.
 */
const rfc3986Host = (url: string) => {
  const authority = /^(?:[^:/?#]+:)?(?:\/\/([^/?#]*))?/u.exec(url)?.[1]
  return authority?.slice(authority.lastIndexOf("@") + 1).replace(/:\d*$/u, "").toLowerCase()
}

/** URLs as the URL parser writes them, which a result and a sitelink may give. */
const parserForms = [
  "https://example.com/a",
  "https://example.com:8443/Path/Upper?Q=1#F",
  "http://127.0.0.1:8080/x?y#z",
  "http://192.0.2.1/",
  "https://[::1]:8080/",
  "https://example.com/?q=1",
  // A host in another script, encoded as the parser writes it.
  "https://xn--mnchen-3ya.example/"
]

/** URLs in a form the URL parser rewrites, which a result and a sitelink may not give, each with what it is. */
const rewrittenForms = [
  ["no // before its host", "https:example.com"],
  ["no host right after //", "https:///example.com/a"],
  ["a backslash right after //", "https://\\example.com/a"],
  ["one slash and a backslash before its host", "https:/\\example.com/a"],
  ["a backslash before an @ in its host", "https://example.com\\@other.example/"],
  ["an empty user name", "https://@example.com/"],
  ["a host percent-encoded", "https://%65xample.com/"],
  ["a tab in its host", "https://ex\tample.com/"],
  ["an IPv4 address with a part past 255", "http://192.0.513/"],
  ["an IPv4 address in two parts", "http://127.1/"],
  ["an IPv4 address in hexadecimal", "http://0x7f.0.0.1/"],
  ["an IPv4 address in octal", "http://0177.0.0.1/"],
  ["an IPv4 address as one number", "http://2130706433/"],
  ["a soft hyphen in its host", "https://ex\u00ADample.com/"],
  ["a host in another script, not encoded", "https://münchen.example/"],
  ["its default port", "https://example.com:443/"],
  ["its scheme in upper case", "HTTPS://example.com/"],
  ["its host in upper case", "https://Example.com/"],
  ["no / after its host", "https://example.com"]
] as const

/** A result that leads to `url`. */
const resultWith = (url: string) => ({ position: 1, url, title: "t" })

/** A result whose one sitelink leads to `url`. */
const sitelinkWith = (url: string) => ({
  position: 1,
  url: "https://example.com/",
  title: "t",
  sitelinks: [{ title: "s", url }]
})

describe("SearchResponse", () => {
  it.effect("reads a Search's result", () =>
    Effect.gen(function*() {
      const decoded = yield* decodeResponse(response)
      assert.lengthOf(decoded.data.results, 2)
      assert.strictEqual(decoded.data.results[0]?.sitelinks?.[0]?.url, "https://example.com/grinders/burr")
      assert.strictEqual(decoded.meta.backend, "bing")
      assert.strictEqual(decoded.meta.pages[0].verdict, "ok")
    }))

  it.effect("reads a Search that found nothing", () =>
    Effect.gen(function*() {
      const decoded = yield* decodeResponse({
        ...response,
        data: { results: [], peopleAlsoAsk: [], relatedSearches: [] }
      })
      assert.lengthOf(decoded.data.results, 0)
      assert.isUndefined(decoded.data.answerBox)
      assert.isUndefined(decoded.data.correctedQuery)
    }))

  it.effect("reads the corrected spelling a Search's results are for", () =>
    Effect.gen(function*() {
      const decoded = yield* decodeResponse({
        ...response,
        data: { ...response.data, correctedQuery: "coffee grinder" }
      })
      assert.strictEqual(decoded.data.correctedQuery, "coffee grinder")
    }))

  it.effect.each([
    ["more results than a Search returns", {
      ...response,
      data: {
        ...response.data,
        results: Array.from({ length: maxSearchLimit + 1 }, (_, index) => ({
          position: index + 1,
          url: "https://example.com/",
          title: "t"
        }))
      }
    }],
    ...["blocked", "challenge", "captcha", "error"].map((verdict) =>
      [`a results page whose Verdict is ${verdict}`, {
        ...response,
        meta: { ...response.meta, pages: [{ ...pageMeta, status: 429, verdict }] }
      }] as const
    ),
    ["an empty corrected spelling", { ...response, data: { ...response.data, correctedQuery: "" } }],
    ["a corrected spelling given as null", { ...response, data: { ...response.data, correctedQuery: null } }],
    ["a result whose URL is relative", {
      ...response,
      data: { ...response.data, results: [{ position: 1, url: "/other", title: "t" }] }
    }],
    ["a result whose URL is no web page's", {
      ...response,
      data: { ...response.data, results: [{ position: 1, url: "javascript:alert(1)", title: "t" }] }
    }],
    ["a result whose URL holds a user name", {
      ...response,
      data: { ...response.data, results: [{ position: 1, url: "https://user@example.com/", title: "t" }] }
    }],
    ["a sitelink whose URL is relative", {
      ...response,
      data: {
        ...response.data,
        results: [{
          position: 1,
          url: "https://example.com/",
          title: "t",
          sitelinks: [{ title: "s", url: "/other" }]
        }]
      }
    }],
    ["more results pages than a Search reads", {
      ...response,
      meta: { ...response.meta, pages: Array.from({ length: maxSearchLimit + 1 }, () => pageMeta) }
    }],
    ...rewrittenForms.flatMap(([form, url]) =>
      [
        [`a result whose URL has ${form}`, { ...response, data: { ...response.data, results: [resultWith(url)] } }],
        [`a sitelink whose URL has ${form}`, { ...response, data: { ...response.data, results: [sitelinkWith(url)] } }]
      ] as const
    ),
    ["a result at place 0", {
      ...response,
      data: { ...response.data, results: [{ position: 0, url: "https://example.com/", title: "t" }] }
    }],
    ["a meta that names no backend", { ...response, meta: { ...response.meta, backend: undefined } }],
    ["a meta with no results page", { ...response, meta: { ...response.meta, pages: [] } }],
    ["an empty sitelinks list", {
      ...response,
      data: { ...response.data, results: [{ position: 1, url: "https://example.com/", title: "t", sitelinks: [] }] }
    }]
  ])("refuses %s", ([, input]) =>
    Effect.gen(function*() {
      assert.isTrue(Exit.isFailure(yield* Effect.exit(decodeResponse(input))))
    }))

  it.effect.each(parserForms)(
    "takes %j, as the URL parser writes it, as a result's and a sitelink's URL",
    (url) =>
      Effect.gen(function*() {
        for (const listed of [resultWith(url), sitelinkWith(url)]) {
          yield* decodeResponse({ ...response, data: { ...response.data, results: [listed] } })
        }
      })
  )

  it.effect("takes a URL only as the URL parser writes it, so that RFC 3986 reads the same host in each it takes", () =>
    Effect.gen(function*() {
      for (const url of [...parserForms, ...rewrittenForms.map(([, rewritten]) => rewritten)]) {
        const asWritten = new URL(url).href === url
        for (const listed of [resultWith(url), sitelinkWith(url)]) {
          const exit = yield* Effect.exit(
            decodeResponse({ ...response, data: { ...response.data, results: [listed] } })
          )
          assert.strictEqual(Exit.isSuccess(exit), asWritten, url)
        }
        if (asWritten) assert.strictEqual(rfc3986Host(url), new URL(url).hostname, url)
      }
    }))
})
