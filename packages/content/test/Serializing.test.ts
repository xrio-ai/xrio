// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import { childrenOf, isComment, isElement, isText, parseDocument } from "../src/Parsing.ts"
import { serialize } from "../src/Serializing.ts"

/** A node and all under it: each element's namespace, name and attributes, and each text and comment as it is. */
type Tree = string | ReadonlyArray<unknown>
const treeOf = (node: Node): Tree => {
  if (isText(node)) return node.data
  if (isComment(node)) return ["#comment", node.data]
  if (!isElement(node)) return [node.nodeName, childrenOf(node).map(treeOf)]
  const attributes = [...node.attributes].map((attribute) => [attribute.name, attribute.value])
  return [node.namespaceURI, node.localName, attributes, childrenOf(node).map(treeOf)]
}

/**
 * Text as a page writes it, escaped so that a parser reads it as `text` and
 * not as markup. A carriage return is written as a character reference, the
 * one way a page can keep it, since a parser reads a written one as a line
 * feed.
 */
const escapeForPage = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll("\"", "&quot;").replaceAll("\r", "&#13;")

/** Text that looks like markup, character references and the ends of the elements it sits in, or any text. */
const MarkupLikeText = Schema.Array(
  Schema.Union([
    Schema.String,
    Schema.Literals([
      "<",
      ">",
      "&",
      "\"",
      "'",
      "\u00a0",
      "\n",
      "\r",
      "</title>",
      "</textarea>",
      "<p>",
      "&lt;",
      "&amp;",
      "&nbsp;",
      "<!--",
      "-->",
      "Leak"
    ])
  ])
).pipe(Arbitrary.schema, Arbitrary.map((parts) => parts.join("")))

/** The tree a second parse reads from `document` written out. */
const reparsed = (document: Document, scripting: boolean): Tree =>
  treeOf(parseDocument(serialize(document, { scripting }), { scripting }))

describe("serialize", () => {
  it.prop(
    "writes what a second parse reads back as the same tree, for any text in <title>, <textarea> and attributes",
    [MarkupLikeText, MarkupLikeText, MarkupLikeText, Schema.Boolean],
    ([title, textarea, attribute, scripting]) => {
      const html = `<!DOCTYPE html><title>${escapeForPage(title)}</title><p data-value="${escapeForPage(attribute)}">` +
        `<textarea>${escapeForPage(textarea)}</textarea><pre>${escapeForPage(textarea)}</pre>`
      const document = parseDocument(html, { scripting })
      assert.deepStrictEqual(reparsed(document, scripting), treeOf(document), html)
    }
  )

  it("writes escaped markup in a <title> or <textarea> so that none of it becomes an element", () => {
    const html = `<title>&lt;/title&gt;&lt;p&gt;Leak</title><textarea>&lt;/textarea&gt;&lt;b&gt;Bold</textarea>`
    const document = parseDocument(html, { scripting: true })
    const again = parseDocument(serialize(document, { scripting: true }), { scripting: true })
    assert.isNull(again.querySelector("p, b"))
    assert.strictEqual(again.querySelector("title")?.textContent, "</title><p>Leak")
    assert.strictEqual(again.querySelector("textarea")?.textContent, "</textarea><b>Bold")
  })

  it("keeps a carriage return a page wrote as a character reference, in text and attributes", () => {
    const html = `<title>A&#13;B</title><p data-value="C&#13;&#10;D"><textarea>E&#13;F</textarea>`
    const document = parseDocument(html, { scripting: true })
    assert.strictEqual(document.querySelector("title")?.textContent, "A\rB")
    assert.deepStrictEqual(reparsed(document, true), treeOf(document))
  })

  it("writes a page of 150,000 sibling elements", () => {
    const document = parseDocument("<p>x</p>".repeat(150_000), { scripting: true })
    assert.strictEqual(
      parseDocument(serialize(document, { scripting: true }), { scripting: true }).querySelectorAll("p").length,
      150_000
    )
  })

  it("writes the text of a script, style and the other raw text elements as it is", () => {
    const html = `<script>if (a < b && c > d) {}</script><style>a > b {}</style><xmp>&lt;b&gt;</xmp>` +
      `<iframe>&amp;</iframe><noembed>&lt;</noembed><noframes>&gt;</noframes>`
    const document = parseDocument(html, { scripting: true })
    assert.deepStrictEqual(reparsed(document, true), treeOf(document))
  })

  it("keeps the line feed that starts a <pre>, <textarea> or <listing>, which a parser drops after the start tag", () => {
    const html = `<pre>\n\nOne</pre><textarea>\n\nTwo</textarea><listing>\n\nThree</listing>`
    const document = parseDocument(html, { scripting: true })
    assert.deepStrictEqual(reparsed(document, true), treeOf(document))
  })

  it("keeps a page read in quirks mode in quirks mode when asked, and writes <!DOCTYPE html> otherwise", () => {
    const html = `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN"><p>Intro<table></table>After</p>`
    const document = parseDocument(html, { scripting: true })
    const kept = serialize(document, { scripting: true, keepQuirksMode: true })
    assert.deepStrictEqual(treeOf(parseDocument(kept, { scripting: true })), treeOf(document))
    assert.isTrue(serialize(document, { scripting: true }).startsWith("<!DOCTYPE html><html>"))
  })

  it("ends a <plaintext> in a <noscript> with the <noscript>, for a parser that runs scripts", () => {
    // Such a parser reads a `<noscript>` as its text up to `</noscript>`, so
    // that a `<plaintext>` in it ends there, and the page goes on.
    const html = `<noscript><div><plaintext>a &lt;b&gt;</noscript><p>After</p>`
    const document = parseDocument(html, { scripting: true })
    assert.isNotNull(document.querySelector("noscript div plaintext"))
    assert.deepStrictEqual(reparsed(document, true), treeOf(document))
  })

  it("ends with a <plaintext> in a <noscript>, for a parser that runs no script", () => {
    // Such a parser reads a `<noscript>` as elements, so a `<plaintext>` in
    // it takes the rest of the page as its text.
    const document = parseDocument(`<body><noscript><plaintext>a</noscript><p>b</p>`, { scripting: false })
    assert.deepStrictEqual(reparsed(document, false), treeOf(document))
  })

  it("writes an element in <math> named as an HTML one as MathML's, which a parser makes it", () => {
    // MathML has none of these, so only a malformed page has one; linkedom
    // gives every element outside SVG the HTML namespace, so where it sits
    // tells them apart.
    for (
      const html of [
        `<math><style>&lt;/math&gt;&lt;meta http-equiv="refresh" content="0"&gt;</style></math>`,
        `<math><xmp>&lt;/math&gt;&lt;p&gt;Leak</xmp><iframe>&lt;b&gt;</iframe></math>`,
        `<math><plaintext>x</plaintext></math><p>After</p>`,
        `<p>Intro</p><math><mi>a</mi><wbr><mi>b</mi></math><p>After</p>`,
        `<math><textarea>\nx</textarea></math>`,
        // At a text integration point, a parser makes them HTML's again,
        // but for `<mglyph>` and `<malignmark>`.
        `<math><mi><xmp>&lt;b&gt;</xmp><wbr><mglyph><xmp>&lt;b&gt;</xmp></mglyph></mi></math>`,
        `<math><annotation-xml encoding="text/html"><xmp>&lt;b&gt;</xmp></annotation-xml></math>`,
        `<math><annotation-xml><xmp>&lt;b&gt;</xmp></annotation-xml></math>`,
        `<svg><foreignObject><math><xmp>&lt;b&gt;</xmp></math><xmp>&lt;i&gt;</xmp></foreignObject></svg>`
      ]
    ) {
      const document = parseDocument(html, { scripting: true })
      assert.deepStrictEqual(reparsed(document, true), treeOf(document), html)
    }
  })

  it("ends with the text of a <plaintext>, leaving out what follows it, which no HTML can express", () => {
    // A parser moves the `<plaintext>` out of the table, before it, and
    // reads everything after its start tag as its text: the table, with the
    // cell written before the `<plaintext>`, follows it.
    const document = parseDocument(`<table><tr><td>Cell</td><plaintext>a &lt;b&gt;`, { scripting: true })
    assert.isNotNull(document.querySelector("plaintext + table td"))
    assert.deepStrictEqual(
      treeOf(parseDocument(serialize(document, { scripting: true }), { scripting: true })),
      treeOf(parseDocument(`<plaintext>a &lt;b&gt;`, { scripting: true }))
    )
  })

  it("writes what a <noscript> holds as the elements and text the tree holds there", () => {
    // With scripting, a parser reads `<noscript>` as it is written, and the
    // tree holds what it holds read again as markup: the text it ends with
    // stays text.
    const html = `<noscript><b>Bold</b> &lt;/noscript&gt;&lt;i&gt;</noscript>`
    const document = parseDocument(html, { scripting: true })
    assert.deepStrictEqual(reparsed(document, true), treeOf(document))
  })

  it("writes SVG and MathML elements and attributes with their own names, and templates with their content", () => {
    const html = `<!--before--><svg viewBox="0 0 1 1"><foreignObject><p>x</p></foreignObject>` +
      `<a xlink:href="#u"/></svg><math><mi>x</mi></math><template><td>Cell</td></template>`
    const document = parseDocument(html, { scripting: true })
    assert.deepStrictEqual(reparsed(document, true), treeOf(document))
  })
})
