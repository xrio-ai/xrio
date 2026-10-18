// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import type { Content } from "@xrio/content"
import { judge, refuses } from "../src/Verdict.ts"

const thin = 30
const full = 800

const loaded = (
  status: number,
  signals: Partial<Content.PageSignals> = {},
  refreshHeaderAfter?: number
) =>
  judge({
    _tag: "Loaded",
    status,
    signals: { words: full, captcha: false, refreshAfter: undefined, ...signals },
    refreshHeaderAfter
  })

describe("refuses", () => {
  it("is true only for the statuses a thin page is a block with", () => {
    for (const status of [403, 429]) {
      assert.isTrue(refuses(status), String(status))
      assert.notStrictEqual(loaded(status, { words: thin }), "ok", String(status))
    }
    for (const status of [200, 401, 404, 503]) {
      assert.isFalse(refuses(status), String(status))
      assert.strictEqual(loaded(status, { words: thin }), "ok", String(status))
    }
  })
})

describe("judge", () => {
  it("calls a page that could not load an error, and one that never answered a timeout", () => {
    assert.strictEqual(judge({ _tag: "Failed" }), "error")
    assert.strictEqual(judge({ _tag: "TimedOut" }), "timeout")
  })

  it("calls a thin page the site refused blocked", () => {
    for (const status of [403, 429]) assert.strictEqual(loaded(status, { words: thin }), "blocked", String(status))
  })

  it("tells a CAPTCHA and a challenge apart among refusals", () => {
    assert.strictEqual(loaded(403, { words: thin, captcha: true }), "captcha")
    assert.strictEqual(loaded(429, { words: thin, refreshAfter: 5 }), "challenge")
    assert.strictEqual(loaded(403, { words: thin }, 3), "challenge")
    assert.strictEqual(loaded(403, { words: thin, refreshAfter: 300 }), "blocked")
  })

  it("returns a refusal with plenty of content as the site's own page", () => {
    assert.strictEqual(loaded(403, { words: full }), "ok")
    assert.strictEqual(loaded(403, { words: full, captcha: true }), "ok")
  })

  it("never calls a page blocked for signs that ordinary pages have too", () => {
    // A sign-in page with an invisible CAPTCHA, a "redirecting" notice, a
    // site's own short error and maintenance pages.
    assert.strictEqual(loaded(200, { words: thin, captcha: true }), "ok")
    assert.strictEqual(loaded(200, { words: thin, refreshAfter: 5 }), "ok")
    assert.strictEqual(loaded(404, { words: thin, refreshAfter: 5 }, 0), "ok")
    assert.strictEqual(loaded(503, { words: 5 }), "ok")
    assert.strictEqual(loaded(500, { words: thin }), "ok")
  })

  it("calls a page that shows no words empty, unless the site refused it", () => {
    assert.strictEqual(loaded(200, { words: 0 }), "empty")
    assert.strictEqual(loaded(404, { words: 0 }), "empty")
    assert.strictEqual(loaded(403, { words: 0 }), "blocked")
  })
})
