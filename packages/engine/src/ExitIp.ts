// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio-ai/content"
import { type BrowserContext, Page } from "@xrio-ai/driver"
import { type Duration, Effect, Schema } from "effect"
import type { CountryCode } from "xrio-contract"
import { canonicalAddress } from "./Address.ts"
import { countryOf } from "./Country.ts"
import * as Guard from "./Guard.ts"
import * as UrlNaming from "./UrlNaming.ts"

/** The Exit IP a Session's traffic appears to come from, as an IP echo endpoint saw it. */
export interface ExitIp {
  /** The public address, written the one way it can be: IPv4 in dotted form, IPv6 compressed and in lower case. */
  readonly address: string
  /** The country the endpoint placed the address in, when it says. */
  readonly country: CountryCode | undefined
}

/** The IP echo endpoint answered, but not with a public address that can be read. */
export class ExitIpUnknown extends Schema.TaggedError<ExitIpUnknown>()("ExitIpUnknown", {
  reason: Schema.String
}) {}

/**
 * The IP echo endpoint asked by default, Xrio's own; it answers with the one
 * line `ip=<address>` and gives no country. It is reached over IPv4 only, so
 * on an exit with both kinds of address the check reports the IPv4 one,
 * normally of the same machine and country, and a route with IPv6 alone needs
 * another endpoint set in its place.
 */
export const defaultEndpoint = "https://ip.xrio.com"

/** How long the endpoint may take by default, through a proxy that may be slow to open. */
export const defaultMaxWait: Duration.Input = "20 seconds"

/** Where to ask, and how long to wait for the answer. */
export interface CheckOptions {
  /** The IP echo endpoint; the default one if not given. */
  readonly endpoint?: string
  /** How long the endpoint may take; {@link defaultMaxWait} if not given. */
  readonly maxWait?: Duration.Input
}

/**
 * Reads an IP echo endpoint's answer: either the address alone, or lines of
 * `key=value` with the address as `ip` and, optionally, a two-letter country
 * as `loc`. Undefined when it holds no address.
 */
export const parseEcho = (text: string): ExitIp | undefined => {
  const trimmed = text.trim()
  const alone = canonicalAddress(trimmed)
  if (alone !== undefined) return { address: alone, country: undefined }
  const fields = new Map<string, string>()
  for (const line of trimmed.split(/\r?\n/)) {
    const separator = line.indexOf("=")
    if (separator > 0) fields.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim())
  }
  const address = canonicalAddress(fields.get("ip") ?? "")
  return address === undefined ? undefined : { address, country: countryOf(fields.get("loc")) }
}

const unknown = (reason: string) => new ExitIpUnknown({ reason })

/**
 * Asks an IP echo endpoint, from a page in `browserContext`, which address
 * the traffic of its route leaves from. The Session Pool gives the check a
 * BrowserContext of its own on the Session's route, so that the request
 * passes the Guard like any page's, and the endpoint sees the browser's own
 * fingerprint from the exit, not another client's just before it; with a
 * Persona, that context presents the Session's device. The page is closed
 * when the check ends.
 *
 * Fails with `ExitIpUnknown` when the endpoint answers with no readable
 * public address. When the endpoint cannot be reached at all, the
 * navigation's own failure comes back unchanged: its reason tells a dead
 * route from a missing endpoint.
 */
export const check = Effect.fn("ExitIp.check")(
  function*(browserContext: BrowserContext.BrowserContext, options: CheckOptions = {}) {
    const page = yield* Page.open(browserContext)
    // The answer is the document itself, so its load event is enough.
    const navigation = yield* Page.navigate(page, options.endpoint ?? defaultEndpoint, {
      maxWait: options.maxWait ?? defaultMaxWait,
      until: "load"
    })
    const status = navigation.response?.status
    if (status !== 200) return yield* unknown(`the endpoint answered ${status ?? "nothing"}`)
    // A partly loaded answer could hold a cut-off address that still reads as one.
    if (!navigation.loaded) return yield* unknown("the endpoint's answer did not finish loading")
    const html = yield* Page.content(page)
    const content = yield* Content.Content
    const { text = "" } = yield* content.render({ html, url: navigation.url }, {
      formats: ["text"],
      fullPage: true,
      mode: "headless"
    })
    const exitIp = parseEcho(text)
    if (exitIp === undefined) return yield* unknown("the endpoint's answer holds no IP address")
    // A Guard that opens nothing knows which addresses are public. Its empty
    // allow-list holds no entry that could be invalid.
    const publicOnly = yield* Guard.make({ allow: [] }).pipe(Effect.orDie)
    yield* publicOnly.checkAddress(exitIp.address).pipe(
      // The address is the endpoint's text, which a Fetch whose texts hold none but the Engine's leaves out.
      Effect.mapError(() =>
        unknown(UrlNaming.siteText(
          `the endpoint saw ${exitIp.address}, which is not a public address`,
          "the endpoint saw an address that is not public"
        ))
      )
    )
    return exitIp
  },
  (effect) =>
    effect.pipe(
      Effect.catchTag(
        "UnreadableContent",
        (error) => Effect.fail(unknown(UrlNaming.siteText(error.reason, "the endpoint's answer could not be read")))
      ),
      Effect.catchTag(
        "FormatsTooLong",
        () => Effect.fail(unknown("the endpoint's page is longer than one result holds"))
      ),
      Effect.catchTag(
        "PageTooLarge",
        () => Effect.fail(unknown("the endpoint's page takes more memory to read than a worker has"))
      ),
      Effect.catchTag(
        ["PageTooDeep", "PageTooManyElements"],
        (error) => Effect.fail(unknown(Content.refusalMessage("the endpoint's answer", error)))
      ),
      Effect.scoped
    )
)
