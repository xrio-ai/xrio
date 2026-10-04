// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio/content"
import { CountryCode } from "@xrio/contract"
import { type BrowserContext, Page } from "@xrio/driver"
import { type Duration, Effect, Option, Schema } from "effect"
import { isIP } from "node:net"
import * as Guard from "./Guard.ts"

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

/** The IP echo endpoint asked by default; it answers in `key=value` lines. */
export const defaultEndpoint = "https://cloudflare.com/cdn-cgi/trace"

/** Where to ask, and how long to wait for the answer. */
export interface CheckOptions {
  /** The IP echo endpoint; the default one if not given. */
  readonly endpoint?: string
  /** How long the endpoint may take, through a proxy that may be slow to open. 20 seconds if not given. */
  readonly maxWait?: Duration.Input
}

/**
 * An address written the one way it can be, so that the same address always
 * compares equal: IPv6 compressed and in lower case, and an IPv4 address
 * written in IPv6 form (`::ffff:203.0.113.9`) as IPv4. Undefined for what is
 * not an address, or one with a zone, which only a local network has.
 */
const canonicalAddress = (address: string): string | undefined => {
  if (address.includes("%")) return undefined
  if (isIP(address) === 4) return address
  if (isIP(address) !== 6) return undefined
  const compressed = new URL(`http://[${address}]`).hostname.slice(1, -1)
  const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/.exec(compressed)
  if (mapped === null) return compressed
  const [high, low] = [Number.parseInt(mapped[1] ?? "0", 16), Number.parseInt(mapped[2] ?? "0", 16)]
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".")
}

// Codes that ISO 3166 leaves for private use, which endpoints answer with for
// an address they cannot place, such as `XX`.
const privateUseCountry = /^(AA|Q[M-Z]|X[A-Z]|ZZ)$/

/** A country an endpoint names, as a CountryCode, or undefined when it names none. */
const countryOf = (value: string | undefined): CountryCode | undefined => {
  if (value === undefined || !/^[a-zA-Z]{2}$/.test(value)) return undefined
  const upper = value.toUpperCase()
  if (privateUseCountry.test(upper)) return undefined
  return Option.getOrUndefined(Schema.decodeOption(CountryCode)(upper))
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
 * Asks an IP echo endpoint, from a page in the Session's own BrowserContext,
 * which address the Session's traffic leaves from. The request
 * takes the Session's route and passes the Guard like any page's, and the
 * endpoint sees the browser's own fingerprint from the exit, not another
 * client's just before it. The page is closed when the check ends.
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
      maxWait: options.maxWait ?? "20 seconds",
      until: "load"
    })
    const status = navigation.response?.status
    if (status !== 200) return yield* unknown(`the endpoint answered ${status ?? "nothing"}`)
    // A partly loaded answer could hold a cut-off address that still reads as one.
    if (!navigation.loaded) return yield* unknown("the endpoint's answer did not finish loading")
    const html = yield* Page.content(page)
    const content = yield* Content.Content
    const { text = "" } = yield* content.render({ html, url: navigation.url }, { formats: ["text"], fullPage: true })
    const exitIp = parseEcho(text)
    if (exitIp === undefined) return yield* unknown("the endpoint's answer holds no IP address")
    // A Guard that opens nothing knows which addresses are public.
    const publicOnly = yield* Guard.make({ allow: [] })
    yield* publicOnly.checkAddress(exitIp.address).pipe(
      Effect.mapError(() => unknown(`the endpoint saw ${exitIp.address}, which is not a public address`))
    )
    return exitIp
  },
  (effect) =>
    effect.pipe(
      Effect.catchTag("UnreadableContent", (error) => Effect.fail(unknown(error.reason))),
      Effect.scoped
    )
)
