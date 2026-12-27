// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { HtmlRenderer, Parser } from "commonmark"
import { markdownFromHtml } from "../src/MarkdownSpacing.ts"

/** The links and pictures a CommonMark renderer reads in `markdown`, which reads none in code or in raw HTML. */
const linksAndPictures = (markdown: string): { readonly links: number; readonly pictures: number } => {
  const walker = new Parser().parse(markdown).walker()
  let links = 0
  let pictures = 0
  for (let event = walker.next(); event !== null; event = walker.next()) {
    if (event.entering && event.node.type === "link") links++
    if (event.entering && event.node.type === "image") pictures++
  }
  return { links, pictures }
}

// Elements a browser draws apart from the text around them, of those a CommonMark renderer writes or passes through.
const apartTags =
  /<\/?(?:address|blockquote|br|dd|details|div|dl|dt|h[1-6]|hr|li|ol|p|pre|summary|table|td|th|tr|ul)\b[^>]*>/gi

/**
 * How many words a reader of `markdown` rendered by a CommonMark renderer
 * reads: its text, with raw HTML passed through as a browser draws it, split
 * at white space and where an element drawn apart stands, and counted where
 * it holds a letter or a digit, but for a list's number read as text, as
 * where the writer left an item reading as text. Two words run together
 * count as one.
 */
const wordsRead = (markdown: string): number =>
  new HtmlRenderer().render(new Parser().parse(markdown)).replace(apartTags, " ").replace(/<[^>]*>/g, "").split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word) && !/^\d+[.)]$/.test(word)).length

// The pieces of the pages the test of links and pictures around a list item's heading reads: a disclosure, which the
// writer writes out of its list, a linked picture, and a page holding a list item, or an inner list item after a
// disclosure.
const details = "<details><summary>Conditions</summary>Wind after dawn</details>"
const picture = `<img src="/cape.png" alt="Trail map">`
const pic = `<a href="/map">${picture}</a>`
const inItem = (body: string) => `<ul><li>${body}</li></ul>`
const afterDisclosure = (body: string) => `<ul><li>Outer<ul><li>${details}${body}</li></ul></li></ul>`

describe("markdownFromHtml", () => {
  it("writes apart the texts of two blocks inside a list item, a cell or a heading, whatever wraps the second", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      // A card's town in one block, and its seller's badge in an inline element inside the next.
      [
        "<ul><li><div><div>Lindwick</div></div><div><div><span>Trusted seller</span></div></div></li></ul>",
        "- Lindwick Trusted seller"
      ],
      // White space between the blocks, which the writer drops, changes nothing.
      [
        "<ul><li> <div><div>Lindwick</div></div> <div><span> Trusted seller</span></div> </li></ul>",
        "- Lindwick Trusted seller"
      ],
      // A price in bold, or a picture, in a block of its own: the space goes before what opens it.
      ["<ul><li><div>Seed tray</div><div><b>$4.50</b></div></li></ul>", "- Seed tray **$4.50**"],
      ["<ul><li><div><b>New</b></div><div><b>Seed tray</b></div></li></ul>", "- **New** **Seed tray**"],
      ["<ul><li><div>Seed tray</div><div><img src=\"tray.png\" alt=\"\"></div></li></ul>", "- Seed tray ![](tray.png)"],
      [
        "<ul><li><img src=\"tray.png\" alt=\"\"><div><span>Seed tray</span></div></li></ul>",
        "- ![](tray.png) Seed tray"
      ],
      // Two pictures side by side in a block of their own: a space before the first, none between them.
      [
        "<ul><li><div>Seed tray</div><div><img src=\"a.png\" alt=\"\"><img src=\"b.png\" alt=\"\"></div></li></ul>",
        "- Seed tray ![](a.png)![](b.png)"
      ],
      // A table's cell, a heading, and a link that wraps blocks.
      [
        "<table><tr><td><div>Lindwick</div><div><span>3 km</span></div></td></tr></table>",
        "| Lindwick 3 km |\n| --- |"
      ],
      ["<h2><div>Seed tray</div><div><span>In stock</span></div></h2>", "## Seed tray In stock"],
      [
        "<ul><li><a href=\"/tray\"><div>Seed tray</div><div><span>In stock</span></div></a></li></ul>",
        "- [Seed tray In stock](/tray)"
      ],
      // An icon whose marker the writer takes back, or an empty element, before the second block's text.
      [
        "<ul><li><div>Lindwick</div><div><i class=\"seller-icon\"></i><span>Trusted seller</span></div></li></ul>",
        "- Lindwick Trusted seller"
      ],
      ["<ul><li><div>Lindwick</div><div><span></span>Trusted seller</div></li></ul>", "- Lindwick Trusted seller"],
      // A link or inline code after bold text, two code spans, and text after a `>` or an address the writer links.
      [
        "<ul><li><div><b>$8.00</b></div><div><a href=\"/offers\">See offers</a></div></li></ul>",
        "- **$8.00** [See offers](/offers)"
      ],
      [
        "<ul><li><div><b>Install with</b></div><div><code>npm install</code></div></li></ul>",
        "- **Install with** `npm install`"
      ],
      [
        "<table><tr><td><div><code>npm install</code></div><div><code>npm test</code></div></td></tr></table>",
        "| `npm install` `npm test` |\n| --- |"
      ],
      [
        "<table><tr><td><div>XS &gt;</div><div><span>Ships Friday</span></div></td></tr></table>",
        "| XS > Ships Friday |\n| --- |"
      ],
      [
        "<ul><li><div><a href=\"https://seller.example.test/\">https://seller.example.test/</a></div><div><span>Trusted seller</span></div></li></ul>",
        "- <https://seller.example.test/> Trusted seller"
      ],
      // Bare text after a `>` the page shows, and after a tag's text the writer escaped.
      [
        "<table><tr><td><div>Sizes &gt;</div><div>Ships Friday</div></td></tr></table>",
        "| Sizes > Ships Friday |\n| --- |"
      ],
      [
        "<table><tr><td><div>Use &lt;name&gt;</div><div><span>then submit</span></div></td></tr></table>",
        "| Use \\<name> then submit |\n| --- |"
      ],
      // An empty link around a block, between two inline elements: the block still parts them.
      [
        "<ul><li><span>Lindwick</span><a><div style=\"min-height: 8px\"></div></a><span>Trusted seller</span></li></ul>",
        "- Lindwick Trusted seller"
      ],
      // Blocks inside a link.
      ["<a href=\"/tray\"><div>Seed tray</div><div><span>In stock</span></div></a>", "[Seed tray In stock](/tray)"],
      // A link whose text starts with what follows a word, after a block and after a link in a block of its own.
      ["<ul><li><div>Domains</div><div><a href=\"/de\">.de domain</a></div></li></ul>", "- Domains [.de domain](/de)"],
      [
        "<ul><li><div><a href=\"/de\">.de domain</a></div><div><a href=\"/com\">.com domain</a></div></li></ul>",
        "- [.de domain](/de) [.com domain](/com)"
      ],
      // A code span or a bold link whose text starts with what follows a word: the space stays, as before any part but
      // an emphasis marker.
      ["<ul><li><div>Run</div><div><code>./fixtures</code></div></li></ul>", "- Run `./fixtures`"],
      [
        "<ul><li><div><code>mkdir</code></div><div><code>./fixtures</code></div></li></ul>",
        "- `mkdir` `./fixtures`"
      ],
      [
        "<ul><li><div>Domains</div><div><strong><a href=\"/de\">.de domain</a></strong></div></li></ul>",
        "- Domains **[.de domain](/de)**"
      ],
      // Bare text the writer adds no space before, one that starts with `*`, `_` or a backtick, or that follows a `[`.
      ["<ul><li><div>Made in Ashford</div><div>* Members only</div></li></ul>", "- Made in Ashford \\* Members only"],
      [
        "<table><tr><td><div>Category</div><div>_clearance</div></td></tr></table>",
        "| Category \\_clearance |\n| --- |"
      ],
      ["<ul><li><div>Run</div><div>`npm test` first</div></li></ul>", "- Run \\`npm test\\` first"],
      ["<table><tr><td><div>Use [</div><div>Example</div></td></tr></table>", "| Use \\[ Example |\n| --- |"],
      // Blocks inside a box drawn inline with the text around it part each other, and not the box from that text.
      [
        "<ul><li><div>Seed tray</div><div style=\"display: inline-block\"><div><span>$4.50</span></div><div><span>In stock</span></div></div></li></ul>",
        "- Seed tray $4.50 In stock"
      ],
      // Text a page hides that the writer still writes, as a closed tab's cards, is kept apart as if shown.
      [
        "<ul><li><div hidden><a href=\"/tray\"><div><div>Seed tray</div></div><div><b>$4.50</b><span>$9.00</span></div></a></div></li></ul>",
        "- [Seed tray **$4.50**$9.00](/tray)"
      ],
      [
        "<ul><li><span>Seed tray</span><div hidden><span>Sold out</span></div><span>In stock</span></li></ul>",
        "- Seed tray Sold out In stock"
      ],
      // An empty hidden box drawn inline closes as it ends, and the block after it still parts.
      [
        "<ul><li><span>Lindwick</span><span hidden style=\"display: inline-block\"></span><div><span>Pickup</span></div></li></ul>",
        "- Lindwick Pickup"
      ],
      // A figure's caption.
      [
        "<figure><figcaption><div>Seed tray</div><div><span>In stock</span></div></figcaption></figure>",
        "*Seed tray In stock*"
      ],
      // A button's label in a block of its own.
      ["<ul><li><span>Seed tray</span><div><button><span>Save</span></button></div></li></ul>", "- Seed tray Save"]
    ]
    for (const [html, markdown] of cases) assert.strictEqual(markdownFromHtml(html), markdown, html)
  })

  it("writes a heading inside a list item on a line of its own, apart from what stands before it and after it", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      // A card's label in a block, its headline, and its byline in a block, a span, or bare text.
      [
        "<ul><li><div><a href=\"/m\">Music</a></div><h3><a href=\"/t\">Lanterns at dusk</a></h3><div>By A. Writer</div></li></ul>",
        "- [Music](/m)\n\n  ### [Lanterns at dusk](/t)\n\n  By A. Writer"
      ],
      [
        "<ul><li><span>Music</span><h3>Lanterns at dusk</h3><span>By A. Writer</span></li></ul>",
        "- Music\n\n  ### Lanterns at dusk\n\n  By A. Writer"
      ],
      [
        "<ul><li>Music<h3>Lanterns at dusk</h3>By A. Writer</li></ul>",
        "- Music\n\n  ### Lanterns at dusk\n\n  By A. Writer"
      ],
      [
        "<ul><li>Music <h3>Lanterns at dusk</h3> By A. Writer</li></ul>",
        "- Music\n\n  ### Lanterns at dusk\n\n  By A. Writer"
      ],
      // A picture before the headline, bare, linked or in a block of its own.
      [
        "<ul><li><img src=\"/a.jpg\" alt=\"A lantern\"><h3>Lanterns at dusk</h3></li></ul>",
        "- ![A lantern](/a.jpg)\n\n  ### Lanterns at dusk"
      ],
      [
        "<ul><li><a href=\"/t\"><img src=\"/a.jpg\" alt=\"A lantern\"></a><h3>Lanterns at dusk</h3></li></ul>",
        "- [![A lantern](/a.jpg)](/t)\n\n  ### Lanterns at dusk"
      ],
      [
        "<ul><li><figure><img src=\"/a.jpg\" alt=\"A lantern\"></figure><h3>Lanterns at dusk</h3></li></ul>",
        "- ![A lantern](/a.jpg)\n\n  ### Lanterns at dusk"
      ],
      // A headline that is a picture alone.
      [
        "<ul><li><div>Music</div><h3><img src=\"/a.jpg\" alt=\"Lanterns at dusk\"></h3><div>By A. Writer</div></li></ul>",
        "- Music\n\n  ### ![Lanterns at dusk](/a.jpg)\n\n  By A. Writer"
      ],
      // Another heading before it.
      [
        "<ul><li><h2>Evening</h2><h3>Lanterns at dusk</h3></li></ul>",
        "- ## Evening\n\n  ### Lanterns at dusk"
      ],
      // Ordered and nested lists, each with its own item's indent.
      [
        "<ol start=\"9\"><li><div>Music</div><h3>Lanterns at dusk</h3><div>By A. Writer</div></li><li><div>Art</div><h3>Kites</h3></li></ol>",
        "9. Music\n\n   ### Lanterns at dusk\n\n   By A. Writer\n10. Art\n\n    ### Kites"
      ],
      [
        "<ul><li><div>Evening</div><ul><li><div>Music</div><h3>Lanterns at dusk</h3><div>By A. Writer</div></li></ul></li></ul>",
        "- Evening\n  - Music\n\n    ### Lanterns at dusk\n\n    By A. Writer"
      ],
      [
        "<ul><li><div>Evening</div><ul><li>Music</li></ul><h3>Lanterns at dusk</h3></li></ul>",
        "- Evening\n  - Music\n\n  ### Lanterns at dusk"
      ],
      // First in its item, with a byline, bare text or a link after it.
      [
        "<ul><li><h3>Lanterns at dusk</h3><div>By A. Writer</div></li></ul>",
        "- ### Lanterns at dusk\n\n  By A. Writer"
      ],
      ["<ul><li><h3>Lanterns at dusk</h3>By A. Writer</li></ul>", "- ### Lanterns at dusk\n\n  By A. Writer"],
      [
        "<ul><li><h2><a href=\"/t\">Lanterns at dusk</a></h2><span>In stock</span></li></ul>",
        "- ## [Lanterns at dusk](/t)\n\n  In stock"
      ],
      [
        "<ul><li><h3>Lanterns at dusk</h3><a href=\"/w\">A. Writer</a></li></ul>",
        "- ### Lanterns at dusk\n\n  [A. Writer](/w)"
      ],
      // A byline the writer would join to the headline, after an icon whose marker it takes back.
      [
        "<ul><li><div>Music</div><h3>Lanterns at dusk</h3><div><i class=\"icon\"></i><span>By A. Writer</span></div></li></ul>",
        "- Music\n\n  ### Lanterns at dusk\n\n  By A. Writer"
      ],
      // A bold number before it, closed, inside the element that holds both.
      [
        "<ul><li><button><div><b>01/</b></div><h3>Lanterns at dusk</h3></button><div>By A. Writer</div></li></ul>",
        "- **01/**\n\n  ### Lanterns at dusk\n\n  By A. Writer"
      ],
      // Two cards, each its own item.
      [
        "<ul><li><div>Music</div><h3>Lanterns at dusk</h3></li><li><div>Art</div><h3>Kites</h3></li></ul>",
        "- Music\n\n  ### Lanterns at dusk\n- Art\n\n  ### Kites"
      ],
      // A paragraph after it, or before it, which the writer already puts apart after a heading.
      [
        "<ul><li><div>Music</div><h3>Lanterns at dusk</h3><p>By A. Writer</p></li></ul>",
        "- Music\n\n  ### Lanterns at dusk\n\n  By A. Writer"
      ],
      ["<ul><li><p>Music</p><h3>Lanterns at dusk</h3></li></ul>", "- Music\n\n  ### Lanterns at dusk"],
      // A line break before it or after it, and a quotation, a nested list or a nested list's heading after it, which the
      // writer starts on a line of their own.
      [
        "<ul><li>Music<br><h3>Lanterns at dusk</h3><br>By A. Writer</li></ul>",
        "- Music\n\n  ### Lanterns at dusk\n\n  By A. Writer"
      ],
      [
        "<ul><li>Music<br><h3>Lanterns at dusk</h3><blockquote>Kites</blockquote></li></ul>",
        "- Music\n\n  ### Lanterns at dusk\n\n  > Kites"
      ],
      ["<ul><li><h3>Lanterns at dusk</h3><ul><li>Music</li></ul></li></ul>", "- ### Lanterns at dusk\n\n  - Music"],
      [
        "<ul><li><h3>Lanterns at dusk</h3><ul><li><h4>Kites</h4></li></ul></li></ul>",
        "- ### Lanterns at dusk\n\n  - #### Kites"
      ],
      // An empty heading shows nothing, after a label, first in its item, or between a headline and its byline.
      ["<ul><li><div>Evening</div><h4></h4><div>Music</div></li></ul>", "- Evening Music"],
      ["<ul><li><span>Evening </span><h4><span></span></h4><span>Music</span></li></ul>", "- Evening Music"],
      ["<ul><li><h4></h4><div>Music</div></li></ul>", "- Music"],
      [
        "<ul><li><h3>Lanterns at dusk</h3><h4><span></span></h4><div>By A. Writer</div></li></ul>",
        "- ### Lanterns at dusk\n\n  By A. Writer"
      ],
      // An empty heading that holds a line break alone shows nothing either, before a byline or a nested list.
      [
        "<ul><li><h3>Lanterns at dusk</h3><h4><br></h4><span>By A. Writer</span></li></ul>",
        "- ### Lanterns at dusk\n\n  By A. Writer"
      ],
      [
        "<ul><li><h3><br></h3><ul><li><a href=\"/m\"><img src=\"/a.jpg\" alt=\"A map\"></a></li></ul></li></ul>",
        "-\n  - [![A map](/a.jpg)](/m)"
      ],
      // A heading that holds a link with no text keeps it, set apart like any other.
      [
        "<ul><li><div>Music</div><h3><a href=\"/s\"></a></h3><span>Lanterns at dusk</span></li></ul>",
        "- Music\n\n  ### [](/s)\n\n  Lanterns at dusk"
      ],
      // An ordered item after one the writer wrote out of the list reads as text: where it holds a heading, a blank line
      // before its marker makes it an item again.
      [
        "<ol start=\"8\"><li>Story<details><summary>Weather</summary>Wind</details><a href=\"/c\">Comments</a></li>" +
        "<li>Music<h3>Lanterns at dusk</h3><a href=\"/m\">Map</a></li></ol>",
        "8. Story<details><summary>Weather</summary>\n\nWind</details>\n\n[Comments](/c)\n\n9. Music\n\n   ### Lanterns at dusk\n\n" +
        "   [Map](/m)"
      ],
      // So does a nested ordered list's first item, numbered other than 1, right after its parent item's text.
      [
        "<ul><li>Evening<ol start=\"10\"><li>Music<h3>Lanterns at dusk</h3><a href=\"/map\"><img src=\"/a.jpg\" alt=\"A map\"></a>" +
        "</li></ol></li></ul>",
        "- Evening\n\n  10. Music\n\n      ### Lanterns at dusk\n\n      [![A map](/a.jpg)](/map)"
      ],
      // And where the heading is in a later item of that list, whose first item reads as text as well.
      [
        "<ul><li>Evening<ol start=\"10\"><li>Music</li><li>Coast<h3>Lanterns at dusk</h3>" +
        "<a href=\"/map\"><img src=\"/a.jpg\" alt=\"A map\"></a></li></ol></li></ul>",
        "- Evening\n\n  10. Music\n  11. Coast\n\n      ### Lanterns at dusk\n\n      [![A map](/a.jpg)](/map)"
      ],
      // A quotation inside the item: the heading first in it, between its blocks, or last, with what follows the
      // quotation in the item apart from it.
      [
        "<ul><li>Music<blockquote><h3>Lanterns at dusk</h3></blockquote><p><a href=\"/r\">Reviews</a></p></li></ul>",
        "- Music\n  > ### Lanterns at dusk\n\n  [Reviews](/r)"
      ],
      [
        "<ul><li>Music<blockquote><div>Field notes</div><h3>Lanterns at dusk</h3><div>By A. Writer</div></blockquote>" +
        "<p>Kites</p></li></ul>",
        "- Music\n  > Field notes\n  >\n  > ### Lanterns at dusk\n  >\n  > By A. Writer\n\n  Kites"
      ],
      [
        "<ul><li>Music<blockquote><div>Field notes</div><h3>Lanterns at dusk</h3></blockquote><a href=\"/r\">Reviews</a></li></ul>",
        "- Music\n  > Field notes\n  >\n  > ### Lanterns at dusk\n\n  [Reviews](/r)"
      ],
      // A list in a quotation.
      [
        "<blockquote><ul><li><div>Music</div><h3>Lanterns at dusk</h3><div>By A. Writer</div></li></ul></blockquote>",
        "> - Music\n>\n>   ### Lanterns at dusk\n>\n>   By A. Writer"
      ],
      // The outer item's text after an inner list that ends with a heading, which the writer writes on the heading's
      // line: on a line of its own at the outer item's indent.
      [
        "<ul><li>Music<ul><li><h3>Lanterns at dusk</h3></li></ul>Kites</li></ul>",
        "- Music\n  - ### Lanterns at dusk\n\n  Kites"
      ],
      [
        "<ul><li>Music<ul><li>Art<ul><li><h3>Lanterns at dusk</h3></li></ul></li></ul>Kites</li></ul>",
        "- Music\n  - Art\n    - ### Lanterns at dusk\n\n  Kites"
      ],
      // A heading first in a nested ordered list that is first in an item of a list starting past 1: the outer item's
      // marker alone holds no paragraph its nested list's item could read on from, and gets no blank line after it.
      [
        `<ol start="10"><li><ol start="10"><li><h3>Lanterns at dusk</h3><img src="/a.jpg" alt="A lantern"></li></ol>` +
        `</li></ol>`,
        "10.\n    10. ### Lanterns at dusk\n\n        ![A lantern](/a.jpg)"
      ]
    ]
    for (const [html, markdown] of cases) assert.strictEqual(markdownFromHtml(html), markdown, html)
  })

  it("leaves a heading in a list item as the writer gives it where nothing stands beside it", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      // The item's only child, and last in its item after nothing written.
      ["<ul><li><h3>Lanterns at dusk</h3></li></ul>", "- ### Lanterns at dusk"],
      [
        "<ul><li><h3>Lanterns at dusk</h3><span hidden></span><i class=\"icon\"></i></li></ul>",
        "- ### Lanterns at dusk"
      ],
      // In a figure's caption, which the writer writes as emphasis that a blank line would end, first or after a label.
      [
        "<ul><li><figure><figcaption><div>Music</div><h3>Lanterns at dusk</h3><div>By A. Writer</div></figcaption></figure></li></ul>",
        "- *Music ### Lanterns at dusk By A. Writer*"
      ],
      // Inside emphasis or a strikethrough, whose markers a blank line would leave unpaired, alone or with text around it.
      ["<ul><li><b><h3>Lanterns at dusk</h3></b></li></ul>", "- **### Lanterns at dusk**"],
      [
        "<ul><li><del>Music<h3>Lanterns at dusk</h3>By A. Writer</del></li></ul>",
        "- ~~Music ### Lanterns at dusk By A. Writer~~"
      ],
      [
        "<ul><li>Music<b><h3>Lanterns at dusk</h3></b>By A. Writer</li></ul>",
        "- Music**### Lanterns at dusk** By A. Writer"
      ],
      // HTML the writer gives as written on the heading's line after it, as an address or a description list: a line
      // that starts with it reads as HTML, and the Markdown in it or after it, as a link, as text.
      [
        "<ul><li><h3>Lanterns at dusk</h3><address>A. Writer</address><a href=\"/r\">Reviews</a></li></ul>",
        "- ### Lanterns at dusk<address>A. Writer</address>[Reviews](/r)"
      ],
      [
        "<ul><li>Music<h3>Lanterns at dusk</h3><x-byline><address>A. Writer</address></x-byline><a href=\"/r\">Reviews</a></li></ul>",
        "- Music\n\n  ### Lanterns at dusk<address>A. Writer</address>[Reviews](/r)"
      ],
      [
        "<ul><li><h3>Lanterns at dusk</h3><dl><dt>Map</dt><dd><a href=\"/map\"><img src=\"/a.jpg\" alt=\"A map\"></a></dd></dl></li></ul>",
        "- ### Lanterns at dusk<dl><dt>Map</dt><dd><a href=\"/map\">![A map](/a.jpg)</a></dd></dl>"
      ],
      // An empty heading before such HTML, which would otherwise start the item's line.
      [
        "<ul><li><h3><br></h3><address>A. Writer</address><a href=\"/r\">Reviews</a></li></ul>",
        "- ### <br><address>A. Writer</address>[Reviews](/r)"
      ],
      // Both with an empty icon before the HTML, whose marker the writer writes and then takes back.
      [
        "<ul><li><h3><br></h3><i class=\"icon\"></i><address>A. Writer</address><a href=\"/r\">Reviews</a></li></ul>",
        "- ### <br><address>A. Writer</address>[Reviews](/r)"
      ],
      [
        "<ul><li><h3>Lanterns at dusk</h3><x-byline><i class=\"icon\"></i><address>A. Writer</address></x-byline>" +
        "<a href=\"/r\">Reviews</a></li></ul>",
        "- ### Lanterns at dusk<address>A. Writer</address>[Reviews](/r)"
      ],
      // First in a figure's caption, after what opens the caption's emphasis.
      [
        "<ul><li><figure><img src=\"/a.jpg\" alt=\"A lantern\"><figcaption><h3>Lanterns at dusk</h3>" +
        "<p>By A. Writer</p><div>Today</div></figcaption></figure></li></ul>",
        "- ![A lantern](/a.jpg)\n\n  *### Lanterns at dusk\n\n  By A. Writer Today*"
      ],
      // In an item that holds a line the writer wrote out of its list, as after a disclosure: the lines the writer indents
      // after it read as the paragraph's text, and would read as code after a blank line.
      [
        "<ul><li>Evening<ul><li><details><summary>Weather</summary>Wind after dawn</details><h3>Lanterns at dusk</h3><a href=\"/map\"><img src=\"/a.jpg\" alt=\"A map\"></a></li></ul></li></ul>",
        "- Evening\n  - <details><summary>Weather</summary>\n\nWind after dawn</details>\n\n### Lanterns at dusk [![A map](/a.jpg)](/map)"
      ],
      [
        "<ul><li>Evening<ul><li><details><summary>Weather</summary>Wind after dawn</details><div>Music</div><h3>Lanterns at dusk</h3><h4>Kites</h4><a href=\"/map\"><img src=\"/a.jpg\" alt=\"A map\"></a></li></ul></li></ul>",
        "- Evening\n  - <details><summary>Weather</summary>\n\nWind after dawn</details>\n\nMusic ### Lanterns at dusk #### Kites [![A map](/a.jpg)](/map)"
      ],
      [
        "<ul><li>Evening<ul><li><details><summary>Weather</summary>Wind after dawn</details><div>Music</div><br><h3>Lanterns at dusk</h3><a href=\"/map\"><img src=\"/a.jpg\" alt=\"A map\"></a></li></ul></li></ul>",
        "- Evening\n  - <details><summary>Weather</summary>\n\nWind after dawn</details>\n\nMusic  \n    ### Lanterns at dusk [![A map](/a.jpg)](/map)"
      ],
      [
        "<ul><li>Evening<ul><li><details><summary>Weather</summary>Wind after dawn</details><div>Music</div><h3>Lanterns at dusk</h3><br><a href=\"/map\"><img src=\"/a.jpg\" alt=\"A map\"></a></li></ul></li></ul>",
        "- Evening\n  - <details><summary>Weather</summary>\n\nWind after dawn</details>\n\nMusic ### Lanterns at dusk  \n    [![A map](/a.jpg)](/map)"
      ],
      [
        "<ul><li>Evening<ul><li><details><summary>Weather</summary>Wind after dawn</details><div>Music</div><h3>Lanterns at dusk</h3><ul><li><a href=\"/map\"><img src=\"/a.jpg\" alt=\"A map\"></a></li></ul></li></ul></li></ul>",
        "- Evening\n  - <details><summary>Weather</summary>\n\nWind after dawn</details>\n\nMusic ### Lanterns at dusk\n    - [![A map](/a.jpg)](/map)"
      ],
      [
        "<ul><li>Evening<ul><li><details><summary>Weather</summary>Wind after dawn</details><div>Music</div><h3>Lanterns at dusk</h3><blockquote><a href=\"/map\"><img src=\"/a.jpg\" alt=\"A map\"></a></blockquote></li></ul></li></ul>",
        "- Evening\n  - <details><summary>Weather</summary>\n\nWind after dawn</details>\n\nMusic ### Lanterns at dusk\n    > [![A map](/a.jpg)](/map)"
      ],
      [
        "<ul><li>Evening<ul><li><details><summary>Weather</summary>Wind after dawn</details><div>Music</div><blockquote><h3>Lanterns at dusk</h3></blockquote><a href=\"/map\"><img src=\"/a.jpg\" alt=\"A map\"></a></li></ul></li></ul>",
        "- Evening\n  - <details><summary>Weather</summary>\n\nWind after dawn</details>\n\nMusic\n    > ### Lanterns at dusk [![A map](/a.jpg)](/map)"
      ],
      [
        "<ul><li>Evening<ul><li><details><summary>Weather</summary>Wind after dawn</details>Music<br><h3><br></h3><br><a href=\"/map\"><img src=\"/a.jpg\" alt=\"A map\"></a></li></ul></li></ul>",
        "- Evening\n  - <details><summary>Weather</summary>\n\nWind after dawn</details>\n\nMusic  \n    ### <br>  \n    [![A map](/a.jpg)](/map)"
      ],
      [
        "<ul><li>Evening<ul><li><details><summary>Weather</summary>Wind after dawn</details><div>Music</div><h3>Lanterns at dusk</h3><br><address>A. Writer</address><a href=\"/r\">Reviews</a></li></ul></li></ul>",
        "- Evening\n  - <details><summary>Weather</summary>\n\nWind after dawn</details>\n\nMusic ### Lanterns at dusk  \n    <address>A. Writer</address>[Reviews](/r)"
      ],
      // A heading outside a list.
      [
        "<div><div>Music</div><h3>Lanterns at dusk</h3><div>By A. Writer</div></div>",
        "Music\n\n### Lanterns at dusk\n\nBy A. Writer"
      ]
    ]
    for (const [html, markdown] of cases) assert.strictEqual(markdownFromHtml(html), markdown, html)
  })

  it("keeps every link, picture and word readable around a list item's heading, in shapes where setting it apart could hide one", () => {
    // Each page, with the links and pictures a renderer reads in its Markdown without the heading set apart: set apart,
    // none of them may read as code or as raw HTML's text instead.
    const cases: ReadonlyArray<readonly [string, number, number, number]> = [
      [afterDisclosure(`<h3>Cape walk</h3>${pic}`), 1, 1, 7],
      [inItem(`<h3>Cape walk</h3><ul><li>Map</li></ul>`), 0, 0, 3],
      [inItem(`Field notes<br><h3>Cape walk</h3><br>By Dana`), 0, 0, 6],
      [inItem(`<h3>Cape walk</h3><h4></h4><span>By Dana</span>`), 0, 0, 4],
      [
        inItem(
          `<figure><figcaption><div>From the archive</div><h3>Cape at dawn</h3><div>By Dana</div></figcaption></figure>`
        ),
        0,
        0,
        8
      ],
      [inItem(`Music<br><h3>Title</h3><blockquote>Quote</blockquote>`), 0, 0, 3],
      [inItem(`<h3>Title</h3><h4><span></span></h4><div>Byline</div>`), 0, 0, 2],
      [inItem(`<h3>Title</h3><address>Byline</address>`), 0, 0, 2],
      [inItem(`<a href="/card"><div>Music</div><h3>Title</h3><div>Byline</div></a>`), 1, 0, 3],
      [afterDisclosure(`<div>Trail notes</div><h3><a href="/trail">Cape walk</a></h3>${pic}`), 2, 1, 9],
      [afterDisclosure(`<h3>Cape walk</h3><h4>Subtitle</h4>${pic}`), 1, 1, 8],
      [inItem(`<h3>Cape walk</h3><address>By Dana</address><a href="/r">Reviews</a>`), 1, 0, 5],
      [inItem(`<h3>Cape walk</h3><h4><br></h4><span>By Dana</span>`), 0, 0, 4],
      [
        inItem(
          `<figure><img src="/cape.png" alt="Trail map"><figcaption><h3>Cape at dawn</h3><p>By Dana</p></figcaption></figure>`
        ),
        0,
        1,
        5
      ],
      [inItem(`Field notes<blockquote><h3>Cape walk</h3></blockquote><p><a href="/r">Reviews</a></p>`), 1, 0, 5],
      [
        `<ol start="8"><li>Story${details}<a href="/c">Reviews</a></li><li>Music<h3>Cape walk</h3><a href="/map">Map</a></li></ol>`,
        2,
        0,
        10
      ],
      [
        inItem(`Music<h3>Title</h3><x-byline><address>By Dana</address></x-byline><a href="/reviews">Reviews</a>`),
        1,
        0,
        5
      ],
      [inItem(`<h3><br></h3><ul><li><a href="/map"><img src="/map.png" alt="Map"></a></li></ul>`), 1, 1, 0],
      [
        inItem(`<div>Music</div><h3>Title</h3><address><a href="/w">Dana</a></address>Today <a href="/c">Comments</a>`),
        1,
        0,
        5
      ],
      [afterDisclosure(`<div>Trail notes</div><h3>Cape walk</h3><br>${pic}`), 1, 1, 9],
      [inItem(`<h3>Cape walk</h3><br><address>By Dana</address><a href="/r">Reviews</a>`), 0, 0, 5],
      [inItem(`<h3>Cape walk</h3><dl><dt>Map</dt><dd>${pic}</dd></dl>`), 0, 1, 3],
      [inItem(`<h3><br></h3><address>By Dana</address><a href="/r">Reviews</a>`), 1, 0, 3],
      [
        inItem(`Field notes<blockquote><div>Conditions</div><h3>Cape walk</h3><div>By Dana</div></blockquote>`),
        0,
        0,
        7
      ],
      [inItem(`<h3>Cape walk</h3><address>By Dana</address><ul><li>${pic}</li></ul>`), 1, 1, 4],
      [inItem(`<h3>Cape walk</h3><address>${pic}</address>`), 0, 1, 2],
      [`<ul><li>Evening<ol start="10"><li>Music<h3>Cape walk</h3>${pic}</li></ol></li></ul>`, 1, 1, 4],
      [
        inItem(
          `Music<blockquote><div>Trail notes</div><h3>Cape walk</h3><div>By Dana</div></blockquote><p>More routes</p>`
        ),
        0,
        0,
        9
      ],
      [inItem(`<del>Music<h3>Cape walk</h3>By Dana</del>`), 0, 0, 5],
      [afterDisclosure(`<div>Trail notes</div><h3>Cape walk</h3><ul><li>${pic}</li></ul>`), 1, 1, 9],
      [afterDisclosure(`<div>Trail notes</div><h3>Cape walk</h3><blockquote>${pic}</blockquote>`), 1, 1, 10],
      [inItem(`<h3><br></h3><i class="icon"></i><address>By Dana</address><a href="/r">Reviews</a>`), 1, 0, 3],
      [`<ul><li>Evening<ol start="10"><li>Music</li><li>Trails<h3>Cape walk</h3>${pic}</li></ol></li></ul>`, 1, 1, 5],
      [
        inItem(
          `<h3>Cape walk</h3><div style="display:contents"><i class="icon"></i><address>By Dana</address></div><a href="/r">Reviews</a>`
        ),
        1,
        0,
        5
      ],
      [
        inItem(
          `<h3>Cape walk</h3><x-byline><i class="icon"></i><address>${pic}</address></x-byline><a href="/r">Reviews</a>`
        ),
        1,
        1,
        3
      ],
      [afterDisclosure(`<div>Trail notes</div><blockquote><h3>Cape walk</h3></blockquote>${pic}`), 1, 1, 10],
      [afterDisclosure(`Trail notes<br><h3><br></h3><br>${pic}`), 1, 1, 7],
      [
        afterDisclosure(
          `<div>Trail notes</div><h3>Cape walk</h3><br><address>By Dana</address><a href="/r">Reviews</a>`
        ),
        1,
        0,
        12
      ],
      [inItem(`<h3>Cape walk</h3><div>1. Read more</div>`), 0, 0, 4],
      // An empty heading between two words, whose marker's space was all that stood between them, and a heading's last
      // word before a link the writer writes as HTML.
      [inItem(`<div> <span>Back</span> </div> <div> <h4></h4> </div> <div>Trails</div>`), 0, 0, 2],
      [inItem(`<div> <span>Back</span> </div> <div> <h4></h4> </div> <span>Trails</span>`), 0, 0, 2],
      [`<dl><dd>${inItem(`<h5>Become a guide</h5> <a href="/guides">Learn more</a>`)}</dd></dl>`, 0, 0, 5],
      [`<dl><dd>${inItem(`<h5>Trail maps for walkers.</h5><a href="/maps">Read more</a>`)}</dd></dl>`, 0, 0, 6],
      // A heading inside a link: alone, with text, a picture or both beside it, several in one link, the link's text over
      // lines, inside emphasis, beside HTML written as is, icons or an empty element, and empty itself; outside a list,
      // in a list item, and in one after a disclosure; and in a table's cell and quotations.
      [`<a href="/card"><h3>Cape walk</h3></a>`, 1, 0, 2],
      [inItem(`<a href="/card"><h3>Cape walk</h3></a>`), 1, 0, 2],
      [`<a href="/card"><div>Trails</div><h3>Cape walk</h3><div>By Dana</div></a>`, 1, 0, 5],
      [inItem(`<a href="/card"><div>Trails</div><h3>Cape walk</h3><div>By Dana</div></a>`), 1, 0, 5],
      [afterDisclosure(`<a href="/card"><div>Trails</div><h3>Cape walk</h3><div>By Dana</div></a>`), 1, 0, 10],
      [`<a href="/card">${picture}<h3>Cape walk</h3></a>`, 1, 1, 2],
      [inItem(`<a href="/card">${picture}<h3>Cape walk</h3></a>`), 1, 1, 2],
      [afterDisclosure(`<a href="/card">${picture}<h3>Cape walk</h3></a>`), 1, 1, 7],
      [`<a href="/card">${picture}<div>Trails</div><h3>Cape walk</h3><p>By Dana</p></a>`, 1, 1, 5],
      [inItem(`<a href="/card">${picture}<div>Trails</div><h3>Cape walk</h3><p>By Dana</p></a>`), 0, 1, 5],
      [`<a href="/card"><h2>Trail notes</h2><h3>Cape walk</h3>By Dana</a>`, 1, 0, 6],
      [inItem(`<a href="/card"><h2>Trail notes</h2><h3>Cape walk</h3>By Dana</a>`), 1, 0, 6],
      [`<a href="/card">Trails<br>Today<h3>Cape walk</h3>By Dana<br>Two days ago</a>`, 1, 0, 9],
      [inItem(`<a href="/card">Trails<br>Today<h3>Cape walk</h3>By Dana<br>Two days ago</a>`), 1, 0, 9],
      [inItem(`<a href="/card"><b>Trails<h3>Cape walk</h3></b>By Dana</a>`), 1, 0, 5],
      [`<a href="/card"><i>Trails<h3>Cape walk</h3>By <b>Dana</b></i>${picture}</a>`, 1, 1, 5],
      [
        inItem(
          `<a href="/card"><i class="icon"></i><i><h3>Cape walk</h3><i class="icon"><svg></svg></i></i>By Dana</a>`
        ),
        1,
        0,
        4
      ],
      [`<b><a href="/card">Trails<h3>Cape walk</h3></a></b>`, 1, 0, 3],
      [inItem(`<a href="/card"><h3>Cape walk</h3><b><h4>Subtitle</h4></b>${picture}</a>`), 1, 1, 3],
      [inItem(`<a href="/card"><h3>Cape walk</h3><address>By Dana</address></a><a href="/r">Reviews</a>`), 2, 0, 5],
      [
        inItem(
          `<a href="/card"><i class="icon"><svg></svg></i><h3>Cape walk</h3><i class="icon"><svg></svg></i></a>By Dana`
        ),
        1,
        0,
        4
      ],
      [inItem(`<a href="/card"><h3>Cape walk</h3><span></span></a>${pic}`), 2, 1, 2],
      [`<a href="/card"><h3><br></h3>By Dana</a>`, 1, 0, 2],
      [inItem(`Trails<a href="/card"><h3><br></h3>${picture}</a>`), 1, 1, 1],
      [`<a href="/card">${picture} <dl><dt><h3>Cape walk</h3></dt><dd>By Dana</dd></dl>Trails</a>`, 1, 1, 5],
      [inItem(`<a href="/card"><h3>Cape walk</h3><dl><dt><h4>Subtitle</h4></dt><dd>By Dana</dd></dl></a>`), 1, 0, 5],
      [`<table><tr><td><a href="/card">Trails<h3>Cape walk</h3></a></td></tr></table>`, 1, 0, 3],
      [`<blockquote><a href="/card">Trails<h3>Cape walk</h3>By Dana</a></blockquote>`, 1, 0, 5],
      [
        inItem(
          `Trails<blockquote><a href="/card"><h3>Cape walk</h3>By Dana</a></blockquote><p><a href="/r">Reviews</a></p>`
        ),
        2,
        0,
        6
      ],
      [inItem(`<a href="/card"><h3>Cape walk</h3><ul><li>Full day</li><li>Coast</li></ul></a>`), 1, 0, 5],
      [
        inItem(
          `Trails<div><ul><li><a href="/card">${picture} <h3>Cape walk</h3> </a></li></ul></div><div><div>By Dana</div></div>`
        ),
        1,
        1,
        5
      ],
      // Shapes beside a heading inside a link: a code span, a code block before it or after it, a rule, paragraphs in a
      // list item, an inner list's end before the outer item's text, an element the writer writes as HTML after it, the
      // title, and a quotation, a list or a caption the link holds. Where the writer alone writes a code block or a rule
      // in a list item's link, a renderer reads the link's end as text, and as one more word: the words are the page's.
      [`<a href="/card"><h3>Cape walk</h3><code>map add</code></a>`, 1, 0, 4],
      [inItem(`<a href="/card"><h3>Cape walk</h3><code>map add</code></a>`), 1, 0, 4],
      [`<a href="/card"><pre><code>map add</code></pre><h3>Cape walk</h3><code>map add</code></a>${pic}`, 2, 1, 6],
      [`<a href="/card"><h3>Cape walk</h3><pre>map add</pre></a><a href="/r">Reviews</a>`, 0, 0, 4],
      [inItem(`<a href="/card"><h3>Cape walk</h3><pre>map add</pre></a><a href="/r">Reviews</a>`), 1, 0, 5],
      [`<a href="/card"><h3>Cape walk</h3><hr><h4>Subtitle</h4></a>`, 1, 0, 3],
      [inItem(`<a href="/card"><h3>Cape walk</h3><hr><h4>Subtitle</h4></a>`), 0, 0, 3],
      [inItem(`<a href="/card"><h3>Cape walk</h3><p>By Dana</p><p>${picture}</p></a>`), 0, 1, 5],
      [`<ul><li>Trails<ul><li><a href="/card"><h3>Cape walk</h3></a></li></ul>More routes</li></ul>`, 1, 0, 5],
      [`<a href="/card"><h3>Cape walk</h3></a><address>By Dana</address><a href="/r">Reviews</a>${picture}`, 2, 1, 5],
      [`<a href="/card" title="Trails">Trails<h3>Cape walk</h3></a>`, 1, 0, 3],
      [`<a href="/card"><blockquote><h3>Cape walk</h3></blockquote></a>`, 1, 0, 3],
      [`<a href="/card"><ul><li><h3>Cape walk</h3></li></ul></a>`, 1, 0, 2],
      [`<figure>${picture}<figcaption><a href="/card"><h3>Cape walk</h3>By Dana</a></figcaption></figure>`, 1, 1, 4],
      // A heading three list levels deep, a label repeating it, a title, a rule or a quotation ending the link before
      // an address or a link, two addresses, an address inside the link, and a code block or a rule after text in the
      // link. Where the writer alone writes the label after the heading, or a quotation's marker in the link's text, a
      // renderer reads the label twice, or the marker as a word: the words are the page's.
      [
        `<ul><li>Trails<ul><li>Coast<ul><li><a href="/card"><h3>Cape walk</h3></a></li></ul></li></ul>More routes</li></ul>`,
        1,
        0,
        6
      ],
      [`<a href="/card" aria-label="Cape walk"><h3>Cape walk</h3><p>By Dana</p></a>`, 1, 0, 4],
      [`<a href="/card" title="Trails">Trails<h3>Cape <span>walk</span></h3></a>`, 1, 0, 3],
      [
        `<a href="/card"><h3>Cape walk</h3><hr></a><address>By Dana</address><a href="/r">Reviews</a>${picture}`,
        2,
        1,
        5
      ],
      [`<a href="/card"><h3>Cape walk</h3></a><address>By Dana</address><address>By Sam</address>${pic}`, 2, 1, 6],
      [`<a href="/card"><h3>Cape walk</h3><address>By Dana</address>${picture}</a>`, 1, 1, 4],
      [`<a href="/card"><h3>Cape walk</h3><blockquote>By Dana</blockquote></a><a href="/r">Reviews</a>`, 2, 0, 5],
      [
        inItem(`<a href="/card"><h3>Cape walk</h3><blockquote>By Dana</blockquote></a><a href="/r">Reviews</a>`),
        1,
        0,
        5
      ],
      [`<a href="/card"><h3>Cape walk</h3>Trails<pre>map add</pre><code>map run</code></a>${pic}`, 2, 1, 6],
      [`<a href="/card"><h3>Cape walk</h3>Trails<hr>By Dana</a>`, 1, 0, 5],
      // An address after a heading's link that ends with an empty icon, before a linked picture, outside a list item and
      // in one.
      [`<a href="/card"><h3>Cape walk</h3><i class="icon"></i></a><address>By Dana</address>${pic}`, 2, 1, 4],
      [inItem(`<a href="/card"><h3>Cape walk</h3><i class="icon"></i></a><address>By Dana</address>${pic}`), 2, 1, 4],
      // A disclosure after a heading's link in an inner list item, before a linked picture.
      [
        `<ul><li>Trails<ul><li><a href="/card"><h3>Cape walk</h3></a>${details}${pic}</li></ul></li></ul>`,
        2,
        1,
        7
      ]
    ]
    for (const [html, links, pictures, words] of cases) {
      const markdown = markdownFromHtml(html)
      const read = linksAndPictures(markdown)
      assert.isAtLeast(read.links, links, `${html}\n${markdown}`)
      assert.isAtLeast(read.pictures, pictures, `${html}\n${markdown}`)
      assert.isAtLeast(wordsRead(markdown), words, `${html}\n${markdown}`)
    }
  })

  it("keeps apart the words beside an empty heading it takes out, and a heading's last word and HTML written as is", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      // An empty heading between two words, the writer's white space at the first one's block's end emptied: the
      // marker's space was all that stood between them, and the next block's text or inline element is spaced.
      [inItem(`<div> <span>Back</span> </div> <div> <h4></h4> </div> <div>Trails</div>`), "- Back Trails"],
      [inItem(`<div> <span>Back</span> </div> <div> <h4></h4> </div> <span>Trails</span>`), "- Back Trails"],
      // A heading's last word, then a link the writer writes as HTML inside a description list, with white space
      // between them or none: the writer's space before an inline element after a heading stays.
      [
        `<dl><dd>${inItem(`<h5>Become a guide</h5> <a href="/guides">Learn more</a>`)}</dd></dl>`,
        "<dl><dd>\n\n- ##### Become a guide <a href=\"/guides\">Learn more</a>\n\n</dd></dl>"
      ],
      [
        `<dl><dd>${inItem(`<h5>Trail maps for walkers.</h5><a href="/maps">Read more</a>`)}</dd></dl>`,
        "<dl><dd>\n\n- ##### Trail maps for walkers. <a href=\"/maps\">Read more</a>\n\n</dd></dl>"
      ]
    ]
    for (const [html, markdown] of cases) assert.strictEqual(markdownFromHtml(html), markdown, html)
  })

  it("leaves a list item's heading as the writer gives it where the page's pieces are written as written", () => {
    const html = "<ul><li><div>Music</div><h3>Lanterns at dusk</h3><div>By A. Writer</div></li></ul>"
    assert.strictEqual(markdownFromHtml(html, "asWritten"), "- Music ### Lanterns at dusk By A. Writer")
  })

  it("writes a heading inside a link as a heading that holds the link, and what stands beside it as links of their own", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      // The heading alone in the link.
      [`<a href="/t"><h3>Lanterns at dusk</h3></a>`, "### [Lanterns at dusk](/t)"],
      // A card's label before it and its byline after it, each in a block of its own, or bare text with white space.
      [
        `<a href="/t"><div>Music</div><h3>Lanterns at dusk</h3><div>By A. Writer</div></a>`,
        "[Music](/t)\n\n### [Lanterns at dusk](/t)\n\n[By A. Writer](/t)"
      ],
      [
        `<p>Field notes</p><a href="/t">Music <h3>Lanterns at dusk</h3> By A. Writer</a><p>More notes</p>`,
        "Field notes\n\n[Music](/t)\n\n### [Lanterns at dusk](/t)\n\n[By A. Writer](/t)\n\nMore notes"
      ],
      // A picture before it, and a picture and a label before it with a byline after it.
      [
        `<a href="/t"><img src="/a.jpg" alt="A lantern"><h3>Lanterns at dusk</h3></a>`,
        "[![A lantern](/a.jpg)](/t)\n\n### [Lanterns at dusk](/t)"
      ],
      [
        `<a href="/t"><img src="/a.jpg" alt="A lantern"><div>Music</div><h3>Lanterns at dusk</h3><p><b>By</b> A. Writer</p></a>`,
        "[![A lantern](/a.jpg) Music](/t)\n\n### [Lanterns at dusk](/t)\n\n[**By** A. Writer](/t)"
      ],
      // Several headings in one link, and two links that each hold one.
      [
        `<a href="/t"><h2>Field notes</h2><h3>Lanterns at dusk</h3>By A. Writer</a>`,
        "## [Field notes](/t)\n\n### [Lanterns at dusk](/t)\n\n[By A. Writer](/t)"
      ],
      [
        `<a href="/t"><h3>Lanterns at dusk</h3></a><a href="/k"><h3>Kites</h3></a>`,
        "### [Lanterns at dusk](/t)\n\n### [Kites](/k)"
      ],
      // The link's text over lines on either side of the heading.
      [
        `<a href="/t">Music<br>Today<h3>Lanterns at dusk</h3>By A. Writer<br>Two days ago</a>`,
        "[Music  \nToday](/t)\n\n### [Lanterns at dusk](/t)\n\n[By A. Writer  \nTwo days ago](/t)"
      ],
      // In list items: the heading on a line of its own at its item's indent, alone in its item or not.
      [
        `<ul><li><a href="/t"><div>Music</div><h3>Lanterns at dusk</h3><div>By A. Writer</div></a></li>` +
        `<li><a href="/k"><h3>Kites</h3></a></li></ul>`,
        "- [Music](/t)\n\n  ### [Lanterns at dusk](/t)\n\n  [By A. Writer](/t)\n- ### [Kites](/k)"
      ],
      [
        `<ul><li><a href="/t">Music<br>Today<h3>Lanterns at dusk</h3>By A. Writer<br>Two days ago</a></li></ul>`,
        "- [Music  \n  Today](/t)\n\n  ### [Lanterns at dusk](/t)\n\n  [By A. Writer  \n  Two days ago](/t)"
      ],
      [
        `<ol><li><a href="/t"><img src="/a.jpg" alt="A lantern"><h3>Lanterns at dusk</h3><span class="arrow"></span></a>` +
        `Two days ago</li></ol>`,
        "1. [![A lantern](/a.jpg)](/t)\n\n   ### [Lanterns at dusk](/t)\n\n   Two days ago"
      ],
      // In a quotation, and in a quotation inside a list item.
      [
        `<blockquote><a href="/t">Music<h3>Lanterns at dusk</h3>By A. Writer</a></blockquote>`,
        "> [Music](/t)\n>\n> ### [Lanterns at dusk](/t)\n>\n> [By A. Writer](/t)"
      ],
      [
        `<ul><li>Music<blockquote><a href="/t"><h3>Lanterns at dusk</h3>By A. Writer</a></blockquote></li></ul>`,
        "- Music\n  > ### [Lanterns at dusk](/t)\n  >\n  > [By A. Writer](/t)"
      ],
      // Each link keeps the address and the title, written as the writer writes them for any link.
      [
        `<a href="/lanterns at dusk" title="Read &quot;the story&quot;"><h3>Lanterns at dusk</h3>By A. Writer</a>`,
        "### [Lanterns at dusk](</lanterns at dusk> \"Read \\\"the story\\\"\")\n\n" +
        "[By A. Writer](</lanterns at dusk> \"Read \\\"the story\\\"\")"
      ],
      // Icons beside it that show nothing, which the writer writes as an empty emphasis, make no link of their own.
      [
        `<a href="/t"><i class="icon"><svg></svg></i><h3>Lanterns at dusk</h3><i class="icon"><svg></svg></i></a>`,
        "### [Lanterns at dusk](/t)"
      ],
      // A link after text in its list item.
      [
        `<ul><li>Music<a href="/t"><img src="/a.jpg" alt="A lantern"><h3>Lanterns at dusk</h3></a></li></ul>`,
        "- Music [![A lantern](/a.jpg)](/t)\n\n  ### [Lanterns at dusk](/t)"
      ],
      // Emphasis opened in the link around the heading closes before it and opens again after it, nested or not, in a list
      // item, and around a second heading.
      [
        `<a href="/t"><img src="/a.jpg" alt="A lantern">Read the story <i><h3>Lanterns at dusk</h3>By A. Writer</i></a>`,
        "[![A lantern](/a.jpg)Read the story](/t)\n\n### [Lanterns at dusk](/t)\n\n[*By A. Writer*](/t)"
      ],
      [
        `<a href="/t"><b>Music <i>Field<h3>Lanterns at dusk</h3>notes</i> today</b></a>`,
        "[**Music *Field***](/t)\n\n### [Lanterns at dusk](/t)\n\n[***notes* today**](/t)"
      ],
      [
        `<ul><li><a href="/t"><i><h3>Lanterns at dusk</h3>By A. Writer</i></a></li></ul>`,
        "- ### [Lanterns at dusk](/t)\n\n  [*By A. Writer*](/t)"
      ],
      [
        `<a href="/t"><i><h3>Lanterns at dusk</h3><b>By</b> A. Writer<h4>Kites</h4>Today</i></a>`,
        "### [Lanterns at dusk](/t)\n\n[***By** A. Writer*](/t)\n\n#### [Kites](/t)\n\n[*Today*](/t)"
      ],
      // Bold that closes right after the heading, in a list item and outside one: its end, written after the heading,
      // stands on no line of its own, and what follows is set apart.
      [
        `<ul><li><a href="/t"><b>Music<h3>Lanterns at dusk</h3></b>By A. Writer</a></li></ul>`,
        "- [**Music**](/t)\n\n  ### [Lanterns at dusk](/t)\n\n  [By A. Writer](/t)"
      ],
      [
        `<a href="/t"><b>Music<h3>Lanterns at dusk</h3></b>By A. Writer</a>`,
        "[**Music**](/t)\n\n### [Lanterns at dusk](/t)\n\n[By A. Writer](/t)"
      ],
      // A link that ends with its heading, last in an inner list, with the outer item's text after that list, which the
      // writer writes on the heading's line: on a line of its own at the outer item's indent.
      [
        `<ul><li>Case<div><ul><li><a href="/t"><img src="/a.jpg" alt=""> <h3>Lanterns at dusk</h3> </a></li></ul></div>` +
        `<div><div>Music</div></div></li></ul>`,
        "- Case\n  - [![](/a.jpg)](/t)\n\n    ### [Lanterns at dusk](/t)\n\n  Music"
      ],
      // The same three list levels deep: the text goes to the item it is in, at that item's indent.
      [
        `<ul><li>Case<ul><li>Music<ul><li><a href="/t"><h3>Lanterns at dusk</h3></a></li></ul></li></ul>Kites</li></ul>`,
        "- Case\n  - Music\n    - ### [Lanterns at dusk](/t)\n\n  Kites"
      ],
      // A code span after it, linked as any text is, outside a list item and in one.
      [
        `<a href="/t"><h3>Lanterns at dusk</h3><code>kite add</code></a>`,
        "### [Lanterns at dusk](/t)\n\n[`kite add`](/t)"
      ],
      [
        `<ul><li><a href="/t"><h3>Lanterns at dusk</h3><code>kite add</code></a></li></ul>`,
        "- ### [Lanterns at dusk](/t)\n\n  [`kite add`](/t)"
      ],
      // An element the writer writes as HTML right after it, outside a list item, which reads as HTML up to a blank line:
      // what follows it starts after one, after two such elements too, and after an empty icon that ends the link.
      [
        `<a href="/t"><h3>Lanterns at dusk</h3></a><address>By A. Writer</address><a href="/k">Kites</a>`,
        "### [Lanterns at dusk](/t)\n\n<address>By A. Writer</address>\n\n[Kites](/k)"
      ],
      [
        `<a href="/t"><h3>Lanterns at dusk</h3></a><address>By A. Writer</address><address>By B. Writer</address>` +
        `<a href="/k">Kites</a>`,
        "### [Lanterns at dusk](/t)\n\n<address>By A. Writer</address><address>By B. Writer</address>\n\n[Kites](/k)"
      ],
      [
        `<a href="/t"><h3>Lanterns at dusk</h3><i class="icon"></i></a><address>By A. Writer</address><a href="/k">Kites</a>` +
        `<img src="/a.jpg" alt="A lantern">`,
        "### [Lanterns at dusk](/t)\n\n<address>By A. Writer</address>\n\n[Kites](/k)![A lantern](/a.jpg)"
      ],
      // Each part keeps the link's title, as the writer gave it the whole link.
      [
        `<a href="/t" title="Music">Music<h3>News from <span>Music</span></h3></a>`,
        "[Music](/t \"Music\")\n\n### [News from Music](/t \"Music\")"
      ],
      // The label the writer gives a link whose text is all in blocks, its `aria-label` or title: the heading's own text,
      // as the page gives it, goes, as it would stand twice, and other text stays, a link of its own.
      [`<a href="/t" aria-label="Lanterns at dusk"><h3>Lanterns at dusk</h3></a>`, "### [Lanterns at dusk](/t)"],
      [
        `<a href="/t" aria-label="Lanterns at dusk"><h3>Lanterns at dusk</h3><p>By A. Writer</p></a>`,
        "### [Lanterns at dusk](/t)\n\n[By A. Writer](/t)"
      ],
      [
        `<a href="/t" aria-label="Lanterns at dusk"><h3><em>Lanterns at dusk</em></h3></a>`,
        "### [*Lanterns at dusk*](/t)"
      ],
      [`<a href="/t" aria-label="Kites [new]"><h3>Kites [new]</h3></a>`, "### [Kites \\[new\\]](/t)"],
      [
        `<a href="/t" aria-label="Read the story"><h3>Lanterns at dusk</h3></a>`,
        "### [Lanterns at dusk](/t)\n\n[Read the story](/t)"
      ],
      // A label whose text differs from the heading's by an underscore, an asterisk or the text of a code span stays; one
      // with the heading's underscore goes.
      [`<a href="/t" aria-label="Kite_lines"><h3>Kitelines</h3></a>`, "### [Kitelines](/t)\n\n[Kite\\_lines](/t)"],
      [
        `<a href="/t" aria-label="Open kite_lines"><h3>Open kitelines</h3></a>`,
        "### [Open kitelines](/t)\n\n[Open kite\\_lines](/t)"
      ],
      [`<a href="/t" aria-label="Kites*"><h3>Kites</h3></a>`, "### [Kites](/t)\n\n[Kites\\*](/t)"],
      [
        `<a href="/t" aria-label="Open /kites"><h3>Open <code>~/kites</code></h3></a>`,
        "### [Open `~/kites`](/t)\n\n[Open /kites](/t)"
      ],
      [`<a href="/t" aria-label="kite_lines"><h3>kite_lines</h3></a>`, "### [kite\\_lines](/t)"],
      // A line break in the heading parts its words: a label that runs them together stays, one with a space goes.
      [`<a href="/t" aria-label="KiteLines"><h3>Kite<br>Lines</h3></a>`, "### [Kite<br>Lines](/t)\n\n[KiteLines](/t)"],
      [`<a href="/t" aria-label="Kite lines"><h3>Kite<br>lines</h3></a>`, "### [Kite<br>lines](/t)"],
      // An empty heading, which shows nothing, goes, and the link reads on as it did.
      [`<a href="/t">Music<h3><br></h3>By A. Writer</a>`, "[Music By A. Writer](/t)"],
      [`<a href="/t" title="Kites">Kites<h3><br></h3></a>`, "[Kites](/t \"Kites\")"],
      // First in a nested ordered list that is first in an item of a list starting past 1.
      [
        `<ol start="10"><li><ol start="10"><li><a href="/t"><h3>Lanterns at dusk</h3><img src="/a.jpg" alt="A lantern">` +
        `</a></li></ol></li></ol>`,
        "10.\n    10. ### [Lanterns at dusk](/t)\n\n        [![A lantern](/a.jpg)](/t)"
      ],
      [
        `<a href="/t"><h2>Field notes</h2><h3><i></i></h3>By A. Writer</a>`,
        "## [Field notes](/t)\n\n[By A. Writer](/t)"
      ],
      // The last part of the link, after the heading, keeps the title where its last text is the title's words.
      [
        `<a href="/t" title="Kites"><h3>Kites</h3><p>Read about <span>Kites</span></p></a>`,
        "### [Kites](/t \"Kites\")\n\n[Read about Kites](/t \"Kites\")"
      ]
    ]
    for (const [html, markdown] of cases) assert.strictEqual(markdownFromHtml(html), markdown, html)
  })

  it("writes an element the writer writes as HTML after a heading's link in a list item on a line of its own, but a disclosure", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      // After a heading's link that ends its list item, the outer item's element at the outer item's indent, apart from
      // the heading; and after one in the same item, with an empty icon after the heading or none.
      [
        `<ul><li>Music<ul><li><a href="/t"><h3>Lanterns at dusk</h3></a></li></ul><address>By A. Writer</address>` +
        `<a href="/k">Kites</a></li></ul>`,
        "- Music\n  - ### [Lanterns at dusk](/t)\n\n  <address>By A. Writer</address>\n\n  [Kites](/k)"
      ],
      [
        `<ul><li><a href="/t"><h3>Lanterns at dusk</h3></a><address>By A. Writer</address><a href="/k">Kites</a></li></ul>`,
        "- ### [Lanterns at dusk](/t)\n\n  <address>By A. Writer</address>\n\n  [Kites](/k)"
      ],
      [
        `<ul><li><a href="/t"><h3>Lanterns at dusk</h3><i class="icon"></i></a><address>By A. Writer</address>` +
        `<a href="/k">Kites</a></li></ul>`,
        "- ### [Lanterns at dusk](/t)\n\n  <address>By A. Writer</address>\n\n  [Kites](/k)"
      ],
      // A disclosure, whose body the writer writes out of the list, stays as the writer gives it, in the heading's item,
      // an inner one, and the outer item after an inner list.
      [
        `<ul><li><a href="/t"><h3>Lanterns at dusk</h3></a><details><summary>Weather</summary>Wind after dawn</details>` +
        `<a href="/k">Kites</a></li></ul>`,
        "- ### [Lanterns at dusk](/t)<details><summary>Weather</summary>\n\nWind after dawn</details>\n\n[Kites](/k)"
      ],
      [
        `<ul><li>Outer<ul><li><a href="/t"><h3>Lanterns at dusk</h3></a><details><summary>Weather</summary>` +
        `Wind after dawn</details><a href="/k">Kites</a><img src="/a.jpg" alt="A lantern"></li></ul></li></ul>`,
        "- Outer\n  - ### [Lanterns at dusk](/t)<details><summary>Weather</summary>\n\nWind after dawn</details>\n\n" +
        "[Kites](/k)![A lantern](/a.jpg)"
      ],
      [
        `<ul><li>Music<ul><li><a href="/t"><h3>Lanterns at dusk</h3></a></li></ul><details><summary>Weather</summary>` +
        `Wind after dawn</details><a href="/k">Kites</a></li></ul>`,
        "- Music\n  - ### [Lanterns at dusk](/t)<details><summary>Weather</summary>\n\nWind after dawn</details>\n\n" +
        "[Kites](/k)"
      ],
      // The same after a heading that is in no link stays as the writer gives it, on the heading's line.
      [
        `<ul><li>Music<ul><li><h3>Lanterns at dusk</h3></li></ul><address>By A. Writer</address><a href="/k">Kites</a>` +
        `</li></ul>`,
        "- Music\n  - ### Lanterns at dusk<address>By A. Writer</address>[Kites](/k)"
      ]
    ]
    for (const [html, markdown] of cases) assert.strictEqual(markdownFromHtml(html), markdown, html)
  })

  it("leaves a link holding a heading as the writer gives it where the link holds a block, in a table's cell, inside emphasis, and as written", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      // A table's cell, which holds no heading in Markdown.
      [
        `<table><tr><td><a href="/t">Music<h3>Lanterns at dusk</h3></a></td></tr></table>`,
        "| [Music<h3>Lanterns at dusk</h3>](/t) |\n| --- |"
      ],
      // Inside emphasis opened outside the link, whose markers a blank line would leave unpaired.
      [`<b><a href="/t">Music<h3>Lanterns at dusk</h3></a></b>`, "**[Music<h3>Lanterns at dusk</h3>](/t)**"],
      // A link that holds what the writer writes as a block of its own, which a link's text cannot hold, before the
      // heading or after it: a code block, a rule, a quotation, a list, a table, an element it writes as HTML, or a
      // blank line, as between a list item's paragraphs.
      [
        `<a href="/t"><pre>kite add</pre><h3>Lanterns at dusk</h3></a>`,
        "[```\nkite add\n```<h3>Lanterns at dusk</h3>](/t)"
      ],
      [
        `<a href="/t"><h3>Lanterns at dusk</h3><pre>kite add</pre>By A. Writer</a>`,
        "[<h3>Lanterns at dusk</h3>```\nkite add\n``` By A. Writer](/t)"
      ],
      [
        `<a href="/t"><h3>Lanterns at dusk</h3><hr><h4>Kites</h4></a>`,
        "[<h3>Lanterns at dusk</h3>---<h4>Kites</h4>](/t)"
      ],
      [
        `<ul><li><a href="/t">Music<hr><h3>Lanterns at dusk</h3></a></li></ul>`,
        "- [Music\n\n  ---\n\n  <h3>Lanterns at dusk</h3>](/t)"
      ],
      [`<a href="/t"><blockquote><h3>Lanterns at dusk</h3></blockquote></a>`, "[> <h3>Lanterns at dusk</h3>](/t)"],
      [
        `<a href="/t"><h3>Lanterns at dusk</h3><blockquote>Calm seas</blockquote><p>By A. Writer</p></a>`,
        "[<h3>Lanterns at dusk</h3>> Calm seas By A. Writer](/t)"
      ],
      [`<a href="/t"><ul><li><h3>Lanterns at dusk</h3></li></ul></a>`, "[- <h3>Lanterns at dusk</h3>](/t)"],
      [
        `<ul><li><a href="/j"><h3>Harbor pilot</h3><ul><li>Full time</li><li>Coast</li></ul></a></li></ul>`,
        "- [<h3>Harbor pilot</h3>  - Full time  - Coast](/j)"
      ],
      [
        `<a href="/t"><h3>Lanterns at dusk</h3><table><tr><td>Dusk</td></tr></table></a>`,
        "[<h3>Lanterns at dusk</h3>\n\n| Dusk |\n| --- |](/t)"
      ],
      [
        `<a href="/t"><h3>Lanterns at dusk</h3><address>By A. Writer</address><img src="/a.jpg" alt="A lantern"></a>`,
        "[<h3>Lanterns at dusk</h3><address>By A. Writer</address>![A lantern](/a.jpg)](/t)"
      ],
      [
        `<ul><li><a href="/t"><h3>Lanterns at dusk</h3><p>By A. Writer</p><p><img src="/a.jpg" alt="A lantern"></p></a>` +
        `</li></ul>`,
        "- [<h3>Lanterns at dusk</h3>\n\n  By A. Writer\n\n  ![A lantern](/a.jpg)](/t)"
      ],
      // A figure's caption the link is in.
      [
        `<figure><figcaption><a href="/t"><h3>Lanterns at dusk</h3>By A. Writer</a></figcaption></figure>`,
        "*[<h3>Lanterns at dusk</h3>By A. Writer](/t)*"
      ],
      // Inside a description list, which the writer writes as HTML, with any link inside it.
      [
        `<a href="/t"><img src="/a.jpg" alt="A lantern"> <dl><dt><h3>Lanterns at dusk</h3></dt><dd>By A. Writer</dd></dl></a>`,
        "[![A lantern](/a.jpg) <dl><dt><h3>Lanterns at dusk</h3></dt><dd>By A. Writer</dd></dl>](/t)"
      ],
      // In a list item that holds a line the writer wrote out of its list, where a blank line would make the lines the
      // writer indents after it read as code.
      [
        `<ul><li>Outer<ul><li><details><summary>Weather</summary>Wind after dawn</details>` +
        `<a href="/t">Music<h3>Lanterns at dusk</h3></a></li></ul></li></ul>`,
        "- Outer\n  - <details><summary>Weather</summary>\n\nWind after dawn</details>\n\n" +
        "[Music<h3>Lanterns at dusk</h3>](/t)"
      ]
    ]
    for (const [html, markdown] of cases) assert.strictEqual(markdownFromHtml(html), markdown, html)
    assert.strictEqual(
      markdownFromHtml(`<a href="/t">Music<h3>Lanterns at dusk</h3>By A. Writer</a>`, "asWritten"),
      "[Music<h3>Lanterns at dusk</h3>By A. Writer](/t)"
    )
  })

  it("leaves joined what a page shows joined, and the rest as the writer gives it", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      // A word split across inline elements, as a model name and its suffix letter.
      ["<ul><li><span>No. 1</span><span>B</span></li></ul>", "- No. 1B"],
      ["<ul><li><div>Seed tray No. 1<span>B</span></div></li></ul>", "- Seed tray No. 1B"],
      // A block the page hides draws nothing, and parts nothing.
      ["<ul><li><span>Seed tray No. 1</span><div hidden></div><span>B</span></li></ul>", "- Seed tray No. 1B"],
      ["<ul><li><span>Seed tray No. 1</span><dialog></dialog><span>B</span></li></ul>", "- Seed tray No. 1B"],
      [
        "<ul><li><span>Seed tray No. 1</span><div style=\"display: none\"></div><span>B</span></li></ul>",
        "- Seed tray No. 1B"
      ],
      // Nor does any block inside one, and a `display` marked important wins over a later one.
      [
        "<ul><li><span>Seed tray No. 1</span><div hidden><div></div></div><span>B</span></li></ul>",
        "- Seed tray No. 1B"
      ],
      [
        "<ul><li><span>Seed tray No. 1</span><dialog><div></div></dialog><span>B</span></li></ul>",
        "- Seed tray No. 1B"
      ],
      [
        "<ul><li><span>Seed tray No. 1</span><span style=\"display:none\"><div></div></span><span>B</span></li></ul>",
        "- Seed tray No. 1B"
      ],
      [
        "<ul><li><span>Seed tray No. 1</span><div style=\"display:none !important; display:block\"></div><span>B</span></li></ul>",
        "- Seed tray No. 1B"
      ],
      [
        "<ul><li><span>Seed tray No. 1</span><div style=\"display:none!important;display:block\"></div><span>B</span></li></ul>",
        "- Seed tray No. 1B"
      ],
      // A comment in the style reads as nothing; and an empty hidden block inside a hidden tab that writes text.
      [
        "<ul><li><span>Seed tray No. 1</span><div style=\"display: none /* until loaded */\"></div><span>B</span></li></ul>",
        "- Seed tray No. 1B"
      ],
      [
        "<ul><li><span>Seed tray No. 1</span><div style=\"display:/* placeholder */none !important; display:block\"></div><span>B</span></li></ul>",
        "- Seed tray No. 1B"
      ],
      [
        "<ul><li><div hidden><span>Seed tray No. 1</span><div hidden></div><span>B</span></div></li></ul>",
        "- Seed tray No. 1B"
      ],
      // A block whose own `display` draws no box of its own, or one inline with the text around it.
      [
        "<ul><li><span>Seed tray No. 1</span><div style=\"display:contents\"><span>B</span></div></li></ul>",
        "- Seed tray No. 1B"
      ],
      [
        "<ul><li><span>Seed tray No. 1</span><div style=\"display: inline-block\"><span>B</span></div></li></ul>",
        "- Seed tray No. 1B"
      ],
      // A block inside such a box parts nothing outside it, before the box or after it.
      [
        "<ul><li><span>Seed tray No. 1</span><div style=\"display:inline-block\"><div><span>B</span></div></div></li></ul>",
        "- Seed tray No. 1B"
      ],
      [
        "<ul><li><span>Seed tray No. </span><span style=\"display: inline-flex\"><div>1</div></span><span>B</span></li></ul>",
        "- Seed tray No. 1B"
      ],
      [
        "<ul><li><span>Seed tray No. 1</span><div style=\"display: inline flow-root\"><div><span>B</span></div></div></li></ul>",
        "- Seed tray No. 1B"
      ],
      // The first text in a bold block that starts with a comma, and a rule, which the writer puts on lines of its own,
      // inside a list item and inside a `<pre>` there.
      ["<ul><li><div>Lindwick</div><div><b>, trusted seller</b></div></li></ul>", "- Lindwick**, trusted seller**"],
      ["<ul><li><div>Pickup</div><hr><span>Weekdays</span></li></ul>", "- Pickup\n\n  ---\n\n  Weekdays"],
      [
        "<ul><li><pre>Pickup instructions<hr></pre><span>Weekdays</span></li></ul>",
        "- ```\n  Pickup instructions\n\n  ---\n  ```\n\n  Weekdays"
      ],
      // An HTML tag the writer gives as written, and a code fence after a caption's block, its two fences alike.
      [
        "<table><tr><td>Policy:<br><a href=\"https://example.test/p\">https://example.test/p</a></td></tr></table>",
        "| Policy:<br><https://example.test/p> |\n| --- |"
      ],
      [
        "<figure><figcaption><div>Seed tray</div><a href=\"/x\"><pre><code>npm install</code></pre></a></figcaption></figure>",
        "*Seed tray [```\nnpm install\n```](/x)*"
      ],
      // What follows a word with no space before it, as a comma or a colon, as the writer gives it after a block.
      ["<ul><li><div>Seed tray</div><div><span>, in stock</span></div></li></ul>", "- Seed tray, in stock"],
      ["<ul><li><div>Seed tray</div><span>:</span><span> in stock</span></li></ul>", "- Seed tray: in stock"],
      // What opens an inline element, as a link's text, gets no space after it.
      [
        "<ul><li><div>Lindwick</div><div><a href=\"/seller\">Trusted seller</a></div></li></ul>",
        "- Lindwick [Trusted seller](/seller)"
      ],
      // Blocks outside a list item, each on lines of its own, and inline elements inside a paragraph.
      ["<div><div>Lindwick</div></div><div><div><span>Trusted seller</span></div></div>", "Lindwick\n\nTrusted seller"],
      ["<p>One <b>two</b> three.</p><p><span>Four</span></p>", "One **two** three.\n\nFour"],
      // A line break, nested lists, a quotation, and code, which is left as written.
      ["<ul><li>Line one<br><span>Line two</span></li></ul>", "- Line one  \n  Line two"],
      ["<ul><li><div>Parent</div><ul><li><span>Child</span></li></ul></li></ul>", "- Parent\n  - Child"],
      ["<blockquote><div>One</div><div><span>Two</span></div></blockquote>", "> One\n>\n> Two"],
      ["<ul><li><div>Run</div><div><code>npm</code></div></li></ul>", "- Run `npm`"],
      ["<pre><code>one<span>two</span></code></pre>", "```\nonetwo\n```"]
    ]
    for (const [html, markdown] of cases) assert.strictEqual(markdownFromHtml(html), markdown, html)
  })
})
