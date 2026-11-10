// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import { FetchRequest, type Format, HttpUrl, type Mode } from "../src/index.ts"

const decode = Schema.decodeUnknownEffect(FetchRequest)

describe("FetchRequest", () => {
  it.effect("fills in the defaults", () =>
    Effect.gen(function*() {
      const request = yield* decode({ url: "https://example.com/" })
      assert.deepStrictEqual(request.formats, ["markdown"])
      assert.strictEqual(request.mode, "auto")
      assert.strictEqual(request.fullPage, false)
      assert.strictEqual(request.timeoutMs, 60_000)
      assert.isUndefined(request.country)
      assert.isUndefined(request.persona)
      assert.isUndefined(request.referer)
      // A decoded request always has them, so its type says so: this does
      // not compile if they are typed as possibly missing.
      const filled: {
        readonly formats: ReadonlyArray<Format>
        readonly mode: Mode
        readonly fullPage: boolean
        readonly timeoutMs: number
      } = request
      assert.strictEqual(filled.timeoutMs, 60_000)
    }))

  it("fills in the same defaults when constructed in code", () => {
    const request = new FetchRequest({ url: Schema.decodeSync(HttpUrl)("https://example.com/") })
    assert.deepStrictEqual(
      [request.formats, request.mode, request.fullPage, request.timeoutMs],
      [["markdown"], "auto", false, 60_000]
    )
  })

  it.effect("keeps explicit values", () =>
    Effect.gen(function*() {
      const request = yield* decode({
        url: "http://example.com/a?b=1",
        formats: ["html", "links"],
        mode: "headless",
        country: "DE",
        persona: { os: "macos" },
        referer: "https://www.example.org/search?q=a",
        fullPage: true,
        timeoutMs: 5_000
      })
      assert.deepStrictEqual(request.formats, ["html", "links"])
      assert.strictEqual(request.country, "DE")
      assert.deepStrictEqual(request.persona, { os: "macos" })
      assert.strictEqual(request.referer, "https://www.example.org/search?q=a")
      assert.strictEqual(request.timeoutMs, 5_000)
    }))

  it.effect("takes null for a request that arrives from no page", () =>
    Effect.gen(function*() {
      assert.isNull((yield* decode({ url: "https://example.com/", referer: null })).referer)
    }))

  it.effect("accepts the timeout bounds", () =>
    Effect.gen(function*() {
      assert.strictEqual((yield* decode({ url: "https://example.com/", timeoutMs: 1_000 })).timeoutMs, 1_000)
      assert.strictEqual((yield* decode({ url: "https://example.com/", timeoutMs: 300_000 })).timeoutMs, 300_000)
    }))

  it.effect.each([
    ["a relative URL", { url: "/path" }],
    ["a URL with surrounding whitespace", { url: " https://example.com/ " }],
    ["a URL with a user name and password", { url: "https://user:secret@example.com/" }],
    ["a URL with a user name only", { url: "https://user@example.com/" }],
    ["a non-http URL", { url: "ftp://example.com/" }],
    ["a file URL", { url: "file:///etc/passwd" }],
    ["no formats", { url: "https://example.com/", formats: [] }],
    ["an unknown format", { url: "https://example.com/", formats: ["pdf"] }],
    ["a repeated format", { url: "https://example.com/", formats: ["markdown", "markdown"] }],
    ["a lower-case country", { url: "https://example.com/", country: "us" }],
    ["an unknown operating system", { url: "https://example.com/", persona: { os: "android" } }],
    ["an upper-case operating system", { url: "https://example.com/", persona: { os: "Windows" } }],
    ["a relative referer", { url: "https://example.com/", referer: "/results" }],
    ["a non-http referer", { url: "https://example.com/", referer: "about:blank" }],
    ["a referer with a user name and password", {
      url: "https://example.com/",
      referer: "https://user:secret@a.test/"
    }],
    ["a timeout below one second", { url: "https://example.com/", timeoutMs: 10 }],
    ["a timeout above five minutes", { url: "https://example.com/", timeoutMs: 300_001 }],
    ["a fractional timeout", { url: "https://example.com/", timeoutMs: 1_500.5 }]
  ])("rejects %s", ([, input]) =>
    Effect.gen(function*() {
      const exit = yield* Effect.exit(decode(input))
      assert.isTrue(Exit.isFailure(exit))
    }))
})
