// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Context, Effect, Layer, Schema } from "effect"
import { OtlpSerialization } from "effect/observability"
import { serialization, withoutUrlSecrets } from "../src/TelemetryExport.ts"

// The parts of a URL, of characters a URL holds unescaped, none of which ends a sentence.
const Label = Schema.String.check(Schema.isPattern(/^[a-z0-9]{1,12}$/))
const Secret = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9]{8,24}$/))
const Path = Schema.String.check(Schema.isPattern(/^(\/[A-Za-z0-9._~'-]{0,10}){0,3}$/))
const Prose = Schema.String.check(Schema.isPattern(/^[A-Za-z ,]{0,20}$/))

describe("withoutUrlSecrets", () => {
  it("writes each URL without its user name and password, query and fragment, and the rest as it was", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["https://reader:pw@shop.example.com/rivers?token=a#b", "https://shop.example.com/rivers"],
      // From the first `?` or `#` after a URL starts, the rest of its line goes, whatever it holds.
      ["See https://x.test/p.", "See https://x.test/p."],
      ["Cannot navigate to https://x.test/p?q=1.", "Cannot navigate to https://x.test/p"],
      ["https://x.test?q=1 and http://y.test#f", "https://x.test"],
      ["https://x.test/p?token=first\tsample", "https://x.test/p"],
      ["data:text/plain,hello world?token=QUERY", "data:text/plain,hello world"],
      // A `data:` URL's `href` may hold a space right after its colon.
      ["data: ,hello?token=QUERY", "data: ,hello"],
      [
        "Cannot navigate to https://shop.example/login?next=https://shop.example/account&token=QUERYSECRET",
        "Cannot navigate to https://shop.example/login"
      ],
      ["https://x.test/p#next=https://y.test/?t=SECRET", "https://x.test/p"],
      // Its other lines stay, so a stack keeps its frames, with a carriage return cut with the query.
      [
        "Lost https://x.test/p?token=QUERY\n    at run (file:///app/a.js:1:2)",
        "Lost https://x.test/p\n    at run (file:///app/a.js:1:2)"
      ],
      ["Lost https://x.test/p?token=QUERY\r\n    at run", "Lost https://x.test/p\n    at run"],
      ["(see https://reader@x.test/p), then", "(see https://x.test/p), then"],
      ["socks5://user:secret@127.0.0.1:1080 refused", "socks5://127.0.0.1:1080 refused"],
      // A `file:` URL's empty host keeps its path, an @ in it included.
      ["file:///alice@work/report", "file:///alice@work/report"],
      // An apostrophe or a backtick is a URL's own character, in its path, user info or query.
      [
        "Cannot navigate to https://shop.example.com/o'neil?token=QUERY.",
        "Cannot navigate to https://shop.example.com/o'neil"
      ],
      ["https://o'neil:PASSWORD@x.test/", "https://x.test/"],
      ["https://x.test/p?a=`b`&token=SECRET", "https://x.test/p"],
      ["'https://x.test/p'", "'https://x.test/p'"],
      // A user name that reads as a scheme is still a user name.
      ["ftp://ftp:PASSWORD@files.example/", "ftp://files.example/"],
      ["https://https:sample@shop.example/p", "https://shop.example/p"],
      ["https://Data:PASSWORD@x.test/", "https://x.test/"],
      // Two URLs written together are two, whatever comes between them.
      [
        "[\"https://shop.example\",\"https://reader:sample@two.example/b\"]",
        "[\"https://shop.example\",\"https://two.example/b\"]"
      ],
      ["https://one.example,https://reader:PASSWORD@two.example/p", "https://one.example,https://two.example/p"],
      // A URL in a JSON text, once or twice escaped, as a log annotation that is an object is.
      ["{\"url\":\"https://x.test/p?token=SECRET\",\"next\":\"value\"}", "{\"url\":\"https://x.test/p"],
      ["{\\\"url\\\":\\\"https://reader:pw@x.test/p\\\"}", "{\\\"url\\\":\\\"https://x.test/p\\\"}"],
      ["{\"url\":\"https://reader:pw@x.test\"}", "{\"url\":\"https://x.test\"}"],
      // A URL right after punctuation, a digit or a word and a hyphen.
      ["...https://shop.example/p?token=sample", "...https://shop.example/p"],
      ["404https://shop.example.com/p?token=QUERY", "404https://shop.example.com/p"],
      ["-https://x.test/p?t=1", "-https://x.test/p"],
      ["Error-blob:null/id?token=sample", "Error-blob:null/id"],
      // Schemes a page's URL is written with without `//`.
      ["blob:null/id?token=QUERY", "blob:null/id"],
      ["about:blank#QUERY", "about:blank"],
      ["blob:https://x.test/uuid?q", "blob:https://x.test/uuid"],
      ["javascript:void(0)?q=1", "javascript:void(0)"],
      // A double quote a host may hold.
      ["https://a\"b.test/p?token=SECRET", "https://a\"b.test/p"],
      // An @ in the path is not user info.
      ["https://x.test/@reader?q=1", "https://x.test/@reader"],
      // Its case and form stay as written, as a parser would not keep them.
      ["HTTPS://Shop.Example.COM", "HTTPS://Shop.Example.COM"],
      // Any `scheme:` with anything after it starts a URL, as a parser writes one of a scheme it does not know, so
      // prose loses what follows a `?` or `#` after a `word:`, and nothing else.
      [
        "No address here, only a question? Error: none. Error: about: none?",
        "No address here, only a question? Error: none. Error: about: none"
      ],
      ["web+notes:/entry?token=QUERY#part", "web+notes:/entry"],
      ["chrome:settings?token=QUERY", "chrome:settings"],
      ["about: blank?token=QUERY#part", "about: blank"],
      // A Windows drive is no scheme: a path from one keeps its `?` and `#`, and a URL after it is still cleaned.
      ["C:\\Keys#2026\\clients.key", "C:\\Keys#2026\\clients.key"],
      ["C:/Keys?x", "C:/Keys?x"],
      [
        "an empty folder is left in C:\\Users\\me\\Keys#2026\\.xrio-0a1b: remove it",
        "an empty folder is left in C:\\Users\\me\\Keys#2026\\.xrio-0a1b: remove it"
      ],
      // A URL of a scheme of one letter has its authority's `//`, and is cleaned.
      ["a://user:pass@host/?q#f", "a://host/"],
      ["{\"path\":\"C:\\\\Keys#2026\"}", "{\"path\":\"C:\\\\Keys#2026\"}"],
      ["C:\\Keys then https://user:pass@host/#frag", "C:\\Keys then https://host/"],
      ["https://user:pass@host/#frag", "https://host/"],
      // `/` escaped as `\/`, as a JSON text may write it.
      [
        "{\"url\":\"https:\\/\\/reader:sample@shop.example\\/p?token=QUERY\"}",
        "{\"url\":\"https:\\/\\/shop.example\\/p"
      ],
      ["{\"url\":\"https:\\/\\/reader:sample@shop.example\"}", "{\"url\":\"https:\\/\\/shop.example\"}"],
      // Two URLs in a JSON text written in another, each `/` escaped twice: the second loses its user info too.
      [
        JSON.stringify(
          JSON.stringify(["https://one.example", "https://reader:pw@two.example/b"]).replaceAll("/", "\\/")
        ),
        JSON.stringify(JSON.stringify(["https://one.example", "https://two.example/b"]).replaceAll("/", "\\/"))
      ]
    ]
    for (const [text, expected] of cases) assert.strictEqual(withoutUrlSecrets(text), expected, text)
  })

  it.prop(
    "leaves a text that holds no colon as it was, and changes nothing more in a text it cleaned",
    [Schema.String],
    ([text]) => {
      if (!text.includes(":")) assert.strictEqual(withoutUrlSecrets(text), text)
      const cleaned = withoutUrlSecrets(text)
      assert.strictEqual(withoutUrlSecrets(cleaned), cleaned)
    }
  )

  it.prop("leaves `://` that starts no URL as it was", [Prose, Label, Secret], ([before, host, query]) => {
    const text = `${before} ://${host}.example?token=${query}`
    assert.strictEqual(withoutUrlSecrets(text), text)
  })

  it.prop(
    "finds a URL right after a digit or punctuation",
    [Schema.Literals(["4", "-", "+", ".", "...", "(", "'"]), Label, Secret],
    ([before, host, query]) => {
      assert.strictEqual(
        withoutUrlSecrets(`${before}https://${host}.example/p?token=${query}`),
        `${before}https://${host}.example/p`
      )
    }
  )

  it("takes time in proportion to a text's length, whatever runs it holds", () => {
    const texts = [
      `${"'".repeat(2 ** 18)}https://x.test/p?token=QUERY`,
      `https://x.test/${"'".repeat(2 ** 18)}/p`,
      `https://x.test/p${"'".repeat(2 ** 18)}`,
      "https://x.test/a?token=QUERY ".repeat(2 ** 14),
      `https://x.test/${"https://y.test/".repeat(2 ** 14)}`,
      "a:".repeat(2 ** 18),
      // A long run of `\`.
      `https://x.test/ ${"\\".repeat(2 ** 18)}`
    ]
    for (const text of texts) {
      const started = performance.now()
      withoutUrlSecrets(text)
      assert.isBelow(performance.now() - started, 5_000, text.slice(0, 40))
    }
  })

  it("reads a long run of a scheme's characters once, not once from each of them", () => {
    // Read once from each, the run's 2^18 characters would take about 2^35 steps.
    const text = `${"a".repeat(2 ** 18)} https://x.test/p?token=QUERY`
    const started = performance.now()
    assert.strictEqual(withoutUrlSecrets(text), `${"a".repeat(2 ** 18)} https://x.test/p`)
    assert.isBelow(performance.now() - started, 5_000)
  })

  it.prop(
    "writes every URL a URL parser writes without its user info, query and fragment, in prose and in JSON",
    [
      Schema.Union([
        Schema.Literals(["http", "https", "ws", "wss", "ftp", "blob", "about", "data", "mailto"]),
        Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9+.-]{0,8}$/))
      ]),
      Schema.Literals(["authority", "opaque", "spaced"]),
      Label,
      Schema.String,
      Secret,
      Secret,
      Secret,
      Secret,
      Prose
    ],
    ([scheme, form, host, path, user, password, query, fragment, before]) => {
      // Parts of any characters, as the parser escapes them: the secrets are told apart by their marks.
      const secrets = `?QUERY${query}#FRAG${fragment}`
      const written = form === "authority"
        ? `${scheme}://USER${user}:PASS${password}@${host}.example/${path}${secrets}`
        : form === "opaque"
        ? `${scheme}:${host}/${path}${secrets}`
        : `${scheme}: ${host}/${path}${secrets}`
      const href = URL.parse(written)?.href
      if (href === undefined) return
      // Each text with the `//` it writes, by which the scheme and host it keeps are found.
      const escaped = JSON.stringify({ url: href }).replaceAll("/", "\\/")
      const texts: ReadonlyArray<readonly [string, string]> = [
        [`${before} ${href} after`, "//"],
        [JSON.stringify({ url: href, after: "after" }), "//"],
        [JSON.stringify(JSON.stringify([href])), "//"],
        // A JSON text that escapes `/`, as some writers do, and that text written in another.
        [escaped, "\\/\\/"],
        [JSON.stringify(escaped), "\\\\/\\\\/"]
      ]
      for (const [text, slashes] of texts) {
        const cleaned = withoutUrlSecrets(text)
        for (const secret of [`USER${user}`, `PASS${password}`, `QUERY${query}`, `FRAG${fragment}`]) {
          assert.notInclude(cleaned, secret, text)
        }
        // What is not a secret stays: a URL with an authority keeps its scheme and host.
        if (form === "authority") assert.include(cleaned, `${scheme}:${slashes}${host}.example`, text)
      }
    }
  )

  it.prop(
    "keeps no user name, password, query or fragment of a URL in prose, and keeps its scheme, host and path",
    [Prose, Label, Path, Secret, Secret, Secret, Prose],
    ([before, host, path, user, query, fragment, after]) => {
      const url = `https://${user}:${user}@${host}.example${path}`
      const cleaned = withoutUrlSecrets(`${before} ${url}?token=${query}#${fragment} ${after}`)
      // The rest of the line goes with the query, and the next line stays as it was.
      assert.strictEqual(cleaned, `${before} https://${host}.example${path}`)
      for (const secret of [user, query, fragment]) assert.notInclude(cleaned, secret)
      const twoLines = withoutUrlSecrets(`${before} ${url}?token=${query} ${after}\n${after}`)
      assert.strictEqual(twoLines, `${before} https://${host}.example${path}\n${after}`)
    }
  )
})

describe("serialization", () => {
  it.effect("writes OTLP/HTTP's JSON, a number that is not finite as a string, bytes as base64, and URL attributes cut", () =>
    Effect.gen(function*() {
      const built = yield* Layer.build(serialization)
      const body = Context.get(built, OtlpSerialization.OtlpSerialization).logs({
        resourceLogs: [{
          resource: { attributes: [], droppedAttributesCount: 0 },
          scopeLogs: [{
            scope: { name: "xrio" },
            logRecords: [{
              timeUnixNano: "1",
              observedTimeUnixNano: "1",
              severityNumber: 13,
              severityText: "WARN",
              body: { stringValue: "At https://x.test/p?token=QUERYSECRET4821" },
              attributes: [
                { key: "ratio", value: { doubleValue: Number.POSITIVE_INFINITY } },
                { key: "raw", value: { bytesValue: Uint8Array.from([1, 2, 3]) } },
                // A query or fragment alone, as Effect's HTTP server records a request's, holds no URL to find.
                { key: "url.query", value: { stringValue: "token=QUERYSECRET1187" } },
                { key: "url.fragment", value: { stringValue: "FRAGMENTSECRET5003" } },
                { key: "url.path", value: { stringValue: "/v1/health" } },
                // A request's target, with no scheme, under a key that names a URL.
                { key: "http.url", value: { stringValue: "/page?token=TARGETSECRET2290#part" } },
                // A scheme-relative target, or one Node takes with a single slash, holding user info.
                { key: "http.target", value: { stringValue: "//reader:PASSWORDSECRET6161@shop.example/p" } },
                { key: "url", value: { stringValue: "https:/reader:PASSWORDSECRET6161@shop.example/p" } },
                { key: "http.route", value: { stringValue: "/page" } },
                // A request's path, and its whole URL, whose target holds user info.
                { key: "url.path", value: { stringValue: "//reader:PASSWORDSECRET6161@shop.example/p" } },
                {
                  key: "url.full",
                  value: { stringValue: "http://127.0.0.1:4318//reader:PASSWORDSECRET6161@shop.example/p" }
                },
                // A whole URL whose query holds an `@`, as Effect records every request `xrio serve` takes.
                {
                  key: "url.full",
                  value: {
                    stringValue: "http://127.0.0.1:4318/v1/health?email=alice@example.com&session=TARGETSECRET2290"
                  }
                },
                { key: "http.request.target", value: { stringValue: "/page#FRAGMENTSECRET4418" } }
              ],
              droppedAttributesCount: 0
            }]
          }]
        }]
      })
      const text = body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : ""
      assert.include(text, "\"stringValue\":\"At https://x.test/p\"")
      assert.include(text, "\"doubleValue\":\"Infinity\"")
      assert.include(text, "\"bytesValue\":\"AQID\"")
      assert.notInclude(text, "QUERYSECRET4821")
      assert.include(
        text,
        "{\"key\":\"url.query\",\"value\":{\"stringValue\":\"[cut: what may hold a URL's secrets left out]\"}}"
      )
      assert.include(text, "\"stringValue\":\"/v1/health\"")
      assert.include(text, "{\"key\":\"http.route\",\"value\":{\"stringValue\":\"/page\"}}")
      assert.include(
        text,
        "{\"key\":\"url.full\",\"value\":{\"stringValue\":\"http://127.0.0.1:4318/v1/health [cut: what may hold a URL's secrets left out]\"}}"
      )
      assert.include(
        text,
        "{\"key\":\"url.path\",\"value\":{\"stringValue\":\"shop.example/p [cut: what may hold a URL's secrets left out]\"}}"
      )
      assert.include(text, "\"stringValue\":\"/page [cut: what may hold a URL's secrets left out]\"")
      for (
        const secret of [
          "QUERYSECRET1187",
          "FRAGMENTSECRET5003",
          "TARGETSECRET2290",
          "PASSWORDSECRET6161",
          "reader",
          "FRAGMENTSECRET4418"
        ]
      ) {
        assert.notInclude(text, secret)
      }
    }).pipe(Effect.scoped))
})
