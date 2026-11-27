// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { PlatformError, Schema } from "effect"
import { withoutPathSecrets, withoutPlainTextSecrets, withoutSecrets, withoutTargetSecrets } from "../src/CallerText.ts"

const Label = Schema.String.check(Schema.isPattern(/^[a-z0-9]{1,12}$/))
const Secret = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9]{8,24}$/))
const cut = " [cut: what may hold a URL's secrets left out]"

describe("CallerText.withoutSecrets", () => {
  it("gives a caller's text without a URL's query, fragment or user info, in any form a parser takes", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["#more", "#more"],
      ["div > a.next", "div > a.next"],
      ["li:nth-child(2) > a", "li:nth-child(2) > a"],
      ["a[href='https://reader:pw@x.test/p?token=1']", `a[href='https://x.test/p${cut}`],
      ["a[href='https:\t//reader:pw@x.test/p?token=1']", `a[href='https:\t//x.test/p${cut}`],
      ["a[href='https:reader:pw@x.test/p#frag']", `a[href='https:x.test/p${cut}`],
      ["a[href='https:/\\reader:pw@x.test/p']", `a[href='https:/\\x.test/p']${cut}`],
      // A raw space in a password, and a `\\` in a user name, which a parser escapes.
      ["{bad https://reader:secret sample@shop.example/p", `{bad https://shop.example/p${cut}`],
      // `\e` reads as a CSS escape, so all after where its user info starts goes.
      ["web+notes://us\\er:pw@x.test/", `web+notes://${cut}`],
      // Two URLs in one word: all between the first colon and the last `@` goes.
      [
        "a[href='https:\t//a:SECRET1@x.test/'],a[href='https:\t//c:SECRET2@y.test/']",
        `a[href='https:\t//y.test/']${cut}`
      ],
      ["Open https://x.test/p?token=1 now", `Open https://x.test/p${cut}`],
      // A selector with a `#` after a colon is cut, and says so; an id selector is not.
      ["li:nth-child(2) > a#next", `li:nth-child(2) > a${cut}`],
      ["div#main > a", "div#main > a"],
      // A relative URL, and a scheme-relative one, have no scheme's colon.
      ["a[href='/account?session=SESSIONSECRET']", `a[href='/account${cut}`],
      ["a[href='/p#token=1']", `a[href='/p${cut}`],
      ["a[href='//reader:PASSWORD@x.test/p']", `a[href='//x.test/p']${cut}`],
      // A fragment after a relative path with no `/`, cut from the quote that starts its value.
      ["a[href='page.html#access_token=SECRET']", `a[href='page.html${cut}`],
      ["a[href=\"#token=SECRET\"]", `a[href="${cut}`],
      // A CSS escape in hexadecimal of a `#`, a `?` or an `@`, cut from the escape, or from where user info can start.
      ["a[href=orders\\000023REVIEWFRAGMENT]", `a[href=orders${cut}`],
      ["a[href='/p\\3f token=SECRET']", `a[href='/p${cut}`],
      ["a[href='https://reader:SECRET\\000040x.test/']", `a[href='https://${cut}`],
      ["#\\31 23", `#${cut}`],
      // An unquoted value, whose `#` is escaped, starts at its `=`.
      ["a[href=orders\\#review-fragment]", `a[href=orders\\${cut}`],
      ["[data-x='a'] #main", `[data-x='a'] ${cut}`],
      // A scheme-relative URL with a tab, or `\`, among its slashes, as a parser takes it on an http page.
      ["a[href='/\t/reader:PASSWORD@x.test/p']", `a[href='/\t/x.test/p']${cut}`],
      ["a[href='/\\reader:PASSWORD@x.test/p']", `a[href='/\\x.test/p']${cut}`],
      ["a[href='\\\\reader:PASSWORD@x.test/p']", `a[href='\\\\x.test/p']${cut}`],
      // A path a caller gave, with a query in it, and paths with nothing to cut.
      ["/opt/xrio/chrome?token=SECRET", `/opt/xrio/chrome${cut}`],
      ["/opt/xrio/chrome", "/opt/xrio/chrome"],
      ["/home/me/shots@2x.png", "/home/me/shots@2x.png"]
    ]
    for (const [text, expected] of cases) assert.strictEqual(withoutSecrets(text), expected, text)
  })

  it.prop(
    "gives no part of a URL's user info, query or fragment, however its scheme and slashes are written, or with none, one URL or two",
    [
      Schema.Literals(["https", "http", "ftp", "web+notes"]),
      Schema.Literals(["://", ":", ":\t//", ":/\\", ": //", ":\\", "//", "/\t/", "/\\", "\\\\"]),
      Label,
      Secret,
      Secret,
      Secret,
      Secret,
      Schema.Boolean
    ],
    ([scheme, slashes, host, user, password, query, fragment, twice]) => {
      // A scheme-relative form, one with no colon, has no scheme at all.
      const prefix = slashes.includes(":") ? `${scheme}${slashes}` : slashes
      const url = `${prefix}USER${user}:PASS${password}@${host}.example/p?QUERY${query}#FRAG${fragment}`
      const text = twice ? `a[href='${url}'],a[href='${url}']` : `a[href='${url}']`
      const cleaned = withoutSecrets(text)
      for (const secret of [`USER${user}`, `PASS${password}`, `QUERY${query}`, `FRAG${fragment}`]) {
        assert.notInclude(cleaned, secret, text)
      }
      assert.include(cleaned, `${host}.example/p`)
      assert.isTrue(cleaned.endsWith(cut))
    }
  )
})

/** A file system's error for a missing file at `path`, as Node writes one. */
const notFound = (path: string) =>
  PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method: "writeFile",
    syscall: "open",
    pathOrDescriptor: path,
    description: `ENOENT: no such file or directory, open '${path}'`,
    cause: new Error(`ENOENT: no such file or directory, open '${path}'`)
  })

describe("CallerText.withoutTargetSecrets", () => {
  it("gives a request's target, in any form, without its query, fragment or user info", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["/v1/health", "/v1/health"],
      ["shop.example:443", "shop.example:443"],
      ["/page?token=SECRET", `/page${cut}`],
      ["//reader:SECRET@shop.example/p", `shop.example/p${cut}`],
      ["reader:SECRET@shop.example:443", `shop.example:443${cut}`],
      ["reader@shop.example:443", `shop.example:443${cut}`],
      ["https:/reader:SECRET@shop.example/p?q=1", `shop.example/p${cut}`],
      // An `@` in a query or a fragment is no user info's end.
      ["/page?email=alice@example.com&token=SECRET", `/page${cut}`],
      ["/page#to=alice@example.com&token=SECRET", `/page${cut}`],
      ["//reader:SECRET@shop.example/p?email=a@b.example", `shop.example/p${cut}`]
    ]
    for (const [target, expected] of cases) assert.strictEqual(withoutTargetSecrets(target), expected, target)
  })
})

describe("CallerText.withoutPlainTextSecrets", () => {
  it("cuts a plain text from any `#`, as it cuts a caller's text from a `?` and user info", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["In stock", "In stock"],
      ["page.html#access_token=SECRET", `page.html${cut}`],
      ["#token=SECRET", cut],
      ["Sold out?", `Sold out${cut}`],
      ["Open https://reader:pw@x.test/p now", `Open https://x.test/p now${cut}`]
    ]
    for (const [text, expected] of cases) assert.strictEqual(withoutPlainTextSecrets(text), expected, text)
  })
})

describe("CallerText.withoutPathSecrets", () => {
  it("cuts a path that is no more than a file's name from any `#`, as it cuts every other path", () => {
    const path = "shot#FRAGMENT5521.png"
    assert.notInclude(withoutPathSecrets(notFound(path), path).message, "FRAGMENT5521")
  })

  it("gives a file system error on a path with nothing to cut as it is, its reason whole", () => {
    const error = notFound("/home/me/missing/shots@2x.png")
    assert.strictEqual(withoutPathSecrets(error, "/home/me/missing/shots@2x.png"), error)
  })

  it("cuts the path and description of one on a path that holds a URL's secrets, and drops its cause", () => {
    const path = "/tmp/https:/\treader:PASSWORD@x.test/p?token=QUERY"
    const cleaned = withoutPathSecrets(notFound(path), path)
    assert.strictEqual(cleaned.reason._tag, "NotFound")
    assert.isUndefined(cleaned.cause)
    for (const secret of ["reader", "PASSWORD", "QUERY"]) assert.notInclude(cleaned.message, secret)
    assert.include(cleaned.message, cut)
  })
})
