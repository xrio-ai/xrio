// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Validator } from "@seriousme/openapi-schema-validator"
import { Effect, Option, Schema } from "effect"
import { OpenApi } from "effect/http-api"
import {
  BatchServerEvent,
  errorInfo,
  Internal,
  LastEventId,
  maxRequestBodyBytes,
  RestApi,
  toErrorBody,
  toServerErrorEvent,
  toServerEvent,
  type XrioError
} from "../src/index.ts"

const spec = OpenApi.fromApi(RestApi)

/** The operation at `method` and `path` in the document. */
const operation = (method: "get" | "post" | "delete", path: string) => {
  const found = spec.paths[path]?.[method]
  assert.isDefined(found, `${method} ${path}`)
  return found
}

/**
 * The error types the document gives at `status` for an operation: those of
 * the error schemas its response there refers to, each named for its error
 * (`BlockedError`) and holding its wire type alone.
 */
const typesAt = (method: "get" | "post" | "delete", path: string, status: number): ReadonlyArray<string> => {
  const response = JSON.stringify(operation(method, path).responses[status] ?? {})
  return [...response.matchAll(/#\/components\/schemas\/(\w+Error)"/g)].flatMap(([, name]) => {
    const type = /"type":\{"type":"string","enum":\["(\w+)"\]\}/.exec(
      JSON.stringify(spec.components.schemas[name ?? ""])
    )
    return type?.[1] === undefined ? [] : [type[1]]
  })
}

/** `text` as the route decodes a `Last-Event-ID`. */
const decode = (text: string) => Schema.decodeUnknownOption(LastEventId)(text)

/** The `Last-Event-ID` parameter as the document gives it. */
const lastEventIdHeader = () =>
  operation("get", "/v1/jobs/{id}/events").parameters?.find((parameter) => parameter.name === "last-event-id")

/** The pattern the document gives `Last-Event-ID`, as a regular expression, or none. */
const documentedLastEventId = () => {
  const pattern = JSON.stringify(lastEventIdHeader()?.schema ?? {}).match(/"pattern":"([^"]+)"/)?.[1]
  return pattern === undefined ? undefined : new RegExp(pattern, "u")
}

/** The pattern the document gives `Last-Event-ID`, made once. */
const documented = documentedLastEventId()

/** Whether the route takes `text` as a `Last-Event-ID`, as the rule for an event's id gives it. */
const isEventId = (text: string) =>
  (text === "0" || /^[1-9][0-9]*$/u.test(text)) && BigInt(text) <= BigInt(Number.MAX_SAFE_INTEGER)

/** The document's schema named `name`, as JSON. */
const schemaOf = (name: string) => JSON.stringify(spec.components.schemas[name] ?? {})

describe("RestApi", () => {
  it.effect("makes an OpenAPI document that is valid OpenAPI 3.1, by the OpenAPI Initiative's own schema", () =>
    Effect.gen(function*() {
      const validator = new Validator()
      const result = yield* Effect.promise(() => validator.validate({ ...spec }))
      assert.isTrue(result.valid, JSON.stringify(result.errors, null, 2))
      assert.strictEqual(validator.version, "3.1")
      // The validator refuses what is not one, so that its answer above means something.
      const broken = yield* Effect.promise(() => new Validator().validate({ ...spec, paths: { "/v1/health": 1 } }))
      assert.isFalse(broken.valid)
    }))

  it("lists every operation the Engine serves, at the paths and with the methods it serves them", () => {
    assert.deepStrictEqual(
      Object.entries(spec.paths).flatMap(([path, item]) => Object.keys(item).map((method) => `${method} ${path}`))
        .toSorted(),
      [
        "delete /v1/jobs/{id}",
        "get /openapi.json",
        "get /v1/health",
        "get /v1/jobs/{id}",
        "get /v1/jobs/{id}/events",
        "get /v1/jobs/{id}/pages",
        "post /v1/batch",
        "post /v1/fetch"
      ]
    )
  })

  it("gives each error its type at the HTTP status the contract gives it, blocked at 502 among them", () => {
    const fetchErrors: ReadonlyArray<XrioError["_tag"]> = [
      "Unauthorized",
      "InvalidRequest",
      "Internal",
      "ForbiddenTarget",
      "Blocked",
      "NavigationFailed",
      "Timeout",
      "ActionFailed"
    ]
    for (const tag of fetchErrors) {
      const { status, type } = errorInfo[tag]
      assert.include(typesAt("post", "/v1/fetch", status), type, tag)
    }
    assert.sameMembers([...typesAt("post", "/v1/fetch", 502)], ["blocked", "navigation_failed"])
    // No error is a success: a blocked page is never a 2xx result.
    assert.deepStrictEqual(typesAt("post", "/v1/fetch", 200), [])
    for (
      const [method, path] of [
        ["get", "/v1/jobs/{id}"],
        ["get", "/v1/jobs/{id}/events"],
        ["get", "/v1/jobs/{id}/pages"],
        ["delete", "/v1/jobs/{id}"]
      ] as const
    ) {
      assert.include(typesAt(method, path, 404), "not_found", `${method} ${path}`)
    }
    // A cursor that is not in the Engine's form for the Batch, or names its last page, is the request's own problem.
    assert.include(typesAt("get", "/v1/jobs/{id}/pages", 400), "invalid_request")
  })

  it("asks every operation for the Engine's key as a bearer token", () => {
    assert.deepStrictEqual(spec.components.securitySchemes, { bearer: { type: "http", scheme: "bearer" } })
    assert.deepStrictEqual(spec.security, [{ bearer: [] }])
    // And each operation, whose own requirement would otherwise override the document's.
    for (const [path, item] of Object.entries(spec.paths)) {
      for (const method of ["get", "post", "delete"] as const) {
        const asked = item[method]
        if (asked !== undefined) assert.deepStrictEqual(asked.security, [{ bearer: [] }], `${method} ${path}`)
      }
    }
  })

  it("answers a Batch's submission with 202 and its events as a stream of server-sent events", () => {
    assert.hasAllKeys(operation("post", "/v1/batch").responses, ["202", "400", "401", "500"])
    assert.hasAnyKeys(operation("get", "/v1/jobs/{id}/events").responses["200"]?.content ?? {}, ["text/event-stream"])
  })

  it("gives a meta beside an error only of a kind a Fetch ends with after an attempt began", () => {
    for (const tag of ["Unauthorized", "NotFound", "ForbiddenTarget"]) {
      assert.notInclude(schemaOf(`${tag}Error`), `"meta"`, tag)
    }
    for (const tag of ["Blocked", "Timeout", "InvalidRequest"]) assert.include(schemaOf(`${tag}Error`), `"meta"`, tag)
  })

  it("gives Last-Event-ID in the document as the whole number the Engine takes", () => {
    const header = lastEventIdHeader()
    assert.deepStrictEqual([header?.in, header?.required], ["header", false])
    assert.isDefined(documented)
    // What the route takes and refuses, as the schema it decodes the header with decides, and the document says.
    for (const taken of ["0", "7", "2147483648", "1000000000000000", String(Number.MAX_SAFE_INTEGER)]) {
      assert.deepStrictEqual(decode(taken), Option.some(Number(taken)), taken)
      assert.isTrue(documented?.test(taken), taken)
    }
    for (
      const refused of ["seven", "-1", "07", "1.5", "", "9007199254740992", "9999999999999999", "12345678901234567"]
    ) {
      assert.isTrue(Option.isNone(decode(refused)), refused)
      assert.isFalse(documented?.test(refused), refused)
    }
  })

  // Every text of 1 to 17 digits, made of two numbers' digits cut to a length, so that each length is drawn: a
  // text drawn from a pattern alone is at most 10 digits long at the default size, short of the bound.
  it.prop(
    "takes a Last-Event-ID exactly when it is a natural number of at most the highest sequence, as the document says",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 99_999_999 })),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 999_999_999 })),
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 17 }))
    ],
    ([high, low, length]) => {
      const text = `${String(high).padStart(8, "0")}${String(low).padStart(9, "0")}`.slice(0, length)
      const decoded = decode(text)
      assert.strictEqual(Option.isSome(decoded), isEventId(text), text)
      assert.strictEqual(documented?.test(text), isEventId(text), text)
      if (Option.isSome(decoded)) assert.strictEqual(String(decoded.value), text)
    },
    // A sixteen-digit text past the bound is at most about one draw in 170: enough runs to draw some each time.
    { arbitrary: { runs: 3_000 } }
  )

  it.prop(
    "refuses as Last-Event-ID every number past the highest sequence",
    [Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000_000 }))],
    ([past]) => {
      const text = String(BigInt(Number.MAX_SAFE_INTEGER) + BigInt(past))
      assert.isTrue(Option.isNone(decode(text)), text)
      assert.isFalse(documented?.test(text), text)
    }
  )

  it("takes back as Last-Event-ID the id it writes for the lowest, a middle and the highest sequence", () => {
    for (const sequence of [0, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
      const written = Schema.encodeSync(BatchServerEvent)(
        toServerEvent({ type: "batchResumed", sequence }, { requestId: "r1" })
      )
      assert.deepStrictEqual("id" in written ? decode(written.id) : undefined, Option.some(sequence), String(sequence))
    }
  })

  it.prop(
    "takes back as Last-Event-ID every id it writes",
    [Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))],
    ([sequence]) => {
      const written = Schema.encodeSync(BatchServerEvent)(
        toServerEvent({ type: "batchResumed", sequence }, { requestId: "r1" })
      )
      assert.deepStrictEqual("id" in written ? decode(written.id) : undefined, Option.some(sequence))
    }
  )

  it("says in the document how long a body may be", () => {
    for (const path of ["/v1/fetch", "/v1/batch"]) {
      assert.include(operation("post", path).description ?? "", maxRequestBodyBytes.toLocaleString("en-US"), path)
    }
  })

  it("says in the document how a stream of a Batch's events ends, and how a client tells a cut", () => {
    const description = operation("get", "/v1/jobs/{id}/events").description ?? ""
    for (
      const words of ["ends with its batchEnded", "at it or past it", "with failed", "closes with neither was cut"]
    ) {
      assert.include(description, words)
    }
  })
})

describe("BatchServerEvent", () => {
  const encode = Schema.encodeSync(BatchServerEvent)

  it("writes a Batch's event as a result under the following request's id, its type as the event, its sequence as the id", () => {
    const event = { type: "batchEnded", sequence: 3, status: "completed" } as const
    assert.deepStrictEqual(encode(toServerEvent(event, { requestId: "r1" })), {
      id: "3",
      event: "batchEnded",
      data: JSON.stringify({ data: event, meta: { requestId: "r1" } })
    })
  })

  it("writes the error that ends a stream as a failed event in the contract's shape, with no id", () => {
    const body = toErrorBody(new Internal({ message: "The Batch's events could not be read" }), "r2")
    assert.deepStrictEqual(encode(toServerErrorEvent(body)), { event: "failed", data: JSON.stringify(body) })
  })
})
