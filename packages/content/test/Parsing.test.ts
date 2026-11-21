// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { maxPageDepth, maxPageElements } from "@xrio/contract"
import { Result, Schema } from "effect"
import { PageTooDeep, PageTooManyElements } from "../src/Errors.ts"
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

// A page whose `<p>` holds `tags` distinct `<b>`s, left open when it closes,
// then `blocks` blocks: the parser opens every `<b>` again in each, so the
// page makes about `tags` times `blocks` elements from its few characters.
const reopened = (tags: number, blocks: number, block = "<p>x") =>
  `<!doctype html><body><p>${Array.from({ length: tags }, (_, n) => `<b class=${n}>`).join("")}</p>${
    block.repeat(blocks)
  }`

// The `reopened` page of `tags` `<b>`s with as many blocks as fit in `size` characters.
const reopenedIn = (tags: number, size: number) => {
  const opening = reopened(tags, 0)
  return reopened(tags, Math.floor((size - opening.length) / 4))
}

/** Every element the parse of `html` makes, with no bound on them: the count `maxPageElements` bounds. */
const elementsOf = (html: string, scripting: boolean): number => {
  let made = 0
  const parser = parseWithin(html, maxPageDepth, { scripting, fragment: false }, () => void made++)
  assert.isDefined(parser)
  return made
}

/** How many elements the parse of `html` makes under its bound, and whether it stopped there. */
const boundedParse = (html: string) => {
  let made = 0
  const elements = { left: maxPageElements(html.length) }
  const parser = parseWithin(html, maxPageDepth, { scripting: false, fragment: false, elements }, () => void made++)
  return { made, stopped: parser === undefined }
}

const tooManyElements = (html: string) =>
  Result.fail(new PageTooManyElements({ characters: html.length, maxElements: maxPageElements(html.length) }))

/**
 * Checks that `reopened(tags, blocks)`, padded with text in its last block,
 * which makes no element, is read at the length whose bound is its count,
 * 2 * (count - 6) characters, and refused one character shorter, whose
 * bound is one less; false when the page is already longer than that.
 */
const readAtItsBound = (tags: number, blocks: number): boolean => {
  const html = reopened(tags, blocks)
  const made = elementsOf(html, false)
  const length = 2 * (made - 6)
  if (length - 1 < html.length) return false
  const padded = (characters: number) => html + "y".repeat(characters - html.length)
  assert.strictEqual(elementsOf(padded(length), false), made)
  assert.strictEqual(maxPageElements(length), made)
  assert.isTrue(Result.isSuccess(parseDocument(padded(length), { scripting: false })))
  assert.strictEqual(maxPageElements(length - 1), made - 1)
  assert.deepStrictEqual(parseDocument(padded(length - 1), { scripting: false }), tooManyElements(padded(length - 1)))
  return true
}

// Thirty `<b>`s left open, then text inside a table, which the parser holds
// back and then inserts in a loop within one call, opening the `<b>`s again
// before it.
const tableText = (parts: number) =>
  `<!doctype html><body><p>${Array.from({ length: 30 }, (_, n) => `<b class=${n}>`).join("")}</p><table>${
    "x &amp; ".repeat(parts)
  }</table>`

/** The elements made and the text inserted by a parse of `html` with room for 40 elements, which it passes. */
const madeAndInserted = (html: string) => {
  let made = 0
  let inserted = 0
  const parser = parseWithin(
    html,
    maxPageDepth,
    { scripting: false, fragment: false, elements: { left: 40 } },
    () => void made++,
    () => void inserted++
  )
  assert.isUndefined(parser)
  return { made, inserted }
}

describe("parseDocument, how many elements a page may make", () => {
  it("allows one element for each two characters, and 6", () => {
    assert.strictEqual(maxPageElements(0), 6)
    assert.strictEqual(maxPageElements(1022), 517)
    assert.strictEqual(maxPageElements(16_383), 8197)
  })

  it("refuses a page that opens its formatting elements again in every block, having made no more than the bound", () => {
    for (const [tags, size] of [[38, 1023], [300, 16_383], [1000, 16_383]] as const) {
      const html = reopenedIn(tags, size)
      assert.isAbove(elementsOf(html, false), maxPageElements(html.length), `${tags} tags`)
      const { made, stopped } = boundedParse(html)
      assert.isTrue(stopped, `${tags} tags`)
      assert.isAtMost(made, maxPageElements(html.length), `${tags} tags`)
      for (const scripting of [false, true]) {
        assert.deepStrictEqual(parseDocument(html, { scripting }), tooManyElements(html), `${tags} tags`)
      }
    }
    // In blocks of 12 characters, as `<div>x</div>`, too.
    const inDivBlocks = reopened(500, 900, "<div>x</div>")
    assert.deepStrictEqual(parseDocument(inDivBlocks, { scripting: false }), tooManyElements(inDivBlocks))
  })

  it("reads a page whose parse makes exactly as many elements as its bound, and refuses it one character shorter", () => {
    for (const [tags, blocks] of [[3, 40], [8, 60], [12, 80]] as const) assert.isTrue(readAtItsBound(tags, blocks))
  })

  it.prop(
    "reads any such page at its bound and refuses it one character shorter",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 12 })),
      Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 120 }))
    ],
    ([tags, blocks]) => void readAtItsBound(tags, blocks),
    { timeout: 60_000, arbitrary: { runs: 100 } }
  )

  // Pieces of markup that make the parser add elements, copy them as its
  // adoption agency does, open them again, foster them out of tables and
  // more: run together at random, then parsed with each room for elements.
  const pieces = [
    "<b>",
    "</b>",
    "<i>",
    "</i>",
    "<a>",
    "</a>",
    "<font>",
    "</font>",
    "<nobr>",
    "</nobr>",
    "<em>",
    "</em>",
    "<div>",
    "</div>",
    "<p>",
    "</p>",
    "x",
    "<table>",
    "</table>",
    "<tr>",
    "<td>",
    "<col>",
    "<caption>",
    "<li>",
    "<ul>",
    "</ul>",
    "<button>",
    "<select>",
    "<option>",
    "<template>",
    "</template>",
    "<svg>",
    "<math>"
  ] as const

  it.prop(
    "stops within the token that passes the bound, having made at most 32 more elements and those of the token itself",
    [Schema.Array(Schema.Literals(pieces)).check(Schema.isMinLength(1), Schema.isMaxLength(300)), Schema.Int],
    ([markup, seed]) => {
      const html = markup.join("")
      const all = elementsOf(html, false)
      const room = Math.abs(seed) % (all + 1)
      let made = 0
      parseWithin(
        html,
        maxPageDepth,
        { scripting: false, fragment: false, elements: { left: room } },
        () => void made++
      )
      // At most 32 copies the adoption agency makes for one end tag, eight
      // rounds of a copy and three more, and the few elements a token opens
      // with the parser's own: its element, a `<tbody>` and a `<tr>`.
      assert.isAtMost(made, room + 32 + 4)
    },
    { timeout: 60_000, arbitrary: { runs: 300 } }
  )

  it("reads unclosed formatting elements as real pages have them, and refuses the same paragraphs past the bound", () => {
    // A font and a bold left open in a first paragraph, and an italic left
    // open in each after, all opened again in every paragraph that follows.
    const sentence = "Tides rise and fall twice a day, pulled by the moon and the sun."
    const paragraphs = `<p>${sentence}<i>and the coast changes</p>`.repeat(300)
    const page = (opened: string) =>
      `<!doctype html><html><head><title>Tides</title></head><body><p>${opened}Tides</p>${paragraphs}</body></html>`
    const real = page("<font face=serif><b>")
    for (const scripting of [false, true]) {
      // Counted: 2,101 elements, under a sixth of the page's bound, as the
      // italics are opened again no more than three at once: the standard's
      // algorithm keeps at most three alike formatting elements to open again.
      const made = elementsOf(real, scripting)
      assert.strictEqual(made, 2101)
      assert.isBelow(made, maxPageElements(real.length) / 6)
      const result = parseDocument(real, { scripting })
      assert.isTrue(Result.isSuccess(result))
      if (Result.isSuccess(result)) assert.lengthOf(result.success.querySelectorAll("p > font > b"), 301)
    }
    // The same paragraphs, after 60 distinct bolds left open, each opened
    // again in every one, pass the bound and are refused.
    const distinct = page(Array.from({ length: 60 }, (_, n) => `<b class=${n}>`).join(""))
    for (const scripting of [false, true]) {
      const result = parseDocument(distinct, { scripting })
      assert.strictEqual(result._tag, "Failure", `scripting ${scripting}`)
      assert.deepStrictEqual(result, tooManyElements(distinct))
    }
  })

  it("inserts no more text once the parse has stopped, though a table holds text back and inserts it in one call", () => {
    // The room ends as the table's text opens the `<b>`s again.
    assert.deepStrictEqual(madeAndInserted(tableText(50)), madeAndInserted(tableText(500)))
    assert.strictEqual(madeAndInserted(tableText(500)).inserted, 0)
  })

  it("shares the page's budget among the <noscript>s of a server's page, read again with scripting on", () => {
    // Each `<noscript>` alone fits within the page's bound; two do not.
    const inside = `<p>${Array.from({ length: 20 }, (_, n) => `<b class=${n}>`).join("")}</p>${"<p>x".repeat(7)}`
    const page = (copies: number) => `<!doctype html><body><p>a</p>${`<noscript>${inside}</noscript>`.repeat(copies)}`
    let fragment = 0
    parseWithin(inside, maxPageDepth, { scripting: false, fragment: true }, () => void fragment++)
    const two = page(2)
    assert.isBelow(elementsOf(two, true) + fragment, maxPageElements(two.length))
    assert.isAbove(elementsOf(two, true) + 2 * fragment, maxPageElements(two.length))
    assert.deepStrictEqual(parseDocument(two, { scripting: true }), tooManyElements(two))
    // One, padded to the same length with text that makes no element, so that its bound is the same.
    const one = page(1)
    assert.isTrue(Result.isSuccess(parseDocument(one + "y".repeat(two.length - one.length), { scripting: true })))
  })

  it("holds a page to the bound as it parses with scripting off, where formatting a <noscript> leaves open goes on", () => {
    // Without scripting, the `<b>`s the `<noscript>` leaves open are opened
    // again in every paragraph after it; with scripting, they are text, read
    // again on their own.
    const html = `<!doctype html><body><noscript>${
      Array.from({ length: 30 }, (_, n) => `<b class=${n}>`).join("")
    }</noscript>${"<p>x".repeat(60)}`
    assert.isTrue(Result.isSuccess(parseDocument(html, { scripting: true })))
    assert.deepStrictEqual(parseDocument(html, { scripting: false }), tooManyElements(html))
  })

  it("counts what a <noscript> holds against the page's bound, with scripting on and off", () => {
    const inside = reopenedIn(38, 1023).replace("<!doctype html><body>", "")
    const html = `<!doctype html><body><p>Before</p><noscript>${inside}</noscript>`
    // With scripting off the page's parse makes those elements; with
    // scripting on they are made as the `<noscript>`'s text is read again.
    for (const scripting of [false, true]) {
      assert.deepStrictEqual(parseDocument(html, { scripting }), tooManyElements(html), String(scripting))
    }
  })
})

// A paragraph of `tags` `<b>`s holding `blocks` paragraphs, as a page's
// script can build it and a browser writes it out as it is: parsed again,
// each paragraph closes the one around it and opens the `<b>`s again.
const written = (tags: number, blocks: number) =>
  `<!doctype html><html><head></head><body><p>${Array.from({ length: tags }, (_, n) => `<b class="${n}">`).join("")}${
    "<p>x</p>".repeat(blocks)
  }${"</b>".repeat(tags)}</p></body></html>`

describe("parseDocument of a page as a browser writes it out", () => {
  it("refuses one whose markup, parsed again, opens formatting past the bound", () => {
    const html = written(38, 200)
    assert.deepStrictEqual(parseDocument(html, { scripting: true }), tooManyElements(html))
  })

  it("reads an ordinary paragraph inside a paragraph inside a few formatting elements", () => {
    const html = written(3, 4)
    const result = parseDocument(html, { scripting: true })
    assert.isTrue(Result.isSuccess(result))
    if (Result.isSuccess(result)) assert.strictEqual(result.success.body.textContent, "xxxx")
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
