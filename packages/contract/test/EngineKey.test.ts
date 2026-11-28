// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Redacted, Result, Schema } from "effect"
import { Base64Url } from "effect/encoding"
import { EngineKey, engineKeyBytes, engineKeyForm, makeEngineKey } from "../src/index.ts"

const isEngineKey = Schema.is(EngineKey)

/** A bearer token as RFC 6750 (section 2.1) writes one, `b64token`: what an `Authorization` header can carry. */
const bearerToken = /^[A-Za-z0-9._~+/-]+=*$/

/** 32 bytes, each from 0 to 255. */
const Bytes = Schema.Tuple(
  Array.from({ length: engineKeyBytes }, () => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })))
)

describe("EngineKey", () => {
  it("is made of 32 random bytes, in base64url without padding, a new one each time, and redacted", () => {
    const made = Array.from({ length: 1_000 }, () => makeEngineKey())
    for (const key of made) {
      assert.isTrue(Redacted.isRedacted(key))
      assert.notInclude(JSON.stringify(key), Redacted.value(key))
      const text = Redacted.value(key)
      assert.isTrue(isEngineKey(text), text)
      const bytes = Base64Url.decode(text)
      assert.isTrue(Result.isSuccess(bytes), text)
      if (Result.isSuccess(bytes)) assert.strictEqual(bytes.success.length, engineKeyBytes, text)
    }
    const texts = made.map(Redacted.value)
    assert.strictEqual(new Set(texts).size, texts.length)
    // Each of base64url's 64 characters comes up among the first 42 of a thousand keys, so none is left out.
    assert.strictEqual(new Set(texts.map((text) => text.slice(0, -1)).join("")).size, 64)
  })

  it.prop("takes any 32 bytes as base64url writes them", [Bytes], ([bytes]) => {
    assert.isTrue(isEngineKey(Base64Url.encode(new Uint8Array(bytes))))
  })

  it.prop("takes only what a bearer token may be, so a key the Engine takes is one a client can send", [EngineKey], ([
    key
  ]) => {
    assert.match(key, bearerToken)
  })

  it("refuses a key of another length, in another alphabet, padded, with whitespace, or no bytes' encoding", () => {
    const key = Redacted.value(makeEngineKey())
    const short = key.slice(0, -1)
    for (
      const other of [
        "",
        short,
        `${key}A`,
        `${short}=`,
        `${short}+`,
        `${short}/`,
        `${short}.`,
        `${short}é`,
        ` ${short}`,
        `${short} `,
        `${short}\n`,
        `${key.slice(1, -1)}\nA`,
        // The last character's two low bits set, which no 32 bytes' encoding has.
        `${short}B`,
        `${short}b`,
        `${short}_`
      ]
    ) {
      assert.isFalse(isEngineKey(other), JSON.stringify(other))
    }
    const refused = Schema.decodeUnknownResult(EngineKey)("not a key")
    assert.isTrue(Result.isFailure(refused))
    if (Result.isFailure(refused)) assert.include(String(refused.failure), engineKeyForm)
  })
})
