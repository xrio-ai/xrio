// SPDX-License-Identifier: AGPL-3.0-only
import { Context, Effect, Layer, Option, Schema } from "effect"
import * as Arr from "effect/Array"
import { lookup } from "node:dns/promises"
import { BlockList, isIP, type LookupFunction } from "node:net"
import { ForbiddenTarget } from "xrio-contract"
import * as UrlNaming from "./UrlNaming.ts"

/** The Guard refused a destination. */
export class ForbiddenDestination extends Schema.TaggedError<ForbiddenDestination>()("ForbiddenDestination", {
  destination: Schema.String,
  reason: Schema.String
}) {}

/** An allow-list entry is not a host name, an IP address or a CIDR range. */
export class InvalidAllowEntry extends Schema.TaggedError<InvalidAllowEntry>()("InvalidAllowEntry", {
  entry: Schema.String
}) {}

/** How to build a Guard. */
export interface GuardOptions {
  /**
   * Destinations on a private network that the user trusts, which the Guard
   * then lets through: host names (matched exactly), IP addresses, and CIDR
   * ranges such as `10.1.0.0/16`. A name opens whatever addresses it
   * resolves to.
   */
  readonly allow: ReadonlyArray<string>
}

/**
 * The Engine's check that refuses requests to private, loopback, link-local
 * and cloud-metadata addresses unless the allow-list opens them.
 * The Relay applies it to every request a page makes.
 */
export class Guard extends Context.Service<Guard, {
  /** Checks an IP address that is about to be connected to. */
  readonly checkAddress: (address: string) => Effect.Effect<void, ForbiddenDestination>
  /**
   * Checks a host as it appears in a URL, a name or an IP address, without
   * resolving it, and gives the host as it read it. The host is read as a
   * browser reads it, so `127.1` and `0x7f.0.0.1` are the loopback address
   * they spell, and a name is in lowercase and punycode, without the DNS
   * root's dot.
   */
  readonly checkHost: (host: string) => Effect.Effect<string, ForbiddenDestination>
  /**
   * Checks the addresses a host resolved to, before connecting to one of
   * them. A name on the allow-list opens all of them; for any other host,
   * every address must pass `checkAddress`.
   */
  readonly checkResolved: (
    host: string,
    addresses: ReadonlyArray<string>
  ) => Effect.Effect<void, ForbiddenDestination>
  /**
   * Whether the allow-list itself opens `host`, read as `checkHost` reads it:
   * a name on the list, or an address in one of its ranges. A public host
   * the list does not name passes the Guard without being opened; a name on
   * the list is opened whatever it resolves to.
   */
  readonly opens: (host: string) => boolean
}>()("xrio/engine/Guard") {}

// The special-purpose ranges of IANA's IPv4 and IPv6 registries that are not
// the public internet.
const reservedIpv4: ReadonlyArray<readonly [base: string, prefix: number, reason: string]> = [
  ["0.0.0.0", 8, "\"this network\" (RFC 1122)"],
  ["10.0.0.0", 8, "a private network (RFC 1918)"],
  ["100.64.0.0", 10, "carrier-grade NAT, where some clouds serve instance metadata (RFC 6598)"],
  ["127.0.0.0", 8, "loopback, this machine itself"],
  ["169.254.0.0", 16, "link-local, where clouds serve instance metadata (RFC 3927)"],
  ["172.16.0.0", 12, "a private network (RFC 1918)"],
  ["192.0.0.0", 24, "IETF protocol assignments (RFC 6890)"],
  ["192.0.2.0", 24, "documentation (RFC 5737)"],
  ["192.88.99.0", 24, "the retired 6to4 relay (RFC 7526)"],
  ["192.168.0.0", 16, "a private network (RFC 1918)"],
  ["198.18.0.0", 15, "benchmarking (RFC 2544)"],
  ["198.51.100.0", 24, "documentation (RFC 5737)"],
  ["203.0.113.0", 24, "documentation (RFC 5737)"],
  ["224.0.0.0", 4, "multicast"],
  ["240.0.0.0", 4, "reserved, and broadcast"]
]

const reservedIpv6: ReadonlyArray<readonly [base: string, prefix: number, reason: string]> = [
  ["::", 96, "unspecified, loopback or the retired IPv4-compatible form (RFC 4291)"],
  ["64:ff9b:1::", 48, "local-use NAT64 (RFC 8215)"],
  ["100::", 64, "discard-only (RFC 6666)"],
  ["2001:db8::", 32, "documentation (RFC 3849)"],
  ["fc00::", 7, "a private network, unique local (RFC 4193)"],
  ["fe80::", 10, "link-local (RFC 4291)"],
  ["fec0::", 10, "the retired site-local range (RFC 3879)"],
  ["ff00::", 8, "multicast"]
]

// An IPv4 address behind NAT64 (64:ff9b::/96, RFC 6052) reaches the same host
// as the address itself, so each IPv4 range is also refused in that form.
// Node's BlockList already matches IPv4-mapped IPv6 (::ffff:a.b.c.d) against
// the IPv4 ranges.
const hexPair = (high: number, low: number) => ((high << 8) | low).toString(16)
const nat64 = (base: string): string => {
  const [a = 0, b = 0, c = 0, d = 0] = base.split(".").map(Number)
  return `64:ff9b::${hexPair(a, b)}:${hexPair(c, d)}`
}

interface Rule {
  readonly range: BlockList
  readonly reason: string
}

const rule = (base: string, prefix: number, family: "ipv4" | "ipv6", reason: string): Rule => {
  const range = new BlockList()
  range.addSubnet(base, prefix, family)
  return { range, reason }
}

let madeRules: ReadonlyArray<Rule> | undefined

/**
 * The reserved ranges' rules, made as they are first read rather than as the
 * module loads: a `BlockList` holds a handle of Node's own, which `xrio`'s
 * startup snapshot, holding this module loaded, could not keep.
 */
const rules = (): ReadonlyArray<Rule> =>
  madeRules ??= [
    ...reservedIpv4.map(([base, prefix, reason]) => rule(base, prefix, "ipv4", reason)),
    ...reservedIpv4.map(([base, prefix, reason]) => rule(nat64(base), 96 + prefix, "ipv6", `${reason}, through NAT64`)),
    ...reservedIpv6.map(([base, prefix, reason]) => rule(base, prefix, "ipv6", reason))
  ]

// Domains reserved for names that only a private network resolves. A system
// resolver sends any query under `local` or the reverse-mapping domains of
// link-local addresses to multicast DNS (RFC 6762, section 4).
const localDomains: ReadonlyArray<readonly [domain: string, reason: string]> = [
  ["localhost", "loopback (RFC 6761)"],
  ["local", "multicast DNS on the local network (RFC 6762)"],
  ["254.169.in-addr.arpa", "multicast DNS for link-local addresses (RFC 6762)"],
  ["8.e.f.ip6.arpa", "multicast DNS for link-local addresses (RFC 6762)"],
  ["9.e.f.ip6.arpa", "multicast DNS for link-local addresses (RFC 6762)"],
  ["a.e.f.ip6.arpa", "multicast DNS for link-local addresses (RFC 6762)"],
  ["b.e.f.ip6.arpa", "multicast DNS for link-local addresses (RFC 6762)"],
  ["internal", "private networks (reserved by ICANN in 2024)"],
  ["home.arpa", "home networks (RFC 8375)"]
]

/** An IP address without the brackets of a URL or the zone of an IPv6 address, such as %eth0. */
const bareAddress = (address: string): string => {
  const unbracketed = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address
  const [ip = "", zone] = unbracketed.split("%")
  // BlockList does not understand zones and would let fe80::1%eth0 through.
  return zone !== undefined && isIP(ip) === 6 ? ip : unbracketed
}

const familyOf = (address: string): "ipv4" | "ipv6" | undefined => {
  switch (isIP(address)) {
    case 4:
      return "ipv4"
    case 6:
      return "ipv6"
    default:
      return undefined
  }
}

// Characters that end the host part of a URL. A host that contains one would
// be read as a shorter host (`127.0.0.1@example.com` as `example.com`), so it
// is not a host at all.
const urlDelimiter = /[/?#@\\:\s]/

/**
 * A host as a browser reads it in a URL: an IP address in its plain form, or
 * a name in lowercase and punycode. URLs accept IPv4 addresses in other
 * spellings (`127.1`, `0x7f.0.0.1`, `2130706433`), which this turns into the
 * address they spell. Undefined when the host is not valid.
 */
const canonicalHost = (host: string): string | undefined => {
  const bare = bareAddress(host)
  if (familyOf(bare) !== undefined) return bare
  if (urlDelimiter.test(host)) return undefined
  return URL.parse(`http://${host}/`)?.hostname
}

/** A name without the dot of the DNS root, which `example.com.` ends with. */
const withoutRootDot = (name: string): string => name.endsWith(".") ? name.slice(0, -1) : name

const hasEmptyLabel = (name: string): boolean => name.split(".").includes("")

/** Fails with a refusal of `destination` when there is a reason to refuse it. */
const refuse = (destination: string, reason: string | undefined) =>
  reason === undefined ? Effect.void : Effect.fail(new ForbiddenDestination({ destination, reason }))

/** Builds a Guard with the user's allow-list. */
export const make = Effect.fn("Guard.make")(function*(options: GuardOptions) {
  const allowedAddresses = new BlockList()
  const allowedNames = new Set<string>()
  for (const entry of options.allow) {
    const [base = "", prefix, ...rest] = entry.split("/")
    // Read as the same text in a request would be: `[::1]` is ::1.
    const address = bareAddress(base)
    const family = familyOf(address)
    if (prefix !== undefined) {
      const bits = Number(prefix)
      const valid = family !== undefined && rest.length === 0 && /^\d{1,3}$/.test(prefix) &&
        bits <= (family === "ipv4" ? 32 : 128)
      if (!valid) return yield* new InvalidAllowEntry({ entry })
      allowedAddresses.addSubnet(address, bits, family)
    } else if (family !== undefined) {
      allowedAddresses.addAddress(address, family)
    } else {
      // Written as a request would be, so that `Printer.Local` and
      // `bücher.example` match the hosts browsers send.
      const canonical = canonicalHost(entry)
      const name = canonical === undefined ? undefined : withoutRootDot(canonical)
      if (name === undefined || familyOf(name) !== undefined || hasEmptyLabel(name)) {
        return yield* new InvalidAllowEntry({ entry })
      }
      allowedNames.add(name)
    }
  }

  // Why an address is refused, or undefined when it is not.
  const addressRefusal = (address: string): string | undefined => {
    const bare = bareAddress(address)
    const family = familyOf(bare)
    if (family === undefined) return "not an IP address"
    if (allowedAddresses.check(bare, family)) return undefined
    return rules().find((candidate) => candidate.range.check(bare, family))?.reason
  }

  const isAllowedName = (host: string): boolean => {
    const canonical = canonicalHost(host)
    return canonical !== undefined && allowedNames.has(withoutRootDot(canonical))
  }

  // Why a host is refused, or undefined when it is not.
  const hostRefusal = (host: string): string | undefined => {
    const canonical = canonicalHost(host)
    if (canonical === undefined) return "not a valid host"
    if (familyOf(canonical) !== undefined) return addressRefusal(canonical)
    const name = withoutRootDot(canonical)
    if (hasEmptyLabel(name)) return "a name with an empty label"
    if (allowedNames.has(name)) return undefined
    if (!name.includes(".")) return "a name without a dot, which only a private network resolves"
    const local = localDomains.find(([domain]) => name === domain || name.endsWith(`.${domain}`))
    return local === undefined ? undefined : `reserved for ${local[1]}`
  }

  // Why a host's addresses are refused, or undefined when they are not.
  const resolvedRefusal = (host: string, addresses: ReadonlyArray<string>): string | undefined => {
    if (isAllowedName(host)) return undefined
    for (const address of addresses) {
      const reason = addressRefusal(address)
      if (reason !== undefined) return `it resolves to ${address}, ${reason}`
    }
    return undefined
  }

  const checkAddress = Effect.fn("Guard.checkAddress")(function*(address: string) {
    return yield* refuse(address, addressRefusal(address))
  })

  const checkHost = Effect.fn("Guard.checkHost")(function*(host: string) {
    yield* refuse(host, hostRefusal(host))
    // Defined once the Guard allows the host.
    const canonical = canonicalHost(host) ?? host
    return familyOf(canonical) === undefined ? withoutRootDot(canonical) : canonical
  })

  const checkResolved = Effect.fn("Guard.checkResolved")(function*(host: string, addresses: ReadonlyArray<string>) {
    return yield* refuse(host, resolvedRefusal(host, addresses))
  })

  const opens = (host: string): boolean => {
    const canonical = canonicalHost(host)
    if (canonical === undefined) return false
    const family = familyOf(canonical)
    return family === undefined
      ? allowedNames.has(withoutRootDot(canonical))
      : allowedAddresses.check(canonical, family)
  }

  return Guard.of({ checkAddress, checkHost, checkResolved, opens })
})

/**
 * An IPv6 address as a URL brackets it, without the brackets, for a resolver
 * or a connection to take; any other host as it is. It is not the Guard's
 * own reading of an address for its checks, which also drops a zone.
 */
export const unbracket = (host: string): string => host.startsWith("[") ? host.slice(1, -1) : host

/**
 * The addresses `host`, with or without a URL's brackets, resolves to by
 * `resolve`, every one checked by `guard` as `checkResolved` checks them
 * (one refused refuses the host, and a name on the allow-list opens every
 * address it resolves to), for a connection held to those addresses alone
 * (`checkedLookup`), so that a name cannot resolve elsewhere between the
 * check and the connection (DNS rebinding). An IP address, bracketed or not,
 * is its own one address and is not resolved. None when the name resolves to
 * nothing, which each caller tells in its own words.
 */
export const resolveChecked = Effect.fn("Guard.resolveChecked")(function*(
  guard: Pick<Guard["Service"], "checkResolved">,
  resolve: (host: string) => Effect.Effect<ReadonlyArray<string>>,
  host: string
) {
  const bare = unbracket(host)
  const addresses = isIP(bare) === 0 ? yield* resolve(bare) : [bare]
  if (!Arr.isReadonlyArrayNonEmpty(addresses)) return Option.none<Arr.NonEmptyReadonlyArray<string>>()
  yield* guard.checkResolved(host, addresses)
  return Option.some(addresses)
})

/**
 * A lookup that answers with addresses the Guard has checked, so that
 * connecting does not resolve the name a second time, when it could answer
 * differently (DNS rebinding).
 */
export const checkedLookup =
  (addresses: Arr.NonEmptyReadonlyArray<string>): LookupFunction => (_host, options, callback) => {
    if (options.all === true) {
      callback(null, addresses.map((address) => ({ address, family: isIP(address) })))
    } else {
      callback(null, addresses[0], isIP(addresses[0]))
    }
  }

/** The addresses the machine's resolver gives `host`, in its order, or none when it fails. */
export const systemResolve = (host: string) =>
  Effect.tryPromise(() => lookup(host, { all: true, verbatim: true })).pipe(
    Effect.map((addresses) => addresses.map((entry) => entry.address)),
    Effect.orElseSucceed((): ReadonlyArray<string> => [])
  )

/** The Guard as a Layer, for the Engine to provide. */
export const layer = (options: GuardOptions) => Layer.effect(Guard, make(options))

/**
 * Refuses `url` with `ForbiddenTarget` when `guard` refuses its host, read
 * without resolving it, before anything is asked of it: a Fetch's URL, and
 * a Map's start URL. The Relay refuses such a URL too, but only as a network
 * error; this says why.
 */
export const checkTarget = Effect.fn("Guard.checkTarget")(
  function*(url: string, guard: Pick<Guard["Service"], "checkHost">) {
    return yield* guard.checkHost(new URL(url).hostname).pipe(
      Effect.asVoid,
      Effect.mapError((error) =>
        new ForbiddenTarget({ message: `The Guard refuses ${UrlNaming.named(url)}: ${error.reason}`, url })
      )
    )
  }
)
