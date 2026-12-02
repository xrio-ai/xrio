// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { createHmac, timingSafeEqual } from "node:crypto"
import { afterEach, vi } from "vitest"

/**
 * A receiver's check of a delivery to a Crawl's webhook, as a receiver writes
 * it without a Standard Webhooks library, kept here as receivers are given it
 * to copy, but for its `export`, its comment on its parameters and this
 * repository's line breaks, so that it is known to take a delivery signed as
 * the specification signs and to refuse one altered or too old. The SDK has
 * no helper of its own for it.
 */
const isFromXrio = (secret: string, headers: Headers, body: Uint8Array): boolean => {
  const id = headers.get("webhook-id")
  const timestamp = headers.get("webhook-timestamp")
  const signatures = headers.get("webhook-signature")
  if (id === null || timestamp === null || signatures === null || !/^\d{1,15}$/.test(timestamp)) return false
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false
  const key = Buffer.from(secret.slice("whsec_".length), "base64")
  const expected = Buffer.from(
    `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.`).update(body).digest("base64")}`
  )
  return signatures.split(" ").some((given) => {
    const bytes = Buffer.from(given)
    return bytes.length === expected.length && timingSafeEqual(bytes, expected)
  })
}

/** The Standard Webhooks specification's own example of a signed delivery. */
const example = {
  secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
  id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
  timestamp: "1614265330",
  body: "{\"test\": 2432232314}",
  signature: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE="
}

/** The example's headers, with `changes`. */
const headersOf = (changes: Readonly<Record<string, string>> = {}) =>
  new Headers({
    "webhook-id": example.id,
    "webhook-timestamp": example.timestamp,
    "webhook-signature": example.signature,
    ...changes
  })

const bodyOf = (text: string) => new TextEncoder().encode(text)

/**
 * The example's body signed with its secret over `id` and `timestamp` as
 * text, so that a case refused for its headers is refused by the line it is
 * named for, and not by its signature.
 */
const signedOver = (id: string, timestamp: string) => {
  const key = Buffer.from(example.secret.slice("whsec_".length), "base64")
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${example.body}`).digest("base64")}`
}

/** Sets the clock to `seconds` past the example's timestamp, for the check's tolerance of 300 s either way. */
const clockAt = (seconds: number) => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime((Number(example.timestamp) + seconds) * 1000)
}

describe("a receiver's check of a delivery written without a library", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("takes the specification's example, its clock at the example's time or within 300 s of it", () => {
    for (const seconds of [0, 300, -300]) {
      clockAt(seconds)
      assert.isTrue(isFromXrio(example.secret, headersOf(), bodyOf(example.body)), `${seconds}`)
    }
    // One signature among several, as a later Engine may send more.
    clockAt(0)
    const several = headersOf({ "webhook-signature": `v1,bm90IGEgc2lnbmF0dXJl ${example.signature}` })
    assert.isTrue(isFromXrio(example.secret, several, bodyOf(example.body)))
  })

  it("refuses the example altered, too old or too new, under another secret, or without a header it needs", () => {
    const refused: ReadonlyArray<readonly [string, number, string, Headers, string]> = [
      ["a body altered", 0, example.secret, headersOf(), "{\"test\": 2432232315}"],
      ["another id", 0, example.secret, headersOf({ "webhook-id": "msg_other" }), example.body],
      ["another timestamp", 0, example.secret, headersOf({ "webhook-timestamp": "1614265331" }), example.body],
      ["too old", 301, example.secret, headersOf(), example.body],
      ["too new", -301, example.secret, headersOf(), example.body],
      ["another secret", 0, "whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", headersOf(), example.body],
      [
        "a timestamp that is no whole number, though signed over",
        0,
        example.secret,
        headersOf({ "webhook-timestamp": "1614265330.0", "webhook-signature": signedOver(example.id, "1614265330.0") }),
        example.body
      ],
      [
        "a signature of another scheme",
        0,
        example.secret,
        headersOf({ "webhook-signature": `v2${example.signature.slice(2)}` }),
        example.body
      ]
    ]
    for (const [how, seconds, secret, headers, body] of refused) {
      clockAt(seconds)
      assert.isFalse(isFromXrio(secret, headers, bodyOf(body)), how)
    }
    clockAt(0)
    // Each header left out; the id's with a signature over the text a check without its test of the id would sign.
    for (const name of ["webhook-id", "webhook-timestamp", "webhook-signature"]) {
      const headers = headersOf(
        name === "webhook-id" ? { "webhook-signature": signedOver("null", example.timestamp) } : {}
      )
      headers.delete(name)
      assert.isFalse(isFromXrio(example.secret, headers, bodyOf(example.body)), name)
    }
  })
})
