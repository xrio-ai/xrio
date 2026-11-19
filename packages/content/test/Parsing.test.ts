// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { parseDocument } from "../src/Parsing.ts"

describe("parseDocument with scripting, <noscript>", () => {
  it("reads what HTML's <noscript> holds as elements, inside it", () => {
    const document = parseDocument(`<head><noscript><img src="pixel.gif"></noscript></head>`, { scripting: true })
    assert.isNotNull(document.querySelector("head > noscript > img"))
    assert.isNull(document.querySelector("body img"))
  })

  it("keeps the text of a noscript element in SVG as text, which no browser reads as markup", () => {
    const document = parseDocument(`<svg><noscript>&lt;img src="x.gif"&gt;</noscript></svg>`, { scripting: true })
    assert.isNull(document.querySelector("img"))
    assert.strictEqual(document.querySelector("svg")?.textContent, `<img src="x.gif">`)
  })

  it("reads a <noscript> once: one inside what it holds keeps its text as text", () => {
    const document = parseDocument(`<noscript><noscript>&lt;b&gt;bold&lt;/b&gt;</noscript>`, { scripting: true })
    assert.isNull(document.querySelector("b"))
    assert.include(document.querySelector("noscript noscript")?.textContent, "<b>bold</b>")
  })
})
