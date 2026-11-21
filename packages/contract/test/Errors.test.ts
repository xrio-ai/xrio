// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Exit, Schema } from "effect"
import {
  ActionFailed,
  Blocked,
  cutScriptError,
  errorInfo,
  ErrorType,
  Internal,
  maxScriptErrorLength,
  Timeout,
  toErrorBody
} from "../src/index.ts"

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

  it("maps every error to a distinct wire type, covering every ErrorType", () => {
    const types = Object.values(errorInfo).map((info) => info.type)
    assert.strictEqual(new Set(types).size, types.length)
    assert.sameMembers(types, [...ErrorType.literals])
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
