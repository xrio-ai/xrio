// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import type { Content } from "@xrio/content"
import { judge, refuses } from "../src/Verdict.ts"

const thin = 30
const full = 800

const loaded = (
  status: number,
  signals: Partial<Content.PageSignals> = {},
  refreshHeaderAfter?: number,
  asksForAuthentication = false
) =>
  judge({
    _tag: "Loaded",
    status,
    signals: { words: full, captcha: false, refreshAfter: undefined, passwordField: false, ...signals },
    refreshHeaderAfter,
    asksForAuthentication
  })

describe("refuses", () => {
  it("is true only for the statuses a thin page is a block with", () => {
    for (const status of [202, 401, 403, 429]) {
      assert.isTrue(refuses(status), String(status))
      assert.notStrictEqual(loaded(status, { words: thin }), "ok", String(status))
    }
    for (const status of [200, 201, 204, 404, 503]) {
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
    for (const status of [401, 403, 429]) {
      assert.strictEqual(loaded(status, { words: thin }), "blocked", String(status))
    }
  })

  it("calls a thin page the site held back with 202 a block, as a check in the browser runs, and one with content the site's own", () => {
    // A check that shows nothing and reloads the page by its script, and one
    // that sends itself to the check's page at once.
    assert.strictEqual(loaded(202, { words: 0 }), "blocked")
    assert.strictEqual(loaded(202, { words: 0, refreshAfter: 0 }), "challenge")
    assert.strictEqual(loaded(202, { words: thin, captcha: true }), "captcha")
    // A site's own page about a request it is still processing.
    assert.strictEqual(loaded(202, { words: full }), "ok")
    // Only a 401 asks for credentials.
    assert.strictEqual(loaded(202, { words: thin, passwordField: true }, undefined, true), "blocked")
  })

  it("returns a 401 that only asks for credentials as the site's own page, however thin", () => {
    // A sign-in page, and a page that asks for HTTP authentication.
    assert.strictEqual(loaded(401, { words: thin, passwordField: true }), "ok")
    assert.strictEqual(loaded(401, { words: thin }, undefined, true), "ok")
    assert.strictEqual(loaded(401, { words: 0 }, undefined, true), "empty")
    // Neither sign keeps any other refusal from being a block.
    assert.strictEqual(loaded(403, { words: thin, passwordField: true }), "blocked")
    assert.strictEqual(loaded(429, { words: thin }, undefined, true), "blocked")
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
