// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Exit, Schema } from "effect"
import { ActionFailed, Blocked, errorInfo, ErrorType, Internal, Timeout, toErrorBody } from "../src/index.ts"

describe("toErrorBody", () => {
  it("moves extra fields into details", () => {
    const body = toErrorBody(new Blocked({ message: "Blocked by the site", verdict: "challenge", attempts: 4 }), "r1")
    assert.deepStrictEqual(body, {
      error: {
        type: "blocked",
        message: "Blocked by the site",
        retryable: true,
        requestId: "r1",
        details: { verdict: "challenge", attempts: 4 }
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
    const blocked = { _tag: "Blocked", message: "m", attempts: 1 }
    assert.isTrue(Exit.isSuccess(decode({ ...blocked, verdict: "captcha" })))
    assert.isTrue(Exit.isFailure(decode({ ...blocked, verdict: "ok" })))
  })

  it("carries the refused page's Screenshot when there is one, among its details", () => {
    const screenshot = { mediaType: "image/png" as const, data: "iVBORw0KGgo=", width: 800, height: 600 }
    const body = toErrorBody(new Blocked({ message: "m", verdict: "blocked", attempts: 2, screenshot }))
    assert.deepStrictEqual(body.error.details, { verdict: "blocked", attempts: 2, screenshot })
  })

  it("never names who made the block page", () => {
    const blocked = Schema.decodeUnknownSync(Blocked)({
      _tag: "Blocked",
      message: "m",
      verdict: "challenge",
      attempts: 1,
      vendor: "Example Shield"
    })
    assert.deepStrictEqual(toErrorBody(blocked).error.details, { verdict: "challenge", attempts: 1 })
  })
})
