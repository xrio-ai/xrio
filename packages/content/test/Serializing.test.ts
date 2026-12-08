// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import { jsonLength } from "../src/JsonLength.ts"
import { childrenOf, isComment, isElement, isText } from "../src/Parsing.ts"
import { serialize, serializeWithin } from "../src/Serializing.ts"
import { parsed } from "./Parsed.ts"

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
  treeOf(parsed(serialize(document, { scripting }), { scripting }))

describe("serialize", () => {
  it.prop(
    "writes what a second parse reads back as the same tree, for any text in <title>, <textarea> and attributes",
    [MarkupLikeText, MarkupLikeText, MarkupLikeText, Schema.Boolean],
    ([title, textarea, attribute, scripting]) => {
      const html = `<!DOCTYPE html><title>${escapeForPage(title)}</title><p data-value="${escapeForPage(attribute)}">` +
        `<textarea>${escapeForPage(textarea)}</textarea><pre>${escapeForPage(textarea)}</pre>`
      const document = parsed(html, { scripting })
      assert.deepStrictEqual(reparsed(document, scripting), treeOf(document), html)
    }
  )

  it("writes escaped markup in a <title> or <textarea> so that none of it becomes an element", () => {
    const html = `<title>&lt;/title&gt;&lt;p&gt;Leak</title><textarea>&lt;/textarea&gt;&lt;b&gt;Bold</textarea>`
    const document = parsed(html, { scripting: true })
    const again = parsed(serialize(document, { scripting: true }), { scripting: true })
    assert.isNull(again.querySelector("p, b"))
    assert.strictEqual(again.querySelector("title")?.textContent, "</title><p>Leak")
    assert.strictEqual(again.querySelector("textarea")?.textContent, "</textarea><b>Bold")
  })

  it("keeps a carriage return a page wrote as a character reference, in text and attributes", () => {
    const html = `<title>A&#13;B</title><p data-value="C&#13;&#10;D"><textarea>E&#13;F</textarea>`
    const document = parsed(html, { scripting: true })
    assert.strictEqual(document.querySelector("title")?.textContent, "A\rB")
    assert.deepStrictEqual(reparsed(document, true), treeOf(document))
  })

  it("writes a page of 150,000 sibling elements", () => {
    const document = parsed("<p>x</p>".repeat(150_000), { scripting: true })
    assert.strictEqual(
      parsed(serialize(document, { scripting: true }), { scripting: true }).querySelectorAll("p").length,
      150_000
    )
  })

  it("writes the text of a script, style and the other raw text elements as it is", () => {
    const html = `<script>if (a < b && c > d) {}</script><style>a > b {}</style><xmp>&lt;b&gt;</xmp>` +
      `<iframe>&amp;</iframe><noembed>&lt;</noembed><noframes>&gt;</noframes>`
    const document = parsed(html, { scripting: true })
    assert.deepStrictEqual(reparsed(document, true), treeOf(document))
  })

  it("keeps the line feed that starts a <pre>, <textarea> or <listing>, which a parser drops after the start tag", () => {
    const html = `<pre>\n\nOne</pre><textarea>\n\nTwo</textarea><listing>\n\nThree</listing>`
    const document = parsed(html, { scripting: true })
    assert.deepStrictEqual(reparsed(document, true), treeOf(document))
  })

  it("keeps a page read in quirks mode in quirks mode when asked, and writes <!DOCTYPE html> otherwise", () => {
    const html = `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN"><p>Intro<table></table>After</p>`
    const document = parsed(html, { scripting: true })
    const kept = serialize(document, { scripting: true, keepQuirksMode: true })
    assert.deepStrictEqual(treeOf(parsed(kept, { scripting: true })), treeOf(document))
    assert.isTrue(serialize(document, { scripting: true }).startsWith("<!DOCTYPE html><html>"))
  })

  it("ends a <plaintext> in a <noscript> with the <noscript>, for a parser that runs scripts", () => {
    // Such a parser reads a `<noscript>` as its text up to `</noscript>`, so
    // that a `<plaintext>` in it ends there, and the page goes on.
    const html = `<noscript><div><plaintext>a &lt;b&gt;</noscript><p>After</p>`
    const document = parsed(html, { scripting: true })
    assert.isNotNull(document.querySelector("noscript div plaintext"))
    assert.deepStrictEqual(reparsed(document, true), treeOf(document))
  })

  it("ends with a <plaintext> in a <noscript>, for a parser that runs no script", () => {
    // Such a parser reads a `<noscript>` as elements, so a `<plaintext>` in
    // it takes the rest of the page as its text.
    const document = parsed(`<body><noscript><plaintext>a</noscript><p>b</p>`, { scripting: false })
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
      const document = parsed(html, { scripting: true })
      assert.deepStrictEqual(reparsed(document, true), treeOf(document), html)
    }
  })

  it("ends with the text of a <plaintext>, leaving out what follows it, which no HTML can express", () => {
    // A parser moves the `<plaintext>` out of the table, before it, and
    // reads everything after its start tag as its text: the table, with the
    // cell written before the `<plaintext>`, follows it.
    const document = parsed(`<table><tr><td>Cell</td><plaintext>a &lt;b&gt;`, { scripting: true })
    assert.isNotNull(document.querySelector("plaintext + table td"))
    assert.deepStrictEqual(
      treeOf(parsed(serialize(document, { scripting: true }), { scripting: true })),
      treeOf(parsed(`<plaintext>a &lt;b&gt;`, { scripting: true }))
    )
  })

  it("writes what a <noscript> holds as the elements and text the tree holds there", () => {
    // With scripting, a parser reads `<noscript>` as it is written, and the
    // tree holds what it holds read again as markup: the text it ends with
    // stays text.
    const html = `<noscript><b>Bold</b> &lt;/noscript&gt;&lt;i&gt;</noscript>`
    const document = parsed(html, { scripting: true })
    assert.deepStrictEqual(reparsed(document, true), treeOf(document))
  })

  it("writes SVG and MathML elements and attributes with their own names, and templates with their content", () => {
    const html = `<!--before--><svg viewBox="0 0 1 1"><foreignObject><p>x</p></foreignObject>` +
      `<a xlink:href="#u"/></svg><math><mi>x</mi></math><template><td>Cell</td></template>`
    const document = parsed(html, { scripting: true })
    assert.deepStrictEqual(reparsed(document, true), treeOf(document))
  })
})

describe("serializeWithin", () => {
  const options = { scripting: false }

  // Each case's last part is the one counted, so that nothing written after
  // it covers a count that runs long: a text holding every escape text has,
  // and the characters JSON escapes; and a void element whose attributes
  // hold every escape an attribute has, and those characters too.
  const lastText = () =>
    parsed(`<!doctype html><body><p>a &amp; b &lt; c &gt; d \u00a0 &#13; "e" \\ \u0001 \ud83d\ude00`, options)
      .querySelector("p")
  const lastAttributes = () =>
    parsed(
      `<!doctype html><body><div><img title='a"b&amp;c\u00a0<>&#13;' alt="\\ \u0001 \ud83d\ude00"></div>`,
      options
    ).querySelector("div")

  it("writes a part counted last at exactly its length as the bound, in characters, and not one character shorter", () => {
    for (const element of [lastText(), lastAttributes()]) {
      assert.isTrue(element !== null)
      if (element === null) continue
      const whole = serialize(element, options)
      assert.strictEqual(serializeWithin(element, options, whole.length), whole)
      assert.isUndefined(serializeWithin(element, options, whole.length - 1))
    }
  })

  it("writes a part counted last at exactly its length as JSON writes it, and not one character shorter", () => {
    for (const element of [lastText(), lastAttributes()]) {
      assert.isTrue(element !== null)
      if (element === null) continue
      const whole = serialize(element, options)
      const asJson = jsonLength(whole) - 2
      assert.isAbove(asJson, whole.length)
      assert.strictEqual(serializeWithin(element, options, asJson, "json"), whole)
      assert.isUndefined(serializeWithin(element, options, asJson - 1, "json"))
    }
  })

  it("counts as JSON when asked: 100 control characters fit 300 in characters and not as JSON", () => {
    const document = parsed(`<!doctype html><body><p>${"\u0001".repeat(100)}`, options)
    assert.isDefined(serializeWithin(document, options, 300))
    assert.isUndefined(serializeWithin(document, options, 300, "json"))
  })

  // Any UTF-16 code units, lone surrogates, control characters and every
  // escaped character included, as `jsonLength`'s own property takes.
  const CodeUnits = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff })))

  it.prop(
    "counts any text and any attribute as JSON writes them, exactly: at its length it is written, and one short not",
    [CodeUnits, CodeUnits],
    ([textUnits, valueUnits]) => {
      const [text, value] = [String.fromCharCode(...textUnits), String.fromCharCode(...valueUnits)]
      const document = parsed("<!doctype html><body><p>a</p><div></div>", options)
      const paragraph = document.querySelector("p")
      const division = document.querySelector("div")
      paragraph?.replaceChildren(document.createTextNode(text))
      division?.setAttribute("title", value)
      for (const element of [paragraph, document.body]) {
        if (element === null) continue
        const whole = serialize(element, options)
        const asJson = jsonLength(whole) - 2
        assert.strictEqual(serializeWithin(element, options, asJson, "json"), whole)
        assert.isUndefined(serializeWithin(element, options, asJson - 1, "json"))
      }
    }
  )

  it("writes an end tag counted last at exactly its length as the bound, and never builds one that would pass", () => {
    const name = "custom-element-name"
    const document = parsed(`<!doctype html><body><div><${name}>a</${name}></div>`, options)
    const division = document.querySelector("div")
    const element = division?.firstElementChild
    assert.isTrue(division !== null && division !== undefined && element !== null && element !== undefined)
    if (division === null || division === undefined || element === null || element === undefined) return
    const whole = serialize(division, options)
    assert.isTrue(whole.endsWith(`</${name}>`))
    for (const measure of ["characters", "json"] as const) {
      const length = measure === "json" ? jsonLength(whole) - 2 : whole.length
      assert.strictEqual(serializeWithin(division, options, length, measure), whole)
      assert.isUndefined(serializeWithin(division, options, length - 1, measure))
    }
    // The element's name, as a `String` object that counts each time a tag
    // is made of it: the count reads only its length and its code units.
    let made = 0
    const watched = Object.assign(new String(name), {
      toString: () => {
        made++
        return name
      }
    })
    Object.defineProperty(element, "localName", { get: () => watched })
    // One character short, its start tag and text fit, and its end tag does
    // not, so only the start tag is made.
    assert.isUndefined(serializeWithin(division, options, whole.length - 1))
    assert.strictEqual(made, 1)
  })

  it("never escapes a text that would pass the bound, and reads an attribute's value only to count it", () => {
    // Within 300 in characters, past it as JSON.
    const value = "\u0001".repeat(100)
    // A text whose escape is seen: `escapeText` calls its `replace`, and
    // the count reads only its length and its code units.
    let escapes = 0
    const watched = Object.assign(new String(value), {
      replace: (...input: Parameters<string["replace"]>) => {
        escapes++
        return value.replace(...input)
      }
    })
    const withText = parsed(`<!doctype html><body><p>y</p>`, options)
    const text = withText.querySelector("p")?.firstChild
    // An attribute whose reads are counted: `startTagOf` reads its value to write it.
    let reads = 0
    const withAttribute = parsed(`<!doctype html><body><p title=x>y</p>`, options)
    const attribute = withAttribute.querySelector("p")?.getAttributeNode("title")
    assert.isTrue(text !== null && text !== undefined && attribute !== null && attribute !== undefined)
    if (text === null || text === undefined || attribute === null || attribute === undefined) return
    Object.defineProperty(text, "data", { get: () => watched })
    Object.defineProperty(attribute, "value", {
      get: () => {
        reads++
        return value
      }
    })
    assert.isUndefined(serializeWithin(withText, options, 300, "json"))
    assert.isUndefined(serializeWithin(withAttribute, options, 300, "json"))
    assert.deepStrictEqual([escapes, reads], [0, 1])
    // Within the bound, the same text is escaped, so the probe sees it.
    assert.isDefined(serializeWithin(withText, options, 1_000, "json"))
    assert.strictEqual(escapes, 1)
  })

  it("rejects text and start tags over the remaining bound without scanning for escapes", () => {
    // Each fits the full budget. Earlier markup leaves too little room for either.
    const value = "&".repeat(980)
    let codeUnitsRead = 0
    const watched = Object.assign(new String(value), {
      charCodeAt: (index: number) => {
        codeUnitsRead++
        return value.charCodeAt(index)
      }
    })
    const withText = parsed("<!doctype html><body><p>x</p>", options)
    const text = withText.querySelector("p")?.firstChild
    const withAttribute = parsed("<!doctype html><body><p title=\"x\"></p>", options)
    const attribute = withAttribute.querySelector("p")?.getAttributeNode("title")
    assert.isOk(text)
    assert.isOk(attribute)
    if (!text || !attribute) return
    Object.defineProperty(text, "data", { value: watched })
    Object.defineProperty(attribute, "value", { value: watched })

    assert.isUndefined(serializeWithin(withText, options, 1_000))
    assert.isUndefined(serializeWithin(withAttribute, options, 1_000))
    assert.strictEqual(codeUnitsRead, 0)
  })

  it("never writes a text or an attribute whose escapes would pass the bound, however long they would make it", () => {
    // Escaped, each would be longer than JavaScript holds: 110 Mi characters
    // of `&`, five each, and 90 Mi of `"` in an attribute, six each.
    const withText = parsed("<!doctype html><body><p>a", options)
    withText.querySelector("p")?.append(withText.createTextNode("&".repeat(110 * 1024 * 1024)))
    const withAttribute = parsed("<!doctype html><body><p>a", options)
    withAttribute.querySelector("p")?.setAttribute("title", "\"".repeat(90 * 1024 * 1024))
    for (const document of [withText, withAttribute]) assert.isUndefined(serializeWithin(document, options, 1_000))
  })
})
