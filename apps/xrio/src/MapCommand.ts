// SPDX-License-Identifier: AGPL-3.0-only
import {
  decodeMapRequest,
  DiscoveryScope,
  discoveryScopeByDefault,
  mapLimitByDefault,
  MapRequest,
  MapSources,
  mapSourcesByDefault,
  maxDiscoveryRuleLength,
  maxDiscoveryRules,
  maxMapLimit,
  timeoutMsLimits
} from "@xrio/contract"
import { ReadMapResponse } from "@xrio/sdk/effect"
import { Effect, Option, Redacted, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { jsonText, urlText, warn, writeOutput } from "./Output.ts"
import { fieldWhenGiven, timeoutFlag } from "./RequestFlags.ts"
import { engineFlags, type Refuse, withClient } from "./ThroughEngine.ts"

/**
 * `--include` or `--exclude`, described by `description`: a path pattern,
 * repeated for several. Redacted, so that the wizard's previews of the
 * command line show `<redacted>` for each rule it prompts for, as a rule is
 * the caller's own text and is written nowhere else.
 */
const ruleFlag = (name: string, description: string) =>
  Flag.Redacted(name).pipe(Flag.atLeast(0), Flag.withDescription(description))

const mapFlags = {
  // Redacted, as the rules are, so that the wizard's previews of the command line show `<redacted>` for the URL typed
  // at its prompt, which they would otherwise write before the URL is checked, its user info among it.
  url: Argument.Redacted("url").pipe(
    Argument.withDescription("The URL to start from, an http or https URL, which sets the Site the Map keeps to")
  ),
  include: ruleFlag(
    "include",
    `A path pattern, as robots.txt writes one, matched against a URL's path and query from their start, with * for any run of characters and a final $ for the end; a URL is taken only if it matches one. Repeat it for several, at most ${maxDiscoveryRules}, each of at most ${maxDiscoveryRuleLength} characters. Without it, every URL in scope`
  ),
  exclude: ruleFlag(
    "exclude",
    `A path pattern, as --include writes one; a URL that matches one is not taken. Repeat it for several, at most ${maxDiscoveryRules}, each of at most ${maxDiscoveryRuleLength} characters`
  ),
  maxDepth: Flag.Int("max-depth").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    Flag.optional,
    Flag.withDescription(
      "The most links from the start URL to a URL listed, a URL a sitemap lists counting as one; with 0, no URL but the start URL and where it redirects is listed, each where the include and exclude rules take it. Without it, no limit of depth"
    )
  ),
  scope: Flag.Literals("scope", DiscoveryScope.literals).pipe(
    Flag.optional,
    Flag.withDescription(
      `How far from the start URL: site, every host of its registrable domain; host, its host and port; path, that host and the start URL's path and the paths below it. ${discoveryScopeByDefault} by default`
    )
  ),
  sources: Flag.Literals("sources", MapSources.literals).pipe(
    Flag.optional,
    Flag.withDescription(
      `Where to look for URLs: sitemapsAndLinks, both; sitemaps, the Site's sitemaps alone, loading no page; links, the links of the pages loaded, from the start URL's on. ${mapSourcesByDefault} by default`
    )
  ),
  ignoreRobotsTxt: Flag.Boolean("ignore-robots-txt").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Also list URLs their origin's robots.txt disallows; each Site's politeness limits hold either way"
    )
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxMapLimit }))),
    Flag.withDefault(mapLimitByDefault),
    Flag.withDescription(
      `The most URLs to list, from 1 to ${maxMapLimit}, ${mapLimitByDefault} by default; the Map ends once it has listed that many`
    )
  ),
  timeout: timeoutFlag("the Map may take, every sitemap and page included, before it writes the URLs found by then"),
  ...engineFlags
}

type MapInput = Command.Command.Config.Infer<typeof mapFlags>

/** A request's list of rules `name`, for its object to spread: the rules given, and no field when none was. */
const rulesWhenGiven = (name: string, rules: ReadonlyArray<Redacted.Redacted>) =>
  rules.length === 0 ? {} : { [name]: rules.map(Redacted.value) }

/**
 * The request the command line asks for, as the Engine reads it, refused
 * (`Refuse`) before any Engine is reached where the contract's decoder
 * refuses it, as every interface decodes a Map: its refusal names the field
 * and quotes neither the URL nor a rule, and its lines are kept.
 */
const requestOf = (input: MapInput) =>
  Effect.fn("xrio.map.request")(function*(refuse: Refuse) {
    const request = yield* decodeMapRequest({
      url: Redacted.value(input.url),
      ...rulesWhenGiven("include", input.include),
      ...rulesWhenGiven("exclude", input.exclude),
      ...fieldWhenGiven("maxDepth", input.maxDepth),
      ...fieldWhenGiven("scope", input.scope),
      ...fieldWhenGiven("sources", input.sources),
      ignoreRobotsTxt: input.ignoreRobotsTxt,
      limit: input.limit,
      timeoutMs: input.timeout * 1000
    }).pipe(Effect.catch((error) => refuse(error, true)))
    // Sent as JSON, its defaults filled in: the contract's own, which the Engine would apply.
    return yield* Effect.orDie(Schema.encodeEffect(MapRequest)(request))
  })

/**
 * Why the Map ended before it had read all it could, said on standard error
 * beside the URLs, so that a reader of standard output alone gets the URLs
 * and a person sees that there may be more: at its limit, at its time, or
 * by a reason a newer Engine gives, which this `xrio` does not know, as the
 * Engine gave it. Nothing for a Map that read all it could.
 */
const endedEarly = (ended: string, input: MapInput): Option.Option<string> => {
  switch (ended) {
    case "complete":
      return Option.none()
    case "limit":
      return Option.some(
        `The Map ended at its limit of ${input.limit} URLs, so the Site may have more; --limit takes up to ${maxMapLimit}`
      )
    case "timeout":
      return Option.some(
        `The Map's time of ${input.timeout} seconds ended before it was complete, so the Site may have more; --timeout takes up to ${
          timeoutMsLimits.maximum / 1000
        }`
      )
    default:
      return Option.some(`The Map ended as ${ended}, a reason this xrio does not know, so the Site may have more`)
  }
}

/**
 * Writes a Map's answer: with `--json` the envelope, read as a client reads
 * the Engine's answer, so that a value a newer Engine gives, as a way of
 * finding a URL this `xrio` does not know, is written as the Engine gave
 * it, and a field it does not know is left out; otherwise the URLs, one a
 * line, each as the URL parser writes it (`urlText`), since a URL is a
 * site's text, so that none acts on the terminal or starts a line of its
 * own, and then why the Map ended early, when it did (`endedEarly`), on
 * standard error, the URLs written first.
 */
const writeAnswer = Effect.fn("xrio.map.write")(function*(response: ReadMapResponse, input: MapInput) {
  if (input.json) {
    const encoded = yield* Schema.encodeEffect(ReadMapResponse)(response).pipe(Effect.orDie)
    yield* writeOutput(jsonText(JSON.stringify(encoded)))
  } else {
    const { ended, urls } = response.data
    // A Map that found nothing writes nothing to standard output, as an empty result does.
    if (urls.length > 0) yield* writeOutput(urls.map(({ url }) => urlText(url)).join("\n"))
    const early = endedEarly(ended, input)
    if (Option.isSome(early)) yield* warn(early.value)
  }
})

/**
 * `xrio map <url>`: lists the URLs of a Site through the running Engine,
 * found or started with this command's settings, from the Site's sitemaps
 * and its pages' links, without their content, and writes them to standard
 * output (`writeAnswer`); an error ends `xrio` with its type's code, as for
 * every command that reaches the Engine (`withClient`).
 */
export const mapCommand = Command.make("map", mapFlags, (input) =>
  withClient(
    "xrio.map",
    input,
    requestOf(input),
    (client, request) => Effect.flatMap(client.map(request), (response) => writeAnswer(response, input))
  )).pipe(
    Command.withDescription(
      "List the URLs of a Site that its sitemaps list and its pages link to, without their content"
    )
  )
