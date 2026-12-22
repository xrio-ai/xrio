// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { type DiscoveryScope, type HttpUrl, maxDiscoveryUrlLength } from "xrio-contract"
import * as PathPattern from "./PathPattern.ts"
import type { RobotsTxts, RobotsTxtUnreachable } from "./RobotsTxts.ts"
import * as Site from "./Site.ts"

/**
 * Which URLs a discovery, a Crawl or a Map, loads: one set of rules for both,
 * so that the two never follow different ones. A URL is loaded when it is in
 * the discovery's scope, no deeper than its depth allows, passes its include
 * and exclude rules, and its origin's robots.txt allows it, unless the
 * request overrides robots.txt. Each URL is loaded once, by its key
 * (`keyOf`), which the discovery's caller keeps.
 */
export interface Discovery {
  /**
   * Whether the discovery loads its start URL, the one its request gives:
   * by robots.txt alone, unless the request overrides it, since the start
   * URL sets the scope, and the include and exclude rules choose which found
   * URLs are followed, so that a start page that matches none of them is
   * still read for its links. Fails as `judge` does.
   */
  readonly judgeStart: () => Effect.Effect<"Load" | "Disallowed", RobotsTxtUnreachable>
  /**
   * Whether the discovery follows a redirect of its start page to `target`,
   * and why not when it does not: as the start URL is judged, whatever the
   * scope, the depth, and the include and exclude rules say, so that a start
   * URL that only leads to the Site's page, as from `http` to `https`, from
   * the bare host to `www`, or from `/` to `/en/`, is still read. The target
   * is within `maxUrlLength` on both its measures (`TooLong` otherwise), on
   * the start URL's Site (`OutOfScope` otherwise), since no discovery reaches
   * past its Site, and allowed by its origin's robots.txt, unless the request
   * overrides it (`Disallowed` otherwise), the checks of
   * `Rules.judgeStartRedirect` first, so that no robots.txt is read for a
   * target they refuse. The Guard judges it too, as it judges every request a
   * Session makes. A redirect is the start page's when it answers a request
   * for the start URL, or for a target of its chain this took, however the
   * request was made, as by a retry or a reload, since it is that URL's own
   * redirect; each is judged against the start URL's Site. A redirect of any
   * other URL, as of a document the start page goes to by itself, is a found
   * URL's, judged at depth 0 by the rules from where the chain led.
   *
   * Where the start page's Fetch ended decides. Ended at a URL of its chain,
   * the start URL itself among them, that URL stands in the start's place:
   * judged again by this function, which judges the start URL as
   * `judgeStart` does, it is the page at depth 0, read for its links whatever
   * the include and exclude rules say, its links found at depth 1, and the
   * discovery goes on as one that starts there, by the rules
   * `Rules.startingAt` gives, so that its scope is read from there. Ended
   * elsewhere, by a navigation of the page's own, the discovery goes on by
   * the rules from where the chain last led, and judges the page's final URL
   * as a URL found at depth 0 by them. Fails as `judge` does.
   */
  readonly judgeStartRedirect: (target: HttpUrl) => Effect.Effect<StartRedirectJudgment, RobotsTxtUnreachable>
  /**
   * Whether the discovery loads `url`, found `depth` links from its start
   * URL, and why not when it does not: a URL a page links to, or one a
   * redirect of a page leads to, at its page's depth, even back to the start
   * URL, but for the start page's redirects, which `judgeStartRedirect`
   * judges. The checks of `Rules.judge` come first, so that no robots.txt is
   * read for a URL they refuse; then the origin's robots.txt, as
   * `RobotsTxts` keeps it, unless the request overrides it. Fails with
   * `RobotsTxtUnreachable` while the file cannot be read, when RFC 9309 has
   * a crawler load nothing of its origin: the caller asks again later.
   */
  readonly judge: (url: HttpUrl, depth: number) => Effect.Effect<Judgment, RobotsTxtUnreachable>
  /**
   * Whether the discovery would load `url`, as `judge` says, by its
   * origin's robots.txt only as it is kept already (`RobotsTxts.allowsAsKept`):
   * `false` when it is not kept, and no read of it begins. For a page the
   * discovery reads of, never loads, such as a page its site refused at
   * where one of its own went by itself, so that no answer waits on a file.
   */
  readonly takesAsKept: (url: HttpUrl, depth: number) => Effect.Effect<boolean>
}

/**
 * What a discovery does with a URL: `Load` it, or why not. A redirect's
 * target is judged as a URL found at its page's depth, so that a page whose
 * final URL is refused adds none of its links; but for the start page's,
 * which is judged as the start URL is (`Discovery.judgeStartRedirect`). A
 * schema, so that an error that carries a judgment, as a Crawl's redirect
 * does, declares its field by the words the rules give and no others.
 *
 * - `Load`: load it.
 * - `TooLong`: past `maxUrlLength`, as given or as its key writes it.
 * - `OutOfScope`: outside the discovery's scope.
 * - `TooDeep`: further from the start URL than the discovery's depth.
 * - `Excluded`: it matches an exclude rule.
 * - `NotIncluded`: there are include rules, and it matches none.
 * - `Disallowed`: its origin's robots.txt disallows it.
 */
export const Judgment = Schema.Literals([
  "Load",
  "TooLong",
  "OutOfScope",
  "TooDeep",
  "Excluded",
  "NotIncluded",
  "Disallowed"
])
export type Judgment = typeof Judgment.Type

/** What a discovery does with a redirect of its start page (`Discovery.judgeStartRedirect`). */
export type StartRedirectJudgment = Extract<Judgment, "Load" | "TooLong" | "OutOfScope" | "Disallowed">

/**
 * How far a discovery reaches from its start URL, as a request names it in
 * the contract (`DiscoveryScope`):
 *
 * - `site`: the start URL's Site (`Site.of`), every host of its registrable
 *   domain, by either scheme. The default, since a Crawl and a Map are of a
 *   Site.
 * - `host`: the start URL's host, with its port, a scheme's default port
 *   left out, by either scheme.
 * - `path`: that host, and the start URL's path and the paths below it: a
 *   path that is the same, or goes on past it with `/`. A start URL whose
 *   path ends in `/` holds every path that starts with it. Paths are compared
 *   in the form the key writes them (`keyOf`), so that two spellings of one
 *   path are one, and two paths a site may serve apart, as `/docs*` and
 *   `/docs%2A`, `/a|b` and `/a%7Cb`, or `/docs%` and `/docs%25`, are two.
 *
 * No scope is wider than a Site: a discovery that followed links to any Site
 * would be a crawl of the web, not of a Site.
 */
export type Scope = DiscoveryScope

/** What a request asks of a discovery, each part left out taking its default. */
export interface Options {
  /**
   * Path patterns, at least one of which a found URL's path and query must
   * match: none by default, which takes every URL. A pattern is written and
   * matched as robots.txt's are (`PathPattern`): from the path's start, so
   * that `/blog` matches `/blog/post` and `/blogs`, with `*` for any run of
   * characters and a final `$` for the end.
   */
  readonly include?: ReadonlyArray<string>
  /** Path patterns, as `include` writes them, none of which a found URL's path and query may match: none by default. */
  readonly exclude?: ReadonlyArray<string>
  /**
   * The most links from the start URL to a URL loaded, a whole number: 0
   * loads the start URL alone. None by default, so that the discovery's
   * limit on the pages or URLs it takes is what ends it.
   */
  readonly maxDepth?: number
  /** How far the discovery reaches: `site` by default. */
  readonly scope?: Scope
  /** Whether to load URLs that the origin's robots.txt disallows: `false` by default, which obeys it. */
  readonly ignoreRobotsTxt?: boolean
}

/**
 * The greatest length of a URL a discovery loads, in UTF-16 code units, a
 * string's `length`, as the contract names it (`maxDiscoveryUrlLength`):
 * 8,000, the figure RFC 9110 (section 4.1) recommends
 * every sender and recipient support, which the RFC counts in a URI's
 * octets. A URL is measured twice: as given, before anything else of the
 * discovery's reads it, so that no text past the bound is parsed; then as
 * its key writes it (`keyOf`), since parsing can lengthen it, as when it
 * percent-encodes a character outside ASCII. A found URL past the bound on
 * either measure is judged `TooLong` and has no key, and such a start URL is
 * refused. So what a site's links cost a discovery, in its rules' matching
 * and in the keys it keeps, is bounded whatever the site writes, and a key
 * is judged as its URL is.
 *
 * A stated limit: a URL longer than the bound as given, whose key would be
 * within it, as one that writes `%61` for each `a`, is `TooLong` all the
 * same, since the first measure is what keeps a discovery from parsing it.
 */
export const maxUrlLength = maxDiscoveryUrlLength

/**
 * The most include and exclude rules a request gives, together: 100. A found
 * URL is matched against each rule at most once, so against at most 100, and
 * against fewer when a check before the rules refuses it or a list stops at
 * its first match: their number bounds what one URL costs.
 */
export const maxRules = 100

/**
 * The greatest length of one include or exclude rule, in UTF-16 code units,
 * its `length`: 1,000. A match reads the rule once, and searches the URL's
 * path and query for each run of its text once, from where the run before it
 * was found, so that, with `maxRules` and `maxUrlLength`, what a caller's
 * rules cost for one URL is bounded.
 */
export const maxRuleLength = 1_000

/** A request's discovery options that cannot be followed, and why. */
export class InvalidDiscoveryOptions extends Schema.TaggedError<InvalidDiscoveryOptions>()("InvalidDiscoveryOptions", {
  reason: Schema.String
}) {}

/**
 * A discovery's rules other than robots.txt, read from its start URL and its
 * request's options.
 */
export interface Rules {
  /** The start URL, which the request gives. */
  readonly start: HttpUrl
  /** Whether the discovery obeys robots.txt. */
  readonly obeysRobotsTxt: boolean
  /**
   * Whether `url`, found `depth` links from the start URL, is within
   * `maxUrlLength` on both its measures, and the scope, the depth, and the
   * include and exclude rules let the discovery load it, checked in that
   * order. Every URL found is held to each rule, one that spells the start
   * URL among them, as where a page past the start page redirects to.
   */
  readonly judge: (url: HttpUrl, depth: number) => Exclude<Judgment, "Disallowed">
  /**
   * Whether a redirect of the start page to `target` is within
   * `maxUrlLength` on both its measures, and on the start URL's Site, checked
   * in that order: the checks of `Discovery.judgeStartRedirect` other than
   * robots.txt, whatever the scope, the depth, and the include and exclude
   * rules say.
   */
  readonly judgeStartRedirect: (target: HttpUrl) => Exclude<StartRedirectJudgment, "Disallowed">
  /**
   * These rules, from `target` as their start URL, a redirect of the start
   * page that `judgeStartRedirect` takes: the same options, the scope read
   * from `target`, so that a discovery whose start page's redirects led
   * there goes on as one that starts there, as a request of `target` would.
   */
  readonly startingAt: (target: HttpUrl) => Rules
}

/**
 * The rules of a discovery that starts at `start`, as `options` ask. Fails
 * with `InvalidDiscoveryOptions` for a start URL past `maxUrlLength`,
 * more than `maxRules` rules, a rule longer than `maxRuleLength` or that is
 * no path pattern (`PathPattern.isPathPattern`), or a depth that is not a
 * whole number of 0 or more. Each rule's length is checked before anything
 * reads it, and no rule's text is in the reason, which names the rule by
 * its place.
 */
export const rulesOf = Effect.fn("Discovery.rulesOf")(function*(start: HttpUrl, options: Options = {}) {
  if (keyOf(start) === undefined) {
    return yield* new InvalidDiscoveryOptions({
      reason: `the start URL is longer than ${maxUrlLength} UTF-16 code units, as given or as its key writes it`
    })
  }
  const include = options.include ?? []
  const exclude = options.exclude ?? []
  if (include.length + exclude.length > maxRules) {
    return yield* new InvalidDiscoveryOptions({ reason: `more than ${maxRules} include and exclude rules` })
  }
  for (const [name, rules] of [["include", include], ["exclude", exclude]] as const) {
    const index = rules.findIndex((rule) => rule.length > maxRuleLength || !PathPattern.isPathPattern(rule))
    if (index === -1) continue
    const reason = (rules[index] ?? "").length > maxRuleLength
      ? `is longer than ${maxRuleLength} UTF-16 code units`
      : `does not start with "/" or "*", or holds a space, a control character, "#" or a lone surrogate`
    return yield* new InvalidDiscoveryOptions({ reason: `${name} rule ${index + 1} ${reason}` })
  }
  const { maxDepth } = options
  if (maxDepth !== undefined && !(Number.isSafeInteger(maxDepth) && maxDepth >= 0)) {
    return yield* new InvalidDiscoveryOptions({ reason: "the depth is not a whole number of 0 or more" })
  }
  return rulesFrom(start, {
    included: include.map(PathPattern.parse),
    excluded: exclude.map(PathPattern.parse),
    maxDepth,
    scope: options.scope ?? "site",
    obeysRobotsTxt: options.ignoreRobotsTxt !== true
  })
})

/** A request's options, once `rulesOf` has found that they can be followed. */
interface Followed {
  readonly included: ReadonlyArray<PathPattern.PathPattern>
  readonly excluded: ReadonlyArray<PathPattern.PathPattern>
  readonly maxDepth: number | undefined
  readonly scope: Scope
  readonly obeysRobotsTxt: boolean
}

/** The rules of a discovery that starts at `start`, as `followed` asks. */
const rulesFrom = (start: HttpUrl, followed: Followed): Rules => {
  const { excluded, included, maxDepth } = followed
  const inScope = scopeOf(start, followed.scope)
  const inSite = scopeOf(start, "site")
  return {
    start,
    obeysRobotsTxt: followed.obeysRobotsTxt,
    judge: (url, depth) => {
      const measured = measure(url)
      if (measured === undefined) return "TooLong"
      const { beforeFragment, parsed } = measured
      if (!inScope(url, parsed)) return "OutOfScope"
      if (maxDepth !== undefined && depth > maxDepth) return "TooDeep"
      if (included.length === 0 && excluded.length === 0) return "Load"
      const path = PathPattern.pathOf(parsed, beforeFragment)
      if (excluded.some((pattern) => PathPattern.matches(pattern, path))) return "Excluded"
      if (included.length > 0 && !included.some((pattern) => PathPattern.matches(pattern, path))) {
        return "NotIncluded"
      }
      return "Load"
    },
    judgeStartRedirect: (target) => {
      const measured = measure(target)
      if (measured === undefined) return "TooLong"
      return inSite(target, measured.parsed) ? "Load" : "OutOfScope"
    },
    startingAt: (target) => rulesFrom(target, followed)
  }
}

/** Whether a URL, given with its parsed form, is within `scope` of `start`. */
const scopeOf = (start: HttpUrl, scope: Scope): (url: HttpUrl, parsed: URL) => boolean => {
  const { host, pathname } = new URL(start)
  if (scope === "site") {
    const site = Site.of(start)
    return (url) => Site.of(url) === site
  }
  if (scope === "host") return (_, parsed) => parsed.host === host
  const path = PathPattern.canonical(pathname, "none")
  const below = path.endsWith("/") ? path : `${path}/`
  return (_, parsed) => {
    if (parsed.host !== host) return false
    const candidate = PathPattern.canonical(parsed.pathname, "none")
    return candidate === path || candidate.startsWith(below)
  }
}

/** A discovery that judges by `rules`, and by robots.txt as `robotsTxts` reads it unless `rules` override it. */
export const make = (rules: Rules, robotsTxts: RobotsTxts): Discovery => {
  const allows = (url: HttpUrl) =>
    rules.obeysRobotsTxt
      ? Effect.map(robotsTxts.allows(url), (allowed) => allowed ? "Load" as const : "Disallowed" as const)
      : Effect.succeed("Load" as const)
  return {
    judgeStart: Effect.fn("Discovery.judgeStart")(function*() {
      return yield* allows(rules.start)
    }),
    judgeStartRedirect: Effect.fn("Discovery.judgeStartRedirect")(function*(target: HttpUrl) {
      const judgment = rules.judgeStartRedirect(target)
      return judgment === "Load" ? yield* allows(target) : judgment
    }),
    judge: Effect.fn("Discovery.judge")(function*(url: HttpUrl, depth: number) {
      const judgment = rules.judge(url, depth)
      return judgment === "Load" ? yield* allows(url) : judgment
    }),
    takesAsKept: Effect.fn("Discovery.takesAsKept")(function*(url: HttpUrl, depth: number) {
      if (rules.judge(url, depth) !== "Load") return false
      return !rules.obeysRobotsTxt || (yield* robotsTxts.allowsAsKept(url)) === true
    })
  }
}

/**
 * The key a discovery keeps each URL once by: two spellings of one URL share
 * it, and two URLs do not. It is the URL as a browser reads it, which
 * lowercases its scheme and host, writes the host in punycode, removes a
 * default port, resolves `.` and `..` segments and encodes what its parser
 * encodes, with two more steps:
 *
 * - The fragment is dropped, since it only points into a page.
 * - The path and the query are written by the function that writes the form
 *   robots.txt and a discovery's rules compare them in, with no character
 *   encoded beyond what the parser encoded (`PathPattern.canonical`, with
 *   `none`): each percent-encoded octet's hexadecimal digits are uppercased,
 *   and an encoded unreserved character, a letter, a digit, `-`, `.`, `_` or
 *   `~`, is decoded, as RFC 3986 (section 6.2.2) makes each the same URI.
 *   Where decoding would make an escape of a `%` that starts none, the
 *   second hex digit after it is written encoded instead, so that
 *   `%%41pple` is `%Apple` and `%%41%42` is `%A%42`.
 *
 * Nothing else is changed: the order of a query's parameters, a trailing
 * `/`, a `www.`, an empty query, a reserved character against its escape,
 * as `/` and `%2F`, a character RFC 3986 allows nowhere unencoded against
 * its escape, as `|` and `%7C`, and a `%` that starts no escape against
 * `%25` each make another URL, which a site may route apart and answer with
 * another page.
 *
 * A URL past `maxUrlLength`, as given or as its key would be, has no key, as
 * no discovery loads it: so every key is within the bound, and is its own
 * key. The length as given is checked before the URL is parsed.
 */
export const keyOf = (url: HttpUrl): string | undefined => measure(url)?.key

/** A URL within `maxUrlLength`, parsed, with its `href` up to its fragment and its key. */
interface Measured {
  readonly parsed: URL
  readonly beforeFragment: string
  readonly key: string
}

/**
 * `url` parsed, with its `href` up to its fragment and its key, unless it is
 * past `maxUrlLength` as given, which is checked before it is parsed, or as
 * its key. `keyOf`, `Rules.judge` and `Rules.judgeStartRedirect` all
 * measure a URL here alone, so that a URL has a key exactly when it is not
 * judged `TooLong`; and the two judges read the parsed URL from here, and
 * `judge` the cut at its fragment, so that neither does either twice.
 */
const measure = (url: HttpUrl): Measured | undefined => {
  if (url.length > maxUrlLength) return undefined
  const parsed = new URL(url)
  const beforeFragment = PathPattern.hrefWithoutFragment(parsed)
  // An http or https URL's path starts with `/`, and the first `/` after the
  // scheme's `//`, since neither its user info nor its host holds one.
  const pathStart = beforeFragment.indexOf("/", parsed.protocol.length + 2)
  const key = `${beforeFragment.slice(0, pathStart)}${PathPattern.canonical(beforeFragment.slice(pathStart), "none")}`
  return key.length > maxUrlLength ? undefined : { parsed, beforeFragment, key }
}
