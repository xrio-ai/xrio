// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Result } from "effect"
import { OpenApi } from "effect/http-api"
import { parse } from "node:querystring"
import { runInNewContext } from "node:vm"
import {
  BatchRequest as BatchRequestSchema,
  CrawlRequest as CrawlRequestSchema,
  decodeBatchRequest,
  decodeCrawlRequest,
  decodeFetchRequest,
  decodeFetchUrlsRequest,
  FetchRequest as FetchRequestSchema,
  FetchUrlsRequest as FetchUrlsRequestSchema,
  RestApi
} from "xrio-contract"
import {
  type BatchRequest,
  type CrawlRequest,
  type FetchRequest,
  type FetchUrlsRequest,
  type SearchRequest,
  XrioApiError
} from "../src/index.ts"
import { asIf, clients, rejection, standIn } from "./StandIn.ts"

/** A request the stand-in received: its method, its path and its body as JSON. */
interface Received {
  readonly method: string
  readonly path: string
  readonly body: unknown
}

/**
 * A stand-in on 127.0.0.1 that records each request it receives and answers
 * each with an error this client knows, so that a call ends as soon as its
 * request is sent; with both clients of it, and what it received.
 */
const recording = Effect.gen(function*() {
  const received: Array<Received> = []
  const url = yield* standIn((request, body, response) => {
    const json: unknown = JSON.parse(body)
    received.push({ method: request.method ?? "", path: request.url ?? "", body: json })
    response.writeHead(500, { "content-type": "application/json" }).end(
      JSON.stringify({ error: { type: "internal", message: "m", retryable: false } })
    )
  })
  const [client, promised] = yield* clients(url)
  return { client, promised, received }
})

/** A Fetch the stand-in received, whose body was `body`. */
const sentFetch = (body: unknown): Received => ({ method: "POST", path: "/v1/fetch", body })

/** A Fetch whose `url` is a getter of its class, which JSON does not write. */
class Getter {
  get url() {
    return "https://example.com/"
  }
}

/** A Fetch of one URL that writes itself, as JSON, as a Fetch of another. */
class Moved {
  readonly url = "https://example.com/"
  toJSON() {
    return { url: "https://other.example/" }
  }
}

/** A Fetch that JSON writes as nothing, as its `toJSON` gives `undefined`. */
class Nothing {
  readonly url = "https://example.com/"
  toJSON() {
    return undefined
  }
}

/** A Fetch as an instance of a class of the caller's own, with no `toJSON`. */
class OwnClassFetch {
  readonly url = "https://example.com/"
}

/** The refusal of a Fetch that waits for a text that is an instance of `kind`, which is not plain data. */
const notPlain = (kind: string) => `["waitFor"]["text"] is an instance of ${kind}, which is not plain data`

/** A text of a class of the caller's own, with no `toJSON`. */
class OwnClassText {
  readonly text = "a"
}

/** A text of a class of the caller's own, whose `toJSON` gives the text JSON writes. */
class WrittenText {
  toJSON() {
    return "written"
  }
}

/** A list of Formats of a class of the caller's own, whose prototype holds nothing enumerable. */
class OwnFormats extends Array<string> {}

/** A list of Formats of a class of the caller's own, whose prototype holds an enumerable method, which is no data. */
class DescribedFormats extends Array<string> {}
Object.assign(DescribedFormats.prototype, {
  describe() {
    return "markdown"
  }
})

/**
 * A list of Formats of a class of the caller's own, whose prototype holds an enumerable property, which JSON does not
 * write.
 */
class PreferringFormats extends Array<string> {}
Object.assign(PreferringFormats.prototype, { preferred: "text" })

/** A value whose `toJSON` throws an error whose message is a getter, which is not to be run. */
class UnreadableThrow {
  toJSON(): never {
    throw Object.defineProperty(new Error(), "message", { get: () => "from a getter" })
  }
}

/** A value whose `toJSON` throws an error with an empty message. */
class EmptyThrow {
  toJSON(): never {
    throw new Error("")
  }
}

/** A Fetch that cannot be written as JSON. */
class Unwritable {
  readonly url = "https://example.com/"
  toJSON(): never {
    throw new Error("not this one")
  }
}

/** A Number whose class's `valueOf` gives `NaN`, so JSON writes `null` in its place, whatever number it holds. */
class NotANumber extends Number {
  override valueOf() {
    return Number.NaN
  }
}

/**
 * Sends `fetch`, `fetchUrls`, `batch` and `crawl` through both clients, to a
 * stand-in that records them, and checks that each arrived as it was written.
 */
const sentAsWritten = (fetch: FetchRequest, fetchUrls: FetchUrlsRequest, batch: BatchRequest, crawl: CrawlRequest) =>
  Effect.gen(function*() {
    const { client, promised, received } = yield* recording
    // What each should arrive as, copied before either client has it, so that a client that changed it is seen.
    const each = [
      { method: "POST", path: "/v1/fetch", body: structuredClone(fetch) },
      { method: "POST", path: "/v1/fetch", body: structuredClone(fetchUrls) },
      { method: "POST", path: "/v1/batch", body: structuredClone(batch) },
      { method: "POST", path: "/v1/crawl", body: structuredClone(crawl) }
    ]
    yield* Effect.flip(client.fetch(fetch))
    yield* Effect.flip(client.fetchUrls(fetchUrls))
    yield* Effect.flip(client.batch.submit(batch))
    yield* Effect.flip(client.crawl.submit(crawl))
    yield* rejection(() => promised.fetch(fetch))
    yield* rejection(() => promised.fetchUrls(fetchUrls))
    yield* rejection(() => promised.batch.submit(batch))
    yield* rejection(() => promised.crawl.submit(crawl))
    assert.deepStrictEqual(received, [...each, ...each])
  }).pipe(Effect.scoped)

/** `value`'s field `key`, when `value` is an object, as JSON gives it. */
const at = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined

/** `value`'s fields, when it is an object, as JSON gives them. */
const fieldsOf = (value: unknown): ReadonlyArray<readonly [string, unknown]> =>
  typeof value === "object" && value !== null ? Object.entries(value) : []

/**
 * The keywords whose schema constrains a value, so that a schema with none of them takes `null`, whatever else it
 * holds.
 */
const constraining = ["type", "$ref", "anyOf", "oneOf", "allOf", "not", "const", "enum"]

/**
 * Whether `schema`, a JSON Schema, takes `null` itself: as its type, its
 * `const` or one of its `enum`, or by holding none of `constraining`'s
 * keywords, as `{}` or `true` does; a keyword such as `minLength` binds only
 * a value of its own type, so `null` still passes it.
 */
const takesNull = (schema: unknown): boolean => {
  if (schema === true) return true
  if (typeof schema !== "object" || schema === null) return false
  const values = at(schema, "enum")
  return isOf(schema, "null") || at(schema, "const") === null ||
    (Array.isArray(values) && values.includes(null)) || !constraining.some((keyword) => keyword in schema)
}

/**
 * The keywords whose schemas say what a value may be, each with what it adds
 * to a path: an item's or a tuple member's `[]`, a record value's `{}`, or a
 * union member's nothing. `properties` adds a field's name.
 */
const describing: ReadonlyArray<readonly [string, string]> = [
  ["items", "[]"],
  ["prefixItems", "[]"],
  ["additionalProperties", "{}"],
  ["patternProperties", "{}"],
  ["unevaluatedItems", "[]"],
  ["unevaluatedProperties", "{}"],
  ["anyOf", ""],
  ["oneOf", ""]
]

/**
 * The keywords whose schemas do not by themselves say what a value may be,
 * as `allOf`'s, each of which must hold, or `if`'s: a schema with one is
 * listed, so that the walk is taught to judge it before the test passes.
 * `not`'s schema says what a value may not be, and is not walked.
 */
const undescribed = ["allOf", "if", "then", "else", "contains", "dependentSchemas", "dependentRequired"]

/** Whether `schema`'s `type` is `name`, alone or among others. */
const isOf = (schema: unknown, name: string): boolean => {
  const type = at(schema, "type")
  return type === name || (Array.isArray(type) && type.includes(name))
}

/**
 * The paths, from a request body's top, of each schema the contract's OpenAPI
 * document says takes `null`, in the body of each operation that has one. It
 * follows each keyword whose schemas say what a value may be (`describing`),
 * and each `$ref`, and tests every schema it reaches, so that a `null` is
 * found whatever its shape: a field's, an item's, a tuple member's, a record
 * value's or a union member's, written in place or given by reference, or a
 * schema that constrains nothing, written `{}` or left out. It reads the
 * document as the contract's transform writes it, which leaves out the
 * `null` of a field with a default, on the rule that the decoders refuse
 * it, so a field below a body's top that has a default and takes `null` is
 * not seen here; one at a body's top is found by asking the decoders
 * themselves (`topLevelNulls`).
 */
const nullableFields = (): ReadonlyArray<string> => {
  const document: unknown = JSON.parse(JSON.stringify(OpenApi.fromApi(RestApi)))
  const schemas = at(at(document, "components"), "schemas")
  const found: Array<string> = []
  const walk = (node: unknown, operation: string, path: string, seen: ReadonlySet<string>): void => {
    const reference = at(node, "$ref")
    if (typeof reference === "string") {
      const name = reference.replace("#/components/schemas/", "")
      if (!seen.has(name)) walk(at(schemas, name), operation, path, new Set([...seen, name]))
      return
    }
    if (takesNull(node)) found.push(`${operation} ${path}`)
    // A keyword the generator leaves out, as it does for an item or a record value that constrains nothing, is read
    // as JSON Schema reads it: any value.
    if (isOf(node, "object") && at(node, "additionalProperties") === undefined) found.push(`${operation} ${path}{}`)
    const tuple = at(node, "prefixItems")
    const bound = at(node, "maxItems")
    const fixed = Array.isArray(tuple) && typeof bound === "number" && bound <= tuple.length
    if (isOf(node, "array") && at(node, "items") === undefined && !fixed) found.push(`${operation} ${path}[]`)
    for (const keyword of undescribed) {
      if (at(node, keyword) !== undefined) {
        found.push(`${operation} ${path} holds ${keyword}, which the walk does not judge`)
      }
    }
    for (const [name, schema] of fieldsOf(at(node, "properties"))) {
      walk(schema, operation, path === "" ? name : `${path}.${name}`, seen)
    }
    for (const [keyword, adds] of describing) {
      const value = at(node, keyword)
      // One schema, as `items`'s, or several, as `anyOf`'s list or `patternProperties`' names.
      const each = Array.isArray(value) || keyword === "patternProperties"
        ? fieldsOf(value).map(([, schema]) => schema)
        : value === undefined
        ? []
        : [value]
      for (const schema of each) walk(schema, operation, `${path}${adds}`, seen)
    }
  }
  for (const [route, operations] of fieldsOf(at(document, "paths"))) {
    for (const [method, operation] of fieldsOf(operations)) {
      const schema = at(at(at(at(operation, "requestBody"), "content"), "application/json"), "schema")
      if (schema !== undefined) walk(schema, `${method.toUpperCase()} ${route}`, "", new Set())
    }
  }
  return [...new Set(found)].toSorted()
}

/**
 * The fields at the top of each request body that the contract's own
 * decoders, which both clients check a request with, take as `null`: each
 * field of the body's schema, set to `null` in a request that is otherwise
 * valid.
 */
const topLevelNulls = (): ReadonlyArray<string> => {
  const bodies: ReadonlyArray<{
    readonly name: string
    readonly fields: ReadonlyArray<string>
    readonly decode: (input: unknown) => Effect.Effect<unknown, unknown>
    readonly valid: object
  }> = [
    {
      name: "FetchRequest",
      fields: Object.keys(FetchRequestSchema.fields),
      decode: decodeFetchRequest,
      valid: { url: "https://example.com/" }
    },
    {
      name: "FetchUrlsRequest",
      fields: Object.keys(FetchUrlsRequestSchema.fields),
      decode: decodeFetchUrlsRequest,
      valid: { urls: ["https://example.com/"] }
    },
    {
      name: "BatchRequest",
      fields: Object.keys(BatchRequestSchema.fields),
      decode: decodeBatchRequest,
      valid: { urls: ["https://example.com/"] }
    },
    {
      name: "CrawlRequest",
      fields: Object.keys(CrawlRequestSchema.fields),
      decode: decodeCrawlRequest,
      valid: { url: "https://example.com/" }
    }
  ]
  const found: Array<string> = []
  for (const { name, fields, decode, valid } of bodies) {
    for (const field of fields) {
      const decoded = Effect.runSync(Effect.result(decode({ ...valid, [field]: null })))
      if (Result.isSuccess(decoded)) found.push(`${name} ${field}`)
    }
  }
  return found.toSorted()
}

describe("A client's request", () => {
  it.effect("is sent as its caller wrote it, with no default filled in, through both clients", () =>
    sentAsWritten(
      { url: "https://example.com/" },
      { urls: ["https://example.com/a", "https://example.com/b"] },
      // A value the caller set to what happens to be the default is sent, since they wrote it.
      { urls: ["https://example.com/a"], formats: ["markdown"] },
      // A Crawl's limit, scope and rules left to the Engine's defaults, which it applies, and the same set as written.
      { url: "https://example.com/", formats: ["markdown"], include: ["/docs/*"] }
    ))

  it.effect("sends a Crawl's fields as written, each that has a default among them, through both clients", () =>
    sentAsWritten(
      { url: "https://example.com/" },
      { urls: ["https://example.com/a"] },
      { urls: ["https://example.com/a"] },
      {
        url: "https://example.com/",
        limit: 100,
        scope: "site",
        ignoreRobotsTxt: false,
        maxDepth: 0,
        exclude: ["/private/*"],
        mode: "http",
        timeoutMs: 30_000,
        // A webhook whole, its URL, its kinds and its secret, which the Engine signs with.
        webhook: {
          url: "https://hooks.example/in?token=t",
          events: ["crawlPageEnded", "jobEnded"],
          secret: `whsec_${Buffer.alloc(32, 1).toString("base64")}`
        }
      }
    ))

  it.effect("is checked as it is written, so that what is sent is what was checked, whatever object it is", () =>
    Effect.gen(function*() {
      const { client, promised, received } = yield* recording
      // A getter of its class, which JSON does not write: an instance of a class with no `toJSON`, not plain data, and
      // so refused before sending.
      const getter = yield* Effect.flip(client.fetch(new Getter()))
      assert.strictEqual(getter._tag, "InvalidRequest")
      // A `toJSON`: checked and sent as what it writes, the other URL.
      yield* Effect.flip(client.fetch(new Moved()))
      yield* rejection(() => promised.fetch(new Moved()))
      // A `toJSON` that throws: refused, not a defect.
      const unwritable = yield* Effect.flip(client.fetch(new Unwritable()))
      assert.strictEqual(unwritable._tag, "InvalidRequest")
      assert.include(unwritable.message, "cannot be written as JSON")
      // A `toJSON` that gives nothing: refused, not a defect.
      const nothing = yield* Effect.flip(client.fetch(new Nothing()))
      assert.strictEqual(nothing._tag, "InvalidRequest")
      assert.include(nothing.message, "cannot be written as JSON")
      for (
        const call of [
          () => promised.fetch(new Getter()),
          () => promised.fetch(new Nothing()),
          () => promised.fetch(new Unwritable())
        ]
      ) {
        const rejected = yield* rejection(call)
        assert.instanceOf(rejected, XrioApiError)
        assert.strictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request")
      }
      const moved = { method: "POST", path: "/v1/fetch", body: { url: "https://other.example/" } }
      assert.deepStrictEqual(received, [moved, moved])
    }).pipe(Effect.scoped))

  it.effect("is still checked as the Engine checks it, and one it would refuse is not sent", () =>
    Effect.gen(function*() {
      const { client, promised, received } = yield* recording
      // A field the contract does not have, as a misspelling.
      const fetch = { url: "https://example.com/", formatz: ["markdown"] }
      const batch = { urls: ["https://example.com/"], timeoutMS: 1_000 } as const
      const refused = yield* Effect.flip(client.fetch(fetch))
      assert.strictEqual(refused._tag, "InvalidRequest")
      const refusedBatch = yield* Effect.flip(client.batch.submit(batch))
      assert.strictEqual(refusedBatch._tag, "InvalidRequest")
      for (const call of [() => promised.fetch(fetch), () => promised.batch.submit(batch)]) {
        const rejected = yield* rejection(call)
        assert.instanceOf(rejected, XrioApiError)
        assert.strictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request")
      }
      // A Crawl with a Screenshot, which no Crawl takes, whose results are kept where images are not; with a field it
      // does not have, at its top or in a part; past the most pages it takes; and with rules it cannot follow. No
      // caller waits on a Crawl, so an option it went without would show only in its results.
      const crawls: ReadonlyArray<readonly [string, unknown]> = [
        ["screenshot", { url: "https://example.com/", screenshot: {} }],
        ["a field it does not have", { url: "https://example.com/", limt: 5 }],
        ["a field of a part it does not have", {
          url: "https://example.com/",
          waitFor: { type: "text", text: "a", txt: "b" }
        }],
        ["a limit past the most", { url: "https://example.com/", limit: 10_001 }],
        ["no limit", { url: "https://example.com/", limit: 0 }],
        ["a scope it does not know", { url: "https://example.com/", scope: "planet" }],
        ["no URL", { limit: 5 }]
      ]
      for (const [name, crawl] of crawls) {
        const refusedCrawl = yield* Effect.flip(client.crawl.submit(asIf(crawl)))
        assert.strictEqual(refusedCrawl._tag, "InvalidRequest", name)
        const rejected = yield* rejection(() => promised.crawl.submit(asIf(crawl)))
        assert.instanceOf(rejected, XrioApiError, name)
        assert.strictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request", name)
      }
      // The refusal of a misspelled field does not quote it, which is the caller's text.
      const misspelled = yield* Effect.flip(client.crawl.submit(asIf({ url: "https://example.com/", limt: 5 })))
      assert.notInclude(misspelled.message, "limt")
      assert.deepStrictEqual(received, [])
    }).pipe(Effect.scoped))

  it.effect("refuses a Search on google before sending, as on any name the contract does not list, in the same words, through both clients", () =>
    Effect.gen(function*() {
      const { client, promised, received } = yield* recording
      const refusals = (search: SearchRequest) =>
        Effect.gen(function*() {
          const refused = yield* Effect.flip(client.search(search))
          assert.strictEqual(refused._tag, "InvalidRequest")
          const rejected = yield* rejection(() => promised.search(search))
          assert.strictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request")
          return [refused.message, rejected instanceof XrioApiError ? rejected.message : ""]
        })
      // @ts-expect-error nosuchengine is no Search Backend's name.
      const nosuchengine = yield* refusals({ query: "rivers", backend: "nosuchengine" })
      // @ts-expect-error Nor is altavista.
      assert.deepStrictEqual(nosuchengine, yield* refusals({ query: "rivers", backend: "altavista" }))
      assert.deepStrictEqual(received, [])
    }).pipe(Effect.scoped))

  it.effect("refuses a request that holds a value JSON has no form of, or that is not plain data, before sending, naming where, with the same refusal through both clients", () =>
    Effect.gen(function*() {
      const { client, promised, received } = yield* recording
      const url = "https://example.com/"
      // An object that holds itself, at the top and in a part.
      const loop: Record<string, unknown> = { url }
      loop["self"] = loop
      const persona: Record<string, unknown> = { os: "linux" }
      persona["parent"] = persona
      const formats: ["markdown"] = ["markdown"]
      // As a program without types may give them, or a typed one by mistake, each where it stands and what it is.
      const fetches: ReadonlyArray<readonly [unknown, string]> = [
        // A value JSON has no form of: written as `null`, which for a `referer` would be a Fetch from no page.
        [{ url, referer: Number.NaN }, `["referer"] is NaN, which JSON has no form of`],
        [{ url, timeoutMs: Number.POSITIVE_INFINITY }, `["timeoutMs"] is Infinity, which JSON has no form of`],
        [{ url, timeoutMs: Number.NEGATIVE_INFINITY }, `["timeoutMs"] is -Infinity, which JSON has no form of`],
        // Inside a part of the request.
        [{ url, persona: { os: Number.NaN } }, `["persona"]["os"] is NaN, which JSON has no form of`],
        // Left out, so that a misspelt field holding one would not be seen.
        [{ url, formatz: () => "markdown" }, `["formatz"] is a function, which JSON has no form of`],
        [{ url, formatz: Symbol("markdown") }, `["formatz"] is a symbol, which JSON has no form of`],
        // Before a later value whose `toJSON` throws, which keeps the reason.
        [{ url, referer: Number.NaN, persona: new Unwritable() }, `["referer"] is NaN, which JSON has no form of`],
        // As a `toJSON` gives it, which is what would be sent.
        [{ url, toJSON: () => ({ url, referer: Number.NaN }) }, `["referer"] is NaN, which JSON has no form of`],
        // Which JSON cannot write at all.
        [{ url, timeoutMs: 1n }, `["timeoutMs"] is a bigint, which JSON has no form of`],
        // A request that is itself a function.
        [() => url, "the request is a function, which JSON has no form of"],
        // Wrapper objects: a Number or String object, of another realm among them, which JSON would send as the
        // primitive it converts it to, without its own properties, as `null` for a `NotANumber`; a Symbol object,
        // which it would send as an ordinary object, `{}` for this one of no properties; and a BigInt object, which
        // it cannot write at all. The other built-ins a program may pass by mistake are in the table of the next test.
        [
          { url, timeoutMs: Object.assign(new Number(5_000), { unit: "seconds" }) },
          `["timeoutMs"] is an instance of Number, which is not plain data`
        ],
        [{ url, timeoutMs: new NotANumber(1) }, `["timeoutMs"] is an instance of NotANumber, which is not plain data`],
        [
          { url, timeoutMs: runInNewContext("new Number(5000)") },
          `["timeoutMs"] is an instance of Number, which is not plain data`
        ],
        [
          { url: Object.assign(new String(url), { formatz: () => "text" }) },
          `["url"] is an instance of String, which is not plain data`
        ],
        [{ url, persona: Object(Symbol("linux")) }, `["persona"] is an instance of Symbol, which is not plain data`],
        [{ url, timeoutMs: Object(1n) }, `["timeoutMs"] is an instance of BigInt, which is not plain data`],
        // An instance of a class of the caller's own, and of the contract's, neither with a `toJSON`.
        [new OwnClassFetch(), "the request is an instance of OwnClassFetch, which is not plain data"],
        [
          new FetchRequestSchema({ url: asIf(url) }),
          "the request is an instance of FetchRequest, which is not plain data"
        ],
        // A property JSON does not write: an inherited one, as of an object made from defaults, here of no prototype;
        // an array's named one, one of a symbol key, and one not enumerable.
        [
          { url, persona: Object.create(parse("os=linux")) },
          `["persona"] inherits the property "os", which JSON does not write`
        ],
        [
          { url, persona: Object.create({ os: "linux" }) },
          `["persona"] inherits the property "os", which JSON does not write`
        ],
        [
          { url, formats: PreferringFormats.of("markdown") },
          `["formats"] inherits the property "preferred", which JSON does not write`
        ],
        // A list whose prototype is a list of the caller's that holds a setting, which is no realm's `Array.prototype`.
        [
          { url, formats: Object.setPrototypeOf(["markdown"], Object.assign([], { preferred: "text" })) },
          `["formats"] inherits the property "preferred", which JSON does not write`
        ],
        // An object whose own field shadows what it inherits from defaults: not plain data all the same, by its kind.
        [
          { url, persona: Object.assign(Object.create({ os: "windows" }), { os: "linux" }) },
          `["persona"] is an object of another kind, which is not plain data`
        ],
        // An object whose prototype is an object of no prototype that is no realm's `Object.prototype`: empty; defaults
        // with a method of their own, as a `toString`; and the prototype of a class that extends `null`.
        [
          { url, persona: Object.create(Object.create(null)) },
          `["persona"] is an object of another kind, which is not plain data`
        ],
        [
          {
            url,
            persona: Object.create(
              Object.create(null, {
                os: { value: "linux", enumerable: true },
                toString: {
                  value() {
                    return "linux"
                  }
                }
              })
            )
          },
          `["persona"] inherits the property "os", which JSON does not write`
        ],
        [
          { url, persona: runInNewContext("class NullBased extends null {}; Object.create(NullBased.prototype)") },
          `["persona"] is an instance of NullBased, which is not plain data`
        ],
        [
          { url, formats: Object.assign(formats, { formatz: () => "text" }) },
          `["formats"] is a list with the property "formatz", which JSON does not write`
        ],
        [
          { url, [Symbol("formatz")]: () => "markdown" },
          "the request has the property Symbol(formatz), which JSON does not write"
        ],
        [
          Object.defineProperty({ url }, "formatz", { value: ["markdown"], enumerable: false }),
          `the request has the property "formatz", which JSON does not write`
        ],
        // An object that holds itself, which JSON cannot write.
        [loop, `["self"] is the request itself, which holds it, so JSON cannot write it`],
        [{ url, persona }, `["persona"]["parent"] is ["persona"] itself, which holds it, so JSON cannot write it`],
        // A raw JSON value, which JSON writes as the text it holds: here `null`, a Fetch from no page.
        [
          { url, referer: runInNewContext(`JSON.rawJSON("null")`) },
          `["referer"] is a raw JSON value, which is not plain data`
        ],
        // A `toJSON` that throws, whose message is kept, of this realm's error or another's; and one whose error's
        // message cannot be read without running a getter, which is left out.
        [new Unwritable(), "writing the request threw: not this one"],
        [
          { url, referer: runInNewContext(`({ toJSON() { throw new Error("missing referer") } })`) },
          `writing ["referer"] threw: missing referer`
        ],
        [{ url, referer: new UnreadableThrow() }, `writing ["referer"] threw`],
        // A class thrown, with a message of its own, and an error with an empty message, which says nothing.
        [
          {
            url,
            referer: runInNewContext(
              `({ toJSON() { throw class RefererError extends Error { static message = "missing referer" } } })`
            )
          },
          `writing ["referer"] threw: missing referer`
        ],
        [{ url, referer: new EmptyThrow() }, `writing ["referer"] threw`],
        // A getter that throws, named where it stands.
        [
          {
            url,
            waitFor: {
              type: "text",
              get text(): string {
                throw new Error("missing data")
              }
            }
          },
          `writing ["waitFor"]["text"] threw: missing data`
        ],
        // Right after a part written whole, named at the key that threw, not in the part.
        [
          {
            url,
            persona: { os: "linux" },
            referer: runInNewContext(`({ toJSON() { throw new Error("missing referer") } })`)
          },
          `writing ["referer"] threw: missing referer`
        ],
        // A wrapper object made with a plain prototype, told by what it holds: JSON would write `null`, a Fetch from
        // no page, though it holds 1.
        [
          { url, referer: Reflect.construct(Number, [1], Object) },
          `["referer"] is a Number object, which is not plain data`
        ],
        // After a part written whole and a value beside it, named at the key that threw, not at one written before.
        [
          {
            url,
            persona: { os: "linux" },
            timeoutMs: 5_000,
            referer: runInNewContext(`({ toJSON() { throw new Error("missing referer") } })`)
          },
          `writing ["referer"] threw: missing referer`
        ]
      ]
      const fetchUrls: ReadonlyArray<readonly [unknown, string]> = [
        // Written as `null` in a list.
        [{ urls: [url, undefined] }, `["urls"][1] is undefined in a list, which JSON has no form of`],
        [{ urls: [() => url] }, `["urls"][0] is a function, which JSON has no form of`],
        [{ urls: [url, Symbol("url")] }, `["urls"][1] is a symbol, which JSON has no form of`],
        // A Set, which JSON writes as `{}`.
        [{ urls: new Set([url]) }, `["urls"] is an instance of Set, which is not plain data`],
        // A list of a length JSON cannot write, with one item, told by its first hole before JSON walks into it.
        [
          { urls: Object.assign([url], { length: 1_000_000_000 }) },
          `["urls"][1] is a hole in the list, which JSON would fill from its prototype or write as null`
        ],
        // A hole in a list, which JSON writes as `null`, or fills from a realm's `Array.prototype` that holds an item
        // at that index, as an added URL.
        [
          // oxlint-disable-next-line no-sparse-arrays
          { urls: [url, , url] },
          `["urls"][1] is a hole in the list, which JSON would fill from its prototype or write as null`
        ],
        [
          runInNewContext(`Array.prototype[1] = "https://other.example/"; ({ urls: [${JSON.stringify(url)}, ,] })`),
          `["urls"][1] is a hole in the list, which JSON would fill from its prototype or write as null`
        ]
      ]
      const batches: ReadonlyArray<readonly [unknown, string]> = [
        [{ urls: [url], referer: Number.NaN }, `["referer"] is NaN, which JSON has no form of`]
      ]
      const crawls: ReadonlyArray<readonly [unknown, string]> = [
        [{ url, limit: Number.POSITIVE_INFINITY }, `["limit"] is Infinity, which JSON has no form of`],
        [{ url, include: new Set(["/docs/*"]) }, `["include"] is an instance of Set, which is not plain data`]
      ]
      // Each where it is, with its refusal through the Effect client, and its call through the Promise client.
      const calls: ReadonlyArray<
        readonly [
          string,
          Effect.Effect<{ readonly _tag: string; readonly message: string }, unknown>,
          () => Promise<unknown>
        ]
      > = [
        ...fetches.map(([request, where]) =>
          [where, Effect.flip(client.fetch(asIf(request))), () => promised.fetch(asIf(request))] as const
        ),
        ...fetchUrls.map(([request, where]) =>
          [where, Effect.flip(client.fetchUrls(asIf(request))), () => promised.fetchUrls(asIf(request))] as const
        ),
        ...batches.map(([request, where]) =>
          [where, Effect.flip(client.batch.submit(asIf(request))), () => promised.batch.submit(asIf(request))] as const
        ),
        ...crawls.map(([request, where]) =>
          [where, Effect.flip(client.crawl.submit(asIf(request))), () => promised.crawl.submit(asIf(request))] as const
        )
      ]
      for (const [where, refusal, promise] of calls) {
        const reason = `the request cannot be written as JSON: ${where}`
        const refused = yield* refusal
        assert.strictEqual(refused._tag, "InvalidRequest", where)
        assert.strictEqual(refused.message, reason)
        const rejected = yield* rejection(promise)
        assert.instanceOf(rejected, XrioApiError, where)
        assert.strictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request", where)
        assert.strictEqual(rejected instanceof XrioApiError ? rejected.message : "", reason)
      }
      assert.deepStrictEqual(received, [])
      // Plain data, sent as JSON writes it, through both clients: a field that is `undefined`, one not given; a `URL`,
      // as the text its `toJSON` gives; an object of no prototype; and a plain object of another realm, and one of a
      // realm whose `Object.prototype` has lost its `constructor`.
      const sent: ReadonlyArray<readonly [unknown, unknown]> = [
        [{ url, referer: undefined }, { url }],
        [{ url: new URL(url) }, { url }],
        [Object.assign(Object.create(null), { url }), { url }],
        [runInNewContext(`({ url: ${JSON.stringify(url)}, persona: { os: "linux" } })`), {
          url,
          persona: { os: "linux" }
        }],
        [runInNewContext(`delete Object.prototype.constructor; ({ url: ${JSON.stringify(url)} })`), { url }],
        // A realm whose `Object.prototype` has an enumerable property added, which a field shadows; and a list of a
        // class of the caller's own whose prototype holds nothing enumerable.
        [
          runInNewContext(
            `Object.prototype.os = "windows"; ({ url: ${JSON.stringify(url)}, persona: { os: "linux" } })`
          ),
          { url, persona: { os: "linux" } }
        ],
        [{ url, formats: OwnFormats.of("markdown") }, { url, formats: ["markdown"] }],
        // A list of a class whose prototype holds an enumerable method, which is no data of the caller's.
        [{ url, formats: DescribedFormats.of("markdown") }, { url, formats: ["markdown"] }],
        // A realm whose `Array.prototype` has an enumerable property added.
        [
          runInNewContext(
            `Array.prototype.preferred = "text"; ({ url: ${JSON.stringify(url)}, formats: ["markdown"] })`
          ),
          { url, formats: ["markdown"] }
        ]
      ]
      for (const [request] of sent) {
        yield* Effect.flip(client.fetch(asIf(request)))
        yield* rejection(() => promised.fetch(asIf(request)))
      }
      assert.deepStrictEqual(received, sent.flatMap(([, body]) => [sentFetch(body), sentFetch(body)]))
      // This realm's own `Object.prototype` with an enumerable property added, as an older library may add one: what a
      // program added there is not the caller's, and a plain request is still sent.
      received.length = 0
      yield* Effect.acquireUseRelease(
        // The test adds it on purpose, for the calls in it alone, and takes it away after, however they end.
        Effect.sync(() =>
          // oxlint-disable-next-line no-extend-native
          Object.defineProperty(Object.prototype, "added", {
            value: 1,
            enumerable: true,
            configurable: true,
            writable: true
          })
        ),
        () =>
          Effect.gen(function*() {
            yield* Effect.flip(client.fetch({ url }))
            yield* rejection(() => promised.fetch({ url }))
            // And an object of another kind, whose prototype's prototype is that `Object.prototype`: refused by its
            // kind, not as inheriting what the program added there.
            const another = { url, persona: Object.create({}) }
            const refusal = "the request cannot be written as JSON: " +
              `["persona"] is an object of another kind, which is not plain data`
            const other = yield* Effect.flip(client.fetch(asIf(another)))
            assert.strictEqual(other.message, refusal)
            const rejected = yield* rejection(() => promised.fetch(asIf(another)))
            assert.strictEqual(rejected instanceof XrioApiError ? rejected.message : "", refusal)
          }),
        () => Effect.sync(() => Reflect.deleteProperty(Object.prototype, "added"))
      )
      assert.deepStrictEqual(received, [sentFetch({ url }), sentFetch({ url })])
      // A `Date`, as the text its `toJSON` gives: plain data, which the contract's decoder then judges.
      const dated = yield* Effect.flip(client.fetch(asIf({ url, country: new Date(0) })))
      assert.strictEqual(dated._tag, "InvalidRequest")
      assert.include(dated.message, `"country"`)
      assert.notInclude(dated.message, "cannot be written as JSON")
      // One object held twice, which holds itself nowhere: plain data, which the contract's decoder then judges.
      const shared = {}
      const twice = yield* Effect.flip(client.fetch(asIf({ url, persona: shared, screenshot: shared })))
      assert.notInclude(twice.message, "cannot be written as JSON")
    }).pipe(Effect.scoped))

  it.effect("refuses each built-in a program may pass by mistake that is not plain data, and sends each that is as JSON writes it, through both clients", () =>
    Effect.gen(function*() {
      const { client, promised, received } = yield* recording
      const url = "https://example.com/"
      /**
       * A Fetch that waits for `text`, a place that takes any text, so that what JSON makes of a value is sent as it
       * is.
       */
      const waitingFor = (text: unknown) => ({ url, waitFor: { type: "text", text } })
      const table: ReadonlyArray<
        readonly [string, unknown, { readonly refused: string } | { readonly sent: unknown }]
      > = [
        ["a Map", waitingFor(new Map([["a", "b"]])), { refused: notPlain("Map") }],
        ["a Set", waitingFor(new Set(["a"])), { refused: notPlain("Set") }],
        ["a WeakMap", waitingFor(new WeakMap()), { refused: notPlain("WeakMap") }],
        ["a Date", waitingFor(new Date(0)), { sent: waitingFor("1970-01-01T00:00:00.000Z") }],
        ["a RegExp", waitingFor(/a/), { refused: notPlain("RegExp") }],
        ["an Error", waitingFor(new Error("a")), { refused: notPlain("Error") }],
        ["a URL", waitingFor(new URL(url)), { sent: waitingFor(url) }],
        ["a URLSearchParams", waitingFor(new URLSearchParams("a=b")), { refused: notPlain("URLSearchParams") }],
        ["a typed array", waitingFor(new Uint8Array(1)), { refused: notPlain("Uint8Array") }],
        ["an ArrayBuffer", waitingFor(new ArrayBuffer(1)), { refused: notPlain("ArrayBuffer") }],
        ["a Promise", waitingFor(Promise.resolve("a")), { refused: notPlain("Promise") }],
        ["a String object", waitingFor(new String("a")), { refused: notPlain("String") }],
        [
          "a String object of a plain prototype",
          waitingFor(Reflect.construct(String, ["a"], Object)),
          { refused: `["waitFor"]["text"] is a String object, which is not plain data` }
        ],
        [
          "a Boolean object of a plain prototype",
          { url, blockedPage: Reflect.construct(Boolean, [true], Object) },
          { refused: `["blockedPage"] is a Boolean object, which is not plain data` }
        ],
        [
          "a Boolean object",
          { url, blockedPage: new Boolean(true) },
          { refused: `["blockedPage"] is an instance of Boolean, which is not plain data` }
        ],
        ["a class's instance with no toJSON", waitingFor(new OwnClassText()), { refused: notPlain("OwnClassText") }],
        ["a class's instance with a toJSON", waitingFor(new WrittenText()), { sent: waitingFor("written") }],
        [
          "an object of no prototype",
          { url, waitFor: Object.assign(Object.create(null), { type: "text", text: "a" }) },
          { sent: waitingFor("a") }
        ],
        [
          "an object of another realm",
          runInNewContext(`({ url: ${JSON.stringify(url)}, waitFor: { type: "text", text: "a" } })`),
          { sent: waitingFor("a") }
        ],
        [
          "a list of another realm",
          runInNewContext(`({ url: ${JSON.stringify(url)}, formats: ["markdown"] })`),
          { sent: { url, formats: ["markdown"] } }
        ],
        ["JSON.parse's result", JSON.parse(JSON.stringify(waitingFor("a"))), { sent: waitingFor("a") }],
        ["a spread's result", { ...waitingFor("a") }, { sent: waitingFor("a") }],
        [
          "Object.create's, of defaults",
          { url, waitFor: Object.create({ type: "text", text: "a" }) },
          { refused: `["waitFor"] inherits the property "type", which JSON does not write` }
        ]
      ]
      for (const [name, request, outcome] of table) {
        received.length = 0
        const refused = yield* Effect.flip(client.fetch(asIf(request)))
        const rejected = yield* rejection(() => promised.fetch(asIf(request)))
        if ("refused" in outcome) {
          const reason = `the request cannot be written as JSON: ${outcome.refused}`
          assert.strictEqual(refused.message, reason, name)
          assert.strictEqual(rejected instanceof XrioApiError ? rejected.message : "", reason, name)
          assert.deepStrictEqual(received, [], name)
        } else {
          assert.deepStrictEqual(received, [sentFetch(outcome.sent), sentFetch(outcome.sent)], name)
        }
      }
    }).pipe(Effect.scoped))

  it.effect("sends a null only where the contract gives it a meaning, a referer from no page, through both clients", () =>
    Effect.gen(function*() {
      // The contract's one null in a request: `referer`, a Fetch that arrives from no page, at each body's top.
      assert.deepStrictEqual(nullableFields(), [
        "POST /v1/batch referer",
        "POST /v1/crawl referer",
        "POST /v1/fetch referer"
      ])
      assert.deepStrictEqual(topLevelNulls(), [
        "BatchRequest referer",
        "CrawlRequest referer",
        "FetchRequest referer",
        "FetchUrlsRequest referer"
      ])
      yield* sentAsWritten(
        { url: "https://example.com/", referer: null },
        { urls: ["https://example.com/a", "https://example.com/b"], referer: null },
        { urls: ["https://example.com/a"], referer: null },
        { url: "https://example.com/", referer: null }
      )
      // A null anywhere else has no meaning in the contract: refused before sending, naming its field, as a program
      // without types may give one, at a body's top or inside a part of it.
      const { client, promised, received } = yield* recording
      const fetches: ReadonlyArray<readonly [string, FetchRequest]> = [
        // @ts-expect-error `country` takes no null.
        ["country", { url: "https://example.com/", country: null }],
        // @ts-expect-error Nor does `timeoutMs`.
        ["timeoutMs", { url: "https://example.com/", timeoutMs: null }],
        // @ts-expect-error Nor `formats`.
        ["formats", { url: "https://example.com/", formats: null }],
        // @ts-expect-error Nor `url`.
        ["url", { url: null }],
        // @ts-expect-error Nor a part's field, as a persona's `os`.
        ["os", { url: "https://example.com/", persona: { os: null } }],
        // @ts-expect-error Nor a Screenshot's `area`.
        ["area", { url: "https://example.com/", screenshot: { area: null } }]
      ]
      for (const [field, fetch] of fetches) {
        const refused = yield* Effect.flip(client.fetch(fetch))
        assert.strictEqual(refused._tag, "InvalidRequest", field)
        assert.include(refused.message, `"${field}"`)
        const rejected = yield* rejection(() => promised.fetch(fetch))
        assert.strictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request", field)
        assert.include(rejected instanceof XrioApiError ? rejected.message : "", `"${field}"`)
      }
      // @ts-expect-error A Batch's `country` takes no null.
      const batch: BatchRequest = { urls: ["https://example.com/"], country: null }
      const refusedBatch = yield* Effect.flip(client.batch.submit(batch))
      assert.strictEqual(refusedBatch._tag, "InvalidRequest")
      assert.include(refusedBatch.message, `"country"`)
      const rejectedBatch = yield* rejection(() => promised.batch.submit(batch))
      assert.strictEqual(rejectedBatch instanceof XrioApiError ? rejectedBatch.type : "", "invalid_request")
      assert.include(rejectedBatch instanceof XrioApiError ? rejectedBatch.message : "", `"country"`)
      // @ts-expect-error A Crawl's `limit` takes no null.
      const crawl: CrawlRequest = { url: "https://example.com/", limit: null }
      const refusedCrawl = yield* Effect.flip(client.crawl.submit(crawl))
      assert.strictEqual(refusedCrawl._tag, "InvalidRequest")
      assert.include(refusedCrawl.message, `"limit"`)
      const rejectedCrawl = yield* rejection(() => promised.crawl.submit(crawl))
      assert.strictEqual(rejectedCrawl instanceof XrioApiError ? rejectedCrawl.type : "", "invalid_request")
      assert.include(rejectedCrawl instanceof XrioApiError ? rejectedCrawl.message : "", `"limit"`)
      assert.deepStrictEqual(received, [])
    }).pipe(Effect.scoped))
})
