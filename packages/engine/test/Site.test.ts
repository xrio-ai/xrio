// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { HttpUrl } from "@xrio/contract"
import { Schema } from "effect"
import * as Site from "../src/Site.ts"

const siteOf = (url: string): string => Site.of(HttpUrl.make(url))

describe("Site.of", () => {
  it("is the registrable domain of the URL's host, under the Public Suffix List", () => {
    const cases = [
      ["https://shop.amazon.com/item?id=1", "amazon.com"],
      ["http://amazon.com:8080/", "amazon.com"],
      ["https://www.bbc.co.uk/news", "bbc.co.uk"],
      ["https://a.b.c.example.museum/", "example.museum"],
      // Upper case, an internationalized name and the DNS root's dot, as a browser reads them.
      ["https://WWW.Example.COM./", "example.com"],
      ["https://www.пример.рф/", "xn--e1afmkfd.xn--p1ai"],
      // A name under no listed suffix is under one of a single label.
      ["http://pages.shop.test/", "shop.test"]
    ] as const
    for (const [url, site] of cases) assert.strictEqual(siteOf(url), site, url)
  })

  it("keeps the list's private suffixes, as a browser does, so that each site under them is a Site of its own", () => {
    assert.strictEqual(siteOf("https://alice.github.io/blog/"), "alice.github.io")
    assert.notStrictEqual(siteOf("https://alice.github.io/"), siteOf("https://bob.github.io/"))
  })

  it("is the host itself when it has no registrable domain", () => {
    const cases = [
      ["http://127.0.0.1:3000/", "127.0.0.1"],
      ["http://[::1]:3000/", "[::1]"],
      ["http://localhost/", "localhost"],
      ["https://github.io/", "github.io"]
    ] as const
    for (const [url, site] of cases) assert.strictEqual(siteOf(url), site, url)
  })

  it.prop(
    "is the same for every host under a Site",
    [
      Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9]([a-z0-9-]{0,20}[a-z0-9])?$/))),
      Schema.Literals(["amazon.com", "bbc.co.uk", "alice.github.io", "shop.test"])
    ],
    ([labels, site]) => {
      const host = [...labels, site].join(".")
      assert.strictEqual(siteOf(`https://${host}/`), site)
    }
  )
})
