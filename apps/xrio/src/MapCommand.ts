// SPDX-License-Identifier: AGPL-3.0-only
import {
  decodeMapRequest,
  mapLimitByDefault,
  MapRequest,
  MapSources,
  mapSourcesByDefault,
  maxMapLimit,
  timeoutMsLimits
} from "@xrio/contract"
import { ReadMapResponse } from "@xrio/sdk/effect"
import { Effect, Option, Redacted } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { discoveryFieldsOf, discoveryFlags } from "./DiscoveryFlags.ts"
import { urlText, warn, writeJsonAnswer, writeOutput } from "./Output.ts"
import { fieldWhenGiven, timeoutFlag } from "./RequestFlags.ts"
import { encodedRequest, engineFlags, withClient } from "./ThroughEngine.ts"

// `--sources` before `--ignore-robots-txt` in the help, as the Map's flags were listed before the Crawl shared them.
const { ignoreRobotsTxt, ...discoveryRules } = discoveryFlags({
  maxDepth:
    "The most links from the start URL to a URL listed, a URL a sitemap lists counting as one; with 0, no URL but the start URL and where it redirects is listed, each where the include and exclude rules take it. Without it, no limit of depth",
  ignoreRobotsTxt: "Also list URLs their origin's robots.txt disallows; each Site's politeness limits hold either way"
})

const mapFlags = {
  // Redacted, as the rules are, so that the wizard's previews of the command line show `<redacted>` for the URL typed
  // at its prompt, which they would otherwise write before the URL is checked, its user info among it.
  url: Argument.Redacted("url").pipe(
    Argument.withDescription("The URL to start from, an http or https URL, which sets the Site the Map keeps to")
  ),
  ...discoveryRules,
  sources: Flag.Literals("sources", MapSources.literals).pipe(
    Flag.optional,
    Flag.withDescription(
      `Where to look for URLs: sitemapsAndLinks, both; sitemaps, the Site's sitemaps alone, loading no page; links, the links of the pages loaded, from the start URL's on. ${mapSourcesByDefault} by default`
    )
  ),
  ignoreRobotsTxt,
  limit: Flag.Int("limit").pipe(
    Flag.withSchema(MapRequest.fields.limit),
    Flag.withDefault(mapLimitByDefault),
    Flag.withDescription(
      `The most URLs to list, from 1 to ${maxMapLimit}, ${mapLimitByDefault} by default; the Map ends once it has listed that many`
    )
  ),
  timeout: timeoutFlag("the Map may take, every sitemap and page included, before it writes the URLs found by then"),
  ...engineFlags
}

type MapInput = Command.Command.Config.Infer<typeof mapFlags>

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
    yield* writeJsonAnswer(ReadMapResponse, response)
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
    (refuse) =>
      encodedRequest(decodeMapRequest, MapRequest, {
        url: Redacted.value(input.url),
        ...discoveryFieldsOf(input),
        ...fieldWhenGiven("sources", input.sources),
        limit: input.limit,
        timeoutMs: input.timeout * 1000
      }, refuse),
    (client, request) => Effect.flatMap(client.map(request), (response) => writeAnswer(response, input))
  )).pipe(
    Command.withDescription(
      "List the URLs of a Site that its sitemaps list and its pages link to, without their content"
    )
  )
