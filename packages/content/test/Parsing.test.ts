// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { maxPageDepth } from "@xrio/contract"
import { Result, Schema } from "effect"
import { PageTooDeep } from "../src/Errors.ts"
import { parseDocument, parseWithin } from "../src/Parsing.ts"
import { parsed } from "./Parsed.ts"

/** Whether parsing `html` failed because the page nests deeper than Content parses. */
const tooDeep = (html: string, scripting: boolean): boolean => {
  const result = parseDocument(html, { scripting })
  return Result.isFailure(result) && result.failure instanceof PageTooDeep
}

// A page of `count` unclosed divs. `<html>` and `<body>` are open beneath them.
const divs = (count: number) => `<!doctype html><body>${"<div>".repeat(count)}a`

// A page whose `<noscript>`, below 4,000 divs and so 4,003 deep, holds `inside`
// unclosed divs. In a parse with scripting, it holds them as text, which is
// read again as elements below it.
const noscriptHolding = (inside: number) =>
  `<body>${"<div>".repeat(4000)}<noscript>${"<div>".repeat(inside)}a</noscript>`

// A page whose `<b>` and `<i>` are open at 4,094 and 4,095, within the bound,
// until the `</p>` closes them, leaving them to be opened again: `later` divs
// on, its text opens them again, at 4,096 and 4,097 once there are three.
const reopening = (later: number) =>
  `<!doctype html><body>${"<div>".repeat(4090)}<p><b><i>x</p>${"<div>".repeat(later)}y`

// The page of `reopening(3)` with its text inside a table, which a parser
// handles with the token after it, `after`.
const inTable = (after: string) =>
  `<!doctype html><body>${"<div>".repeat(4090)}<p><b><i>x</p><div><div><table>y${after}`

/** How many elements the parse of a page that passes the bound makes before it stops. */
const madeOf = (html: string): number => {
  let made = 0
  const parser = parseWithin(html, maxPageDepth, { scripting: false, fragment: false }, () => void made++)
  assert.isUndefined(parser)
  return made
}

describe("parseDocument, how deep a page may nest", () => {
  it("parses a page whose parse holds maxPageDepth elements open, and stops at one more", () => {
    assert.strictEqual(maxPageDepth, 4096)
    for (const scripting of [false, true]) {
      assert.isFalse(tooDeep(divs(maxPageDepth - 2), scripting))
      assert.isTrue(tooDeep(divs(maxPageDepth - 1), scripting))
    }
  })

  it("counts the elements open at once, not every element: a page of siblings parses", () => {
    assert.isFalse(tooDeep(`<body>${"<div>a</div>".repeat(maxPageDepth * 4)}`, false))
  })

  // Tags none of which a parser closes when another opens: blocks that do not
  // close a `<p>`-less parent, and formatting and phrasing elements.
  const neverClosing = ["div", "section", "blockquote", "span", "b", "i", "em"] as const

  it.prop(
    "parses a page of unclosed tags that close none of one another only when they fit within the bound",
    [
      Schema.Array(Schema.Literals(neverClosing)).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
      Schema.Int.check(Schema.isBetween({ minimum: maxPageDepth - 40, maximum: maxPageDepth + 40 }))
    ],
    ([pattern, count]) => {
      const tags = Array.from({ length: count }, (_, index) => `<${pattern[index % pattern.length]}>`)
      // `<html>` and `<body>` are open beneath them.
      assert.strictEqual(tooDeep(`<!doctype html><body>${tags.join("")}a`, false), count + 2 > maxPageDepth)
    },
    { timeout: 60_000, arbitrary: { runs: 30 } }
  )

  // Elements a parser keeps as written, each opening a level or more, with
  // what goes in them: a list's item, a table's body, row and cell.
  const levels = {
    div: { open: "<div>", close: "</div>", depth: 1 },
    span: { open: "<span>", close: "</span>", depth: 1 },
    b: { open: "<b>", close: "</b>", depth: 1 },
    list: { open: "<ul><li>", close: "</li></ul>", depth: 2 },
    table: { open: "<table><tbody><tr><td>", close: "</td></tr></tbody></table>", depth: 4 }
  } as const

  it.prop(
    "parses a well-formed tree only when its deepest branch fits within the bound, whatever lies beside it",
    [
      Schema.Array(
        Schema.Struct({ level: Schema.Literals(["div", "span", "b", "list", "table"]), beside: Schema.Boolean })
      )
        .check(Schema.isMinLength(1), Schema.isMaxLength(12)),
      Schema.Int.check(Schema.isBetween({ minimum: maxPageDepth - 40, maximum: maxPageDepth + 40 }))
    ],
    ([pattern, depth]) => {
      // The deepest branch, its levels taken from the pattern in turn while
      // they fit within `depth`, then divs to reach it exactly, each level
      // with a closed element before it, beside it, where the pattern says so.
      let opened = 0
      let opens = ""
      let closes = ""
      for (let index = 0; opened < depth; index++) {
        const { level, beside } = pattern[index % pattern.length] ?? { level: "div", beside: false }
        const { open, close, depth: levelDepth } = opened + levels[level].depth <= depth ? levels[level] : levels.div
        opens += (beside ? "<i>beside</i>" : "") + open
        closes = close + closes
        opened += levelDepth
      }
      // `<html>` and `<body>` are open beneath the branch.
      assert.strictEqual(tooDeep(`<!doctype html><body>${opens}a${closes}`, false), depth + 2 > maxPageDepth)
    },
    { timeout: 60_000, arbitrary: { runs: 30 } }
  )

  it("stops a page that passes the bound as it opens formatting elements again", () => {
    assert.isFalse(tooDeep(reopening(2), false))
    assert.isTrue(tooDeep(reopening(3), false))
  })

  it("builds nothing past the call to the parser in which the bound is passed", () => {
    // The text that passes the bound is pending as the tokenizer reaches the
    // `<span>` after it, which it hands the parser in the same step.
    const crossing = madeOf(reopening(3))
    assert.strictEqual(madeOf(`${reopening(3)}<span>z</span>`), crossing)
    assert.strictEqual(madeOf(`${reopening(3)}${"<span>z".repeat(1000)}`), crossing)
    // Text inside a table is handled in the call for the tag after it, which
    // opens that tag's element too, and nothing after.
    const tableCrossing = madeOf(inTable("<span>z"))
    assert.strictEqual(madeOf(inTable(`<span>z${"<span>z".repeat(1000)}`)), tableCrossing)
  })

  it("counts what a <noscript> holds, read again, from where it sits", () => {
    assert.isFalse(tooDeep(noscriptHolding(maxPageDepth - 4003), true))
    assert.isTrue(tooDeep(noscriptHolding(maxPageDepth - 4003 + 1), true))
  })
})

describe("parseDocument with scripting, <noscript>", () => {
  it("reads what HTML's <noscript> holds as elements, inside it", () => {
    const document = parsed(`<head><noscript><img src="pixel.gif"></noscript></head>`, { scripting: true })
    assert.isNotNull(document.querySelector("head > noscript > img"))
    assert.isNull(document.querySelector("body img"))
  })

  it("keeps the text of a noscript element in SVG as text, which no browser reads as markup", () => {
    const document = parsed(`<svg><noscript>&lt;img src="x.gif"&gt;</noscript></svg>`, { scripting: true })
    assert.isNull(document.querySelector("img"))
    assert.strictEqual(document.querySelector("svg")?.textContent, `<img src="x.gif">`)
  })

  it("reads a <noscript> once: one inside what it holds keeps its text as text", () => {
    const document = parsed(`<noscript><noscript>&lt;b&gt;bold&lt;/b&gt;</noscript>`, { scripting: true })
    assert.isNull(document.querySelector("b"))
    assert.include(document.querySelector("noscript noscript")?.textContent, "<b>bold</b>")
  })
})
