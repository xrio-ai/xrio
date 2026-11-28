// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import {
  BatchRequest as BatchRequestSchema,
  decodeBatchRequest,
  decodeFetchRequest,
  decodeFetchUrlsRequest,
  FetchRequest as FetchRequestSchema,
  FetchUrlsRequest as FetchUrlsRequestSchema,
  RestApi
} from "@xrio/contract"
import { Effect, Result } from "effect"
import { OpenApi } from "effect/http-api"
import { type BatchRequest, type FetchRequest, type FetchUrlsRequest, XrioApiError } from "../src/index.ts"
import { clients, rejection, standIn } from "./StandIn.ts"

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

/** A Fetch that cannot be written as JSON. */
class Unwritable {
  readonly url = "https://example.com/"
  toJSON(): never {
    throw new Error("not this one")
  }
}

/**
 * Sends `fetch`, `fetchUrls` and `batch` through both clients, to a stand-in
 * that records them, and checks that each arrived as it was written.
 */
const sentAsWritten = (fetch: FetchRequest, fetchUrls: FetchUrlsRequest, batch: BatchRequest) =>
  Effect.gen(function*() {
    const { client, promised, received } = yield* recording
    // What each should arrive as, copied before either client has it, so that a client that changed it is seen.
    const each = [
      { method: "POST", path: "/v1/fetch", body: structuredClone(fetch) },
      { method: "POST", path: "/v1/fetch", body: structuredClone(fetchUrls) },
      { method: "POST", path: "/v1/batch", body: structuredClone(batch) }
    ]
    yield* Effect.flip(client.fetch(fetch))
    yield* Effect.flip(client.fetchUrls(fetchUrls))
    yield* Effect.flip(client.batch.submit(batch))
    yield* rejection(() => promised.fetch(fetch))
    yield* rejection(() => promised.fetchUrls(fetchUrls))
    yield* rejection(() => promised.batch.submit(batch))
    assert.deepStrictEqual(received, [...each, ...each])
  }).pipe(Effect.scoped)

/** `value`'s field `key`, when `value` is an object, as JSON gives it. */
const at = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined

/** `value`'s fields, when it is an object, as JSON gives them. */
const fieldsOf = (value: unknown): ReadonlyArray<readonly [string, unknown]> =>
  typeof value === "object" && value !== null ? Object.entries(value) : []

/** The keywords whose schema constrains a value, so that a schema with none of them takes `null`, whatever else it holds. */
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
      { urls: ["https://example.com/a"], formats: ["markdown"] }
    ))

  it.effect("is checked as it is written, so that what is sent is what was checked, whatever object it is", () =>
    Effect.gen(function*() {
      const { client, promised, received } = yield* recording
      // A getter JSON does not write: written as `{}`, which has no URL, and so refused before sending.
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
      assert.deepStrictEqual(received, [])
    }).pipe(Effect.scoped))

  it.effect("sends a null only where the contract gives it a meaning, a referer from no page, through both clients", () =>
    Effect.gen(function*() {
      // The contract's one null in a request: `referer`, a Fetch that arrives from no page, at each body's top.
      assert.deepStrictEqual(nullableFields(), [
        "POST /v1/batch referer",
        "POST /v1/fetch referer"
      ])
      assert.deepStrictEqual(topLevelNulls(), [
        "BatchRequest referer",
        "FetchRequest referer",
        "FetchUrlsRequest referer"
      ])
      yield* sentAsWritten(
        { url: "https://example.com/", referer: null },
        { urls: ["https://example.com/a", "https://example.com/b"], referer: null },
        { urls: ["https://example.com/a"], referer: null }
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
      assert.deepStrictEqual(received, [])
    }).pipe(Effect.scoped))
})
