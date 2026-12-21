// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { linksAsText } from "../src/MarkdownLinks.ts"

// The images and links as two regular expressions read them, one after the
// other, as every length the reads' checks count was measured with.
const imageExpression = /!\[((?:\\[\s\S]|[^\\\]])*)\]\((?:<[^<>\n]*>|(?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g
const linkExpression = /\[((?:\\[\s\S]|[^\\\]])*)\]\((?:<[^<>\n]*>|(?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g

const asExpressionsRead = (markdown: string): string =>
  markdown.replace(imageExpression, "$1").replace(linkExpression, "$1")

describe("linksAsText", () => {
  it("reads each image and link as its label", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["see [the notes](https://example.com/notes) here", "see the notes here"],
      ["![a chart](chart.png)", "a chart"],
      ["[a](b)[c](d) and ![e](f)", "ac and e"],
      ["[](empty) and []()", " and "],
      // A link around an image is read once the image is.
      ["[![a chart](chart.png)](https://example.com)", "a chart"],
      // An address in angle brackets, which may hold parentheses but no line
      // feed, and a carriage return.
      ["[a](<b c>)", "a"],
      ["[a](<b)c>)", "a"],
      // Angle brackets whose `>` does not come right before the `)` are read
      // as an address of the other form.
      ["[a](<b>c)", "a"],
      ["[a](<b\nc>)", "a"],
      ["[a](<b\rc>)", "a"],
      // Parentheses up to two deep.
      ["[a](b(c)d)", "a"],
      ["[a](b(c(d)e)f)", "a"],
      ["[a](b(c(d(e)f)g)h)", "[a](b(c(d(e)f)g)h)"],
      ["[a](b(c)", "[a](b(c)"],
      // Escaped brackets in a label, and a label or an address over lines.
      ["[\\[PDF\\] report](r.pdf)", "\\[PDF\\] report"],
      ["[a\\](b)", "[a\\](b)"],
      ["[a\\\\](b)", "a\\\\"],
      ["[a\nb](c)", "a\nb"],
      ["[a](b\nc)", "a"],
      // A `[` in a label belongs to the label.
      ["[a [b](c)", "a [b"],
      ["x[y [z] w](v)", "x[y [z] w](v)"],
      // What makes no link is left as it is.
      ["[a", "[a"],
      ["[a]", "[a]"],
      ["[a] (b)", "[a] (b)"],
      ["[a](b", "[a](b"],
      ["a](b)", "a](b)"],
      ["[[[", "[[["],
      ["[a\\", "[a\\"],
      ["!![a](b)", "!a"]
    ]
    for (const [markdown, read] of cases) {
      assert.strictEqual(linksAsText(markdown), read, JSON.stringify(markdown))
      assert.strictEqual(read, asExpressionsRead(markdown), JSON.stringify(markdown))
    }
  })

  it.prop(
    "reads any Markdown as the two regular expressions read it",
    [
      Schema.Array(
        Schema.Literals([
          "[",
          "]",
          "(",
          ")",
          "((",
          "))",
          "!",
          "![",
          "](",
          "](<",
          ">)",
          "<",
          ">",
          "\\",
          "\\]",
          "\n",
          " ",
          "a",
          "[a](b)",
          "\u{1f600}",
          "\ud800"
        ])
      ).check(Schema.isMaxLength(200))
    ],
    ([pieces]) => {
      const markdown = pieces.join("")
      assert.strictEqual(linksAsText(markdown), asExpressionsRead(markdown))
    },
    { timeout: 60_000, arbitrary: { runs: 20_000, size: 200 } }
  )

  it("reads long runs of brackets that make no link at once, as a code listing can hold", () => {
    // Read again from each `[`, as the regular expressions read them, each of
    // the first three takes seconds.
    const markdowns = ["[".repeat(100_000), "![".repeat(50_000), `${"[a".repeat(50_000)}]`, "[a](".repeat(50_000)]
    const started = performance.now()
    for (const markdown of markdowns) assert.strictEqual(linksAsText(markdown), markdown)
    assert.isBelow(performance.now() - started, 1_000)
  })
})
