// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { HttpUrl, MapUrl, maxDiscoveryUrlLength, maxLastModifiedLength } from "@xrio/contract"
import { Arbitrary, Effect, Schema } from "effect"
import { gzipSync } from "node:zlib"
import { vi } from "vitest"
import * as Sitemap from "../src/Sitemap.ts"

const base = HttpUrl.make("https://example.com/maps/sitemap.xml")
const encode = (text: string) => new TextEncoder().encode(text)
const parse = (text: string) => Sitemap.parse(encode(text), base)

/** A body's bytes: each text as UTF-8, and each list of bytes as it is, which may be no UTF-8 at all. */
const bytesOf = (...parts: ReadonlyArray<string | ReadonlyArray<number>>) => {
  const encoded = parts.map((part) => typeof part === "string" ? encode(part) : Uint8Array.from(part))
  const body = new Uint8Array(encoded.reduce((sum, part) => sum + part.byteLength, 0))
  let at = 0
  for (const part of encoded) {
    body.set(part, at)
    at += part.byteLength
  }
  return body
}

const namespace = "http://www.sitemaps.org/schemas/sitemap/0.9"
const urlset = (inner: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="${namespace}">${inner}</urlset>`
const entry = (loc: string, rest = "") => `<url><loc>${loc}</loc>${rest}</url>`

/** A sitemap as plain strings, which an expected one is written in. */
type Plain =
  | { readonly _tag: "UrlSet"; readonly urls: ReadonlyArray<{ readonly url: string; readonly lastModified?: string }> }
  | { readonly _tag: "Index"; readonly sitemaps: ReadonlyArray<string> }
  | { readonly _tag: "Other" }

const plain = (sitemap: Sitemap.Sitemap): Plain => sitemap

/** The entries of a sitemap that must be a `urlset`. */
const urlsOf = (sitemap: Sitemap.Sitemap) => {
  const read = plain(sitemap)
  assert.strictEqual(read._tag, "UrlSet")
  return read._tag === "UrlSet" ? read.urls : []
}

/** The URLs alone of a `urlset`'s entries. */
const locsOf = (sitemap: Sitemap.Sitemap): ReadonlyArray<string> => urlsOf(sitemap).map(({ url }) => url)

const href = (url: string) => new URL(url, base).href

describe("Sitemap.parse, by sitemaps.org's examples", () => {
  it("reads a urlset's entries in order, each `loc` with its `lastmod`, and nothing else of them", () => {
    const text = urlset(
      [
        entry(
          "http://www.example.com/",
          "<lastmod>2005-01-01</lastmod><changefreq>monthly</changefreq><priority>0.8</priority>"
        ),
        entry("http://www.example.com/catalog?item=12&amp;desc=vacation_hawaii", "<changefreq>weekly</changefreq>"),
        entry("http://www.example.com/catalog?item=73&amp;desc=vacation_new_zealand", "<lastmod>2004-12-23</lastmod>"),
        entry(
          "http://www.example.com/catalog?item=74&amp;desc=vacation_newfoundland",
          "<lastmod>2004-12-23T18:00:15+00:00</lastmod><priority>0.3</priority>"
        ),
        entry("http://www.example.com/catalog?item=83&amp;desc=vacation_usa", "<lastmod>2004-11-23</lastmod>")
      ].join("\n")
    )
    assert.deepStrictEqual(urlsOf(parse(text)), [
      { url: "http://www.example.com/", lastModified: "2005-01-01" },
      { url: "http://www.example.com/catalog?item=12&desc=vacation_hawaii" },
      { url: "http://www.example.com/catalog?item=73&desc=vacation_new_zealand", lastModified: "2004-12-23" },
      {
        url: "http://www.example.com/catalog?item=74&desc=vacation_newfoundland",
        lastModified: "2004-12-23T18:00:15+00:00"
      },
      { url: "http://www.example.com/catalog?item=83&desc=vacation_usa", lastModified: "2004-11-23" }
    ])
  })

  it("reads a sitemap index's sitemaps in order", () => {
    const text = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="${namespace}">
  <sitemap><loc>http://www.example.com/sitemap1.xml.gz</loc><lastmod>2004-10-01T18:23:17+00:00</lastmod></sitemap>
  <sitemap><loc>http://www.example.com/sitemap2.xml.gz</loc><lastmod>2005-01-01</lastmod></sitemap>
  <url><loc>http://www.example.com/not-a-sitemap</loc></url>
</sitemapindex>`
    assert.deepStrictEqual(plain(parse(text)), {
      _tag: "Index",
      sitemaps: ["http://www.example.com/sitemap1.xml.gz", "http://www.example.com/sitemap2.xml.gz"]
    })
  })
})

describe("Sitemap.parse, an entry's lastmod", () => {
  it("gives a lastmod of 64 characters, and none for a longer one, whose entry is still given", () => {
    // The day, the time and `Z` are 21 characters, so 43 digits of a second's fraction make 64 and 44 make 65.
    const longest = `2026-11-30T09:15:00.${"1".repeat(43)}Z`
    const tooLong = `2026-11-30T09:15:00.${"1".repeat(44)}Z`
    assert.strictEqual(longest.length, maxLastModifiedLength)
    assert.strictEqual(tooLong.length, maxLastModifiedLength + 1)
    const text = urlset(
      entry("/longest", `<lastmod>${longest}</lastmod>`) + entry("/too-long", `<lastmod>${tooLong}</lastmod>`)
    )
    assert.deepStrictEqual(urlsOf(parse(text)), [
      { url: href("/longest"), lastModified: longest },
      { url: href("/too-long") }
    ])
  })

  it("gives none for a lastmod in no W3C Datetime form or of a date that does not exist, and the entry still", () => {
    const others = ["2026-13-01", "2026-02-29", "2026-11-30T24:00Z", "yesterday", "2026-11-30 09:15", "", "2026&#x2D;1"]
    const text = urlset(others.map((lastmod, index) => entry(`/${index}`, `<lastmod>${lastmod}</lastmod>`)).join(""))
    assert.deepStrictEqual(urlsOf(parse(text)), others.map((_, index) => ({ url: href(`/${index}`) })))
  })

  it("takes off the blanks around a lastmod, reads its references, and keeps the first of two", () => {
    const text = urlset(
      entry("/a", "<lastmod>\n  2024-02-29T23:59:59.5-05:30 \t</lastmod>") +
        entry("/b", "<lastmod>2026&#x2D;11-30</lastmod><lastmod>2026-11-29</lastmod>") +
        `<url><lastmod>2026-01-01</lastmod><loc>/c</loc></url>` +
        entry("/d", "<lastmod>2026&#0000000045;12-02</lastmod>") +
        // More bytes than a lastmod's characters may take, though its references read as one each.
        entry("/e", `<lastmod>2026&#${"0".repeat(11_000)}45;12-02</lastmod>`)
    )
    assert.deepStrictEqual(urlsOf(parse(text)), [
      { url: href("/a"), lastModified: "2024-02-29T23:59:59.5-05:30" },
      { url: href("/b"), lastModified: "2026-11-30" },
      { url: href("/c"), lastModified: "2026-01-01" },
      { url: href("/d"), lastModified: "2026-12-02" },
      { url: href("/e"), lastModified: "2026-12-02" }
    ])
  })

  it("gives a lastmod without the blanks after it, however many there are within its field's room", () => {
    // Blanks past the date, which a slice of the text read would keep alive with it.
    const text = urlset(entry("/a", `<lastmod>2026-11-30${" ".repeat(1_000)}</lastmod>`))
    const [first] = urlsOf(parse(text))
    assert.strictEqual(first?.lastModified, "2026-11-30")
  })
})

/** `count` declarations of the prefixes `p0` and on, each of `bound`, or of a namespace of its own. */
const declared = (count: number, bound?: string) =>
  Array.from({ length: count }, (_, index) => ` xmlns:p${index}="${bound ?? `urn:${index}`}"`)

/**
 * A sitemap whose root declares `urn:root` its namespace, and binds `count`
 * prefixes from `p0` on to it, with an entry whose `loc` has `prefix`.
 */
const declaredSitemap = (count: number, prefix: string) =>
  `<urlset xmlns="urn:root"${
    declared(count, "urn:root").join("")
  }><url><${prefix}:loc>/a</${prefix}:loc></url></urlset>`

describe("Sitemap.parse, namespaces", () => {
  it("reads the root's namespace, sitemaps.org's, another, none or one by a prefix, as the entries'", () => {
    const roots = [
      `<urlset xmlns="${namespace}"><url><loc>/a</loc></url></urlset>`,
      `<urlset xmlns="http://www.example.com/schemas/sitemap/0.84"><url><loc>/a</loc></url></urlset>`,
      `<urlset><url><loc>/a</loc></url></urlset>`,
      `<s:urlset xmlns:s="${namespace}"><s:url><s:loc>/a</s:loc></s:url></s:urlset>`,
      `<s:urlset xmlns:s="${namespace}"><url xmlns="${namespace}"><t:loc xmlns:t="${namespace}">/a</t:loc></url></s:urlset>`
    ]
    for (const text of roots) assert.deepStrictEqual(locsOf(parse(text)), [href("/a")], text)
  })

  it("takes no `loc` of an extension, nor an entry or a field in another namespace than the root's", () => {
    const text = `<urlset xmlns="${namespace}" xmlns:image="urn:example:image"
  xmlns:video="urn:example:video" xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <url>
    <image:image><image:loc>/image.png</image:loc></image:image>
    <xhtml:link rel="alternate" hreflang="de" href="/de/page"/>
    <video:video><video:content_loc>/video.mp4</video:content_loc></video:video>
    <loc>/page</loc>
  </url>
  <url xmlns="urn:other"><loc>/other-entry</loc></url>
  <url><other:loc xmlns:other="urn:other">/other-field</other:loc><loc>/kept</loc></url>
  <url><unbound:loc>/unbound</unbound:loc></url>
  <url><extra><loc>/deeper</loc></extra></url>
</urlset>`
    assert.deepStrictEqual(locsOf(parse(text)), [href("/page"), href("/kept")])
  })

  it("keeps the last of a prefix's declarations on one tag, and reads a tag of 64 of them", () => {
    // `xmlns` is the first declaration and `p62` the 64th.
    assert.deepStrictEqual(locsOf(parse(declaredSitemap(63, "p62"))), [href("/a")])
    const twice = `<urlset xmlns="urn:a" xmlns="urn:b"><url xmlns="urn:b"><loc>/b</loc></url></urlset>`
    assert.deepStrictEqual(locsOf(parse(twice)), [href("/b")])
  })

  it("ends the reading at a tag of more than 64 declarations, so that none is left unread to turn an element", () => {
    assert.deepStrictEqual(plain(parse(declaredSitemap(64, "p0"))), { _tag: "Other" })
    // 64 declarations of the sitemap's namespace, and a 65th that would bind `s` to an extension's.
    const rebinding = `${declared(64, namespace).join("").replaceAll("xmlns:p", "xmlns:q")} xmlns:s="urn:example:image"`
    const text = `<urlset xmlns="${namespace}" xmlns:s="${namespace}">${entry("/before")}` +
      `<url><s:loc${rebinding}>/image.png</s:loc><loc>/page</loc></url>${entry("/after")}</urlset>`
    assert.deepStrictEqual(locsOf(parse(text)), [href("/before")])
  })

  it("reads the references in a namespace's declaration, and ends the reading at one it cannot read", () => {
    const referenced = `<urlset xmlns="${namespace}" xmlns:s="http://www.sitemaps.org/schemas/sitemap/0.&#57;">` +
      `<s:url><s:loc>/a</s:loc></s:url></urlset>`
    assert.deepStrictEqual(locsOf(parse(referenced)), [href("/a")])
    const padded = `<urlset xmlns="${namespace}" xmlns:s="http://www.sitemaps.org/schemas/sitemap/0.&#${
      "0".repeat(25_000)
    }57;"><s:url><s:loc>/a</s:loc></s:url></urlset>`
    assert.deepStrictEqual(locsOf(parse(padded)), [href("/a")])
    const longest = `urn:${"a".repeat(Sitemap.maxNamespaceLength - 4)}`
    const declaring = (declaration: string) =>
      `<urlset xmlns="${namespace}">${entry("/before")}<url xmlns:x="${declaration}"><loc>/a</loc></url></urlset>`
    assert.deepStrictEqual(locsOf(parse(declaring(longest))), [href("/before"), href("/a")])
    assert.deepStrictEqual(locsOf(parse(declaring(`${longest}a`))), [href("/before")])
    const body = bytesOf(
      `<urlset xmlns="${namespace}">${entry("/before")}<url xmlns:x="urn:`,
      [0xff],
      `"><loc>/a</loc></url>`
    )
    assert.deepStrictEqual(locsOf(Sitemap.parse(body, base)), [href("/before")])
  })

  it("matches a prefix no declaration binds only to the same prefix unbound, never to a declared namespace", () => {
    // `z` declares the namespace `<U+0000>p`, a raw NUL the parser reads as text, which is not the unbound `p`.
    const body = bytesOf(
      `<p:urlset><p:url><z:loc xmlns:z="`,
      [0x00],
      `p">/declared</z:loc><p:loc>/unbound</p:loc></p:url></p:urlset>`
    )
    assert.deepStrictEqual(locsOf(Sitemap.parse(body, base)), [href("/unbound")])
  })
})

describe("Sitemap.parse, a loc's text", () => {
  it("reads XML's five entities and references to characters, and an `&` that starts none as itself", () => {
    const locs = [
      ["/?a=1&amp;b=2&#38;c=3&#x26;d=4", "/?a=1&b=2&c=3&d=4"],
      ["/&lt;&gt;&quot;&apos;", "/<>\"'"],
      ["/?a=1&b=2", "/?a=1&b=2"],
      ["/&nbsp;&#0;&#xD800;&#xZZ;&#;&amp", "/&nbsp;&#0;&#xD800;&#xZZ;&#;&amp"],
      ["/&#252;&#x1D11E;", "/ü\u{1d11e}"],
      ["/&#0000000097;&#x0000000062;", "/ab"],
      [`/&#${"0".repeat(100_000)}97;`, "/a"]
    ] as const
    const text = urlset(locs.map(([written]) => entry(written)).join(""))
    assert.deepStrictEqual(locsOf(parse(text)), locs.map(([, read]) => href(read)))
  })

  it("reads a CDATA section as its text, text around a comment as one, and takes off the blanks around it", () => {
    const text = urlset(
      entry("<![CDATA[/?a=1&b=2&amp;]]>") +
        entry("/a<!-- between -->b<![CDATA[c]]>&#100;") +
        entry("\n    https://example.com/blanks \t\r\n  ")
    )
    assert.deepStrictEqual(locsOf(parse(text)), [href("/?a=1&b=2&amp;"), href("/abcd"), href("/blanks")])
  })

  it("resolves a relative `loc` against the sitemap's URL", () => {
    const text = urlset(entry("/root") + entry("page") + entry("../up") + entry("//example.org/other"))
    assert.deepStrictEqual(locsOf(parse(text)), [
      "https://example.com/root",
      "https://example.com/maps/page",
      "https://example.com/up",
      "https://example.org/other"
    ])
  })

  it("leaves out an entry whose `loc` is missing, empty or no http or https URL without user info, and reads on", () => {
    const text = urlset(
      [
        "<url></url>",
        "<url/>",
        "<url><loc/></url>",
        entry(""),
        entry("   "),
        entry("ftp://example.com/a"),
        entry("mailto:someone@example.com"),
        entry("https://user:secret@example.com/"),
        entry("http://[bad/"),
        entry("/kept")
      ].join("")
    )
    assert.deepStrictEqual(locsOf(parse(text)), [href("/kept")])
  })

  it("leaves out an entry whose `loc` is longer than a discovery takes, as written or resolved", () => {
    const longest = `https://example.com/${"a".repeat(maxDiscoveryUrlLength - "https://example.com/".length)}`
    assert.strictEqual(longest.length, maxDiscoveryUrlLength)
    const text = urlset(
      [
        entry(`${longest}\n  `),
        entry(`${longest}a`),
        // 2,000 characters as written, each three escapes once resolved.
        entry(`/${"ü".repeat(1_999)}`),
        entry("/kept")
      ].join("")
    )
    assert.deepStrictEqual(locsOf(parse(text)), [longest, href("/kept")])
  })

  it("leaves out an entry whose `loc` holds an element or bytes that are not UTF-8, and reads on", () => {
    const body = bytesOf(
      `<urlset xmlns="${namespace}">`,
      entry("/a<b>x</b>c"),
      "<url><loc>/",
      [0xff],
      "</loc></url>",
      "<url><loc>/",
      [0xe3, 0x83],
      "</loc></url>",
      entry("/kept"),
      "</urlset>"
    )
    assert.deepStrictEqual(locsOf(Sitemap.parse(body, base)), [href("/kept")])
  })

  it("leaves out a `loc` whose blanks are past those its text may hold, and keeps one within them", () => {
    const within = `/a${" ".repeat(1_000)}`
    const past = `/b${" ".repeat(maxDiscoveryUrlLength + 1_024)}`
    assert.deepStrictEqual(locsOf(parse(urlset(entry(within) + entry(past)))), [href("/a")])
  })
})

describe("Sitemap.parse, faults and bounds", () => {
  it("takes each entry at its end tag, so that one the bytes cut is left out", () => {
    const text = urlset(entry("/a") + entry("/b"))
    const cut = text.indexOf("</url>", text.indexOf("/b"))
    assert.deepStrictEqual(locsOf(parse(text.slice(0, cut + "</url>".length))), [href("/a"), href("/b")])
    assert.deepStrictEqual(locsOf(parse(text.slice(0, cut + "</url".length))), [href("/a")])
  })

  it("stops at markup it cannot read or an end tag that closes no element open, keeping the entries before it", () => {
    const faults = ["<!x>", "< url>", "<url a>", "<url a=b>", "</loc>", "<url><loc>/x</lo></url>", "&"]
    for (const fault of faults) {
      const text = urlset(entry("/a") + fault + entry("/b"))
      const expected = fault === "&" ? [href("/a"), href("/b")] : [href("/a")]
      assert.deepStrictEqual(locsOf(parse(text)), expected, fault)
    }
  })

  it("skips comments, processing instructions and a document type, never reading an entity it declares", () => {
    const text = `﻿<?xml version="1.0"?>
<!DOCTYPE urlset [
  <!ENTITY a "https://elsewhere.example/">
  <!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">
  <!-- a comment -->
]>
<!-- before -->
<urlset xmlns="${namespace}"><?pi data?><url><loc>&b;</loc></url><url><!-- x --><loc>/a</loc></url></urlset>`
    const urls = locsOf(parse(text))
    assert.deepStrictEqual(urls, [href("&b;"), href("/a")])
    assert.isFalse(urls.some((url) => url.includes("elsewhere")))
  })

  it("skips a comment or a processing instruction inside a document type's internal subset, whatever it holds", () => {
    const subsets = ["<!-- [ -->", "<?pi [ ?>", "<!-- ]> -->", "<?pi ]> ?>", `<!ENTITY a "]>">`]
    for (const subset of subsets) {
      const text = `<!DOCTYPE urlset [${subset}]><urlset xmlns="${namespace}">${entry("/a")}</urlset>`
      assert.deepStrictEqual(locsOf(parse(text)), [href("/a")], subset)
    }
  })

  it("matches end tags down to an entry's fields, and below them counts elements without naming them", () => {
    // Below the fields nothing is read, so an end tag there that closes another element changes no entry.
    const below = urlset(entry("/a", "<ext><child></wrong></ext>") + entry("/b"))
    assert.deepStrictEqual(locsOf(parse(below)), [href("/a"), href("/b")])
    const atAField = urlset(entry("/a") + "<url><loc>/b</lastmod></url>" + entry("/c"))
    assert.deepStrictEqual(locsOf(parse(atAField)), [href("/a")])
  })

  it("gives `Other` for a document of another root or none, and an empty root no entries", () => {
    assert.deepStrictEqual(plain(parse("<html><body><url><loc>/a</loc></url></body></html>")), { _tag: "Other" })
    assert.deepStrictEqual(plain(parse("https://example.com/a\nhttps://example.com/b\n")), { _tag: "Other" })
    assert.deepStrictEqual(plain(parse("")), { _tag: "Other" })
    assert.deepStrictEqual(plain(parse(`<urlset xmlns="${namespace}"/>${entry("/a")}`)), { _tag: "UrlSet", urls: [] })
    assert.deepStrictEqual(plain(parse(`<sitemapindex/>`)), { _tag: "Index", sitemaps: [] })
  })

  it("reads the first 50,000 entries alone, an entry left out among them", () => {
    const entries = Array.from({ length: Sitemap.maxEntries + 1 }, (_, index) => entry(index === 0 ? "" : `/${index}`))
    const urls = locsOf(parse(urlset(entries.join(""))))
    assert.strictEqual(urls.length, Sitemap.maxEntries - 1)
    assert.strictEqual(urls.at(-1), href(`/${Sitemap.maxEntries - 1}`))
  })

  /** A sitemap URL of about `maxDiscoveryUrlLength` characters, which a relative `loc` resolves against. */
  const longBase = HttpUrl.make(`https://example.com/${"d".repeat(maxDiscoveryUrlLength - 30)}/`)

  it(
    "ends the reading once the characters of URL read would pass 100 Mi, as relative ones on a long base can",
    { timeout: 30_000 },
    () => {
      const text = urlset(Array.from({ length: Sitemap.maxEntries }, () => entry("a")).join(""))
      const parsed = plain(Sitemap.parse(encode(text), longBase))
      const urls = parsed._tag === "UrlSet" ? parsed.urls : []
      // Each entry reads its `loc` with the sitemap's URL, then the URL it gives, each as long as the other.
      const each = "a".length + longBase.length
      assert.strictEqual(each, new URL("a", longBase).href.length)
      assert.strictEqual(urls.length, Math.floor(Sitemap.maxUrlCharacters / (2 * each)))
      assert.isAtMost(urls.reduce((sum, { url }) => sum + url.length, 0), Sitemap.maxUrlCharacters / 2)
    }
  )

  it("counts the URL a relative `loc` gives though it is left out for its length", { timeout: 30_000 }, () => {
    const longest = HttpUrl.make(`https://example.com/${"d".repeat(maxDiscoveryUrlLength - 22)}/`)
    assert.strictEqual(longest.length, maxDiscoveryUrlLength - 1)
    const fit = Math.floor(Sitemap.maxUrlCharacters / (2 * ("ab".length + longest.length)))
    // Each `ab` gives a URL one character past the longest a discovery takes, so none is given.
    const text = urlset(
      Array.from({ length: fit }, () => entry("ab")).join("") + entry("https://example.com/within") +
        entry("ab") + entry("https://example.com/past")
    )
    assert.deepStrictEqual(locsOf(Sitemap.parse(encode(text), longest)), ["https://example.com/within"])
  })

  it("parses an absolute http or https `loc` alone, without the sitemap's URL, and resolves any other", () => {
    const text = urlset(
      [
        "HTTPS://example.com/upper",
        "http://example.net/other",
        "https:/same-host",
        "https:relative",
        "//example.org/scheme-relative"
      ].map((loc) => entry(loc)).join("")
    )
    assert.deepStrictEqual(locsOf(parse(text)), [
      "https://example.com/upper",
      "http://example.net/other",
      "https://example.com/same-host",
      "https://example.com/maps/relative",
      "https://example.org/scheme-relative"
    ])
  })

  it("reads the first 50 MiB alone, taking an entry that ends at the bound and leaving out one it cuts", () => {
    /** A body past the bound, of blanks but for a first entry and `entry` at `at`. */
    const bodyWith = (written: string, at: (length: number) => number) => {
      const body = new Uint8Array(Sitemap.maxBytes + 1_024).fill(0x20)
      body.set(encode(`<urlset xmlns="${namespace}">${entry("/first")}`), 0)
      const bytes = encode(written)
      body.set(bytes, at(bytes.length))
      return body
    }
    const ending = bodyWith(entry("/last"), (length) => Sitemap.maxBytes - length)
    assert.deepStrictEqual(locsOf(Sitemap.parse(ending, base)), [href("/first"), href("/last")])
    // Its last byte, the end tag's `>`, one past the bound.
    const cut = bodyWith(entry("/cut"), (length) => Sitemap.maxBytes - length + 1)
    assert.deepStrictEqual(locsOf(Sitemap.parse(cut, base)), [href("/first")])
  })
})

describe("Sitemap.read", () => {
  const text = urlset(entry("/a", "<lastmod>2026-11-30</lastmod>") + entry("/b"))

  it.effect("reads a gzip-compressed sitemap as the sitemap it holds, and one not compressed as it is", () =>
    Effect.gen(function*() {
      const expected = parse(text)
      assert.deepStrictEqual(yield* Sitemap.read(gzipSync(encode(text)), base), expected)
      assert.deepStrictEqual(yield* Sitemap.read(encode(text), base), expected)
      // Two members, as some tools write, read one after the other.
      const half = text.indexOf("<url>", text.indexOf("/a"))
      const members = bytesOf([...gzipSync(encode(text.slice(0, half)))], [...gzipSync(encode(text.slice(half)))])
      assert.deepStrictEqual(yield* Sitemap.read(members, base), expected)
    }))

  it.effect(
    "reads a whole gzip stream of a 50 MiB sitemap, though it takes more bytes compressed",
    () =>
      Effect.gen(function*() {
        const body = new Uint8Array(Sitemap.maxBytes).fill(0x20)
        body.set(encode(`<urlset xmlns="${namespace}">${entry("/first")}`), 0)
        const last = encode(`${entry("/last")}</urlset>`)
        body.set(last, Sitemap.maxBytes - last.length)
        // Stored without compression, which takes a few bytes more than the sitemap.
        const stored = gzipSync(body, { level: 0 })
        assert.isAbove(stored.length, Sitemap.maxBytes)
        assert.deepStrictEqual(locsOf(yield* Sitemap.read(stored, base)), [href("/first"), href("/last")])
      }),
    { timeout: 60_000 }
  )

  it.effect("keeps a whole member's entries when a later member's trailer does not match, giving none of that one", () =>
    Effect.gen(function*() {
      const first = gzipSync(encode(`<urlset xmlns="${namespace}">${entry("/a")}`))
      const second = gzipSync(encode(`${entry("/b")}</urlset>`))
      // Its CRC-32, the trailer's first four bytes, changed.
      second[second.length - 8] = (second[second.length - 8] ?? 0) ^ 0xff
      assert.deepStrictEqual(locsOf(yield* Sitemap.read(bytesOf([...first], [...second]), base)), [href("/a")])
      // Bytes after a member that start no other end the reading, and leave what it gave whole.
      assert.deepStrictEqual(locsOf(yield* Sitemap.read(bytesOf([...first], "trailing"), base)), [href("/a")])
    }))

  it.effect("reads what a gzip stream cut short holds, and nothing of a header it cannot read", () =>
    Effect.gen(function*() {
      const compressed = gzipSync(
        encode(urlset(Array.from({ length: 2_000 }, (_, index) => entry(`/${index}`)).join("")))
      )
      const cut = yield* Sitemap.read(compressed.subarray(0, Math.floor(compressed.length / 2)), base)
      const urls = locsOf(cut)
      assert.isAbove(urls.length, 0)
      assert.isBelow(urls.length, 2_000)
      assert.deepStrictEqual(urls, Array.from({ length: urls.length }, (_, index) => href(`/${index}`)))
      assert.deepStrictEqual(plain(yield* Sitemap.read(Uint8Array.of(0x1f, 0x8b, 0x00, 0x01, 0x02), base)), {
        _tag: "Other"
      })
    }))

  it.effect("gives nothing of a member whose deflate data has a fault, though a block of it came whole before", () =>
    Effect.gen(function*() {
      const first = gzipSync(encode(`<urlset xmlns="${namespace}">${entry("/a")}`))
      // Past the decompressor's 16 KiB of output, so that some of it is given before the fault is met.
      const stored = encode(entry("/b") + " ".repeat(40_000))
      // A member of a stored block that is not the last, holding a whole entry, then a block of the reserved type.
      const faulty = bytesOf(
        [0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03],
        [0x00, stored.length & 0xff, stored.length >> 8, ~stored.length & 0xff, (~stored.length >> 8) & 0xff],
        [...stored],
        [0x07],
        [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]
      )
      assert.deepStrictEqual(locsOf(yield* Sitemap.read(bytesOf([...first], [...faulty]), base)), [href("/a")])
    }))

  it.effect(
    "checks the trailer of a member that ends at 50 MiB exactly, as any other",
    () =>
      Effect.gen(function*() {
        const head = encode(`<urlset xmlns="${namespace}">${entry("/a")}`)
        const rest = new Uint8Array(Sitemap.maxBytes - head.length).fill(0x20)
        rest.set(encode(entry("/b")), 0)
        const first = gzipSync(head)
        const second = gzipSync(rest)
        assert.deepStrictEqual(locsOf(yield* Sitemap.read(bytesOf([...first], [...second]), base)), [
          href("/a"),
          href("/b")
        ])
        second[second.length - 8] = (second[second.length - 8] ?? 0) ^ 0xff
        assert.deepStrictEqual(locsOf(yield* Sitemap.read(bytesOf([...first], [...second]), base)), [href("/a")])
      }),
    { timeout: 60_000 }
  )

  it.effect(
    "reads the first 1,024 members alone, and a body of many empty ones in a bounded time",
    () =>
      Effect.gen(function*() {
        const first = [...gzipSync(encode(`<urlset xmlns="${namespace}">${entry("/a")}`))]
        const empty = [...gzipSync(new Uint8Array(0))]
        const last = [...gzipSync(encode(entry("/b")))]
        const withEmpty = (count: number) => bytesOf(first, ...Array.from({ length: count }, () => empty), last)
        assert.deepStrictEqual(locsOf(yield* Sitemap.read(withEmpty(Sitemap.maxMembers - 2), base)), [
          href("/a"),
          href("/b")
        ])
        assert.deepStrictEqual(locsOf(yield* Sitemap.read(withEmpty(Sitemap.maxMembers - 1), base)), [href("/a")])
        // 100,000 empty members, 2 MB, each of which would cost a decompressor of its own.
        const started = performance.now()
        assert.deepStrictEqual(locsOf(yield* Sitemap.read(withEmpty(100_000), base)), [href("/a")])
        assert.isBelow(performance.now() - started, 5_000)
      }),
    { timeout: 30_000 }
  )

  it.effect("keeps of each member its output alone, not the decompressor's buffer it was cut from", () =>
    Effect.gen(function*() {
      // 1,024 members of a few bytes each, every one of which a decompressor of its own writes into a buffer of
      // 16 KiB: kept as cut from those buffers, the join below would be given about 16 MiB of storage for 1 KiB.
      const pieces = [
        `<urlset xmlns="${namespace}">${entry("/a")}`,
        ...Array.from({ length: Sitemap.maxMembers - 2 }, () => " "),
        entry("/b")
      ]
      const body = bytesOf(...pieces.map((piece) => [...gzipSync(encode(piece))]))
      const length = encode(pieces.join("")).length
      const set = vi.spyOn(Uint8Array.prototype, "set")
      try {
        assert.deepStrictEqual(locsOf(yield* Sitemap.read(body, base)), [href("/a"), href("/b")])
        // Only the join of the members' outputs writes into an array as long as all of them.
        const storage = new Set(
          set.mock.calls.flatMap(([piece], call) => {
            const target = set.mock.contexts[call]
            return ArrayBuffer.isView(target) && target.byteLength === length && ArrayBuffer.isView(piece)
              ? [piece.buffer]
              : []
          })
        )
        assert.isAtMost([...storage].reduce((total, buffer) => total + buffer.byteLength, 0), 64 * 1024)
        // Each member's output in an array of its own, so that the bound above reads the join's every call.
        assert.strictEqual(storage.size, Sitemap.maxMembers)
      } finally {
        set.mockRestore()
      }
    }))

  it.effect("gives a lone member's output as it is, copying it into no other array", () =>
    Effect.gen(function*() {
      // Longer than a decompressor's chunk of 16 KiB, so that no chunk is as long as the whole output.
      const document = urlset(entry("/a") + " ".repeat(100 * 1024))
      const length = encode(document).length
      const set = vi.spyOn(Uint8Array.prototype, "set")
      try {
        assert.deepStrictEqual(locsOf(yield* Sitemap.read(gzipSync(encode(document)), base)), [href("/a")])
        // A copy of the whole output, once made, into another array as long.
        const copies = set.mock.calls.filter(([piece], call) => {
          const target = set.mock.contexts[call]
          return ArrayBuffer.isView(target) && target.byteLength === length && ArrayBuffer.isView(piece) &&
            piece.byteLength === length
        })
        assert.strictEqual(copies.length, 0)
      } finally {
        set.mockRestore()
      }
    }))

  it.effect(
    "stops decompressing a gzip stream that expands to 16 GiB once it has 50 MiB",
    () =>
      Effect.gen(function*() {
        // A member of 1 MiB of blanks is about a kilobyte, so 16,384 of them are about 16 MB that expand to 16 GiB:
        // decompressed whole, they would take far longer than the bound below, and more memory than a test has.
        const blanks = [...gzipSync(new Uint8Array(1024 * 1024).fill(0x20))]
        const head = [...gzipSync(encode(`<urlset xmlns="${namespace}">${entry("/first")}`))]
        const body = bytesOf(head, ...Array.from({ length: 16_384 }, () => blanks), [
          ...gzipSync(encode(entry("/past")))
        ])
        assert.isBelow(body.length, 32 * 1024 * 1024)
        const started = performance.now()
        assert.deepStrictEqual(locsOf(yield* Sitemap.read(body, base)), [href("/first")])
        assert.isBelow(performance.now() - started, 10_000)
      }),
    { timeout: 60_000 }
  )

  it.effect(
    "reads no more than 50 MiB of what a gzip stream expands to, leaving out an entry past them",
    () =>
      Effect.gen(function*() {
        const head = encode(`<urlset xmlns="${namespace}">${entry("/first")}`)
        const body = new Uint8Array(Sitemap.maxBytes + 1024 * 1024).fill(0x20)
        body.set(head, 0)
        body.set(encode(entry("/past")), Sitemap.maxBytes)
        const compressed = gzipSync(body)
        // Less than 1 MiB, which expands past the bound.
        assert.isBelow(compressed.length, 1024 * 1024)
        assert.deepStrictEqual(locsOf(yield* Sitemap.read(compressed, base)), [href("/first")])
      }),
    { timeout: 60_000 }
  )
})

/** A body of up to `Sitemap.maxBytes`: `head`, `unit` as often as fits, and `tail`. */
const filled = (head: string, unit: string, tail: string) => {
  const [first, repeated, last] = [encode(head), encode(unit), encode(tail)]
  const count = Math.floor((Sitemap.maxBytes - first.length - last.length) / repeated.length)
  const body = new Uint8Array(first.length + count * repeated.length + last.length)
  body.set(first, 0)
  for (let index = 0; index < count; index++) body.set(repeated, first.length + index * repeated.length)
  body.set(last, first.length + count * repeated.length)
  return body
}

describe("Sitemap.parse, stopped", () => {
  it("asks its stop once every 1,024 units, a step or a byte of one long piece of markup, and none for a short sitemap", () => {
    let asks = 0
    Sitemap.parse(encode(urlset(entry("/a"))), base, () => {
      asks++
      return false
    })
    assert.strictEqual(asks, 0)
    // One document type declaration of 4 MiB, a single step of the reading, asked within it.
    const doctype = `<!DOCTYPE urlset [${"x".repeat(4 * 1024 * 1024)}]>`
    Sitemap.parse(encode(`${doctype}${urlset(entry("/a"))}`), base, () => {
      asks++
      return false
    })
    assert.isAtLeast(asks, Math.floor((4 * 1024 * 1024) / 1_024))
  })

  it("ends the reading with the entries taken before its stop said so, inside a long piece of markup too", () => {
    const entries = Array.from({ length: 2_000 }, (_, index) => entry(`/${index}`)).join("")
    const stopped = Sitemap.parse(encode(urlset(entries)), base, () => true)
    const read = locsOf(stopped)
    assert.isAbove(read.length, 0)
    assert.isBelow(read.length, 2_000)
    assert.deepStrictEqual(read, Array.from({ length: read.length }, (_, index) => href(`/${index}`)))
    const inDoctype = Sitemap.parse(
      encode(`<!DOCTYPE urlset [${"x".repeat(1024 * 1024)}]>${urlset(entry("/a"))}`),
      base,
      () => true
    )
    assert.deepStrictEqual(plain(inDoctype), { _tag: "Other" })
  })
})

describe("Sitemap.parse, its cost", () => {
  // Each shape is a body of 50 MiB made to cost the most for one way of reading it, which
  // this reading parses in about a second at most. A bound of 30 seconds leaves room for a
  // heavy load, so it catches a reading that costs far more, as one that searched a run's
  // end again from its start took 85 seconds, and not one that costs a few seconds more.
  // A field read past its bound is held by the count of bytes decoded below instead.
  const shapes: Record<string, () => Uint8Array> = {
    "a `loc` of `&`s": () => filled("<urlset><url><loc>", "&", "</loc></url></urlset>"),
    "a `loc` of references": () => filled("<urlset><url><loc>", "&#x10FFFF;", "</loc></url></urlset>"),
    "a `loc` of blanks": () => filled("<urlset><url><loc>/a", " ", "</loc></url></urlset>"),
    "a `loc` of comments": () => filled("<urlset><url><loc>/a", "<!---->", "</loc></url></urlset>"),
    "the most short entries": () => filled("<urlset>", "<url><loc>/a</loc></url>", "</urlset>"),
    "elements inside a `loc`": () => filled("<urlset><url><loc>", "<a>", ""),
    "elements inside an entry": () => filled("<urlset><url>", "<a/>", ""),
    "attributes": () => filled("<urlset", " a='b'", ">"),
    "declarations on the root and on every entry": () =>
      filled(
        `<urlset${declared(64).join("")}>`,
        `<url xmlns:q="urn:q"></url>`,
        ""
      ),
    "a comment of dashes": () => filled("<urlset><!--", "-", ""),
    "a CDATA section of brackets": () => filled("<urlset><url><loc><![CDATA[", "]", ""),
    "a document type of quotes": () => filled("<!DOCTYPE x [", "'", ""),
    "entries and fields by a second prefix of the root's longest namespace": () => {
      const longest = `urn:${"a".repeat(Sitemap.maxNamespaceLength - 4)}`
      return filled(
        `<urlset xmlns="${longest}" xmlns:a="${longest}">`,
        "<a:url><a:loc>/a</a:loc></a:url>",
        ""
      )
    },
    "a document type of comments": () => filled("<!DOCTYPE x [", "<!--[-->", ""),
    "tags of 64 declarations, each of a namespace no other declares": () => {
      const tags = ["<urlset>"]
      let length = tags[0]?.length ?? 0
      for (let next = 0;;) {
        const tag = `<x${Array.from({ length: 64 }, (_, index) => ` xmlns:a${index}="${next++}"`).join("")}/>`
        if (length + tag.length > Sitemap.maxBytes) break
        tags.push(tag)
        length += tag.length
      }
      return encode(tags.join("") + " ".repeat(Sitemap.maxBytes - length))
    }
  }

  it("decodes no more of a field's text than three bytes for each character its bound and its blanks take", {
    timeout: 30_000
  }, () => {
    // One run of 50 MiB, as text and as a CDATA section, and runs of one character between markup.
    const bodies = [
      filled("<urlset><url><loc>/", "a", "</loc></url></urlset>"),
      filled("<urlset><url><loc><![CDATA[/", "a", "]]></loc></url></urlset>"),
      filled("<urlset><url><loc>/", "a<!---->", "</loc></url></urlset>"),
      filled("<urlset><url><loc>/", "&amp;", "</loc></url></urlset>"),
      filled("<urlset><url><loc><![CDATA[/", "a]]><![CDATA[", "]]></loc></url></urlset>")
    ]
    const decode = vi.spyOn(TextDecoder.prototype, "decode")
    try {
      for (const body of bodies) {
        decode.mockClear()
        Sitemap.parse(body, base)
        const decoded = decode.mock.calls.reduce(
          (sum, [input]) => sum + (ArrayBuffer.isView(input) ? input.byteLength : 0),
          0
        )
        assert.isAtMost(decoded, 3 * (maxDiscoveryUrlLength + 1_024))
      }
    } finally {
      decode.mockRestore()
    }
  })

  for (const [name, shape] of Object.entries(shapes)) {
    it(`reads ${name} within 30 s, running no regular expression`, {
      timeout: 30_000
    }, () => {
      const body = shape()
      assert.isAtLeast(body.length, Sitemap.maxBytes - 64)
      // The work a regular expression does is counted, not timed: none runs on these bodies, which hold no lastmod.
      const exec = vi.spyOn(RegExp.prototype, "exec")
      const test = vi.spyOn(RegExp.prototype, "test")
      try {
        Sitemap.parse(body, base)
        assert.strictEqual(exec.mock.calls.length + test.mock.calls.length, 0)
      } finally {
        exec.mockRestore()
        test.mockRestore()
      }
    })
  }
})

// Property tests: sitemaps written in the many ways XML and sitemaps.org let
// one be, read back as the entries written, whole or cut at any byte.

/** A character of a `loc`, and how it is written: as itself, or by a reference in decimal, in hex or by name. */
const LocCharacter = Schema.Struct({
  character: Schema.Literals([
    "a",
    "Z",
    "0",
    "/",
    "-",
    "?",
    "=",
    "%41",
    "&",
    "<",
    ">",
    "'",
    "\"",
    " ",
    "ü",
    "\u{1d11e}"
  ]),
  spelling: Schema.Literals(["itself", "decimal", "hex", "name"])
})

const namedEntities: Readonly<Record<string, string>> = { "&": "amp", "<": "lt", ">": "gt", "\"": "quot", "'": "apos" }

/** A character written as `spelling` asks, `<` never as itself, which would start a tag. */
const written = ({ character, spelling }: typeof LocCharacter.Type) => {
  const code = character.codePointAt(0) ?? 0
  if (character.length > 2 || spelling === "itself") return character === "<" ? "&lt;" : character
  if (spelling === "decimal") return `&#${code};`
  if (spelling === "hex") return `&#x${code.toString(16)};`
  const name = namedEntities[character]
  return name === undefined ? character === "<" ? "&lt;" : character : `&${name};`
}

/** Dates a sitemap may write as a `lastmod`: some a Map takes, some in no form it takes, and one too long. */
const Lastmod = Schema.Literals([
  "2026",
  "2026-11",
  "2026-11-30",
  "2026-11-30T09:15Z",
  "2026-11-30T09:15:00+01:00",
  "2026-11-30T09:15:00.123456789-05:30",
  `2026-11-30T09:15:00.${"1".repeat(43)}Z`,
  `2026-11-30T09:15:00.${"1".repeat(44)}Z`,
  "2026-02-29",
  "yesterday",
  ""
])

const Blank = Schema.Literals(["", " ", "\n    ", "\t", "\r\n"])

const DrawnEntry = Schema.Struct({
  start: Schema.Literals(["https://example.com/", "http://example.org/a/", "/", ""]),
  characters: Schema.Array(LocCharacter).check(Schema.isMaxLength(12)),
  cdata: Schema.Boolean,
  // Where a comment splits the `loc`'s text, if anywhere: a place among its characters.
  commentAt: Schema.Int.check(Schema.isBetween({ minimum: -1, maximum: 12 })),
  before: Blank,
  after: Blank,
  lastmod: Schema.UndefinedOr(Lastmod),
  lastmodFirst: Schema.Boolean,
  extensions: Schema.Boolean,
  // An entry of another namespace before this one, which is never read.
  decoy: Schema.Boolean,
  // Blanks before its start tag's `>`, each a unit of the reading, so that a reading's askings of its stop, one every
  // 1,024 units, fall at drawn places among the entries, and a drawn sitemap reaches several of them.
  blanks: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_048 }))
})

const DrawnSitemap = Schema.Struct({
  kind: Schema.Literals(["UrlSet", "Index"]),
  root: Schema.Literals(["default", "prefixed", "none", "misspelled"]),
  declaration: Schema.Boolean,
  entries: Schema.Array(DrawnEntry).check(Schema.isMaxLength(6))
})

const isLastModified = Schema.is(MapUrl.fields.lastModified)

/** What a written `loc` reads as: the URL resolved against `base`, or none, as `parse` says. */
const readUrl = (text: string) => {
  const trimmed = text.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "")
  if (trimmed === "" || !URL.canParse(trimmed, base)) return undefined
  return new URL(trimmed, base).href
}

/** A drawn sitemap's bytes, where its root's start tag ends, and each entry's end and what it reads as. */
const writeSitemap = (drawn: typeof DrawnSitemap.Type) => {
  const prefix = drawn.root === "prefixed" ? "s:" : ""
  const rootName = drawn.kind === "Index" ? "sitemapindex" : "urlset"
  const entryName = drawn.kind === "Index" ? "sitemap" : "url"
  const rootDeclaration = {
    default: ` xmlns="${namespace}"`,
    prefixed: ` xmlns:s="${namespace}"`,
    none: "",
    misspelled: ` xmlns="https://www.sitemaps.org/schemas/sitemap/0.9/"`
  }[drawn.root]
  const parts: Array<string> = []
  let bytes = 0
  const push = (part: string) => {
    parts.push(part)
    bytes += encode(part).length
  }
  if (drawn.declaration) push(`<?xml version="1.0" encoding="UTF-8"?>\n`)
  push(`<${prefix}${rootName}${rootDeclaration} xmlns:image="urn:image">`)
  const rootEnd = bytes
  const entries: Array<{ readonly end: number; readonly read: Sitemap.SitemapUrl | undefined }> = []
  for (const drawnEntry of drawn.entries) {
    if (drawnEntry.decoy) push(`<x:${entryName} xmlns:x="urn:x"><x:loc>/decoy</x:loc></x:${entryName}>`)
    const text = `${drawnEntry.start}${drawnEntry.characters.map(({ character }) => character).join("")}`
    let locText: string
    if (drawnEntry.cdata) {
      locText = `<![CDATA[${text}]]>`
    } else {
      const pieces = [drawnEntry.start, ...drawnEntry.characters.map(written)]
      if (drawnEntry.commentAt >= 0 && drawnEntry.commentAt < pieces.length) {
        pieces.splice(drawnEntry.commentAt, 0, "<!-- note -->")
      }
      locText = pieces.join("")
    }
    const loc = `<${prefix}loc>${drawnEntry.before}${locText}${drawnEntry.after}</${prefix}loc>`
    const lastmod = drawnEntry.lastmod === undefined
      ? ""
      : `<${prefix}lastmod>${drawnEntry.before}${drawnEntry.lastmod}</${prefix}lastmod>`
    const extensions = drawnEntry.extensions
      ? `<${prefix}changefreq>daily</${prefix}changefreq><image:image><image:loc>/image.png</image:loc></image:image>`
      : ""
    const fields = drawnEntry.lastmodFirst ? `${extensions}${lastmod}${loc}` : `${loc}${extensions}${lastmod}`
    push(`<${prefix}${entryName}${" ".repeat(drawnEntry.blanks)}>${fields}</${prefix}${entryName}>`)
    const url = readUrl(text)
    const date = drawnEntry.lastmod?.trim()
    entries.push({
      end: bytes,
      read: url === undefined
        ? undefined
        : date !== undefined && isLastModified(date) && drawn.kind === "UrlSet"
        ? { url: HttpUrl.make(url), lastModified: date }
        : { url: HttpUrl.make(url) }
    })
    push("\n")
  }
  push(`</${prefix}${rootName}>`)
  return { bytes: encode(parts.join("")), rootEnd, entries }
}

/** What reading a sitemap whose entries read as `read` gives. */
const sitemapOf = (kind: "UrlSet" | "Index", read: ReadonlyArray<Sitemap.SitemapUrl>): Sitemap.Sitemap =>
  kind === "Index" ? { _tag: "Index", sitemaps: read.map(({ url }) => url) } : { _tag: "UrlSet", urls: read }

describe("Sitemap properties", () => {
  it.prop(
    "reads a sitemap as the entries written, however its markup, references, blanks and namespaces write them",
    [Arbitrary.schema(DrawnSitemap)],
    ([drawn]) => {
      const { bytes, entries } = writeSitemap(drawn)
      const expected = entries.flatMap(({ read }) => read === undefined ? [] : [read])
      assert.deepStrictEqual(Sitemap.parse(bytes, base), sitemapOf(drawn.kind, expected))
    },
    { arbitrary: { runs: 500 } }
  )

  it.prop(
    "reads a sitemap cut at any byte as the entries whose end tags it holds",
    [
      Arbitrary.schema(DrawnSitemap),
      Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_000 })))
    ],
    ([drawn, at]) => {
      const { bytes, entries, rootEnd } = writeSitemap(drawn)
      const cut = at % (bytes.length + 1)
      const parsed = Sitemap.parse(bytes.subarray(0, cut), base)
      if (cut < rootEnd) {
        assert.deepStrictEqual(plain(parsed), { _tag: "Other" })
        return
      }
      const expected = entries.flatMap(({ end, read }) => end <= cut && read !== undefined ? [read] : [])
      assert.deepStrictEqual(parsed, sitemapOf(drawn.kind, expected))
    },
    { arbitrary: { runs: 500 } }
  )

  it.effect.prop(
    "reads a sitemap gzip-compressed as it reads it uncompressed, and one cut short as a part of it",
    [
      Arbitrary.schema(DrawnSitemap),
      Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_000 })))
    ],
    ([drawn, at]) =>
      Effect.gen(function*() {
        const { bytes } = writeSitemap(drawn)
        const compressed = gzipSync(bytes)
        assert.deepStrictEqual(yield* Sitemap.read(compressed, base), Sitemap.parse(bytes, base))
        const cut = yield* Sitemap.read(compressed.subarray(0, at % (compressed.length + 1)), base)
        const whole = Sitemap.parse(bytes, base)
        if (cut._tag === "UrlSet" && whole._tag === "UrlSet") {
          assert.deepStrictEqual(cut.urls, whole.urls.slice(0, cut.urls.length))
        } else if (cut._tag === "Index" && whole._tag === "Index") {
          assert.deepStrictEqual(cut.sitemaps, whole.sitemaps.slice(0, cut.sitemaps.length))
        } else {
          assert.deepStrictEqual(plain(cut), { _tag: "Other" })
        }
      }),
    { arbitrary: { runs: 200 } }
  )

  it.prop(
    "stopped at any asking, reads a sitemap as a part of what it reads unstopped, and is asked no more",
    [
      Arbitrary.schema(DrawnSitemap),
      Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })))
    ],
    ([drawn, asksBefore]) => {
      const { bytes } = writeSitemap(drawn)
      const whole = Sitemap.parse(bytes, base)
      let asks = 0
      const stopped = Sitemap.parse(bytes, base, () => ++asks > asksBefore)
      assert.isAtMost(asks, asksBefore + 1)
      if (stopped._tag === "UrlSet" && whole._tag === "UrlSet") {
        assert.deepStrictEqual(stopped.urls, whole.urls.slice(0, stopped.urls.length))
      } else if (stopped._tag === "Index" && whole._tag === "Index") {
        assert.deepStrictEqual(stopped.sitemaps, whole.sitemaps.slice(0, stopped.sitemaps.length))
      } else {
        assert.deepStrictEqual(plain(stopped), { _tag: "Other" })
      }
      // Never stopped, it reads as it does without a stop.
      assert.deepStrictEqual(Sitemap.parse(bytes, base, () => false), whole)
    },
    { arbitrary: { runs: 500 } }
  )

  it.prop(
    "never fails on a sitemap changed at up to eight bytes, and gives only URLs a discovery takes and dates a Map's answer takes",
    [
      Arbitrary.schema(DrawnSitemap),
      Arbitrary.array(
        Arbitrary.all({
          at: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_000 }))),
          byte: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })))
        }),
        { maxLength: 8 }
      )
    ],
    ([drawn, changes]) => {
      const { bytes } = writeSitemap(drawn)
      for (const { at, byte } of changes) bytes[at % bytes.length] = byte
      const parsed = Sitemap.parse(bytes, base)
      const urls = parsed._tag === "UrlSet"
        ? parsed.urls.map(({ url }) => url)
        : parsed._tag === "Index"
        ? parsed.sitemaps
        : []
      for (const url of urls) {
        assert.isTrue(Schema.is(HttpUrl)(url), url)
        assert.isAtMost(url.length, maxDiscoveryUrlLength)
      }
      if (parsed._tag === "UrlSet") {
        for (const { lastModified } of parsed.urls) {
          if (lastModified !== undefined) assert.isTrue(isLastModified(lastModified), lastModified)
        }
      }
    },
    { arbitrary: { runs: 1_000 } }
  )
})
