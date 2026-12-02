// SPDX-License-Identifier: AGPL-3.0-only
import {
  CrawlRequest,
  CrawlWebhookEventType,
  decodeCrawlRequest,
  defaultCrawlLimit,
  InvalidRequest,
  maxCrawlLimit,
  maxDiscoveryUrlLength
} from "@xrio/contract"
import { Fetcher } from "@xrio/engine"
import { Effect, Option, Redacted } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { writeJob } from "./BatchCommand.ts"
import { discoveryFieldsOf, discoveryFlags } from "./DiscoveryFlags.ts"
import { printableLine, writeOutput } from "./Output.ts"
import { pageFlags, pageOptionsOf } from "./PageOptions.ts"
import { timeoutFlag } from "./RequestFlags.ts"
import { type Settings, webhookSecretUnset } from "./Settings.ts"
import { encodedRequest, engineFlags, type Refuse, withClient } from "./ThroughEngine.ts"

/** What a redirect to another Site at a Crawl's start does, as the url argument's help says it. */
const startRedirectHelp =
  "A redirect to another Site, of this URL or of the page a redirect within its Site led to, ends the Crawl at that page, skipped, its target never requested, or, as any page, failed when its result would pass the bytes the job keeps; " +
  `xrio job pages --json gives the target of the skipped page in its redirectedTo, unless the target is no http or https URL, has a user name or password, or is longer than ${maxDiscoveryUrlLength} UTF-16 code units. ` +
  "To crawl that other Site, start a Crawl at the page's redirectedTo when it gives one"

const crawlFlags = {
  // Redacted, as the rules are, so that the wizard's previews of the command line show `<redacted>` for the URL typed
  // at its prompt, which they would otherwise write before the URL is checked, its user info among it.
  url: Argument.Redacted("url").pipe(
    Argument.withDescription(
      `The URL to start from, an http or https URL, which sets the Site the Crawl keeps to and is its first page. ${startRedirectHelp}`
    )
  ),
  ...discoveryFlags({
    maxDepth:
      "The most links from the start URL to a page fetched; with 0, none but the start URL's page and where it redirects, since a URL a page redirects to counts as many links as the page. Without it, no limit of depth",
    ignoreRobotsTxt:
      "Also fetch pages their origin's robots.txt disallows; each Site's politeness limits hold either way",
    start: {
      rules:
        "The start URL, and where it redirects within its Site, are not judged by the rules, only by their Site and, unless --ignore-robots-txt is given, robots.txt",
      scope:
        "Where the start URL redirects within its Site, the Crawl goes on from the page it leads to, which sets the host and the path the Crawl keeps to; where it, or the page it so leads to, redirects to another Site, the Crawl ends at that page"
    }
  }),
  limit: Flag.Int("limit").pipe(
    Flag.withSchema(CrawlRequest.fields.limit),
    Flag.withDefault(defaultCrawlLimit),
    Flag.withDescription(
      `The most pages to fetch, the start URL's among them, from 1 to ${maxCrawlLimit}, ${defaultCrawlLimit} by default; once it has that many, the Crawl adds no page it finds after`
    )
  ),
  ...pageFlags,
  // What a Crawl's pages hold is read with `xrio job pages --json`: `xrio crawl` writes the Crawl alone.
  format: pageFlags.format.pipe(
    Flag.withDescription(
      "What each page's result holds, as xrio job pages --json writes it: markdown by default; may be repeated. Each page's links are read to find more pages whether or not links is named"
    )
  ),
  blockedPage: pageFlags.blockedPage.pipe(
    Flag.withDescription(
      "Also keep a page the site refused with the page's error, as xrio job pages --json writes it in details.page"
    )
  ),
  // A page's time counts its wait for its Site's turn, which a Crawl's pages, of one Site, each take.
  timeout: timeoutFlag("each page may take, its wait for its Site's turn included"),
  action: pageFlags.action.pipe(
    Flag.withDescription(
      "An action to run on each page before it is read, as JSON, as xrio fetch --action takes one: click, type, scroll, wait, or script, whose value xrio job pages --json writes in the page's data.scripts, or, for a refused page kept with --blocked-page, in its error's details.page.scripts; may be repeated, and the actions run in order"
    )
  ),
  // Redacted, as the URL is, since a webhook's URL can hold a token in its query. No flag takes its secret, which a
  // process list or a shell's history would keep: it is the settings' own (`webhookOf`).
  webhook: Flag.Redacted("webhook").pipe(
    Flag.optional,
    Flag.withDescription(
      "Where to post the Crawl's events as they happen, an https URL, or an http one to a destination --webhook-allow opens; each delivery is signed with the secret XRIO_WEBHOOK_SECRET, or webhookSecret in xrio.yaml, gives, which must be set"
    )
  ),
  webhookEvent: Flag.Literals("webhook-event", CrawlWebhookEventType.literals).pipe(
    Flag.atLeast(0),
    Flag.withDescription(
      `A kind of the Crawl's events to post to --webhook: ${
        CrawlWebhookEventType.literals.join(", ")
      }; may be repeated, each kind once. Every kind by default`
    )
  ),
  ...engineFlags
}

/**
 * The Crawl's webhook the flags name, signed with the settings' secret, as
 * the request's field: none without `--webhook`. Refused before any Engine
 * is reached when `--webhook-event` comes without `--webhook`, and when no
 * secret is set (`webhookSecretUnset`), naming where to set it.
 */
const webhookOf = Effect.fn("CrawlCommand.webhookOf")(function*(
  input: {
    readonly webhook: Option.Option<Redacted.Redacted>
    readonly webhookEvent: ReadonlyArray<CrawlWebhookEventType>
  },
  settings: Pick<Settings, "webhookSecret">,
  refuse: Refuse
) {
  if (Option.isNone(input.webhook)) {
    if (input.webhookEvent.length === 0) return {}
    return yield* refuse(
      new InvalidRequest({ message: "Give --webhook-event with --webhook, which names where the events are posted" })
    )
  }
  if (Option.isNone(settings.webhookSecret)) return yield* refuse(new InvalidRequest({ message: webhookSecretUnset }))
  return {
    webhook: {
      url: Redacted.value(input.webhook.value),
      ...(input.webhookEvent.length === 0 ? {} : { events: input.webhookEvent }),
      secret: Redacted.value(settings.webhookSecret.value)
    }
  }
})

/**
 * `xrio crawl <url>`: submits a Crawl of the Site the URL is on to the
 * Engine, which fetches the start URL's page and the pages found by
 * following links that the rules its flags give take, each with the
 * options its flags give, apart from the command, and writes its id to
 * standard output, or with `--json` the Crawl as the Engine queued it. Its
 * pages and their progress are read with `xrio job`; with `--webhook`, its
 * events are also posted there as they happen, signed with the settings'
 * secret (`webhookOf`). A request the contract
 * refuses, or whose options no page could be fetched with, is refused before
 * any Engine is reached, quoting neither the URL nor a rule.
 */
export const crawlCommand = Command.make(
  "crawl",
  crawlFlags,
  (input) =>
    withClient("xrio.crawl", input, (refuse, settings) =>
      Effect.gen(function*() {
        const options = yield* pageOptionsOf(input, refuse)
        const webhook = yield* webhookOf(input, settings, refuse)
        return yield* encodedRequest(
          decodeCrawlRequest,
          CrawlRequest,
          { url: Redacted.value(input.url), ...discoveryFieldsOf(input), limit: input.limit, ...options, ...webhook },
          refuse,
          Fetcher.checkPageOptions
        )
      }), (client, request) =>
      Effect.gen(function*() {
        const queued = yield* client.crawl.submit(request)
        return yield* input.json ? writeJob(queued, true) : writeOutput(printableLine(queued.data.id))
      }))
).pipe(
  Command.withDescription(
    "Submit a Crawl of a Site, its pages found by following links from a URL, for the Engine to fetch apart from this command, and write its id to standard output"
  )
)
