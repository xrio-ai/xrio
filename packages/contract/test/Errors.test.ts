// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import {
  ActionFailed,
  Blocked,
  cutScriptError,
  ErrorBody,
  errorInfo,
  ErrorType,
  FailureMeta,
  ForbiddenTarget,
  fromErrorBody,
  Internal,
  maxScriptErrorLength,
  Timeout,
  toErrorBody,
  toErrorReport,
  XrioError
} from "../src/index.ts"

/** How a Fetch that ended with an error ran, as an error's meta holds it. */
const meta = Schema.decodeUnknownSync(FailureMeta)({
  mode: "headed",
  session: { id: "s4", os: "windows", exitCountry: "US" },
  attempts: 4,
  timingsMs: { total: 21_000 },
  cost: { bytes: 1_200_000, browserMs: 19_500, price: 0.0084 }
})

describe("toErrorBody", () => {
  it("moves extra fields into details", () => {
    const body = toErrorBody(
      new Blocked({ message: "Blocked by the site", verdict: "challenge", status: 403, attempts: 4 }),
      "r1"
    )
    assert.deepStrictEqual(body, {
      error: {
        type: "blocked",
        message: "Blocked by the site",
        retryable: true,
        requestId: "r1",
        details: { verdict: "challenge", status: 403, attempts: 4 }
      }
    })
  })

  it("omits empty details and a missing request id", () => {
    const body = toErrorBody(new Internal({ message: "Unexpected" }))
    assert.deepStrictEqual(body, { error: { type: "internal", message: "Unexpected", retryable: false } })
  })

  it("reports the timeout", () => {
    const body = toErrorBody(new Timeout({ message: "Too slow", timeoutMs: 5_000 }))
    assert.strictEqual(body.error.type, "timeout")
    assert.deepStrictEqual(body.error.details, { timeoutMs: 5_000 })
  })

  it("reports which action failed, and that the same request is unlikely to succeed again", () => {
    const body = toErrorBody(
      new ActionFailed({ message: "actions[1], a click on #buy: No element matches #buy", index: 1 })
    )
    assert.deepStrictEqual(body.error, {
      type: "action_failed",
      message: "actions[1], a click on #buy: No element matches #buy",
      retryable: false,
      details: { index: 1 }
    })
  })

  it("reports what a script threw in details, apart from the message", () => {
    const body = toErrorBody(
      new ActionFailed({
        message: "actions[0], the script: it threw, or its promise rejected; scriptError says how",
        index: 0,
        scriptError: "RangeError: later\n    at <anonymous>:1:7"
      })
    )
    assert.deepStrictEqual(body.error.details, { index: 0, scriptError: "RangeError: later\n    at <anonymous>:1:7" })
  })

  it("puts how the Fetch ran beside the error, never in its details", () => {
    const body = toErrorBody(
      new Blocked({ message: "Blocked by the site", verdict: "challenge", status: 403, attempts: 4, meta }),
      "r1"
    )
    assert.deepStrictEqual(body, {
      error: {
        type: "blocked",
        message: "Blocked by the site",
        retryable: true,
        requestId: "r1",
        details: { verdict: "challenge", status: 403, attempts: 4 }
      },
      meta
    })
    assert.deepStrictEqual(toErrorBody(new Internal({ message: "Unexpected", meta })), {
      error: { type: "internal", message: "Unexpected", retryable: false },
      meta
    })
    assert.deepStrictEqual(toErrorReport(new Timeout({ message: "Too slow", timeoutMs: 5_000, meta })), {
      type: "timeout",
      message: "Too slow",
      retryable: true,
      details: { timeoutMs: 5_000 }
    })
  })

  it("reads an error body with and without its meta", () => {
    const decode = Schema.decodeUnknownExit(ErrorBody)
    const error = { type: "navigation_failed", message: "m", retryable: true, details: { reason: "ERR_TIMED_OUT" } }
    assert.isTrue(Exit.isSuccess(decode({ error })))
    assert.deepStrictEqual<unknown>(Schema.decodeUnknownSync(ErrorBody)({ error, meta }), { error, meta })
    const { session: _session, ...sessionless } = meta
    assert.isTrue(Exit.isSuccess(decode({ error, meta: sessionless })))
    assert.isTrue(Exit.isFailure(decode({ error, meta: { ...meta, session: { id: "s4" } } })))
    assert.isTrue(Exit.isFailure(decode({ error, meta: { ...meta, cost: { bytes: 0 } } })))
    // A meta means at least one attempt began.
    assert.isTrue(Exit.isFailure(decode({ error, meta: { ...meta, attempts: 0 } })))
  })

  it("refuses a meta beside an error a Fetch ends with only before any attempt began", () => {
    const decode = Schema.decodeUnknownExit(ErrorBody)
    const withMeta = (type: ErrorType) => decode({ error: { type, message: "m", retryable: false }, meta })
    const types = ErrorType.literals.filter((type) => Exit.isSuccess(withMeta(type)))
    assert.sameMembers(types, [
      "invalid_request",
      "blocked",
      "navigation_failed",
      "timeout",
      "action_failed",
      "internal"
    ])
    assert.isTrue(Exit.isSuccess(decode({ error: { type: "forbidden_target", message: "m", retryable: false } })))
  })

  it("reports only the fields the schemas declare, of the error and of its meta", () => {
    const internal = new Internal({ message: "Unexpected", meta: { ...meta } })
    Object.assign(internal.meta ?? {}, { status: 403, cached: false })
    assert.deepStrictEqual(toErrorBody(internal).meta, meta)
    const refused = new ForbiddenTarget({ message: "The Guard refuses http://10.0.0.1/", url: "http://10.0.0.1/" })
    Object.assign(refused, { meta })
    assert.notProperty(toErrorBody(refused), "meta")
  })

  it("gives no meta to an error only a request refused before any attempt ends with", () => {
    const refused = Schema.decodeUnknownSync(ForbiddenTarget)({
      _tag: "ForbiddenTarget",
      message: "The Guard refuses http://10.0.0.1/",
      url: "http://10.0.0.1/",
      meta
    })
    assert.notProperty(toErrorBody(refused), "meta")
  })

  it("maps every error to a distinct wire type, covering every ErrorType", () => {
    const types = Object.values(errorInfo).map((info) => info.type)
    assert.strictEqual(new Set(types).size, types.length)
    assert.sameMembers(types, [...ErrorType.literals])
  })

  it("gives each error its wire type, HTTP status and retryability, and has no error for output a language model makes", () => {
    assert.deepStrictEqual(errorInfo, {
      InvalidRequest: { type: "invalid_request", status: 400, retryable: false },
      Unauthorized: { type: "unauthorized", status: 401, retryable: false },
      ForbiddenTarget: { type: "forbidden_target", status: 403, retryable: false },
      NotFound: { type: "not_found", status: 404, retryable: false },
      RateLimited: { type: "rate_limited", status: 429, retryable: true },
      Blocked: { type: "blocked", status: 502, retryable: true },
      NavigationFailed: { type: "navigation_failed", status: 502, retryable: true },
      Timeout: { type: "timeout", status: 504, retryable: true },
      ActionFailed: { type: "action_failed", status: 422, retryable: false },
      Internal: { type: "internal", status: 500, retryable: false },
      EngineOutdated: { type: "engine_outdated", status: 503, retryable: false }
    })
    // An older Engine's `extraction_failed` is no type of the contract's: a client reads it as one it does not know.
    const older = { error: { type: "extraction_failed", message: "m", retryable: false } }
    assert.isTrue(Exit.isFailure(Schema.decodeUnknownExit(ErrorBody)(older)))
  })
})

describe("fromErrorBody", () => {
  it.prop(
    "gives back every error as it was before toErrorBody made a response of it",
    [XrioError],
    ([error]) => {
      const body = toErrorBody(error, "r1")
      assert.deepStrictEqual(Effect.runSync(fromErrorBody(body)), error)
      // As a client reads it, the response as JSON decoded by the contract's own schema: the error it gives back
      // reports what the Engine's did, as JSON carries it, which writes -0 as 0.
      const json = JSON.stringify(Schema.encodeSync(ErrorBody)(body))
      const read = Effect.runSync(fromErrorBody(Schema.decodeUnknownSync(ErrorBody)(JSON.parse(json))))
      assert.strictEqual(JSON.stringify(Schema.encodeSync(ErrorBody)(toErrorBody(read, "r1"))), json)
    }
  )

  it("gives back a refused page and the meta beside the error", () => {
    const page = { url: "https://example.com/", markdown: "# Listings" }
    const blocked = new Blocked({ message: "m", verdict: "captcha", status: 200, attempts: 2, page, meta })
    assert.deepStrictEqual(Effect.runSync(fromErrorBody(toErrorBody(blocked))), blocked)
  })

  it("leaves out a detail the error does not declare, and fails for one that lacks a field it needs", () => {
    const report = { message: "Too slow", retryable: true, requestId: "r1" }
    const extra = fromErrorBody({ error: { ...report, type: "timeout", details: { timeoutMs: 5_000, vendor: "v" } } })
    assert.deepStrictEqual(Effect.runSync(extra), new Timeout({ message: "Too slow", timeoutMs: 5_000 }))
    const lacking = Effect.runSyncExit(fromErrorBody({ error: { ...report, type: "timeout" } }))
    assert.isTrue(Exit.isFailure(lacking))
  })

  it("takes a Fetch's meta from beside the error alone, never from its details", () => {
    const encoded = Schema.encodeSync(FailureMeta)(meta)
    const report = {
      type: "timeout",
      message: "Too slow",
      retryable: true,
      details: { timeoutMs: 5_000, meta: encoded }
    } as const
    assert.notProperty(Effect.runSync(fromErrorBody({ error: report })), "meta")
    assert.deepStrictEqual(
      Effect.runSync(fromErrorBody({ error: report, meta })),
      new Timeout({ message: "Too slow", timeoutMs: 5_000, meta })
    )
  })
})

describe("Blocked", () => {
  it("only carries the Verdicts that mean the site refused the page", () => {
    const decode = Schema.decodeUnknownExit(Blocked)
    const blocked = { _tag: "Blocked", message: "m", status: 200, attempts: 1 }
    assert.isTrue(Exit.isSuccess(decode({ ...blocked, verdict: "captcha" })))
    assert.isTrue(Exit.isFailure(decode({ ...blocked, verdict: "ok" })))
  })

  it("carries the refused page, in a result's schema, among its details when there is one", () => {
    const screenshot = { mediaType: "image/png" as const, data: "iVBORw0KGgo=", width: 800, height: 600 }
    const page = { url: "https://example.com/", markdown: "# Listings", metadata: { title: "Listings" }, screenshot }
    const body = toErrorBody(new Blocked({ message: "m", verdict: "captcha", status: 200, attempts: 2, page }))
    assert.deepStrictEqual(body.error.details, { verdict: "captcha", status: 200, attempts: 2, page })
  })

  it("refuses a page that is not a result's content", () => {
    const decode = Schema.decodeUnknownExit(Blocked)
    const blocked = { _tag: "Blocked", message: "m", verdict: "captcha", status: 200, attempts: 1 }
    assert.isTrue(Exit.isSuccess(decode({ ...blocked, page: { url: "https://example.com/", text: "Listings" } })))
    assert.isTrue(Exit.isFailure(decode({ ...blocked, page: { text: "Listings" } })))
    assert.isTrue(Exit.isFailure(decode({ ...blocked, page: { url: "https://example.com/", links: "/a" } })))
  })

  it("never names who made the block page", () => {
    const blocked = Schema.decodeUnknownSync(Blocked)({
      _tag: "Blocked",
      message: "m",
      verdict: "challenge",
      status: 403,
      attempts: 1,
      vendor: "Example Shield"
    })
    assert.deepStrictEqual(toErrorBody(blocked).error.details, { verdict: "challenge", status: 403, attempts: 1 })
  })
})

describe("cutScriptError", () => {
  it("keeps a text within the limit whole", () => {
    const text = "x".repeat(maxScriptErrorLength)
    assert.strictEqual(cutScriptError(text), text)
    assert.strictEqual(cutScriptError(""), "")
  })

  it("cuts a longer text at the limit, with a line that says how many characters were left out", () => {
    assert.strictEqual(
      cutScriptError("x".repeat(maxScriptErrorLength + 1_234)),
      `${"x".repeat(maxScriptErrorLength)}\n[cut: 1,234 more characters left out]`
    )
  })

  it("keeps an unpaired high surrogate at the limit, which splits no character", () => {
    const text = `${"x".repeat(maxScriptErrorLength - 1)}\uD800y`
    assert.strictEqual(
      cutScriptError(text),
      `${"x".repeat(maxScriptErrorLength - 1)}\uD800\n[cut: 1 more character left out]`
    )
  })

  it("cuts before a character the limit would split in two", () => {
    // A character of two UTF-16 code units, the first of them the last the limit keeps.
    const text = `${"x".repeat(maxScriptErrorLength - 1)}😀tail`
    assert.strictEqual(
      cutScriptError(text),
      `${"x".repeat(maxScriptErrorLength - 1)}\n[cut: 6 more characters left out]`
    )
  })
})
