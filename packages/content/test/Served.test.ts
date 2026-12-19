// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { maxFormatsLength } from "xrio-contract"
import {
  bytesToTell,
  isDownload,
  isPdf,
  mayBePdf,
  readServed,
  type ServedResponse,
  sniffedBytes
} from "../src/Served.ts"

/**
 * A response with `body`, `contentType`'s values, each a `Content-Type`
 * header of its own, and `contentDisposition` if given.
 */
const served = (
  body: string | Uint8Array,
  contentType?: string | ReadonlyArray<string>,
  contentDisposition?: string
): ServedResponse => ({
  body: typeof body === "string" ? Buffer.from(body, "utf8") : body,
  headers: [
    ...(contentType === undefined ? [] : typeof contentType === "string" ? [contentType] : contentType)
      .map((value) => ({ name: "Content-Type", value })),
    ...(contentDisposition === undefined ? [] : [{ name: "Content-Disposition", value: contentDisposition }])
  ]
})

/** The same response, forbidding sniffing with `X-Content-Type-Options: nosniff`. */
const forbidding = (body: string | Uint8Array, contentType?: string): ServedResponse => {
  const response = served(body, contentType)
  return { ...response, headers: [...response.headers, { name: "x-content-type-options", value: "NoSniff, other" }] }
}

/** The types Chrome saves as a file, under which servers send PDFs. */
const savedTypes = [
  "application/octet-stream",
  "binary/octet-stream",
  "application/x-pdf",
  "application/force-download"
]

/**
 * `text` without the control characters that make plain text a file to
 * download, as Chrome reads it: those the MIME Sniffing Standard counts as
 * binary data bytes.
 */
const shownAsText = (text: string) =>
  // By UTF-16 code unit: every such character is one, and a surrogate pair passes through whole.
  text.split("").filter((unit) => {
    const code = unit.charCodeAt(0)
    return !(code <= 0x08 || code === 0x0b || (code >= 0x0e && code <= 0x1a) || (code >= 0x1c && code <= 0x1f))
  }).join("")

/** Whether a browser shows `body`, sent as `type`, as its text. */
const browserShowsAsText = (body: string, type: string) => {
  const read = readServed(served(body, type))
  return read._tag === "Page" && read.shownAsText
}

/** The page `readServed` makes of a response, with its HTML, failing the test for anything else. */
const pageOf = (response: ServedResponse) => {
  const read = readServed(response)
  assert.isTrue(read._tag === "Page" && read.html !== undefined, read._tag)
  return read._tag === "Page" ? { text: read.text, html: read.html ?? "" } : { text: "", html: "" }
}

describe("readServed", () => {
  it("reads HTML as the page itself", () => {
    const html = "<!doctype html><title>Rivers</title><p>The river runs</p>"
    for (const type of ["text/html", "TEXT/HTML; charset=utf-8", "application/xhtml+xml"]) {
      assert.deepStrictEqual(pageOf(served(html, type)), { text: html, html })
    }
  })

  it("reads a body a browser decoded as its text, its media type told by that text's bytes", () => {
    // Japanese for "Rivers of Europe", which Shift_JIS encodes otherwise than UTF-8.
    const title = "\u30e8\u30fc\u30ed\u30c3\u30d1\u306e\u5ddd"
    const html =
      `<html><head><meta charset="shift_jis"><title>${title}</title></head><body><p>${title}</p></body></html>`
    const decoded = (headers: ReadonlyArray<{ readonly name: string; readonly value: string }>) =>
      readServed({ body: new TextEncoder().encode(html), headers, text: html })
    // Whatever charset its headers and its markup declare; and, sent with no type, sniffed as HTML.
    for (const headers of [[{ name: "Content-Type", value: "text/html; charset=Shift_JIS" }], []]) {
      const read = decoded(headers)
      assert.deepStrictEqual(read._tag === "Page" ? [read.mediaType, read.text, read.html] : [read._tag], [
        "text/html",
        html,
        html
      ])
    }
  })

  it("makes no document of text whose document would be longer than the HTML Content parses, counted unmade", () => {
    // `&` is five characters in the document: 6,710,876 of them, its tags
    // and two letters come to the bound exactly, and a third letter passes it.
    for (const [letters, made] of [["aa", true], ["aaa", false]] as const) {
      const text = "&".repeat(6_710_876) + letters
      const read = readServed(served(text, "text/plain"))
      assert.isTrue(read._tag === "Page" && read.text === text)
      const html = read._tag === "Page" ? read.html : undefined
      assert.strictEqual(html === undefined, !made, letters)
      if (html !== undefined) assert.strictEqual(html.length, maxFormatsLength)
    }
    // `<` and `>` are four characters each there: 8,388,595 of them and two
    // letters come to the bound, and a third letter passes it.
    for (const escaped of ["<", ">"]) {
      for (const [letters, made] of [["aa", true], ["aaa", false]] as const) {
        const read = readServed(served(escaped.repeat(8_388_595) + letters, "text/plain"))
        const html = read._tag === "Page" ? read.html : undefined
        assert.strictEqual(html === undefined, !made, `${escaped} ${letters}`)
        if (html !== undefined) assert.strictEqual(html.length, maxFormatsLength)
      }
    }
  })

  it("reads text, such as JSON, as the document a browser shows text in, its markup kept as text", () => {
    for (const type of ["application/json", "text/plain", "application/ld+json", "text/markdown", "application/xml"]) {
      assert.deepStrictEqual(pageOf(served("{\"a\":\"<b>&</b>\"}", type)), {
        text: "{\"a\":\"<b>&</b>\"}",
        html: "<html><head></head><body><pre>{\"a\":\"&lt;b&gt;&amp;&lt;/b&gt;\"}</pre></body></html>"
      })
    }
  })

  it("says a browser shows plain text and JSON as their text, and neither XML it does not render nor a page", () => {
    for (const type of ["application/json", "text/plain", "application/ld+json", "text/markdown"]) {
      assert.isTrue(browserShowsAsText("{\"a\":1}", type), type)
    }
    // A browser shows XML in its tree viewer, or renders it with a stylesheet.
    assert.isFalse(
      browserShowsAsText("<?xml-stylesheet type=\"text/xsl\" href=\"/feed.xsl\"?><rss/>", "application/rss+xml")
    )
    assert.isFalse(browserShowsAsText("<root><item>One</item></root>", "application/xml"))
    assert.isFalse(browserShowsAsText("<p>Page</p>", "text/html"))
  })

  it("reads a response a browser saves as a file as a download, whatever its type", () => {
    for (const disposition of ["attachment", "Attachment; filename=data.csv", " attachment ;filename=\"a.html\""]) {
      assert.deepStrictEqual(readServed(served("a,b\n1,2\n", "text/html", disposition)), {
        _tag: "Download",
        mediaType: "text/html"
      })
    }
    // So is any type a browser does not know, which RFC 6266 has it treat as an attachment.
    assert.strictEqual(readServed(served("<p>Saved</p>", "text/html", "form-data; name=a"))._tag, "Download")
    for (const disposition of ["inline; filename=a.html", "INLINE", "filename=a.html", ""]) {
      assert.strictEqual(readServed(served("<p>Shown</p>", "text/html", disposition))._tag, "Page", disposition)
    }
  })

  it("reads a PDF as a PDF, whose text is in its body", () => {
    assert.deepStrictEqual(readServed(served("%PDF-1.4", "application/pdf; name=x")), { _tag: "Pdf" })
    // Whatever its bytes: the caller reads them, and finds out whether they are a PDF's.
    assert.deepStrictEqual(readServed(served("<p>Not a PDF</p>", "application/pdf")), { _tag: "Pdf" })
    // And when its headers ask for it to be saved as a file, sniffed from its first bytes or not.
    assert.deepStrictEqual(readServed(served("%PDF-1.4", "application/pdf", "attachment; filename=a.pdf")), {
      _tag: "Pdf"
    })
    assert.deepStrictEqual(readServed(served("%PDF-1.4", undefined, "attachment")), { _tag: "Pdf" })
    // And when it is sent under a type Chrome saves as a file, which other bytes so sent are not.
    for (const type of savedTypes) {
      assert.deepStrictEqual(readServed(served("%PDF-1.4", type)), { _tag: "Pdf" }, type)
      assert.deepStrictEqual(readServed(forbidding("%PDF-1.4", type)), { _tag: "Pdf" }, type)
      assert.deepStrictEqual(readServed(served("PK\x03\x04", type)), { _tag: "Download", mediaType: type }, type)
      assert.deepStrictEqual(readServed(served("\n%PDF-1.4", type)), { _tag: "Download", mediaType: type }, type)
    }
  })

  it("reads what Chrome shows in a viewer as no page, and any other type as a download, by its media type", () => {
    for (const type of ["image/png", "image/webp", "video/mp4", "audio/mpeg"]) {
      assert.deepStrictEqual(readServed(served("%PDF-1.4", `${type}; name=x`)), { _tag: "NotAPage", mediaType: type })
    }
    // The `text/` types Chrome downloads, and images it cannot show, among others it does not show.
    for (
      const type of [
        "text/csv",
        "text/calendar",
        "application/octet-stream",
        "application/zip",
        "application/rdf+xml",
        "image/tiff"
      ]
    ) {
      assert.deepStrictEqual(readServed(served("a,b", type)), { _tag: "Download", mediaType: type })
    }
  })

  it("reads XML in the XHTML, SVG or MathML namespace as the document Chrome renders, whatever its XML type", () => {
    const xhtml = "<html xmlns=\"http://www.w3.org/1999/xhtml\"><body><h1>Rivers</h1></body></html>"
    const svg = "<?xml version=\"1.0\"?><s:svg xmlns:s='http://www.w3.org/2000/svg'><s:text>Hello</s:text></s:svg>"
    assert.deepStrictEqual(pageOf(served(xhtml, "application/xml")), { text: xhtml, html: xhtml })
    assert.deepStrictEqual(pageOf(served(svg, "text/xml")), { text: svg, html: svg })
    // An element anywhere counts, its namespace resolved from the declarations in scope.
    const atom =
      "<feed xmlns=\"http://www.w3.org/2005/Atom\"><content type=\"xhtml\"><div xmlns=\"http://www.w3.org/1999/xhtml\"><p>Inside</p></div></content></feed>"
    assert.strictEqual(pageOf(served(atom, "application/atom+xml")).html, atom)
    // A declaration no element uses, or one in a comment or CDATA section, puts nothing in the namespace.
    const unused = [
      "<!-- xmlns=\"http://www.w3.org/1999/xhtml\" --><root><item>One</item></root>",
      "<root xmlns:h=\"http://www.w3.org/1999/xhtml\"><item>One</item></root>",
      "<?xml version=\"1.0\"?><urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\" xmlns:xhtml=\"http://www.w3.org/1999/xhtml\"><url><loc>https://example.com/</loc></url></urlset>",
      "<rss version=\"2.0\"><channel><item><description><![CDATA[<p><svg xmlns=\"http://www.w3.org/2000/svg\"></svg>Read</p>]]></description></item></channel></rss>",
      // A prefix bound on an element ends with it: a sibling's same prefix is bound to nothing.
      "<root><a xmlns:h=\"http://www.w3.org/1999/xhtml\"/><h:p>One</h:p></root>"
    ]
    for (const xml of unused) {
      assert.isTrue(pageOf(served(xml, "application/xml")).html.startsWith("<html><head></head><body><pre>"), xml)
    }
    // A namespace's value is read with its references decoded, and a quoted `]>` in a document type
    // declaration does not end it, so nothing declared there becomes an element.
    const referenced = "<html xmlns=\"http://www.w3.org/1999/xhtm&#108;\"><body><h1>Rivers</h1></body></html>"
    assert.strictEqual(pageOf(served(referenced, "application/xml")).html, referenced)
    const declared =
      "<!DOCTYPE root [<!ENTITY bracket \"]>\"><!-- ]> --><!ENTITY example \"<p xmlns='http://www.w3.org/1999/xhtml'>Hidden</p>\">]><root><item>One</item></root>"
    assert.isTrue(pageOf(served(declared, "application/xml")).html.startsWith("<html><head></head><body><pre>"))
    // So does a processing instruction there, whatever `]>` or quote it holds.
    const instructed =
      "<!DOCTYPE root [<?note ]> <p xmlns=\"http://www.w3.org/1999/xhtml\">Hidden</p> ?>]><root><item>One</item></root>"
    assert.isTrue(pageOf(served(instructed, "application/xml")).html.startsWith("<html><head></head><body><pre>"))
    const quoted =
      "<!DOCTYPE html [<?note it's?>]><html xmlns=\"http://www.w3.org/1999/xhtml\"><body><h1>Rivers</h1></body></html>"
    assert.strictEqual(pageOf(served(quoted, "application/xml")).html, quoted)
    // A prefix bound to the namespace, on the element that uses it, counts.
    const prefixed = "<root xmlns:h=\"http://www.w3.org/1999/xhtml\"><h:p data-x=\"a>b\">One</h:p></root>"
    assert.strictEqual(pageOf(served(prefixed, "application/xml")).html, prefixed)
    // Other XML stays text, which Chrome shows in its tree viewer.
    assert.strictEqual(
      pageOf(served("<root><item>One</item></root>", "application/xml")).html.startsWith(
        "<html><head></head><body><pre>"
      ),
      true
    )
  })

  it("reads large malformed XML in one pass, which a scan that went back over it would take minutes for", () => {
    // Within the test's few seconds; each took minutes in a scan by regular expressions.
    for (
      const xml of [
        "<".repeat(100_000),
        `<${"a".repeat(200_000)}`,
        `<x ${"a".repeat(200_000)}>`,
        "<!--".repeat(50_000),
        "<?".repeat(50_000),
        `<root a="${"b".repeat(200_000)}`,
        // Many bindings in scope at many elements, and one more bound at each of many nested ones.
        `<r ${Array.from({ length: 10_000 }, (_, at) => `xmlns:p${at}="u"`).join(" ")}>${"<e/>".repeat(100_000)}</r>`,
        `${Array.from({ length: 10_000 }, (_, at) => `<x xmlns:p${at}="urn:${at}">`).join("")}${"</x>".repeat(10_000)}`
      ]
    ) {
      assert.isTrue(pageOf(served(xml, "application/xml")).html.startsWith("<html><head></head><body><pre>"))
    }
  })

  it("reads an SVG as the document Chrome builds of it", () => {
    const svg = "<svg xmlns=\"http://www.w3.org/2000/svg\"><text>Hello</text></svg>"
    assert.deepStrictEqual(pageOf(served(svg, "image/svg+xml")), { text: svg, html: svg })
  })

  it("sniffs nothing of a response that forbids it, as Chrome honors nosniff", () => {
    // Untyped HTML is text, and text with a byte that text never holds is still text.
    assert.strictEqual(
      pageOf(forbidding("<!DOCTYPE html><p>Page</p>")).html,
      "<html><head></head><body><pre>&lt;!DOCTYPE html&gt;&lt;p&gt;Page&lt;/p&gt;</pre></body></html>"
    )
    assert.strictEqual(pageOf(forbidding("<!--note--><p>Page</p>")).text, "<!--note--><p>Page</p>")
    assert.strictEqual(pageOf(forbidding(Buffer.from("a\u0000b words"), "text/plain")).text, "a\u0000b words")
    // Nothing at all is sniffed: a body without a type is text, whatever its bytes, and a type sent stays.
    for (const body of ["\x89PNG\r\n\x1a\n", "%!PS-Adobe-3.0 words", "\x00\x01\x02\x03\x04A"]) {
      assert.strictEqual(readServed(forbidding(Buffer.from(body, "latin1")))._tag, "Page", JSON.stringify(body))
    }
    assert.deepStrictEqual(readServed(forbidding("<p>x</p>", "unknown/unknown")), {
      _tag: "Download",
      mediaType: "unknown/unknown"
    })
  })

  it("reads the type of a response that repeats it as the Fetch standard extracts one", () => {
    // The last valid value counts, and keeps an earlier charset for the same type.
    assert.strictEqual(pageOf(served("<p>Page</p>", ["text/html; charset=utf-8", "not-a-type"])).html, "<p>Page</p>")
    assert.strictEqual(pageOf(served("<p>Page</p>", "text/plain, text/html")).html, "<p>Page</p>")
    const cyrillic = Buffer.from("cff0e8e2e5f2", "hex")
    assert.strictEqual(
      pageOf(served(cyrillic, ["text/html; charset=windows-1251", "text/html"])).text,
      "\u041f\u0440\u0438\u0432\u0435\u0442"
    )
    assert.strictEqual(
      pageOf(served(cyrillic, ["text/plain; charset=windows-1251", "text/html"])).text,
      "\u00cf\u00f0\u00e8\u00e2\u00e5\u00f2"
    )
    // A comma in a quoted parameter does not split the value.
    assert.strictEqual(pageOf(served("<p>Page</p>", "text/html; x=\"a,text/plain\"")).html, "<p>Page</p>")
  })

  it("sniffs a body sent without a type, as a browser does", () => {
    for (const type of [undefined, "", "unknown/unknown", "*/*", "not-a-type"]) {
      assert.strictEqual(pageOf(served("  <!DOCTYPE html><p>Page</p>", type)).html, "  <!DOCTYPE html><p>Page</p>")
      // Chrome's tags are prefixes, so a comment needs no space after it, and
      // `<article>` is HTML by `<a`; a byte order mark makes text of what follows.
      for (
        const start of [
          "<!--note--><html></html>",
          "\v<article><h1>Rivers</h1></article>",
          "<PRE>x</PRE>",
          "<br/>words"
        ]
      ) {
        assert.strictEqual(pageOf(served(start, type)).html, start)
      }
      // `<?xml` in the first 512 bytes makes XML, a document when its elements are XHTML.
      const xhtml =
        "<?xml version=\"1.0\"?><html xmlns=\"http://www.w3.org/1999/xhtml\"><body><p>Read</p></body></html>"
      assert.strictEqual(pageOf(served(xhtml, type)).html, xhtml)
      assert.isTrue(
        pageOf(served(`${" ".repeat(600)}${xhtml}`, type)).html.startsWith("<html><head></head><body><pre>")
      )
      // Chrome looks for those tags in the first 512 bytes alone: a tag past them leaves text.
      const near = `${" ".repeat(400)}<!DOCTYPE html><p>Page</p>`
      assert.strictEqual(pageOf(served(near, type)).html, near)
      const far = pageOf(served(`${" ".repeat(600)}<!DOCTYPE html><p>Page</p>`, type)).html
      assert.isTrue(far.startsWith("<html><head></head><body><pre>"))
      const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("plain words", "utf16le")])
      assert.strictEqual(pageOf(served(utf16, type)).text, "plain words")
      // A PDF and an image are named by their first bytes, and PostScript, which Chrome downloads.
      assert.deepStrictEqual(readServed(served("%PDF-1.4\n%%EOF\n", type)), { _tag: "Pdf" })
      const signed = [
        ["\x89PNG\r\n\x1a\n", "image/png"],
        ["GIF89a", "image/gif"],
        ["\xff\xd8\xff\xe0", "image/jpeg"],
        ["RIFF\x00\x00\x00\x00WEBPVP8 ", "image/webp"]
      ] as const
      for (const [start, mediaType] of signed) {
        assert.deepStrictEqual(readServed(served(Buffer.from(start, "latin1"), type)), { _tag: "NotAPage", mediaType })
      }
      assert.deepStrictEqual(readServed(served("%!PS-Adobe-3.0", type)), {
        _tag: "Download",
        mediaType: "application/postscript"
      })
      assert.strictEqual(
        pageOf(served("Just words", type)).html,
        "<html><head></head><body><pre>Just words</pre></body></html>"
      )
      assert.deepStrictEqual(readServed(served(Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04]), type)), {
        _tag: "Download",
        mediaType: "application/octet-stream"
      })
    }
    // Only the first 1,024 bytes are sniffed, as Chrome sniffs them: a binary byte past them changes nothing.
    const late = `${"words ".repeat(184)}\u0001 more words`
    assert.strictEqual(pageOf(served(late, "text/plain")).text, late)
    // Plain text with bytes that text never holds is a file to download, whatever its parameters, as in Chrome.
    for (const type of ["text/plain", "text/plain; charset=utf-8", "TEXT/PLAIN;format=flowed"]) {
      assert.strictEqual(readServed(served(Buffer.from("a\u0000b words"), type))._tag, "Download", type)
      // Then an image its first bytes name is the image, and a PDF stays text, as Chrome showed them.
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d])
      assert.deepStrictEqual(readServed(served(png, type)), { _tag: "NotAPage", mediaType: "image/png" })
      // A WebM by its first four bytes, as Chrome names it, where the standard does not parse this header.
      const webm = Buffer.from([
        0x1a,
        0x45,
        0xdf,
        0xa3,
        0x9f,
        0x42,
        0x86,
        0x81,
        0x01,
        0x42,
        0x82,
        0x84,
        0x77,
        0x65,
        0x62,
        0x6d
      ])
      assert.deepStrictEqual(readServed(served(webm, type)), { _tag: "NotAPage", mediaType: "video/webm" })
      // Chrome downloads an MP4, which its table for the network does not name, and a TIFF, which it
      // names but cannot show.
      const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom\u0000\u0000\u0002\u0000isomiso2")])
      const tiff = Buffer.from([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0, 0, 1, 2])
      for (const body of [mp4, tiff]) assert.strictEqual(readServed(served(body, type))._tag, "Download")
      // A script's or a mailbox's start, which Chrome's table names as text, stays text.
      for (const start of ["#!/bin/sh\n", "%!x\n", "From someone\n", ">From someone\n"]) {
        const body = Buffer.concat([Buffer.from(start), Buffer.from([0, 1, 2, 3])])
        assert.strictEqual(readServed(served(body, type))._tag, "Page", start)
      }
      assert.deepStrictEqual(
        readServed(served(Buffer.concat([Buffer.from("%!PS-Adobe-3.0\n"), Buffer.from([0, 1])]), type)),
        {
          _tag: "Download",
          mediaType: "application/postscript"
        }
      )
      const mp3 = Buffer.concat([Buffer.from("ID3"), Buffer.from([3, 0, 0, 0, 0, 0, 0, 0, 1, 2])])
      assert.deepStrictEqual(readServed(served(mp3, type)), { _tag: "NotAPage", mediaType: "audio/mpeg" })
      const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0, 0, 0, 1, 2])
      assert.strictEqual(readServed(served(zip, type))._tag, "Download")
      const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from([0, 1, 2, 3])])
      assert.strictEqual(readServed(served(pdf, type))._tag, "Page", type)
      assert.strictEqual(pageOf(served("words", type)).text, "words")
    }
  })

  it("decodes by the byte order mark, then the charset, then the page's own markup", () => {
    const latin = Buffer.from("<p>café</p>", "latin1")
    assert.strictEqual(pageOf(served(latin, "text/html; charset=windows-1252")).text, "<p>café</p>")
    assert.strictEqual(pageOf(served(latin, "text/html; charset=\"ISO-8859-1\"")).text, "<p>café</p>")
    const named = Buffer.concat([Buffer.from("<meta charset=\"windows-1252\">"), latin])
    assert.strictEqual(pageOf(served(named, "text/html")).text, "<meta charset=\"windows-1252\"><p>café</p>")
    const equiv = Buffer.concat([
      Buffer.from("<meta http-equiv=\"Content-Type\" content=\"text/html; charset=iso-8859-1\">"),
      latin
    ])
    assert.include(pageOf(served(equiv, "text/html")).text, "café")
    // The response's charset comes before the markup's, and a byte order mark before both.
    const utf8 = Buffer.from("<meta charset=\"windows-1252\"><p>café</p>", "utf8")
    assert.include(pageOf(served(utf8, "text/html; charset=utf-8")).text, "café")
    const marked = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), utf8])
    assert.strictEqual(
      pageOf(served(marked, "text/html; charset=windows-1252")).text,
      "<meta charset=\"windows-1252\"><p>café</p>"
    )
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("<p>café</p>", "utf16le")])
    assert.strictEqual(pageOf(served(utf16, "text/html")).text, "<p>café</p>")
    // Markup alone cannot name UTF-16: its own bytes are ASCII.
    const named16 = Buffer.from("<meta charset=\"utf-16\"><p>café</p>", "utf8")
    assert.include(pageOf(served(named16, "text/html")).text, "café")
    // A `content` attribute names an encoding only beside `http-equiv="Content-Type"`.
    const unpaired = Buffer.from("<meta name=x content=\"text/html; charset=windows-1252\"><p>caf\u00e9</p>", "utf8")
    assert.include(pageOf(served(unpaired, "text/html")).text, "<p>caf\u00e9</p>")
    // A declaration inside another tag's attribute names nothing, and a quoted `>` does not end a tag.
    const inAttribute = Buffer.from(
      "<div data-example=\"<meta charset=windows-1252>\"></div><meta charset=utf-8><p>caf\u00e9</p>",
      "utf8"
    )
    assert.include(pageOf(served(inAttribute, "text/html")).text, "<p>caf\u00e9</p>")
    const quotedEnd = Buffer.from(
      "<meta data-note=\">\" charset=utf-8><meta charset=windows-1252><p>caf\u00e9</p>",
      "utf8"
    )
    assert.include(pageOf(served(quotedEnd, "text/html")).text, "<p>caf\u00e9</p>")
    // A declaration in a comment names nothing.
    const commented = Buffer.from("<!-- <meta charset=windows-1252> --><meta charset=utf-8><p>caf\u00e9</p>", "utf8")
    assert.include(pageOf(served(commented, "text/html")).text, "<p>caf\u00e9</p>")
    // XHTML and SVG are XML: their XML declaration counts, and a `<meta>` does not.
    const xhtml = Buffer.from(
      "<?xml version=\"1.0\" encoding=\"utf-8\"?><html xmlns=\"http://www.w3.org/1999/xhtml\"><head><meta charset=\"windows-1252\"/></head><body><p>caf\u00e9</p></body></html>",
      "utf8"
    )
    assert.include(pageOf(served(xhtml, "application/xhtml+xml")).text, "<p>caf\u00e9</p>")
    // Only HTML and XML name their encoding in markup: in plain text, a declaration is text.
    assert.include(pageOf(served(utf8, "text/plain")).text, "café")
  })

  it("reads XML and JSON that name no encoding as UTF-8, as Chrome does, and plain text as UTF-8 or windows-1252", () => {
    const latin = Buffer.from("{\"city\":\"Z\u00fcrich\"}", "latin1")
    assert.strictEqual(pageOf(served(latin, "application/json")).text, "{\"city\":\"Z\uFFFDrich\"}")
    assert.strictEqual(pageOf(served(latin, "application/ld+json")).text, "{\"city\":\"Z\uFFFDrich\"}")
    assert.strictEqual(pageOf(served(latin, "text/json")).text, "{\"city\":\"Z\uFFFDrich\"}")
    assert.strictEqual(
      pageOf(served(Buffer.from("<root>Z\u00fcrich</root>", "latin1"), "application/xml")).text,
      "<root>Z\uFFFDrich</root>"
    )
    assert.strictEqual(pageOf(served(Buffer.from("Z\u00fcrich", "latin1"), "text/plain")).text, "Z\u00fcrich")
  })

  it("reads no XML declaration in plain text, which Chrome shows as text", () => {
    const declaring = Buffer.from("<?xml version=\"1.0\" encoding=\"windows-1252\"?>caf\u00e9", "utf8")
    assert.strictEqual(
      pageOf(served(declaring, "text/plain")).text,
      "<?xml version=\"1.0\" encoding=\"windows-1252\"?>caf\u00e9"
    )
    const latin = Buffer.from("<?xml version=\"1.0\" encoding=\"utf-8\"?><note>caf\u00e9</note>", "latin1")
    assert.include(pageOf(served(latin, "text/plain")).text, "<note>caf\u00e9</note>")
  })

  it("reads a body in the replacement encoding as one U+FFFD, none of its bytes read, as Chrome does", () => {
    assert.strictEqual(pageOf(served("<p>Hidden</p>", "text/html; charset=iso-2022-kr")).text, "\uFFFD")
    assert.strictEqual(pageOf(served("Hidden", "text/plain; charset=hz-gb-2312")).text, "\uFFFD")
  })

  it("decodes a body that names no encoding, or one unknown, as UTF-8 if it is, and otherwise as windows-1252", () => {
    const latin = Buffer.from("<p>café</p>", "latin1")
    for (const type of ["text/html", "text/html; charset=no-such-encoding", "text/plain"]) {
      assert.include(pageOf(served(latin, type)).text, "café")
      assert.include(pageOf(served("<p>café 河</p>", type)).text, "café 河")
    }
  })

  it.prop(
    "renders XML when an element is in a namespace Chrome renders, and never for a declaration no element uses",
    [
      Schema.Array(Schema.Literals(["plain", "comment", "cdata", "unusedPrefix", "siblingPrefix"])),
      Schema.Literals(["xhtml", "svg", "mathml"]),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 }))
    ],
    ([parts, namespace, at]) => {
      const uri = {
        xhtml: "http://www.w3.org/1999/xhtml",
        svg: "http://www.w3.org/2000/svg",
        mathml: "http://www.w3.org/1998/Math/MathML"
      }[namespace]
      const markup = {
        plain: "<item>One</item>",
        comment: `<!-- <p xmlns="${uri}"/> -->`,
        cdata: `<text><![CDATA[<p xmlns="${uri}">x</p>]]></text>`,
        unusedPrefix: `<item xmlns:k="${uri}">One</item>`,
        siblingPrefix: `<a xmlns:k="${uri}"/><k:b>One</k:b>`
      }
      const without = `<root>${parts.map((part) => markup[part]).join("")}</root>`
      assert.isTrue(pageOf(served(without, "application/xml")).html.startsWith("<html><head></head><body><pre>"))
      // One element in the namespace, by a default or a bound prefix, wherever it sits.
      const element = at % 2 === 0 ? `<p xmlns="${uri}">In</p>` : `<k:p xmlns:k="${uri}">In</k:p>`
      const pieces = parts.map((part) => markup[part])
      pieces.splice(Math.min(at, pieces.length), 0, element)
      const withElement = `<root>${pieces.join("")}</root>`
      assert.strictEqual(pageOf(served(withElement, "application/xml")).html, withElement)
    }
  )

  it.prop(
    "reads the last valid type of a Content-Type list, whatever its parameters, quoted ones included",
    [
      Schema.NonEmptyArray(
        Schema.Struct({
          type: Schema.Literals(["text/html", "text/plain", "not-a-type", "*/*"]),
          parameter: Schema.String
        })
      ),
      Schema.Boolean
    ],
    ([entries, eachOnItsOwn]) => {
      // Each parameter's value quoted, its quotes and backslashes escaped, so that a comma in it splits nothing.
      const values = entries.map(({ type, parameter }) =>
        `${type}; x="${parameter.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`
      )
      const last = entries.findLast(({ type }) => type === "text/html" || type === "text/plain")?.type
      const read = readServed(served("<p>Page</p>", eachOnItsOwn ? values : values.join(", ")))
      // With no valid type, the body is sniffed, and HTML shows as HTML.
      const html = last === "text/plain"
        ? "<html><head></head><body><pre>&lt;p&gt;Page&lt;/p&gt;</pre></body></html>"
        : "<p>Page</p>"
      assert.deepStrictEqual(read, {
        _tag: "Page",
        mediaType: last ?? "text/html",
        text: "<p>Page</p>",
        html,
        shownAsText: last === "text/plain"
      })
    }
  )

  it.prop(
    "keeps an earlier charset for the same type in a Content-Type list, as the Fetch standard does",
    [
      Schema.Literals(["windows-1251", "koi8-r", "iso-8859-5"]),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))
    ],
    ([charset, repeats]) => {
      const cyrillic = new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2])
      const types = [`text/html; charset=${charset}`, ...Array.from({ length: repeats }, () => "text/html")]
      assert.strictEqual(pageOf(served(cyrillic, types)).text, new TextDecoder(charset).decode(cyrillic))
    }
  )

  it.prop(
    "reads any text sent as UTF-8 back as it was, as HTML or as text",
    [Schema.String, Schema.Literals(["text/html; charset=utf-8", "text/plain; charset=utf-8", "application/json"])],
    ([text, type]) => {
      // A byte order mark at the start would be taken off, as a browser takes it off.
      const sent = shownAsText(text).replace(/^\uFEFF+/, "")
      assert.strictEqual(pageOf(served(sent, type)).text, sent.toWellFormed())
    }
  )

  it.prop(
    "never reads markup out of text: a text page's HTML holds the text alone, escaped",
    [Schema.String],
    ([generated]) => {
      const text = shownAsText(generated)
      const { html } = pageOf(served(text, "text/plain; charset=utf-8"))
      const inside = html.slice("<html><head></head><body><pre>".length, -"</pre></body></html>".length)
      assert.notInclude(inside, "<")
      assert.strictEqual(
        inside.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"),
        text.replace(/^\uFEFF+/, "").toWellFormed()
      )
    }
  )
})

/** A response's headers alone, as `mayBePdf` reads them. */
const headers = (response: ServedResponse) => response.headers

describe("isDownload", () => {
  it("tells a file to download from its headers and the first bytes they leave it to, and nothing else", () => {
    const zip = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), Buffer.alloc(64)])
    const cases: ReadonlyArray<readonly [string, ServedResponse, number, boolean]> = [
      ["HTML", served("<!doctype html><p>A page</p>", "text/html"), 0, false],
      ["untyped HTML", served("<!doctype html><p>A page</p>"), sniffedBytes, false],
      ["JSON", served("{\"a\":1}", "application/json"), 0, false],
      ["a PDF", served("%PDF-1.4\n", "application/pdf"), 0, false],
      ["a PDF Chrome saves", served("%PDF-1.4\n", "application/octet-stream"), 5, false],
      ["a file Chrome saves", served(zip, "application/octet-stream"), 5, true],
      ["a zip", served(zip, "application/zip"), 0, true],
      ["an untyped zip", served(zip), sniffedBytes, true],
      ["an attachment", served("<p>A page</p>", "text/html", "attachment; filename=a.html"), 0, true],
      ["an SVG attachment", served("<svg/>", "image/svg+xml", "attachment"), 0, true],
      ["a plain text attachment", served("Rivers", "text/plain", "attachment"), 0, true],
      ["an untyped attachment", served("%PDF-1.4\n", undefined, "attachment"), sniffedBytes, false],
      ["an image, no page", served(Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), "image/png"), sniffedBytes, false],
      // A sound's type its bytes change, to one that is a file to download, and from one.
      ["an Ogg sent as MP3", served(Buffer.from("OggS\x00\x02\x00\x00", "latin1"), "audio/mpeg"), sniffedBytes, true],
      [
        "an MP3 sent as Ogg",
        served(Buffer.from("ID3\x04\x00\x00\x00\x00", "latin1"), "application/ogg"),
        sniffedBytes,
        false
      ],
      ["CSV", served("a,b\n1,2\n", "text/csv"), 0, true],
      ["plain text", served("Rivers", "text/plain"), sniffedBytes, false]
    ]
    for (const [name, response, bytes, download] of cases) {
      assert.deepStrictEqual([bytesToTell(response.headers), isDownload(response)], [bytes, download], name)
    }
  })

  it("names an attachment its headers alone tell by the type it was sent as, which its bytes could change", () => {
    const gif = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1")
    const binary = Buffer.from("Rivers\x01", "latin1")
    const cases: ReadonlyArray<readonly [ServedResponse, string, string]> = [
      [served(gif, "image/png", "attachment"), "image/gif", "image/png"],
      [served(binary, "text/plain", "attachment"), "application/octet-stream", "text/plain"]
    ]
    for (const [response, whole, told] of cases) {
      const start = { ...response, body: response.body.subarray(0, bytesToTell(response.headers)) }
      assert.deepStrictEqual(readServed(response), { _tag: "Download", mediaType: whole })
      assert.deepStrictEqual(readServed(start), { _tag: "Download", mediaType: told })
    }
  })

  it("reads an untyped body's type from its first 1,024 bytes, and no further", () => {
    // Text, but for one byte the MIME Sniffing Standard counts as binary: within the window, a file to download.
    for (const at of [1023, 1024]) {
      const body = Buffer.alloc(4096, 0x61)
      body[at] = 0x01
      assert.strictEqual(isDownload(served(body)), at < sniffedBytes, String(at))
      assert.strictEqual(readServed(served(body))._tag === "Download", at < sniffedBytes, String(at))
    }
  })

  it.prop(
    "tells from the first bytesToTell bytes what readServed tells from the whole body",
    [
      // A format's signature, so that matching an image, a sound, a video or an Ogg against its own is reached.
      Schema.Literals([
        "",
        "GIF89a",
        "\x89PNG\r\n\x1a\n",
        "OggS\x00",
        "\x00\x00\x00\x18ftypmp42",
        "\x1aE\xdf\xa3",
        "ID3",
        "RIFF\x00\x00\x00\x00WAVE",
        "%PDF-",
        "PK\x03\x04",
        "<html>"
      ]),
      Schema.Uint8Array,
      Schema.Literals([
        "",
        "text/html",
        "text/plain",
        "application/octet-stream",
        "application/zip",
        "image/png",
        "image/gif",
        "image/x-unknown",
        "audio/mpeg",
        "video/mp4",
        "application/ogg",
        "unknown/unknown",
        "*/*"
      ]),
      Schema.Boolean,
      Schema.Boolean,
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 * 1024 })),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
    ],
    ([signature, bytes, type, attached, noSniff, at, byte]) => {
      // Text with a generated start and one generated byte anywhere in its first 4 KiB, so that a byte past the
      // window, or within it, is reached.
      const body = Buffer.concat([Buffer.from(signature, "latin1"), bytes, Buffer.alloc(4 * 1024, 0x61)])
      body[at] = byte
      const response = served(body, type === "" ? undefined : type, attached ? "attachment" : undefined)
      const sent = noSniff
        ? [...response.headers, { name: "X-Content-Type-Options", value: "nosniff" }]
        : response.headers
      const whole = readServed({ body, headers: sent })._tag === "Download"
      assert.strictEqual(isDownload({ body: body.subarray(0, bytesToTell(sent)), headers: sent }), whole)
    }
  )
})

describe("mayBePdf", () => {
  it("leaves a response to be a PDF when its headers name a PDF's type, or a type Chrome sniffs, or none", () => {
    for (const type of ["application/pdf", "Application/PDF; name=a.pdf", "unknown/unknown", "application/unknown"]) {
      assert.strictEqual(mayBePdf(headers(served("", type))), "shown", type)
    }
    assert.strictEqual(mayBePdf(headers(served(""))), "shown")
    // A type that does not parse is none, and a PDF's type named last stands.
    assert.strictEqual(mayBePdf(headers(served("", "not a type"))), "shown")
    assert.strictEqual(mayBePdf(headers(served("", ["text/html", "application/pdf"]))), "shown")
    assert.strictEqual(mayBePdf(headers(forbidding("", "application/pdf"))), "shown")
  })

  it("says Chrome would save a PDF whose headers ask for that as a file", () => {
    assert.strictEqual(mayBePdf(headers(served("", "application/pdf", "attachment; filename=a.pdf"))), "saved")
    assert.strictEqual(mayBePdf(headers(served("", undefined, "attachment"))), "saved")
    // A response sent under a type Chrome saves as a file may be a PDF.
    for (const type of savedTypes) {
      assert.strictEqual(mayBePdf(headers(served("", type))), "saved", type)
      assert.strictEqual(mayBePdf(headers(forbidding("", type))), "saved", type)
    }
  })

  it("leaves no other response to be a PDF, as Chrome shows or downloads it without its PDF viewer", () => {
    // Chrome shows a PDF sent as plain text as text.
    for (const type of ["text/html", "text/plain", "application/zip", "image/png"]) {
      assert.isUndefined(mayBePdf(headers(served("", type))), type)
    }
    // Nothing is sniffed with nosniff, whatever the disposition.
    assert.isUndefined(mayBePdf(headers(forbidding(""))))
    assert.isUndefined(mayBePdf(headers(served("", "text/html", "attachment; filename=a.html"))))
  })
})

describe("isPdf", () => {
  it("decides from a body's first bytes as readServed does from the whole: a PDF's type whatever they are", () => {
    // A PDF's header past a blank line, which a reader finds.
    assert.isTrue(isPdf(served("\n%PDF", "application/pdf", "attachment; filename=a.pdf")))
    assert.isTrue(isPdf(served("%PDF-")))
    for (const type of savedTypes) {
      assert.isTrue(isPdf(served("%PDF-", type)), type)
      assert.isFalse(isPdf(served("PK\x03\x04", type)), type)
      assert.isFalse(isPdf(served("\n%PDF", type)), type)
    }
  })
})
