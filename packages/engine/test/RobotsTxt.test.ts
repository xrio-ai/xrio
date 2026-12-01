// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import { vi } from "vitest"
import * as RobotsTxt from "../src/RobotsTxt.ts"

const parse = (text: string) => RobotsTxt.parse(new TextEncoder().encode(text))

/** A file's bytes: each text as UTF-8, and each list of bytes as it is, which may be no UTF-8 at all. */
const bytesOf = (...parts: ReadonlyArray<string | ReadonlyArray<number>>) => {
  const encoded = parts.map((part) => typeof part === "string" ? new TextEncoder().encode(part) : Uint8Array.from(part))
  const body = new Uint8Array(encoded.reduce((sum, part) => sum + part.byteLength, 0))
  let at = 0
  for (const part of encoded) {
    body.set(part, at)
    at += part.byteLength
  }
  return body
}

const sizeOf = (text: string) => new TextEncoder().encode(text).byteLength

/** A file's text of up to `maxBytes`: `head`, `unit` as often as fits, and `tail`. */
const filled = (head: string, unit: string, tail: string) =>
  `${head}${unit.repeat(Math.floor((RobotsTxt.maxBytes - sizeOf(head) - sizeOf(tail)) / sizeOf(unit)))}${tail}`

const url = (path: string) => new URL(`https://example.com${path}`)

/** Whether `robots` allows the path, with its query, on `example.com`. */
const allows = (robots: RobotsTxt.RobotsTxt, path: string) => RobotsTxt.allows(robots, url(path))

describe("RobotsTxt.parse and allows, by RFC 9309's examples", () => {
  // Section 5.1, read as the `*` group reads it.
  const simple = parse(
    [
      "User-Agent: *",
      "Disallow: *.gif$",
      "Disallow: /example/",
      "Allow: /publications/",
      "",
      "User-Agent: foobot",
      "Disallow:/",
      "Allow:/example/page.html",
      "Allow:/example/allowed.gif",
      "",
      "User-Agent: barbot",
      "User-Agent: bazbot",
      "Disallow: /example/page.html",
      "",
      "User-Agent: quxbot",
      "",
      "EOF"
    ].join("\n")
  )

  it("obeys the `*` group and no other", () => {
    assert.isFalse(allows(simple, "/example/page.html"))
    assert.isFalse(allows(simple, "/example/allowed.gif"))
    assert.isFalse(allows(simple, "/images/a.gif"))
    assert.isTrue(allows(simple, "/images/a.gif?size=2"))
    assert.isTrue(allows(simple, "/publications/"))
    assert.isTrue(allows(simple, "/"))
  })

  it("lets the most specific rule decide, by its octets (section 5.2)", () => {
    const robots = parse("User-Agent: *\nAllow: /example/page/\nDisallow: /example/page/disallowed.gif\n")
    assert.isTrue(allows(robots, "/example/page/"))
    assert.isTrue(allows(robots, "/example/page/other.gif"))
    assert.isFalse(allows(robots, "/example/page/disallowed.gif"))
  })

  it("lets `Allow` win a tie", () => {
    const robots = parse("User-agent: *\nDisallow: /page\nAllow: /page\nDisallow: /*.php\nAllow: /x*.php\n")
    assert.isTrue(allows(robots, "/page"))
    assert.isTrue(allows(robots, "/x.php"))
    assert.isFalse(allows(robots, "/y.php"))
  })

  it("reads `*` as any run of characters and a final `$` as the end, and a `$` elsewhere as itself (section 2.2.3)", () => {
    const exactly = parse("User-agent: *\nDisallow: /this/path/exactly$\n")
    assert.isFalse(allows(exactly, "/this/path/exactly"))
    assert.isTrue(allows(exactly, "/this/path/exactly/"))
    assert.isTrue(allows(exactly, "/this/path/exactly?q"))
    const robots = parse("User-agent: *\nDisallow: /this/*/exactly\nDisallow: /a$b\nDisallow: /*/c*$\n")
    assert.isFalse(allows(robots, "/this/one/two/exactly-so"))
    assert.isTrue(allows(robots, "/this/exactly"))
    assert.isFalse(allows(robots, "/a$b"))
    assert.isTrue(allows(robots, "/ab"))
    assert.isFalse(allows(robots, "/x/cat"))
  })

  it("matches a percent-encoded `*` or `$` in a pattern to the character itself in a path (section 2.2.3)", () => {
    const robots = parse("User-agent: *\nDisallow: /path/file-with-a-%2A.html\nDisallow: /path/foo-%24\n")
    assert.isFalse(allows(robots, "/path/file-with-a-*.html"))
    assert.isTrue(allows(robots, "/path/file-with-a-b.html"))
    assert.isFalse(allows(robots, "/path/foo-$"))
    assert.isTrue(allows(robots, "/path/foo-"))
  })

  it("compares paths in the RFC's encoded form (section 2.2.2)", () => {
    const robots = parse("User-agent: *\nDisallow: /foo/bar/ツ\nDisallow: /foo/bar/baz\nDisallow: /x?q=%e2%9c%93\n")
    assert.isFalse(allows(robots, "/foo/bar/%E3%83%84"))
    assert.isFalse(allows(robots, "/foo/bar/ツ"))
    assert.isFalse(allows(robots, "/foo/bar/%62%61%7A"))
    assert.isFalse(allows(robots, "/x?q=%E2%9C%93"))
    assert.isTrue(allows(robots, "/foo/bar/%2F"))
  })

  it("combines every `*` group, a `User-agent` line after a rule starting the next group (section 2.2.1)", () => {
    const robots = parse(
      [
        "User-agent: foobot",
        "Disallow: /foo",
        "User-agent: *",
        "Disallow: /star",
        "User-agent: barbot",
        "",
        "User-agent: * # every crawler",
        "Sitemap: https://example.com/sitemap.xml",
        "User-agent: bazbot",
        "Disallow: /shared"
      ].join("\n")
    )
    assert.isTrue(allows(robots, "/foo"))
    assert.isFalse(allows(robots, "/star"))
    assert.isFalse(allows(robots, "/shared"))
  })

  it("allows every path when no group is `*`, or before any `User-agent` line", () => {
    assert.isTrue(allows(parse("Disallow: /\nUser-agent: foobot\nDisallow: /\n"), "/page"))
    assert.isTrue(allows(parse(""), "/page"))
    assert.isTrue(allows(parse("User-agent: *\nDisallow:\n"), "/page"))
  })

  it("skips a `User-agent` line that names no product token alone, which changes no group (section 2.3.1.5)", () => {
    // Crawlers use the lines they can parse, so a rule after such a line stays in the group before it.
    for (const agent of ["", "* every crawler", "Foo-Bot/1.2", "**"]) {
      const robots = parse(`User-agent: *\nDisallow: /first\nUser-agent: ${agent}\nDisallow: /private\n`)
      assert.isFalse(allows(robots, "/private"), agent)
    }
    // Nor does such a line give the `*` group's rules to another group's.
    const malformed = parse(
      [
        "User-agent: *",
        "Disallow: /private",
        "User-agent: OtherBot",
        "Disallow: /elsewhere",
        "User-agent: * extra",
        "Allow: /private"
      ].join("\n")
    )
    assert.isFalse(allows(malformed, "/private"))
    // A token alone, with a comment or blanks after it, is read.
    assert.isFalse(allows(parse("User-agent: *  # every crawler\nDisallow: /all\n"), "/all"))
    assert.isTrue(allows(parse("User-agent: Foo_Bot\t\nDisallow: /all\n"), "/all"))
  })

  it("skips a rule whose value is no path pattern, which changes no group (section 2.3.1.5)", () => {
    // A tab or a space inside a value is no part of a path pattern, so the line is no rule.
    const tab = parse("User-agent: *\nDisallow: /private\nAllow: /private\tsecret\nAllow: /private secret\n")
    assert.isFalse(allows(tab, "/private%09secret"))
    assert.isFalse(allows(tab, "/private%20secret"))
    // A value that starts with neither `/` nor `*` ends no run of `User-agent` lines.
    const relative = parse("User-agent: *\nDisallow: private\nUser-agent: OtherBot\nDisallow: /private\n")
    assert.isFalse(allows(relative, "/private"))
    const unslashed = parse("User-agent: *\nDisallow: private/\nUser-agent: foobot\nDisallow: /secret\n")
    assert.isFalse(allows(unslashed, "/secret"))
    // An empty value is a rule, which matches nothing and ends the run.
    const empty = parse("User-agent: *\nDisallow:\nUser-agent: foobot\nDisallow: /secret\n")
    assert.isTrue(allows(empty, "/secret"))
  })

  it("skips whole a line of malformed UTF-8 or with a control character but the tab, its comment included (section 2.2)", () => {
    const head = "User-agent: *\nDisallow: /private\n"
    // A NUL is no character of a comment, so the line is no rule, though its fields before the `#` read as one.
    assert.isFalse(RobotsTxt.allows(RobotsTxt.parse(bytesOf(head, "Allow: /private #", [0x00], "\n")), url("/private")))
    assert.isFalse(RobotsTxt.allows(RobotsTxt.parse(bytesOf(head, "Allow: /private\x01\n")), url("/private%01")))
    // A byte that is no UTF-8 is not read as U+FFFD, which would make a longer `Allow`.
    const malformed = RobotsTxt.parse(bytesOf(head, "Allow: /private", [0xff], "\n"))
    assert.isFalse(RobotsTxt.allows(malformed, url("/private%EF%BF%BD")))
    for (const sequence of [[0x80], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xe3, 0x83]]) {
      const robots = RobotsTxt.parse(bytesOf(head, "Allow: /private", sequence, "\nAllow: /public\n"))
      assert.deepStrictEqual(robots, parse(`${head}Allow: /public\n`), sequence.join(" "))
    }
    // U+FFFD written as UTF-8, and DEL and a C1 control, which the grammar allows, are read.
    const written = parse(`${head}Allow: /private�\nAllow: /private\x7F\nAllow: /private\u0085\n`)
    for (const path of ["/private%EF%BF%BD", "/private%7F", "/private%C2%85"]) {
      assert.isTrue(RobotsTxt.allows(written, url(path)), path)
    }
    // A skipped `User-agent` line, like any other, changes no group.
    const agent = RobotsTxt.parse(
      bytesOf("User-agent: *\nDisallow: /a\nUser-agent: foobot", [0xff], "\nDisallow: /b\n")
    )
    assert.isFalse(RobotsTxt.allows(agent, url("/b")))
    // A byte order mark is taken off the file's start alone: inside it, it is a character of the line.
    const byteOrderMark = String.fromCharCode(0xfeff)
    assert.isTrue(allows(parse(`User-agent: *\n${byteOrderMark}Disallow: /a\n`), "/a"))
  })

  it("reads a byte order mark, keys in any case, blanks around `:`, comments and every kind of line break", () => {
    const byteOrderMark = String.fromCharCode(0xfeff)
    const robots = parse(
      `${byteOrderMark}uSeR-AgEnT :\t*\r\n  DISALLOW  :  /a # no\rdisallow: /b\n#Disallow: /c\nDisallow /d\n`
    )
    assert.isFalse(allows(robots, "/a"))
    assert.isFalse(allows(robots, "/b"))
    assert.isTrue(allows(robots, "/c"))
    assert.isTrue(allows(robots, "/d"))
  })

  it("takes off spaces and tabs alone around a value, any other blank being part of the pattern (section 2.2)", () => {
    const noBreakSpace = String.fromCharCode(0xa0)
    const trailing = parse(`User-agent: *\nDisallow: /private\nAllow: /private${noBreakSpace}\n`)
    assert.isFalse(allows(trailing, "/private/report"))
    assert.isTrue(allows(trailing, `/private${noBreakSpace}`))
    // A value that starts with a no-break space is no path pattern, and matches nothing.
    const leading = parse(`User-agent: *\nDisallow: /private\nAllow:${noBreakSpace}/private\n`)
    assert.isFalse(allows(leading, "/private"))
  })

  it("always allows /robots.txt, however its path is written, and no other URL", () => {
    const robots = parse("User-agent: *\nDisallow: /\n")
    assert.isTrue(allows(robots, "/robots.txt"))
    assert.isTrue(allows(robots, "/%72obots.txt"))
    assert.isFalse(allows(robots, "/robots.txt.bak"))
    assert.isFalse(allows(robots, "/robots.txt?download=1"))
  })

  it("matches an empty query, which makes another URL than none", () => {
    const robots = parse("User-agent: *\nDisallow: /private?$\n")
    assert.isFalse(allows(robots, "/private?"))
    assert.isFalse(allows(robots, "/private?#top"))
    assert.isTrue(allows(robots, "/private"))
    assert.isTrue(allows(robots, "/private#top"))
  })

  it("compares a reserved character as written, and one a URL always encodes encoded, whichever way a pattern writes it", () => {
    // `'` is reserved: encoded, it is another URI, so the two rules name two paths.
    const apostrophe = parse("User-agent: *\nDisallow: /book's$\nAllow: /book%27s$\n")
    assert.isFalse(allows(apostrophe, "/book's"))
    assert.isTrue(allows(apostrophe, "/book%27s"))
    // `^` and `|` are allowed nowhere in a URI unencoded, so they compare encoded, as a URL's path sends `^`.
    const marks = parse("User-agent: *\nDisallow: /a^b\nDisallow: /c%7cd\n")
    assert.isFalse(allows(marks, "/a^b"))
    assert.isFalse(allows(marks, "/a%5Eb"))
    assert.isFalse(allows(marks, "/c|d"))
  })

  it("compares every printable ASCII character but `#`, `*` and `$` by its class in RFC 3986, written plainly or encoded", () => {
    // RFC 3986's classes, section 2: what a URI may hold unencoded is unreserved, reserved or `%`. Every
    // other printable character is excluded, and so compares the same plainly or encoded, as an unreserved
    // one does; a reserved one is another URI encoded. A `%` that starts no escape is the character, `%25`.
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    const unreserved = `${letters}${letters.toLowerCase()}0123456789-._~`
    const reserved = ":/?#[]@!$&'()*+,;="
    // `#` starts a comment; `*` and `$` are the pattern's own, tested above.
    const special = "#*$"
    const excluded: Array<string> = []
    for (let code = 0x21; code < 0x7f; code++) {
      const character = String.fromCharCode(code)
      if (!unreserved.includes(character) && !reserved.includes(character) && character !== "%") {
        excluded.push(character)
      }
      if (special.includes(character)) continue
      const encoded = `%${code.toString(16).toUpperCase()}`
      const same = !reserved.includes(character)
      // A URL reads a `\` in a path as `/` and a `?` as the query's start, so those two are put in the query.
      const query = character === "\\" || character === "?"
      const rule = query ? `/p?x${character}y$` : `/x${character}y$`
      const robots = parse(`User-agent: *\nDisallow: ${rule}\n`)
      const path = (written: string) => query ? `/p?x${written}y` : `/x${written}y`
      assert.isFalse(allows(robots, path(character)), `${character} written plainly`)
      assert.strictEqual(allows(robots, path(encoded)), !same, `${character} encoded`)
    }
    // The classes leave these out, the marks the module compares encoded.
    assert.strictEqual(excluded.join(""), "\"<>\\^`{|}")
  })

  it("reads a `%` that starts no escape as the character, `%25`, which starts no escape with what follows it", () => {
    const sale = parse("User-agent: *\nDisallow: /sale%$\n")
    assert.isFalse(allows(sale, "/sale%25"))
    assert.isFalse(allows(sale, "/sale%"))
    // `%%32F` is a `%`, an encoded `2` and an `F`: decoding the `2` makes no `%2F` of it.
    const formed = parse("User-agent: *\nDisallow: /p%2F$\nAllow: /p%%32F$\n")
    assert.isFalse(allows(formed, "/p%2F"))
    assert.isTrue(allows(formed, "/p%252F"))
  })

  it("keeps every `Sitemap` line's value in order, whatever its group", () => {
    const robots = parse(
      "Sitemap: https://example.com/a.xml\nUser-agent: foobot\nsitemap:https://example.com/b.xml # b\nSitemap:\n"
    )
    assert.deepStrictEqual(robots.sitemaps, ["https://example.com/a.xml", "https://example.com/b.xml"])
  })

  it("reads the first 500 KiB alone, leaving out a line the limit cuts", () => {
    const head = "User-agent: *\nDisallow: /kept\n"
    const filler = `#${"x".repeat(RobotsTxt.maxBytes - head.length - "Disallow: /cut".length - 2)}\n`
    const robots = parse(`${head}${filler}Disallow: /cutting\nDisallow: /past\n`)
    assert.isFalse(allows(robots, "/kept"))
    // The limit falls inside `/cutting`, which read as `/cut` would disallow `/cutter`.
    assert.isTrue(allows(robots, "/cutter"))
    assert.isTrue(allows(robots, "/past"))
    // A file of exactly the limit is read whole, its last line too.
    const whole = `${head}${filler}Disallow: /cut`
    assert.strictEqual(new TextEncoder().encode(whole).byteLength, RobotsTxt.maxBytes)
    assert.isFalse(allows(parse(whole), "/cutter"))
  })

  it("matches a long path against as many patterns made to backtrack as a 500 KiB file holds", () => {
    // Each pattern's runs of `a` are found at their first place, so none
    // makes the matcher retry the ones before it, and each pattern differs,
    // so that none is kept once for another. Each fails only at its end,
    // having read the whole path.
    const lines = Array.from({ length: 5_000 }, (_, index) => `Disallow: /${"*a".repeat(40)}*b${index}`)
    const text = `User-agent: *\n${lines.join("\n")}\n`
    assert.isAtMost(text.length, RobotsTxt.maxBytes)
    const robots = parse(text)
    assert.strictEqual(robots.rules.length, 5_000)
    assert.isTrue(allows(robots, `/${"a".repeat(8_000)}`))
  })

  it("runs no regular expression on a file, so that none backtracks over the worst lines of 500 KiB", () => {
    const files = [
      // Blanks inside a value, which a pattern for blanks at its end tries from each.
      filled("User-agent: *\nAllow: /path", " ", "suffix\n"),
      filled("User-agent: *\nDisallow:", "\t ", "\n"),
      filled("", " ", ": value\n"),
      // A product token that fails at its last character.
      filled("User-agent: ", "a", "!\nDisallow: /\n"),
      // Escapes to read, wildcards to split and a comment of marks.
      filled("User-agent: *\nDisallow: /", "%4", "\n"),
      filled("User-agent: *\nDisallow: /", "*a", "$\n"),
      filled("#", "#", "\n"),
      filled("", "\r", ""),
      filled("User-agent: *\nDisallow: /", "ツ", "\n")
    ].map((text) => new TextEncoder().encode(text))
    files.push(bytesOf("User-agent: *\nDisallow: /", Array.from({ length: RobotsTxt.maxBytes - 64 }, () => 0xe3), "\n"))
    const paths = [url(`/${"a".repeat(8_000)}`), url(`/${"%4".repeat(4_000)}`), url("/robots.txt")]
    // The work a regular expression does on the file is counted, not timed: its engine runs no step on it.
    const exec = vi.spyOn(RegExp.prototype, "exec")
    try {
      for (const file of files) {
        assert.isAtMost(file.byteLength, RobotsTxt.maxBytes)
        const robots = RobotsTxt.parse(file)
        for (const path of paths) RobotsTxt.allows(robots, path)
      }
      assert.strictEqual(exec.mock.calls.length, 0)
    } finally {
      exec.mockRestore()
    }
  })
})

/** A short path of a few characters, which patterns from the same few match often. */
const Path = Schema.Array(Schema.Literals(["/", "a", "b"])).check(Schema.isMaxLength(8)).pipe(
  Arbitrary.schema,
  Arbitrary.map((parts) => `/${parts.join("")}`)
)

/** A pattern from the same characters and `*`, ending in `$` or not. */
const Pattern = Schema.Struct({
  parts: Schema.Array(Schema.Literals(["/", "a", "b", "*"])).check(Schema.isMaxLength(6)),
  starred: Schema.Boolean,
  anchored: Schema.Boolean
}).pipe(
  Arbitrary.schema,
  Arbitrary.map(({ anchored, parts, starred }) => `${starred ? "*" : "/"}${parts.join("")}${anchored ? "$" : ""}`)
)

/** What a pattern of `Pattern`'s characters matches, as a regular expression says. */
const reference = (pattern: string, path: string) => {
  const anchored = pattern.endsWith("$")
  const body = (anchored ? pattern.slice(0, -1) : pattern).split("*").join(".*")
  return new RegExp(`^${body}${anchored ? "$" : ""}`, "s").test(path)
}

/** Rules of `Pattern`s, some allowing and some disallowing. */
const Rules = Arbitrary.array(Arbitrary.all({ allow: Arbitrary.schema(Schema.Boolean), pattern: Pattern }), {
  maxLength: 6
})

/** A rule as a file writes it. */
interface RuleWritten {
  readonly allow: boolean
  readonly pattern: string
}

const ruleLine = ({ allow, pattern }: RuleWritten) => `${allow ? "Allow" : "Disallow"}: ${pattern}`

/** A group's `User-agent` lines: `*` or other crawlers' tokens, one at least. */
const Agents = Schema.NonEmptyArray(Schema.Literals(["*", "foobot", "* extra", "Foo-Bot/1.2", "**", ""])).check(
  Schema.isMaxLength(3)
)

/** The group each of `Agents`' lines names: `*`, another crawler's, or none, a line that is no product token alone. */
const groupNamed = {
  "*": "*",
  foobot: "other",
  "* extra": "none",
  "Foo-Bot/1.2": "none",
  "**": "none",
  "": "none"
} as const

/** How a line of a file is written: its key's case, the blanks around it, a comment, and its line break. */
const Spelling = Schema.Struct({
  upper: Schema.Boolean,
  before: Schema.Literals(["", " ", "\t "]),
  after: Schema.Literals(["", " ", "\t"]),
  comment: Schema.Boolean,
  lineBreak: Schema.Literals(["\n", "\r\n", "\r"])
})

const write = (key: string, value: string, spelling: typeof Spelling.Type) =>
  `${spelling.before}${
    spelling.upper ? key.toUpperCase() : key
  }${spelling.after}:${spelling.after}${value}${spelling.after}${
    spelling.comment ? "# note: /x" : ""
  }${spelling.lineBreak}`

/** A line the grammar reads, or an empty one: a group's start, a rule, a sitemap or a comment, some with a comment after them. */
const ReadableLine = Arbitrary.map(
  Arbitrary.all({
    kind: Arbitrary.schema(Schema.Literals(["*", "foobot", "allow", "disallow", "sitemap", "comment", "empty"])),
    pattern: Pattern,
    commented: Arbitrary.schema(Schema.Boolean)
  }),
  ({ commented, kind, pattern }) => {
    const record = {
      "*": "User-agent: *",
      foobot: "User-agent: foobot",
      allow: `Allow: ${pattern}`,
      disallow: `Disallow: ${pattern}`,
      sitemap: "Sitemap: https://example.com/s.xml",
      comment: "",
      empty: ""
    }[kind]
    return kind === "empty" ? "" : `${record}${commented || kind === "comment" ? " # note" : ""}`
  }
)

/**
 * Bytes no line the grammar reads holds: controls but the tab, a line's
 * ends aside, and UTF-8 that RFC 3629 rules out, as a lone continuation byte,
 * an overlong form, a surrogate, a code point past U+10FFFF and a sequence
 * cut short.
 */
const excludedBytes = [
  [0x00],
  [0x01],
  [0x0b],
  [0x0c],
  [0x1b],
  [0x1f],
  [0xff],
  [0x80],
  [0xc0, 0xaf],
  [0xe0, 0x80, 0xaf],
  [0xed, 0xa0, 0x80],
  [0xf4, 0x90, 0x80, 0x80],
  [0xe3, 0x83]
] as const

/**
 * Text a pattern can hold after its `/`: any characters but the C0 controls,
 * the space and `#`, which no pattern holds, with escapes, `%`s and the
 * pattern's own marks drawn often among them. DEL and the C1 controls, which
 * a pattern may hold, are drawn too.
 */
const PatternText = Arbitrary.map(
  Arbitrary.schema(
    Schema.Array(
      Schema.Union([
        Schema.String,
        Schema.Literals([
          "%",
          "%2",
          "%41",
          "%7e",
          "%2f",
          "%%32F",
          "%%37e",
          "%%34%31",
          "%e2%9c%93",
          "%zz",
          "%25",
          "2",
          "F",
          "*",
          "$"
        ])
      ])
    ).check(Schema.isMaxLength(6))
  ),
  (pieces) => {
    let text = ""
    for (const character of pieces.join("")) {
      if ((character.codePointAt(0) ?? 0) > 0x20 && character !== "#") text += character
    }
    return text
  }
)

describe("RobotsTxt properties", () => {
  it.prop(
    "matches a pattern to a path as a regular expression of its `*` and `$` does",
    [Pattern, Path],
    ([pattern, path]) => {
      const robots = parse(`User-agent: *\nDisallow: ${pattern}\n`)
      assert.strictEqual(allows(robots, path), !reference(pattern, path), `${pattern} ${path}`)
    },
    // About a third of the draws match, 331 to 357 of 1,000 in five seeds sampled, so each run draws both.
    { arbitrary: { runs: 1_000 } }
  )

  it.prop(
    "decides by the longest matching rule, `Allow` on a tie, and allows when none matches",
    [Rules, Path],
    ([rules, path]) => {
      const text = rules.map(ruleLine).join("\n")
      const matching = rules.filter(({ pattern }) => reference(pattern, path))
      const longest = Math.max(-1, ...matching.map(({ pattern }) => pattern.length))
      const expected = matching.length === 0 ||
        matching.some(({ allow, pattern }) => allow && pattern.length === longest)
      assert.strictEqual(allows(parse(`User-agent: *\n${text}\n`), path), expected, `${text}\n${path}`)
    },
    // A rule matches in 535 to 573 draws of 1,000 in five seeds sampled, and an `Allow` and a `Disallow`
    // both match, the case a length or a tie decides, in 165 to 196.
    { arbitrary: { runs: 1_000 } }
  )

  it.prop(
    "reads the rules of every `*` group and no other, and every sitemap, however each line is written",
    [
      Arbitrary.array(
        Arbitrary.all({
          agents: Arbitrary.schema(Agents),
          rules: Rules,
          sitemaps: Arbitrary.schema(
            Schema.Array(Schema.Literals(["https://example.com/s.xml", "/t.xml"])).check(
              Schema.isMaxLength(2)
            )
          ),
          spellings: Arbitrary.schema(Schema.NonEmptyArray(Spelling))
        }),
        { maxLength: 4 }
      ),
      Path
    ],
    ([groups, path]) => {
      let text = ""
      for (const { agents, rules, sitemaps, spellings } of groups) {
        const lines = [
          ...agents.map((agent) => ["User-agent", agent] as const),
          ...rules.map(({ allow, pattern }) => [allow ? "Allow" : "Disallow", pattern] as const),
          ...sitemaps.map((sitemap) => ["Sitemap", sitemap] as const)
        ]
        text += lines.map(([key, value], index) => write(key, value, spellings[index % spellings.length]!)).join("")
      }
      // A group with no rules shares the next one's, since its `User-agent` lines run on into that one's. A
      // line that names no product token is skipped, so a group of those alone adds its rules to the group before.
      const obeyed: Array<ReadonlyArray<RuleWritten>> = []
      let starred = false
      let starting = false
      for (const group of groups) {
        for (const agent of group.agents) {
          if (groupNamed[agent] === "none") continue
          if (!starting) starred = false
          starting = true
          starred ||= groupNamed[agent] === "*"
        }
        if (group.rules.length === 0) continue
        if (starred) obeyed.push(group.rules)
        starting = false
      }
      const expected = parse(`User-agent: *\n${obeyed.flat().map(ruleLine).join("\n")}\n`)
      const read = parse(text)
      assert.strictEqual(allows(read, path), allows(expected, path), text)
      assert.deepStrictEqual(read.rules, expected.rules, text)
      assert.deepStrictEqual(read.sitemaps, groups.flatMap(({ sitemaps }) => sitemaps))
    },
    // Of 500 draws in five seeds sampled, 168 to 204 hold a `*` group with rules, and 333 to 356 a
    // `User-agent` line that is no product token alone, which the parser skips.
    { arbitrary: { runs: 500 } }
  )

  it.prop(
    "compares a path the same whether its unreserved characters, or those a URL always encodes, are written encoded",
    // A `.` is left out: a URL reads a segment of dots, written plainly or encoded, as a step up its path.
    [
      Schema.Array(Schema.Literals(["a", "Z", "0", "-", "_", "~", "^", "\u00e9", "\u30c4", "/", "!", "'"])).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(6)
      ),
      Schema.Boolean
    ],
    ([characters, lowercase]) => {
      const plain = `/${characters.join("")}`
      const hex = (octet: number) => {
        const written = octet.toString(16).padStart(2, "0")
        return `%${lowercase ? written : written.toUpperCase()}`
      }
      const encoded = `/${[...new TextEncoder().encode(characters.join(""))].map(hex).join("")}`
      // A reserved character, here `/`, `!` or `'`, is another URI encoded, so a path that writes one
      // encoded is another path; any other compares the same either way.
      const same = !/[/!']/.test(characters.join(""))
      for (const [rule, path] of [[plain, encoded], [encoded, plain]]) {
        const robots = parse(`User-agent: *\nDisallow: ${rule}$\n`)
        assert.strictEqual(allows(robots, path!), !same, `${rule} ${path}`)
      }
    },
    // Of 300 draws in five seeds sampled, 157 to 193 hold a reserved character, which must compare
    // distinct, and 161 to 181 a character that compares only in its encoded form, `^` or one outside ASCII.
    { arbitrary: { runs: 300 } }
  )

  it.prop(
    "writes every pattern in a form that is its own form",
    [PatternText],
    ([text]) => {
      const [rule] = parse(`User-agent: *\nDisallow: /${text}\n`).rules
      assert.isDefined(rule)
      const written = `${rule.literals.join("*")}${rule.anchored ? "$" : ""}`
      assert.deepStrictEqual(parse(`User-agent: *\nDisallow: ${written}\n`).rules, [rule], `${text} ${written}`)
    },
    // Of 500 draws in five seeds sampled, 157 to 174 hold a `%` that starts no escape, 128 to 147 an escape
    // of an unreserved octet, 74 to 112 an escape with a lowercase digit, and 28 to 45 a character outside
    // ASCII; 53 to 75 are texts whose form was not its own while such a `%` was kept bare.
    { arbitrary: { runs: 500 } }
  )

  it.prop(
    "writes every pattern in a form whose every `%` starts an escape of two uppercase digits, of no unreserved octet",
    [PatternText],
    ([text]) => {
      const [rule] = parse(`User-agent: *\nDisallow: /${text}\n`).rules
      assert.isDefined(rule)
      for (const literal of rule.literals) {
        for (let index = literal.indexOf("%"); index !== -1; index = literal.indexOf("%", index + 1)) {
          const hex = literal.slice(index + 1, index + 3)
          assert.match(hex, /^[0-9A-F]{2}$/, `${text} ${literal}`)
          assert.notMatch(String.fromCharCode(Number.parseInt(hex, 16)), /[A-Za-z0-9\-._~]/, `${text} ${literal}`)
        }
      }
    },
    // Of 500 draws in five seeds sampled, 157 to 174 hold a `%` that starts no escape, 128 to 147 an escape
    // of an unreserved octet, 74 to 112 an escape with a lowercase digit, and 28 to 45 a character outside
    // ASCII; 102 to 139 are texts whose form held a `%` that started no escape while such a `%` was
    // kept bare.
    { arbitrary: { runs: 500 } }
  )

  it.prop(
    "never fails on lines of any bytes after a record's key",
    [
      Schema.Array(
        Schema.Struct({
          key: Schema.Literals(["User-agent", "Allow", "Disallow", "Sitemap", "Crawl-delay", ""]),
          // Whether the bytes follow a `/`, as a rule's pattern does.
          slash: Schema.Boolean,
          value: Schema.Uint8Array
        })
      ).check(Schema.isMaxLength(8))
    ],
    ([lines]) => {
      const body = bytesOf(
        "User-agent: *\n",
        ...lines.flatMap(({ key, slash, value }) => [`${key}:${slash ? "/" : ""}`, [...value], "\n"])
      )
      const robots = RobotsTxt.parse(body)
      for (const path of ["/", "/a", "/%FF"]) allows(robots, path)
    },
    // Of 300 draws in five seeds sampled, 155 to 175 hold malformed UTF-8, and 29 to 41 give a rule the
    // parser reads.
    { arbitrary: { runs: 300 } }
  )

  it.prop(
    "changes what no path is allowed by a line of malformed UTF-8 or with a control character but the tab",
    [
      Arbitrary.array(
        Arbitrary.all({
          line: ReadableLine,
          excluded: Arbitrary.schema(Schema.Boolean),
          at: Arbitrary.schema(Schema.Int)
        }),
        { maxLength: 10 }
      ),
      Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: excludedBytes.length - 1 }))),
      Path
    ],
    ([lines, which, path]) => {
      const insert = excludedBytes[which] ?? []
      // A line with the bytes inside it, at any place, a comment among them. The lines are ASCII, so a place
      // between two characters is one between two bytes.
      const file = bytesOf(...lines.flatMap(({ at, excluded, line }) => {
        if (!excluded) return [`${line}\n`]
        const place = Math.abs(at) % (line.length + 1)
        return [line.slice(0, place), insert, `${line.slice(place)}\n`]
      }))
      const readable = lines.filter(({ excluded }) => !excluded).map(({ line }) => `${line}\n`).join("")
      assert.deepStrictEqual(RobotsTxt.parse(file), parse(readable))
      assert.strictEqual(allows(RobotsTxt.parse(file), path), allows(parse(readable), path))
    },
    // Of 300 draws in five seeds sampled, 154 to 165 hold a line with such bytes, and 29 to 37 are files that
    // the parser read otherwise than without those lines before it skipped them.
    { arbitrary: { runs: 300 } }
  )

  it.prop(
    "reads a long file as its whole lines within the limit, whatever follows them",
    [Rules, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60 })), Schema.Uint8Array],
    ([rules, shift, tail]) => {
      // A comment line of `shift` characters first moves where the limit falls among the rules.
      const lines = `${["User-agent: *", ...rules.map(ruleLine), "Disallow: /c"].join("\n")}\n`
      const text = `#${"x".repeat(shift)}\n${lines.repeat(Math.ceil(RobotsTxt.maxBytes / lines.length))}`
      const head = new TextEncoder().encode(text).subarray(0, RobotsTxt.maxBytes)
      const body = new Uint8Array(RobotsTxt.maxBytes + 1 + tail.byteLength)
      body.set(head)
      // A byte past the limit at least, so that the limit cuts the file.
      body.set([0x78, ...tail], RobotsTxt.maxBytes)
      const wholeLines = head.subarray(0, head.lastIndexOf(0x0a) + 1)
      assert.deepStrictEqual(RobotsTxt.parse(body), RobotsTxt.parse(wholeLines))
    },
    // The limit falls inside a rule's pattern, the case a kept cut line would change, in 36 to 42 draws of
    // 300 in five seeds sampled: about eight of these 60 runs.
    { timeout: 30_000, arbitrary: { runs: 60 } }
  )
})
