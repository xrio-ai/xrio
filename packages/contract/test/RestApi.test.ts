// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Validator } from "@seriousme/openapi-schema-validator"
import { Ajv2020 } from "ajv/dist/2020.js"
import { Effect, Option, Schema } from "effect"
import { OpenApi } from "effect/http-api"
import { isDeepStrictEqual } from "node:util"
import {
  Action,
  BatchRequest,
  blockedDescription,
  CrawlRequest,
  CrawlWebhook,
  engineKeyForm,
  engineLocalScheme,
  engineOutdatedDescription,
  engineProofLabel,
  engineStopLabel,
  errorInfo,
  FetchRequest,
  FetchUrlsRequest,
  Internal,
  JobServerEvent,
  LastEventId,
  maxRequestBodyBytes,
  PersonaRequest,
  RestApi,
  RetryRules,
  ScreenshotRequest,
  toErrorBody,
  toServerErrorEvent,
  toServerEvent,
  WaitCondition,
  type XrioError
} from "../src/index.ts"

const spec = OpenApi.fromApi(RestApi)

/**
 * What a request's `persona.os` says of a Session without one, written out
 * here, so that a change to the served text fails the test.
 */
const sentenceOnTheDefault = "Without one, a Session presents the machine's own system, except in Xrio Browser on "
  + "Linux, where it presents Windows if the machine fits a Windows device of the browser's Persona library, and Linux "
  + "if it fits only a Linux one. A system the request names is never swapped for another: where the Session cannot "
  + "present it, the request fails."

/** The operation at `method` and `path` in the document. */
const operation = (method: "get" | "post" | "delete", path: string) => {
  const found = spec.paths[path]?.[method]
  assert.isDefined(found, `${method} ${path}`)
  return found
}

/** A schema of the document as a record, or none for anything else. */
const asSchema = (node: unknown): Record<string, unknown> | undefined =>
  typeof node === "object" && node !== null && !Array.isArray(node)
    ? Object.fromEntries(Object.entries(node))
    : undefined

/**
 * The error types the document gives at `status` for an operation: those of
 * the error schemas its response there refers to, each named for its error
 * (`BlockedError`) and holding its wire type alone.
 */
const typesAt = (method: "get" | "post" | "delete", path: string, status: number): ReadonlyArray<string> => {
  const response = JSON.stringify(operation(method, path).responses[status] ?? {})
  return [...response.matchAll(/#\/components\/schemas\/(\w+Error)"/g)].flatMap(([, name]) => {
    const error = asSchema(asSchema(asSchema(spec.components.schemas[name ?? ""])?.["properties"])?.["error"])
    const type = asSchema(asSchema(error?.["properties"])?.["type"])?.["enum"]
    return Array.isArray(type) && typeof type[0] === "string" ? [type[0]] : []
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
        "delete /v1/playbooks/{site}",
        "get /openapi.json",
        "get /v1/engine",
        "get /v1/health",
        "get /v1/jobs/{id}",
        "get /v1/jobs/{id}/events",
        "get /v1/jobs/{id}/pages",
        "get /v1/playbooks/{site}",
        "post /v1/batch",
        "post /v1/crawl",
        "post /v1/engine/challenge",
        "post /v1/engine/proof",
        "post /v1/engine/stop",
        "post /v1/fetch",
        "post /v1/map",
        "post /v1/search"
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
    // A Search's and a Map's errors are a Fetch's, but for an action's, since neither takes one; a refused results
    // page or start page is never a result either.
    for (const path of ["/v1/search", "/v1/map"]) {
      for (const tag of fetchErrors.filter((each) => each !== "ActionFailed")) {
        const { status, type } = errorInfo[tag]
        assert.include(typesAt("post", path, status), type, `${path} ${tag}`)
      }
      assert.deepStrictEqual(typesAt("post", path, errorInfo.ActionFailed.status), [], path)
      assert.deepStrictEqual(typesAt("post", path, 200), [], path)
    }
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

  it("gives every operation engine_outdated at 503, with what to do, but the three that stop the Engine", () => {
    const toStop = new Set(["post /v1/engine/challenge", "post /v1/engine/proof", "post /v1/engine/stop"])
    for (const [path, item] of Object.entries(spec.paths)) {
      for (const method of (["get", "post", "delete"] as const).filter((each) => item[each] !== undefined)) {
        const types = typesAt(method, path, errorInfo.EngineOutdated.status)
        if (toStop.has(`${method} ${path}`)) assert.notInclude(types, "engine_outdated", `${method} ${path}`)
        else assert.deepStrictEqual(types, ["engine_outdated"], `${method} ${path}`)
      }
    }
    assert.strictEqual(errorInfo.EngineOutdated.status, 503)
    assert.isFalse(errorInfo.EngineOutdated.retryable)
    const schema = spec.components.schemas["EngineOutdatedError"]
    assert.strictEqual(schema?.description, engineOutdatedDescription)
    assert.include(engineOutdatedDescription, "Stop this older xrio, or start it again on the newer release")
  })

  it("says which attempt a blocked error's details are of, when the time ran out during one the site had not answered", () => {
    assert.strictEqual(spec.components.schemas["BlockedError"]?.description, blockedDescription)
    assert.include(blockedDescription, "the last attempt the site sent a response to")
    // Only a page the site's limits hold stands for the refusal of the page as the server sent it, and only when
    // that page was refused.
    assert.include(
      blockedDescription,
      "When the site refused the page as the server sent it, and its limits, as that refusal's Retry-After, hold " +
        "the page a browser builds"
    )
    assert.include(blockedDescription, "count to the last attempt that began")
  })

  it("says that a Search's results page read as the server sent it and refused is fetched once more as a browser builds it", () => {
    assert.include(
      blockedDescription,
      "Of a Search, a results page it read first as the server sent it, in http mode, that the site refused or that did not answer its query is fetched once more as a browser builds it"
    )
    const search = spec.paths["/v1/search"]?.post?.description ?? ""
    assert.include(
      search,
      "One the site refused, read first as the server sent it, in http mode, is fetched once more as a browser builds "
        + "it, in a new Session, where the site's limits and the Search's time allow"
    )
  })

  it("says that a Search's blocked counts every page's attempts and may yet be answered on the next backend, and what its time does to the page as sent", () => {
    assert.include(blockedDescription, "its attempts those of every page fetched for it")
    assert.include(
      blockedDescription,
      "A Search that ends so on a backend of the Engine's own, neither its request nor the Engine's settings naming one, may then end otherwise on the other backend, as the Search's backend says"
    )
    assert.include(
      describedAs(asSchema(component("SearchRequestEncoded")["properties"]), "timeoutMs"),
      "A Search with less than 10 seconds reads every results page as a browser builds it"
    )
    assert.include(
      describedAs(asSchema(component("SearchRequestEncoded")["properties"]), "timeoutMs"),
      "A Search still running then ends with timeout, but for one with a results page still unanswered whose "
        + "browser's network service, asked then, does not answer, or was replaced for not answering during the "
        + "Search: that one ends with internal"
    )
    assert.include(
      describedAs(asSchema(component("SearchRequestEncoded")["properties"]), "timeoutMs"),
      "With 10 seconds or more, the Fetch of a first page read first as the server sends it, in http mode, is given "
        + "at most a fifth of the Search's time, and the page is read after it"
    )
  })

  it("says that a Search whose results page the site's limits hold past its time left is tried once more on another backend", () => {
    const held =
      "whose results page the site's limits, as a refusal's Retry-After or the Engine's own interval between "
      + "its requests, hold past the time it has left, is tried once more on another backend"
    assert.include(describedAs(asSchema(component("SearchRequestEncoded")["properties"]), "backend"), held)
    assert.include(spec.paths["/v1/search"]?.post?.description ?? "", held)
  })

  it("names every case in which a Search that names no backend is tried once more on another backend", () => {
    const cases = "a Search its site refuses, whose results page cannot be read or, fetched once more, is not taken as "
      + "an answer to the query, as one with too few results for a first page or with results about something else, "
      + "or whose results page the site's limits, as a refusal's Retry-After or the Engine's own interval between its "
      + "requests, hold past the time it has left, is tried once more on another backend"
    // While the first backend is held, a Search starts on the other, and goes back to the first on more than these.
    // Only Searches that start on the first and end while it is not held count toward the hold, and a first answer
    // too thin for the Searcher's checks counts as one it did not take.
    const held = "once, of the Searches that name none, start on the first and end while it is not held, the other has "
      + "answered two in a row with results, in time, the first having ended without an answer the Searcher takes "
      + "about the query, but for an end on a page the site's limits held past the time left that the site had not "
      + "refused first, or not having ended yet once its page read without a browser had been asked of its site, such "
      + "Searches start on the other for ten minutes, the first then asked beside it as the other is asked beside the "
      + "first otherwise, but for a query whose first results page either backend reads only in a browser, and one "
      + "that ends there without results, but for an error of the Engine's own, is tried once more on the first while "
      + "it has time left"
    const backend = describedAs(asSchema(component("SearchRequestEncoded")["properties"]), "backend")
    const search = spec.paths["/v1/search"]?.post?.description ?? ""
    for (const description of [backend, search]) {
      assert.include(description, cases)
      assert.include(description, held)
    }
  })

  it("asks every operation but the Engine's proof, its challenge and its stop for the Engine's key as a bearer token, and those for none", () => {
    assert.deepStrictEqual(spec.components.securitySchemes, {
      bearer: {
        type: "http",
        scheme: "bearer",
        description: `An Engine's key, sent as Authorization: Bearer <key>, which is ${engineKeyForm}`
      }
    })
    assert.deepStrictEqual(spec.security, [{ bearer: [] }])
    // And each operation, whose own requirement would otherwise override the document's.
    for (const [path, item] of Object.entries(spec.paths)) {
      for (const method of ["get", "post", "delete"] as const) {
        const asked = item[method]
        if (asked === undefined) continue
        const keyless = method === "post" &&
          ["/v1/engine/proof", "/v1/engine/challenge", "/v1/engine/stop"].includes(path)
        assert.deepStrictEqual(asked.security, keyless ? [] : [{ bearer: [] }], `${method} ${path}`)
        // The three name the scheme their refusals carry, which no other operation does.
        assert.strictEqual(
          (asked.description ?? "").includes(`names the scheme ${engineLocalScheme} in WWW-Authenticate`),
          keyless,
          `${method} ${path}`
        )
      }
    }
  })

  it("says of GET /v1/engine's browser that it is the one the Engine started first, which the release check compares with", () => {
    const answer = asSchema(
      asSchema(asSchema(operation("get", "/v1/engine").responses["200"])?.["content"])?.["application/json"]
    )?.["schema"]
    const data = asSchema(asSchema(asSchema(answer)?.["properties"])?.["data"])
    assert.strictEqual(
      describedAs(asSchema(data?.["properties"]), "browser"),
      "The browser the Engine started first, its headless one, which the release check compares with"
    )
  })

  it("gives the proof's and the stop's digests their whole encoding, each with its own label", () => {
    const answer = asSchema(
      asSchema(asSchema(operation("post", "/v1/engine/proof").responses["200"])?.["content"])?.["application/json"]
    )?.["schema"]
    const proof = asSchema(asSchema(asSchema(answer)?.["properties"])?.["data"])
    const proofDigest = describedAs(asSchema(proof?.["properties"]), "digest")
    const stopDigest = describedAs(asSchema(bodyOf("/v1/engine/stop")["properties"]), "digest")
    assert.strictEqual(
      proofDigest,
      `An HMAC-SHA-256 keyed with the UTF-8 of the key file's key, of the UTF-8 of ${engineProofLabel}, a 0 byte, the `
        + "challenge as the request gave it, a 0 byte, the Engine's process id in decimal digits, a 0 byte and the id "
        + "of its instance its record gives, in base64url with no padding"
    )
    assert.strictEqual(
      stopDigest,
      `An HMAC-SHA-256 keyed with the UTF-8 of the key file's key, of the UTF-8 of ${engineStopLabel}, a 0 byte, the `
        + "challenge, a 0 byte, the process id of the Engine to stop in decimal digits, a 0 byte and the id of its "
        + "instance its record gives, in base64url with no padding"
    )
  })

  it("answers a Batch's and a Crawl's submission with 202 and its events as a stream of server-sent events", () => {
    assert.hasAllKeys(operation("post", "/v1/batch").responses, ["202", "400", "401", "500", "503"])
    // A Crawl's webhook may lead where the Engine's Guard for webhooks refuses.
    assert.hasAllKeys(operation("post", "/v1/crawl").responses, ["202", "400", "401", "403", "500", "503"])
    assert.hasAnyKeys(operation("get", "/v1/jobs/{id}/events").responses["200"]?.content ?? {}, ["text/event-stream"])
  })

  it("answers on the job routes about a job of either kind, a Batch or a Crawl, its kind named", () => {
    /** The kinds the answer of `method` at `path` gives in `data`, each member's `kind`. */
    const kindsOf = (method: "get" | "delete", path: string) => {
      const answer = asSchema(
        asSchema(asSchema(operation(method, path).responses[200])?.["content"])?.[
          "application/json"
        ]
      )?.["schema"]
      const data = resolved(asSchema(asSchema(resolved(asSchema(answer) ?? {})["properties"])?.["data"]) ?? {})
      const members: unknown = data["anyOf"]
      // Each member's kind, the one value its schema gives, within its union of one.
      return (Array.isArray(members) ? members : []).map((member) =>
        JSON.stringify(asSchema(asSchema(resolved(asSchema(member) ?? {})["properties"])?.["kind"]) ?? {}).match(
          /"enum":(\[[^\]]*\])/
        )?.[1]
      )
    }
    for (
      const [method, path] of [["get", "/v1/jobs/{id}"], ["delete", "/v1/jobs/{id}"], [
        "get",
        "/v1/jobs/{id}/pages"
      ]] as const
    ) {
      assert.sameMembers(kindsOf(method, path), [`["batch"]`, `["crawl"]`], `${method} ${path}`)
    }
    // A stream's events are named by their types, a Crawl's among them, and a Crawl ends with jobEnded.
    const stream = JSON.stringify(operation("get", "/v1/jobs/{id}/events").responses[200] ?? {})
    for (const type of ["pageEnded", "batchEnded", "crawlPageEnded", "crawlWaiting", "crawlResumed", "jobEnded"]) {
      assert.include(stream, `"${type}"`, type)
    }
  })

  it("writes each schema as one component, though several operations end with the same error", () => {
    // A schema written twice under one name is given a second component, named with a number after it.
    assert.deepStrictEqual(Object.keys(spec.components.schemas).filter((name) => /_\d+$/.test(name)), [])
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
      const written = Schema.encodeSync(JobServerEvent)(
        toServerEvent({ type: "batchResumed", sequence }, { requestId: "r1" })
      )
      assert.deepStrictEqual("id" in written ? decode(written.id) : undefined, Option.some(sequence), String(sequence))
    }
  })

  it.prop(
    "takes back as Last-Event-ID every id it writes",
    [Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))],
    ([sequence]) => {
      const written = Schema.encodeSync(JobServerEvent)(
        toServerEvent({ type: "batchResumed", sequence }, { requestId: "r1" })
      )
      assert.deepStrictEqual("id" in written ? decode(written.id) : undefined, Option.some(sequence))
    }
  )

  it("says in the document how long a body may be", () => {
    for (const path of ["/v1/fetch", "/v1/search", "/v1/map", "/v1/batch", "/v1/crawl"]) {
      assert.include(operation("post", path).description ?? "", maxRequestBodyBytes.toLocaleString("en-US"), path)
    }
  })

  it("says in the document what a Crawl's submission refuses, which requests its rules judge before they go out, and what a restart does", () => {
    const description = operation("post", "/v1/crawl").description ?? ""
    for (
      const words of [
        "answer is the Crawl as it was queued",
        "read, followed and cancelled through the job routes",
        "refused with invalid_request",
        "refused with internal",
        "the target of each HTTP redirect, is judged by the rules and its origin's robots.txt before it is requested",
        "judged once it has loaded",
        "a page that redirects to an origin whose robots.txt cannot be read",
        "a redirect to no URL, as a Location that does not read as one, which fails its page with navigation_failed",
        "ROBOTS_TXT_UNREACHABLE",
        "fetched again from the start, so its Site may see that request twice"
      ]
    ) {
      assert.include(description, words)
    }
  })

  it("says in the document what ended a Map, that its limit can leave fewer URLs, and what its cost leaves out", () => {
    const answer = operation("post", "/v1/map").responses?.["200"]
    const answered = answer !== undefined && "content" in answer
      ? answer.content?.["application/json"]?.schema
      : undefined
    // The description of the answer's property at `path`, as the document writes the answer inline.
    const withProperties = Schema.decodeUnknownOption(
      Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) })
    )
    const described = Schema.decodeUnknownOption(Schema.Struct({ description: Schema.String }))
    const descriptionOf = (path: ReadonlyArray<string>) => {
      const found = path.reduce<unknown>(
        (within, name) => Option.getOrUndefined(withProperties(within))?.properties[name],
        answered
      )
      return Option.getOrUndefined(described(found))?.description ?? ""
    }
    assert.include(descriptionOf(["data", "ended"]), "so a Map that limit ended can give fewer URLs")
    assert.include(
      descriptionOf(["meta", "cost"]),
      "a page's Fetch that a redirect its rules refused ended among them; a read its time or its limit stopped is not"
    )
    const description = operation("post", "/v1/map").description ?? ""
    for (const words of ["data.ended says which", "forbidden_target", "ROBOTS_TXT_UNREACHABLE", "keeps nothing"]) {
      assert.include(description, words)
    }
  })

  it("says in the document how a stream of a job's events ends, of any kind, and how a client tells a cut", () => {
    const description = operation("get", "/v1/jobs/{id}/events").description ?? ""
    for (
      const words of [
        "a Batch's batchEnded",
        "jobEnded for a job of any other kind",
        "at it or past it",
        "with failed",
        "closes with neither its end nor failed was cut",
        "stops on batchEnded, jobEnded or failed"
      ]
    ) {
      assert.include(description, words)
    }
  })
})

describe("JobServerEvent", () => {
  const encode = Schema.encodeSync(JobServerEvent)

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

/**
 * Every property the document gives, by where it is, with its schema there:
 * each object schema's properties, in the components and inline in the
 * paths, followed through `anyOf`, `oneOf`, `allOf`, `items` and the like.
 * An extension of the document's, a key that starts with `x-`, is Effect's
 * own, as the schema of a stream's failure, and no field of the contract.
 */
const documentedProperties = (): ReadonlyArray<{ readonly at: string; readonly schema: Record<string, unknown> }> => {
  const found: Array<{ readonly at: string; readonly schema: Record<string, unknown> }> = []
  const walk = (node: unknown, at: string): void => {
    if (Array.isArray(node)) {
      node.forEach((each, index) => walk(each, `${at}[${index}]`))
      return
    }
    if (typeof node !== "object" || node === null) return
    for (const [key, value] of Object.entries(node)) {
      if (key === "properties" && typeof value === "object" && value !== null) {
        for (const [name, schema] of Object.entries(value)) {
          if (typeof schema === "object" && schema !== null) {
            found.push({ at: `${at}.${name}`, schema: Object.fromEntries(Object.entries(schema)) })
          } else if (typeof schema === "boolean") {
            // A boolean schema, which OpenAPI 3.1 allows, says nothing of its field.
            found.push({ at: `${at}.${name}`, schema: {} })
          }
          walk(schema, `${at}.${name}`)
        }
      } else if (!key.startsWith("x-")) walk(value, `${at}/${key}`)
    }
  }
  walk(spec.components.schemas, "components")
  walk(spec.paths, "paths")
  return found
}

/** Whether a property's schema, or what it refers to, describes it. */
const describes = (schema: Record<string, unknown>): boolean => {
  if (typeof schema["description"] === "string" && schema["description"] !== "") return true
  if (typeof schema["$ref"] === "string") return describes(resolved(schema))
  const members = schema["anyOf"] ?? schema["oneOf"]
  return Array.isArray(members) && members.length > 0 &&
    members.every((member) =>
      typeof member === "object" && member !== null && describes(Object.fromEntries(Object.entries(member)))
    )
}

/** `schema`, or the component its `$ref` names. */
const resolved = (schema: Record<string, unknown>): Record<string, unknown> => {
  const ref = schema["$ref"]
  if (typeof ref !== "string") return schema
  return asSchema(spec.components.schemas[ref.replace("#/components/schemas/", "")]) ?? {}
}

/** The values a member of a union of the document's takes as its `type`, by `const` or by `enum`. */
const documentedTypeOf = (member: unknown): ReadonlyArray<unknown> => {
  const type = asSchema(asSchema(asSchema(member)?.["properties"])?.["type"])
  if (type === undefined) return []
  if ("const" in type) return [type["const"]]
  const values: unknown = type["enum"]
  return Array.isArray(values) ? values : []
}

/** The member of a union in the document whose `type` property is `type`. */
const memberOfType = (union: Record<string, unknown> | undefined, type: string): Record<string, unknown> => {
  const members = union?.["anyOf"]
  assert.isTrue(Array.isArray(members))
  const member = (Array.isArray(members) ? members : []).map(asSchema).find((each) =>
    documentedTypeOf(each).includes(type)
  )
  assert.isDefined(member, `a member of type ${type}`)
  return member ?? {}
}

/** Whether a property's schema in the document takes `null`. */
const takesNull = (property: Record<string, unknown>): boolean => {
  const type = property["type"]
  const values: unknown = property["enum"]
  const members: unknown = property["anyOf"] ?? property["oneOf"]
  return type === "null" || (Array.isArray(type) && type.includes("null")) ||
    ("const" in property && property["const"] === null) || (Array.isArray(values) && values.includes(null)) ||
    (Array.isArray(members) && members.some((member) => takesNull(asSchema(member) ?? {})))
}

/**
 * Each property of `inDocument`, an object schema of the document, that
 * decoding with `schema` lets `input` leave out, whether or not `input`
 * gives it: whether the document gives it as required; the value a client
 * that sends the default the document gives it gets, and the value one that
 * leaves it out gets, each decoded with `schema` and encoded again; and
 * whether the document gives it as taking `null`. A property given by
 * reference has its component's default, or its own beside the reference,
 * and two that differ count as no default decoding gives. A property whose
 * absence decoding refuses, as one `input` needs, is given when the document
 * requires it and gives it a default, which it must not; and, as unsettled,
 * comparing nothing, when the document gives it as optional with a default,
 * which another case must then compare on the same object.
 */
const defaultsFor = (
  inDocument: Record<string, unknown>,
  schema: Schema.Codec<unknown, unknown>,
  input: Record<string, unknown>,
  at: string
): ReadonlyArray<
  {
    readonly at: string
    readonly inDocument: Record<string, unknown>
    readonly required: boolean
    readonly documented: unknown
    readonly decoded: unknown
    readonly nullable: boolean
    readonly unsettled?: true
  }
> => {
  const roundTrip = (given: Record<string, unknown>) =>
    // It refuses a field the schema does not take, as the contract's decoders do.
    Option.map(
      Schema.decodeUnknownOption(schema, { onExcessProperty: "error" })(given),
      (value) => asSchema(Schema.encodeSync(schema)(value)) ?? {}
    )
  const object = resolved(inDocument)
  const required = new Set(Array.isArray(object["required"]) ? object["required"] : [])
  return Object.entries(asSchema(object["properties"]) ?? {}).flatMap(([name, node]) => {
    const { [name]: _given, ...without } = input
    const left = roundTrip(without)
    const property = asSchema(node) ?? {}
    // A default beside a reference is the property's own; one that differs from its component's is no default
    // decoding could give.
    const own = property["default"]
    const referred = resolved(property)["default"]
    const byDefault = own !== undefined && referred !== undefined && !isDeepStrictEqual(own, referred)
      ? { conflicting: [own, referred] }
      : own ?? referred
    if (Option.isNone(left)) {
      // A field the document requires has no default there either. One the document gives as optional, with a
      // default, whose absence decoding refuses here may be refused for another field's sake, as a scroll's distance
      // when the other is left out too: another case must then leave it out and compare its default.
      if (byDefault !== undefined && !required.has(name)) {
        return [{
          at: `${at}.${name}`,
          inDocument: object,
          required: false,
          documented: undefined,
          decoded: undefined,
          nullable: false,
          unsettled: true
        }]
      }
      return byDefault === undefined ? [] : [{
        at: `${at}.${name}`,
        inDocument: object,
        // Reported by the comparison of defaults, under its marker, not as a field decoding lets a request leave out.
        required: false,
        documented: { onARequiredField: byDefault },
        decoded: undefined,
        nullable: takesNull(property)
      }]
    }
    return [{
      at: `${at}.${name}`,
      inDocument: object,
      required: required.has(name),
      // A default the document gives that decoding refuses differs from anything decoding gives.
      documented: byDefault === undefined ? undefined : Option.match(roundTrip({ ...without, [name]: byDefault }), {
        onNone: () => ({ refused: byDefault }),
        onSome: (value) => value[name]
      }),
      decoded: left.value[name],
      nullable: takesNull(property)
    }]
  })
}

/**
 * The names of the fields `schema` decodes `input` with: a struct's, or, for
 * a union, those of its member whose `type` is `input`'s.
 */
const fieldNamesOf = (schema: unknown, input: Record<string, unknown>): ReadonlyArray<string> => {
  const fields = asSchema(Reflect.get(Object(schema), "fields"))
  if (fields !== undefined) return Object.keys(fields)
  const member = membersOf(schema).find((each) => typeLiteralOf(each) === input["type"])
  return member === undefined ? [] : fieldNamesOf(member, input)
}

/** The members of a union schema of the decoder's, or none for any other schema. */
const membersOf = (schema: unknown): ReadonlyArray<unknown> => {
  const members: unknown = Reflect.get(Object(schema), "members")
  return Array.isArray(members) ? members : []
}

/** The literal of a struct's `type` field, as `click` for a click action, or none. */
const typeLiteralOf = (member: unknown): unknown =>
  Reflect.get(Object(asSchema(Reflect.get(Object(member), "fields"))?.["type"]), "literal")

/** Every value the members of a union of the document's take as their `type`, each member's every one. */
const documentedTypes = (union: Record<string, unknown>): ReadonlyArray<unknown> => {
  const members = union["anyOf"]
  return (Array.isArray(members) ? members : []).flatMap((member) => {
    const types = documentedTypeOf(member)
    // A member of no `type` would take what none of the decoder's does.
    assert.isNotEmpty(types, JSON.stringify(member))
    return types
  })
}

/** The JSON type of each member of a union of the document's, as `string` and `null` for a URL or none. */
const memberKinds = (union: Record<string, unknown>): ReadonlyArray<unknown> => {
  const members = union["anyOf"]
  return (Array.isArray(members) ? members : []).map((member) => asSchema(member)?.["type"])
}

/**
 * A validator of JSON Schema 2020-12, which OpenAPI 3.1 uses, as a client's
 * reads the document, with the document's components as the schema
 * `document`. It is strict, but for two checks: an unknown keyword, since
 * `components` and its `securitySchemes` are no JSON Schema keyword; and a
 * tuple of `prefixItems` followed by `items`, which is how Effect writes a
 * non-empty array, and which JSON Schema allows.
 */
const documentValidator = () => {
  const validator = new Ajv2020({ strict: true, strictSchema: false, strictTuples: false })
  validator.addSchema({ components: spec.components }, "document")
  return validator
}

/** The schema of the JSON body `path`'s POST takes, as the document gives it. */
const bodyOf = (path: string) =>
  asSchema(
    asSchema(asSchema(asSchema(operation("post", path).requestBody)?.["content"])?.["application/json"])?.["schema"]
  ) ?? {}

/** The description the document gives the property `name` of `properties`, or none. */
const describedAs = (properties: Record<string, unknown> | undefined, name: string): string => {
  const description = asSchema(properties?.[name])?.["description"]
  return typeof description === "string" ? description : ""
}

/** The component `name` of the document, which must be there. */
const component = (name: string): Record<string, unknown> => {
  const found = asSchema(spec.components.schemas[name])
  assert.isDefined(found, name)
  return found ?? {}
}

const fetchProperty = (name: string): Record<string, unknown> =>
  asSchema(asSchema(component("FetchRequestEncoded")["properties"])?.[name]) ?? {}

/** An action of `type` as the document gives it. */
const action = (type: string) => memberOfType(asSchema(fetchProperty("actions")["items"]), type)

/**
 * Every object schema a request's body can hold, at any depth: the
 * requests' components, followed through their properties, unions, items
 * and references, each once. Each request's own are among them, so one
 * whose object differs from another's, as by a field it requires, is too.
 */
const requestObjects = (): ReadonlyArray<Record<string, unknown>> => {
  const found = new Map<string, Record<string, unknown>>()
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk)
    const schema = asSchema(node)
    if (schema === undefined) return
    const target = resolved(schema)
    if (target !== schema) return walk(target)
    const properties = asSchema(schema["properties"])
    const key = JSON.stringify(schema)
    if (found.has(key)) return
    if (properties !== undefined) found.set(key, schema)
    Object.values(schema).forEach(walk)
  }
  for (const name of ["FetchRequestEncoded", "FetchUrlsRequestEncoded", "BatchRequestEncoded", "CrawlRequestEncoded"]) {
    walk(component(name))
  }
  return [...found.values()]
}

describe("RestApi's document, field by field", () => {
  it("describes every property it gives, so that a client reads what each field is", () => {
    const undescribed = documentedProperties().filter(({ schema }) => !describes(schema)).map(({ at }) => at)
    assert.deepStrictEqual(undescribed, [])
  })

  it("gives a country code's pattern, which Effect writes only for a regular expression with the u flag", () => {
    assert.strictEqual(fetchProperty("country")["pattern"], "^[A-Z]{2}$")
  })

  it("gives each field a request may leave out the default its decoding gives, and none to a field without one", () => {
    const url = "https://example.com/"
    // Each object schema a case compares, whether or not it has a field decoding lets a request leave out.
    const covered = new Set<string>()
    const compare = (...args: Parameters<typeof defaultsFor>) => {
      const [inDocument, schema, input, at] = args
      covered.add(JSON.stringify(resolved(inDocument)))
      // The document gives each field the decoder takes, and none it does not.
      const names = Object.keys(asSchema(resolved(inDocument)["properties"]) ?? {})
      const decoderNames = fieldNamesOf(schema, input)
      assert.isNotEmpty(decoderNames, at)
      assert.sameMembers(names, [...decoderNames], at)
      return defaultsFor(...args)
    }
    const cases = [
      ...compare(component("FetchRequestEncoded"), FetchRequest, { url }, "FetchRequest"),
      ...compare(component("FetchUrlsRequestEncoded"), FetchUrlsRequest, { urls: [url] }, "FetchUrls"),
      ...compare(component("BatchRequestEncoded"), BatchRequest, { urls: [url] }, "BatchRequest"),
      ...compare(component("CrawlRequestEncoded"), CrawlRequest, { url }, "CrawlRequest"),
      ...compare(
        asSchema(asSchema(component("CrawlRequestEncoded")["properties"])?.["webhook"]) ?? {},
        CrawlWebhook,
        { url, secret: `whsec_${Buffer.alloc(32).toString("base64")}` },
        "webhook"
      ),
      ...compare(component("RetryRulesEncoded"), RetryRules, {}, "RetryRules"),
      ...compare(fetchProperty("screenshot"), ScreenshotRequest, {}, "screenshot"),
      ...compare(
        memberOfType(fetchProperty("waitFor"), "selector"),
        WaitCondition,
        { type: "selector", selector: "#a" },
        "waitFor"
      ),
      ...compare(fetchProperty("persona"), PersonaRequest, {}, "persona"),
      ...compare(memberOfType(fetchProperty("waitFor"), "text"), WaitCondition, { type: "text", text: "a" }, "waitFor"),
      ...compare(
        memberOfType(fetchProperty("waitFor"), "networkQuiet"),
        WaitCondition,
        { type: "networkQuiet" },
        "waitFor"
      ),
      ...compare(memberOfType(fetchProperty("waitFor"), "time"), WaitCondition, { type: "time", ms: 1 }, "waitFor"),
      ...compare(action("wait"), Action, { type: "wait", for: { type: "networkQuiet" } }, "actions[]"),
      ...compare(action("script"), Action, { type: "script", code: "return 1" }, "actions[]"),
      ...compare(action("click"), Action, { type: "click", selector: "#a" }, "actions[]"),
      ...compare(action("type"), Action, { type: "type", selector: "#a", text: "a" }, "actions[]"),
      // A scroll needs one of its distances, so each is left out in turn.
      ...compare(action("scroll"), Action, { type: "scroll", y: 600 }, "actions[]"),
      ...compare(action("scroll"), Action, { type: "scroll", x: 600 }, "actions[]")
    ]
    // Every object a request can hold has a case here, so that a default added to one at any depth, in any of the
    // requests, is compared.
    assert.deepStrictEqual(requestObjects().filter((schema) => !covered.has(JSON.stringify(schema))), [])
    // A default one case could not compare, another case compares, on the same object and field.
    const fieldOf = (each: (typeof cases)[number]) => `${JSON.stringify(each.inDocument)} ${each.at}`
    const settled = new Set(cases.filter((each) => each.unsettled !== true).map(fieldOf))
    assert.deepStrictEqual(
      cases.filter((each) => each.unsettled === true && !settled.has(fieldOf(each))).map(({ at }) => at),
      []
    )
    // A field decoding lets a request leave out is optional in the document too.
    assert.deepStrictEqual(cases.filter((each) => each.required).map(({ at }) => at), [])
    const differing = cases.filter((each) => !isDeepStrictEqual(each.documented, each.decoded))
    assert.deepStrictEqual(
      differing.map((each) => ({ at: each.at, decoded: each.decoded, inDocument: each.documented })),
      []
    )
    // A defaulted field is optional, not nullable: a body is JSON, and the decoders refuse null there.
    assert.deepStrictEqual(cases.filter((each) => each.decoded !== undefined && each.nullable).map(({ at }) => at), [])
    // The defaults this compares, so that a case that compares nothing fails.
    assert.includeMembers(cases.filter(({ decoded }) => decoded !== undefined).map(({ at }) => at), [
      "FetchRequest.mode",
      "FetchUrls.formats",
      "FetchRequest.retryRules",
      "BatchRequest.retryRules",
      "CrawlRequest.limit",
      "CrawlRequest.scope",
      "CrawlRequest.ignoreRobotsTxt",
      "CrawlRequest.retryRules",
      "RetryRules.maxAttempts",
      "RetryRules.timeout",
      "screenshot.area",
      "waitFor.visible",
      "actions[].x",
      "actions[].y"
    ])
  })

  it("gives timeoutMs in each request of a Fetch this entry: its bounds, default and description", () => {
    // Written out, not read from the contract, so that a change to the schema the requests share shows here.
    const fetchTimeout = {
      type: "integer",
      minimum: 1_000,
      maximum: 290_000,
      description:
        "How long the Fetch of a page may take, in milliseconds, counted from the start of its live load; reading and writing the cache come on top. In a Fetch of several URLs or a Batch, it is each page's own. At most 290 seconds, under the five minutes that an HTTP client, as Node's, may wait for an answer's headers, so that an answer made at the deadline still arrives",
      default: 60_000
    }
    for (
      const name of ["FetchRequestEncoded", "FetchUrlsRequestEncoded", "BatchRequestEncoded", "CrawlRequestEncoded"]
    ) {
      assert.deepStrictEqual(asSchema(component(name)["properties"])?.["timeoutMs"], fetchTimeout, name)
    }
  })

  it("gives each operation's body, its wait conditions, actions, frames and referer the variants its decoder has", () => {
    // Each operation's body is its own requests', and no other's.
    const fetchBody: unknown = bodyOf("/v1/fetch")["anyOf"]
    assert.sameMembers(
      (Array.isArray(fetchBody) ? fetchBody : []).map((each) => asSchema(each)?.["$ref"]),
      ["#/components/schemas/FetchRequestEncoded", "#/components/schemas/FetchUrlsRequestEncoded"]
    )
    assert.strictEqual(bodyOf("/v1/batch")["$ref"], "#/components/schemas/BatchRequestEncoded")
    assert.strictEqual(bodyOf("/v1/crawl")["$ref"], "#/components/schemas/CrawlRequestEncoded")
    const waits = WaitCondition.members.map((member) => member.fields.type.literal)
    const actions = Action.members.map((member) => member.fields.type.literal)
    // A frame is a selector or a list of them, and a referer a URL or none, as the decoder takes each.
    const url = "https://example.com/"
    for (const frame of ["#frame", ["#outer", "#inner"]]) {
      assert.isTrue(Option.isSome(Schema.decodeUnknownOption(Action)({ type: "click", selector: "#a", frame })))
    }
    for (const referer of [url, null]) {
      assert.isTrue(Option.isSome(Schema.decodeUnknownOption(FetchRequest)({ url, referer })))
    }
    for (
      const name of ["FetchRequestEncoded", "FetchUrlsRequestEncoded", "BatchRequestEncoded", "CrawlRequestEncoded"]
    ) {
      const properties = asSchema(component(name)["properties"]) ?? {}
      const actionsOf = asSchema(asSchema(properties["actions"])?.["items"]) ?? {}
      const waitAction = memberOfType(actionsOf, "wait")
      for (
        const [at, union, decoded] of [
          ["waitFor", asSchema(properties["waitFor"]) ?? {}, waits],
          ["actions[]", actionsOf, actions],
          ["actions[].for", asSchema(asSchema(waitAction["properties"])?.["for"]) ?? {}, waits]
        ] as const
      ) {
        assert.sameMembers([...documentedTypes(union)], [...decoded], `${name} ${at}`)
      }
      assert.sameMembers([...memberKinds(asSchema(properties["referer"]) ?? {})], ["string", "null"], `${name} referer`)
      for (
        const type of Action.members.filter((member) => "frame" in member.fields).map((member) =>
          member.fields.type.literal
        )
      ) {
        const frame = asSchema(asSchema(memberOfType(actionsOf, type)["properties"])?.["frame"]) ?? {}
        assert.sameMembers([...memberKinds(frame)], ["string", "array"], `${name} ${type}.frame`)
      }
    }
  })

  it("takes in the document each request the decoders take, and refuses what they refuse, by JSON Schema", () => {
    // OpenAPI 3.1's schemas are JSON Schema 2020-12, read here as a client's validator reads them.
    const validator = documentValidator()
    const validatorOf = (name: string) => validator.compile({ $ref: `document#/components/schemas/${name}` })
    const url = "https://example.com/"
    const actions = [
      { type: "click", selector: "#a" },
      { type: "click", selector: "#a", frame: "#frame" },
      { type: "type", selector: "#a", text: "rivers", frame: ["#outer", "#inner"] },
      { type: "scroll", y: 600 },
      { type: "scroll", x: -40, selector: "#a", frame: "#frame" },
      { type: "wait", for: { type: "networkQuiet" } },
      { type: "script", code: "return document.title" }
    ]
    const waits = [
      { type: "selector", selector: "#a" },
      { type: "selector", selector: "#a", visible: true },
      { type: "text", text: "rivers" },
      { type: "networkQuiet" },
      { type: "time", ms: 500 }
    ]
    const options: ReadonlyArray<Record<string, unknown>> = [
      {},
      { formats: ["markdown", "html", "rawHtml", "text", "links", "metadata"] },
      ...["auto", "http", "headless", "headed"].map((mode) => ({ mode })),
      { httpInAuto: true, fullPage: true, humanize: false, blockedPage: true },
      { country: "US" },
      { persona: {} },
      { persona: { os: "linux" } },
      { referer: url },
      { referer: null },
      { timeoutMs: 1_000 },
      { maxAgeMs: 0 },
      { retryRules: {} },
      { retryRules: { maxAttempts: 2, waitMs: 0, blocked: ["wait", "new-exit"], empty: ["escalate"] } },
      ...waits.map((waitFor) => ({ waitFor })),
      { actions },
      ...waits.map((condition) => ({ actions: [{ type: "wait", for: condition }] }))
    ]
    // What the decoders refuse: each defaulted field as null, a variant of no known type or without a field it needs,
    // a field no schema takes and one of the wrong type, and a Format or a retry action given twice; and, after this
    // list, a request with no URL.
    const refused: ReadonlyArray<Record<string, unknown>> = [
      ...["formats", "mode", "httpInAuto", "fullPage", "timeoutMs", "humanize", "retryRules", "blockedPage"].map((
        name
      ) => ({ [name]: null })),
      ...Object.keys(RetryRules.fields).map((name) => ({ retryRules: { [name]: null } })),
      { waitFor: { type: "selector", selector: "#a", visible: null } },
      { actions: [{ type: "scroll", x: null, y: 600 }] },
      { actions: [{ type: "scroll", x: 600, y: null }] },
      // Each variant without a field it needs.
      { actions: [{ type: "click" }] },
      { actions: [{ type: "type", selector: "#a" }] },
      { actions: [{ type: "type", text: "rivers" }] },
      { actions: [{ type: "script" }] },
      { actions: [{ type: "wait" }] },
      { waitFor: { type: "selector" } },
      { waitFor: { type: "text" } },
      { waitFor: { type: "time" } },
      { waitFor: { type: "other" } },
      { actions: [{ type: "other" }] },
      { actions: [{ type: "wait", for: { type: "other" } }] },
      { waitFor: { type: "networkQuiet", extra: 1 } },
      { unknown: 1 },
      { referer: 5 },
      // Each Format and each retry action once, which the document holds as uniqueItems.
      { formats: ["markdown", "markdown"] },
      { retryRules: { blocked: ["wait", "wait"] } }
    ]
    // A Screenshot, which a Fetch of one URL or several takes, and a Batch refuses.
    const screenshots = {
      taken: [{ screenshot: {} }, { screenshot: { area: "page" } }],
      refused: [{ screenshot: { area: null } }]
    }
    const requests = [
      {
        name: "FetchRequestEncoded",
        schema: FetchRequest,
        given: (option: object) => ({ url, ...option }),
        taken: screenshots.taken,
        refusedToo: screenshots.refused
      },
      {
        name: "FetchUrlsRequestEncoded",
        schema: FetchUrlsRequest,
        given: (option: object) => ({ urls: [url], ...option }),
        taken: screenshots.taken,
        refusedToo: screenshots.refused
      },
      {
        name: "BatchRequestEncoded",
        schema: BatchRequest,
        given: (option: object) => ({ urls: [url], ...option }),
        taken: [],
        refusedToo: screenshots.taken
      },
      {
        name: "CrawlRequestEncoded",
        schema: CrawlRequest,
        given: (option: object) => ({ url, ...option }),
        // Its discovery's rules and its limit, at their bounds, which the document holds as the decoder does.
        taken: [
          { limit: 1 },
          { limit: 10_000 },
          { maxDepth: 0 },
          { scope: "path", ignoreRobotsTxt: true },
          { include: ["/docs/*"], exclude: Array.from({ length: 50 }, (_, index) => `/old/${index}`) },
          { include: [`/${"a".repeat(499)}`] }
        ],
        refusedToo: [
          ...screenshots.taken,
          { limit: 0 },
          { limit: 10_001 },
          { limit: 1.5 },
          { limit: null },
          { maxDepth: -1 },
          { scope: "page" },
          { include: Array.from({ length: 51 }, (_, index) => `/new/${index}`) },
          { exclude: [`/${"a".repeat(500)}`] }
        ]
      }
    ] as const
    for (const { given, name, refusedToo, schema, taken } of requests) {
      const validate = validatorOf(name)
      const decodes = (request: unknown) =>
        Option.isSome(Schema.decodeUnknownOption(schema, { onExcessProperty: "error" })(request))
      for (const option of [...options, ...taken]) {
        const request = given(option)
        assert.isTrue(decodes(request), `${name} decodes ${JSON.stringify(option)}`)
        assert.isTrue(
          validate(request),
          `${name} takes ${JSON.stringify(option)}: ${JSON.stringify(validate.errors)}`
        )
      }
      for (const option of [...refused, ...refusedToo]) {
        const request = given(option)
        assert.isFalse(decodes(request), `${name} refuses ${JSON.stringify(option)}`)
        assert.isFalse(validate(request), `${name}'s document refuses ${JSON.stringify(option)}`)
      }
      // A request with no URL, which every request needs.
      assert.isFalse(decodes({}), `${name} refuses {}`)
      assert.isFalse(validate({}), `${name}'s document refuses {}`)
    }
  })

  it("states in words each refusal its JSON Schema cannot hold, which the document still takes", () => {
    const validator = documentValidator()
    const url = "https://example.com/"
    // A URL the decoder refuses whose refusal the generator cannot write, each with the words that state its rule,
    // written here apart from the contract's own text of it.
    const badUrls = [
      ["ftp://example.com/", "http or https"],
      ["/relative", "absolute"],
      [` ${url}`, "no surrounding whitespace"],
      ["https://user:secret@example.com/", "no user name or password"]
    ] as const
    const requests = [
      { name: "FetchRequestEncoded", schema: FetchRequest, given: (option: object) => ({ url, ...option }) },
      {
        name: "FetchUrlsRequestEncoded",
        schema: FetchUrlsRequest,
        given: (option: object) => ({ urls: [url], ...option })
      },
      { name: "BatchRequestEncoded", schema: BatchRequest, given: (option: object) => ({ urls: [url], ...option }) }
    ] as const
    // Each is a check of the decoder's the generator cannot write into the document: the decoder refuses the
    // request, the document's schema takes it, and the field's description, in that request's own document, says
    // so. Should the document come to hold one, this fails, and it moves to the check by JSON Schema.
    for (const { given, name, schema } of requests) {
      const validate = validator.compile({ $ref: `document#/components/schemas/${name}` })
      const properties = asSchema(component(name)["properties"])
      const scroll = asSchema(
        memberOfType(asSchema(asSchema(properties?.["actions"])?.["items"]), "scroll")["properties"]
      )
      const urlField = name === "FetchRequestEncoded" ? "url" : "urls"
      const cases: ReadonlyArray<readonly [Record<string, unknown>, string, string]> = [
        ...badUrls.map(([bad, words]) =>
          [
            urlField === "url" ? { url: bad } : { urls: [bad] },
            describedAs(properties, urlField),
            words
          ] as const
        ),
        ...badUrls.map(([bad, words]) => [given({ referer: bad }), describedAs(properties, "referer"), words] as const),
        [given({ actions: [{ type: "scroll" }] }), describedAs(scroll, "y"), "a scroll needs x or y other than 0"],
        [
          given({ actions: [{ type: "scroll", x: 0, y: 0 }] }),
          describedAs(scroll, "x"),
          "a scroll needs x or y other than 0"
        ],
        [
          given({ actions: [{ type: "scroll", y: 600, frame: "#frame" }] }),
          describedAs(scroll, "selector"),
          "a scroll with a frame needs it"
        ]
      ]
      for (const [request, description, words] of cases) {
        const label = `${name} ${JSON.stringify(request)}`
        assert.isTrue(Option.isNone(Schema.decodeUnknownOption(schema)(request)), `decoder refuses ${label}`)
        assert.isTrue(validate(request), `document takes ${label}`)
        assert.include(description, words, label)
      }
    }
  })

  it("gives as each default a value its own schema in the document takes", () => {
    const validator = documentValidator()
    // Every property the document gives with a default: its own, and for a reference its component's, each
    // validated against the property's whole schema, its references resolved in the document.
    const defaulted = documentedProperties().flatMap(({ at, schema }) => {
      const referred = resolved(schema)
      const defaults = [
        "default" in schema ? [schema["default"]] : [],
        referred !== schema && "default" in referred ? [referred["default"]] : []
      ].flat()
      return defaults.map((value) => ({ at, schema, value }))
    })
    const refused = defaulted.flatMap(({ at, schema, value }) => {
      const referred =
        asSchema(JSON.parse(JSON.stringify(schema).replaceAll("\"#/components/", "\"document#/components/"))) ?? {}
      return validator.compile(referred)(value) ? [] : [at]
    })
    assert.deepStrictEqual(refused, [])
    // The defaults it reads, so that a walk that finds nothing fails.
    assert.includeMembers(defaulted.map(({ at }) => at), [
      "components/FetchRequestEncoded.mode",
      "components/FetchRequestEncoded.retryRules",
      "components/RetryRulesEncoded.maxAttempts",
      "components/FetchRequestEncoded.screenshot.area"
    ])
  })

  it("says beside a Batch's cursor, as a parameter and as a part's next, that a client holds it to no pattern", () => {
    const pages = operation("get", "/v1/jobs/{id}/pages")
    const cursor = (pages.parameters ?? []).find((each) => each.name === "cursor")
    const answer = asSchema(asSchema(asSchema(pages.responses[200])?.["content"])?.["application/json"])?.["schema"]
    const data = resolved(asSchema(asSchema(resolved(asSchema(answer) ?? {})["properties"])?.["data"]) ?? {})
    // A union of the kinds of job's parts, a Batch's and a Crawl's, each with its own next.
    const members: unknown = data["anyOf"]
    const parts = (Array.isArray(members) ? members : []).map((member) => resolved(asSchema(member) ?? {}))
    assert.lengthOf(parts, 2)
    const described: ReadonlyArray<readonly [string, string]> = [
      ["cursor", `${cursor?.description ?? ""} ${describedAs({ schema: cursor?.schema }, "schema")}`],
      ...parts.map((part, index) =>
        [`next of part ${index}`, describedAs(asSchema(part["properties"]), "next")] as const
      )
    ]
    for (const [at, description] of described) {
      assert.include(description, "opaque text", at)
      assert.include(description, "holds it to no pattern", at)
    }
  })

  it("serves a Search's corrected spelling as an optional text of its data, absent unless set", () => {
    const search = operation("post", "/v1/search")
    const answer = asSchema(asSchema(asSchema(search.responses[200])?.["content"])?.["application/json"])?.["schema"]
    const data = resolved(asSchema(asSchema(resolved(asSchema(answer) ?? {})["properties"])?.["data"]) ?? {})
    const properties = asSchema(data["properties"])
    assert.strictEqual(
      describedAs(properties, "correctedQuery"),
      "The corrected spelling of the query that the results are for, taken from the search engine's first results page; absent when the results are for the query as asked"
    )
    assert.strictEqual(asSchema(properties?.["correctedQuery"])?.["type"], "string")
    const required: unknown = data["required"]
    assert.isTrue(Array.isArray(required) && required.includes("results") && !required.includes("correctedQuery"))
  })

  it("says in each request's persona.os what a Session presents without one, and that a system named is never swapped", () => {
    for (
      const name of ["FetchRequestEncoded", "FetchUrlsRequestEncoded", "BatchRequestEncoded", "CrawlRequestEncoded"]
    ) {
      const persona = resolved(asSchema(asSchema(component(name)["properties"])?.["persona"]) ?? {})
      assert.strictEqual(
        describedAs(asSchema(persona["properties"]), "os"),
        "The operating system the Session presents: windows, macos or linux. " + sentenceOnTheDefault,
        name
      )
    }
  })

  it("describes each parameter of every operation", () => {
    const methods = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const
    const undescribed = Object.entries(spec.paths).flatMap(([path, item]) =>
      methods.flatMap((method) =>
        (item[method]?.parameters ?? []).flatMap((parameter) =>
          describes(asSchema(parameter) ?? {}) || describes(asSchema(parameter.schema) ?? {})
            ? []
            : [`${method} ${path} ${parameter.name}`]
        )
      )
    )
    assert.deepStrictEqual(undescribed, [])
    // The job routes' parameters are among them: the events route's two and the pages route's two.
    assert.sameMembers(
      (operation("get", "/v1/jobs/{id}/events").parameters ?? []).map((parameter) => parameter.name),
      ["id", "last-event-id"]
    )
    assert.sameMembers(
      (operation("get", "/v1/jobs/{id}/pages").parameters ?? []).map((parameter) => parameter.name),
      ["id", "cursor"]
    )
  })
})
