// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"
import { described } from "./Field.ts"
import { isAtMostCodePoints } from "./Text.ts"

/**
 * How far a discovery, a Map or a Crawl, reaches from its start URL:
 *
 * - `site`: the start URL's Site, every host of its registrable domain, by
 *   either scheme. The default, since a Map and a Crawl are of a Site.
 * - `host`: the start URL's host, with its port, by either scheme.
 * - `path`: that host, and the start URL's path and the paths below it.
 *
 * No scope is wider than a Site: a discovery that followed links to any Site
 * would be a crawl of the web, not of a Site.
 */
export const DiscoveryScope = Schema.Literals(["site", "host", "path"])
export type DiscoveryScope = typeof DiscoveryScope.Type

/**
 * The greatest length of a URL a discovery takes, in UTF-16 code units, a
 * string's `length`: 8,000, the figure RFC 9110 (section 4.1) recommends
 * every sender and recipient support. The Engine measures a URL as given,
 * and in the one form it keeps each URL by, which can be longer, and takes
 * neither a start URL nor a found URL past the bound.
 */
export const maxDiscoveryUrlLength = 8_000

/**
 * The most include rules a request gives, and the most exclude rules: 50
 * each, so that the two lists hold at most 100 together, the number of rules
 * the Engine matches a found URL against at most. Each list's bound is one
 * the document can state, which a bound on the two together is not.
 */
export const maxDiscoveryRules = 50

/**
 * The most characters of one include or exclude rule: 500, each Unicode code
 * point counted once, as JSON Schema's `maxLength` counts them, so that the
 * document and the decoder hold a rule to the same length. A code point takes
 * at most two of JavaScript's UTF-16 code units, so a rule within the bound
 * is within the 1,000 code units the Engine matches a rule of at most.
 */
export const maxDiscoveryRuleLength = 500

/**
 * A path pattern's form, as RFC 9309 writes robots.txt's: it starts with `/`,
 * or with `*` as the RFC's examples write, and holds no control character
 * from U+0000 to U+001F, no space, no `#`, which starts a comment there, and
 * no half of a character, which has no UTF-8. It reads alike whether it is
 * read by code units or, in Unicode mode, by code points, where a lone half is
 * a code point of the range on its own.
 */
const pathPatternRegExp = new RegExp(
  String.raw`^[/*](?:[^\u0000-\u0020#\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$`
)

/**
 * The form as the document gives it: all of it but the check for half of a
 * character, which the decoder alone holds, since a pattern can name a half
 * only by its escape, and OpenAI's API refuses such a pattern as no regular
 * expression it reads, as it refused this form in `map` and `crawl`, and
 * with it the whole request that lists the tool. On text that is well
 * formed, it takes what `pathPatternRegExp` takes.
 */
const pathPatternInDocument = String.raw`^[/*][^\u0000-\u0020#]*$`

/**
 * An include or exclude rule: a path pattern, written and matched as
 * robots.txt's are, against a found URL's path and query from their start,
 * so that `/blog` matches `/blog/post` and `/blogs`, with `*` for any run of
 * characters and a final `$` for the end. Its length is checked before its
 * form, which is not read when the length refuses it.
 */
const DiscoveryRule = Schema.String.check(
  isAtMostCodePoints(maxDiscoveryRuleLength, `Expected a rule of at most ${maxDiscoveryRuleLength} characters`),
  Schema.makeFilter(
    (rule: string) =>
      pathPatternRegExp.test(rule)
        ? undefined
        : `Expected a path pattern: starting with / or *, with no character from U+0000 to U+0020, no # and no half of a character`,
    { toJsonSchema: () => ({ pattern: pathPatternInDocument }) }
  )
)

/** The field of a list of rules, `include` or `exclude`, with its served `description`. */
const ruleListField = (description: string) =>
  Schema.optionalKey(
    described(
      Schema.Array(DiscoveryRule).check(
        Schema.isMaxLength(maxDiscoveryRules, { message: `Expected at most ${maxDiscoveryRules} rules` })
      ),
      description
    )
  )

/**
 * How far a discovery reaches when its request leaves `scope` out: `site`.
 * Written once, so that an interface that states it, as the command line's
 * `--scope`, cannot part from it.
 */
export const discoveryScopeByDefault: DiscoveryScope = "site"

// Written once, as the default above.
const ignoreRobotsTxtByDefault = false

/**
 * The fields a request of a discovery takes, a Map's and a Crawl's alike, so
 * that the two take the same rules in the same form: which found URLs it
 * loads, and how far from its start URL. Each field a request leaves out
 * takes its default, both when the request is decoded from its wire form and
 * when it is constructed in code.
 */
export const discoveryFields = {
  /**
   * Path patterns, at least one of which a found URL's path and query must
   * match: none by default, which takes every URL in scope. At most
   * `maxDiscoveryRules`, each of at most `maxDiscoveryRuleLength` characters.
   */
  include: ruleListField(
    `Path patterns, as robots.txt writes them, at least one of which a found URL's path and query must match, matched from the path's start, with * for any run of characters and a final $ for the end; at most ${maxDiscoveryRules}, each of at most ${maxDiscoveryRuleLength} characters. Without them, every URL in scope`
  ),
  /** Path patterns, as `include` writes them, none of which a found URL's path and query may match: none by default. */
  exclude: ruleListField(
    `Path patterns, as include writes them, none of which a found URL's path and query may match; at most ${maxDiscoveryRules}, each of at most ${maxDiscoveryRuleLength} characters`
  ),
  /**
   * The most links from the start URL to a URL taken, from 0: with 0, none
   * but the start URL and where it redirects, since a URL a page redirects
   * to counts as many links from the start URL as the page. None by default,
   * so that the request's limit or time is what ends it.
   */
  maxDepth: Schema.optionalKey(
    described(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      "The most links from the start URL to a URL taken; with 0, none but the start URL and where it redirects, since a URL a page redirects to counts as many links as the page. Without it, no limit of depth"
    )
  ),
  /** How far the discovery reaches from its start URL: `site` by default. */
  scope: described(
    DiscoveryScope,
    "How far from the start URL: site, every host of its registrable domain; host, its host and port; path, that host and the start URL's path and the paths below it",
    { default: discoveryScopeByDefault }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(discoveryScopeByDefault)),
    Schema.withConstructorDefault(Effect.succeed(discoveryScopeByDefault))
  ),
  /**
   * Whether to take URLs that their origin's robots.txt disallows: `false`
   * by default, which obeys it. Each Site's politeness limits hold either
   * way.
   */
  ignoreRobotsTxt: described(
    Schema.Boolean,
    "Whether to take URLs their origin's robots.txt disallows; each Site's politeness limits hold either way",
    { default: ignoreRobotsTxtByDefault }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(ignoreRobotsTxtByDefault)),
    Schema.withConstructorDefault(Effect.succeed(ignoreRobotsTxtByDefault))
  )
}
