// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { decodeMapRequest, HttpUrl, MapUrl, maxDiscoveryRuleLength, maxDiscoveryRules } from "@xrio/contract"
import { Arbitrary, Effect, Schema } from "effect"
import { vi } from "vitest"
import * as Discovery from "../src/Discovery.ts"
import type { FetchedFile, FileOptions, RedirectOptions } from "../src/Fetcher.ts"
import * as RobotsTxts from "../src/RobotsTxts.ts"

const url = Schema.decodeSync(HttpUrl)

/** Whether a Map's answer takes `each` as a URL it lists. */
const isMapUrl = Schema.is(MapUrl.fields.url)

/** The key of `each`, a URL these tests expect to have one. */
const keyOf = (each: string) => {
  const key = Discovery.keyOf(url(each))
  assert.isDefined(key, each)
  return key
}

/** The rules of a discovery from `start`, which these tests expect to be valid. */
const rulesOf = (start: string, options: Discovery.Options = {}): Discovery.Rules =>
  Effect.runSync(Discovery.rulesOf(url(start), options))

/** Why `options` cannot be followed, which these tests expect them not to be. */
const refusal = (options: Discovery.Options) => {
  const error = Effect.runSync(Effect.flip(Discovery.rulesOf(url("https://example.com/"), options)))
  assert.instanceOf(error, Discovery.InvalidDiscoveryOptions)
  return error.reason
}

/** A URL of `example.com` of `length` UTF-16 code units, which its key writes as given. */
const urlOfLength = (length: number) => url(`https://example.com/${"a".repeat(length - "https://example.com/".length)}`)

/**
 * A URL far shorter than `length` as given, of `é`s in its query, whose key
 * is `length` long: the URL parser writes each `é` as `%C3%A9`, six times as
 * long.
 */
const accentedOfKeyLength = (length: number) => {
  const origin = "https://example.com/?q="
  const accented = Math.floor((length - origin.length) / 6)
  return url(`${origin}${"é".repeat(accented)}${"a".repeat(length - origin.length - accented * 6)}`)
}

/** `count` rules, each of its own. */
const rulesOfCount = (count: number) => Array.from({ length: count }, (_, index) => `/${index}`)

describe("Discovery.rulesOf", () => {
  it("refuses too many rules, a rule too long or that is no path pattern, and a depth not a whole number", () => {
    assert.strictEqual(
      refusal({ include: rulesOfCount(60), exclude: rulesOfCount(41) }),
      `more than ${Discovery.maxRules} include and exclude rules`
    )
    const tooLong = `/${"a".repeat(Discovery.maxRuleLength)}`
    assert.strictEqual(
      refusal({ exclude: ["/a", tooLong] }),
      `exclude rule 2 is longer than ${Discovery.maxRuleLength} UTF-16 code units`
    )
    // Each a value RFC 9309's grammar has no path pattern for: a control
    // character or `#` would be no character of a robots.txt rule, which the
    // rules are written as.
    const notPatterns = ["", "blog", "/a b", "/a\tb", "https://example.com/a", "/private#part", "/a\u0000", "/a\nb"]
    const loneSurrogates = ["/a\ud800", "/a\ud800b", "/a\udc00", "/a\udc00\ud800"]
    for (const rule of [...notPatterns, "/a\u001f", ...loneSurrogates]) {
      assert.strictEqual(
        refusal({ include: [rule] }),
        `include rule 1 does not start with "/" or "*", or holds a space, a control character, "#" or a lone surrogate`,
        JSON.stringify(rule)
      )
    }
    // DEL and a C1 control are characters the grammar allows, and are taken.
    rulesOf("https://example.com/", { exclude: ["/a\u007f", "/a\u0085", "/\ud83d\ude00"] })
    for (const maxDepth of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.strictEqual(refusal({ maxDepth }), "the depth is not a whole number of 0 or more", `${maxDepth}`)
    }
    // A start URL past the bound as given, and one past it only as its key writes it.
    for (
      const longStart of [urlOfLength(Discovery.maxUrlLength + 1), accentedOfKeyLength(Discovery.maxUrlLength + 1)]
    ) {
      assert.strictEqual(
        Effect.runSync(Effect.flip(Discovery.rulesOf(longStart, { scope: "path" }))).reason,
        `the start URL is longer than ${Discovery.maxUrlLength} UTF-16 code units, as given or as its key writes it`
      )
    }
    rulesOf(accentedOfKeyLength(Discovery.maxUrlLength))
    // The bounds themselves are taken.
    const longest = `/${"a".repeat(Discovery.maxRuleLength - 1)}`
    rulesOf("https://example.com/", { include: [longest, ...rulesOfCount(49)], exclude: rulesOfCount(50), maxDepth: 0 })
  })

  it("counts the rules before it reads any, so that a request of very many costs no more to refuse", () => {
    // The rules' list counts each read of a rule.
    let reads = 0
    const many = new Proxy(Array.from({ length: 1_000_000 }, () => "/a"), {
      get: (target, key, receiver) => {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++
        return Reflect.get(target, key, receiver)
      }
    })
    assert.strictEqual(refusal({ include: many }), `more than ${Discovery.maxRules} include and exclude rules`)
    assert.strictEqual(reads, 0)
  })
})

/** How a discovery from `start` in `scope` judges each URL found on its start page. */
const judged = (start: string, scope: Discovery.Scope | undefined, found: ReadonlyArray<string>) => {
  const rules = rulesOf(start, scope === undefined ? {} : { scope })
  return found.map((each) => rules.judge(url(each), 1))
}

describe("Discovery's scope", () => {
  it("is the start URL's Site by default: any of its hosts, by either scheme, and no other Site", () => {
    assert.deepStrictEqual(
      judged("https://www.example.com/docs/", undefined, [
        "https://www.example.com/other",
        "http://example.com/",
        "https://shop.example.com:8443/cart",
        "https://example.org/",
        "https://example.com.evil.net/",
        "https://alice.github.io/"
      ]),
      ["Load", "Load", "Load", "OutOfScope", "OutOfScope", "OutOfScope"]
    )
    // A private suffix's names are Sites of their own, as a browser reads them.
    assert.deepStrictEqual(judged("https://alice.github.io/", "site", ["https://bob.github.io/"]), ["OutOfScope"])
  })

  it("narrows to the start URL's host, with its port, by either scheme", () => {
    assert.deepStrictEqual(
      judged("https://www.example.com/docs/", "host", [
        "https://www.example.com/any",
        "http://WWW.Example.com/any",
        "https://www.example.com:443/any",
        "https://example.com/",
        "https://www.example.com:8443/"
      ]),
      ["Load", "Load", "Load", "OutOfScope", "OutOfScope"]
    )
  })

  it("narrows to the start URL's path and the paths below it, on its host", () => {
    assert.deepStrictEqual(
      judged("https://example.com/docs", "path", [
        "https://example.com/docs",
        "https://example.com/docs?page=2",
        "https://example.com/docs/intro",
        "https://example.com/d%6Fcs/intro",
        "http://example.com/docs/intro",
        "https://example.com/docs2",
        "https://example.com/",
        "https://shop.example.com/docs/intro"
      ]),
      ["Load", "Load", "Load", "Load", "Load", "OutOfScope", "OutOfScope", "OutOfScope"]
    )
    assert.deepStrictEqual(
      judged("https://example.com/docs/", "path", [
        "https://example.com/docs/",
        "https://example.com/docs/a/b",
        "https://example.com/docs"
      ]),
      ["Load", "Load", "OutOfScope"]
    )
  })

  it("compares a path scope's paths as the key writes them, so that `*` and `%2A`, or `%` and `%25`, are two", () => {
    assert.deepStrictEqual(
      judged("https://example.com/docs*", "path", [
        "https://example.com/docs*/chapter",
        "https://example.com/docs%2A/chapter",
        "https://example.com/docs%2a"
      ]),
      ["Load", "OutOfScope", "OutOfScope"]
    )
    assert.deepStrictEqual(
      judged("https://example.com/docs%", "path", [
        "https://example.com/docs%/chapter",
        "https://example.com/docs%25/chapter"
      ]),
      ["Load", "OutOfScope"]
    )
  })

  it("judges every URL found by every rule, one that spells the start URL among them", () => {
    const rules = rulesOf("https://example.com/start", { scope: "host", exclude: ["/start$", "/private"] })
    assert.deepStrictEqual(
      ["/start", "/st%61rt#top", "/private", "/home"].map((path) => rules.judge(url(`https://example.com${path}`), 0)),
      ["Excluded", "Excluded", "Excluded", "Load"]
    )
    assert.strictEqual(rules.judge(url("https://www.example.com/start"), 0), "OutOfScope")
    const included = rulesOf("https://example.com/start", { include: ["/blog/"] })
    assert.deepStrictEqual(
      ["/home", "/blog/post"].map((path) => included.judge(url(`https://example.com${path}`), 0)),
      ["NotIncluded", "Load"]
    )
    assert.strictEqual(rules.start, url("https://example.com/start"))
  })
})

/** Each host's robots.txt in the tests of a start page's redirects, by its status and body; any other host's is a 404. */
const robotsTxtByHost: Readonly<Record<string, { readonly status: number; readonly body: string }>> = {
  "example.com": { status: 200, body: "User-agent: *\nDisallow: /private\n" },
  "www.example.com": { status: 200, body: "User-agent: *\nDisallow: /\n" },
  "shop.example.com:8443": { status: 503, body: "" }
}

/**
 * A discovery from `start`, as `options` ask, with each origin's robots.txt
 * read by the Engine's own reader from `robotsTxtByHost`, through a Fetcher
 * that stands in for the browser's and records in `asked` each file asked for.
 */
const discoveryWithRobotsTxts = (start: string, options: Discovery.Options, asked: Array<string>) =>
  Effect.gen(function*() {
    const robotsTxts = yield* RobotsTxts.make({
      fetchFile: <E = never>(file: HttpUrl, _options: FileOptions & RedirectOptions<E>) =>
        Effect.sync((): FetchedFile => {
          asked.push(file)
          const { status, body } = robotsTxtByHost[new URL(file).host] ?? { status: 404, body: "" }
          const read = status >= 200 && status <= 299 ? body : ""
          return { url: file, status, body: new TextEncoder().encode(read), whole: true }
        })
    })
    return Discovery.make(rulesOf(start, options), robotsTxts)
  })

/** A judgment of a start page's redirect, with a robots.txt that cannot be read as `Unreachable`. */
const judgedStartRedirect = (discovery: Discovery.Discovery, target: string) =>
  discovery.judgeStartRedirect(url(target)).pipe(
    Effect.catchTag("RobotsTxtUnreachable", () => Effect.succeed("Unreachable" as const))
  )

describe("Discovery.judgeStartRedirect", () => {
  it.effect("follows the start page to its Site's page whatever the scope, the depth and the rules say", () =>
    Effect.scoped(Effect.gen(function*() {
      const asked: Array<string> = []
      // The start URL `/` that redirects to `/en/`, with include rules that take neither.
      const blog = yield* discoveryWithRobotsTxts("https://example.com/", { include: ["/blog"] }, asked)
      assert.strictEqual(yield* judgedStartRedirect(blog, "https://example.com/en/"), "Load")
      const pages = rulesOf("https://example.com/", { include: ["/blog"] })
      assert.strictEqual(pages.judge(url("https://example.com/en/"), 0), "NotIncluded")
      // From `http` to `https`, and from the bare host to `www`, in a scope of the host and the path, at depth 0.
      const narrow = yield* discoveryWithRobotsTxts(
        "http://example.com/docs",
        { scope: "path", maxDepth: 0, exclude: ["*"] },
        asked
      )
      assert.deepStrictEqual(
        [
          yield* judgedStartRedirect(narrow, "https://example.com/docs/"),
          yield* judgedStartRedirect(narrow, "https://example.com/private/docs"),
          yield* judgedStartRedirect(narrow, "https://www.example.com/docs"),
          yield* judgedStartRedirect(narrow, "https://shop.example.com:8443/docs")
        ],
        ["Load", "Disallowed", "Disallowed", "Unreachable"]
      )
      // Each origin's file read once for each discovery, as `RobotsTxts` keeps it.
      assert.deepStrictEqual(asked, [
        "https://example.com/robots.txt",
        "https://example.com/robots.txt",
        "https://www.example.com/robots.txt",
        "https://shop.example.com:8443/robots.txt"
      ])
    })))

  it.effect("takes no redirect past the start URL's Site, or past the greatest length, and reads no robots.txt then", () =>
    Effect.scoped(Effect.gen(function*() {
      const asked: Array<string> = []
      // Robots.txt obeyed, and the target taken on an origin of its own, so that a read for a target refused shows.
      const discovery = yield* discoveryWithRobotsTxts("https://www.example.com/", {}, asked)
      const origin = "https://docs.example.com/"
      const atBound = `${origin}${"a".repeat(Discovery.maxUrlLength - origin.length)}`
      assert.deepStrictEqual(
        [
          yield* judgedStartRedirect(discovery, "https://example.org/"),
          yield* judgedStartRedirect(discovery, "https://example.com.evil.net/"),
          yield* judgedStartRedirect(discovery, urlOfLength(Discovery.maxUrlLength + 1)),
          yield* judgedStartRedirect(discovery, accentedOfKeyLength(Discovery.maxUrlLength + 1)),
          yield* judgedStartRedirect(discovery, atBound)
        ],
        ["OutOfScope", "OutOfScope", "TooLong", "TooLong", "Load"]
      )
      assert.deepStrictEqual(asked, ["https://docs.example.com/robots.txt"])
    })))
})

/** The hosts a start page's redirect is drawn to: three of the start URL's Site, as `robotsTxtByHost` answers, and two of others. */
const RedirectHost = Schema.Literals([
  "example.com",
  "www.example.com",
  "shop.example.com:8443",
  "example.org",
  "example.com.evil.net"
])

/** A start page's redirect, drawn with a request's options. */
const StartRedirect = Schema.Struct({
  start: Schema.Literals(["https://example.com/", "http://example.com/docs", "https://www.example.com/a/b"]),
  scheme: Schema.Literals(["http", "https"]),
  host: RedirectHost,
  path: Schema.Literals(["/", "/en/", "/blog/post", "/docs/a", "/private/page", "/st%61rt#top"]),
  // A target as drawn, of exactly the greatest length, or one longer.
  length: Schema.Literals(["drawn", "atBound", "pastBound"]),
  include: Schema.Array(Schema.Literals(["/blog/", "/nothing", "/docs"])).check(Schema.isMaxLength(2)),
  exclude: Schema.Array(Schema.Literals(["/", "/en/", "*"])).check(Schema.isMaxLength(2)),
  scope: Schema.Literals(["site", "host", "path"]),
  maxDepth: Schema.optional(Schema.Literals([0, 1])),
  ignoreRobotsTxt: Schema.Boolean
})

/** The target of `draw`: its URL as drawn, or lengthened to the greatest length, or past it. */
const targetOf = (draw: typeof StartRedirect.Type) => {
  const drawn = `${draw.scheme}://${draw.host}${draw.path}`
  if (draw.length === "drawn") return drawn
  const length = draw.length === "atBound" ? Discovery.maxUrlLength : Discovery.maxUrlLength + 1
  const origin = `${draw.scheme}://${draw.host}/`
  return `${origin}${"a".repeat(length - origin.length)}`
}

/** What `judgeStartRedirect` gives for `draw`, read from the rules it is held to alone. */
const expectedOf = (draw: typeof StartRedirect.Type, target: string) => {
  if (draw.length === "pastBound") return "TooLong"
  const robotsTxt = robotsTxtByHost[draw.host]
  if (robotsTxt === undefined) return "OutOfScope"
  if (draw.ignoreRobotsTxt) return "Load"
  if (robotsTxt.status === 503) return "Unreachable"
  return robotsTxt.body.includes("Disallow: /\n") || new URL(target).pathname.startsWith("/private")
    ? "Disallowed"
    : "Load"
}

describe("Discovery.judgeStartRedirect properties", () => {
  it.effect.prop(
    "judges a start page's redirect by its length, the start URL's Site and robots.txt alone, as the start URL",
    [StartRedirect],
    ([draw]) =>
      Effect.scoped(Effect.gen(function*() {
        const { exclude, ignoreRobotsTxt, include, maxDepth, scope, start } = draw
        const options = { include, exclude, scope, ignoreRobotsTxt, ...(maxDepth === undefined ? {} : { maxDepth }) }
        const target = targetOf(draw)
        const asked: Array<string> = []
        const discovery = yield* discoveryWithRobotsTxts(start, options, asked)
        const expected = expectedOf(draw, target)
        assert.strictEqual(yield* judgedStartRedirect(discovery, target), expected, JSON.stringify(draw))
        // A target refused for its length or its Site has no robots.txt read for it.
        const read = !ignoreRobotsTxt && expected !== "TooLong" && expected !== "OutOfScope"
        assert.deepStrictEqual(asked, read ? [`${new URL(target).origin}/robots.txt`] : [], JSON.stringify(draw))
        // The start URL itself is judged as the start, whatever the rules say of it.
        assert.strictEqual(
          yield* judgedStartRedirect(discovery, start),
          yield* discovery.judgeStart().pipe(
            Effect.catchTag("RobotsTxtUnreachable", () => Effect.succeed("Unreachable"))
          ),
          JSON.stringify(draw)
        )
      })),
    // Of 1,000 draws in five seeds sampled, 256 to 275 are taken, 217 to 240 of them a target the rules of a
    // found URL refuse at depth 0; 68 to 76 are disallowed, 61 to 68 meet a robots.txt that cannot be read, 250 to
    // 275 are of another Site, and 320 to 355 past the greatest length.
    { arbitrary: { runs: 1_000 } }
  )
})

describe("Discovery.Rules.startingAt", () => {
  it("makes the rules again from a start redirect's target, with the same options, the scope read there", () => {
    const options: Discovery.Options = { scope: "path", exclude: ["*private"], maxDepth: 1, ignoreRobotsTxt: true }
    const rules = rulesOf("https://example.com/docs", options)
    const moved = rules.startingAt(url("https://www.example.com/en/docs"))
    assert.strictEqual(moved.start, url("https://www.example.com/en/docs"))
    assert.isFalse(moved.obeysRobotsTxt)
    const found = [
      "https://www.example.com/en/docs/a",
      "https://example.com/docs/a",
      "https://www.example.com/en/docs/private"
    ]
    assert.deepStrictEqual(found.map((each) => moved.judge(url(each), 1)), ["Load", "OutOfScope", "Excluded"])
    assert.strictEqual(moved.judge(url("https://www.example.com/en/docs/a"), 2), "TooDeep")
    assert.deepStrictEqual(found.map((each) => rules.judge(url(each), 1)), ["OutOfScope", "Load", "OutOfScope"])
    // Its start page's redirects are judged against the target's Site, which is the start URL's.
    assert.strictEqual(moved.judgeStartRedirect(url("https://example.com/")), "Load")
    assert.strictEqual(moved.judgeStartRedirect(url("https://example.org/")), "OutOfScope")
  })
})

describe("Discovery's depth and rules", () => {
  it("loads no URL longer than the greatest length, judged before any other rule", () => {
    const rules = rulesOf("https://example.com/", { maxDepth: 0, exclude: ["/"] })
    assert.strictEqual(rulesOf("https://example.com/").judge(urlOfLength(Discovery.maxUrlLength), 1), "Load")
    for (const depth of [0, 1]) {
      assert.strictEqual(rules.judge(urlOfLength(Discovery.maxUrlLength + 1), depth), "TooLong")
      assert.strictEqual(
        rules.judge(url(`https://example.org/${"a".repeat(Discovery.maxUrlLength)}`), depth),
        "TooLong"
      )
    }
  })

  it("measures a URL as its key writes it too, so that one the parser lengthens past the bound is not loaded", () => {
    const rules = rulesOf("https://example.com/")
    const within = accentedOfKeyLength(Discovery.maxUrlLength)
    const past = accentedOfKeyLength(Discovery.maxUrlLength + 1)
    assert.isBelow(past.length, Discovery.maxUrlLength / 5)
    assert.strictEqual(rules.judge(within, 1), "Load")
    // The URL and its spelling as the parser writes it are judged alike.
    for (const each of [past, url(new URL(past).href)]) assert.strictEqual(rules.judge(each, 1), "TooLong")
  })

  it("loads no URL further from the start than the depth, and any with no depth given", () => {
    const found = "https://example.com/page"
    const judge = (options: Discovery.Options, depth: number) =>
      rulesOf("https://example.com/", options).judge(url(found), depth)
    assert.deepStrictEqual([judge({ maxDepth: 0 }, 0), judge({ maxDepth: 0 }, 1)], ["Load", "TooDeep"])
    assert.deepStrictEqual([judge({ maxDepth: 2 }, 2), judge({ maxDepth: 2 }, 3)], ["Load", "TooDeep"])
    assert.strictEqual(judge({}, 1_000_000), "Load")
    // Out of scope comes before too deep.
    assert.strictEqual(
      rulesOf("https://example.com/", { maxDepth: 0 }).judge(url("https://example.org/"), 1),
      "OutOfScope"
    )
  })

  it("loads a found URL that matches an include rule, or there are none, and no exclude rule", () => {
    const rules = rulesOf("https://example.com/", {
      include: ["/blog/", "/news/*.html$"],
      exclude: ["/blog/drafts", "/*?print=1"]
    })
    const judgments = [
      "/blog/post",
      "/blog/drafts/one",
      "/blog/post?print=1",
      "/news/2026/a.html",
      "/news/2026/a.html?x",
      "/about",
      "/BLOG/post",
      "/blog/p%6Fst"
    ].map((path) => rules.judge(url(`https://example.com${path}`), 1))
    assert.deepStrictEqual(judgments, [
      "Load",
      "Excluded",
      "Excluded",
      "Load",
      "NotIncluded",
      "NotIncluded",
      "NotIncluded",
      "Load"
    ])
    const excludeOnly = rulesOf("https://example.com/", { exclude: ["/login"] })
    assert.deepStrictEqual(
      ["/about", "/login?next=/"].map((path) => excludeOnly.judge(url(`https://example.com${path}`), 1)),
      ["Load", "Excluded"]
    )
  })

  it("matches the most rules of the greatest length against a URL of the greatest length, each run searched once", () => {
    // Each rule's runs of `a` are each found at their first place, and each
    // rule fails only at its end, having read the whole path: a matcher that
    // backtracked would try each run again from every later place.
    const rules = Array.from({ length: Discovery.maxRules }, (_, index) => {
      const end = `*b${index}`
      return `/${"*a".repeat(496)}${"a".repeat(Discovery.maxRuleLength - 993 - end.length)}${end}`
    })
    assert.isTrue(rules.every((rule) => rule.length === Discovery.maxRuleLength))
    // A host's scope, which a Site's lookup of the host's registrable domain would add its own work to.
    const discovery = rulesOf("https://example.com/", { exclude: rules, scope: "host" })
    const found = urlOfLength(Discovery.maxUrlLength)
    // The work is counted, not timed: every search of the path, by any of the
    // four ways the matcher searches or the `split` that cuts the URL at its
    // fragment, and any regular expression's steps. A search of the path is
    // one whose string is longer than any rule, so that a check of one
    // character against a short string of marks, as the path's compared form
    // makes, is not counted.
    const searches = (["indexOf", "includes", "startsWith", "endsWith", "split"] as const).map((method) =>
      vi.spyOn(String.prototype, method)
    )
    const exec = vi.spyOn(RegExp.prototype, "exec")
    let judgment: string
    let searched: number
    let executed: number
    try {
      judgment = discovery.judge(found, 1)
    } finally {
      searched = searches.reduce(
        (sum, search) =>
          sum + search.mock.contexts.filter((text) => String(text).length > Discovery.maxRuleLength).length,
        0
      )
      executed = exec.mock.calls.length
      for (const search of searches) search.mockRestore()
      exec.mockRestore()
    }
    assert.strictEqual(judgment, "Load")
    // One search for each run of each rule: its first by `startsWith`, its
    // last by `includes` or `endsWith`, and those between by `indexOf`; and
    // three for the URL whatever the rules: where its key's fragment and path
    // start, and whether it ends in an empty query.
    assert.isAtMost(searched, rules.reduce((sum, rule) => sum + rule.split("*").length, 3))
    assert.strictEqual(executed, 0)
  })

  it("obeys robots.txt unless the request overrides it", () => {
    assert.isTrue(rulesOf("https://example.com/").obeysRobotsTxt)
    assert.isTrue(rulesOf("https://example.com/", { ignoreRobotsTxt: false }).obeysRobotsTxt)
    assert.isFalse(rulesOf("https://example.com/", { ignoreRobotsTxt: true }).obeysRobotsTxt)
  })
})

describe("Discovery.keyOf", () => {
  it("gives two spellings of one URL one key", () => {
    const keys = [
      "https://example.com/a%7e/b?q=%2f#top",
      "HTTPS://EXAMPLE.com:443/a~/b?q=%2F",
      "https://example.com/x/../a%7E/./b?q=%2F#",
      "https://Example.COM/%61%7E/b?q=%2f"
    ].map((each) => keyOf(each))
    assert.deepStrictEqual(new Set(keys), new Set(["https://example.com/a~/b?q=%2F"]))
  })

  it("keeps a `%` that starts no escape as written, and the second hex digit after it encoded", () => {
    const keys = [
      "https://example.com/100%-off",
      "https://example.com/100%25-off",
      "https://example.com/?q=25%",
      "https://example.com/?q=25%25",
      "https://example.com/p%%32F",
      "https://example.com/p%2F",
      "https://example.com/p%A%31",
      "https://example.com/p%A1"
    ].map((each) => keyOf(each))
    assert.strictEqual(new Set(keys).size, keys.length)
    for (const key of [...keys, keyOf("https://example.com/?q=%%36%31")]) {
      assert.strictEqual(keyOf(key), key)
    }
    // An escape that makes nothing of a `%` before it is decoded as any other.
    assert.strictEqual(keyOf("https://example.com/p%%7E%41"), "https://example.com/p%~A")
  })

  it("decodes a hex digit's escape after a `%` that starts none wherever the two make no escape", () => {
    // Each group is one URL to a server, which reads `100%Apple`, `%2F` and
    // `%AB` with each `%` a mark of its own.
    const groups = [
      [
        "https://example.com/?q=100%Apple",
        "https://example.com/?q=100%%41pple",
        "https://example.com/?q=100%%41%70ple"
      ],
      ["https://example.com/promo%Apple", "https://example.com/promo%%41pple"],
      ["https://example.com/p%%32F", "https://example.com/p%2%46", "https://example.com/p%%32%46"],
      ["https://example.com/%%41%42", "https://example.com/%A%42", "https://example.com/%%41B"]
    ]
    const keys = groups.map((group) => new Set(group.map((each) => keyOf(each))))
    assert.deepStrictEqual(keys, [
      new Set(["https://example.com/?q=100%Apple"]),
      new Set(["https://example.com/promo%Apple"]),
      new Set(["https://example.com/p%2%46"]),
      new Set(["https://example.com/%A%42"])
    ])
    assert.deepStrictEqual(
      judged("https://example.com/promo%Apple", "path", [
        "https://example.com/promo%%41pple/chapter",
        "https://example.com/promo%%41ppl%65",
        "https://example.com/promo%25Apple/chapter"
      ]),
      ["Load", "Load", "OutOfScope"]
    )
  })

  it("keeps a character RFC 3986 allows nowhere unencoded as written, apart from its escape", () => {
    // A server that routes on the target as sent may answer one and not the other.
    const urls = [
      "https://example.com/a|b",
      "https://example.com/a%7Cb",
      "https://example.com/?q=^",
      "https://example.com/?q=%5E"
    ]
    assert.deepStrictEqual(urls.map(keyOf), urls)
    assert.strictEqual(keyOf("https://example.com/a%7cb"), "https://example.com/a%7Cb")
    assert.deepStrictEqual(
      judged("https://example.com/a|b", "path", [
        "https://example.com/a|b/chapter",
        "https://example.com/a%7Cb/chapter",
        "https://example.com/a%7cb"
      ]),
      ["Load", "OutOfScope", "OutOfScope"]
    )
  })

  it("gives no key to a URL longer than the greatest length, which no discovery loads", () => {
    const atTheBound = urlOfLength(Discovery.maxUrlLength)
    assert.strictEqual(Discovery.keyOf(atTheBound), atTheBound)
    assert.isUndefined(Discovery.keyOf(urlOfLength(Discovery.maxUrlLength + 1)))
    const query = url(`https://example.com/?state=${"a".repeat(Discovery.maxUrlLength)}`)
    assert.isUndefined(Discovery.keyOf(query))
    // A URL within the bound as given, whose key the parser lengthens to the bound or past it.
    const key = keyOf(accentedOfKeyLength(Discovery.maxUrlLength))
    assert.strictEqual(key.length, Discovery.maxUrlLength)
    assert.strictEqual(keyOf(key), key)
    assert.isUndefined(Discovery.keyOf(accentedOfKeyLength(Discovery.maxUrlLength + 1)))
  })

  it("keeps apart URLs a site may answer with different pages", () => {
    const urls = [
      "https://example.com/a",
      "https://example.com/a/",
      "https://example.com/a?",
      "https://example.com/A",
      "http://example.com/a",
      "https://www.example.com/a",
      "https://example.com:8443/a",
      "https://example.com/a?x=1&y=2",
      "https://example.com/a?y=2&x=1",
      "https://example.com/a%2Fb",
      "https://example.com/a/b",
      "https://example.com/a?q=a+b",
      "https://example.com/a?q=a%20b",
      "https://example.com/a?q=a%2Bb"
    ]
    assert.strictEqual(new Set(urls.map((each) => keyOf(each))).size, urls.length)
  })
})

/**
 * The characters a path segment or a query is made of: unreserved ones and
 * one outside ASCII, which a URL may write encoded or not, and reserved ones,
 * which written encoded and written plainly are two URLs, and so are written
 * encoded here. A dot is left out, since a segment of dots alone, encoded or
 * not, is one a browser resolves.
 */
const Character = Schema.Literals(["a", "Z", "7", "-", "_", "~", "é", "/", "?", "&", "=", "+", "%"])
type Character = typeof Character.Type

/** A URL's meaning: its host, its path's segments, none empty, and its query, if any. */
const Meaning = Arbitrary.schema(Schema.Struct({
  host: Schema.Literals(["example.com", "www.example.com"]),
  segments: Schema.Array(Schema.NonEmptyArray(Character).check(Schema.isMaxLength(3))).check(Schema.isMaxLength(3)),
  query: Schema.optional(Schema.Array(Character).check(Schema.isMaxLength(3)))
}))
type Meaning = typeof Meaning extends Arbitrary.Arbitrary<infer A> ? A : never

/** How one meaning is spelled: its scheme and host's case, a default port and a fragment or not, and each character's form. */
const Spelling = Arbitrary.schema(Schema.Struct({
  upper: Schema.Boolean,
  port: Schema.Boolean,
  fragment: Schema.Boolean,
  // Taken in turn for each character: plain, where it may be, or encoded with hex in either case.
  encodings: Schema.NonEmptyArray(Schema.Literals(["plain", "lower", "upper"]))
}))
type Spelling = typeof Spelling extends Arbitrary.Arbitrary<infer A> ? A : never

/** An octet's escape, with its hex in uppercase. */
const escapeOf = (octet: number) => `%${octet.toString(16).toUpperCase().padStart(2, "0")}`

const mayBePlain: ReadonlySet<Character> = new Set(["a", "Z", "7", "-", "_", "~", "é"])

/** One character as `encoding` writes it. */
const spell = (character: Character, encoding: Spelling["encodings"][number]) => {
  if (encoding === "plain" && mayBePlain.has(character)) return character
  const escape = [...new TextEncoder().encode(character)].map(escapeOf).join("")
  return encoding === "lower" ? escape.toLowerCase() : escape
}

/** `meaning` spelled as `spelling` says. */
const write = (meaning: Meaning, spelling: Spelling) => {
  let at = 0
  const next = (character: Character) =>
    spell(character, spelling.encodings[at++ % spelling.encodings.length] ?? "plain")
  const path = `/${meaning.segments.map((segment) => segment.map(next).join("")).join("/")}`
  const query = meaning.query === undefined ? "" : `?${meaning.query.map(next).join("")}`
  const origin = `https://${meaning.host}${spelling.port ? ":443" : ""}`
  return `${spelling.upper ? origin.toUpperCase() : origin}${path}${query}${spelling.fragment ? "#part" : ""}`
}

const sameMeaning = (a: Meaning, b: Meaning) => JSON.stringify(a) === JSON.stringify(b)

/**
 * What a server that reads escapes as RFC 3986 does reads of a path, as it
 * routes the target as sent: each escape its octet, an unreserved one as
 * the character and any other apart from the character, since RFC 3986
 * makes `/` and `%2F` two URIs; each `%` that starts no escape a mark of its
 * own; and each other character itself, a character RFC 3986 allows nowhere
 * unencoded, as `|`, apart from its escape too.
 */
const readAsSent = (path: string) => {
  const read: Array<string> = []
  for (let index = 0; index < path.length; index++) {
    const character = path[index] ?? ""
    if (/^%[0-9A-Fa-f]{2}$/.test(path.slice(index, index + 3))) {
      const code = Number.parseInt(path.slice(index + 1, index + 3), 16)
      read.push(/[A-Za-z0-9\-._~]/.test(String.fromCharCode(code)) ? String.fromCharCode(code) : escapeOf(code))
      index += 2
    } else if (character === "%") {
      read.push("a % of its own")
    } else {
      read.push(character)
    }
  }
  return JSON.stringify(read)
}

/**
 * A path of up to eight pieces, drawn in three kinds about as often each: a
 * `%`, which starts no escape unless two hex digits follow it; hex digits
 * plain and encoded in either case, which make and unmake escapes of such a
 * `%`; and other pieces: an unreserved letter plain and encoded, reserved
 * characters plain and encoded, which are two URIs, `|` plain and encoded,
 * which a server may route apart, and an escape that stays one.
 */
const PiecesPath = Arbitrary.map(
  Arbitrary.schema(
    Schema.Array(
      Schema.Union([
        Schema.Literal("%"),
        Schema.Literals(["2", "F", "f", "a", "A", "%32", "%46", "%66", "%61", "%41"]),
        Schema.Literals(["p", "%70", "*", "%2a", "%2F", "|", "%7c", "%25"])
      ])
    ).check(Schema.isMaxLength(8))
  ),
  (drawn) => `/${drawn.join("")}`
)

/** What a path's piece is read as, by `readAsSent`, each spelled every way a URL may write it. */
const spellings: ReadonlyArray<ReadonlyArray<string>> = [
  ["%"],
  ["2", "%32"],
  ["F", "%46"],
  ["f", "%66"],
  ["p", "%70"],
  ["*"],
  ["%2A", "%2a"],
  ["|"],
  ["%7C", "%7c"],
  ["%25"]
]

/** A path that is one read of `readAsSent`, given by each piece's place in `spellings`. */
const ReadPath = Arbitrary.schema(
  Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: spellings.length - 1 }))).check(
    Schema.isMaxLength(8)
  )
)

/**
 * One path that `read` gives, each piece spelled as `choices` picks in turn,
 * but for a hex digit that a `%` that starts no escape and one hex digit
 * written plain come right before, which is written encoded: written plain,
 * it would make an escape of that `%`, and the path another read.
 */
const spellRead = (read: ReadonlyArray<number>, choices: ReadonlyArray<number>) => {
  let path = "/"
  for (const [index, piece] of read.entries()) {
    const ways = spellings[piece] ?? []
    const way = ways[(choices[index % Math.max(choices.length, 1)] ?? 0) % ways.length] ?? ""
    const endsAnEscape = /%[0-9A-Fa-f]$/.test(path) && /^[0-9A-Fa-f]$/.test(way)
    path += endsAnEscape ? (ways[1] ?? "") : way
  }
  return path
}

const Choices = Arbitrary.schema(Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))))

describe("Discovery.keyOf properties", () => {
  it.prop(
    "writes every path as a key that is its own key and that a server reads as it reads the path",
    [PiecesPath],
    ([path]) => {
      const key = keyOf(`https://example.com${path}`)
      assert.strictEqual(keyOf(key), key, path)
      // The form a Map's answer holds its URLs to is the key's.
      assert.isTrue(isMapUrl(key), `${path} ${key}`)
      // So two paths that share a key are read as one: none of a `%` added,
      // removed or made the start of an escape, and no character but an
      // unreserved one decoded or encoded.
      assert.strictEqual(readAsSent(key.slice("https://example.com".length)), readAsSent(path), `${path} ${key}`)
      // Every `%` of a key starts an escape of two uppercase digits, of no
      // unreserved octet but for the second hex digit after a `%` that
      // starts none; or is such a `%`, which no two hex digits follow.
      const written = key.slice("https://example.com".length)
      for (let index = written.indexOf("%"); index !== -1; index = written.indexOf("%", index + 1)) {
        const escape = written.slice(index, index + 3)
        if (!/^%[0-9A-Fa-f]{2}$/.test(escape)) continue
        assert.match(escape, /^%[0-9A-F]{2}$/, `${path} ${key}`)
        const decoded = String.fromCharCode(Number.parseInt(escape.slice(1), 16))
        if (/[A-Za-z0-9\-._~]/.test(decoded)) {
          assert.match(decoded, /^[0-9A-Fa-f]$/, `${path} ${key}`)
          assert.match(written.slice(0, index), /%[0-9A-Fa-f]$/, `${path} ${key}`)
        }
      }
    },
    // Of 1,000 draws in five seeds sampled, 40 to 56 draw a `%` that starts no escape, an escape of a hex
    // digit and a character that is no hex digit, so that the escape is decoded; and 15 to 28 such a `%`,
    // an escape of a hex digit and another hex digit, so that the second is written encoded.
    { arbitrary: { runs: 1_000 } }
  )

  it.prop(
    "takes in a Map's answer only a URL that is its own key",
    [PiecesPath],
    ([path]) => {
      // So two URLs an answer takes never share a key: each is its own, so they would be one URL.
      const given = `https://example.com${path}`
      if (isMapUrl(given)) assert.strictEqual(keyOf(given), given, path)
    },
    // Of 1,000 draws in five seeds sampled, 565 to 581 are URLs an answer takes; of those, 52 to 76 hold an
    // escape, and 4 to 8 an escape right after a `%` that starts none and one hex digit.
    { arbitrary: { runs: 1_000 } }
  )

  it.prop(
    "gives two paths one key whenever a server reads them as one",
    [ReadPath, Choices, Choices],
    ([read, first, second]) => {
      const [one, other] = [spellRead(read, first), spellRead(read, second)]
      assert.strictEqual(readAsSent(one), readAsSent(other), `${one} ${other}`)
      assert.strictEqual(
        keyOf(`https://example.com${one}`),
        keyOf(`https://example.com${other}`),
        `${one} ${other}`
      )
    },
    // Of 1,000 draws in five seeds sampled, 345 to 358 spell the path two ways, and 35 to 47 of those
    // have a `%` that starts no escape right before a hex digit.
    { arbitrary: { runs: 1_000 } }
  )

  it.prop(
    "gives two spellings one key exactly when they spell one URL",
    [Meaning, Meaning, Arbitrary.schema(Schema.Boolean), Spelling, Spelling],
    ([meaning, other, same, first, second]) => {
      // Half the draws spell one meaning twice, so that each run tries both sides.
      const b = same ? meaning : other
      const keys = [keyOf(write(meaning, first)), keyOf(write(b, second))]
      assert.strictEqual(keys[0] === keys[1], sameMeaning(meaning, b), `${write(meaning, first)} ${write(b, second)}`)
      // A key is a URL whose key is itself.
      const [key = ""] = keys
      assert.strictEqual(keyOf(key), key)
    },
    // Of 1,000 draws in five seeds sampled, 515 to 544 spell one URL twice and
    // the rest two URLs, so each run draws both sides; and 930 to 947 spell
    // the first URL otherwise than its key, so that its key's steps are taken.
    { arbitrary: { runs: 1_000 } }
  )

  it.prop(
    "gives a key to a URL exactly when it is loaded for its length, and that key is its own and judged as the URL is",
    [
      Arbitrary.schema(Schema.Struct({
        // `é` and `{`, which the URL parser lengthens to an escape, `a`, which
        // it keeps, and `%61`, which it keeps and the key shortens to `a`, in
        // counts that put the key on either side of the bound.
        accented: Schema.Int.check(Schema.isBetween({ minimum: 1_290, maximum: 1_330 })),
        braces: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 })),
        plain: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60 })),
        escaped: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 }))
      }))
    ],
    ([{ accented, braces, plain, escaped }]) => {
      const rules = rulesOf("https://example.com/")
      const found = url(
        `https://example.com/${"{".repeat(braces)}?q=${"é".repeat(accented)}${"a".repeat(plain)}${
          "%61".repeat(escaped)
        }`
      )
      const key = Discovery.keyOf(found)
      const judgment = rules.judge(found, 1)
      assert.strictEqual(key !== undefined, judgment !== "TooLong", found.slice(0, 60))
      if (key === undefined) return
      assert.isAtMost(key.length, Discovery.maxUrlLength)
      assert.strictEqual(Discovery.keyOf(url(key)), key)
      assert.strictEqual(rules.judge(url(key), 1), judgment)
    },
    // Of 1,000 draws in five seeds sampled, 689 to 733 have a key within the bound and 267 to 311 one past
    // it, though every URL drawn is within it as given.
    { arbitrary: { runs: 1_000 } }
  )
})

describe("Discovery and the contract's discovery fields", () => {
  it.effect("follows a request of the most rules the contract takes, each of the greatest length, in each scope", () =>
    Effect.gen(function*() {
      const globe = String.fromCodePoint(0x1f30d)
      // The longest rules the contract takes, in code points of one code unit and of two.
      const longest = [
        `/${"a".repeat(maxDiscoveryRuleLength - 1)}`,
        `/${globe.repeat(maxDiscoveryRuleLength - 1)}`,
        `*${globe.repeat(maxDiscoveryRuleLength - 2)}$`
      ]
      const many = Array.from({ length: maxDiscoveryRules }, (_, index) => longest[index % longest.length] ?? "/")
      const start = "https://example.com/docs/"
      for (const scope of ["site", "host", "path"] as const) {
        const request = yield* decodeMapRequest({
          url: start,
          include: many,
          exclude: many,
          maxDepth: Number.MAX_SAFE_INTEGER,
          scope,
          ignoreRobotsTxt: true
        })
        const rules = yield* Discovery.rulesOf(request.url, request)
        assert.strictEqual(rules.obeysRobotsTxt, false)
        assert.strictEqual(rules.judge(url(start), 0), "NotIncluded")
      }
      const plain = yield* decodeMapRequest({ url: start, maxDepth: 0 })
      const rules = yield* Discovery.rulesOf(plain.url, plain)
      assert.isTrue(rules.obeysRobotsTxt)
      assert.strictEqual(rules.judge(url(start), 0), "Load")
      assert.strictEqual(rules.judge(url(`${start}a`), 1), "TooDeep")
    }))

  it.effect.prop(
    "follows every rule the contract takes",
    [
      Schema.Array(
        Schema.Literals([
          "/",
          "*",
          "$",
          "a",
          "%",
          "#",
          " ",
          "\t",
          "\u0000",
          "\u007f",
          "\u00e9",
          "\ud83c\udf0d",
          "\ud83c",
          "\udf0d"
        ])
      )
    ],
    ([characters]) =>
      Effect.gen(function*() {
        const rule = characters.join("")
        const decoded = yield* Effect.exit(decodeMapRequest({ url: "https://example.com/", exclude: [rule] }))
        if (decoded._tag === "Failure") return
        const followed = yield* Effect.exit(Discovery.rulesOf(decoded.value.url, decoded.value))
        assert.strictEqual(followed._tag, "Success", JSON.stringify(rule))
      })
  )
})
