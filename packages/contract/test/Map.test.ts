// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Ajv2020 } from "ajv/dist/2020.js"
import { Cause, Effect, Exit, Schema } from "effect"
import {
  argumentsJsonSchema,
  decodeMapRequest,
  FetchRequest,
  MapRequest,
  MapResponse,
  maxDiscoveryRuleLength,
  maxDiscoveryRules,
  maxDiscoveryUrlLength,
  maxLastModifiedLength,
  maxMapLimit
} from "../src/index.ts"

/** The message of the `InvalidRequest` a request is refused with, and the failure as Effect renders it. */
const refusalWhole = (input: unknown) =>
  Effect.gen(function*() {
    const exit = yield* Effect.exit(decodeMapRequest(input))
    if (Exit.isSuccess(exit)) return assert.fail("Expected the request to be refused")
    const error = Cause.squash(exit.cause)
    assert.instanceOf(error, Error)
    assert.strictEqual(Reflect.get(error, "_tag"), "InvalidRequest")
    return { message: error.message, rendered: Cause.pretty(exit.cause) }
  })

const refusal = (input: unknown) => Effect.map(refusalWhole(input), ({ message }) => message)

const isTaken = (input: unknown) => Effect.map(Effect.exit(decodeMapRequest(input)), Exit.isSuccess)

const Properties = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))

/** The request's JSON Schema, as a client validates a request with it. */
const requestDocument = argumentsJsonSchema(MapRequest)

/** The properties of the request's JSON Schema. */
const requestProperties = Schema.decodeUnknownSync(Properties)(requestDocument["properties"])

/** The property `name` of the JSON Schema of `schema`'s request. */
const propertyOf = (schema: Schema.Top, name: string) =>
  Schema.decodeUnknownSync(Properties)(argumentsJsonSchema(schema)["properties"])[name] ?? {}

/** The schema of one include or exclude rule in the request's JSON Schema. */
const ruleInDocument = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
  requestProperties["include"]?.["items"]
)

/** What the request's JSON Schema takes, as a client's validator reads it, in JSON Schema's Unicode mode. */
const documentTakes = (() => {
  const validate = new Ajv2020({ strict: true }).compile(requestDocument)
  return (input: unknown) => validate(input)
})()

/** A character of two UTF-16 code units, one code point. */
const globe = String.fromCodePoint(0x1f30d)

const start = "https://example.com/docs/"

describe("MapRequest", () => {
  it.effect("fills in the defaults, and none for the rules or the depth", () =>
    Effect.gen(function*() {
      const request = yield* decodeMapRequest({ url: start })
      assert.strictEqual(request.url, start)
      assert.strictEqual(request.scope, "site")
      assert.strictEqual(request.ignoreRobotsTxt, false)
      assert.strictEqual(request.sources, "sitemapsAndLinks")
      assert.strictEqual(request.limit, 1_000)
      assert.strictEqual(request.timeoutMs, 60_000)
      assert.isUndefined(request.include)
      assert.isUndefined(request.exclude)
      assert.isUndefined(request.maxDepth)
      // A decoded request always has them, so its type says so: this does
      // not compile if they are typed as possibly missing.
      const filled: {
        readonly scope: string
        readonly ignoreRobotsTxt: boolean
        readonly sources: string
        readonly limit: number
        readonly timeoutMs: number
      } = request
      assert.isDefined(filled)
    }))

  it("fills in the same defaults when a request is constructed in code", () => {
    const request = MapRequest.make({ url: Schema.decodeSync(MapRequest.fields.url)(start) })
    assert.strictEqual(request.scope, "site")
    assert.strictEqual(request.ignoreRobotsTxt, false)
    assert.strictEqual(request.sources, "sitemapsAndLinks")
    assert.strictEqual(request.limit, 1_000)
    assert.strictEqual(request.timeoutMs, 60_000)
  })

  it.effect("takes every field at its bounds", () =>
    Effect.gen(function*() {
      const longest = `/${"a".repeat(maxDiscoveryRuleLength - 1)}`
      const request = yield* decodeMapRequest({
        url: start,
        include: Array.from({ length: maxDiscoveryRules }, (_, index) => `/docs/${index}*`),
        exclude: [longest, `/${globe.repeat(maxDiscoveryRuleLength - 1)}`, "*.pdf$", "/"],
        maxDepth: 0,
        scope: "path",
        ignoreRobotsTxt: true,
        sources: "links",
        limit: maxMapLimit,
        timeoutMs: 290_000
      })
      assert.lengthOf(request.include ?? [], maxDiscoveryRules)
      assert.strictEqual(request.exclude?.[0], longest)
      assert.strictEqual(request.maxDepth, 0)
      assert.strictEqual(request.scope, "path")
      assert.strictEqual(request.sources, "links")
      assert.strictEqual(request.limit, maxMapLimit)
      for (const scope of ["site", "host", "path"]) assert.isTrue(yield* isTaken({ url: start, scope }))
      for (const sources of ["sitemapsAndLinks", "sitemaps", "links"]) {
        assert.isTrue(yield* isTaken({ url: start, sources }))
      }
      assert.isTrue(yield* isTaken({ url: start, limit: 1, include: [], exclude: [] }))
    }))

  it.effect.each([
    ["a relative URL", { url: "/docs/" }],
    ["a URL of another scheme", { url: "ftp://example.com/" }],
    ["a URL with a user name", { url: "https://user@example.com/" }]
  ])("refuses %s, which the document leaves to the description", ([, input]) =>
    Effect.gen(function*() {
      assert.isFalse(yield* isTaken(input))
    }))

  it.effect.each([
    ["no URL", {}],
    ["a limit of 0", { url: start, limit: 0 }],
    ["a limit past the greatest", { url: start, limit: maxMapLimit + 1 }],
    ["a limit that is no whole number", { url: start, limit: 1.5 }],
    ["a negative depth", { url: start, maxDepth: -1 }],
    ["a depth that is no whole number", { url: start, maxDepth: 0.5 }],
    ["an unknown scope", { url: start, scope: "domain" }],
    ["a scope in another case", { url: start, scope: "Site" }],
    ["unknown sources", { url: start, sources: "both" }],
    ["an override that is no boolean", { url: start, ignoreRobotsTxt: "true" }],
    ["rules that are no list", { url: start, include: "/docs" }],
    ["a rule that is no text", { url: start, exclude: [1] }],
    ["more include rules than the greatest", { url: start, include: Array(maxDiscoveryRules + 1).fill("/a") }],
    ["more exclude rules than the greatest", { url: start, exclude: Array(maxDiscoveryRules + 1).fill("/a") }],
    ["an empty rule", { url: start, include: [""] }],
    ["a rule that starts with neither / nor *", { url: start, include: ["docs"] }],
    ["a rule with a space", { url: start, include: ["/a b"] }],
    ["a rule with a #", { url: start, include: ["/a#b"] }],
    ["a rule with a control character", { url: start, exclude: ["/a\u0000"] }],
    ["a rule with a line break", { url: start, exclude: ["/a\nb"] }],
    ["a rule past the greatest length", { url: start, include: [`/${"a".repeat(maxDiscoveryRuleLength)}`] }],
    ["a rule past it in code points of two", { url: start, include: [`/${globe.repeat(maxDiscoveryRuleLength)}`] }]
  ])("refuses %s, as the document does", ([, input]) =>
    Effect.gen(function*() {
      assert.isFalse(yield* isTaken(input))
      assert.isFalse(documentTakes(input))
    }))

  it.effect.each([
    ["a lone high half of a character", { url: start, exclude: ["/a\ud83c"] }],
    ["a lone low half of a character", { url: start, exclude: ["/\udf0da"] }]
  ])("refuses a rule with %s, which the document leaves to it", ([, input]) =>
    Effect.gen(function*() {
      assert.include(yield* refusal(input), "no half of a character")
      assert.isTrue(documentTakes(input))
    }))

  it.effect("checks a rule's length before its form, and stops there when it is too long", () =>
    Effect.gen(function*() {
      // Rules of spaces are no path patterns, but their length is what refuses them.
      for (const long of [maxDiscoveryRuleLength + 1, 2 * maxDiscoveryRuleLength + 1, 1_000_000]) {
        const message = yield* refusal({ url: start, include: [" ".repeat(long)] })
        assert.include(message, `Expected a rule of at most ${maxDiscoveryRuleLength} characters`)
        assert.notInclude(message, "path pattern")
      }
    }))

  it.effect("refuses a field a Map does not take, naming none of the request's values", () =>
    Effect.gen(function*() {
      const secret = "s3cr3t-token"
      // Each input is refused for one problem, so that each refusal is read on its own.
      for (
        const input of [
          { url: `ftp://example.com/?token=${secret}` },
          { url: `https://example.com/?token=${secret}`, limit: 0 },
          { url: `https://example.com/?token=${secret}`, include: [`${secret} with a space`] },
          { url: start, exclude: ["/a", `/${secret}#`] },
          { url: start, include: [`/${secret}${"a".repeat(maxDiscoveryRuleLength)}`] },
          { url: start, include: [`/${secret}`], [secret]: true }
        ]
      ) {
        const { message, rendered } = yield* refusalWhole(input)
        assert.notInclude(message, secret, JSON.stringify(input))
        assert.notInclude(rendered, secret, JSON.stringify(input))
      }
      const unknown = yield* refusal({ url: start, [`?token=${secret}`]: 1, limits: 2 })
      assert.include(unknown, "[a field the contract does not know]")
      assert.include(unknown, "The request holds 2 fields the contract does not know")
      assert.notInclude(unknown, secret)
      assert.notInclude(unknown, "limits")
    }))

  it.effect("names a field a Map takes", () =>
    Effect.gen(function*() {
      assert.include(yield* refusal({ url: start, limit: 0 }), `["limit"]`)
      const form = yield* refusal({ url: start, include: ["docs"] })
      assert.include(form, `["include"][0]`)
      assert.include(form, "with no character from U+0000 to U+0020, no # and no half of a character")
      assert.include(yield* refusal({ url: start, exclude: ["/a", "b"] }), `["exclude"][1]`)
    }))

  it("gives the defaults and bounds in the JSON Schema as the decoder holds them", () => {
    assert.deepStrictEqual(requestDocument["required"], ["url"])
    assert.strictEqual(requestProperties["scope"]?.["default"], "site")
    assert.deepStrictEqual(requestProperties["scope"]?.["enum"], ["site", "host", "path"])
    assert.strictEqual(requestProperties["ignoreRobotsTxt"]?.["default"], false)
    assert.strictEqual(requestProperties["sources"]?.["default"], "sitemapsAndLinks")
    assert.strictEqual(requestProperties["limit"]?.["default"], 1_000)
    assert.strictEqual(requestProperties["limit"]?.["minimum"], 1)
    assert.strictEqual(requestProperties["limit"]?.["maximum"], maxMapLimit)
    assert.strictEqual(requestProperties["maxDepth"]?.["minimum"], 0)
    assert.isUndefined(requestProperties["maxDepth"]?.["default"])
    for (const list of ["include", "exclude"]) {
      assert.strictEqual(requestProperties[list]?.["maxItems"], maxDiscoveryRules)
      assert.isUndefined(requestProperties[list]?.["default"])
    }
    // JSON Schema counts a string's length in code points, as the decoder does.
    assert.strictEqual(ruleInDocument["maxLength"], maxDiscoveryRuleLength)
    assert.isString(ruleInDocument["pattern"])
    for (const field of Object.keys(MapRequest.fields)) {
      assert.isString(requestProperties[field]?.["description"], field)
    }
  })

  it("gives timeoutMs in the JSON Schema a Fetch's bounds and default, with a description of its own", () => {
    const { description: mapDescription, ...map } = propertyOf(MapRequest, "timeoutMs")
    const { description: fetchDescription, ...fetch } = propertyOf(FetchRequest, "timeoutMs")
    assert.deepStrictEqual(map, fetch)
    assert.include(mapDescription, "Map")
    assert.notStrictEqual(mapDescription, fetchDescription)
    // The bound and why it is under five minutes, after the Map's own words, as every request's field says.
    assert.isTrue(
      String(mapDescription).endsWith(
        ". At most 290 seconds, under the five minutes that an HTTP client, as Node's, may wait for an answer's headers, so that an answer made at the deadline still arrives"
      )
    )
  })

  it.effect.each([
    "/",
    "*",
    "/docs",
    "*.pdf$",
    "/a$b",
    "/café",
    "/a\u007f",
    "/a\u0085",
    `/${globe}`,
    "/ ",
    "/a#",
    "/\u001f",
    "a",
    "",
    "\ud83c",
    "/\udf0d",
    "/\ud83c",
    `/\udf0d\ud83c`,
    `/${globe.repeat(maxDiscoveryRuleLength - 1)}`,
    `/${globe.repeat(maxDiscoveryRuleLength)}`,
    `/${"a".repeat(maxDiscoveryRuleLength - 1)}`,
    `/${"a".repeat(maxDiscoveryRuleLength)}`
  ])(
    "reads a rule of %j as the document does, by code units and by code points, but for half of a character, which the decoder alone refuses",
    (rule) =>
      Effect.gen(function*() {
        const taken = yield* isTaken({ url: start, include: [rule] })
        const pattern = Schema.decodeUnknownSync(Schema.String)(ruleInDocument["pattern"])
        // Code points, as JSON Schema counts a string's length; a lone half of a character is one.
        const lengthTaken = Array.from(rule).length <= maxDiscoveryRuleLength
        const byDocument = [
          new RegExp(pattern).test(rule) && lengthTaken,
          new RegExp(pattern, "u").test(rule) && lengthTaken,
          documentTakes({ url: start, include: [rule] })
        ]
        if (rule.isWellFormed()) assert.deepStrictEqual(byDocument, [taken, taken, taken])
        // The document leaves it to the decoder, so that it says nothing the decoder does not hold.
        else assert.isFalse(taken)
      })
  )

  it.effect.prop(
    "takes a rule exactly when the document does, but one with half of a character, which it refuses",
    [
      Schema.Array(
        Schema.Literals(["/", "*", "$", "a", "%", "#", " ", "\t", "\u0000", "\u007f", "é", globe, "\ud83c", "\udf0d"])
      )
    ],
    ([characters]) =>
      Effect.gen(function*() {
        const rule = characters.join("")
        const input = { url: start, exclude: [rule] }
        assert.strictEqual(yield* isTaken(input), rule.isWellFormed() && documentTakes(input))
      })
  )
})

const entry = {
  url: "https://example.com/docs/a",
  foundBy: "link",
  foundIn: "https://example.com/docs/"
}

const response = {
  data: {
    urls: [
      { url: "https://example.com/docs/", foundBy: "start" },
      entry,
      {
        url: "https://example.com/docs/b",
        foundBy: "sitemap",
        foundIn: "https://example.com/sitemap.xml",
        lastModified: "2026-11-30T09:15:00+00:00"
      },
      { url: "https://example.com/docs/c", foundBy: "redirect", foundIn: "https://example.com/docs/old" }
    ],
    ended: "complete"
  },
  meta: {
    requestId: "request-1",
    sitemaps: 1,
    pages: 2,
    timingsMs: { total: 1_250 },
    cost: { bytes: 18_000, browserMs: 3_000 }
  }
}

const decodeResponse = Schema.decodeUnknownExit(MapResponse)

/** A response that lists `entries`. */
const listed = (entries: ReadonlyArray<unknown>) =>
  decodeResponse({ ...response, data: { urls: entries, ended: "complete" } })

/** `count` entries, each of its own URL. */
const urls = (count: number) =>
  Array.from(
    { length: count },
    (_, index) => ({ ...entry, url: `https://example.com/${String(index).padStart(5, "0")}` })
  )

/** A response of one entry, `entry` with `fields` over it; a field given as `undefined` is left out. */
const withEntry = (fields: Record<string, unknown>) => ({
  ...response,
  data: {
    ...response.data,
    urls: [Object.fromEntries(Object.entries({ ...entry, ...fields }).filter(([, value]) => value !== undefined))]
  }
})

describe("MapResponse", () => {
  it("reads a Map's URLs, each way it ends, and a Map that found none", () => {
    assert.isTrue(Exit.isSuccess(decodeResponse(response)))
    for (const ended of ["complete", "limit", "timeout"]) {
      assert.isTrue(Exit.isSuccess(decodeResponse({ ...response, data: { ...response.data, ended } })), ended)
    }
    assert.isTrue(Exit.isSuccess(decodeResponse({ ...response, data: { urls: [], ended: "complete" } })))
  })

  it("reads the greatest number of URLs, and refuses one more", () => {
    assert.isTrue(Exit.isSuccess(decodeResponse({ ...response, data: { urls: urls(maxMapLimit), ended: "limit" } })))
    assert.isTrue(
      Exit.isFailure(decodeResponse({ ...response, data: { urls: urls(maxMapLimit + 1), ended: "limit" } }))
    )
  })

  it("ignores a field of a URL's entry it does not know, as a newer Engine may send", () => {
    const exit = decodeResponse(withEntry({ priority: 0.5 }))
    assert.isTrue(Exit.isSuccess(exit))
    if (Exit.isSuccess(exit)) assert.notProperty(exit.value.data.urls[0], "priority")
  })

  it.each([
    "2026",
    "2026-11",
    "2026-11-30",
    "2026-11-30T09:15Z",
    "2026-11-30T09:15+01:00",
    "2026-11-30T09:15:00Z",
    "2026-11-30T09:15:00-05:00",
    "2026-11-30T09:15:00.5+00:00",
    "2026-11-30T09:15:00.123456789Z",
    "2026-11-30T09:15:00.1234567890Z",
    "2026-11-30T23:59:59+23:59",
    "2024-02-29",
    "2000-02-29",
    "0000-02-29",
    "2026-04-30",
    "2026-12-31T00:00Z",
    `2026-11-30T09:15:00.${"1".repeat(maxLastModifiedLength - 26)}+00:00`
  ])("reads a last change of %j, a W3C Datetime form of a date and a time that exist", (lastModified) => {
    assert.isTrue(Exit.isSuccess(decodeResponse(withEntry({ lastModified }))))
  })

  it.each([
    "",
    "26",
    "2026-1",
    "2026-11-30 09:15:00Z",
    "2026-11-30T09:15:00",
    "2026-11-30T09Z",
    "2026-11-30T09:15:00.Z",
    "2026-00",
    "2026-13",
    "2026-11-00",
    "2026-02-29",
    "1900-02-29",
    "2026-02-31",
    "2026-04-31",
    "2026-11-31",
    "2026-11-30T24:00Z",
    "2026-11-30T09:60Z",
    "2026-11-30T09:15:60Z",
    "2026-11-30T09:15+24:00",
    "2026-11-30T09:15-01:60",
    `2026-11-30T09:15:00.${"1".repeat(maxLastModifiedLength - 25)}+00:00`,
    "2026-11-30T09:15:00+0100",
    "30/11/2026",
    "Mon, 30 Nov 2026 09:15:00 GMT",
    "2026-11-30\n"
  ])("refuses a last change of %j", (lastModified) => {
    assert.isTrue(Exit.isFailure(decodeResponse(withEntry({ lastModified }))))
  })

  it.each([
    ["an unknown way of being found", { foundBy: "search" }],
    ["a relative URL", { url: "/docs/a" }],
    ["a URL with a user name", { url: "https://user@example.com/" }],
    ["a relative place found in", { foundIn: "sitemap.xml" }],
    ["no way of being found", { foundBy: undefined }],
    ["a link with no place found in", { foundBy: "link", foundIn: undefined }],
    ["a sitemap's URL with no place found in", { foundBy: "sitemap", foundIn: undefined }],
    ["a redirect with no place found in", { foundBy: "redirect", foundIn: undefined }],
    ["the start URL with a place found in", { foundBy: "start" }],
    ["a URL the parser writes otherwise, without //", { url: "https:example.com/a" }],
    ["a URL the parser writes otherwise, with no / after the host", { url: "https://example.com" }],
    ["a URL the parser writes otherwise, its host in upper case", { url: "https://EXAMPLE.com/a" }],
    ["a URL the parser writes otherwise, with a default port", { url: "https://example.com:443/a" }],
    ["a URL the parser writes otherwise, with a space", { url: "https://example.com/a b" }],
    ["a URL with a fragment", { url: "https://example.com/a#part" }],
    ["a URL with an empty fragment", { url: "https://example.com/a#" }],
    ["a URL with an escape in lower case", { url: "https://example.com/a%2fb" }],
    ["a URL with an encoded letter", { url: "https://example.com/%41" }],
    ["a URL with an encoded unreserved mark", { url: "https://example.com/a%7E" }],
    ["a URL with an encoded letter after a % that starts no escape and no hex digit", {
      url: "https://example.com/%%41"
    }],
    ["a URL longer than the greatest", { url: `https://example.com/${"a".repeat(maxDiscoveryUrlLength)}` }],
    ["a URL with an encoded letter that is no hex digit after a bare % and one hex digit", {
      url: "https://example.com/%A%7A"
    }],
    ["a URL with an encoded G after a bare % and one hex digit", { url: "https://example.com/%A%47" }],
    ["a URL with an encoded ~ after a bare % and one hex digit", { url: "https://example.com/%A%7E" }],
    ["a place found in with a fragment", { foundIn: "https://example.com/docs/#top" }],
    ["a place found in with an escape in lower case", { foundIn: "https://example.com/a%2f" }]
  ])("refuses an entry with %s", (_, fields) => {
    assert.isTrue(Exit.isFailure(decodeResponse(withEntry(fields))))
  })

  it.each([
    ["an escape of a reserved character", "https://example.com/a%2Fb?q=%26"],
    ["an escape of a character outside ASCII", "https://example.com/caf%C3%A9"],
    ["a % that starts no escape", "https://example.com/100%"],
    ["an encoded hex digit after a % that starts no escape and one hex digit", "https://example.com/%A%42"],
    [
      "an encoded hex digit after a % that starts no escape and one hex digit in lower case",
      "https://example.com/%f%61"
    ],
    ["a % that starts no escape before a letter that is no hex digit", "https://example.com/%Apple"],
    ["a % that starts no escape, a hex digit and a letter that is none", "https://example.com/%Az"],
    ["a host in another script, encoded", "https://xn--mnchen-3ya.example/"],
    ["a port of its own", "http://example.com:8080/"],
    ["an empty query", "https://example.com/a?"],
    ["the greatest length", `https://example.com/${"a".repeat(maxDiscoveryUrlLength - "https://example.com/".length)}`]
  ])("reads an entry whose URL has %s", (_, url) => {
    assert.isTrue(Exit.isSuccess(decodeResponse(withEntry({ url }))), url)
  })

  it("refuses URLs out of the order of their text, or one listed twice", () => {
    const [first, second] = [{ ...entry, url: "https://example.com/docs/a" }, {
      ...entry,
      url: "https://example.com/docs/b"
    }]
    assert.isTrue(Exit.isSuccess(listed([first, second])))
    assert.isTrue(Exit.isFailure(listed([second, first])))
    assert.isTrue(Exit.isFailure(listed([first, first])))
    // Two spellings of one key, the first of which is not the key's form, in the order of their text.
    assert.isTrue(
      Exit.isFailure(
        listed([{ ...entry, url: "https://example.com/%A%7A" }, { ...entry, url: "https://example.com/%Az" }])
      )
    )
    // By UTF-16 code units, as JavaScript compares strings: `B` before `a`.
    assert.isTrue(
      Exit.isSuccess(listed([{ ...entry, url: "https://example.com/B" }, { ...entry, url: "https://example.com/a" }]))
    )
  })

  it("refuses an unknown end, a negative count and no cost", () => {
    assert.isTrue(Exit.isFailure(decodeResponse({ ...response, data: { ...response.data, ended: "error" } })))
    assert.isTrue(Exit.isFailure(decodeResponse({ ...response, meta: { ...response.meta, pages: -1 } })))
    assert.isTrue(Exit.isFailure(decodeResponse({ ...response, meta: { ...response.meta, sitemaps: 0.5 } })))
    const { cost: _, ...withoutCost } = response.meta
    assert.isTrue(Exit.isFailure(decodeResponse({ ...response, meta: withoutCost })))
  })
})
